/**
 * Smart Title 官方 Sidecar 守护进程与 Aux Pane 极简状态面板服务端。
 *
 * 设计缘由：
 * - 宿主启动时自动拉起 Sidecar 并注入官方 ANTIGRAVITY_LS_ADDRESS、ANTIGRAVITY_CSRF_TOKEN、
 *   ANTIGRAVITY_SIDECAR_WEB_PORT 与 ANTIGRAVITY_SIDECAR_UI_TOKEN；
 * - 后端负责「消费 Stop Hook 队列」与「只读状态 + 极简运维面板」，配置全部在本地 config.json 与 .md 文件中维护；
 * - 命令行运维（lib/install-cli.mjs）通过 sidecar-runtime.json 中的本地 wakeToken 调用 /internal/cli/*；
 * - 全链路零外部 npm 依赖，只调用官方公开 ConversationService 接口。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkProviderReadiness,
  collectConfigSecrets,
  getConfigTargetFingerprint,
  loadConfigDetailed,
  resolvePromptRules,
  setEnabledFlag,
  toPublicConfig,
} from '../../lib/config.mjs';
import { ConversationApiClient } from '../../lib/conversation-api.mjs';
import { ensureDir, getDataPaths, isSafeConversationId, queueItemImpliesConfigFile, readJsonSafe, writeJsonAtomic } from '../../lib/paths.mjs';
import { generateTitle, redactSecrets } from '../../lib/providers.mjs';
import { isLoopbackHost, resolveProxyForUrl } from '../../lib/proxy-fetch.mjs';
import { StateStore, readRecentActivities } from '../../lib/state.mjs';
import { TitleEngine } from '../../lib/title-engine.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(SCRIPT_DIR, 'ui.html');
const LOGO_SVG_PATH = join(SCRIPT_DIR, '..', '..', 'assets', 'logo.svg');
const PKG_VERSION = readJsonSafe(join(SCRIPT_DIR, '..', '..', 'package.json'), {})?.version || '0.0.0';
const RECENT_ACTIVITY_LIMIT = 20;

const SAMPLE_EXCERPT_ZH = JSON.stringify({
  totalUserTurns: 1,
  recent: [
    { role: 'user', text: '我的桌面端应用启动报错 fetch failed bad port，帮忙排查一下。' },
    { role: 'assistant', text: '定位到本机动态端口段偏低，随机端口撞上了 Node fetch 禁止端口列表，建议恢复默认高端口段。' },
  ],
});
const SAMPLE_EXCERPT_EN = JSON.stringify({
  totalUserTurns: 1,
  recent: [
    { role: 'user', text: 'My desktop app crashed on startup with fetch failed bad port.' },
    { role: 'assistant', text: 'Found the dynamic port range colliding with the Node fetch bad port list.' },
  ],
});

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function readBodyJson(req, maxBytes = 64 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy(new Error('请求体超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

function isAllowedLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return true;
  try {
    const parsed = new URL(`http://${raw}`);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 构建可独立测试的 Sidecar 运行实例。
 */
export function createSidecarRuntime({
  env = process.env,
  apiClient,
  generateTitleImpl = generateTitle,
  uiToken = env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  wakeToken = randomBytes(16).toString('hex'),
  lsProbeTimeoutMs = 2000,
  nowFn = Date.now,
} = {}) {
  const paths = getDataPaths(env);
  ensureDir(paths.dataDir);
  ensureDir(paths.queueDir);

  // 显式传空串，避免 undefined 触发 ConversationApiClient 默认参数回落到 process.env（测试或嵌入式运行时会串到真实宿主）
  const client = apiClient || new ConversationApiClient({
    address: env.ANTIGRAVITY_LS_ADDRESS || '',
    csrfToken: env.ANTIGRAVITY_CSRF_TOKEN || '',
  });
  const stateStore = new StateStore(paths.statePath, paths.logPath, nowFn);
  // 统一在 Sidecar 配置入口维护配置存在性保护：曾存在过的 config.json 一旦消失，状态/测试/开关/生成全部暂停，不悄悄回落默认外部引擎
  let seenConfigFile = existsSync(paths.configPath);
  const getConfigState = () => {
    const snap = loadConfigDetailed(paths.configPath);
    if (snap.exists) {
      seenConfigFile = true;
      return snap;
    }
    if (!seenConfigFile) scanQueueForConfigHistory();
    if (seenConfigFile) {
      return {
        config: { ...snap.config, enabled: false },
        exists: false,
        errorCode: 'config-missing',
        error: 'config.json 已消失，为避免回落默认外部引擎已暂停；请恢复 config.json 或重启 Sidecar',
      };
    }
    return snap;
  };
  const getPromptRules = (config) => resolvePromptRules(config, env);
  const engine = new TitleEngine({
    getConfigState,
    stateStore,
    apiClient: client,
    getPromptRules,
    generateTitleImpl,
    env,
    nowFn,
  });

  // 安全策略：仅当收到宿主注入（或测试显式提供）的 UI_TOKEN 时开放 Web UI 与管理 API，绝不把自造令牌暴露在无鉴权首页
  const normalizedUiToken = String(uiToken || '').trim();
  const hasUiAuth = Boolean(normalizedUiToken);
  const instanceToken = `${process.pid}:${nowFn()}:${randomBytes(4).toString('hex')}`;
  const lockSeqByCid = new Map();
  let drainingQueue = false;
  let stopping = false;

  // 扫描队列目录（含 .processing.* 孤儿文件及旧版无标记队列项），只要任一有效待处理项表明曾有 config.json，立即激活配置消失保护
  function scanQueueForConfigHistory() {
    if (seenConfigFile) return;
    try {
      if (!existsSync(paths.queueDir)) return;
      for (const name of readdirSync(paths.queueDir)) {
        if (!name.includes('.json')) continue;
        if (queueItemImpliesConfigFile(readJsonSafe(join(paths.queueDir, name), null))) {
          seenConfigFile = true;
          return;
        }
      }
    } catch {}
  }

  // 仅回收超时超过 90 秒的僵尸 .processing.* 文件，避免热重载窗口期抢占旧实例仍在处理的活跃任务
  const STALE_PROCESSING_MS = 90_000;
  function recoverOrphanQueueFiles() {
    try {
      const now = nowFn();
      const files = readdirSync(paths.queueDir).filter((name) => name.includes('.json.processing.'));
      for (const name of files) {
        const match = name.match(/^(.+\.json)\.processing\.(\d+)\.(\d+)$/);
        if (!match) continue;
        const claimedAt = Number.parseInt(match[3], 10);
        if (Number.isFinite(claimedAt) && (now - claimedAt) < STALE_PROCESSING_MS) continue;
        const original = join(paths.queueDir, match[1]);
        const orphan = join(paths.queueDir, name);
        try {
          const orphanItem = readJsonSafe(orphan, null);
          const orphanHadConfig = queueItemImpliesConfigFile(orphanItem);
          if (orphanHadConfig) seenConfigFile = true;
          if (existsSync(original)) {
            if (orphanHadConfig) {
              const origItem = readJsonSafe(original, null);
              if (origItem && !queueItemImpliesConfigFile(origItem)) {
                writeJsonAtomic(original, { ...origItem, hadConfigFile: true });
              }
            }
            unlinkSync(orphan);
          } else {
            renameSync(orphan, original);
          }
        } catch {}
      }
    } catch {}
  }

  async function drainQueue() {
    if (drainingQueue || stopping) return;
    drainingQueue = true;
    try {
      ensureDir(paths.queueDir);
      // 消费整批队列前先扫描所有文件的 hadConfigFile 证据，避免按字母序先跑其他会话绕过配置消失保护
      scanQueueForConfigHistory();
      const files = readdirSync(paths.queueDir)
        .filter((name) => name.endsWith('.json'))
        .sort();
      for (const name of files) {
        if (stopping) break;
        const full = join(paths.queueDir, name);
        const claimed = `${full}.processing.${process.pid}.${nowFn()}`;
        try {
          renameSync(full, claimed);
        } catch {
          continue;
        }
        try {
          const item = readJsonSafe(claimed, null);
          const itemHadConfig = queueItemImpliesConfigFile(item);
          if (itemHadConfig) seenConfigFile = true;
          if (item?.conversationId) {
            await engine.processConversation({
              conversationId: item.conversationId,
              transcriptPath: item.transcriptPath || '',
              hadConfigFile: itemHadConfig,
              force: false,
              trigger: 'stop-hook',
            });
          }
        } finally {
          try { unlinkSync(claimed); } catch {}
        }
      }
    } catch (err) {
      console.error(`[agy-smart-title] queue drain error: ${err.message}`);
    } finally {
      drainingQueue = false;
    }
  }

  async function probeLs() {
    let timer = null;
    try {
      await Promise.race([
        client.listConversations({ pageSize: 1, includeArchived: false, timeoutMs: lsProbeTimeoutMs }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`LS 健康探测超时 (${lsProbeTimeoutMs}ms)`)), lsProbeTimeoutMs);
          timer.unref?.();
        }),
      ]);
      return { connected: true, error: '' };
    } catch (err) {
      return { connected: false, error: err?.message || String(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function buildStatus() {
    const { config, exists: configExists, error: configError } = getConfigState();
    if (configExists) engine.seenConfigFile = true;
    const section = config.provider === 'gemini-api' ? config.gemini : config.openai;
    let detectedProxy = '';
    try {
      const sampleUrl = section.baseUrl || (config.provider === 'gemini-api'
        ? 'https://generativelanguage.googleapis.com'
        : 'https://api.openai.com');
      const resolved = await resolveProxyForUrl(sampleUrl, {
        proxyMode: config.proxyMode,
        proxyUrl: config.proxyUrl,
        env,
      });
      if (resolved) detectedProxy = `${resolved.protocol}//${resolved.host}`;
    } catch {}

    const prompt = getPromptRules(config);
    // isConfigured 只说明宿主注入了地址与 CSRF 令牌，再用独立短超时的轻量 ListConversations 确认 LS 真实可达
    const lsConfigured = client.isConfigured();
    const lsProbe = lsConfigured
      ? await probeLs()
      : { connected: false, error: '缺少 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN' };
    const lsConnected = lsProbe.connected;
    const lsError = lsProbe.error;
    return {
      ok: true,
      version: PKG_VERSION,
      lsConfigured,
      lsConnected,
      lsError,
      inFlight: engine.inFlightCount > 0,
      configPath: paths.configPath,
      configExists,
      configError,
      readiness: checkProviderReadiness(config, env),
      detectedProxy,
      config: toPublicConfig(config, env),
      prompt: { source: prompt.source, path: prompt.path, error: prompt.error, chars: prompt.rules.length },
      budget: stateStore.getBudgetSnapshot(),
      activities: readRecentActivities(paths.logPath, RECENT_ACTIVITY_LIMIT),
      dataDir: paths.dataDir,
    };
  }

  /**
   * 用固定示例摘录真实调用一次当前引擎（含生效的命名规范），验证 Key、网络、代理与输出协议；不计入预算。
   */
  async function runConnectivityTest() {
    const { config, error: configError } = getConfigState();
    if (configError) return { status: 400, body: { ok: false, error: configError } };
    const readiness = checkProviderReadiness(config, env);
    if (!readiness.ready) {
      return { status: 400, body: { ok: false, code: readiness.code, error: readiness.reason } };
    }
    const prompt = getPromptRules(config);
    const startFingerprint = getConfigTargetFingerprint(config);
    const testSecrets = collectConfigSecrets(config, env);
    const onCheckConfig = () => {
      const live = getConfigState();
      if (live.error) {
        const err = new Error(live.error);
        err.noRequestSent = true;
        err.statusCode = 400;
        throw err;
      }
      if (getConfigTargetFingerprint(live.config) !== startFingerprint) {
        const err = new Error('测试期间配置已变更，已中止本次连通测试');
        err.noRequestSent = true;
        err.statusCode = 409;
        throw err;
      }
    };
    const t0 = nowFn();
    let result;
    try {
      result = await generateTitleImpl(config, {
        excerpt: config.language === 'en' ? SAMPLE_EXCERPT_EN : SAMPLE_EXCERPT_ZH,
        targetLanguage: config.language,
        titleLength: config.titleLength,
        customRules: prompt.rules,
      }, { env, onCheckConfig, onBeforeRequest: onCheckConfig });
    } catch (err) {
      const status = err?.noRequestSent && (err.statusCode === 400 || err.statusCode === 409) ? err.statusCode : 502;
      return {
        status,
        body: { ok: false, error: redactSecrets(err?.message || String(err), [...testSecrets, ...collectConfigSecrets(config, env)]) },
      };
    }
    return {
      status: 200,
      body: {
        ok: true,
        title: result.title,
        model: result.model,
        usedFallback: Boolean(result.usedFallback),
        durationMs: nowFn() - t0,
        promptSource: prompt.source,
        promptError: prompt.error,
      },
    };
  }

  async function runRename(cid) {
    if (!isSafeConversationId(cid)) return { status: 400, body: { ok: false, error: '缺少或非法的 conversationId' } };
    const { error: configError } = getConfigState();
    if (configError) return { status: 400, body: { ok: false, error: configError } };
    const result = await engine.processConversation({ conversationId: cid, force: true, trigger: 'manual-ui' });
    if (result.reason === 'config-invalid' || result.reason === 'config-missing') {
      return { status: 400, body: { ok: false, error: result.detail || result.reason, result, budget: stateStore.getBudgetSnapshot() } };
    }
    return {
      status: result.action === 'error' ? 500 : 200,
      body: { ok: result.action !== 'error', result, budget: stateStore.getBudgetSnapshot() },
    };
  }

  async function runLock(cid, locked) {
    if (!isSafeConversationId(cid)) return { status: 400, body: { ok: false, error: '缺少或非法的 conversationId' } };
    if (typeof locked !== 'boolean') return { status: 400, body: { ok: false, error: '缺少布尔字段 locked' } };
    const seq = (lockSeqByCid.get(cid) || 0) + 1;
    lockSeqByCid.set(cid, seq);
    const patch = { userLocked: locked };
    // 解锁时先等待该会话在途的宿主写回结束，再读取最新真实标题作为手改比对基线；
    // 读完后在同步临界区内同时核对锁序号、会话 revision 与是否有新启动的在途写回（有则等写回落盘后重读），
    // 彻底消除「解锁读到旧标题 -> 写回随后落盘」的空窗。
    if (!locked) {
      if (!client.isConfigured()) {
        return { status: 503, body: { ok: false, error: 'Sidecar 未连接宿主服务，无法读取当前标题，已保留锁定状态' } };
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await engine.waitForInFlightWrite(cid);
        if (lockSeqByCid.get(cid) !== seq) {
          return { status: 409, body: { ok: false, error: '解锁期间会话标题或锁定状态已变更，已放弃过期请求' } };
        }
        const revBeforeRead = stateStore.getSessionRevision(cid);
        let fresh;
        try {
          fresh = await client.getConversation(cid);
        } catch (err) {
          return { status: 502, body: { ok: false, error: `读取最新会话标题失败，已保留锁定状态：${err.message}` } };
        }
        if (!fresh || typeof fresh !== 'object' || fresh.id !== cid) {
          return { status: 502, body: { ok: false, error: '宿主返回的会话数据无效或会话 ID 不匹配，已保留锁定状态' } };
        }
        if (lockSeqByCid.get(cid) !== seq || stateStore.getSessionRevision(cid) !== revBeforeRead) {
          return { status: 409, body: { ok: false, error: '解锁期间会话标题或锁定状态已变更，已放弃过期请求' } };
        }
        if (engine.hasInFlightWrite(cid)) {
          if (attempt === 2) {
            return { status: 409, body: { ok: false, error: '解锁期间会话正在写回标题，请稍后重试' } };
          }
          continue;
        }
        patch.lastAutoTitle = String(fresh?.annotations?.title || '').trim();
        stateStore.upsertSession(cid, patch);
        return { status: 200, body: { ok: true, conversationId: cid, userLocked: false } };
      }
    }
    stateStore.upsertSession(cid, patch);
    return { status: 200, body: { ok: true, conversationId: cid, userLocked: locked } };
  }

  async function listRecentConversations() {
    if (!client.isConfigured()) return { ok: true, conversations: [], lsConnected: false };
    const listRes = await client.listConversations({ pageSize: 20, includeArchived: false });
    const rawList = Array.isArray(listRes?.conversations) ? listRes.conversations : [];
    const conversations = rawList
      .filter((conv) => !conv?.metadata?.parentConversationId)
      .map((conv) => {
        const session = stateStore.getSession(conv.id);
        return {
          id: conv.id,
          title: String(conv?.annotations?.title || '').trim(),
          updateTime: conv?.state?.updateTime || conv?.metadata?.createTime || '',
          userLocked: Boolean(session?.userLocked),
          autoUpdateCount: session?.autoUpdateCount || 0,
        };
      });
    return { ok: true, conversations, lsConnected: true };
  }

  function checkApiAuth(req) {
    return hasUiAuth && safeEqual(req.headers['x-sidecar-token'], normalizedUiToken);
  }

  const server = createServer(async (req, res) => {
    if (!isAllowedLoopbackHostHeader(req.headers.host)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden host' });
    }
    let parsed;
    try {
      parsed = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'invalid url' });
    }
    const method = req.method || 'GET';

    // 1. 内部端点：队列唤醒、优雅重启与命令行运维（仅允许携带本地 wakeToken 的 Hook / 安装器 / CLI 访问）
    if (parsed.pathname.startsWith('/internal/')) {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      if (!safeEqual(req.headers['x-wake-token'], wakeToken)) {
        return sendJson(res, 403, { ok: false, error: 'invalid wake token' });
      }
      try {
        if (parsed.pathname === '/internal/wake') {
          sendJson(res, 200, { ok: true });
          void drainQueue();
          return;
        }
        if (parsed.pathname === '/internal/restart') {
          sendJson(res, 200, { ok: true, restarting: true });
          setTimeout(() => {
            void stop().finally(() => process.exit(0));
          }, 60);
          return;
        }
        if (parsed.pathname === '/internal/cli/status') {
          return sendJson(res, 200, await buildStatus());
        }
        if (parsed.pathname === '/internal/cli/test') {
          const out = await runConnectivityTest();
          return sendJson(res, out.status, out.body);
        }
        if (parsed.pathname === '/internal/cli/rename') {
          const body = await readBodyJson(req);
          const out = await runRename(String(body?.conversationId || '').trim());
          return sendJson(res, out.status, out.body);
        }
        if (parsed.pathname === '/internal/cli/lock') {
          const body = await readBodyJson(req);
          const out = await runLock(String(body?.conversationId || '').trim(), body?.locked);
          return sendJson(res, out.status, out.body);
        }
        return sendJson(res, 404, { ok: false, error: '未知接口' });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err?.message || '内部错误' });
      }
    }

    if ((method === 'GET' || method === 'HEAD') && (parsed.pathname === '/logo.svg' || parsed.pathname === '/favicon.ico')) {
      if (existsSync(LOGO_SVG_PATH)) {
        const svg = readFileSync(LOGO_SVG_PATH);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          'Content-Length': svg.length,
        });
        res.end(method === 'HEAD' ? undefined : svg);
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // 2. Aux Pane 状态面板（缺宿主 UI_TOKEN 时拒绝开放，避免暴露本机管理能力）
    if ((method === 'GET' || method === 'HEAD') && parsed.pathname === '/') {
      if (!hasUiAuth) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('UI disabled: missing host UI token');
        return;
      }
      if (!safeEqual(parsed.searchParams.get('token'), normalizedUiToken)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('unauthorized');
        return;
      }
      if (method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const activeCid = parsed.searchParams.get('conversationId') || '';
      const bootData = JSON.stringify({
        token: normalizedUiToken,
        activeConversationId: isSafeConversationId(activeCid) ? activeCid : '',
      }).replace(/</g, '\\u003c');
      const html = readFileSync(UI_HTML_PATH, 'utf8')
        .replace('/*__BOOT_BOOTSTRAP__*/', `window.__AGY_SMART_TITLE__ = ${bootData};`);
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': buf.length,
      });
      res.end(buf);
      return;
    }

    // 3. 受令牌保护的面板 API
    if (parsed.pathname.startsWith('/api/')) {
      if (!checkApiAuth(req)) {
        return sendJson(res, 403, { ok: false, error: '未授权的面板请求' });
      }

      try {
        if (method === 'GET' && parsed.pathname === '/api/status') {
          return sendJson(res, 200, await buildStatus());
        }

        if (method === 'POST' && parsed.pathname === '/api/toggle') {
          const body = await readBodyJson(req);
          if (typeof body?.enabled !== 'boolean') {
            return sendJson(res, 400, { ok: false, error: '缺少布尔字段 enabled' });
          }
          const { error: configError } = getConfigState();
          if (configError) return sendJson(res, 400, { ok: false, error: configError });
          setEnabledFlag(paths.configPath, body.enabled);
          return sendJson(res, 200, await buildStatus());
        }

        if (method === 'POST' && parsed.pathname === '/api/test') {
          const out = await runConnectivityTest();
          return sendJson(res, out.status, out.body);
        }

        if (method === 'GET' && parsed.pathname === '/api/conversations') {
          return sendJson(res, 200, await listRecentConversations());
        }

        if (method === 'POST' && parsed.pathname === '/api/rename') {
          const body = await readBodyJson(req);
          const out = await runRename(String(body?.conversationId || '').trim());
          return sendJson(res, out.status, out.body);
        }

        if (method === 'POST' && parsed.pathname === '/api/lock') {
          const body = await readBodyJson(req);
          const out = await runLock(String(body?.conversationId || '').trim(), body?.locked);
          return sendJson(res, out.status, out.body);
        }

        return sendJson(res, 404, { ok: false, error: '未知接口' });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message || '内部错误' });
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  function isLatestInstance() {
    const rt = readJsonSafe(paths.runtimePath, null);
    return !rt?.instanceToken || rt.instanceToken === instanceToken;
  }

  let pollTimer = null;

  async function start(listenPort = Number.parseInt(env.ANTIGRAVITY_SIDECAR_WEB_PORT || '0', 10)) {
    const port = Number.isInteger(listenPort) && listenPort >= 0 ? listenPort : 0;
    await new Promise((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolvePromise();
      });
    });

    const actualPort = server.address().port;
    writeJsonAtomic(paths.runtimePath, {
      pid: process.pid,
      instanceToken,
      port: actualPort,
      wakeToken,
      startedAt: new Date(nowFn()).toISOString(),
    }, { mode: 0o600 });

    recoverOrphanQueueFiles();
    scanQueueForConfigHistory();
    void drainQueue();
    pollTimer = setInterval(() => {
      if (!isLatestInstance()) {
        void stop();
        return;
      }
      void drainQueue();
    }, 3000);
    pollTimer.unref?.();

    return { port: actualPort, apiToken: normalizedUiToken, wakeToken, paths };
  }

  async function stop() {
    stopping = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
    });
    await engine.waitForIdle(5000);
  }

  return { server, engine, stateStore, paths, start, stop, drainQueue };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(resolve(process.argv[1]));
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
}

if (isMainEntry()) {
  const runtime = createSidecarRuntime();
  runtime.start()
    .then(({ port }) => {
      console.log(`[agy-smart-title] sidecar ready on 127.0.0.1:${port}`);
    })
    .catch((err) => {
      console.error(`[agy-smart-title] failed to start sidecar: ${err.message}`);
      process.exit(1);
    });

  const shutdown = () => {
    runtime.stop().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
