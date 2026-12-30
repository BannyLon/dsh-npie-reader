/**
 * 云端朗读（0.55.0）。
 *
 * 这个功能有三处「不真跑就答不了」的地方，所以本文件全部用**注入的假 fetch /
 * 假 audio / 假 req-res** 跑真代码：
 *
 *   1. **没配 Key 时一个请求都不许发**。只断言「抛了错」是不够的 —— 抛错也可能是
 *      「先发了请求、拿到 401 再抛」，那等于把一个空凭证送到公网上。
 *   2. **命中缓存不许再发请求**。这是这个功能唯一省钱的机制；失效了不会报错，
 *      只会每个月多花几十块。
 *   3. **200 + 空 body 不许写进缓存**。写进去的话，那 0 字节会命中 90 天的缓存，
 *      那篇文章从此再也读不出声 —— 而且没有任何报错。
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  CLOUD_PREFIX, LOCAL_PREFIX, SILICON_MODEL, SILICON_PRICE_PER_KB, SILICON_VOICES, SILICON_VOICE_DEFAULT,
  SPEECH_API_PREFIX, SPEECH_CHUNK_MAX, estimateSpeechCost, isSiliconVoice, maskApiKey,
  normalizeSiliconVoice, normalizeSpeechSpeed, parseSpeechVoice, siliconVoiceParam,
  speechBytes, speechVoiceValue,
  MIMO_ENDPOINT, MIMO_MODEL, MIMO_PREFIX, MIMO_STYLE_PROMPT, MIMO_STYLE_PROMPT_MAX, MIMO_VOICES,
  MIMO_VOICE_DEFAULT, isHostSpeechEngine, isMimoVoice, isSpeechEngineConfigured,
  mimoStylePromptOrDefault, normalizeMimoStylePrompt, normalizeMimoVoice,
  speechUsesPlaybackRate, synthSpeedForEngine,
} from '../src/speech.js';
import { SpeechError, createSpeechSynth } from '../src/host/speech.js';
import { makeSpeechRoutes } from '../src/host/speech-routes.js';
import { createCloudPlayer } from '../src/client/speech-engine.js';
import { READING_DEFAULTS, validateSettings } from '../src/reading-settings.js';
import { LIVE_WRITTEN_SETTINGS } from '../src/client/settings-patch.js';
import { publicSettings } from '../src/host/service.js';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const dirs = [];
after(async () => {
  for (const dir of dirs) {
    try { await rm(dir, { recursive: true, force: true }); } catch { /* 沙箱可能拦删除 */ }
  }
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'npie-speech-'));
  dirs.push(dir);
  return dir;
}

/** 假 fetch：记录每一次调用，按 `plan` 依次返回。 */
function fakeFetch(plan) {
  const calls = [];
  const queue = [...plan];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const next = queue.shift();
    if (next === undefined) throw new Error(`fetch 桩：没有为第 ${calls.length} 次调用准备响应`);
    if (next.throw) throw next.throw;
    const bytes = Buffer.from(next.body ?? 'ID3fake-mp3-bytes');
    const status = next.status ?? 200;
    return {
      // ★ 与 Fetch 规范一致：ok 只在 200–299 为真（3xx 在 redirect:'manual' 下 ok 为 false）
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      async text() { return bytes.toString('utf8'); },
    };
  };
  return { impl, calls };
}

function makeSynth({ apiKey = 'sk-test-1234', mimoKey = '', mimoStyle = '', plan = [{}], dir } = {}) {
  const { impl, calls } = fakeFetch(plan);
  const synth = createSpeechSynth({
    getApiKey: () => apiKey,
    getMimoApiKey: () => mimoKey,
    getMimoStylePrompt: () => mimoStyle,
    cacheDir: dir,
    fetchImpl: impl,
  });
  return { synth, calls };
}

// ---------------------------------------------------------------------------
// 一、共用判据
// ---------------------------------------------------------------------------

describe('0.55：音色值的编码', () => {
  it('引擎前缀能往返', () => {
    for (const engine of ['system', 'siliconflow']) {
      const value = speechVoiceValue(engine, 'claire');
      assert.equal(parseSpeechVoice(value).engine, engine);
      assert.equal(parseSpeechVoice(value).voice, 'claire');
    }
    assert.equal(speechVoiceValue('system', 'Tingting'), `${LOCAL_PREFIX}Tingting`);
    assert.equal(speechVoiceValue('siliconflow', 'alex'), `${CLOUD_PREFIX}alex`);
  });

  it('★ 0.54.0 存下的裸名字必须兼容成本机语音', () => {
    // 不兼容的话，升级后用户上次选的音色静默失效，界面上看不出任何异常
    assert.deepEqual(parseSpeechVoice('Tingting'), { engine: 'system', voice: 'Tingting' });
    assert.deepEqual(parseSpeechVoice(''), { engine: 'system', voice: '' });
  });

  it('★ 云端音色 id 非法时落到默认，且空值不会变成「没有引擎」', () => {
    assert.deepEqual(parseSpeechVoice(`${CLOUD_PREFIX}不存在的音色`), {
      engine: 'siliconflow', voice: SILICON_VOICE_DEFAULT,
    });
    assert.equal(normalizeSiliconVoice('nope'), SILICON_VOICE_DEFAULT);
    assert.equal(normalizeSiliconVoice('alex'), 'alex');
    assert.ok(isSiliconVoice(SILICON_VOICE_DEFAULT));
  });

  it('voice 参数是「模型:音色」形态，不是裸音色名', () => {
    // 官方只写 `claire` 会被当成「不存在的模型」，回 4xx
    assert.equal(siliconVoiceParam('claire'), `${SILICON_MODEL}:claire`);
    assert.match(siliconVoiceParam('claire'), /^[^:]+\/[^:]+:[a-z]+$/);
    assert.equal(siliconVoiceParam('不存在'), `${SILICON_MODEL}:${SILICON_VOICE_DEFAULT}`);
  });
});

describe('0.55：计费口径', () => {
  it('★ 按 UTF-8 字节算，一个汉字 3 字节（不是按字符）', () => {
    assert.equal(speechBytes('汉'), 3);
    assert.equal(speechBytes('abc'), 3);
    assert.equal(speechBytes('汉a'), 4);
    // 3000 个汉字 = 9000 字节
    assert.equal(speechBytes('汉'.repeat(3000)), 9000);
  });

  it('★ 估算单价与常量同源：3000 字约 0.45 元', () => {
    const cost = estimateSpeechCost('汉'.repeat(3000));
    assert.ok(Math.abs(cost - 0.45) < 1e-9, `实际 ${cost}`);
    assert.ok(Math.abs(cost - (9000 / 1000) * SILICON_PRICE_PER_KB) < 1e-9);
    // 反向对照：如果哪天有人按「字符数 × 单价」算，这条会立刻红
    assert.notEqual(estimateSpeechCost('汉'.repeat(3000)), 3000 / 1000 * SILICON_PRICE_PER_KB);
  });

  it('语速夹到 [0.25, 4]，非数字回 1', () => {
    assert.equal(normalizeSpeechSpeed(0.1), 0.25);
    assert.equal(normalizeSpeechSpeed(9), 4);
    assert.equal(normalizeSpeechSpeed('x'), 1);
    assert.equal(normalizeSpeechSpeed(1.25), 1.25);
  });
});

describe('0.55：掩码', () => {
  it('只露头尾，且短 Key 整体遮住', () => {
    const masked = maskApiKey('sk-abcdefghijklmn');
    assert.ok(!masked.includes('efghijkl'), `掩码里泄露了中间部分：${masked}`);
    assert.match(masked, /^sk-a.*mn$/);
    assert.equal(maskApiKey(''), '');
    assert.equal(maskApiKey('short'), '••••');
  });
});

// ---------------------------------------------------------------------------
// 二、宿主合成器
// ---------------------------------------------------------------------------

describe('0.55：合成器', () => {
  it('★ 没配 Key 时一个请求都不许发', async () => {
    const dir = await tempDir();
    const { synth, calls } = makeSynth({ apiKey: '   ', dir });
    await assert.rejects(() => synth.synthesize({ text: '你好' }), (error) => {
      assert.equal(error.code, 'NO_KEY');
      assert.equal(error.status, 400);
      return true;
    });
    // 这一条才是重点：抛错也可能是「先发了请求再抛」
    assert.equal(calls.length, 0, '没配 Key 却已经把请求发出去了');
  });

  it('★ 超长文本直接拒，且不发请求（不静默截断）', async () => {
    const dir = await tempDir();
    const { synth, calls } = makeSynth({ dir });
    await assert.rejects(() => synth.synthesize({ text: '字'.repeat(SPEECH_CHUNK_MAX + 1) }), (error) => {
      assert.equal(error.code, 'TEXT_TOO_LONG');
      return true;
    });
    assert.equal(calls.length, 0);
  });

  it('空文本直接拒', async () => {
    const dir = await tempDir();
    const { synth } = makeSynth({ dir });
    await assert.rejects(() => synth.synthesize({ text: '   ' }), (error) => error.code === 'EMPTY_TEXT');
  });

  it('发出去的请求形状正确（端点 / 头 / body）', async () => {
    const dir = await tempDir();
    const { synth, calls } = makeSynth({ apiKey: 'sk-abc', dir, plan: [{ status: 200 }] });
    await synth.synthesize({ text: '你好世界', voice: 'alex', speed: 1.3 });
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.match(call.url, /api\.siliconflow\.cn\/v1\/audio\/speech$/);
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers.authorization, 'Bearer sk-abc');
    assert.equal(call.body.model, SILICON_MODEL);
    assert.equal(call.body.input, '你好世界');
    assert.equal(call.body.voice, `${SILICON_MODEL}:alex`);
    assert.equal(call.body.response_format, 'mp3');
    assert.equal(call.body.speed, 1.3);
  });

  it('★ 命中缓存时不再发请求（这是唯一省钱的地方）', async () => {
    const dir = await tempDir();
    const { synth, calls } = makeSynth({ dir, plan: [{ status: 200 }, { status: 200 }] });
    const first = await synth.synthesize({ text: '同一段文本', voice: 'claire', speed: 1 });
    assert.equal(first.cached, false);
    assert.equal(first.bytesBilled, speechBytes('同一段文本'));
    const second = await synth.synthesize({ text: '同一段文本', voice: 'claire', speed: 1 });
    assert.equal(second.cached, true);
    assert.equal(second.bytesBilled, 0);
    assert.equal(calls.length, 1, '第二次仍然发了请求 —— 缓存没生效');
    // 反向对照：换了语速就是另一份产物，必须重新合成
    await synth.synthesize({ text: '同一段文本', voice: 'claire', speed: 1.3 });
    assert.equal(calls.length, 2);
  });

  it('★ 200 + 空 body 报错且**不写缓存**（否则那篇文章从此读不出声）', async () => {
    const dir = await tempDir();
    const { synth } = makeSynth({ dir, plan: [{ status: 200, body: '' }] });
    await assert.rejects(() => synth.synthesize({ text: '这段会失败' }), (error) => {
      assert.equal(error.code, 'EMPTY_AUDIO');
      return true;
    });
    assert.deepEqual(await readdir(dir).catch(() => []), [], '空音频被写进了缓存');
  });

  it('状态码映射成不同的 code 与 HTTP 状态', async () => {
    const cases = [
      [401, 'BAD_KEY', 401],
      [402, 'NO_BALANCE', 402],
      [403, 'FORBIDDEN', 403],
      [429, 'RATE_LIMITED', 429],
      [500, 'UPSTREAM', 502],
      [418, 'UPSTREAM', 502],
    ];
    for (const [status, code, expected] of cases) {
      const dir = await tempDir();
      const { synth } = makeSynth({ dir, plan: [{ status, body: 'upstream said no' }] });
      await assert.rejects(() => synth.synthesize({ text: '文本' }), (error) => {
        assert.equal(error.code, code, `HTTP ${status} 应该映射成 ${code}`);
        assert.equal(error.status, expected);
        assert.ok(error instanceof SpeechError);
        return true;
      });
    }
  });

  it('★ 同一段文本并发请求只发一次（不重复计费）', async () => {
    const dir = await tempDir();
    const { synth, calls } = makeSynth({ dir, plan: [{ status: 200 }] });
    const [a, b] = await Promise.all([
      synth.synthesize({ text: '并发同一段', voice: 'anna', speed: 1 }),
      synth.synthesize({ text: '并发同一段', voice: 'anna', speed: 1 }),
    ]);
    assert.equal(calls.length, 1, '同一段文本被合成了两次');
    assert.equal(a.bytes.length, b.bytes.length);
  });

  it('网络错误 / 超时各有一句人话', async () => {
    const dir = await tempDir();
    const { synth } = makeSynth({ dir, plan: [{ throw: Object.assign(new Error('boom'), { name: 'TimeoutError' }) }] });
    await assert.rejects(() => synth.synthesize({ text: '文本' }), (error) => error.code === 'TIMEOUT');

    const dir2 = await tempDir();
    const { synth: synth2 } = makeSynth({ dir: dir2, plan: [{ throw: new Error('ECONNREFUSED') }] });
    await assert.rejects(() => synth2.synthesize({ text: '文本' }), (error) => {
      assert.equal(error.code, 'NETWORK');
      assert.match(error.message, /api\.siliconflow\.cn/);
      return true;
    });
  });
});

// ---------------------------------------------------------------------------
// 三、路由
// ---------------------------------------------------------------------------

const TRUSTED = { host: '127.0.0.1:52431', remote: '127.0.0.1' };

function fakeReq({ url = `${SPEECH_API_PREFIX}/config`, method = 'GET', headers = {}, body } = {}) {
  const req = {
    url,
    method,
    headers: { host: TRUSTED.host, ...headers },
    socket: { remoteAddress: TRUSTED.remote },
  };
  req[Symbol.asyncIterator] = async function* iterate() {
    if (body !== undefined) yield Buffer.from(body);
  };
  return req;
}

function fakeRes() {
  return {
    status: 0,
    headers: null,
    chunks: [],
    ended: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(chunk) { if (chunk !== undefined) this.chunks.push(Buffer.from(chunk)); this.ended = true; return this; },
    get body() { return Buffer.concat(this.chunks); },
    get json() { return JSON.parse(Buffer.concat(this.chunks).toString('utf8')); },
  };
}

function makeRoutes({ apiKey = '', mimoKey = '', mimoStyle = '', synth } = {}) {
  let key = apiKey;
  const saved = [];
  let mKey = mimoKey;
  const mSaved = [];
  let mStyle = mimoStyle;
  const sSaved = [];
  const dir = synth ?? null;
  const routes = makeSpeechRoutes({
    synth: dir ?? createSpeechSynth({
      getApiKey: () => key, getMimoApiKey: () => mKey, getMimoStylePrompt: () => mStyle,
      cacheDir: '/nonexistent-npie-test',
    }),
    getApiKey: () => key,
    setApiKey: async (next) => { key = next; saved.push(next); },
    getMimoApiKey: () => mKey,
    setMimoApiKey: async (next) => { mKey = next; mSaved.push(next); },
    getMimoStylePrompt: () => mStyle,
    setMimoStylePrompt: async (next) => { mStyle = next; sSaved.push(next); },
  });
  return {
    handler: routes[0].handler, route: routes[0], saved, keyOf: () => key,
    mSaved, mKeyOf: () => mKey, sSaved, styleOf: () => mStyle,
  };
}

describe('0.55：朗读路由', () => {
  it('挂在独立前缀下', () => {
    assert.equal(SPEECH_API_PREFIX, '/api/dsh-npie-reader/speech');
  });

  it('★ 不可信请求一律 403（三条子判据各来一次反向对照）', async () => {
    const { handler } = makeRoutes({ apiKey: 'sk-secret-value' });
    const cases = [
      ['非回环 socket', fakeReq({ headers: {} })],
      ['Host 不是回环', fakeReq({ headers: { host: 'evil.example.com' } })],
      ['跨站标记', fakeReq({ headers: { 'sec-fetch-site': 'cross-site' } })],
      ['Origin 与 Host 不同', fakeReq({ headers: { origin: 'http://evil.example.com' } })],
    ];
    cases[0][1].socket.remoteAddress = '10.0.0.5';
    for (const [label, req] of cases) {
      const res = fakeRes();
      await handler(req, res);
      assert.equal(res.status, 403, `${label} 应该被挡下`);
    }
    // 反向对照：同一份代码，可信请求必须 200 —— 否则上面四条可能只是「全都 403」
    const res = fakeRes();
    await handler(fakeReq(), res);
    assert.equal(res.status, 200);
  });

  it('★ GET /config 只回掩码，绝不回 Key 原文', async () => {
    const raw = 'sk-super-secret-abcdef123456';
    const { handler } = makeRoutes({ apiKey: raw });
    const res = fakeRes();
    await handler(fakeReq(), res);
    assert.equal(res.status, 200);
    assert.equal(res.json.configured, true);
    assert.ok(!res.body.toString('utf8').includes(raw), '响应体里出现了 Key 原文');
    assert.equal(res.json.masked, maskApiKey(raw));
    assert.equal(res.json.voices.length, SILICON_VOICES.length);
  });

  it('没配 Key 时 configured 为 false，且仍给出音色清单', async () => {
    const { handler } = makeRoutes({ apiKey: '' });
    const res = fakeRes();
    await handler(fakeReq(), res);
    assert.equal(res.json.configured, false);
    assert.equal(res.json.masked, '');
    assert.ok(res.json.voices.length > 0);
  });

  it('★ POST /config 存的是 trim 后的值（控制台复制常带换行）', async () => {
    const { handler, saved, keyOf } = makeRoutes();
    const res = fakeRes();
    await handler(fakeReq({
      method: 'POST',
      body: JSON.stringify({ apiKey: '  sk-abc123\n' }),
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(saved, ['sk-abc123']);
    assert.equal(keyOf(), 'sk-abc123');
  });

  it('★ POST /config 拒掉非法字符（全角/中文混进来必然 401）', async () => {
    const { handler, saved } = makeRoutes();
    const res = fakeRes();
    await handler(fakeReq({ method: 'POST', body: JSON.stringify({ apiKey: 'sk-中文' }) }), res);
    assert.equal(res.status, 400);
    assert.deepEqual(saved, [], '非法值被写进去了');
  });

  it('POST /config 缺字段 / 非 JSON 都是 400，不是 500', async () => {
    const { handler } = makeRoutes();
    for (const body of [JSON.stringify({}), 'not json at all']) {
      const res = fakeRes();
      await handler(fakeReq({ method: 'POST', body }), res);
      assert.equal(res.status, 400, `body=${body}`);
    }
  });

  it('POST /synth 回 audio/mpeg 与字节', async () => {
    const dir = await tempDir();
    const { synth } = makeSynth({ dir, plan: [{ status: 200, body: 'MP3DATA' }] });
    const { handler } = makeRoutes({ apiKey: 'sk-ok', synth });
    const res = fakeRes();
    await handler(fakeReq({
      url: `${SPEECH_API_PREFIX}/synth`,
      method: 'POST',
      body: JSON.stringify({ text: '你好', voice: 'alex', speed: 1 }),
    }), res);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'audio/mpeg');
    assert.equal(res.headers['x-speech-cached'], '0');
    assert.equal(res.body.toString('utf8'), 'MP3DATA');
  });

  it('★ /synth 的失败带上机器可读的 code 与正确的状态码', async () => {
    const { handler } = makeRoutes({ apiKey: '' });
    const res = fakeRes();
    await handler(fakeReq({
      url: `${SPEECH_API_PREFIX}/synth`,
      method: 'POST',
      body: JSON.stringify({ text: '你好' }),
    }), res);
    assert.equal(res.status, 400);
    assert.equal(res.json.code, 'NO_KEY');
  });

  it('未知子路径 404，错误方法 405', async () => {
    const { handler } = makeRoutes();
    const notFound = fakeRes();
    await handler(fakeReq({ url: `${SPEECH_API_PREFIX}/nope` }), notFound);
    assert.equal(notFound.status, 404);

    const wrongMethod = fakeRes();
    await handler(fakeReq({ method: 'DELETE' }), wrongMethod);
    assert.equal(wrongMethod.status, 405);
  });
});

// ---------------------------------------------------------------------------
// 四、交给界面的设置必须剔掉密钥
// ---------------------------------------------------------------------------

describe('0.55：密钥不出宿主进程', () => {
  it('★ publicSettings 剔掉 speechApiKey，但**别的字段一个不少**', () => {
    const raw = 'sk-leak-me-please-1234';
    const out = publicSettings({ ...READING_DEFAULTS, speechApiKey: raw });
    assert.equal(out.speechApiKey, undefined);
    assert.ok(!JSON.stringify(out).includes(raw));
    // 反向对照：不能为了删密钥把整份设置删空。
    // ★ 口径按「剔掉的正好是所有 *ApiKey 字段」，不写死 -1：0.84.0 又加了
    //   asrApiKey（云端识别的 Key，同一条纪律），删两个才对。写死 -1 会在
    //   新增密钥字段时假红，而真漏删（某个 Key 出了宿主）反而没人管。
    assert.equal(out.fontSize, READING_DEFAULTS.fontSize);
    assert.equal(out.readingTheme, READING_DEFAULTS.readingTheme);
    const secretKeys = Object.keys(READING_DEFAULTS).filter((key) => key.endsWith('ApiKey'));
    assert.ok(secretKeys.length >= 1, '前置条件：默认值里至少有一个密钥字段');
    assert.ok(secretKeys.includes('speechApiKey') && secretKeys.includes('asrApiKey'));
    for (const key of secretKeys) assert.equal(out[key], undefined, `${key} 不该出宿主进程`);
    assert.equal(Object.keys(out).length, Object.keys(READING_DEFAULTS).length - secretKeys.length);
  });

  it('★ speechApiKey 登记在 LIVE_WRITTEN_SETTINGS 里（否则点一次保存就清空）', () => {
    assert.ok(
      LIVE_WRITTEN_SETTINGS.includes('speechApiKey'),
      '设置弹窗那份旧快照（没有 Key）会把它覆盖成空串，而界面显示「设置已保存」',
    );
  });
});

// ---------------------------------------------------------------------------
// 五、客户端播放引擎
// ---------------------------------------------------------------------------

function fakeAudio() {
  const listeners = new Map();
  return {
    src: '',
    playbackRate: 1,
    playCount: 0,
    removeAttribute(name) { if (name === 'src') this.src = ''; },
    load() {},
    pause() {},
    async play() { this.playCount += 1; },
    addEventListener(name, fn) { listeners.set(name, fn); },
    emit(name) { listeners.get(name)?.(); },
  };
}

/** 让微任务队列跑干净。 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makePlayer({ failAt = -1, audio = fakeAudio() } = {}) {
  const fetched = [];
  const revoked = [];
  const states = [];
  const errors = [];
  let counter = 0;
  globalThis.URL.createObjectURL = () => { counter += 1; return `blob:fake-${counter}`; };
  globalThis.URL.revokeObjectURL = (url) => { revoked.push(url); };
  const player = createCloudPlayer({
    fetchAudio: async (text) => {
      const index = fetched.length;
      fetched.push(text);
      if (index === failAt) throw new Error(`第 ${index} 块合成失败`);
      return { text, index };
    },
    createAudio: () => audio,
    onState: (state) => { states.push(state); },
    onError: (error) => { errors.push(error.message); },
  });
  return { player, audio, fetched, revoked, states, errors };
}

describe('0.55：播放引擎', () => {
  it('按顺序播，并**预取下一块**', async () => {
    const { player, audio, fetched } = makePlayer();
    player.play(['一', '二', '三'], { voice: 'claire', speed: 1 });
    await tick();
    // 第一块 + 预取的第二块
    assert.deepEqual(fetched, ['一', '二']);
    assert.equal(audio.src, 'blob:fake-1');
    audio.emit('ended');
    await tick();
    assert.equal(audio.src, 'blob:fake-2');
    assert.ok(fetched.includes('三'), '第二块播的时候第三块应该已经在取了');
  });

  it('★ 一块失败就停在那里，不跳过去继续念', async () => {
    const { player, audio, fetched, errors, states } = makePlayer({ failAt: 1 });
    player.play(['一', '二', '三'], { voice: 'claire', speed: 1 });
    await tick();
    audio.emit('ended');
    await tick();
    await tick();
    assert.equal(errors.length, 1);
    assert.match(errors[0], /第 1 块合成失败/);
    assert.equal(states[states.length - 1], 'idle');
    // 失败之后不许再往后取：跳过去继续念 = 用户听到的中间少了一段且毫无提示
    const before = fetched.length;
    audio.emit('ended');
    await tick();
    assert.equal(fetched.length, before, '失败之后还在继续取后面的块');
    assert.equal(player.active, false);
  });

  it('★ stop 之后预取的那块不许再出声', async () => {
    const { player, audio } = makePlayer();
    player.play(['一', '二'], { voice: 'claire', speed: 1 });
    await tick();
    const playedBefore = audio.playCount;
    player.stop();
    assert.equal(player.active, false);
    audio.emit('ended');
    await tick();
    assert.equal(audio.playCount, playedBefore, 'stop 之后仍然播了下一块');
    assert.equal(audio.src, '', 'stop 之后没有把 src 摘掉');
  });

  it('stop 会释放已经建好的 blob URL（不然每播一篇泄一批）', async () => {
    const { player, revoked } = makePlayer();
    player.play(['一'], { voice: 'claire', speed: 1 });
    await tick();
    assert.equal(revoked.length, 0);
    player.stop();
    assert.ok(revoked.length >= 1, 'stop 之后 blob URL 没有释放');
  });

  it('播放被拦（autoplay）时说出来，而不是静默无声', async () => {
    const audio = fakeAudio();
    audio.play = async () => { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); };
    const { player, errors } = makePlayer({ audio });
    player.play(['一'], { voice: 'claire', speed: 1 });
    await tick();
    await tick();
    assert.equal(errors.length, 1);
    assert.match(errors[0], /NotAllowedError/);
  });

  it('空块列表不启动', () => {
    const { player, audio } = makePlayer();
    player.play([], { voice: 'claire', speed: 1 });
    assert.equal(player.active, false);
    assert.equal(audio.playCount, 0);
  });

  it('★ 块内进度：timeupdate 按 currentTime/duration 回传比例（逐句高亮用）', async () => {
    const { player, audio } = makePlayer();
    audio.duration = 10;
    audio.currentTime = 2.5;
    const seen = [];
    player.play(['一', '二'], {
      voice: 'claire', speed: 1,
      onProgress: (index, fraction) => seen.push([index, fraction]),
    });
    await tick();
    audio.emit('timeupdate');
    assert.deepEqual(seen.at(-1), [0, 0.25]);
    audio.currentTime = 99;
    audio.emit('timeupdate');
    assert.deepEqual(seen.at(-1), [0, 0.999], '比例必须夹在 [0, 0.999]：整数 1 会被当成整块播完');
    // 拿不到时长时不报（不能让 NaN 流入进度）
    audio.duration = Number.NaN;
    const before = seen.length;
    audio.emit('timeupdate');
    assert.equal(seen.length, before);
    player.stop();
  });
});

// ---------------------------------------------------------------------------
// 六、组件接线（纯函数表达不了的部分）
// ---------------------------------------------------------------------------

describe('0.55：界面接线', () => {
  it('阅读页的下拉里同时有云端与本机两组', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../src/client/ReaderPage.jsx', import.meta.url), 'utf8');
    assert.match(source, /voiceGroups\.remote/, '没有云端那一组');
    assert.match(source, /voiceGroups\.local/, '没有本机那一组');
    assert.match(source, /<optgroup label="云端/, '两组没有分开显示 —— 用户没法判断自己在花谁的钱');
    assert.match(source, /<optgroup label="本机语音/, '两组没有分开显示');
  });

  it('★ 没配 Key 时不列出云端音色（而不是列出来点了报错）', async () => {
    /* 0.76.1 起这段逻辑搬到 `article-speech.js` 的 `speechVoiceGroups`（设置页与
       阅读页共用一份）。这里守「实现里那条件还在」，**真正的行为判据**在
       `test/speech-prefs.test.mjs`：用假 voices / 假 cloud 真跑，断言 remote 为空。
       两条一起才是完整判据 —— 只留静态那条的话，把条件写反也能骗过它。 */
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../src/client/article-speech.js', import.meta.url), 'utf8');
    const block = /export function speechVoiceGroups\(([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
    assert.ok(block.length > 0, '没找到 speechVoiceGroups 的实现（改名了？这条断言会静默失效）');
    assert.match(block, /cloud\?\.configured === true \? \(cloud\.voices \?\? SILICON_VOICES\) : \[\]/);
  });

  it('★ 设置页有「朗读」这一屏，且能写 Key', async () => {
    const { readFile } = await import('node:fs/promises');
    const page = await readFile(new URL('../src/client/SettingsPage.jsx', import.meta.url), 'utf8');
    assert.match(page, /key: 'speech', label: '朗读'/, '设置页没有朗读这一屏');
    assert.match(page, /<SpeechSettings/);
    const card = await readFile(new URL('../src/client/SpeechSettings.jsx', import.meta.url), 'utf8');
    assert.match(card, /method: 'POST'/, '没有写入 Key 的请求');
    assert.match(card, /npr-settings-changed/, '保存后没有通知阅读页重读配置 —— 用户会以为没保存成功');
    assert.match(card, /type="password"/, 'Key 输入框没有遮起来');
  });

  it('★ 宿主把朗读路由挂上了（不是只写了文件）', async () => {
    const { readFile } = await import('node:fs/promises');
    const service = await readFile(new URL('../src/host/service.js', import.meta.url), 'utf8');
    assert.match(service, /makeSpeechRoutes\(/);
    assert.match(service, /scope\.webServer\.register\(route\)/);
    assert.match(service, /speechCacheDir\(\)/);
  });
});

// ---------------------------------------------------------------------------
// 七、小米 MiMo（mimo-v2.5-tts）：chat/completions 形态、独立 Key、playbackRate 调速
// ---------------------------------------------------------------------------

/** 合法 MPEG 帧头夹具（能被 findFrameSync 识别）+ 硅基流动裸字节对照。 */
const MIMO_MP3 = Buffer.from([0xff, 0xe2, 0x90, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
const MIMO_MP3_2 = Buffer.from([0xff, 0xe2, 0x90, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]);

function mimoJson(buf = MIMO_MP3) {
  return JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    choices: [{
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: '', audio: { id: 'a1', data: buf.toString('base64') } },
    }],
  });
}

describe('MiMo：共用判据与前缀', () => {
  it('音色前缀 mimo: 能往返（中文 Voice ID 原样保留），非法音色落到默认冰糖', () => {
    // ★ 官方预置表：4 个中文 + 4 个英文（另有别名 mimo_default，刻意不列）
    assert.equal(MIMO_VOICES.length, 8);
    assert.deepEqual(MIMO_VOICES.map(v => v.id), ['冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean']);
    assert.ok(MIMO_VOICES.slice(4).every(v => v.label.includes('英文')), '英文音色必须在标签里写明，否则用户会拿它念中文');
    for (const v of MIMO_VOICES) {
      const value = speechVoiceValue('mimo', v.id);
      assert.equal(value, `${MIMO_PREFIX}${v.id}`);
      assert.deepEqual(parseSpeechVoice(value), { engine: 'mimo', voice: v.id });
      assert.ok(isMimoVoice(v.id));
    }
    assert.deepEqual(parseSpeechVoice('mimo:不存在的音色'), { engine: 'mimo', voice: MIMO_VOICE_DEFAULT });
    assert.equal(normalizeMimoVoice('nope'), MIMO_VOICE_DEFAULT);
    assert.equal(normalizeMimoVoice('茉莉'), '茉莉');
  });

  it('isHostSpeechEngine 与 isSpeechEngineConfigured：MiMo 不被硅基流动的 Key 放行', () => {
    assert.equal(isHostSpeechEngine('mimo'), true);
    assert.equal(isHostSpeechEngine('system'), false);
    assert.equal(isSpeechEngineConfigured('mimo', { mimo: { configured: true } }), true);
    assert.equal(isSpeechEngineConfigured('mimo', { configured: true, mimo: { configured: false } }), false);
    assert.equal(isSpeechEngineConfigured('mimo', null), false);
  });

  it('语速分工：MiMo 走 playbackRate（合成恒 1×），硅基流动仍走合成参数', () => {
    assert.equal(speechUsesPlaybackRate('mimo'), true);
    assert.equal(speechUsesPlaybackRate('siliconflow'), false);
    assert.equal(synthSpeedForEngine('mimo', 1.7), 1);
    assert.equal(synthSpeedForEngine('mimo', 0.25), 1);
    assert.equal(synthSpeedForEngine('siliconflow', 1.3), 1.3);
    assert.equal(estimateSpeechCost('汉字', 0), 0);
  });

  it('validateSettings 对 mimoApiKey 用同一套 Key 校验', () => {
    assert.deepEqual(validateSettings({ mimoApiKey: 'sk-mimo-123' }), { mimoApiKey: 'sk-mimo-123' });
    assert.throws(() => validateSettings({ mimoApiKey: 'sk-中文' }), /非法字符/);
    assert.throws(() => validateSettings({ mimoApiKey: 123 }), /字符串/);
  });

  it('validateSettings 接受自定义风格指令（限制长度 / 拒控制字符），且其写者登记在 LIVE_WRITTEN_SETTINGS', () => {
    assert.equal(READING_DEFAULTS.mimoStylePrompt, '');
    assert.deepEqual(validateSettings({ mimoStylePrompt: '用温柔的语气朗读。' }), { mimoStylePrompt: '用温柔的语气朗读。' });
    assert.throws(() => validateSettings({ mimoStylePrompt: '字'.repeat(MIMO_STYLE_PROMPT_MAX + 1) }), /最长/);
    assert.throws(() => validateSettings({ mimoStylePrompt: '语气\u0007轻快' }), /控制字符/);
    assert.throws(() => validateSettings({ mimoStylePrompt: 42 }), /字符串/);
    assert.ok(LIVE_WRITTEN_SETTINGS.includes('mimoStylePrompt'), '设置弹窗的旧快照会把自定义风格指令覆盖掉');
  });
});

describe('MiMo：宿主合成器', () => {
  it('★ MiMo 没配自己的 Key 时拒发（绝不借用硅基流动的 Key 发去小米）', async () => {
    const dir = await tempDir();
    // 硅基流动 Key 明明配着：如果代码错用 getApiKey()，这里就会真把请求发出去
    const { synth, calls } = makeSynth({ apiKey: 'sk-silicon-only', mimoKey: '   ', dir });
    await assert.rejects(() => synth.synthesize({ engine: 'mimo', text: '你好' }), (error) => {
      assert.equal(error.code, 'NO_KEY');
      assert.equal(error.status, 400);
      return true;
    });
    assert.equal(calls.length, 0, '没配 MiMo Key 却已经把请求发到公网');
  });

  it('★ MiMo 请求走 chat/completions，正文在 assistant 消息里，音色与格式在 audio 对象', async () => {
    const dir = await tempDir();
    const { synth, calls } = makeSynth({ mimoKey: 'mimo-key-123', dir, plan: [{ status: 200, body: mimoJson() }] });
    const out = await synth.synthesize({ engine: 'mimo', text: '夜已经深了，城市还在呼吸。', voice: '茉莉', speed: 1.3 });
    assert.equal(out.mime, 'audio/mpeg');
    assert.equal(out.cached, false);
    assert.equal(out.bytesBilled, 0, '限时免费期间不能报计费字节');
    assert.deepEqual(out.bytes, MIMO_MP3);

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.url, MIMO_ENDPOINT);
    assert.equal(call.url, 'https://api.xiaomimimo.com/v1/chat/completions');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.redirect, 'manual', '不跟 302，防把 Key 带去别的域');
    assert.equal(call.init.headers['api-key'], 'mimo-key-123');
    assert.equal(call.init.headers.authorization, 'Bearer mimo-key-123');
    assert.equal(call.body.model, MIMO_MODEL);
    assert.equal(call.body.stream, false);
    assert.deepEqual(call.body.audio, { format: 'mp3', voice: '茉莉' });
    assert.deepEqual(call.body.messages.map(m => m.role), ['user', 'assistant']);
    assert.equal(call.body.messages[1].content, '夜已经深了，城市还在呼吸。', '正文必须放在 assistant 消息');
    assert.equal(call.body.input, undefined);
    assert.equal(call.body.speed, undefined);

    // 非法音色归一到默认，也不把非法值原样发给上游
    const dir2 = await tempDir();
    const s2 = makeSynth({ mimoKey: 'mimo-key-123', dir: dir2, plan: [{ status: 200, body: mimoJson() }] });
    await s2.synth.synthesize({ engine: 'mimo', text: '测试', voice: '不存在音色' });
    assert.deepEqual(s2.calls[0].body.audio, { format: 'mp3', voice: MIMO_VOICE_DEFAULT });
  });

  it('★ 自定义风格指令进 user 消息与缓存键：留空回落默认旁白，换指令不命中旧缓存', async () => {
    const dir = await tempDir();
    const a = makeSynth({ mimoKey: 'mimo-key', mimoStyle: '用温柔、稍慢的语气朗读，句尾轻收。', dir, plan: [{ status: 200, body: mimoJson() }] });
    await a.synth.synthesize({ engine: 'mimo', text: '夜已经深了。', voice: '冰糖' });
    assert.equal(a.calls.length, 1);
    assert.equal(a.calls[0].body.messages[0].content, '用温柔、稍慢的语气朗读，句尾轻收。');
    assert.equal(a.calls[0].body.messages[1].content, '夜已经深了。', '正文仍然只能进 assistant 消息');

    // 同一目录、不同指令：必须重新合成，不能命中上一条缓存
    const b = makeSynth({ mimoKey: 'mimo-key', mimoStyle: '用低沉、悬疑的语气朗读。', dir, plan: [{ status: 200, body: mimoJson(MIMO_MP3_2) }] });
    await b.synth.synthesize({ engine: 'mimo', text: '夜已经深了。', voice: '冰糖' });
    assert.equal(b.calls.length, 1, '改了风格指令仍然命中旧缓存 —— 用户听到的是上一版指令的声音');

    // 留空（或全是空白）：回落默认旁白指令，不把空串发给上游
    const c = makeSynth({ mimoKey: 'mimo-key', mimoStyle: '   \n ', dir, plan: [{ status: 200, body: mimoJson() }] });
    await c.synth.synthesize({ engine: 'mimo', text: '夜已经深了。', voice: '冰糖' });
    assert.equal(c.calls.length, 1);
    assert.equal(c.calls[0].body.messages[0].content, MIMO_STYLE_PROMPT);

    // 规范化：控制字符剔除、换行保留（导演模式就是分段的）
    assert.equal(normalizeMimoStylePrompt(' 第一行\u0007\n第二行 '), '第一行\n第二行');
    assert.equal(mimoStylePromptOrDefault(''), MIMO_STYLE_PROMPT);
    assert.equal(mimoStylePromptOrDefault('照念即可'), '照念即可');
    assert.equal(MIMO_STYLE_PROMPT_MAX, 600);
  });

  it('★ MiMo 按 1× 合成与缓存：换语速命中同一缓存，且不与硅基流动串缓存', async () => {
    const dir = await tempDir();
    const { synth, calls } = makeSynth({
      apiKey: 'sk-silicon', mimoKey: 'mimo-key', dir,
      plan: [{ status: 200, body: mimoJson() }, { status: 200, body: MIMO_MP3_2 }],
    });
    const first = await synth.synthesize({ engine: 'mimo', text: '同一段旁白', voice: '冰糖', speed: 1.7 });
    assert.equal(first.cached, false);
    assert.equal(first.bytesBilled, 0);
    const again = await synth.synthesize({ engine: 'mimo', text: '同一段旁白', voice: '冰糖', speed: 0.85 });
    assert.equal(again.cached, true, '换语速不该重新合成（MiMo 走 playbackRate）');
    assert.deepEqual(again.bytes, MIMO_MP3);
    assert.equal(calls.length, 1);

    // 同文本同音色同语速但不同引擎：绝不能命中 MiMo 的缓存（反之亦然）
    const silicon = await synth.synthesize({ engine: 'siliconflow', text: '同一段旁白', voice: '冰糖', speed: 1 });
    assert.equal(silicon.cached, false);
    assert.equal(calls.length, 2);
    assert.deepEqual(silicon.bytes, MIMO_MP3_2, '硅基流动拿到的是上游原始 MP3 字节');
  });

  it('★ MiMo 空音频或空 data 不写缓存（EMPTY_AUDIO）', async () => {
    for (const payload of [
      JSON.stringify({ choices: [{ message: { content: '没有音频' } }] }),
      mimoJson(Buffer.alloc(0)),
      JSON.stringify({ choices: [{ message: { audio: { data: '' } } }] }),
    ]) {
      const dir = await tempDir();
      const { synth } = makeSynth({ mimoKey: 'mimo-key', dir, plan: [{ status: 200, body: payload }] });
      await assert.rejects(() => synth.synthesize({ engine: 'mimo', text: '这段会失败' }), (e) => e.code === 'EMPTY_AUDIO');
      assert.deepEqual(await readdir(dir).catch(() => []), [], '空/缺失音频被写进了缓存');
    }
  });

  it('★ MiMo 返回非 MP3 字节时不写缓存（防 HTML/WAV 污染 .mp3 缓存）', async () => {
    const dir = await tempDir();
    const fakeWav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt data-not-mp3', 'latin1');
    const { synth } = makeSynth({ mimoKey: 'mimo-key', dir, plan: [{ status: 200, body: mimoJson(fakeWav) }] });
    await assert.rejects(() => synth.synthesize({ engine: 'mimo', text: '返回WAV' }), (e) => e.code === 'INVALID_AUDIO');
    assert.deepEqual(await readdir(dir).catch(() => []), [], '非 MP3 字节混进了 .mp3 缓存');
  });

  it('★ MiMo 错误映射与重定向拦截：401/402/429、302 不当成功，且报错不含 Key 原文', async () => {
    const key = 'mimo-secret-key-abcdef';
    const cases = [
      [401, `{"error":"invalid key ${key}"}`, 'BAD_KEY', 401],
      [402, 'insufficient balance', 'NO_BALANCE', 402],
      [429, 'too many requests', 'RATE_LIMITED', 429],
      [302, 'redirecting', 'UPSTREAM', 502],
      [500, 'internal error', 'UPSTREAM', 502],
    ];
    for (const [status, body, code, httpStatus] of cases) {
      const dir = await tempDir();
      const { synth } = makeSynth({ mimoKey: key, dir, plan: [{ status, body }] });
      await assert.rejects(() => synth.synthesize({ engine: 'mimo', text: '文本' }), (error) => {
        assert.equal(error.code, code, `HTTP ${status}`);
        assert.equal(error.status, httpStatus);
        assert.ok(!error.message.includes(key), `错误信息泄露了 Key 原文：${error.message}`);
        return true;
      });
    }
  });
});

describe('MiMo：朗读路由', () => {
  it('★ GET /config 两家的掩码都正确且不含 Key 原文（MiMo 也只回掩码）', async () => {
    const raw = 'mimo-super-secret-123456';
    const { handler } = makeRoutes({ mimoKey: raw });
    const res = fakeRes();
    await handler(fakeReq(), res);
    assert.equal(res.status, 200);
    assert.equal(res.json.configured, false, '顶层 configured 仍是硅基流动的状态');
    assert.equal(res.json.synthReady, true, '只配了 MiMo Key 时 synthReady 也必须为 true');
    assert.equal(res.json.mimo.configured, true);
    assert.equal(res.json.mimo.masked, maskApiKey(raw));
    assert.equal(res.json.mimo.pricePerKb, 0);
    assert.equal(res.json.mimo.voices.length, MIMO_VOICES.length);
    assert.ok(!res.body.toString('utf8').includes(raw), 'GET /config 泄露了 MiMo Key 原文');
  });

  it('★ POST/GET /config：风格指令可读写、去控制字符、超长与非 mimo 一律拒', async () => {
    const { handler, sSaved, styleOf, saved, mSaved } = makeRoutes({ apiKey: 'sk-keep' });

    const initial = fakeRes();
    await handler(fakeReq(), initial);
    assert.equal(initial.json.mimo.stylePrompt, '');
    assert.equal(initial.json.mimo.stylePromptDefault, MIMO_STYLE_PROMPT);
    assert.equal(initial.json.mimo.stylePromptMax, MIMO_STYLE_PROMPT_MAX);

    const ok = fakeRes();
    await handler(fakeReq({
      method: 'POST',
      body: JSON.stringify({ engine: 'mimo', stylePrompt: '  用轻快上扬的语气。\u0007  ' }),
    }), ok);
    assert.equal(ok.status, 200);
    assert.deepEqual(sSaved, ['用轻快上扬的语气。'], '控制字符没剔掉 / 空白没修剪');
    assert.equal(styleOf(), '用轻快上扬的语气。');
    assert.equal(ok.json.mimo.stylePrompt, '用轻快上扬的语气。');
    assert.deepEqual(saved, [], '写风格指令时改动了硅基流动的 Key');
    assert.deepEqual(mSaved, [], '写风格指令时改动了 MiMo 的 Key');

    const tooLong = fakeRes();
    await handler(fakeReq({
      method: 'POST',
      body: JSON.stringify({ engine: 'mimo', stylePrompt: '字'.repeat(MIMO_STYLE_PROMPT_MAX + 1) }),
    }), tooLong);
    assert.equal(tooLong.status, 400);
    assert.match(tooLong.json.error, /太长/);
    assert.equal(sSaved.length, 1, '超长指令不应该写盘');

    const wrongEngine = fakeRes();
    await handler(fakeReq({
      method: 'POST', body: JSON.stringify({ engine: 'siliconflow', stylePrompt: '语气轻快' }),
    }), wrongEngine);
    assert.equal(wrongEngine.status, 400);

    const mixed = fakeRes();
    await handler(fakeReq({
      method: 'POST', body: JSON.stringify({ engine: 'mimo', apiKey: 'mimo-key', stylePrompt: '语气轻快' }),
    }), mixed);
    assert.equal(mixed.status, 400, '一次改两项无法判断哪项失败，应当拒绝');

    // 空串 = 恢复默认（写入空串，不是不写）
    const reset = fakeRes();
    await handler(fakeReq({
      method: 'POST', body: JSON.stringify({ engine: 'mimo', stylePrompt: '   ' }),
    }), reset);
    assert.equal(reset.status, 200);
    assert.deepEqual(sSaved, ['用轻快上扬的语气。', '']);
    assert.equal(reset.json.mimo.stylePrompt, '');
  });

  it('POST /config 带 engine: mimo 只写 MiMo 的 Key，不碰硅基流动的 Key', async () => {
    const { handler, saved, mSaved, mKeyOf, keyOf } = makeRoutes({ apiKey: 'sk-silicon-keep' });
    const res = fakeRes();
    await handler(fakeReq({
      method: 'POST',
      body: JSON.stringify({ engine: 'mimo', apiKey: '  mimo-abc123\n' }),
    }), res);
    assert.equal(res.status, 200);
    assert.deepEqual(mSaved, ['mimo-abc123']);
    assert.deepEqual(saved, [], '写 MiMo Key 时改动了硅基流动的 Key');
    assert.equal(mKeyOf(), 'mimo-abc123');
    assert.equal(keyOf(), 'sk-silicon-keep');
    assert.equal(res.json.mimo.configured, true);
    assert.equal(res.json.configured, true);
  });

  it('POST /config 拒绝给 MiMo 写非法字符，也拒绝未知 engine', async () => {
    const { handler, saved, mSaved } = makeRoutes();
    const badKey = fakeRes();
    await handler(fakeReq({
      method: 'POST', body: JSON.stringify({ engine: 'mimo', apiKey: 'sk-中文' }),
    }), badKey);
    assert.equal(badKey.status, 400);

    const badEngine = fakeRes();
    await handler(fakeReq({
      method: 'POST', body: JSON.stringify({ engine: 'neutts', apiKey: 'abc12345' }),
    }), badEngine);
    assert.equal(badEngine.status, 400);

    assert.deepEqual(saved, []);
    assert.deepEqual(mSaved, []);
  });

  it('POST /synth 传 engine: mimo 时回 MP3 且计费字节头为 0', async () => {
    const dir = await tempDir();
    const { synth } = makeSynth({ mimoKey: 'mimo-ok', dir, plan: [{ status: 200, body: mimoJson() }] });
    const { handler } = makeRoutes({ mimoKey: 'mimo-ok', synth });
    const res = fakeRes();
    await handler(fakeReq({
      url: `${SPEECH_API_PREFIX}/synth`,
      method: 'POST',
      body: JSON.stringify({ text: '你好世界', voice: '苏打', speed: 1.3, engine: 'mimo' }),
    }), res);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'audio/mpeg');
    assert.equal(res.headers['x-speech-billed-bytes'], '0');
    assert.deepEqual(res.body, MIMO_MP3);
  });
});

describe('MiMo：密钥与设置边界', () => {
  it('★ publicSettings 剔掉 mimoApiKey，且 LIVE_WRITTEN_SETTINGS 包含 mimoApiKey', () => {
    const raw = 'mimo-leak-me-please-9999';
    const out = publicSettings({ ...READING_DEFAULTS, mimoApiKey: raw });
    assert.equal(out.mimoApiKey, undefined);
    assert.ok(!JSON.stringify(out).includes(raw));
    assert.ok(LIVE_WRITTEN_SETTINGS.includes('mimoApiKey'), '不在排除名单里会被设置页保存清空');
    const secretKeys = Object.keys(READING_DEFAULTS).filter(key => key.endsWith('ApiKey'));
    assert.ok(secretKeys.includes('mimoApiKey'));
    assert.equal(Object.keys(out).length, Object.keys(READING_DEFAULTS).length - secretKeys.length);
  });

  it('★ 宿主接线：mimoApiKey 只经内部路由写，不作为 Remote 方法暴露给渲染进程', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../src/host/service.js', import.meta.url), 'utf8');
    const namesBlock = /const names = \[([\s\S]*?)\];/.exec(source)?.[1] ?? '';
    assert.ok(namesBlock.length > 0, '没找到 Remote names 列表');
    assert.ok(!namesBlock.includes('setMimoApiKey'), 'setMimoApiKey 不该进 Remote 白名单');
    assert.ok(!namesBlock.includes('setSpeechApiKey'), 'setSpeechApiKey 也不该进 Remote 白名单');
    assert.match(source, /getMimoApiKey: \(\) => this\.store\.data\.settings\.mimoApiKey/);
    assert.match(source, /setMimoApiKey: key => this\.setMimoApiKey\(key\)/);
  });
});

describe('MiMo：播放器倍速', () => {
  function runPlayer(engine, speed) {
    const audio = fakeAudio();
    const fetchSpeeds = [];
    const player = createCloudPlayer({
      fetchAudio: async (_text, options) => {
        fetchSpeeds.push(options.speed);
        return { fake: true };
      },
      createAudio: () => audio,
    });
    player.play(['第一块', '第二块'], { voice: '冰糖', speed, engine });
    return { player, audio, fetchSpeeds };
  }

  it('★ MiMo 播放：合成按 1× 请求、playbackRate 用目标语速（换语速只改倍速不改合成）', async () => {
    const { player, audio, fetchSpeeds } = runPlayer('mimo', 1.3);
    await tick();
    assert.deepEqual(fetchSpeeds, [1, 1], 'MiMo 不该把 1.3× 当合成参数发出去');
    assert.equal(audio.playbackRate, 1.3, 'MiMo 的语速必须由 <audio>.playbackRate 承担');
    audio.emit('ended');
    await tick();
    assert.equal(audio.playbackRate, 1.3, '切到下一块后倍速丢了');
    player.stop();
  });

  it('硅基流动播放对照：语速走合成参数、playbackRate 保持 1', async () => {
    const { player, audio, fetchSpeeds } = runPlayer('siliconflow', 1.3);
    await tick();
    assert.deepEqual(fetchSpeeds, [1.3, 1.3]);
    assert.equal(audio.playbackRate, 1, '合成已变速时再乘 playbackRate 会快两倍');
    player.stop();
  });
});
