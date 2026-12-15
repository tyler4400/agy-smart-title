/**
 * 本地业务状态缓存与调用预算账本。
 *
 * 解决三个核心问题：
 * 1. 手动改名保护：Antigravity 的 annotations.title 不区分自动与手改，通过比对
 *    lastAutoTitle 与 baselineTitle 精准识别用户手动改名并永久锁定；
 * 2. 内容去重与冷却节流：同一内容哈希不重复请求，短时间高频对话不反复刷接口；
 * 3. 硬预算护栏：按小时与按天独立限制总调用次数，支持按引擎（如 agy-cli）使用更严上限。
 */
import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { ensureDir, readJsonSafe, writeJsonAtomic } from './paths.mjs';
import { dirname } from 'node:path';

const HOUR_MS = 3600_000;
const MAX_TRACKED_SESSIONS = 400;

function dayKey(nowMs) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyState(nowMs) {
  return {
    version: 1,
    budget: {
      day: dayKey(nowMs),
      callsToday: 0,
      recentCallTimestamps: [],
    },
    sessions: {},
  };
}

export class StateStore {
  constructor(statePath, logPath, nowFn = Date.now) {
    this.statePath = statePath;
    this.logPath = logPath;
    this.now = nowFn;
    this.sessionRevs = new Map();
    this.data = this.#load();
  }

  #load() {
    const nowMs = this.now();
    const raw = readJsonSafe(this.statePath, null);
    if (!raw || typeof raw !== 'object') return emptyState(nowMs);
    const state = {
      version: 1,
      budget: {
        day: typeof raw.budget?.day === 'string' ? raw.budget.day : dayKey(nowMs),
        callsToday: Number.isFinite(raw.budget?.callsToday) ? raw.budget.callsToday : 0,
        recentCallTimestamps: Array.isArray(raw.budget?.recentCallTimestamps)
          ? raw.budget.recentCallTimestamps.filter((t) => Number.isFinite(t))
          : [],
      },
      sessions: raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
    };
    this.#rollover(state, nowMs);
    return state;
  }

  #rollover(state, nowMs) {
    const today = dayKey(nowMs);
    if (state.budget.day !== today) {
      state.budget.day = today;
      state.budget.callsToday = 0;
    }
    state.budget.recentCallTimestamps = state.budget.recentCallTimestamps.filter(
      (t) => nowMs - t < HOUR_MS,
    );
  }

  #pruneSessions() {
    const entries = Object.entries(this.data.sessions);
    // 永久保留所有用户手动锁定的会话，且不挤占未锁定普通会话的 400 条容量配额
    const locked = [];
    const unlocked = [];
    for (const entry of entries) {
      if (entry[1]?.userLocked) locked.push(entry);
      else unlocked.push(entry);
    }
    if (unlocked.length <= MAX_TRACKED_SESSIONS) return;
    unlocked.sort((a, b) => (b[1]?.lastSeenAt || 0) - (a[1]?.lastSeenAt || 0));
    this.data.sessions = Object.fromEntries([...locked, ...unlocked.slice(0, MAX_TRACKED_SESSIONS)]);
  }

  save() {
    this.#rollover(this.data, this.now());
    this.#pruneSessions();
    writeJsonAtomic(this.statePath, this.data, { mode: 0o600 });
  }

  getSession(conversationId) {
    return this.data.sessions[conversationId] || null;
  }

  getSessionRevision(conversationId) {
    return this.sessionRevs.get(conversationId) || 0;
  }

  upsertSession(conversationId, patch) {
    const prev = this.data.sessions[conversationId] || {};
    const next = {
      ...prev,
      ...patch,
      lastSeenAt: this.now(),
    };
    this.data.sessions[conversationId] = next;
    if (patch && ('userLocked' in patch || 'lastAutoTitle' in patch)) {
      this.sessionRevs.set(conversationId, (this.sessionRevs.get(conversationId) || 0) + 1);
    }
    this.save();
    return next;
  }

  /**
   * 校验全局每小时与每日预算，超限时返回原因码，允许则返回 null。
   */
  checkBudget(maxPerHour, maxPerDay) {
    const nowMs = this.now();
    this.#rollover(this.data, nowMs);
    if (this.data.budget.recentCallTimestamps.length >= maxPerHour) {
      return 'hourly-budget-exceeded';
    }
    if (this.data.budget.callsToday >= maxPerDay) {
      return 'daily-budget-exceeded';
    }
    return null;
  }

  recordModelCall() {
    const nowMs = this.now();
    this.#rollover(this.data, nowMs);
    this.data.budget.callsToday += 1;
    this.data.budget.recentCallTimestamps.push(nowMs);
    this.save();
  }

  getBudgetSnapshot() {
    const nowMs = this.now();
    this.#rollover(this.data, nowMs);
    return {
      day: this.data.budget.day,
      callsToday: this.data.budget.callsToday,
      callsLastHour: this.data.budget.recentCallTimestamps.length,
    };
  }

  /**
   * 写入轻量活动日志（单行 JSONL），方便用户在面板排查为何跳过或改名。
   */
  appendActivity(entry) {
    if (!this.logPath) return;
    try {
      ensureDir(dirname(this.logPath));
      const line = JSON.stringify({
        time: new Date(this.now()).toISOString(),
        ...entry,
      });
      appendFileSync(this.logPath, line + '\n', 'utf8');
    } catch {
      // 日志写入失败不影响主功能。
    }
  }
}

/**
 * 读取最近 N 条活动日志（新的在前），供面板与命令行 `logs` 共用。
 * 只从文件尾部读取固定大小的块，避免长期运行后每次状态轮询都同步读入全部历史日志。
 */
export function readRecentActivities(logPath, limit = 20, tailBytes = 256 * 1024) {
  try {
    if (!existsSync(logPath)) return [];
    const { size } = statSync(logPath);
    const start = Math.max(0, size - tailBytes);
    // 多往前读 1 字节判断起点是否刚好落在换行符后，避免丢掉完整首行
    const readStart = start > 0 ? start - 1 : 0;
    const buf = Buffer.alloc(size - readStart);
    const fd = openSync(logPath, 'r');
    try {
      readSync(fd, buf, 0, buf.length, readStart);
    } finally {
      closeSync(fd);
    }
    const startsAtLineBoundary = start === 0 || buf[0] === 0x0a;
    const body = start > 0 ? buf.subarray(1) : buf;
    // 先切掉可能不完整的首行，再过滤空行，保证起点落在 \r / \n 本身时不会把下一条完整记录删掉
    let lines = body.toString('utf8').split(/\r?\n/);
    if (!startsAtLineBoundary) lines = lines.slice(1);
    lines = lines.filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
