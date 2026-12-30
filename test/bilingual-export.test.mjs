/**
 * 离线成品导出（HTML / Markdown）的纯函数判据。
 *
 * 钉的是六件导出时**不会报错、只会悄悄错**的事：
 *   1. 书文 / 译文 / 标题全部转义（`<script>` 不许原样出现在成品里）；
 *   2. 成品**不带任何远程资源、没有脚本**，CSP 收窄到只允许内联样式；
 *   3. 译文按**块下标**贴回（跳过 `pre` 与中文块后不错位）；
 *   4. 未译段落保留原文并标「未译」，不空白、不伪造；
 *   5. 节标题不重复（切分后节标题通常就是第一块标题）；
 *   6. `pre` 永远不挂译文。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EXPORT_CSS, EXPORT_FORMATS, EXPORT_MODES, MAX_EXPORT_BYTES, buildExportHtml, buildExportMarkdown,
  escapeHtml, exportFilename, safeBookName, summarizeTranslations, translationMapOf,
} from '../src/bilingual-export.js';

const BLOCKS_ONE = [
  { k: 'h1', x: 'Chapter <One>' },
  { k: 'p', x: 'Hello <script>alert(1)</script> & "world"' },
  { k: 'p', x: 'Second paragraph.' },
  { k: 'pre', x: 'if (a < b) {\n  x = 1;\n}' },
  { k: 'li', x: 'First item' },
  { k: 'li', x: 'Second item' },
  { k: 'p', x: '这一段本来就是中文，不需要翻译。' },
];

function sampleEbook() {
  return {
    title: 'A <Book> & "Test"',
    author: 'Ann & Bob',
    script: 'latin',
    sections: [
      { title: 'Chapter <One>', chars: 300, blocks: BLOCKS_ONE },
      { title: 'Second Chapter', chars: 12, blocks: [{ k: 'p', x: 'Untranslated tail.' }] },
    ],
  };
}

function sampleTranslations() {
  return new Map([
    [1, new Map([
      [0, '第一章'],
      [1, '你好 <b>世界</b> & "大家"'],
      [2, '第二段。'],
      [4, '第一项'],
      [5, '第二项'],
      [3, '不应显示的代码译文'],
    ])],
  ]);
}

describe('转义与文件名', () => {
  it('escapeHtml 先换 & 再换尖括号，且剥掉控制字符', () => {
    assert.equal(escapeHtml('a & <b> "c" \'d\''), 'a &amp; &lt;b&gt; &quot;c&quot; &#39;d&#39;');
    assert.equal(escapeHtml('x\u0000y\u0007z'), 'xyz');
    assert.equal(escapeHtml(null), '');
  });

  it('文件名去掉路径分隔符与控制字符，空标题退回 book', () => {
    assert.equal(safeBookName('  a/b:c*d?e"f<g>h|i  '), 'a b c d e f g h i');
    assert.equal(safeBookName('   '), 'book');
    assert.equal(exportFilename({ title: '三体' }, 'bilingual', 'html'), '三体-双语.html');
    assert.equal(exportFilename({ title: 'Dune' }, 'translation', 'epub'), 'Dune-译文.epub');
    assert.equal(exportFilename({ title: 'Dune' }, 'original', 'md'), 'Dune-原文.md');
  });

  it('格式 / 读法 / 上限常量与路由白名单同源', () => {
    assert.deepEqual([...EXPORT_FORMATS], ['html', 'md', 'epub']);
    assert.deepEqual([...EXPORT_MODES], ['bilingual', 'translation', 'original']);
    assert.ok(MAX_EXPORT_BYTES >= 8 * 1024 * 1024);
    assert.match(EXPORT_CSS, /@media print/);
    assert.match(EXPORT_CSS, /prefers-color-scheme: dark/);
  });
});

describe('HTML 成品：双语对照', () => {
  const html = buildExportHtml({
    ebook: sampleEbook(), translations: sampleTranslations(), mode: 'bilingual',
    generatedAt: '2026-12-30T12:00:00.000Z',
  });

  it('书文 / 译文 / 书名全部转义，不带原始 script', () => {
    assert.ok(!html.includes('<script>alert(1)</script>'), '书里的 script 没被转义');
    assert.ok(!html.includes('<b>世界</b>'), '译文里的标签没被转义');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('A &lt;Book&gt; &amp; &quot;Test&quot;'));
    assert.ok(html.includes('你好 &lt;b&gt;世界&lt;/b&gt; &amp; &quot;大家&quot;'));
  });

  it('★ 无脚本、无远程资源，CSP 只允许内联样式', () => {
    assert.ok(!/<script\b/i.test(html), '成品里出现了脚本');
    assert.ok(!/(?:src|href)\s*=\s*["']https?:/i.test(html), '成品引用了远程资源');
    assert.ok(html.includes(`content="default-src 'none'; style-src 'unsafe-inline'"`));
    assert.ok(html.includes('<meta charset="utf-8">'));
    assert.ok(html.includes('@media print'));
  });

  it('节标题与第一块标题相同则不重复渲染', () => {
    const main = /<main>([\s\S]*?)<\/main>/.exec(html)?.[1] ?? '';
    assert.equal((main.match(/Chapter &lt;One&gt;/g) ?? []).length, 1,
      '同一个章节标题在正文里出现了两次');
    // 第二节的标题与首块不同（第二节只有一段 p），节标题要保留。
    assert.ok(html.includes('<h2 class="npe-sec-title">Second Chapter</h2>'));
  });

  it('★ 译文按块下标贴回：第 2 块译文贴在第 2 块，不因跳过 pre 而错位', () => {
    // 块 1 的译文「第二段。」必须出现在块 1 原文所在的那个 pair 里，
    // 且 pre（块 3）不带任何译文（即使缓存里混进了也不显示）。
    const pair1 = /data-block="1"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
    assert.ok(pair1.includes('Hello &lt;script&gt;') && pair1.includes('你好 &lt;b&gt;世界'));
    const pair2 = /data-block="2"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
    assert.ok(pair2.includes('Second paragraph.') && pair2.includes('第二段。'));
    assert.ok(!html.includes('不应显示的代码译文'), 'pre 块的译文漏进了成品');
    assert.ok(html.includes('<pre class="npe-pre">if (a &lt; b) {'));
  });

  it('列表项成组包在同一个 ul 里，每项都成对照', () => {
    assert.ok(html.includes('<ul class="npe-list">'));
    const list = /<ul class="npe-list">[\s\S]*?<\/ul>/.exec(html)?.[0] ?? '';
    assert.ok(list.includes('First item') && list.includes('第一项'));
    assert.ok(list.includes('Second item') && list.includes('第二项'));
  });

  it('未译段落保留原文并标「未译」；本来就是中文的块不标', () => {
    assert.ok(html.includes('Untranslated tail.'));
    const sec2 = /id="s2"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    assert.ok(sec2.includes('未译'), '未译段落没标「未译」');
    assert.ok(sec2.includes('is-untranslated'));
    const sec1 = /id="s1"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    const chineseBlock = /这一段本来就是中文[\s\S]{0,80}/.exec(sec1)?.[0] ?? '';
    assert.ok(!chineseBlock.includes('未译'), '本来就是中文的块不该标未译');
  });

  it('目录含两节，链接锚点与 section id 一致', () => {
    assert.ok(html.includes('<a href="#s1">Chapter &lt;One&gt;</a>'));
    assert.ok(html.includes('<a href="#s2">Second Chapter</a>'));
    assert.ok(html.includes('id="s1"') && html.includes('id="s2"'));
  });

  it('同一输入输出确定（时间固定时逐字节一致）', () => {
    const again = buildExportHtml({
      ebook: sampleEbook(), translations: sampleTranslations(), mode: 'bilingual',
      generatedAt: '2026-12-30T12:00:00.000Z',
    });
    assert.equal(again, html);
  });
});

describe('HTML 成品：纯译文 / 纯原文', () => {
  const ebook = sampleEbook();
  const translations = sampleTranslations();

  it('纯译文：有译文用译文当正文，未译保留原文并标未译，pre 保留原文', () => {
    const html = buildExportHtml({ ebook, translations, mode: 'translation' });
    assert.ok(html.includes('<h1 class="npe-h1" lang="zh-CN">第一章</h1>'));
    assert.ok(html.includes('你好 &lt;b&gt;世界&lt;/b&gt; &amp; &quot;大家&quot;'));
    assert.ok(html.includes('<p class="npe-p" lang="zh-CN">第二段。</p>'));
    assert.ok(html.includes('Untranslated tail. 未译') || /Untranslated tail\.[\s\S]{0,120}未译/.test(html));
    assert.ok(html.includes('<pre class="npe-pre">if (a &lt; b) {'));
    assert.ok(!html.includes('不应显示的代码译文'));
  });

  it('纯原文：完全不出现译文', () => {
    const html = buildExportHtml({ ebook, translations, mode: 'original' });
    assert.ok(html.includes('Hello &lt;script&gt;'));
    assert.ok(!html.includes('第二段。'));
    assert.ok(html.includes('仅原文'));
  });

  it('中文书 / 空书 / 无参数不抛，且仍给出完整文档骨架', () => {
    const html = buildExportHtml({ ebook: { title: '中文书', sections: [] }, mode: 'bilingual' });
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(html.includes('中文书'));
    const bare = buildExportHtml();
    assert.ok(bare.includes('未命名'));
  });
});

describe('Markdown 成品', () => {
  const ebook = sampleEbook();
  const translations = sampleTranslations();

  it('双语：原文一段 + 译文一段引用块；未译标出', () => {
    const md = buildExportMarkdown({ ebook, translations, mode: 'bilingual' });
    assert.ok(md.includes('# A <Book> & "Test"') || md.includes('# A <Book> & &quot;Test&quot;'));
    assert.ok(md.includes('## Chapter <One>'));
    assert.ok(md.includes('> 第二段。'));
    assert.ok(md.includes('> 第一项'));
    assert.ok(md.includes('*（未译）*'));
    assert.ok(md.includes('```\nif (a < b) {'));
  });

  it('纯译文：用译文替换正文；纯原文：不出现译文', () => {
    const zh = buildExportMarkdown({ ebook, translations, mode: 'translation' });
    assert.ok(zh.includes('你好 <b>世界</b>'));
    assert.ok(!zh.includes('Hello <script>'));
    const orig = buildExportMarkdown({ ebook, translations, mode: 'original' });
    assert.ok(orig.includes('Hello <script>'));
    assert.ok(!orig.includes('第二段。'));
  });

  it('书文里的 Markdown 语法字符在行首被转义（防止书文改写结构）', () => {
    const md = buildExportMarkdown({
      ebook: { title: 'T', sections: [{ title: 'S', blocks: [{ k: 'p', x: '# not a heading\n- not a list' }] }] },
      mode: 'original',
    });
    assert.ok(md.includes('\\# not a heading'));
    assert.ok(md.includes('\\- not a list'));
  });

  it('代码块围栏比正文里最长的反引号更长', () => {
    const md = buildExportMarkdown({
      ebook: { title: 'T', sections: [{ title: 'S', blocks: [{ k: 'pre', x: 'a ```` b' }] }] },
      mode: 'original',
    });
    assert.ok(md.includes('`````\na ```` b\n`````'));
  });
});

describe('统计与译文映射', () => {
  it('summarizeTranslations 按可翻块与已译块计数', () => {
    const stats = summarizeTranslations(sampleEbook(), sampleTranslations());
    // 第 1 节可翻块：0/1/2/4/5（pre 与中文块不送），第 2 节 1 块，共 6 块；译出 5 块。
    assert.equal(stats.translatableSections, 2);
    assert.equal(stats.translatedSections, 1);
    assert.equal(stats.translatableBlocks, 6);
    assert.equal(stats.translatedBlocks, 5);
  });

  it('translationMapOf 支持 Map 与普通对象（键是字符串也能取）', () => {
    assert.equal(translationMapOf(new Map([[1, new Map([[0, '甲']])]]), 1).get(0), '甲');
    const plain = translationMapOf({ 1: { 0: '乙' }, '2': { 3: '丙' } }, 2);
    assert.equal(plain.get(3), '丙');
    assert.equal(translationMapOf(null, 1), null);
  });
});
