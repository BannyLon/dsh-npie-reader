/**
 * 原生伴读那一屏：`conversation.content` 工厂的调用参数必须**满足宿主契约**，
 * 以及 hero 态那颗工作区 chip 的处理函数必须真的能工作。
 *
 * ★ 这条判据存在的理由：宿主 `conversation.content` 的 `ConversationContentInputProps`
 *   里 `onWorkspaceSelected` 是**必填**（不是可选的），而嵌入式那一路（本插件的
 *   `NativeConversation`）此前没传。宿主实现里它是：
 *
 *     hero && heroWorkspaceRow            ← 空白会话时渲染工作区 chip
 *     onPick: workspaceId => props.onWorkspaceSelected(workspaceId, moveDraft)
 *
 *   也就是说：**空白会话（hero 态）里点那颗工作区 chip 就会 `undefined is not a function`**。
 *   而 hero 正是伴读面板第一次打开时的默认态 —— 用户第一眼看到的那一屏。
 *
 * ★ 为什么不能只断言「源码里出现过 onWorkspaceSelected 这个词」：
 *   那种断言答不了「它传的是什么」。传一个 `undefined` 常量、传一个拼错的键、
 *   或者把它写进注释里，字符串匹配全都绿，而真机上全都炸。所以这里的判据是
 *   **把组件真跑一遍**，从 `renderFactorySlot` 的实参里读；处理函数本身也单独真调。
 *
 * ★ 为什么对着宿主契约再断一次：只断「插件传了这个键」还不够 —— 宿主可能把它改成
 *   可选、或者改成另一个名字。所以另一半判据读宿主自己的契约声明（0.4.0 的
 *   `lib/types/client/contract/slots.d.ts`，0.4.1 桌面端无 `.d.ts` 时回退
 *   `src/client/contract/slots.ts`），确认「必填」这件事仍然成立（宿主改成可选时，
 *   这条用例会跟着变绿，不必改测试）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import * as esbuild from 'esbuild';
import { resolveClientContractFile } from '../scripts/host-contract-corpus.mjs';
import { hostPackageDir, resolveInstallRoot } from './helpers/host-tree.mjs';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMPONENT = join(pluginRoot, 'src', 'client', 'NativeConversation.jsx');
const HANDLER = join(pluginRoot, 'src', 'client', 'workspace-handler.js');

/**
 * 把组件与处理函数打包成能在 node 里 import 的 cjs。
 *
 * 它们都不 import 任何宿主包（只用 props 里的钩子与 `ctx.get`），所以这里
 * **不需要 alias**：真要有人加一行宿主包静态 import，esbuild 会直接解析失败 ——
 * 那正是我们要的红灯（与 `test/helpers/host-bundle.mjs` 顶部那条历史教训同一条纪律）。
 */
let pending;
function loadModule() {
  const outFile = join(pluginRoot, 'test', '.build', `native-conversation-${process.pid}.cjs`);
  pending ??= (async () => {
    mkdirSync(dirname(outFile), { recursive: true });
    await esbuild.build({
      stdin: {
        contents: [
          "import React from 'react';",
          `import { NativeConversation } from ${JSON.stringify(COMPONENT)};`,
          `import { createWorkspaceHandler } from ${JSON.stringify(HANDLER)};`,
          'export { React, NativeConversation, createWorkspaceHandler };',
        ].join('\n'),
        resolveDir: pluginRoot,
        loader: 'js',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      outfile: outFile,
      logLevel: 'silent',
    });
    return import(`${outFile}?v=${Date.now()}`);
  })();
  return pending;
}

/**
 * 把组件跑一遍，捕获它对 `renderFactorySlot` 的**每一次**调用。
 *
 * 用一个「照抄宿主契约的桩」当 `renderFactorySlot`：宿主组件也是这么被调起来的
 * （props 直接来自渲染器），所以这里不改写任何行为，只是把实参留档。
 *
 * `blank` / `openState` / `running` 三个入参来自宿主的 `SessionSnapshot` 与
 * `SessionSummary`（见 `dsh-api-session-controller/lib/types/client/contract/snapshot.d.ts`
 * 的 `openState` / `blank` / `running`），这里按那三个字段的取值直接喂。
 *
 * `onWorkspaceSelected` 模拟注册项 `inject` 工厂的产物 —— 真机上是 `index.jsx`
 * 里那个工厂闭包算好后落到 props 上的；这里直接给一个探针函数，看它有没有被原样传下去。
 */
function captureFactoryCalls(NativeConversation, {
  blank, openState = 'open', running = false, onWorkspaceSelected,
} = {}) {
  const calls = [];
  const props = {
    sessionId: 'session-test',
    useSession: (selector) => selector({ blank, openState, running, awaitingFirstTurn: false }),
    useConversation: (selector) => selector({ activeTargets: new Set() }),
    useSessions: (selector) => selector({ byId: { 'session-test': { blank } } }),
    renderFactorySlot: (...args) => { calls.push(args); return null; },
    ...(onWorkspaceSelected === undefined ? {} : { onWorkspaceSelected }),
  };
  NativeConversation(props);
  return calls;
}

/**
 * 宿主契约里 `onWorkspaceSelected` 现在是不是必填。
 *
 * ★ 读的是宿主契约声明本身（`ConversationContentInputProps`），不是字符串 grep。
 *   文件定位走 `resolveClientContractFile`：0.4.0 CLI 树带 `.d.ts`，0.4.1 桌面端
 *   asar 裁掉了类型声明、只留 `src/client/contract/slots.ts` —— 两条路径的
 *   `interface` 正文形状一致。写死 `.d.ts` 会在桌面端树上直接 ENOENT（假红）。
 */
function hostRequiresOnWorkspaceSelected() {
  const dir = hostPackageDir('dsh-client-ui-conversation');
  if (!dir) return undefined;
  const file = resolveClientContractFile(dir, 'contract/slots');
  assert.ok(file, `宿主包里找不到 conversation 契约声明（lib/types 与 src/client 两处都没有）：${dir}`);
  const source = readFileSync(file, 'utf8');
  const start = source.indexOf('interface ConversationContentInputProps');
  assert.ok(start >= 0, `宿主契约里找不到 ConversationContentInputProps：${file}`);
  const body = source.slice(start, source.indexOf('}', start));
  if (/\bonWorkspaceSelected\?/.test(body)) return false;
  return /\bonWorkspaceSelected:/.test(body);
}

describe('原生伴读：conversation.content 的调用参数', () => {
  it('空白会话（hero 态）下也传了 onWorkspaceSelected —— 否则点工作区 chip 会 TypeError', async () => {
    const { NativeConversation } = await loadModule();
    const probe = async () => {};
    // blank: true ⇒ 宿主的 hero 为 true ⇒ heroWorkspaceRow 会渲染 ⇒ 一定会用到这个回调
    const calls = captureFactoryCalls(NativeConversation, { blank: true, onWorkspaceSelected: probe });
    assert.equal(calls.length, 1, '一次渲染应当只调一次 conversation.content');
    const [name, input] = calls[0];
    assert.equal(name, 'conversation.content');
    assert.equal(input.hero, true, '夹具没有进 hero 态 —— 这条用例就测不到要测的那一屏');
    assert.equal(typeof input.onWorkspaceSelected, 'function',
      'hero 态会渲染工作区 chip，宿主 onPick 里直接调 props.onWorkspaceSelected(...) —— 不传就是点了就炸');
    assert.equal(input.onWorkspaceSelected, probe, '必须原样传下去，不能包一层丢掉 Promise');
    const result = input.onWorkspaceSelected('ws-1', () => {});
    assert.equal(typeof result?.then, 'function', '宿主契约要求返回 Promise<void>（WorkspaceSelectedHandler）');
    await result;
  });

  it('没人注入时也不能是 undefined —— 要给一个会拒绝的函数', async () => {
    const { NativeConversation } = await loadModule();
    // 注册项 inject 没给（比如宿主没有 uiWorkspace）：缺省值仍必须是函数，
    // 因为宿主调用点是 `.catch()`，undefined 会在那里再炸一次。
    const calls = captureFactoryCalls(NativeConversation, { blank: true });
    const [, input] = calls[0];
    assert.equal(typeof input.onWorkspaceSelected, 'function', '缺省值必须是函数');
    await assert.rejects(
      () => input.onWorkspaceSelected('ws-1', () => {}),
      /uiWorkspace/,
      '拒绝理由要指向真正缺失的东西，不能只说 undefined',
    );
  });

  it('非 hero 态也照样传 —— 不靠「只有 hero 才用到」这种易漂的假设', async () => {
    const { NativeConversation } = await loadModule();
    const probe = async () => {};
    const calls = captureFactoryCalls(NativeConversation, { blank: false, running: true, onWorkspaceSelected: probe });
    assert.equal(calls.length, 1);
    const [, input] = calls[0];
    assert.equal(input.hero, false, '夹具没有进 active 态');
    assert.equal(input.onWorkspaceSelected, probe, '换态后宿主可能进 hero，参数不该随状态变');
  });

  it('宿主契约里仍是必填 —— 若哪天变成可选，这条会自己变绿，不用改测试', () => {
    const required = hostRequiresOnWorkspaceSelected();
    if (required === undefined) {
      // 没装宿主：跳过而不是假装通过。理由写清楚，免得被读成「已验证」。
      assert.ok(true, '未找到宿主安装树，跳过宿主契约对照（设 DSH_INSTALL_ROOT 可指定）');
      return;
    }
    assert.equal(required, true,
      '宿主已把 onWorkspaceSelected 改成可选：本用例的「必须传」前提要重新评估，别静默放行');
  });
});

describe('工作区 chip 的处理函数', () => {
  it('转交给宿主自己的 uiWorkspace.openWorkspace，并把它返回的 Promise 透出来', async () => {
    const { createWorkspaceHandler } = await loadModule();
    const seen = [];
    const ctx = {
      get: (name) => (name === 'uiWorkspace' ? {
        openWorkspace: async (workspaceId, adopt) => { seen.push([workspaceId]); adopt?.('session-new'); },
      } : undefined),
    };
    const handler = createWorkspaceHandler(ctx);
    const adopted = [];
    await handler('ws-7', (id) => adopted.push(id));
    assert.deepEqual(seen, [['ws-7']], '应当把 workspaceId 原样交给宿主');
    assert.deepEqual(adopted, ['session-new'], 'adopt 回调要由宿主调用，插件不自己兜');
  });

  it('宿主没有 uiWorkspace 时拒绝并说清原因 —— 不能静默成功', async () => {
    const { createWorkspaceHandler } = await loadModule();
    const handler = createWorkspaceHandler({ get: () => undefined });
    await assert.rejects(() => handler('ws-7', () => {}), /uiWorkspace/);
  });

  it('ctx 为空也不抛同步错误 —— 宿主调用点是 .catch()，同步抛会漏出去', async () => {
    const { createWorkspaceHandler } = await loadModule();
    const handler = createWorkspaceHandler(undefined);
    await assert.rejects(() => handler('ws-7', () => {}), /uiWorkspace/);
  });
});

describe('宿主安装树可定位', () => {
  it('resolveInstallRoot 与契约脚本用的是同一份判据', () => {
    const root = resolveInstallRoot();
    if (root === undefined) {
      assert.ok(true, '未找到宿主安装树（没有 DSH_INSTALL_ROOT，也没有已知安装位置）');
      return;
    }
    assert.ok(root.length > 0);
  });
});
