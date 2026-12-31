/**
 * 客户端视图 chunk（0.97.0 按需加载）：懒加载器 + 宿主静态路由。
 *
 * 为什么单独一个文件：拆包把「一个 bundle」变成「主包 + 浏览器原生 ESM chunk」，
 * 多出来的出错面有两类，各测一半：
 *   1. 客户端 `lazyView` / `loadChunk`：URL 前缀是共用常量、成功只加载一次、失败不缓存；
 *   2. 宿主 `CLIENT_CHUNKS_PREFIX` 路由：信任栅栏、只放行 `.js`、不许目录穿越。
 * 路由那半与 `library-routes.test.mjs` 的 vendor 用例同构，但前缀和规则不同，不能互相替代。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, Suspense } from 'react';
import { after, describe, it } from 'node:test';
import { CLIENT_CHUNKS_PREFIX } from '../src/library.js';
import { makeLibraryRoutes } from '../src/host/library-routes.js';
import { chunkUrl, lazyView, loadChunk, peekChunk } from '../src/client/lazy-chunk.js';
import { preloadView, VIEW_CHUNKS } from '../src/client/view-chunks.js';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// 假 req / 假 res（与 library-routes.test.mjs 同形，但只留静态路由要用的）
// ---------------------------------------------------------------------------

function fakeReq({ url, headers = {} } = {}) {
  const req = {
    url,
    method: 'GET',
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
    writableEnded: false,
    handlers: {},
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    flushHeaders() {},
    write(chunk, done) {
      this.chunks.push(Buffer.from(chunk));
      if (typeof done === 'function') done();
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(Buffer.from(chunk));
      this.ended = true;
      this.writableEnded = true;
      return this;
    },
    destroy() { return this; },
    on(event, handler) { this.handlers[event] = handler; return this; },
    get body() { return Buffer.concat(this.chunks); },
  };
}

// ---------------------------------------------------------------------------
// 客户端懒加载器
// ---------------------------------------------------------------------------

describe('lazyView / loadChunk（浏览器半区）', () => {
  it('chunkUrl 用共用前缀拼出视图文件名', () => {
    assert.equal(chunkUrl('library'), `${CLIENT_CHUNKS_PREFIX}/library.js`);
    assert.equal(chunkUrl('discover'), `${CLIENT_CHUNKS_PREFIX}/discover.js`);
    // 前缀必须与宿主路由同一个常量（不是两处各写一份字符串）。
    assert.equal(CLIENT_CHUNKS_PREFIX, '/vendor/npie-reader/client-chunks');
  });

  it('loadChunk：成功只加载一次（缓存 Promise 本身）', async () => {
    let calls = 0;
    const importer = async (url) => {
      calls += 1;
      assert.equal(url, chunkUrl('cache-ok'));
      return { Named: () => null };
    };
    const first = await loadChunk('cache-ok', importer);
    const second = await loadChunk('cache-ok', importer);
    assert.equal(calls, 1, '同一个视图第二次加载又发了请求');
    assert.equal(first, second, '缓存应返回同一个模块对象');
  });

  it('★ 失败不缓存：下次打开会重试，成功后照常缓存', async () => {
    let calls = 0;
    const importer = async () => {
      calls += 1;
      if (calls === 1) throw new Error('network down');
      return { Named: () => null };
    };
    await assert.rejects(() => loadChunk('cache-fail', importer), /network down/);
    const recovered = await loadChunk('cache-fail', importer);
    assert.equal(calls, 2, '失败那一次被占坑了 —— 设置页会永远打不开');
    assert.equal(typeof recovered.Named, 'function');
    await loadChunk('cache-fail', importer);
    assert.equal(calls, 2, '成功之后应当只加载一次');
  });

  it('lazyView 返回可当普通组件用的函数，内层带 Suspense 边界与加载态', () => {
    const View = lazyView('probe-view', 'ProbeView');
    assert.equal(typeof View, 'function');
    assert.equal(View.displayName, 'LazyView(probe-view:ProbeView)');
    const element = View({ answer: 42 });
    assert.equal(element.type, Suspense, '函数组件返回的根元素必须是 Suspense');
    const fallback = element.props.fallback;
    assert.equal(fallback.type, 'div');
    assert.equal(fallback.props.className, 'npr-lazy-view');
    assert.equal(fallback.props.role, 'status');
    const child = element.props.children;
    assert.ok(child !== null && typeof child === 'object', 'Suspense 里应当包着 lazy 组件');
    assert.equal(child.props.answer, 42, 'props 要原样传给懒加载组件');
  });

  it('lazyView 构造阶段不触发加载（只登记 lazy，渲染时才 import）', () => {
    // 若构造时就 import，Node 下会立刻抛 ERR_MODULE_NOT_FOUND —— 这条就是守那个。
    const View = lazyView('no-load-at-construct', 'X');
    assert.equal(typeof View, 'function');
    assert.equal(View.displayName, 'LazyView(no-load-at-construct:X)');
  });

  it('★ 预取完成后 lazyView 同步渲染真组件（切换时不再经过 Suspense 占位）', async () => {
    // 闪屏根因：React.lazy 对已兑现的 Promise 仍会挂起一个微任务，那一帧就是「正在加载…」。
    // 预取完成后 peekChunk 命中 ⇒ 直接渲染组件，整条切换路径不挂起。
    function Probe() { return null; }
    await loadChunk('preload-view', async () => ({ Probe }));
    assert.equal(peekChunk('preload-view').Probe, Probe);
    const View = lazyView('preload-view', 'Probe');
    const element = View({ answer: 7 });
    assert.equal(element.type, Probe, '预取完成后还在走 Suspense ⇒ 切换时仍会闪一下「正在加载…」');
    assert.equal(element.props.answer, 7, '同步渲染路径也要把 props 原样传下去');
  });

  it('★ 预取失败不进 peekChunk，仍退回 Suspense（并允许重试）', async () => {
    await assert.rejects(() => loadChunk('preload-fail', async () => { throw new Error('boom'); }), /boom/);
    assert.equal(peekChunk('preload-fail'), undefined, '失败的加载被当成成功缓存了');
    const View = lazyView('preload-fail', 'Probe');
    assert.equal(View({}).type, Suspense, '失败后应当退回 Suspense 懒加载');
  });

  it('★ preloadView 与 lazyView 共用同一份 chunk 表；feeds 在主包里立刻完成', async () => {
    assert.deepEqual(Object.keys(VIEW_CHUNKS).sort(), ['diary', 'discover', 'library', 'paper', 'settings']);
    let calls = 0;
    const module = await loadChunk(VIEW_CHUNKS.library.chunk, async (url) => {
      calls += 1;
      assert.equal(url, chunkUrl('library'));
      return { LibraryApp: () => null };
    });
    const again = await preloadView('library');
    assert.equal(again, module, '预取没有复用 loadChunk 的缓存 —— 悬停预取一次、点击再取一次');
    assert.equal(calls, 1);
    // feeds 就是主包里的订阅页，没有 chunk：预取必须是立刻完成、不发请求。
    await preloadView('feeds');
    assert.equal(calls, 1);
  });

  it('★ 共享缓存表挂在 globalThis 上：主包与 chunk 是两次构建，各有一份模块实例', () => {
    // 两份 esbuild 构建（主包 CJS / chunk ESM）各自打一份 lazy-chunk.js。缓存 Map 若只在模块
    // 作用域，chunk 里（ViewSwitch）发起的预取主包那份看不到 ⇒ 每次切换仍然闪。
    const source = readFileSync(join(pluginRoot, 'src', 'client', 'lazy-chunk.js'), 'utf8');
    assert.match(source, /Symbol\.for\(/, 'chunk 缓存表没有跨副本共享');
    assert.ok(globalThis[Symbol.for('dsh-npie-reader.lazy-chunks.v1')] !== undefined, '共享表没有挂到 globalThis');
  });

  it('★ 两个模块副本之间真的共享：A 预取，B 同步渲染（反例：各自一份 Map 会挂在这里）', async () => {
    // 查询串让 Node 把同一个文件当成两个独立模块求值 —— 等价于主包与 chunk 各有一份副本。
    const copyA = await import('../src/client/lazy-chunk.js?copy=a');
    const copyB = await import('../src/client/lazy-chunk.js?copy=b');
    function Shared() { return null; }
    await copyA.loadChunk('cross-copy', async () => ({ Shared }));
    assert.equal(copyB.peekChunk('cross-copy')?.Shared, Shared, '副本之间没有共享缓存表');
    const View = copyB.lazyView('cross-copy', 'Shared');
    assert.equal(View({}).type, Shared, '另一副本预取之后仍走 Suspense —— 会再闪一帧');
  });
});

// ---------------------------------------------------------------------------
// 切换视图不再闪「正在加载…」
// ---------------------------------------------------------------------------

describe('切换视图：先预取、再换页（0.97.0 闪屏修补）', () => {
  const viewSwitch = readFileSync(join(pluginRoot, 'src', 'client', 'ViewSwitch.jsx'), 'utf8');
  const reader = readFileSync(join(pluginRoot, 'src', 'client', 'ReaderPage.jsx'), 'utf8');

  it('★ ViewSwitch 先等 chunk 加载完再 onChange，且悬停 / 聚焦就预取', () => {
    assert.match(viewSwitch, /await preloadView\(next\)[\s\S]{0,120}onChange\(next\)/,
      '点击没有等 chunk 就换页 —— 会再闪一帧「正在加载…」');
    assert.match(viewSwitch, /onPointerEnter: \(\) => warm\(next\)/, '悬停没有预取：正常点击仍要等一次 import');
    assert.match(viewSwitch, /onFocus: \(\) => warm\(next\)/, '键盘聚焦没有预取');
  });

  it('★ ReaderPage 的跨视图跳转走 switchMode（先加载、再 setMode）', () => {
    assert.match(reader, /const switchMode = useCallback\(async \(next\) => \{[\s\S]{0,160}await preloadView\(next\)[\s\S]{0,80}setMode\(next\)/,
      'switchMode 没有先等 chunk 加载');
    assert.equal(/onClick: \(\) => setMode\('diary'\)/.test(reader), false,
      '「去看看」还在直接 setMode —— 点下去会闪加载页');
    assert.match(reader, /openSettingsDialog[\s\S]{0,200}await preloadView\('settings'\)/,
      '设置页弹窗没有先等 settings chunk');
  });
});

// ---------------------------------------------------------------------------
// 宿主静态路由
// ---------------------------------------------------------------------------

const SANDBOX = await mkdtemp(join(tmpdir(), 'npie-client-chunks-'));
const CHUNKS_ROOT = join(SANDBOX, 'client-chunks');
const OUTSIDE = join(SANDBOX, 'outside');
const SECRET = 'CHUNK-OUTSIDE-SECRET-DO-NOT-LEAK';

await mkdir(join(CHUNKS_ROOT, 'sub'), { recursive: true });
await mkdir(OUTSIDE, { recursive: true });
await writeFile(join(CHUNKS_ROOT, 'library.js'), 'export const LibraryApp = 1;\n');
await writeFile(join(CHUNKS_ROOT, 'shared-ABC.js'), 'export const x = 1;\n');
await writeFile(join(CHUNKS_ROOT, 'notes.txt'), 'plain text should not be served\n');
await writeFile(join(OUTSIDE, 'secret.js'), `export const secret = "${SECRET}";\n`);
after(() => rm(SANDBOX, { recursive: true, force: true }).catch(() => {}));

function chunksHarness(overrides = {}) {
  const routes = makeLibraryRoutes({
    vendorRoot: join(SANDBOX, 'no-such-vendor'),
    clientChunksRoot: CHUNKS_ROOT,
    ...overrides,
  });
  return { routes, chunks: routes[routes.length - 1] };
}

describe('宿主 chunk 静态路由', () => {
  it('前缀路由只在给了 clientChunksRoot 时挂上，路径取自共用常量', () => {
    const { chunks } = chunksHarness();
    assert.equal(chunks.kind, 'prefix');
    assert.equal(chunks.path, CLIENT_CHUNKS_PREFIX);
    // 缺省时（没构建过 chunk）不挂，与 editorVendor 同一条规则。
    const bare = makeLibraryRoutes({ vendorRoot: join(SANDBOX, 'no-such-vendor') });
    assert.equal(bare.length, 2, 'clientChunksRoot 缺省时不应当多挂一条永远 404 的路由');
  });

  it('合法 .js：200 + javascript content-type + nosniff', async () => {
    const { chunks } = chunksHarness();
    const res = fakeRes();
    await chunks.handler(fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}/library.js` }), res);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.body.toString('utf8').includes('LibraryApp'));
  });

  it('非 .js 文件一律 404（目录里混进别的东西也不外泄）', async () => {
    const { chunks } = chunksHarness();
    for (const suffix of ['/notes.txt', '/sub', '/', '']) {
      const res = fakeRes();
      await chunks.handler(fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}${suffix}` }), res);
      assert.equal(res.status, 404, suffix || '(空)');
    }
  });

  it('不存在的 chunk 404', async () => {
    const { chunks } = chunksHarness();
    const res = fakeRes();
    await chunks.handler(fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}/nope.js` }), res);
    assert.equal(res.status, 404);
  });

  it('★ 目录穿越被挡在路由层，且目录外的文件一个字节都不漏', async () => {
    const { chunks } = chunksHarness();
    const attacks = [
      '/%2e%2e%2foutside%2fsecret.js',
      '/%2e%2e/outside/secret.js',
      '/sub/%2e%2e%2f%2e%2e%2foutside%2fsecret.js',
      '/%2e%2e%5coutside%5csecret.js',
      '/..%5c..%5coutside%5csecret.js',
      '/%00library.js',
      '/%2fetc%2fpasswd',
    ];
    for (const suffix of attacks) {
      const res = fakeRes();
      await chunks.handler(fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}${suffix}` }), res);
      assert.equal(res.status, 404, suffix);
      assert.equal(res.body.includes(SECRET), false, `${suffix} 泄露了目录外的文件`);
    }
    // 反向对照：目录里的 .js 用同样的请求形状确实取得到 —— 证明上一条不是「路由整个坏了」。
    const okRes = fakeRes();
    await chunks.handler(fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}/shared-ABC.js` }), okRes);
    assert.equal(okRes.status, 200);
    assert.ok(okRes.body.toString('utf8').includes('export const x = 1'));
  });

  it('★ 信任栅栏：非回环 Host / cross-site / 非回环 socket 一律 403', async () => {
    const { chunks } = chunksHarness();
    const bad = [
      fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}/library.js`, headers: { host: 'evil.example:80' } }),
      fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}/library.js`, headers: { 'sec-fetch-site': 'cross-site' } }),
      (() => {
        const req = fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}/library.js` });
        req.socket.remoteAddress = '10.0.0.8';
        return req;
      })(),
    ];
    for (const req of bad) {
      const res = fakeRes();
      await chunks.handler(req, res);
      assert.equal(res.status, 403);
      assert.equal(res.body.includes('LibraryApp'), false, '被拒的请求仍然拿到了文件内容');
    }
    // 反向对照：同一条路由对可信请求 200。
    const okRes = fakeRes();
    await chunks.handler(fakeReq({ url: `${CLIENT_CHUNKS_PREFIX}/library.js` }), okRes);
    assert.equal(okRes.status, 200);
  });
});
