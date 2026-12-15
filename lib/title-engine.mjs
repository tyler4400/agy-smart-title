/**
 * 会话智能标题核心编排引擎。
 *
 * 核心职责：
 * - 串行消费更新请求，避免并发刷接口；
 * - 严格执行手动改名保护、语言策略、冷却节流与预算上限；
 * - 支持全自动追随（smart-follow）、仅补救缺陷标题（fallback-only）以及面板手动触发。
 */
import { checkProviderReadiness, collectConfigSecrets, getConfigTargetFingerprint } from './config.mjs';
import { applyTitleFormatRules, generateTitle, redactSecrets, splitTitlePrefix } from './providers.mjs';
import { resolveTranscriptPath } from './paths.mjs';
import { parseTranscriptSummary } from './transcript.mjs';

export function normalizeTitleForCompare(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

const POLARITY_GROUPS = [
  ['enable', 'disable', 'enabled', 'disabled'],
  ['allow', 'deny', 'block', 'forbid'],
  ['add', 'remove', 'delete', 'drop', 'create'],
  ['start', 'stop', 'pause', 'resume'],
  ['open', 'close', 'lock', 'unlock'],
  ['on', 'off', 'true', 'false'],
  ['开启', '关闭'],
  ['启用', '禁用', '停用'],
  ['允许', '禁止', '拒绝'],
  ['新增', '添加', '移除', '删除'],
  ['加锁', '锁定', '解锁'],
  ['加密', '解密'],
  ['升级', '降级', '回滚'],
];

function extractPolaritySignature(title) {
  const low = String(title || '').toLowerCase();
  const tokens = new Set();
  for (const group of POLARITY_GROUPS) {
    for (const word of group) {
      const matched = /^[a-z]+$/.test(word)
        ? new RegExp(`\\b${word}\\b`, 'i').test(low)
        : low.includes(word);
      if (matched) tokens.add(word);
    }
  }
  const negMatched = /\b(?:not|no|without|never)\b/i.test(low) || /[不无非没禁]/.test(low);
  if (negMatched) tokens.add('__NEG__');
  const nums = low.match(/\d+(?:\.\d+)?/g) || [];
  for (const n of nums) tokens.add(`#num:${n}`);
  return [...tokens].sort().join('|');
}

/**
 * 基于字符二元组（Dice 系数）评估新旧标题的文本接近度，
 * 并保护极性反转词（如 Enable vs Disable、开启 vs 关闭）与关键数字变动不被误吞。
 * `前缀｜标题` 格式下前缀变化（方案｜… → 实现｜…）或首次补上前缀，都代表阶段切换，直接视为不相似。
 */
export function computeTitleSimilarity(a, b) {
  const na = normalizeTitleForCompare(a);
  const nb = normalizeTitleForCompare(b);
  if (!na || !nb) return 0;
  const pa = splitTitlePrefix(a);
  const pb = splitTitlePrefix(b);
  if (pa.hasSeparator !== pb.hasSeparator) return 0;
  // 前缀只做空白与大小写规整，保留符号（C++ 与 C#、不同 Emoji 是不同前缀）
  if (pa.hasSeparator && pa.prefix.replace(/\s+/g, '').toLowerCase() !== pb.prefix.replace(/\s+/g, '').toLowerCase()) return 0;
  if (na === nb) return 1;
  if (extractPolaritySignature(a) !== extractPolaritySignature(b)) return 0;
  if (na.length < 2 || nb.length < 2) return 0;

  const counts = new Map();
  for (let i = 0; i < na.length - 1; i += 1) {
    const bg = na.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < nb.length - 1; i += 1) {
    const bg = nb.slice(i, i + 2);
    const c = counts.get(bg) || 0;
    if (c > 0) {
      overlap += 1;
      counts.set(bg, c - 1);
    }
  }
  return (2 * overlap) / ((na.length - 1) + (nb.length - 1));
}

function isUserManuallyEdited(currentTitle, lastAutoTitle) {
  // 区分「尚未建立基线 (undefined)」与「空标题解锁后建立的空基线 ('')」：后者在用户手动填入标题后也应触发锁定保护
  if (typeof lastAutoTitle !== 'string') return false;
  return String(currentTitle || '').trim() !== lastAutoTitle.trim();
}

function normalizeShortRawCompare(text) {
  return String(text || '')
    .trim()
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * 判断当前标题是否属于“首句原文直接兜底”的未提炼标题。
 * 短标题只去首尾标点并压缩空白后比对（保留中间的 ｜ 等结构符号，防止「实现｜登录功能」被误认成「实现登录功能」）。
 */
export function isRawFirstMessageTitle(currentTitle, firstUserMessage) {
  const cur = String(currentTitle || '').trim();
  const first = String(firstUserMessage || '').trim();
  if (!cur || !first) return false;
  const sCur = normalizeShortRawCompare(cur);
  const sFirst = normalizeShortRawCompare(first);
  if (!sCur || !sFirst) return false;
  if (sCur === sFirst) return true;
  if (cur.length < 24) return false;
  const nCur = normalizeTitleForCompare(cur);
  const nFirst = normalizeTitleForCompare(first);
  if (!nCur || !nFirst) return false;
  return nFirst.startsWith(nCur.slice(0, Math.min(20, nCur.length)));
}

class PreRequestAbortError extends Error {
  constructor(reason, detail = '') {
    super(detail || reason);
    this.isPreRequestAbort = true;
    this.reason = reason;
    this.detail = detail;
  }
}

export class TitleEngine {
  constructor({
    getConfig,
    getConfigState,
    stateStore,
    apiClient,
    getPromptRules = () => ({ source: 'default', path: '', rules: '', error: '' }),
    getConfigError = () => '',
    generateTitleImpl = generateTitle,
    env = process.env,
    nowFn = Date.now,
  }) {
    // 优先使用单次原子读取的 getConfigState（返回 { config, exists, error }），杜绝 config 与 error 分两次读取的竞态
    this.getConfigState = getConfigState || (() => ({ config: getConfig(), exists: true, error: getConfigError() }));
    this.seenConfigFile = false;
    try {
      if (this.getConfigState().exists) this.seenConfigFile = true;
    } catch {}
    this.stateStore = stateStore;
    this.apiClient = apiClient;
    this.getPromptRules = getPromptRules;
    this.lastPromptError = '';
    this.generateTitleImpl = generateTitleImpl;
    this.env = env;
    this.now = nowFn;
    this.serialChain = Promise.resolve();
    this.inFlightCount = 0;
    this.inFlightWrites = new Map();
  }

  /**
   * 检查或等待指定会话正在执行的宿主标题写回，避免解锁在写回启动空窗期把旧标题写成基线。
   */
  hasInFlightWrite(conversationId) {
    return this.inFlightWrites.has(conversationId);
  }

  async waitForInFlightWrite(conversationId) {
    const pending = this.inFlightWrites.get(conversationId);
    if (pending) await pending;
  }

  #readConfigSnapshot(requireConfigFile = false) {
    const snap = this.getConfigState();
    if (snap.exists) this.seenConfigFile = true;
    if (snap.error) {
      return { ...snap, abort: { action: 'skipped', reason: snap.errorCode || 'config-invalid', detail: snap.error } };
    }
    if (!snap.exists && (requireConfigFile || this.seenConfigFile)) {
      return {
        ...snap,
        abort: { action: 'skipped', reason: 'config-missing', detail: 'config.json 已消失，为避免回落默认外部引擎已暂停执行' },
      };
    }
    return { ...snap, abort: null };
  }

  /**
   * 将任务排入全局串行队列，保证任何时刻最多只有一个模型请求在执行。
   */
  enqueue(taskFn) {
    const run = this.serialChain.then(async () => {
      this.inFlightCount += 1;
      try {
        return await taskFn();
      } finally {
        this.inFlightCount -= 1;
      }
    });
    this.serialChain = run.catch(() => {});
    return run;
  }

  /**
   * 优雅关停前等待在途串行任务完成（带上限超时防止无限挂起）。
   */
  async waitForIdle(timeoutMs = 5000) {
    await Promise.race([
      this.serialChain,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /**
   * 评估并按需更新单个会话标题。
   * @param {object} req
   * @param {string} req.conversationId
   * @param {string} [req.transcriptPath]
   * @param {boolean} [req.force=false] 用户在界面手动点「立即重命名」时为 true
   * @param {string} [req.trigger='stop-hook']
   */
  processConversation(req) {
    // 入队时记录配置文件是否存在（包含 Stop Hook 持久化队列里的标记）；若排队或重启期间文件消失，禁止悄悄回落到默认外部引擎
    const hadConfigAtEnqueue = Boolean(req?.hadConfigFile || this.getConfigState().exists);
    if (hadConfigAtEnqueue) this.seenConfigFile = true;
    return this.enqueue(() => this.#processSingle({ ...req, hadConfigAtEnqueue }));
  }

  /**
   * 读取当前生效的命名规范；promptFile 读取失败时仅在错误内容变化时记一条活动日志，避免每轮刷屏。
   */
  #resolvePromptRules(config, cid, trigger) {
    const promptRules = this.getPromptRules(config);
    if (promptRules.error && promptRules.error !== this.lastPromptError) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'warning', reason: 'prompt-file-fallback', detail: promptRules.error });
    }
    this.lastPromptError = promptRules.error || '';
    return promptRules;
  }

  async #processSingle({ conversationId, transcriptPath, force = false, trigger = 'stop-hook', hadConfigAtEnqueue = false }) {
    const cid = String(conversationId || '').trim();
    if (!cid) return { action: 'skipped', reason: 'missing-conversation-id' };

    const snap = this.#readConfigSnapshot(hadConfigAtEnqueue);
    if (snap.abort) return snap.abort;
    const config = snap.config;
    if (!force && !config.enabled) {
      return { action: 'skipped', reason: 'disabled' };
    }

    const readiness = checkProviderReadiness(config, this.env);
    if (!readiness.ready) {
      return { action: 'skipped', reason: 'provider-not-ready', detail: readiness.reason };
    }

    if (!this.apiClient.isConfigured()) {
      return { action: 'skipped', reason: 'ls-not-connected' };
    }

    // 1. 首次异步读取宿主前先记录会话 revision，防止等待首次 getConversation 期间发生解锁导致后续误锁
    const getSessionRev = () => (typeof this.stateStore.getSessionRevision === 'function'
      ? this.stateStore.getSessionRevision(cid)
      : 0);
    const sessionRevAtStart = getSessionRev();

    let conv;
    try {
      conv = await this.apiClient.getConversation(cid);
    } catch (err) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'get-conversation-failed', detail: err.message });
      return { action: 'error', reason: 'get-conversation-failed', detail: err.message };
    }

    // 跳过子代理会话，避免给后台子任务浪费请求
    if (conv?.metadata?.parentConversationId) {
      return { action: 'skipped', reason: 'subagent-conversation' };
    }

    const currentTitle = String(conv?.annotations?.title || '').trim();
    const prev = this.stateStore.getSession(cid);

    // 2. 手动改名保护：精确比对当前标题与上次自动写入值（含空标题解锁建立的空基线），偏离即永久锁定；
    // 若首次等待宿主期间已有并发解锁/加锁/改名变更了会话状态，直接放弃过期任务避免误锁
    if (!force) {
      if (prev?.userLocked) {
        return { action: 'skipped', reason: 'user-locked', currentTitle };
      }
      if (getSessionRev() !== sessionRevAtStart) {
        return { action: 'skipped', reason: 'session-state-changed', currentTitle };
      }
      if (isUserManuallyEdited(currentTitle, prev?.lastAutoTitle)) {
        this.stateStore.upsertSession(cid, { userLocked: true });
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'user-edited-locked', currentTitle });
        return { action: 'skipped', reason: 'user-edited-locked', currentTitle };
      }
    }

    // 3. 解析 transcript 摘录（fallback-only 首次核验独立封顶 4000 字，兼顾首轮完整发送与长老会话控费）
    const resolvedTranscript = resolveTranscriptPath(cid, transcriptPath, this.env);
    if (!resolvedTranscript) {
      return { action: 'skipped', reason: 'transcript-not-found' };
    }

    // 仅将 autoUpdateCount > 0 或 fallbackChecked 视为已完成起名/核验，与手改比对基线 lastAutoTitle 彻底分离
    const isCompleted = Boolean((prev?.autoUpdateCount || 0) > 0 || prev?.fallbackChecked);
    const isFallbackFirstCheck = Boolean(
      !force
      && config.updateMode === 'fallback-only'
      && currentTitle
      && !isCompleted,
    );
    const effectiveMaxChars = isFallbackFirstCheck
      ? (config.maxTranscriptChars > 0 ? Math.min(config.maxTranscriptChars, 4000) : 4000)
      : config.maxTranscriptChars;

    let summary;
    try {
      summary = parseTranscriptSummary(resolvedTranscript, {
        includeAssistantReply: config.includeAssistantReply,
        maxTranscriptChars: effectiveMaxChars,
      });
    } catch (err) {
      return { action: 'error', reason: 'transcript-parse-failed', detail: err.message };
    }

    if (summary.userTurns <= 0 || !summary.excerpt) {
      return { action: 'skipped', reason: 'empty-transcript' };
    }

    // 4. 目标语种直接透传用户配置（auto / zh-CN / en），由模型基于对话自然判断全语种
    const targetLanguage = config.language;
    const isMissingTitle = !currentTitle;
    // 本插件已成功写入且未被改动的标题，不再因短句巧合重新认作宿主兜底标题
    const isPluginGeneratedTitle = Boolean(isCompleted && prev?.lastAutoTitle && currentTitle === prev.lastAutoTitle);
    const isRawFallback = !isPluginGeneratedTitle && isRawFirstMessageTitle(currentTitle, summary.firstUserMessage);
    // fallback-only 模式下对尚未核验过的已有宿主标题做且仅做一次模型核验，实现全语种零盲区纠偏
    const needsRescue = isMissingTitle || isRawFallback || isFallbackFirstCheck;

    // 5. 自动触发时的策略闸门（严格遵循用户透明配置的节流、单会话上限与全局预算）
    const minIntervalMs = config.minIntervalSec * 1000;
    const maxSessionUpdates = config.maxAutoUpdatesPerSession;
    const maxPerHour = config.maxCallsPerHour;
    const maxPerDay = config.maxCallsPerDay;

    if (!force) {
      if (config.updateMode === 'fallback-only' && !needsRescue) {
        return { action: 'skipped', reason: 'already-has-title', currentTitle };
      }
      const autoCount = prev?.autoUpdateCount || 0;
      if (!isMissingTitle && maxSessionUpdates > 0 && autoCount >= maxSessionUpdates) {
        return { action: 'skipped', reason: 'session-update-cap', autoCount };
      }
      if (!needsRescue && prev?.lastContentHash === summary.contentHash) {
        return { action: 'skipped', reason: 'content-unchanged' };
      }
      const elapsed = this.now() - (prev?.lastAttemptAt || 0);
      // 首次空标题可免冷却立即补救；但若已有过尝试（例如上游 429/超时失败），必须遵守退避冷却
      const retryBackoffMs = isMissingTitle ? Math.min(minIntervalMs, 60_000) : minIntervalMs;
      if (prev?.lastAttemptAt && elapsed < retryBackoffMs) {
        return { action: 'skipped', reason: 'cooldown-throttled', remainingSec: Math.ceil((retryBackoffMs - elapsed) / 1000) };
      }
      const budgetDeny = this.stateStore.checkBudget(maxPerHour, maxPerDay);
      if (budgetDeny) {
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: budgetDeny });
        return { action: 'skipped', reason: budgetDeny };
      }
    }

    // 6. 发起请求前再复查一次配置快照（防止等待 LS 期间配置损坏、消失、切换引擎或更换网关/凭据来源）；
    // 每次实际 HTTP 请求前（含降档重试与备用模型）同样复查，配置拦截不扣除预算
    const startFingerprint = getConfigTargetFingerprint(config);
    const verifyLiveConfigBeforeRequest = () => {
      const live = this.#readConfigSnapshot(hadConfigAtEnqueue);
      if (live.abort) return live.abort;
      if (!force && !live.config.enabled) return { action: 'skipped', reason: 'disabled' };
      if (live.config.provider !== config.provider) return { action: 'skipped', reason: 'provider-changed' };
      if (getConfigTargetFingerprint(live.config) !== startFingerprint) {
        return { action: 'skipped', reason: 'config-changed', detail: '执行期间引擎目标或凭据来源已变更，已取消旧请求' };
      }
      return null;
    };
    const preCallAbort = verifyLiveConfigBeforeRequest();
    if (preCallAbort) return preCallAbort;

    const nowMs = this.now();
    this.stateStore.upsertSession(cid, {
      baselineTitle: prev?.baselineTitle ?? currentTitle,
      lastAttemptAt: nowMs,
    });

    let recordedHttpCalls = 0;
    const onCheckConfig = () => {
      const liveAbort = verifyLiveConfigBeforeRequest();
      if (liveAbort) throw new PreRequestAbortError(liveAbort.reason, liveAbort.detail);
    };
    const onBeforeRequest = () => {
      onCheckConfig();
      if (!force) {
        const deny = this.stateStore.checkBudget(maxPerHour, maxPerDay);
        if (deny) throw new PreRequestAbortError(deny);
      }
      recordedHttpCalls += 1;
      this.stateStore.recordModelCall();
    };

    const promptRules = this.#resolvePromptRules(config, cid, trigger);
    const formatRules = {
      separatorNormalize: Boolean(config.separatorNormalize),
      stripCjkLatinSpace: Boolean(config.stripCjkLatinSpace),
      bannedPrefixes: Array.isArray(config.bannedPrefixes) ? config.bannedPrefixes : [],
    };
    const currentFormatted = currentTitle ? applyTitleFormatRules(currentTitle, formatRules) : { title: '', error: '' };
    const currentHasSeparator = currentTitle ? splitTitlePrefix(currentTitle).hasSeparator : false;
    // 以下场景禁止模型偷懒返回 <keep/>，必须重新生成合规标题：
    // 1) 现有标题命中禁用前缀等格式错误；
    // 2) 开启了 separatorNormalize（期望 前缀｜标题），但现有标题连 | / ｜ 分隔符都没有；
    // 3) 启用了自定义命名规范且本会话从未被插件起名，宿主自带的初始无分隔符标题不得被 <keep/> 放行。
    const disallowKeep = Boolean(
      currentTitle
      && (
        currentFormatted.error
        || (config.separatorNormalize && !currentHasSeparator)
        || (!isCompleted && promptRules.rules && !currentHasSeparator)
      ),
    );
    const currentNeedsFormatFix = Boolean(
      currentTitle && (disallowKeep || currentFormatted.title !== currentTitle),
    );
    const needsFallbackReview = Boolean(isFallbackFirstCheck && !isRawFallback && !disallowKeep);
    const keepMode = disallowKeep
      ? 'none'
      : (needsFallbackReview
        ? 'review'
        : (!force && config.updateMode === 'smart-follow' && currentTitle && !isRawFallback ? 'follow' : 'none'));

    // 请求前先快照一份凭据集合，防止请求期间密钥轮换导致旧密钥脱敏失效
    const taskSecrets = collectConfigSecrets(config, this.env);

    let generated;
    try {
      generated = await this.generateTitleImpl(config, {
        excerpt: summary.excerpt,
        targetLanguage,
        titleLength: config.titleLength,
        currentTitle: keepMode === 'none' ? '' : currentTitle,
        keepMode,
        customRules: promptRules.rules,
      }, { env: this.env, onCheckConfig, onBeforeRequest });
      // 兼容测试注入的 mock 实现未触发 onBeforeRequest 时至少记 1 笔
      if (recordedHttpCalls === 0) this.stateStore.recordModelCall();
    } catch (err) {
      if (err?.isPreRequestAbort) {
        if (err.reason === 'hourly-budget-exceeded' || err.reason === 'daily-budget-exceeded') {
          this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: err.reason });
        }
        return { action: 'skipped', reason: err.reason, ...(err.detail ? { detail: err.detail } : {}) };
      }
      if (recordedHttpCalls === 0 && !err?.noRequestSent) this.stateStore.recordModelCall();
      const safeDetail = redactSecrets(err?.message || String(err), [...taskSecrets, ...collectConfigSecrets(config, this.env)]);
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'model-call-failed', detail: safeDetail });
      return { action: 'error', reason: 'model-call-failed', detail: safeDetail };
    }

    const isKeepDecision = Boolean(keepMode !== 'none' && generated.decision === 'keep');
    const nextTitle = isKeepDecision ? '' : String(generated.title || '').trim();
    if (!isKeepDecision && !nextTitle) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'empty-title-output' });
      return { action: 'error', reason: 'empty-title-output' };
    }

    // 7. 写回前严格复查：先复读宿主最新标题（失败则安全跳过不强写），再在同步临界区用单次快照复查配置与用户锁
    if (force) {
      const liveAbort = verifyLiveConfigBeforeRequest();
      if (liveAbort) return liveAbort;
    } else {
      let freshConv;
      try {
        freshConv = await this.apiClient.getConversation(cid);
      } catch (err) {
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'recheck-failed', detail: err.message });
        return { action: 'skipped', reason: 'recheck-failed', detail: err.message };
      }
      const liveAbort = verifyLiveConfigBeforeRequest();
      if (liveAbort) return liveAbort;
      const latestSession = this.stateStore.getSession(cid);
      if (latestSession?.userLocked) {
        return { action: 'skipped', reason: 'user-locked', currentTitle };
      }
      const freshTitle = String(freshConv?.annotations?.title || '').trim();
      // 模型执行或复读宿主期间若有并发解锁/改名更新了锁/基线，放弃过期自动任务，绝不把刚解锁的会话重新锁定
      if (getSessionRev() !== sessionRevAtStart) {
        return { action: 'skipped', reason: 'session-state-changed', currentTitle: freshTitle };
      }
      if (freshTitle !== currentTitle) {
        this.stateStore.upsertSession(cid, { userLocked: true });
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'user-edited-locked', currentTitle: freshTitle });
        return { action: 'skipped', reason: 'user-edited-locked', currentTitle: freshTitle };
      }
    }

    // fallback-only 首次核验/补救模式不做 0.72 防抖；
    // 当现有标题本身不符合格式规整规则（缺前缀分隔符、半角 |、中英文多余空格、禁用前缀）时也不得被防抖吞掉
    const isExactSame = Boolean(!force && !isKeepDecision && currentTitle && currentTitle === nextTitle);
    const isNearlySame = Boolean(
      !force
      && !isKeepDecision
      && !isRawFallback
      && !isFallbackFirstCheck
      && !currentNeedsFormatFix
      && currentTitle
      && computeTitleSimilarity(currentTitle, nextTitle) >= 0.72,
    );
    if (isKeepDecision || isExactSame || isNearlySame) {
      let skipReason = 'same-title';
      if (isKeepDecision) skipReason = keepMode === 'review' ? 'fallback-kept' : 'follow-kept';
      this.stateStore.upsertSession(cid, {
        lastContentHash: summary.contentHash,
        lastAutoTitle: prev?.lastAutoTitle || currentTitle,
        // 首次核验或首句兜底经过模型生成且结果与原标题相同时，同样标记已完成核验，避免后续每轮重复调用
        ...(isFallbackFirstCheck || isRawFallback ? { fallbackChecked: true } : {}),
      });
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: skipReason, currentTitle, model: generated.model });
      return { action: 'skipped', reason: skipReason, title: currentTitle };
    }

    // 8. 通过官方公开接口写回新标题（登记在途写入屏障，让并发解锁等待本次落盘后再读宿主最新标题）
    const revBeforeWrite = getSessionRev();
    let finishWrite;
    const writeDone = new Promise((resolvePromise) => { finishWrite = resolvePromise; });
    this.inFlightWrites.set(cid, writeDone);
    try {
      try {
        await this.apiClient.updateTitle(cid, nextTitle);
      } catch (err) {
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'update-title-failed', detail: err.message });
        return { action: 'error', reason: 'update-title-failed', detail: err.message };
      }

      const latestBeforeSave = this.stateStore.getSession(cid);
      const autoUpdateCount = force ? (latestBeforeSave?.autoUpdateCount || 0) : (latestBeforeSave?.autoUpdateCount || 0) + 1;
      // 若写回响应返回前发生过并发解锁/加锁，保留并发操作写入的新基线 lastAutoTitle 与锁状态，不拿旧任务覆盖
      const stateChangedDuringWrite = getSessionRev() !== revBeforeWrite || (!force && getSessionRev() !== sessionRevAtStart);
      this.stateStore.upsertSession(cid, {
        ...(stateChangedDuringWrite ? {} : { lastAutoTitle: nextTitle }),
        lastContentHash: summary.contentHash,
        lastUpdatedAt: this.now(),
        autoUpdateCount,
        // 强制重命名是一次性操作，保留写回时刻的最新锁状态，不覆盖执行期间用户新加的锁；解锁请用解锁操作
        userLocked: Boolean(latestBeforeSave?.userLocked),
        fallbackChecked: true,
        lastModel: generated.model,
      });
    } finally {
      if (this.inFlightWrites.get(cid) === writeDone) this.inFlightWrites.delete(cid);
      finishWrite();
    }
    this.stateStore.appendActivity({
      conversationId: cid,
      trigger,
      action: 'updated',
      previousTitle: currentTitle,
      title: nextTitle,
      model: generated.model,
      provider: config.provider,
      promptSource: promptRules.source,
    });

    return {
      action: 'updated',
      previousTitle: currentTitle,
      title: nextTitle,
      model: generated.model,
    };
  }
}
