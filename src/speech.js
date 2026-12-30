/**
 * 朗读引擎：**宿主半区与浏览器半区共用**的常量与判据。
 *
 * ★ 为什么这些值必须只写一份：音色 id 在界面里是下拉项的 value、在宿主是发给
 *   云端的 `voice` 字段、在测试里是断言的期望值。三处各写一遍，迟早出现
 *   「界面上选的是 claire、发出去的是 diana」—— 而症状是「换了音色没变化」，
 *   没人会往拼写错误上想。
 *
 * ★ 为什么要引入「云端朗读」这条引擎，而不是继续打磨系统语音：
 *   macOS 的 20 条中文语音全部试过，用户的判词是「没有一个读起来自然的，都很重的
 *   机器味」。那是**采样拼接式**合成的上限，换音色解决不了，只能换合成方式。
 *   云端神经语音（CosyVoice2）是生成式的，与系统语音不是一个量级。
 */

/**
 * 四个引擎。
 *
 * `system` = 本机 `speechSynthesis`（免费、离线、机械）；`siliconflow` = 云端
 * 神经语音（按字节计费、需要 API Key、自然）；`neutts` = 用户本机自装的
 * NeuTTS Mini 1（免费、离线、神经语音，需自行装一次 Python 包与模型）；
 * `mimo` = 小米 MiMo-V2.5-TTS（云端生成式语音，走 chat/completions，官方限时免费）。
 */
export const SPEECH_ENGINES = {
  system: '本机语音',
  siliconflow: '硅基流动',
  neutts: '本地 NeuTTS',
  mimo: '小米 MiMo',
};

/**
 * 下拉项 value 的前缀。
 *
 * ★ 为什么合并成一个下拉框、用前缀区分引擎，而不是「先选引擎、再选音色」两级：
 *   用户要解决的问题是「换一个听起来自然的声音」，两级选择把这个动作拆成了两步，
 *   且第一步要理解「引擎」是什么概念。合成一个清单，他只需要在一堆声音里挑一个
 *   好听的 —— 这正是他本来想做的事。
 */
export const LOCAL_PREFIX = 'local:';
export const CLOUD_PREFIX = 'cloud:';
export const NEUTTS_PREFIX = 'neutts:';
export const MIMO_PREFIX = 'mimo:';

/**
 * NeuTTS Mini 1 的中文内置音色（官方 VOICES.md 的 `wei` / `mei` / `hao`）。
 * ★ 不虚构「温柔 / 磁性」这类形容：这三个仅是性别不同，音色差异要用户自己试听。
 */
export const NEUTTS_VOICES = [
  { id: 'mei', label: '女声', gender: 'female' },
  { id: 'wei', label: '男声', gender: 'male' },
  { id: 'hao', label: '男声', gender: 'male' },
];
export const NEUTTS_VOICE_DEFAULT = 'mei';

/** 合法 NeuTTS 音色 id 集合。 */
export function isNeuttsVoice(id) {
  return NEUTTS_VOICES.some((voice) => voice.id === id);
}

/** 非法值落到默认音色，与 `normalizeSiliconVoice` 同构。 */
export function normalizeNeuttsVoice(id) {
  return isNeuttsVoice(id) ? id : NEUTTS_VOICE_DEFAULT;
}

/**
 * 走宿主 `/speech/synth` 的引擎（与浏览器 `speechSynthesis` 相对）。
 * ★ 新增本地引擎时所有客户端判定都靠这一个函数，避免「听本节能播、导出 MP3 却报没配 Key」。
 */
export function isHostSpeechEngine(engine) {
  return engine === 'siliconflow' || engine === 'neutts' || engine === 'mimo';
}

/**
 * 某个宿主引擎现在能不能用（`GET /speech/config` 的返回）。
 *
 * ★ 为什么抽成一处：三个引擎的就绪字段各不一样（`configured` / `neutts.ready` /
 *   `mimo.configured`）。在设置页、阅读页、电子书页各写一遍三元判断，迟早有一处
 *   漏掉新引擎，表现是「Key 明明填了，听本节还说没填」。
 */
export function isSpeechEngineConfigured(engine, config) {
  if (engine === 'siliconflow') return config?.configured === true;
  if (engine === 'neutts') return config?.neutts?.ready === true;
  if (engine === 'mimo') return config?.mimo?.configured === true;
  return false;
}

/**
 * 语速交给谁调：MiMo 接口**没有数值 `speed` 参数**（接入时核对官方 API 文档），
 * 语速靠自然语言提示词控制，做不到 1.3× 这种精确倍速。
 * ★ 所以 MiMo **固定按 1× 合成并缓存**，播放时用 `<audio>.playbackRate` 精确调速。
 *   好处有二：播放倍速准确；换语速直接命中同一份缓存，不重新合成、不重复请求。
 */
export function speechUsesPlaybackRate(engine) {
  return engine === 'mimo';
}

/** 真正发给合成接口的语速：走 `playbackRate` 的引擎恒按 1× 合成。 */
export function synthSpeedForEngine(engine, speed) {
  return speechUsesPlaybackRate(engine) ? 1 : normalizeSpeechSpeed(speed);
}

/**
 * 朗读路由的前缀。
 *
 * ★ 放在**共用模块**里，不放在 `host/speech-routes.js`：那个文件 import 了
 *   `node:*` 与 `./trust.js`，浏览器半区 import 它会把整条宿主链路拖进 bundle。
 *   路由文件从这里转出去，调用点就近 import（与 `library.js` 的做法一致）。
 */
export const SPEECH_API_PREFIX = '/api/dsh-npie-reader/speech';

/** 硅基流动的 TTS 端点（OpenAI 兼容形态，但走自己的域名）。 */
export const SILICON_ENDPOINT = 'https://api.siliconflow.cn/v1/audio/speech';

/** 模型名。换模型要同时改音色的写法（见 `siliconVoiceParam`）。 */
export const SILICON_MODEL = 'FunAudioLLM/CosyVoice2-0.5B';

/**
 * 系统预置音色（8 条，4 男 4 女）。
 *
 * 文案照抄官方文档的定位词，不自创 —— 用户去开通页面看到的也是这些词，对得上。
 */
export const SILICON_VOICES = [
  { id: 'alex', label: '沉稳男声', gender: 'male' },
  { id: 'benjamin', label: '低沉男声', gender: 'male' },
  { id: 'charles', label: '磁性男声', gender: 'male' },
  { id: 'david', label: '欢快男声', gender: 'male' },
  { id: 'anna', label: '沉稳女声', gender: 'female' },
  { id: 'bella', label: '激情女声', gender: 'female' },
  { id: 'claire', label: '温柔女声', gender: 'female' },
  { id: 'diana', label: '欢快女声', gender: 'female' },
];

/** 默认音色。挑 `claire`（温柔女声）而不是第一个：读长文时男声偏快、偏硬。 */
export const SILICON_VOICE_DEFAULT = 'claire';

/**
 * 计费单价：**每 1000 UTF-8 字节 0.05 元**。
 *
 * ★ 单位是「字节」不是「字符」——这是本模块最容易被算错的一处。一个汉字 3 字节，
 *   所以「每千字节 0.05 元」等于「每千字 0.15 元」。按字符算会低估 3 倍。
 */
export const SILICON_PRICE_PER_KB = 0.05;

/** 小米 MiMo 的 OpenAI 兼容端点（注意是 chat/completions，不是 audio/speech）。 */
export const MIMO_ENDPOINT = 'https://api.xiaomimimo.com/v1/chat/completions';

/** 预置音色模型；voicedesign / voiceclone 首版不接（参数形态不同）。 */
export const MIMO_MODEL = 'mimo-v2.5-tts';

/**
 * MiMo 预置中文音色（官方音色表，Voice ID 本身是中文）。
 *
 * ★ 不列 `mimo_default`：它在不同集群默认指向不同音色（中国集群冰糖、其他 Mia），
 *   对中文读者来说默认音色必须确定，所以直接用 `冰糖`。
 */
export const MIMO_VOICES = [
  { id: '冰糖', label: '冰糖（女声）', gender: 'female' },
  { id: '茉莉', label: '茉莉（女声）', gender: 'female' },
  { id: '苏打', label: '苏打（男声）', gender: 'male' },
  { id: '白桦', label: '白桦（男声）', gender: 'male' },
  /**
   * 2026-12-30：官方「精品音色列表」共 9 个 Voice ID（8 个具名 + `mimo_default`）。
   * 中文只有上面 4 个，下面 4 个是英文音色 —— 读英文原文或中英混排时可选。
   * ★ 标签里写明「英文」：拿英文音色念中文正文大概率带明显口音，用户要能一眼避开。
   */
  { id: 'Mia', label: 'Mia（英文 · 女声）', gender: 'female' },
  { id: 'Chloe', label: 'Chloe（英文 · 女声）', gender: 'female' },
  { id: 'Milo', label: 'Milo（英文 · 男声）', gender: 'male' },
  { id: 'Dean', label: 'Dean（英文 · 男声）', gender: 'male' },
];

export const MIMO_VOICE_DEFAULT = '冰糖';

/**
 * MiMo 朗读的默认风格提示（放在 `role: "user"` 的 content 里，不会被念出来）。
 *
 * ★ 为什么固定一句「平稳旁白 + 不改字」：MiMo 是生成式模型，不给指令时会按文本
 *   情绪自行发挥；另外朗读链路会做**多音字同音替换**（`speech-pronunciation.js`），
 *   必须叮嘱模型逐字照念、不要当错别字「纠正」回去。
 */
export const MIMO_STYLE_PROMPT = '用平静、自然、清晰的有声书旁白语气逐字朗读，语速适中，不要夸张的情绪起伏，不要改字或纠正用词。';

/**
 * 自定义风格指令的长度上限（2026-12-30）。
 *
 * ★ 600 字：官方示例从一句话（约 30 字）到「导演模式」三段式（约 200–300 字）
 *   都在这之内；再长不会更准，反而每次请求都在为它付 token。
 * ★ 这是**用户自己写给模型的自然语言**，不是凭证，但它会进 `user` 消息与缓存键，
 *   所以仍然限制长度并剔除控制字符（见 `normalizeMimoStylePrompt`）。
 */
export const MIMO_STYLE_PROMPT_MAX = 600;

/**
 * 规范化自定义风格指令。
 *
 * 空串表示「用默认旁白指令」（`MIMO_STYLE_PROMPT`），不是「不传风格」——
 * 默认那句里「不要改字或纠正用词」是多音字同音替换（`speech-pronunciation.js`）
 * 能生效的前提，不能因为用户没填就被拿掉。
 * 保留换行：官方的导演模式（【角色】【场景】【指导】）就是分段的。
 */
export function normalizeMimoStylePrompt(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    // 控制字符（保留 \n \t）：JSON / HTTP 头里混进这些字符只会让上游回 4xx
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

/** 实际交给上游 `user` 消息的那一句：自定义为空时落到默认旁白指令。 */
export function mimoStylePromptOrDefault(value) {
  const custom = normalizeMimoStylePrompt(value);
  return custom === '' ? MIMO_STYLE_PROMPT : custom;
}

/**
 * MiMo TTS 当前单价（元 / 千 UTF-8 字节）。
 *
 * ★ 官方文档与 2026-05 调价公告均写明 MiMo-V2.5-TTS 系列「限时免费」，所以记 0。
 *   它独立成常量（而不是复用硅基流动的单价），是为了以后官方恢复计费时只改这一处，
 *   且 `pricePerKb` 会随 `/config` 一起下发给界面。
 */
export const MIMO_PRICE_PER_KB = 0;

/** 合法 MiMo 音色 id 集合（含中文 id）。 */
export function isMimoVoice(id) {
  return MIMO_VOICES.some((voice) => voice.id === id);
}

/** 非法值落到默认音色（`冰糖`），与 `normalizeSiliconVoice` 同构。 */
export function normalizeMimoVoice(id) {
  return isMimoVoice(id) ? id : MIMO_VOICE_DEFAULT;
}

/** 一次请求最多送多少字。超了宿主直接拒（而不是截断后默默只念一半）。 */
export const SPEECH_CHUNK_MAX = 1000;

/**
 * 云端朗读每块切多少字（0.55.0）。
 *
 * ★ 为什么比本机语音的 600 小一半：本机合成是**本地**的，切多大都不影响延迟；
 *   云端每块要一次网络往返，块越大首字延迟越长。300 字约 60 秒语音，实测
 *   CosyVoice2 合成 300 字在 1–3 秒内返回 —— 用户点下去一两秒就出声。
 * ★ 为什么不再切小（比如 80 字一句）：每块都有一次固定的请求开销（鉴权、排队、
 *   编码），切太碎之后「句句之间都要等一次往返」，反而更卡，而且单价按字节算
 *   不变、请求数翻倍。
 */
export const SPEECH_CLOUD_CHUNK = 300;

/** 合法音色 id 集合。 */
export function isSiliconVoice(id) {
  return SILICON_VOICES.some((voice) => voice.id === id);
}

/** 音色 id → 官方要求的 `voice` 参数形态（`模型:音色`）。 */
export function siliconVoiceParam(id) {
  const voice = isSiliconVoice(id) ? id : SILICON_VOICE_DEFAULT;
  return `${SILICON_MODEL}:${voice}`;
}

/** 合法音色 id 一律放行，非法值落到默认（不报错，界面下拉不该因此变空）。 */
export function normalizeSiliconVoice(id) {
  return isSiliconVoice(id) ? id : SILICON_VOICE_DEFAULT;
}

/**
 * 语速。范围照抄官方文档的 `[0.25, 4.0]`。
 *
 * ★ 但界面上的档位（`SPEECH_RATES`）只到 1.7：再快中文就听不清了。这里保留全范围
 *   是因为它是**校验**，不是界面。
 */
export const SPEECH_SPEED_RANGE = Object.freeze({ min: 0.25, max: 4 });

/** 语速落到合法区间；非数字一律回 1。 */
export function normalizeSpeechSpeed(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 1;
  return Math.min(SPEECH_SPEED_RANGE.max, Math.max(SPEECH_SPEED_RANGE.min, Math.round(number * 100) / 100));
}

/**
 * 下拉项 value 的**唯一**构造处。
 *
 * @param {'system' | 'siliconflow' | 'neutts'} engine
 * @param {string} voice 本机语音名 / 硅基流动音色 id / NeuTTS 音色 id
 */
export function speechVoiceValue(engine, voice) {
  const prefix = engine === 'siliconflow' ? CLOUD_PREFIX
    : engine === 'neutts' ? NEUTTS_PREFIX
      : engine === 'mimo' ? MIMO_PREFIX : LOCAL_PREFIX;
  return `${prefix}${String(voice ?? '')}`;
}

/**
 * 把下拉项 value 拆回「引擎 + 音色」。
 *
 * ★ 兼容 0.54.0 存下的**裸名字**（那时候只有一个引擎，存的是 `Tingting`）：
 *   没有前缀一律当本机语音。不兼容的话，升级后用户上次选的音色会静默失效，
 *   而界面上看不出任何异常 —— 他会以为「怎么又变回那个难听的了」。
 *
 * @param {string} value
 * @returns {{ engine: 'system' | 'siliconflow' | 'neutts', voice: string }}
 */
export function parseSpeechVoice(value) {
  const raw = String(value ?? '');
  if (raw.startsWith(CLOUD_PREFIX)) {
    return { engine: 'siliconflow', voice: normalizeSiliconVoice(raw.slice(CLOUD_PREFIX.length)) };
  }
  if (raw.startsWith(NEUTTS_PREFIX)) {
    return { engine: 'neutts', voice: normalizeNeuttsVoice(raw.slice(NEUTTS_PREFIX.length)) };
  }
  if (raw.startsWith(MIMO_PREFIX)) {
    return { engine: 'mimo', voice: normalizeMimoVoice(raw.slice(MIMO_PREFIX.length)) };
  }
  if (raw.startsWith(LOCAL_PREFIX)) return { engine: 'system', voice: raw.slice(LOCAL_PREFIX.length) };
  return { engine: 'system', voice: raw };
}

/**
 * UTF-8 字节数（与云端计费口径**同一个量**）。
 *
 * ★ 用 `TextEncoder` 而不是「汉字数 × 3」：正文里混着英文、数字、全角标点，
 *   按字数估会把 3000 字的文章算成 9000 字节，而实际可能只有 7800。
 */
export function speechBytes(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

/**
 * 这段文本大概要花多少钱（元）。
 *
 * ★ 存在的理由是**知情**：用户点「朗读」时应该知道这一下要花几分钱。按篇显示
 *   比按「每千字多少钱」有用得多 —— 后者要他自己乘。
 */
export function estimateSpeechCost(text, pricePerKb = SILICON_PRICE_PER_KB) {
  return (speechBytes(text) / 1000) * pricePerKb;
}

/**
 * API Key 的展示形态：只露头尾。
 *
 * ★ 设置页必须能回答「填了没有」，但不能把完整 Key 再吐回浏览器一次 ——
 *   那等于把一个本可以只存在宿主进程里的密钥，复制到了渲染进程的内存和
 *   DevTools 的请求记录里。
 */
export function maskApiKey(key) {
  const raw = String(key ?? '');
  if (raw === '') return '';
  if (raw.length <= 8) return '••••';
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}
