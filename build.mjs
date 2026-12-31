/**
 * Build dsh-npie-reader: host bundle (ESM, host runtimes external) + client
 * bundle (window.__ModuleLoader__ CJS wrapper, react/react-dom external).
 * esbuild is a local development dependency of this package.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ID = 'dsh-npie-reader';
// The settings page shows the version; inject it so the client bundle never
// has to pull the whole package.json (and its devDependencies) into the browser.
const { version: PLUGIN_VERSION } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));

// ---- 产物闸：不许把变异体打进发布包 ----------------------------------------
// ★ 0.20.2 的发布产物里，`digest-store.writeSkill` 是 `void dir;` —— 也就是
//   「导出前不清理旧目录」，重复导出会把上一版的章节文件留在包里。
//   源码是好的、测试是绿的、产物是坏的，三者可以**同时**成立。
//   变异脚本 `verify-book-skill-mutants.mjs` 会**原地改写**源码（换掉一行 → 跑测试
//   → 换回），一次几秒到几分钟；在这段窗口里跑 `node build.mjs`，打出来的就是
//   带变异体的包。⇒ 两道闸，缺一不可：
//   ① 日志说 running 就拒绝构建（挡「撞上窗口」）；
//   ② 构建后扫产物里有没有变异体特征串（与原因无关，手工临时改过忘改回也抓得住）。
const JOURNAL = join(here, 'test/.build/mut-journal.json');
if (existsSync(JOURNAL)) {
  let state = 'unknown';
  try {
    state = JSON.parse(readFileSync(JOURNAL, 'utf8'))?.state ?? 'unknown';
  } catch {
    state = 'unreadable';
  }
  if (state === 'running') {
    console.error('✗ 拒绝构建：变异测试正在改写源码（test/.build/mut-journal.json = running）。');
    console.error('  等它跑完再构建；若它已经被杀掉，重跑一次 scripts/verify-book-skill-mutants.mjs 会自动还原。');
    process.exit(1);
  }
}

mkdirSync(join(here, 'lib'), { recursive: true });

// ---- host ------------------------------------------------------------------

await esbuild.build({
  entryPoints: [join(here, 'src/host/index.js')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  /**
   * ★ 与宿主基线对齐：`node24`（2026-12-09）。
   *
   * 宿主要求 Node 24.22.3+ 或 26.13.1+（升级指南 `v0.2.3-alpha.1/node-24-22-3`），
   * 真机 Electron 内置 `v24.22.3`。此前写 `node22` 会把本来就能直接用的语法
   * （可选链、`??=`、`Array.prototype.at` 等）白白往下转译 —— 产物里出现的是
   * 「为旧运行时准备」的代码，而真机上根本不需要，体积与可读性各付一份代价。
   *
   * 写 24 而不是 26：esbuild 的 `node24` 已覆盖 Node 24.x 全部语法，
   * 而宿主抬到 26 时这一行不用跟着改（26 向下兼容 24）。
   */
  target: 'node24',
  /**
   * ★ 宿主也拿一份版本号（0.85.4）。
   *
   * 这一处不是「顺手加的」：宿主半区在**主进程**里，改完必须退出 dsh 重开才会
   * 重新加载；客户端半区在面板里，刷新就换。两者版本因此经常不一致，而症状
   * 恰好是「界面说已经修好，实际行为还是旧的」—— 上一轮就被这件事骗过一次
   * （`content-range` 补齐写完了，宿主却仍是两小时前加载的旧模块）。
   * 有了这个常量，`/library/audio-info` 能自报版本，客户端一比对就知道该信谁。
   */
  define: { __NPIE_READER_VERSION__: JSON.stringify(PLUGIN_VERSION) },
  outfile: join(here, 'lib/index.js'),
  external: ['@deepseek-ai/*', 'node:*'],
  sourcemap: false,
  logLevel: 'info',
  legalComments: 'none',
  banner: {
    js: [
      'import { createRequire as __createRequire } from "node:module";',
      'import { fileURLToPath as __fileURLToPath } from "node:url";',
      'import { dirname as __dirnameFn } from "node:path";',
      'const __filename = __fileURLToPath(import.meta.url);',
      'const __dirname = __dirnameFn(__filename);',
      'const require = __createRequire(import.meta.url);',
    ].join('\n'),
  },
});

// ---- vendor: 日记编辑器（Milkdown）-----------------------------------------
//
// ★ 单独打一个文件，不进 `lib/client.js`：373 KB 的第三方代码内联进去会直接撞破
//   「非第一方字节数为 0」那道闸，而那道闸守的正是这件事。客户端按需 `import()`
//   宿主托管的这个文件（前缀见 `src/library.js` 的 `EDITOR_VENDOR_PREFIX`）。
// ★ 这里**开 minify**（与主 bundle 相反）：主 bundle 不压缩是为了真机读懂调用栈，
//   而这一份是第三方代码，读它也没用；压缩后 373 KB。
// ★ react 不进来：用的是 Milkdown 的 vanilla API，所以产物是一个自足的 ESM，
//   宿主那边直接按 URL import 就行。
await esbuild.build({
  entryPoints: [join(here, 'src/vendor/editor-entry.js')],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'chrome120',
  outfile: join(here, 'vendor/editor/editor.mjs'),
  minify: true,
  sourcemap: false,
  logLevel: 'info',
  legalComments: 'none',
});

// ---- client ----------------------------------------------------------------

const banner = `window.__ModuleLoader__.load({
	id: "${PLUGIN_ID}",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
`;
const footer = `
		return module.exports;
	}
});
`;

/**
 * CSS 以**文本**内联进 client bundle，但**注释先剥掉**。
 *
 * ★ 为什么必须剥：这个仓库把说明写在 CSS 注释里（每一项样式为什么长这样），
 *   而 `refinements.css` 有 100+ KB 注释，其中绝大多数是中文 —— esbuild 会把
 *   非 ASCII 转成 `\uXXXX`（6 个字符换 1 个字），于是注释在产物里的体积是源码的
 *   六倍。实测：剥注释后 client bundle 从 ~1.01 MB 降到 ~0.72 MB。
 * ★ 为什么注释在运行期一个字节都不需要：它们既不是样式也不是行为，浏览器解析
 *   样式表时直接丢弃。
 * ★ 为什么不靠「把守卫的数字抬上去」：`test/build.test.mjs` 那条体积闸真正要抓的是
 *   「有整个依赖被内联进来了」（pdf.mjs 512 KB / pdf.worker.mjs 1.3 MB）。
 *   注释把基线顶高之后，闸就只能在「已经被自己撑肿」的尺子上报警 —— 牙就钝了。
 *   剥掉注释，它重新量的是**代码**。
 * ★ 只剥注释，不做别的压缩：不做 minify 是刻意的 —— 产物要能在真机上读懂调用栈。
 */
const stripCssComments = css => css.replace(/\/\*[\s\S]*?\*\//g, '');

const cssAsText = {
  name: 'css-as-text',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, (args) => ({
      contents: stripCssComments(readFileSync(args.path, 'utf8')),
      loader: 'text',
    }));
  },
};

await esbuild.build({
  entryPoints: [join(here, 'src/client/index.jsx')],
  plugins: [cssAsText],
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'chrome120',
  jsx: 'automatic',
  jsxImportSource: 'react',
  define: { __NPIE_READER_VERSION__: JSON.stringify(PLUGIN_VERSION) },
  outfile: join(here, 'lib/client.js'),
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/*'],
  sourcemap: false,
  logLevel: 'info',
  legalComments: 'none',
  banner: { js: banner },
  footer: { js: footer },
});

// ---- client chunks（按视图懒加载，0.97.0）---------------------------------
//
// 主包只留壳与订阅阅读页；日记 / 书架 / 论文 / 设置 / 发现页各自打成 ESM chunk，
// 由宿主静态路由（`CLIENT_CHUNKS_PREFIX`）托管，客户端第一次切过去才 `import()`。
// ★ 必须 ESM：浏览器原生 `import()` 只认 ESM；共用代码由 esbuild 的 `splitting`
//   自动抽成 `shared-<hash>.js`，每个 chunk 相对 `./shared-…js` 引用。
// ★ React 不内联：`alias` 把 `react` / `react/jsx-runtime` / `react-dom` 指到
//   `src/client/chunk-runtime/*-shim.js`，替身从主包挂到 `globalThis` 的宿主 React
//   转发（静态路由的 chunk 解析不到裸模块名）。
// ★ 每次先清空输出目录：hash 名随代码变化，旧文件堆着会让「哪个 shared 才是现在用的」
//   变成靠猜，也会让发布包越滚越大。
const clientChunksDir = join(here, 'lib', 'client-chunks');
rmSync(clientChunksDir, { recursive: true, force: true });
await esbuild.build({
  entryPoints: {
    library: join(here, 'src/client/chunks/library.jsx'),
    papers: join(here, 'src/client/chunks/papers.jsx'),
    diary: join(here, 'src/client/chunks/diary.jsx'),
    settings: join(here, 'src/client/chunks/settings.jsx'),
    discover: join(here, 'src/client/chunks/discover.jsx'),
  },
  outdir: clientChunksDir,
  entryNames: '[name]',
  chunkNames: 'shared-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  jsx: 'automatic',
  jsxImportSource: 'react',
  alias: {
    react: join(here, 'src/client/chunk-runtime/react-shim.js'),
    'react/jsx-runtime': join(here, 'src/client/chunk-runtime/jsx-runtime-shim.js'),
    'react-dom': join(here, 'src/client/chunk-runtime/react-dom-shim.js'),
  },
  plugins: [cssAsText],
  define: { __NPIE_READER_VERSION__: JSON.stringify(PLUGIN_VERSION) },
  sourcemap: false,
  logLevel: 'info',
  legalComments: 'none',
});

/**
 * 从变异脚本里把 `from` / `to` 配对抽出来，检查产物里有没有「被换掉的那一行」。
 *
 * ★ 不去 `import` 那个脚本：它在顶层就把整套测试跑一遍，import 等于又跑一次。
 *   所以按文本配对 —— 每条变异体是 `from: '...'` 紧跟 `to: '...'`，`mutate:`
 *   那两条没有这对字段，自然跳过。
 * ★ 只认长度 ≥ 12 的 `to`：太短的串（`true`、`{}`）在任何产物里都能撞上。
 */
function mutantPairs() {
  const text = readFileSync(join(here, 'scripts/verify-book-skill-mutants.mjs'), 'utf8');
  const unescape = value => value.replace(/\\(.)/g, (_, ch) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch));
  const marks = [...text.matchAll(/\b(from|to):\s*'((?:[^'\\]|\\.)*)'/g)]
    .map(m => ({ kind: m[1], value: unescape(m[2]) }));
  const pairs = [];
  for (let i = 0; i + 1 < marks.length; i += 1) {
    if (marks[i].kind === 'from' && marks[i + 1].kind === 'to') pairs.push([marks[i].value, marks[i + 1].value]);
  }
  return pairs;
}

const hostBundle = readFileSync(join(here, 'lib/index.js'), 'utf8');
const baked = mutantPairs().filter(([from, to]) => to.length >= 12 && hostBundle.includes(to) && !hostBundle.includes(from));
if (baked.length > 0) {
  console.error('\n✗ 产物里发现变异体 —— 这些行本该是正常实现：');
  for (const [from, to] of baked) {
    console.error(`   正常写法: ${from.trim().slice(0, 100)}`);
    console.error(`   产物里是: ${to.trim().slice(0, 100)}`);
  }
  console.error('  ⇒ 构建时源码处于被改写状态。先把源码还原，再重新构建，这份产物不要发。');
  process.exit(1);
}

const hostSize = statSync(join(here, 'lib/index.js')).size;
const clientSize = statSync(join(here, 'lib/client.js')).size;
console.log(`host   lib/index.js  ${(hostSize / 1024).toFixed(1)} KB`);
console.log(`client lib/client.js ${(clientSize / 1024).toFixed(1)} KB`);
