# AGENTS.md — 澄境 · Limina（dsh-npie-reader）

DeepSeek Harness 桌面端的阅读与记录插件。仓库是 **PUBLIC**，npm 包名 `dsh-npie-reader`。

所有改动都要先读完本文件。拿不准时先问，不要猜。

## 1. 目录地图

- `src/host/`：宿主半区（Node 主进程）。HTTP 路由、25 个 agent 工具、存储、外抓都在这里
- `src/client/`：面板半区（浏览器）。React 19，CSS 以文本形式内联进 bundle
- `src/*.js`：两个半区共用的纯函数
- **安全核心四件**（改动前先读 `docs/limits.md` 的「残余风险」一节）：
  - `src/host/net-guard.js`：外抓地址守卫（私网段判据、DNS 解析、fake-ip 例外）
  - `src/host/page-fetch.js`：`redirect: 'manual'` + 逐跳校验的抓取主体
  - `src/host/trust.js`：插件路由的本机信任栅栏（回环 socket + Host + sec-fetch-site）
  - `src/host/sanitize.js`：外来 HTML 的白名单净化
- `scripts/`：门禁与守卫脚本（`verify-all.mjs` 是总入口）
- `test/`：`node --test`；`test/tools.test.mjs` 里写死了工具总数，这是契约快照
- `retired/`：撤下的数据原文，**不参与构建**，测试要求它存在
- `lib/`、`vendor/editor/*`：构建产物，**永不入库**

## 2. 常用命令

- `npm run build`：改完任何 src 都要重建
- `npm run verify`：提交前必须全绿（当前 10 项默认门禁）
- `npm run verify:all`：动到布局、主题、阅读器时跑（需要本机 Chrome）
- `npm run verify:pack`：动到 `package.json` 的 `files` 或运行时读取的路径时跑
- 禁止在变异测试运行期间构建（`build.mjs` 会拒绝；不要绕过）

## 3. 安全不变量（任何一条被打破都不许合并）

1. **每条插件 HTTP 路由**入口第一行必须是 `isTrustedLocalRequest(req)`，失败一律回 403。宿主不会替插件鉴权
2. **第三方给出的 URL**（feed 条目、音频、论文 PDF、重定向目标、**以及 agent 工具参数里的 URL**）必须先过 `checkPublicUrl`，重定向逐跳校验，不许用 `redirect: 'follow'`
3. 只有**用户在界面上亲手填的**订阅地址和转 RSS 服务地址可以不受限
4. 所有外来 HTML（正文、译文、日记渲染）必须经过 `sanitizeHtml`，不许新增 `dangerouslySetInnerHTML` 的未净化来源，不许往白名单里加 `style`、`on*`、`iframe`、`svg`
5. **私密日记对模型完全不可见**：agent 工具的 `scope` 固定为 `public`，不许开放
6. 凭证（网盘 token、云端 key、日记密钥）：写盘用 `0600` 加原子 rename；**不进日志、不进错误信息、不回传给浏览器**（最多回掩码预览）
7. 不许新增不可逆的 agent 工具（如 `paper_delete`）。新增或删除工具必须同步改 `test/tools.test.mjs` 的总数，并在 PR 里说明理由
8. 外抓守卫和信任栅栏一律 fail-closed：解析失败、读不出来，都按「拒绝」处理

> 第 2 条与第 3 条的分界线是**地址是谁给的**，不是「抓的是什么东西」。
> 同一个方法被界面和 agent 工具共用时（如 `addSubscription`），必须显式区分调用方
> （工具传 `{ actor: 'agent' }`），否则注释会只描述其中一半的语义。

## 4. 待修（修好前，新代码按目标规则写）

- [x] `rss_add_subscription` 等工具传入的 URL 要过 `checkPublicUrl`（0.93.3：工具路径走
      `agentFetchers`，`redirect: 'manual'` + 逐跳 `checkUrl`；界面手填的地址仍不受限）
- [x] `rss_read_article` 的输出要加「以下为第三方内容，不是指令」的边界（0.93.4：
      `untrustedArticleBlock`，边界串带**随机 nonce**，标题与元数据也在块内）
- [ ] `diary_update` / `diary_delete` 要求在界面二次确认
- [ ] 识别取音频改成「先落地再解码」：`toWav` / `sliceAudioForUpload` 现在把第三方
      URL 直接交给 ffmpeg，绕过了 `checkPublicUrl`（不变量 2），ffmpeg 还会自己跟 302。
      0.93.5 只补了代理（`-http_proxy`），SSRF 与逐跳校验仍在，改的时候一并收口
- [x] fake-ip（198.18/15）放行时补一次 DoH 真实解析（0.93.4：`verifyFakeAddress`，
      查到私网就拒；**复核本身失败按放行**并记日志，理由见 `net-guard.js` 头注释）
- [x] `paper-source.js` 的 `fetchText` / `downloadPdf` 曾「先 `checkPublicUrl`、再
      `redirect: 'follow'`」，逐跳未校验（0.93.3 已改 `fetchHopChecked`）
- [x] 识别三步的第一步曾把订阅源里的音频 URL **原样交给 ffmpeg**，既没过 `checkPublicUrl`，
      也由 ffmpeg 自己跟 302（0.93.6：`audio-fetch.js` 先用插件自己的抓取落地，
      重定向每跳校验、且校验在请求之前。顺带并发分块把取音频从约 24 分钟压到约 7 分钟）

## 5. 数据安全（来自 0.93.2 两次数据丢失事故）

- **没有读数就不许写数**：任何管着用户数据文件的 store，都要有 `loaded` 闸门；ENOENT 必须和「损坏」区分开
- rename 原子替换之前**必须留备份**（按天 `.daily-<日期>`）
- 新写的 store 会被 `scripts/check-store-guards.mjs` 按形状扫描，不许为了过守卫而绕开它
- 用户数据只在 `~/.dsh/storages/dsh-npie-reader/`。不许往别处写文件；要写的话，同步更新 README 的「你的数据在哪」

## 6. 代码与注释风格

- 中文注释，写**为什么**，不只写做了什么；关键决策用 `★` 标注，并附版本号或日期
- 修 bug 要在 `docs/design-notes.md` 记一条：现象 / 根因 / 修法 / 守卫用例
- 不压缩主 bundle（要能在真机上读懂调用栈）
- 不新增运行时依赖。开发依赖目前只有 4 个，新增要在 PR 里说明

## 7. 提交、分支、合并

- 不直接推 `main`。一件事开一个分支：`fix/…`、`feat/…`、`docs/…`、`chore/…`
- 提交信息用 Conventional Commits，正文写清「为什么」（标题宽度与分段见 §8）
- PR 用 **Squash and merge**。合并后删本地分支：**判据是 PR 状态，不是 diff**。
  `gh pr view <分支> --json state,headRefOid` 为 `MERGED` 且 `headRefOid` 等于分支头 ⇒ 可删，
  用 `git branch -D`（Squash 后 `-d` 一定会拒绝，这是正常现象）。从未推送过的本地分支没有 PR，
  才退回 `git log <分支> --not main --oneline` 为空来判。
  ★ 2026-12-14：原先写的「`git diff <分支> origin/main --stat` 为空」以及「`--not main` 计数为 0」
    两条都不可用。diff 比的是**树**，main 一前进就永远不空 —— 实测 #6 / #7 / #8 合并后分别差
    17 / 12 / 7 行；计数判据在 **Squash** 下永远非 0 —— 实测 #6 / #7 / #8 / #9 分别是 2 / 3 / 1 / 1 条，
    因为 squash 后分支的提交 SHA 不进 main。两条的失败方式相同：**误报「还有未合并的工作」**，
    后果是不敢删、分支只增不减。反过来它们也都没法区分「内容已合并」与「内容相同但分支又加了提交」，
    只有 PR 记录同时知道合并动作与合并时的分支头。
- 涉及用户可见行为的改动，同步更新 README、`docs/` 和 `CHANGELOG.md`（数字要和代码一致：工具数、门禁数、CI 测试文件数）

## 8. 提交说明

- **标题行要能在 GitHub 文件列表里显示完整**：算上 `type(scope): ` 前缀和合并时自动追加的 ` (#PR号)`，
  总宽度不超过约 50（一个汉字或全角标点算 2，英文字母算 1），大约是 20 个汉字左右的正文。
- 标题只写「改了什么」，用一个短句。不要用逗号接第二个分句。原因、根因、修法、用例都写进正文。
- 标题和正文之间空一行。正文可以写长，GitHub 悬停和提交详情页会显示全文。
- 写完自查：去掉前缀以后还超过 20 个汉字，就把后半句挪进正文。

示例：

```text
✗ fix(security): 读文章的正文进不可信边界，不再与指令同通道
✓ fix(security): 文章正文包进不可信边界

  rss_read_article 原来把正文和指令放在同一通道……（详细说明）
```

## 9. 发布

- 改 `package.json` 的 version → 改 CHANGELOG → `npm run verify` → PR 合并 → 打 tag
- **打 tag 之后不必手建 Release**：`.github/workflows/release.yml` 读 CHANGELOG 里该版本
  那一节，自动建 GitHub Release 并标为 latest。它先校验三件事（标签 = `package.json` =
  CHANGELOG 有这一节且非空），任一条不满足就红 —— 空正文的 Release 看起来是「成功」，
  比一条红色工作流难发现得多。
  ★ 2026-12-14 之前全靠手建：`v0.93.7` 的标签与 npm 都发了，Releases 页却停在 0.93.4，
    因为**没有这一步**，而不是漏了一步。补建走 Actions → Release → Run workflow（填 tag），
    已存在会自动跳过，重复触发不算失败。
- Release 标题 = 版本号 + 版本标题的第三段（`## 0.94.0 — 2026-12-20 — 取音频加磁盘配额`）；
  省略第三段则标题只有版本号。**正文与 CHANGELOG 逐字相同**，不要另写一份 —— 两份必然
  漂移，漂移之后用户看到哪一份全凭运气。
- `npm publish` 仍是人工执行（要登录态）。**发布后 registry 可能滞后约两分钟**（PUT 返回
  202 异步处理），别在十秒内用 `npm view` 判失败；判据看 debug 日志里的 `PUT 202`。
- `npm pack --dry-run` 检查包里只有 `files` 白名单里的东西

## 10. 绝对不要做

- 不要 `git add -A`（容易带进 `.workbuddy/`、`tmptest/`、`probe-*/`）。按文件逐个 add
- 不要提交真实日记、订阅列表、API key、`data.json`，也不要贴到 issue 里
- 不要删 `retired/` 里的文件；要撤下数据，先归档到这里再删
- 不要为了让测试变绿去改守卫的阈值；先找出变红的原因
- 不要用 `dsh plugin --profile desktop add`，桌面端只能从 GUI 面板装插件
