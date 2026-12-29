/**
 * A1「听本节」：把已有 TTS 接到电子书正文的那一层接缝。
 *
 * ★ 这一套守的是**行为**，不是「文件里有没有这几个字」：
 *   两台假引擎真跑一遍状态机，才能抓到「本机还在念、云端又开始念」这种
 *   不报错、只出双声的错。静态断言只用来守「接线真的接上了」。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  LISTEN_KEY_PREFIX, listenKey, readListenPage, parseListenProgress, writeListenProgress,
  AUTO_NEXT_KEY, readAutoNext, writeAutoNext,
  ebookSpeechPlan, createEbookSpeech, createLocalEngine,
} from '../src/client/ebook-speech.js';
import { SPEECH_CLOUD_CHUNK } from '../src/speech.js';
import { createCloudPlayer } from '../src/client/speech-engine.js';
import { stripComments } from '../scripts/strip-comments.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client');
const speechSource = stripComments(readFileSync(join(root, 'ebook-speech.js'), 'utf8'));
const bookSource = stripComments(readFileSync(join(root, 'BookEbook.jsx'), 'utf8'));

const CHINESE_VOICES = [{ name: 'Tingting', lang: 'zh-CN', localService: true, label: '婷婷' }];

function fakeEngine(log, name) {
  return {
    plays: [],
    play(chunks, options) { log.push(`${name}:play`); this.plays.push({ chunks, options }); },
    pause() { log.push(`${name}:pause`); },
    resume() { log.push(`${name}:resume`); },
    stop() { log.push(`${name}:stop`); },
    get active() { return false; },
  };
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    map,
  };
}

function setup(plan, { bookId = 'book-1', page = 3, storage = fakeStorage(), onFinished = () => {} } = {}) {
  const log = [];
  const notices = [];
  const cloud = fakeEngine(log, 'cloud');
  const local = fakeEngine(log, 'local');
  let listened = null;
  const controller = createEbookSpeech({
    getText: () => '第一句。第二句。',
    planOf: () => plan,
    notify: (message, isError) => notices.push({ message, isError }),
    onState: phase => log.push(`state:${phase}`),
    onFinished,
    cloud, local, storage, bookId,
    getPage: () => page,
    onListenPage: value => { listened = value; },
  });
  return { log, notices, cloud, local, controller, storage, get listened() { return listened; } };
}

const OK_PLAN = {
  engine: 'local', voice: CHINESE_VOICES[0], speed: 1,
  chunks: ['第一句。', '第二句。'], error: '',
};

describe('A1 · 这一节该怎么念（纯函数）', () => {
  it('本机没有中文语音 ⇒ 明确报错，**不退回英语**', () => {
    const plan = ebookSpeechPlan('中文正文', { voices: [{ name: 'Samantha', lang: 'en-US' }] });
    assert.match(plan.error, /没有中文语音/);
    assert.equal(plan.chunks.length, 0);
  });

  it('选了云端但没配 Key ⇒ 报错，**不静默换成本机声音**', () => {
    const plan = ebookSpeechPlan('中文正文', {
      voiceValue: 'cloud:claire', cloudConfigured: false, voices: CHINESE_VOICES,
    });
    assert.match(plan.error, /API Key/);
    assert.equal(plan.engine, 'cloud');
    assert.equal(plan.chunks.length, 0);
  });

  it('空正文 ⇒ 说清「没有可朗读的正文」，不是静音也不抛错', () => {
    assert.match(ebookSpeechPlan('   \n  ', { voices: CHINESE_VOICES }).error, /没有可朗读的正文/);
    assert.match(ebookSpeechPlan('', { voiceValue: 'cloud:claire', cloudConfigured: true }).error,
      /没有可朗读的正文/);
  });

  it('云端按 SPEECH_CLOUD_CHUNK 切、本机按 600 切，两条都逐字拼得回原文', () => {
    const text = '天下大事，分久必合。'.repeat(300);
    const cloud = ebookSpeechPlan(text, { voiceValue: 'cloud:claire', cloudConfigured: true });
    const local = ebookSpeechPlan(text, { voices: CHINESE_VOICES });
    assert.equal(cloud.chunks.join(''), text);
    assert.equal(local.chunks.join(''), text);
    assert.ok(cloud.chunks.length > local.chunks.length, '云端块应该更短更多');
    assert.ok(cloud.chunks.every(chunk => chunk.length <= SPEECH_CLOUD_CHUNK));
  });

  it('语速夹在 [0.25, 4]，坏值回落 1', () => {
    assert.equal(ebookSpeechPlan('中文正文', { voices: CHINESE_VOICES, rate: 99 }).speed, 4);
    assert.equal(ebookSpeechPlan('中文正文', { voices: CHINESE_VOICES, rate: -3 }).speed, 0.25);
    assert.equal(ebookSpeechPlan('中文正文', { voices: CHINESE_VOICES, rate: 'abc' }).speed, 1);
  });

  it('裸名字兼容成 system（0.54.0 老设置不会静默失效）', () => {
    const plan = ebookSpeechPlan('中文正文', { voiceValue: 'Tingting', voices: CHINESE_VOICES });
    assert.equal(plan.engine, 'local');
    assert.equal(plan.voice.name, 'Tingting');
  });

  it('MiMo：按 mimoConfigured 判就绪（不吃硅基流动的 cloudConfigured），就绪后走宿主云端', () => {
    const missing = ebookSpeechPlan('中文正文', {
      voiceValue: 'mimo:苏打', cloudConfigured: true, mimoConfigured: false,
    });
    assert.equal(missing.voice, null);
    assert.match(missing.error, /小米 MiMo 还没填 API Key/);

    const ok = ebookSpeechPlan('中文正文。第二句。', {
      voiceValue: 'mimo:苏打', cloudConfigured: false, mimoConfigured: true, rate: 1.3,
    });
    assert.equal(ok.engine, 'cloud');
    assert.equal(ok.speechEngine, 'mimo');
    assert.equal(ok.voice, '苏打');
    assert.equal(ok.speed, 1.3);
    assert.equal(ok.error, '');
  });
});

describe('A1 · 听位：与读位分开，坏值自己兜住', () => {
  it('键按书分开、前缀稳定', () => {
    assert.equal(listenKey('b1'), `${LISTEN_KEY_PREFIX}b1`);
    assert.notEqual(listenKey('b1'), listenKey('b2'));
  });

  it('没有存过 / 坏值 / 超出总节数 ⇒ 一律回落到当前读位', () => {
    assert.equal(readListenPage(fakeStorage(), 'b1', 20, 7), 7);
    assert.equal(readListenPage(fakeStorage({ 'npr.ebookListen.b1': 'oops' }), 'b1', 20, 7), 7);
    assert.equal(readListenPage(fakeStorage({ 'npr.ebookListen.b1': '999' }), 'b1', 20, 7), 7);
    assert.equal(readListenPage(null, 'b1', 20, 7), 7);
  });

  it('合法值原样读回；total 未知时不夹（书还没加载完）', () => {
    assert.equal(readListenPage(fakeStorage({ 'npr.ebookListen.b1': '12' }), 'b1', 20, 7), 12);
    assert.equal(readListenPage(fakeStorage({ 'npr.ebookListen.b1': '12' }), 'b1', 0, 7), 12);
  });

  it('★ 开听只写听位，**控制器接口里根本没有写读位的口子**', () => {
    const store = fakeStorage();
    const t = setup(OK_PLAN, { page: 3, storage: store });
    t.controller.toggle();
    assert.equal(t.listened, 3);
    assert.equal(store.getItem(listenKey('book-1')), '3');
    // 判据不看「有没有调某个函数」，而是看模块里压根不存在那些写读位的名字：
    // 一旦有人图省事把听位直接写进 page，这条静态断言会立刻变红。
    assert.doesNotMatch(speechSource, /setPage\s*\(|saveBookState|onPageChange/);
  });
});

describe('A1 · 状态机：无双声 / 错误不吞 / 停播', () => {
  it('播 → 暂停 → 继续，只启动一次，暂停不重新合成', () => {
    const t = setup(OK_PLAN);
    t.controller.toggle();
    t.controller.toggle();
    t.controller.toggle();
    assert.equal(t.local.plays.length, 1, '暂停后又重新 play = 从头念，还会和旧音频叠声');
    assert.deepEqual(t.log.filter(x => x.endsWith(':play')), ['local:play']);
    assert.ok(t.log.includes('local:pause'));
    assert.ok(t.log.includes('local:resume'));
    assert.equal(t.controller.phase, 'playing');
  });

  it('★ 开播前先停**两条**引擎，绝不让本机与云端叠在一起', () => {
    const t = setup(OK_PLAN);
    t.controller.toggle();
    const firstPlay = t.log.indexOf('local:play');
    assert.ok(firstPlay > 0);
    assert.ok(t.log.slice(0, firstPlay).includes('cloud:stop'));
    assert.ok(t.log.slice(0, firstPlay).includes('local:stop'));
  });

  it('★ 同一控制器切换引擎，旧的那条先停（换音色不会出双声）', () => {
    let plan = OK_PLAN;
    const log = [];
    const cloud = fakeEngine(log, 'cloud');
    const local = fakeEngine(log, 'local');
    const controller = createEbookSpeech({
      getText: () => '正文',
      planOf: () => plan,
      cloud, local, storage: fakeStorage(), bookId: 'b1', getPage: () => 1,
    });
    controller.toggle();                                   // 本机
    assert.deepEqual(log.filter(x => x.endsWith(':play')), ['local:play']);
    controller.stop();
    plan = { ...OK_PLAN, engine: 'cloud', voice: 'claire' };
    controller.toggle();                                   // 换到云端
    assert.deepEqual(log.filter(x => x.endsWith(':play')), ['local:play', 'cloud:play']);
    const secondPlay = log.lastIndexOf('cloud:play');
    assert.ok(log.slice(0, secondPlay).includes('local:stop'), '换引擎前没停本机 = 两条一起响');
    assert.equal(controller.engine, 'cloud');
  });

  it('★ 错误文案原样递给用户且 isError=true，不吞、不静音启动', () => {
    const t = setup({ ...OK_PLAN, error: '云端朗读还没填 API Key' });
    t.controller.toggle();
    assert.equal(t.notices.length, 1);
    assert.equal(t.notices[0].message, '云端朗读还没填 API Key');
    assert.equal(t.notices[0].isError, true);
    assert.equal(t.log.filter(x => x.endsWith(':play')).length, 0);
    assert.equal(t.controller.phase, 'idle');
  });

  it('play 抛错也要说出来（不是 catch 里吞掉）', () => {
    const t = setup(OK_PLAN);
    t.local.play = () => { throw new Error('余额不足'); };
    t.controller.toggle();
    assert.equal(t.notices.at(-1).message, '余额不足');
    assert.equal(t.notices.at(-1).isError, true);
    assert.equal(t.controller.phase, 'idle');
  });

  it('stop / finish / dispose 都回到 idle；dispose 之后点不动', () => {
    const t = setup(OK_PLAN);
    t.controller.toggle();
    t.controller.stop();
    assert.equal(t.controller.phase, 'idle');
    t.controller.toggle();
    t.controller.finish();
    assert.equal(t.controller.phase, 'idle');
    t.controller.dispose();
    t.controller.toggle();
    assert.equal(t.controller.phase, 'idle');
    assert.equal(t.local.plays.length, 2, 'dispose 之后不该再启动');
  });

  it('★ storage 写不了（隐私模式）不影响听，不能把整条链路炸掉', () => {
    const t = setup(OK_PLAN, { storage: { setItem: () => { throw new Error('QuotaExceeded'); } } });
    assert.doesNotThrow(() => t.controller.toggle());
    assert.equal(t.controller.phase, 'playing');
    assert.equal(t.notices.length, 0);
  });
});

describe('A1 · 本机引擎真跑：一次一块、链式推进、stop 后不再出声', () => {
  function makeSynth() {
    return {
      spoken: [],
      getVoices: () => CHINESE_VOICES,
      speak(utter) { this.spoken.push(utter); },
      pause() {}, resume() {}, cancel() {},
    };
  }

  it('一次只 speak 一块，链式推进后逐字拼回原文', () => {
    const synth = makeSynth();
    const states = [];
    const engine = createLocalEngine({
      synth,
      makeUtterance: chunk => ({ text: chunk }),
      onState: state => states.push(state),
    });
    const chunks = ['第一句。', '第二句。', '第三句。'];
    engine.play(chunks, { voice: CHINESE_VOICES[0], speed: 1.5 });
    assert.equal(synth.spoken.length, 1, '一上来就全 speak 出去 = Chromium 会静默截断');
    for (let i = 1; i < chunks.length; i += 1) synth.spoken[i - 1].onend();
    assert.equal(synth.spoken.length, 3);
    assert.equal(synth.spoken.map(u => u.text).join(''), chunks.join(''), '拼回去不能丢字');
    assert.equal(synth.spoken[0].rate, 1.5);
    synth.spoken[2].onend();
    assert.deepEqual(states, ['idle']);
  });

  it('★ 念到第 2 块时 stop，再触发 onend 不许冒出第 3 块', () => {
    const synth = makeSynth();
    const engine = createLocalEngine({ synth, makeUtterance: chunk => ({ text: chunk }) });
    engine.play(['一', '二', '三'], { voice: CHINESE_VOICES[0], speed: 1 });
    synth.spoken[0].onend();
    assert.equal(synth.spoken.length, 2);
    engine.stop();
    synth.spoken[1].onend();
    assert.equal(synth.spoken.length, 2, 'stop 之后还在往后念 = 换页了声音没停');
  });

  // 0.87.0：单块失败不再终止整本。旧写法一次 onerror 就 run=null + onError，
  // 症状是「听一半突然停」，而 Chromium 的合成失败常常只波及某一块。
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it('★ 单块失败只跳过这一块，继续念下一块', async () => {
    const synth = makeSynth();
    const errors = [];
    const engine = createLocalEngine({
      synth,
      makeUtterance: chunk => ({ text: chunk }),
      onError: error => errors.push(error.message),
    });
    engine.play(['一', '二', '三'], { voice: CHINESE_VOICES[0], speed: 1 });
    assert.equal(synth.spoken.length, 1);
    synth.spoken[0].onerror({ error: 'synthesis-failed' });
    await tick();
    assert.equal(synth.spoken.length, 2, '单块失败后没有继续 —— 用户听到的是「读一半停了」');
    assert.equal(synth.spoken[1].text, '二', '跳过失败块时必须前进，不能重念同一块');
    assert.equal(errors.length, 0, '单块失败不该弹错误给用户');
  });

  it('★ 连续 3 块失败才判定真故障', async () => {
    const synth = makeSynth();
    const errors = [];
    const engine = createLocalEngine({
      synth,
      makeUtterance: chunk => ({ text: chunk }),
      onError: error => errors.push(error.message),
    });
    engine.play(['一', '二', '三', '四'], { voice: CHINESE_VOICES[0], speed: 1 });
    for (let i = 0; i < 3; i += 1) {
      synth.spoken.at(-1).onerror({ error: 'network' });
      await tick();
    }
    assert.equal(errors.length, 1, '连续 3 块都失败却没有任何提示');
    assert.equal(synth.spoken.length, 3, '第 3 块失败后不该再念第 4 块');
  });

  it('★ 自己 cancel 引发的 interrupted 不算失败', async () => {
    const synth = makeSynth();
    const errors = [];
    const engine = createLocalEngine({
      synth, makeUtterance: chunk => ({ text: chunk }), onError: error => errors.push(error.message),
    });
    engine.play(['一', '二'], { voice: CHINESE_VOICES[0], speed: 1 });
    synth.spoken[0].onerror({ error: 'interrupted' });
    await tick();
    assert.equal(synth.spoken.length, 1, 'cancel 之后还在念 = 换页了声音没停');
    assert.equal(errors.length, 0, '用户自己按停不该报错');
  });
});

describe('A1 · 接线守卫：按钮真的接上了，且该停就停', () => {
  it('BookEbook.jsx 真的 import 并调用了 useEbookSpeech', () => {
    assert.match(bookSource, /import\s*\{[^}]*useEbookSpeech[^}]*\}\s*from\s*'\.\/ebook-speech\.js'/);
    assert.match(bookSource, /useEbookSpeech\(\{/);
  });

  it('★ FAB 里那颗按钮真的绑到 toggle，不只是定义了一个变量', () => {
    assert.match(bookSource, /onClick=\{ebookSpeech\.toggle\}/);
    assert.match(bookSource, /aria-label=\{ebookSpeech\.phase === 'playing' \? '暂停朗读' : '朗读这一节'\}/);
    assert.match(bookSource, /title=\{ebookSpeech\.hint\}/);
    assert.match(bookSource, /fabStack\(\{ count: 9,/, 'FAB 加了语速槽，槽位数量没跟着改会让最上面那颗按钮叠在前一颗上');
  });

  it('★ 语速槽真的绑到 changeRate（不是只画了一颗按钮）', () => {
    assert.match(bookSource, /import\s*\{[^}]*nextSpeechRate[^}]*\}\s*from\s*'\.\/ebook-speech\.js'/);
    assert.match(bookSource, /onClick=\{\(\) => ebookSpeech\.changeRate\(nextSpeechRate\(ebookSpeech\.speechRate\)\)\}/);
    assert.match(bookSource, /\{ebookSpeech\.rateText\}/, '标签必须显示当前倍速，不能只写死「语速」');
  });

  it('★ 三道停播门都在（换节 / 切 tab / 卸载），少一道就一直响', () => {
    assert.match(speechSource, /\[bookId, page, stop\]/);
    assert.match(speechSource, /'visibilitychange'/);
    assert.match(speechSource, /controllerRef\.current\?\.dispose\(\)/);
  });

  it('★ 切 tab 停播只针对本机语音，本地 NeuTTS / 云端切走继续播', () => {
    assert.match(speechSource, /const onHidden = \(\) => \{[\s\S]*?if \(engine === 'system'\) stop\(\);/);
    assert.match(speechSource, /parseSpeechVoice\(storage\?\.getItem\?\.\(SPEECH_VOICE_KEY\) \?\? ''\)\.engine/);
  });

  it('★ 页眉有一键回到上次听的那一节并从断点起播，且不改读位', () => {
    assert.match(bookSource, /ebookSpeech\.listenPage !== page/);
    assert.match(bookSource, /ebookSpeech\.listenProgress\.chunk > 0/);
    assert.match(bookSource, /setResumeTarget\(ebookSpeech\.listenPage\); go\(ebookSpeech\.listenPage\)/);
    assert.match(bookSource, /resumeFromSaved\(\)/);
    assert.match(bookSource, /npr-ebook-resume/);
  });

  it('★ 听完一节自动翻页并连播：哨兵 → onAutoNext → 等正文到位起播', () => {
    assert.match(speechSource, /if \(done\) onFinished\(heard\)/);
    assert.match(speechSource, /onFinished: \(heard\)/);
    assert.match(speechSource, /if \(autoNext &&[\s\S]*?heard < count\) next\(heard \+ 1\)/);
    assert.match(bookSource, /onAutoNext: \(next\) => \{ setResumeTarget\(next\); go\(next\); \}/);
    assert.match(bookSource, /if \(page !== resumeTarget \|\| section\?\.n !== page\) return;/);
  });

  it('★ 换书重建控制器 + 重读听位（否则听位写进上一本书的键）', () => {
    assert.match(speechSource, /\}, \[bookId, stop\]\)/);
    assert.match(speechSource, /setListenProgress\(parseListenProgress\(/);
    assert.match(speechSource, /\}, \[bookId, total, storage\]\)/);
  });

  it('★ 事前报价接在按钮提示里（云端按字节计费，不能点完才知道）', () => {
    assert.match(speechSource, /estimateSpeechCost\(text\)/);
  });

  it('反向对照：判据本身会变红（喂一段肯定不匹配的样本）', () => {
    assert.doesNotMatch(stripComments('const x = 1;'), /useEbookSpeech/);
    assert.throws(() => assert.match(stripComments('const x = 1;'), /onClick=\{ebookSpeech\.toggle\}/));
  });
});

describe('A1 · 断点续听：记住第几节第几块，下次从那里接着念', () => {
  it('老值「3」兼容成 { page: 3, chunk: 0 }；JSON 值读出节内块号', () => {
    assert.deepEqual(parseListenProgress('3', 20, 7), { page: 3, chunk: 0 });
    assert.deepEqual(parseListenProgress('{"page":3,"chunk":7}', 20, 7), { page: 3, chunk: 7 });
  });

  it('坏值 / 越界节号 / 负块号都自己兜住，不抛', () => {
    assert.deepEqual(parseListenProgress('oops', 20, 7), { page: 7, chunk: 0 });
    assert.deepEqual(parseListenProgress('999', 20, 7), { page: 7, chunk: 0 });
    assert.deepEqual(parseListenProgress('{"page":3,"chunk":-1}', 20, 7), { page: 3, chunk: 0 });
    assert.deepEqual(parseListenProgress(null, 20, 7), { page: 7, chunk: 0 });
  });

  it('chunk 为 0 仍写纯整数（向后兼容），有断点才写 JSON', () => {
    const store = fakeStorage();
    writeListenProgress(store, 'b1', { page: 3, chunk: 0 });
    assert.equal(store.getItem(listenKey('b1')), '3');
    writeListenProgress(store, 'b1', { page: 3, chunk: 5 });
    assert.deepEqual(parseListenProgress(store.getItem(listenKey('b1')), 20, 1), { page: 3, chunk: 5 });
  });

  it('★ 同一节再来听：从保存的那块起播，不从头念；onProgress 回传绝对块号', () => {
    const store = fakeStorage({ [listenKey('book-1')]: '{"page":3,"chunk":1}' });
    const t = setup(OK_PLAN, { page: 3, storage: store });
    t.controller.toggle();
    const play = t.local.plays[0];
    assert.deepEqual(play.chunks, ['第二句。'], '只送剩余块，不从第一句重念');
    assert.equal(typeof play.options.onProgress, 'function');
    play.options.onProgress(0);
    assert.equal(store.getItem(listenKey('book-1')), '{"page":3,"chunk":1}');
    play.options.onProgress(1);
    assert.equal(store.getItem(listenKey('book-1')), '3', '播完哨兵 ⇒ 块号归零，下次从头听');
  });

  it('换了一节则从 0 开始，并覆盖掉上一节的块号', () => {
    const store = fakeStorage({ [listenKey('book-1')]: '{"page":2,"chunk":4}' });
    const t = setup(OK_PLAN, { page: 3, storage: store });
    t.controller.toggle();
    assert.deepEqual(t.local.plays[0].chunks, ['第一句。', '第二句。']);
    assert.equal(store.getItem(listenKey('book-1')), '3');
  });

  it('★ resumeFromSaved 先停干净再从断点起播', () => {
    const store = fakeStorage({ [listenKey('book-1')]: '{"page":3,"chunk":1}' });
    const t = setup(OK_PLAN, { page: 3, storage: store });
    t.controller.resumeFromSaved();
    assert.ok(t.log.includes('local:stop'));
    assert.deepEqual(t.local.plays[0].chunks, ['第二句。']);
  });

  it('★ 本机引擎真跑：每块开始报进度，播完报 chunks.length 哨兵', () => {
    const seen = [];
    const spoken = [];
    const synth = { speak: (utter) => { spoken.push(utter.text); utter.onend?.(); } };
    const engine = createLocalEngine({ synth, makeUtterance: chunk => ({ text: chunk }) });
    // 与控制器同一条接线：onProgress 作为 play 选项传入
    engine.play(['A', 'B'], {
      voice: { name: 'Tingting' }, speed: 1, onProgress: index => seen.push(index),
    });
    assert.deepEqual(spoken, ['A', 'B']);
    assert.deepEqual(seen, [0, 1, 2]);
  });

  it('★ 云端播放器真跑：出声后才报进度，播完报哨兵', async () => {
    const originals = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = () => 'blob:fake';
    URL.revokeObjectURL = () => {};
    let ended = null;
    const audio = {
      pause() {}, removeAttribute() {}, load() {},
      addEventListener: (event, fn) => { if (event === 'ended') ended = fn; },
      play: async () => {}, src: '',
    };
    const seen = [];
    try {
      const player = createCloudPlayer({
        createAudio: () => audio,
        fetchAudio: async () => ({}),
      });
      player.play(['A'], { voice: 'claire', speed: 1, onProgress: index => seen.push(index) });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(seen, [0], '音频真正开始播才记断点');
      ended();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(seen, [0, 1], '播完报 chunks.length 哨兵');
    } finally {
      URL.createObjectURL = originals.create;
      URL.revokeObjectURL = originals.revoke;
    }
  });
});

describe('A1 · 听完自动翻页并连播', () => {
  it('自动连播开关默认开，可关可重开', () => {
    const store = fakeStorage();
    assert.equal(readAutoNext(store), true);
    writeAutoNext(store, false);
    assert.equal(readAutoNext(store), false);
    assert.equal(store.getItem(AUTO_NEXT_KEY), '0');
    writeAutoNext(store, true);
    assert.equal(readAutoNext(store), true);
  });

  it('★ 只在自然播完哨兵触发 onFinished；stop / 换节都不触发', () => {
    const finished = [];
    const t = setup(OK_PLAN, { onFinished: page => finished.push(page) });
    t.controller.toggle();
    const onProgress = t.local.plays[0].options.onProgress;
    onProgress(0);
    assert.deepEqual(finished, [], '念到一半不算播完');
    t.controller.stop();
    assert.deepEqual(finished, [], '手动停播不算播完');
    t.controller.toggle();
    t.local.plays[1].options.onProgress(2);
    assert.deepEqual(finished, [3], '播完哨兵才报当前节号');
  });

  it('★ 中途失败只回到 idle、不触发自动连播', () => {
    const finished = [];
    const t = setup(OK_PLAN, { onFinished: page => finished.push(page) });
    t.controller.toggle();
    t.local.plays[0].options.onProgress(0);
    t.controller.finish(); // 引擎 onError 走的就是这条，不发播完哨兵
    assert.deepEqual(finished, []);
  });
});
