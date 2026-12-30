/**
 * 「保存设置」提交什么。
 *
 * 这个模块之所以单独存在（而不是写在 `SettingsPage.jsx` 里），是为了能被**真跑**着测：
 * 组件是 JSX，node 的测试进程 import 不了它，于是那条判据只能退化成「源码里有没有
 * 出现某个字符串」—— 而字符串断言答不了「这份 patch 到底会不会把别人刚写的数据盖掉」。
 * 这正是 2026-10-23 那个缺陷（加本地目录 → 点保存 → 目录消失）的形状。
 *
 * ★ 缺陷本体：宿主的 `saveSettings` 是
 *     `Object.assign(store.data.settings, validateSettings(patch))`
 *   —— **整份 patch 覆盖**，而 `validateSettings` 认可 `bookSources` / `libraryListIds`。
 *   设置弹窗里那份 `settings` 是**打开弹窗那一刻的快照**；书源与「载入哪几份」却是在
 *   弹窗开着的时候由 BookSources 通过 `POST /sources`、`POST /lists/load` **即时写盘**的。
 *   把快照整份提交回去 = 用旧值覆盖刚写进去的新值，而界面上只会看到「保存成功」。
 *
 * ★ 为什么是「排除」而不是「白名单」：设置项会持续增加（阅读外观、模型、书架开关…）。
 *   白名单会在每次新增设置项时**静默丢掉**那一项，症状是「改了没保存住」，而且除了
 *   注释之外没有任何地方看得出原因。排除法只要求「新增一个**即时写入**的字段时记得
 *   加进来」—— 那种字段本来就该和它自己的写入路由一起改，是本模块的正当职责。
 */

/**
 * 由**别的写入者**负责落盘的设置项。
 *
 * - `bookSources`：书源。写者是 `POST /sources`（BookSources 的增删、改名、扫描）
 * - `libraryListIds`：载入哪几份插件生成的书单。写者是 `POST /lists/load`（第三步的勾选）
 * - `speechApiKey`：朗读用的 API Key。写者是 `POST /speech/config`。
 *   ★ 它进这张表还有第二个理由：`getSettings()` 根本不把它交给渲染进程
 *     （见 `service.js`），所以设置弹窗那份快照里它永远是 `''` —— 一旦被提交回去，
 *     就等于**每次点保存都清空一次 Key**，而界面会显示「设置已保存」。
 * - `ebookReadMode`：电子书的读法（原文 / 对照 / 译文，0.65.0）。写者是**阅读器**
 *   工具条那颗按钮（`saveSettings({ ebookReadMode })`），不是设置页 ——
 *   这一屏从来没有渲染过它。留在 patch 里就等于「用打开设置时那份旧快照
 *   把用户刚在读的书里选的读法盖回去」，而界面只会说「设置已保存」。
 *   ★ 与 `bookSources` 是同一条判据：**谁在写，就由谁独占**。
 * - `asrApiKey`：云端识别的 Key（0.84.0）。写者是 `saveAsrConfig`。
 *   ★ 与 `speechApiKey` 完全同一条理由：`getSettings()` 不把它交给渲染进程，
 *     所以设置页那份快照里它是空的 —— 提交回去就是「每点一次保存清空一次 Key」。
 * - `asrModelId`：本机识别用哪个模型（0.93.0）。写者是**字幕面板**那个下拉。
 *   ★ 设置页从没渲染过它（模型选择只出现在「这期没有字幕」那一块），所以它进
 *     快照只是顺带；但如果用户开着设置弹窗、面板那边又换了模型（两个入口在不同
 *     窗口时真会发生），点「保存」就会用旧快照把他的选择盖回去 —— 界面只说
 *     「设置已保存」。与 `ebookReadMode` 同一条判据：**谁在写，就由谁独占**。
 */
export const LIVE_WRITTEN_SETTINGS = Object.freeze(['bookSources', 'libraryListIds', 'speechApiKey', 'mimoApiKey', 'mimoStylePrompt', 'ebookReadMode', 'asrApiKey', 'asrModelId']);

/**
 * 交给宿主 `saveSettings` 的 patch：整份 settings 去掉别人在写的字段。
 *
 * @param settings - 设置弹窗里那份（可能是旧）快照。
 * @returns 只含本页拥有字段的新对象 —— 不修改入参。
 */
export function pageOwnedPatch(settings) {
  if (settings === null || typeof settings !== 'object') return {};
  return Object.fromEntries(
    Object.entries(settings).filter(([key]) => !LIVE_WRITTEN_SETTINGS.includes(key)),
  );
}
