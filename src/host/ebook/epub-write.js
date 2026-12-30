/**
 * EPUB3 导出：把「块模型 + 译文」**原生打包**成一份可回读的 EPUB（零新依赖）。
 *
 * ★ 为什么自己写 ZIP 写入器：
 *   仓库硬规矩是「不借 node_modules」；读取 `zip.js` 已经只依赖 `node:zlib`，
 *   写入也只是同样的三样：CRC32、本地文件头、中央目录 + EOCD。
 *   `mimetype` 必须**第一项且不压缩**（EPUB 规范要求），否则部分阅读器直接判坏。
 *
 * ★ 为什么导出 EPUB 要能被 `parseEbook` 回读：
 *   插件自己就是阅读器。生成一份别家能开、自己打不开的文件，用户不会发现 ——
 *   只有测试里回读一遍（标题 / 作者 / 目录 / 节数 / 块文本一致）才钉得住。
 *
 * ★ 许可：结构参照 EPUB3 公开规范；思路参考 deusyu/translate-book（MIT）的
 *   「原生生成可回读电子书」，实现为本仓库重写。
 */
import { deflateRawSync } from 'node:zlib';
import {
  EXPORT_CSS, EXPORT_MODES, escapeXml, renderBlocksHtml, translationMapOf,
} from '../../bilingual-export.js';

/** ZIP 条目上限（导出的是自己生成的书，理论上不会超；防 bug 把内存吃满）。 */
export const EPUB_MAX_ENTRIES = 20_000;
export const EPUB_MAX_BYTES = 64 * 1024 * 1024;

let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE !== null) return CRC_TABLE;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  CRC_TABLE = table;
  return table;
}

/** 标准 CRC-32（IEEE 802.3）。 */
export function crc32(buffer) {
  const table = crcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date(0);
  const year = Math.max(1980, d.getUTCFullYear());
  const time = ((d.getUTCHours() & 0x1f) << 11)
    | ((d.getUTCMinutes() & 0x3f) << 5)
    | (Math.floor(d.getUTCSeconds() / 2) & 0x1f);
  const day = (((year - 1980) & 0x7f) << 9)
    | (((d.getUTCMonth() + 1) & 0x0f) << 5)
    | (d.getUTCDate() & 0x1f);
  return { time, day };
}

/**
 * 写一份 ZIP（只支持 stored / deflate，UTF-8 文件名）。
 *
 * @param entries - `[{ name, data, store?: boolean }]`，顺序即写入顺序。
 * @returns Buffer。
 */
export function writeZip(entries, { date = new Date() } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) throw new Error('writeZip: 没有条目');
  if (list.length > EPUB_MAX_ENTRIES) throw new Error('writeZip: 条目过多');
  const { time, day } = dosDateTime(date);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of list) {
    const name = String(entry.name ?? '').replace(/^\/+/, '');
    if (name === '' || name.includes('..')) throw new Error(`writeZip: 非法条目名 ${entry.name}`);
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const crc = crc32(raw);
    let method = 0;
    let payload = raw;
    if (entry.store !== true) {
      const deflated = deflateRawSync(raw, { level: 6 });
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }
  const cdSize = centrals.reduce((sum, item) => sum + item.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function pad3(n) {
  return String(n).padStart(3, '0');
}

function isoOf(generatedAt) {
  const d = generatedAt instanceof Date ? generatedAt : new Date(generatedAt ?? Date.now());
  if (Number.isNaN(d.getTime())) return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * 生成 EPUB3 的字节。
 *
 * @param options.ebook - 归一后的电子书。
 * @param options.translations - `Map<节号, Map<块下标, 译文>>`。
 * @param options.mode - `bilingual` / `translation` / `original`。
 * @param options.bookId - 稳定的书 id（写进 dc:identifier）。
 * @param options.generatedAt - ISO 时间（写进 dcterms:modified 与 ZIP 时间戳）。
 * @returns Buffer。
 */
export function buildEpub({
  ebook, translations = new Map(), mode = 'bilingual', bookId = '', generatedAt = new Date().toISOString(),
} = {}) {
  const safeMode = EXPORT_MODES.includes(mode) ? mode : 'bilingual';
  const title = String(ebook?.title ?? '').trim() || '未命名';
  const author = String(ebook?.author ?? '').trim();
  const sections = Array.isArray(ebook?.sections) ? ebook.sections : [];
  const lang = safeMode === 'original' ? 'en' : 'zh-CN';
  const modified = isoOf(generatedAt);
  const identifier = `urn:dsh-npie-reader:${String(bookId || 'book').replace(/[^A-Za-z0-9_-]/g, '') || 'book'}`;

  const entries = [];
  entries.push({ name: 'mimetype', data: 'application/epub+zip', store: true });
  entries.push({
    name: 'META-INF/container.xml',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`,
  });
  entries.push({ name: 'OEBPS/style.css', data: EXPORT_CSS });

  const manifestItems = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
  ];
  const spineItems = [];
  const navItems = [];
  const ncxPoints = [];

  sections.forEach((section, index) => {
    const n = index + 1;
    const label = String(section?.title ?? '').trim() || `第 ${n} 节`;
    const zh = translationMapOf(translations, n);
    const blocks = Array.isArray(section?.blocks) ? section.blocks : [];
    const content = renderBlocksHtml(blocks, zh, safeMode);
    const docTitle = escapeXml(`${label} — ${title}`);
    const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head>
<meta charset="utf-8"/>
<title>${docTitle}</title>
<link rel="stylesheet" type="text/css" href="../style.css"/>
</head>
<body>
<section class="npe-sec" id="s${n}" epub:type="chapter">
${content}
</section>
</body>
</html>
`;
    const file = `text/s${pad3(n)}.xhtml`;
    entries.push({ name: `OEBPS/${file}`, data: xhtml });
    manifestItems.push(`<item id="s${n}" href="${file}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`<itemref idref="s${n}"/>`);
    navItems.push(`<li><a href="${file}">${escapeXml(label)}</a></li>`);
    ncxPoints.push(
      `<navPoint id="nav-${n}" playOrder="${n}"><navLabel><text>${escapeXml(label)}</text></navLabel><content src="${file}"/></navPoint>`,
    );
  });

  entries.push({
    name: 'OEBPS/nav.xhtml',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head>
<meta charset="utf-8"/>
<title>目录</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
<nav epub:type="toc" id="toc">
<h1>目录</h1>
<ol>
${navItems.join('\n')}
</ol>
</nav>
</body>
</html>
`,
  });

  entries.push({
    name: 'OEBPS/toc.ncx',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head>
<meta name="dtb:uid" content="${escapeXml(identifier)}"/>
<meta name="dtb:depth" content="1"/>
<meta name="dtb:totalPageCount" content="0"/>
<meta name="dtb:maxPageNumber" content="0"/>
</head>
<docTitle><text>${escapeXml(title)}</text></docTitle>
<navMap>
${ncxPoints.join('\n')}
</navMap>
</ncx>
`,
  });

  entries.push({
    name: 'OEBPS/content.opf',
    data: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="${lang}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="book-id">${escapeXml(identifier)}</dc:identifier>
<dc:title>${escapeXml(title)}</dc:title>
<dc:language>${lang}</dc:language>
${author === '' ? '' : `<dc:creator>${escapeXml(author)}</dc:creator>`}
<meta property="dcterms:modified">${modified}</meta>
</metadata>
<manifest>
${manifestItems.join('\n')}
</manifest>
<spine toc="ncx">
${spineItems.join('\n')}
</spine>
</package>
`,
  });

  const buffer = writeZip(entries, { date: new Date(modified) });
  if (buffer.length > EPUB_MAX_BYTES) {
    const error = new Error(`导出的 EPUB 超过上限（${EPUB_MAX_BYTES} 字节）`);
    error.code = 'EBOOK_EXPORT_TOO_LARGE';
    throw error;
  }
  return buffer;
}
