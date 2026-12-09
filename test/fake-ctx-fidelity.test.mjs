/**
 * 测试里的宿主模拟（`test/helpers/fake-ctx.mjs`）必须与**真机 Cordis 语义一致**，
 * 否则「测试绿了、真机炸了」这种事故只能靠人肉发现。
 *
 * ★ 本文件的三条判据都来自 alpha.4 的真机实测（不是照抄文档）：
 *
 *   1. **`emit` 会跑完全部监听器**，同步错误最后聚合成一个 `AggregateError`
 *      —— 实测：`emit order: a-ok,b-throw,c-ok`，抛错者后面的监听器照样跑。
 *      在 mock 里保留旧的「抛了就停」语义，等于把 alpha.4 之前的行为当成验收标准。
 *   2. **监听器返回的 promise 被拒绝时，`emit` 本身不抛**，只记进该监听器的 logger
 *      —— 实测：`async listener rejection made emit throw? false`。
 *   3. **`ctx.reflect.get(name, strict=true)` 取不到时返回 `undefined`，不抛**
 *      —— 实测：`reflectLenient: true`（`cordis/lib/index.js:1195` 的 `if (!impl) return;`）。
 *      旧 mock 抛 `unknown service: …`，症状是「服务没起来」在测试里变成异常，
 *      离原因很远。
 *   4. **同一个服务名 `provide` 两次要抛错**（真机：`service "x" has been registered
 *      at <…>`），否则两个插件抢一个服务名这种事故会被静默覆盖。
 *
 * ★ 为什么这些判据放在「mock 的自测」里而不是业务用例里：
 *   业务用例通过 `createFakeContext` 间接使用这些语义。语义错了，业务用例仍然全绿
 *   —— 所以必须有一条用例**直接对着 mock 断言**，否则改错 mock 也没人发现。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Context } from '../test/helpers/cordis-reference.mjs';
import { createFakeContext } from './helpers/fake-ctx.mjs';

/** 真机 Cordis 的合成语义，作为对照基准。 */
function realEmitBehavior() {
  const app = new Context();
  const order = [];
  app.on('probe', () => { order.push('a-ok'); });
  app.on('probe', () => { order.push('b-throw'); throw new Error('boom-b'); });
  app.on('probe', () => { order.push('c-ok'); });
  let caught;
  try { app.emit('probe', {}); } catch (error) { caught = error; }
  return {
    order,
    isAggregate: caught instanceof AggregateError,
    messages: (caught?.errors ?? []).map((error) => error.message),
  };
}

describe('测试宿主模拟：与真机 Cordis 语义一致', () => {
  it('emit：一个监听器抛错后，后面的监听器仍然执行', () => {
    const fake = createFakeContext();
    const order = [];
    fake.ctx.on('probe', () => { order.push('a-ok'); });
    fake.ctx.on('probe', () => { order.push('b-throw'); throw new Error('boom-b'); });
    fake.ctx.on('probe', () => { order.push('c-ok'); });
    assert.throws(() => fake.ctx.emit('probe', {}), AggregateError);
    assert.deepEqual(order, ['a-ok', 'b-throw', 'c-ok'],
      'alpha.4 起 emit 会跑完全部监听器；mock 若在第一个抛错处停下，就把旧行为当成了标准');
  });

  it('emit：同步错误聚合成一个 AggregateError，message 带事件名，errors 只装抛出的值', () => {
    const fake = createFakeContext();
    fake.ctx.on('probe', () => { throw new Error('boom-1'); });
    fake.ctx.on('probe', () => { throw new Error('boom-2'); });
    let caught;
    try { fake.ctx.emit('probe', {}); } catch (error) { caught = error; }
    assert.ok(caught instanceof AggregateError, '应当抛 AggregateError');
    assert.match(caught.message, /"probe"/, '消息里要能看出是哪个事件');
    assert.deepEqual(caught.errors.map((error) => error.message), ['boom-1', 'boom-2'],
      'errors 按监听器顺序保存抛出的值');
  });

  it('emit：监听器返回被拒绝的 promise 时，emit 本身不抛', async () => {
    const fake = createFakeContext();
    fake.ctx.on('probe', () => Promise.reject(new Error('async-boom')));
    assert.doesNotThrow(() => fake.ctx.emit('probe', {}),
      'alpha.4 把异步拒绝记进该监听器的 logger，而不是让它逃逸成 unhandledRejection');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const logged = fake.state.logs.filter(([level]) => level === 'error');
    assert.equal(logged.length, 1, `异步拒绝应当以 error 级记进日志，实际：${JSON.stringify(fake.state.logs)}`);
    assert.match(String(logged[0].at(-1)?.message ?? logged[0].at(-1)), /async-boom/);
  });

  it('emit：没有任何监听器抛错时不抛', () => {
    const fake = createFakeContext();
    fake.ctx.on('probe', () => {});
    assert.doesNotThrow(() => fake.ctx.emit('probe', {}));
  });

  it('reflect.get：取不到时返回 undefined，不抛（真机语义）', () => {
    const fake = createFakeContext();
    assert.equal(fake.ctx.reflect.get('nope'), undefined,
      '真机 cordis/lib/index.js:1195 取不到返回 undefined；mock 抛 unknown service 会把「服务没起来」伪装成异常');
  });

  it('reflect.provide：同一个服务名注册两次要抛错', () => {
    const fake = createFakeContext();
    fake.ctx.reflect.provide('dup', { a: 1 });
    assert.throws(() => fake.ctx.reflect.provide('dup', { a: 2 }),
      /service "dup" has been registered/,
      '真机 provide 在槽已被占用时抛错；mock 静默覆盖会让「两个插件抢一个服务名」无声通过');
    // 覆盖发生时应保留第一个值：真机是直接抛，根本轮不到写入。
    assert.deepEqual(fake.ctx.reflect.get('dup'), { a: 1 }, '重复注册不能把先注册的那个顶掉');
  });

  it('与真机对照：同一条用例在真机上跑出同样的顺序与错误形状', { skip: realEmit().skipped }, () => {
    const real = realEmitBehavior();
    const fake = createFakeContext();
    const order = [];
    fake.ctx.on('probe', () => { order.push('a-ok'); });
    fake.ctx.on('probe', () => { order.push('b-throw'); throw new Error('boom-b'); });
    fake.ctx.on('probe', () => { order.push('c-ok'); });
    let caught;
    try { fake.ctx.emit('probe', {}); } catch (error) { caught = error; }
    assert.deepEqual(order, real.order, 'mock 与真机的执行顺序必须一致');
    assert.equal(caught instanceof AggregateError, real.isAggregate);
    assert.deepEqual((caught?.errors ?? []).map((error) => error.message), real.messages);
  });
});

/** 真机 Cordis 是否可加载（打包进插件的依赖里没有它，所以可能没有）。 */
function realEmit() {
  return { skipped: Context === undefined ? '未找到真机 cordis（test/helpers/cordis-reference.mjs 未解析到）' : false };
}
