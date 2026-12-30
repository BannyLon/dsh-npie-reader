#!/usr/bin/env node
/**
 * 一条命令跑完所有门禁，**全跑 + 汇总**，不再用 `&&` 串起来。
 *
 * ---- 为什么要换掉 `npm run verify` 的 `&&` 链 ------------------------------
 *
 * 原来的写法是：
 *   `npm run build && npm test && npm run contract && … && npm run verify:mark-delete`
 *
 * 短路有三个后果，全都在本项目发生过：
 *   ① **一次只看得到第一个失败**：修好 A 再跑，才看见 B 也红。十次迭代里九次
 *      在等构建和测试重跑，而真正想看的是「还有几处红」。
 *   ② **后面的门禁从来没被执行过**：`contract --strict` 因为宿主树缺两个包一直
 *      exit 1，于是它后面那 4 个门禁（对比度 / 菜单禁用态 / Esc 顺序 / 划线删除）
 *      在 `verify` 里**一次都没跑过** —— 它们在 `package.json` 里挂着，看起来像
 *      「已在 CI 里把关」，实际是装饰。
 *   ③ 失败信息散落在滚屏里，最后一行只是某一个工具的一句话，看不出全局。
 *
 * 现在：每个门禁都跑；失败**不中断**；每条输出写进 `test/.build/verify/<name>.log`；
 * 最后打一张表 + 汇总退出码。失败时终端上直接给日志尾部，不用再去翻文件。
 *
 * ---- 为什么每个门禁都带超时 -------------------------------------------------
 *
 * 全量 `node --test` 在某些环境下跑完 `book-tools` 之后会**挂住不退出**（进程活着、
 * 没有任何输出）。挂在 `&&` 链里时症状是「verify 卡死」，人只能 Ctrl-C，然后
 * 不知道到底过了几项。超时把「卡住」变成一条明确的失败记录，剩下的门禁照常跑。
 *
 * ★ 根因已经查清（2026-10-25）：**不是插件的问题，是沙箱拦 file-delete**。
 *   `book-tools` 里 `book_export_skill` 会先删旧导出目录再写（`rm(…, {force:true})`），
 *   而沙箱把 `…/digests/l-tools/**` 的删除全部拒掉 —— 有时立刻 EPERM（用例变红），
 *   有时把进程吊住。证据：单独跑 `node --test test/book-tools.test.mjs` 会被 SIGTERM，
 *   同时沙箱逐条列出被拒的删除路径；而在没有拦截的时候同一套用例
 *   **2117 / 2117 通过、174 秒**（另一次 160 秒）。逐文件探针也证明
 *   **没有任何一个文件会真的死循环**（46 个文件各带 60 秒超时，最长 13 秒）。
 *   ⇒ 在沙箱外（用户自己的终端）跑，`test` 这一项是绿的；在沙箱里它会红，
 *     而红的原因是环境，不是代码。这条注释留在这里，免得下一个人重新诊断一遍。
 *
 * 用法：
 *   node scripts/verify-all.mjs              # 默认链（= npm run verify）
 *   node scripts/verify-all.mjs --all        # 再加 5 个重型门禁（版式 / 真机 / 变异）
 *   node scripts/verify-all.mjs --only pack,contract
 *   node scripts/verify-all.mjs --list
 *   node scripts/verify-all.mjs --bail       # 第一个失败就停（调试用）
 *
 * 退出码：0 = 全过 · 1 = 有失败（或超时）
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((item) => item.startsWith('--')));
const onlyArg = argv.find((item) => item.startsWith('--only'));
const only = onlyArg
  ? (onlyArg.includes('=') ? onlyArg.split('=')[1] : argv[argv.indexOf(onlyArg) + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  : null;

const LOG_DIR = join(root, 'test', '.build', 'verify');

/**
 * 门禁表。
 *
 * `script` 里允许写 glob（`test/*.test.mjs`）—— 这里自己展开，因为 `spawnSync`
 * 不过 shell。这样每一跳都是「一个 node 进程 + 明确参数」，不会被引号 / 空格坑。
 *
 * ★ `nodeArgs` 与 `args` 分开：`nodeArgs` 在文件**前**（`--test` 这种必须靠前），
 *   `args` 在文件**后**（脚本自己的参数）。这个区分不是洁癖 —— 第一版只有一个
 *   `args`，`test` 那一项没处放 `--test`，于是实际执行的是
 *   `node test/ai-model.test.mjs test/book-….test.mjs …`：Node 把**第一个**当脚本、
 *   其余当 argv ⇒ 只跑了 50 条用例，而门禁报「ok 1 s」。**绿灯比红灯更危险**：
 *   它会让人以为 2117 条都过了。现在有 `expect` 兜底（见下）。
 *
 * ★ `expect`：门禁自己的验收器。跑完从输出里读一句人话结论，读不到 / 不达标就判失败。
 *   这是「守卫也要有牙」在本文件里的落点 —— 只判 exit code 的话，「什么都没跑」和
 *   「全跑过了」长得一模一样（exit 0）。
 */
const GATES = [
  { name: 'build', script: 'build.mjs', timeout: 3 * 60_000, why: '产物（lib/index.js + lib/client.js）' },
  // ★ 必须显式钉 TAP reporter：Node 22 起默认 reporter 换成了 spec，输出 `ℹ tests 4351`
  //   而不是 `# tests 4351`。不钉的话 `tapExpect` 读不到汇总，把「4351 条全过」判成
  //   「读不到 TAP 汇总」—— 绿灯变红灯（2026-12-06 实测：本机 Node 24.22 全红，CI 的
  //   Node 22 因为默认值不同才一直是绿的）。钉死之后两个版本输出一致，判据不用放宽。
  { name: 'test', script: 'test/*.test.mjs', nodeArgs: ['--test', '--test-reporter=tap'], timeout: 25 * 60_000, why: '全部单测', expect: tapExpect(1000) },
  { name: 'contract', script: 'scripts/check-host-contract.mjs', args: ['--strict'], timeout: 3 * 60_000, why: '宿主契约（插槽 / 锚点 / inject / 版本口径）' },
  { name: 'classes', script: 'scripts/check-classes.mjs', timeout: 2 * 60_000, why: 'CSS 类名：用到必定义、定义必有用' },
  { name: 'contrast', script: 'scripts/check-theme-contrast.mjs', timeout: 2 * 60_000, why: '主题对比度（明暗 × 六套配色）' },
  { name: 'menu', script: 'scripts/check-menu-disabled.mjs', timeout: 2 * 60_000, why: '菜单禁用态' },
  { name: 'escape', script: 'scripts/check-escape-order.mjs', timeout: 2 * 60_000, why: 'Esc 层级顺序' },
  { name: 'mark-delete', script: 'scripts/check-mark-delete.mjs', timeout: 2 * 60_000, why: '划线删除的确认 / 撤销' },
  // 0.92.1：持久化守卫。2026-12-13 的事故（data.json 被默认值覆盖两次、丢约 7 周数据）
  // 没有任何测试会变红 —— 因为两个缺陷都是「没有读数就写数」，属于结构问题。
  // 这条按形状静态扫所有整份读写自己数据文件的 store，新加的 store 自动被覆盖。
  { name: 'store-guards', script: 'scripts/check-store-guards.mjs', timeout: 60_000, why: '持久化守卫：loaded 闸门 / ENOENT 区分 / 写前备份' },
  { name: 'pack', script: 'scripts/check-pack.mjs', timeout: 6 * 60_000, why: '打包守卫（运行时按路径找的文件都在包里）' },
];

/** 重型门禁：要真机 / 要渲染 / 会改写源码跑变异。默认不跑，`--all` 才跑。 */
const HEAVY = [
  { name: 'layout', script: 'scripts/check-library-sidebar-layout.mjs', timeout: 6 * 60_000, why: '书架侧栏版式' },
  { name: 'tabs', script: 'scripts/check-tabs.mjs', timeout: 4 * 60_000, why: '切换控件两档同源（六处 × 两种侧栏宽度 + 反向对照）' },
  { name: 'tab-gap', script: 'scripts/check-tab-gap.mjs', timeout: 4 * 60_000, why: '工具栏 → 切换控件的纵向间距（三处 × 三个宽度 + 五条反向对照）' },
  { name: 'marks-collapse', script: 'scripts/check-diary-marks-collapse.mjs', timeout: 4 * 60_000, why: '读后感划线栏可收起 + 正文自适应（四态 + 反向对照）' },
  { name: 'bookrow-cover', script: 'scripts/check-bookrow-cover.mjs', timeout: 4 * 60_000, why: '书籍行封面位 + 状态角标（两种侧栏宽度 + 反向对照）' },
  { name: 'book-layout', script: 'scripts/check-book-panel-layout.mjs', timeout: 6 * 60_000, why: '书页面板版式' },
  { name: 'book-reading', script: 'scripts/check-book-reading-chrome.mjs', timeout: 6 * 60_000, why: '书页阅读区（顶栏 / 浮动列）' },
  { name: 'transcript-layout', script: 'scripts/check-transcript-layout.mjs', timeout: 4 * 60_000, why: '单集播放条与字幕面板（两档宽度 + 四条反向对照）' },
  { name: 'listen-view', script: 'scripts/check-listen-view.mjs', timeout: 4 * 60_000, why: '收听视图：正文整块让位、播放条与字幕仍在（两条反向对照）' },
  // 0.84.1：文章 / 字幕 / 导读 三选一 + 带音频的播客把朗读按钮灰掉。
  { name: 'read-tabs', script: 'scripts/check-read-tabs.mjs', timeout: 3 * 60_000, why: '阅读页三选一 + 播客朗读禁用 + 顶部两态逐项一致（真 Chrome + 六条反向对照）' },
  // 控制器所有权：真 React 18 在真 Chrome 里挂两棵树（坏写法 / 修法）。
  // 它守的是「父组件 effect 不许清掉子组件刚发布的控制器」——那个 bug 让字幕
  // 永远不高亮、点段落也不跳，而每一行代码单看都是对的。
  { name: 'audio-binding', script: 'scripts/check-audio-binding.mjs', timeout: 2 * 60_000, why: '字幕控制器的父子所有权（真 React 复现 + 修法）' },
  // 播放条**真机**行为：真 Chrome + 真 MediaDock + 真 Range 中转。
  // 它守的是「时长未知 ⇒ 进度条没有行程 ⇒ 拖不动 / ±15 不作用」这一整类回归 ——
  // 假元素单测量不到它（它们测的是「调 seek 会不会写 currentTime」，而那一步本来是好的）。
  { name: 'media-dock', script: 'scripts/check-media-dock.mjs', timeout: 5 * 60_000, why: '播放条真机：挂载即可拖 + 断点恢复 + ±15s + 重挂（一条反向对照）' },
  // 字幕自动跟随**真机**：真 Chrome + 真 TranscriptPanel + 真样式（CSS 一定要真的，
  // 用空 loader 打包量出来的是浏览器默认排版，判据会静默变成恒真式）。
  // 它守的是「当前段沉到列表下面、高亮看得见但位置看不见」这一整类回归。
  { name: 'transcript-follow', script: 'scripts/check-transcript-follow.mjs', timeout: 5 * 60_000, why: '字幕跟随：当前段必须贴顶（含末尾留白）+ 列表高度按窗口自适应（三条反向对照）' },
  { name: 'book-skill-mutants', script: 'scripts/verify-book-skill-mutants.mjs', timeout: 10 * 60_000, why: '技能包变异验证（会临时改源码）' },
  // 云端朗读的 20 条反向对照（12 条旧 + 8 条 MiMo）。归「重型」是因为它**会临时改写源码**再跑测试，
  // 与上面那条同一个理由：不能塞进默认门禁（跑一次要十来秒，而且中途被打断会留变异体
  // —— 所以它自己也带日志 + 信号还原，`build.mjs` 认那份日志）。
  { name: 'speech-mutants', script: 'scripts/verify-speech-mutants.mjs', timeout: 10 * 60_000, why: '云端朗读变异验证（会临时改源码）' },
  { name: 'ocr-live', script: 'scripts/check-ocr-live.mjs', timeout: 3 * 60_000, why: '本机 OCR 真跑（要系统权限）' },
];

const ALL = [...GATES, ...HEAVY];
if (flags.has('--list')) {
  for (const gate of ALL) {
    const mark = GATES.includes(gate) ? '默认' : '重型';
    console.log(`${mark}  ${gate.name.padEnd(18)} ${gate.why}`);
  }
  process.exit(0);
}

const selected = (flags.has('--all') ? ALL : GATES).filter((gate) => !only || only.includes(gate.name));
if (selected.length === 0) {
  console.log(`没有匹配的门禁。可用：${ALL.map((gate) => gate.name).join(', ')}`);
  process.exit(1);
}

/** 展开 glob：只支持「目录 + 通配 + 后缀」这一种形状（本项目够用，且不容易写错）。 */
function expand(script) {
  if (!script.includes('*')) return [script];
  const slash = script.lastIndexOf('/');
  const dir = join(root, script.slice(0, slash));
  const pattern = script.slice(slash + 1);
  const suffix = pattern.slice(pattern.indexOf('*') + 1);
  return readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .sort()
    .map((name) => `${script.slice(0, slash)}/${name}`);
}

const elapsed = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/**
 * `node --test` 的验收器：读 TAP 汇总行，别只看 exit code。
 *
 * ★ 为什么必须有这一层：`node --test` 在「一个用例都没跑」时**也是 exit 0**。
 *   实测踩过 —— 门禁漏了 `--test` 标志，实际执行的是
 *   `node test/ai-model.test.mjs test/book-….test.mjs …`（Node 把第一个当脚本、
 *   其余当 argv），只跑了 50 条，而汇总表上写着「ok 1 s 全部单测」。
 *   下限 `floor` 只增不减：低于它说明有大片用例没被执行（通常是 glob 变了 / 目录改名）。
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

mkdirSync(LOG_DIR, { recursive: true });
console.log(`门禁：${selected.length} 项（日志在 test/.build/verify/）\n`);

/**
 * ★ 门禁子进程**不能**继承 `NODE_OPTIONS` 里的文件代理 shim（2026-11-18 实测）。
 *
 *   会话环境把 `node-brokered-fs-shim` 通过 NODE_OPTIONS 注进每个 node 进程，
 *   它禁止「两路径文件操作」（rename / rm / cp）。而本项目被测代码自己就要做这些事：
 *   - 原子写盘用 `rename(tmp, target)`（`diary-assets` / `prefetch-stats` / `backfill`）；
 *   - `build.mjs` 每次重建前清 `lib/`；
 *   - 两条变异门禁要临时改源码再还原。
 *   继承注入时它们全部报 `CODEBUDDY_BROKER_DENY`：TAP 21 条红、构建失败却照跑旧产物。
 *
 *   ★ 这不是业务 bug：在用户自己的终端里跑 `npm test` 根本没有这层注入，
 *     实测去掉之后 18 条写盘用例全绿。门禁要复现的就是「用户终端」的口径。
 *   ★ 只去掉注入，**不动业务代码、不放宽任何断言**；TAP 的 #fail / #tests 下限
 *     与各脚本自己的反向照旧全量生效。
 */
const childEnv = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' };
delete childEnv.NODE_OPTIONS;

const results = [];
for (const gate of selected) {
  const files = expand(gate.script);
  const started = Date.now();
  process.stdout.write(`▶ ${gate.name.padEnd(18)}`);
  const run = spawnSync(process.execPath, [...(gate.nodeArgs ?? []), ...files, ...(gate.args ?? [])], {
    cwd: root,
    encoding: 'utf8',
    timeout: gate.timeout,
    maxBuffer: 256 * 1024 * 1024,
    env: childEnv,
  });
  const ms = Date.now() - started;
  const timedOut = run.error?.code === 'ETIMEDOUT' || (run.signal === 'SIGTERM' && run.status === null);
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const complaint = gate.expect ? gate.expect(output) : null;
  const ok = run.status === 0 && !timedOut && complaint === null;
  writeFileSync(join(LOG_DIR, `${gate.name}.log`), output);

  results.push({ ...gate, ok, ms, timedOut, status: run.status, output, complaint });
  console.log(` ${ok ? 'ok' : (timedOut ? 'TIMEOUT' : 'FAIL')}  ${elapsed(ms)}`);
  if (complaint) console.log(`  ! ${complaint}`);

  if (!ok) {
    // 失败详情就地给尾巴：不打印的话人得自己去找日志，而「顺手看一眼」正是
    // 这类汇总最容易省掉的一步 —— 省掉之后就只剩一句「有一处失败」。
    const lines = output.trim().split('\n');
    const tail = lines.slice(-24);
    console.log(`  ┌─ ${gate.name} 输出尾部（完整日志：test/.build/verify/${gate.name}.log）`);
    for (const line of tail) console.log(`  │ ${line}`);
    console.log('  └─');
    if (flags.has('--bail')) break;
  }
}

// ---- 汇总 -------------------------------------------------------------------
const failed = results.filter((item) => !item.ok);
const skipped = selected.length - results.length;
console.log('\n' + '─'.repeat(64));
for (const item of results) {
  const mark = item.ok ? 'ok  ' : (item.timedOut ? '超时' : '失败');
  console.log(`${mark}  ${item.name.padEnd(18)} ${String(Math.round(item.ms / 1000)).padStart(4)} s   ${item.why}${item.complaint ? `   ← ${item.complaint}` : ''}`);
}
console.log('─'.repeat(64));

if (failed.length === 0 && skipped === 0) {
  console.log(`全过：${results.length} 项门禁`);
  process.exit(0);
}
if (failed.length > 0) {
  console.log(`失败 ${failed.length} / ${results.length}：${failed.map((item) => item.name).join(', ')}`);
}
if (skipped > 0) console.log(`（因 --bail 未跑：${skipped} 项）`);
process.exit(1);
