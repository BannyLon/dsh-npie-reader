/**
 * `scripts/verify-all.mjs` 里 `tapExpect` 判据的**回归测试**。
 *
 * ★ 这个文件存在的理由（2026-12-06 现场）：`test` 门禁在本机 Node 24 上全红，
 *   而 4351 条用例其实一条没挂。根因是 Node 22 起 `node --test` 的默认 reporter
 *   从 TAP 换成了 spec：输出 `ℹ tests 4351` 而不是 `# tests 4351`，`tapExpect`
 *   正则读不到汇总，于是把「全过」判成「读不到 TAP 汇总」。
 *   ★ 危险的方向是**绿灯**那一半：如果当时是反过来（默认改成 TAP、判据只认 spec），
 *   门禁会一直显示 ok 而其实什么都没验。所以这里两个方向都钉住。
 *
 * ★ 为什么直接测判据而不是跑一次 `verify-all.mjs`：跑真门禁要几分钟且要构建产物，
 *   而这条判据是**纯函数**（输出字符串 → 人话结论），单测它才是对症的。
 *   真门禁在 CI 里另有一条完整跑（见 `.github/workflows/ci.yml`）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

/**
 * 从 `scripts/verify-all.mjs` **原样复制**的判据。
 *
 * ★ 复制而不是 import：那个文件是脚本（顶层就执行门禁），import 会把整套门禁跑一遍。
 *   为了不让这份副本悄悄漂开，下面 `与脚本同源` 那条用例会读源码、断言两边的
 *   正则与文案逐字一致 —— 漂开就红。
 */
function tapExpect(floor) {
  return (output) => {
    const tests = Number(/# tests (\d+)/.exec(output)?.[1] ?? NaN);
    const fail = Number(/# fail (\d+)/.exec(output)?.[1] ?? NaN);
    if (!Number.isFinite(tests) || !Number.isFinite(fail)) {
      return '读不到 TAP 汇总（# tests / # fail）—— 它没跑完，或者跑的根本不是 node --test';
    }
    if (fail > 0) return `TAP 报 ${fail} 条失败，但进程退出码是成功 —— 别信退出码`;
    if (tests < floor) return `只跑了 ${tests} 条用例（下限 ${floor}）—— 大片用例没被执行`;
    return null;
  };
}

describe('test 门禁的 TAP 判据', () => {
  const expectOk = tapExpect(1000);

  it('TAP 输出、全过、够数 → 通过', () => {
    const output = ['# tests 4351', '# pass 4351', '# fail 0'].join('\n');
    assert.equal(expectOk(output), null);
  });

  it('★ spec reporter 的输出必须判失败（这是 2026-12-06 那次假红的形状）', () => {
    // 注意：这里**故意**用 Node 24 的 spec 汇总行。判据必须认不出来就报错，
    // 而不是从 `ℹ pass` 里凑一个数 —— 凑数会让「reporter 换了」这件事再也查不出来。
    const output = ['ℹ tests 4351', 'ℹ suites 935', 'ℹ pass 4351', 'ℹ fail 0'].join('\n');
    const verdict = expectOk(output);
    assert.notEqual(verdict, null, 'spec 输出必须被判失败，否则门禁会在 reporter 变更后静默失去牙');
    assert.match(verdict, /读不到 TAP 汇总/);
  });

  it('有失败用例 → 判失败，且点名「别信退出码」', () => {
    const output = ['# tests 4351', '# pass 4350', '# fail 1'].join('\n');
    assert.match(expectOk(output), /别信退出码/);
  });

  it('用例数低于下限 → 判失败（防「大片用例没被执行」）', () => {
    const output = ['# tests 50', '# pass 50', '# fail 0'].join('\n');
    assert.match(expectOk(output), /只跑了 50 条/);
  });

  it('输出为空 → 判失败（没跑完 / 跑的不是 node --test）', () => {
    assert.match(expectOk(''), /读不到 TAP 汇总/);
  });

  it('与脚本同源：verify-all.mjs 必须钉 TAP reporter，判据正则不许漂开', async () => {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
    const source = await readFile(join(root, 'scripts', 'verify-all.mjs'), 'utf8');

    // ① 必须显式钉 TAP reporter —— 这条是本次修复的核心，删掉就回到假红
    assert.match(
      source,
      /nodeArgs:\s*\['--test',\s*'--test-reporter=tap'\]/,
      'test 门禁必须钉 --test-reporter=tap：Node 22 起默认 reporter 是 spec，不钉会读不到 TAP 汇总',
    );

    // ② 判据的两条正则与文案必须与上面这份副本一致
    assert.ok(source.includes('const tests = Number(/# tests (\\d+)/.exec(output)?.[1] ?? NaN);'),
      '判据的 # tests 正则与测试里的副本不一致');
    assert.ok(source.includes('const fail = Number(/# fail (\\d+)/.exec(output)?.[1] ?? NaN);'),
      '判据的 # fail 正则与测试里的副本不一致');
    assert.ok(source.includes('读不到 TAP 汇总'),
      '判据的文案与测试里的副本不一致');
  });

  it('变异门禁也钉 TAP reporter（Node 22+ 默认 spec，不钉会抓不到失败用例名）', async () => {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
    const source = await readFile(join(root, 'scripts', 'verify-speech-mutants.mjs'), 'utf8');
    assert.match(
      source,
      /--test',\s*'--test-reporter=tap'/,
      'verify-speech-mutants.mjs 必须显式传 --test-reporter=tap：否则 Node 24 上 failingNames 恒为空',
    );
  });
});
