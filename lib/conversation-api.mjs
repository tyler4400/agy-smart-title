/**
 * Antigravity 官方公开 ConversationService 客户端。
 *
 * 设计缘由：
 * - 严格只调用官方公开文档化的 Connect HTTP+JSON 接口：
 *   /product.v1.ConversationService/{GetConversation,ListConversations,UpdateConversation}
 * - 底层使用 node:http 而非 undici fetch，既避免在动态端口偏低的 Windows 机器上误触
 *   WHATWG Fetch bad-port 拦截，也便于精准控制超时与连接生命周期。
 */
import { request as httpRequest } from 'node:http';

const SERVICE_PREFIX = '/product.v1.ConversationService/';
const MAX_RPC_RESPONSE_BYTES = 8 * 1024 * 1024;

function parseHostPort(address) {
  const clean = String(address || '').trim();
  if (!clean) return null;
  const idx = clean.lastIndexOf(':');
  if (idx <= 0) return null;
  const host = clean.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number.parseInt(clean.slice(idx + 1), 10);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export class ConversationApiClient {
  constructor({ address = process.env.ANTIGRAVITY_LS_ADDRESS, csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN, timeoutMs = 8000 } = {}) {
    this.address = String(address || '').trim();
    this.csrfToken = String(csrfToken || '').trim();
    this.timeoutMs = timeoutMs;
  }

  isConfigured() {
    return Boolean(parseHostPort(this.address) && this.csrfToken);
  }

  call(method, body = {}, { timeoutMs = this.timeoutMs } = {}) {
    const endpoint = parseHostPort(this.address);
    if (!endpoint || !this.csrfToken) {
      return Promise.reject(new Error('缺少 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN 环境变量'));
    }

    const effectiveTimeoutMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.timeoutMs;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
      let settled = false;
      let deadlineTimer = null;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        fn(val);
      };

      const req = httpRequest({
        hostname: endpoint.host,
        port: endpoint.port,
        path: `${SERVICE_PREFIX}${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': this.csrfToken,
          'Content-Length': payload.length,
        },
      }, (res) => {
        const chunks = [];
        let totalBytes = 0;
        let ended = false;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RPC_RESPONSE_BYTES) {
            res.destroy();
            finish(reject, new Error(`ConversationService/${method} 响应体积超限`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          ended = true;
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            const err = new Error(`ConversationService/${method} 失败 (HTTP ${res.statusCode}): ${text.slice(0, 200)}`);
            err.statusCode = res.statusCode;
            finish(reject, err);
            return;
          }
          try {
            finish(resolve, text ? JSON.parse(text) : {});
          } catch {
            finish(reject, new Error(`ConversationService/${method} 返回了非 JSON 数据`));
          }
        });
        res.on('aborted', () => {
          if (!ended) finish(reject, new Error(`ConversationService/${method} 响应流被中止`));
        });
        res.on('error', (err) => finish(reject, err));
        res.on('close', () => {
          if (!ended && !res.complete) {
            finish(reject, new Error(`ConversationService/${method} 响应连接提前关闭`));
          }
        });
      });

      deadlineTimer = setTimeout(() => {
        const err = new Error(`ConversationService/${method} 请求超时`);
        req.destroy(err);
        finish(reject, err);
      }, effectiveTimeoutMs);

      req.on('error', (err) => finish(reject, err));
      req.setTimeout(effectiveTimeoutMs, () => {
        req.destroy(new Error(`ConversationService/${method} 请求超时`));
      });
      req.end(payload);
    });
  }

  getConversation(conversationId, opts) {
    return this.call('GetConversation', { conversationId }, opts);
  }

  listConversations({ pageSize = 20, includeArchived = false, timeoutMs } = {}) {
    return this.call('ListConversations', { pageSize, includeArchived }, { timeoutMs });
  }

  updateTitle(conversationId, title) {
    return this.call('UpdateConversation', {
      conversationId,
      annotations: { title },
    });
  }
}
