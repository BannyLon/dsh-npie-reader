/**
 * 本地 NeuTTS Mini 1 引擎（0.94.0）的行为判据。
 *
 * ★ 全部用注入的假合成器 / 假探测真跑，不依赖用户本机装没装 Python 包或模型：
 *   要验的是「选了本地 NeuTTS 之后，整条链路不碰云端 Key、不重复计费、缓存与
 *   云端隔离、导出与听书都拿到同一份 MP3」—— 这些只有真跑合成器才看得出来。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  NEUTTS_PREFIX, NEUTTS_VOICES, SPEECH_API_PREFIX,
  isHostSpeechEngine, parseSpeechVoice, speechVoiceValue,
} from '../src/speech.js';
import {
  NEUTTS_SUBCHUNK_MAX, createNeuttsSynth, findNeuttsPython, probeNeutts, splitForNeutts,
} from '../src/host/neutts.js';
import { createSpeechSynth } from '../src/host/speech.js';
import { makeSpeechRoutes } from '../src/host/speech-routes.js';
import { speechVoiceGroups, activeSpeechVoiceValue } from '../src/client/article-speech.js';
import { ebookSpeechPlan } from '../src/client/ebook-speech.js';
import { planSpeechExport, exportQuote } from '../src/speech-export.js';

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), `npie-neutts-${process.pid}-`));
  dirs.push(dir);
  return dir;
}

const TRUSTED = { host: '127.0.0.1:52431', remote: '127.0.0.1' };
function fakeReq({ url = `${SPEECH_API_PREFIX}/config`, method = 'GET', body } = {}) {
  const req = {
    url, method,
    headers: { host: TRUSTED.host },
    socket: { remoteAddress: TRUSTED.remote },
  };
  req[Symbol.asyncIterator] = async function* iterate() {
    if (body !== undefined) yield Buffer.from(body);
  };
  return req;
}
function fakeRes() {
  return {
    status: 0, headers: null, chunks: [],
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(chunk) { if (chunk !== undefined) this.chunks.push(Buffer.from(chunk)); return this; },
    get body() { return Buffer.concat(this.chunks); },
    get json() { return JSON.parse(Buffer.concat(this.chunks).toString('utf8')); },
  };
}

describe('NeuTTS：音色值与客户端分组', () => {
  it('neutts: 前缀能往返，非法音色落到默认', () => {
    for (const voice of NEUTTS_VOICES) {
      const value = speechVoiceValue('neutts', voice.id);
      assert.equal(value, `${NEUTTS_PREFIX}${voice.id}`);
      assert.deepEqual(parseSpeechVoice(value), { engine: 'neutts', voice: voice.id });
    }
    assert.deepEqual(parseSpeechVoice(`${NEUTTS_PREFIX}nope`), {
      engine: 'neutts', voice: 'mei',
    });
    assert.equal(isHostSpeechEngine('neutts'), true);
    assert.equal(isHostSpeechEngine('system'), false);
  });

  it('只有探测就绪才列出本地音色，且不在下拉里出现未装好的选项', () => {
    const cloud = { configured: false, neutts: { ready: true, voices: NEUTTS_VOICES } };
    const groups = speechVoiceGroups({ voices: [], cloud });
    assert.equal(groups.neutts.length, NEUTTS_VOICES.length);
    assert.equal(groups.remote.length, 0);
    assert.equal(activeSpeechVoiceValue({ value: 'neutts:mei', cloud }), 'neutts:mei');
    assert.equal(activeSpeechVoiceValue({ value: 'neutts:mei', cloud: { neutts: { ready: false } } }), '');
  });
});

describe('NeuTTS：宿主侧切块与合成分发', () => {
  it('★ 跳过 PATH 前面没装 neutts 的解释器，选中真正装了包的那个', async () => {
    const picked = await findNeuttsPython({
      findExecImpl: async ([name]) => (name.includes('/') ? `/bin${name}` : `/usr/bin/${name}`),
      probeImpl: async (path) => {
        if (path !== '/bin/opt/homebrew/opt/python@3.11/bin/python3.11') throw new Error('no module');
      },
    });
    assert.equal(picked, '/bin/opt/homebrew/opt/python@3.11/bin/python3.11');
  });

  it('★ 合成器不传 modelDir 时自己解析手放目录，且强制离线不触网', async () => {
    const home = await tempDir();
    const dir = join(home, '.cache', 'huggingface', 'NeuTTS');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'neutts-backbone-q8_0.gguf'), 'x');
    await writeFile(join(dir, 'neutts-decoder-q8_0.gguf'), 'x');
    let seen = null;
    const synth = createNeuttsSynth({
      python: '/fake/python3', ffmpeg: '/fake/ffmpeg',
      env: { HOME: home },
      findPythonImpl: async () => '/fake/python3',
      spawnImpl: (_py, args, opts) => {
        seen = { args, env: opts.env };
        const listeners = {};
        const child = {
          stdin: { write: () => queueMicrotask(() => listeners.data?.('{"ok": false, "error": "stop"}\n')) },
          stdout: { setEncoding() {}, on: (_ev, fn) => { listeners.data = fn; } },
          stderr: { setEncoding() {}, on() {} },
          exitCode: 0, killed: false, on() {}, kill() {},
        };
        queueMicrotask(() => listeners.data?.('{"ready": true}\n'));
        return child;
      },
    });
    try {
      // 假桥接在收到请求时直接回失败，只为验证启动参数，不触碰 ffmpeg
      await synth.synthesize({ text: '测试', voice: 'mei', speed: 1 });
    } catch { /* 预期 */ } finally { synth.dispose(); }
    assert.equal(seen.args[3], dir);
    assert.equal(seen.env.HF_HUB_OFFLINE, '1');
  });

  it('按句切到 120 字以内，逐字拼回原文', () => {
    const text = '第一句很长，讲的是本地朗读不花钱。'.repeat(12) + '最后一句。';
    const parts = splitForNeutts(text);
    assert.ok(parts.length > 1);
    for (const part of parts) assert.ok(part.length <= NEUTTS_SUBCHUNK_MAX, `超长子块：${part.length}`);
    assert.equal(parts.join(''), text);
    assert.deepEqual(splitForNeutts('  '), []);
  });

  it('★ engine=neutts 不碰云端 fetch、不计费，且缓存与云端隔离', async () => {
    const dir = await tempDir();
    const calls = [];
    const synth = createSpeechSynth({
      getApiKey: () => 'sk-should-not-be-used',
      cacheDir: dir,
      fetchImpl: async () => { calls.push('cloud'); throw new Error('不该走云端'); },
      neutts: {
        synthesize: async (req) => {
          calls.push(req);
          return { bytes: Buffer.from(`NEUTTS-${req.voice}-${req.speed}`), mime: 'audio/mpeg' };
        },
      },
    });
    const a = await synth.synthesize({ text: '本地读这一段', voice: 'mei', speed: 1, engine: 'neutts' });
    assert.equal(a.bytes.toString('utf8'), 'NEUTTS-mei-1');
    assert.equal(a.bytesBilled, 0);
    assert.equal(a.cached, false);
    assert.equal(calls.length, 1);

    // 同一段文本换云端：不许命中本地 NeuTTS 的缓存
    const cloudCalls = [];
    const synth2 = createSpeechSynth({
      getApiKey: () => 'sk-test',
      cacheDir: dir,
      fetchImpl: async () => {
        cloudCalls.push('cloud');
        return { ok: true, arrayBuffer: async () => {
          const payload = Buffer.from('CLOUD-MP3');
          return payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        } };
      },
      neutts: { synthesize: async () => Buffer.from('NEUTTS') },
    });
    const b = await synth2.synthesize({ text: '本地读这一段', voice: 'claire', speed: 1, engine: 'siliconflow' });
    assert.equal(b.bytes.toString('utf8'), 'CLOUD-MP3');
    assert.equal(cloudCalls.length, 1);

    // 本地再请求一次：命中缓存，不再调桥接
    const c = await synth.synthesize({ text: '本地读这一段', voice: 'mei', speed: 1, engine: 'neutts' });
    assert.equal(c.cached, true);
    assert.equal(calls.length, 1);
    assert.equal((await readdir(dir)).length, 2, '两条引擎应各有一份缓存');
  });

  it('没装好本地引擎时给出可行动的话，而不是 500', async () => {
    const dir = await tempDir();
    const synth = createSpeechSynth({ getApiKey: () => '', cacheDir: dir, neutts: null });
    await assert.rejects(
      () => synth.synthesize({ text: '一句话', engine: 'neutts' }),
      (error) => error.code === 'NEUTTS_UNAVAILABLE' && error.status === 501,
    );
  });
});

describe('NeuTTS：本机探测', () => {
  it('模型缺失时指示浏览器下载两个 gguf，不再要求 hf auth login', async () => {
    const home = await tempDir();
    const result = await probeNeutts({
      env: { HOME: home }, home,
      findPythonImpl: async () => '/fake/python3',
      ffmpeg: '/fake/ffmpeg',
    });
    assert.equal(result.ready, false);
    assert.match(result.reason, /模型文件还没下载/);
    assert.match(result.hint, /neutts-backbone-q8_0\.gguf/);
    assert.match(result.hint, /neutts-decoder-q8_0\.gguf/);
    assert.doesNotMatch(result.hint, /hf auth login/);
  });

  it('★ 认 ~/.cache/huggingface/NeuTTS/ 这个手放目录', async () => {
    const home = await tempDir();
    const dir = join(home, '.cache', 'huggingface', 'NeuTTS');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'neutts-backbone-q8_0.gguf'), 'x');
    await writeFile(join(dir, 'neutts-decoder-q8_0.gguf'), 'x');
    const result = await probeNeutts({
      env: { HOME: home }, home,
      findPythonImpl: async () => '/fake/python3',
      ffmpeg: '/fake/ffmpeg',
    });
    assert.equal(result.ready, true);
    assert.equal(result.modelDir, dir);
  });
});

describe('NeuTTS：路由配置', () => {
  it('GET /config 报出本地引擎状态与 synthReady，且不泄露任何凭证', async () => {
    const routes = makeSpeechRoutes({
      synth: { synthesize: async () => ({ bytes: Buffer.from('x'), mime: 'audio/mpeg' }) },
      getApiKey: () => '',
      setApiKey: async () => {},
      neuttsProbe: async () => ({ ready: true, reason: '', hint: '', voices: NEUTTS_VOICES }),
    });
    const res = fakeRes();
    await routes[0].handler(fakeReq(), res);
    assert.equal(res.status, 200);
    assert.equal(res.json.configured, false);
    assert.equal(res.json.synthReady, true);
    assert.equal(res.json.neutts.ready, true);
    assert.equal(res.json.neutts.voices.length, NEUTTS_VOICES.length);
  });
});

describe('NeuTTS：电子书听书与导出', () => {
  it('ebookSpeechPlan 未就绪时明说，不静默退回机械语音', () => {
    const plan = ebookSpeechPlan('中文正文', { voiceValue: 'neutts:mei', neuttsReady: false });
    assert.equal(plan.engine, 'cloud');
    assert.match(plan.error, /本地 NeuTTS 还没装好/);
  });

  it('★ 就绪后走宿主引擎，发音修正照样生效', () => {
    const text = '他把行李放在重庆。';
    const plan = ebookSpeechPlan(text, {
      voiceValue: 'neutts:mei', neuttsReady: true, pronunciation: true,
    });
    assert.equal(plan.error, '');
    assert.equal(plan.voice, 'mei');
    assert.equal(plan.chunks.join(''), '他把行理放在崇庆。');
  });

  it('电子书的云端播放器收到 engine=neutts', async () => {
    const original = globalThis.fetch;
    let body = null;
    globalThis.fetch = async (_url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, blob: async () => ({ tag: 'mp3' }) };
    };
    try {
      const { fetchCloudAudio } = await import('../src/client/speech-engine.js');
      await fetchCloudAudio('/api/speech', '本地朗读', { voice: 'mei', speed: 1, engine: 'neutts' });
      assert.equal(body.engine, 'neutts');
      assert.equal(body.voice, 'mei');
    } finally { globalThis.fetch = original; }
  });

  it('导出 MP3 用免费文案，不报云端价格', () => {
    const plan = planSpeechExport('正文。'.repeat(100), { cloudConfigured: true, free: true });
    assert.equal(plan.ok, true);
    assert.equal(plan.cost, 0);
    assert.match(exportQuote(plan), /不花钱/);
    assert.doesNotMatch(exportQuote(plan), /最多/);
  });
});
