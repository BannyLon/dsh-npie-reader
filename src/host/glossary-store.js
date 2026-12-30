/**
 * 电子书**术语表**的磁盘层（`<pluginData>/ebook-glossary.json`，0.96.0）。
 *
 * 为什么整本术语表合成一个文件、不按书分文件：
 *   一本 500 条术语约几十 KB，几百本书也远不到 1 MB；单文件能照搬
 *   `paper-store.js` 那套「`this.ready` 读盘闸门 + 整份原子替换 + 每日备份」
 *   的成熟守卫（`scripts/check-store-guards.mjs` 按形状扫描它），
 *   而按书分文件要自己重写一遍逐文件队列与备份，收益只是「少读几十 KB」。
 *
 * ★ 与译文分开存（`ebook-translations/`）：术语表是**用户资产**（手工编过、
 *   模型抽过），译文缓存可以因为换书 / 重分节失效，术语不该跟着没了。
 * ★ 读盘闸门、ENOENT 与损坏区分、写前每日备份、0600、原子 rename 缺一不可：
 *   这是 2026-12-13 `data.json` 事故之后对所有新 store 的硬要求（AGENTS.md §5）。
 * ★ 损坏文件**不覆盖**：留一份 `.corrupt-<时间>` 取证副本，之后只读不写 ——
 *   用户还能自己打开原文件抢救，而下次保存不会把仅有的线索冲掉。
 */
import { access, copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
import { isBookId } from '../library.js';
import { normalizeGlossaryTerms } from '../ebook-glossary.js';

export const EBOOK_GLOSSARY_VERSION = 1;

/** 单库最多记多少本书的术语表。挡畸形数据把内存撑爆，不是业务上限。 */
const MAX_BOOKS = 2000;

/** 单份文件上限。到顶就拒绝写，让用户知道而不是静默丢弃。 */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/**
 * 术语表的当日备份 `ebook-glossary.json.daily-<YYYY-MM-DD>`。
 *
 * ★ 当天已有一份就不覆盖：一天里最早那份最接近「出事之前」。
 * ★ 源文件太小（< 1KB，基本是空库）就不备 —— 备份空壳只是固化一个空状态。
 * ★ 失败不抛：备份是保护动作，不能反过来阻止保存。
 */
async function backupDailyGlossary(path) {
  let info;
  try {
    info = await stat(path);
  } catch {
    return undefined;
  }
  if (!info.isFile() || info.size < 1024) return undefined;
  const day = new Date().toISOString().slice(0, 10);
  const to = join(dirname(path), `${basename(path)}.daily-${day}`);
  try {
    await access(to);
    return undefined;
  } catch {
    // 当天还没有，继续
  }
  await copyFile(path, to);
  return to;
}

export class EbookGlossaryStore {
  /**
   * @param {{ path: string, log?: (message: string) => void }} options
   *   `path` 由调用方给（测试注入临时路径，生产是 `<pluginData>/ebook-glossary.json`）。
   */
  constructor({ path, log = () => {} } = {}) {
    if (typeof path !== 'string' || path === '') throw new TypeError('ebookGlossaryStore: 需要 path');
    this.path = path;
    this.log = log;
    this.data = { v: EBOOK_GLOSSARY_VERSION, books: {} };
    this.corrupt = false;
    this.saving = Promise.resolve();
    /** 构造期就发起读盘；所有读写先等它（挡「没读完就覆盖」）。 */
    this.ready = this.load();
  }

  async load() {
    let raw;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // 新用户：文件不存在是正常状态，保留内存里可能已经写进来的条目。
        this.data = { v: EBOOK_GLOSSARY_VERSION, books: { ...this.data.books } };
        return this.data;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      // 坏 JSON：留取证副本、进只读态，**绝不**用默认值覆盖。
      this.corrupt = true;
      const copy = `${this.path}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      await writeFile(copy, raw, { encoding: 'utf8', mode: 0o600 }).catch(() => {});
      this.log(`[书架] 术语表读不出来（${error.message}），已留副本 ${copy}；本次运行不写盘`);
      this.data = { v: EBOOK_GLOSSARY_VERSION, books: { ...this.data.books } };
      return this.data;
    }
    const books = {};
    let count = 0;
    for (const [bookId, value] of Object.entries(parsed?.books ?? {})) {
      if (!isBookId(bookId)) continue;
      const terms = normalizeGlossaryTerms(value?.terms);
      if (terms.length === 0) continue;
      books[bookId] = {
        targetLang: String(value?.targetLang ?? 'zh') || 'zh',
        terms,
        updatedAt: String(value?.updatedAt ?? ''),
      };
      count += 1;
      if (count >= MAX_BOOKS) break;
    }
    // 以内存里已有的为准合并：读盘完成前若有写入（构造后立刻保存），不能被盘上旧数据抹掉。
    this.data = {
      v: EBOOK_GLOSSARY_VERSION,
      books: { ...books, ...this.data.books },
    };
    return this.data;
  }

  /**
   * 原子写：临时文件 + rename，串行；写前留当日备份。
   *
   * ★ 名字就叫 `save()`：`scripts/check-store-guards.mjs` 按这个方法名取方法体做
   *   守卫检查（loaded 闸门 / 备份 / ENOENT），改名等于从静态守卫里消失。
   */
  async save() {
    await this.ready.catch(() => {});
    this.saving = this.saving.catch(() => {}).then(async () => {
      if (this.corrupt) {
        const error = new Error('术语表文件读不出来，本次不写盘（原文件与取证副本都保留着）');
        error.code = 'EBOOK_GLOSSARY_CORRUPT';
        throw error;
      }
      const text = JSON.stringify(this.data);
      if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) {
        const error = new Error('术语表文件超过上限（4 MB），本次不写盘');
        error.code = 'EBOOK_GLOSSARY_TOO_LARGE';
        throw error;
      }
      await mkdir(dirname(this.path), { recursive: true });
      await backupDailyGlossary(this.path).catch((error) => {
        this.log(`[书架] 术语表写前备份失败（继续保存）：${error?.message ?? error}`);
      });
      const temp = `${this.path}.${process.pid}.tmp`;
      await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, this.path);
    });
    return this.saving;
  }

  /** 读一本书的术语表；没有就是空表（`terms: []`），不抛错。 */
  async read(bookId) {
    await this.ready.catch(() => {});
    const id = String(bookId ?? '');
    if (!isBookId(id)) return { bookId: id, targetLang: 'zh', terms: [], updatedAt: '' };
    const entry = this.data.books[id];
    return {
      bookId: id,
      targetLang: String(entry?.targetLang ?? 'zh') || 'zh',
      terms: Array.isArray(entry?.terms) ? entry.terms.map((term) => ({ ...term, aliases: [...term.aliases] })) : [],
      updatedAt: String(entry?.updatedAt ?? ''),
    };
  }

  /**
   * 写一本书的术语表（整表替换）。
   *
   * 传空数组等于清空这本书的术语表 —— 空表不留条目，避免「删光了却还占着
   * 一个 `terms: []` 的键」让界面以为有数据。
   */
  async write(bookId, terms) {
    const id = String(bookId ?? '');
    if (!isBookId(id)) throw new TypeError(`ebookGlossaryStore: 非法 bookId ${id}`);
    await this.ready.catch(() => {});
    const normalized = normalizeGlossaryTerms(terms);
    const updatedAt = new Date().toISOString();
    if (normalized.length === 0) delete this.data.books[id];
    else if (this.data.books[id] === undefined && Object.keys(this.data.books).length >= MAX_BOOKS) {
      const error = new Error(`术语表最多记 ${MAX_BOOKS} 本书`);
      error.code = 'EBOOK_GLOSSARY_TOO_MANY';
      throw error;
    } else {
      this.data.books[id] = { targetLang: 'zh', terms: normalized, updatedAt };
    }
    await this.save();
    return this.read(id);
  }
}

export function createEbookGlossaryStore(options) {
  return new EbookGlossaryStore(options);
}
