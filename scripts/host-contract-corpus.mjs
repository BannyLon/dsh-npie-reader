/**
 * 宿主契约语料定位 —— 契约守卫与原生对话契约测试共用的读取入口。
 *
 * 现象（2026-12-29，桌面端 0.4.1-alpha.1）：桌面端 `app.asar` 是裁剪发布形态，
 * 各 `@deepseek-ai/*` 包只留 `lib/*.js`、`src/`、`locale`，**类型声明 `.d.ts` 一个都不带**。
 * 而此前守卫只扫 `lib/types/client/**\/*.d.ts`、`native-conversation-contract.test.mjs`
 * 只读 `lib/types/client/contract/slots.d.ts` ⇒ 在 0.4.1 树上四条插槽被报
 * 「不在宿主 SlotMap 声明里」，一条测试直接 ENOENT —— 全是假红。
 *
 * 为什么把判据收进一个模块：两处各自写「先找 .d.ts、找不到再找 src」的话，
 * 漏改一处的症状是守卫绿而测试红（或反过来），两边都能跑通、只有人肉对照才发现。
 *
 * ★ 回退的粒度是**整棵语料**，不是逐包/逐文件：只要该宿主树里 `.d.ts` 语料非空，
 *   就只读 `.d.ts`（0.4.0 CLI 树的形态）；语料整体为空时才整体改读 `src/client/**\/*.ts(x)`。
 *   半 `.d.ts` 半 `src` 的混读会让「宿主声明了哪些插槽」取决于哪几个包带类型声明，
 *   同一棵树在不同子集下给出不同答案。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 类型声明语料：`lib/types/client/**\/*.d.ts`（0.4.0 CLI 安装树的形态）。 */
export const CLIENT_TYPES_DIR = /[\\/]lib[\\/]types[\\/]client[\\/]/;
/** 源码语料：`src/client/**\/*.ts(x)`（0.4.1 桌面端裁剪发布形态里唯一带声明的一份）。 */
export const CLIENT_SRC_FILE = /[\\/]src[\\/]client[\\/].*\.tsx?$/;

/**
 * 递归列出满足 `predicate` 的文件。
 *
 * ★ 用 `readdirSync({ withFileTypes })` 而不是逐文件 `statSync`：宿主树有 2000+ 个
 *   文件，逐文件 stat 会把整条检查从「不到 1 秒」拖到「一分钟」（此前实测）。
 * ★ 不可读目录直接跳过：一个权限问题不该让整条检查挂掉。
 */
export function listFiles(dir, predicate) {
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (predicate(full)) out.push(full);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** 花括号配对取出 `interface <header>` 的正文。 */
function interfaceBody(text, header) {
  const at = text.indexOf(header);
  if (at === -1) return undefined;
  const open = text.indexOf('{', at);
  if (open === -1) return undefined;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return undefined;
}

/**
 * 在某个宿主包目录里定位一份客户端契约文件。
 *
 * 先看 `lib/types/client/<rel>.d.ts`，没有再退到 `src/client/<rel>.ts(x)`；
 * 两处都没有返回 `undefined`，由调用方决定是跳过还是判红。
 */
export function resolveClientContractFile(packageDir, relativePath) {
  const dts = join(packageDir, 'lib', 'types', 'client', `${relativePath}.d.ts`);
  if (existsSync(dts)) return dts;
  for (const ext of ['.ts', '.tsx']) {
    const src = join(packageDir, 'src', 'client', `${relativePath}${ext}`);
    if (existsSync(src)) return src;
  }
  return undefined;
}

/**
 * 从宿主安装树收集 `SlotMap` / `SlotFactoryMap` 声明的插槽名。
 *
 * 返回 `{ slots: Map<插槽名, 声明文件>, source: 'dts' | 'src' | 'none', files }`，
 * `source` 供守卫的输出说明语料来自哪一份，避免「回退成功」被读成「原判据生效」。
 */
export function collectHostSlots(installRoot) {
  const scope = join(installRoot, 'node_modules', '@deepseek-ai');
  const dtsFiles = listFiles(scope, (file) => file.endsWith('.d.ts') && CLIENT_TYPES_DIR.test(file));
  const files = dtsFiles.length > 0
    ? dtsFiles
    : listFiles(scope, (file) => !file.endsWith('.d.ts') && CLIENT_SRC_FILE.test(file));
  const source = dtsFiles.length > 0 ? 'dts' : files.length > 0 ? 'src' : 'none';

  const slots = new Map();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const header of ['interface SlotMap', 'interface SlotFactoryMap']) {
      let from = 0;
      for (;;) {
        const at = text.indexOf(header, from);
        if (at === -1) break;
        from = at + header.length;
        const body = interfaceBody(text.slice(at), header);
        if (!body) continue;
        // 4–8 空格缩进是接口成员行：`.d.ts` 与 TS 源码在这一层一致（0.4.1 实测）。
        for (const match of body.matchAll(/^\s{4,8}'([\w.\-]+)'\??:/gm)) {
          if (!slots.has(match[1])) slots.set(match[1], file);
        }
      }
    }
  }
  return { slots, source, files };
}
