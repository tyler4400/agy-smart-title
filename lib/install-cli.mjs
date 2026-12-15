/**
 * 绿色便携安装/更新/卸载/自检与轻量运维工具（Windows 锁安全）。
 *
 * 设计缘由：
 * - Antigravity 在 Windows 上扫描插件 sidecars/ 时会跳过 Junction / Symlink，因此默认采用
 *   实体目录拷贝安装至 ~/.gemini/config/plugins/agy-smart-title，并清理旧版本遗留的 MCP / PreInvocation 文件；
 * - 更新时旧 Sidecar 进程可能占用插件子目录作为 CWD，因此就地覆盖文件，并仅通过带内部安全
 *   令牌的 /internal/restart 握手请求旧 Sidecar 优雅退出，绝不按可能复用的裸 PID 盲杀进程；
 * - 卸载 --link 链接安装时仅移除链接本身，绝不沿链接触碰源仓库文件；
 * - test / logs / rename / lock / unlock 通过 sidecar-runtime.json 中的本地 wakeToken 调用 Sidecar 的 /internal/cli/*，
 *   复用 Sidecar 持有的宿主凭据与环境变量，命令行本身不接触 LS 地址与 CSRF 令牌。
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID, getDataPaths, isSafeConversationId, readJsonSafe, resolveAppDataDir } from './paths.mjs';
import { readRecentActivities } from './state.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_DIR = join(homedir(), '.gemini', 'config', 'plugins');
const TARGET_DIR = join(PLUGINS_DIR, PLUGIN_ID);

const COPY_ITEMS = ['plugin.json', 'agy-market.json', 'hooks.json', 'package.json', 'LICENSE', 'README.md', 'README.en.md', 'CHANGELOG.md', 'config.example.json', 'assets', 'hooks', 'lib', 'prompts', 'sidecars', 'skills'];
/** 旧版本（≤ 0.3.x）安装目录里遗留的文件：不清理的话宿主仍会加载已删除的 MCP Server 与 PreInvocation Hook */
const STALE_INSTALL_ITEMS = ['mcp_config.json', 'mcp', join('hooks', 'pre-invocation-hook.mjs')];

function resolveInstalledDataPaths(env = process.env) {
  if ((env.AGY_SMART_TITLE_DATA_DIR || '').trim() || (env.PLUGIN_DATA || '').trim()) {
    return getDataPaths(env);
  }
  const dataDir = join(resolveAppDataDir(env), 'plugin_data', PLUGIN_ID);
  return getDataPaths({ ...env, AGY_SMART_TITLE_DATA_DIR: dataDir });
}

function notifySidecarRestart(runtime) {
  if (!runtime || !Number.isInteger(runtime.port) || !runtime.wakeToken) {
    return Promise.resolve(false);
  }
  return new Promise((resolvePromise) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: runtime.port,
      path: '/internal/restart',
      method: 'POST',
      headers: { 'x-wake-token': runtime.wakeToken, 'Content-Length': 0 },
    }, (res) => {
      res.resume();
      res.on('end', () => resolvePromise(res.statusCode === 200));
    });
    req.on('error', () => resolvePromise(false));
    req.setTimeout(800, () => {
      req.destroy();
      resolvePromise(false);
    });
    req.end();
  });
}

async function restartRunningSidecarIfAny(paths = resolveInstalledDataPaths(), notifyImpl = notifySidecarRestart) {
  const runtime = readJsonSafe(paths.runtimePath, null);
  if (!runtime?.port || !runtime?.wakeToken) return false;
  const graceful = await notifyImpl(runtime);
  if (graceful) {
    console.log(`已通知旧 Sidecar (PID ${runtime.pid || 'unknown'}) 优雅重载。`);
  }
  return graceful;
}

const OWNED_DATA_FILES = [
  'config.json',
  'state.json',
  'sidecar-runtime.json',
  'activity.jsonl',
  // 旧版本遗留：模型列表缓存与主模型提醒记录，保留在清单里以便 --purge-data 一并清干净
  'models-cache.json',
  'main-model-reminders.json',
];
const OWNED_DATA_DIRS = ['queue', 'reminders'];

function isDefaultPluginDataDir(dataDir, env = process.env) {
  try {
    const target = existsSync(dataDir) ? realpathSync(dataDir) : resolve(String(dataDir || ''));
    const expected = resolve(join(resolveAppDataDir(env), 'plugin_data', PLUGIN_ID));
    const realExpected = existsSync(expected) ? realpathSync(expected) : expected;
    return process.platform === 'win32'
      ? target.toLowerCase() === realExpected.toLowerCase()
      : target === realExpected;
  } catch {
    return false;
  }
}

/**
 * 校验待清理的数据目录是否属于本插件：
 * - 默认目录 `<appDataDir>/plugin_data/agy-smart-title` 确认归属；
 * - 自定义环境变量目录要求存在插件专属标记文件（sidecar-runtime.json），且仅逐项清理明确属于本插件的文件，绝不盲目递归删整棵目录。
 */
export function isSafePluginDataDir(dataDir, env = process.env) {
  const target = resolve(String(dataDir || ''));
  if (!target) return false;
  const home = resolve(homedir());
  if (target === home || target === dirname(target)) return false;
  if (isDefaultPluginDataDir(target, env)) return true;

  const rt = readJsonSafe(join(target, 'sidecar-runtime.json'), null);
  return Boolean(rt && typeof rt.instanceToken === 'string' && Number.isInteger(rt.port));
}

function purgePluginDataSafely(dataDir, env = process.env) {
  if (!existsSync(dataDir)) return;
  if (!isSafePluginDataDir(dataDir, env)) {
    throw new Error(`拒绝清理未确认归属的目录：${dataDir}`);
  }
  for (const f of OWNED_DATA_FILES) {
    const p = join(dataDir, f);
    if (existsSync(p)) rmSync(p, { force: true });
  }
  for (const d of OWNED_DATA_DIRS) {
    const p = join(dataDir, d);
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
  // 仅当目录已完全为空时才移除外壳目录，避免误伤自定义目录中的用户其他文件
  try {
    if (readdirSync(dataDir).length === 0) rmdirSync(dataDir);
  } catch {}
}

function waitForSidecarExit(runtime, maxWaitMs = 3500) {
  if (!runtime?.port || !runtime?.wakeToken) return Promise.resolve();
  const deadline = Date.now() + maxWaitMs;
  const probe = () => new Promise((res) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: runtime.port,
      path: '/logo.svg',
      method: 'HEAD',
    }, (r) => {
      r.resume();
      r.on('end', () => res(true));
    });
    req.on('error', () => res(false));
    req.setTimeout(200, () => { req.destroy(); res(false); });
    req.end();
  });
  return (async () => {
    while (Date.now() < deadline) {
      const alive = await probe();
      if (!alive) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  })();
}

function removeSymlinkOrJunction(linkPath) {
  try {
    unlinkSync(linkPath);
  } catch {
    // Windows Directory Junction 需使用 rmdirSync 移除重解析点本身（绝不递归删除源目录内容）
    rmdirSync(linkPath);
  }
}

export async function uninstallPlugin({
  targetDir = TARGET_DIR,
  paths = resolveInstalledDataPaths(),
  purgeData = false,
  notifyImpl = notifySidecarRestart,
  env = process.env,
} = {}) {
  if (existsSync(targetDir)) {
    const isLink = lstatSync(targetDir).isSymbolicLink();
    if (isLink) {
      // 链接模式只拔除链接本身，绝不沿链接触碰源仓库里的文件
      removeSymlinkOrJunction(targetDir);
      console.log(`已解除插件链接：${targetDir}`);
    } else {
      // 实体目录：先移走 plugin.json 阻止宿主自动重启，再发暗号请 Sidecar 优雅退出并等待其真正停稳
      const runtime = readJsonSafe(paths.runtimePath, null);
      try { rmSync(join(targetDir, 'plugin.json'), { force: true }); } catch {}
      const signaled = await restartRunningSidecarIfAny(paths, notifyImpl);
      if (signaled && runtime) await waitForSidecarExit(runtime, 3500);
      rmSync(targetDir, { recursive: true, force: true });
      console.log(`已移除插件目录：${targetDir}`);
    }
  } else {
    console.log(`插件未安装：${targetDir}`);
  }

  if (purgeData && existsSync(paths.dataDir)) {
    purgePluginDataSafely(paths.dataDir, env);
    console.log(`已清理插件配置与状态数据：${paths.dataDir}`);
  } else if (existsSync(paths.dataDir)) {
    console.log(`用户配置目录已保留：${paths.dataDir}（如需一并清理请加 --purge-data）`);
  }
}

async function cmdInstall(args) {
  const useLink = args.includes('--link');
  mkdirSync(PLUGINS_DIR, { recursive: true });

  if (useLink) {
    if (existsSync(TARGET_DIR)) {
      if (lstatSync(TARGET_DIR).isSymbolicLink()) removeSymlinkOrJunction(TARGET_DIR);
      else rmSync(TARGET_DIR, { recursive: true, force: true });
    }
    symlinkSync(REPO_ROOT, TARGET_DIR, process.platform === 'win32' ? 'junction' : 'dir');
    console.log(`已以链接模式安装：${TARGET_DIR} -> ${REPO_ROOT}`);
    return;
  }

  // 若先前是链接则先解除链接；若已是实体目录则直接就地覆盖，避免 Windows CWD EPERM
  if (existsSync(TARGET_DIR) && lstatSync(TARGET_DIR).isSymbolicLink()) {
    removeSymlinkOrJunction(TARGET_DIR);
  }
  syncPluginFiles(TARGET_DIR);
  console.log(`已同步安装实体目录：${TARGET_DIR}`);
  await restartRunningSidecarIfAny();
}

/**
 * 实体目录安装：先清理旧版本遗留文件，再就地覆盖复制当前发布清单。
 */
export function syncPluginFiles(targetDir, repoRoot = REPO_ROOT) {
  mkdirSync(targetDir, { recursive: true });
  for (const item of STALE_INSTALL_ITEMS) {
    rmSync(join(targetDir, item), { recursive: true, force: true });
  }
  for (const item of COPY_ITEMS) {
    const src = join(repoRoot, item);
    if (existsSync(src)) {
      cpSync(src, join(targetDir, item), { recursive: true, force: true });
    }
  }
}

function sanitizeRuntimeForStatus(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  return {
    pid: runtime.pid,
    port: runtime.port,
    startedAt: runtime.startedAt,
  };
}

async function cmdStatus() {
  const installed = existsSync(TARGET_DIR);
  const paths = resolveInstalledDataPaths();
  const runtime = readJsonSafe(paths.runtimePath, null);
  let sidecar = null;
  if (runtime) {
    // 运行中的 Sidecar 额外返回 LS 连通、就绪状态与生效命名规范（均已脱敏），连不上时只报告错误
    try {
      const res = await callSidecarCli(runtime, '/internal/cli/status', {}, 8000);
      const s = res.data || {};
      if (res.status < 200 || res.status >= 300 || s.ok !== true || typeof s.version !== 'string') {
        throw new Error(`Sidecar 响应异常（HTTP ${res.status}）：${s.error || '缺少状态字段，可能是旧版 Sidecar 或端口已被占用'}`);
      }
      sidecar = {
        reachable: true,
        version: s.version,
        lsConfigured: s.lsConfigured,
        lsConnected: s.lsConnected,
        lsError: s.lsError || '',
        enabled: s.config?.enabled,
        configError: s.configError || '',
        readiness: s.readiness,
        provider: s.config?.provider,
        prompt: s.prompt,
        budget: s.budget,
      };
    } catch (err) {
      sidecar = { reachable: false, error: err.message };
    }
  }
  console.log(JSON.stringify({
    pluginId: PLUGIN_ID,
    repoRoot: REPO_ROOT,
    targetDir: TARGET_DIR,
    installed,
    isLink: installed ? lstatSync(TARGET_DIR).isSymbolicLink() : false,
    dataDir: paths.dataDir,
    hasConfig: existsSync(paths.configPath),
    hasRuntime: existsSync(paths.runtimePath),
    runtime: sanitizeRuntimeForStatus(runtime),
    sidecar,
  }, null, 2));
}

/**
 * 通过本地 wakeToken 调用运行中 Sidecar 的 /internal/cli/* 端点。
 */
export function callSidecarCli(runtime, path, body = {}, timeoutMs = 180_000) {
  if (!runtime || !Number.isInteger(runtime.port) || !runtime.wakeToken) {
    return Promise.reject(new Error('未找到运行中的 Sidecar（sidecar-runtime.json 缺失），请确认 Antigravity 已启动且插件已启用'));
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: runtime.port,
      path,
      method: 'POST',
      headers: {
        'x-wake-token': runtime.wakeToken,
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolvePromise({ status: res.statusCode, data: JSON.parse(text) });
        } catch {
          resolvePromise({ status: res.statusCode, data: { ok: false, error: text.slice(0, 300) } });
        }
      });
    });
    req.on('error', (err) => reject(new Error(`无法连接 Sidecar（127.0.0.1:${runtime.port}）：${err.message}`)));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求 Sidecar 超时')));
    req.end(payload);
  });
}

/** 日志字段可能含上游错误正文或模型输出，终端展示前去掉控制字符并把换行压成单行，防止伪造日志行 */
function toTerminalText(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ⏎ ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

function formatActivity(a) {
  const parts = [a.time || '', a.action || '', a.reason || a.trigger || ''];
  if (a.action === 'updated') parts.push(`${a.previousTitle || '（空）'} → ${a.title}`);
  else if (a.detail) parts.push(a.detail);
  if (a.model) parts.push(`[${a.model}]`);
  if (a.conversationId) parts.push(a.conversationId);
  return parts.filter(Boolean).map(toTerminalText).join('  ');
}

async function cmdOps(action, rest) {
  const paths = resolveInstalledDataPaths();
  if (action === 'logs') {
    const limit = Math.max(1, Math.min(200, Number.parseInt(rest[0], 10) || 20));
    const items = readRecentActivities(paths.logPath, limit);
    if (!items.length) console.log(`暂无活动记录：${paths.logPath}`);
    for (const a of items.reverse()) console.log(formatActivity(a));
    return 0;
  }

  const runtime = readJsonSafe(paths.runtimePath, null);
  let res;
  if (action === 'test') {
    res = await callSidecarCli(runtime, '/internal/cli/test');
  } else {
    const cid = String(rest[0] || '').trim();
    if (!isSafeConversationId(cid)) {
      console.error(`用法: node lib/install-cli.mjs ${action} <conversationId>`);
      return 1;
    }
    res = action === 'rename'
      ? await callSidecarCli(runtime, '/internal/cli/rename', { conversationId: cid })
      : await callSidecarCli(runtime, '/internal/cli/lock', { conversationId: cid, locked: action === 'lock' });
  }
  console.log(JSON.stringify(res.data, null, 2));
  if (!res.data?.ok) return 1;
  // rename 只有真正写回新标题才算成功，skipped（未就绪、LS 未连接、找不到 transcript 等）返回非零退出码
  if (action === 'rename' && res.data.result?.action !== 'updated') return 1;
  return 0;
}

const USAGE = '用法: node lib/install-cli.mjs <install [--link] | uninstall [--purge-data] | status | test | logs [n] | rename <cid> | lock <cid> | unlock <cid>>';

function isCliEntry() {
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

if (isCliEntry()) {
  const [action = 'status', ...rest] = process.argv.slice(2);
  try {
    if (action === 'install') await cmdInstall(rest);
    else if (action === 'uninstall' || action === 'remove') await uninstallPlugin({ purgeData: rest.includes('--purge-data') });
    else if (action === 'status') await cmdStatus();
    else if (['test', 'logs', 'rename', 'lock', 'unlock'].includes(action)) process.exitCode = await cmdOps(action, rest);
    else {
      console.error(USAGE);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(err.message || String(err));
    process.exitCode = 1;
  }
}
