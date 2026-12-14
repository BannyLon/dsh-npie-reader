/**
 * 把一集的音频**先取到本地**，再交给 ffmpeg 解码（0.93.6）。
 *
 * 为什么必须改这一层：0.93.5 之前三条识别路都是 `ffmpeg -i <远端 https 地址>`。
 * 这条路有两个改不掉的性质 ——
 *   ① ffmpeg 只会**单连接顺序**读，代理下一整集 3.8 小时的播客（≈200 MB）
 *      实测只有 80–160 KB/s，光是「取音频」就要 20 分钟以上，而这段时间界面上
 *      只有一条来回走的滚动条，用户以为卡死；
 *   ② 它自己跟 302，插件拿不到重定向目标，`checkPublicUrl` 无从校验 —— 这违反
 *      AGENTS.md 安全不变量第 2 条（第三方给的 URL 必须先过守卫）。
 *
 * 改成「先落地」之后三件事一起解决：
 *   · **并发分块**（实测 3 条连接各 ~100 KB/s，聚合 ~300 KB/s，约 3 倍）；
 *   · **重定向逐跳校验**（地址是第三方 feed 给的）；
 *   · **可重试、可续**：中断后同一集不用从零再下一次。
 *
 * ★ 为什么是「按字节 Range」而不是「按时间 `-ss` 跳」：远端 mp3 没有索引，
 *   ffmpeg 的 input seek 会从文件头线性扫到目标位置。实测 `-ss 5000` 卡满
 *   200 秒仍在扫，等于把「跳过去」变成「多下载一遍」。字节 Range 是 HTTP 层的
 *   能力，服务端 `206` 一给就成立。
 */

import { createWriteStream } from 'node:fs';
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { checkPublicUrl } from './net-guard.js';
import { createProxyAgent, proxyFetch } from './proxy-fetch.js';

/** 单集的字节上限（1 GB）。四小时的 320 kbps 播客约 570 MB，留两倍余量。 */
export const AUDIO_MAX_BYTES = 1024 * 1024 * 1024;
/**
 * 分块大小。4 MB 在 100–150 KB/s 的单连接下约 30 秒一块 —— 这个长度是**抗掐断**的
 * 折中：8 MB 一块要维持 60–80 秒，实测更容易被中间设备 RST（2026-12-14 复现两次）。
 * 块数变多只多几次 CONNECT（每次 0.3–1 秒），比整集重来便宜得多。
 */
const CHUNK_BYTES = 4 * 1024 * 1024;
/**
 * 并发连接数。
 *
 * ★ 实测（2026-12-14，本机 10806 代理，blubrry 156.8 MB）：单连接 80–160 KB/s；
 *   3 并发聚合 450–690 KB/s（约 3–4 倍），全部成功；4 并发里 2 条
 *   `SSL_ERROR_SYSCALL`。3 是收益与失败的平衡点。
 */
const CONCURRENCY = 3;
const MAX_REDIRECTS = 5;
const CHUNK_RETRIES = 4;

/** 一个能被界面直接显示的错误：带一句人话，不带堆栈。 */
export class AudioFetchError extends Error {
  constructor(message, code = 'AUDIO_FETCH') {
    super(message);
    this.name = 'AudioFetchError';
    this.code = code;
  }
}

/** 把字节数说成人话（`218.4 MB`）。 */
export function formatBytes(bytes) {
  const value = Number(bytes ?? 0);
  if (!Number.isFinite(value) || value <= 0) return '0 MB';
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 逐跳解析出最终地址，并对**每一跳**做 SSRF 校验。
 *
 * ★ 校验在请求**之前**（被拒时一个包都不发），与 `page-fetch.js` 的口径一致。
 * ★ 只读响应头就收手：`Range: bytes=0-0` 拿 1 个字节，不触发整集下载。
 *
 * @returns {Promise<{ url: string, totalBytes: number, ranges: boolean, contentType: string }>}
 */
export async function resolveAudioSource(url, { proxy = '', checkUrl = (target) => checkPublicUrl(target), signal } = {}) {
  const agent = createProxyAgent(proxy);
  let current = String(url ?? '').trim();
  if (current === '') throw new AudioFetchError('这一集没有音频地址', 'AUDIO_NO_URL');

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const verdict = await checkUrl(current);
    if (!verdict?.ok) {
      throw new AudioFetchError(
        `音频地址没通过安全检查（${verdict?.reason ?? '地址未通过校验'}）：${current}`,
        'AUDIO_BLOCKED',
      );
    }
    /**
     * ★ 单跳要重试，不是「求稳」而是**必需**：`media.blubrry.com` 的 TLS 握手
     *   实测会偶发 `ECONNRESET`（同一台机器上 curl 连试 3 次全过，Node 连试 5 次
     *   里挂 1–2 次）。这是链路上某一环对被墙域名做的概率性 RST，重试就能跨过去；
     *   没有它，用户看到的是「时好时坏」。
     */
    let response;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        response = await proxyFetch(current, {
          headers: { range: 'bytes=0-0', accept: '*/*' },
          agent,
          signal,
          timeoutMs: 30_000,
        });
        lastError = undefined;
        break;
      } catch (error) {
        if (signal?.aborted) throw new AudioFetchError('已停止', 'AUDIO_ABORTED');
        lastError = error;
        await delay(400 * (attempt + 1), signal);
      }
    }
    if (response === undefined) throw lastError;
    // 这里只关心头，响应体立刻放掉，否则连接会被一个 1 字节的 body 占住。
    response.stream.resume();
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location !== null) {
      current = new URL(location, current).href;
      continue;
    }
    if (response.status >= 400) {
      throw new AudioFetchError(
        `音频服务器拒绝了请求（HTTP ${response.status}）：${current}`,
        'AUDIO_HTTP',
      );
    }
    const contentRange = response.headers.get('content-range') ?? '';
    // `bytes 0-0/219123456` → 总长；`bytes 0-0/*` → 服务端不说，按未知处理。
    const rangeMatch = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim());
    const lengthHeader = Number(response.headers.get('content-length') ?? 0);
    const totalBytes = rangeMatch !== null
      ? Number(rangeMatch[1])
      : (response.status === 200 ? lengthHeader : 0);
    return {
      url: current,
      totalBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0,
      ranges: response.status === 206,
      contentType: response.headers.get('content-type') ?? '',
    };
  }
  throw new AudioFetchError(`重定向超过 ${MAX_REDIRECTS} 跳：${url}`, 'AUDIO_REDIRECT');
}

/** 睡一会儿（重试退避）。 */
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new AudioFetchError('已停止', 'AUDIO_ABORTED'));
    }, { once: true });
  });
}

/**
 * 按字节抓一块，写进文件的指定偏移。
 *
 * ★ 用 `pwrite`（`write(buffer, 0, len, position)`）而不是「顺序 append + 队列」：
 *   并发 worker 各写各的偏移，内核保证互不覆盖，不需要在 JS 里串行化。
 * ★ 进度回调给的是**这一块内已读的字节数**，不是全集的绝对值：调用方按
 *   「已完成块 + 各活跃块」自己汇总，块失败时删掉那一条就等于回滚 —— 用增量
 *   累加的写法在重试时会重复计数（实测进度会越过 100%，156.8 MB 走成 164.5 MB）。
 */
async function fetchChunk({ url, agent, start, end, file, signal, onChunkBytes }) {
  let lastError;
  for (let attempt = 0; attempt < CHUNK_RETRIES; attempt += 1) {
    if (signal?.aborted) throw new AudioFetchError('已停止', 'AUDIO_ABORTED');
    try {
      const response = await proxyFetch(url, {
        headers: { range: `bytes=${start}-${end}`, accept: '*/*' },
        agent,
        signal,
        timeoutMs: 120_000,
      });
      if (response.status !== 206 && response.status !== 200) {
        throw new AudioFetchError(`分块下载失败（HTTP ${response.status}）`, 'AUDIO_HTTP');
      }
      let position = start;
      let read = 0;
      for await (const chunk of response.stream) {
        await file.write(chunk, 0, chunk.length, position);
        position += chunk.length;
        read += chunk.length;
        onChunkBytes(read);
      }
      if (position !== end + 1) {
        throw new AudioFetchError(
          `分块长度不对（要 ${end - start + 1} 字节，拿到 ${position - start}）`,
          'AUDIO_SHORT',
        );
      }
      return;
    } catch (error) {
      if (signal?.aborted) throw new AudioFetchError('已停止', 'AUDIO_ABORTED');
      lastError = error;
      // 指数退避（0.4 / 0.8 / 1.6 / 3.2 秒）：被 RST 之后立刻重连多半还是撞在同一处。
      await delay(400 * 2 ** attempt, signal);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new AudioFetchError('分块下载失败', 'AUDIO_FETCH');
}

/**
 * 不知道总长时的兜底：一条连接顺序读完。
 *
 * ★ 为什么还要留这条路：`Content-Range` 给 `*` 的服务端确实存在（部分 CDN）。
 *   这时并发分块无从下手，但「落地 + 逐跳校验 + 进度」依然成立，只是不提速。
 */
async function downloadSequential({ url, agent, partPath, signal, onProgress, maxBytes }) {
  const response = await proxyFetch(url, {
    headers: { accept: '*/*' },
    agent,
    signal,
    timeoutMs: 120_000,
  });
  if (!response.ok) {
    throw new AudioFetchError(`音频服务器拒绝了请求（HTTP ${response.status}）`, 'AUDIO_HTTP');
  }
  let received = 0;
  await new Promise((resolve, reject) => {
    const out = createWriteStream(partPath);
    response.stream.on('data', (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        response.stream.destroy();
        out.destroy();
        reject(new AudioFetchError(`音频超过 ${formatBytes(maxBytes)}，已放弃`, 'AUDIO_TOO_BIG'));
        return;
      }
      onProgress({ received, total: 0 });
    });
    response.stream.once('error', reject);
    out.once('error', reject);
    out.once('finish', resolve);
    response.stream.pipe(out);
  });
  return received;
}

/**
 * 取一集音频到本地文件。
 *
 * @param {{
 *   url: string,
 *   outPath: string,
 *   proxy?: string,
 *   onProgress?: (state: { received: number, total: number }) => void,
 *   onStage?: (stage: string) => void,
 *   signal?: AbortSignal,
 *   checkUrl?: (url: string) => Promise<{ ok: boolean, reason?: string }>,
 *   maxBytes?: number,
 * }} options
 * @returns {Promise<{ path: string, bytes: number, total: number }>}
 */
export async function downloadAudio({
  url,
  outPath,
  proxy = '',
  onProgress = () => {},
  onStage = () => {},
  signal,
  checkUrl = (target) => checkPublicUrl(target),
  maxBytes = AUDIO_MAX_BYTES,
} = {}) {
  if (String(outPath ?? '') === '') throw new AudioFetchError('没有落盘路径', 'AUDIO_NO_PATH');
  const partPath = `${outPath}.part`;

  // 已经下完的直接复用：换模型重识别、或上一次在识别阶段失败，都不用再取一遍。
  try {
    const existing = await stat(outPath);
    if (existing.size > 0) {
      onProgress({ received: existing.size, total: existing.size });
      return { path: outPath, bytes: existing.size, total: existing.size };
    }
  } catch {
    // 没有就走正常流程。
  }

  onStage('resolving');
  const source = await resolveAudioSource(url, { proxy, checkUrl, signal });
  if (source.totalBytes > maxBytes) {
    throw new AudioFetchError(
      `音频有 ${formatBytes(source.totalBytes)}，超过 ${formatBytes(maxBytes)} 上限`,
      'AUDIO_TOO_BIG',
    );
  }
  const agent = createProxyAgent(proxy);
  onStage('downloading');

  const total = source.totalBytes;
  if (!source.ranges || total === 0) {
    const bytes = await downloadSequential({
      url: source.url, agent, partPath, signal, onProgress, maxBytes,
    });
    await unlink(outPath).catch(() => {});
    await rename(partPath, outPath);
    return { path: outPath, bytes, total: bytes };
  }

  /**
   * ★ 断点续传：`.part.json` 记「哪几块已经落地」。
   *   一整集要 8–15 分钟，中途一次 RST 就从零再来，体验上等于白等 —— 而实测这种
   *   RST 是**必然**会遇上的（2026-12-14 两次跑到 46 MB / 100 MB 处被掐）。
   *   有这个文件，重试只补缺的块。
   */
  const metaPath = `${partPath}.json`;
  const expectedChunks = Math.ceil(total / CHUNK_BYTES);
  let doneChunks = new Set();
  let file;
  try {
    file = await open(partPath, 'r+');
  } catch {
    file = await open(partPath, 'w');
  }
  try {
    await file.truncate(total);
    try {
      const meta = JSON.parse(await readFile(metaPath, 'utf8'));
      if (meta?.total === total && meta?.chunkBytes === CHUNK_BYTES && Array.isArray(meta.done)) {
        doneChunks = new Set(meta.done.filter((index) => (
          Number.isInteger(index) && index >= 0 && index < expectedChunks
        )));
      }
    } catch {
      // 没有 meta、或它坏了 —— 从头来。坏 meta 只损失时间，不损失正确性（块会被重下）。
      doneChunks = new Set();
    }

    // 串行化 meta 写：多个 worker 同时改同一个 JSON 会互相覆盖。
    let metaQueue = Promise.resolve();
    const saveMeta = () => {
      const payload = JSON.stringify({ total, chunkBytes: CHUNK_BYTES, done: [...doneChunks] });
      metaQueue = metaQueue.then(() => writeFile(metaPath, payload)).catch(() => {});
      return metaQueue;
    };

    const chunks = [];
    for (let start = 0; start < total; start += CHUNK_BYTES) {
      chunks.push({ start, end: Math.min(start + CHUNK_BYTES, total) - 1 });
    }
    const bytesOf = (index) => chunks[index].end - chunks[index].start + 1;

    /**
     * 进度 = 已完成块的字节 + 正在写的各块已读字节。
     *
     * ★ 必须这么算：用「增量累加」的话，一块写到一半被 RST、重试又从头写，那半块
     *   就被计了两次 —— 实测 156.8 MB 的文件界面能走成 164.5 MB，然后停在超过
     *   100% 的位置。按块汇总，失败时删掉那一条天然就是回滚。
     */
    let completedBytes = 0;
    for (const index of doneChunks) completedBytes += bytesOf(index);
    const activeBytes = new Map();
    let lastEmit = 0;
    const emitTotal = (force = false) => {
      const now = Date.now();
      // 每 250 ms 报一次：界面上是「156.8 MB 里取到 43 MB」，太密只是白烧 CPU。
      if (!force && now - lastEmit < 250) return;
      lastEmit = now;
      let active = 0;
      for (const value of activeBytes.values()) active += value;
      onProgress({ received: Math.min(total, completedBytes + active), total });
    };
    if (completedBytes > 0) emitTotal(true);
    /**
     * 任一 worker 彻底失败就打断其余。
     * ★ 不能只用 `Promise.all`：它只是「不再等」，剩下的 worker 仍在往同一个 fd 写，
     *   而 `finally` 里已经把文件关了 —— 结果是 `EBADF` 盖掉真正的网络错误。
     */
    const stopper = new AbortController();
    const inner = signal === undefined
      ? stopper.signal
      : (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, stopper.signal]) : stopper.signal);
    let cursor = 0;
    let failure = null;
    const worker = async () => {
      while (cursor < chunks.length) {
        if (inner.aborted) return;
        const index = cursor;
        cursor += 1;
        if (doneChunks.has(index)) continue;
        const chunk = chunks[index];
        try {
          await fetchChunk({
            url: source.url,
            agent,
            start: chunk.start,
            end: chunk.end,
            file,
            signal: inner,
            onChunkBytes: (read) => {
              activeBytes.set(index, read);
              emitTotal();
            },
          });
          activeBytes.delete(index);
          completedBytes += bytesOf(index);
          doneChunks.add(index);
          emitTotal(true);
          await saveMeta();
        } catch (error) {
          // 这一块已报的进度要减掉，否则重试后界面会越过 100%。
          activeBytes.delete(index);
          failure = failure ?? error;
          stopper.abort();
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker));
    if (failure !== null) throw failure;
  } finally {
    await file.close();
  }

  await unlink(metaPath).catch(() => {});
  await unlink(outPath).catch(() => {});
  await rename(partPath, outPath);
  return { path: outPath, bytes: total, total };
}
