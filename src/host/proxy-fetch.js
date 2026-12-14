/**
 * 经 HTTP 代理取字节：一个给 `fetch` 用的小兼容层（0.93.6）。
 *
 * 为什么需要它：Node 自带的 `fetch`（undici）**完全不读代理环境变量**，也拿不到
 * 系统代理设置。墙外的音频地址在插件里只有两条路 —— 让 `ffmpeg` 带 `-http_proxy`
 * （0.93.5 已做，但它只会单连接顺序下载，一整集 3.8 小时的播客要 20 分钟以上），
 * 或者在这里自己走 CONNECT 隧道，把「并发分块下载」变成可能。
 *
 * ★ 为什么不新增依赖（`undici` / `https-proxy-agent`）：AGENTS.md 明写不新增运行时
 *   依赖。而 Node 的 `https.Agent.createConnection` 本来就是可覆盖的接缝 —— 把
 *   「先 CONNECT 拿裸 socket、再在其上做 TLS」塞进去，之后 `https.request` 的
 *   请求头、chunked 解码、超时、`signal` 全部照旧由 Node 处理，不用自己解析 HTTP。
 *
 * ★ 这里**不做任何安全判断**：URL 校验由调用方（`audio-fetch.js` 的逐跳 `checkUrl`）
 *   负责。把校验放在这一层会让「重定向到私网」漏过去 —— 重定向是调用方跟的。
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

/**
 * 解析 `http://127.0.0.1:10806` 这样的代理地址。
 *
 * ★ 只接受 `http:`：`ffmpeg -http_proxy` 同样只认 HTTP CONNECT，socks5 和 https
 *   代理在两条路径上都不支持。认了却跑不通比直接拒掉更费时间。
 *
 * @param {string} value
 * @returns {{ host: string, port: number, auth: string } | null}
 */
export function parseProxyUrl(value) {
  const text = String(value ?? '').trim();
  if (text === '') return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' || url.hostname === '') return null;
    const port = Number(url.port || 80);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const auth = url.username === ''
      ? ''
      : `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    return { host: url.hostname, port, auth };
  } catch {
    return null;
  }
}

/** 在代理上开一条到 `host:port` 的 CONNECT 隧道，交回**裸 socket**。 */
function openTunnel(proxy, host, port, callback) {
  const headers = { host: `${host}:${port}` };
  if (proxy.auth !== '') {
    headers['proxy-authorization'] = `Basic ${Buffer.from(proxy.auth).toString('base64')}`;
  }
  const request = http.request({
    host: proxy.host,
    port: proxy.port,
    method: 'CONNECT',
    path: `${host}:${port}`,
    headers,
  });
  request.once('connect', (response, socket, head) => {
    if (response.statusCode !== 200) {
      socket.destroy();
      callback(new Error(`代理拒绝了 CONNECT（HTTP ${response.statusCode}）`));
      return;
    }
    // CONNECT 响应之后多读出来的字节属于隧道内容，必须还回去，否则 TLS 握手会缺字节。
    if (head !== undefined && head.length > 0) socket.unshift(head);
    callback(null, socket);
  });
  request.once('error', callback);
  request.end();
}

/** @type {Map<string, https.Agent>} */
const agentCache = new Map();

/**
 * 给一个代理地址取（并缓存）一个 `https.Agent`。
 *
 * ★ 连接复用不是优化而是正确性的一部分：一次并发下载要开 3–4 条连接，每条都重新
 *   CONNECT 的话，代理侧的握手开销会把并发收益吃掉一半。
 *
 * @param {string} proxyValue
 * @returns {https.Agent | null} 代理地址非法时给 `null`，调用方据此退回直连。
 */
export function createProxyAgent(proxyValue) {
  const proxy = parseProxyUrl(proxyValue);
  if (proxy === null) return null;
  const cacheKey = `${proxy.host}:${proxy.port}:${proxy.auth}`;
  const cached = agentCache.get(cacheKey);
  if (cached !== undefined) return cached;

  /**
   * ★ `keepAlive: false` 不是省事，是**必须**：实测 3 并发下 keepAlive 复用到一条
   *   已被中间设备掐断的连接时，得到的是 `ECONNRESET before secure TLS connection
   *   was established` —— 而且连接池里几条一起坏，重试三次全撞在同一个池上。
   *   每次新建连接多花 0.3–1 秒，换来的是「断了只坏一块」。
   */
  const agent = new https.Agent({ keepAlive: false, maxSockets: 8 });
  /**
   * ★ `createConnection` 的返回值必须是**已经 TLS 过的** socket：`https.Agent`
   *   拿到它之后不再自己握手。所以这里先 CONNECT 再 `tls.connect({ socket })`。
   * ★ `servername` 必须显式给目标域名，否则 TLS 会用隧道对端（代理）的名字做 SNI，
   *   证书校验必然失败 —— 而且报错是 `ERR_TLS_CERT_ALTNAME_INVALID`，看起来像
   *   「证书不对」，实际是 SNI 填错了。
   */
  agent.createConnection = (options, oncreate) => {
    const host = options.host;
    const port = Number(options.port ?? 443);
    openTunnel(proxy, host, port, (error, socket) => {
      if (error) {
        oncreate(error);
        return;
      }
      const secured = tls.connect({
        socket,
        servername: options.servername ?? host,
        ALPNProtocols: ['http/1.1'],
      });
      secured.once('error', oncreate);
      secured.once('secureConnect', () => oncreate(null, secured));
    });
  };
  agentCache.set(cacheKey, agent);
  return agent;
}

/**
 * 把一个 `IncomingMessage` 包成 `fetch` 风格的响应。
 *
 * 只实现这里真用得上的五个成员：`status`、`headers.get`、`arrayBuffer`、
 * `text`、以及原样的 `stream`（并发下载直接吃流，少一次整块拼接）。
 */
function wrapResponse(incoming) {
  const lower = new Map();
  for (const [name, value] of Object.entries(incoming.headers)) {
    lower.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value ?? ''));
  }
  return {
    status: incoming.statusCode ?? 0,
    ok: (incoming.statusCode ?? 0) >= 200 && (incoming.statusCode ?? 0) < 300,
    stream: incoming,
    headers: { get: (name) => lower.get(String(name).toLowerCase()) ?? null },
    async arrayBuffer() {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      return Buffer.concat(chunks).buffer.slice(0);
    },
    async text() {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}

/**
 * 发一个请求，形状与 `fetch` 子集一致。
 *
 * @param {string} url
 * @param {{
 *   method?: string,
 *   headers?: Record<string, string>,
 *   agent?: import('node:https').Agent | null,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} [options]
 *   `agent` 为 `null` 表示直连（不设代理）。
 * @returns {Promise<ReturnType<typeof wrapResponse>>}
 */
export async function proxyFetch(url, options = {}) {
  const { method = 'GET', headers = {}, agent = null, signal, timeoutMs = 0 } = options;
  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`不支持的协议：${target.protocol}`);
  }
  const lib = target.protocol === 'http:' ? http : https;
  const requestOptions = {
    method,
    host: target.hostname,
    port: Number(target.port || (target.protocol === 'http:' ? 80 : 443)),
    path: `${target.pathname}${target.search}`,
    headers,
    signal,
  };
  // 直连时把 agent 显式设成 undefined，交给 Node 的默认池；`null` 会被当成非法值。
  if (agent !== null) requestOptions.agent = agent;

  return await new Promise((resolve, reject) => {
    const request = lib.request(requestOptions, (incoming) => resolve(wrapResponse(incoming)));
    request.once('error', reject);
    if (timeoutMs > 0) {
      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`));
      });
    }
    request.end();
  });
}
