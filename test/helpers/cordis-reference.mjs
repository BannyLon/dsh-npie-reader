/**
 * 真机 Cordis 的引用 —— 给「mock 保真度」测试当对照基准。
 *
 * ★ 为什么不是一条静态 import：插件的 `node_modules` 里没有 `@deepseek-ai/cordis`
 *   （它只存在于宿主安装树，且外部 link 插件的解析链上拿不到 —— 见
 *   `src/host/typert-lite.js` 顶部）。写静态 import 会让整个测试文件在没装宿主的
 *   机器上 import 失败，连「跳过」都表达不出来。
 *
 * ★ 找不到时 `Context` 是 `undefined`，调用方按 `skip` 处理并写明理由 ——
 *   「没验过」和「验过且通过」必须在输出里能分开。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveInstallRoot } from './host-tree.mjs';

const installRoot = resolveInstallRoot();
const cordisDir = installRoot && join(installRoot, 'node_modules', '@deepseek-ai', 'cordis');

/** 真机 `Context` 类；宿主不可用时为 undefined。 */
export let Context;

if (cordisDir && existsSync(join(cordisDir, 'package.json'))) {
  try {
    const mod = await import(pathToFileURL(join(cordisDir, 'lib', 'index.js')).href);
    Context = mod.Context;
  } catch {
    Context = undefined;
  }
}
