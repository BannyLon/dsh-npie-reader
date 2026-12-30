/**
 * 术语表路由（0.96.0）的 HTTP 面判据。
 *
 * 钉六件事：
 *   1. 全部走 `isTrustedLocalRequest` 栅栏（403 且不碰业务依赖，附反向对照）；
 *   2. 读 / 存 / 计划 / 提取 / 重译五个动作的方法与参数校验（405 / 400）；
 *   3. 提取与重译都是显式 POST，GET 不能触发花钱的动作；
 *   4. 错误映射：BUSY→409、NO_TEXT→422、模型错误→502、存储损坏→502；
 *   5. 缺对应依赖时退化成 501（不把整个 /book 前缀打挂）；
 *   6. 未知书 404。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIBRARY_API_PREFIX } from '../src/library.js';
import { makeLibraryRoutes } from '../src/host/library-routes.js';

const API = LIBRARY_API_PREFIX;

function fakeReq({ url = `${API}/books`, method = 'GET', headers = {}, body } = {}) {
  const req = {
    url,
    method,
    headers: { host: '127.0.0.1:52431', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  };
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  req[Symbol.asyncIterator] = async function* iterate() {
    for (const chunk of chunks) yield chunk;
  };
  return req;
}

function fakeRes() {
  return {
    status: 0,
    headers: null,
    chunks: [],
    ended: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    write(chunk) { this.chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(Buffer.from(chunk));
      this.ended = true;
      return this;
    },
    on() { return this; },
    get body() { return Buffer.concat(this.chunks); },
    get json() { return JSON.parse(Buffer.concat(this.chunks).toString('utf8')); },
  };
}

const BOOKS = [{ id: 'b2', title: '某本书', ext: 'epub', size: 100, fsId: 1, filename: 'b2.epub' }];
const TERMS = [{ source: 'Hogwarts', target: '霍格沃茨', aliases: ['Hoggy'], category: 'place', frequency: 5, notes: '' }];

function harness(overrides = {}) {
  const calls = { read: [], save: [], plan: [], generate: [], retranslate: [] };
  const handlers = {
    listBooks: async () => ({ path: '/x/books.json', books: BOOKS, skipped: 0, missing: false, error: '', bytes: 10 }),
    bookById: async (id) => BOOKS.find((entry) => entry.id === id),
    readBytes: async () => Buffer.alloc(1),
    getStates: () => ({}),
    setState: async () => ({}),
    reload: async () => {},
    vendorRoot: '/nonexistent',
    log: () => {},
    ebookOf: async () => ({ title: 'T', sections: [] }),
    ebookGlossaryOf: async (book) => { calls.read.push(book.id); return { bookId: book.id, targetLang: 'zh', terms: TERMS, updatedAt: '2026-12-30T00:00:00.000Z' }; },
    saveEbookGlossary: async (book, terms) => {
      calls.save.push({ id: book.id, terms });
      return { bookId: book.id, targetLang: 'zh', terms, updatedAt: '2026-12-30T00:00:00.000Z' };
    },
    planEbookGlossaryRetranslation: async (book) => {
      calls.plan.push(book.id);
      return { sections: [{ n: 3, title: 'Three', missing: [{ source: 'Hogwarts', target: '霍格沃茨' }] }], count: 1, chars: 5200, glossaryHash: 'h' };
    },
    generateEbookGlossary: async (book) => {
      calls.generate.push(book.id);
      return { bookId: book.id, targetLang: 'zh', terms: TERMS, updatedAt: '2026-12-30T00:00:00.000Z', sampled: [1, 9], model: 'p/m' };
    },
    retranslateEbookSections: async (book, sections) => {
      calls.retranslate.push({ id: book.id, sections });
      return { bookId: book.id, state: 'running', mode: 'retranslate', total: sections.length };
    },
    startEbookPrefetch: async () => ({ state: 'running' }),
    ...overrides,
  };
  return { api: makeLibraryRoutes(handlers)[0], calls, handlers };
}

describe('术语表路由：信任栅栏与基本动作', () => {
  it('★ 不可信请求回 403，且不碰任何术语表依赖', async () => {
    const { api, calls } = harness();
    const res = fakeRes();
    await api.handler(fakeReq({
      url: `${API}/book/b2/ebook/glossary`,
      headers: { host: 'evil.com' },
    }), res);
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { ok: false, error: 'forbidden' });
    assert.equal(calls.read.length + calls.save.length + calls.plan.length, 0);
  });

  it('★ 反向对照：Host 改回回环就正常读出术语表', async () => {
    const { api, calls } = harness();
    const res = fakeRes();
    await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary` }), res);
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(res.json.terms, TERMS);
    assert.deepEqual(calls.read, ['b2']);
  });

  it('POST /glossary 保存 terms；terms 不是数组回 400 且不调用 save', async () => {
    const { api, calls } = harness();
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary`, method: 'POST', body: { terms: TERMS } }), res);
      assert.equal(res.status, 200);
      assert.deepEqual(calls.save, [{ id: 'b2', terms: TERMS }]);
    }
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary`, method: 'POST', body: { terms: 'nope' } }), res);
      assert.equal(res.status, 400);
      assert.equal(calls.save.length, 1);
    }
  });

  it('PUT /glossary 回 405；坏 JSON body 回 400', async () => {
    const { api } = harness();
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary`, method: 'PUT' }), res);
      assert.equal(res.status, 405);
    }
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary`, method: 'POST', body: '{bad' }), res);
      assert.equal(res.status, 400);
    }
  });

  it('GET /glossary/plan 只读返回计划；POST /plan 回 405', async () => {
    const { api, calls } = harness();
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/plan` }), res);
      assert.equal(res.status, 200);
      assert.equal(res.json.count, 1);
      assert.deepEqual(calls.plan, ['b2']);
    }
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/plan`, method: 'POST', body: {} }), res);
      assert.equal(res.status, 405);
    }
  });

  it('POST /glossary/generate 调提取；GET 回 405（不能让预取触发花钱的调用）', async () => {
    const { api, calls } = harness();
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/generate`, method: 'GET' }), res);
      assert.equal(res.status, 405);
      assert.equal(calls.generate.length, 0);
    }
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/generate`, method: 'POST', body: {} }), res);
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.deepEqual(calls.generate, ['b2']);
    }
  });

  it('POST /glossary/retranslate 校验 sections 并原样交队列', async () => {
    const { api, calls } = harness();
    for (const body of [{}, { sections: [] }, { sections: ['1'] }, { sections: [0, -1] }]) {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/retranslate`, method: 'POST', body }), res);
      assert.equal(res.status, 400, `body=${JSON.stringify(body)} 应被拒绝`);
    }
    assert.equal(calls.retranslate.length, 0);
    {
      const res = fakeRes();
      await api.handler(fakeReq({
        url: `${API}/book/b2/ebook/glossary/retranslate`, method: 'POST', body: { sections: [3, 5, 3, 'x'] },
      }), res);
      assert.equal(res.status, 200);
      assert.deepEqual(calls.retranslate, [{ id: 'b2', sections: [3, 5, 3] }]);
    }
  });

  it('未知书回 404；缺 handler 时回 501（不影响其它路由）', async () => {
    const { api } = harness();
    {
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/missing/ebook/glossary` }), res);
      assert.equal(res.status, 404);
    }
    {
      const bare = makeLibraryRoutes({
        listBooks: async () => ({ path: '/x', books: BOOKS, skipped: 0, missing: false, error: '', bytes: 10 }),
        bookById: async () => BOOKS[0],
        readBytes: async () => Buffer.alloc(1),
        getStates: () => ({}),
        setState: async () => ({}),
        reload: async () => {},
        vendorRoot: '/nonexistent',
        log: () => {},
      })[0];
      const res = fakeRes();
      await bare.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary` }), res);
      assert.equal(res.status, 501);
    }
  });
});

describe('术语表路由：错误映射', () => {
  const failing = (error) => () => { throw error; };

  it('提取时模型失败（无 code）回 502 并带原文', async () => {
    const { api } = harness({
      generateEbookGlossary: failing(Object.assign(new Error('模型服务限流，请稍后重试'), { code: '' })),
    });
    const res = fakeRes();
    await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/generate`, method: 'POST', body: {} }), res);
    assert.equal(res.status, 502);
    assert.equal(res.json.error, '模型服务限流，请稍后重试');
  });

  it('重译队列忙（EBOOK_PREFETCH_BUSY）回 409；没有可翻正文回 422', async () => {
    {
      const { api } = harness({
        retranslateEbookSections: failing(Object.assign(new Error('正在翻'), { code: 'EBOOK_PREFETCH_BUSY' })),
      });
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/retranslate`, method: 'POST', body: { sections: [1] } }), res);
      assert.equal(res.status, 409);
    }
    {
      const { api } = harness({
        generateEbookGlossary: failing(Object.assign(new Error('没有外文正文'), { code: 'EBOOK_NO_TEXT' })),
      });
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary/generate`, method: 'POST', body: {} }), res);
      assert.equal(res.status, 422);
    }
  });

  it('存储过大回 413；保存抛错也按 502 交回（文案不吞）', async () => {
    {
      const { api } = harness({
        saveEbookGlossary: failing(Object.assign(new Error('术语表文件超过上限（4 MB），本次不写盘'), { code: 'EBOOK_GLOSSARY_TOO_LARGE' })),
      });
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary`, method: 'POST', body: { terms: TERMS } }), res);
      assert.equal(res.status, 413);
    }
    {
      const { api } = harness({
        saveEbookGlossary: failing(Object.assign(new Error('术语表文件读不出来，本次不写盘'), { code: 'EBOOK_GLOSSARY_CORRUPT' })),
      });
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/glossary`, method: 'POST', body: { terms: TERMS } }), res);
      assert.equal(res.status, 502);
      assert.ok(res.json.error.includes('读不出来'));
    }
  });
});
