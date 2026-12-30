/**
 * 电子书译文缓存的**内容新鲜度判据**（0.96.0）。
 *
 * 为什么从「比节字数」升级到「比源文哈希」：
 *   原判据只比 `section.chars`。换了一本**同名字、同字数**的书（或者解析器
 *   重新分节后某节恰好字数相同）时，旧译文会被当成这一节的新译文贴上去 ——
 *   页面结构完全正常，只是每一段都文不对题，比「没有译文」难发现得多。
 *   `sourceHash` 把节标题与每一块的 `(类型, 文本)` 都算进去，任何改动都会失配。
 *
 * ★ 兼容旧缓存：0.95.0 及之前写的记录没有 `sourceHash`，这时退回字数判据。
 *   不把版本号 +1 —— 那会让用户花过钱译好的所有节一夜失效，代价远大于风险。
 *
 * ★ 哈希在宿主算（`node:crypto`），客户端只拿结果，不参与判据；
 *   所以这个模块不能被浏览器侧 import（放 `src/host/` 下，与共享纯函数分开）。
 */
import { createHash } from 'node:crypto';

/**
 * 一节源文的稳定指纹：节标题 + 每个块的类型与文本。
 *
 * 用 JSON 数组而不是拼字符串：拼字符串时 `['ab','c']` 与 `['a','bc']` 会撞成
 * 同一个值，相邻块一挪位就可能漏检。
 *
 * @param {{ title?: string, blocks?: Array<{k?: string, x?: string}> }} section
 * @returns {string} 64 位十六进制 SHA-256
 */
export function sectionSourceHash(section) {
  const blocks = Array.isArray(section?.blocks) ? section.blocks : [];
  const payload = JSON.stringify([
    String(section?.title ?? ''),
    ...blocks.map((block) => [String(block?.k ?? 'p'), String(block?.x ?? '')]),
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * 术语表的指纹：只算与翻译结果有关的字段（原文 / 译名 / 别名）。
 *
 * 不发进缓存失效判据（术语改了不自动重译，否则用户每改一次就烧一整本的钱），
 * 只写进每节记录供排查「这一节是按哪一版术语表译的」，也供界面解释差异。
 */
export function glossaryDigest(terms) {
  const list = Array.isArray(terms) ? terms : [];
  const rows = list
    .map((term) => [
      String(term?.source ?? ''),
      String(term?.target ?? ''),
      ...(Array.isArray(term?.aliases) ? term.aliases.map((alias) => String(alias)) : []),
    ])
    .filter((row) => row[0] !== '' && row[1] !== '')
    .sort((a, b) => a[0].localeCompare(b[0]));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/**
 * 缓存记录是否仍然对得上这一节。
 *
 * 判据顺序：
 *   ① 记录有 `sourceHash` 且调用方给了 `sourceHash` ⇒ **只认哈希相等**；
 *   ② 否则退回旧的字数比较（旧缓存 / 调用方没提供哈希）；
 *   ③ 两者都没有 ⇒ 视为有效（保持旧行为：没有判据就不作废）。
 */
export function isRecordFresh(record, { chars, sourceHash } = {}) {
  if (record === null || record === undefined || typeof record !== 'object') return false;
  if (typeof sourceHash === 'string' && sourceHash !== ''
    && typeof record.sourceHash === 'string' && record.sourceHash !== '') {
    return record.sourceHash === sourceHash;
  }
  if (Number.isFinite(chars) && Number.isFinite(record.chars)) {
    return Number(record.chars) === Number(chars);
  }
  return true;
}

/** 缓存记录与整节对象比较的便捷入口（导出、预翻计划、术语重译计划共用）。 */
export function isSectionRecordFresh(section, record) {
  return isRecordFresh(record, {
    chars: section?.chars,
    sourceHash: sectionSourceHash(section),
  });
}
