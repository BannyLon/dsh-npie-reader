/**
 * 按需加载视图 chunk（0.97.0 客户端拆包）。
 *
 * 动机：客户端主包原本 1.9 MB，启动时（哪怕只想看订阅列表）就要把日记、书架、
 * 论文、设置页、190 KB 目录 JSON 全部解析执行一遍（实测 Chrome 解析执行 83.7 ms）。
 * 现在主包只留壳与订阅阅读页，其余视图是宿主托管的 ESM 文件，第一次切到那个
 * 视图时才 `import()`。
 *
 * ★ 加载走宿主静态路由（前缀见 `CLIENT_CHUNKS_PREFIX`），不是 CDN，也不是内联
 *   `eval`：`import()` 由浏览器原生按相对本机的绝对路径取，CSP 不需要放开 eval。
 * ★ 每个视图只加载一次（`loaded` 表缓存 Promise）；失败**不缓存**失败结果，
 *   下次打开还会重试 —— 一次网络抖动不该让设置页永远打不开。
 *
 * ★ 0.97.0 修补（切换闪屏）：主包与每个 chunk 是**两次 esbuild 构建**的产物，
 *   `lazy-chunk.js` 在两个产物里各有一份模块实例。若缓存 Map 放在模块作用域，
 *   在 chunk 里发起的预取写的是 chunk 那份，主包那份永远看不到。所以缓存表挂在
 *   `globalThis` 的 `Symbol.for` 键上 —— 同一个窗口里所有副本共用同一张表。
 *   有了共享表，`peekChunk` 才能在预取完成后让 `lazyView` **同步**渲染组件，
 *   切换时不再经过 `Suspense` 的「正在加载…」占位（详见 `view-chunks.js`）。
 */
import { createElement, lazy, Suspense } from 'react';
import { CLIENT_CHUNKS_PREFIX } from '../library.js';

const REGISTRY_KEY = Symbol.for('dsh-npie-reader.lazy-chunks.v1');

/** 同一窗口内所有 `lazy-chunk.js` 副本共用的缓存表。 */
function chunkRegistry() {
  const existing = globalThis[REGISTRY_KEY];
  if (existing !== undefined) return existing;
  const created = { loaded: new Map(), resolved: new Map() };
  globalThis[REGISTRY_KEY] = created;
  return created;
}

const chunks = chunkRegistry();

/** 某个视图 chunk 的 URL（供测试与排障核对前缀与文件名）。 */
export function chunkUrl(name) {
  return `${CLIENT_CHUNKS_PREFIX}/${name}.js`;
}

/**
 * 取某个视图 chunk（进程内只成功加载一次；失败不占坑，下次打开重新请求）。
 *
 * `importer` 只为测试可注入：默认是浏览器原生 ESM `import()`，测试里换成桩来验证
 * 「成功缓存 / 失败不缓存」，否则在 Node 里只会得到 ERR_MODULE_NOT_FOUND。
 */
export function loadChunk(name, importer = (url) => import(url)) {
  let pending = chunks.loaded.get(name);
  if (pending === undefined) {
    pending = Promise.resolve()
      .then(() => importer(chunkUrl(name)))
      .then((module) => {
        // 只有成功才进 `resolved`：`peekChunk` 的命中即代表「可同步渲染」。
        chunks.resolved.set(name, module);
        return module;
      })
      .catch((error) => {
        // 失败不占坑：下次打开重新请求。
        chunks.loaded.delete(name);
        chunks.resolved.delete(name);
        throw error;
      });
    chunks.loaded.set(name, pending);
  }
  return pending;
}

/** 已经加载完成的 chunk 模块；未加载或上次失败时返回 `undefined`。 */
export function peekChunk(name) {
  return chunks.resolved.get(name);
}

/** 取具名导出，导出缺失时报一个能定位到 chunk 名的错误。 */
function pickExport(module, chunkName, exportName) {
  const component = module[exportName];
  if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
    throw new Error(`dsh-npie-reader: chunk ${chunkName} 缺少导出 ${exportName}`);
  }
  return component;
}

/**
 * 包一个懒加载视图：返回一个可直接当普通组件用的函数组件（带 Suspense 边界）。
 *
 * ★ Suspense 边界放在**这里**而不是每个调用点：调用方（ReaderPage / LibraryApp）
 *   只需要把 `<LibraryApp .../>` 换成同名常量即可，不会因为某个分支漏包 Suspense
 *   而在真正渲染时才炸出「A component suspended while responding to synchronous input」。
 * ★ 已经预取完成（`peekChunk` 命中）时**同步**渲染真正组件，不经过 Suspense：
 *   `React.lazy` 对已兑现的 Promise 仍会挂起一个微任务，一帧的「正在加载…」就来自那里。
 */
export function lazyView(chunkName, exportName) {
  const Lazy = lazy(async () => {
    const module = await loadChunk(chunkName);
    return { default: pickExport(module, chunkName, exportName) };
  });
  function LazyView(props) {
    const module = peekChunk(chunkName);
    if (module !== undefined) return createElement(pickExport(module, chunkName, exportName), props);
    return createElement(
      Suspense,
      { fallback: createElement('div', { className: 'npr-lazy-view', role: 'status' }, '正在加载…') },
      createElement(Lazy, props),
    );
  }
  LazyView.displayName = `LazyView(${chunkName}:${exportName})`;
  return LazyView;
}
