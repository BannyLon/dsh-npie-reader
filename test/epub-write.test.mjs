/**
 * EPUB3 原生导出的往返判据。
 *
 * 钉的是六件「文件能下下来、却打不开或内容丢了」的事：
 *   1. `mimetype` 必须是 ZIP 第一项且 **stored（方法 0）**（EPUB 规范硬要求）；
 *   2. 生成的 EPUB 必须能被插件自己的 `parseEbook` 回读（标题 / 作者 / 目录 / 节数 / 文本）；
 *   3. 双语对照文本在回读后两段都在（原文与译文都进了章节 XHTML）；
 *   4. 书文里的脚本 / 标签在章节 XHTML 里是转义后的文本，不是可执行标签；
 *   5. ZIP 时间戳与 `dcterms:modified` 来自 `generatedAt`（确定性输出）；
 *   6. 译文缺失时保留原文并标「未译」，不让整段消失。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildEpub, crc32, writeZip } from '../src/host/ebook/epub-write.js';
import { readZip } from '../src/host/ebook/zip.js';
import { parseEbook } from '../src/host/ebook/index.js';

const generatedAt = '2026-12-30T12:00:00.000Z';

function sampleEbook() {
  return {
    title: 'A <Epub> & "Test"',
    author: 'Ann & Bob',
    script: 'latin',
    sections: [
      {
        title: 'Chapter <One>',
        chars: 100,
        blocks: [
          { k: 'h1', x: 'Chapter <One>' },
          { k: 'p', x: 'Hello <script>alert(1)</script> & world' },
          { k: 'p', x: 'Second paragraph.' },
          { k: 'pre', x: 'if (a < b) { x = 1; }' },
          { k: 'li', x: 'First item' },
          { k: 'p', x: '这一段本来就是中文。' },
        ],
      },
      {
        title: 'Second Chapter',
        chars: 12,
        blocks: [{ k: 'p', x: 'Untranslated tail.' }],
      },
    ],
  };
}

const translations = new Map([
  [1, new Map([[1, '你好，世界'], [2, '第二段。'], [4, '第一项']])],
]);

function build() {
  return buildEpub({
    ebook: sampleEbook(), translations, mode: 'bilingual', bookId: 'b-export-1', generatedAt,
  });
}

describe('ZIP 写入器', () => {
  it('crc32 符合标准向量（"123456789" → 0xcbf43926）', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  });

  it('writeZip：按条目顺序写入、UTF-8 文件名、store 条目不压缩', () => {
    const zip = writeZip([
      { name: 'mimetype', data: 'application/epub+zip', store: true },
      { name: 'a/中文.txt', data: 'x'.repeat(200), store: false },
    ], { date: new Date(generatedAt) });
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.equal(zip.readUInt16LE(8), 0, 'store 条目的 method 必须是 0');
    const nameLen = zip.readUInt16LE(26);
    assert.equal(zip.subarray(30, 30 + nameLen).toString('utf8'), 'mimetype');
    const read = readZip(zip);
    assert.ok(read.has('mimetype'));
    assert.equal(read.read('mimetype').toString('utf8'), 'application/epub+zip');
    assert.equal(read.read('a/中文.txt').toString('utf8'), 'x'.repeat(200));
  });

  it('拒绝非法条目名（空 / 含 ..）', () => {
    assert.throws(() => writeZip([{ name: '', data: 'x' }]));
    assert.throws(() => writeZip([{ name: '../evil', data: 'x' }]));
  });
});

describe('EPUB 结构', () => {
  const buffer = build();

  it('mimetype 是 ZIP 第一项、方法 0、内容正确', () => {
    assert.equal(buffer.readUInt32LE(0), 0x04034b50);
    assert.equal(buffer.readUInt16LE(8), 0);
    const nameLen = buffer.readUInt16LE(26);
    assert.equal(buffer.subarray(30, 30 + nameLen).toString('utf8'), 'mimetype');
    const extraLen = buffer.readUInt16LE(28);
    const dataAt = 30 + nameLen + extraLen;
    const size = buffer.readUInt32LE(18);
    assert.equal(buffer.subarray(dataAt, dataAt + size).toString('utf8'), 'application/epub+zip');
  });

  it('包含 container / OPF / nav / NCX / CSS / 每节 XHTML', () => {
    const zip = readZip(buffer);
    for (const name of [
      'META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx',
      'OEBPS/style.css', 'OEBPS/text/s001.xhtml', 'OEBPS/text/s002.xhtml',
    ]) {
      assert.ok(zip.has(name), `EPUB 里缺 ${name}`);
    }
    const opf = zip.read('OEBPS/content.opf').toString('utf8');
    assert.ok(opf.includes('<dc:title>A &lt;Epub&gt; &amp; &quot;Test&quot;</dc:title>'));
    assert.ok(opf.includes(`<meta property="dcterms:modified">${generatedAt.replace(/\.\d{3}Z$/, 'Z')}</meta>`));
    assert.ok(opf.includes('properties="nav"'));
    assert.ok(opf.includes('media-type="application/x-dtbncx+xml"'));
  });

  it('章节 XHTML 里的书文 / 译文都已转义（无未转义 script 标签）', () => {
    const zip = readZip(build());
    const xhtml = zip.read('OEBPS/text/s001.xhtml').toString('utf8');
    assert.ok(!xhtml.includes('<script>alert(1)</script>'));
    assert.ok(xhtml.includes('Hello &lt;script&gt;alert(1)&lt;/script&gt; &amp; world'));
    assert.ok(xhtml.includes('你好，世界'));
    assert.ok(xhtml.includes('第二段。'));
    // XML 可解析性：至少根元素与命名空间齐备
    assert.ok(xhtml.includes('xmlns="http://www.w3.org/1999/xhtml"'));
    assert.ok(xhtml.includes('xmlns:epub="http://www.idpf.org/2007/ops"'));
  });

  it('★ 回读往返：标题 / 作者 / 节数 / 目录 / 原文与译文文本都在', () => {
    const back = parseEbook(buffer, { ext: 'epub', fallbackTitle: 'fallback' });
    assert.equal(back.title, 'A <Epub> & "Test"');
    assert.equal(back.author, 'Ann & Bob');
    assert.equal(back.sections.length, 2);
    assert.deepEqual(back.sections.map(s => s.title), ['Chapter <One>', 'Second Chapter']);
    const text1 = back.sections[0].blocks.map(b => b.x).join('\n');
    assert.ok(text1.includes('Hello <script>alert(1)</script> & world'));
    assert.ok(text1.includes('你好，世界'));
    assert.ok(text1.includes('Second paragraph.'));
    assert.ok(text1.includes('第二段。'));
    assert.ok(text1.includes('这一段本来就是中文。'));
    assert.ok(text1.includes('if (a < b) { x = 1; }'));
    const text2 = back.sections[1].blocks.map(b => b.x).join('\n');
    assert.ok(text2.includes('Untranslated tail.'));
    assert.ok(back.toc.length >= 2);
  });

  it('译文缺失时保留原文并标「未译」', () => {
    const zip = readZip(build());
    const xhtml = zip.read('OEBPS/text/s002.xhtml').toString('utf8');
    assert.ok(xhtml.includes('Untranslated tail.'));
    assert.ok(xhtml.includes('未译'));
  });

  it('同一输入逐字节确定（ZIP 时间戳来自 generatedAt）', () => {
    assert.deepEqual(build(), build());
  });

  it('纯译文模式：章节里用译文替换正文', () => {
    const bufferPd = buildEpub({
      ebook: sampleEbook(), translations, mode: 'translation', bookId: 'b-export-1', generatedAt,
    });
    const back = parseEbook(bufferPd, { ext: 'epub', fallbackTitle: 'fallback' });
    const text = back.sections[0].blocks.map(b => b.x).join('\n');
    const tail = back.sections.at(-1).blocks.map(b => b.x).join('\n');
    assert.ok(text.includes('你好，世界'));
    assert.ok(!text.includes('Hello <script>alert(1)</script> & world'));
    assert.ok(tail.includes('Untranslated tail.'));
  });

  it('没有章节时仍能写出 ZIP（没有任何节时不会卡在写文件阶段）', () => {
    const empty = buildEpub({ ebook: { title: 'Empty', sections: [] }, generatedAt });
    assert.equal(empty.readUInt32LE(0), 0x04034b50);
    assert.ok(readZip(empty).has('OEBPS/content.opf'));
  });
});
