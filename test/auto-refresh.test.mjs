/**
 * 自动刷新节流（0.97.1）：纯函数的时间语义 + ReaderPage 确实接上了它。
 *
 * 之前 focus 事件直接调 refresh()，每次 alt-tab 回来都全量重抓所有订阅源。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  AUTO_REFRESH_INTERVAL_MS, AUTO_REFRESH_MIN_INTERVAL_MS, shouldAutoRefresh,
} from '../src/client/auto-refresh.js';

const here = dirname(fileURLToPath(import.meta.url));
const reader = readFileSync(join(here, '../src/client/ReaderPage.jsx'), 'utf8');

describe('自动刷新节流（0.97.1）', () => {
  it('距上次刷新不足 10 分钟 ⇒ 不刷；到点 ⇒ 刷', () => {
    const last = 1_000_000;
    assert.equal(shouldAutoRefresh(last + 9 * 60_000, last), false);
    assert.equal(shouldAutoRefresh(last + AUTO_REFRESH_MIN_INTERVAL_MS - 1, last), false);
    assert.equal(shouldAutoRefresh(last + AUTO_REFRESH_MIN_INTERVAL_MS, last), true);
    assert.equal(shouldAutoRefresh(last + 60 * 60_000, last), true);
  });

  it('从没刷过（lastAt = 0）⇒ 放行；后台标签页（hidden）⇒ 一律不刷', () => {
    assert.equal(shouldAutoRefresh(5_000, 0), true);
    assert.equal(shouldAutoRefresh(5_000, 0, { hidden: true }), false);
    assert.equal(shouldAutoRefresh(5_000, 0, { hidden: false }), true);
    assert.equal(shouldAutoRefresh(10_000_000, 1_000_000, { hidden: true }), false);
  });

  it('时钟回拨 / 非法时间 ⇒ 保守不刷（lastAt 缺失按「没刷过」放行）', () => {
    // 时钟回拨：now < lastAt，差值负数 → 不刷（保守方向）
    assert.equal(shouldAutoRefresh(1_000_000 - 60_000, 1_000_000), false);
    // now 不是有效数字 → 不刷
    assert.equal(shouldAutoRefresh(Number.NaN, 1_000_000), false);
    // lastAt 无效（NaN / 负数）⇒ 当作没刷过
    assert.equal(shouldAutoRefresh(5_000, Number.NaN), true);
    assert.equal(shouldAutoRefresh(5_000, -1), true);
  });

  it('定时周期 15 分钟、节流间隔 10 分钟，且 ReaderPage 真的接上了', () => {
    assert.equal(AUTO_REFRESH_INTERVAL_MS, 15 * 60_000);
    assert.equal(AUTO_REFRESH_MIN_INTERVAL_MS, 10 * 60_000);
    assert.match(reader, /shouldAutoRefresh\(Date\.now\(\), lastAutoRefreshRef\.current/, 'focus 触发必须过节流判据');
    assert.match(reader, /setInterval\(tick, AUTO_REFRESH_INTERVAL_MS\)/);
    assert.match(reader, /addEventListener\('focus', tick\)/);
    assert.match(reader, /lastAutoRefreshRef\.current = Date\.now\(\)/, 'refresh() 要记下刷新时刻');
    // 手动刷新按钮仍然直接调 refresh，不经过节流
    assert.match(reader, /onClick=\{\(\) => void refresh\(channel\)\}/);
  });
});
