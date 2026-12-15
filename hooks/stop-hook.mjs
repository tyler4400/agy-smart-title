/**
 * Antigravity Stop 生命周期钩子（极速非阻塞触发器）。
 *
 * 设计缘由：
 * - Antigravity Hooks 进程本身不接收 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN，
 *   且同步阻塞 Agent 循环；因此本脚本只做毫秒级事件落盘 + 极短唤醒 Sidecar 后立刻退出，
 *   由持有官方宿主凭据的 Sidecar 进程在后台串行完成标题生成与更新。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { loadConfigDetailed } from '../lib/config.mjs';
import { getDataPaths, queueItemImpliesConfigFile, readJsonSafe, safeFileId, writeJsonAtomic } from '../lib/paths.mjs';

function pingSidecar(runtime) {
  if (!runtime || !Number.isInteger(runtime.port) || runtime.port <= 0 || !runtime.wakeToken) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: runtime.port,
      path: '/internal/wake',
      method: 'POST',
      headers: {
        'x-wake-token': runtime.wakeToken,
        'Content-Length': 0,
      },
    }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', resolve);
    req.setTimeout(120, () => {
      req.destroy();
      resolve();
    });
    req.end();
  });
}

async function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  // 只在正常完成一轮回复时触发，跳过报错、用户中断等异常结束
  if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
    process.stdout.write('{}\n');
    return;
  }

  const conversationId = String(payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (!conversationId) {
    process.stdout.write('{}\n');
    return;
  }

  try {
    const paths = getDataPaths();
    const { config, exists, error } = loadConfigDetailed(paths.configPath);
    if (error || !config.enabled) {
      process.stdout.write('{}\n');
      return;
    }
    const queueFile = join(paths.queueDir, `${safeFileId(conversationId)}.json`);
    const prevItem = readJsonSafe(queueFile, null);
    // config.json 当前缺失但队列中已有历史项（含旧版无标记项）表明曾存在配置文件：说明配置已消失，直接跳过不入队且不覆盖原有标记
    let queueSawConfigFile = queueItemImpliesConfigFile(prevItem);
    if (!exists && !queueSawConfigFile && existsSync(paths.queueDir)) {
      for (const name of readdirSync(paths.queueDir)) {
        if (!name.includes('.json')) continue;
        if (queueItemImpliesConfigFile(readJsonSafe(join(paths.queueDir, name), null))) {
          queueSawConfigFile = true;
          break;
        }
      }
    }
    if (!exists && queueSawConfigFile) {
      process.stdout.write('{}\n');
      return;
    }
    writeJsonAtomic(queueFile, {
      conversationId,
      transcriptPath: typeof payload.transcriptPath === 'string' ? payload.transcriptPath : '',
      lastUserInput: typeof payload.lastUserInput === 'string' ? payload.lastUserInput.slice(0, 300) : '',
      hadConfigFile: Boolean(exists || queueSawConfigFile),
      queuedAt: Date.now(),
    });
    const runtime = readJsonSafe(paths.runtimePath, null);
    await pingSidecar(runtime);
  } catch {
    // Hook 遵循 fail-open，绝不因辅助插件故障阻塞主对话。
  }

  process.stdout.write('{}\n');
}

main().catch(() => {
  process.stdout.write('{}\n');
});
