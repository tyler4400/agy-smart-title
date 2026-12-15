import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { callSidecarCli, syncPluginFiles, uninstallPlugin } from '../lib/install-cli.mjs';
import { writeJsonAtomic } from '../lib/paths.mjs';
import { generateTitle } from '../lib/providers.mjs';
import { readRecentActivities } from '../lib/state.mjs';
import { createSidecarRuntime } from '../sidecars/smart_title/main.mjs';

function runStopHook(dir, payload) {
  return new Promise((res, rej) => {
    const child = execFile(process.execPath, [resolve('hooks/stop-hook.mjs')], {
      env: { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir },
    }, (err, stdout) => (err ? rej(err) : res(stdout)));
    child.stdin.end(payload);
  });
}

test('stop-hook skips when paused and queues normal Stop events when enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-hook-'));
  const payload = JSON.stringify({
    conversationId: 'conv-hook-1',
    transcriptPath: join(dir, 't.jsonl'),
    terminationReason: 'NO_TOOL_CALL',
  });

  try {
    writeJsonAtomic(join(dir, 'config.json'), { enabled: false });
    assert.equal((await runStopHook(dir, payload)).trim(), '{}');
    assert.equal(existsSync(join(dir, 'queue')), false);

    writeJsonAtomic(join(dir, 'config.json'), { enabled: true, provider: 'gemini-api' });
    assert.equal((await runStopHook(dir, payload)).trim(), '{}');
    assert.deepEqual(readdirSync(join(dir, 'queue')), ['conv-hook-1.json']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'queue', 'conv-hook-1.json'), 'utf8')).hadConfigFile, true);

    // H4：config.json 消失后重复触发同一会话或新会话，均不得把 hadConfigFile: true 覆盖为 false 也不得新增无标记入队项
    rmSync(join(dir, 'config.json'), { force: true });
    await runStopHook(dir, payload);
    await runStopHook(dir, JSON.stringify({ conversationId: 'conv-hook-0', transcriptPath: join(dir, 't.jsonl'), terminationReason: 'NO_TOOL_CALL' }));
    assert.deepEqual(readdirSync(join(dir, 'queue')), ['conv-hook-1.json']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'queue', 'conv-hook-1.json'), 'utf8')).hadConfigFile, true);

    // H6：旧版 v0.3.3 队列项不含 hadConfigFile 字段，在 config.json 缺失时同样保守视为存在配置历史（不覆盖、不入新队）
    rmSync(join(dir, 'queue'), { recursive: true, force: true });
    writeJsonAtomic(join(dir, 'queue', 'conv-legacy.json'), {
      conversationId: 'conv-legacy',
      transcriptPath: join(dir, 't.jsonl'),
      lastUserInput: '旧版队列',
      queuedAt: Date.now(),
    });
    await runStopHook(dir, JSON.stringify({ conversationId: 'conv-legacy', transcriptPath: join(dir, 't.jsonl'), terminationReason: 'NO_TOOL_CALL' }));
    await runStopHook(dir, JSON.stringify({ conversationId: 'conv-a', transcriptPath: join(dir, 't.jsonl'), terminationReason: 'NO_TOOL_CALL' }));
    assert.deepEqual(readdirSync(join(dir, 'queue')), ['conv-legacy.json']);
    assert.equal('hadConfigFile' in JSON.parse(readFileSync(join(dir, 'queue', 'conv-legacy.json'), 'utf8')), false);

    // 异常结束（用户中断等）不入队
    writeJsonAtomic(join(dir, 'config.json'), { enabled: true, provider: 'gemini-api' });
    rmSync(join(dir, 'queue'), { recursive: true, force: true });
    await runStopHook(dir, JSON.stringify({ conversationId: 'conv-hook-2', terminationReason: 'USER_CANCELLED' }));
    assert.equal(existsSync(join(dir, 'queue')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sidecar serves a read-only status panel, minimal ops API, and wake-token CLI endpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-sc-'));
  const titles = new Map([['conv-a', ''], ['conv-b', '已有中文标题'], ['conv-sub', '子代理']]);
  let failNextGetConv = false;
  let customGetConv = null;
  let customUpdateTitle = null;
  const seenInputs = [];
  const transcriptA = join(dir, 'conv-a.jsonl');
  writeFileSync(transcriptA, JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: '<USER_REQUEST>\n帮我整理下 Antigravity 插件架构\n</USER_REQUEST>',
  }) + '\n', 'utf8');
  writeFileSync(join(dir, 'rules.md'), '格式：前缀｜短标题\n', 'utf8');
  // 手动重命名不带 transcriptPath，走 <appDataDir>/brain/<cid>/.system_generated/logs 兜底路径
  const brainLogs = join(dir, 'antigravity', 'brain', 'conv-b', '.system_generated', 'logs');
  mkdirSync(brainLogs, { recursive: true });
  writeFileSync(join(brainLogs, 'transcript.jsonl'), readFileSync(transcriptA, 'utf8'), 'utf8');
  const configPath = join(dir, 'config.json');
  writeJsonAtomic(configPath, {
    provider: 'openai-compatible',
    promptFile: 'rules.md',
    note: '用户手写字段',
    openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-super-secret-9876' },
  });

  const apiClient = {
    isConfigured: () => true,
    async getConversation(cid) {
      if (customGetConv) {
        const fn = customGetConv;
        customGetConv = null;
        return fn(cid);
      }
      if (failNextGetConv) {
        failNextGetConv = false;
        throw new Error('host ls unavailable');
      }
      return {
        id: cid,
        metadata: cid === 'conv-sub' ? { parentConversationId: 'conv-a' } : {},
        annotations: titles.get(cid) ? { title: titles.get(cid) } : {},
        state: { summary: '首句原文' },
      };
    },
    async listConversations() {
      return {
        conversations: [...titles.entries()].map(([id, title]) => ({
          id,
          metadata: id === 'conv-sub' ? { parentConversationId: 'conv-a' } : {},
          annotations: title ? { title } : {},
          state: { updateTime: new Date().toISOString() },
        })),
      };
    },
    async updateTitle(cid, title) {
      if (customUpdateTitle) {
        const fn = customUpdateTitle;
        customUpdateTitle = null;
        return fn(cid, title);
      }
      titles.set(cid, title);
      return { id: cid, annotations: { title } };
    },
  };

  const rt = createSidecarRuntime({
    env: { AGY_SMART_TITLE_DATA_DIR: dir, ANTIGRAVITY_GEMINI_DIR: dir },
    uiToken: 'secret-ui-token',
    wakeToken: 'secret-wake-token',
    apiClient,
    generateTitleImpl: async (_cfg, input) => {
      seenInputs.push(input);
      return { decision: 'rewrite', title: '实现｜Antigravity 插件架构梳理', rawText: '', model: 'mock-flash' };
    },
  });

  const started = await rt.start(0);
  const base = `http://127.0.0.1:${started.port}`;
  const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'secret-ui-token' };
  const post = (path, body, extraHeaders = headers) => fetch(`${base}${path}`, { method: 'POST', headers: extraHeaders, body: JSON.stringify(body ?? {}) });

  try {
    // 1. 未带 UI_TOKEN 访问首页与 API 均应被拒
    assert.equal((await fetch(`${base}/`)).status, 401);
    assert.equal((await fetch(`${base}/api/status`)).status, 403);

    // 2. 带正确 token 可加载面板，非法 conversationId 不会被注入页面
    const rOkPage = await fetch(`${base}/?token=secret-ui-token&conversationId=conv-a`);
    assert.equal(rOkPage.status, 200);
    const html = await rOkPage.text();
    assert.ok(html.includes('Smart Title'));
    assert.ok(html.includes('"activeConversationId":"conv-a"'));
    const rBadCid = await (await fetch(`${base}/?token=secret-ui-token&conversationId=${encodeURIComponent('</script><x>')}`)).text();
    assert.ok(rBadCid.includes('"activeConversationId":""'));
    const rLogo = await fetch(`${base}/logo.svg`);
    assert.equal(rLogo.status, 200);
    assert.ok((rLogo.headers.get('content-type') || '').includes('image/svg+xml'));

    // 3. 状态接口：脱敏、命名规范来源、配置文件路径；不再提供配置编辑与模型拉取接口
    const status = await (await fetch(`${base}/api/status`, { headers })).json();
    assert.equal(status.readiness.ready, true);
    assert.equal(status.configPath, configPath);
    assert.equal(status.configExists, true);
    assert.equal(status.prompt.source, 'file');
    assert.equal(status.prompt.path, join(dir, 'rules.md'));
    assert.equal(status.config.openai.apiKeyMasked, 'sk-***9876');
    assert.equal(status.config.openai.apiKeySource, 'config');
    assert.ok(!JSON.stringify(status).includes('sk-super-secret-9876'));
    for (const removed of ['/api/config', '/api/models', '/api/backfill']) {
      assert.equal((await post(removed, {})).status, 404);
    }
    assert.equal((await post('/internal/set-title', {}, { 'x-wake-token': 'secret-wake-token' })).status, 404);

    // 4. 模拟 Stop Hook 投递队列 + wake 唤醒，验证自动改名闭环且带上 promptFile 规则
    writeJsonAtomic(join(started.paths.queueDir, 'conv-a.json'), { conversationId: 'conv-a', transcriptPath: transcriptA, queuedAt: Date.now() });
    assert.equal((await post('/internal/wake', {}, { 'x-wake-token': 'secret-wake-token' })).status, 200);
    await rt.drainQueue();
    assert.equal(titles.get('conv-a'), '实现｜Antigravity 插件架构梳理');
    assert.equal(seenInputs.at(-1).customRules, '格式：前缀｜短标题');

    // 5. /api/test 使用当前 config.json 与命名规范，且不计入预算
    const budgetBefore = rt.stateStore.getBudgetSnapshot().callsToday;
    const rTest = await post('/api/test', {});
    assert.equal(rTest.status, 200);
    const dTest = await rTest.json();
    assert.equal(dTest.promptSource, 'file');
    assert.equal(dTest.title, '实现｜Antigravity 插件架构梳理');
    assert.equal(rt.stateStore.getBudgetSnapshot().callsToday, budgetBefore);

    // 6. 暂停/恢复只改 enabled，保留手写字段；非布尔参数拒绝
    assert.equal((await post('/api/toggle', { enabled: 'no' })).status, 400);
    const dToggle = await (await post('/api/toggle', { enabled: false })).json();
    assert.equal(dToggle.config.enabled, false);
    const savedRaw = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(savedRaw.note, '用户手写字段');
    assert.equal(savedRaw.openai.apiKey, 'sk-super-secret-9876');
    assert.equal(savedRaw.enabled, false);
    await post('/api/toggle', { enabled: true });

    // 7. 会话列表过滤子代理会话
    const dConv = await (await fetch(`${base}/api/conversations`, { headers })).json();
    assert.deepEqual(dConv.conversations.map((c) => c.id).sort(), ['conv-a', 'conv-b']);

    // 8. 面板解锁时同步刷新当前真实标题基线，且读宿主失败、返回无效对象或期间并发加锁时保留原锁
    rt.stateStore.upsertSession('conv-a', { userLocked: true });
    failNextGetConv = true;
    assert.equal((await post('/api/lock', { conversationId: 'conv-a', locked: false })).status, 502);
    assert.equal(rt.stateStore.getSession('conv-a')?.userLocked, true);
    customGetConv = async () => ({ id: 'other-conv', annotations: { title: '别的会话' } });
    assert.equal((await post('/api/lock', { conversationId: 'conv-a', locked: false })).status, 502);
    assert.equal(rt.stateStore.getSession('conv-a')?.userLocked, true);
    // 并发竞态：解锁等待 LS 期间又提交了锁定，过期解锁必须被拒绝（409）且最终保持锁定
    let releaseGetConv;
    customGetConv = () => new Promise((r) => { releaseGetConv = r; });
    const pendingUnlock = post('/api/lock', { conversationId: 'conv-a', locked: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await post('/api/lock', { conversationId: 'conv-a', locked: true })).status, 200);
    releaseGetConv({ id: 'conv-a', annotations: { title: '旧基线' } });
    assert.equal((await pendingUnlock).status, 409);
    assert.equal(rt.stateStore.getSession('conv-a')?.userLocked, true);

    // 并发竞态 B：解锁等待 LS 期间另一端完成强制重命名，过期解锁必须被拒绝（409）且不得覆盖新标题基线
    rt.stateStore.upsertSession('conv-b', { userLocked: true, lastAutoTitle: '旧标题' });
    let releaseUnlockB;
    customGetConv = () => new Promise((r) => { releaseUnlockB = r; });
    const pendingUnlockB = post('/api/lock', { conversationId: 'conv-b', locked: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((await post('/api/rename', { conversationId: 'conv-b' })).status, 200);
    assert.equal(rt.stateStore.getSession('conv-b')?.lastAutoTitle, '实现｜Antigravity 插件架构梳理');
    releaseUnlockB({ id: 'conv-b', annotations: { title: '旧标题' } });
    assert.equal((await pendingUnlockB).status, 409);
    assert.equal(rt.stateStore.getSession('conv-b')?.lastAutoTitle, '实现｜Antigravity 插件架构梳理');

    // 并发竞态 C：updateTitle 尚在途、宿主还未落盘时收到解锁，解锁会等待在途写回完成再读最新标题，避免基线停留在旧值导致下一轮误锁
    rt.stateStore.upsertSession('conv-b', { userLocked: true, lastAutoTitle: '写回前旧标题' });
    titles.set('conv-b', '写回前旧标题');
    let releaseUpdateTitle;
    customUpdateTitle = (cid, title) => new Promise((r) => {
      releaseUpdateTitle = () => {
        titles.set(cid, title);
        r({ id: cid, annotations: { title } });
      };
    });
    const pendingRenameB = post('/api/rename', { conversationId: 'conv-b' });
    await new Promise((r) => setTimeout(r, 15));
    const pendingUnlockDuringWrite = post('/api/lock', { conversationId: 'conv-b', locked: false });
    await new Promise((r) => setTimeout(r, 15));
    releaseUpdateTitle();
    assert.equal((await pendingRenameB).status, 200);
    assert.equal((await pendingUnlockDuringWrite).status, 200);
    assert.equal(rt.stateStore.getSession('conv-b')?.userLocked, false);
    assert.equal(rt.stateStore.getSession('conv-b')?.lastAutoTitle, '实现｜Antigravity 插件架构梳理');

    // 并发竞态 D：解锁先通过 waitForInFlightWrite 进入 getConversation，随后重命名才启动 updateTitle；
    // 解锁读到旧标题时检测到 hasInFlightWrite=true，必须等待写回落盘后重读新标题，绝不把旧标题写成基线
    rt.stateStore.upsertSession('conv-b', { userLocked: true, lastAutoTitle: '写回前旧标题D' });
    titles.set('conv-b', '写回前旧标题D');
    let releaseUnlockReadD;
    let releaseWriteD;
    customGetConv = () => new Promise((r) => { releaseUnlockReadD = r; });
    const pendingUnlockD = post('/api/lock', { conversationId: 'conv-b', locked: false });
    await new Promise((r) => setTimeout(r, 10));
    customUpdateTitle = (cid, title) => new Promise((r) => {
      releaseWriteD = () => {
        titles.set(cid, title);
        r({ id: cid, annotations: { title } });
      };
    });
    const pendingRenameD = post('/api/rename', { conversationId: 'conv-b' });
    await new Promise((r) => setTimeout(r, 15));
    // 此时 rename 已进入 inFlightWrites，先让解锁的旧 getConversation 返回旧标题，再放行写回
    releaseUnlockReadD({ id: 'conv-b', annotations: { title: '写回前旧标题D' } });
    await new Promise((r) => setTimeout(r, 10));
    releaseWriteD();
    assert.equal((await pendingRenameD).status, 200);
    assert.equal((await pendingUnlockD).status, 200);
    assert.equal(rt.stateStore.getSession('conv-b')?.userLocked, false);
    assert.equal(rt.stateStore.getSession('conv-b')?.lastAutoTitle, '实现｜Antigravity 插件架构梳理');

    titles.set('conv-a', '手动调整后的标题');
    assert.equal((await post('/api/lock', { conversationId: 'conv-a', locked: false })).status, 200);
    assert.equal(rt.stateStore.getSession('conv-a')?.userLocked, false);
    assert.equal(rt.stateStore.getSession('conv-a')?.lastAutoTitle, '手动调整后的标题');
    assert.equal((await post('/api/lock', { conversationId: '../etc', locked: true })).status, 400);
    // locked 必须是布尔值：缺失或字符串不得被当成解锁/锁定
    rt.stateStore.upsertSession('conv-a', { userLocked: true });
    assert.equal((await post('/api/lock', { conversationId: 'conv-a' })).status, 400);
    assert.equal((await post('/api/lock', { conversationId: 'conv-a', locked: 'false' })).status, 400);
    assert.equal(rt.stateStore.getSession('conv-a')?.userLocked, true);
    await post('/api/lock', { conversationId: 'conv-a', locked: false });

    // 9. 命令行运维端点必须携带 wakeToken；callSidecarCli 可完成 lock / rename / test
    assert.equal((await post('/internal/cli/test', {}, { 'x-wake-token': 'wrong' })).status, 403);
    assert.equal((await fetch(`${base}/internal/cli/test`)).status, 405);
    const runtime = JSON.parse(readFileSync(started.paths.runtimePath, 'utf8'));
    const cliLock = await callSidecarCli(runtime, '/internal/cli/lock', { conversationId: 'conv-b', locked: true });
    assert.equal(cliLock.data.userLocked, true);
    assert.equal(rt.stateStore.getSession('conv-b')?.userLocked, true);
    const cliRename = await callSidecarCli(runtime, '/internal/cli/rename', { conversationId: 'conv-b' });
    assert.equal(cliRename.data.result.action, 'updated');
    assert.equal(titles.get('conv-b'), '实现｜Antigravity 插件架构梳理');
    const cliTest = await callSidecarCli(runtime, '/internal/cli/test');
    assert.equal(cliTest.data.ok, true);
    const cliStatus = await callSidecarCli(runtime, '/internal/cli/status');
    assert.equal(cliStatus.data.lsConfigured, true);
    assert.equal(cliStatus.data.lsConnected, true);
    assert.ok(!JSON.stringify(cliStatus.data).includes('sk-super-secret-9876'));

    // 10. config.json 写坏时：状态提示错误、插件按暂停处理、手动重命名与测试被拒绝
    writeFileSync(configPath, '{ broken', 'utf8');
    const brokenStatus = await (await fetch(`${base}/api/status`, { headers })).json();
    assert.match(brokenStatus.configError, /不是合法/);
    assert.equal(brokenStatus.config.enabled, false);
    assert.equal((await post('/api/rename', { conversationId: 'conv-a' })).status, 400);
    assert.equal((await post('/api/test', {})).status, 400);
    assert.equal((await post('/api/toggle', { enabled: true })).status, 400);
    assert.equal(readFileSync(configPath, 'utf8'), '{ broken');
  } finally {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sidecar disables UI/API when UI_TOKEN is missing and link-uninstall preserves source files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-sec-'));
  const rt = createSidecarRuntime({
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    uiToken: '',
    wakeToken: 'wake-only',
  });
  const started = await rt.start(0);
  const base = `http://127.0.0.1:${started.port}`;

  try {
    const rPage = await fetch(`${base}/`);
    assert.equal(rPage.status, 403);
    const rApi = await fetch(`${base}/api/status`);
    assert.equal(rApi.status, 403);

    // 未连接宿主时：状态如实报告 LS 未连接，解锁必须失败并保留原锁
    const wakeHeaders = { 'Content-Type': 'application/json', 'x-wake-token': 'wake-only' };
    const offlineStatus = await (await fetch(`${base}/internal/cli/status`, { method: 'POST', headers: wakeHeaders })).json();
    assert.equal(offlineStatus.lsConfigured, false);
    assert.equal(offlineStatus.lsConnected, false);
    rt.stateStore.upsertSession('conv-x', { userLocked: true });
    const rOfflineUnlock = await fetch(`${base}/internal/cli/lock`, { method: 'POST', headers: wakeHeaders, body: JSON.stringify({ conversationId: 'conv-x', locked: false }) });
    assert.equal(rOfflineUnlock.status, 503);
    assert.equal(rt.stateStore.getSession('conv-x')?.userLocked, true);

    // CLI rename 未真正写回（此处引擎未就绪）时必须返回非零退出码
    const cliExit = await new Promise((res) => {
      execFile(process.execPath, [resolve('lib/install-cli.mjs'), 'rename', 'conv-x'], {
        env: { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir, GEMINI_API_KEY: '' },
      }, (err, stdout) => res({ code: err ? err.code : 0, stdout }));
    });
    assert.equal(cliExit.code, 1);
    assert.match(cliExit.stdout, /provider-not-ready|ls-not-connected/);

    // 验证 --link 卸载仅移除符号链接本身，绝不删除源仓库 plugin.json
    const srcRepo = join(dir, 'fake-repo');
    const targetLink = join(dir, 'installed-link');
    mkdirSync(srcRepo, { recursive: true });
    writeFileSync(join(srcRepo, 'plugin.json'), '{"name":"agy-smart-title"}', 'utf8');
    symlinkSync(srcRepo, targetLink, process.platform === 'win32' ? 'junction' : 'dir');

    await uninstallPlugin({
      targetDir: targetLink,
      paths: started.paths,
      purgeData: false,
      notifyImpl: async () => false,
    });
    assert.equal(existsSync(targetLink), false);
    assert.equal(existsSync(join(srcRepo, 'plugin.json')), true);

    // 验证 --purge-data 拒绝清理只包含通用 config.json 的无关目录
    const foreignDir = join(dir, 'other-app');
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(join(foreignDir, 'config.json'), '{"other":true}', 'utf8');
    await assert.rejects(() => uninstallPlugin({
      targetDir: join(dir, 'nonexistent'),
      paths: { dataDir: foreignDir, runtimePath: join(foreignDir, 'sidecar-runtime.json') },
      purgeData: true,
      notifyImpl: async () => false,
    }), /拒绝清理未确认归属/);
    assert.equal(existsSync(join(foreignDir, 'config.json')), true);

    // 实体目录升级安装必须清掉旧版 MCP / PreInvocation 遗留，否则宿主仍会加载已删除的组件
    const oldInstall = join(dir, 'old-install');
    mkdirSync(join(oldInstall, 'mcp'), { recursive: true });
    mkdirSync(join(oldInstall, 'hooks'), { recursive: true });
    writeFileSync(join(oldInstall, 'mcp_config.json'), '{}', 'utf8');
    writeFileSync(join(oldInstall, 'mcp', 'server.mjs'), '', 'utf8');
    writeFileSync(join(oldInstall, 'hooks', 'pre-invocation-hook.mjs'), '', 'utf8');
    syncPluginFiles(oldInstall);
    assert.equal(existsSync(join(oldInstall, 'mcp_config.json')), false);
    assert.equal(existsSync(join(oldInstall, 'mcp')), false);
    assert.equal(existsSync(join(oldInstall, 'hooks', 'pre-invocation-hook.mjs')), false);
    assert.equal(existsSync(join(oldInstall, 'hooks', 'stop-hook.mjs')), true);
    assert.equal(existsSync(join(oldInstall, 'sidecars', 'smart_title', 'main.mjs')), true);
    assert.equal(existsSync(join(oldInstall, 'prompts', 'prefix-zh.md')), true);
    assert.equal(existsSync(join(oldInstall, 'config.example.json')), true);

    // 通过符号链接路径调用 install-cli.mjs 同样能正常执行而非静默退出 0
    const repoLink = join(dir, 'repo-link');
    symlinkSync(resolve('.'), repoLink, process.platform === 'win32' ? 'junction' : 'dir');
    const linkedCli = await new Promise((res) => {
      execFile(process.execPath, [join(repoLink, 'lib', 'install-cli.mjs'), 'rename', 'conv-x'], {
        env: { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir, GEMINI_API_KEY: '' },
      }, (err, stdout) => res({ code: err ? err.code : 0, stdout }));
    });
    assert.equal(linkedCli.code, 1);
    assert.match(linkedCli.stdout, /provider-not-ready|ls-not-connected/);
    rmSync(repoLink, { force: true });

    // 日志尾部读取：起点落在换行符之后、恰好落在 \n 上、以及落在 CRLF 的 \r 上均不得丢弃完整记录
    const logPath = join(dir, 'boundary.jsonl');
    const firstRec = JSON.stringify({ action: 'skipped', reason: 'old' }) + '\n';
    const secondRec = JSON.stringify({ action: 'updated', title: 'x'.repeat(200) }) + '\n';
    writeFileSync(logPath, firstRec + secondRec, 'utf8');
    assert.equal(readRecentActivities(logPath, 5, Buffer.byteLength(secondRec)).length, 1);
    assert.equal(readRecentActivities(logPath, 5, Buffer.byteLength(secondRec) + 1).length, 1);
    const crlfPath = join(dir, 'boundary-crlf.jsonl');
    const firstCrlf = JSON.stringify({ action: 'skipped', reason: 'old' }) + '\r\n';
    const secondCrlf = JSON.stringify({ action: 'updated', title: 'y'.repeat(120) }) + '\r\n';
    writeFileSync(crlfPath, firstCrlf + secondCrlf, 'utf8');
    assert.equal(readRecentActivities(crlfPath, 5, Buffer.byteLength(secondCrlf)).length, 1);
    assert.equal(readRecentActivities(crlfPath, 5, Buffer.byteLength(secondCrlf) + 1).length, 1);
    assert.equal(readRecentActivities(crlfPath, 5, Buffer.byteLength(secondCrlf) + 2).length, 1);
  } finally {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config disappearance blocks restarted queue drain, panel endpoints, and connectivity-test fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-disappear-'));
  const transcriptPath = join(dir, 'conv-q.jsonl');
  writeFileSync(transcriptPath, JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: '<USER_REQUEST>\n测试配置消失后绝不回落默认 Gemini\n</USER_REQUEST>',
  }) + '\n', 'utf8');
  const queueDir = join(dir, 'queue');
  mkdirSync(queueDir, { recursive: true });
  // 模拟旧版 v0.3.3 无 hadConfigFile 标记的队列项（含超时孤儿文件）与排在前面的新版 conv-a 混排，
  // 在 config.json 缺失且环境存在 GEMINI_API_KEY 时，全部会话均不得外发默认 Gemini
  writeJsonAtomic(join(queueDir, 'conv-a.json'), {
    conversationId: 'conv-a',
    transcriptPath,
    hadConfigFile: false,
    queuedAt: Date.now(),
  });
  writeJsonAtomic(join(queueDir, 'conv-z.json.processing.99999.1000'), {
    conversationId: 'conv-z',
    transcriptPath,
    queuedAt: 1000,
  });

  let modelCalls = 0;
  const rt = createSidecarRuntime({
    env: { AGY_SMART_TITLE_DATA_DIR: dir, GEMINI_API_KEY: 'AIzaAmbientKey1234' },
    uiToken: 'ui-tok',
    wakeToken: 'wake-tok',
    apiClient: {
      isConfigured: () => true,
      listConversations: async () => ({ conversations: [] }),
      getConversation: async (id) => ({ id, metadata: {}, annotations: {}, state: {} }),
      updateTitle: async () => {},
    },
    generateTitleImpl: async () => {
      modelCalls += 1;
      return { decision: 'rewrite', title: '不应生成的标题', model: 'gemini' };
    },
  });
  const started = await rt.start(0);
  const base = `http://127.0.0.1:${started.port}`;
  const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'ui-tok' };
  try {
    await rt.drainQueue();
    assert.equal(modelCalls, 0);
    // 状态、连通测试、暂停/恢复开关全部感知配置消失，且不会重新创建缺省 config.json
    const status = await (await fetch(`${base}/api/status`, { headers })).json();
    assert.equal(status.config.enabled, false);
    assert.match(status.configError, /已消失/);
    assert.equal((await fetch(`${base}/api/test`, { method: 'POST', headers, body: '{}' })).status, 400);
    assert.equal((await fetch(`${base}/api/toggle`, { method: 'POST', headers, body: JSON.stringify({ enabled: true }) })).status, 400);
    assert.equal(existsSync(join(dir, 'config.json')), false);

    // 连通测试中主模型失败期间配置被写坏：备用模型不得再发出请求
    writeJsonAtomic(join(dir, 'config.json'), {
      enabled: true,
      provider: 'openai-compatible',
      openai: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'primary', fallbackModel: 'backup' },
    });
    let testCalls = 0;
    const rtTest = createSidecarRuntime({
      env: { AGY_SMART_TITLE_DATA_DIR: dir },
      uiToken: 'ui-tok-2',
      wakeToken: 'wake-tok-2',
      generateTitleImpl: async (_cfg, _in, { onBeforeRequest }) => {
        onBeforeRequest();
        testCalls += 1;
        writeFileSync(join(dir, 'config.json'), '{ broken', 'utf8');
        onBeforeRequest();
        testCalls += 1;
        return { decision: 'rewrite', title: '不应调用备用', model: 'backup' };
      },
    });
    const started2 = await rtTest.start(0);
    try {
      const rTest = await fetch(`http://127.0.0.1:${started2.port}/api/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'ui-tok-2' },
        body: '{}',
      });
      assert.equal(rTest.status, 400);
      assert.equal(testCalls, 1);

      // L5：连通测试主模型失败期间既切换网关又删除旧 Key 文件，必须按配置变更返回 409 而非旧 Key 缺失 502
      const oldKeyFile = join(dir, 'old-gw.key');
      writeFileSync(oldKeyFile, 'sk-old-gw-key\n', 'utf8');
      writeJsonAtomic(join(dir, 'config.json'), {
        enabled: true,
        provider: 'openai-compatible',
        openai: { baseUrl: 'https://gw-a.invalid/v1', model: 'primary', fallbackModel: 'backup', apiKeyFile: oldKeyFile },
      });
      let gwCalls = 0;
      const rtSwitch = createSidecarRuntime({
        env: { AGY_SMART_TITLE_DATA_DIR: dir },
        uiToken: 'ui-tok-3',
        wakeToken: 'wake-tok-3',
        generateTitleImpl: (cfg, input, deps) => generateTitle(cfg, input, {
          ...deps,
          fetchImpl: async () => {
            gwCalls += 1;
            rmSync(oldKeyFile, { force: true });
            writeJsonAtomic(join(dir, 'config.json'), {
              enabled: true,
              provider: 'openai-compatible',
              openai: { baseUrl: 'https://gw-b.invalid/v1', model: 'primary', fallbackModel: 'backup', apiKey: 'sk-new-gw' },
            });
            return { ok: false, status: 503, text: async () => 'unavailable' };
          },
        }),
      });
      const started3 = await rtSwitch.start(0);
      try {
        const rSw = await fetch(`http://127.0.0.1:${started3.port}/api/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'ui-tok-3' },
          body: '{}',
        });
        assert.equal(rSw.status, 409);
        assert.equal(gwCalls, 1);
      } finally {
        await rtSwitch.stop();
      }
    } finally {
      await rtTest.stop();
    }
  } finally {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sidecar status probe times out hanging LS cleanly without failing CLI reachability', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-hang-'));
  const rt = createSidecarRuntime({
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    uiToken: 't',
    wakeToken: 'w',
    lsProbeTimeoutMs: 120,
    apiClient: {
      isConfigured: () => true,
      listConversations: () => new Promise(() => {}),
    },
  });
  const started = await rt.start(0);
  try {
    const t0 = Date.now();
    const res = await callSidecarCli(
      { port: started.port, wakeToken: 'w' },
      '/internal/cli/status',
      {},
      2000,
    );
    assert.equal(res.status, 200);
    assert.equal(res.data.lsConfigured, true);
    assert.equal(res.data.lsConnected, false);
    assert.match(res.data.lsError, /超时/);
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
