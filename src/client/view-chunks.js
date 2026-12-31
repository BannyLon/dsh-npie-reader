/**
 * 主视图 → 视图 chunk 的唯一映射，以及切换前的预取入口（0.97.0 闪屏修补）。
 *
 * 为什么需要它：
 *   视图 chunk 第一次 `import()` 要几十毫秒，原先的 `<Suspense fallback="正在加载…">`
 *   会整整占一帧 —— 用户看到的就是「每次切视图都闪一下加载页」。
 *   现在切换动作**先**把目标 chunk 加载完，旧视图留在原地，新视图就绪后一次性换过去；
 *   指针悬停 / 键盘聚焦在切换按钮上时也会提前预取，所以正常点击几乎是零等待。
 *
 * ★ 映射只在这里写一份：`lazyView` 的构造与 `preloadView` 的预取读同一张表，
 *   否则改了一处名字另一处还在按旧名字加载（症状是「预取永远没命中、每次切换还是闪」）。
 */
import { loadChunk } from './lazy-chunk.js';

export const VIEW_CHUNKS = {
  library: { chunk: 'library', exportName: 'LibraryApp' },
  paper: { chunk: 'papers', exportName: 'PapersApp' },
  diary: { chunk: 'diary', exportName: 'DiaryApp' },
  settings: { chunk: 'settings', exportName: 'SettingsPage' },
  discover: { chunk: 'discover', exportName: 'Discover' },
};

/**
 * 预取某个主视图的 chunk。`feeds` 在主包里、没有 chunk，立刻完成。
 * 失败不在这里吞掉也不缓存：调用方负责兜底（切换仍会继续，渲染时懒加载器会重试）。
 */
export function preloadView(mode) {
  const entry = VIEW_CHUNKS[mode];
  if (entry === undefined) return Promise.resolve();
  return loadChunk(entry.chunk);
}
