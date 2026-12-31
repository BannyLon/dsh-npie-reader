/**
 * 模型调用的有界并发（0.97.0）。
 *
 * 钉五件事：
 *   1. `runBounded` 同时最多 k 个、错误按 index 返回、支持运行中降级、取消后不再领任务；
 *   2. 文章分块并发 2：同时在飞 ≤ 2，且**结果与串行逐字相同**（合并按编号，乱序完成不影响）；
 *   3. 首批失败（还没有任何成功结果之前）⇒ 立刻中止兄弟请求、不再发后面的批；
 *   4. 撞到 `RATE_LIMIT` ⇒ 剩下的批退回串行（不再同时发两个）；
 *   5. 电子书节内分块与整本预翻的节级并发同样有界且不破坏进度语义；设置项默认开、可关。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  AI_CONCURRENCY_MAX, AI_PARALLEL_CONCURRENCY, normalizeConcurrency, runBounded,
} from '../src/host/concurrency.js';
import { generateEbookSectionTranslation, generateStructuredTranslation } from '../src/host/ai.js';
import { createPrefetchRunner } from '../src/host/ebook/prefetch.js';
import { READING_DEFAULTS, validateSettings } from '../src/reading-settings.js';
import { createFakeContext } from './helpers/fake-ctx.mjs';
import { loadHostBundle } from './helpers/host-bundle.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 造一个最小 ctx：`llm.stream` 交给 `handler`，并记录同时在飞的峰值与事件顺序。 */
function makeLlmCtx(handler) {
  const calls = [];
  const events = [];
  let active = 0;
  let peak = 0;
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      }
      return undefined;
    },
    llm: {
      stream(request) {
        const index = calls.length;
        calls.push(request);
        active += 1;
        peak = Math.max(peak, active);
        events.push({ type: 'start', index, active });
        const stream = (async function* () {
          try {
            yield* handler(request, index);
          } finally {
            active -= 1;
            events.push({ type: 'end', index, active });
          }
        })();
        return stream;
      },
    },
  };
  return { ctx, calls, events, peak: () => peak };
}

/** 从请求里取出用户正文（`messages` 的 user 那条，content 是数组）。 */
function userTextOf(request) {
  const message = request.messages.find((item) => item.role === 'user');
  const content = message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part) => part?.text ?? '').join('') : '';
}

function idsOf(request) {
  return [...userTextOf(request).matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1]));
}

/** 假模型：把本批编号原样回成 `[n] 译n`。 */
function* echoChunks(request) {
  const ids = idsOf(request);
  yield { type: 'text-delta', text: ids.map((id) => `[${id}] 译${id}`).join('\n') };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

/** 一篇够长、能切成多批的文章（批大小由 `chunking.maxChars` 控制）。 */
function longArticle(paragraphs = 14) {
  const body = Array.from({ length: paragraphs }, (_, index) => (
    `<p>Paragraph ${index + 1}. ${'The committee reviewed the proposal and noted several assumptions. '.repeat(6)}</p>`
  )).join('\n');
  return { title: 'Title', url: 'https://example.org/long', html: `<h1>Title</h1>${body}` };
}

describe('runBounded：有界并发调度', () => {
  it('同时最多 k 个；worker 抛错按 index 升序返回，不打断其他项', async () => {
    let active = 0;
    let peak = 0;
    const finished = [];
    const errors = await runBounded([0, 1, 2, 3, 4], async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await delay(10);
      active -= 1;
      finished.push(item);
      if (item === 3) throw new Error('bad-3');
      if (item === 1) throw new Error('bad-1');
    }, { concurrency: 2 });
    assert.equal(peak, 2);
    assert.equal(finished.length, 5, '一项抛错不该让后面的项不跑');
    assert.deepEqual(errors.map((entry) => entry.index), [1, 3]);
    assert.deepEqual(errors.map((entry) => entry.error.message), ['bad-1', 'bad-3']);
  });

  it('★ 并发度可传函数并在运行中降级：降级后多余的 worker 不再领新任务', async () => {
    let active = 0;
    let peak = 0;
    let limit = 2;
    const startsAfterDrop = [];
    await runBounded([0, 1, 2, 3, 4], async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      if (item === 1) limit = 1;
      if (item >= 2) startsAfterDrop.push(active);
      await delay(item === 0 ? 20 : 5);
      active -= 1;
    }, { concurrency: () => limit });
    assert.equal(peak, 2);
    assert.deepEqual(startsAfterDrop, [1, 1, 1], '降级后每个新任务都应在没有并发的情况下开始');
  });

  it('signal 已取消：一个都不领；空输入直接返回空错误表', async () => {
    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    const errors = await runBounded([1, 2, 3], async () => { calls += 1; }, {
      concurrency: 2, signal: controller.signal,
    });
    assert.equal(calls, 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(await runBounded([], async () => { throw new Error('不该跑'); }), []);
  });

  it('并发度归一：非法值回退、上限夹在 AI_CONCURRENCY_MAX', () => {
    assert.equal(AI_PARALLEL_CONCURRENCY, 2);
    assert.equal(AI_CONCURRENCY_MAX, 4);
    assert.equal(normalizeConcurrency(undefined), 1);
    assert.equal(normalizeConcurrency(0), 1);
    assert.equal(normalizeConcurrency(-3), 1);
    assert.equal(normalizeConcurrency(Number.NaN), 1);
    assert.equal(normalizeConcurrency(2), 2);
    assert.equal(normalizeConcurrency(2.9), 2);
    assert.equal(normalizeConcurrency(99), AI_CONCURRENCY_MAX);
    assert.equal(normalizeConcurrency('x', 2), 2);
  });
});

describe('文章分块翻译：有界并发', () => {
  it('★★ concurrency=2：同时在飞 ≤ 2，合并结果与串行逐字相同', async () => {
    const article = longArticle();
    const chunking = { maxChars: 400 };
    const run = async (concurrency) => {
      const harness = makeLlmCtx(async function* (request) {
        await delay(5);
        yield* echoChunks(request);
      });
      const result = await generateStructuredTranslation(harness.ctx, article, { chunking, concurrency });
      return { result, harness };
    };
    const serial = await run(1);
    const parallel = await run(2);
    assert.ok(serial.result.chunks >= 3, `只切出 ${serial.result.chunks} 批，测不出并发`);
    assert.equal(serial.harness.peak(), 1, 'concurrency=1 时必须逐批串行（与旧版等价）');
    assert.equal(parallel.harness.peak(), 2, 'concurrency=2 时应出现两个同时在飞');
    assert.equal(parallel.result.html, serial.result.html);
    assert.equal(parallel.result.markdown, serial.result.markdown);
    assert.deepEqual(parallel.result.coverage, serial.result.coverage);
    assert.equal(parallel.result.coverage.ratio, 1);
  });

  it('★ 还没有任何成功结果就失败 ⇒ 立刻抛错并中止兄弟请求，不发后面的批', async () => {
    const article = longArticle();
    const harness = makeLlmCtx(async function* () {
      await delay(5);
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota gone' } } };
    });
    await assert.rejects(
      () => generateStructuredTranslation(harness.ctx, article, { chunking: { maxChars: 400 }, concurrency: 2 }),
      /模型配额已用尽/,
    );
    assert.equal(harness.calls.length, 2, `失败后还发了 ${harness.calls.length} 个请求（并发上限 2，不该超过）`);
    assert.ok(harness.calls.length < 4, '应远少于总批数');
  });

  it('★ 撞到 RATE_LIMIT ⇒ 剩下的批退回串行（失败之后不再出现两个同时在发）', async () => {
    const article = longArticle();
    let cumulated = 0;
    const harness = makeLlmCtx(async function* (request, index) {
      // 第 2 个发出的请求（index=1）返回 429；其余正常。
      //   maxAttempts=1：跳过 complete() 的指数退避重试，直接触发降级判据。
      if (index === 1) {
        await delay(10);
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429' } } };
        return;
      }
      if (index === 0) await delay(1);
      else if (index === 2) await delay(60);
      else await delay(5);
      cumulated += 1;
      yield* echoChunks(request);
    });
    const result = await generateStructuredTranslation(harness.ctx, article, {
      chunking: { maxChars: 400 }, concurrency: 2, maxAttempts: 1, retryBudgetMs: 0,
    });
    assert.ok(result.chunks >= 5, `只切出 ${result.chunks} 批，测不出「失败后的批」`);
    assert.ok(result.coverage.ratio > 0 && result.coverage.ratio < 1, '一批失败，其余应成功');
    assert.ok(cumulated >= 4, '失败之后的批照常跑完');

    // 按事件顺序重放：失败请求（index=1）结束之后的每个新请求，开始时都应只有它自己。
    let active = 0;
    let afterFailure = false;
    let overlapsAfterFailure = 0;
    for (const event of harness.events) {
      if (event.type === 'start') {
        active += 1;
        if (afterFailure && active > 1) overlapsAfterFailure += 1;
      } else {
        active -= 1;
        if (event.index === 1) afterFailure = true;
      }
    }
    assert.equal(overlapsAfterFailure, 0, '限流降级后仍出现并发请求');
  });

  it('调用方取消：一条请求都不发（concurrency=2 也一样）', async () => {
    const article = longArticle();
    const controller = new AbortController();
    controller.abort();
    const harness = makeLlmCtx(async function* (request) {
      yield* echoChunks(request);
    });
    await assert.rejects(
      () => generateStructuredTranslation(harness.ctx, article, {
        chunking: { maxChars: 400 }, concurrency: 2, signal: controller.signal,
      }),
      /aborted/,
    );
    assert.equal(harness.calls.length, 0);
  });
});

describe('电子书节内分块翻译：有界并发', () => {
  const blocks = Array.from({ length: 10 }, (_, index) => ({
    k: 'p',
    x: `Paragraph ${index + 1}. ${'This is a sentence used to make several translation chunks. '.repeat(4)}`,
  }));
  const options = (concurrency) => ({ chunking: { maxChars: 300 }, concurrency, refillMissing: false });

  it('★★ concurrency=2 与串行结果相同，且同时在飞 ≤ 2', async () => {
    const run = async (concurrency) => {
      const harness = makeLlmCtx(async function* (request) {
        await delay(5);
        yield* echoChunks(request);
      });
      const result = await generateEbookSectionTranslation(harness.ctx, { blocks, title: 'T' }, options(concurrency));
      return { result, harness };
    };
    const serial = await run(1);
    const parallel = await run(2);
    assert.ok(serial.result.chunks >= 3, `只切出 ${serial.result.chunks} 批，测不出并发`);
    assert.equal(serial.harness.peak(), 1);
    assert.equal(parallel.harness.peak(), 2);
    assert.deepEqual(parallel.result.entries, serial.result.entries);
    assert.deepEqual(parallel.result.coverage, serial.result.coverage);
    assert.equal(parallel.result.coverage.ratio, 1);
  });

  it('★ 主轮已有一批成功后单批失败：其余批照常，覆盖率如实变小', async () => {
    let call = 0;
    const harness = makeLlmCtx(async function* (request) {
      const mine = (call += 1);
      // 第二个发出的请求延后失败：确保第一批已经**成功**，走的是「中间一批失败」分支。
      await delay(mine === 2 ? 25 : 5);
      if (mine === 2) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'rejected' } } };
        return;
      }
      yield* echoChunks(request);
    });
    const result = await generateEbookSectionTranslation(harness.ctx, { blocks, title: 'T' }, options(2));
    assert.ok(result.chunks >= 3);
    assert.ok(result.coverage.ratio > 0 && result.coverage.ratio < 1);
  });
});

describe('整本预翻：节级并发', () => {
  const sections = [1, 2, 3, 4].map((n) => ({
    title: `S${n}`, blocks: [{ k: 'p', x: `Section ${n} English text.` }],
  }));

  it('★ concurrency=2：同时在飞 2 节，节内分批传 1（总在飞不超过 2），完成后 done', async () => {
    let active = 0;
    let peak = 0;
    const seen = [];
    const disk = new Set();
    const runner = createPrefetchRunner({
      resolveEbook: async () => ({ sections }),
      translateSection: async (_book, _ebook, n, opts) => {
        active += 1;
        peak = Math.max(peak, active);
        seen.push({ n, concurrency: opts.concurrency });
        await delay(15);
        active -= 1;
        disk.add(n);
        return {};
      },
      translatedSections: async () => [...disk],
    });
    await runner.start({ id: 'b1' }, { concurrency: 2 });
    const started = Date.now();
    let status;
    for (;;) {
      status = await runner.status({ id: 'b1' });
      if (status.state === 'done') break;
      if (Date.now() - started > 3000) throw new Error('until: 超时');
      await delay(5);
    }
    assert.equal(peak, 2);
    assert.equal(status.translated, 4);
    assert.equal(status.percent, 1);
    assert.equal(seen.length, 4);
    assert.ok(seen.every((item) => item.concurrency === 1), '节级并发时节内分批必须传 1');
  });

  it('默认（不传 concurrency）仍逐节串行 —— 与旧行为一致', async () => {
    let active = 0;
    let peak = 0;
    const disk = new Set();
    const runner = createPrefetchRunner({
      resolveEbook: async () => ({ sections }),
      translateSection: async (_book, _ebook, n, opts) => {
        active += 1;
        peak = Math.max(peak, active);
        assert.equal(opts.concurrency, undefined, '串行预翻不应强制节内分批为 1');
        await delay(5);
        active -= 1;
        disk.add(n);
        return {};
      },
      translatedSections: async () => [...disk],
    });
    await runner.start({ id: 'b1' });
    const started = Date.now();
    for (;;) {
      const status = await runner.status({ id: 'b1' });
      if (status.state === 'done') break;
      if (Date.now() - started > 3000) throw new Error('until: 超时');
      await delay(5);
    }
    assert.equal(peak, 1);
  });
});

describe('设置项 aiParallel 与宿主取值', () => {
  it('默认打开；只接受布尔值', () => {
    assert.equal(READING_DEFAULTS.aiParallel, true);
    assert.deepEqual(validateSettings({ aiParallel: false }), { aiParallel: false });
    assert.deepEqual(validateSettings({ aiParallel: true }), { aiParallel: true });
    assert.throws(() => validateSettings({ aiParallel: 'yes' }), /aiParallel 必须是布尔值/);
  });

  it('宿主 aiConcurrency()：缺省 2，关掉为 1（所有入口同一个取值点）', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), `npie-ai-concurrency-${process.pid}-`));
    const prevHome = process.env.DSH_HOME;
    const prevUserHome = process.env.HOME;
    process.env.DSH_HOME = sandbox;
    process.env.HOME = sandbox;
    let service;
    try {
      const { RssService } = await loadHostBundle();
      const fake = createFakeContext({});
      service = new RssService(fake.ctx, {});
      await service.ready;
      assert.equal(service.aiConcurrency(), 2);
      await service.saveSettings({ patch: { aiParallel: false } });
      assert.equal(service.aiConcurrency(), 1);
      await service.saveSettings({ patch: { aiParallel: true } });
      assert.equal(service.aiConcurrency(), 2);
    } finally {
      const store = service?.store;
      if (store?.saveTimer !== undefined) {
        clearTimeout(store.saveTimer);
        store.saveTimer = undefined;
      }
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      if (prevUserHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevUserHome;
      await rm(sandbox, { recursive: true, force: true, maxRetries: 0 }).catch(() => {});
    }
  });
});

describe('逐章解读：有界并发与 meta 串行写', () => {
  const GOOD_JSON = JSON.stringify({
    summary: '作者把这一章拆成三条线索，并指出多数线上事故来自把三者混为一谈。',
    points: ['先分清是哪一类问题', '再决定用什么工具'],
    terms: [{ term: '一致性', note: '本章指多副本之间的可见顺序' }],
  });
  const BODY = '分布式系统的一致性问题是工程实践里最容易被低估的部分，它同时牵涉到时钟、网络分区与故障检测三件事。'.repeat(6);
  const CHAPTERS = [
    { n: 1, title: '第一章 起', startPage: 1, endPage: 2 },
    { n: 2, title: '第二章 承', startPage: 3, endPage: 4 },
    { n: 3, title: '第三章 转', startPage: 5, endPage: 6 },
  ];

  it('★★ 默认并发 2：同时在飞 2 章，三章全部 done，进度与状态一条不丢', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), `npie-digest-conc-${process.pid}-`));
    const prevHome = process.env.DSH_HOME;
    const prevUserHome = process.env.HOME;
    process.env.DSH_HOME = sandbox;
    process.env.HOME = sandbox;
    let service;
    try {
      const { RssService } = await loadHostBundle();
      let active = 0;
      let peak = 0;
      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      // 防死锁：若实现退化成串行，第一个请求会一直等；1 秒后放行，让断言（peak === 2）报错。
      const gateTimer = setTimeout(releaseGate, 1000);
      const fake = createFakeContext({});
      // 覆盖 stream：两个请求都进来之后才一起返回，确定性地观察到并发。
      fake.ctx.llm.stream = () => {
        active += 1;
        peak = Math.max(peak, active);
        if (active >= 2) releaseGate();
        return (async function* () {
          try {
            await gate;
            yield { type: 'text-delta', text: GOOD_JSON };
            yield { type: 'finish', reason: { kind: 'stop' } };
          } finally {
            active -= 1;
          }
        })();
      };
      service = new RssService(fake.ctx, {});
      await service.ready;
      const bookId = 'l-conc';
      const pages = [];
      for (let page = 1; page <= 6; page += 1) pages.push({ page, lines: [BODY] });
      await service.digestStore.writeOutline(bookId, CHAPTERS);
      await service.digestStore.writeChapterTexts(bookId, pages, CHAPTERS);
      await service.digestStore.writeMeta(bookId, {
        bookId,
        bookTitle: '某本书',
        mode: 'toc',
        pageCount: 6,
        chapters: CHAPTERS.map((chapter) => ({
          ...chapter, chars: BODY.length * 2, status: 'pending',
        })),
        task: { state: 'idle', cursor: 6 },
      });
      await service.runBookDigests(bookId, { signal: new AbortController().signal });
      clearTimeout(gateTimer);

      assert.equal(peak, 2, '逐章解读应并发 2 章');
      const meta = await service.digestStore.readMeta(bookId);
      assert.deepEqual(meta.chapters.map((chapter) => chapter.status), ['done', 'done', 'done']);
      assert.equal(meta.task.digestRunDone, 3, '并发下 runDone 计数不能丢');
      assert.equal(meta.task.digestRunTotal, 3);
      for (const chapter of CHAPTERS) {
        assert.ok(await service.digestStore.readDigest(bookId, chapter.n), `第 ${chapter.n} 章缺解读`);
      }
    } finally {
      const store = service?.store;
      if (store?.saveTimer !== undefined) {
        clearTimeout(store.saveTimer);
        store.saveTimer = undefined;
      }
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      if (prevUserHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevUserHome;
      await rm(sandbox, { recursive: true, force: true, maxRetries: 0 }).catch(() => {});
    }
  });
});

after(() => {
  // 测试里启动过的计时器（如有）不应拖住事件循环；这里不留全局状态。
});
