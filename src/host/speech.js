/**
 * 云端朗读的**合成器**（宿主半区）。
 *
 * 为什么合成必须在宿主做，而不是在渲染进程直接 `fetch('https://api.siliconflow.cn/…')`：
 *
 *   1. **API Key 不该进渲染进程**。它是计费凭证，一旦出现在浏览器侧，就同时出现在
 *      DevTools 的 Network 面板、任何一次 `console.log(localStorage)`、以及
 *      页面里任何一个第三方脚本的作用域里。
 *   2. **跨域**。`api.siliconflow.cn` 不会为 `dsh-app://app` 这个自定义协议开 CORS，
 *      渲染进程直接发会被预检挡掉（而且报的是「网络错误」，看不出是 CORS）。
 *   3. **缓存要落盘**。同一篇文章重听、暂停后继续、切换语速再切回来，都会重复请求；
 *      按「音色 + 语速 + 文本」做内容寻址缓存，第二次起零成本。
 *
 * ★ 这个模块**不认识 HTTP**：它只做「给我文本，给你 mp3 字节」。路由、鉴权栅栏、
 *   body 解析都在 `speech-routes.js`。这样 `test/speech.test.mjs` 能用注入的假
 *   fetch 把「401 怎么报」「命中缓存还发不发请求」真的跑出来，而不是读源码猜。
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MIMO_ENDPOINT, MIMO_MODEL,
  NEUTTS_VOICE_DEFAULT, SILICON_ENDPOINT, SILICON_MODEL, SPEECH_CHUNK_MAX,
  mimoStylePromptOrDefault, normalizeMimoStylePrompt,
  normalizeMimoVoice, normalizeNeuttsVoice, normalizeSiliconVoice, siliconVoiceParam,
  speechBytes, synthSpeedForEngine,
} from '../speech.js';
import { findFrameSync, skipId3v2 } from '../speech-export.js';

/** 合成请求的超时。云端 TTS 一段 300 字通常 1–3 秒，60 秒是「明显卡死」的界线。 */
const SYNTH_TIMEOUT_MS = 60_000;

/** 缓存目录的体积上限。一篇 3000 字的文章约 0.8–1.5 MB，128 MB 约合 100 篇。 */
export const SPEECH_CACHE_MAX_BYTES = 128 * 1024 * 1024;

/** 缓存文件保留天数：再久没听过的，重合成一次也不心疼。 */
const SPEECH_CACHE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * 带机器可读 `code` 的错误。
 *
 * ★ 为什么不是 `throw new Error('…')`：路由层要按错误类型给不同的 HTTP 状态码
 *   （没填 Key 是 400、Key 无效是 401、余额不足是 402）。靠匹配中文字符串来决定
 *   状态码，改一个字的文案就会静默变成 500。
 */
export class SpeechError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'SpeechError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 缓存文件名：模型 + 音色 + 语速 + 文本（+ 风格指令）的 sha1。
 *
 * ★ 2026-12-30：MiMo 的自定义风格指令会改变合成结果，必须进键，否则改了指令
 *   仍命中旧缓存，用户听到的是**上一版指令**的声音，且界面看不出任何异常。
 * ★ 默认指令（或非 MiMo 引擎）时 style 为空串、**不追加字段**：保持既有缓存键
 *   不变，升级不会让已付过费的云端缓存整批失效。
 */
function cacheKeyOf({ model, voice, speed, text, style = '' }) {
  const base = `${model}\u0000${voice}\u0000${speed}\u0000${text}`;
  return createHash('sha1')
    .update(style === '' ? base : `${base}\u0000${style}`, 'utf8')
    .digest('hex');
}

/**
 * 云端返回的状态码 → 用户看得懂的话 + 机器可读的 code。
 *
 * ★ 上游返回体里绝不能把 Key 原样带出去（安全不变量 6：凭证不进错误信息）：
 *   万一上游把请求头回显在报错 JSON 里，先按当前请求的 Key 做一次抹除再截断。
 */
function describeHttpError(status, bodyText, engine = 'siliconflow', apiKey = '') {
  let detail = String(bodyText ?? '');
  if (apiKey !== '') detail = detail.split(apiKey).join('••••');
  detail = detail.trim().slice(0, 200);
  if (engine === 'mimo') {
    if (status === 401) return new SpeechError('小米 MiMo API Key 无效或已过期。到 MiMo 开放平台重新复制一个，填进插件设置。', 'BAD_KEY', 401);
    if (status === 402) return new SpeechError('小米 MiMo 账户余额不足（或额度不可用）。请到 MiMo 控制台查看账单。', 'NO_BALANCE', 402);
    if (status === 403) return new SpeechError('这个 MiMo Key 没有调用权限（或未开通该模型）。', 'FORBIDDEN', 403);
    if (status === 429) return new SpeechError('小米 MiMo 请求太频繁了，等几秒再点。', 'RATE_LIMITED', 429);
    if (status >= 500) return new SpeechError(`小米 MiMo 服务端出错（HTTP ${status}），稍后重试。`, 'UPSTREAM', 502);
    return new SpeechError(`小米 MiMo 合成失败（HTTP ${status}）${detail ? `：${detail}` : ''}`, 'UPSTREAM', 502);
  }
  if (status === 401) return new SpeechError('API Key 无效或已过期。到硅基流动控制台重新复制一个，填进插件设置。', 'BAD_KEY', 401);
  if (status === 402) return new SpeechError('硅基流动账户余额不足，充值后再试。', 'NO_BALANCE', 402);
  if (status === 403) return new SpeechError('这个 Key 没有语音合成权限（多半是还没实名认证）。', 'FORBIDDEN', 403);
  if (status === 429) return new SpeechError('请求太频繁了，等几秒再点。', 'RATE_LIMITED', 429);
  if (status >= 500) return new SpeechError(`硅基流动服务端出错（HTTP ${status}），稍后重试。`, 'UPSTREAM', 502);
  return new SpeechError(`合成失败（HTTP ${status}）${detail ? `：${detail}` : ''}`, 'UPSTREAM', 502);
}

/**
 * 建一个合成器。
 *
 * @param {{
 *   getApiKey: () => string,
 *   getMimoApiKey?: () => string,
 *   getMimoStylePrompt?: () => string,
 *   cacheDir: string,
 *   log?: (message: string) => void,
 *   fetchImpl?: typeof fetch,
 *   neutts?: { synthesize: (req: { text: string, voice: string, speed: number }) => Promise<{ bytes: Buffer, mime: string }> } | null,
 * }} deps
 *   `getApiKey` 是**函数**而不是字符串：用户在设置页填完 Key 之后必须立刻生效，
 *   传值的话要重启插件才行（而设置页会显示「已保存」，于是这是个静默的假象）。
 *   ★ `neutts` 是可选的本机合成器（0.94.0）：两种引擎共用同一份缓存与 inflight 去重，
 *     但缓存 key 必须带引擎标识，否则「同一段话选云端 / 选本地」会互相命中对方音频。
 *   ★ `getMimoStylePrompt`（2026-12-30）同样传函数：用户在设置里改完风格指令，
 *     下一次合成就要用新的；传值会一直用启动时那份旧指令。
 */
export function createSpeechSynth({
  getApiKey, getMimoApiKey = () => '', getMimoStylePrompt = () => '',
  cacheDir, log = () => {}, fetchImpl = globalThis.fetch, neutts = null,
}) {
  /** 同一段文本正在合成时，第二个请求挂到同一个 Promise 上，不重复计费。 */
  const inflight = new Map();

  async function cachePath(key) {
    return join(cacheDir, `${key}.mp3`);
  }

  async function readCache(key) {
    try {
      const bytes = await readFile(await cachePath(key));
      // 0 字节的缓存文件是「上次写到一半进程被杀」的残骸，当成没有
      return bytes.length > 0 ? bytes : null;
    } catch {
      return null;
    }
  }

  async function writeCache(key, bytes) {
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(await cachePath(key), bytes);
    } catch (error) {
      // ★ 缓存写失败**不能**让这次朗读失败：音频已经拿到了，用户要的是声音，
      //   不是「缓存目录可写」这个性质。
      log(`[朗读] 写缓存失败（不影响本次播放）：${error?.message ?? error}`);
    }
  }

  /**
   * 合成一段文本。
   *
   * @param {{ text: string, voice?: string, speed?: number }} request
   * @returns {Promise<{ bytes: Buffer, mime: string, cached: boolean, bytesBilled: number }>}
   */
  async function synthesize(request) {
    const text = String(request?.text ?? '').trim();
    if (text === '') throw new SpeechError('这段没有可朗读的文本', 'EMPTY_TEXT', 400);
    if (text.length > SPEECH_CHUNK_MAX) {
      // ★ 拒掉而不是截断：截断后用户听到的是「念到一半没了」，且没有任何提示，
      //   他会以为是文章本身不完整。
      throw new SpeechError(`一次最多合成 ${SPEECH_CHUNK_MAX} 字，这段有 ${text.length} 字`, 'TEXT_TOO_LONG', 400);
    }
    // ★ 显式三分支：绝不能写成「非 neutts 就是 siliconflow」—— 那会把 MiMo 的正文
    //   和请求错发给硅基流动，或者拿 MiMo Key 去调硅基流动。
    const engine = request?.engine === 'neutts' ? 'neutts'
      : request?.engine === 'mimo' ? 'mimo' : 'siliconflow';
    const voice = engine === 'neutts'
      ? normalizeNeuttsVoice(request?.voice)
      : engine === 'mimo'
        ? normalizeMimoVoice(request?.voice)
        : normalizeSiliconVoice(request?.voice);
    const speed = synthSpeedForEngine(engine, request?.speed);
    const cacheModel = engine === 'neutts' ? 'neutts-mini-1' : engine === 'mimo' ? MIMO_MODEL : SILICON_MODEL;
    // ★ 自定义风格指令（2026-12-30）：只有 MiMo 有。`customStyle` 为空 = 用默认指令，
    //   此时缓存键与旧版一致；非空才追加进缓存键（见 `cacheKeyOf`）。
    const customStyle = engine === 'mimo' && typeof getMimoStylePrompt === 'function'
      ? normalizeMimoStylePrompt(getMimoStylePrompt())
      : '';
    const stylePrompt = engine === 'mimo' ? mimoStylePromptOrDefault(customStyle) : '';
    const key = cacheKeyOf({
      model: cacheModel,
      voice, speed, text, style: customStyle,
    });

    const cached = await readCache(key);
    if (cached !== null) return { bytes: cached, mime: 'audio/mpeg', cached: true, bytesBilled: 0 };

    const pending = inflight.get(key);
    if (pending !== undefined) {
      const bytes = await pending;
      return { bytes, mime: 'audio/mpeg', cached: true, bytesBilled: 0 };
    }

    /** 本机 NeuTTS 与云端共用同一条缓存 / inflight 通道，只有取字节的方式不同。 */
    const job = engine === 'neutts'
      ? (async () => {
        if (neutts === null) {
          throw new SpeechError('本地 NeuTTS 还没准备好，到「设置 → 朗读」看安装提示。', 'NEUTTS_UNAVAILABLE', 501);
        }
        let result;
        try {
          result = await neutts.synthesize({ text, voice: voice || NEUTTS_VOICE_DEFAULT, speed });
        } catch (error) {
          if (Number.isInteger(error?.status)) throw error;
          throw new SpeechError(`本地 NeuTTS 合成失败：${error?.message ?? error}`, 'NEUTTS_FAILED', 502);
        }
        const bytes = Buffer.from(result.bytes);
        if (bytes.length === 0) throw new SpeechError('本地 NeuTTS 返回了空音频', 'EMPTY_AUDIO', 502);
        await writeCache(key, bytes);
        return bytes;
      })()
      : engine === 'mimo'
        ? (async () => {
          const apiKey = String(typeof getMimoApiKey === 'function' ? getMimoApiKey() : '').trim();
          if (apiKey.length === 0) {
            throw new SpeechError('还没填小米 MiMo 的 API Key。到「设置 → 朗读 → 云端语音」里填一个。', 'NO_KEY', 400);
          }
          let response;
          try {
            response = await fetchImpl(MIMO_ENDPOINT, {
              method: 'POST',
              // ★ 写死官方端点 + 不跟重定向：即便上游返回 302，也绝不带着 Key 跟到别的域。
              redirect: 'manual',
              signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS),
              headers: {
                // 官方文档写 `api-key` 头，OpenAI SDK 示例走 `Authorization: Bearer`；两个都带兼容两种网关。
                'api-key': apiKey,
                authorization: `Bearer ${apiKey}`,
                'content-type': 'application/json',
                accept: 'application/json',
              },
              body: JSON.stringify({
                model: MIMO_MODEL,
                messages: [
                  { role: 'user', content: stylePrompt },
                  { role: 'assistant', content: text },
                ],
                audio: { format: 'mp3', voice },
                stream: false,
              }),
            });
          } catch (error) {
            if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
              throw new SpeechError(`合成超时（${SYNTH_TIMEOUT_MS / 1000} 秒没有响应）`, 'TIMEOUT', 504);
            }
            throw new SpeechError(`连不上 api.xiaomimimo.com：${error?.message ?? error}`, 'NETWORK', 502);
          }
          if (!response.ok) {
            let bodyText = '';
            try { bodyText = await response.text(); } catch { bodyText = ''; }
            throw describeHttpError(response.status, bodyText, 'mimo', apiKey);
          }
          const rawBody = await response.text();
          let payload = null;
          try { payload = JSON.parse(rawBody); } catch { payload = null; }
          const audioData = payload?.choices?.[0]?.message?.audio?.data;
          if (typeof audioData !== 'string' || audioData.trim() === '') {
            throw new SpeechError('小米 MiMo 响应里没有音频数据', 'EMPTY_AUDIO', 502);
          }
          const bytes = Buffer.from(audioData, 'base64');
          if (bytes.byteLength === 0) {
            throw new SpeechError('小米 MiMo 返回了空音频', 'EMPTY_AUDIO', 502);
          }
          // ★ 落盘前确认真是 MP3：缓存文件叫 .mp3，导出靠 concatMp3 无损接帧；
          //   如果上游回了 WAV/HTML 还写进缓存，这节音频会 90 天放不出来。
          if (findFrameSync(bytes, skipId3v2(bytes)) < 0) {
            throw new SpeechError('小米 MiMo 返回的不是有效的 MP3 音频', 'INVALID_AUDIO', 502);
          }
          await writeCache(key, bytes);
          return bytes;
        })()
        : (async () => {
        const apiKey = String(getApiKey() ?? '').trim();
        if (apiKey === '') {
          throw new SpeechError('还没填硅基流动的 API Key。到「设置 → 朗读」里填一个。', 'NO_KEY', 400);
        }
        let response;
        try {
          response = await fetchImpl(SILICON_ENDPOINT, {
            method: 'POST',
            signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS),
            headers: {
              authorization: `Bearer ${apiKey}`,
              'content-type': 'application/json',
              accept: 'audio/mpeg',
            },
            body: JSON.stringify({
              model: SILICON_MODEL,
              input: text,
              // 官方要求形如 `模型:音色`，只写 `claire` 会被当成「不存在的模型」
              voice: siliconVoiceParam(voice),
              response_format: 'mp3',
              speed,
            }),
          });
        } catch (error) {
          if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
            throw new SpeechError(`合成超时（${SYNTH_TIMEOUT_MS / 1000} 秒没有响应）`, 'TIMEOUT', 504);
          }
          throw new SpeechError(`连不上 api.siliconflow.cn：${error?.message ?? error}`, 'NETWORK', 502);
        }
        if (!response.ok) {
          let bodyText = '';
          try { bodyText = await response.text(); } catch { bodyText = ''; }
          throw describeHttpError(response.status, bodyText);
        }
        const buffer = await response.arrayBuffer();
        const bytes = Buffer.from(buffer);
        if (bytes.length === 0) {
          // 200 + 空 body 是「上游静默失败」的典型形态。当成错误报出来，别写进缓存
          // —— 否则这个 0 字节会被缓存 90 天，那篇文章再也读不出声。
          throw new SpeechError('云端返回了空音频', 'EMPTY_AUDIO', 502);
        }
        await writeCache(key, bytes);
        return bytes;
      })();

    inflight.set(key, job);
    try {
      const bytes = await job;
      // ★ bytesBilled 只在「按字节计费的引擎」报非零：硅基流动按字节收费；
      //   本地 NeuTTS 免费，MiMo 官方当前限时免费（MIMO_PRICE_PER_KB = 0）都报 0，
      //   让导出完成时如实报「没有产生费用」。
      const bytesBilled = engine === 'siliconflow' ? speechBytes(text) : 0;
      return { bytes, mime: 'audio/mpeg', cached: false, bytesBilled };
    } finally {
      inflight.delete(key);
    }
  }

  /**
   * 清掉过期的缓存文件。
   *
   * ★ 只按时间清、不做 LRU：这个目录里全是**可再生产物**，清掉只是下次重新合成
   *   一次（花几厘钱）。而按访问时间做 LRU 需要在每次播放时回写 mtime，
   *   那是为几厘钱引入一条会写盘的读路径。
   */
  async function pruneCache(now = Date.now()) {
    let removed = 0;
    let entries;
    try {
      entries = await readdir(cacheDir);
    } catch {
      return { removed, bytes: 0 };
    }
    for (const name of entries) {
      if (!name.endsWith('.mp3')) continue;
      const path = join(cacheDir, name);
      try {
        const info = await stat(path);
        if (now - info.mtimeMs < SPEECH_CACHE_MAX_AGE_MS) continue;
        await unlink(path);
        removed += 1;
      } catch {
        // 文件刚好被别的进程删掉、或者权限不足 —— 都不是需要报出来的事
      }
    }
    return { removed, bytes: 0 };
  }

  /** 缓存占了多少字节（设置页显示用）。 */
  async function cacheUsage() {
    let total = 0;
    let count = 0;
    let entries;
    try {
      entries = await readdir(cacheDir);
    } catch {
      return { count, bytes: total };
    }
    for (const name of entries) {
      if (!name.endsWith('.mp3')) continue;
      try {
        const info = await stat(join(cacheDir, name));
        total += info.size;
        count += 1;
      } catch { /* 同上 */ }
    }
    return { count, bytes: total };
  }

  return { synthesize, pruneCache, cacheUsage, cacheDir };
}
