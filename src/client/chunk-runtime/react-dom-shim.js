/** `react-dom` 替身（0.97.0）：chunk 里只有 `createPortal`（弹层挂到 body 上）。 */
const ReactDOM = globalThis.__dshNpieReaderReactDOM;

export default ReactDOM;
export const createPortal = ReactDOM.createPortal;
export const flushSync = ReactDOM.flushSync;
