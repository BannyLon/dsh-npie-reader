/**
 * 定位「真机宿主安装树」—— 测试要对照的对象。
 *
 * 为什么单独一个模块：`scripts/check-host-contract.mjs` 与新增的
 * `test/host-contract.test.mjs` 必须问**同一棵树**。两份各自的候选路径清单
 * 一旦漂移，症状是「守卫全绿、测试全红」或者反过来 —— 而两边都能跑通，
 * 只有人肉对照才能发现。判据只有一份：`resolveInstallRoot()`。
 *
 * ★ 找不到时**返回 undefined，不抛**：包里没有任何一份「必须装宿主」的假设。
 *   调用方要么跳过（并明确写进 skip 理由），要么自己决定这是失败。
 *   抛错会让 `npm test` 在没装宿主的机器上直接炸掉，而不是给出「跳过了什么」。
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 宿主安装树（`@deepseek-ai/dsh`）的绝对路径，找不到时为 undefined。 */
export function resolveInstallRoot(env = process.env) {
  if (env.DSH_INSTALL_ROOT) {
    return existsSync(join(env.DSH_INSTALL_ROOT, 'package.json')) ? env.DSH_INSTALL_ROOT : undefined;
  }
  const candidates = [
    join(homedir(), '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh',
    join(homedir(), 'node_modules', '@deepseek-ai', 'dsh'),
  ];
  return candidates.find((candidate) => existsSync(join(candidate, 'package.json')));
}

/** 宿主安装树里某个 `@deepseek-ai/*` 包的目录。 */
export function hostPackageDir(name) {
  const root = resolveInstallRoot();
  if (!root) return undefined;
  const dir = join(root, 'node_modules', '@deepseek-ai', name);
  return existsSync(join(dir, 'package.json')) ? dir : undefined;
}
