/**
 * 字幕面板的「没字幕 → 本机识别」这一段，用**真渲染**（`react-dom/server`）跑。
 *
 * ★ 为什么不能只做结构守卫（在源码里 grep 文案）：这一段的三种状态是**互斥分支**，
 *   分支写反、`asr` 缺字段、`missing` 拼错，界面都会照常渲染出一个空容器 ——
 *   「元素在、点了没用」正是这类缺陷的典型样子。渲染成 HTML 之后，判据可以直接问
 *   「这一段里到底有没有那个按钮」。
 * ★ 每条正向判据都配一条**反向对照**：把 ffmpeg 分支删掉，按钮必须重新出现，
 *   否则说明这条用例根本没绑在那个分支上（恒真）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { describe, it } from 'node:test';
import * as esbuild from 'esbuild';
import * as React from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import * as Server from 'react-dom/server';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const PANEL = join(pluginRoot, 'src/client/TranscriptPanel.jsx');

/** 与 `build.mjs` 同配置在内存里打包；`mutate` 改的是真源码的锚点。 */
async function loadPanel({ mutate } = {}) {
  const plugins = [];
  if (mutate !== undefined) {
    plugins.push({
      name: 'mutate-panel',
      setup(build) {
        build.onLoad({ filter: /TranscriptPanel\.jsx$/ }, (args) => {
          const before = readFileSync(args.path, 'utf8');
          const contents = before.replace(mutate.from, mutate.to);
          if (contents === before) throw new Error(`变异没有生效（锚点没命中）：${mutate.from}`);
          return { contents, loader: 'jsx' };
        });
      },
    });
  }
  const result = await esbuild.build({
    entryPoints: [PANEL],
    plugins,
    bundle: true,
    external: ['react', 'react/jsx-runtime', 'react-dom/server'],
    platform: 'browser',
    format: 'cjs',
    target: 'chrome120',
    jsx: 'automatic',
    jsxImportSource: 'react',
    write: false,
    logLevel: 'silent',
    legalComments: 'none',
  });
  const module = { exports: {} };
  const noop = () => {};
  const element = () => ({
    style: {}, dataset: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, removeAttribute: noop, appendChild: noop, removeChild: noop, remove: noop,
    addEventListener: noop, removeEventListener: noop, focus: noop, scrollIntoView: noop,
    querySelector: () => null, querySelectorAll: () => [],
  });
  const context = createContext({
    console, setTimeout, clearTimeout, queueMicrotask, URL, AbortController,
    module, exports: module.exports,
    require: (name) => {
      if (name === 'react') return React;
      if (name === 'react/jsx-runtime') return JsxRuntime;
      if (name === 'react-dom/server') return Server;
      return {};
    },
    document: { ...element(), head: element(), body: element(), createElement: element },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    navigator: { userAgent: 'node' },
  });
  runInContext(result.outputFiles[0].text, context, { filename: 'transcript-panel.cjs' });
  assert.equal(typeof module.exports.TranscriptPanel, 'function', 'TranscriptPanel 没导出');
  return module.exports;
}

const TRANSLATION_IDLE = { status: 'idle', translations: [], total: 0, done: false, error: '' };

/** 渲染「没字幕」这一态。`asr` 只写本用例关心的字段，其余取默认。 */
async function renderEmpty(asr, options = {}) {
  const { TranscriptPanel } = await loadPanel(options);
  const html = Server.renderToStaticMarkup(React.createElement(TranscriptPanel, {
    transcript: null,
    status: 'empty',
    error: '',
    translation: TRANSLATION_IDLE,
    langMode: 'source',
    asr: { status: 'idle', ...asr },
    onTranscribe: () => {},
    onCancelTranscribe: () => {},
    onCancelPrepare: () => {},
    onFetch: () => {},
    onTranslate: () => {},
    onCycleLang: () => {},
    standalone: true,
  }));
  return html;
}

describe('没字幕时的识别入口（0.84.0 起三档引擎）', () => {
  it('本机 Whisper 就绪：给按钮，并说出要下多大模型', async () => {
    const html = await renderEmpty({ status: 'idle', missing: [], sizeMb: 181 });
    assert.match(html, />识别这一集<\/button>/);
    // 体积必须落到画面上：不写的话用户不知道点下去要下多少。
    assert.match(html, /181 MB/);
    assert.doesNotMatch(html, /brew install ffmpeg/);
  });

  /**
   * ★ 三档引擎的说明**必须是三句不同的话**（0.84.0）。
   *   写成一句通用的「音频不出本机」，选了云端识别的用户会以为自己那一路也在本机跑 ——
   *   而它会把整集音频上传。这不是文案问题，是把用户的东西送出去。
   */
  it('本机 Qwen3-ASR：说 GB 不说 MB，并点名 Qwen3-ASR', async () => {
    const html = await renderEmpty({ status: 'idle', missing: [], sizeMb: 1024, engine: 'qwen' });
    assert.match(html, />识别这一集<\/button>/);
    assert.match(html, /Qwen3-ASR/);
    // 1.0 GB 不能写成「1024 MB」—— 用户在 Ollama 那个下载条上看到的是 GB。
    assert.match(html, /1\.0 GB/);
    assert.doesNotMatch(html, /1024 MB/);
    assert.match(html, /音频不出本机/);
  });

  it('云端识别：按钮叫「云端识别」，并且**明确说会上传音频**', async () => {
    const html = await renderEmpty({ status: 'idle', missing: [], engine: 'cloud' });
    assert.match(html, />云端识别<\/button>/);
    assert.match(html, /上传音频/);
    // ★ 反向：云端那条路绝不能出现「音频不出本机」—— 那是本机两条路的承诺。
    assert.doesNotMatch(html, /音频不出本机/);
  });

  it('缺 ffmpeg：说清缺什么、怎么装，并且**不给按钮**', async () => {
    const html = await renderEmpty({ status: 'idle', missing: ['ffmpeg'] });
    assert.match(html, /brew install ffmpeg/);
    // ★ 反向对照的一半：缺 ffmpeg 时不该出现识别按钮 —— 点了只会吃 409，
    //   还得先下模型。这条断言若恒绿（按钮永远不存在），下一条会抓住。
    assert.doesNotMatch(html, />识别这一集</);
    assert.doesNotMatch(html, />云端识别</);
  });

  it('反向对照：把 ffmpeg 分支删掉，按钮必须重新出现', async () => {
    // 用整段替换：把 `missing.includes('ffmpeg') ? (...) :` 的判定改成恒假。
    const html = await renderEmpty({ status: 'idle', missing: ['ffmpeg'] }, {
      mutate: { from: "asr.missing.includes('ffmpeg') ?", to: "false ?" },
    });
    assert.match(html, />识别这一集<\/button>/, '变异后按钮没出现，说明 ffmpeg 那条用例是恒真的');
    assert.doesNotMatch(html, /brew install ffmpeg/);
  });

  it('下载中：有进度条与百分比，没有可点的识别按钮', async () => {
    const html = await renderEmpty({ status: 'preparing', stage: 'model', progress: 0.42 });
    assert.match(html, /role="progressbar"/);
    assert.match(html, /42%/);
    assert.match(html, /下载识别模型/);
    assert.doesNotMatch(html, />识别这一集</);
  });

  it('识别中：片数、已出段数、最近几句、停止按钮都在', async () => {
    const html = await renderEmpty({
      status: 'running', done: 2, total: 11, segments: 35, preview: ['第一句', '第二句'],
    });
    assert.match(html, /2\/11/);
    assert.match(html, /35 段/);
    // ★ 预览文本是关键反馈：只有百分比时，用户分不清「在跑」与「跑飞了」。
    assert.match(html, /第二句/);
    assert.match(html, /停止/);
    assert.doesNotMatch(html, />识别这一集</);
  });

  it('识别中的文案分得出是哪一档引擎（云端 / Qwen / Whisper）', async () => {
    // ★ 跑起来之后「用了哪个引擎」只能靠这句话看出来：三条路的耗时与隐私含义差很远，
    //   写同一句「识别中」，用户没法判断自己选的那条是不是真的生效了。
    const cloud = await renderEmpty({ status: 'running', done: 1, total: 3, engine: 'cloud' });
    assert.match(cloud, /云端识别中/);
    const qwen = await renderEmpty({ status: 'running', done: 1, total: 3, engine: 'qwen' });
    assert.match(qwen, /Qwen3-ASR 识别中/);
    const whisper = await renderEmpty({ status: 'running', done: 1, total: 3 });
    assert.match(whisper, /本机识别中/);
  });

  it('识别中画「片」不画百分比：11 片给 11 格，已完成 2 格变实心', async () => {
    // ★ 这条判据的存在理由：进度条换成刻度后，「几格」就是「还剩几片」的唯一表达。
    //   只断「有个进度条」的话，退回百分比条照样绿 —— 所以数格子。
    const html = await renderEmpty({ status: 'running', done: 2, total: 11, segments: 35 });
    assert.match(html, /class="npr-tr-ticks"/);
    const ticks = [...html.matchAll(/<span class="(is-done|is-active|)"><\/span>/g)].map((match) => match[1]);
    assert.equal(ticks.length, 11, '一格一片：total 11 就该有 11 格');
    assert.equal(ticks.filter((state) => state === 'is-done').length, 2, 'done 2 就该亮 2 格');
    assert.equal(ticks.filter((state) => state === 'is-active').length, 1, '跑着的那一格要有呼吸态');
    // 反向口径：百分比条不该再出现（它是被换掉的那个实现）。
    assert.doesNotMatch(html, /class="npr-tr-bar"/);
  });

  it('解码阶段（还没有片数）：说「正在解码」而不是「第 0/? 片」', async () => {
    // 0.93.7 起相位是显式的：`preparing` 与 `decoding` 分开说，所以这里必须写 phase。
    const html = await renderEmpty({ status: 'running', done: 0, total: 0, segments: 0, phase: 'decoding' });
    assert.match(html, /正在解码/);
    // ★ 反向对照：写死「第 0/? 片」就是一句假话 —— 片数要解码完才知道。
    assert.doesNotMatch(html, /第 0\//);
    assert.doesNotMatch(html, /\/\?/);
    assert.match(html, /停止/);
  });

  /**
   * 取音频阶段（0.93.6）。
   *
   * ★ 为什么必须与「解码」分开钉：这两段原来共用一句「这一集要几十秒」，而实测
   *   取音频（一整集 156.8 MB）要 7–24 分钟、解码只要几秒。用户在那句文案前等了
   *   十分钟，判断为「卡死」，然后去换模型 —— 换完还是同一句。
   * ★ 反向对照：`phase === 'fetching'` 时**不许**出现「正在解码」，也不许把没有
   *   上限的进度条画成确定的百分比。
   */
  it('取音频阶段：给字节进度与预计剩余，不说「解码」', async () => {
    const html = await renderEmpty({
      status: 'running', done: 0, total: 0, segments: 0,
      phase: 'fetching', fetchedBytes: 46 * 1024 * 1024, audioBytes: 156.8 * 1024 * 1024,
      fetchRate: 370 * 1024,
    });
    assert.match(html, /正在取音频/);
    assert.match(html, /46\.0 MB \/ 156\.8 MB/);
    assert.match(html, /约剩/);
    assert.doesNotMatch(html, /正在解码/);
  });

  it('取音频阶段：速率不明时只说已取多少，不编一个剩余时间', async () => {
    const html = await renderEmpty({
      status: 'running', done: 0, total: 0, segments: 0,
      phase: 'fetching', fetchedBytes: 2 * 1024 * 1024, audioBytes: 0, fetchRate: 0,
    });
    assert.match(html, /正在取音频：2\.0 MB/);
    assert.doesNotMatch(html, /约剩/);
  });

  it('失败后给「再试一次」并把原因说出来', async () => {
    const html = await renderEmpty({ status: 'error', error: '下载没成功' });
    assert.match(html, /识别没完成：下载没成功/);
    assert.match(html, /再试一次/);
  });

  it('取消后也能重来（不是卡在「识别中」）', async () => {
    const html = await renderEmpty({ status: 'cancelled' });
    assert.match(html, /再试一次/);
    assert.doesNotMatch(html, /识别中/);
  });
});

/**
 * 识别模型选择器（0.93.0；0.93.1 改成「一个下拉装下全部本机模型」）。
 *
 * ★ 为什么要在渲染层钉：这个下拉的几种失败在界面上**长得一样** —— 看不到它。
 *   0.93.0 正是栽在这里：`showModelPicker` 排除了 `qwen`，而装了 Ollama 的机器
 *   `engine === 'qwen'`，于是新增的 Cohere 在界面上完全不可达，而单测、类名门禁
 *   全绿。判据必须落到「有没有 select、选项文字是什么」。
 * ★ 反向对照四条：qwen 必须在表里且看得到（本轮回归）、云端不出现、全部就绪时
 *   不许写「需下载」、体积必须跟着选中项变（写死 181 MB 就是把 504 MB 说成 181 MB）。
 */
describe('识别模型选择器（0.93.0 / 0.93.1）', () => {
  const CATALOG = [
    { id: 'qwen', engine: 'qwen', name: 'Qwen3-ASR 0.6B', sizeMb: 1024, note: '走 Ollama；不返回时间戳，句级时间按字数摊', downloaded: false },
    { id: 'small', engine: 'whisper', name: 'Whisper small（推荐）', sizeMb: 181, note: '中英文都够用，一小时音频约 2–3 分钟', downloaded: true },
    { id: 'cohere-nano', engine: 'whisper', name: 'Cohere Transcribe 2 Nano', sizeMb: 504, note: '自带逐词时间戳；中英夹杂时不如 2B', downloaded: false },
  ];

  it('★ 装了 Ollama（engine 是 qwen）也照样看得到下拉，Qwen 就在表里', async () => {
    const html = await renderEmpty({
      status: 'idle', missing: [], engine: 'qwen', sizeMb: 1024, catalog: CATALOG, downloaded: [], modelId: 'qwen',
    });
    assert.match(html, /<select[^>]*aria-label="本机识别模型"/);
    assert.match(html, /Qwen3-ASR 0.6B/);
    assert.match(html, /Whisper small（推荐）（已就绪）/);
    assert.match(html, /Cohere Transcribe 2 Nano（需下载 504 MB）/);
    assert.match(html, /<option[^>]*value="qwen"[^>]*selected/);
    // 1024 MB 与「约 1.0 GB」是同一件事，同一个面板里不许写成两个数。
    assert.match(html, /需下载 1\.0 GB/);
  });

  it('选 Cohere：说明与体积都跟着选中项走', async () => {
    const html = await renderEmpty({
      status: 'idle', missing: [], catalog: CATALOG, downloaded: ['small'], modelId: 'cohere-nano', sizeMb: 504,
    });
    assert.match(html, /<option[^>]*value="cohere-nano"[^>]*selected/);
    // 说明是「为什么选 Cohere」的唯一一句解释。
    assert.match(html, /自带逐词时间戳/);
    // ★ 反向：选了 504 MB 的模型，下面的体积就不能还写 181 MB。
    assert.match(html, /约 504 MB/);
    assert.doesNotMatch(html, /约 181 MB/);
  });

  it('★ 云端识别时不出现这个下拉（它要上传音频，不是一个「本机模型」）', async () => {
    const html = await renderEmpty({
      status: 'idle', missing: [], engine: 'cloud', sizeMb: 0, catalog: CATALOG, downloaded: ['small'], modelId: 'small',
    });
    assert.doesNotMatch(html, /<select/);
    assert.match(html, /上传音频/);
    assert.match(html, />云端识别<\/button>/);
  });

  it('★ 全部都就绪时，一个「需下载」都不许出现', async () => {
    const catalog = CATALOG.map((item) => ({ ...item, downloaded: true }));
    const html = await renderEmpty({
      status: 'idle', missing: [], catalog, downloaded: ['small', 'cohere-nano'], modelId: 'small', sizeMb: 181,
    });
    assert.match(html, /Whisper small（推荐）（已就绪）/);
    assert.match(html, /Cohere Transcribe 2 Nano（已就绪）/);
    assert.match(html, /Qwen3-ASR 0.6B[^<]*（已就绪）/);
    assert.doesNotMatch(html, /需下载/);
  });
});

/**
 * 下载阶段的进度与出口（0.93.2）。
 *
 * ★ 为什么这几条要单独钉：用户看到的原话是「点击识别直接进入下载识别引擎，
 *   不显示下载进度，也不能取消下载」。两个都不是文案问题 ——
 *   ① 旧代码画的是**总进度**，引擎被压进 0–8%，19 MB 下完 4 px 的条只走 0.3 px；
 *   ② 旧代码在 preparing 阶段不渲染任何按钮，慢网络下只能杀进程。
 *   界面在两种写法下都「有进度条、有文字」，所以只断言「存在进度条」永远绿。
 * ★ 反向对照：把 `stageProgress` 换成 `progress`，第一条的 40% 会变成 3%，
 *   断言必红 —— 这正是「看不见在动」的量化形式。
 */
describe('下载阶段的进度与取消（0.93.2）', () => {
  it('引擎阶段：报段内百分比与真实字节，并给「取消下载」', async () => {
    const html = await renderEmpty({
      status: 'preparing', stage: 'engine', progress: 0.032, stageProgress: 0.4,
      gotBytes: 7_760_691, totalBytes: 19_351_862, sizeMb: 181,
    });
    assert.match(html, /下载识别引擎/);
    // 段内 40%，不是总进度 3%。
    assert.match(html, /（40%）/);
    assert.doesNotMatch(html, /（3%）/);
    // 真实字节：7.4 / 18.5 MB（19_351_862 B）。
    assert.match(html, /7\.4 MB \/ 18\.5 MB/);
    assert.match(html, /aria-valuenow="40"/);
    // ★ 旧的写死文案必须消失：它既没有百分比，也把 19.4 MB 说成 18 MB。
    assert.doesNotMatch(html, /约 18 MB/);
    assert.match(html, />取消下载<\/button>/);
    // 下载阶段不许出现「识别这一集」：点了也只会再排一次队。
    assert.doesNotMatch(html, />识别这一集<\/button>/);
  });

  it('模型阶段：点名模型，字节与百分比都跟着走', async () => {
    const html = await renderEmpty({
      status: 'preparing', stage: 'model', progress: 0.08 + 0.92 * 0.23, stageProgress: 0.23,
      gotBytes: 41 * 1024 * 1024, totalBytes: 181 * 1024 * 1024, sizeMb: 181, modelName: 'Whisper small（推荐）',
    });
    assert.match(html, /下载识别模型 Whisper small/);
    assert.match(html, /41\.0 MB \/ 181\.0 MB/);
    assert.match(html, /（23%）/);
  });

  it('★ 服务端不给 content-length 时只报已下载，不编一个百分比占位', async () => {
    const html = await renderEmpty({
      status: 'preparing', stage: 'engine', progress: 0, stageProgress: 0, gotBytes: 3 * 1024 * 1024, totalBytes: 0,
    });
    assert.match(html, /已下载 3\.0 MB/);
    assert.doesNotMatch(html, /\/ 0\.0 MB/);
    // 出口仍要在：没法报进度不代表没法取消。
    assert.match(html, />取消下载<\/button>/);
  });
});

/**
 * 取音频 / 解码 / 准备 三段（0.93.7）。
 *
 * ★ 为什么单独立一组：0.93.6 把这三段分开渲染了，但**轮询映射漏了字段** ——
 *   `asr.phase` 永远是 undefined，面板稳定地走进「正在解码」那一支，把「下载 153 MB
 *   要 7 分钟」说成「几秒到一分钟」。用例必须绑在两处：
 *   一是这里的真渲染（分支是否互斥），二是下面的源码守卫（字段有没有被映射进来）。
 *   只做前者，漏字段这个缺陷照样全绿。
 */
describe('取音频阶段的进度渲染（0.93.7）', () => {
  const MB = 1024 * 1024;

  it('取音频中：给真实字节进度与预计剩余，而不是「正在解码」', async () => {
    const html = await renderEmpty({
      status: 'running', done: 0, total: 0, phase: 'fetching',
      fetchedBytes: 45 * MB, audioBytes: 153 * MB, fetchRate: 400 * 1024,
    });
    assert.match(html, /正在取音频：45\.0 MB \/ 153\.0 MB/);
    assert.match(html, /约剩 5 分钟/);
    // 反向对照：这一段绝不能同时出现「已取回」——那正是缺陷时的样子。
    assert.doesNotMatch(html, /音频已取回/);
    // 出口要在：下载是最长的一段，不能只给进度不给停。
    assert.match(html, />停止<\/button>/);
  });

  it('★ 没有 phase 时不冒充「正在取音频」（防止把默认值当成进度）', async () => {
    const html = await renderEmpty({ status: 'running', done: 0, total: 0 });
    assert.doesNotMatch(html, /正在取音频/);
  });

  it('总长未知：用往复条，不画一条固定在 12% 的假进度', async () => {
    const html = await renderEmpty({
      status: 'running', done: 0, total: 0, phase: 'fetching', fetchedBytes: 3 * MB, audioBytes: 0,
    });
    assert.match(html, /正在取音频：3\.0 MB/);
    assert.doesNotMatch(html, /153\.0 MB/);
    assert.match(html, /npr-tr-bar is-busy/);
  });

  it('准备阶段与解码阶段说不同的话：一个还没请求第一个字节', async () => {
    const preparing = await renderEmpty({ status: 'running', done: 0, total: 0, phase: 'preparing' });
    assert.match(preparing, /正在准备/);
    assert.doesNotMatch(preparing, /音频已取回/);
    const decoding = await renderEmpty({ status: 'running', done: 0, total: 0, phase: 'decoding' });
    assert.match(decoding, /音频已取回，正在解码/);
    assert.doesNotMatch(decoding, /正在准备/);
  });
});

/**
 * 源码守卫：宿主 `asrJobView` 给的相位与字节，必须真的被轮询写回 state。
 *
 * ★ 真渲染测不出这个缺陷：它直接把 `phase` 塞进 props。缺陷在**传输层**——
 *   `ReaderPage` 的 `setAsr` 手写字段映射，漏一个就是一行静默的谎话。
 * ★ 切片而不是全文 grep：`phase:` 在别处也出现（选模型那段没有，但 `job.phase`
 *   在宿主侧有）。用「transcriptionStatus 之后 N 个字符」把范围钉在轮询回调里。
 * ★ 防假阴性：先断言切片里**必然**含 `done: now.done`（这个字段一直在）。
 *   切片位置写错时它会先红，而不是让四条断言全部空过。
 */
describe('识别状态轮询必须带回相位与字节（0.93.7）', () => {
  it('ReaderPage 的轮询映射含 phase / fetchedBytes / audioBytes / fetchRate', () => {
    const source = readFileSync(join(pluginRoot, 'src/client/ReaderPage.jsx'), 'utf8');
    const at = source.indexOf('transcriptionStatus(audioKey)');
    assert.ok(at > 0, '轮询调用点不见了，守卫的切片位置要重定');
    const slice = source.slice(at, at + 900);
    assert.match(slice, /done: now\.done/, '切片没落在轮询回调里');
    assert.match(slice, /phase: now\.phase/);
    assert.match(slice, /fetchedBytes: now\.fetchedBytes/);
    assert.match(slice, /audioBytes: now\.audioBytes/);
    assert.match(slice, /fetchRate: now\.fetchRate/);
  });
});
