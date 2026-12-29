/**
 * 本地 NeuTTS Mini 1 的探测与合成（宿主半区，0.94.0）。
 *
 * ★ 为什么是「探测 + 常驻子进程」而不是把模型塞进插件：
 *   NeuTTS Mini 1 只提供 Python 包 / C 共享库 / Swift / Android，没有 Node binding；
 *   模型权重 80 MB 且在 gated Hugging Face 仓库（需用户自己接受条款并登录）。
 *   所以插件只做「调用本机已装好的 neutts」，不打包权重、不新增运行时依赖。
 *
 * ★ 为什么常驻一个 Python 进程而不是每次 `python -c`：
 *   模型加载一次要几秒，逐块朗读一章十几块，每次重载会慢到没法用。常驻进程通过
 *   stdin/stdout 逐行 JSON 通信，模型只加载一次，且不涉及 shell 拼接（无注入面）。
 *
 * ★ 隐私：子进程强制 `NEUTTS_TELEMETRY=0` 且 `telemetry=False`，关掉官方匿名计数；
 *   文本和音频只在本机临时目录与插件缓存里流转，不触网。
 */

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEUTTS_VOICES, NEUTTS_VOICE_DEFAULT } from '../speech.js';
import { findExecutable, runCapture } from './asr.js';
import { concatMp3 } from '../speech-export.js';

/** 单块送进模型的字数上限：官方上限约 30 秒音频，中文 120 字留足余量。 */
export const NEUTTS_SUBCHUNK_MAX = 120;

/** 合成超时（秒）。CPU 上 120 字通常 1–3 秒，60 秒是「明显卡死」的界线。 */
const SYNTH_TIMEOUT_MS = 60_000;

/** 桥接进程首次加载模型的超时。 */
const BOOT_TIMEOUT_MS = 90_000;

/** 探测 Python 包是否可用。 */
const PROBE_PY = 'import neutts, soundfile; from neutts import NeuTTSMini';

/** PATH 之外再查这些常见位置：pip 常把包装到某个特定版本，而桌面端 PATH 里的 python3 未必是它。 */
const PYTHON_CANDIDATES = [
  'python3', 'python',
  '/opt/homebrew/opt/python@3.11/bin/python3.11',
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
  '/usr/bin/python3',
  '/Library/Frameworks/Python.framework/Versions/3.11/bin/python3.11',
  '/Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12',
];

/**
 * 找真正装了 neutts 的 Python 解释器。
 * ★ 不能只取 PATH 里的第一个 python3：本机实测 pip 装到了 Homebrew 3.11，
 *   而 PATH 前面的 python3 是 3.13 / 系统 3.9，于是「终端装好了、插件却说没装」。
 */
export async function findNeuttsPython({ python = '', probeImpl = runCapture, findExecImpl = findExecutable } = {}) {
  if (python !== '') {
    try { await probeImpl(python, ['-c', PROBE_PY], { timeoutMs: 6_000 }); return python; }
    catch { return ''; }
  }
  const seen = new Set();
  for (const name of PYTHON_CANDIDATES) {
    const candidate = await findExecImpl([name]);
    if (candidate === '' || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      await probeImpl(candidate, ['-c', PROBE_PY], { timeoutMs: 6_000 });
      return candidate;
    } catch { /* 这个解释器没装 neutts，换下一个 */ }
  }
  return '';
}

/** 常驻桥接脚本。以本地目录或 HF repo 启动，加载一次模型后按行处理请求。 */
const BRIDGE_PY = [
  'import json, os, sys',
  'os.environ["NEUTTS_TELEMETRY"] = "0"',
  'os.environ["HF_HUB_OFFLINE"] = "1"',
  'from neutts import NeuTTSMini',
  'import soundfile as sf',
  'model_dir = sys.argv[1] if len(sys.argv) > 1 else "neuphonic/neutts-mini-1"',
  'tts = NeuTTSMini(backbone_repo=model_dir, language="zh", neural_engine="off", telemetry=False)',
  'print(json.dumps({"ready": True}), flush=True)',
  'for line in sys.stdin:',
  '    line = line.strip()',
  '    if not line:',
  '        continue',
  '    try:',
  '        req = json.loads(line)',
  '        wav = tts.infer(req["text"], speaker=req.get("voice"), language="zh")',
  '        sf.write(req["out"], wav, tts.sample_rate, subtype="PCM_16")',
  '        print(json.dumps({"ok": True}), flush=True)',
  '    except Exception as exc:',
  '        print(json.dumps({"ok": False, "error": str(exc)[:500]}), flush=True)',
].join('\n');

export class NeuttsError extends Error {
  constructor(message, code = 'NEUTTS_FAILED', status = 502) {
    super(message);
    this.name = 'NeuttsError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 按句切成 ≤ `maxChars` 的子块。
 * ★ 宿主侧切而不是让客户端改分块大小：客户端仍按云端 300 字请求 `/synth`，
 *   宿主内部再细分并拼回一个 MP3 —— 播放、缓存、导出 MP3 三条路都不必改。
 */
export function splitForNeutts(text, maxChars = NEUTTS_SUBCHUNK_MAX) {
  const source = String(text ?? '').trim();
  if (source === '') return [];
  const limit = Math.max(40, Math.floor(Number(maxChars) || NEUTTS_SUBCHUNK_MAX));
  const sentences = source.split(/(?<=[。！？!?；;\n])/);
  const out = [];
  let buf = '';
  const push = () => {
    if (buf.trim() !== '') out.push(buf.trim());
    buf = '';
  };
  for (const sentence of sentences) {
    let rest = sentence;
    // 单句本身就超长（无标点的大量文字）：先按句号凑满，再硬切
    while (rest.length > limit) {
      if (buf.length + rest.length <= limit) break;
      const room = limit - buf.length;
      if (room >= 20) {
        buf += rest.slice(0, room);
        rest = rest.slice(room);
        push();
      } else {
        push();
      }
    }
    if (buf.length + rest.length > limit) push();
    buf += rest;
  }
  push();
  return out;
}

/** 在 HF 缓存里找模型文件；找不到返回 null，绝不触发下载。 */
async function findCachedModelDir(env, home) {
  const hfRoot = env.HF_HOME || join(home, '.cache', 'huggingface');
  // ★ 也认用户自己挑的短路径：HF 自动下载的 snapshots/<hash> 太深，手动放不方便
  const custom = join(hfRoot, 'NeuTTS');
  if (await hasModelFiles(custom)) return custom;
  const snapshots = join(hfRoot, 'hub', 'models--neuphonic--neutts-mini-1', 'snapshots');
  let entries;
  try { entries = await readdir(snapshots); } catch { return null; }
  for (const name of entries) {
    const dir = join(snapshots, name);
    if (await hasModelFiles(dir)) return dir;
  }
  return null;
}

async function hasModelFiles(dir) {
  for (const name of ['neutts-backbone-q8_0.gguf', 'neutts-decoder-q8_0.gguf']) {
    try {
      const info = await stat(join(dir, name));
      if (!info.isFile() || info.size === 0) return false;
    } catch { return false; }
  }
  return true;
}

/**
 * 探测「能不能用本地 NeuTTS」。GET /config 会调它，因此只做轻量检查，不下载模型。
 *
 * @returns {Promise<{ ready: boolean, reason: string, hint: string,
 *   python: string, ffmpeg: string, modelDir: string, voices: typeof NEUTTS_VOICES }>}
 */
export async function probeNeutts({
  env = process.env,
  home = env.HOME || tmpdir(),
  python = '',
  ffmpeg = '',
  modelDir = '',
  findPythonImpl = findNeuttsPython,
} = {}) {
  const py = await findPythonImpl({ python });
  const ff = ffmpeg || await findExecutable(['ffmpeg']);
  const base = {
    python: py, ffmpeg: ff, modelDir: '', voices: NEUTTS_VOICES,
  };

  if (py === '') {
    return { ...base, ready: false, reason: '还没装 neutts Python 包',
      hint: '在终端运行：pip install neutts（需要 Python 3.10+）' };
  }
  const explicit = String(modelDir || env.NEUTTS_MODEL_DIR || '').trim();
  const dir = explicit !== '' ? explicit : await findCachedModelDir(env, home);
  if (dir === null || !(await hasModelFiles(dir))) {
    return { ...base, ready: false, reason: '模型文件还没下载',
      hint: '在浏览器打开 huggingface.co/neuphonic/neutts-mini-1，下载 neutts-backbone-q8_0.gguf 和 neutts-decoder-q8_0.gguf，'
        + '放进 ~/.cache/huggingface/NeuTTS/，再点「重新检测」' };
  }
  if (ff === '') {
    return { ...base, ready: false, modelDir: dir, reason: '模型就绪，但没找到 ffmpeg',
      hint: '插件要用 ffmpeg 把模型输出的 WAV 转成 MP3。macOS 可运行：brew install ffmpeg' };
  }
  return { ...base, ready: true, modelDir: dir, reason: '', hint: '' };
}

/**
 * 建一个本地 NeuTTS 合成器。常驻进程按需懒启动，崩溃后自动重启一次。
 */
export function createNeuttsSynth({
  python = '', ffmpeg = '', modelDir = '', env = process.env,
  spawnImpl = spawn, findPythonImpl = findNeuttsPython,
} = {}) {
  let bridge = null;
  let boot = null;
  /** 桥接进程是单槽 stdin/stdout 协议，并发请求必须排队，否则两条响应会串味。 */
  let queue = Promise.resolve();
  let resolvedDir = String(modelDir || env.NEUTTS_MODEL_DIR || '').trim();

  function killBridge(state = bridge) {
    if (state?.child?.exitCode === null && !state.child.killed) {
      try { state.child.kill('SIGTERM'); } catch { /* 已退出 */ }
    }
    if (bridge === state) bridge = null;
    boot = null;
  }

  /** 启动 Python 桥接进程，等待首行 `{"ready": true}`。 */
  async function ensureBridge() {
    if (bridge !== null) return bridge;
    if (boot !== null) return boot;
    const py = await findPythonImpl({ python });
    const ff = ffmpeg || await findExecutable(['ffmpeg']);
    if (py === '') throw new NeuttsError('本机没找到装了 neutts 的 Python 3，无法使用本地 NeuTTS', 'NEUTTS_NO_PYTHON', 501);
    if (ff === '') throw new NeuttsError('本机没找到 ffmpeg，无法把 WAV 转成 MP3', 'NEUTTS_NO_FFMPEG', 501);
    // ★ 合成器必须自己解析模型目录，不能指望调用方传：service.js 创建它时没传 modelDir，
    //   于是它会拿着 HF repo 名让 neutts 联网下载，被代理挡住后就是「加载超时 90 秒」。
    //   探测与合成共用 findCachedModelDir，保证「设置页说已就绪」=「桥接真能加载」。
    if (resolvedDir === '') {
      resolvedDir = await findCachedModelDir(env, env.HOME || tmpdir()) || 'neuphonic/neutts-mini-1';
    }

    boot = new Promise((resolve, reject) => {
      const child = spawnImpl(py, ['-u', '-c', BRIDGE_PY, resolvedDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env, NEUTTS_TELEMETRY: '0', DO_NOT_TRACK: '1', HF_HUB_OFFLINE: '1' },
      });
      const state = { child, pending: null, stderr: '' };
      let settled = false;
      let buffer = '';
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          killBridge(state);
          reject(new NeuttsError('本地 NeuTTS 模型加载超时（90 秒）', 'NEUTTS_BOOT_TIMEOUT', 504));
        }
      }, BOOT_TIMEOUT_MS);

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        state.stderr = (state.stderr + chunk).slice(-400);
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at).trim();
          buffer = buffer.slice(at + 1);
          if (line === '') continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (!settled && msg.ready === true) {
            settled = true;
            clearTimeout(timer);
            bridge = state;
            boot = null;
            resolve(state);
          } else if (state.pending !== null) {
            const pending = state.pending;
            state.pending = null;
            pending(msg);
          }
        }
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        state.pending?.(null);
        state.pending = null;
        if (bridge === state) bridge = null;
        boot = null;
        reject(new NeuttsError(`启动本地 NeuTTS 失败：${error?.message ?? error}`, 'NEUTTS_SPAWN', 502));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (state.pending !== null) {
          const pending = state.pending;
          state.pending = null;
          pending({
            ok: false, crash: true,
            error: `桥接进程退出（${code}）${state.stderr ? `：${state.stderr.trim()}` : ''}`,
          });
        }
        if (bridge === state) bridge = null;
        boot = null;
        if (!settled) {
          settled = true;
          reject(new NeuttsError(
            `本地 NeuTTS 启动失败（退出码 ${code}）${state.stderr ? `：${state.stderr.trim()}` : ''}`,
            'NEUTTS_BOOT_FAILED', 502,
          ));
        }
      });
    });
    return boot;
  }

  /** 向桥接进程送一句话，拿回 WAV 文件路径。 */
  async function askBridge({ text, voice, out }) {
    const state = await ensureBridge();
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (state.pending !== null) {
          state.pending = null;
          killBridge();
          reject(new NeuttsError('本地 NeuTTS 合成超时（60 秒）', 'NEUTTS_TIMEOUT', 504));
        }
      }, SYNTH_TIMEOUT_MS);
      state.pending = (msg) => {
        clearTimeout(timer);
        if (msg === null || msg === undefined) {
          reject(new NeuttsError('本地 NeuTTS 进程意外退出', 'NEUTTS_CRASH', 502));
        } else resolve(msg);
      };
      try {
        state.child.stdin.write(`${JSON.stringify({ text, voice, out })}\n`);
      } catch (error) {
        clearTimeout(timer);
        state.pending = null;
        reject(new NeuttsError(`写本地 NeuTTS 失败：${error?.message ?? error}`, 'NEUTTS_SPAWN', 502));
      }
    });
    if (response.ok !== true) {
      throw new NeuttsError(
        `本地 NeuTTS 合成失败：${String(response.error ?? '未知原因').slice(0, 300)}`,
        response.crash === true ? 'NEUTTS_CRASH' : 'NEUTTS_FAILED', 502,
      );
    }
    return state;
  }

  /** 用 ffmpeg 把 24 kHz WAV 转成 MP3，并应用语速（atempo 支持 0.5–2.0）。 */
  async function wavToMp3({ wavPath, mp3Path, speed }) {
    const ff = ffmpeg || await findExecutable(['ffmpeg']);
    const args = ['-nostdin', '-loglevel', 'error', '-i', wavPath];
    if (Math.abs(speed - 1) > 0.01) {
      const tempo = Math.min(2, Math.max(0.5, speed));
      args.push('-af', `atempo=${tempo}`);
    }
    args.push('-vn', '-ac', '1', '-ar', '24000', '-c:a', 'libmp3lame', '-b:a', '96k', '-y', mp3Path);
    try {
      await runCapture(ff, args, { timeoutMs: 60_000 });
    } catch (error) {
      throw new NeuttsError(`音频转码失败：${error?.message ?? error}`, 'NEUTTS_TRANSCODE', 502);
    }
    const bytes = await readFile(mp3Path);
    if (bytes.length === 0) throw new NeuttsError('本地 NeuTTS 返回了空音频', 'NEUTTS_EMPTY', 502);
    return bytes;
  }

  /** 合成一段文本（内部按 120 字切块，逐块合成后无损拼回 MP3）。 */
  async function synthesize({ text, voice = NEUTTS_VOICE_DEFAULT, speed = 1 }) {
    const source = String(text ?? '').trim();
    if (source === '') throw new NeuttsError('这段没有可朗读的文本', 'EMPTY_TEXT', 400);
    const parts = splitForNeutts(source);
    const dir = await mkdtemp(join(tmpdir(), `npr-neutts-${process.pid}-`));
    try {
      const mp3Parts = [];
      for (let i = 0; i < parts.length; i += 1) {
        const wavPath = join(dir, `part-${i}.wav`);
        const mp3Path = join(dir, `part-${i}.mp3`);
        try {
          await askBridge({ text: parts[i], voice, out: wavPath });
        } catch (error) {
          // 进程崩溃导致的失败：重启一次再试这一块，避免用户点一次就报错
          if (error.code === 'NEUTTS_CRASH' || error.code === 'NEUTTS_BOOT_FAILED') {
            killBridge();
            await askBridge({ text: parts[i], voice, out: wavPath });
          } else {
            throw error;
          }
        }
        mp3Parts.push(await wavToMp3({ wavPath, mp3Path, speed }));
      }
      return { bytes: Buffer.from(concatMp3(mp3Parts)), mime: 'audio/mpeg' };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    synthesize: (request) => {
      const job = queue.then(() => synthesize(request));
      queue = job.catch(() => {});
      return job;
    },
    dispose: () => killBridge(),
  };
}
