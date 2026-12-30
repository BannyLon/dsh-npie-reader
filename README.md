<div align="center">

<img src="icon.svg" width="96" height="96" alt="澄境 | Limina">

# 澄境 · Limina

**阅人际，留寸心。**
*Glean the World, Guard the Heart.*

装在 DeepSeek Harness 桌面端里的阅读与记录插件 ——
读三种，记一处，读完直接问模型。

<a href="https://www.npmjs.com/package/dsh-npie-reader"><img src="https://img.shields.io/npm/v/dsh-npie-reader?style=flat-square&label=npm&color=CB3837" alt="npm"></a>
<a href="https://github.com/BannyLon/dsh-npie-reader/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/BannyLon/dsh-npie-reader/ci.yml?style=flat-square&label=CI" alt="CI"></a>
<img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT">
<img src="https://img.shields.io/badge/platform-macOS-lightgrey?style=flat-square" alt="macOS">
<img src="https://img.shields.io/badge/node-24%2B-339933?style=flat-square" alt="Node 24+">

[它长什么样](#它长什么样) ·
[安装](#安装) ·
[三个读](#读--订阅) ·
[一个记](#记--灵感--日记--读后感) ·
[给-agent-用](#给-agent-用) ·
[常见问题](#常见问题)

</div>

---

**订阅、书、记录都存在你这台电脑上。** 不需要注册账号，没有作者的服务器。
只有你主动点的翻译、云端朗读、云端识别才会把内容发出去，界面每次都写明。

<table>
<tr><td width="33%" valign="top">

**📥 读三种**

订阅 · 电子书 · 论文
内容从外面进来

</td><td width="33%" valign="top">

**✍️ 记一处**

灵感 · 日记 · 读后感
内容由你写下

</td><td width="33%" valign="top">

**💬 读完就问**

带着这篇问 AI
或让它逐章解读

</td></tr>
</table>

---

## 它长什么样

![订阅视图：左侧是订阅源与文章列表，中间是播客播放器、正文与字幕，右侧是 AI 伴读](docs/images/feeds.png)

四个主视图，用**左侧栏最顶部那组图标**切换。左边三个是**读**（内容从外面进来），
最右边一个里装着**记**（内容由你写下）。

| | 主视图 | 读什么 / 写什么 |
| :---: | --- | --- |
| 📥 | **订阅** | RSS / Atom / RDF 源：newsletter、播客、YouTube 频道、独立博客 |
| 📥 | **书** | 电子书：PDF 按原版式读，EPUB / MOBI / AZW3 / AZW / TXT 重排读；译文可导出离线 HTML / Markdown / EPUB |
| 📥 | **论文** | 按 arXiv 编号 / alphaXiv 链接 / DOI / 标题导入，先看速读卡再决定读不读 |
| ✍️ | **记录** | 里面分三块：**灵感速记**、**私密日记**、**读后感** |

<details>
<summary><b>为什么「记」是一块而不是三块？为什么第四颗图标叫「记录」不叫「日记」？</b></summary>

<br>

**「记」为什么是一块**：这三个模块共用同一份存储、同一个页脚、同一条「只在本机」
的边界；写读后感就是从「读完」那一行进来的同一个页面，不是另一件工具。在顶上再拆
三个 tab，只会让人以为得先找到一个入口才能下笔。

**第四颗图标叫「记录」**：它里面装的三块，其中一块就叫「日记」。主视图也叫「日记」
的话，同一屏上有两个「日记」—— 点进去看到三块并列、第二块又写着「日记」，
分不清是「进去」还是「就在这儿」。

</details>

> **RSS / feed 是什么**
> 一个网站提供的「更新列表」地址。订阅它就是让阅读器替你盯着那个站，有新文章自动
> 收进来。下面提到的 newsletter、播客、博客，本质都是这个。

---

## 装之前，先确认四件事

| 需要 | 说明 |
| --- | --- |
| **DeepSeek Harness 桌面端** | 已在 **0.4.0-alpha.1** 上跑通全量测试（0.92.0 发布时的基线是 0.2.2-rc.1，之后跟到 0.2.3-alpha.4 → 0.3.0-rc.1 → 0.4.0-alpha.1）。更低版本没实测过，遇到怪问题先升级宿主 |
| **macOS** | 开发与测试都在 macOS。Windows / Linux **未实测**，已知差异见下 |
| **Node.js 24 或更高** | **只有从源码安装时才需要** —— 仓库不含构建产物，得自己构建一次。宿主 0.2.3-alpha.4 起跟着升到 node24，`package.json` 的 `engines` 写的是 `^24.22.3` |
| **一个可用的模型** | 翻译、解读、「问 AI」都用 Harness 里**当前选中**的模型，插件不代付、不代理 |

<details>
<summary><b>非 macOS 上有哪些不一样？</b></summary>

<br>

三处已知差异：

- **扫描版 PDF 的本机 OCR 用不了** —— 用的是 macOS Vision；
- **系统钥匙串取不到时**，私密日记的密钥会退回 `0600` 文件而不是钥匙串
  （代码里有兜底，会告诉你）；
- **「打开文件夹」按钮**走 `explorer` / `xdg-open`（代码里有分支，未实测）。

另外，**本机语音识别还要 `ffmpeg`**：插件不自带，macOS 自带的 `afconvert` 只认部分格式。
没有它就只能用云端识别（会上传音频，界面明说）。
播客托管在墙外时，去「设置 → 字幕与识别 → 取音频走的代理」填本机代理（如
`http://127.0.0.1:10806`）—— 插件**不会自动用系统代理**，留空就是不经过代理。
识别前会先把这一集音频取到本地（多连接、可断点续），再解码识别；一整集三小时的播客
通常要几分钟，界面会显示已取多少和大概还要多久。

</details>

不知道有没有 Node：终端执行 `node -v`，显示 `v24.x` 以上就行。

---

## 安装

### 从 npm 装（推荐，不需要 Node）

1. 侧栏点 **「插件」**（不在设置里）→ **「添加插件」**；
2. 「包名或地址」填 `dsh-npie-reader`；
3. 点 **安装**，再点 **启用**；
4. **完全退出 App（`Cmd+Q`）再打开**，回到面板按 `Cmd+Shift+R` 强刷。

侧栏出现 **「澄境 | Limina」** 即为装好。

> 之前用本地目录装过这个插件的，先「卸载」再装这一版。

### 从源码装（想改代码时用）

```bash
git clone https://github.com/BannyLon/dsh-npie-reader.git
cd dsh-npie-reader
npm install     # 只装 4 个构建/开发依赖
npm run build   # 生成 lib/ 与 vendor/editor/
```

没有 git 就打开仓库页 → **Code** → **Download ZIP** → 解压，在解压出的目录里跑那两条
`npm` 命令。然后在 **「插件」→「添加插件」** 里填**那个目录的绝对路径**，
点「立即启用」，同样重启 + 强刷。

<details>
<summary><b>构建不能省 / 为什么不能用命令行装 / 装坏了怎么查</b></summary>

<br>

**`npm run build` 不能省。** 跳过会报找不到 `lib/index.js`，或启动即 `failed to import`。

**别用 `dsh plugin --profile desktop add …`。** 桌面端 profile 由 Electron App 独占管理，
这条命令一律被拒：

```
error: profile "desktop" is managed exclusively by the Electron application
```

装插件只能走 GUI 面板。

`link:` 前缀可省；面板把本地绝对路径判为「本机软链」，不联网、不查注册表。
完整排查清单（对账机制、`failed to import` 逐条）见
[安装与启动细节](docs/development.md#安装与启动细节)。

</details>

---

## 第一次打开：四个视图各自的第一步

进入插件后，**左侧栏最顶部**有一组四个图标，从左到右是 **订阅 / 书 / 论文 / 记录**；
同一行往右依次是频道名、添加（`+`）、搜索、刷新，**最右端是设置齿轮**。

![订阅视图：左栏是订阅源与文章列表，右侧没打开文章时给上手提示](docs/images/feeds-empty.png)

| 你想做的事 | 点哪里 | 第一件事 |
| --- | --- | --- |
| 订几个作者 | **订阅** | 点 `+` → **「粘贴订阅地址」**；想从内置目录挑就选 **「浏览推荐源」** |
| 读一本电子书 | **书** → 书架 | 先点 **设置（齿轮）→ 电子书书架**，加一个本机目录作为书源 |
| 读一篇论文 | **论文** | 粘 arXiv 编号（如 `2401.00001`）、alphaXiv 链接或 DOI，也可以直接上传 PDF |
| 记一条想法 | **记录** | 打开就是灵感速记，写完点 **「记下来」**（或按 `⌘↵`） |

<details>
<summary><b>快捷键：⌘K 跨源检索 / 订阅视图的单键 / L 唤起灵感</b></summary>

<br>

**设置齿轮**在「订阅」「书」「论文」这三个视图的工具栏右端都有。记录视图没有单独一页
设置 —— 它自己的工具条里就摆着搜索 / 文件夹 / 导出 / 清理。设置页分七类：
阅读体验 / 电子书书架 / 字幕与识别 / 朗读 / 订阅管理 / 快捷提示词 / 关于。

**记得内容、记不清出处时按 `⌘K`**（Windows / Linux 是 `Ctrl+K`）：一块浮层面板
**一次搜四处** —— 订阅文章、书、论文、记录。结果按来源分组、**每源最多 5 条**，
`↑↓` 跨组走，回车直接跳回那一处；命中的文章与书还会标出「**写过 N 条**」——
你在它下面记过多少条灵感与读后感。左侧那颗放大镜仍然是**在当前列表里筛**，
两者不互相顶替。

**订阅视图还有几个单键**（焦点不在输入框时）：`j` / `k` 上下翻，`/` 聚焦搜索，
`f` 或 `[` 切专注模式，`Esc` 退出。这组键只在订阅视图生效 —— 同一组键在别处表示
别的动作，让它们同时响应两套语义，只会让人看到看不见的地方被选中。

**`L` 唤起灵感速记浮层**：订阅、书、论文里都能用（记录视图不响应，那儿本来就有输入框；
有选区时会把这句正文带进来接着写）。

</details>

---

## 读 · 订阅

把你信得过的作者集中到一处。**粘链接就行，不用自己翻页面找 feed。**

![探索订阅：内置目录按 Newsletter / 独立博客 / 播客 / AI 动态分类，每行标明更新时间与文章数](docs/images/feeds-explore.png)

- **三种格式都吃**：RSS 2.0 / Atom / RSS 1.0（RDF）。粘 **Apple Podcasts**、**小宇宙**、
  **YouTube** 的节目或频道链接，会自动反查出订阅源。
- **内置目录带体检**：点「+」→「浏览推荐源」，里面有 **Newsletter 18 家 + 独立博客 404 家**
  （后者来自 [chinese-independent-blogs](https://github.com/timqian/chinese-independent-blogs)），
  每行标「最新一篇 N 天前 / 已 N 天未更新 / 上次体检没抓到」，页脚写体检汇总。
- **分组与历史**：自己的源按分组排在最前，目录里没订阅的接在后面；某个源可以
  **「补全历史文章」**，把更早的条目往回追进来。
- **正文语言四档**：原文 / 译文 / 对照 / 改写，在下拉里选（「对照」要等译文生成后才出现）。
- **播客能听，也能读**：单集边听边跟字幕，字幕本身还有「原文 / 双语 / 中文」一键轮转；
  字幕翻译**先走 Google 免费端点，不通自动落到模型**，并告诉你这次用的是哪个。
- **没有字幕也不绝望**：中文播客实测普遍不带字幕，可在**本机**把音频转成字幕
  （音频不出本机、不需要任何 key；首次要下一两百 MB 模型，另外需要 `ffmpeg`）。
- 读的时候随时**带着这篇问 AI**，或让它生成导读；点导读里的时间戳能跳回原话。

<details>
<summary><b>平台链接能订到什么程度？</b></summary>

<br>

三家的确定性不一样：

| 平台 | 能拿到 | 限制 |
| --- | --- | --- |
| **Apple Podcasts** | 目录 API 直接回 `feedUrl` | 最稳，只要 collectionId 就够 |
| **小宇宙** | 读页面标题 → 去 Apple 中国区目录反查 | 没有公开 RSS；**改过名的节目、Apple 目录里没有的中文播客会失败**（会明说没找到，不假装订阅成功） |
| **YouTube** | 频道级 feed | **单集里没有音频文件** —— 识别 / 翻字幕 / 导读对它都不成立，订阅时就说明 |

任意网页只在它自己声明了 `<link rel="alternate" type="application/rss+xml">` 时才能订。

</details>

细节见[订阅与信息源](docs/features.md#订阅与信息源)、[播客、字幕与语音](docs/features.md#播客字幕与语音)。

## 读 · 书

本地目录、你自己的网盘里的书，配好书源就能读。

![书架：左侧书架带封面与书源标签，右侧是上手引导](docs/images/books.png)

点任意一本进阅读页 —— 左边书架、中间正文、右边伴读：

![书阅读页：左侧书架带封面，中间是重排正文，顶部工具栏可切伴读、译文、划线、目录与配色，右侧是 AI 伴读](docs/images/book-reading.png)

- **PDF 按原版式**：内置 pdf.js 6.4.299，页面原样渲染 —— 页内链接能点（外链开浏览器、
  内部目的地跳到对应页），划词翻译落在书页底部的独立浮层。版面固定，**字号改不了**，
  只能调配色（原色 / 护眼 / 薄荷 / 夜间四档）与亮度。
- **重排格式**：EPUB / MOBI / AZW3 / AZW / TXT 走重排 —— 字号、行高、版心可调，
  **六种纸色**（白色 / 纸张 / 护眼 / 雾蓝 / 深色 / 纯黑），书自带目录可用，
  支持全书搜索与划线笔记。
- **读得下去**：抽正文 → 切章 → **逐章中文解读**；整本可导出成 agent 按需加载的
  skill 包，让模型一次只读一章。
- **听得下去**：朗读用本机或你自配的云端语音（小米 MiMo / 硅基流动 / 本地 NeuTTS），可定时关闭，可导出 MP3；听的时候正在念的**那一句**会以浅色荧光笔痕标出并自动滚进视野（逐句跟随：本机把每一句交给语音引擎、句子边界由引擎回调决定，云端按音频时间并给标点停顿加权；不做字级跟读）。
- **读完就写**：在阅读器顶部点 **「标记读完」**，回到 **书 → 阅读** 并切到 **「读完」**
  这一筛，那一行会出现 **「写读后感」**，点进去直接落到日记的读后感模块，
  并带着这本书的划线侧栏。

书源在 **设置（齿轮）→ 电子书书架** 里配：加一个本机目录、授权一个网盘、生成书单，
三步走完书架就有书了。

![设置 → 电子书书架：本地目录、网盘授权、生成书单三步](docs/images/book-settings.png)

<details>
<summary><b>重排为什么不能还原原书图片？朗读导出的上限是多少？网盘怎么取书？</b></summary>

<br>

**重排不还原原书图片与版式**，要原版式请先转 PDF。PDF 版面固定，所以字号改不了。

**朗读按节导出**，单节上限 36 KB ≈ 12000 汉字（硅基流动按字节计费约 1.8 元 / 50 分钟语音；
小米 MiMo 目前限时免费、按原速导出）。整本导出会被
拒绝并说明原因 —— 19 万汉字的书要 28.5 元、633 次请求、串行 10–30 分钟，一个
「导出全书」按钮等于替用户花钱还关不掉。

**网盘目前只有百度**（需要先注册一个开放平台应用，属可选步骤）。按 1 MiB 对齐块取数，
只取 pdf.js 真正要的那几段，不是整本下载；取到的块落盘缓存（上限 1 GiB）。

**译文可以带走**（0.95.0）：读法菜单底部「导出整本成品」把当前这本书导出成离线 HTML
（逐段双栏对照、单文件、无脚本无远程资源、含打印样式，可直接存 PDF）、Markdown 或
EPUB3；未译段落保留原文并标「未译」，不伪造也不留空。导出由宿主现组装、下载到你选的
位置，不写插件数据目录，也没有新增任何运行时依赖。

</details>

细节见[电子书](docs/features.md#电子书)。

## 读 · 论文

论文和书的差别是**结构可预期**：先看标题、作者、venue、摘要，再决定读不读。

![论文库：每行是一张速读卡，标着 arXiv 编号与阅读进度](docs/images/papers.png)

点开一篇就是原版式 PDF，右侧挂着伴读：

![论文阅读页：左侧是论文库，中间按原版式渲染 PDF，右侧是 AI 伴读](docs/images/paper-reading.png)

- **几种导入方式**：arXiv 编号 / DOI / 标题，或直接上传本地 PDF；**alphaXiv 页面
  链接**也认（0.90.0）—— 只在 alphaXiv 上发、没有 arXiv 编号的论文靠它才导得进来。
  开放获取的会自动补下全文，付费墙内的给你 DOI 落地页并提示手动上传。
- **搜索只给对得上的**：整段按标题短语查，再退回逐词 AND；只沾了其中一两个词的
  论文会被筛掉，不再拿一屏无关结果充数。
- **速读卡**：标题 / 作者 / venue / 摘要 / 标签 / 进度，先做决定再打开正文。
- **页级翻译**：翻译本页或翻译全本，公式、图、表格、版面保留，译文按页落盘缓存，
  重新打开插件也不用重译。
- **写论文用得上的两件**：复制 BibTeX 引用；补全元数据（只填空着的字段，已有的
  标题摘要绝不覆盖）。
- **落盘之后就是一本普通 PDF**：目录、找词、划词、划线、逐章解读、读后感全部原样
  复用书架那条链路，一行阅读器代码都没改。

<details>
<summary><b>元数据从哪来？读完的论文为什么点不动？</b></summary>

<br>

**元数据四级兜底**：arXiv Atom → alphaXiv 论文页 → Crossref → OpenAlex；
全文地址取 OpenAlex 的 `best_oa_location.pdf_url`。

**读完的论文整行点不动、灰掉**，唯一入口是右侧那颗「重新阅读」—— 点了才放回「在读」，
而且**不清零进度**，打开就停在上次那一页。两处例外是为了不留「点了没有任何事」的死行：
回收站里的条目恒可点（要选中才能恢复），读完但**没有本地全文**的也可点
（它没有正文可开、也就没有「重新阅读」，锁死连摘要都看不到）。

</details>

细节见[论文](docs/features.md#论文)。

## 记 · 灵感 / 日记 / 读后感

三块，一个页面，都只在本机。

![记视图：顶部三个 tab 依次是灵感速记、私密日记、读后感，左侧是标签云与时间线](docs/images/notes.png)

**灵感速记** —— 打开即写；在订阅、书、论文里按 `L` 随时唤起浮层。标签云 + 时间轴，
也能把一条灵感挂到某本书上，形成「书 → 想法」的流转。

![灵感速记：卡片按时间铺开，左侧是标签云与时间线](docs/images/notes-ideas.png)

**私密日记** —— 一天一篇，AES-256-GCM 独立加密（文件在磁盘上是 `.md.enc`），密钥在
系统钥匙串；钥匙串不可用时退回 `0600` 文件并**如实告诉你**。带情绪与日历，
日历只统计私密条目。

![私密日记：左边日历只统计私密条目，右边是当天的日记与心情](docs/images/notes-diary.png)

**读后感** —— **只对标记为「读完」的书开放**，结构化模板，旁边挂这本书的划线。
也可以从记录视图直接进来，手动选书。

![读后感：左侧只列已读完的书，中间写读后感，右侧挂着这本书的划线](docs/images/notes-review.png)

<details>
<summary><b>读后感提纲怎么生成？三块为什么互不串档？周报呢？</b></summary>

<br>

**生成提纲**：写之前点一次，拿这本书的逐章解读摘要、你的划线和你已经写下的草稿，
换回一份**只属于这本书**的提纲 —— 再点一次就是**换一份**（不是又贴一份上来）；
正文里已经有你写的字时，它不会擅自替换或追加，而是先把提纲摆出来问你
「换成这份，还是接在末尾」。模型没给出可用提纲（`parseOutline` 要求至少两个小标题）
就回 **502**，不把半成品塞进正文。

**互不串档**：三块共用一套存储与页脚，但切模块会连错误提示一起清掉，上一块的报错
不会跟过来。顶部只留**搜索 · 文件夹 · 导出**三颗：私密日记没有导出（它有自己的
「导出私密明文」，解锁后才出现、要点两次），「清理没在用的图」挪到日期栏、
与「删这一天」同一行。

**周报**接口已就绪（`GET /weekly?week=&weeks=`，ISO 周、一次汇总最近 8 周），
界面还在设计：记录是三个独立模块，周报该按模块各出一份还是合成一份没定，
等形态定了再挂出来。

</details>

细节见[日记与灵感](docs/features.md#日记与灵感)。

---

## 给 agent 用

25 个工具，按前缀分四组。在 Harness 对话里说「把我订阅的 newsletter 这三天讲了什么
汇总一下」，走的就是这些。总数写死在 `test/tools.test.mjs` 里当契约快照 ——
加一个工具就必须显式改那一行。

| 组 | 数量 | 工具 |
| --- | :---: | --- |
| `rss_*` | 9 | `list_channels` · `digest` · `list_articles` · `search_articles` · `read_article` · `generate_version` · `add_subscription` · `remove_subscription` · `refresh` |
| `book_*` | 6 | `list` · `outline` · `chapter` · `search` · `annotations` · `export_skill` |
| `diary_*` | 5 | `today` · `append` · `search` · `update` · `delete` |
| `paper_*` | 5 | `list` · `abstract` · `search` · `related` · `import` |

<details>
<summary><b>四条护栏：模型能碰什么，不能碰什么</b></summary>

<br>

- **私密日记对模型不可见** —— `scope` 固定 `public`，读不到也改不到。
- **改与删必须先 `diary_today` 拿到编号** —— 模型不能自己数，`diary_update` /
  `diary_delete` 的 `scope` 也不开放给模型。
- **没有 `paper_delete`** —— 删论文连 PDF 一起删，这条路留给你自己点。
- **`book_annotations` 只读** —— 它读的是你亲手划的线和写的笔记，输出里会明确标成
  "the user personally highlighted"，并禁止模型说成书里的原话。

</details>

语义、时间窗、检索闸门与内置目录取舍见 [Agent 能力](docs/agent-tools.md)。

## 你的数据在哪

全部在 `~/.dsh/storages/dsh-npie-reader/` 一个目录里。

| 内容 | 位置 |
| --- | --- |
| 设置、订阅、书单索引、阅读进度 | 目录根的 `data.json` 与 `lists.json` |
| 灵感 / 读后感（明文） | `diary/daily/<日期>.md`（`0600`） |
| 私密日记（加密） | `diary/private/<日期>.md.enc`（`0600`） |
| 日历解锁的口令校验 | `diary/gate.json` |
| 论文库与 PDF、电子书解析缓存 | `papers/`、`papers.json`、`ebooks/` |
| 音频、页译文、整本译文、解读、技能包 | `asr/`、`page-translations/`、`ebook-translations/`、`digests/`、`skills/` |
| 网盘取数缓存 | `pan-cache/`（上限 1 GiB） |

<details>
<summary><b>备份 / 卸载 / API key 存在哪</b></summary>

<br>

- **备份**：拷走整个 `dsh-npie-reader` 目录。私密日记要能解开，还得有**同一台机器**
  钥匙串里的那把钥匙（换机器后旧条目只能看到密文）。
- **卸载**：先在插件面板停用、再删插件目录；**数据目录不会自动删**，要清干净得自己删。
- 你填过的云端语音 / 识别 API key 存在同目录的设置文件里（文件权限 `0600`，
  仅当前用户可读），**不在**系统钥匙串里。

</details>

## 常见问题

<details>
<summary><b>装完侧栏没有入口？</b></summary>

<br>

确认走完了重启那步（`Cmd+Q` 完全退出后重开）。还没有就查日志里有没有 `service started`：
源码装的跑一遍 `npm run build` 再重启；npm 装的先卸载同名旧版再装。

</details>

<details>
<summary><b>订阅加了却不显示文章？</b></summary>

<br>

有些站点的 feed 只给最近 10 篇摘要，正文要单独抓；还有的要求登录或反爬。
「补全历史」能往回追，但追不到站上没公开的内容。

</details>

<details>
<summary><b>电子书列表是空的？</b></summary>

<br>

还没配书源。设置 → 电子书书架 → 加一个本机目录。网盘（百度）需要先注册开放平台应用，
属于可选步骤。

</details>

<details>
<summary><b>翻译一直转圈？</b></summary>

<br>

翻译用的是 Harness 当前选中的模型：确认 Harness 里配了可用模型，且它能正常对话。
Google 字幕翻译不通会自动落到模型，不影响使用。

</details>

<details>
<summary><b>能读公众号吗？</b></summary>

<br>

不能 —— 公众号没有官方 RSS。可以自己搭一个转 RSS 服务，把它的 feed 地址订阅进来
（你自己填的地址不设限，`localhost:4000` 也连）。

</details>

<details>
<summary><b>日记会被模型看到吗？</b></summary>

<br>

私密日记不会（对模型完全不可见）；灵感与读后感是明文，模型能读到 ——
需要它帮你整理时，这正是前提。

</details>

---

## 开发

```bash
npm install
npm run build     # lib/ 与 vendor/editor/ 不入库，发布前现建
npm test          # 199 个测试文件
npm run verify    # 默认 10 项门禁
```

`npm run verify` 跑 **10 项默认门禁**（构建 / 单测 / 宿主契约 / 类名 / 对比度 / 菜单 /
Esc / 划线删除 / 持久化守卫 / 打包）。另有 **16 项重型门禁**：要真 Chrome 的布局与主题
检查、会临时改写源码的变异验证、要系统权限的本机 OCR。

<details>
<summary><b>全部命令与 CI 说明</b></summary>

<br>

| 命令 | 做什么 |
| --- | --- |
| `npm run verify` | 默认 10 项门禁 |
| `npm run verify:all` | 连重型门禁一起跑（需要本机浏览器） |
| `npm run verify:list` | 列出全部门禁与用途，不执行 |
| `npm run contract` | 只跑宿主契约（插槽 / 锚点 / inject / 版本口径） |
| `npm run verify:pack` | 只跑打包守卫（运行时按路径找的文件都在包里） |
| `npm run test:fixes` | 只跑修复回归子集（不依赖真浏览器） |

**CI** 在 Ubuntu + Node 24 上跑两条：**构建 + 发布包守卫**，以及**全量单测 + 持久化守卫**
（走 `verify-all --only test,store-guards`，带的 TAP 验收器能挡住「一个用例都没跑也 exit 0」）。
带 Headless Chrome 的重型门禁不在 CI 里跑，本地 `npm run verify:all` 全量跑。

完整命令、守卫脚本与内部契约见 [开发](docs/development.md)。

</details>

## 参与

- 用之前先看 [已知边界](#已知边界) 与 [边界与已知限制](docs/limits.md) ——
  大部分「怎么不支持 X」都写在那儿，以及为什么。
- 提 bug 请带上：版本号（设置 → 关于）、复现步骤、期望与实际。
  **不要**贴真实日记内容、订阅地址或任何 API key。
- 安全问题**不要开公开 issue**，走 [SECURITY.md](SECURITY.md) 里的私密通道。
- 改动前跑一遍 `npm run verify`，提交说明写清「为什么」而不只是「改了什么」。

## 已知边界

- **不抓公众号** —— 只能读你自己搭的转 RSS 服务。
- **Win / Linux 未实测** —— 本机 OCR 只在 macOS 可用；钥匙串取不到时私密日记退回
  `0600` 文件；本机语音识别还要 `ffmpeg`。
- **重排不还原图片与原版式**（EPUB / MOBI / AZW3），要原版式请先转 PDF。
- **PDF 不能改字号**（版面固定），只能调配色与亮度。
- **论文没有朗读** —— 朗读只在播客与重排电子书上。
- **YouTube 频道只有视频页链接**，没有单集音频，识别 / 翻字幕 / 导读对它不成立。
- **云端语音识别会上传音频**，界面上明说；本机识别则不出本机。
- **翻译与解读只用 Harness 当前选中的模型**，插件不代付、不代理。
- **周报接口就绪但界面未挂出**，形态还没定。

做不到的、故意不做的、已知没解决的，全部列在 [边界与已知限制](docs/limits.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [功能详解](docs/features.md) | 51 条功能说明，以及每一项「为什么这么做」 |
| [Agent 能力](docs/agent-tools.md) | 工具语义、时间窗、检索闸门、内置目录取舍 |
| [设计笔记](docs/design-notes.md) | 已修正的缺陷：现象 / 根因 / 修法 / 守卫用例 |
| [开发](docs/development.md) | 构建、测试、守卫脚本、契约、数据位置、安装细节 |
| [边界与限制](docs/limits.md) | 做不到的、故意不做的、已知没解决的 |
| [CHANGELOG](CHANGELOG.md) | 逐版本变更 |

## 安全

插件**不内置任何凭证**、没有作者的服务器；私密日记独立加密且对模型不可见；
本地路由自带回环校验（挡 DNS rebinding），外抓第三方地址有私网守卫；
正文一律过白名单净化（白名单标签 + 剥脚本/事件处理器 + URL 协议校验）。

安全设计与**明确的残余风险**（DNS 与连接之间的 TOCTOU 窗口、已解锁状态下本机其他
进程可读明文等）见 [SECURITY.md](SECURITY.md)。发现漏洞请走 GitHub 的
**Security → Report a vulnerability**，不要开公开 issue。

## 许可

MIT（`Copyright (c) 2026 Banny`）。第三方组件的许可与版权行见
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)：pdf.js 6.4.299（Apache-2.0）、
Milkdown 7.22.3（MIT）、agentero motif（MIT）、chinese-independent-blogs（MIT）、
shuting（MIT）。

<div align="center">

---

<sub>**澄境 · Limina** —— 阅人际，留寸心。</sub>

</div>
