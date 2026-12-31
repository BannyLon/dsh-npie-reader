/**
 * 电子书整本解析结果的内存 LRU（0.97.0）。
 *
 * 起因：`ebookOf` 每次调用都要 `readFile` 一整份几 MB 的 `ebooks/<id>.json` 再
 * `JSON.parse`（一本 1 MB 的书约 15–30 ms），而翻开一节 / 翻页预取 / 出解读都会
 * 反复调它。加一层按 4 本封顶的内存 LRU。
 *
 * 这里钉四条：
 *  1. 同一本书第二次调用不再读盘（且返回同一份对象）；
 *  2. **版本判据不许失效**：体积 / mtime 变了必须重读重解析（不然就是读到旧正文）；
 *  3. 超过 4 本淘汰最久没用的那本（LRU，不是 FIFO）；
 *  4. 解析失败不占坑（下次还会重试）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RssService } from '../src/host/service.js';

function makeHarness({ sizes = {}, mtimeMs = 1000, body = '第一章\n正文第一段' } = {}) {
  const calls = { read: 0, write: 0, parse: 0 };
  const disk = new Map();
  let currentBody = body;
  let failNext = false;
  let currentMtime = mtimeMs;

  const self = {
    ebookMemo: new Map(),
    ebookPending: new Map(),
    ebookStore: {
      read: async (id, size, mtime) => {
        calls.read += 1;
        const hit = disk.get(id);
        if (!hit || hit.size !== Number(size) || hit.mtimeMs !== Number(mtime)) return null;
        return hit.ebook;
      },
      write: async (id, size, ebook, mtime) => {
        calls.write += 1;
        disk.set(id, { size: Number(size), mtimeMs: Number(mtime), ebook });
      },
    },
    ebookFingerprint: async (book) => {
      const size = Number(book.size) > 0 ? Number(book.size) : (sizes[book.id] ?? 0);
      return size > 0 ? { size, mtimeMs: currentMtime } : null;
    },
    readBookBytes: async () => {
      if (failNext) {
        failNext = false;
        throw new Error('网盘直链失效');
      }
      calls.parse += 1;
      return Buffer.from(currentBody);
    },
    ctx: { logger: { warn() {}, info() {} } },
  };

  const bookOf = (id, size = 128) => ({
    id, ext: 'txt', title: `书 ${id}`, source: 'pan', fsId: 1, size,
  });
  const call = (book) => RssService.prototype.ebookOf.call(self, book);

  return {
    self,
    calls,
    call,
    bookOf,
    setBody: (text) => { currentBody = text; },
    setMtime: (value) => { currentMtime = value; },
    failOnce: () => { failNext = true; },
  };
}

describe('ebookOf 的内存 LRU', () => {
  it('★ 同一本书第二次打开不再读盘 / 不再解析，拿到同一份解析结果', async () => {
    const h = makeHarness();
    const book = h.bookOf('b1');
    const first = await h.call(book);
    assert.equal(first.sections.length, 1);
    const second = await h.call(book);

    assert.equal(h.calls.read, 1, '第二次应当命中内存，不再 ebookStore.read');
    assert.equal(h.calls.parse, 1, '第二次不应重新解析');
    assert.equal(second, first, '命中应返回同一份对象（否则内存缓存没有意义）');
  });

  it('磁盘缓存命中（解析缓存已存在）之后也进内存 LRU', async () => {
    const h = makeHarness();
    const book = h.bookOf('b1');
    await h.call(book); // 解析并写盘
    h.self.ebookMemo.clear(); // 模拟重启后只剩磁盘缓存
    const readsBefore = h.calls.read;
    const fromDisk = await h.call(book);
    assert.equal(h.calls.read, readsBefore + 1, '内存空了要读一次盘');
    const again = await h.call(book);
    assert.equal(again, fromDisk, '读盘命中之后也应进内存');
    assert.equal(h.calls.read, readsBefore + 1);
  });

  it('★ mtime 变了（本地书被改过）⇒ 内存与磁盘都判废，重新解析', async () => {
    const h = makeHarness();
    const book = h.bookOf('b1');
    const before = await h.call(book);
    h.setMtime(2000);
    h.setBody('第一章\n改过的正文第二段');
    const after = await h.call(book);

    assert.notEqual(after, before, '版本变了不能返回旧对象');
    assert.equal(h.calls.parse, 2, 'mtime 变了必须重新解析');
    assert.match(JSON.stringify(after.sections), /改过的正文/);
  });

  it('★ 超过 4 本淘汰最久没用的那本（LRU，不是 FIFO）', async () => {
    const h = makeHarness();
    const books = ['b1', 'b2', 'b3', 'b4', 'b5'].map((id) => h.bookOf(id));
    for (const book of books.slice(0, 4)) await h.call(book);
    assert.equal(h.calls.parse, 4);

    // 重新摸一下 b1：它变成「最近用过」，因此该被淘汰的是 b2。
    await h.call(books[0]);
    assert.equal(h.calls.parse, 4, 'b1 应命中内存');

    await h.call(books[4]); // 放进第 5 本 ⇒ 淘汰最久没用的 b2
    assert.equal(h.self.ebookMemo.size, 4);
    assert.equal(h.self.ebookMemo.has('b2'), false);
    assert.equal(h.self.ebookMemo.has('b1'), true);

    await h.call(books[0]);
    assert.equal(h.calls.parse, 5, 'b1 还在内存里，不该重新解析');

    const readsBefore = h.calls.read;
    await h.call(books[1]);
    assert.equal(h.calls.read, readsBefore + 1, 'b2 被淘汰了，再打开必须重新读盘');
    assert.equal(h.calls.parse, 5, '磁盘缓存还在：重新读盘命中，不该重新解析');
    assert.equal(h.self.ebookMemo.has('b2'), true, '重新读盘之后 b2 又进了内存');
  });

  it('解析失败不占内存坑位，下次还会重试并成功', async () => {
    const h = makeHarness();
    const book = h.bookOf('b1');
    h.failOnce();
    await assert.rejects(() => h.call(book), /网盘直链失效/);
    assert.equal(h.self.ebookMemo.size, 0, '失败不应留下缓存');
    assert.equal(h.self.ebookPending.size, 0, '失败后 pending 要去掉');

    const ok = await h.call(book);
    assert.equal(ok.sections.length, 1);
    assert.equal(h.calls.parse, 1);
    assert.equal(h.self.ebookMemo.size, 1);
  });
});
