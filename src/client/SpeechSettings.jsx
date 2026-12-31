import { useEffect, useMemo, useState } from 'react';
import { Icon } from './icons.jsx';
import {
  MIMO_STYLE_PROMPT_MAX, MIMO_VOICES, MIMO_VOICE_DEFAULT, SILICON_VOICES, SPEECH_API_PREFIX,
  SILICON_PRICE_PER_KB, SILICON_VOICE_DEFAULT,
  isHostSpeechEngine, parseSpeechVoice,
} from '../speech.js';
import { fetchCloudAudio } from './speech-engine.js';
import { PRONUNCIATION_KEY, PRONUNCIATION_RULES, isPronunciationEnabled } from '../speech-pronunciation.js';
import {
  SPEECH_VOICE_KEY, SPEECH_RATE_KEY, SPEECH_RATES,
  activeSpeechVoiceValue, adoptCloudVoiceIfLocal, speechVoiceGroups, writeSpeechPrefs,
} from './article-speech.js';
import { readAutoNext, writeAutoNext } from './ebook-speech.js';

/** 试听用的那句话。两个试听按钮共用一份，免得「测 Key」和「试音色」念的不一样。 */
const PREVIEW_SENTENCE = '试听一下，2026 年的秋天，AI 让阅读变快了吗？';

/**
 * 本地 NeuTTS 的部署步骤（2026-12-31 用户反馈：「缺少本地 NeuTTS 部署添加的说明」）。
 *
 * ★ 原来这段只在 `!neuttsReady` 时渲染、而且还折叠在 `<details>` 里：
 *   机器上已经装好的人永远看不到它，刚来的人也只有点开那一行小字才知道。
 *   现在它挂在「本地 → 本地 NeuTTS」卡片里**始终可见**，装好没装好都能照着重装/迁移。
 */
const NEUTTS_STEPS = [
  <>终端运行 <code>pip install neutts</code>（已装过可跳过）。</>,
  <>浏览器打开 <code>huggingface.co/neuphonic/neutts-mini-1</code>，点同意条款，只下载 <code>neutts-backbone-q8_0.gguf</code>（54&nbsp;MB）和 <code>neutts-decoder-q8_0.gguf</code>（25&nbsp;MB）。</>,
  <>把这两个文件放进 <code>~/.cache/huggingface/NeuTTS/</code>（文件夹不存在就新建）。</>,
  <>回到这里点「重新检测」，再到上方「朗读偏好 → 声音」里选本地 NeuTTS。</>,
];

/**
 * 「朗读」设置卡（0.55.0）。
 *
 * 这一屏只做一件事：**把云端朗读的 API Key 交给宿主**。
 *
 * ★ 为什么单独一个文件、而不是塞进 `SettingsPage.jsx`（已经 420 行）：这张卡有自己的
 *   三态（没读到 / 没配 / 已配）和自己的写入路由，塞进去会让那个文件的「保存设置」
 *   语义变得含糊 —— 那张卡的东西是**即时写盘**的，不跟着底部那个「保存设置」按钮走。
 * ★ 为什么界面上只显示掩码：`GET /speech/config` 只回 `maskApiKey()` 之后的形态。
 *   完整 Key 不出宿主进程 —— 这条边界写在 `service.js` 的 `publicSettings` 里。
 * ★ 为什么要给一个「试听」按钮：用户刚粘完 Key，最想知道的是「它到底能不能出声」。
 *   不给的话他得切回阅读页、打开面板、点试听 —— 而如果失败，他会以为 Key 没问题、
 *   是朗读功能坏了。
 */
export function SpeechSettings({ notify }) {
  /** `null` = 还在读；`{...}` = 读到了。 */
  const [config, setConfig] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  /** 小米 MiMo 的草稿与提示单独一份：两家 Key 互不覆盖，报错也各说各的。 */
  const [mimoDraft, setMimoDraft] = useState('');
  const [mimoMessage, setMimoMessage] = useState('');
  /** MiMo 的自定义风格指令草稿（2026-12-30）。空 = 用宿主给的默认旁白指令。 */
  const [mimoStyleDraft, setMimoStyleDraft] = useState('');
  /** 发音修正开关存在浏览器本地，不进宿主配置：它只影响送合成的那串文本。 */
  const [pronEnabled, setPronEnabled] = useState(() => isPronunciationEnabled(globalThis.localStorage));
  /** 电子书听完一节自动翻页并连播，默认开。 */
  const [autoNext, setAutoNext] = useState(() => readAutoNext(globalThis.localStorage));

  /**
   * 朗读偏好（声音 / 语速）。0.76.1 从阅读页的 ⋯ 菜单搬上来一份。
   *
   * ★ 存的是**同一个 localStorage 键**，与阅读页、电子书页共用：这里是「偏好中心」，
   *   那两处是「就地快切」。两套各存一个键是最容易被忽略的串味 —— 用户在设置里
   *   选了云端音色，回阅读页还在用本机，而两边界面都看不出异常。
   * ★ 本机语音列表是异步填的（Chromium 首次 `getVoices()` 常返回空），所以要订阅
   *   `voiceschanged`；只读一次的话，先打开设置页的人会看到空下拉。
   */
  const [voices, setVoices] = useState(() => globalThis.speechSynthesis?.getVoices?.() ?? []);
  const [speechVoice, setSpeechVoice] = useState(
    () => globalThis.localStorage?.getItem?.(SPEECH_VOICE_KEY) ?? '',
  );
  const [speechRate, setSpeechRate] = useState(() => {
    const saved = Number(globalThis.localStorage?.getItem?.(SPEECH_RATE_KEY));
    return SPEECH_RATES.some((item) => item.rate === saved) ? saved : 1;
  });
  /** 偏好写入的反馈。与 Key 那条 message 分开：两者失败原因完全不同。 */
  const [prefNote, setPrefNote] = useState('');

  useEffect(() => {
    const synth = globalThis.speechSynthesis;
    if (!synth) return undefined;
    const sync = () => setVoices(synth.getVoices());
    sync();
    synth.addEventListener('voiceschanged', sync);
    return () => synth.removeEventListener('voiceschanged', sync);
  }, []);

  const voiceGroups = useMemo(
    () => speechVoiceGroups({ voices, cloud: config }),
    [voices, config],
  );
  /** 下拉里要显示的那一项（没选过时显示自动挑中的那个，而不是空）。 */
  const activeVoice = activeSpeechVoiceValue({ value: speechVoice, voices, cloud: config });

  /** 换声音：写盘 + 广播。写不进去（隐私模式）就如实说，下拉自动弹回旧项。 */
  const chooseVoice = (value) => {
    if (!writeSpeechPrefs(globalThis.localStorage, { voice: value })) {
      // 受控值不动 ⇒ 下拉立刻弹回原来那一项，和「没保存」是一致的
      setPrefNote('这个环境存不了设置（隐私模式 / 配额满），声音没改成。');
      return;
    }
    setSpeechVoice(value);
    setPrefNote('');
  };

  const chooseRate = (rate) => {
    if (!writeSpeechPrefs(globalThis.localStorage, { rate })) {
      setPrefNote('这个环境存不了设置（隐私模式 / 配额满），语速没改成。');
      return;
    }
    setSpeechRate(rate);
    setPrefNote('');
  };

  const load = async (refresh = false) => {
    try {
      const response = await fetch(
        `${SPEECH_API_PREFIX}/config${refresh ? '?refresh=1' : ''}`,
        { cache: 'no-store' },
      );
      const body = await response.json();
      setConfig(body?.ok === true ? body : { configured: false });
      // ★ 风格指令的已存值以宿主为准：草稿框只在首次读到时回填，
      //   不然用户正在输入时一次 `load()`（例如切窗口回来）就会把输入冲掉。
      if (body?.ok === true) setMimoStyleDraft((prev) => (prev === '' ? (body?.mimo?.stylePrompt ?? '') : prev));
    } catch (error) {
      setConfig({ configured: false, error: String(error?.message ?? error) });
    }
  };

  useEffect(() => { void load(); }, []);

  /**
   * 写入 / 清空 Key。
   *
   * ★ 成功后必须 `window.dispatchEvent(new Event('npr-settings-changed'))`：
   *   阅读页的朗读面板靠这个事件重新拉一次 `/config`。不派发的话，用户填完 Key
   *   回到阅读页，下拉里仍然没有云端音色 —— 他会认为「没保存成功」。
   */
  const write = async (value) => {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(`${SPEECH_API_PREFIX}/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: value }),
      });
      const body = await response.json();
      if (!response.ok || body?.ok !== true) throw new Error(body?.error ?? `保存失败（HTTP ${response.status}）`);
      setConfig(body);
      setDraft('');
      const adopted = value === ''
        ? { changed: false, voice: '' }
        : adoptCloudVoiceIfLocal(globalThis.localStorage, 'siliconflow');
      if (adopted.changed) setSpeechVoice(adopted.voice);
      window.dispatchEvent(new Event('npr-settings-changed'));
      const adoptedLabel = SILICON_VOICES.find((item) => item.id === SILICON_VOICE_DEFAULT)?.label ?? '';
      setMessage(value === ''
        ? '已清空 API Key'
        : adopted.changed
          ? `已保存，并把朗读声音切到「云端 · ${adoptedLabel}」——文章和电子书都会用它（可在上方「声音」里更换）。`
          : '已保存。回阅读页打开朗读面板，声音下拉里会多出一组云端音色。');
    } catch (error) {
      setMessage(`保存失败：${error?.message ?? String(error)}`);
    } finally { setBusy(false); }
  };

  /**
   * 写入 / 清空小米 MiMo 的 Key（`POST /speech/config` 带 `engine: 'mimo'`）。
   * ★ 同样派发 `npr-settings-changed`：电子书「听本节」、导出和阅读页下拉都靠它重读 `/config`。
   */
  const writeMimo = async (value) => {
    setBusy(true);
    setMimoMessage('');
    try {
      const response = await fetch(`${SPEECH_API_PREFIX}/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: 'mimo', apiKey: value }),
      });
      const body = await response.json();
      if (!response.ok || body?.ok !== true) throw new Error(body?.error ?? `保存失败（HTTP ${response.status}）`);
      setConfig(body);
      setMimoDraft('');
      const adopted = value === ''
        ? { changed: false, voice: '' }
        : adoptCloudVoiceIfLocal(globalThis.localStorage, 'mimo');
      if (adopted.changed) setSpeechVoice(adopted.voice);
      window.dispatchEvent(new Event('npr-settings-changed'));
      const adoptedLabel = MIMO_VOICES.find((item) => item.id === MIMO_VOICE_DEFAULT)?.label ?? '';
      setMimoMessage(value === ''
        ? '已清空小米 MiMo 的 API Key'
        : adopted.changed
          ? `已保存，并把朗读声音切到「小米 MiMo · ${adoptedLabel}」——文章和电子书都会用它（可在上方「声音」里更换）。`
          : '已保存。声音下拉里会多出一组「小米 MiMo」音色。');
    } catch (error) {
      setMimoMessage(`保存失败：${error?.message ?? String(error)}`);
    } finally { setBusy(false); }
  };

  /**
   * 写入 / 清空 MiMo 的自定义风格指令（`POST /speech/config` 带 `engine: 'mimo', stylePrompt`）。
   *
   * ★ 成功后派发 `npr-settings-changed`：与写 Key 同理，让其他入口重读 `/config`。
   * ★ 空串 = 恢复默认旁白指令（不是「不传」）。
   */
  const writeMimoStyle = async (value) => {
    setBusy(true);
    setMimoMessage('');
    try {
      const response = await fetch(`${SPEECH_API_PREFIX}/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: 'mimo', stylePrompt: value }),
      });
      const body = await response.json();
      if (!response.ok || body?.ok !== true) throw new Error(body?.error ?? `保存失败（HTTP ${response.status}）`);
      setConfig(body);
      setMimoStyleDraft(body?.mimo?.stylePrompt ?? '');
      window.dispatchEvent(new Event('npr-settings-changed'));
      setMimoMessage((body?.mimo?.stylePrompt ?? '') === ''
        ? '已恢复默认风格指令。'
        : '已保存风格指令。下次合成（新段落或清空过的段落）起生效；已有缓存的段落仍播旧音频。');
    } catch (error) {
      setMimoMessage(`保存风格指令失败：${error?.message ?? String(error)}`);
    } finally { setBusy(false); }
  };

  /** 播放一段宿主合成的音频 Blob（MiMo 的倍速由 playbackRate 决定）。 */
  const playBlob = async (blob, rate = 1) => {
    const url = URL.createObjectURL(blob);
    try {
      const audio = new Audio(url);
      audio.playbackRate = rate;
      await audio.play();
    } finally {
      // ★ 延迟释放：立刻 revoke 会把还在播的那段掐掉
      setTimeout(() => { URL.revokeObjectURL(url); }, 30_000);
    }
  };

  /** 测 MiMo 的 Key：真发一次 MiMo 合成，出声即通。 */
  const previewMimo = async () => {
    setBusy(true);
    setMimoMessage('');
    try {
      const blob = await fetchCloudAudio(SPEECH_API_PREFIX, PREVIEW_SENTENCE, {
        voice: config?.mimo?.voiceDefault ?? MIMO_VOICE_DEFAULT,
        speed: 1,
        signal: undefined,
        engine: 'mimo',
      });
      await playBlob(blob, speechRate);
      const adopted = adoptCloudVoiceIfLocal(globalThis.localStorage, 'mimo');
      if (adopted.changed) setSpeechVoice(adopted.voice);
      const adoptedLabel = MIMO_VOICES.find((item) => item.id === MIMO_VOICE_DEFAULT)?.label ?? '';
      setMimoMessage(adopted.changed
        ? `出声了就说明 MiMo 的 Key 能用。已把朗读声音切到「小米 MiMo · ${adoptedLabel}」（文章和电子书共用，可在上方「声音」里换）。`
        : '出声了就说明 MiMo 的 Key 能用。');
    } catch (error) {
      setMimoMessage(`试听失败：${error?.message ?? String(error)}`);
      notify?.(`MiMo 试听失败：${error?.message ?? String(error)}`, true);
    } finally {
      setBusy(false);
    }
  };

  /** 测 Key：真发一次合成请求，出声就说明 Key 通了。固定用云端默认音色。 */
  const preview = async () => {
    setBusy(true);
    setMessage('');
    const url = { value: '' };
    try {
      const blob = await fetchCloudAudio(SPEECH_API_PREFIX, PREVIEW_SENTENCE, {
        voice: config?.voiceDefault ?? SILICON_VOICE_DEFAULT,
        speed: 1,
        signal: undefined,
      });
      url.value = URL.createObjectURL(blob);
      const audio = new Audio(url.value);
      await audio.play();
      const adopted = adoptCloudVoiceIfLocal(globalThis.localStorage, 'siliconflow');
      if (adopted.changed) setSpeechVoice(adopted.voice);
      const adoptedLabel = SILICON_VOICES.find((item) => item.id === SILICON_VOICE_DEFAULT)?.label ?? '';
      setMessage(adopted.changed
        ? `出声了就说明 Key 能用。已把朗读声音切到「云端 · ${adoptedLabel}」（文章和电子书共用，可在上方「声音」里换）。`
        : '出声了就说明 Key 能用。');
    } catch (error) {
      setMessage(`试听失败：${error?.message ?? String(error)}`);
      notify?.(`试听失败：${error?.message ?? String(error)}`, true);
    } finally {
      setBusy(false);
      // ★ 延迟释放：立刻 revoke 会把还在播的那段掐掉
      setTimeout(() => { if (url.value !== '') URL.revokeObjectURL(url.value); }, 30_000);
    }
  };

  /**
   * 试听**当前选中的音色**（本机语音也能试）。
   *
   * ★ 与上面那个 `preview` 分工：那个验证「Key 通不通」，固定用云端默认音色；
   *   这个验证「我选的这个声音好不好听」。用户选本机音色时，前者帮不上忙 ——
   *   而设置页的声音下拉里同时装着两组，用户当然会想听一下再决定。
   */
  const previewVoice = async () => {
    const parsed = parseSpeechVoice(activeVoice || speechVoice);
    setBusy(true);
    setPrefNote('');
    if (isHostSpeechEngine(parsed.engine)) {
      try {
        const blob = await fetchCloudAudio(SPEECH_API_PREFIX, PREVIEW_SENTENCE, {
          voice: parsed.voice || SILICON_VOICE_DEFAULT, speed: speechRate,
          engine: parsed.engine,
        });
        await playBlob(blob, parsed.engine === 'mimo' ? speechRate : 1);
        setPrefNote(parsed.engine === 'neutts'
          ? '正在用本地 NeuTTS 试听。'
          : parsed.engine === 'mimo' ? '正在用小米 MiMo 试听。' : '正在用云端音色试听。');
      } catch (error) {
        setPrefNote(`试听失败：${error?.message ?? String(error)}`);
      } finally {
        setBusy(false);
      }
      return;
    }
    const synth = globalThis.speechSynthesis;
    if (!synth || typeof globalThis.SpeechSynthesisUtterance !== 'function') {
      setBusy(false);
      setPrefNote('这个环境没有本机语音，只能试听云端音色。');
      return;
    }
    try {
      const utter = new globalThis.SpeechSynthesisUtterance(PREVIEW_SENTENCE);
      utter.lang = 'zh-CN';
      utter.rate = speechRate;
      const found = (synth.getVoices?.() ?? []).find((item) => item.name === parsed.voice);
      if (found) utter.voice = found;
      // 先 cancel：连点两次试听会叠着念（Chromium 的队列默认排队而不是替换）
      synth.cancel();
      synth.speak(utter);
      setPrefNote('正在用本机语音试听。');
    } catch (error) {
      setPrefNote(`试听失败：${error?.message ?? String(error)}`);
    } finally { setBusy(false); }
  };

  const configured = config?.configured === true;
  const mimoConfigured = config?.mimo?.configured === true;
  /** 配置读到了、且没报错 —— 输入框和按钮能不能用的唯一判据。 */
  const ready = config !== null && !config?.error;
  // 单价的两个口径都由常量算出来，不在这里写死数字
  const perKChar = (SILICON_PRICE_PER_KB * 3).toFixed(2);
  const hasVoiceOptions = voiceGroups.local.length > 0
    || voiceGroups.remote.length > 0
    || voiceGroups.neutts.length > 0
    || voiceGroups.mimo.length > 0;
  const neuttsReady = config?.neutts?.ready === true;
  const selectedEngine = parseSpeechVoice(activeVoice || speechVoice).engine;

  /*
   * ★ 2026-12-31 用户反馈二次重排：「应该是分两大块：本地和云端」。
   *   - 本地：系统语音 + 自己部署的本地 NeuTTS（免费 · 离线），两张同级卡；
   *     本地 NeuTTS 的部署步骤**始终可见**（原来藏在 `!neuttsReady` 的 `<details>` 里，
   *     装好的机器永远看不到，用户直接反馈「缺少部署说明」）。
   *   - 云端：硅基流动 + 小米 MiMo，两家供应商同级并列，各自状态胶囊、各自 Key 行。
   *   - 「朗读偏好」（声音 / 语速 / 自动连播）与「念准多音字」是跨来源的偏好，
   *     仍各自一张卡，不混进「本地 / 云端」。
   * ★ 卡片形状沿用书源页那套（`.npr-settings-card` + `.npr-src-source` + `.npr-src-chip`），
   *   两大块用 `.npr-src-step-head` / `.npr-src-steps` 的图标徽章 + 细线分隔；
   *   状态不再画「空心 / 实心圆点」，改回书源页同款胶囊（已连接 / 未配置 / 已就绪 / 未装好）。
   */
  const localCount = voiceGroups.local.length;
  const cloudConnected = (configured ? 1 : 0) + (mimoConfigured ? 1 : 0);
  const configFailed = config?.error !== undefined;
  const configPending = config === null;

  return <div className="npr-speech">
    {/* ① 朗读偏好：这里是**偏好中心**，阅读页的 ⋯ 菜单与电子书 FAB 的语速槽
        仍保留为「就地快切」（听着的时候想调，跳进来会先停播再重听）。
        三处读写同一把键，不会再出现「设置里选了 A、阅读页还在用 B」。 */}
    <section className="npr-settings-card">
      <div className="npr-settings-card-head">
        <h3>朗读偏好</h3>
        <p>文章与电子书共用同一套声音、语速与连播开关，改完立刻生效。</p>
      </div>
      <div className="npr-speech-row">
        <span className="npr-speech-label">声音</span>
        {hasVoiceOptions ? <>
          <span className="npr-set-field is-select">
            <select aria-label="朗读声音"
              value={activeVoice}
              onChange={(event) => chooseVoice(event.target.value)}>
              {/* 选过云端音色、但 Key 后来被清空：如实说明，不静默跳到第一项 */}
              {activeVoice === '' && <option value="" disabled>（当前选的音色现在用不了）</option>}
              {voiceGroups.local.length > 0 && (
                <optgroup label="本机语音（免费 · 离线）">
                  {voiceGroups.local.map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </optgroup>
              )}
              {voiceGroups.neutts.length > 0 && (
                <optgroup label="本地 NeuTTS（免费 · 离线）">
                  {voiceGroups.neutts.map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </optgroup>
              )}
              {voiceGroups.remote.length > 0 && (
                <optgroup label="云端 · 更自然（按字数计费）">
                  {voiceGroups.remote.map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </optgroup>
              )}
              {voiceGroups.mimo.length > 0 && (
                <optgroup label="小米 MiMo（云端 · 限时免费）">
                  {voiceGroups.mimo.map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </optgroup>
              )}
            </select>
          </span>
          <button type="button" className="npr-speech-test" disabled={busy} onClick={() => void previewVoice()}>试听</button>
        </> : (
          <p className="npr-settings-hint npr-speech-wide">
            这台机器没有中文语音，也还没装本地 NeuTTS 或配云端朗读。按下面「本地」里 NeuTTS 的部署步骤装一次，
            或在「云端」填一个小米 MiMo / 硅基流动的 API Key。
          </p>
        )}
      </div>
      <div className="npr-speech-row npr-speech-row-rate" role="group" aria-label="朗读语速">
        <span className="npr-speech-label">语速</span>
        <div className="npr-segmented">
          {SPEECH_RATES.map((item) => (
            <button key={item.rate} type="button"
              aria-pressed={item.rate === speechRate}
              onClick={() => chooseRate(item.rate)}>
              {item.label}
            </button>
          ))}
        </div>
        <span className="npr-speech-value">{speechRate}×</span>
      </div>
      <p className="npr-speech-meta">
        <span>{selectedEngine === 'mimo'
          ? '改完立刻生效。小米 MiMo 按原速合成并缓存，换语速直接调整播放速度，不会重新合成。'
          : '改完立刻生效。语速不影响云端计费（按送去的文本字数算），但换语速后同一段会按新语速重新合成一次。'}</span>
      </p>
      <div className="npr-speech-behavior">
        <div className="npr-settings-toggle-row">
          <div>
            <h4>听完自动翻页连播</h4>
            <p>一节念完自动翻到下一节接着念，画面跟着走；最后一节念完自动停。关掉后只播当前这一节。</p>
          </div>
          <label className="npr-switch">
            <input
              type="checkbox"
              aria-label="听完自动翻页连播"
              checked={autoNext}
              onChange={(event) => {
                const next = event.target.checked;
                writeAutoNext(globalThis.localStorage, next);
                setAutoNext(next);
              }} />
            <span />
          </label>
        </div>
        <p className="npr-speech-behavior-note">
          切出 dsh 窗口时，本地 NeuTTS 和云端朗读会接着播；本机语音会停下（系统语音切走后不可靠）。
        </p>
      </div>
      {prefNote && <p className="npr-speech-probe" role="status">{prefNote}</p>}
    </section>

    {/* ② 本地：系统语音 + 自己部署的本地 NeuTTS，两张同级卡。
        ★ 部署说明（NEUTTS_STEPS）必须始终渲染，不按 `neuttsReady` 隐藏 —— 用户反馈
          「缺少本地 NeuTTS 部署添加的说明」，装好的机器也需要能照着装到另一台。 */}
    <section className="npr-src-step" aria-label="本地语音">
      <div className="npr-src-step-head">
        <span className="npr-src-step-n" aria-hidden="true"><Icon name="monitor" size={13} /></span>
        <h4>本地</h4>
        <span className="npr-src-step-meta">
          {configPending ? '读取中…'
            : `系统语音 ${localCount} 个 · NeuTTS ${neuttsReady ? '已就绪' : '未装好'}`}
        </span>
      </div>
      <p className="npr-src-step-note">系统语音和本地 NeuTTS 都跑在这台电脑上：不联网、不花钱。</p>
      <div className="npr-src-sources">

        <section className="npr-settings-card npr-src-source npr-speech-source">
          <div className="npr-src-source-head">
            <span className="npr-src-source-icon" aria-hidden="true"><Icon name="languages" size={16} /></span>
            <span className="npr-src-source-title">
              <h5>系统语音</h5>
              <span className="npr-src-source-sub">系统自带朗读 · 免费 · 离线</span>
            </span>
            <span className={`npr-src-chip ${localCount > 0 ? 'is-ok' : 'is-todo'}`} role="status">
              {localCount > 0 ? `可用 · ${localCount} 个中文声音` : '没有中文声音'}
            </span>
          </div>
          <p className="npr-src-hint">
            {localCount > 0
              ? '不用装任何东西，在上面「声音」里选本机语音即可。音色偏机器味；可以在系统设置里下载更多中文声音（macOS：系统设置 → 辅助功能 → 朗读内容；Windows：设置 → 时间和语言 → 语音），或改用本地 NeuTTS / 云端。'
              : '这台机器目前没读到中文系统语音。可以在系统设置里下载（macOS：系统设置 → 辅助功能 → 朗读内容；Windows：设置 → 时间和语言 → 语音），装好后重新打开设置页即可。'}
          </p>
        </section>

        <section className="npr-settings-card npr-src-source npr-speech-source">
          <div className="npr-src-source-head">
            <span className="npr-src-source-icon" aria-hidden="true"><Icon name="wand-sparkles" size={16} /></span>
            <span className="npr-src-source-title">
              <h5>本地 NeuTTS</h5>
              <span className="npr-src-source-sub">自己部署的神经语音 · 免费 · 离线</span>
            </span>
            <span className={`npr-src-chip ${neuttsReady ? 'is-ok' : 'is-todo'}`} role="status">
              {configPending ? '读取中…' : configFailed ? '读取失败' : neuttsReady ? '已就绪' : '未装好'}
            </span>
            <button type="button" className="npr-speech-test"
              disabled={busy || !ready} onClick={() => void load(true)}>
              重新检测
            </button>
          </div>
          {!neuttsReady && !configPending && !configFailed && (
            <p className="npr-src-hint">
              {config?.neutts?.reason ? `${config.neutts.reason}。` : ''}
              {config?.neutts?.hint ? ` ${config.neutts.hint}` : ''}
            </p>
          )}
          <div className="npr-src-guide">
            <p className="npr-src-guide-title">本地 NeuTTS 怎么部署（只需一次，装完不花钱）</p>
            <ol className="npr-src-steps">
              {NEUTTS_STEPS.map((step, index) => <li key={index}>{step}</li>)}
            </ol>
          </div>
          <p className="npr-src-hint">
            装好后在「朗读偏好 → 声音」里会多出「本地 NeuTTS（免费 · 离线）」一组；
            正文只在本机合成，不上传，也不需要 API Key。
          </p>
        </section>
      </div>
    </section>

    {/* ③ 云端：硅基流动与小米 MiMo 同级并列 —— 各自一张源卡、各自状态胶囊与 Key 行，
        不把 MiMo 再嵌进硅基流动的次级块里（用户明确「在云端里是同级别的」）。 */}
    <section className="npr-src-step" aria-label="云端语音">
      <div className="npr-src-step-head">
        <span className="npr-src-step-n" aria-hidden="true"><Icon name="globe" size={13} /></span>
        <h4>云端</h4>
        <span className="npr-src-step-meta">
          {configPending ? '读取中…' : configFailed ? '读取失败' : `已连接 ${cloudConnected} / 2`}
        </span>
      </div>
      <p className="npr-src-step-note">需要联网，按各家规则计费；硅基流动与小米 MiMo 是两家独立供应商，Key 互不通用，配一个或两个都行。</p>
      {config?.error && (
        <p className="npr-src-hint is-bad" role="alert">
          读不到配置：{config.error}（宿主那条路由可能没挂上，重启 DSH 再试）
        </p>
      )}
      <div className="npr-src-sources">

        <section className="npr-settings-card npr-src-source npr-speech-source">
          <div className="npr-src-source-head">
            <span className="npr-src-source-icon" aria-hidden="true"><Icon name="sparkles" size={16} /></span>
            <span className="npr-src-source-title">
              <h5>硅基流动</h5>
              <span className="npr-src-source-sub">云端神经语音 · 按字数计费</span>
            </span>
            <span className={`npr-src-chip ${configured ? 'is-ok' : 'is-todo'}`} role="status">
              {configPending ? '读取中…' : configFailed ? '读取失败' : configured ? '已连接' : '未配置'}
            </span>
          </div>
          <div className="npr-speech-keyrow">
            <span className="npr-set-field npr-speech-key">
              <input
                type="password"
                aria-label="硅基流动 API Key"
                placeholder={configured ? '要换就粘一个新的 Key' : '粘贴 API Key（sk- 开头的一串）'}
                value={draft}
                autoComplete="off"
                disabled={!ready || busy}
                onChange={(event) => { setDraft(event.target.value); setMessage(''); }} />
            </span>
            <button type="button" className="npr-speech-save"
              disabled={!ready || busy || draft.trim() === ''}
              onClick={() => void write(draft.trim())}>
              {busy ? '保存中…' : '保存'}
            </button>
            <button type="button" className="npr-speech-test"
              disabled={!ready || busy || !configured}
              onClick={() => void preview()}>
              {busy ? '测试中…' : '测 Key'}
            </button>
          </div>
          <p className="npr-speech-meta">
            {/* ★ 这一段必须包成**一个** span：里面的「·」和文字是多个文本节点，
                不包的话每个碎片都成了独立的 flex item，被 `gap` 各撑开 10px，
                整行凭空长出一截（第一版就是这样被挤到换行）。 */}
            <span>{configured
              ? <><code>{config?.masked}</code> · <code>{config?.model}</code> · 约 {perKChar} 元/千字</>
              : <>只存在本机插件目录，不上传别处 · 约 {perKChar} 元/千字</>}</span>
            <a className="npr-linkish" href="https://cloud.siliconflow.cn/account/ak" target="_blank" rel="noreferrer">去控制台拿 Key</a>
            {configured && (
              <button type="button" className="npr-linkish is-danger" disabled={busy} onClick={() => void write('')}>清空</button>
            )}
          </p>
          {message && <p className="npr-speech-probe" role="status">{message}</p>}
          <details className="npr-speech-more">
            <summary>Key 存在哪里，会不会重复计费</summary>
            <p>
              本机的中文语音是采样拼接式的，试遍所有音色也只有「机器味」；云端神经语音是生成式的，
              自然得多。代价是按字数计费（{SILICON_PRICE_PER_KB} 元/千字节，一个汉字 3 字节）。
            </p>
            <p>
              Key 保存在本机插件数据目录，只由插件宿主进程读取，合成请求直接发往
              <code>api.siliconflow.cn</code>，插件不会把它发到任何其他地方。
              合成出来的音频缓存在本机 —— 同一篇文章、同一音色、同一语速只合成一次，
              所以重听和「暂停后继续」都不再花钱。
            </p>
          </details>
        </section>

        <section className="npr-settings-card npr-src-source npr-speech-source">
          <div className="npr-src-source-head">
            <span className="npr-src-source-icon" aria-hidden="true"><Icon name="podcast" size={16} /></span>
            <span className="npr-src-source-title">
              <h5>小米 MiMo</h5>
              <span className="npr-src-source-sub">预置音色 · 限时免费</span>
            </span>
            <span className={`npr-src-chip ${mimoConfigured ? 'is-ok' : 'is-todo'}`} role="status">
              {configPending ? '读取中…' : configFailed ? '读取失败' : mimoConfigured ? '已连接 · 限时免费' : '未配置'}
            </span>
          </div>
          <div className="npr-speech-keyrow">
            <span className="npr-set-field npr-speech-key">
              <input
                type="password"
                aria-label="小米 MiMo API Key"
                placeholder={mimoConfigured ? `已保存 ${config?.mimo?.masked ?? ''}，要换就粘新 Key` : '粘贴小米 MiMo 的 API Key'}
                value={mimoDraft}
                autoComplete="off"
                disabled={!ready || busy}
                onChange={(event) => { setMimoDraft(event.target.value); setMimoMessage(''); }} />
            </span>
            <button type="button" className="npr-speech-save"
              disabled={!ready || busy || mimoDraft.trim() === ''}
              onClick={() => void writeMimo(mimoDraft.trim())}>
              {busy ? '处理中…' : '保存'}
            </button>
            <button type="button" className="npr-speech-test"
              disabled={!ready || busy || !mimoConfigured}
              onClick={() => void previewMimo()}>
              {busy ? '处理中…' : '测 Key'}
            </button>
          </div>
          {/* 2026-12-30：自定义风格指令。官方文档里它是 user 消息（不会被念出来），
              决定的是「怎么念」，不是「念什么」——正文永远进 assistant 消息。 */}
          <div className="npr-speech-style">
            <label className="npr-speech-label" htmlFor="mimo-style-prompt">风格指令</label>
            <textarea
              id="mimo-style-prompt"
              aria-label="小米 MiMo 风格指令"
              rows={3}
              maxLength={config?.mimo?.stylePromptMax ?? MIMO_STYLE_PROMPT_MAX}
              placeholder={config?.mimo?.stylePromptDefault ?? '留空 = 默认旁白指令'}
              value={mimoStyleDraft}
              disabled={!ready || busy}
              onChange={(event) => { setMimoStyleDraft(event.target.value); setMimoMessage(''); }} />
            <div className="npr-speech-stylerow">
              <button type="button" className="npr-speech-save"
                disabled={!ready || busy || mimoStyleDraft.trim() === (config?.mimo?.stylePrompt ?? '')}
                onClick={() => void writeMimoStyle(mimoStyleDraft.trim())}>
                {busy ? '处理中…' : '保存风格'}
              </button>
              <button type="button" className="npr-speech-test"
                disabled={!ready || busy || (config?.mimo?.stylePrompt ?? '') === ''}
                onClick={() => void writeMimoStyle('')}>
                恢复默认
              </button>
              <span className="npr-speech-meta">留空 = 默认旁白指令 · 只影响怎么念，不会被读出来</span>
            </div>
          </div>
          <p className="npr-speech-meta">
            <span>{mimoConfigured
              ? <><code>{config?.mimo?.masked}</code> · <code>{config?.mimo?.model}</code> · 限时免费</>
              : <>只存在本机插件目录 · 4 个中文音色 + 4 个英文音色 · 限时免费</>}</span>
            <a className="npr-linkish" href="https://platform.xiaomimimo.com/" target="_blank" rel="noreferrer">去控制台拿 Key</a>
            {mimoConfigured && (
              <button type="button" className="npr-linkish is-danger" disabled={busy} onClick={() => void writeMimo('')}>清空</button>
            )}
          </p>
          {mimoMessage && <p className="npr-speech-probe" role="status">{mimoMessage}</p>}
          <details className="npr-speech-more">
            <summary>MiMo 的语速、缓存与计费说明</summary>
            <p>
              Key 保存在本机插件数据目录（0600 权限），只由宿主进程读取，合成请求直接发往
              <code>api.xiaomimimo.com</code>。音色是小米预置音色，不能在这里克隆声音。
            </p>
            <p>
              MiMo 接口不支持数值倍速参数，所以插件按原速合成并缓存，播放时用音频播放器的倍速精确调速。
              因此切换语速会直接命中已有缓存，不重复请求；导出 MP3 时按原速导出。
            </p>
            <p>
              官方目前对 MiMo-V2.5-TTS 系列实行限时免费，后续如恢复计费以 MiMo 控制台公告为准。
              默认会附带「平稳旁白、不改字」的风格指令，朗读正文时不会把提示词念出来。
              上面的风格指令可以自定义（例如「语速稍快，带一点笑意，句尾轻收」），
              也可以照官方文档写三段式：角色 / 场景 / 指导。留空即用默认旁白指令。
            </p>
            <p>
              预置音色共 8 个具名音色：中文 4 个（冰糖、茉莉、苏打、白桦），英文 4 个
              （Mia、Chloe、Milo、Dean）。官方的「音色设计」（用一段话生成新音色）与
              「声音克隆」（上传音频样本复刻音色）是另外两个模型，本插件暂未接入。
            </p>
          </details>
        </section>
      </div>
    </section>

    {/* ④ 念准多音字 */}
    <section className="npr-settings-card">
      <div className="npr-settings-card-head">
        <h3>念准多音字</h3>
        <p>只改读音，不改正文。</p>
      </div>
      <div className="npr-settings-toggle-row">
        <div>
          <h4>启用念准多音字</h4>
          <p>默认打开。把「行李」「重庆」这类容易念错的词换成同音字再送进语音引擎（「行理」「崇庆」），屏幕上看到的正文、划线、笔记和导出一个字都不改。</p>
        </div>
        <label className="npr-switch">
          <input
            type="checkbox"
            aria-label="念准多音字"
            checked={pronEnabled}
            onChange={(event) => {
              const next = event.target.checked;
              try { globalThis.localStorage?.setItem?.(PRONUNCIATION_KEY, next ? 'on' : 'off'); } catch { /* 隐私模式写不了，本次会话仍按界面状态走 */ }
              setPronEnabled(next);
              window.dispatchEvent(new Event('npr-settings-changed'));
            }} />
          <span />
        </label>
      </div>
      <details className="npr-speech-more">
        <summary>已收 {PRONUNCIATION_RULES.length} 条高把握的词</summary>
        <ul className="npr-speech-words">
          {PRONUNCIATION_RULES.map((rule) => (
            <li key={rule.from}><b>{rule.from}</b><span>→</span>{rule.to}</li>
          ))}
        </ul>
        <p>
          关掉之后，含这些词的段落第一次重听会重新合成一次，其他段落的缓存照旧命中；
          下次点朗读时生效。
        </p>
      </details>
    </section>
  </div>;
}
