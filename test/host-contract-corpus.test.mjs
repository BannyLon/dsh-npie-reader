/**
 * `scripts/host-contract-corpus.mjs` 的判据：
 *   - 契约文件定位：`.d.ts` 优先，其次 `src/client` 的 `.ts` / `.tsx`；
 *   - 插槽语料：只要树里有 `.d.ts` 就只读 `.d.ts`（不混读），
 *     整棵语料为空（0.4.1 桌面端 asar 的形态）才整体回退 `src/client`。
 *
 * ★ 为什么「混读」要单独钉住：回退若写成逐包判断，同一个插槽的归宿会随
 *   「哪个包恰好带了类型声明」变化 —— 今天全绿，明天某个包打包方式一变就假红/假绿。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { collectHostSlots, resolveClientContractFile } from '../scripts/host-contract-corpus.mjs';

const sandbox = await mkdtemp(join(tmpdir(), 'npie-corpus-'));
after(() => rm(sandbox, { recursive: true, force: true }));

function slotMapSource(names) {
  const body = names.map((name) => `    '${name}': { kind: 'single', scope: 'root' };`).join('\n');
  return `interface SlotMap {\n${body}\n}\n`;
}

async function write(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, 'utf8');
}

describe('resolveClientContractFile', () => {
  it('两份都在时优先 lib/types 的 .d.ts', async () => {
    const pkg = join(sandbox, 'prefer-dts');
    await write(join(pkg, 'lib', 'types', 'client', 'contract', 'slots.d.ts'), 'dts');
    await write(join(pkg, 'src', 'client', 'contract', 'slots.ts'), 'src');
    assert.equal(resolveClientContractFile(pkg, 'contract/slots'), join(pkg, 'lib', 'types', 'client', 'contract', 'slots.d.ts'));
  });

  it('只有 src 时回退到 .ts（0.4.1 桌面端形态）', async () => {
    const pkg = join(sandbox, 'fallback-src');
    await write(join(pkg, 'src', 'client', 'contract', 'slots.ts'), 'src');
    assert.equal(resolveClientContractFile(pkg, 'contract/slots'), join(pkg, 'src', 'client', 'contract', 'slots.ts'));
  });

  it('src 里是 .tsx 也能找到', async () => {
    const pkg = join(sandbox, 'fallback-tsx');
    await write(join(pkg, 'src', 'client', 'contract', 'slots.tsx'), 'src');
    assert.equal(resolveClientContractFile(pkg, 'contract/slots'), join(pkg, 'src', 'client', 'contract', 'slots.tsx'));
  });

  it('两处都没有时返回 undefined，由调用方决定跳过还是判红', async () => {
    const pkg = join(sandbox, 'missing');
    await mkdir(pkg, { recursive: true });
    assert.equal(resolveClientContractFile(pkg, 'contract/slots'), undefined);
  });
});

describe('collectHostSlots', () => {
  it('树里有 .d.ts 时只读 .d.ts，不混读 src（同一插槽以 .d.ts 为准）', async () => {
    const root = join(sandbox, 'host-mixed');
    const pkg = join(root, 'node_modules', '@deepseek-ai', 'pkg-a');
    await write(join(pkg, 'lib', 'types', 'client', 'index.d.ts'), slotMapSource(['from-dts']));
    await write(join(pkg, 'src', 'client', 'index.ts'), slotMapSource(['from-src']));
    const { slots, source } = collectHostSlots(root);
    assert.equal(source, 'dts');
    assert.equal(slots.has('from-dts'), true);
    assert.equal(slots.has('from-src'), false, '有 .d.ts 语料时不许再读 src，否则两套声明会混出一个答案');
  });

  it('整棵树没有 .d.ts 时回退 src/client/**/*.ts(x)，SlotMap 与 SlotFactoryMap 都收', async () => {
    const root = join(sandbox, 'host-src-only');
    const layout = join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-layout');
    const conversation = join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-conversation');
    await write(join(layout, 'src', 'client', 'index.ts'), slotMapSource(['main']));
    await write(join(conversation, 'src', 'client', 'contract', 'slots.ts'),
      `${slotMapSource(['conversation.session'])}\ninterface SlotFactoryMap {\n    'conversation.content': { scope: 'session-maybe' };\n}\n`);
    const { slots, source, files } = collectHostSlots(root);
    assert.equal(source, 'src');
    assert.equal(files.length, 2);
    assert.equal(slots.has('main'), true);
    assert.equal(slots.has('conversation.session'), true);
    assert.equal(slots.has('conversation.content'), true);
  });

  it('空宿主树返回 source=none（不是 src），插槽表为空', async () => {
    const root = join(sandbox, 'host-empty');
    await mkdir(join(root, 'node_modules', '@deepseek-ai'), { recursive: true });
    const { slots, source } = collectHostSlots(root);
    assert.equal(source, 'none');
    assert.equal(slots.size, 0);
  });
});
