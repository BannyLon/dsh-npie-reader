/**
 * 版本声明的**执行判据**：`package.json` 里的 dsh 版本要求，宿主到底读不读。
 *
 * ★ 这条判据存在的理由（2026-12-09 实测）：
 *   本插件的范围写在 **`dsh.engines.dsh`**（嵌套在 `dsh` 对象里），而宿主只认
 *   **顶层 `engines.dsh`**：
 *
 *     dsh-app-boot/lib/index.js:7990
 *     const engines = Object.hasOwn(fields, "engines") ? objectOf$1(fields.engines, …) : {};
 *     if (Object.hasOwn(engines, "dsh")) { … }
 *
 *   我搜遍宿主所有 `lib/*.js`，读 `dsh.engines` 的地方**一个都没有**
 *   （`dsh-plugin-manager:1799` 只是把 `pnpm view` 的 `engines` 原样透传）。
 *   也就是说那条范围**从来没参与过任何判断**，写与不写等价。
 *
 * ★ 为什么不能只断言「package.json 里有 engines.dsh 这个键」：
 *   那种断言对**放错层**完全免疫 —— 上面那个失效写法照样能让它变绿。
 *   所以这里的判据是**把宿主自己的 `evaluatePluginCompatibility` 请出来跑一遍**，
 *   用真宿主的判定函数回答「这个清单会被接受还是拒绝」。脚本 `check-host-contract.mjs`
 *   的 `LOOSE_ENGINES` 常量也顺带核一遍：它此前把错的写法当硬规矩守着。
 *
 * ★ 版本断言为什么同时要覆盖 alpha.4 与后续版本：
 *   写成 `>=0.2.3-alpha.4` 这类下界，`0.2.4` / `0.3.0` 必须仍然被接受；
 *   写成 `^0.2.3-alpha.4`，`0.3.0` 就该被拒。两种口径都得有断言兜着，
 *   否则「为了过 alpha.4 把上界焊死」这种改法也能蒙混过去。
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { resolveInstallRoot } from './helpers/host-tree.mjs';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
const installRoot = resolveInstallRoot();

/** 宿主自己的兼容性判定函数；找不到宿主时返回 undefined。 */
async function loadEvaluator() {
  const dir = installRoot && join(installRoot, 'node_modules', '@deepseek-ai', 'dsh-app-boot');
  if (!dir || !existsSync(join(dir, 'package.json'))) return undefined;
  const mod = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href);
  return typeof mod.evaluatePluginCompatibility === 'function' ? mod.evaluatePluginCompatibility : undefined;
}

/** 宿主自称的运行时版本（用它自己的 `getDshRuntimeVersion()`，不写死）。 */
async function loadRuntimeVersion() {
  const dir = installRoot && join(installRoot, 'node_modules', '@deepseek-ai', 'dsh-app-boot');
  if (!dir || !existsSync(join(dir, 'package.json'))) return undefined;
  const mod = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href);
  return typeof mod.getDshRuntimeVersion === 'function' ? mod.getDshRuntimeVersion() : undefined;
}

describe('版本声明：dsh 范围必须落在宿主真的会读的那一层', () => {
  it('顶层 engines.dsh 存在，嵌套 dsh.engines 不再重复声明', () => {
    assert.equal(typeof manifest.engines?.dsh, 'string',
      '宿主只读顶层 engines.dsh（dsh-app-boot:7990-7996）—— 写在 dsh.engines 里等于没写');
    assert.equal(manifest.dsh?.engines, undefined,
      'dsh.engines 宿主从不读取；留着它只会让人以为有版本约束');
  });

  it('用宿主自己的判定函数：当前运行时不被拒绝', async () => {
    const evaluate = await loadEvaluator();
    const runtime = await loadRuntimeVersion();
    if (!evaluate || !runtime) {
      assert.ok(true, '未找到宿主安装树，跳过（设 DSH_INSTALL_ROOT 可指定）');
      return;
    }
    const issue = evaluate(manifest, {}, runtime);
    assert.equal(issue, undefined,
      `宿主会拒绝本插件：${issue ? JSON.stringify(issue.requirements) : ''}（运行时 ${runtime}）`);
  });

  it('范围要覆盖 0.4.0-alpha.1 之后的版本，而不是把上界焊死在这一版', async () => {
    const evaluate = await loadEvaluator();
    if (!evaluate) {
      assert.ok(true, '未找到宿主安装树，跳过');
      return;
    }
    for (const later of ['0.4.0', '0.5.0']) {
      const issue = evaluate(manifest, {}, later);
      assert.equal(issue, undefined,
        `${later} 被拒了 —— 版本范围不该把后续版本挡在门外（当前 engines.dsh="${manifest.engines?.dsh}"）`);
    }
  });

  it('客户端注入的关联服务键用冒号形式（0.4.0-alpha.1 迁移）', () => {
    const client = readFileSync(join(pluginRoot, 'src', 'client', 'index.jsx'), 'utf8');
    assert.ok(client.includes("ctx.inject(['remote:rss']"),
      '客户端应注入 remote:rss（0.4.0-alpha.1 的关联服务键）');
    assert.ok(!/ctx\.inject\(\s*\[[^\]]*['"](?:remote|connection|uiSession)\./.test(client),
      '客户端还在用旧的点号关联服务键 —— 0.4.0 只靠静默兼容生效，后续破坏性发布会移除');
  });

  it('范围下界必须真的挡住更早的宿主 —— 否则等于没写约束', async () => {
    const evaluate = await loadEvaluator();
    if (!evaluate) {
      assert.ok(true, '未找到宿主安装树，跳过');
      return;
    }
    // 0.1.0 早于本插件的实测基线，必须被拒。
    const issue = evaluate(manifest, {}, '0.1.0');
    assert.notEqual(issue, undefined,
      `0.1.0 没有被拒 —— 说明这条范围没有下界作用（当前 engines.dsh="${manifest.engines?.dsh}"）`);
  });

  it('契约脚本的 EXPECTED_ENGINES 与 package.json 指向同一个值', () => {
    const script = readFileSync(join(pluginRoot, 'scripts', 'check-host-contract.mjs'), 'utf8');
    const match = /const EXPECTED_ENGINES = '([^']+)'/.exec(script);
    assert.ok(match, 'check-host-contract.mjs 里找不到 EXPECTED_ENGINES 常量');
    assert.equal(match[1], manifest.engines.dsh,
      '守卫脚本里的期望值与 package.json 已经不一致 —— 它会一边守着旧写法一边报错');
    assert.ok(!/pkg\.dsh\?\.engines\?\.dsh/.test(script),
      '守卫仍在读 dsh.engines.dsh（宿主不读的那一层），等于把错的写法定成了规矩');
  });
});

describe('版本声明：写坏的清单会被宿主明确拒绝（反向验证判据真的在用）', () => {
  it('把范围拧到不可满足时，宿主判定必须报出 engines.dsh', async () => {
    const evaluate = await loadEvaluator();
    if (!evaluate) {
      assert.ok(true, '未找到宿主安装树，跳过');
      return;
    }
    const broken = structuredClone(manifest);
    broken.engines = { ...broken.engines, dsh: '>=99.0.0' };
    const issue = evaluate(broken, {}, '0.2.3-alpha.4');
    assert.notEqual(issue, undefined, '宿主没拒绝一个不可能满足的范围 —— 判定函数没被真正驱动');
    assert.deepEqual(Object.keys(issue.requirements), ['engines.dsh'],
      '拒绝记录里应当只有 engines.dsh 这一条');
  });

  it('嵌套写法确实不生效（这条钉住宿主行为，不是钉住本插件）', async () => {
    const evaluate = await loadEvaluator();
    if (!evaluate) {
      assert.ok(true, '未找到宿主安装树，跳过');
      return;
    }
    const nested = structuredClone(manifest);
    delete nested.engines.dsh;
    nested.dsh = { ...(nested.dsh ?? {}), engines: { dsh: '>=99.0.0' } };
    assert.equal(evaluate(nested, {}, '0.2.3-alpha.4'), undefined,
      '宿主开始读 dsh.engines 了 —— 那本条第 2 项（删掉重复声明）的理由要重新评估');
  });
});

describe('版本声明：无宿主时也能自检清单形状', () => {
  it('engines.dsh 是非空字符串且不含 workspace: 协议', () => {
    assert.ok(typeof manifest.engines?.dsh === 'string' && manifest.engines.dsh.trim() !== '');
    assert.ok(!manifest.engines.dsh.includes('workspace:'),
      '按 v0.2.1-alpha.3/plugin-engines-dsh 指南，engines.dsh 里出现 workspace: 一律视为不兼容');
    assert.ok(!('@deepseek-ai/dsh' in (manifest.peerDependencies ?? {})),
      '声明了 dsh-* peer 会让内核升级重编号后集体标「异常」');
  });
});

// 保留：临时目录工具，供将来需要「写一份坏清单再读回」的用例使用。
void mkdtempSync; void tmpdir; void writeFileSync; void rmSync;
