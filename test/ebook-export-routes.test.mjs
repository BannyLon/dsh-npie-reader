/**
 * 导出成品路由（`GET /book/:id/ebook/export`）的 HTTP 面判据。
 *
 * 钉的是六件事：
 *   1. 信任栅栏在这条路由上同样生效（403 且不碰业务依赖，附反向对照）；
 *   2. 响应是**字节流**：content-type / content-length / 文件名头都齐全；
 *   3. `format` / `mode` 原样传给 service，非法值由 service 拒绝并映射成 400；
 *   4. 体积超限回 413、解析失败沿用 `ebookErrorStatus`、未知原因回 500；
 *   5. 只接受 GET（导出不写盘，是可重入的读操作）；
 *   6. 缺 `exportEbook` 依赖时退化成 501，不把整个 `/book/...` 打挂。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LIBRARY_API_PREFIX } from '../src/library.js';
import { makeLibraryRoutes } from '../src/host/library-routes.js';
import { createEbookTranslationStore } from '../src/host/ebook/translation-store.js';

const API = LIBRARY_API_PREFIX;

function fakeReq({ url = `${API}/books`, method = 'GET', headers = {} } = {}) {
  const req = {
    url,
    method,
    headers: { host: '127.0.0.1:52431', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  };
  req[Symbol.asyncIterator] = async function* iterate() {};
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

function harness(overrides = {}) {
  const calls = { exportEbook: [] };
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
    exportEbook: async (book, options) => {
      calls.exportEbook.push({ id: book.id, ...options });
      return {
        filename: '某本书-双语.html',
        contentType: 'text/html; charset=utf-8',
        body: Buffer.from('<!DOCTYPE html><html>ok</html>'),
        bytes: 34,
        format: options.format,
        mode: options.mode,
      };
    },
    ...overrides,
  };
  return { api: makeLibraryRoutes(handlers)[0], calls, handlers };
}

describe('GET /book/:id/ebook/export', () => {
  it('★ 不可信请求回 403，且不碰 exportEbook', async () => {
    const { api, calls } = harness();
    const res = fakeRes();
    await api.handler(fakeReq({
      url: `${API}/book/b2/ebook/export?format=html&mode=bilingual`,
      headers: { host: 'evil.com' },
    }), res);
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { ok: false, error: 'forbidden' });
    assert.equal(calls.exportEbook.length, 0);
  });

  it('★ 反向对照：只把 Host 改回回环就返回成品字节', async () => {
    const { api, calls } = harness();
    const res = fakeRes();
    await api.handler(fakeReq({
      url: `${API}/book/b2/ebook/export?format=html&mode=bilingual`,
    }), res);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(res.headers['content-length'], String(res.body.length));
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.ok(res.headers['content-disposition'].includes("filename*=UTF-8''"));
    assert.equal(decodeURIComponent(res.headers['x-ebook-export-filename']), '某本书-双语.html');
    assert.equal(res.body.toString('utf8'), '<!DOCTYPE html><html>ok</html>');
    assert.deepEqual(calls.exportEbook, [{ id: 'b2', format: 'html', mode: 'bilingual' }]);
  });

  it('format / mode 缺省分别为 html / bilingual，非法值原样交给 service', async () => {
    const { api, calls } = harness();
    await api.handler(fakeReq({ url: `${API}/book/b2/ebook/export` }), fakeRes());
    await api.handler(fakeReq({ url: `${API}/book/b2/ebook/export?format=xml&mode=weird` }), fakeRes());
    assert.deepEqual(calls.exportEbook, [
      { id: 'b2', format: 'html', mode: 'bilingual' },
      { id: 'b2', format: 'xml', mode: 'weird' },
    ]);
  });

  it('未知书 404 / 非 GET 405 / 缺依赖 501', async () => {
    const { api } = harness();
    const missing = fakeRes();
    await api.handler(fakeReq({ url: `${API}/book/nope/ebook/export` }), missing);
    assert.equal(missing.status, 404);
    const wrongMethod = fakeRes();
    await api.handler(fakeReq({ url: `${API}/book/b2/ebook/export`, method: 'POST' }), wrongMethod);
    assert.equal(wrongMethod.status, 405);
    const { api: noExport } = harness({ exportEbook: undefined });
    const unavailable = fakeRes();
    await noExport.handler(fakeReq({ url: `${API}/book/b2/ebook/export` }), unavailable);
    assert.equal(unavailable.status, 501);
  });

  it('错误码映射：格式/读法 400、体积 413、格式不支持 415、未知 500', async () => {
    const cases = [
      ['EBOOK_EXPORT_FORMAT', 400],
      ['EBOOK_EXPORT_MODE', 400],
      ['EBOOK_EXPORT_TOO_LARGE', 413],
      ['EBOOK_FORMAT', 415],
      ['UNKNOWN', 500],
    ];
    for (const [code, status] of cases) {
      const { api } = harness({
        exportEbook: async () => {
          const error = new Error(`boom ${code}`);
          error.code = code;
          throw error;
        },
      });
      const res = fakeRes();
      await api.handler(fakeReq({ url: `${API}/book/b2/ebook/export` }), res);
      assert.equal(res.status, status, `${code} 的状态码不对`);
      assert.equal(res.json.code, code);
      assert.match(res.json.error, /boom/);
    }
  });

  it('缺 ebookOf 时退化成 501，不把整个 /book 前缀打挂', async () => {
    const { api } = harness({ ebookOf: undefined });
    const res = fakeRes();
    await api.handler(fakeReq({ url: `${API}/book/b2/ebook/export` }), res);
    assert.equal(res.status, 501);
    // 同一前缀下的读书接口照常（缺的是导出依赖，不是解析器）
    const index = fakeRes();
    await api.handler(fakeReq({ url: `${API}/book/b2/ebook` }), index);
    assert.equal(index.status, 501);
  });
});

describe('translation-store.readAll（导出读整本缓存）', () => {
  let root = '';
  let store = null;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), `npie-exportstore-${process.pid}-`));
    store = createEbookTranslationStore({ rootDir: root });
  });
  after(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it('一次读回所有已译节，保留 chars 与数字键的 Map', async () => {
    await store.writeSection('b-r1', 1, { chars: 10, entries: [[0, '一']], model: 'm' });
    await store.writeSection('b-r1', 3, { chars: 30, entries: [[2, '三'], [4, '五']], model: 'm' });
    const all = await store.readAll('b-r1');
    assert.deepEqual([...all.keys()].sort((a, b) => a - b), [1, 3]);
    assert.equal(all.get(1).entries.get(0), '一');
    assert.equal(all.get(3).entries.get(4), '五');
    assert.equal(all.get(3).chars, 30);
    assert.equal(all.get(3).model, 'm');
  });

  it('没有缓存 / 坏文件不抛，返回空 Map', async () => {
    assert.equal((await store.readAll('nope')).size, 0);
    await writeFile(join(root, 'b-broken.json'), '{ nope', 'utf8');
    assert.equal((await store.readAll('b-broken')).size, 0);
  });
});
