/**
 * 构建目标必须与**宿主基线**对得上 —— 声明写对了、编译目标写旧了，等于白改。
 *
 * ★ 事实对照（2026-12-09 实测）：
 *   - 宿主基线：升级指南 `v0.2.3-alpha.1/node-24-22-3` —— 「DSH 要求 Node.js 24.22.3
 *     或更高的 24.x，或 26.13.1 或更高；不再支持更早的 Node.js 24 与 26」，
 *     `engines.node` 为 `^24.22.3 || >=26.13.1`。
 *   - 真机：Electron 内置 `process.version = v24.22.3`（`ELECTRON_RUN_AS_NODE` 实测）。
 *   - 本插件此前：`engines.node: ">=18"`、host 半区 `target: 'node22'`、两个 client 半区
 *     `target: 'chrome120'`。
 *
 * ★ 影响不是「会崩」，而是两件更隐蔽的事：
 *   ① `>=18` 让用户在 Node 18 上装得进去，然后撞宿主自己的限制 —— 报错来自宿主，
 *      用户会以为是宿主的问题；
 *   ② `node22` / `chrome120` 会把语法**往下编译**（可选链、`??=`、`Array.prototype.at`
 *      之类本来就能直接用的写法被转成更老的形态）。产物里出现的是「为旧运行时准备」
 *      的代码，而真机根本不需要 —— 体积与可读性都白付一份代价。
 *
 * ★ 这条用例只断言「目标不低于基线」，不断言「必须逐字等于某个值」：
 *   宿主抬到 Node 26 时，`node24` 仍然是对的（向下兼容），不该跟着红。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import * as esbuild from 'esbuild';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const buildSource = readFileSync(join(pluginRoot, 'build.mjs'), 'utf8');
const manifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));

/** 抽出 build.mjs 里所有 `target: '...'` 的值（保持出现顺序）。 */
function buildTargets() {
  return [...buildSource.matchAll(/target:\s*'([^']+)'/g)].map((match) => match[1]);
}

describe('构建目标：不低于宿主基线', () => {
  it('engines.node 是宿主基线 ^24.22.3 || >=26.13.1', () => {
    assert.equal(manifest.engines?.node, '^24.22.3 || >=26.13.1',
      `当前 engines.node = ${manifest.engines?.node}；真机 Electron 内置 v24.22.3，`
      + '声明 >=18 会让用户在更老的 Node 上装进去再撞宿主限制');
  });

  it('host 半区的 target 是 node24 或更高，不是 node22 及以下', () => {
    const targets = buildTargets();
    assert.ok(targets.length >= 3, `build.mjs 里的 target 少于 3 处（实际 ${JSON.stringify(targets)}）`);
    // 第一处是 host 半区（platform: 'node' 的那个 build），后两处是 client。
    const hostTarget = targets[0];
    const major = Number(/^node(\d+)/.exec(hostTarget)?.[1]);
    assert.ok(Number.isFinite(major), `host target 不是 nodeNN 形式：${hostTarget}`);
    assert.ok(major >= 24,
      `host 半区编译目标 ${hostTarget} 低于宿主基线 Node 24 —— 会把本来能直接用的语法白白往下转译`);
  });

  it('client 半区的 target 不低于 chrome120', () => {
    const chromeTargets = buildTargets().filter((target) => target.startsWith('chrome'));
    assert.ok(chromeTargets.length >= 2,
      `client 半区应有 2 处 chrome target（主 bundle + vendor），实际 ${JSON.stringify(chromeTargets)}`);
    for (const target of chromeTargets) {
      const major = Number(/^chrome(\d+)/.exec(target)?.[1]);
      assert.ok(Number.isFinite(major), `client target 不是 chromeNN 形式：${target}`);
      assert.ok(major >= 120, `client 半区编译目标 ${target} 低于 chrome120`);
    }
  });

  it('这些 target 真的能被 esbuild 接受（不是写了个不存在的名字）', async () => {
    for (const target of buildTargets()) {
      await assert.doesNotReject(
        () => esbuild.transform('const x = 1;', { target, loader: 'js' }),
        `${target} 不是 esbuild 认识的目标`,
      );
    }
  });
});
