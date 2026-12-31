/**
 * 懒加载 chunk 里的 `react` 替身（0.97.0 客户端拆包）。
 *
 * ★ 为什么浏览器里的懒加载 chunk 不能直接 `import 'react'`：
 *   主包由宿主 `window.__ModuleLoader__` 装载，`react` 由宿主通过 `require` 注入；
 *   懒加载 chunk 是浏览器原生 ESM，裸模块名在浏览器里解析不到。于是主包启动时把
 *   宿主给的 React 挂到 `globalThis`，chunk 构建时把 `react` 别名到这个替身 ——
 *   每个 chunk 只多几行转发，不重复打包 React（体积闸也守着「非第一方字节为 0」）。
 *
 * ★ 必须逐个静态导出，不能用 `export const { ... } = React`：
 *   esbuild 对 ESM 具名导入做静态分析，解构导出它会报 `No matching export`。
 *   新增 chunk 用到的 React 符号时，在这里补一行；没补的会在 `npm run build` 露出来。
 * ★ 只列当前真正用到的（外加 React 19 没移除的少数）：这张表同时在
 *   `client-runtime-version.test.mjs` 的「已移除 API」扫描范围内，多列一个
 *   用不到的旧顶层 API 就会把那条守卫弄红。
 */
const React = globalThis.__dshNpieReaderReact;

export default React;

// 组件与顶层 API（当前 chunk 用到：Component / Fragment / Suspense / createElement / lazy / memo）
export const Component = React.Component;
export const Fragment = React.Fragment;
export const Suspense = React.Suspense;
export const createElement = React.createElement;
export const lazy = React.lazy;
export const memo = React.memo;

// Hooks
export const useCallback = React.useCallback;
export const useDeferredValue = React.useDeferredValue;
export const useEffect = React.useEffect;
export const useLayoutEffect = React.useLayoutEffect;
export const useMemo = React.useMemo;
export const useRef = React.useRef;
export const useState = React.useState;
export const useSyncExternalStore = React.useSyncExternalStore;
