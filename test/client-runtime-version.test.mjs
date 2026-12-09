/**
 * 客户端半区声明的 React 版本，必须与**真机运行时**对得上 —— 而且装的必须是对的。
 *
 * ★ 事实对照（2026-12-09 实测）：
 *   - 真机：`dsh-client-ui-renderer/package.json` 的 `peerDependencies` 是
 *     `react: ^19.3.1` / `react-dom: ^19.3.1`；升级指南
 *     `v0.2.3-alpha.2/react-19-client-runtime` 第一句就是「DSH 不再支持 React 18」。
 *   - 本插件此前声明 `^18.2.0`（peer）与 `^18.3.1`（dev），`node_modules` 里装的也是
 *     18.3.1。
 *
 * ★ 为什么这个问题此前不报错：宿主兼容性检查只筛 `@deepseek-ai/dsh*`
 *   （`dsh-app-boot/lib/index.js` 的 `unmetRequirements`），`react` 不在筛选范围
 *   ⇒ 声明错成 18 也照样加载。这正是它必须被测试钉住的原因：唯一的信号来源就是测试。
 *
 * ★ 为什么断言「装的那份也要满足声明」，而不只断言「声明里写了 19」：
 *   只断声明是一张合格证。有人把 `devDependencies` 改成 19、`node_modules` 里仍是 18，
 *   这条就绿了，而 `test/annotation-panel-render.test.mjs` 那种「真渲染」验的仍然是
 *   React 18 的行为 —— 测试保真度与声明脱节，症状是「测试全绿、真机另一种表现」。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { hostPackageDir } from './helpers/host-tree.mjs';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));

/** 装着的某份包的版本，没装时为 undefined。 */
function installedVersion(name) {
  const file = join(pluginRoot, 'node_modules', name, 'package.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).version : undefined;
}

/**
 * `^x.y.z` 的最小判据：主版本相等且不低于下界。不引 semver —— 本仓库零运行时依赖，
 * 为一条断言加一个包不值得。判据只处理 `^` 形式，别的写法由断言自己报出来。
 */
function satisfiesCaret(version, range) {
  const parsed = /^\^(\d+)\.(\d+)\.(\d+)/.exec(range ?? '');
  assert.ok(parsed, `本判据只处理 ^x.y.z，实际收到 ${JSON.stringify(range)}`);
  const [, major, minor, patch] = parsed.map(Number);
  const actual = version.split(/[.-]/).slice(0, 3).map(Number);
  if (actual[0] !== major) return false;
  if (actual[1] !== minor) return actual[1] > minor;
  return actual[2] >= patch;
}

describe('客户端 React：声明与真机一致', () => {
  /**
   * 真机实际跑的是哪个 React —— 取**宿主 `dsh-client-ui-renderer` 的 devDependencies**。
   *
   * ★ 为什么不是它的 peerDependencies：实测那份清单里只有 `@deepseek-ai/cordis`。
   *   宿主把 react 记在 devDependencies 上（`react: ^19.3.1` / `react-dom: ^19.3.1`），
   *   在构建时作为 external 留给外壳注入 —— 这与升级指南
   *   `v0.2.3-alpha.2/react-19-client-runtime` 的说法一致：「Web 与 Desktop 外壳向
   *   浏览器模块表提供 React 19.3」。
   *   ★ 判据一开始写错了字段（读 peer），是测试自己先红了才发现的 —— 这条注释留着，
   *     免得下一个人照抄错的字段名再查一遍。
   */
  const hostReactRange = (() => {
    const dir = hostPackageDir('dsh-client-ui-renderer');
    if (!dir) return undefined;
    const hostManifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return hostManifest.devDependencies?.react;
  })();

  it('peerDependencies 给 react / react-dom 的是 ^19.x', () => {
    const expected = /^\^19\./;
    assert.match(manifest.peerDependencies?.react ?? '', expected,
      `插件声明 react=${manifest.peerDependencies?.react}；真机提供的是 React 19.3（宿主已不支持 18）`);
    assert.match(manifest.peerDependencies?.['react-dom'] ?? '', expected,
      `插件声明 react-dom=${manifest.peerDependencies?.['react-dom']}`);
  });

  it('声明的主版本与真机那份 react 一致', () => {
    if (hostReactRange === undefined) return; // 没装宿主：上一条已守住最低判据
    const hostMajor = /^\^(\d+)/.exec(hostReactRange)?.[1];
    const pluginMajor = /^\^(\d+)/.exec(manifest.peerDependencies?.react ?? '')?.[1];
    assert.equal(pluginMajor, hostMajor,
      `主版本不一致：插件 ^${pluginMajor} vs 真机 ${hostReactRange}（宿主 ui-renderer 的 devDependencies）`);
  });

  it('node_modules 里装的那份 react / react-dom 满足自己声明的范围', () => {
    for (const name of ['react', 'react-dom']) {
      const version = installedVersion(name);
      const declared = manifest.devDependencies?.[name];
      assert.ok(version, `node_modules 里没有 ${name} —— 真渲染测试会以别的方式失败，这里先明确报出来`);
      assert.ok(satisfiesCaret(version, declared),
        `装的 ${name}@${version} 不满足 devDependencies 的 ${declared}：`
        + '「真渲染」测试必须跑在真机同款的运行时上，否则它验的是另一个 React 的行为');
    }
  });

  it('两份 React 不许被打进客户端产物', () => {
    const build = readFileSync(join(pluginRoot, 'build.mjs'), 'utf8');
    for (const name of ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']) {
      assert.ok(build.includes(`'${name}'`),
        `build.mjs 的 client external 里没有 ${name} —— 一旦内联就会出现两份 React`);
    }
  });

  it('没用到 React 19 已移除的 API（清单来自官方升级指南）', () => {
    const removed = [
      'ReactDOM.render', 'findDOMNode', 'unmountComponentAtNode',
      'react-dom/test-utils', 'defaultProps', 'propTypes',
      'createContext', 'cloneElement',
    ];
    const dir = join(pluginRoot, 'src', 'client');
    const offenders = [];
    const walk = (current) => {
      for (const entry of readFileSync ? listDir(current) : []) {
        const full = join(current, entry);
        if (isDir(full)) { walk(full); continue; }
        if (!/\.(jsx|js)$/.test(entry)) continue;
        const source = readFileSync(full, 'utf8');
        for (const token of removed) {
          if (source.includes(token)) offenders.push(`${entry}: ${token}`);
        }
      }
    };
    walk(dir);
    assert.deepEqual(offenders, [],
      '这些 API 在 React 19 已移除或语义变更；命中即真机运行时失败');
    void readFileSync;
  });
});

// 目录遍历的两个小工具（本文件只用于上一条用例）。
import { readdirSync, statSync } from 'node:fs';
function listDir(current) { return readdirSync(current); }
function isDir(full) { return statSync(full).isDirectory(); }
