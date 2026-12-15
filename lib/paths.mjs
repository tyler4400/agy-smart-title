/**
 * 统一路径解析与原子文件 I/O。
 *
 * 设计缘由：
 * - Hook、Sidecar 与命令行工具统一按 `AGY_SMART_TITLE_DATA_DIR > PLUGIN_DATA > <appDataDir>/plugin_data/<安装目录名>`
 *   解析同一份配置、状态与队列目录，兼容隔离目录安装；
 * - 所有持久化文件采用「临时文件 + rename」原子写入，并在 POSIX 系统限制目录/敏感文件权限；
 * - 对 transcript 路径与会话 ID 严格校验归属目录，杜绝路径穿越与越权文件读取。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'agy-smart-title';
const DEFAULT_PLUGIN_DIR_NAME = basename(resolve(dirname(fileURLToPath(import.meta.url)), '..')) || PLUGIN_ID;

/**
 * 解析 Antigravity 应用数据根目录（默认 ~/.gemini/antigravity）。
 */
export function resolveAppDataDir(env = process.env) {
  const geminiDir = (env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  const appSubdir = (env.ANTIGRAVITY_APP_DATA_DIR || '').trim() || 'antigravity';
  return resolve(geminiDir, appSubdir);
}

/**
 * 解析插件统一持久化目录。
 * 优先级：显式测试/便携变量 > 官方 PLUGIN_DATA > <appDataDir>/plugin_data/<安装目录名>。
 */
export function resolveDataDir(env = process.env) {
  const explicit = (env.AGY_SMART_TITLE_DATA_DIR || '').trim();
  if (explicit) return resolve(explicit);

  const pluginData = (env.PLUGIN_DATA || '').trim();
  if (pluginData) return resolve(pluginData);

  return join(resolveAppDataDir(env), 'plugin_data', DEFAULT_PLUGIN_DIR_NAME);
}

/**
 * 返回插件数据目录下的标准子路径集合。
 */
export function getDataPaths(env = process.env) {
  const dataDir = resolveDataDir(env);
  return {
    dataDir,
    configPath: join(dataDir, 'config.json'),
    statePath: join(dataDir, 'state.json'),
    runtimePath: join(dataDir, 'sidecar-runtime.json'),
    queueDir: join(dataDir, 'queue'),
    logPath: join(dataDir, 'activity.jsonl'),
  };
}

export function isSafeConversationId(raw) {
  const id = String(raw || '').trim();
  if (!id || id.length > 128) return false;
  if (id === '.' || id === '..' || id.includes('..')) return false;
  return /^[a-zA-Z0-9._-]+$/.test(id);
}

function isPathWithin(childPath, rootDir) {
  if (!rootDir) return false;
  let realRoot;
  try {
    realRoot = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
  } catch {
    realRoot = resolve(rootDir);
  }
  const rel = relative(realRoot, childPath);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel);
}

/**
 * 推断并校验指定会话的 transcript 日志路径：
 * - explicitPath 必须是存在的普通 .jsonl 文件，且严格绑定到当前 conversationId 的脑目录（或显式数据子目录）；
 * - 兜底路径同样校验 conversationId 合法性，防止路径穿越或跨会话读取。
 */
export function resolveTranscriptPath(conversationId, explicitPath, env = process.env) {
  if (!isSafeConversationId(conversationId)) return '';
  const cleanExplicit = typeof explicitPath === 'string' ? explicitPath.trim() : '';
  const brainDir = join(resolveAppDataDir(env), 'brain');
  const sessionBrainDir = join(brainDir, conversationId);
  const allowedRoots = [sessionBrainDir];
  const explicitDataDir = (env.AGY_SMART_TITLE_DATA_DIR || '').trim();
  if (explicitDataDir) allowedRoots.push(resolve(explicitDataDir));

  if (cleanExplicit && cleanExplicit.toLowerCase().endsWith('.jsonl') && existsSync(cleanExplicit)) {
    try {
      const realFile = realpathSync(cleanExplicit);
      const stat = lstatSync(realFile);
      if (stat.isFile() && allowedRoots.some((root) => isPathWithin(realFile, root))) {
        return realFile;
      }
    } catch {}
  }

  const logsDir = join(sessionBrainDir, '.system_generated', 'logs');
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const candidate = join(logsDir, name);
    if (!existsSync(candidate)) continue;
    try {
      const realFile = realpathSync(candidate);
      if (lstatSync(realFile).isFile() && isPathWithin(realFile, sessionBrainDir)) {
        return realFile;
      }
    } catch {}
  }
  return '';
}

export function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data, { mode } = {}) {
  ensureDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
  const opts = Number.isInteger(mode) ? { encoding: 'utf8', mode } : 'utf8';
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', opts);
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/**
 * 生成文件名安全的会话 ID（避免异常字符注入路径穿越）。
 */
export function safeFileId(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128) || 'unknown';
}

/**
 * 判断队列项是否表明入队时存在过 config.json：
 * - 新版（≥ 0.4.0）显式写入 hadConfigFile: true / false；
 * - 旧版（≤ 0.3.x）队列项不含该字段，但旧版仅在显式配置外部 API 时才会入队，因此缺字段的合法队列项保守视为 true。
 */
export function queueItemImpliesConfigFile(item) {
  if (!item || typeof item !== 'object' || !String(item.conversationId || '').trim()) return false;
  return item.hadConfigFile !== false;
}
