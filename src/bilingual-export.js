/**
 * 电子书译文的**离线成品导出**（HTML / Markdown 纯函数；EPUB 打包在宿主侧
 * `src/host/ebook/epub-write.js`，共用这里的块渲染与转义）。
 *
 * ★ 为什么是纯函数、与宿主 IO 分开：
 *   「这一段原文下面该挂哪一段译文」和阅读器用的是**同一套块下标**（见
 *   `src/ebook-translate.js` 文件头）。导出成品是给用户带走、归档、打印的东西，
 *   一旦错位不会报错、只会每一段都挂着别处的译文 —— 必须能用单测钉住。
 *
 * ★ 导出 HTML 是**生成文件**，不是应用内渲染：
 *   书文、译文、书名、作者全部来自外部（第三方 EPUB / 模型输出），一律
 *   `escapeHtml`；文件里**没有任何远程资源**、没有脚本，CSP 直接写成
 *   `default-src 'none'; style-src 'unsafe-inline'`，离线打开也不会向外发请求。
 *
 * ★ 为什么不用 `dangerouslySetInnerHTML` 做预览：导出是下载文件，不需要在
 *   应用内预览；生成 HTML 时每个字符都经过转义，XSS 面为零。
 *
 * ★ 许可：思路参考了 deusyu/translate-book（MIT）的「双语逐段对照 / 单文件离线」
 *   设计，代码与样式为本仓库重写，未复制其模板。
 */
import { blockSegments } from './ebook-translate.js';

/** 允许的导出格式（与路由白名单、客户端按钮共用一份）。 */
export const EXPORT_FORMATS = Object.freeze(['html', 'md', 'epub']);

/** 允许的导出读法：对照 / 纯译文 / 纯原文。 */
export const EXPORT_MODES = Object.freeze(['bilingual', 'translation', 'original']);

const MODE_LABEL = Object.freeze({
  bilingual: '双语对照',
  translation: '译文',
  original: '原文',
});

const EXT_OF = Object.freeze({ html: 'html', md: 'md', epub: 'epub' });

/** 一次导出最多允许多少字节（超了明确报错，而不是把宿主内存吃满）。 */
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;

/**
 * HTML 转义。`&` 必须最先换，否则会把后面换出来的 `&lt;` 再转一次。
 * 顺带剥掉 XML 1.0 不允许的控制字符（`\u0000` 等），避免生成坏 XHTML/EPUB。
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** XML 属性/文本与 HTML 转义同一套（引号都转，文本里多转不会错）。 */
export const escapeXml = escapeHtml;

const HEADING = /^h([1-6])$/u;

/** 块 → HTML 标签名（未知类型按段落处理，与渲染端一致）。 */
function tagOf(kind) {
  if (HEADING.test(kind)) return `h${HEADING.exec(kind)[1]}`;
  if (kind === 'q') return 'blockquote';
  if (kind === 'pre') return 'pre';
  return 'p';
}

/**
 * 这一节是否需要一个单独的节标题。
 *
 * ★ 切分后的节，标题通常就是第一节块的文本（`splitByHeadings` 按正文标题切）。
 *   直接再画一个节标题，导出文件里会看到同一个标题连着出现两次。
 */
function needsSectionTitle(section) {
  const first = (Array.isArray(section?.blocks) ? section.blocks : [])
    .find(block => String(block?.x ?? '').trim() !== '');
  if (first === undefined) return true;
  const kind = String(first?.k ?? '');
  if (!HEADING.test(kind)) return true;
  return String(first.x ?? '').trim() !== String(section?.title ?? '').trim();
}

/** 译文 Map 取值：只认非空字符串。 */
function zhOf(map, index) {
  const value = map?.get?.(index);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

/** 取某一节的译文 map（调用方给 Map<节号, Map<块下标, 译文>> 或普通对象都行）。 */
export function translationMapOf(translations, n) {
  if (translations instanceof Map) return translations.get(n) ?? null;
  const value = translations?.[n] ?? translations?.[String(n)] ?? null;
  if (value instanceof Map) return value;
  if (value && typeof value === 'object') {
    const map = new Map();
    for (const [key, text] of Object.entries(value)) {
      const id = Number(key);
      if (Number.isInteger(id) && typeof text === 'string') map.set(id, text);
    }
    return map;
  }
  return null;
}

/** 译文统计：界面与导出说明都用它（已译/可译，按节与按块）。 */
export function summarizeTranslations(ebook, translations = new Map()) {
  const sections = Array.isArray(ebook?.sections) ? ebook.sections : [];
  let translatableSections = 0;
  let translatedSections = 0;
  let translatableBlocks = 0;
  let translatedBlocks = 0;
  sections.forEach((section, index) => {
    const blocks = Array.isArray(section?.blocks) ? section.blocks : [];
    const ids = blockSegments(blocks).map(segment => segment.id);
    if (ids.length === 0) return;
    translatableSections += 1;
    const zh = translationMapOf(translations, index + 1);
    let hit = 0;
    for (const id of ids) {
      if (zhOf(zh, id) !== '') hit += 1;
    }
    translatableBlocks += ids.length;
    translatedBlocks += hit;
    if (hit > 0) translatedSections += 1;
  });
  return { translatableSections, translatedSections, translatableBlocks, translatedBlocks };
}

/** 一次导出的统计说明行（书名下方那行小字）。 */
function summaryLine(ebook, translations, mode) {
  const stats = summarizeTranslations(ebook, translations);
  const parts = [`共 ${Array.isArray(ebook?.sections) ? ebook.sections.length : 0} 节`];
  if (mode === 'original') {
    parts.push('仅原文');
  } else {
    parts.push(`可译 ${stats.translatableBlocks} 段 · 已译 ${stats.translatedBlocks} 段`);
    if (stats.translatedBlocks === 0) parts.push('（尚无译文，未译段落保留原文）');
  }
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// 块渲染（HTML / XHTML 共用）
// ---------------------------------------------------------------------------

/**
 * 渲染一节正文为 HTML 片段。
 *
 * @param blocks - 块模型。
 * @param zh - 这一节的译文 Map<块下标, 译文> 或 null。
 * @param mode - `bilingual` / `translation` / `original`。
 * @returns HTML 字符串（已转义）。
 */
export function renderBlocksHtml(blocks, zh, mode = 'bilingual') {
  const list = Array.isArray(blocks) ? blocks : [];
  const needs = new Set(blockSegments(list).map(segment => segment.id));
  const out = [];
  let items = [];
  const flushList = () => {
    if (items.length === 0) return;
    out.push(`<ul class="npe-list">${items.join('')}</ul>`);
    items = [];
  };

  const badge = '<span class="npe-badge" aria-label="未译">未译</span>';

  list.forEach((block, index) => {
    const text = String(block?.x ?? '');
    if (text.trim() === '') return;
    const kind = String(block?.k ?? 'p');
    const tag = tagOf(kind);
    const mustTranslate = needs.has(index);
    const zhText = kind === 'pre' ? '' : zhOf(zh, index);
    const escaped = escapeHtml(text);

    if (kind === 'pre') {
      flushList();
      out.push(`<pre class="npe-pre">${escaped}</pre>`);
      return;
    }

    if (kind === 'li') {
      if (mode === 'bilingual' && mustTranslate) {
        const tgt = zhText !== ''
          ? `<span class="npe-tgt" lang="zh-CN">${escapeHtml(zhText)}</span>`
          : `<span class="npe-tgt npe-missing" lang="zh-CN">${badge}</span>`;
        items.push(
          `<li class="npe-pair${zhText === '' ? ' is-untranslated' : ''}"><span class="npe-src">${escaped}</span>${tgt}</li>`,
        );
        return;
      }
      if (mode === 'translation') {
        if (zhText !== '') {
          items.push(`<li>${escapeHtml(zhText)}</li>`);
        } else {
          items.push(`<li>${escaped}${mustTranslate ? ` ${badge}` : ''}</li>`);
        }
        return;
      }
      items.push(`<li>${escaped}</li>`);
      return;
    }

    flushList();

    if (mode === 'original') {
      out.push(`<${tag} class="npe-${tag}">${escaped}</${tag}>`);
      return;
    }

    if (mode === 'translation') {
      if (mustTranslate && zhText !== '') {
        out.push(`<${tag} class="npe-${tag}" lang="zh-CN">${escapeHtml(zhText)}</${tag}>`);
      } else if (mustTranslate) {
        out.push(`<${tag} class="npe-${tag} is-untranslated">${escaped} ${badge}</${tag}>`);
      } else {
        out.push(`<${tag} class="npe-${tag}">${escaped}</${tag}>`);
      }
      return;
    }

    // bilingual
    if (!mustTranslate) {
      out.push(`<${tag} class="npe-${tag}">${escaped}</${tag}>`);
      return;
    }
    const tgt = zhText !== ''
      ? `<p class="npe-tgt${tag.startsWith('h') ? ' npe-tgt-head' : ''}" lang="zh-CN">${escapeHtml(zhText)}</p>`
      : `<p class="npe-tgt npe-missing" lang="zh-CN">${badge}</p>`;
    const srcTag = tag.startsWith('h')
      ? `<${tag} class="npe-src npe-${tag}">${escaped}</${tag}>`
      : `<${tag} class="npe-src npe-${tag}">${escaped}</${tag}>`;
    out.push(
      `<div class="npe-pair${zhText === '' ? ' is-untranslated' : ''}" data-block="${index}">${srcTag}${tgt}</div>`,
    );
  });
  flushList();
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// HTML 单文件成品
// ---------------------------------------------------------------------------

/** 导出 HTML / EPUB 共用的样式（独立文档，不依赖插件的 CSS 变量）。 */
export const EXPORT_CSS = `:root {
  color-scheme: light dark;
  --npe-bg: #fbfaf7;
  --npe-fg: #1f2328;
  --npe-muted: #6a7178;
  --npe-line: #d9d6cf;
  --npe-card: #ffffff;
  --npe-accent: #7a4b2a;
}
@media (prefers-color-scheme: dark) {
  :root {
    --npe-bg: #121417;
    --npe-fg: #e3e6ea;
    --npe-muted: #9aa3ad;
    --npe-line: #2c3238;
    --npe-card: #171a1e;
    --npe-accent: #d9a06e;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--npe-bg);
  color: var(--npe-fg);
  font-family: "Songti SC", "Noto Serif SC", "Source Han Serif SC", Georgia, "Times New Roman", serif;
  font-size: 17px;
  line-height: 1.85;
  overflow-wrap: break-word;
}
a { color: var(--npe-accent); }
.npe-wrap { max-width: 900px; margin: 0 auto; padding: 28px 22px 96px; }
.npe-head { padding: 18px 0 22px; border-bottom: 1px solid var(--npe-line); }
.npe-head h1 { margin: 0 0 6px; font-size: 1.7em; line-height: 1.3; }
.npe-head .npe-byline { margin: 0 0 8px; color: var(--npe-muted); }
.npe-head .npe-summary { margin: 0; color: var(--npe-muted); font-size: 0.86em; }
.npe-toc { margin: 22px 0 30px; padding: 14px 18px; background: var(--npe-card); border: 1px solid var(--npe-line); border-radius: 10px; }
.npe-toc[open] { padding-bottom: 8px; }
.npe-toc summary { cursor: pointer; font-weight: 600; color: var(--npe-muted); }
.npe-toc ol { margin: 10px 0 0; padding-left: 1.4em; columns: 2; column-gap: 28px; }
.npe-toc li { break-inside: avoid; padding: 2px 0; }
.npe-sec { padding: 8px 0 22px; }
.npe-sec-title { margin: 28px 0 12px; font-size: 1.32em; line-height: 1.4; }
.npe-h1, .npe-h2, .npe-h3, .npe-h4, .npe-h5, .npe-h6 { line-height: 1.4; margin: 1.2em 0 0.5em; }
.npe-p, .npe-blockquote { margin: 0.55em 0; }
.npe-blockquote { padding-left: 1em; border-left: 3px solid var(--npe-line); color: var(--npe-muted); }
.npe-pre { margin: 0.8em 0; padding: 12px 14px; overflow-x: auto; background: var(--npe-card); border: 1px solid var(--npe-line); border-radius: 8px; font-size: 0.88em; line-height: 1.55; white-space: pre-wrap; }
.npe-list { margin: 0.55em 0; padding-left: 1.5em; }
.npe-list li { margin: 0.35em 0; }
.npe-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); column-gap: 20px; align-items: start; }
.npe-pair > * { margin: 0; }
.npe-pair { margin: 0.55em 0; }
.npe-src { color: var(--npe-fg); }
.npe-tgt { color: var(--npe-fg); }
.npe-pair > .npe-tgt { color: color-mix(in srgb, var(--npe-fg) 82%, var(--npe-muted)); }
.npe-blockquote.npe-pair, .npe-pair > .npe-blockquote { padding-left: 0; border-left: 0; }
.npe-pair:has(> .npe-blockquote) { padding-left: 0; }
.npe-tgt-head { font-weight: 600; }
.npe-missing { color: var(--npe-muted); font-size: 0.82em; }
.npe-badge { display: inline-block; margin-left: 0.4em; padding: 0 0.45em; border: 1px solid var(--npe-line); border-radius: 4px; color: var(--npe-muted); font-size: 0.72em; line-height: 1.6; vertical-align: 0.1em; }
.is-untranslated > .npe-src { color: color-mix(in srgb, var(--npe-fg) 80%, var(--npe-muted)); }
.npe-foot { margin-top: 40px; padding-top: 14px; border-top: 1px solid var(--npe-line); color: var(--npe-muted); font-size: 0.82em; }
@media (max-width: 720px) {
  body { font-size: 16px; }
  .npe-wrap { padding: 18px 15px 72px; }
  .npe-pair { grid-template-columns: minmax(0, 1fr); row-gap: 0.25em; }
  .npe-toc ol { columns: 1; }
}
@media print {
  :root { color-scheme: light; --npe-bg: #ffffff; --npe-fg: #000000; --npe-muted: #444444; --npe-line: #bbbbbb; --npe-card: #ffffff; }
  body { background: #ffffff; color: #000000; font-size: 11pt; }
  .npe-wrap { max-width: none; padding: 0; }
  .npe-toc { display: none; }
  .npe-sec { break-before: auto; }
  .npe-sec-title { break-after: avoid; }
  .npe-pair { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  a { color: inherit; text-decoration: none; }
}
`;

/**
 * 生成单文件离线 HTML。
 *
 * @param options.ebook - 归一后的电子书（`title / author / sections / script`）。
 * @param options.translations - `Map<节号, Map<块下标, 译文>>`。
 * @param options.mode - `bilingual` / `translation` / `original`。
 * @param options.generatedAt - ISO 时间（写进页脚；测试传固定值可得确定性输出）。
 * @returns HTML 字符串。
 */
export function buildExportHtml({
  ebook, translations = new Map(), mode = 'bilingual', generatedAt = new Date().toISOString(),
} = {}) {
  const safeMode = EXPORT_MODES.includes(mode) ? mode : 'bilingual';
  const title = String(ebook?.title ?? '').trim() || '未命名';
  const author = String(ebook?.author ?? '').trim();
  const sections = Array.isArray(ebook?.sections) ? ebook.sections : [];
  const lang = safeMode === 'original' ? 'en' : 'zh-CN';

  const toc = sections.map((section, index) => {
    const n = index + 1;
    const label = String(section?.title ?? '').trim() || `第 ${n} 节`;
    return `<li><a href="#s${n}">${escapeHtml(label)}</a></li>`;
  }).join('');

  const body = sections.map((section, index) => {
    const n = index + 1;
    const zh = translationMapOf(translations, n);
    const label = String(section?.title ?? '').trim() || `第 ${n} 节`;
    const blocks = Array.isArray(section?.blocks) ? section.blocks : [];
    const head = needsSectionTitle(section)
      ? `<h2 class="npe-sec-title">${escapeHtml(label)}</h2>`
      : '';
    const content = renderBlocksHtml(blocks, zh, safeMode);
    return `<section class="npe-sec" id="s${n}" data-section="${n}">\n${head}\n${content}\n</section>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="referrer" content="no-referrer">
<meta name="generator" content="dsh-npie-reader">
<title>${escapeHtml(title)}${safeMode === 'bilingual' ? ' · 双语对照' : safeMode === 'translation' ? ' · 译文' : ''}</title>
<style>${EXPORT_CSS}</style>
</head>
<body>
<div class="npe-wrap">
<header class="npe-head">
<h1>${escapeHtml(title)}</h1>
${author === '' ? '' : `<p class="npe-byline">${escapeHtml(author)}</p>`}
<p class="npe-summary">${escapeHtml(`${MODE_LABEL[safeMode]} · ${summaryLine(ebook, translations, safeMode)}`)}</p>
</header>
<details class="npe-toc" open>
<summary>目录（${sections.length} 节）</summary>
<ol>${toc}</ol>
</details>
<main>
${body}
</main>
<footer class="npe-foot">由 dsh-npie-reader（澄境 · Limina）离线导出 · ${escapeHtml(generatedAt.slice(0, 10))} · 单文件、不依赖网络</footer>
</div>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** 转义会被 Markdown 当成块级语法的行首字符（书文里的 `# ` / `- ` 应显示为文字）。 */
function mdLine(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line
      .replace(/^(\s*)(#{1,6}\s|>\s?|[-+*]\s|\d+\.\s)/, '$1\\$2')
      .replace(/\|/g, '\\|'))
    .join('\n');
}

/** 一段译文写成 Markdown 引用块（多行每行都带 `> `）。 */
function mdQuote(text, prefix = '') {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => `${prefix}> ${mdLine(line)}`.trimEnd())
    .join('\n');
}

/** 代码块围栏：比正文里最长的反引号串多一位。 */
function mdFence(text) {
  const runs = String(text ?? '').match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${String(text ?? '').replace(/\r\n?/g, '\n')}\n${fence}`;
}

/**
 * 生成 Markdown 成品（双语对照 / 纯译文 / 纯原文）。
 */
export function buildExportMarkdown({
  ebook, translations = new Map(), mode = 'bilingual',
} = {}) {
  const safeMode = EXPORT_MODES.includes(mode) ? mode : 'bilingual';
  const title = String(ebook?.title ?? '').trim() || '未命名';
  const author = String(ebook?.author ?? '').trim();
  const sections = Array.isArray(ebook?.sections) ? ebook.sections : [];
  const out = [`# ${mdLine(title)}`];
  if (author !== '') out.push(`*${mdLine(author)}*`);
  out.push(`> ${MODE_LABEL[safeMode]} · ${summaryLine(ebook, translations, safeMode)}`);

  sections.forEach((section, index) => {
    const n = index + 1;
    const zh = translationMapOf(translations, n);
    const label = String(section?.title ?? '').trim() || `第 ${n} 节`;
    const blocks = Array.isArray(section?.blocks) ? section.blocks : [];
    const needs = new Set(blockSegments(blocks).map(segment => segment.id));
    out.push('', `## ${mdLine(label)}`);
    blocks.forEach((block, b) => {
      const text = String(block?.x ?? '');
      if (text.trim() === '') return;
      const kind = String(block?.k ?? 'p');
      const mustTranslate = needs.has(b);
      const zhText = kind === 'pre' ? '' : zhOf(zh, b);
      if (kind === 'pre') {
        out.push('', mdFence(text));
        return;
      }
      if (safeMode === 'original') {
        out.push('', mdLine(text));
        return;
      }
      if (safeMode === 'translation') {
        if (mustTranslate && zhText !== '') out.push('', mdLine(zhText));
        else out.push('', `${mdLine(text)}${mustTranslate ? ' *（未译）*' : ''}`);
        return;
      }
      // bilingual：原文一段，译文一段引用块
      const prefix = kind === 'li' ? '  ' : '';
      const srcPrefix = kind === 'li' ? '- ' : kind === 'q' ? '> ' : '';
      out.push('', `${srcPrefix}${mdLine(text)}`);
      if (!mustTranslate) return;
      if (zhText !== '') out.push('', mdQuote(zhText, prefix));
      else out.push('', `${prefix}> *（未译）*`);
    });
  });

  out.push('', '---', '', '*由 dsh-npie-reader（澄境 · Limina）离线导出*', '');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// 文件名与参数校验
// ---------------------------------------------------------------------------

/** 把书名变成安全的文件名（去路径分隔符与控制字符，限长）。 */
export function safeBookName(title) {
  const cleaned = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return cleaned === '' ? 'book' : cleaned;
}

/** 下载文件名：`书名-双语.html` / `书名-译文.epub` / `书名-原文.md`。 */
export function exportFilename(ebook, mode = 'bilingual', format = 'html') {
  const safeMode = EXPORT_MODES.includes(mode) ? mode : 'bilingual';
  const ext = EXT_OF[format] ?? 'html';
  const suffix = safeMode === 'bilingual' ? '双语' : safeMode === 'translation' ? '译文' : '原文';
  return `${safeBookName(ebook?.title)}-${suffix}.${ext}`;
}
