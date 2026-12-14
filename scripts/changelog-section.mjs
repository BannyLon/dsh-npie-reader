/**
 * 从 `CHANGELOG.md` 切出某一版的发布说明 —— `v*` 标签推送后自动建 GitHub Release 用。
 *
 * ── 为什么以 CHANGELOG 作唯一来源 ──────────────────────────────────────────
 * 2026-12-14 的现场：`v0.93.7` 标签推了、npm 也发了，但仓库 Releases 页还停在 0.93.4。
 * 因为**没有任何机制会因标签去建 Release** —— 历史上每个 Release 都是手工写的。
 * 手工的失败方式是静默的（「忘了」），而且 Release 正文会和 CHANGELOG 各写一遍，
 * 两处迟早对不上；对不上之后，用户看到的是哪一份全凭运气。
 *
 * ★ 标题取法：允许在版本标题后追加第三段作 Release 标题
 *     `## 0.94.0 — 2026-12-20 — 取音频加磁盘配额`
 *   省略时只用版本号。已有的历史标题（`0.93.4 — 三个安全修复（…）`）是手写的，
 *   与 CHANGELOG 段落并不逐字相同，这里不追溯改它们。
 *
 * ★ 找不到对应段落一律 exit 1，**不用 `--generate-notes` 兜底**。空正文的 Release
 *   比一条红色工作流更难发现 —— 它看起来是「成功」。
 *
 * ── 用法 ─────────────────────────────────────────────────────────────────
 *   node scripts/changelog-section.mjs <版本号> <输出目录>
 * 产出 `<输出目录>/title.txt` 与 `<输出目录>/body.md`，并把摘要打到 stdout。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 版本标题里的分段符。两边都是这个长破折号，` - ` 是给手滑写短横的历史条目留的。 */
const SEPARATORS = ['—', '–', '-'];

/**
 * 把 CHANGELOG 切成一节一节。
 *
 * 只认二级标题（`## `）：`### ` 是节内的子标题，必须留在正文里 —— Release 正文要保留
 * 「修」「安全」「界面」这些分组，否则一整段会糊成一块。
 *
 * @returns {Array<{version: string, date: string, title: string, body: string, raw: string}>}
 */
export function parseSections(text) {
  const lines = text.split('\n');
  const heads = [];
  lines.forEach((line, index) => {
    const matched = /^##\s+(.+?)\s*$/.exec(line);
    if (matched) heads.push({ index, raw: matched[1] });
  });

  return heads.map((head, order) => {
    const end = order + 1 < heads.length ? heads[order + 1].index : lines.length;
    // ★ 分段用「空格 + 破折号 + 空格」判，不能裸 split('—')：正文标题里就有 `X—Y`
    //   这种无空格用法，裸切会把版本号段切错。
    const parts = splitHeading(head.raw);
    return {
      version: parts[0] ?? '',
      date: parts[1] ?? '',
      title: parts.slice(2).join(' '),
      body: lines.slice(head.index + 1, end).join('\n').trim(),
      raw: head.raw,
    };
  });
}

function splitHeading(raw) {
  let rest = raw;
  const parts = [];
  for (const sep of SEPARATORS) {
    const needle = ` ${sep} `;
    // 只切前两段（版本号、日期）；后面的整句都算标题，不再拆。
    while (parts.length < 2 && rest.includes(needle)) {
      const at = rest.indexOf(needle);
      parts.push(rest.slice(0, at).trim());
      rest = rest.slice(at + needle.length).trim();
    }
    if (parts.length >= 2) break;
  }
  parts.push(rest.trim());
  return parts;
}

/**
 * 按版本号取一节。**精确匹配**：查 `0.93` 不许命中 `0.93.4` —— 前缀匹配会让
 * 「版本号漏改」变成拿到上一版说明并成功发布，正是要防的那种静默错误。
 */
export function sectionFor(text, version) {
  const sections = parseSections(text);
  const hit = sections.find((section) => section.version === version);
  if (hit) return hit;
  const known = sections.map((section) => section.version).filter(Boolean).slice(0, 6);
  const error = new Error(
    `CHANGELOG.md 里没有 ${version} 这一节（现有最近几版：${known.join(' / ') || '（空）'}）。`
    + ' 发布前先把这一版写进 CHANGELOG —— Release 正文只认这一处。',
  );
  error.code = 'CHANGELOG_SECTION_MISSING';
  throw error;
}

/** 校验标签、`package.json`、CHANGELOG 三者说的是同一版。 */
export function checkVersionConsistency({ version, packageJson, changelog }) {
  const declared = JSON.parse(packageJson).version;
  if (declared !== version) {
    const error = new Error(
      `标签是 v${version}，而 package.json 写的是 ${declared}。打在错版本上的 Release `
      + '比没有 Release 更坏：它会让「装 0.93.7」的人以为自己拿到了别的代码。',
    );
    error.code = 'VERSION_MISMATCH';
    throw error;
  }
  return sectionFor(changelog, version);
}

function main(argv) {
  const [version, outDir] = argv;
  if (!version || !outDir) {
    process.stderr.write('用法：node scripts/changelog-section.mjs <版本号> <输出目录>\n');
    process.exit(2);
  }
  // ★ 这里的错误是给人看的（CI 日志、终端），不是给调试器看的：一行原因 + 下一步怎么做，
  //   不带调用栈。栈会把这句唯一有用的话埋掉。
  let section;
  try {
    section = checkVersionConsistency({
      version,
      packageJson: readFileSync(join(ROOT, 'package.json'), 'utf8'),
      changelog: readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'),
    });
  } catch (error) {
    process.stderr.write(`发布说明取不到：${error.message}\n`);
    process.exit(1);
  }
  if (section.body === '') {
    process.stderr.write(`CHANGELOG.md 里 ${version} 这一节是空的 —— 空正文的 Release 会被当成「已发布」\n`);
    process.exit(1);
  }
  mkdirSync(outDir, { recursive: true });
  // ★ 标题带版本号：GitHub 列表里只显示标题，纯描述短语会让人分不清哪一版是哪一版。
  const title = section.title === '' ? version : `${version} — ${section.title}`;
  writeFileSync(join(outDir, 'title.txt'), `${title}\n`);
  writeFileSync(join(outDir, 'body.md'), `${section.body}\n`);
  process.stdout.write(`${JSON.stringify({ version, title, bytes: section.body.length })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
