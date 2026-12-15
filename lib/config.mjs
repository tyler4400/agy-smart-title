/**
 * 配置模型、默认值、清洗校验、凭据解析、自定义提示词加载与脱敏视图。
 *
 * 设计缘由：
 * - 只保留 Google Gemini API 与 OpenAI 兼容 API 两套后台引擎，全部配置在本地 config.json 中手工维护；
 * - 默认不限制 maxOutputTokens（设为 0 表示不传该字段），避免思考模型因上限过小被截断；
 * - 代理默认采用 auto（依次复用进程环境变量与 Windows 系统代理，并自然兼容 TUN 模式）；
 * - 命名规范（promptFile / customPrompt）与插件托管的 XML 输出协议解耦，用户只写业务规则。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readJsonSafe, resolveDataDir, writeJsonAtomic } from './paths.mjs';

export const PROVIDER_MODES = ['gemini-api', 'openai-compatible'];
export const UPDATE_MODES = ['smart-follow', 'fallback-only'];
export const LANGUAGE_MODES = ['auto', 'zh-CN', 'en'];
export const TITLE_LENGTH_MODES = ['short', 'medium', 'long'];
export const PROXY_MODES = ['auto', 'direct', 'custom'];
export const THINKING_MODES = ['default', 'off'];

/** 自定义提示词文件与 Key 文件的读取上限，防止误指向大文件拖慢每轮请求 */
export const PROMPT_FILE_MAX_BYTES = 32 * 1024;
export const API_KEY_FILE_MAX_BYTES = 4 * 1024;
const MAX_BANNED_PREFIXES = 50;

export const PROVIDER_PRESETS = {
  openai: {
    label: 'OpenAI',
    provider: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1-nano',
    fallbackModel: '',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  xai: {
    label: 'xAI Grok',
    provider: 'openai-compatible',
    baseUrl: 'https://api.x.ai/v1',
    model: 'grok-4.20-non-reasoning',
    fallbackModel: '',
    apiKeyEnv: 'XAI_API_KEY',
  },
  deepseek: {
    label: 'DeepSeek',
    provider: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    fallbackModel: '',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  openrouter: {
    label: 'OpenRouter',
    provider: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash-lite',
    fallbackModel: '',
    apiKeyEnv: 'OPENROUTER_API_KEY',
  },
  siliconflow: {
    label: '硅基流动',
    provider: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    fallbackModel: '',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
  },
  ollama: {
    label: 'Ollama',
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    fallbackModel: '',
    apiKeyEnv: '',
  },
  gemini: {
    label: 'Google Gemini API',
    provider: 'gemini-api',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-3.5-flash-lite',
    fallbackModel: 'gemini-3.1-flash-lite',
    apiKeyEnv: 'GEMINI_API_KEY',
  },
};

export function createDefaultConfig() {
  return {
    enabled: true,
    updateMode: 'smart-follow',
    language: 'auto',
    includeAssistantReply: true,
    titleLength: 'medium',

    /** 命名规范：promptFile（外部 .md）优先，其次 customPrompt（内联），都为空时使用内置通用规则 */
    promptFile: '',
    customPrompt: '',
    /** 可选格式规整：把半角 | 统一为全角 ｜ 并去掉两侧空格 */
    separatorNormalize: false,
    /** 去掉中文与英文之间的多余空格（保留英文单词之间的空格），默认开启 */
    stripCjkLatinSpace: true,
    /** 可选禁用前缀：`前缀｜标题` 的前缀命中时视为格式无效，走备用模型或本轮跳过 */
    bannedPrefixes: [],

    /** 0 表示不限制输出 token（不向模型传 max_tokens / maxOutputTokens，避免思考模型截断） */
    maxOutputTokens: 0,

    /** 代理策略：auto（自动读环境变量与系统代理）、direct（直连/TUN）、custom（手动代理） */
    proxyMode: 'auto',
    proxyUrl: '',

    /** 节流与预算护栏（maxAutoUpdatesPerSession 为 0 表示不限制单会话更新次数） */
    minIntervalSec: 120,
    maxAutoUpdatesPerSession: 0,
    maxCallsPerHour: 30,
    maxCallsPerDay: 150,
    /** 上下文字符上限（0 表示不限制，全量发送用户与助手清洗后原文） */
    maxTranscriptChars: 16000,
    timeoutMs: 60000,

    provider: 'gemini-api',
    openai: {
      baseUrl: '',
      model: '',
      fallbackModel: '',
      apiKey: '',
      apiKeyFile: '',
      apiKeyEnv: '',
      thinkingMode: 'default',
      extraHeaders: {},
    },
    gemini: {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3.5-flash-lite',
      fallbackModel: 'gemini-3.1-flash-lite',
      apiKey: '',
      apiKeyFile: '',
      apiKeyEnv: 'GEMINI_API_KEY',
      thinkingMode: 'off',
    },
  };
}

function clampInt(val, fallback, min, max) {
  // 拒绝把 null / "" / false 等非数字值经 Number() 强转为 0（例如把 maxTranscriptChars: null 误判为不限长度）
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function cleanStr(val, fallback = '') {
  return typeof val === 'string' ? val.trim() : fallback;
}

function cleanHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!key || /[\r\n]/.test(key)) continue;
    const val = String(v ?? '').trim();
    if (/[\r\n]/.test(val)) continue;
    if (val) out[key] = val;
  }
  return out;
}

function cleanPrefixList(raw, fallback) {
  if (!Array.isArray(raw)) return fallback;
  const seen = new Set();
  for (const item of raw) {
    const text = typeof item === 'string' ? item.trim() : '';
    if (text && text.length <= 32) seen.add(text);
    if (seen.size >= MAX_BANNED_PREFIXES) break;
  }
  return [...seen];
}

function normalizeThinkingMode(sectionSrc, fallback) {
  if (THINKING_MODES.includes(sectionSrc?.thinkingMode)) return sectionSrc.thinkingMode;
  // 平滑迁移旧版字段（thinkingLevel / lowThinking）
  if (sectionSrc?.thinkingLevel === 'none') return 'off';
  if (typeof sectionSrc?.thinkingLevel === 'string') return 'default';
  if (typeof sectionSrc?.lowThinking === 'boolean') return sectionSrc.lowThinking ? 'off' : 'default';
  return fallback;
}

export function sanitizeConfig(raw, base = createDefaultConfig()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const d = base;
  const oSrc = src.openai && typeof src.openai === 'object' ? src.openai : {};
  const gSrc = src.gemini && typeof src.gemini === 'object' ? src.gemini : {};
  const geminiBaseUrl = cleanStr(gSrc.baseUrl, d.gemini.baseUrl).replace(/\/+$/, '');
  // 默认环境变量 GEMINI_API_KEY 只用于官方 Google 接口；自定义网关必须显式配置 apiKeyEnv，避免真实 Google Key 被发给第三方
  const geminiApiKeyEnv = typeof gSrc.apiKeyEnv === 'string'
    ? gSrc.apiKeyEnv.trim()
    : (extractOrigin(geminiBaseUrl) === GEMINI_OFFICIAL_ORIGIN ? d.gemini.apiKeyEnv : '');

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    updateMode: UPDATE_MODES.includes(src.updateMode) ? src.updateMode : d.updateMode,
    language: LANGUAGE_MODES.includes(src.language) ? src.language : d.language,
    includeAssistantReply: typeof src.includeAssistantReply === 'boolean'
      ? src.includeAssistantReply : d.includeAssistantReply,
    titleLength: TITLE_LENGTH_MODES.includes(src.titleLength) ? src.titleLength : d.titleLength,
    promptFile: cleanStr(src.promptFile, d.promptFile),
    customPrompt: cleanStr(src.customPrompt, d.customPrompt),
    separatorNormalize: typeof src.separatorNormalize === 'boolean' ? src.separatorNormalize : d.separatorNormalize,
    stripCjkLatinSpace: typeof src.stripCjkLatinSpace === 'boolean' ? src.stripCjkLatinSpace : d.stripCjkLatinSpace,
    bannedPrefixes: cleanPrefixList(src.bannedPrefixes, d.bannedPrefixes),
    maxOutputTokens: clampInt(src.maxOutputTokens, d.maxOutputTokens, 0, 16384),
    proxyMode: PROXY_MODES.includes(src.proxyMode) ? src.proxyMode : d.proxyMode,
    proxyUrl: cleanStr(src.proxyUrl, d.proxyUrl),
    minIntervalSec: clampInt(src.minIntervalSec, d.minIntervalSec, 15, 3600),
    maxAutoUpdatesPerSession: clampInt(src.maxAutoUpdatesPerSession, d.maxAutoUpdatesPerSession, 0, 100),
    maxCallsPerHour: clampInt(src.maxCallsPerHour, d.maxCallsPerHour, 1, 200),
    maxCallsPerDay: clampInt(src.maxCallsPerDay, d.maxCallsPerDay, 1, 1000),
    maxTranscriptChars: src.contextMode === 'full' && src.maxTranscriptChars === undefined
      ? 0
      : clampInt(src.maxTranscriptChars, d.maxTranscriptChars, 0, 500000),
    timeoutMs: clampInt(src.timeoutMs, d.timeoutMs, 5000, 180000),
    provider: PROVIDER_MODES.includes(src.provider) ? src.provider : d.provider,
    openai: {
      baseUrl: cleanStr(oSrc.baseUrl, d.openai.baseUrl).replace(/\/+$/, ''),
      model: cleanStr(oSrc.model, d.openai.model),
      fallbackModel: cleanStr(oSrc.fallbackModel, d.openai.fallbackModel),
      apiKey: cleanStr(oSrc.apiKey, d.openai.apiKey),
      apiKeyFile: cleanStr(oSrc.apiKeyFile, d.openai.apiKeyFile),
      apiKeyEnv: cleanStr(oSrc.apiKeyEnv, d.openai.apiKeyEnv),
      thinkingMode: normalizeThinkingMode(oSrc, d.openai.thinkingMode),
      extraHeaders: cleanHeaders(oSrc.extraHeaders ?? d.openai.extraHeaders),
    },
    gemini: {
      baseUrl: geminiBaseUrl,
      model: cleanStr(gSrc.model, d.gemini.model),
      fallbackModel: cleanStr(gSrc.fallbackModel, d.gemini.fallbackModel),
      apiKey: cleanStr(gSrc.apiKey, d.gemini.apiKey),
      apiKeyFile: cleanStr(gSrc.apiKeyFile, d.gemini.apiKeyFile),
      apiKeyEnv: geminiApiKeyEnv,
      thinkingMode: normalizeThinkingMode(gSrc, d.gemini.thinkingMode),
    },
  };
}

/** 配置校验错误只报告 JSON 类型名，绝不回显原始配置值（防止误填进任意字段的密钥或带密码代理泄露到状态/接口） */
function describeRawType(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  return typeof val;
}

/**
 * 检查数据目录是否存在旧版 main-model 的使用痕迹（reminders 目录、旧提醒文件或 state.json 中的 main-model 历史），
 * 防止未显式配置 provider 的升级用户在不知情下把会话外发到默认外部引擎。
 */
function hasLegacyMainModelTraces(configPath) {
  const dataDir = dirname(configPath);
  if (existsSync(join(dataDir, 'reminders')) || existsSync(join(dataDir, 'main-model-reminders.json'))) {
    return true;
  }
  const state = readJsonSafe(join(dataDir, 'state.json'), null);
  const sessions = state?.sessions;
  if (sessions && typeof sessions === 'object') {
    return Object.values(sessions).some((s) => s?.lastModel === 'main-model');
  }
  return false;
}

const LEGACY_MIGRATION_ERROR = '检测到旧版随主模型更新（main-model）使用记录，但 config.json 未显式指定 provider，插件已暂停；确认同意把会话摘录发送到外部接口后，请在 config.json 中明确设置 "provider": "gemini-api" 或 "openai-compatible"';

/**
 * 会改变数据发送去向、外发内容范围、调用预算或凭据来源的关键字段写错时不做静默纠正：
 * - 旧版 provider: "main-model"、未知 provider、非布尔 enabled / includeAssistantReply；
 * - 非法摘录长度 / 预算整数字段、非法 updateMode / proxyMode / proxyUrl；
 * - openai / gemini 配置段及 baseUrl / model / fallbackModel / apiKey / apiKeyFile / apiKeyEnv / extraHeaders 的非法类型。
 */
function validateRawConfig(raw, configPath) {
  if (raw.provider !== undefined && !PROVIDER_MODES.includes(raw.provider)) {
    return raw.provider === 'main-model'
      ? 'provider "main-model"（随主模型更新）已在 0.4.0 移除，插件已暂停；确认同意把会话摘录发送到外部接口后，请改为 "gemini-api" 或 "openai-compatible"'
      : `不支持的 provider（类型为 ${describeRawType(raw.provider)}），插件已暂停；可选值：${PROVIDER_MODES.join(' / ')}`;
  }
  for (const boolField of ['enabled', 'includeAssistantReply']) {
    if (raw[boolField] !== undefined && typeof raw[boolField] !== 'boolean') {
      return `${boolField} 必须是布尔值 true 或 false（当前类型为 ${describeRawType(raw[boolField])}），插件已暂停`;
    }
  }
  if (raw.updateMode !== undefined && !UPDATE_MODES.includes(raw.updateMode)) {
    return `不支持的 updateMode（类型为 ${describeRawType(raw.updateMode)}），插件已暂停；可选值：${UPDATE_MODES.join(' / ')}`;
  }
  for (const [intField, min, max] of [
    ['maxTranscriptChars', 0, 500000],
    ['maxAutoUpdatesPerSession', 0, 100],
    ['minIntervalSec', 15, 3600],
    ['maxCallsPerHour', 1, 200],
    ['maxCallsPerDay', 1, 1000],
  ]) {
    const val = raw[intField];
    if (val !== undefined && (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max)) {
      return `${intField} 必须是 ${min}–${max} 的整数（当前类型为 ${describeRawType(val)}），插件已暂停`;
    }
  }
  if (raw.proxyMode !== undefined && !PROXY_MODES.includes(raw.proxyMode)) {
    return `不支持的 proxyMode（类型为 ${describeRawType(raw.proxyMode)}），插件已暂停；可选值：${PROXY_MODES.join(' / ')}`;
  }
  if (raw.proxyUrl !== undefined && typeof raw.proxyUrl !== 'string') {
    return `proxyUrl 必须是字符串（当前类型为 ${describeRawType(raw.proxyUrl)}），插件已暂停`;
  }
  for (const secName of ['openai', 'gemini']) {
    const sec = raw[secName];
    if (sec === undefined) continue;
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) {
      return `${secName} 必须是 JSON 对象（当前类型为 ${describeRawType(sec)}），插件已暂停`;
    }
    for (const field of ['baseUrl', 'model', 'fallbackModel', 'apiKey', 'apiKeyFile', 'apiKeyEnv']) {
      if (sec[field] !== undefined && typeof sec[field] !== 'string') {
        return `${secName}.${field} 必须是字符串（当前类型为 ${describeRawType(sec[field])}），插件已暂停`;
      }
    }
    if (secName === 'openai' && sec.extraHeaders !== undefined) {
      if (!sec.extraHeaders || typeof sec.extraHeaders !== 'object' || Array.isArray(sec.extraHeaders)) {
        return `openai.extraHeaders 必须是 JSON 对象（当前类型为 ${describeRawType(sec.extraHeaders)}），插件已暂停`;
      }
    }
  }
  if (raw.provider === undefined && hasLegacyMainModelTraces(configPath)) {
    return LEGACY_MIGRATION_ERROR;
  }
  return '';
}

/**
 * 读取并清洗 config.json。文件无法解析、关键字段非法或检测到未迁移的旧版 main-model 痕迹时
 * 按「暂停」处理（enabled=false）并返回错误，避免悄悄回落到默认外部引擎。
 * 调用方必须把 error 视为禁止一切模型调用。
 */
export function loadConfigDetailed(configPath) {
  if (!existsSync(configPath)) {
    if (hasLegacyMainModelTraces(configPath)) {
      return { config: { ...createDefaultConfig(), enabled: false }, exists: false, error: LEGACY_MIGRATION_ERROR };
    }
    return { config: createDefaultConfig(), exists: false, error: '' };
  }
  const invalid = Symbol('invalid');
  const saved = readJsonSafe(configPath, invalid);
  if (saved === invalid || !saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return {
      config: { ...createDefaultConfig(), enabled: false },
      exists: true,
      error: `config.json 不是合法的 JSON 对象，插件已暂停：${configPath}`,
    };
  }
  const config = sanitizeConfig(saved, createDefaultConfig());
  const error = validateRawConfig(saved, configPath);
  if (error) return { config: { ...config, enabled: false }, exists: true, error };
  return { config, exists: true, error: '' };
}

export function loadConfig(configPath) {
  return loadConfigDetailed(configPath).config;
}

/**
 * 面板「暂停 / 恢复」只改写 config.json 里的 enabled 一个字段，其余手写内容原样保留；
 * 文件存在但不是合法 JSON 对象时拒绝写入，避免覆盖用户正在编辑的配置。
 */
export function setEnabledFlag(configPath, enabled) {
  const invalid = Symbol('invalid');
  const raw = existsSync(configPath) ? readJsonSafe(configPath, invalid) : {};
  if (raw === invalid || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`config.json 不是合法的 JSON 对象，请先修正：${configPath}`);
  }
  const next = { ...raw, enabled: Boolean(enabled) };
  writeJsonAtomic(configPath, next, { mode: 0o600 });
  return loadConfig(configPath);
}

/**
 * 把配置里的文件路径解析为绝对路径：支持 `~/`、绝对路径，相对路径按插件数据目录解析。
 */
export function resolveUserPath(rawPath, env = process.env) {
  const text = String(rawPath || '').trim();
  if (!text) return '';
  if (text === '~') return homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2));
  if (isAbsolute(text)) return resolve(text);
  return resolve(resolveDataDir(env), text);
}

/**
 * 读取小体积文本文件：只接受普通文件，超过上限直接报错而不是截断，避免半截规则或半截密钥悄悄生效。
 */
function readSmallTextFile(filePath, maxBytes) {
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new Error('不是普通文件');
  if (stat.size > maxBytes) throw new Error(`文件超过 ${maxBytes} 字节上限`);
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(stat.size);
    const bytesRead = readSync(fd, buf, 0, stat.size, 0);
    return buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
  } finally {
    closeSync(fd);
  }
}

/**
 * 解析单个引擎段的 API Key，优先级：apiKey（明文）> apiKeyFile（Key 文件首个非空行）> apiKeyEnv（环境变量）。
 * 显式配置了 apiKeyFile 却读取失败时不再回落环境变量，避免悄悄换成另一把 Key 发给当前接口。
 */
export function resolveApiKeyDetailed(section, env = process.env) {
  if (!section) return { key: '', source: '', error: '' };
  if (section.apiKey) return { key: section.apiKey, source: 'config', error: '' };

  if (section.apiKeyFile) {
    const filePath = resolveUserPath(section.apiKeyFile, env);
    try {
      const firstLine = readSmallTextFile(filePath, API_KEY_FILE_MAX_BYTES)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) || '';
      if (firstLine) return { key: firstLine, source: 'file', error: '' };
      return { key: '', source: '', error: `apiKeyFile 为空：${filePath}` };
    } catch (err) {
      return { key: '', source: '', error: `无法读取 apiKeyFile ${filePath}：${err.code || err.message}` };
    }
  }

  if (section.apiKeyEnv && env[section.apiKeyEnv]) {
    const envKey = String(env[section.apiKeyEnv]).trim();
    if (envKey) return { key: envKey, source: 'env', error: '' };
  }
  return { key: '', source: '', error: '' };
}

export function resolveApiKey(section, env = process.env) {
  return resolveApiKeyDetailed(section, env).key;
}

function describeKeyOptions(sectionName, section) {
  if (section.apiKeyFile) return `${sectionName}.apiKeyFile 指向的 Key 文件`;
  const options = [`config.json 的 ${sectionName}.apiKey 或 ${sectionName}.apiKeyFile`];
  if (section.apiKeyEnv) options.push(`环境变量 ${section.apiKeyEnv}`);
  return options.join('，或设置');
}

export function checkProviderReadiness(config, env = process.env) {
  if (config.provider === 'openai-compatible') {
    if (!config.openai.baseUrl || !config.openai.model) {
      return { ready: false, code: 'openai-missing-endpoint', reason: '请在 config.json 填写 openai.baseUrl 与 openai.model' };
    }
    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(config.openai.baseUrl);
    const { key, error } = resolveApiKeyDetailed(config.openai, env);
    if (error || (!key && !isLocal)) {
      return {
        ready: false,
        code: 'openai-missing-key',
        envName: config.openai.apiKeyEnv || '',
        reason: `未检测到 API Key（请填写 ${describeKeyOptions('openai', config.openai)}）${error ? `；${error}` : ''}`,
      };
    }
    return { ready: true, code: 'ready', reason: '' };
  }

  if (config.provider === 'gemini-api') {
    if (!config.gemini.baseUrl || !config.gemini.model) {
      return { ready: false, code: 'gemini-missing-endpoint', reason: '请在 config.json 填写 gemini.baseUrl 与 gemini.model' };
    }
    const { key, error } = resolveApiKeyDetailed(config.gemini, env);
    if (!key) {
      return {
        ready: false,
        code: 'gemini-missing-key',
        envName: config.gemini.apiKeyEnv || '',
        reason: `未检测到 Gemini API Key（请填写 ${describeKeyOptions('gemini', config.gemini)}）${error ? `；${error}` : ''}`,
      };
    }
    return { ready: true, code: 'ready', reason: '' };
  }

  return { ready: false, code: 'unknown-provider', reason: '未知引擎类型' };
}

/**
 * 解析当前生效的命名规范来源：promptFile > customPrompt > 内置默认。
 * promptFile 读取失败时回退到 customPrompt 或内置默认规则，并通过 error 字段暴露给面板与活动日志。
 */
export function resolvePromptRules(config, env = process.env) {
  const inline = String(config.customPrompt || '').trim();
  const fallback = inline
    ? { source: 'inline', path: '', rules: inline }
    : { source: 'default', path: '', rules: '' };

  if (!config.promptFile) return { ...fallback, error: '' };

  const filePath = resolveUserPath(config.promptFile, env);
  try {
    const rules = readSmallTextFile(filePath, PROMPT_FILE_MAX_BYTES).trim();
    if (!rules) throw new Error('文件内容为空');
    return { source: 'file', path: filePath, rules, error: '' };
  } catch (err) {
    return { ...fallback, error: `promptFile 读取失败（${filePath}）：${err.code || err.message}，已回退${fallback.source === 'inline' ? ' customPrompt' : '内置默认规则'}` };
  }
}

export function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 3)}***${s.slice(-4)}`;
}

function toPublicSection(section, env) {
  const { key, source, error } = resolveApiKeyDetailed(section, env);
  return {
    baseUrl: stripUrlCredentials(section.baseUrl, true),
    model: section.model,
    fallbackModel: section.fallbackModel,
    apiKeyEnv: section.apiKeyEnv,
    apiKeyFile: section.apiKeyFile,
    thinkingMode: section.thinkingMode,
    apiKeySource: source,
    apiKeyError: error,
    apiKeyMasked: maskSecret(key),
  };
}

/**
 * 收集当前配置中可能出现在错误文本里的凭据片段（供错误日志和响应统一脱敏）。
 */
export function collectConfigSecrets(config, env = process.env) {
  const secrets = [];
  if (!config || typeof config !== 'object') return secrets;
  for (const sec of [config.openai, config.gemini]) {
    if (!sec) continue;
    const key = resolveApiKey(sec, env);
    if (key) secrets.push(key);
    extractUrlSecrets(sec.baseUrl, secrets);
    if (sec.extraHeaders && typeof sec.extraHeaders === 'object') {
      for (const v of Object.values(sec.extraHeaders)) {
        if (v) secrets.push(String(v));
      }
    }
  }
  extractUrlSecrets(config.proxyUrl, secrets);
  return secrets;
}

/**
 * 计算当前生效引擎的发送目标与凭据来源指纹，用于请求前复查配置是否已变更，避免把新密钥发给旧网关。
 */
export function getConfigTargetFingerprint(config) {
  if (!config || typeof config !== 'object') return '';
  const sec = config.provider === 'gemini-api' ? config.gemini : config.openai;
  const headers = sec?.extraHeaders && typeof sec.extraHeaders === 'object'
    ? Object.entries(sec.extraHeaders).sort(([a], [b]) => a.localeCompare(b))
    : [];
  return JSON.stringify({
    provider: config.provider,
    baseUrl: sec?.baseUrl || '',
    model: sec?.model || '',
    fallbackModel: sec?.fallbackModel || '',
    apiKey: sec?.apiKey || '',
    apiKeyFile: sec?.apiKeyFile || '',
    apiKeyEnv: sec?.apiKeyEnv || '',
    headers,
    proxyMode: config.proxyMode || '',
    proxyUrl: config.proxyUrl || '',
  });
}

function extractUrlSecrets(rawUrl, out) {
  const text = String(rawUrl || '').trim();
  if (!text) return;
  // 兼容缺少协议的写法（如 user:pass@host），防止密码遗漏在脱敏之外
  const bareCred = text.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/\s:@]+):([^/\s@]+)@/i);
  if (bareCred) {
    out.push(bareCred[1], bareCred[2]);
    try { out.push(decodeURIComponent(bareCred[2])); } catch {}
  }
  try {
    const u = new URL(text);
    if (u.password) {
      out.push(u.password);
      try { out.push(decodeURIComponent(u.password)); } catch {}
    }
    if (u.username) {
      out.push(u.username);
      try { out.push(decodeURIComponent(u.username)); } catch {}
    }
    for (const [, v] of u.searchParams) {
      if (v) out.push(v);
    }
  } catch {}
}

/**
 * 对外展示用的配置视图：字段白名单，密钥只给脱敏值，代理与接口地址去掉用户名密码和查询参数，自定义请求头只给名称。
 */
export function toPublicConfig(config, env = process.env) {
  const openai = toPublicSection(config.openai, env);
  openai.extraHeaderNames = Object.keys(config.openai.extraHeaders || {});
  return {
    enabled: config.enabled,
    provider: config.provider,
    updateMode: config.updateMode,
    language: config.language,
    titleLength: config.titleLength,
    includeAssistantReply: config.includeAssistantReply,
    promptFile: config.promptFile,
    hasCustomPrompt: Boolean(config.customPrompt),
    separatorNormalize: config.separatorNormalize,
    stripCjkLatinSpace: config.stripCjkLatinSpace,
    bannedPrefixes: config.bannedPrefixes,
    proxyMode: config.proxyMode,
    proxyUrl: stripUrlCredentials(config.proxyUrl),
    minIntervalSec: config.minIntervalSec,
    maxAutoUpdatesPerSession: config.maxAutoUpdatesPerSession,
    maxCallsPerHour: config.maxCallsPerHour,
    maxCallsPerDay: config.maxCallsPerDay,
    maxTranscriptChars: config.maxTranscriptChars,
    timeoutMs: config.timeoutMs,
    openai,
    gemini: toPublicSection(config.gemini, env),
  };
}

function stripUrlCredentials(rawUrl, keepPath = false) {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    // 只接受带有效主机的 http(s) 地址，防止缺少协议的 user:pass@host 被解析成自定义协议并暴露密码
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
      return '（无效地址）';
    }
    const path = keepPath ? parsed.pathname.replace(/\/+$/, '') : '';
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return '（无效地址）';
  }
}

const GEMINI_OFFICIAL_ORIGIN = 'https://generativelanguage.googleapis.com';

function extractOrigin(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).origin.toLowerCase();
  } catch {
    return '';
  }
}
