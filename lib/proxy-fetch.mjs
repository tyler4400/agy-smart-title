/**
 * 零外部依赖的 HTTP/HTTPS 代理感知请求模块。
 *
 * 设计缘由：
 * - Node.js 原生 fetch 默认既不读取 HTTP_PROXY/HTTPS_PROXY 环境变量，也不读取 Windows
 *   系统代理注册表（v2rayN / Clash 启用系统代理时写入的位置）；
 * - 本模块提供三种代理模式：
 *   1. auto（默认）：依次检测继承环境变量 -> Windows 系统代理注册表 -> 直连（自然兼容 TUN 与进程级注入代理）；
 *   2. direct：强制直连（跳过所有代理配置）；
 *   3. custom：使用用户显式指定的 HTTP/HTTPS 代理地址；
 * - 所有模式均强制绕过本机回环地址（localhost / 127.0.0.1 / ::1）及 NO_PROXY 列表，
 *   避免访问本机 Ollama 或本地网关时被误导至外网代理。
 */
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WIN_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WIN_PROXY_TTL_MS = 30_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** WHATWG Fetch 规范禁止直连的端口列表：在发网记账前提前拦截，避免 Node fetch 本地拒发却已扣预算 */
const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
  989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

let winProxyCache = { fetchedAt: 0, value: null };

export function isLoopbackHost(rawHost) {
  const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  return (
    host === 'localhost'
    || host === '::1'
    || host === '0.0.0.0'
    || host.endsWith('.localhost')
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function normalizeProxyUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = `http://${s}`;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseWindowsProxyServer(rawServer, targetProtocol = 'https:') {
  const raw = String(rawServer || '').trim();
  if (!raw) return null;
  if (!raw.includes('=')) return normalizeProxyUrl(raw);

  const map = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
  }
  const preferred = targetProtocol === 'https:'
    ? (map.https || map.http)
    : (map.http || map.https);
  return normalizeProxyUrl(preferred);
}

export function matchesNoProxy(urlObj, rawNoProxy) {
  const host = String(urlObj.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackHost(host)) return true;
  const raw = String(rawNoProxy || '').trim();
  if (!raw) return false;

  for (const part of raw.split(/[,;]/)) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;
    if (token === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const clean = token.replace(/:\d+$/, '').replace(/^\*\./, '.');
    const base = clean.startsWith('.') ? clean.slice(1) : clean;
    if (!base) continue;
    if (host === base || host.endsWith(`.${base}`)) return true;
  }
  return false;
}

async function readWindowsSystemProxy(targetProtocol) {
  if (process.platform !== 'win32') return { proxy: null, override: '' };
  const now = Date.now();
  if (winProxyCache.value && now - winProxyCache.fetchedAt < WIN_PROXY_TTL_MS) {
    return {
      proxy: parseWindowsProxyServer(winProxyCache.value.server, targetProtocol),
      override: winProxyCache.value.override,
    };
  }
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', WIN_REG_KEY], {
      timeout: 1500,
      windowsHide: true,
    });
    const enabledMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    const enabled = enabledMatch ? Number.parseInt(enabledMatch[1], 16) === 1 : false;
    const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    const overrideMatch = stdout.match(/ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i);
    winProxyCache = {
      fetchedAt: now,
      value: {
        server: enabled && serverMatch ? serverMatch[1].trim() : '',
        override: overrideMatch ? overrideMatch[1].trim() : '',
      },
    };
  } catch {
    winProxyCache = { fetchedAt: now, value: { server: '', override: '' } };
  }
  return {
    proxy: parseWindowsProxyServer(winProxyCache.value.server, targetProtocol),
    override: winProxyCache.value.override,
  };
}

function sanitizeProxyForError(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '(空)';
  try {
    const u = new URL(text);
    // 只有含显式 // 与有效主机时才展示 protocol//host，避免把 user:pass@host 的用户名当作协议输出
    if (u.host && /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      return `${u.protocol}//${u.host}`;
    }
    return '(格式无效)';
  } catch {
    return '(格式无效)';
  }
}

/**
 * 按模式解析本次请求应当使用的代理 URL（返回 null 表示直连）。
 */
export async function resolveProxyForUrl(targetUrl, { proxyMode = 'auto', proxyUrl = '', env = process.env } = {}) {
  const urlObj = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  if (isLoopbackHost(urlObj.hostname)) return null;
  if (proxyMode === 'direct') return null;

  if (proxyMode === 'custom') {
    const parsed = normalizeProxyUrl(proxyUrl);
    if (!parsed) {
      throw new Error(`自定义代理地址无效: ${sanitizeProxyForError(proxyUrl)}（仅支持 http:// 或 https://）`);
    }
    return parsed;
  }

  // auto 模式：先看进程继承的环境变量（遵循 NO_PROXY），再查 Windows 系统代理注册表
  const envNoProxy = env.NO_PROXY || env.no_proxy || '';
  if (matchesNoProxy(urlObj, envNoProxy)) return null;

  const envProxyRaw = urlObj.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '');
  const envProxy = normalizeProxyUrl(envProxyRaw);
  if (envProxy) return envProxy;

  const win = await readWindowsSystemProxy(urlObj.protocol);
  if (win.proxy && !matchesNoProxy(urlObj, win.override)) return win.proxy;
  return null;
}

function buildProxyAuthHeader(proxyUrlObj) {
  if (!proxyUrlObj.username && !proxyUrlObj.password) return null;
  const cred = `${decodeURIComponent(proxyUrlObj.username)}:${decodeURIComponent(proxyUrlObj.password)}`;
  return `Basic ${Buffer.from(cred, 'utf8').toString('base64')}`;
}

function makeSimpleResponse(status, headers, bodyBuf) {
  const normalizedHeaders = new Headers();
  for (const [k, v] of Object.entries(headers || {})) {
    if (Array.isArray(v)) {
      for (const item of v) normalizedHeaders.append(k, String(item));
    } else if (v !== undefined) {
      normalizedHeaders.set(k, String(v));
    }
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: normalizedHeaders,
    text: async () => bodyBuf.toString('utf8'),
    json: async () => JSON.parse(bodyBuf.toString('utf8')),
  };
}

function attachBoundedResponse(res, finish, resolvePromise, reject, cleanup) {
  const chunks = [];
  let totalBytes = 0;
  let ended = false;

  res.on('data', (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes > MAX_RESPONSE_BYTES) {
      res.destroy();
      cleanup();
      finish(reject, new Error(`响应体积超过上限 (${MAX_RESPONSE_BYTES} 字节)`));
      return;
    }
    chunks.push(chunk);
  });
  res.on('end', () => {
    ended = true;
    cleanup();
    finish(resolvePromise, makeSimpleResponse(res.statusCode || 0, res.headers, Buffer.concat(chunks)));
  });
  res.on('aborted', () => {
    if (ended) return;
    cleanup();
    finish(reject, new Error('上游响应流被异常中止'));
  });
  res.on('error', (err) => {
    cleanup();
    finish(reject, err);
  });
  res.on('close', () => {
    if (!ended && !res.complete) {
      cleanup();
      finish(reject, new Error('上游响应连接在完整结束前关闭'));
    }
  });
}

function requestViaHttpProxy(targetUrlObj, proxyUrlObj, options = {}, prebuiltProxyAuth = undefined) {
  const method = (options.method || 'GET').toUpperCase();
  const bodyBuf = options.body == null
    ? null
    : Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body), 'utf8');
  const headers = { ...(options.headers || {}) };
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(bodyBuf.length);
  }
  const proxyAuth = prebuiltProxyAuth !== undefined ? prebuiltProxyAuth : buildProxyAuthHeader(proxyUrlObj);
  const proxyPort = Number(proxyUrlObj.port) || (proxyUrlObj.protocol === 'https:' ? 443 : 80);
  const proxyTransport = proxyUrlObj.protocol === 'https:' ? https : http;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 60000;

  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const handles = new Set();
    let deadlineTimer = null;

    const cleanup = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };
    const destroyAll = (err) => {
      for (const h of handles) {
        try { h.destroy(err); } catch {}
      }
      handles.clear();
    };
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (fn === reject) destroyAll();
      fn(val);
    };

    // 总截止时间保护：防止慢速持续传输绕过 socket 空闲超时拖死串行队列
    deadlineTimer = setTimeout(() => {
      const err = new Error(`代理请求总耗时超时 (${timeoutMs}ms)`);
      destroyAll(err);
      finish(reject, err);
    }, timeoutMs);

    const targetPort = Number(targetUrlObj.port) || (targetUrlObj.protocol === 'https:' ? 443 : 80);

    // 明文 HTTP 请求：走标准正向代理请求（不自动跟随跨源重定向）
    if (targetUrlObj.protocol === 'http:') {
      const reqHeaders = { ...headers, Host: targetUrlObj.host };
      if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
      const req = proxyTransport.request({
        hostname: proxyUrlObj.hostname,
        port: proxyPort,
        method,
        path: targetUrlObj.toString(),
        headers: reqHeaders,
      }, (res) => {
        attachBoundedResponse(res, finish, resolvePromise, reject, cleanup);
      });
      handles.add(req);
      req.on('error', (err) => finish(reject, err));
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`代理请求超时 (${timeoutMs}ms)`)));
      if (bodyBuf) req.end(bodyBuf);
      else req.end();
      return;
    }

    // HTTPS 目标：通过 HTTP CONNECT 建隧道后进行 TLS 握手与请求
    const connectHeaders = { Host: `${targetUrlObj.hostname}:${targetPort}` };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;

    const connectReq = proxyTransport.request({
      hostname: proxyUrlObj.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetUrlObj.hostname}:${targetPort}`,
      headers: connectHeaders,
    });
    handles.add(connectReq);

    connectReq.setTimeout(timeoutMs, () => {
      connectReq.destroy(new Error(`代理 CONNECT 建连超时 (${timeoutMs}ms)`));
    });
    connectReq.on('error', (err) => finish(reject, err));

    connectReq.on('connect', (connectRes, socket) => {
      handles.add(socket);
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        finish(reject, new Error(`代理 CONNECT 失败 (HTTP ${connectRes.statusCode})`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: targetUrlObj.hostname,
      });
      handles.add(tlsSocket);
      tlsSocket.on('error', (err) => finish(reject, err));

      const httpsReq = https.request({
        hostname: targetUrlObj.hostname,
        port: targetPort,
        method,
        path: `${targetUrlObj.pathname}${targetUrlObj.search}`,
        headers,
        createConnection: () => tlsSocket,
      }, (res) => {
        attachBoundedResponse(res, finish, resolvePromise, reject, cleanup);
      });
      handles.add(httpsReq);

      httpsReq.on('error', (err) => finish(reject, err));
      httpsReq.setTimeout(timeoutMs, () => httpsReq.destroy(new Error(`HTTPS 请求超时 (${timeoutMs}ms)`)));
      if (bodyBuf) httpsReq.end(bodyBuf);
      else httpsReq.end();
    });

    connectReq.end();
  });
}

/**
 * 代理感知 HTTP 请求封装：存在代理走隧道，无代理走原生 fetch（自动兼容 TUN 与直连）。
 * 安全护栏：非本机远端地址默认强制要求 HTTPS（覆盖任意自定义凭据头），并统一禁止自动跟随跨源重定向。
 */
export async function proxyFetch(url, options = {}, proxyOpts = {}) {
  let urlObj;
  let proxyUrlObj;
  let directRequest = null;
  let proxyAuth = null;
  // 本地地址/协议/凭据/请求头/代理与 Request 构造校验全部在发网与记账之前完成，失败时标记 noRequestSent 避免误扣预算
  try {
    urlObj = url instanceof URL ? url : new URL(String(url));
    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
      throw new Error(`不支持的请求协议: ${urlObj.protocol}`);
    }
    if (urlObj.username || urlObj.password) {
      throw new Error(`请求地址不允许内嵌凭据: ${urlObj.origin}`);
    }
    if (urlObj.protocol === 'http:' && !isLoopbackHost(urlObj.hostname) && !proxyOpts.allowInsecureRemoteHttp) {
      throw new Error(`远端服务仅允许使用 HTTPS 协议: ${urlObj.origin}`);
    }
    if (urlObj.port === '0') {
      throw new Error(`请求地址端口无效: ${urlObj.origin}`);
    }
    proxyUrlObj = await resolveProxyForUrl(urlObj, proxyOpts);
    if (!proxyUrlObj) {
      if (urlObj.port && FETCH_BAD_PORTS.has(Number(urlObj.port))) {
        throw new Error(`Node fetch 禁止访问受限端口 (${urlObj.port}): ${urlObj.origin}`);
      }
      const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 60000;
      const { timeoutMs: _ignored, ...fetchInit } = options;
      if (!fetchInit.signal) fetchInit.signal = AbortSignal.timeout(timeoutMs);
      // 禁止自动跟随重定向，防止 3xx 跨源跳转泄露 x-goog-api-key 等自定义密钥头
      fetchInit.redirect = 'error';
      directRequest = new Request(urlObj.toString(), fetchInit);
    } else {
      // 代理路径同样在发网前完成代理认证解码、方法与请求头合法性校验
      proxyAuth = buildProxyAuthHeader(proxyUrlObj);
      new Request('http://127.0.0.1/', { method: (options.method || 'GET').toUpperCase(), headers: options.headers || {} });
    }
  } catch (err) {
    if (err && typeof err === 'object') {
      try { err.noRequestSent = true; } catch {}
    }
    throw err;
  }

  if (typeof proxyOpts.onBeforeSend === 'function') {
    proxyOpts.onBeforeSend();
  }

  if (!proxyUrlObj) {
    const res = await fetch(directRequest);
    const bodyBuf = await readFetchBodyBounded(res, MAX_RESPONSE_BYTES);
    return makeSimpleResponse(res.status, Object.fromEntries(res.headers.entries()), bodyBuf);
  }

  return requestViaHttpProxy(urlObj, proxyUrlObj, options, proxyAuth);
}

async function readFetchBodyBounded(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`响应体积超过上限 (${maxBytes} 字节)`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}
