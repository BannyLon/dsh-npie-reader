/**
 * 持久化守卫：凡是「自己管一份用户数据文件」的 store，必须挡住两种会毁数据的写法。
 *
 * ── 为什么这条检查必须常驻 ────────────────────────────────────────────────
 * 2026-12-13 事故：`RssStore` 的 `data.json` 被 290 字节的默认值覆盖了两次，
 * 用户丢了约 7 周的订阅与阅读记录。两个独立缺陷，都不会让任何测试变红：
 *
 *   1. `load()` 遇到 ENOENT（文件不存在）时直接把内存设成默认值并返回，
 *      `corrupt` 仍是 false ⇒ 之后任意一次 `touch()` 就把默认值写回磁盘。
 *      「文件不存在」被当成了「数据本来就是空的」，这两件事的正确处置相反。
 *
 *   2. `flush()` 没有「加载完成」守卫。`load()` 是异步的，`touch()` 可能在它
 *      读完之前触发保存；那一刻内存里是构造函数里的默认值，`corrupt` 也是 false
 *      ⇒ 闸门放行 ⇒ 真实数据被空壳盖掉。
 *
 * 这两个缺陷的共同形状是「**没有读数就写数**」。本检查按形状判定，不按文件名，
 * 所以将来新加的 store 也自动被覆盖。
 *
 * ── 判据（任一 store 不满足即 exit 1）────────────────────────────────────
 *   A. 有 `flush()` / `save()` 这类写盘方法 ⇒ 必须有 `this.loaded` 之类的
 *      「已成功读过」标记，且写盘方法开头要检查它。
 *   B. 有读盘失败分支（catch）⇒ ENOENT 不能与「损坏」混为一谈，必须能被区分。
 *   C. 写盘用 `rename` 原子替换 ⇒ 替换前必须留备份（`copyFile` 到 `.bak-`/`.daily-`）。
 *
 * ── 为什么写成静态扫描而不是逐个跑测试 ──────────────────────────────────
 * 逐个 store 跑「加载完成前写入」的测试当然更可靠，但那种测试要求每个 store 都有
 * 可注入的异步读盘，而现有 8 个 store 的构造方式各不相同。静态扫描能覆盖「新写的
 * store 忘了这件事」，这是本次事故真正需要拦住的那一类；语义正确性仍由各 store
 * 自己的用例保证（`test/store.test.mjs` 里有三条针对 RssStore 的）。
 *
 * 退出码：0 = 全部通过 · 1 = 有 store 缺少守卫 · 2 = 扫描本身出错
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const hostDir = join(root, 'src/host');

/**
 * 扫「管自己数据文件」的模块。
 *
 * ★ 判据是**内容**不是文件名：只要有 `rename(temp, this.path)` 或 `readFile(this.path)`
 *   这类「整份读写自己那份文件」的形状就算。
 *   只按 `-store.js` 后缀收会漏掉 `store.js` 自己 —— 而它正是 `data.json` 的落盘层、
 *   2026-12-13 事故的现场。检查脚本漏掉被检查对象本身，比没有检查更糟：
 *   它会给出一句「全部通过」的假话。反向对照就是靠这个发现的。
 */
function findStores() {
  const all = readdirSync(hostDir).filter(name => name.endsWith('.js'));
  const names = all.filter((name) => {
    const text = readFileSync(join(hostDir, name), 'utf8');
    // 「整份读写自己那份文件」：要么 rename 到 this.path，要么 readFile(this.path)
    return /rename\s*\(\s*temp\s*,\s*this\.path\s*\)/.test(text)
      || /readFile\s*\(\s*this\.path/.test(text);
  });
  const found = [];
  for (const name of names) {
    const full = join(hostDir, name);
    const text = readFileSync(full, 'utf8');
    // `paper-store.js` 等确实管数据文件；`*-store.js` 全收，不猜。
    found.push({ name, text });
  }
  return found;
}

/**
 * 去掉注释与字符串字面量，只留可执行代码。
 *
 * ★ 为什么必须先剥：本检查靠「代码里有没有某个形状」判定，而注释里**天天在描述**
 *   这些形状 —— `await this.ready`、`backupDaily(this.path)`、`if (!this.loaded)`
 *   全都会出现在解释性注释里。不剥的话，把真代码删掉、注释留着，检查照样通过。
 *   这不是理论风险：反向对照第一次跑就踩到了，三条对照全部假通过。
 *
 * ★ 只剥注释、**不剥字符串**：`'ENOENT'`、`'论文库'` 这些是真正的判据所在，
 *   抹掉字符串会让「区分了 ENOENT」这个正确实现被判成缺失（试过，4 处假报）。
 *   字符串里恰好写着 `if (!this.loaded)` 这种文案的极端情况不处理 ——
 *   那需要真解析器，而收益远小于把注释剥干净带来的准确性。
 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
    .replace(/(^|[^:])\/\/.*$/gm, '$1');    // 行注释（避开 https:// 这类）
}

/**
 * 找写盘方法体。支持 `async flush()` / `async save()` / `async write()`。
 * 用花括号配平取出方法体，避免正则跨方法误匹配。
 */
function extractMethod(rawText, methodName) {
  const text = stripComments(rawText);
  const re = new RegExp(`\\n\\s{2}async\\s+${methodName}\\s*\\([^)]*\\)\\s*\\{`);
  const m = re.exec(text);
  if (!m) return undefined;
  const start = m.index + m[0].length - 1; // 指向 `{`
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { body: text.slice(start, i + 1), start };
    }
  }
  return undefined;
}

/**
 * 检查 A：写盘方法必须挡住「还没读完盘就写」。
 *
 * 两种等价实现都接受 —— 判据是**有没有挡住**，不是用了哪个变量名：
 *   1. `loaded` 标记：`load()` 成功时置 true，写盘方法开头 `if (!this.loaded) return;`
 *   2. `ready` promise：构造期发起 `load()`，写盘方法 `await this.ready`
 *
 * 第 2 种（`paper-store.js` 用的）在语义上同样安全：写盘一定排在读盘之后，
 * 而且它的 `load()` 对 ENOENT 是「合并而非覆盖」，所以不会把已有条目抹掉。
 */
function checkLoadedGate(rawText, method) {
  const text = stripComments(rawText);
  const hasFlag = /this\.loaded\s*=\s*(true|false)/.test(text);
  if (hasFlag) {
    // ★ 闸门必须**在写盘方法体内**，不能只是文件里某处出现。
    //   只查全文会把「闸门写在别的方法里」也算通过 —— 反向对照立刻暴露：
    //   把 flush() 开头那三行删掉、标记留着，全文仍有 `this.loaded`，
    //   检查就放行了。所以这里改成取出方法体再查。
    const m = extractMethod(text, method);
    const body = m === undefined ? '' : m.body;
    if (!/if\s*\(\s*!\s*this\.loaded\s*\)/.test(body)) {
      return `\`${method}()\` 里没有 \`if (!this.loaded)\` 闸门（写在别处不算：要挡住的是写盘方法本身）`;
    }
    return undefined;
  }
  // 等价写法：ready promise 挡住写盘
  const hasReady = /this\.ready\s*=\s*this\.load\(\)/.test(text);
  const m2 = extractMethod(text, method);
  const awaitsReady = m2 !== undefined && /await\s+this\.ready/.test(m2.body);
  if (hasReady && awaitsReady) return undefined;
  if (hasReady) {
    return `构造期发起了 \`this.ready = this.load()\`，但写盘方法 ${method} 没有 \`await this.ready\`（读盘未完成就写 = 用默认值覆盖真实数据）`;
  }
  return `缺少「读过盘没有」的守卫（既无 \`this.loaded\` 闸门，也无 \`await this.ready\`）`;
}

/** 检查 B：读盘 catch 分支必须把 ENOENT 单独处理。 */
function checkEnoentBranch(rawText) {
  const text = stripComments(rawText);
  // 只有在**确实有读盘**的情况下才要求区分 ENOENT。
  if (!/readFile\s*\(/.test(text)) return undefined;
  const handlesEnoent = /ENOENT/.test(text);
  if (!handlesEnoent) {
    return '读盘失败分支没有区分 ENOENT —— 「文件不存在」会被当成「数据为空」，默认值会覆盖真实数据';
  }
  return undefined;
}

/**
 * 检查 C：用 rename 原子替换**用户数据索引**时，替换前必须留备份。
 *
 * ★ 只查「整份索引被替换」这一种：`rename(temp, this.path)`。像 `paper-store` 里
 *   `rename(temp, target)` 那种「把一份 PDF 落到自己的目标路径」不算 —— 那个 target
 *   是新建文件，不是覆盖用户已有数据。
 */
function checkBackupBeforeRename(rawText, method) {
  const text = stripComments(rawText);
  if (!/rename\s*\(\s*temp\s*,\s*this\.path\s*\)/.test(text)) return undefined;

  // ★ 备份必须在**写盘方法体内**调用，不能只是文件里定义了某个 backup 函数。
  //   只查全文的话，把 `await backupDaily(...)` 那行删掉、函数定义留着，检查照样通过
  //   —— 反向对照抓到的就是这一条（第一次跑时对照3假通过）。
  //   接受两种写法：方法体内直接 copyFile，或调用一个名字带 backup 的本地函数。
  const m = extractMethod(rawText, method);
  const body = m === undefined ? '' : m.body;
  const callsBackup = /copyFile\s*\(/.test(body)
    || /await\s+\w*[Bb]ackup\w*\s*\(/.test(body);
  if (!callsBackup) {
    return `\`${method}()\` 里整份索引用 rename 替换，但**没有在替换前调用备份**（定义了备份函数不算，要真的调用）`;
  }
  return undefined;
}

function main() {
  const stores = findStores();
  if (stores.length === 0) {
    console.log('  SKIP  没找到任何 *-store.js');
    return 0;
  }

  const problems = [];
  for (const { name, text } of stores) {
    const method = ['flush', 'save', 'write'].find(m => extractMethod(text, m) !== undefined);
    if (method === undefined) continue; // 只读 store，不写盘就不用查

    for (const reason of [
      checkLoadedGate(text, method),
      checkEnoentBranch(text),
      checkBackupBeforeRename(text, method),
    ]) {
      if (reason !== undefined) problems.push({ name, reason });
    }
  }

  if (problems.length === 0) {
    console.log(`  OK    持久化守卫：${stores.length} 个 store 全部具备 loaded 闸门 / ENOENT 区分 / 写前备份`);
    return 0;
  }

  console.log(`  FAIL  持久化守卫：${problems.length} 处缺失`);
  for (const { name, reason } of problems) {
    console.log(`        ${name} —— ${reason}`);
  }
  console.log('');
  console.log('  修法见 src/host/store.js 的 load()/flush()：');
  console.log('    · load() 成功时置 this.loaded = true；ENOENT 且有 .bak-/.corrupt- 痕迹时置 corrupt 并 return');
  console.log('    · flush() 开头先 if (!this.loaded) return;');
  console.log('    · 写盘前 await backupDaily(this.path)（或等价的 copyFile 到 .daily-/.bak-）');
  return 1;
}

try {
  process.exit(main());
} catch (error) {
  console.error('  ERROR 持久化守卫扫描失败：', error?.message ?? error);
  process.exit(2);
}
