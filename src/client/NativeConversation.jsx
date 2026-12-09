/**
 * Harness's own conversation, composer, model picker and tool/approval UI.
 *
 * 这里的 `onWorkspaceSelected` 是插件侧的接线：真正的实现（以及为什么用宿主的
 * `uiWorkspace.openWorkspace`）在 `workspace-handler.js`，那里是纯函数、能被真跑着测。
 */
import { createWorkspaceHandler } from './workspace-handler.js';

/** Harness's own conversation, composer, model picker and tool/approval UI. */
function ChatView({renderSlot}) { return renderSlot('conversation.session',{view:'chat'}); }

/**
 * ★ `onWorkspaceSelected` 是 `conversation.content` 的**必填**输入
 *   （宿主 `dsh-client-ui-conversation/lib/types/client/contract/slots.d.ts` 的
 *   `ConversationContentInputProps`）。宿主在 hero 态（空白会话）渲染工作区 chip，
 *   其 `onPick` 里直接调 `props.onWorkspaceSelected(workspaceId, moveDraft)`：
 *
 *     hero && heroWorkspaceRow
 *     onPick: workspaceId => { …; props.onWorkspaceSelected(workspaceId, moveDraft)… }
 *
 *   不传 ⇒ 用户点那颗 chip 时 `undefined is not a function`，而 hero 正是伴读面板
 *   第一次打开时的默认态（也是用户第一眼看到的那一屏）。
 *
 * ★ 组件本身拿到的是**标准 props**，上面没有 `ctx`（宿主 `GlobalStandardProps`
 *   只有 useXxx 与 renderSlot 那一套）。所以 ctx 由注册项的 `inject` 工厂闭包进来，
 *   落在 `props.onWorkspaceSelected` 这个已经算好的字段上 —— 组件不读 ctx，
 *   测试也就不需要伪造一个 ctx 才能跑。
 *
 * @param props - 宿主的 standard props + 注册项 inject 给的字段。
 */
export function NativeConversation({sessionId,useSession,useConversation,useSessions,renderFactorySlot,onWorkspaceSelected}) {
  const session=useSession(s=>s);
  const conversation=useConversation(s=>s);
  const blank=useSessions(s=>s.byId[sessionId]?.blank);
  const active=conversation.activeTargets.size>0 || (!session.blank&&!session.awaitingFirstTurn) || session.running;
  const settling=!active && session.openState==='loading' && blank!==true;
  const hero=!active && (session.openState==='open'||blank===true);
  return renderFactorySlot('conversation.content',{
    variant:'embedded',
    phase:settling?'settling':hero?'hero':'active',
    hero,
    // 缺省时也要给一个**会拒绝**的函数而不是 undefined：宿主调用点是
    // `.catch()`，undefined 会在那里再炸一次，症状与「没传」无法区分。
    onWorkspaceSelected: typeof onWorkspaceSelected==='function'
      ? onWorkspaceSelected
      : createWorkspaceHandler(undefined),
  },{slots:{views:ChatView}});
}
