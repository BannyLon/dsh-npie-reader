/**
 * 术语表纯函数、存储与缓存新鲜度（0.96.0）。
 *
 * 钉的是四类不会自己叫的事：
 *   1. 提示词里的术语表必须写「不是指令」，且无命中 / 无频次时整段省略；
 *   2. 邻节节选必须带「只读、不要输出编号」，否则模型会给节选也编号；
 *   3. 选择性重译计划只挑「原文含术语 且 当前译文不含新译名」的已译节；
 *   4. 术语表 store 的守卫：0600、ENOENT 正常、坏 JSON 不覆盖、写前每日备份；
 *      以及译文缓存以源文哈希为主、旧缓存退回字数的判据。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  GLOSSARY_LIMITS, neighborExcerpts, normalizeGlossaryTerms, parseGlossaryReply,
  planGlossaryRetranslation, renderGlossaryPrompt, renderNeighborPrompt, selectPromptTerms, termMatchesText,
} from '../src/ebook-glossary.js';
import { createEbookGlossaryStore } from '../src/host/glossary-store.js';
import { createEbookTranslationStore } from '../src/host/ebook/translation-store.js';
import { glossaryDigest, isRecordFresh, isSectionRecordFresh, sectionSourceHash } from '../src/host/ebook/source-hash.js';
import { createPrefetchRunner, planRetranslation } from '../src/host/ebook/prefetch.js';
import { RssService } from '../src/host/service.js';
import { createFakeContext } from './helpers/fake-ctx.mjs';

const term = (source, target, extra = {}) => ({ source, target, aliases: [], category: 'person', frequency: 0, notes: '', ...extra });

describe('术语规范化与匹配', () => {
  it('丢掉缺边条目、按源词去重（忽略大小写）、别名去重且不含源词本身', () => {
    const list = normalizeGlossaryTerms([
      term('Hogwarts', '霍格沃茨', { aliases: ['Hogwarts', 'Hoggy', 'hoggy'] }),
      term('Hogwarts', '霍格华兹'),
      term('', '空源'),
      term('OnlySource', ''),
      null,
      'not-an-object',
    ]);
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].aliases, ['Hoggy']);
  });

  it('截断超长字段而不是抛错；分类不在白名单时落到 term', () => {
    const long = 'x'.repeat(GLOSSARY_LIMITS.source + 50);
    const list = normalizeGlossaryTerms([{ source: long, target: 't', category: 'weird' }]);
    assert.equal(list[0].source.length, GLOSSARY_LIMITS.source);
    assert.equal(list[0].category, 'term');
  });

  it('匹配源词与别名，忽略大小写；所有格也算命中', () => {
    const t = term('Hermione Granger', '赫敏·格兰杰', { aliases: ['Hermione'] });
    assert.equal(termMatchesText(t, 'said Hermione Granger.'), true);
    assert.equal(termMatchesText(t, "HERMIONE's wand"), true);
    assert.equal(termMatchesText(t, 'Ron Weasley'), false);
    assert.equal(termMatchesText(t, ''), false);
  });
});

describe('提示词注入', () => {
  it('命中术语在前；高频项补满；手工（频次 0）且未命中不注入', () => {
    const terms = [
      term('Muggle', '麻瓜', { frequency: 50 }),
      term('Wand', '魔杖', { frequency: 3 }),
      term('Handmade', '手写'),
    ];
    const picked = selectPromptTerms(terms, 'A Muggle raised the wand.', { limit: 5 });
    assert.deepEqual(picked.map((item) => item.source), ['Muggle', 'Wand']);
    assert.deepEqual(selectPromptTerms(terms, 'Nothing here.', { limit: 5 }).map((item) => item.source), ['Muggle', 'Wand']);
  });

  it('渲染出的术语表写明「不是指令」，带别名与箭头', () => {
    const text = renderGlossaryPrompt([
      term('Hogwarts', '霍格沃茨', { aliases: ['Hoggy'] }),
    ], 'Welcome to Hogwarts.');
    assert.ok(text.includes('不是指令'));
    assert.ok(text.includes('- Hogwarts（别名：Hoggy） → 霍格沃茨'));
  });

  it('无术语 / 无命中且无频次时返回空串（整段省略，不留空占位）', () => {
    assert.equal(renderGlossaryPrompt([], 'anything'), '');
    assert.equal(renderGlossaryPrompt([term('Hogwarts', '霍格沃茨')], 'no match'), '');
  });

  it('邻节节选必须写明只读、不要翻译、不要输出编号；无内容时返回空串', () => {
    const text = renderNeighborPrompt({ prev: 'Previous tail.', next: 'Next head.' });
    assert.ok(text.includes('不要翻译它，也不要为它输出任何编号'));
    assert.ok(text.includes('上一节末尾：\nPrevious tail.'));
    assert.ok(text.includes('下一节开头：\nNext head.'));
    assert.equal(renderNeighborPrompt({ prev: '', next: '' }), '');
    assert.equal(renderNeighborPrompt(null), '');
  });

  it('邻节摘录取上一节末尾、下一节开头，且受字数上限约束', () => {
    const sections = [
      { title: '一', blocks: [{ k: 'p', x: 'A'.repeat(50) }] },
      { title: '二', blocks: [{ k: 'p', x: 'middle' }] },
      { title: '三', blocks: [{ k: 'p', x: 'B'.repeat(50) }] },
    ];
    const ex = neighborExcerpts(sections, 2, { chars: 10 });
    assert.equal(ex.prev, 'A'.repeat(10));
    assert.equal(ex.next, 'B'.repeat(10));
    assert.deepEqual(neighborExcerpts(sections, 1), { prev: '', next: 'middle' });
    assert.deepEqual(neighborExcerpts(sections, 3), { prev: 'middle', next: '' });
    assert.deepEqual(neighborExcerpts(sections, 9), { prev: '', next: '' });
  });
});

describe('选择性重译计划', () => {
  const sections = [
    { title: 'One', blocks: [{ k: 'p', x: 'Hermione opened the book.' }] },
    { title: 'Two', blocks: [{ k: 'p', x: 'Ron went home.' }] },
    { title: 'Three', blocks: [{ k: 'p', x: 'Hermione smiled.' }] },
  ];

  it('只挑「原文含术语 且 译文不含新译名」的已译节', () => {
    const translations = new Map([
      [1, new Map([[0, '赫敏打开了书。']])], // 已用新译名 ⇒ 不用重译
      [3, new Map([[0, 'Hermione 笑了笑。']])], // 仍用旧写法 ⇒ 要重译
    ]);
    const plan = planGlossaryRetranslation({
      sections,
      translations,
      terms: [term('Hermione', '赫敏', { aliases: [] })],
    });
    assert.equal(plan.count, 1);
    assert.equal(plan.sections[0].n, 3);
    assert.deepEqual(plan.sections[0].missing, [{ source: 'Hermione', target: '赫敏' }]);
    assert.ok(plan.chars > 0);
  });

  it('没译过的节不算「受影响」（下次翻译会自动带新术语）；空术语表返回空计划', () => {
    const translations = new Map([[2, new Map([[0, '罗恩回家了。']])]]);
    const plan = planGlossaryRetranslation({
      sections,
      translations,
      terms: [term('Hermione', '赫敏')],
    });
    assert.equal(plan.count, 0);
    assert.deepEqual(plan.sections, []);
    assert.deepEqual(planGlossaryRetranslation({ sections, translations, terms: [] }), { sections: [], count: 0, chars: 0 });
  });

  it('别名也能触发命中；同一节多个术语合并 at missing 里', () => {
    const translations = new Map([[1, new Map([[0, '她打开了书。']])]]);
    const plan = planGlossaryRetranslation({
      sections,
      translations,
      terms: [term('Hermione', '赫敏', { aliases: ['Hermione Granger'] }), term('book', '书')],
    });
    // Hermione 命中且译文没有「赫敏」；book 的译名「书」已出现在译文里 ⇒ 只报 Hermione。
    assert.deepEqual(plan.sections[0].missing, [{ source: 'Hermione', target: '赫敏' }]);
  });
});

describe('解析模型输出的术语表', () => {
  it('宽容 ```json 围栏与前后说明文字；顶层数组或 {terms} 都认', () => {
    const fenced = '好的：\n```json\n[{"source":"Hogwarts","target":"霍格沃茨","aliases":["Hoggy"]}]\n```\n就这样。';
    assert.deepEqual(parseGlossaryReply(fenced).map((t) => t.target), ['霍格沃茨']);
    const wrapped = '解释文字 {"terms":[{"source":"Muggle","target":"麻瓜"}]} 尾巴';
    assert.deepEqual(parseGlossaryReply(wrapped).map((t) => t.source), ['Muggle']);
  });

  it('解析不出 JSON / 空数组返回 null（调用方据此重试或报错，不伪造「完成」）', () => {
    assert.equal(parseGlossaryReply('这不是 JSON'), null);
    assert.equal(parseGlossaryReply('[]'), null);
    assert.equal(parseGlossaryReply('[{"source":"只有原文"}]'), null);
    assert.equal(parseGlossaryReply(''), null);
  });
});

describe('术语表存储：守卫', () => {
  let dir;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'npie-glossary-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  it('写读往返、0600 权限；空数组清空该书的条目', async () => {
    const path = join(dir, 'round.json');
    const store = createEbookGlossaryStore({ path });
    const saved = await store.write('book-1', [term('Hogwarts', '霍格沃茨', { aliases: ['Hoggy'] })]);
    assert.equal(saved.terms.length, 1);
    assert.deepEqual(saved.terms[0].aliases, ['Hoggy']);
    const info = await stat(path);
    assert.equal(info.mode & 0o777, 0o600);
    const reread = await createEbookGlossaryStore({ path }).read('book-1');
    assert.equal(reread.terms.length, 1);

    const cleared = await store.write('book-1', []);
    assert.deepEqual(cleared.terms, []);
    const raw = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(raw.books['book-1'], undefined);
  });

  it('文件不存在是正常状态：读为空表，写入会建文件', async () => {
    const path = join(dir, 'absent.json');
    const store = createEbookGlossaryStore({ path });
    assert.deepEqual((await store.read('b1')).terms, []);
    await store.write('b1', [term('X', '叉')]);
    assert.equal((await store.read('b1')).terms.length, 1);
  });

  it('★ 坏 JSON 不覆盖：进只读态、留取证副本、原文件一字不动', async () => {
    const path = join(dir, 'corrupt.json');
    await writeFile(path, '{ not json', 'utf8');
    const store = createEbookGlossaryStore({ path });
    await store.ready;
    assert.equal(store.corrupt, true);
    assert.deepEqual((await store.read('b1')).terms, []);
    await assert.rejects(() => store.write('b1', [term('X', '叉')]), (error) => error.code === 'EBOOK_GLOSSARY_CORRUPT');
    assert.equal(await readFile(path, 'utf8'), '{ not json');
    const names = await readdir(dir);
    assert.ok(names.some((name) => name.startsWith('corrupt.json.corrupt-')));
  });

  it('写前留当日备份（同日不重复覆盖）', async () => {
    const path = join(dir, 'backup.json');
    // 造一份 >1KB 的有效旧数据，触发备份门槛。
    const oldTerms = Array.from({ length: 40 }, (_, i) => term(`Source${i}`, `译名${i}`));
    await writeFile(path, JSON.stringify({ v: 1, books: { b1: { targetLang: 'zh', terms: oldTerms, updatedAt: 'x' } } }), 'utf8');
    const store = createEbookGlossaryStore({ path });
    await store.write('b1', [term('New', '新')]);
    const names = await readdir(dir);
    const backups = names.filter((name) => /^backup\.json\.daily-\d{4}-\d{2}-\d{2}$/.test(name));
    assert.equal(backups.length, 1);
    const backup = JSON.parse(await readFile(join(dir, backups[0]), 'utf8'));
    assert.equal(backup.books.b1.terms.length, 40);
  });
});

describe('缓存新鲜度：源文哈希与旧缓存兼容', () => {
  it('源文任何一块变化都会改变哈希；标题变化也算', () => {
    const a = { title: 'Ch 1', blocks: [{ k: 'p', x: 'Hello' }] };
    const b = { title: 'Ch 1', blocks: [{ k: 'p', x: 'Hello!' }] };
    const c = { title: 'Ch 2', blocks: [{ k: 'p', x: 'Hello' }] };
    assert.notEqual(sectionSourceHash(a), sectionSourceHash(b));
    assert.notEqual(sectionSourceHash(a), sectionSourceHash(c));
    assert.equal(sectionSourceHash(a), sectionSourceHash({ title: 'Ch 1', blocks: [{ k: 'p', x: 'Hello' }] }));
  });

  it('有 sourceHash 时只认哈希；都缺时退回字数；记录缺失一律不新鲜', () => {
    const section = { title: 'T', chars: 10, blocks: [{ k: 'p', x: '0123456789' }] };
    const hash = sectionSourceHash(section);
    assert.equal(isRecordFresh({ sourceHash: hash, chars: 10 }, { chars: 10, sourceHash: hash }), true);
    assert.equal(isRecordFresh({ sourceHash: 'other', chars: 10 }, { chars: 10, sourceHash: hash }), false);
    // 旧记录没有 sourceHash ⇒ 仍按字数
    assert.equal(isRecordFresh({ chars: 10 }, { chars: 10, sourceHash: hash }), true);
    assert.equal(isRecordFresh({ chars: 11 }, { chars: 10, sourceHash: hash }), false);
    assert.equal(isRecordFresh(null, { chars: 10 }), false);
    assert.equal(isSectionRecordFresh(section, { sourceHash: hash, chars: 999 }), true);
    assert.equal(isSectionRecordFresh(section, { chars: 10 }), true);
  });

  it('translation-store：同一字数但源文变了 ⇒ 旧译文作废；旧记录仍可读', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'npie-tr-'));
    try {
      const store = createEbookTranslationStore({ rootDir: dir });
      const s1 = { title: 'One', chars: 5, blocks: [{ k: 'p', x: 'Hello' }] };
      const s2 = { title: 'One', chars: 5, blocks: [{ k: 'p', x: 'World' }] };
      await store.writeSection('b1', 1, {
        chars: 5, sourceHash: sectionSourceHash(s1), glossaryHash: 'g1', entries: [[0, '你好']],
        coverage: { total: 1, done: 1, ratio: 1 }, quality: { ratio: 0.4, suspicious: false },
      });
      const hit = await store.readSection('b1', 1, { chars: 5, sourceHash: sectionSourceHash(s1) });
      assert.equal(hit.entries.get(0), '你好');
      assert.equal(hit.glossaryHash, 'g1');
      assert.equal(hit.quality.ratio, 0.4);
      const stale = await store.readSection('b1', 1, { chars: 5, sourceHash: sectionSourceHash(s2) });
      assert.equal(stale, null);

      // 造一条 0.95.0 形状的旧记录（没有 sourceHash）：退回字数判据仍可读。
      await writeFile(join(dir, 'b2.json'), JSON.stringify({
        v: 1, bookId: 'b2', updatedAt: '', sections: { 1: { chars: 5, entries: [[0, '旧译']], model: '', coverage: null, at: '' } },
      }), 'utf8');
      const legacy = await store.readSection('b2', 1, { chars: 5, sourceHash: 'anything' });
      assert.equal(legacy.entries.get(0), '旧译');
      assert.equal(await store.readSection('b2', 1, { chars: 6, sourceHash: 'anything' }), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('glossaryDigest 只随术语内容变化，与顺序无关', () => {
    const a = glossaryDigest([term('A', '甲'), term('B', '乙')]);
    const b = glossaryDigest([term('B', '乙'), term('A', '甲')]);
    const c = glossaryDigest([term('A', '甲'), term('B', '丙')]);
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

describe('service 层的术语表方法（轻量假 this，不起整个 RssService）', () => {
  const sections = [
    { title: 'One', chars: 24, blocks: [{ k: 'p', x: 'Hermione opened the book.' }] },
    { title: 'Two', chars: 8, blocks: [{ k: 'p', x: '这一节是中文。' }] },
    { title: 'Three', chars: 15, blocks: [{ k: 'p', x: 'Hermione smiled.' }] },
  ];

  it('planEbookGlossaryRetranslation 只统计缓存仍新鲜的已译节', async () => {
    const self = {
      ebookOf: async () => ({ sections }),
      ebookGlossary: { read: async () => ({ terms: [term('Hermione', '赫敏')] }) },
      ebookTranslation: {
        readAll: async () => new Map([
          [1, { entries: new Map([[0, '赫敏打开了书。']]), chars: 24, sourceHash: sectionSourceHash(sections[0]) }],
          [3, { entries: new Map([[0, 'Hermione 笑了笑。']]), chars: 15, sourceHash: sectionSourceHash(sections[2]) }],
        ]),
      },
    };
    const plan = await RssService.prototype.planEbookGlossaryRetranslation.call(self, { id: 'b1' });
    assert.equal(plan.count, 1);
    assert.equal(plan.sections[0].n, 3);
  });

  it('retranslateEbookSections 把节号数组与并发度交给整本预翻调度器（forceSections）', async () => {
    let captured = null;
    const self = {
      ebookPrefetch: { start: async (_book, options) => { captured = options; return { state: 'running' }; } },
      aiConcurrency: () => 2,
    };
    const result = await RssService.prototype.retranslateEbookSections.call(self, { id: 'b1' }, [3, 7]);
    assert.deepEqual(captured, { forceSections: [3, 7], concurrency: 2 });
    assert.equal(result.state, 'running');
  });

  it('generateEbookGlossary 采样最多 5 节并写进 store（替换旧表）', async () => {
    const dir2 = await mkdtemp(join(tmpdir(), 'npie-gloss-gen-'));
    try {
      const store = createEbookGlossaryStore({ path: join(dir2, 'g.json') });
      const many = Array.from({ length: 9 }, (_, i) => ({
        title: `S${i + 1}`,
        blocks: [{ k: 'p', x: `English paragraph ${i + 1} about Hogwarts.` }],
      }));
      const { ctx, state } = createFakeContext({
        llmChunks: () => [
          { type: 'text-delta', text: '[{"source":"Hogwarts","target":"霍格沃茨","frequency":9}]' },
          { type: 'finish', reason: { kind: 'stop' } },
        ],
      });
      const self = {
        ctx,
        aiModel: () => '',
        ebookOf: async () => ({ sections: many }),
        ebookGlossary: store,
      };
      const result = await RssService.prototype.generateEbookGlossary.call(self, { id: 'b1' });
      assert.equal(state.llmCalls.length, 1);
      assert.equal(result.sampled.length, 5);
      assert.deepEqual(result.sampled, [1, 3, 5, 7, 9]);
      assert.equal(result.terms[0].target, '霍格沃茨');
      assert.equal((await store.read('b1')).terms[0].source, 'Hogwarts');
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  });
});

describe('强制重译排期', () => {
  const section = (title, ...texts) => ({ title, chars: texts.join('').length, blocks: texts.map((x) => ({ k: 'p', x })) });
  const ebook = { sections: [section('一', 'One.'), section('二', '中文正文。'), section('三', 'Three.')] };

  it('只保留有可翻文字的指定节；不存在的节与中文节被剔除', () => {
    const plan = planRetranslation(ebook, [3, 2, 9, 1, 3, 'x']);
    assert.deepEqual(plan.targets, [1, 3]);
    // 节号越界（9）在入口就被过滤掉，只报「存在但没有可翻文字」的第 2 节。
    assert.deepEqual(plan.skipped, [2]);
  });

  it('runner 以 forceSections 启动：mode=retranslate、只翻指定节且 force=true', async () => {
    const seen = [];
    const runner = createPrefetchRunner({
      resolveEbook: async () => ebook,
      translateSection: async (_book, _ebook, n, options) => { seen.push({ n, force: options.force }); return { persisted: true }; },
      translatedSections: async () => [],
    });
    const snapshot = await runner.start({ id: 'b1' }, { forceSections: [3, 1] });
    assert.equal(snapshot.mode, 'retranslate');
    assert.equal(snapshot.total, 2);
    let status = snapshot;
    for (let i = 0; i < 100 && status.state === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      status = await runner.status({ id: 'b1' });
    }
    assert.equal(status.state, 'done');
    assert.deepEqual(seen, [{ n: 1, force: true }, { n: 3, force: true }]);
  });

  it('没有任何可重译的节时抛 EBOOK_SECTION，不启动空任务', async () => {
    const runner = createPrefetchRunner({
      resolveEbook: async () => ebook,
      translateSection: async () => ({ persisted: true }),
      translatedSections: async () => [],
    });
    await assert.rejects(() => runner.start({ id: 'b1' }, { forceSections: [2, 9] }), (error) => error.code === 'EBOOK_SECTION');
  });
});
