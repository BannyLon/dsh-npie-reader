/**
 * 工作区 chip（hero 态那颗）的处理函数 —— 宿主 `WorkspaceSelectedHandler` 的插件侧实现。
 *
 * 为什么单独成模块：它是一个**纯函数工厂**（进去 ctx，出来回调），所以能被真跑着测，
 * 而不是只能靠「源码里出现过某个词」的字符串断言。宿主契约要求返回 `Promise<void>`，
 * 且语义是「解析该工作区的空白会话 → 就地替换 → 用同一个 id 调 adopt」。
 *
 * ★ 为什么用宿主自己的 `uiWorkspace.openWorkspace`，不自己查列表再切 Session：
 *   那是宿主给 `conversation.content` 用的同一个处理函数 —— 宿主主对话
 *   （`dsh-client-ui-conversation` 的 `main` 分支）与子智能体侧栏
 *   （`dsh-client-ui-subagent` 的 `chatInjected`）传的都是它：
 *
 *     openWorkspace:(workspaceId,adopt)=>ctx.uiWorkspace.openWorkspace(workspaceId,adopt)
 *
 *   它负责「失败时 notify、导航期间放弃、adopt 时机」这三件容易被写漏的事，
 *   而漏掉其中任何一条，在真机上都只表现为「点了没反应」。
 *
 * ★ 拿不到服务时**返回一个明确拒绝的 Promise**，不返回 `undefined`：
 *   宿主调用点是 `props.onWorkspaceSelected(workspaceId, moveDraft).catch(…)` ——
 *   返回 undefined 会在 `.catch` 处再炸一次，症状与「压根没传」一模一样，
 *   排查时看不出区别。拒绝则带一句人话。
 */

/**
 * 造一个 `WorkspaceSelectedHandler`。
 *
 * @param ctx - 注册项所在的 Cordis 上下文（`inject` 工厂里闭包进来的那个）。
 * @returns `(workspaceId, adopt) => Promise<void>`。
 */
export function createWorkspaceHandler(ctx) {
  return async function onWorkspaceSelected(workspaceId, adopt) {
    // `ctx.get` 在宿主里是「取不到返回 undefined、不抛」（cordis ReflectService.get
    // 的 `if (!impl) return;`）—— 这里正是靠这个语义做可选依赖，而不是靠 try/catch。
    const uiWorkspace = ctx?.get?.('uiWorkspace');
    if (!uiWorkspace || typeof uiWorkspace.openWorkspace !== 'function') {
      throw new Error('当前 Harness 版本没有 uiWorkspace 服务，无法在这里切换工作区');
    }
    await uiWorkspace.openWorkspace(workspaceId, adopt);
  };
}
