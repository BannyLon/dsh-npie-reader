/**
 * Durable plugin data: one JSON document under the harness home's storages
 * directory, written atomically with a short debounce. Read state, favorites,
 * AI-generated versions, and the recent-article cache live here — vault-free,
 * like the Obsidian plugin's own data.json.
 */
import { constants } from 'node:fs';
import { access, chmod, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { guardFs } from './disk-errors.js';

/** `$DSH_HOME` 环境变量名，与宿主 dsh-home-paths 一致。 */
const DSH_HOME_ENV = 'DSH_HOME';

function expandHomePath(path) {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * 解析 Harness 主目录：显式配置 > `$DSH_HOME`（非空白）> `~/.dsh`，再取绝对路径。
 * 语义照抄宿主 `@deepseek-ai/dsh-home-paths`。不 import 它：外部 link 插件的
 * Host 半区在解析链上拿不到宿主内部包（见 typert-lite.js 顶部说明）。
 */
export function resolveDshHome(configured) {
  const fromEnv = process.env[DSH_HOME_ENV];
  const chosen = configured ?? (typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh'));
  return resolve(expandHomePath(chosen));
}

// 按需读过的文章正文缓存。实测每篇正文约 12 KB ⇒ 上限 400 时最坏约 5 MB，
// 而 flush() 是全量重写，再往上调会明显拖慢每次去抖保存。
const MAX_ARTICLE_BODIES = 400;
const MAX_READ_IDS = 5_000;
// 隐藏列表的条数上限。一条记录是「key + 时间戳」约 60 字节 ⇒ 2000 条约 120 KB，
// 相对 5 MB 的 localStorage 上限无关紧要；设上限只是不让它变成「只增不减」。
const MAX_HIDDEN_IDS = 2_000;

export function dataFilePath() {
  return join(resolveDshHome(), 'storages', 'dsh-npie-reader', 'data.json');
}

/**
 * ★ 0.97.0 起，`data.json` 只放**小状态**（设置 / 已读 / 收藏 / 隐藏 / 书架进度
 *   / 目录），大的三块拆成独立分片，按「谁变了写谁」落盘：
 *
 * ```
 * <数据目录>/
 *   data.json                   状态（含 subscriptionIds：订阅的 id 顺序）
 *   data/feeds/<id 的哈希>.json   每个订阅一个文件（meta + entries 正文）
 *   data/articles/b0..b7.json    文章正文缓存，按 key 哈希分成 8 个桶
 *   data/ai/b0..b3.json          AI 译文，按 key 哈希分成 4 个桶
 * ```
 *
 * 为什么是「每订阅一份 + 定数桶」而不是「每条记录一个文件」：
 * 实测 650 个 12 KB 的小文件，冷读要 93 ms（readdir + 逐个 open + parse），
 * 而同样 7.8 MB 的单个文件只要 7 ms。分片的价值是**写**只写脏的那份，
 * 不能把读盘变成几百次 open。订阅 ≤ 100 个、正文桶 8 个、AI 桶 4 个，
 * 读盘始终是几十次以内的并行读；写盘只碰真正变了的那一两个文件。
 */
const SHARD_ROOT_NAME = 'data';
/** 文章正文缓存的桶数。8 桶 × 200 KB 量级，单次写盘 < 1 ms。 */
export const ARTICLE_SHARD_COUNT = 8;
/** AI 译文的桶数（写入频率低、单条较大，桶少一点减少启动时的文件数）。 */
export const AI_SHARD_COUNT = 4;

/** 分片根目录 `<数据目录>/data`。 */
export function shardRootDir() {
  return join(pluginDataDir(), SHARD_ROOT_NAME);
}

function shardHash(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
}

/**
 * 一个订阅的分片文件。文件名用 id 的哈希：id 里可能有冒号、斜杠等不适合做文件名的字符。
 *
 * ★ `root` 参数（0.97.0 修）：store 实例必须传构造时固定下来的 `this.shardRoot`，
 *   不能让函数在写盘时再读一次 `DSH_HOME` —— 测试会在同一进程里反复切 `DSH_HOME`
 *   并起新 store，旧 store 挂着的去抖保存会写到**新** store 的目录里，两边用同一个
 *   `${path}.${pid}.tmp` 互相踩：一边 rename 走 temp、另一边 rename 就 ENOENT
 *   （「偶发的读/写失败」查了半天就是这个）。生产环境环境变量不变，但语义上
 *   一个 store 本该钉死自己的目录。
 */
export function feedShardPath(id, root = shardRootDir()) {
  return join(root, 'feeds', `${shardHash(id)}.json`);
}

/** 一个文章 key 落在哪个桶（0..ARTICLE_SHARD_COUNT-1）。 */
export function articleShardIndex(key) {
  const digest = createHash('sha256').update(`articles\0${String(key)}`).digest();
  return digest.readUInt32BE(0) % ARTICLE_SHARD_COUNT;
}

export function articleShardPath(index, root = shardRootDir()) {
  return join(root, 'articles', `b${index}.json`);
}

/** 一个 AI 译文 key 落在哪个桶（0..AI_SHARD_COUNT-1）。 */
export function aiShardIndex(key) {
  const digest = createHash('sha256').update(`ai\0${String(key)}`).digest();
  return digest.readUInt32BE(0) % AI_SHARD_COUNT;
}

export function aiShardPath(index, root = shardRootDir()) {
  return join(root, 'ai', `b${index}.json`);
}

/**
 * 本插件的数据目录（`<dshHome>/storages/dsh-npie-reader`）。
 *
 * ★ 有意**不用**插件的安装目录（`…/dsh-npie-reader/data/`）：插件升级、重装、
 *   或者以只读方式安装时，安装目录会被覆盖或根本写不进去。这里跟着 `data.json`
 *   走 —— 插件本来就在这个目录读写，升级不会碰它。
 */
export function pluginDataDir() {
  return join(resolveDshHome(), 'storages', 'dsh-npie-reader');
}

/**
 * 插件**自己生成**的书单。
 *
 * ★ 生成永远只写这个目录，**绝不写用户指定的 `libraryPath`**：用户完全可能把
 *   `libraryPath` 指向自己那份整理了很久的书单（ebook-sorter 的 `data/books.json`），
 *   一路点下去把它覆盖掉是不可逆的。
 *
 * 布局（0.8.0 起，一条书源 = 一份书单）：
 *
 * ```
 * <数据目录>/
 *   lists.json          清单：每份书单的 id / 名字 / 源路径 / 本数 / 生成时间
 *   lists/
 *     s3f2a…9c1.json    一份书单的全部书条目（600 权限）
 *     s8b41…07e.json
 * ```
 *
 * ★ 为什么清单要单独一个文件，而不是每次去 `stat` 那 N 份书单：界面一打开就要
 *   「每份有多少本、什么时候生成的」，而书单本身可以有几 MB —— 为了拿两个数字
 *   去解析 N 份大 JSON，在网盘目录那一侧是几秒级的等待。
 */
export function bookListsDir() {
  return join(pluginDataDir(), 'lists');
}

/** 书单清单（元信息）。见 `bookListsDir` 的说明。 */
export function bookListsIndexPath() {
  return join(pluginDataDir(), 'lists.json');
}

/** 旧的那份「全部源合并成一份」的书单。只用于升级兜底，不再生成。 */
export function libraryIndexPath() {
  return join(pluginDataDir(), 'books.json');
}

/**
 * 论文库的索引文件 `<数据目录>/papers.json`。
 *
 * ★ 与 `data.json` **分开**：`data.json` 每次去抖都全量重写（进度、已读、正文缓存
 *   都在里面），而论文条目带摘要与作者列表，几百篇就有几百 KB。把它塞进
 *   `data.json` 等于让「翻一页」也顺带重写整个论文库。
 * ★ 与书单（`lists/`）也分开：书单是**从用户目录扫描生成的**（可以随时重新生成），
 *   论文是**用户自己攒的**（下载的 PDF、打的标签、写的笔记关联），丢了不可再生。
 */
export function paperIndexPath() {
  return join(pluginDataDir(), 'papers.json');
}

/**
 * 论文 PDF 的落盘目录 `<数据目录>/papers/`。
 *
 * ★ 放在数据目录而不是 `pan-cache`：这些 PDF 是**用户资产**（下载可能再也要不回来，
 *   比如 arXiv 撤稿、会议站下线），不是可删除的缓存。缓存清理那条链路会按配额删东西，
 *   不该有权限碰这里。
 */
export function papersDir() {
  return join(pluginDataDir(), 'papers');
}

/** 网盘应用凭证（AppKey / SecretKey）与授权 token。两者都按 600 权限写。 */
export function panAppPath() {
  return join(pluginDataDir(), 'pan-app.json');
}

export function panTokenPath() {
  return join(pluginDataDir(), 'pan-token.json');
}

/** 网盘块的落盘缓存目录（`pan.js` 写、也只它读）。
 *  放数据目录的原因：和 data.json / lists/ 同进退 —— 用户整个删掉数据目录，
 *  缓存也该一起消失，不会在别处留一份「看起来像数据」的副本。 */
export function panCacheDir() {
  return join(pluginDataDir(), 'pan-cache');
}

/**
 * 云端朗读的音频缓存目录（`host/speech.js` 写、也只它读）。
 *
 * ★ 与 `pan-cache` 同一个理由放在数据目录里：这些 mp3 全是**可再生产物**，
 *   用户删掉整个数据目录时它们该一起消失，不该在别处留一份「看起来像数据」的副本。
 * ★ 单独一个目录而不是塞进 `pan-cache`：那个目录的清理规则属于网盘那条链路
 *   （按块 LRU、上限 2 GB），而这里按时间过期、上限 128 MB —— 两套规则写进
 *   同一个目录，迟早互相删对方的东西。
 */
export function speechCacheDir() {
  return join(pluginDataDir(), 'speech-cache');
}

/** 0.7.1 及以前用的机器级凭证：由**另一个项目**（`ebook-sorter`）生成。 */
export function legacyPanAppPath() {
  return join(homedir(), '.baidu-pan-app.json');
}

export function legacyPanTokenPath() {
  return join(homedir(), '.baidu-pan-token.json');
}

/**
 * ★ 一次性把旧位置的网盘凭证**搬**进插件数据目录。
 *
 * 为什么是「搬一次」而不是「回落读取」：0.7.2 的决定是**凭证由插件自己管**，
 * 回落读取等于让别人装的插件读这台机器上的凭证 —— 那正是要断开的那条路。
 * 但直接断开的后果是老用户升级后**所有网盘书一次性打不开**，而症状只是前端的
 * 一句 `Failed to fetch`（见 `library-routes.js` 里那条「先发头」的注释），
 * 用户根本看不出是凭证没了。凭证文件其实就在这台机器上，所以搬一次最省事。
 *
 * 三条硬约束：
 * 1. **只在目标不存在时复制**（`COPYFILE_EXCL`）—— 绝不覆盖用户在插件里新授权的凭证；
 * 2. **源文件保留** —— 用户可能还在用那个项目，删了等于毁掉别人的数据；
 * 3. **失败不抛错** —— 凭证缺失的后果只是「网盘书读不了」，不该让整个服务起不来。
 *
 * @param options.log - 日志回调。
 * @param options.legacy - 覆盖旧位置（`{ app, token }` 两个绝对路径）。测试用；
 *   生产走默认的 `~/.baidu-pan-*.json`。
 * @returns 实际迁移了哪几样（只用于日志与测试断言）。
 */
export async function migrateLegacyPanCredentials({ log = () => {}, legacy = {} } = {}) {
  const pairs = [
    { from: legacy.app ?? legacyPanAppPath(), to: panAppPath(), what: '应用凭证' },
    { from: legacy.token ?? legacyPanTokenPath(), to: panTokenPath(), what: '授权 token' },
  ];
  const moved = [];
  for (const { from, to, what } of pairs) {
    // 先看源在不在。不在就**什么都不做** —— 连目标目录都不建，
    // 这样「从没用过那个项目」的用户不会被凭空多出一个空目录。
    try {
      await access(from);
    } catch {
      continue;
    }
    try {
      // 目标目录由本函数自己保证：`store.load()` 通常会先建出来，但迁移不该
      // 依赖那个时序（测试与将来的调用方都可能先调它）。
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to, constants.COPYFILE_EXCL);
    } catch (error) {
      // EEXIST = 插件已经有一份 ⇒ 正常跳过，不记日志（每次启动都会走到这儿）。
      if (error.code !== 'EEXIST') {
        log(`[书架] 迁移旧网盘凭证失败（${what}）：${error.message}`);
      }
      continue;
    }
    // 源文件本来就是 600，这里显式再来一次；失败不影响可用性。
    await chmod(to, 0o600).catch(() => {});
    moved.push(what);
  }
  if (moved.length > 0) {
    log(`[书架] 已把旧位置的网盘${moved.join('与')}迁移进插件数据目录（源文件保留）。`);
  }
  return moved;
}

/**
 * 「普通对象」判定 —— 排除 `null` / 数组。
 *
 * ★ 为什么要单独一个函数：`load()` 里已经有三处同样的手写判断，每加一个嵌套字段
 *   就抄一遍，抄错一次（漏掉 `!Array.isArray`）的后果是「字段在、但写进去不生效」，
 *   而且**不报错**。判断只写一份。
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaults() {
  return {
    version: 1,
    settings: {
      aiAssist: true,
      showImages: true,
      fullText: true,
    },
    subscriptions: [],
    // 用户自己的「探索目录」。内置目录是**只读默认值**：可以隐藏（`hidden` 里存 url），
    // 但不能改；想改就自己加一条（`sources`）。这样插件升级换掉内置目录时，
    // 用户自己加的东西不会被冲掉，而内置目录也能继续更新。
    //
    // `service.base` = 用户自建的「公众号转 RSS」服务地址（wewe-rss / Wechat2RSS 之类）。
    // 插件**不抓公众号**（做不到，见 `docs/limits.md`），只负责记住这个地址、检测它通不通、
    // 并把用户从服务里复制出来的 feed 地址订阅进来。
    catalog: { sources: [], hidden: [], service: { base: '' } },
    articles: {},
    favorites: {},
    read: {},
    // 用户主动「隐藏」的文章：`{ [key]: 隐藏时刻 }`。
    //
    // ★ 为什么是「隐藏」而不是「删除」：feed 里那一条是**服务端的内容**，删掉它下次
    //   刷新就会自己回来（列表里重新出现一篇用户刚清掉的文章，看着像没生效）。而
    //   `articles{}` 里的正文缓存删了还能重抓。所以「删除」这个动作在语义上只能是
    //   「我不再想看到它」⇒ 记在这里，`listEntries` / 搜索都不再返回。
    // ★ 时间戳不是装饰：它让「最近隐藏的」可以被裁掉，而不是让这个对象无限增长
    //   （和 `read` 一样，只增不删的话读十年就是几万个键）。
    hidden: {},
    ai: {},
    recent: [],
    companionContexts: {},
    // 书架：**本插件自己的**阅读进度。
    //
    // 为什么不直接写用户那份书单工具（ebook-sorter）的 `reading.json`：那是**别的项目**
    // 的文件，本插件对它只有读的份（用户级记忆里的红线：仓库外写操作先问再做）。所以
    // 进度存在这里，另外在首次载入时从那边**只读导入**一次历史进度（`importedFrom` 记下
    // 是从哪个索引文件导的，换索引就重新导一次）。
    library: { states: {}, importedFrom: '' },
  };
}

export class RssStore {
  constructor(logger) {
    this.logger = logger;
    this.path = dataFilePath();
    this.shardRoot = shardRootDir();
    this.data = defaults();
    this.saveTimer = undefined;
    this.saving = Promise.resolve();
    /**
     * 哪些分片是脏的（0.97.0 分片落盘）。
     *
     * ★ 为什么必须有脏标记而不是每次 `flush()` 全量写：分片的意义就是
     *   「点一下已读只写 2 KB 的 data.json」，没有脏标记就只能重新写 8 MB 的
     *   feeds 分片，等于没拆。每个写方法自己知道碰了哪一块；`touch()`（无参）
     *   默认只标状态——service.js 里所有直接改 settings/library 之后调的
     *   `this.store.touch()` 都是这一类。直接改订阅对象的地方（refresh /
     *   backfill / updateSubscription）必须调 `touchFeed(sub.id)`，否则改动静默不落盘。
     */
    this.dirty = emptyDirty();
    /**
     * 数据文件读不出来（坏 JSON / 读不动）时置位：**此后 `flush()` 一律拒绝写盘**。
     *
     * ★ 为什么这个标记是必需的，而不是「顺手加一个布尔」：
     *   `load()` 是在给 `this.data` 赋值**之前**抛的，所以抛完之后 `this.data` 还是
     *   构造函数里的 `defaults()`。而 `dispose()`（插件卸载时由 `ctx.effect` 的清理
     *   钩子调用）无条件走 `flush()` ⇒ **把用户那份坏文件覆盖成默认值**。用户所有
     *   订阅、收藏、已读、译文、书架进度全丢，而且唯一还能抢救的原始文件也被抹掉。
     *   而 `load()` 的报错文案与 `README.md` 都写着「refusing to overwrite it /
     *   拒绝覆盖」—— 修之前，那句话是**假的**。
     */
    this.corrupt = false;
    /**
     * `load()` 是否**成功跑完过**。
     *
     * ★ 这个标记挡的是一条与 `corrupt` 不同的路径，两者缺一不可：
     *   `load()` 是异步的（`readFile` 至少一个 tick），而 `flush()` 可能在那之前
     *   就被 `touch()` 触发。那一刻 `this.data` 还是构造函数里的 `defaults()`，
     *   而 `corrupt` 也是 false ⇒ 闸门放行 ⇒ **把默认值写到用户的真实数据上**。
     *   2026-12-13 那两次丢数据（16:34、16:50）都是这个形状：恢复好的 6.6MB 文件
     *   被一个「还没加载完」的进程用 290 字节盖掉。
     *   有了这个标记，加载完成前的任何写入一律丢弃；加载失败则由 `corrupt` 接管。
     */
    this.loaded = false;
    /** 坏在哪（只用于日志与界面提示，不参与判定）。 */
    this.corruptReason = '';
    /** 取证副本的路径（没能复制时是 undefined）。 */
    this.quarantinedTo = undefined;
  }

  async load() {
    try {
      const raw = await readFile(this.path, 'utf8');
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) throw new Error('data.json 顶层不是对象');
      const info = this.applyDocument(parsed);
      // 旧格式 = 整份文档（subscriptions / articles / ai 三个大块都在 data.json 里）。
      // 新格式只要读 data.json 这个状态文件 + 按 subscriptionIds 读 feeds 分片 + 所有桶
      // （即使一个订阅都没有，文章桶 / AI 桶仍可能有内容）。
      if (!info.legacy) await this.readShards(info.ids);
      // 读成功就清掉上一次失败留下的标记：`load()` 可以被调多次（测试、以及将来的
      // 「用户手工修好文件后重载」），不清的话会一直拒绝写盘。
      this.corrupt = false;
      this.corruptReason = '';
      this.quarantinedTo = undefined;
      this.loaded = true;
      if (info.legacy) {
        // ★ 迁移写盘失败不能把 load 判成「数据损坏」：内存里数据完好，旧格式文件也还在，
        //   脏标记原样保留，下一次 touch()/flush() 会重试。
        await this.migrateLegacyFile(raw).catch((error) => {
          this.logger?.warn?.('dsh-npie-reader: 旧格式迁移写盘失败（稍后重试）：%s', String(error?.message ?? error));
        });
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.corrupt = true;
        this.corruptReason = String(error?.message ?? error);
        // 先留一份**取证副本**再抛。
        // ★ 为什么是「复制」而不是「改名挪走」：改名会让 `data.json` 消失，下一次
        //   启动就变成 ENOENT ⇒ 走「全新用户」分支 ⇒ 之后一切照常写入，用户再也
        //   看不到出过事、也不知道自己那份数据还在不在。复制让原文件**逐字节留在
        //   原地**，用户能自己打开检查、自己修。
        // ★ 分片坏掉时取证的是那份分片（error.shard），不是完好的 data.json。
        this.quarantinedTo = await quarantineCopy(error?.shard ?? this.path).catch(() => undefined);
        throw new Error('dsh-npie-reader: cannot read saved data; refusing to overwrite it', { cause: error });
      }
      // ★ ENOENT = 「文件不在」。这一支**不一定是新用户**：插件升级、误删、同步工具
      //   挪走、崩溃后残留清理，都会让一个用过很久的用户变成 ENOENT。
      //   原实现直接把内存设成 `defaults()` 就返回了 —— 看起来只是「这次读不到」，
      //   但 `corrupt` 仍是 false ⇒ 下一次 `touch()`（用户点任意一下：翻页、收藏、
      //   改设置）会把这份默认值**原子写回磁盘**，用户那份真实数据从此被 290 字节
      //   的默认值取代，而且连一份备份都不留。2026-12-13 就是这样丢的：
      //   data.json 变成逐字节等于 `defaults()` 的 290 字节文件。
      //
      //   所以这里区分两种 ENOENT：
      //     · 目录里**没有任何** `data.json*` 痕迹 ⇒ 真·新用户，照旧静默建默认值。
      //     · 有痕迹（`.bak-*` / `.corrupt-*` / 分片目录）⇒ 这是**丢过数据的老用户**。
      //       不写盘（置 `corrupt`），并把这件事说出来，让界面/日志能告诉用户
      //       「你的数据文件不见了，我找到了备份但没有自作主张恢复」。
      const trace = await findDataTrace(this.path).catch(() => undefined);
      if (trace !== undefined) {
        this.corrupt = true;
        this.corruptReason = `data.json 不存在，但发现了 ${trace}（可能是被误删或被同步工具挪走）`;
        this.logger?.warn?.(
          'dsh-npie-reader: %s；本次**不写盘**，默认值不会覆盖磁盘。'
          + '要恢复，把那份备份改名回 data.json。',
          this.corruptReason,
        );
        this.data = defaults();
        return;
      }
      this.data = defaults();
      // 真·新用户：这就是「读完了，只是没有文件」，允许后续写盘。
      this.loaded = true;
    }
  }

  /**
   * 把磁盘上的文档装进 `this.data`（只做形状归一，不读分片文件）。
   *
   * @returns `{{ legacy: boolean, ids: string[] }}`
   *   `legacy` = 旧格式（整份文档，含 subscriptions / articles / ai 三个大块）；
   *   `ids` = 订阅 id 的顺序（新格式时按它去读 feeds 分片）。
   */
  applyDocument(parsed) {
    const legacy = Object.hasOwn(parsed, 'subscriptions') || Object.hasOwn(parsed, 'articles') || Object.hasOwn(parsed, 'ai');
    // subscriptionIds 只是磁盘上的索引（顺序 + 分片文件名来源），不进 store.data。
    const { subscriptionIds, subscriptions, articles, ai, ...rest } = parsed;
    this.data = { ...defaults(), ...rest };
    this.data.settings = { ...defaults().settings, ...(isPlainObject(parsed.settings) ? parsed.settings : {}) };
    // 嵌套对象要单独归一：`{...defaults(), ...parsed}` 只会整块覆盖，
    // 老版本数据里没有 `catalog` 时能靠默认值兜住，但**只写了一半**的 catalog
    // （比如只有 sources）会让 `hidden` 变成 undefined，后面 `.includes` 直接抛。
    this.data.catalog = {
      sources: Array.isArray(parsed.catalog?.sources) ? parsed.catalog.sources : [],
      hidden: Array.isArray(parsed.catalog?.hidden) ? parsed.catalog.hidden : [],
      // `service` 是后加的字段：老数据里没有它，而 `{...defaults(), ...parsed}` 是整块覆盖，
      // 不单独归一的话 `this.data.catalog.service` 会是 undefined ⇒ `.base` 直接抛。
      service: { base: typeof parsed.catalog?.service?.base === 'string' ? parsed.catalog.service.base : '' },
    };
    // 同上：`library` 是后加的字段，且 `states` 是嵌套对象 —— 不单独归一的话
    // 老数据升上来会得到 `this.data.library === undefined`，写进度时直接抛。
    this.data.library = {
      states: parsed.library?.states !== null && typeof parsed.library?.states === 'object' && !Array.isArray(parsed.library.states)
        ? parsed.library.states
        : {},
      importedFrom: typeof parsed.library?.importedFrom === 'string' ? parsed.library.importedFrom : '',
    };
    // 同上：`hidden` 是后加的字段，且是**嵌套对象** —— 老数据里没有它时
    // `{...defaults(), ...parsed}` 能靠默认值兜住，但只要用户那份文件里恰好写了
    // 一个 `hidden: []`（数组），`this.data.hidden[key]` 就变成往数组上挂属性 ⇒
    // 既不报错也不生效，隐藏按钮点了没反应。这里统一归成普通对象。
    this.data.hidden = isPlainObject(parsed.hidden) ? parsed.hidden : {};
    this.data.favorites = isPlainObject(parsed.favorites) ? parsed.favorites : {};
    this.data.read = isPlainObject(parsed.read) ? parsed.read : {};
    this.data.companionContexts = isPlainObject(parsed.companionContexts) ? parsed.companionContexts : {};
    this.data.recent = Array.isArray(parsed.recent) ? parsed.recent : [];
    // 三个大块在两种格式里都要有确定形状（内存里始终是完整文档）。
    this.data.subscriptions = [];
    this.data.articles = {};
    this.data.ai = {};
    if (legacy) {
      this.data.subscriptions = Array.isArray(subscriptions) ? subscriptions.filter(isPlainObject) : [];
      this.data.articles = isPlainObject(articles) ? articles : {};
      this.data.ai = isPlainObject(ai) ? ai : {};
    }
    const ids = Array.isArray(subscriptionIds)
      ? subscriptionIds.filter((id) => typeof id === 'string' && id !== '')
      : this.data.subscriptions.map((sub) => sub.id).filter((id) => typeof id === 'string' && id !== '');
    return { legacy, ids };
  }

  /** 读分片：每个订阅一份、文章 8 桶、AI 4 桶，全部并行。 */
  async readShards(ids) {
    const [feeds, articleBuckets, aiBuckets] = await Promise.all([
      Promise.all(ids.map(async (id) => {
        const file = feedShardPath(id, this.shardRoot);
        const sub = await readShardJson(file, `订阅分片 ${id}`);
        return sub.id === id ? sub : { ...sub, id };
      })),
      Promise.all(Array.from({ length: ARTICLE_SHARD_COUNT }, (_, index) => (
        readShardJson(articleShardPath(index, this.shardRoot), `文章分片 b${index}`, { optional: true })
      ))),
      Promise.all(Array.from({ length: AI_SHARD_COUNT }, (_, index) => (
        readShardJson(aiShardPath(index, this.shardRoot), `AI 分片 b${index}`, { optional: true })
      ))),
    ]);
    this.data.subscriptions = feeds;
    this.data.articles = {};
    for (const bucket of articleBuckets) Object.assign(this.data.articles, bucket);
    this.data.ai = {};
    for (const bucket of aiBuckets) Object.assign(this.data.ai, bucket);
  }

  /** 旧格式 → 分片：先留一份旧格式全文备份，再把所有分片与状态写一遍。 */
  async migrateLegacyFile(raw) {
    const dir = dirname(this.path);
    // ★ 迁移前**必须**留一份旧格式完整备份：旧版插件只认 data.json，回退的唯一办法
    //   就是把这份改名回 data.json（README「你的数据在哪」）。命名沿用 `.bak-`，
    //   这样 pruneBackups 按「保留最近 5 份」统一清理，不会无限攒。
    try {
      const legacyCopy = join(dir, `${basename(this.path)}.bak-pre-shard-${stamp()}`);
      await writeFile(legacyCopy, raw, { encoding: 'utf8', mode: 0o600 });
      this.logger?.info?.(
        `dsh-npie-reader: 旧版数据已迁移为分片格式；旧格式全文备份在 ${legacyCopy}（回退旧版时把它改名回 data.json 即可）`,
      );
    } catch (error) {
      // 备份失败不挡迁移：flush() 里的 backupDaily 还会留一份当天的
      this.logger?.warn?.('dsh-npie-reader: 迁移前备份旧数据失败（继续迁移）：%s', String(error?.message ?? error));
    }
    this.markAllDirty();
    await this.flush();
  }

  /** 所有分片都标脏（迁移 / 测试用）。 */
  markAllDirty() {
    this.dirty.state = true;
    for (const sub of this.data.subscriptions) {
      if (sub && typeof sub.id === 'string') this.dirty.feeds.add(sub.id);
    }
    for (const key of Object.keys(this.data.articles)) this.dirty.articles.add(articleShardIndex(key));
    for (const key of Object.keys(this.data.ai)) this.dirty.ai.add(aiShardIndex(key));
  }

  /**
   * 写进 `data.json` 的那份文档：大块（subscriptions / articles / ai）不进状态文件，
   * 只留订阅 id 顺序（读盘时按它找 feeds 分片）。
   */
  stateDocument() {
    const { subscriptions, articles, ai, ...rest } = this.data;
    return { ...rest, subscriptionIds: subscriptions.map((sub) => sub.id) };
  }

  /** Schedule a debounced atomic save (500 ms). 默认只标**状态**那一块脏。 */
  touch() {
    this.dirty.state = true;
    this.armSave();
  }

  /**
   * 标「某个订阅的分片」脏。
   *
   * ★ 直接改 `store.data.subscriptions[i]` 的代码（service.js 的 refresh /
   *   backfill / updateSubscription）必须调这个，不能调 `touch()` —— `touch()`
   *   只写 data.json，订阅正文在 feeds 分片里，不标脏这次修改就不落盘。
   */
  touchFeed(id) {
    if (typeof id !== 'string' || id === '') {
      this.touch();
      return;
    }
    this.dirty.feeds.add(id);
    this.armSave();
  }

  armSave() {
    if (this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush().catch(() => {});
    }, 500);
  }

  /**
   * Write dirty shards (feeds / article buckets / AI buckets), then the state
   * document through a temp file + rename, serialized.
   *
   * ★ 读不出来时**一律不写**（见 `this.corrupt`）。这条闸门必须在这里、而不是在
   *   调用方：`flush()` 有三个入口（去抖 `touch()`、`dispose()`、`reset()`），
   *   把闸门放在调用方等于要维护三份判定 —— 漏掉任何一个，用户的数据就没了。
   *   放在这里，`dispose()` 天然安全：它照样被调用、照样什么都不做。
   * ★ 0.97.0：只有脏分片才写；没有脏数据就不写盘（`flush()` 不再必然产生一次写）。
   *   这同时修掉了「`touch()` 去抖后再 `await flush()` ⇒ 500 ms 后又写一遍」的双写：
   *   那次迟到的 flush 已经没有脏数据，直接返回。
   */
  async flush() {
    // ★ 没加载完就不许写：此刻 `this.data` 是构造函数的 `defaults()`，写出去就是
    //   把用户的真实数据换成一份空壳。`reset()` 例外 —— 它本来就要写默认值，
    //   而且它会自己把 `loaded` 置真（见下）。
    if (!this.loaded) {
      this.logger?.warn?.('dsh-npie-reader: 数据尚未加载完成，本次**不写盘**（避免默认值覆盖真实数据）。');
      return;
    }
    if (this.corrupt) {
      // 不抛：`touch()` 那条路是 `void …catch(()=>{})`，抛了也没人看得见；
      // 而 `dispose()` 在插件卸载路径上，抛出去只会变成一条噪音日志。
      this.logger?.warn?.(
        'dsh-npie-reader: 数据文件读不出来（%s），本次**不写盘**，原文件保持原样。',
        this.corruptReason || 'unknown',
      );
      return;
    }
    // 既然这次 flush 会把当前所有脏数据写下去，挂着的去抖计时器就没有意义了。
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    this.saving = this.saving.catch(() => {}).then(async () => {
      const dirty = this.drainDirty();
      if (dirtyIsEmpty(dirty)) return;
      try {
        // ★ 磁盘满 / 没权限时抛的是 `ENOSPC: no space left on device, write`。
        //   过一遍 `guardFs` 之后，日志和（经路由层转发到界面的）文案都是人话。
        await guardFs(async () => {
          // 顺序：先分片，后状态（状态里的 subscriptionIds 不能指向还没写的 feeds 分片）。
          await this.writeShards(dirty);
          if (!dirty.state) return;
          await mkdir(dirname(this.path), { recursive: true });
          // ★ 写之前把**上一份真实数据**留一份滚动备份（每天至多一份）。
          //
          //   为什么必须有：`rename` 是原子的，但它也意味着「旧的 data.json 在这一
          //   瞬间就没了」。此前唯一会留备份的是 `reset()`，而 `reset()` 在插件里
          //   **没有任何调用者** —— 也就是说正常使用路径下，磁盘上永远只有一份
          //   data.json，一次误写就无可挽回。2026-12-13 那次正是如此：用户只剩一份
          //   两个月前的 `.bak-`，中间全部丢失。
          //
          //   按「天」而不是「每次写」：`flush()` 由 500ms 去抖驱动，一次阅读就会
          //   写很多次；每次留一份会在几小时内灌满目录（`pruneBackups` 虽会清，但
          //   清理本身也是成本）。一天一份足够救「昨天还是好的」这种最常见的场景。
          await backupDaily(this.path).catch((error) => {
            // 备份是加分项，不是闸门：备份失败不能连带让保存失败。
            this.logger?.warn?.('dsh-npie-reader: 滚动备份失败（继续保存）：%s', String(error));
          });
          const temp = `${this.path}.${process.pid}.tmp`;
          await writeFile(temp, JSON.stringify(this.stateDocument()), { encoding: 'utf8', mode: 0o600 });
          await rename(temp, this.path);
        }, '阅读进度和设置');
      } catch (error) {
        // 写失败：把脏标记放回去，下一次 flush 会重试（否则这次改动静默丢失）。
        this.restoreDirty(dirty);
        this.logger?.warn?.('dsh-npie-reader: 保存数据失败：%s', error?.message ?? String(error));
        throw error;
      }
    });
    return this.saving;
  }

  /** 取出并清空脏标记。 */
  drainDirty() {
    const dirty = this.dirty;
    this.dirty = emptyDirty();
    return dirty;
  }

  /** 写失败时把这次没写成的脏标记还回去（与期间新产生的脏标记合并）。 */
  restoreDirty(dirty) {
    if (dirty.state) this.dirty.state = true;
    for (const id of dirty.feeds) this.dirty.feeds.add(id);
    for (const id of dirty.removed) this.dirty.removed.add(id);
    for (const bucket of dirty.articles) this.dirty.articles.add(bucket);
    for (const bucket of dirty.ai) this.dirty.ai.add(bucket);
  }

  /**
   * 写脏分片。调用方已保证 `loaded && !corrupt`。
   *
   * ★ 订阅分片：先删退订的、再写脏的；文件里的订阅对象是整份替换的，所以
   *   `refresh` 改一条 source 也只重写它自己那一份（最大一份 ≈ 3 MB，而此前
   *   是 11 MB 全量重写）。
   * ★ 桶：把内存里属于这个桶的键重新挑出来整桶写（桶内删除也会一并落盘）。
   */
  async writeShards(dirty) {
    const feedsDirty = dirty.feeds.size > 0 || dirty.removed.size > 0;
    if (feedsDirty) await mkdir(join(this.shardRoot, 'feeds'), { recursive: true });
    for (const id of dirty.removed) {
      if (!dirty.feeds.has(id)) await rm(feedShardPath(id, this.shardRoot), { force: true });
    }
    if (dirty.feeds.size > 0) {
      const byId = new Map();
      for (const sub of this.data.subscriptions) byId.set(sub.id, sub);
      for (const id of dirty.feeds) {
        const sub = byId.get(id);
        if (sub === undefined) await rm(feedShardPath(id, this.shardRoot), { force: true });
        else await atomicWriteJson(feedShardPath(id, this.shardRoot), sub);
      }
    }
    if (dirty.articles.size > 0) {
      await mkdir(join(this.shardRoot, 'articles'), { recursive: true });
      for (const bucket of dirty.articles) {
        await atomicWriteJson(articleShardPath(bucket, this.shardRoot), pickBucket(this.data.articles, articleShardIndex, bucket));
      }
    }
    if (dirty.ai.size > 0) {
      await mkdir(join(this.shardRoot, 'ai'), { recursive: true });
      for (const bucket of dirty.ai) {
        await atomicWriteJson(aiShardPath(bucket, this.shardRoot), pickBucket(this.data.ai, aiShardIndex, bucket));
      }
    }
  }

  async dispose() {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    await this.flush();
  }

  // ---- read / favorites -------------------------------------------------

  markRead(keys, read) {
    for (const key of keys) {
      if (read) this.data.read[key] = Date.now();
      else delete this.data.read[key];
    }
    this.trimRead();
    this.touch();
  }

  trimRead() {
    const keys = Object.keys(this.data.read);
    if (keys.length <= MAX_READ_IDS) return;
    keys.sort((a, b) => this.data.read[a] - this.data.read[b]);
    for (const key of keys.slice(0, keys.length - MAX_READ_IDS)) delete this.data.read[key];
  }

  setFavorite(key, favorite, article) {
    if (favorite) this.data.favorites[key] = { savedAt: Date.now() };
    else delete this.data.favorites[key];
    this.touch();
  }

  isFavorite(key) {
    return this.data.favorites[key] !== undefined;
  }

  // ---- hidden articles --------------------------------------------------

  /**
   * 隐藏一篇（用户主动「不想再看到它」）。
   *
   * @returns {boolean} 这次是否真的改变了状态（已经隐藏过 ⇒ false）。
   *
   * ★ 幂等：重复隐藏不刷新时间戳。刷新的话「隐藏很久的那篇」会因为某次误触
   *   变成「最近隐藏的」，淘汰顺序跟着变 —— 用户看不见这个差别，但恢复时会困惑。
   */
  hideArticle(key) {
    if (typeof key !== 'string' || key === '') return false;
    if (this.data.hidden[key] !== undefined) return false;
    this.data.hidden[key] = Date.now();
    this.trimHidden();
    this.touch();
    return true;
  }

  /** 恢复一篇（撤销 / 「已隐藏」列表里点恢复）。 */
  unhideArticle(key) {
    if (typeof key !== 'string' || this.data.hidden[key] === undefined) return false;
    delete this.data.hidden[key];
    this.touch();
    return true;
  }

  isHidden(key) {
    return this.data.hidden[key] !== undefined;
  }

  /** 隐藏了多少篇（只用于界面上的「已隐藏 N」）。 */
  hiddenCount() {
    return Object.keys(this.data.hidden).length;
  }

  /** 超过上限就按「隐藏时刻」淘汰最老的 —— 和 `trimRead` 同一套口径。 */
  trimHidden() {
    const keys = Object.keys(this.data.hidden);
    if (keys.length <= MAX_HIDDEN_IDS) return;
    keys.sort((a, b) => this.data.hidden[a] - this.data.hidden[b]);
    for (const key of keys.slice(0, keys.length - MAX_HIDDEN_IDS)) delete this.data.hidden[key];
  }

  // ---- article cache ----------------------------------------------------

  putArticle(article) {
    const existing = this.data.articles[article.key];
    this.data.articles[article.key] = { ...article, fetchedAt: Date.now() };
    const recentIndex = this.data.recent.indexOf(article.key);
    if (recentIndex !== -1) this.data.recent.splice(recentIndex, 1);
    this.data.recent.push(article.key);
    this.dirty.articles.add(articleShardIndex(article.key));
    this.trimArticles();
    this.touch();
    return existing;
  }

  getArticle(key) {
    return this.data.articles[key];
  }

  trimArticles() {
    const pinned = new Set([...Object.keys(this.data.favorites), ...this.data.recent.slice(-40)]);
    const keys = Object.keys(this.data.articles);
    if (keys.length <= MAX_ARTICLE_BODIES) return;
    const byFetch = keys.sort((a, b) => (this.data.articles[b].fetchedAt ?? 0) - (this.data.articles[a].fetchedAt ?? 0));
    for (const key of byFetch.slice(MAX_ARTICLE_BODIES)) {
      if (pinned.has(key)) continue;
      delete this.data.articles[key];
      // 删掉的条目所在桶也要重写，否则磁盘上的桶里还留着它（重启后复活）。
      this.dirty.articles.add(articleShardIndex(key));
    }
    this.data.recent = this.data.recent.filter((key) => this.data.articles[key] !== undefined || pinned.has(key));
    this.touch();
  }

  // ---- AI versions ------------------------------------------------------

  putAiVersion(key, kind, version) {
    const record = this.data.ai[key] ?? {};
    record[kind] = version;
    this.data.ai[key] = record;
    // 译文只动它所在的那个桶：AI 版本与 state/feeds 无关，不必多写 data.json。
    this.dirty.ai.add(aiShardIndex(key));
    this.armSave();
  }

  getAiVersion(key, kind) {
    return this.data.ai[key]?.[kind];
  }

  // ---- subscriptions ----------------------------------------------------

  addSubscription(sub) {
    this.data.subscriptions.push(sub);
    this.dirty.feeds.add(sub.id);
    this.touch();
  }

  removeSubscription(id) {
    const before = this.data.subscriptions.length;
    this.data.subscriptions = this.data.subscriptions.filter((sub) => sub.id !== id);
    if (this.data.subscriptions.length !== before) {
      // 退订要把分片文件也删掉：留着的话下次 `addSubscription` 同 id 的订阅会先
      // 读到旧文件；而且退订后正文还躺在磁盘上，用户以为删干净了。
      this.dirty.feeds.delete(id);
      this.dirty.removed.add(id);
      this.touch();
    }
    return this.data.subscriptions.length !== before;
  }

  findSubscriptionByUrl(url) {
    const normalized = url.replace(/\/+$/, '');
    return this.data.subscriptions.find((sub) => sub.url.replace(/\/+$/, '') === normalized);
  }

  subscriptionById(id) {
    return this.data.subscriptions.find((sub) => sub.id === id);
  }

  /** Find a personal-feed entry by its article key across all subscriptions. */
  findFeedEntry(key) {
    for (const sub of this.data.subscriptions) {
      const hit = (sub.entries ?? []).find((entry) => entry.key === key);
      if (hit) return hit;
    }
    return undefined;
  }

  // ---- catalog（用户自己的探索目录）--------------------------------------

  /** 内置目录是只读默认值：可隐藏、不可改；想改就自己加一条。 */
  listCatalog() {
    return { sources: this.data.catalog.sources, hidden: this.data.catalog.hidden, service: this.data.catalog.service };
  }

  /** 记住「转 RSS 服务」的基地址（空串 = 没配）。 */
  setCatalogService(base) {
    this.data.catalog.service = { base: typeof base === 'string' ? base : '' };
    this.touch();
    return this.data.catalog.service;
  }

  addCatalogSource(entry) {
    this.data.catalog.sources.push(entry);
    this.touch();
  }

  removeCatalogSource(id) {
    const before = this.data.catalog.sources.length;
    this.data.catalog.sources = this.data.catalog.sources.filter((item) => item.id !== id);
    this.touch();
    return this.data.catalog.sources.length !== before;
  }

  catalogSourceById(id) {
    return this.data.catalog.sources.find((item) => item.id === id);
  }

  /** 隐藏一条内置目录项（按 url 记，内置项没有稳定 id）。 */
  hideCatalogUrl(url) {
    if (!this.data.catalog.hidden.includes(url)) {
      this.data.catalog.hidden.push(url);
      this.touch();
    }
  }

  unhideCatalogUrl(url) {
    const before = this.data.catalog.hidden.length;
    this.data.catalog.hidden = this.data.catalog.hidden.filter((item) => item !== url);
    if (this.data.catalog.hidden.length !== before) this.touch();
  }

  /**
   * 「重来一遍」—— 全插件里**唯一**有意覆盖已有数据的路径。
   *
   * ★ 覆盖之前必须先留一份备份：这是不可逆操作，而用户点它的动机往往是「数据乱了」
   *   —— 恰恰是最不该把原文件丢掉的时候。备份失败也照常继续（备份是加分项，
   *   不是闸门），但会把失败写进日志。
   * ★ 顺带清掉 `corrupt`：用户要的就是「别管那份坏文件了」，不清的话 `flush()` 会
   *   拒绝写，`reset()` 变成一个静默无效的空操作 —— 那比不给这个按钮更糟。
   */
  async reset() {
    const backup = await this.backupForReset().catch((error) => {
      this.logger?.warn?.('dsh-npie-reader: 重置前备份失败（继续）：%s', String(error));
      return undefined;
    });
    if (backup !== undefined) {
      this.logger?.info?.(`dsh-npie-reader: 重置前已把原数据备份到 ${backup}`);
    }
    // 分片目录也要清掉：否则旧订阅正文 / 文章 / 译文会在新状态（空的订阅列表）下
    // 变成永远没人删的孤儿文件。
    await rm(this.shardRoot, { recursive: true, force: true }).catch(() => {});
    this.data = defaults();
    this.corrupt = false;
    this.corruptReason = '';
    this.quarantinedTo = undefined;
    // reset 是用户明确要求「重来」，它要写的正是默认值 ⇒ 必须放行，
    // 否则刚加的那道 `!loaded` 闸门会把它变成静默空操作。
    this.loaded = true;
    this.dirty = emptyDirty();
    this.dirty.state = true;
    await this.flush();
    return backup;
  }

  /**
   * 重置前的完整备份：写一份**旧格式**（含 subscriptions / articles / ai）的单文件
   * `data.json.bak-<stamp>`。
   *
   * ★ 为什么不逐个 copy 分片：`.bak-` 文件会被 `pruneBackups` 按「保留最近 5 份」清理；
   *   复制整个分片目录的话，那份备份不在清理名单里，会永久堆积。单文件旧格式还能被
   *   旧版插件直接读（改名回 data.json 即回滚）。
   */
  async backupForReset() {
    try {
      await access(this.path);
    } catch {
      return undefined;
    }
    const to = join(dirname(this.path), `${basename(this.path)}.bak-${stamp()}`);
    if (this.corrupt) {
      // 读不出来时内存里是 defaults；能留的只有磁盘上那份坏文件本身。
      await copyFile(this.path, to);
      return to;
    }
    const document = this.stateDocument();
    delete document.subscriptionIds;
    document.subscriptions = this.data.subscriptions;
    document.articles = this.data.articles;
    document.ai = this.data.ai;
    await writeFile(to, JSON.stringify(document), { encoding: 'utf8', mode: 0o600 });
    return to;
  }
}

/** 脏分片集合（0.97.0）。`removed` = 已退订、待删文件的订阅 id。 */
function emptyDirty() {
  return { state: false, feeds: new Set(), removed: new Set(), articles: new Set(), ai: new Set() };
}

function dirtyIsEmpty(dirty) {
  return !dirty.state && dirty.feeds.size === 0 && dirty.removed.size === 0 && dirty.articles.size === 0 && dirty.ai.size === 0;
}

/** 从整张表里挑出属于某个桶的键值对（桶文件只存这一桶）。 */
function pickBucket(map, indexOf, bucket) {
  const picked = {};
  for (const key of Object.keys(map)) {
    if (indexOf(key) === bucket) picked[key] = map[key];
  }
  return picked;
}

/** 原子写一份 JSON 分片：临时文件 + rename，600 权限，与其他数据文件口径一致。 */
async function atomicWriteJson(target, value) {
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
  await rename(temp, target);
}

/** 分片读取错误（`code: 'ESHARD'`，故意不是 ENOENT：load 的 catch 靠它区分「新用户」与「损坏」）。 */
function shardError(file, message) {
  const error = new Error(`${message}（${file}）`);
  error.code = 'ESHARD';
  error.shard = file;
  return error;
}

/**
 * 读一份分片 JSON。
 *
 * @param {string} file - 分片绝对路径。
 * @param {string} what - 报错文案里用的中文名（订阅分片 / 文章分片…）。
 * @param {{ optional?: boolean }} [options] - `optional: true` 时文件不存在返回 `{}`
 *   （桶文件首次写入前本来就不存在）；订阅分片**不能** optional —— 状态里列了
 *   这个 id 却没有文件，是数据丢失，要按损坏处理、拒绝覆盖。
 */
async function readShardJson(file, what, { optional = false } = {}) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' && optional) return {};
    if (error?.code === 'ENOENT') throw shardError(file, `${what} 文件缺失`);
    throw shardError(file, `${what} 读不出来：${error?.message ?? error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw shardError(file, `${what} 损坏：${error?.message ?? error}`);
  }
  if (!isPlainObject(parsed)) throw shardError(file, `${what} 不是对象`);
  return parsed;
}

/** 备份文件名里用的时间戳：`2026-10-09T16-40-12`（冒号在部分文件系统上不合法）。 */
function stamp(date = new Date()) {
  return date.toISOString().replace(/\.\d+Z$/, '').replace(/:/g, '-');
}

/**
 * 读不出来时留一份**取证副本** `data.json.corrupt-<时间戳>`。
 *
 * ★ 幂等：只在目录里**还没有** `.corrupt-*` 兄弟时复制。坏文件会一直坏着（我们拒绝
 *   覆盖），所以「每次启动都复制一份」等于往用户数据目录里灌垃圾。
 * ★ 失败**不抛**：调用方是 `load()` 的 catch，那里正在把原始错误往外传；这里再抛
 *   一个只会盖掉真正的病因（比如 EACCES 读不动，复制自然也读不动）。
 *
 * @returns 副本路径；没复制（已存在 / 复制失败）时 undefined。
 */
async function quarantineCopy(path) {
  const dir = dirname(path);
  const base = `${basename(path)}.corrupt-`;
  const entries = await readdir(dir);
  if (entries.some((name) => name.startsWith(base))) return undefined;
  const to = join(dir, `${base}${stamp()}`);
  await copyFile(path, to);
  return to;
}

/**
 * 每天至多留一份 `data.json.daily-<YYYY-MM-DD>`。
 *
 * ★ 与 `data.json.bak-*` 分开命名：`bak-` 是 `reset()` 的语义（「用户按了重来」），
 *   而这份是「日常滚动」。混用会让 `pruneBackups` 的保留策略失去意义。
 * ★ 同一天已经有一份就**不覆盖**：一天里最早那份才最接近「出事之前」的状态，
 *   用当天最新的覆盖它，等于把最该救的那个版本冲掉。
 * ★ 只在 `data.json` 存在且**不是空壳**时才复制：`flush()` 是从内存写的，如果磁盘
 *   上已经是那份默认值，再备份它只是在固化错误。
 *
 * @returns 备份路径；没复制（当天已有 / 源不存在 / 空壳）时 undefined。
 */
async function backupDaily(path) {
  let info;
  try {
    info = await stat(path);
  } catch {
    return undefined; // 首次写入，没有旧数据可备
  }
  // 空壳（< 1KB）基本就是 defaults()，不值得当成「可恢复的历史」留着。
  if (!info.isFile() || info.size < 1024) return undefined;
  const day = new Date().toISOString().slice(0, 10);
  const to = join(dirname(path), `${basename(path)}.daily-${day}`);
  try {
    await access(to);
    return undefined; // 当天已经有了，保留最早那份
  } catch {
    // 不存在，继续
  }
  await copyFile(path, to);
  return to;
}

/**
 * `data.json` 不见了时，查目录里有没有它**曾经存在过**的痕迹。
 *
 * ★ 判据是「同目录里有 `data.json.bak-*` 或 `data.json.corrupt-*`」：这两类文件
 *   只可能由本插件的 `reset()` / `quarantineCopy()` 产出，真·新用户不会有。
 *   只看 `data.json` 本身在不在，等于把「文件被删」和「从没用过」混成一种，
 *   而那两件事的正确处置正好相反：前者必须拒绝写盘，后者必须建默认值。
 *
 * ★ 失败一律返回 undefined（= 当作没有痕迹）：这是 `load()` 的 catch 分支，
 *   在这里再抛一个只会盖掉真正的病因（读不动目录时，读文件自然也读不动）。
 *
 * @returns 找到的痕迹文件名（用作日志/界面文案）；没有则 undefined。
 */
async function findDataTrace(path) {
  const dir = dirname(path);
  const base = `${basename(path)}.`;
  const entries = await readdir(dir);
  const hit = entries
    .filter((name) => name.startsWith(base) && (name.includes('.bak-') || name.includes('.corrupt-')))
    .sort()
    .pop();
  if (hit !== undefined) return hit;
  // 0.97.0 起数据还在分片目录里：data.json 被删但 data/ 还在，同样是「用过很久的用户」。
  try {
    const shard = await stat(join(dir, SHARD_ROOT_NAME));
    if (shard.isDirectory()) return `${SHARD_ROOT_NAME}/`;
  } catch {
    // 分片目录也不存在 ⇒ 确实没有痕迹
  }
  return undefined;
}

/**
 * Remove all plugin data: the state file and every shard directory
 * (used by the reset-to-factory tool path).
 */
export async function deleteDataFile() {
  await rm(dataFilePath(), { force: true });
  await rm(shardRootDir(), { recursive: true, force: true });
}

export { defaults as defaultData, MAX_ARTICLE_BODIES, MAX_HIDDEN_IDS };
