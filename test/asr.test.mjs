/**
 * 本机语音识别（0.82.0）—— 引擎探测、提示词、结果解析、幻觉过滤。
 *
 * 这一层的判据都在**纯函数**上，因为真正的识别跑在子进程里、依赖 181 MB 的模型，
 * 不适合放进每次 `npm test`。但纯函数恰恰是出错时最难发现的部分：
 *
 *   ① 提示词里「用简体」必须在前、专名必须在后（Whisper 的 prompt 只在**末尾**
 *      权重最大，写反了等于专名被截掉，识别照样能跑、只是名字一直错）；
 *   ② 结果解析必须以 `offsets`（毫秒）为准，不能去解析 `timestamps` 字符串
 *      —— 两者只要有一处口径不同，字幕就会整体偏移；
 *   ③ 幻觉过滤必须**放过长句**：包含「订阅」但说了 40 个字的那一段是真话，
 *      删掉它比留一句幻觉更糟。
 *
 * ★ 每条守卫都配了反向对照（把实现改坏就得红），否则「空数组等于空数组」也能过。
 */
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  ASR_MODELS,
  AsrError,
  buildHotwords,
  buildPrompt,
  cleanCues,
  cropProcessLog,
  engineOfModel,
  ensureModel,
  explainAudioFetchFailure,
  fetchToFile,
  findExecutable,
  modelPathOf,
  modelUrl,
  parseRecognizerJson,
  parseSrt,
  probeAsr,
  recognizeSlice,
  resolveFfmpegProxy,
  toWav,
  writeSilentWav,
} from '../src/host/asr.js';

/** 每次新建目录，避免并行用例互相看到对方的假引擎。 */
async function tempDir(label) {
  return await mkdtemp(join(tmpdir(), `npr-asr-${label}-`));
}

describe('buildPrompt', () => {
  it('简体引导在开头，标题与节目名在结尾', () => {
    const prompt = buildPrompt({ title: 'HF0 与 OpenRouter 早期故事', show: '硅谷101' });
    assert.ok(prompt.startsWith('以下是普通话的句子'), prompt);
    assert.ok(prompt.includes('HF0'), prompt);
    assert.ok(prompt.trimEnd().endsWith('。'), prompt);
    // ★ 反向对照：标题必须在「简体引导」之后。写反了专名会被 prompt 预算截掉。
    assert.ok(prompt.indexOf('HF0') > prompt.indexOf('以下是普通话的句子'), prompt);
  });

  it('长度不超过 160 字，且截断时先丢显示名而不是标题', () => {
    const long = '非常长的节目标题'.repeat(20);
    const prompt = buildPrompt({ title: long, show: '硅谷101' });
    assert.ok([...prompt].length <= 160, `长度 ${[...prompt].length}`);
    // 标题被截时尾巴上仍是标题的开头（说明丢的是 show，不是 title）。
    assert.ok(prompt.includes('非常长的节目标题'), prompt);
  });

  it('英文音频不带简体引导', () => {
    const prompt = buildPrompt({ title: 'Lex Fridman', show: 'Lex', language: 'en' });
    assert.ok(!prompt.includes('简体'), prompt);
    assert.ok(prompt.includes('Lex Fridman'), prompt);
  });

  it('没有任何元信息时返回简体引导本身（不为空串）', () => {
    // ★ 空提示词会让 whisper 回到默认的繁体输出，所以这句不能省。
    assert.notEqual(buildPrompt({}).trim(), '');
  });
});

describe('parseRecognizerJson', () => {
  it('offsets 是毫秒，转成秒', () => {
    const raw = JSON.stringify({
      transcription: [
        { offsets: { from: 0, to: 1280 }, text: 'Alex是美国人' },
        { offsets: { from: 30000, to: 31800 }, text: '一个在顶楼' },
      ],
    });
    const cues = parseRecognizerJson(raw);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].start, 0);
    assert.equal(cues[0].end, 1.28);
    assert.equal(cues[1].start, 30);
  });

  it('缺 to 时给一个能读的默认时长，而不是 NaN', () => {
    const cues = parseRecognizerJson(JSON.stringify({ transcription: [{ offsets: { from: 5000 }, text: 'x' }] }));
    assert.equal(cues[0].start, 5);
    assert.ok(Number.isFinite(cues[0].end) && cues[0].end > cues[0].start);
  });

  it('空文本与缺 offsets 的条目被丢掉', () => {
    const cues = parseRecognizerJson(JSON.stringify({
      transcription: [{ offsets: { from: 0, to: 100 }, text: '   ' }, { text: '没有 offsets' }],
    }));
    assert.deepEqual(cues, []);
  });

  it('坏 JSON 报 AsrError 而不是 SyntaxError', () => {
    // ★ 路由层靠 `code` 决定文案；裸 SyntaxError 会变成「未知错误」。
    assert.throws(() => parseRecognizerJson('{oops'), (error) => error instanceof AsrError && error.code === 'ASR_BAD_JSON');
  });
});

describe('cleanCues', () => {
  const cue = (start, end, text) => ({ start, end, text });

  it('删掉 whisper 在静音处编出来的短句', () => {
    const cues = cleanCues([
      cue(0, 1.5, '谢谢观看'),
      cue(1.5, 3, '请不吝点赞'),
      cue(3, 6, '今天我们聊聊开源模型'),
      cue(6, 7.5, 'Subtitles by Amara.org'),
    ]);
    assert.deepEqual(cues.map((item) => item.text), ['今天我们聊聊开源模型']);
  });

  it('长句里出现「订阅」是真话，必须保留', () => {
    // ★ 反向对照：只按关键词删就会把这段真话删掉。
    const long = '如果你觉得这期节目有用，欢迎在苹果播客和小宇宙订阅我们的节目，也欢迎把它转发给需要的朋友，我们每周三更新。';
    const cues = cleanCues([cue(0, 12, long)]);
    assert.equal(cues.length, 1);
    assert.equal(cues[0].text, long);
  });

  it('纯音乐标记被丢掉，句子中间的 ♪ 只去掉符号', () => {
    const cues = cleanCues([
      cue(0, 2, '[Music]'),
      cue(2, 4, '♪♪'),
      cue(4, 6, '♪ 我们开始吧 ♪'),
    ]);
    assert.deepEqual(cues.map((item) => item.text), ['我们开始吧']);
  });

  it('相邻重复只留一条（模型卡住时会连着吐两遍）', () => {
    const cues = cleanCues([
      cue(0, 2, '这是同一句话'),
      cue(2, 4, '这是同一句话'),
      cue(4, 6, '下一句'),
    ]);
    assert.deepEqual(cues.map((item) => item.text), ['这是同一句话', '下一句']);
  });

  it('保留时间轴，不做重排', () => {
    const cues = cleanCues([cue(10, 12, '甲'), cue(12, 14, '乙')]);
    assert.deepEqual(cues, [{ start: 10, end: 12, text: '甲' }, { start: 12, end: 14, text: '乙' }]);
  });
});

describe('parseSrt（cohere_v2 的时间轴）', () => {
  /**
   * ★ 为什么 cohere_v2 不走 `-oj`：实测同一个 `-sp` 对 `-oj` 无效（5 分钟一片仍是
   *   1 条），分句时间戳只在 SRT/VTT 里。所以这一族读 SRT，而 SRT 的时间是**绝对值**
   *   （引擎已经把 `-ot` 算进去了），不能再加一遍偏移。
   */
  it('时间取绝对值，不叠加 -ot', () => {
    const raw = '1\n00:05:00,000 --> 00:05:06,200\n第一种是这种交易型的数据库。\n\n2\n00:05:06,200 --> 00:05:14,000\nOracle 应该是全球商业做的最成功的一家。\n';
    const cues = parseSrt(raw);
    assert.deepEqual(cues.map((cue) => cue.start), [300, 306.2]);
    assert.equal(cues[1].end, 314);
    // ★ 反向对照：把 from 当相对偏移再加一次，首条会变成 600。
    assert.equal(cues[0].start, 300);
  });

  it('cue 文本折行时整段收进来，不当成下一条的序号', () => {
    const raw = '1\n00:00:01,000 --> 00:00:03,000\n第一行\n第二行\n\n2\n00:00:03,000 --> 00:00:04,000\n下一条\n';
    const cues = parseSrt(raw);
    assert.equal(cues.length, 2, JSON.stringify(cues));
    assert.equal(cues[0].text, '第一行 第二行');
  });

  it('去掉排版标签，空文本与没有时间轴的块被丢掉', () => {
    const raw = '1\n00:00:01,000 --> 00:00:02,000\n<i>斜体</i>\n\n2\n00:00:02,000 --> 00:00:03,000\n\n\n坏的块\n';
    assert.deepEqual(parseSrt(raw).map((cue) => cue.text), ['斜体']);
  });

  it('毫秒是三位数时精确到毫秒', () => {
    const cues = parseSrt('1\n00:00:01,250 --> 00:00:02,750\n甲\n');
    assert.equal(cues[0].start, 1.25);
    assert.equal(cues[0].end, 2.75);
  });
});

describe('buildHotwords', () => {
  it('按标点与空格切词，逗号拼接（0.8.58 实测可用的写法）', () => {
    const words = buildHotwords({ title: 'E263｜数据库如何被Agent重做｜对话OceanBase CTO 杨传辉', show: '硅谷101' });
    const list = words.split(',');
    assert.ok(list.includes('OceanBase'), words);
    assert.ok(list.includes('杨传辉'), words);
    assert.ok(list.includes('硅谷101'), words);
    // ★ 反向对照：把整句提示词当热词喂进去，等于给解码器一串不相干的候选。
    assert.equal(words.includes('用简体中文转写'), false);
  });

  it('重复只留一份，单字与超长片段被丢掉', () => {
    const words = buildHotwords({ title: `硅谷101 硅谷101 啊 ${'很'.repeat(30)}`, show: '' }).split(',');
    assert.equal(words.filter((word) => word === '硅谷101').length, 1, words.join(','));
    assert.equal(words.includes('啊'), false);
  });

  it('没有元信息时返回空串（调用方据此不传 --hotwords）', () => {
    assert.equal(buildHotwords({}), '');
  });
});

describe('模型表', () => {
  it('每一项都有 family：三个 whisper + 一个 cohere_v2', () => {
    assert.deepEqual(ASR_MODELS.map((model) => model.family), ['whisper', 'whisper', 'whisper', 'cohere_v2']);
    // ★ 漏填 family 不会报错，只会掉进 whisper 分支：引擎退出码 0、读不到 JSON。
    assert.ok(ASR_MODELS.every((model) => typeof model.family === 'string' && model.family !== ''));
  });

  it('cohere 的地址走自己的仓库，whisper 仍走公共基址', () => {
    const cohere = ASR_MODELS.find((model) => model.id === 'cohere-nano');
    assert.equal(modelUrl(cohere), 'https://hf-mirror.com/cstr/cohere-transcribe-2.0-nano-GGUF/resolve/main/cohere-transcribe-2-nano-q8_0.gguf');
    const small = ASR_MODELS.find((model) => model.id === 'small');
    // ★ 反向对照：把 base 写死成公共基址，这一条会变成 whisper.cpp 的路径。
    assert.ok(modelUrl(small).startsWith('https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/'), modelUrl(small));
  });
});

describe('probeAsr', () => {
  it('空目录报告缺引擎与模型（ffmpeg 另算）', async () => {
    const dir = await tempDir('empty');
    const probe = await probeAsr({ dataDir: dir });
    assert.equal(probe.engine.ok, false);
    assert.equal(probe.models.length, 0);
    assert.equal(probe.ready, false);
    assert.ok(probe.missing.includes('engine'));
    assert.ok(probe.missing.includes('model'));
  });

  it('插件目录里放了可执行引擎与模型文件后，三项就位', async () => {
    const dir = await tempDir('ready');
    const engineDir = join(dir, 'asr', `crispasr-${(await import('../src/host/asr.js')).ASR_ENGINE.version}`);
    await mkdir(engineDir, { recursive: true });
    const bin = join(engineDir, 'crispasr');
    await writeFile(bin, '#!/bin/sh\nexit 0\n');
    await chmod(bin, 0o755);
    const modelsDir = join(dir, 'asr', 'models');
    await mkdir(modelsDir, { recursive: true });
    // probeAsr 只看「> 1 MB」，所以这里写一块够大的内容，而不是真的模型。
    await writeFile(join(modelsDir, ASR_MODELS[0].file), Buffer.alloc(2 * 1024 * 1024));
    const probe = await probeAsr({ dataDir: dir });
    assert.equal(probe.engine.ok, true, JSON.stringify(probe.engine));
    assert.equal(probe.engine.path, bin);
    assert.deepEqual(probe.models.map((model) => model.id), ['base']);
    // ffmpeg 在某台机器上没有时这一轮仍然成立：那一条单独由 missing 报。
    assert.equal(probe.ready, probe.ffmpeg.ok);
  });

  it('findExecutable 认得带路径的名字，也认 PATH 里的名字', async () => {
    const dir = await tempDir('bin');
    const path = join(dir, 'tool');
    await writeFile(path, '#!/bin/sh\nexit 0\n');
    await chmod(path, 0o755);
    assert.equal(await findExecutable([path], []), path);
    assert.equal(await findExecutable(['definitely-not-here-xyz'], [dir]), '');
  });
});

describe('writeSilentWav', () => {
  it('写出来的 WAV 头自洽（RIFF/WAVE/data 长度）', async () => {
    const dir = await tempDir('wav');
    const path = join(dir, 'a.wav');
    await writeSilentWav(path, 0.5);
    const { readFile } = await import('node:fs/promises');
    const buf = await readFile(path);
    assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
    assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
    assert.equal(buf.readUInt32LE(4), buf.length - 8);
    assert.equal(buf.readUInt32LE(24), 16000);
    assert.equal(buf.readUInt32LE(40), buf.length - 44);
  });
});

/**
 * 假引擎：把收到的参数原样记到 `<of>.args`，再写一份识别结果到 `<of>.json`。
 *
 * ★ 为什么要这个假件：`recognizeSlice` 的正误全在**参数**上（`-sp` 少一个，
 *   时间轴就退化成「整片一条」；`-ot` 少一个，第二片的时间戳从 0 重新开始）。
 *   这些都不会让进程报错，只会让字幕悄悄错位 —— 只有把参数抓下来才能断言。
 */
const FAKE_ENGINE = `#!/bin/sh
of=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-of" ]; then of="$a"; fi
  prev="$a"
done
printf '%s\\n' "$@" > "$of.args"
printf '{"transcription":[{"offsets":{"from":300000,"to":301500},"text":"这一段是真话"},{"offsets":{"from":301500,"to":303000},"text":"谢谢观看"}]}' > "$of.json"
printf '1\\n00:05:00,000 --> 00:05:01,500\\n这一段是真话\\n\\n2\\n00:05:01,500 --> 00:05:03,000\\n谢谢观看\\n' > "$of.srt"
`;

async function fakeEngine(dir) {
  const path = join(dir, 'fake-engine');
  await writeFile(path, FAKE_ENGINE);
  await chmod(path, 0o755);
  return path;
}

describe('recognizeSlice', () => {
  it('把 -ot / -d / -sp / --prompt 都传给引擎，并按 offsets 出时间轴', async () => {
    const dir = await tempDir('slice');
    const bin = await fakeEngine(dir);
    const outDir = join(dir, 'out');
    const cues = await recognizeSlice({
      bin,
      model: '/nonexistent.bin',
      wav: '/nonexistent.wav',
      startMs: 300000,
      durationMs: 300000,
      language: 'auto',
      prompt: '以下是普通话的句子，用简体中文转写。硅谷101。',
      outDir,
    });
    // 假引擎不回显，所以断言只能看参数文件。
    const args = (await readFile(join(outDir, 'slice-300.args'), 'utf8')).trim().split('\n');
    assert.ok(args.includes('-ot') && args[args.indexOf('-ot') + 1] === '300000', args.join(' '));
    assert.ok(args.includes('-d') && args[args.indexOf('-d') + 1] === '300000', args.join(' '));
    // ★ 反向对照：`-sp` 掉了的话引擎会把整片吐成一条，高亮与点句跳转全失效。
    assert.ok(args.includes('-sp'), '缺 -sp：\n' + args.join(' '));
    assert.ok(args.includes('--prompt'), '缺 --prompt：\n' + args.join(' '));
    assert.equal(args[args.indexOf('--prompt') + 1], '以下是普通话的句子，用简体中文转写。硅谷101。');
    // ★ whisper 这一族从 0.82.0 起没改过：仍读 JSON，不碰 SRT / 热词 / transcript-mode。
    assert.ok(args.includes('-oj'), args.join(' '));
    assert.equal(args.includes('-osrt'), false, args.join(' '));
    assert.equal(args.includes('--hotwords'), false, args.join(' '));
    assert.equal(args.includes('--transcript-mode'), false, args.join(' '));
    // 幻觉句（1.5 秒的「谢谢观看」）在这一层就被清掉。
    assert.deepEqual(cues.map((cue) => cue.text), ['这一段是真话']);
    assert.equal(cues[0].start, 300);
  });

  /**
   * cohere_v2：`-osrt` + `--hotwords`，**不收 `--prompt`**。
   *
   * ★ 三条都是实测结论，不是风格选择：`-oj` 对 `-sp` 不生效（永远 1 条）、
   *   `--prompt` 被逐字节忽略、`--hotwords` 只认逗号分隔且不能加 boost。
   */
  it('cohere_v2 走 -osrt + --hotwords，且不带 --prompt', async () => {
    const dir = await tempDir('slice-cohere');
    const bin = await fakeEngine(dir);
    const outDir = join(dir, 'out');
    const cues = await recognizeSlice({
      bin,
      model: '/nonexistent.gguf',
      family: 'cohere_v2',
      wav: '/nonexistent.wav',
      startMs: 300000,
      durationMs: 300000,
      language: 'auto',
      prompt: '以下是普通话的句子，用简体中文转写。',
      hotwords: 'OceanBase,杨传辉,硅谷101',
      outDir,
    });
    const args = (await readFile(join(outDir, 'slice-300.args'), 'utf8')).trim().split('\n');
    assert.ok(args.includes('-osrt'), args.join(' '));
    assert.ok(args.includes('-sp'), args.join(' '));
    const at = args.indexOf('--hotwords');
    assert.ok(at >= 0, '缺 --hotwords：\n' + args.join(' '));
    assert.equal(args[at + 1], 'OceanBase,杨传辉,硅谷101');
    // ★ 反向对照：把 whisper 的 --prompt 也发过去，Cohere 会安静地忽略它 ——
    //   用户以为「简体引导 + 专名」生效了，其实一个字都没进解码器。
    assert.equal(args.includes('--prompt'), false, args.join(' '));
    // ★ 反向对照：要 `-oj` 的话，5 分钟片只会得到一条，分句全丢。
    assert.equal(args.includes('-oj'), false, args.join(' '));
    assert.equal(args[args.indexOf('--transcript-mode') + 1], 'clean');
    // ★ 不许出现 boost：实测 boost 5 会把「闭源」连吐 86 次。
    assert.equal(args.includes('--hotwords-boost'), false, args.join(' '));
    assert.deepEqual(cues.map((cue) => cue.text), ['这一段是真话']);
    assert.equal(cues[0].start, 300);
  });

  it('cohere_v2 没有热词时不传 --hotwords（空串不是合法热词）', async () => {
    const dir = await tempDir('slice-cohere-empty');
    const bin = await fakeEngine(dir);
    const outDir = join(dir, 'out');
    await recognizeSlice({ bin, model: 'm', family: 'cohere_v2', wav: 'w', startMs: 0, durationMs: 60000, hotwords: '  ', outDir });
    const args = (await readFile(join(outDir, 'slice-0.args'), 'utf8')).trim().split('\n');
    assert.equal(args.includes('--hotwords'), false, args.join(' '));
  });

  it('输出目录不存在时自己建（引擎会静默不写文件）', async () => {
    const dir = await tempDir('slice-mkdir');
    const bin = await fakeEngine(dir);
    const outDir = join(dir, 'deep', 'nested', 'out');
    const cues = await recognizeSlice({ bin, model: 'm', wav: 'w', startMs: 0, durationMs: 60000, outDir });
    assert.equal(cues.length, 1);
  });

  it('引擎非零退出时报 ASR_SPAWN，并带上 stderr 尾部', async () => {
    const dir = await tempDir('slice-fail');
    const bin = join(dir, 'bad');
    await writeFile(bin, '#!/bin/sh\necho "ggml_backend_load: no such file" >&2\nexit 3\n');
    await chmod(bin, 0o755);
    await assert.rejects(
      () => recognizeSlice({ bin, model: 'm', wav: 'w', startMs: 0, durationMs: 1000, outDir: join(dir, 'o') }),
      (error) => error instanceof AsrError && error.code === 'ASR_SPAWN' && /no such file/.test(error.message),
    );
  });
});

describe('toWav', () => {
  it('没有 ffmpeg 时给 501 ASR_NO_FFMPEG，而不是去 spawn 一个空命令', async () => {
    const dir = await tempDir('no-ffmpeg');
    await assert.rejects(
      () => toWav({ ffmpeg: '', url: 'http://example.org/a.mp3', outPath: join(dir, 'a.wav') }),
      (error) => error instanceof AsrError && error.status === 501 && error.code === 'ASR_NO_FFMPEG',
    );
  });
});

/**
 * 假 ffmpeg：只做两件事 —— 把参数原样存一份（供断言「有没有把 -http_proxy 传给它、
 * 传在哪个位置」），以及造一个 40 KB 的「解码结果」（`toWav` 要求 > 1000 字节）。
 *
 * ★ 为什么不用真 ffmpeg：真二进制要读真网络。这一层要钉住的是**参数形状**，而参数
 *   形状与「这个网站通不通」无关 —— 用真二进制只会把测试绑到当时的网络状态上。
 */
async function fakeFfmpeg(dir, { stderr = '', code = 0 } = {}) {
  const bin = join(dir, 'ffmpeg');
  const argsFile = join(dir, 'args.txt');
  await writeFile(bin, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > '${argsFile}'`,
    ...(stderr === '' ? [] : [`printf '%s\\n' '${stderr}' >&2`]),
    'last=""',
    'for a in "$@"; do last="$a"; done',
    'head -c 40000 /dev/zero > "$last"',
    `exit ${code}`,
    '',
  ].join('\n'));
  await chmod(bin, 0o755);
  return { bin, argsFile };
}

describe('resolveFfmpegProxy', () => {
  it('设置里手填的优先于环境变量', () => {
    assert.equal(resolveFfmpegProxy({
      configured: 'http://127.0.0.1:10806',
      env: { https_proxy: 'http://127.0.0.1:7890' },
    }), 'http://127.0.0.1:10806');
  });

  it('★ 大写 HTTP_PROXY 也认：这一次是我们显式翻成命令行参数的', () => {
    // 反向对照：ffmpeg **自己不读**大写变量（实测报错与不设代理逐字相同）。
    // 所以这条测的不是 ffmpeg 的行为，而是「我们替它翻了」。
    assert.equal(resolveFfmpegProxy({ env: { HTTP_PROXY: 'http://127.0.0.1:3' } }), 'http://127.0.0.1:3');
  });

  it('小写优先于大写（与 ffmpeg 自己的优先级一致）', () => {
    assert.equal(resolveFfmpegProxy({
      env: { HTTP_PROXY: 'http://127.0.0.1:1', http_proxy: 'http://127.0.0.1:2' },
    }), 'http://127.0.0.1:2');
  });

  it('socks5 / https 代理一律返回空（-http_proxy 只认 HTTP CONNECT）', () => {
    assert.equal(resolveFfmpegProxy({ env: { all_proxy: 'socks5://127.0.0.1:1080' } }), '');
    assert.equal(resolveFfmpegProxy({ configured: 'socks5://127.0.0.1:1080', env: {} }), '');
    // ★ env 必须显式给空：默认值是 `process.env`，测试机自己的代理会把这条判据盖掉。
    assert.equal(resolveFfmpegProxy({ configured: 'https://127.0.0.1:8443', env: {} }), '');
  });

  it('什么都没有时返回空串（= 直连，不能凭空造一个代理）', () => {
    assert.equal(resolveFfmpegProxy({ env: {} }), '');
    assert.equal(resolveFfmpegProxy({ configured: '   ', env: {} }), '');
  });
});

describe('toWav：音频走代理', () => {
  it('给了代理就传 -http_proxy，且排在 -i 之前', async () => {
    const dir = await tempDir('ffmpeg-proxy');
    const { bin, argsFile } = await fakeFfmpeg(dir);
    const seconds = await toWav({
      ffmpeg: bin,
      url: 'https://media.example.org/a.mp3',
      outPath: join(dir, 'a.wav'),
      proxy: 'http://127.0.0.1:10806',
    });
    const args = (await readFile(argsFile, 'utf8')).trim().split('\n');
    assert.equal(args[args.indexOf('-http_proxy') + 1], 'http://127.0.0.1:10806');
    /**
     * ★ 位置也要钉住：写在 `-i` 之后 ffmpeg 会把它当输出选项**静默忽略**，
     *   症状是「填了代理还是超时」，而且没有任何报错指向参数顺序。
     */
    assert.ok(args.indexOf('-http_proxy') < args.indexOf('-i'), args.join(' '));
    assert.equal(seconds, 1);
  });

  it('没给代理时一个多余参数都不加', async () => {
    const dir = await tempDir('ffmpeg-noproxy');
    const { bin, argsFile } = await fakeFfmpeg(dir);
    await toWav({ ffmpeg: bin, url: 'https://media.example.org/a.mp3', outPath: join(dir, 'a.wav') });
    const args = (await readFile(argsFile, 'utf8')).trim().split('\n');
    assert.equal(args.includes('-http_proxy'), false, args.join(' '));
    assert.equal(args[args.indexOf('-i') + 1], 'https://media.example.org/a.mp3');
  });

  it('连不上时说「音频没取回来」并点名与模型无关，而不是丢一串 tcp 日志', async () => {
    const dir = await tempDir('ffmpeg-net');
    const { bin } = await fakeFfmpeg(dir, {
      stderr: '[tcp @ 0x1] Connection to tcp://media.example.org:443 failed: Operation timed out',
      code: 1,
    });
    await assert.rejects(
      () => toWav({ ffmpeg: bin, url: 'https://media.example.org/a.mp3', outPath: join(dir, 'a.wav') }),
      (error) => error.code === 'ASR_AUDIO_UNREACHABLE'
        && /media\.example\.org/.test(error.message)
        && /与识别模型无关/.test(error.message)
        && /当前直连/.test(error.message),
    );
  });
});

describe('cropProcessLog', () => {
  it('超长时头尾都留，且不把开头那个词切掉', () => {
    const line = `Connection to tcp://media.blubrry.com:443 failed: Operation timed out ${'x'.repeat(400)}`;
    const text = cropProcessLog(line, 300);
    // 0.93.5 之前的写法是 slice(-300)，于是界面上的开头是「onnection」。
    assert.ok(text.startsWith('Connection to tcp://media.blubrry.com'), text.slice(0, 60));
    assert.ok(text.length <= 300, String(text.length));
    assert.ok(text.includes('…'), '要标出中间被省略');
  });

  it('短消息原样返回（不画蛇添足加省略号）', () => {
    assert.equal(cropProcessLog('boom'), 'boom');
  });
});

describe('explainAudioFetchFailure', () => {
  it('★ 解码失败 / 磁盘满不许被改写成网络问题', () => {
    const decode = new AsrError('ffmpeg 退出码 1：Invalid data found when processing input', 500, 'ASR_SPAWN');
    assert.equal(explainAudioFetchFailure(decode, { url: 'https://a/b.mp3' }), decode);
    const disk = new AsrError('ffmpeg 退出码 1：No space left on device', 500, 'ASR_SPAWN');
    assert.equal(explainAudioFetchFailure(disk, { url: 'https://a/b.mp3' }), disk);
  });

  it('非 ASR_SPAWN 的错误原样透传', () => {
    const other = new AsrError('音频解码后是空的', 422, 'ASR_EMPTY_AUDIO');
    assert.equal(explainAudioFetchFailure(other, { url: 'https://a/b.mp3' }), other);
  });
});

/**
 * 断点续传：这是「下了十分钟又归零」的唯一防线。
 *
 * ★ 两个方向都要测：服务端**认** Range（续上）与**不认** Range（退回全量重写）。
 *   只测前者的话，「服务端忽略 Range 但代码仍以追加模式打开」会把文件写成
 *   「前半段 + 后半段 + 完整内容」—— 长度多出一截，模型加载时报的是
 *   「magic 不对」，用户看到的是「识别引擎崩溃」。
 */
describe('fetchToFile 断点续传', () => {
  const body = Buffer.from('0123456789abcdefghij'); // 20 字节

  async function serve({ honorRange }) {
    const ranges = [];
    /** 分两次写、中间隔 30ms：合成一个 chunk 的话进度只有一个采样点，看不出从哪起算。 */
    const writeTwo = (response, rest) => {
      const half = Math.ceil(rest.length / 2);
      response.write(rest.subarray(0, half));
      setTimeout(() => response.end(rest.subarray(half)), 30);
    };
    const server = http.createServer((request, response) => {
      const range = request.headers.range ?? '';
      ranges.push(range);
      const match = /^bytes=(\d+)-$/.exec(range);
      if (honorRange && match) {
        const from = Number(match[1]);
        const rest = body.subarray(from);
        response.writeHead(206, {
          'content-length': String(rest.length),
          'content-range': `bytes ${from}-${body.length - 1}/${body.length}`,
        });
        writeTwo(response, rest);
        return;
      }
      response.writeHead(200, { 'content-length': String(body.length) });
      writeTwo(response, body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return { url: `http://127.0.0.1:${port}/f.bin`, ranges, close: () => new Promise((r) => server.close(r)) };
  }

  it('服务端认 Range：从半截处续上，最终文件完整', async () => {
    const { url, ranges, close } = await serve({ honorRange: true });
    const dir = await tempDir('resume');
    const target = join(dir, 'model.bin');
    await writeFile(`${target}.part`, body.subarray(0, 8));
    const progress = [];
    try {
      const written = await fetchToFile(url, target, { onProgress: (ratio) => progress.push(ratio) });
      assert.equal(written, body.length);
      assert.equal((await readFile(target)).toString(), body.toString());
      assert.deepEqual(ranges, ['bytes=8-']);
      // ★ 反向对照：进度若从 8/20 重算，第一个采样点会落在 0.4 以下 —— 用户看到的
      //   是「续传」但进度从头开始跳。
      assert.ok(progress[0] > 0.4 && progress[0] < 1, `首个进度 ${progress[0]}`);
      assert.equal(progress.at(-1), 1);
    } finally {
      await close();
    }
  });

  it('服务端不认 Range（回 200 全量）：从零重写，不追加成两倍长', async () => {
    const { url, close } = await serve({ honorRange: false });
    const dir = await tempDir('resume-no-range');
    const target = join(dir, 'model.bin');
    await writeFile(`${target}.part`, body.subarray(0, 8));
    const progress = [];
    try {
      await fetchToFile(url, target, { onProgress: (ratio) => progress.push(ratio) });
      assert.equal((await readFile(target)).toString(), body.toString());
      // ★ 反向对照：仍是追加模式的话这里会是 28 字节。
      assert.equal((await stat(target)).size, body.length);
      // ★ 反向对照：`have` 没归零的话首个采样点会从 0.4 起跳（(8+10)/20 = 0.9）。
      assert.ok(progress[0] <= 0.6, `首个进度 ${progress[0]}`);
    } finally {
      await close();
    }
  });

  it('HTTP 错误码抛 ASR_DOWNLOAD，不留下目标文件', async () => {
    const server = http.createServer((request, response) => { response.writeHead(404); response.end(); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const dir = await tempDir('download-404');
    const target = join(dir, 'm.bin');
    try {
      await assert.rejects(
        () => fetchToFile(`http://127.0.0.1:${port}/m.bin`, target),
        (error) => error instanceof AsrError && error.code === 'ASR_DOWNLOAD',
      );
      await assert.rejects(() => stat(target), /ENOENT/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('modelPathOf / ensureModel', () => {
  it('已有可用路径时直接指过去，不再联网下载', async () => {
    const dir = await tempDir('model');
    const modelsDir = join(dir, 'asr', 'models');
    await mkdir(modelsDir, { recursive: true });
    const path = join(modelsDir, ASR_MODELS[1].file);
    await writeFile(path, Buffer.alloc(2 * 1024 * 1024));
    const probe = await probeAsr({ dataDir: dir });
    assert.equal(modelPathOf(probe, 'small'), path);
    // 要一个不在本机的型号时报空串（调用方据此提示「先下模型」），不是随便给一个。
    assert.equal(modelPathOf(probe, 'turbo'), '');
    // 传空串时落到默认型号。
    assert.equal(modelPathOf(probe, ''), path);
    // ensureModel 走「已存在」分支：不下载、不报错。
    assert.equal(await ensureModel({ dataDir: dir, modelId: 'small' }), path);
  });
});

/**
 * 宿主那段「识别一集」的字段口径。
 *
 * ★ 为什么要在测试里读源码：提示词里少一个节目名**不会报错**，`buildPrompt` 会
 *   安静地少一段，Whisper 的专名纠正随之失效 —— 表现是「人名地名一直错」，
 *   而错误现场离这一行有十万八千里。条目上真实的字段是 `channelName`
 *   （`refresh` 时由订阅源标题灌进去），不是 `showName`。
 */
describe('与宿主字段口径一致', () => {
  it('提示词的节目名取自 entry.channelName', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = await readFile(join(here, '..', 'src', 'host', 'service.js'), 'utf8');
    assert.ok(source.includes('entry.channelName'), '提示词没取 channelName');
    assert.equal(source.includes('entry.showName'), false, 'entry 上没有 showName 这个字段');
  });
});


/**
 * 模型 → 引擎（0.93.1）。
 *
 * ★ 为什么这条要单测：面板改成「一个下拉装全部模型」之后，`qwen` 与四个
 *   CrispASR 模型是并列选项，但它们跑在两条完全不同的管线上（Ollama HTTP 与
 *   CrispASR 子进程）。`prepareAsr` 与 `startTranscription` 各自写一套判定的话，
 *   「准备时下了 CrispASR 的模型、识别时去调 Ollama」这种错配只在真机运行时暴露。
 * ★ 反向对照：把 `qwen` 那条判断删掉，第一条必红；把空串也当成 whisper，第二条必红
 *   —— 后者会静默改掉「装好 Ollama 就走 Qwen」的既有默认。
 */
describe('engineOfModel', () => {
  it('qwen 走 Ollama，四个 CrispASR 模型都走 whisper', () => {
    assert.equal(engineOfModel('qwen'), 'qwen');
    for (const item of ASR_MODELS) {
      assert.equal(engineOfModel(item.id), 'whisper', item.id);
    }
    assert.ok(ASR_MODELS.some((item) => item.id === 'cohere-nano'), 'cohere-nano 不在模型表里');
  });

  it('★ 空串不猜：原样返回调用方的兜底（否则会改掉自动判定的默认引擎）', () => {
    assert.equal(engineOfModel(''), '');
    assert.equal(engineOfModel(null), '');
    assert.equal(engineOfModel('', 'qwen'), 'qwen');
    assert.equal(engineOfModel(undefined, 'cloud'), 'cloud');
  });

  it('★ 认不出的 id 不落到 whisper：退回兜底，别把陌生 id 当成本机模型', () => {
    assert.equal(engineOfModel('nope', 'qwen'), 'qwen');
    assert.equal(engineOfModel('ggml-unknown.bin', 'cloud'), 'cloud');
  });
});
