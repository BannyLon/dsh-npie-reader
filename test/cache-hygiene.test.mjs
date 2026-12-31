/**
 * 缓存卫生（0.97.0）：语音识别目录的残留与旧版本引擎，以及它在「存储」卡上的账。
 *
 * 起因：`asr/tmp/` 里失败 / 取消的识别会留下 `.src`、`.src.part`、`.wav`、切片目录
 * （一集 156 MB），`asr/crispasr-<旧版本>` 在引擎升级后也没人删 —— 它们只增不减，
 * 而 `GET /cache` 的「合计」里根本没有这一项，用户看不到也清不掉。
 *
 * 两条纪律：
 *  1. **只删能重算的**：旧版本引擎与超过 24 小时的临时文件；当前引擎、`models/`、
 *     24 小时内还在续传的 `.src.part` 都不许碰。
 *  2. 每条「保留了 X」的断言旁边都有一条「Y 真的被删了」的断言 —— 否则一个
 *     「什么都不删」的实现也能全绿。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createFakeContext } from './helpers/fake-ctx.mjs';
import { loadHostBundle } from './helpers/host-bundle.mjs';
import { ASR_ENGINE } from '../src/host/asr.js';
import { CACHE_LIMITS, pruneAsrScratch } from '../src/host/cache-budget.js';

const sandbox = await mkdtemp(join(tmpdir(), `npie-hygiene-${process.pid}-`));
process.env.DSH_HOME = join(sandbox, 'home-0');
process.env.HOME = join(sandbox);

const { RssService } = await loadHostBundle();
const realFetch = globalThis.fetch;
const liveServices = new Set();

let seq = 0;
async function freshDir() {
  const dir = join(sandbox, `case-${seq}`);
  seq += 1;
  await mkdir(dir, { recursive: true });
  return dir;
}

let bootCounter = 0;
function boot() {
  const home = join(sandbox, `svc-${bootCounter}`);
  bootCounter += 1;
  process.env.DSH_HOME = home;
  const fake = createFakeContext({});
  globalThis.fetch = fake.state.fetch;
  const service = new RssService(fake.ctx, { pageGuard: async () => ({ ok: true }) });
  liveServices.add(service);
  return { service, home, dataDir: join(home, 'storages', 'dsh-npie-reader') };
}

/** 写一个文件并把它（和它的目录）的 mtime 钉到 `hoursAgo` 小时前。 */
async function writeAged(path, text, hoursAgo) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  const when = new Date(Date.now() - hoursAgo * 3600 * 1000);
  await utimes(path, when, when);
}

async function exists(path) {
  return (await stat(path).catch(() => null)) !== null;
}

after(async () => {
  globalThis.fetch = realFetch;
  for (const service of liveServices) {
    if (service?.store?.saveTimer !== undefined) {
      clearTimeout(service.store.saveTimer);
      service.store.saveTimer = undefined;
    }
  }
  liveServices.clear();
  await rm(sandbox, { recursive: true, force: true, maxRetries: 0 }).catch(() => {});
});

describe('pruneAsrScratch：旧引擎与超期临时文件', () => {
  it('★ 超过 24 小时的 .src / .src.part / .wav 被删，新鲜的那份保留（还在续传）', async () => {
    const asrRoot = await freshDir();
    await mkdir(join(asrRoot, 'tmp'), { recursive: true });
    await writeAged(join(asrRoot, 'tmp', 'old.src'), 'o'.repeat(64), 25);
    await writeAged(join(asrRoot, 'tmp', 'old.src.part'), 'p'.repeat(32), 25);
    await writeAged(join(asrRoot, 'tmp', 'old.wav'), 'w'.repeat(16), 25);
    await writeAged(join(asrRoot, 'tmp', 'fresh.src.part'), 'f'.repeat(8), 1);

    const result = await pruneAsrScratch({ asrRoot, keepEngineVersion: ASR_ENGINE.version });
    assert.equal(result.removed, 3);
    assert.equal(result.freed, 64 + 32 + 16);

    const left = await readdir(join(asrRoot, 'tmp'));
    assert.deepEqual(left, ['fresh.src.part'], '正在续传的那份必须留着');
  });

  it('★ 清空后的切片子目录连空壳一起收走；还有新文件的子目录保留', async () => {
    const asrRoot = await freshDir();
    const staleDir = join(asrRoot, 'tmp', 'dead-slices');
    const liveDir = join(asrRoot, 'tmp', 'live-slices');
    await writeAged(join(staleDir, 'slice-0.wav'), 'a', 30);
    await writeAged(join(staleDir, 'slice-1.wav'), 'b', 30);
    await writeAged(join(liveDir, 'slice-0.wav'), 'c', 30);
    await writeAged(join(liveDir, 'slice-1.wav'), 'd', 1);

    const result = await pruneAsrScratch({ asrRoot, keepEngineVersion: ASR_ENGINE.version });
    assert.equal(result.removed, 3);
    assert.equal(await exists(staleDir), false, '旧文件删光后空目录也要收走');
    assert.equal(await exists(join(liveDir, 'slice-1.wav')), true, '新文件所在目录不能被整个删掉');
    assert.equal(await exists(join(liveDir, 'slice-0.wav')), false);
  });

  it('★ 删旧版本引擎目录，保留当前版本与 models/（模型不按年龄删）', async () => {
    const asrRoot = await freshDir();
    const current = `crispasr-${ASR_ENGINE.version}`;
    await writeAged(join(asrRoot, 'crispasr-0.0.1', 'crispasr'), 'e'.repeat(40), 24 * 30);
    await writeAged(join(asrRoot, current, 'crispasr'), 'c', 24 * 30);
    await writeAged(join(asrRoot, 'models', 'ggml-small.bin'), 'm'.repeat(100), 24 * 90);

    const result = await pruneAsrScratch({ asrRoot, keepEngineVersion: ASR_ENGINE.version });
    assert.equal(result.removed, 1);
    assert.equal(result.freed, 40);
    assert.equal(await exists(join(asrRoot, 'crispasr-0.0.1')), false);
    assert.equal(await exists(join(asrRoot, current, 'crispasr')), true, '当前版本引擎是正在用的，不许删');
    assert.equal(await exists(join(asrRoot, 'models', 'ggml-small.bin')), true, '模型再老也是要重下十分钟的已下载件');
  });

  it('keepEngineVersion 为空 ⇒ 一个引擎都不删（不知道当前用哪版时宁可留下）', async () => {
    const asrRoot = await freshDir();
    await writeAged(join(asrRoot, 'crispasr-0.0.1', 'crispasr'), 'x', 24 * 30);
    const result = await pruneAsrScratch({ asrRoot, keepEngineVersion: '' });
    assert.equal(result.removed, 0);
    assert.equal(await exists(join(asrRoot, 'crispasr-0.0.1', 'crispasr')), true);
  });

  it('asr 目录不存在 ⇒ 0，不抛', async () => {
    const result = await pruneAsrScratch({ asrRoot: join(sandbox, 'nope-asr'), keepEngineVersion: '1.0.0' });
    assert.deepEqual(result, { removed: 0, freed: 0 });
  });

  it('门槛真的来自 CACHE_LIMITS.asrTmpMs（24 小时），不是写死的别的数', () => {
    assert.equal(CACHE_LIMITS.asrTmpMs, 24 * 60 * 60 * 1000);
  });
});

describe('service：cacheUsage 把语音识别算进账，housekeepCache 真清残留', () => {
  it('★ asr 目录的字节数报在 asr 字段里，并计入 total', async () => {
    const { service, dataDir } = boot();
    await service.ready;
    await mkdir(join(dataDir, 'asr', 'models'), { recursive: true });
    await writeFile(join(dataDir, 'asr', 'models', 'ggml-small.bin'), 'x'.repeat(4096));

    const usage = await service.cacheUsage();
    assert.equal(usage.asr?.bytes, 4096);
    assert.equal(usage.asr?.text, '4.0 KB');
    assert.equal(
      usage.total,
      usage.digests.bytes + usage.panCache.bytes + usage.backups.bytes + usage.asr.bytes,
      'total 必须是四项之和（少算 asr 会让「合计」系统性偏小）',
    );
  });

  it('★ housekeepCache 清掉旧引擎与超期 tmp，当前引擎与模型原样留着', async () => {
    const { service, dataDir } = boot();
    await service.ready;
    const asrRoot = join(dataDir, 'asr');
    const current = `crispasr-${ASR_ENGINE.version}`;
    await writeAged(join(asrRoot, 'crispasr-0.0.1', 'crispasr'), 'e'.repeat(40), 24 * 10);
    await writeAged(join(asrRoot, current, 'crispasr'), 'c', 24 * 10);
    await writeAged(join(asrRoot, 'models', 'ggml-small.bin'), 'm'.repeat(256), 24 * 10);
    await writeAged(join(asrRoot, 'tmp', 'gone.src'), 'g'.repeat(128), 30);
    await writeAged(join(asrRoot, 'tmp', 'keep.src.part'), 'k'.repeat(16), 1);

    const result = await service.housekeepCache();
    assert.equal(result.asrRemoved, 2, '一个旧引擎目录 + 一个超期 tmp');
    assert.equal(result.asrFreed, 40 + 128);

    const left = (await readdir(asrRoot)).sort();
    assert.deepEqual(left, ['models', 'tmp', current].sort());
    assert.deepEqual(await readdir(join(asrRoot, 'tmp')), ['keep.src.part']);

    const usage = await service.cacheUsage();
    assert.ok(usage.asr.bytes > 0 && usage.asr.bytes < 40 + 128 + 256 + 16, '旧文件腾出的空间要体现在账上');
  });

  it('★ cleanCache（用户手动点清理）也清旧引擎与超期 tmp，但同样不碰当前引擎与模型', async () => {
    const { service, dataDir } = boot();
    await service.ready;
    const asrRoot = join(dataDir, 'asr');
    const current = `crispasr-${ASR_ENGINE.version}`;
    await writeAged(join(asrRoot, 'crispasr-0.0.1', 'crispasr'), 'e'.repeat(32), 24 * 10);
    await writeAged(join(asrRoot, current, 'crispasr'), 'c', 24 * 10);
    await writeAged(join(asrRoot, 'models', 'ggml-small.bin'), 'm'.repeat(64), 24 * 10);
    await writeAged(join(asrRoot, 'tmp', 'gone.src'), 'g'.repeat(48), 30);

    const result = await service.cleanCache();
    assert.equal(result.removedAsr, 2);
    assert.ok(result.freed >= 32 + 48, '清理腾出的字节数要把 asr 那段算进去');
    assert.equal(await exists(join(asrRoot, 'crispasr-0.0.1')), false);
    assert.equal(await exists(join(asrRoot, 'tmp', 'gone.src')), false);
    assert.equal(await exists(join(asrRoot, current, 'crispasr')), true);
    assert.equal(await exists(join(asrRoot, 'models', 'ggml-small.bin')), true);
  });
});
