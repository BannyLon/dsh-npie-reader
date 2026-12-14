/**
 * 发布说明提取的守卫（`v*` 标签 → 自动建 Release 的数据来源）。
 *
 * 这一层出错的方式都很安静：切错段 → Release 正文是上一版的内容；前缀命中 →
 * 「版本号漏改」也照样发出一个看起来成功的 Release。所以每条都要有反向对照。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseSections,
  sectionFor,
  checkVersionConsistency,
} from '../scripts/changelog-section.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE = `# Changelog

## 0.94.1 — 2026-12-20

### 修：A

正文 A。

## 0.94.0 — 2026-12-19 — 取音频加磁盘配额

### 修：B

正文 B 的第一行。

- 一条列表
- 另一条

## 0.93.4 — 2026-12-14

### 安全：C

正文 C。
`;

describe('parseSections', () => {
  test('按二级标题切段，三级标题与列表留在正文里', () => {
    const sections = parseSections(SAMPLE);
    assert.equal(sections.length, 3);
    const target = sections.find((section) => section.version === '0.94.0');
    assert.equal(target.date, '2026-12-19');
    // ★ 反向对照：`###` 若被当成段边界，正文会只剩「### 修：B」之前那一小截。
    assert.match(target.body, /^### 修：B/);
    assert.match(target.body, /一条列表/);
    assert.match(target.body, /另一条/);
    assert.doesNotMatch(target.body, /正文 A/);
    assert.doesNotMatch(target.body, /0\.93\.4/);
  });

  test('标题取自版本标题的第三段；没有第三段时为空串', () => {
    const sections = parseSections(SAMPLE);
    assert.equal(sections.find((s) => s.version === '0.94.0').title, '取音频加磁盘配额');
    assert.equal(sections.find((s) => s.version === '0.94.1').title, '');
    // 只有「版本号 — 日期」两段时，日期不能漏进标题。
    assert.equal(sections.find((s) => s.version === '0.93.4').date, '2026-12-14');
  });

  test('正文里出现 `—` 不会被当成段边界', () => {
    const text = '## 1.0.0 — 2026-01-01\n\n正文里有 甲—乙 这种无空格写法。\n';
    const [only] = parseSections(text);
    assert.equal(only.version, '1.0.0');
    assert.match(only.body, /甲—乙/);
  });
});

describe('sectionFor', () => {
  test('精确取到目标版本', () => {
    assert.equal(sectionFor(SAMPLE, '0.94.1').version, '0.94.1');
  });

  test('★ 不做前缀匹配：查 0.93 不许拿到 0.93.4', () => {
    assert.throws(
      () => sectionFor(SAMPLE, '0.93'),
      (error) => error.code === 'CHANGELOG_SECTION_MISSING',
    );
    assert.throws(
      () => sectionFor(SAMPLE, '0.94'),
      (error) => error.code === 'CHANGELOG_SECTION_MISSING',
    );
  });

  test('缺段落时报错里带版本号与现有最近几版（否则用户不知道差哪一步）', () => {
    assert.throws(
      () => sectionFor(SAMPLE, '0.95.0'),
      (error) => /0\.95\.0/.test(error.message) && /0\.94\.1/.test(error.message),
    );
  });
});

describe('checkVersionConsistency', () => {
  test('标签与 package.json 不一致就拒（打在错版本上的 Release 更坏）', () => {
    assert.throws(
      () => checkVersionConsistency({
        version: '0.94.0',
        packageJson: JSON.stringify({ version: '0.93.9' }),
        changelog: SAMPLE,
      }),
      (error) => error.code === 'VERSION_MISMATCH' && /0\.93\.9/.test(error.message),
    );
  });

  test('一致时返回该版段落', () => {
    const section = checkVersionConsistency({
      version: '0.94.0',
      packageJson: JSON.stringify({ version: '0.94.0' }),
      changelog: SAMPLE,
    });
    assert.match(section.body, /正文 B/);
  });
});

describe('真实仓库', () => {
  test('package.json 的 version 在 CHANGELOG 里有一节，且正文非空', () => {
    const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
    const section = sectionFor(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), version);
    // ★ 这条把「改了版本号但忘了写 CHANGELOG」挡在打标签之前：否则工作流会在 tag
    //   推上去之后才红，而那时 npm 可能已经发了。
    assert.ok(section.body.length > 0, `${version} 这一节是空的`);
    assert.ok(section.date.length > 0, `${version} 这一节缺日期`);
  });
});
