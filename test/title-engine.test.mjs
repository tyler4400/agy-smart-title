import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDefaultConfig } from '../lib/config.mjs';
import { StateStore } from '../lib/state.mjs';
import { computeTitleSimilarity, TitleEngine } from '../lib/title-engine.mjs';

function writeTranscript(filePath, turns) {
  const lines = turns.map((t, idx) => JSON.stringify({
    step_index: idx,
    source: t.role === 'user' ? 'USER_EXPLICIT' : 'MODEL',
    type: t.role === 'user' ? 'USER_INPUT' : 'PLANNER_RESPONSE',
    content: t.role === 'user' ? `<USER_REQUEST>\n${t.text}\n</USER_REQUEST>` : t.text,
  }));
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
}

function createHarness({ initialTitle = '', parentConversationId = '', configPatch = {}, getPromptRules, getConfigError } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-eng-'));
  let nowMs = 1_700_000_000_000;
  const titles = new Map([['conv-1', initialTitle]]);
  let modelCalls = 0;
  const seenInputs = [];
  let nextModelResponse = { decision: 'rewrite', title: '智能标题结果' };
  let nextModelError = null;

  const cfg = {
    ...createDefaultConfig(),
    provider: 'openai-compatible',
    ...configPatch,
  };
  cfg.openai.baseUrl = 'https://api.example.com/v1';
  cfg.openai.model = 'mock-flash';
  cfg.openai.apiKey = 'sk-test';

  const apiClient = {
    isConfigured: () => true,
    async getConversation(cid) {
      return {
        id: cid,
        metadata: parentConversationId ? { parentConversationId } : {},
        annotations: titles.get(cid) ? { title: titles.get(cid) } : {},
        state: { summary: '' },
      };
    },
    async updateTitle(cid, title) {
      titles.set(cid, title);
      return { id: cid, annotations: { title } };
    },
  };

  const stateStore = new StateStore(join(dir, 'state.json'), join(dir, 'activity.jsonl'), () => nowMs);
  const engine = new TitleEngine({
    getConfig: () => cfg,
    stateStore,
    apiClient,
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    nowFn: () => nowMs,
    ...(getPromptRules ? { getPromptRules } : {}),
    ...(getConfigError ? { getConfigError } : {}),
    generateTitleImpl: async (_cfg, input) => {
      modelCalls += 1;
      seenInputs.push(input);
      if (nextModelError) {
        const err = nextModelError;
        nextModelError = null;
        throw err;
      }
      return {
        decision: nextModelResponse.decision || 'rewrite',
        title: nextModelResponse.title || '',
        rawText: nextModelResponse.decision === 'keep' ? '<keep/>' : `<title>${nextModelResponse.title || ''}</title>`,
        model: 'mock-flash',
      };
    },
  });

  const transcriptPath = join(dir, 'transcript.jsonl');
  return {
    dir,
    cfg,
    titles,
    stateStore,
    engine,
    transcriptPath,
    getModelCalls: () => modelCalls,
    getSeenInputs: () => seenInputs,
    setNextModelTitle: (t) => { nextModelResponse = { decision: 'rewrite', title: t }; },
    setNextModelKeep: () => { nextModelResponse = { decision: 'keep', title: '' }; },
    setNextModelError: (err) => { nextModelError = err; },
    advanceSec: (s) => { nowMs += s * 1000; },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('rescues missing title, respects cooldown, and locks when user manually edits title', async () => {
  const h = createHarness({ initialTitle: '' });
  try {
    writeTranscript(h.transcriptPath, [
      { role: 'user', text: '帮我排查 DeepSeek 启动报错问题' },
      { role: 'assistant', text: '定位到动态端口冲突导致 fetch failed。' },
    ]);

    // 1. 首次空标题立即补写
    h.setNextModelTitle('DeepSeek 启动报错排查');
    const r1 = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(r1.action, 'updated');
    assert.equal(h.titles.get('conv-1'), 'DeepSeek 启动报错排查');
    assert.equal(h.getModelCalls(), 1);

    // 2. 冷却期内直接跳过
    writeTranscript(h.transcriptPath, [
      { role: 'user', text: '帮我排查 DeepSeek 启动报错问题' },
      { role: 'user', text: '顺便再帮我写一个插件' },
    ]);
    const r2 = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'cooldown-throttled');
    assert.equal(h.getModelCalls(), 1);

    // 3. 模拟用户手动修改标题，推进时间后应永久锁定不覆盖
    h.titles.set('conv-1', '我手动起的名字');
    h.advanceSec(600);
    const r3 = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(r3.action, 'skipped');
    assert.equal(r3.reason, 'user-edited-locked');
    assert.equal(h.titles.get('conv-1'), '我手动起的名字');
    assert.equal(h.getModelCalls(), 1);
  } finally {
    h.cleanup();
  }
});

test('reviews existing host titles once via LLM in fallback-only mode across all languages', async () => {
  // 1. 法语语序反转纠偏（React Configuration -> Configuration React，相似度 0.941）不可被 0.72 防抖误吞，完成后不再重复调模型
  const fr = createHarness({
    initialTitle: 'React Configuration',
    configPatch: { updateMode: 'fallback-only', language: 'auto' },
  });
  try {
    writeTranscript(fr.transcriptPath, [
      { role: 'user', text: 'Bonjour, peux-tu vérifier la configuration React ?' },
      { role: 'assistant', text: 'Voici les réglages React corrigés.' },
    ]);
    fr.setNextModelTitle('Configuration React');
    const r1 = await fr.engine.processConversation({ conversationId: 'conv-1', transcriptPath: fr.transcriptPath });
    assert.equal(r1.action, 'updated');
    assert.equal(fr.titles.get('conv-1'), 'Configuration React');
    assert.equal(fr.getSeenInputs()[0].currentTitle, 'React Configuration');
    assert.equal(fr.getSeenInputs()[0].keepMode, 'review');
    assert.equal(fr.getSeenInputs()[0].targetLanguage, 'auto');

    // 推进冷却并新增消息，fallback-only 已核验过，必须 0 调用跳过
    fr.advanceSec(600);
    writeTranscript(fr.transcriptPath, [
      { role: 'user', text: 'Bonjour, peux-tu vérifier la configuration React ?' },
      { role: 'user', text: 'Ajoutons aussi des tests unitaires.' },
    ]);
    const r2 = await fr.engine.processConversation({ conversationId: 'conv-1', transcriptPath: fr.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'already-has-title');
    assert.equal(fr.getModelCalls(), 1);
  } finally {
    fr.cleanup();
  }

  // 2. 英语对话原生英文标题已合理：模型返回 <keep/> 后标记已核验，后续 0 调用；且强制手动重命名不可被 keep 跳过
  const en = createHarness({
    initialTitle: 'Fix OAuth Callback Redirect',
    configPatch: { updateMode: 'fallback-only', language: 'auto' },
  });
  try {
    writeTranscript(en.transcriptPath, [
      { role: 'user', text: 'Please fix the OAuth callback redirect bug.' },
    ]);
    en.setNextModelKeep();
    const r1 = await en.engine.processConversation({ conversationId: 'conv-1', transcriptPath: en.transcriptPath });
    assert.equal(r1.action, 'skipped');
    assert.equal(r1.reason, 'fallback-kept');
    assert.equal(en.titles.get('conv-1'), 'Fix OAuth Callback Redirect');
    assert.equal(en.getModelCalls(), 1);

    en.advanceSec(600);
    writeTranscript(en.transcriptPath, [
      { role: 'user', text: 'Please fix the OAuth callback redirect bug.' },
      { role: 'user', text: 'Now add unit tests for token refresh.' },
    ]);
    const r2 = await en.engine.processConversation({ conversationId: 'conv-1', transcriptPath: en.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'already-has-title');
    assert.equal(en.getModelCalls(), 1);

    // 强制重命名时模型误返 keep 必须按错误处理而非静默跳过
    en.setNextModelKeep();
    const rForceKeep = await en.engine.processConversation({ conversationId: 'conv-1', transcriptPath: en.transcriptPath, force: true });
    assert.equal(rForceKeep.action, 'error');
    assert.equal(rForceKeep.reason, 'empty-title-output');
  } finally {
    en.cleanup();
  }

  // 3. 泰语对话首轮核验失败不提前记已核验，冷却后可重试一次并成功
  const th = createHarness({
    initialTitle: 'Debug Port Error',
    configPatch: { updateMode: 'fallback-only', language: 'auto' },
  });
  try {
    writeTranscript(th.transcriptPath, [
      { role: 'user', text: 'ช่วยตรวจสอบปัญหาพอร์ตชนกันในระบบด้วย' },
    ]);
    th.setNextModelError(new Error('HTTP 429'));
    const rFail = await th.engine.processConversation({ conversationId: 'conv-1', transcriptPath: th.transcriptPath });
    assert.equal(rFail.action, 'error');
    assert.equal(th.stateStore.getSession('conv-1')?.fallbackChecked, undefined);

    th.advanceSec(600);
    th.setNextModelTitle('ตรวจสอบและแก้ไขปัญหาพอร์ตชนกัน');
    const rOk = await th.engine.processConversation({ conversationId: 'conv-1', transcriptPath: th.transcriptPath });
    assert.equal(rOk.action, 'updated');
    assert.equal(th.titles.get('conv-1'), 'ตรวจสอบและแก้ไขปัญหาพอร์ตชนกัน');
    assert.equal(th.stateStore.getSession('conv-1')?.fallbackChecked, true);
  } finally {
    th.cleanup();
  }

  // 4. 仅有手改基线 lastAutoTitle（例如刚解锁的旧会话，autoUpdateCount=0 且未核验）在 fallback-only 下仍应执行首次核验，且受 4000 字封顶保护
  const longOld = createHarness({
    initialTitle: 'Legacy Session Title',
    configPatch: { updateMode: 'fallback-only', language: 'auto', maxTranscriptChars: 0 },
  });
  try {
    longOld.stateStore.upsertSession('conv-1', { userLocked: false, lastAutoTitle: 'Legacy Session Title' });
    const bulkTurns = Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `第 ${i + 1} 轮讨论内容：${'排查老会话多轮上下文与接口超时问题。'.repeat(30)}`,
    }));
    writeTranscript(longOld.transcriptPath, bulkTurns);
    longOld.setNextModelTitle('老会话多轮上下文与接口超时排查');
    const rLong = await longOld.engine.processConversation({ conversationId: 'conv-1', transcriptPath: longOld.transcriptPath });
    assert.equal(rLong.action, 'updated');
    assert.ok(longOld.getSeenInputs()[0].excerpt.length <= 4000);
  } finally {
    longOld.cleanup();
  }

  // 5. smart-follow 长对话超过 65 轮依然正常跟随更新，不因暗箱轮数冻结
  const deepChat = createHarness({
    initialTitle: 'Old English Auto Title',
    configPatch: { updateMode: 'smart-follow', language: 'auto' },
  });
  try {
    const manyTurns = Array.from({ length: 70 }, (_, i) => ({
      role: 'user',
      text: `第 ${i + 1} 轮持续演进的新需求与测试排查`,
    }));
    writeTranscript(deepChat.transcriptPath, manyTurns);
    deepChat.setNextModelTitle('长对话持续演进需求与测试排查');
    const rDeep = await deepChat.engine.processConversation({ conversationId: 'conv-1', transcriptPath: deepChat.transcriptPath });
    assert.equal(rDeep.action, 'updated');
    assert.equal(deepChat.titles.get('conv-1'), '长对话持续演进需求与测试排查');
  } finally {
    deepChat.cleanup();
  }
});

test('skips subagent conversations and enforces daily budget cap', async () => {
  const sub = createHarness({ parentConversationId: 'root-conv' });
  try {
    writeTranscript(sub.transcriptPath, [{ role: 'user', text: '子代理任务' }]);
    const r = await sub.engine.processConversation({ conversationId: 'conv-1', transcriptPath: sub.transcriptPath });
    assert.equal(r.action, 'skipped');
    assert.equal(r.reason, 'subagent-conversation');
  } finally {
    sub.cleanup();
  }

  const cap = createHarness({ configPatch: { maxCallsPerDay: 1 } });
  try {
    writeTranscript(cap.transcriptPath, [{ role: 'user', text: '第一次对话内容测试预算' }]);
    const r1 = await cap.engine.processConversation({ conversationId: 'conv-1', transcriptPath: cap.transcriptPath });
    assert.equal(r1.action, 'updated');

    cap.advanceSec(600);
    writeTranscript(cap.transcriptPath, [
      { role: 'user', text: '第一次对话内容测试预算' },
      { role: 'user', text: '第二次对话尝试超出每日预算上限' },
    ]);
    const r2 = await cap.engine.processConversation({ conversationId: 'conv-1', transcriptPath: cap.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'daily-budget-exceeded');
  } finally {
    cap.cleanup();
  }
});

test('computeTitleSimilarity suppresses minor phrasing jitter while protecting polarity and number shifts', () => {
  assert.ok(computeTitleSimilarity('Antigravity 智能标题插件开发', 'Antigravity 智能标题插件开发优化') >= 0.72);
  assert.ok(computeTitleSimilarity('DeepSeek 客户端界面与思考档位优化', 'Antigravity 智能标题插件界面优化') < 0.72);
  assert.equal(computeTitleSimilarity('Enable production database deletion', 'Disable production database deletion'), 0);
  assert.equal(computeTitleSimilarity('开启生产环境自动清理', '关闭生产环境自动清理'), 0);
  assert.equal(computeTitleSimilarity('升级至 v0.2.0', '升级至 v0.3.0'), 0);
  // 前缀切换与首次补前缀都代表阶段变化，不能被 0.72 阈值吞掉；同前缀内的微小措辞抖动仍视为相似
  assert.equal(computeTitleSimilarity('方案｜Smart Title 插件改造', '实现｜Smart Title 插件改造'), 0);
  assert.equal(computeTitleSimilarity('Smart Title 插件改造', '实现｜Smart Title 插件改造'), 0);
  assert.equal(computeTitleSimilarity('实现｜Smart Title 插件改造', '实现|Smart Title 插件改造'), 1);
  assert.ok(computeTitleSimilarity('实现｜Smart Title 插件改造', '实现｜Smart Title 插件改造落地') >= 0.72);
  // 符号型自定义前缀同样不能被归一化吞掉
  assert.equal(computeTitleSimilarity('C++｜语法对照', 'C#｜语法对照'), 0);
  assert.equal(computeTitleSimilarity('🔍｜验证', '🚀｜验证'), 0);
});

test('config errors block even forced renames, forced renames keep newly added locks, and short raw first prompts skip follow', async () => {
  let configError = '';
  const h = createHarness({ initialTitle: '方案｜旧标题', getConfigError: () => configError });
  try {
    writeTranscript(h.transcriptPath, [{ role: 'user', text: '开始实现新功能' }]);
    configError = 'config.json 不是合法的 JSON 对象';
    const blocked = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath, force: true });
    assert.equal(blocked.reason, 'config-invalid');
    assert.equal(h.getModelCalls(), 0);

    configError = '';
    h.stateStore.upsertSession('conv-1', { userLocked: false });
    h.setNextModelTitle('实现｜新功能开发');
    const originalImpl = h.engine.generateTitleImpl;
    h.engine.generateTitleImpl = async (...args) => {
      // 模拟强制重命名执行期间用户点了锁定
      h.stateStore.upsertSession('conv-1', { userLocked: true });
      return originalImpl(...args);
    };
    const forced = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath, force: true });
    assert.equal(forced.action, 'updated');
    assert.equal(h.stateStore.getSession('conv-1')?.userLocked, true);
  } finally {
    h.cleanup();
  }

  const short = createHarness({ initialTitle: '帮我排查登录失败' });
  try {
    writeTranscript(short.transcriptPath, [{ role: 'user', text: '帮我排查登录失败' }]);
    short.setNextModelTitle('问题｜登录失败排查');
    const r = await short.engine.processConversation({ conversationId: 'conv-1', transcriptPath: short.transcriptPath });
    assert.equal(r.action, 'updated');
    assert.equal(short.getSeenInputs()[0].keepMode, 'none');
  } finally {
    short.cleanup();
  }

  // 当前标题有半角 | 或中英文多余空格时，格式修正改写不能被 0.72 相似度防抖吞掉
  const norm = createHarness({ initialTitle: '实现 | Smart Title 插件改造', configPatch: { separatorNormalize: true, stripCjkLatinSpace: true } });
  try {
    writeTranscript(norm.transcriptPath, [{ role: 'user', text: '继续改造 Smart Title 插件' }]);
    norm.setNextModelTitle('实现｜Smart Title插件改造');
    const r = await norm.engine.processConversation({ conversationId: 'conv-1', transcriptPath: norm.transcriptPath });
    assert.equal(r.action, 'updated');
    assert.equal(norm.titles.get('conv-1'), '实现｜Smart Title插件改造');
  } finally {
    norm.cleanup();
  }

  // 短首句生成带 ｜ 标题，或模型返回与首句完全相同的标题后，均不得在后续轮次重复调用
  const shortAuto = createHarness({ initialTitle: '', configPatch: { updateMode: 'fallback-only' } });
  try {
    writeTranscript(shortAuto.transcriptPath, [{ role: 'user', text: '实现登录功能' }]);
    shortAuto.setNextModelTitle('实现｜登录功能');
    const r1 = await shortAuto.engine.processConversation({ conversationId: 'conv-1', transcriptPath: shortAuto.transcriptPath });
    assert.equal(r1.action, 'updated');
    shortAuto.advanceSec(600);
    writeTranscript(shortAuto.transcriptPath, [{ role: 'user', text: '实现登录功能' }, { role: 'user', text: '补充单测' }]);
    const r2 = await shortAuto.engine.processConversation({ conversationId: 'conv-1', transcriptPath: shortAuto.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'already-has-title');
    assert.equal(shortAuto.getModelCalls(), 1);
  } finally {
    shortAuto.cleanup();
  }

  const sameAsRaw = createHarness({ initialTitle: '实现登录功能', configPatch: { updateMode: 'fallback-only' } });
  try {
    writeTranscript(sameAsRaw.transcriptPath, [{ role: 'user', text: '实现登录功能' }]);
    sameAsRaw.setNextModelTitle('实现登录功能');
    const r1 = await sameAsRaw.engine.processConversation({ conversationId: 'conv-1', transcriptPath: sameAsRaw.transcriptPath });
    assert.equal(r1.action, 'skipped');
    assert.equal(r1.reason, 'same-title');
    assert.equal(sameAsRaw.stateStore.getSession('conv-1')?.fallbackChecked, true);
    sameAsRaw.advanceSec(600);
    const r2 = await sameAsRaw.engine.processConversation({ conversationId: 'conv-1', transcriptPath: sameAsRaw.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'already-has-title');
    assert.equal(sameAsRaw.getModelCalls(), 1);
  } finally {
    sameAsRaw.cleanup();
  }

  // 配置在等待 LS 或主模型重试前损坏、消失、更换同 provider 网关或 Key 文件失效时，立即拦截且不误扣预算
  const raceDir = mkdtempSync(join(tmpdir(), 'agy-st-cfgrace-'));
  try {
    const nowMs = 1_700_000_000_000;
    const stateStore = new StateStore(join(raceDir, 'state.json'), join(raceDir, 'activity.jsonl'), () => nowMs);
    const transcriptPath = join(raceDir, 'transcript.jsonl');
    writeTranscript(transcriptPath, [{ role: 'user', text: '排查配置竞态' }]);
    const makeCfg = (baseUrl) => ({
      ...createDefaultConfig(),
      provider: 'openai-compatible',
      openai: { baseUrl, model: 'qwen', fallbackModel: 'qwen2', apiKey: '', apiKeyFile: '', apiKeyEnv: '', thinkingMode: 'default', extraHeaders: {} },
    });
    let snap = { config: makeCfg('http://127.0.0.1:11434/v1'), exists: true, error: '' };
    let httpAttempts = 0;
    let onGetConv = () => { snap = { ...snap, error: 'config.json 损坏' }; };
    const engine = new TitleEngine({
      getConfigState: () => snap,
      stateStore,
      apiClient: {
        isConfigured: () => true,
        async getConversation(cid) {
          onGetConv?.();
          onGetConv = null;
          return { id: cid, metadata: {}, annotations: {}, state: {} };
        },
        async updateTitle() {},
      },
      env: { AGY_SMART_TITLE_DATA_DIR: raceDir },
      nowFn: () => nowMs,
      generateTitleImpl: async (_c, _in, { onBeforeRequest }) => {
        onBeforeRequest();
        httpAttempts += 1;
        // 模拟主模型失败后，备用模型请求前配置文件消失
        snap = { config: createDefaultConfig(), exists: false, error: '' };
        onBeforeRequest();
        httpAttempts += 1;
        return { decision: 'rewrite', title: '不应该发出的标题', model: 'qwen2' };
      },
    });
    const rCorrupt = await engine.processConversation({ conversationId: 'conv-1', transcriptPath, force: true });
    assert.equal(rCorrupt.reason, 'config-invalid');
    assert.equal(httpAttempts, 0);
    assert.equal(stateStore.getBudgetSnapshot().callsToday, 0);

    // 同一 provider 更换 baseUrl（网关 A -> B）时同样拦截，防止新密钥发往旧网关
    snap = { config: makeCfg('http://127.0.0.1:11434/v1'), exists: true, error: '' };
    onGetConv = () => { snap = { config: makeCfg('http://127.0.0.1:11435/v1'), exists: true, error: '' }; };
    const rSwitchGw = await engine.processConversation({ conversationId: 'conv-1', transcriptPath, force: true });
    assert.equal(rSwitchGw.reason, 'config-changed');
    assert.equal(httpAttempts, 0);
    assert.equal(stateStore.getBudgetSnapshot().callsToday, 0);

    // 预请求阶段 Key 文件失效（noRequestSent=true）不得扣除预算
    snap = { config: makeCfg('http://127.0.0.1:11434/v1'), exists: true, error: '' };
    const origImpl = engine.generateTitleImpl;
    engine.generateTitleImpl = async () => {
      const e = new Error('无法读取 apiKeyFile');
      e.noRequestSent = true;
      throw e;
    };
    const rNoReq = await engine.processConversation({ conversationId: 'conv-1', transcriptPath, force: true });
    assert.equal(rNoReq.action, 'error');
    assert.equal(stateStore.getBudgetSnapshot().callsToday, 0);

    // 恢复正常后再试一次：主模型记 1 笔，备用模型前因配置消失被拦截，不记第 2 笔也不发第 2 次请求
    engine.generateTitleImpl = origImpl;
    const rMissing = await engine.processConversation({ conversationId: 'conv-1', transcriptPath, force: true });
    assert.equal(rMissing.reason, 'config-missing');
    assert.equal(httpAttempts, 1);
    assert.equal(stateStore.getBudgetSnapshot().callsToday, 1);
  } finally {
    rmSync(raceDir, { recursive: true, force: true });
  }

  // M8 / M11：请求在本地被拒绝（缺协议、非本机 HTTP、socks5、坏代理凭据 %zz、内嵌 URL 凭据、非法请求头名）均不得消耗预算
  for (const badPatch of [
    { openai: { baseUrl: 'gateway.invalid/v1', model: 'm', apiKey: 'sk-test' } },
    { openai: { baseUrl: 'http://gateway.invalid/v1', model: 'm', apiKey: 'sk-test' } },
    { openai: { baseUrl: 'https://alice:secret99@gateway.invalid/v1', model: 'm', apiKey: 'sk-test' } },
    { openai: { baseUrl: 'https://gateway.invalid/v1', model: 'm', apiKey: 'sk-test', extraHeaders: { 'X Bad': '1' } } },
    { openai: { baseUrl: 'http://127.0.0.1:6000/v1', model: 'm', apiKey: 'sk-test' } },
    { openai: { baseUrl: 'http://127.0.0.1:0/v1', model: 'm', apiKey: 'sk-test' } },
    { proxyMode: 'custom', proxyUrl: 'socks5://127.0.0.1:1080', openai: { baseUrl: 'https://gateway.invalid/v1', model: 'm', apiKey: 'sk-test' } },
    { proxyMode: 'custom', proxyUrl: 'http://user:bad%zz@127.0.0.1:7890', openai: { baseUrl: 'https://gateway.invalid/v1', model: 'm', apiKey: 'sk-test' } },
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-st-localrej-'));
    try {
      const nowMs = 1_700_000_000_000;
      const stateStore = new StateStore(join(dir, 'state.json'), join(dir, 'activity.jsonl'), () => nowMs);
      const transcriptPath = join(dir, 'transcript.jsonl');
      writeTranscript(transcriptPath, [{ role: 'user', text: '测试本地校验失败不扣预算' }]);
      const cfg = {
        ...createDefaultConfig(),
        provider: 'openai-compatible',
        maxCallsPerDay: 1,
        ...badPatch,
        openai: { ...createDefaultConfig().openai, ...badPatch.openai },
      };
      const engine = new TitleEngine({
        getConfig: () => cfg,
        stateStore,
        apiClient: {
          isConfigured: () => true,
          async getConversation(cid) { return { id: cid, metadata: {}, annotations: {}, state: {} }; },
          async updateTitle() {},
        },
        env: { AGY_SMART_TITLE_DATA_DIR: dir },
        nowFn: () => nowMs,
      });
      const r = await engine.processConversation({ conversationId: 'conv-1', transcriptPath });
      assert.equal(r.action, 'error');
      assert.ok(!String(r.detail || '').includes('secret99'));
      assert.equal(stateStore.getBudgetSnapshot().callsToday, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // M7 / M10：自动任务在首次读取宿主、模型执行及最终写回响应期间发生并发解锁时，均不得误锁或覆盖新基线
  const unlockRace = createHarness({ initialTitle: '原标题A' });
  try {
    writeTranscript(unlockRace.transcriptPath, [{ role: 'user', text: '测试解锁期间在途自动任务不误锁' }]);
    const orig = unlockRace.engine.generateTitleImpl;
    unlockRace.engine.generateTitleImpl = async (...args) => {
      unlockRace.stateStore.upsertSession('conv-1', { userLocked: true });
      unlockRace.titles.set('conv-1', '手改后的标题B');
      unlockRace.stateStore.upsertSession('conv-1', { userLocked: false, lastAutoTitle: '手改后的标题B' });
      return orig(...args);
    };
    const r = await unlockRace.engine.processConversation({ conversationId: 'conv-1', transcriptPath: unlockRace.transcriptPath });
    assert.equal(r.action, 'skipped');
    assert.equal(r.reason, 'session-state-changed');
    assert.equal(unlockRace.titles.get('conv-1'), '手改后的标题B');
    assert.equal(unlockRace.stateStore.getSession('conv-1')?.userLocked, false);
  } finally {
    unlockRace.cleanup();
  }

  // M10 窗口 1：首次 getConversation 等待期间发生解锁（改变标题与基线），不得误判 user-edited-locked
  const firstReadRace = createHarness({ initialTitle: '原标题A' });
  try {
    firstReadRace.stateStore.upsertSession('conv-1', { userLocked: false, lastAutoTitle: '旧自动标题' });
    writeTranscript(firstReadRace.transcriptPath, [{ role: 'user', text: '测试首次读宿主期间解锁' }]);
    const origGet = firstReadRace.engine.apiClient.getConversation;
    firstReadRace.engine.apiClient.getConversation = async (cid) => {
      firstReadRace.stateStore.upsertSession(cid, { userLocked: false, lastAutoTitle: '刚解锁的新基线' });
      firstReadRace.titles.set(cid, '原标题A');
      return origGet(cid);
    };
    const r = await firstReadRace.engine.processConversation({ conversationId: 'conv-1', transcriptPath: firstReadRace.transcriptPath });
    assert.equal(r.action, 'skipped');
    assert.equal(r.reason, 'session-state-changed');
    assert.equal(firstReadRace.stateStore.getSession('conv-1')?.userLocked, false);
  } finally {
    firstReadRace.cleanup();
  }

  // M10 窗口 4：updateTitle 等待返回期间发生并发解锁写入新基线 B，写回完成后不得拿旧任务 C 覆盖 B
  const writeRace = createHarness({ initialTitle: '' });
  try {
    writeTranscript(writeRace.transcriptPath, [{ role: 'user', text: '测试写回期间解锁不覆盖新基线' }]);
    writeRace.setNextModelTitle('旧任务标题C');
    const origUpdate = writeRace.engine.apiClient.updateTitle;
    writeRace.engine.apiClient.updateTitle = async (cid, title) => {
      await origUpdate(cid, title);
      writeRace.titles.set(cid, '用户改名并解锁的新基线B');
      writeRace.stateStore.upsertSession(cid, { userLocked: false, lastAutoTitle: '用户改名并解锁的新基线B' });
    };
    const r = await writeRace.engine.processConversation({ conversationId: 'conv-1', transcriptPath: writeRace.transcriptPath });
    assert.equal(r.action, 'updated');
    assert.equal(writeRace.stateStore.getSession('conv-1')?.lastAutoTitle, '用户改名并解锁的新基线B');
    assert.equal(writeRace.stateStore.getSession('conv-1')?.userLocked, false);
  } finally {
    writeRace.cleanup();
  }

  // 实测边界 Bug：宿主首轮起出无前缀中文标题（如 AGY桌面端侧边栏对话批量重命名）时，
  // 启用了 separatorNormalize 或自定义命名规范不得允许 <keep/> 偷懒放行
  const noPrefix = createHarness({
    initialTitle: 'AGY桌面端侧边栏对话批量重命名',
    configPatch: { updateMode: 'smart-follow', separatorNormalize: true, bannedPrefixes: ['杂项'] },
    getPromptRules: () => ({ source: 'file', path: '/tmp/prefix-zh.md', rules: '格式：前缀｜短标题', error: '' }),
  });
  try {
    writeTranscript(noPrefix.transcriptPath, [{ role: 'user', text: '帮我写脚本批量重命名侧边栏对话' }]);
    noPrefix.setNextModelTitle('实现｜AGY桌面端侧边栏批量重命名');
    const r1 = await noPrefix.engine.processConversation({ conversationId: 'conv-1', transcriptPath: noPrefix.transcriptPath });
    assert.equal(r1.action, 'updated');
    assert.equal(noPrefix.getSeenInputs()[0].keepMode, 'none');
    assert.equal(noPrefix.getSeenInputs()[0].currentTitle, '');
    assert.equal(noPrefix.titles.get('conv-1'), '实现｜AGY桌面端侧边栏批量重命名');

    // 补上合规前缀后，第 2 轮进入 follow 并支持 <keep/>
    noPrefix.advanceSec(600);
    writeTranscript(noPrefix.transcriptPath, [
      { role: 'user', text: '帮我写脚本批量重命名侧边栏对话' },
      { role: 'user', text: '顺便问下日志存在哪' },
    ]);
    noPrefix.setNextModelKeep();
    const r2 = await noPrefix.engine.processConversation({ conversationId: 'conv-1', transcriptPath: noPrefix.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'follow-kept');
    assert.equal(noPrefix.getSeenInputs()[1].keepMode, 'follow');
  } finally {
    noPrefix.cleanup();
  }

  // 即使未开启 separatorNormalize，自定义命名规范在首次起名前也不允许无分隔符宿主标题被 <keep/> 放行；命中禁用前缀同理
  const customFirst = createHarness({
    initialTitle: 'Fix login bug',
    configPatch: { updateMode: 'smart-follow', separatorNormalize: false, bannedPrefixes: ['杂项'] },
    getPromptRules: () => ({ source: 'inline', path: '', rules: 'Format: [Tag] Title', error: '' }),
  });
  try {
    writeTranscript(customFirst.transcriptPath, [{ role: 'user', text: 'Fix login bug' }]);
    customFirst.setNextModelTitle('[Bug] Fix login');
    const r1 = await customFirst.engine.processConversation({ conversationId: 'conv-1', transcriptPath: customFirst.transcriptPath });
    assert.equal(r1.action, 'updated');
    assert.equal(customFirst.getSeenInputs()[0].keepMode, 'none');

    // 首轮已被插件写过，第 2 轮即使不含 ｜ 也允许 follow <keep/>
    customFirst.advanceSec(600);
    writeTranscript(customFirst.transcriptPath, [{ role: 'user', text: 'Fix login bug' }, { role: 'user', text: 'Add a quick note' }]);
    customFirst.setNextModelKeep();
    const r2 = await customFirst.engine.processConversation({ conversationId: 'conv-1', transcriptPath: customFirst.transcriptPath });
    assert.equal(r2.reason, 'follow-kept');
    assert.equal(customFirst.getSeenInputs()[1].keepMode, 'follow');
  } finally {
    customFirst.cleanup();
  }

  const bannedCurrent = createHarness({
    initialTitle: '杂项｜登录失败',
    configPatch: { updateMode: 'smart-follow', bannedPrefixes: ['杂项'] },
  });
  try {
    writeTranscript(bannedCurrent.transcriptPath, [{ role: 'user', text: '排查登录失败' }]);
    bannedCurrent.setNextModelTitle('问题｜登录失败排查');
    const r = await bannedCurrent.engine.processConversation({ conversationId: 'conv-1', transcriptPath: bannedCurrent.transcriptPath });
    assert.equal(r.action, 'updated');
    assert.equal(bannedCurrent.getSeenInputs()[0].keepMode, 'none');
  } finally {
    bannedCurrent.cleanup();
  }

  // M9：空标题解锁建立空基线 ('') 后，用户手动填写的标题必须受手改保护，不得被后续自动任务覆盖
  const emptyUnlock = createHarness({ initialTitle: '' });
  try {
    emptyUnlock.stateStore.upsertSession('conv-1', { userLocked: false, lastAutoTitle: '' });
    emptyUnlock.titles.set('conv-1', '用户随后手动填写的标题');
    writeTranscript(emptyUnlock.transcriptPath, [{ role: 'user', text: '继续对话' }]);
    const r = await emptyUnlock.engine.processConversation({ conversationId: 'conv-1', transcriptPath: emptyUnlock.transcriptPath });
    assert.equal(r.action, 'skipped');
    assert.equal(r.reason, 'user-edited-locked');
    assert.equal(emptyUnlock.titles.get('conv-1'), '用户随后手动填写的标题');
    assert.equal(emptyUnlock.stateStore.getSession('conv-1')?.userLocked, true);
    assert.equal(emptyUnlock.getModelCalls(), 0);
  } finally {
    emptyUnlock.cleanup();
  }
});

test('smart-follow passes currentTitle with keep mode, honors <keep/>, and applies prefix switches', async () => {
  const h = createHarness({
    initialTitle: '方案｜Smart Title 插件改造',
    getPromptRules: () => ({ source: 'file', path: '/tmp/rules.md', rules: '前缀｜短标题', error: '' }),
  });
  try {
    writeTranscript(h.transcriptPath, [
      { role: 'user', text: '我们来设计 Smart Title 插件的改造方案' },
      { role: 'user', text: '顺便问一下代理怎么设置' },
    ]);
    h.setNextModelKeep();
    const kept = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(kept.action, 'skipped');
    assert.equal(kept.reason, 'follow-kept');
    assert.equal(h.titles.get('conv-1'), '方案｜Smart Title 插件改造');
    const firstInput = h.getSeenInputs()[0];
    assert.equal(firstInput.keepMode, 'follow');
    assert.equal(firstInput.currentTitle, '方案｜Smart Title 插件改造');
    assert.equal(firstInput.customRules, '前缀｜短标题');
    assert.equal(h.stateStore.getSession('conv-1')?.lastAutoTitle, '方案｜Smart Title 插件改造');

    // 主线进入落地阶段：前缀切换应立即写回而不是被相似度阈值吞掉
    h.advanceSec(600);
    writeTranscript(h.transcriptPath, [
      { role: 'user', text: '我们来设计 Smart Title 插件的改造方案' },
      { role: 'user', text: '方案确认，开始动手实现' },
    ]);
    h.setNextModelTitle('实现｜Smart Title 插件改造');
    const switched = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(switched.action, 'updated');
    assert.equal(h.titles.get('conv-1'), '实现｜Smart Title 插件改造');

    // 手动强制重命名不开放 <keep/>，也不把旧标题交给模型
    h.setNextModelTitle('实现｜Smart Title 插件改造联调');
    await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath, force: true });
    const forcedInput = h.getSeenInputs().at(-1);
    assert.equal(forcedInput.keepMode, 'none');
    assert.equal(forcedInput.currentTitle, '');
  } finally {
    h.cleanup();
  }

  // 首句原文兜底标题不走 follow，直接重新生成
  const longFirst = '帮我看看这个 Antigravity 插件为什么在开启代理以后总是无法生成会话标题';
  const raw = createHarness({ initialTitle: longFirst });
  try {
    writeTranscript(raw.transcriptPath, [{ role: 'user', text: longFirst }]);
    raw.setNextModelTitle('问题｜代理下标题生成失败');
    const r = await raw.engine.processConversation({ conversationId: 'conv-1', transcriptPath: raw.transcriptPath });
    assert.equal(r.action, 'updated');
    assert.equal(raw.getSeenInputs()[0].keepMode, 'none');
  } finally {
    raw.cleanup();
  }
});

test('prompt file fallback is logged once per distinct error', async () => {
  let promptError = 'promptFile 读取失败（/missing.md）：ENOENT，已回退内置默认规则';
  const h = createHarness({
    getPromptRules: () => ({ source: 'default', path: '', rules: '', error: promptError }),
  });
  try {
    writeTranscript(h.transcriptPath, [{ role: 'user', text: '第一轮' }]);
    await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    h.advanceSec(600);
    writeTranscript(h.transcriptPath, [{ role: 'user', text: '第一轮' }, { role: 'user', text: '第二轮' }]);
    await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    const warnings = () => readFileSync(join(h.dir, 'activity.jsonl'), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.action === 'warning');
    assert.equal(warnings().length, 1);
    assert.equal(warnings()[0].reason, 'prompt-file-fallback');

    promptError = 'promptFile 读取失败（/missing.md）：EACCES，已回退内置默认规则';
    h.advanceSec(600);
    writeTranscript(h.transcriptPath, [{ role: 'user', text: '第一轮' }, { role: 'user', text: '第二轮' }, { role: 'user', text: '第三轮' }]);
    await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(warnings().length, 2);
  } finally {
    h.cleanup();
  }
});

test('re-checks title and user lock before writing and preserves user locks across 400-session pruning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-race-'));
  let nowMs = 1_700_000_000_000;
  const titles = new Map([['conv-race', '']]);
  const stateStore = new StateStore(join(dir, 'state.json'), join(dir, 'activity.jsonl'), () => nowMs);
  const transcriptPath = join(dir, 'transcript.jsonl');
  writeTranscript(transcriptPath, [{ role: 'user', text: '测试生成期间用户改名不被覆盖' }]);

  const cfg = { ...createDefaultConfig(), provider: 'openai-compatible' };
  cfg.openai.baseUrl = 'https://api.example.com/v1';
  cfg.openai.model = 'mock-flash';
  cfg.openai.apiKey = 'sk-test';

  const apiClient = {
    isConfigured: () => true,
    async getConversation(cid) {
      return { id: cid, metadata: {}, annotations: titles.get(cid) ? { title: titles.get(cid) } : {}, state: {} };
    },
    async updateTitle(cid, title) {
      titles.set(cid, title);
      return { id: cid, annotations: { title } };
    },
  };

  const engine = new TitleEngine({
    getConfig: () => cfg,
    stateStore,
    apiClient,
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    nowFn: () => nowMs,
    generateTitleImpl: async () => {
      // 模拟生成耗时期间用户手动改了标题
      titles.set('conv-race', '用户中途手动定好的标题');
      return { title: '模型延迟返回的旧标题', rawText: '模型延迟返回的旧标题', model: 'mock-flash' };
    },
  });

  try {
    const r = await engine.processConversation({ conversationId: 'conv-race', transcriptPath });
    assert.equal(r.action, 'skipped');
    assert.equal(r.reason, 'user-edited-locked');
    assert.equal(titles.get('conv-race'), '用户中途手动定好的标题');
    assert.equal(stateStore.getSession('conv-race')?.userLocked, true);

    // 验证写入超过 400 个新会话后，用户手动锁定的会话依然被永久保留
    for (let i = 0; i < 420; i += 1) {
      nowMs += 1000;
      stateStore.upsertSession(`conv-bulk-${i}`, { lastAutoTitle: `title-${i}` });
    }
    assert.equal(stateStore.getSession('conv-race')?.userLocked, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
