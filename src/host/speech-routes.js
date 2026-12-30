/**
 * 朗读的 HTTP 面（宿主半区）。
 *
 * 三条路由，都挂在 `SPEECH_API_PREFIX` 下：
 *
 *   GET  /config   有没有配 Key（**只回掩码**）、可选音色、模型与单价
 *   POST /config   写入 / 清空 API Key
 *   POST /synth    合成一段文本 → `audio/mpeg` 字节
 *
 * ★ 每条路由都过 `isTrustedLocalRequest` 栅栏。理由与 `library-routes.js` 相同：
 *   宿主派发插件路由**不经过**它自己的鉴权拦截器（先精确路由、再鉴权），所以这里
 *   漏一条就等于把「用用户的 Key 去花钱」敞开给任何能访问本机端口的东西。
 *   这条通道的敏感度比书架更高 —— 书架泄露的是数据，这里泄露的是**计费凭证**。
 *
 * ★ `/config` 的 GET **绝不回完整 Key**，只回 `maskApiKey()` 之后的形态。设置页需要
 *   回答的是「填了没有」，不是「填的是什么」。
 *
 * ★ 为什么 `/synth` 回二进制而不是 JSON 里塞 base64：base64 会膨胀 33%，而这段
 *   字节马上要进 `<audio>` 播放 —— 膨胀的每一字节都要过一遍 IPC 与一次解码。
 */

import { isTrustedLocalRequest } from './trust.js';
import {
  MIMO_MODEL, MIMO_PRICE_PER_KB, MIMO_STYLE_PROMPT, MIMO_STYLE_PROMPT_MAX,
  MIMO_VOICE_DEFAULT, MIMO_VOICES,
  NEUTTS_VOICE_DEFAULT, NEUTTS_VOICES, SILICON_MODEL, SILICON_PRICE_PER_KB,
  SILICON_VOICE_DEFAULT, SILICON_VOICES, SPEECH_API_PREFIX, SPEECH_CHUNK_MAX,
  maskApiKey, normalizeMimoStylePrompt,
} from '../speech.js';
import { probeNeutts } from './neutts.js';

// 前缀的真值在共用模块里（浏览器半区也要用）。这里转出去，方便调用点就近 import。
export { SPEECH_API_PREFIX };

/** `/synth` 的 body 上限。1000 个汉字 ≈ 3 KB，留足 JSON 转义与空格。 */
const SYNTH_BODY_LIMIT = 16 * 1024;

/**
 * `/config` 的 body 上限。
 * Key 是几十字节；自定义风格指令上限 600 字（中文 UTF-8 最多约 1.8 KB），
 * 加上 JSON 转义与空格，1 KB 不够 —— 2026-12-30 从 1024 抬到 8192。
 */
const CONFIG_BODY_LIMIT = 8 * 1024;

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(payload);
}

function forbidden(res) {
  sendJson(res, 403, { ok: false, error: 'forbidden' });
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return {};
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('body must be a JSON object');
  }
  return parsed;
}

/**
 * @param {{
 *   synth: ReturnType<import('./speech.js').createSpeechSynth>,
 *   getApiKey: () => string,
 *   setApiKey: (key: string) => Promise<void>,
 *   getMimoApiKey?: () => string,
 *   setMimoApiKey?: (key: string) => Promise<void>,
 *   getMimoStylePrompt?: () => string,
 *   setMimoStylePrompt?: (prompt: string) => Promise<void>,
 *   log?: (message: string) => void,
 *   neuttsProbe?: typeof probeNeutts,
 *   modelDir?: string,
 * }} deps
 */
export function makeSpeechRoutes({
  synth, getApiKey, setApiKey, getMimoApiKey = () => '', setMimoApiKey = null,
  getMimoStylePrompt = () => '', setMimoStylePrompt = null,
  log = () => {}, neuttsProbe = probeNeutts, modelDir = '',
}) {
  /** 探测结果缓存 10 秒：GET /config 会被多个入口调用，不该每次都 spawn 一次 Python。 */
  let probeCache = null;
  async function neuttsStatus(force = false) {
    if (!force && probeCache !== null && Date.now() - probeCache.at < 10_000) return probeCache.value;
    const value = await neuttsProbe({ modelDir });
    probeCache = { at: Date.now(), value };
    return value;
  }

  /** 配置状态。GET 与 POST 共用一份，避免两处各写一遍「什么算已配置」。 */
  function configPayload(neutts = null) {
    const key = String(getApiKey() ?? '');
    const configured = key.trim() !== '';
    const mimoKey = String(typeof getMimoApiKey === 'function' ? getMimoApiKey() : '').trim();
    const mimoConfigured = mimoKey !== '';
    const state = neutts === null
      ? { ready: false, reason: '', hint: '' }
      : { ready: neutts.ready === true, reason: neutts.reason ?? '', hint: neutts.hint ?? '' };
    return {
      ok: true,
      // ★ 「已配置」的判据是**去掉空白后非空**，与合成器里那条判据同源
      configured,
      // ★ 走宿主 `/synth` 的引擎有三条；客户端下拉与导出靠这个总开关
      synthReady: configured || state.ready || mimoConfigured,
      masked: maskApiKey(key.trim()),
      model: SILICON_MODEL,
      voiceDefault: SILICON_VOICE_DEFAULT,
      pricePerKb: SILICON_PRICE_PER_KB,
      chunkMax: SPEECH_CHUNK_MAX,
      voices: SILICON_VOICES,
      mimo: {
        configured: mimoConfigured,
        masked: maskApiKey(mimoKey),
        model: MIMO_MODEL,
        voiceDefault: MIMO_VOICE_DEFAULT,
        pricePerKb: MIMO_PRICE_PER_KB,
        voices: MIMO_VOICES,
        // ★ 2026-12-30：风格指令是用户自己写的自然语言，不是凭证，可以回给界面
        //   （设置页的输入框要显示已保存的内容）。空串表示用 `stylePromptDefault`。
        stylePrompt: normalizeMimoStylePrompt(
          typeof getMimoStylePrompt === 'function' ? getMimoStylePrompt() : '',
        ),
        stylePromptDefault: MIMO_STYLE_PROMPT,
        stylePromptMax: MIMO_STYLE_PROMPT_MAX,
      },
      neutts: {
        ...state,
        voices: NEUTTS_VOICES,
        voiceDefault: NEUTTS_VOICE_DEFAULT,
      },
    };
  }

  return [{
    kind: 'prefix',
    path: SPEECH_API_PREFIX,
    handler: async (req, res) => {
      if (!isTrustedLocalRequest(req)) return forbidden(res);
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const rest = pathname.slice(SPEECH_API_PREFIX.length);
      const method = req.method ?? 'GET';

      if (rest === '/config') {
        if (method === 'GET') {
          const force = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('refresh') === '1';
          return sendJson(res, 200, configPayload(await neuttsStatus(force)));
        }
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        let body;
        try {
          body = await readBody(req, CONFIG_BODY_LIMIT);
        } catch {
          return sendJson(res, 400, { ok: false, error: '请求内容不是合法的 JSON' });
        }
        /**
         * ★ 2026-12-30：同一个 POST 现在承载两件事 —— 写 API Key 与写 MiMo 的
         *   自定义风格指令。两者都**只在本机信任栅栏后**可写，且一次只改一项：
         *   混在一起提交时无法判断「哪一项写失败了」，且调用方（设置页）本来就
         *   是两个独立按钮。字段靠 `apiKey` / `stylePrompt` 是否存在区分。
         */
        const hasKey = Object.hasOwn(body, 'apiKey');
        const hasStyle = Object.hasOwn(body, 'stylePrompt');
        if (!hasKey && !hasStyle) {
          return sendJson(res, 400, { ok: false, error: '缺少 apiKey 或 stylePrompt 字段' });
        }
        if (hasKey && hasStyle) {
          return sendJson(res, 400, { ok: false, error: '一次只能改一项：API Key 或风格指令' });
        }
        if (hasStyle) {
          if (body.engine !== 'mimo') {
            return sendJson(res, 400, { ok: false, error: '只有小米 MiMo 支持自定义风格指令' });
          }
          if (typeof setMimoStylePrompt !== 'function') {
            return sendJson(res, 501, { ok: false, error: '小米 MiMo 配置尚未接入宿主' });
          }
          if (typeof body.stylePrompt !== 'string') {
            return sendJson(res, 400, { ok: false, error: '风格指令必须是字符串' });
          }
          // ★ 先归一（去控制字符 / 修剪空白），再按归一后的长度判上限：
          //   否则「600 字内容 + 换行」会被当成超长，而实际内容并没有超。
          const prompt = normalizeMimoStylePrompt(body.stylePrompt);
          if (prompt.length > MIMO_STYLE_PROMPT_MAX) {
            return sendJson(res, 400, { ok: false, error: `风格指令太长（最多 ${MIMO_STYLE_PROMPT_MAX} 字，当前 ${prompt.length} 字）` });
          }
          try {
            await setMimoStylePrompt(prompt);
          } catch (error) {
            log(`[朗读] 保存风格指令失败：${error?.message ?? error}`);
            return sendJson(res, 500, { ok: false, error: '保存失败，设置文件可能不可写' });
          }
          return sendJson(res, 200, configPayload(await neuttsStatus()));
        }
        if (typeof body.apiKey !== 'string') {
          return sendJson(res, 400, { ok: false, error: '缺少 apiKey 字段' });
        }
        // ★ 按 engine 指定写哪把 Key；不传时默认 siliconflow（兼容 0.55.0 以来的调用方）。
        //   不允许把 MiMo Key 写进 speechApiKey（反之亦然），也不允许给本机/NeuTTS 塞 Key。
        const target = body.engine === undefined ? 'siliconflow' : body.engine;
        if (target !== 'siliconflow' && target !== 'mimo') {
          return sendJson(res, 400, { ok: false, error: '这个朗读引擎不支持配置 API Key' });
        }
        if (target === 'mimo' && typeof setMimoApiKey !== 'function') {
          return sendJson(res, 501, { ok: false, error: '小米 MiMo 配置尚未接入宿主' });
        }
        /**
         * ★ Key 里的空白**先剔掉**再存：从控制台复制时常带一个换行，存进去之后
         *   拼进 `Bearer ` 头会变成 `Bearer sk-xxx\n`，服务端回 401 —— 而界面上
         *   显示「已配置」，用户会认为「这个 Key 是坏的」。
         */
        const next = body.apiKey.trim();
        if (next.length > 200) return sendJson(res, 400, { ok: false, error: 'API Key 太长（最多 200 字符）' });
        // 只允许可见 ASCII：中文/全角字符混进来必然 401，早点拦住说得清
        if (next !== '' && !/^[\x21-\x7e]+$/.test(next)) {
          return sendJson(res, 400, { ok: false, error: 'API Key 里有非法字符（应当是一串英文字母与数字）' });
        }
        try {
          if (target === 'mimo') await setMimoApiKey(next);
          else await setApiKey(next);
        } catch (error) {
          log(`[朗读] 保存 API Key 失败：${error?.message ?? error}`);
          return sendJson(res, 500, { ok: false, error: '保存失败，设置文件可能不可写' });
        }
        return sendJson(res, 200, configPayload(await neuttsStatus()));
      }

      if (rest === '/synth') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        let body;
        try {
          body = await readBody(req, SYNTH_BODY_LIMIT);
        } catch {
          return sendJson(res, 400, { ok: false, error: '请求内容不是合法的 JSON' });
        }
        try {
          const result = await synth.synthesize(body);
          res.writeHead(200, {
            'content-type': result.mime,
            'content-length': String(result.bytes.length),
            // 内容寻址的产物：同一段文本同一音色永远得到同一份字节，可以放心长缓存。
            // 但用 `private` 而不是 `public` —— 它是用户付过钱的产物，不该进共享缓存。
            'cache-control': 'private, max-age=86400',
            'x-speech-cached': result.cached ? '1' : '0',
            'x-speech-billed-bytes': String(result.bytesBilled),
            'referrer-policy': 'no-referrer',
          });
          return res.end(result.bytes);
        } catch (error) {
          const status = Number.isInteger(error?.status) ? error.status : 500;
          if (status >= 500) log(`[朗读] 合成失败：${error?.message ?? error}`);
          return sendJson(res, status, { ok: false, code: error?.code ?? 'UNKNOWN', error: error?.message ?? String(error) });
        }
      }

      return sendJson(res, 404, { ok: false, error: 'not found' });
    },
  }];
}
