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
  chunkSentencesFor, spokenTimeWeight, speakingScrollTop,
} from '../src/client/ebook-speech.js';
import { splitSentences } from '../src/client/article-speech.js';
import { speechChunksForReading } from '../src/client/article-speech.js';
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
  const sentences = [];
  const controller = createEbookSpeech({
    getText: () => '第一句。第二句。',
    planOf: () => plan,
    notify: (message, isError) => notices.push({ message, isError }),
    onState: phase => log.push(`state:${phase}`),
    onFinished,
    onListenSentence: range => sentences.push(range),
    cloud, local, storage, bookId,
    getPage: () => page,
    onListenPage: value => { listened = value; },
  });
  return { log, notices, cloud, local, controller, storage, sentences, get listened() { return listened; } };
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
    assert.match(speechSource, /onFinished\(heard\);/);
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

describe('听书跟随 · 切块 → 逐句映射（2026-12-29）', () => {
  it('分句函数与切块同一套判据：中文句末丢空白、英文保留空格', () => {
    assert.deepEqual(splitSentences('第一句。第二句！第三句？'), ['第一句。', '第二句！', '第三句？']);
    assert.deepEqual(splitSentences('Hello. World.'), ['Hello.', ' World.']);
    assert.deepEqual(splitSentences('  \n '), []);
  });

  it('★ 中文句末后的空白被切块丢掉，映射也不漂移（数非空白字符）', () => {
    const blocks = [{ x: '第一段。' }, { x: '第二段。' }, { x: '第三段。' }];
    const chunks = speechChunksForReading(blocks.map(block => block.x).join('\n'), 4, true);
    assert.deepEqual(chunks, ['第一段。', '第二段。', '第三段。'],
      '夹具没按预期切：切块丢了空白才需要这条守卫');
    assert.deepEqual(chunkSentencesFor(blocks, chunks), [[
      { fromBlock: 0, toBlock: 0, fromOffset: 0, toOffset: 4, start: 0, end: 4, tStart: 0, tEnd: 7 },
    ], [
      { fromBlock: 1, toBlock: 1, fromOffset: 0, toOffset: 4, start: 0, end: 4, tStart: 0, tEnd: 7 },
    ], [
      { fromBlock: 2, toBlock: 2, fromOffset: 0, toOffset: 4, start: 0, end: 4, tStart: 0, tEnd: 7 },
    ]]);
  });

  it('★ 同一块里的两句各自成一行，偏移按原始块内下标算（不按非空白坐标）', () => {
    const blocks = [{ x: '他 走了。她来了。' }];
    const chunks = speechChunksForReading('他 走了。她来了。', 600, true);
    assert.deepEqual(chunks, ['他 走了。她来了。']);
    assert.deepEqual(chunkSentencesFor(blocks, chunks), [[
      { fromBlock: 0, toBlock: 0, fromOffset: 0, toOffset: 5, start: 0, end: 4, tStart: 0, tEnd: 7 },
      { fromBlock: 0, toBlock: 0, fromOffset: 5, toOffset: 9, start: 4, end: 8, tStart: 7, tEnd: 14 },
    ]]);
  });

  it('★ 标题没有句末标点也按块边界切开：高亮不会跨「标题 + 下一段」', () => {
    const blocks = [{ k: 'p', x: '标题没有标点' }, { k: 'h2', x: '第二章' }, { k: 'p', x: '正文第一句。' }];
    const text = blocks.map(block => block.x).join('\n');
    const chunks = speechChunksForReading(text, 600, true);
    const rows = chunkSentencesFor(blocks, chunks)[0];
    assert.deepEqual(rows.map(row => [row.fromBlock, row.fromOffset, row.toOffset]), [
      [0, 0, 6], [1, 0, 3], [2, 0, 6],
    ]);
    assert.equal(rows[0].end, 6);
    assert.equal(rows[1].start, 6, '下一行应紧接上一行的非空白坐标');
  });

  it('空块跳过、不占坐标，块下标仍是原始下标', () => {
    const blocks = [{ x: '  ' }, { x: '甲乙。' }, { x: '   ' }, { x: '丙丁。' }];
    const chunks = speechChunksForReading('甲乙。\n丙丁。', 600, true);
    const rows = chunkSentencesFor(blocks, chunks)[0];
    assert.deepEqual(rows.map(row => row.fromBlock), [1, 3]);
  });

  it('多个短句并进一个切块：每句有自己的起止进度', () => {
    const blocks = [{ x: '第一句。第二句。' }, { x: '第三句。' }];
    const text = blocks.map(block => block.x).join('\n');
    const chunks = speechChunksForReading(text, 600, true);
    assert.equal(chunks.length, 1);
    const rows = chunkSentencesFor(blocks, chunks)[0];
    assert.deepEqual(rows.map(row => [row.start, row.end, row.fromBlock]), [
      [0, 4, 0], [4, 8, 0], [8, 12, 1],
    ]);
  });

  it('★ 发音修正是等长替换，映射不受影响（行李 → 行理）', () => {
    const blocks = [{ x: '第一段讲行李。' }, { x: '第二段继续讲。' }];
    const chunks = speechChunksForReading(blocks.map(block => block.x).join('\n'), 600, true);
    assert.equal(chunks.length, 1);
    assert.match(chunks[0], /行理/, '夹具里发音修正没生效 —— 这条测不到替换后的映射');
    const rows = chunkSentencesFor(blocks, chunks)[0];
    assert.deepEqual(rows.map(row => [row.fromBlock, row.fromOffset, row.toOffset]), [
      [0, 0, 7], [1, 0, 7],
    ]);
  });

  it('★ 对不上就整项落空：宁可不高亮，不标错句', () => {
    assert.deepEqual(chunkSentencesFor([{ x: '甲' }], ['甲', '乙']), [[], []]);
    assert.deepEqual(chunkSentencesFor([], ['甲']), [[]]);
    assert.deepEqual(chunkSentencesFor([{ x: '甲' }], []), []);
  });

  it('ebookSpeechPlan 把 chunkSentences 一起算进计划（含各引擎）', () => {
    const blocks = [{ x: '第一段。' }, { x: '第二段。' }];
    const local = ebookSpeechPlan('第一段。\n第二段。', { voices: CHINESE_VOICES, blocks });
    assert.deepEqual(local.chunkSentences, chunkSentencesFor(blocks, local.chunks));
    const cloud = ebookSpeechPlan('第一段。\n第二段。', {
      voiceValue: 'cloud:claire', cloudConfigured: true, blocks,
    });
    assert.deepEqual(cloud.chunkSentences, chunkSentencesFor(blocks, cloud.chunks));
  });
});

describe('听书跟随 · 状态机上报当前朗读句子', () => {
  const FIRST = { fromBlock: 0, fromOffset: 0, toBlock: 0, toOffset: 4 };
  const SECOND = { fromBlock: 0, fromOffset: 4, toBlock: 0, toOffset: 8 };
  const PLAN = {
    ...OK_PLAN,
    chunks: ['第一句。第二句。', '第三句。'],
    chunkSentences: [
      [
        { ...FIRST, start: 0, end: 4 },
        { ...SECOND, start: 4, end: 8 },
      ],
      [{ fromBlock: 1, fromOffset: 0, toBlock: 1, toOffset: 4, start: 0, end: 4 }],
    ],
  };

  it('★ 块内进度决定当前句：0 报第一句，过半报第二句；同一句不重复报', () => {
    const t = setup(PLAN);
    t.controller.toggle();
    const onProgress = t.local.plays[0].options.onProgress;
    onProgress(0, 0);
    assert.deepEqual(t.sentences, [FIRST], '开播那一刻就该亮起第一句（不等第一字出声）');
    onProgress(0, 0.1);
    onProgress(0, 0.49);
    assert.equal(t.sentences.length, 1, '同一句每 250ms 重复上报会让 React 白重渲染');
    onProgress(0, 0.5);
    assert.deepEqual(t.sentences.at(-1), SECOND, '进度过半应切到第二句');
    t.controller.stop();
    assert.equal(t.sentences.at(-1), null, '停播后高亮没收掉 = 屏上留着一条亮着的「正在念」');
  });

  it('★ 只有换块才写听位：块内进度不刷 localStorage、不触发界面 setState', () => {
    const store = fakeStorage();
    const t = setup(PLAN, { storage: store });
    t.controller.toggle();
    const onProgress = t.local.plays[0].options.onProgress;
    const writes = [];
    const originalSet = store.setItem;
    store.setItem = (key, value) => { writes.push(value); originalSet(key, value); };
    onProgress(0, 0.1);
    onProgress(0, 0.5);
    onProgress(0, 0.9);
    assert.equal(writes.length, 0, '块内进度写了听位 —— 每 250ms 一次无意义写盘');
    onProgress(1, 0);
    assert.deepEqual(writes, ['{"page":3,"chunk":1}']);
  });

  it('★ 跨块自然播完的哨兵把高亮收掉，不留在最后一句', () => {
    const t = setup(PLAN);
    t.controller.toggle();
    const onProgress = t.local.plays[0].options.onProgress;
    onProgress(0, 0);
    onProgress(2);
    assert.equal(t.sentences.at(-1), null);
  });

  it('★ 断点续听从保存的块号起算：进度仍映射到正确句子', () => {
    const store = fakeStorage({ [listenKey('book-1')]: '{"page":3,"chunk":1}' });
    const t = setup(PLAN, { page: 3, storage: store });
    t.controller.toggle();
    assert.deepEqual(t.local.plays[0].chunks, ['第三句。']);
    t.local.plays[0].options.onProgress(0, 0);
    assert.deepEqual(t.sentences.at(-1), { fromBlock: 1, fromOffset: 0, toBlock: 1, toOffset: 4 });
  });

  it('计划没有 chunkSentences（无 blocks 或对不上）⇒ 不抛，也不发任何区间', () => {
    const t = setup({ ...OK_PLAN });
    t.controller.toggle();
    const onProgress = t.local.plays[0].options.onProgress;
    assert.doesNotThrow(() => onProgress(0));
    assert.equal(t.sentences.length, 0, '没有可映射的句子时不该向界面发任何区间');
  });

  it('引擎回调 finish（播完 / 失败）也把高亮收掉', () => {
    const t = setup(PLAN);
    t.controller.toggle();
    t.local.plays[0].options.onProgress(0, 0);
    t.controller.finish();
    assert.equal(t.sentences.at(-1), null);
  });
});

describe('听书跟随 · 时间权重（标点停顿不能当普通字算）', () => {
  it('句末标点最久、逗号类次之、汉字 1、英文数字更快、空白 0', () => {
    assert.equal(spokenTimeWeight(' '), 0);
    assert.ok(spokenTimeWeight('。') > spokenTimeWeight('，'));
    assert.ok(spokenTimeWeight('，') > spokenTimeWeight('汉'));
    assert.ok(spokenTimeWeight('汉') > spokenTimeWeight('a'));
    assert.ok(spokenTimeWeight('汉') > spokenTimeWeight('5'));
  });

  it('★ 行的 tStart / tEnd 按发声时间累加：同一字符数下带句号的行更「长」', () => {
    const blocks = [{ x: '他走了。她来了没' }];
    const chunk = '他走了。她来了没';
    const rows = chunkSentencesFor(blocks, [chunk])[0];
    // 第一句「他走了。」= 3 汉字 + 句号(4) = 7；第二句「她来了没」= 4
    assert.deepEqual(rows.map(row => [row.start, row.end, row.tStart, row.tEnd]), [
      [0, 4, 0, 7],
      [4, 8, 7, 11],
    ]);
  });
});

describe('听书跟随 · 句子挑选用时间权重，不用字符数（2026-12-29）', () => {
  // 第一行字符少但带句号（时间权重 20），第二行字符多（时间权重 5）
  const ROW1 = { fromBlock: 0, fromOffset: 0, toBlock: 0, toOffset: 4, start: 0, end: 4, tStart: 0, tEnd: 20 };
  const ROW2 = { fromBlock: 0, fromOffset: 4, toBlock: 0, toOffset: 12, start: 4, end: 12, tStart: 20, tEnd: 25 };
  const PLAN = {
    ...OK_PLAN,
    chunks: ['第一句。后面挺长的一句'],
    chunkSentences: [[ROW1, ROW2]],
  };

  it('★ 按字符算会提前跳到下一句；按时间权重算还留在第一句', () => {
    const t = setup(PLAN);
    t.controller.toggle();
    const onProgress = t.local.plays[0].options.onProgress;
    // fraction 0.82：按字符 0.82×12 = 9.84 → 落在 ROW2（ROW1 end=4）会报错句
    //              按时间 0.82×25 = 20.5 → 落在 ROW2；换 0.75：字符 9 → ROW2，时间 18.75 → ROW1
    onProgress(0, 0.75);
    assert.deepEqual(t.sentences.at(-1), {
      fromBlock: 0, fromOffset: 0, toBlock: 0, toOffset: 4,
    }, '句号后的停顿被当成 0 → 高亮比声音先跑到下一句');
    onProgress(0, 0.82);
    assert.deepEqual(t.sentences.at(-1), {
      fromBlock: 0, fromOffset: 4, toBlock: 0, toOffset: 12,
    });
  });
});

describe('听书跟随 · 本机逐句朗读：句子边界即引擎回调（2026-12-29）', () => {
  function makeSynth() {
    return {
      spoken: [],
      getVoices: () => CHINESE_VOICES,
      speak(utter) { this.spoken.push(utter); },
      pause() {}, resume() {}, cancel() {},
    };
  }

  it('★ 一个切块里的句子各自交给 speechSynthesis：onend 即下一句，不再靠估算定时器', () => {
    const synth = makeSynth();
    const blocks = [{ x: '第一句。第二句。' }];
    const chunks = ['第一句。第二句。'];
    const segments = chunkSentencesFor(blocks, chunks);
    const events = [];
    const engine = createLocalEngine({ synth, makeUtterance: text => ({ text }) });
    engine.play(chunks, {
      voice: CHINESE_VOICES[0], speed: 1,
      segments,
      onProgress: (index, fraction) => events.push([index, fraction]),
    });
    assert.equal(synth.spoken.length, 1, '一次只该 speak 一句');
    assert.equal(synth.spoken[0].text, '第一句。');
    const totalRow = segments[0][1].tEnd;
    assert.deepEqual(events[0], [0, ((segments[0][0].tStart + segments[0][0].tEnd) / 2) / totalRow]);
    synth.spoken[0].onend();
    assert.equal(synth.spoken.length, 2);
    assert.equal(synth.spoken[1].text, '第二句。');
    assert.deepEqual(events.at(-1), [0, ((segments[0][1].tStart + segments[0][1].tEnd) / 2) / totalRow]);
    synth.spoken[1].onend();
    assert.equal(events.at(-1)[0], 1, '最后一句念完要报「这一节念完了」哨兵');
    assert.equal(synth.spoken.map(utter => utter.text).join(''), chunks[0], '拼回去不能丢字');
  });

  it('★ 句子切片保留句内空格、丢掉句间空白（按非空白坐标换算原文下标）', () => {
    const synth = makeSynth();
    const blocks = [{ x: '他 走了。她来了。' }];
    const chunks = ['他 走了。她来了。'];
    const engine = createLocalEngine({ synth, makeUtterance: text => ({ text }) });
    engine.play(chunks, {
      voice: CHINESE_VOICES[0], speed: 1, segments: chunkSentencesFor(blocks, chunks),
    });
    assert.equal(synth.spoken[0].text, '他 走了。');
    synth.spoken[0].onend();
    assert.equal(synth.spoken[1].text, '她来了。');
  });

  it('没有 segments（无 blocks / 坐标对不上）⇒ 退回一整块一次 speak，进度报 0', () => {
    const synth = makeSynth();
    const events = [];
    const engine = createLocalEngine({ synth, makeUtterance: text => ({ text }) });
    engine.play(['一二三'], {
      voice: CHINESE_VOICES[0], speed: 1,
      onProgress: (index, fraction) => events.push([index, fraction]),
    });
    assert.equal(synth.spoken.length, 1);
    assert.deepEqual(events, [[0, 0]]);
  });

  it('单句失败只跳过这一句，继续念下一句（不再整块丢）', async () => {
    const synth = makeSynth();
    const errors = [];
    const blocks = [{ x: '第一句。第二句。' }];
    const chunks = ['第一句。第二句。'];
    const engine = createLocalEngine({
      synth, makeUtterance: text => ({ text }), onError: error => errors.push(error.message),
    });
    engine.play(chunks, {
      voice: CHINESE_VOICES[0], speed: 1, segments: chunkSentencesFor(blocks, chunks),
    });
    synth.spoken[0].onerror({ error: 'synthesis-failed' });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(synth.spoken.length, 2);
    assert.equal(synth.spoken[1].text, '第二句。');
    assert.equal(errors.length, 0);
  });

  it('★ 念到一半 stop：再触发 onend 不许冒出下一句', () => {
    const synth = makeSynth();
    const blocks = [{ x: '第一句。第二句。' }];
    const chunks = ['第一句。第二句。'];
    const engine = createLocalEngine({ synth, makeUtterance: text => ({ text }) });
    engine.play(chunks, {
      voice: CHINESE_VOICES[0], speed: 1, segments: chunkSentencesFor(blocks, chunks),
    });
    engine.stop();
    synth.spoken[0].onend();
    assert.equal(synth.spoken.length, 1, 'stop 之后还在往后念 = 换页了声音没停');
  });

  it('★ 状态机把句子行（按起播块切片）交给本机引擎', () => {
    const row = { fromBlock: 0, fromOffset: 0, toBlock: 0, toOffset: 4, start: 0, end: 4 };
    const plan = { ...OK_PLAN, chunkSentences: [[row], [row]] };
    const t = setup(plan);
    t.controller.toggle();
    const segments = t.local.plays[0].options.segments;
    assert.ok(Array.isArray(segments), 'play() 没把 chunkSentences 传给引擎 —— 本机又退回按块估算');
    assert.equal(segments.length, plan.chunks.length);

    // 断点续听从第 2 块起：segments 也要跟着切，否则第 1 块的句子会被当成第 2 块念
    const store = fakeStorage({ [listenKey('book-1')]: '{"page":3,"chunk":1}' });
    const r = setup(plan, { page: 3, storage: store });
    r.controller.toggle();
    assert.equal(r.local.plays[0].options.segments.length, 1);
  });
});

describe('听书跟随 · 自动滚动目标（纯函数）', () => {
  const base = { frameTop: 100, frameBottom: 700, scrollTop: 0, scrollHeight: 2000, clientHeight: 600 };

  it('句子已完整落在舒适视野里 ⇒ 返回 null，不滚', () => {
    assert.equal(speakingScrollTop({ ...base, blockTop: 220, blockBottom: 360 }), null);
  });

  it('句子在视野下方 ⇒ 滚到视口上方约 30%', () => {
    assert.equal(speakingScrollTop({ ...base, blockTop: 900, blockBottom: 1040 }), 620);
  });

  it('句子在视野上方 ⇒ 往回滚', () => {
    assert.equal(speakingScrollTop({ ...base, scrollTop: 800, blockTop: -40, blockBottom: 60 }), 480);
  });

  it('不滚出文档上下两端', () => {
    assert.equal(
      speakingScrollTop({ ...base, scrollTop: 0, blockTop: 1000, blockBottom: 1100, scrollHeight: 1000 }),
      400,
      '应夹到 scrollHeight - clientHeight');
    assert.equal(
      speakingScrollTop({ ...base, scrollTop: 0, blockTop: 120, blockBottom: 720 }),
      0,
      '目标为负应夹到 0');
  });

  it('反向对照：容器不可见 / 数字坏掉 ⇒ null（不把舞台滚到 NaN）', () => {
    assert.equal(speakingScrollTop({ ...base, clientHeight: 0, blockTop: 900, blockBottom: 1040 }), null);
    assert.equal(speakingScrollTop({ ...base, blockTop: Number.NaN, blockBottom: 1040 }), null);
  });
});

describe('听书跟随 · 接线守卫', () => {
  it('★ blocks 与当前朗读句子真的从 hook 传到了渲染和滚动', () => {
    assert.match(bookSource, /blocks: section\?\.blocks \?\? null/);
    assert.match(speechSource, /blocks: latest\.current\.blocks \?\? \[\]/);
    assert.match(speechSource, /onListenSentence: \(range\) => setActiveSentence\(range\)/);
    assert.match(speechSource, /phase !== 'idle' && listenProgress\.page === page \? activeSentence : null/);
    assert.match(bookSource, /renderBlocks\(section\.blocks, marksByIndex, findsByBlock, zhState\.n === page \? zhState\.map : null, readMode,\s*ebookSpeech\.speakingSentence\)/);
    assert.match(bookSource, /speakingScrollTop\(\{/);
  });

  it('★ 换声音立即生效：监听的必须是真的偏好事件；正在播 / 暂停时先停掉旧那一轮', () => {
    assert.match(speechSource, /globalThis\.addEventListener\?\.\(SPEECH_PREFS_EVENT, sync\)/);
    assert.doesNotMatch(speechSource, /npr-speech-rate-changed/, '仍监听着一个不存在的事件名');
    assert.match(speechSource, /if \(controller !== null && controller\.phase !== 'idle'\) \{\s*controller\.stop\(\);/);
    assert.match(speechSource, /parseSpeechVoice\(speechVoice\)\.engine/);
    assert.match(speechSource, /const \[speechVoice, setSpeechVoiceState\]/);
    // 暂停中必须写「继续」：点一下是 resume 旧音频，不是按新设置重来
    assert.match(bookSource, /ebookSpeech\.phase === 'paused' \? '继续'/);
  });

  it('本机引擎不再用估算定时器 / boundary 事件猜进度', () => {
    assert.doesNotMatch(speechSource, /setInterval\(/);
    assert.doesNotMatch(speechSource, /onboundary/);
    assert.match(speechSource, /segments: sentencesByChunk\.slice\(startChunk\)/);
  });

  it('★ 自动滚动跟随句子坐标，锚点优先取当前高亮，且不调用 scrollIntoView', () => {
    assert.match(bookSource, /\[speakFromBlock, speakFromOffset, speakToBlock, speakToOffset, status, page, section\]/);
    assert.match(bookSource, /article\.querySelector\('\[data-speaking="true"\]'\)/);
    assert.match(bookSource, /stage\.getBoundingClientRect\(\)/);
    assert.doesNotMatch(bookSource, /scrollIntoView\(/);
  });
});
