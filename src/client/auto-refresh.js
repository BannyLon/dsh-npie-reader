/**
 * 自动刷新的节流判据（0.97.1）。
 *
 * 背景：`ReaderPage` 在窗口重新获得焦点（focus）时调一次 `refresh()`，
 * 之前没有任何最小间隔 —— alt-tab 切一下就把所有订阅源重抓一遍（实测本机 10 个源）。
 * 源站限流、网络流量、主进程负载都白花；而 15 分钟的定时刷新本来就在。
 *
 * 纯函数放在这里而不是写死在组件里：时间语义可以直接用假时间戳断言，
 * 不必起浏览器。`ReaderPage` 的手动刷新按钮**不走**这个判据（用户点了就刷）。
 */

/** 定时自动刷新的周期。面板开着时每 15 分钟一次。 */
export const AUTO_REFRESH_INTERVAL_MS = 15 * 60_000;
/** 焦点触发（以及任何自动触发）的最小间隔。手动刷新不受限。 */
export const AUTO_REFRESH_MIN_INTERVAL_MS = 10 * 60_000;

/**
 * 这次自动触发该不该真的去刷新。
 *
 * @param {number} now - 当前时间（毫秒）。
 * @param {number} lastAt - 上一次刷新开始的时间（毫秒）；0 / 未刷过 ⇒ 放行。
 * @param {{ hidden?: boolean, minInterval?: number }} [options]
 *   `hidden: true` = 页面在后台标签页：不刷，省流量也省源站配额。
 * @returns {boolean}
 */
export function shouldAutoRefresh(now, lastAt, { hidden = false, minInterval = AUTO_REFRESH_MIN_INTERVAL_MS } = {}) {
  if (hidden) return false;
  if (!Number.isFinite(lastAt) || lastAt <= 0) return true;
  if (!Number.isFinite(now)) return false;
  // 时钟回拨（now < lastAt）时也不刷：差值负数会被当成「刚刷过」，等于是保守方向。
  return now - lastAt >= minInterval;
}
