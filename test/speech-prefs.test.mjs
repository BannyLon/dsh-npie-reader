/**
 * 朗读偏好：声音 / 语速（0.76.1，随手把两个入口从阅读页 ⋯ 菜单搬了一份到设置页）。
 *
 * 这里的判据全部真跑纯函数 + 假 storage / 假事件总线：
 * ★ 只断言「设置页里有 <select>」等于没断言 —— 真正会出错的是「三处各写一个键」
 *   （设置里换完，阅读页还在用旧的，两边界面都正常）、「写失败还照样广播」
 *   （别处重读后跳回旧值，用户以为设置没保存）、「没配 Key 却列出云端音色」
 *   （能选、选完报错）。这三件都只在参数与事件上看得出来。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  SPEECH_PREFS_EVENT, SPEECH_RATE_KEY, SPEECH_VOICE_KEY,
  activeSpeechVoiceValue, adoptCloudVoiceIfLocal, speechVoiceGroups, writeSpeechPrefs,
} from '../src/client/article-speech.js';
import { SPEECH_RATES } from '../src/client/article-speech.js';
import { CLOUD_PREFIX, LOCAL_PREFIX, MIMO_VOICES, SILICON_VOICES } from '../src/speech.js';

const LOCAL = (name) => `${LOCAL_PREFIX}${name}`;
const CLOUD = (id) => `${CLOUD_PREFIX}${id}`;

const ROOT = new URL('../src/client/', import.meta.url);
const read = (name) => readFileSync(new URL(name, ROOT), 'utf8');

/** 假 storage：记录每一次写。 */
function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const writes = [];
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); writes.push([key, String(value)]); },
    get writes() { return writes; },
    get map() { return map; },
  };
}

/** 假事件总线：只记事件名。 */
function fakeEnv() {
  const fired = [];
  return {
    Event: class { constructor(name) { this.type = name; } },
    dispatchEvent(event) { fired.push(event.type); },
    get fired() { return fired; },
  };
}

const localVoices = [
  { name: 'Tingting', lang: 'zh-CN', localService: true },
  { name: 'Meijia', lang: 'zh-TW', localService: true },
  { name: 'Samantha', lang: 'en-US', localService: true },
];

describe('声音下拉：两组分开，云端在前', () => {
  it('没配 Key 时不列出云端音色（能选但选完报错最恼火）', () => {
    const groups = speechVoiceGroups({ voices: localVoices, cloud: { configured: false } });
    assert.deepEqual(groups.remote, []);
    assert.equal(groups.local.length, 2, '只留中文语音，英文那条必须被过滤掉');
  });

  it('配了 Key 就列出全部云端音色，并标「· 云端」', () => {
    const groups = speechVoiceGroups({ voices: localVoices, cloud: { configured: true } });
    assert.equal(groups.remote.length, SILICON_VOICES.length);
    for (const item of groups.remote) assert.match(item.label, / · 云端$/);
    for (const item of groups.remote) assert.ok(item.value.startsWith(CLOUD_PREFIX), item.value);
  });

  it('★ 云端用下拉 value 里的引擎前缀，本机也一样：裸名字分不出该走哪条路', () => {
    const groups = speechVoiceGroups({ voices: localVoices, cloud: { configured: true } });
    for (const item of groups.local) assert.ok(item.value.startsWith(LOCAL_PREFIX), item.value);
    const values = [...groups.remote, ...groups.local].map((item) => item.value);
    assert.equal(new Set(values).size, values.length, '两个组里出现同一个 value = 下拉选中态会错位');
  });

  it('cloud 传 null（还没问到宿主）时只给本机，不炸', () => {
    const groups = speechVoiceGroups({ voices: localVoices, cloud: null });
    assert.deepEqual(groups.remote, []);
    assert.deepEqual(groups.mimo, []);
    assert.equal(groups.local.length, 2);
  });

  it('一个中文语音都没有时四组都是空（界面上要给出说明，不是空下拉）', () => {
    const groups = speechVoiceGroups({ voices: [{ name: 'Samantha', lang: 'en-US' }] });
    assert.deepEqual(groups, { local: [], remote: [], neutts: [], mimo: [] });
  });

  it('没配 MiMo Key 时不列出 MiMo 音色（硅基流动的 Key 不算数）', () => {
    const groups = speechVoiceGroups({
      voices: localVoices,
      cloud: { configured: true, mimo: { configured: false, voices: MIMO_VOICES } },
    });
    assert.deepEqual(groups.mimo, []);
    assert.ok(groups.remote.length > 0, '前置条件：硅基流动已配 Key');
  });

  it('配了 MiMo Key 才列出 MiMo 预置音色，且 value 带 mimo: 前缀不与其他组冲突', () => {
    const groups = speechVoiceGroups({
      voices: localVoices,
      cloud: { configured: false, mimo: { configured: true, voices: MIMO_VOICES } },
    });
    assert.equal(groups.mimo.length, MIMO_VOICES.length);
    for (const item of groups.mimo) {
      assert.ok(item.value.startsWith('mimo:'), item.value);
      assert.match(item.label, / · MiMo$/);
    }
    const all = [...groups.local, ...groups.remote, ...groups.mimo].map(i => i.value);
    assert.equal(new Set(all).size, all.length);
    assert.deepEqual(groups.remote, [], '没配硅基流动 Key 时不列出硅基流动');
  });
});

describe('下拉当前项', () => {
  it('没选过时显示自动挑中的那个（否则下拉空着，用户以为没在用音色）', () => {
    const value = activeSpeechVoiceValue({ value: '', voices: localVoices });
    assert.equal(value, LOCAL('Tingting'), 'pickVoice 优先 zh-CN');
  });

  it('选过云端且 Key 还在 ⇒ 显示那个云端音色', () => {
    const value = activeSpeechVoiceValue({
      value: CLOUD('claire'), voices: localVoices, cloud: { configured: true },
    });
    assert.equal(value, CLOUD('claire'));
  });

  it('★ 选过云端但 Key 被清空 ⇒ 空串（界面补一条「用不了」的禁用项，不静默跳到本机）', () => {
    const value = activeSpeechVoiceValue({
      value: CLOUD('claire'), voices: localVoices, cloud: { configured: false },
    });
    assert.equal(value, '');
  });

  it('★ 选过 MiMo 且 Key 还在 ⇒ 显示该 MiMo 音色；Key 清空 ⇒ 空串不跳本机', () => {
    const on = activeSpeechVoiceValue({
      value: 'mimo:茉莉', voices: localVoices, cloud: { mimo: { configured: true } },
    });
    assert.equal(on, 'mimo:茉莉');
    const off = activeSpeechVoiceValue({
      value: 'mimo:茉莉', voices: localVoices, cloud: { mimo: { configured: false } },
    });
    assert.equal(off, '');
  });

  it('★ 0.54.0 存下的裸名字按本机语音兼容（升级后不许静默失效）', () => {
    const value = activeSpeechVoiceValue({ value: 'Tingting', voices: localVoices });
    assert.equal(value, LOCAL('Tingting'));
  });

  it('选过的本机语音不在了 ⇒ 回落到自动挑中的那个', () => {
    const value = activeSpeechVoiceValue({ value: LOCAL('Gone'), voices: localVoices });
    assert.equal(value, LOCAL('Tingting'));
  });
});

describe('写偏好：一把键、写失败不广播', () => {
  it('★ 两个键都写字符串，且与阅读页/电子书页共用同一把', () => {
    const storage = fakeStorage();
    const env = fakeEnv();
    assert.equal(writeSpeechPrefs(storage, { voice: CLOUD('anna'), rate: 1.3 }, env), true);
    assert.deepEqual(storage.writes, [
      [SPEECH_VOICE_KEY, CLOUD('anna')],
      [SPEECH_RATE_KEY, '1.3'],
    ]);
    assert.equal(SPEECH_VOICE_KEY, 'npr.speechVoice');
    assert.equal(SPEECH_RATE_KEY, 'npr.speechRate');
  });

  it('只改一项时不动另一项（否则单选语速会把音色抹掉）', () => {
    const storage = fakeStorage({ [SPEECH_VOICE_KEY]: LOCAL('Tingting') });
    writeSpeechPrefs(storage, { rate: 1.7 }, fakeEnv());
    assert.equal(storage.map.get(SPEECH_VOICE_KEY), LOCAL('Tingting'));
    assert.equal(storage.map.get(SPEECH_RATE_KEY), '1.7');
  });

  it('★ 写失败（隐私模式 / 配额满）返回 false 且**不广播**', () => {
    const env = fakeEnv();
    const broken = { setItem() { throw new Error('QuotaExceededError'); } };
    assert.equal(writeSpeechPrefs(broken, { rate: 1.3 }, env), false);
    assert.deepEqual(env.fired, [], '广播了就会让别处重读成旧值，用户以为「刚改的一刷新就回去了」');
  });

  it('没有 storage（宿主环境没有 localStorage）时返回 false，不抛', () => {
    assert.equal(writeSpeechPrefs(null, { rate: 1.3 }, fakeEnv()), false);
  });

  it('成功时派发的是 SPEECH_PREFS_EVENT 这一个名字', () => {
    const env = fakeEnv();
    writeSpeechPrefs(fakeStorage(), { rate: 1 }, env);
    assert.deepEqual(env.fired, [SPEECH_PREFS_EVENT]);
    assert.equal(SPEECH_PREFS_EVENT, 'npr-speech-prefs-changed');
  });

  it('环境里没有 Event 构造器时不算失败（值已经落盘）', () => {
    const noEventEnv = { dispatchEvent() { throw new Error('不该走到这') } };
    assert.equal(writeSpeechPrefs(fakeStorage(), { rate: 1 }, noEventEnv), true);
  });
});

describe('配好 / 测通云端 Key 后自动选中默认音色', () => {
  it('★ 当前没选过（或还是本机语音）时，配 MiMo Key 自动切到 mimo:冰糖 并广播', () => {
    for (const initial of [{}, { [SPEECH_VOICE_KEY]: LOCAL('Tingting') }]) {
      const storage = fakeStorage(initial);
      const env = fakeEnv();
      const result = adoptCloudVoiceIfLocal(storage, 'mimo', env);
      assert.deepEqual(result, { changed: true, voice: 'mimo:冰糖' });
      assert.equal(storage.map.get(SPEECH_VOICE_KEY), 'mimo:冰糖');
      assert.deepEqual(env.fired, [SPEECH_PREFS_EVENT], '不广播的话设置页/阅读页还显示本机');
    }
  });

  it('配硅基流动 Key 同样只在当前为本机语音时切到 cloud:claire', () => {
    const storage = fakeStorage();
    const result = adoptCloudVoiceIfLocal(storage, 'siliconflow', fakeEnv());
    assert.deepEqual(result, { changed: true, voice: 'cloud:claire' });
    assert.equal(storage.map.get(SPEECH_VOICE_KEY), 'cloud:claire');
  });

  it('★ 已有明确的云端 / NeuTTS 音色选择时不覆盖（配另一家 Key 不冲掉用户选择）', () => {
    for (const existing of ['cloud:anna', 'mimo:茉莉', 'neutts:mei']) {
      const storage = fakeStorage({ [SPEECH_VOICE_KEY]: existing });
      const result = adoptCloudVoiceIfLocal(storage, 'mimo', fakeEnv());
      assert.deepEqual(result, { changed: false, voice: '' });
      assert.equal(storage.map.get(SPEECH_VOICE_KEY), existing);
      assert.deepEqual(storage.writes, [], '没有变化就不该写盘');
    }
  });

  it('写失败（隐私模式）返回 changed:false，不抛错', () => {
    const broken = { getItem: () => null, setItem() { throw new Error('QuotaExceededError'); } };
    assert.deepEqual(adoptCloudVoiceIfLocal(broken, 'mimo', fakeEnv()), { changed: false, voice: '' });
  });

  it('未知引擎不动偏好', () => {
    const storage = fakeStorage();
    assert.deepEqual(adoptCloudVoiceIfLocal(storage, 'system', fakeEnv()), { changed: false, voice: '' });
    assert.deepEqual(storage.writes, []);
  });
});

describe('★ 防回归：三处不许各写一份键名', () => {
  const files = ['SpeechSettings.jsx', 'ReaderPage.jsx', 'ebook-speech.js'];

  it('来源文件里不再出现裸字面量 npr.speechVoice / npr.speechRate', () => {
    for (const name of files) {
      const source = read(name);
      // 定义点只在 article-speech.js，其余文件必须走常量。
      assert.doesNotMatch(source, /['"]npr\.speechVoice['"]/, `${name} 里手写了键名`);
      assert.doesNotMatch(source, /['"]npr\.speechRate['"]/, `${name} 里手写了键名`);
    }
  });

  it('定义点只有 article-speech.js 一处', () => {
    const source = read('article-speech.js');
    assert.match(source, /export const SPEECH_VOICE_KEY = 'npr\.speechVoice'/);
    assert.match(source, /export const SPEECH_RATE_KEY = 'npr\.speechRate'/);
  });

  it('★ 声音分组只有一份实现：阅读页不再自己 map 一遍', () => {
    const reader = read('ReaderPage.jsx');
    assert.match(reader, /speechVoiceGroups\(\{ voices, cloud \}\)/);
    assert.doesNotMatch(reader, /chineseVoices\(voices\)/, '阅读页又抄了一份分组逻辑');
    assert.match(reader, /activeSpeechVoiceValue\(\{ value: speechVoice, voices, cloud \}\)/);
  });

  it('★ 设置页真的接了那两组控件与试听（不是只加了文案）', () => {
    const settings = read('SpeechSettings.jsx');
    assert.match(settings, /aria-label="朗读声音"/);
    assert.match(settings, /aria-label="朗读语速"/);
    assert.match(settings, /SPEECH_RATES\.map/);
    assert.match(settings, /previewVoice/);
    assert.match(settings, /writeSpeechPrefs\(globalThis\.localStorage, \{ rate \}\)/);
    assert.match(settings, /adoptCloudVoiceIfLocal\(/, '设置页没有在配好/测通 Key 后把本机声音切到云端');
  });

  it('★ 阅读页会听偏好变更事件（设置页改完，回来下拉必须跟着变）', () => {
    const reader = read('ReaderPage.jsx');
    assert.match(reader, /addEventListener\(SPEECH_PREFS_EVENT, sync\)/);
    assert.match(reader, /removeEventListener\(SPEECH_PREFS_EVENT, sync\)/);
  });

  it('语速档位仍然只有 SPEECH_RATES 一份', () => {
    assert.deepEqual(SPEECH_RATES.map((item) => item.label), ['慢', '正常', '快', '很快']);
  });
});

/**
 * 0.76.2 的**版式**判据。
 *
 * 这一轮用户的原话是「设置页 UI 也太丑了」。丑的具体形态是：八件事塞在一个
 * `.npr-service` 灰盒里、灰盒又套在白卡上、语速用橙色实心块。这些都不会让
 * 任何功能测试变红 —— 功能一直是对的。
 *
 * 所以这里守的不是「好不好看」（判不了），而是**当初为什么难看的那几个决定**
 * 有没有被悄悄改回去，以及两个只有真跑才会暴露的坑：
 *   · PANEL_CSS 给裸 button 兜了 `width: 100%`，进 grid 列会被拉成长条；
 *   · 状态圆点无差别地画在说明文字前，看着像一枚没勾选的单选。
 */
describe('0.76.2 · 朗读屏版式：分组、复用控件、危险动作分级', () => {
  const settings = read('SpeechSettings.jsx');
  const css = readFileSync(new URL('../src/client/refinements.css', import.meta.url), 'utf8');

  it('★ 不再用 .npr-service 灰盒把整块包起来（卡片套卡片）', () => {
    assert.doesNotMatch(settings, /className="npr-service"/, '灰盒回来了：整块又变成卡片里的卡片');
  });

  it('★ 2026-12-31：分成「朗读偏好」+ 本地 / 云端两大块 + 「念准多音字」', () => {
    assert.match(settings, /<h3>朗读偏好<\/h3>/);
    assert.match(settings, /<h3>念准多音字<\/h3>/);
    assert.match(settings, /<h4>本地<\/h4>/);
    assert.match(settings, /<h4>云端<\/h4>/);
    // 两大块各用一次书源页同款 `.npr-src-step` 抬头（不是旧的 .npr-set-group 微标）
    assert.equal((settings.match(/className="npr-src-step"/g) ?? []).length, 2, '本地 / 云端应各一块');
    assert.equal(/npr-set-group/.test(settings), false, '旧的分组微标不该再残留');
    const cards = settings.match(/className="npr-settings-card npr-src-source npr-speech-source"/g) ?? [];
    assert.equal(cards.length, 4, '本地两张（系统语音 / 本地 NeuTTS）+ 云端两张（硅基流动 / 小米 MiMo）');
    for (const title of ['系统语音', '本地 NeuTTS', '硅基流动', '小米 MiMo']) {
      assert.ok(settings.includes(`<h5>${title}</h5>`), `缺少同级源卡标题：${title}`);
    }
  });

  it('★ 本地块：系统语音与本地 NeuTTS 同级成卡，NeuTTS 部署说明始终可见', () => {
    const local = settings.slice(settings.indexOf('<h4>本地</h4>'), settings.indexOf('<h4>云端</h4>'));
    assert.ok(local.includes('<h5>系统语音</h5>'));
    assert.ok(local.includes('<h5>本地 NeuTTS</h5>'));
    // 两张卡是兄弟节点，不把一张嵌进另一张
    assert.match(local, /<\/section>\s*<section className="npr-settings-card npr-src-source npr-speech-source">/);
    // ★ 用户反馈「缺少本地 NeuTTS 部署添加的说明」：步骤逐个在这，且逐条渲染成列表
    for (const must of ['pip install neutts', 'huggingface.co/neuphonic/neutts-mini-1', 'neutts-backbone-q8_0.gguf', 'neutts-decoder-q8_0.gguf', '~/.cache/huggingface/NeuTTS/']) {
      assert.ok(settings.includes(must), `本地 NeuTTS 部署说明缺了：${must}`);
    }
    assert.match(settings, /NEUTTS_STEPS\.map\(/);
    // 反向对照：不能又塞回 `!neuttsReady` 的条件或 `<details>` 里（装好的机器就看不到了）
    assert.doesNotMatch(local, /!neuttsReady[\s\S]{0,120}NEUTTS_STEPS/);
    assert.doesNotMatch(local, /<details[^>]*>[\s\S]{0,120}(怎么部署|pip install neutts)/);
    // 说明必须在本地块里（不能挪去云端或页尾）
    assert.ok(settings.indexOf('NEUTTS_STEPS.map') < settings.indexOf('<h4>云端</h4>'));
  });

  it('★ 云端块：硅基流动与小米 MiMo 同级并列，不把 MiMo 嵌进次级块', () => {
    const cloud = settings.slice(settings.indexOf('<h4>云端</h4>'));
    assert.ok(cloud.indexOf('<h5>硅基流动</h5>') > 0);
    assert.ok(cloud.indexOf('<h5>小米 MiMo</h5>') > cloud.indexOf('<h5>硅基流动</h5>'));
    // 两家是相邻的两张 `.npr-src-source` 卡（同级），不是一张卡里套两节
    assert.match(cloud, /<\/section>\s*<section className="npr-settings-card npr-src-source npr-speech-source">[\s\S]{0,400}<h5>小米 MiMo<\/h5>/);
    const cards = cloud.split('<section className="npr-settings-card npr-src-source npr-speech-source">').slice(1);
    assert.equal(cards.length, 2, '云端应当正好两张同级卡');
    for (const card of cards) {
      // 同级别 = 相同的四件套：状态胶囊 + Key 行 + 保存 + 测 Key
      assert.match(card, /npr-src-chip/);
      assert.match(card, /npr-speech-keyrow/);
      assert.match(card, /npr-speech-save/);
      assert.match(card, /npr-speech-test/);
    }
    // 反向对照：旧写法把 MiMo 包在 `.npr-speech-behavior` 块里（嵌在硅基流动卡内）
    assert.doesNotMatch(settings, /className="npr-speech-behavior"[\s\S]{0,600}小米 MiMo API Key/);
  });

  it('★ 语速用设置页的 .npr-segmented，不再自己画一套（旧类是橙块）', () => {
    assert.match(settings, /className="npr-segmented"/);
    assert.doesNotMatch(css, /\.npr-pref-seg/, '旧的橙色分段器样式还在，像是没删干净');
  });

  it('开关用 .npr-switch，不是裸 checkbox（裸的会跟系统渲成蓝底白勾）', () => {
    assert.match(settings, /className="npr-switch"/);
  });

  it('★ 按钮必须 width:auto —— PANEL_CSS 的 width:100% 会把 grid 里的按钮拉成长条', () => {
    for (const cls of ['npr-speech-save', 'npr-speech-test']) {
      const rule = new RegExp(`\\.npr-speech \\.${cls} \\{([^}]*)\\}`, 's').exec(css)?.[1] ?? '';
      assert.ok(rule.length > 0, `没找到 ${cls} 的规则`);
      assert.match(rule, /width: auto/, `${cls} 少了 width:auto，会被撑成一条横条`);
    }
  });

  it('★ 状态用书源同款胶囊（.npr-src-chip 的 is-ok / is-todo），旧空心圆点已删', () => {
    const chips = settings.match(/npr-src-chip \$\{[^}]*\? 'is-ok' : 'is-todo'\}/g) ?? [];
    assert.equal(chips.length, 4, `四张源卡都要有状态胶囊，实际 ${chips.length}`);
    // 旧状态圆点（.npr-speech-state 的 ::before）已删干净
    assert.equal(/npr-speech-state/.test(css), false, '旧的状态圆点样式还在');
    // 反向对照：新胶囊规则必须在，否则上面「删干净」只是把样式删成空白
    assert.match(css, /\.npr-src-chip\.is-ok\b/);
    assert.match(css, /\.npr-src-chip\.is-todo\b/);
  });

  it('破坏性动作与链接分级：清空是灰字、hover 才显墨色', () => {
    assert.match(settings, /className="npr-linkish is-danger"/);
    assert.match(css, /\.npr-speech-meta \.npr-linkish\.is-danger \{[^}]*text-decoration: none/);
  });
});
