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
 */
import { createElement, lazy, Suspense } from 'react';
import { CLIENT_CHUNKS_PREFIX } from '../library.js';

const loaded = new Map();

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
  let pending = loaded.get(name);
  if (pending === undefined) {
    pending = Promise.resolve()
      .then(() => importer(chunkUrl(name)))
      .catch((error) => {
        // 失败不占坑：下次打开重新请求。
        loaded.delete(name);
        throw error;
      });
    loaded.set(name, pending);
  }
  return pending;
}

/**
 * 包一个懒加载视图：返回一个可直接当普通组件用的函数组件（带 Suspense 边界）。
 *
 * ★ Suspense 边界放在**这里**而不是每个调用点：调用方（ReaderPage / LibraryApp）
 *   只需要把 `<LibraryApp .../>` 换成同名常量即可，不会因为某个分支漏包 Suspense
 *   而在真正渲染时才炸出「A component suspended while responding to synchronous input」。
 */
export function lazyView(chunkName, exportName) {
  const Lazy = lazy(async () => {
    const module = await loadChunk(chunkName);
    const component = module[exportName];
    if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
      throw new Error(`dsh-npie-reader: chunk ${chunkName} 缺少导出 ${exportName}`);
    }
    return { default: component };
  });
  function LazyView(props) {
    return createElement(
      Suspense,
      { fallback: createElement('div', { className: 'npr-lazy-view', role: 'status' }, '正在加载…') },
      createElement(Lazy, props),
    );
  }
  LazyView.displayName = `LazyView(${chunkName}:${exportName})`;
  return LazyView;
}
