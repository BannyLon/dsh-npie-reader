/**
 * 模型调用的**有界并发**（0.97.0）。
 *
 * 为什么需要它：翻译一篇文章会切成 5–20 批、整本预翻是一节接一节、逐章解读是
 * 一章接一章，三者原先都是**串行**发请求。一次模型调用通常要几十秒，串行意味着
 * 一批失败或慢一点，后面全都在排队；而真实管道里模型侧本来就能同时吃下 2 个请求。
 * 并发 2 把墙钟时间大致减半，代价是同时在飞的请求数翻倍。
 *
 * 为什么是**有界**、默认只开 2 档：
 *   · 开无上限会把 40 批一口气全发出去 —— 触发 429、账单失控、且第一批失败时
 *     已经花掉几十次调用；
 *   · 2 档是「流水线里下一批」的粒度，失败时最多浪费 1 个在飞请求；
 *   · 接口限流（429）时调用方把并发降回 1，见 `ai.js` 的 `runTranslationChunks`。
 *
 * ★ 这个模块只做调度，不碰网络：`worker` 收到一项就做一项，抛错被收集起来按
 *   **原始顺序**返回（不抛出去）。调用方自己决定哪一个错误该中断整批、哪一个
 *   该记下来继续 —— 三种用途（分块翻译、整本预翻、逐章解读）的失败语义不同，
 *   调度器替它们做决定只会把其中两种弄错。
 */
export const AI_CONCURRENCY_MAX = 4;

/** 设置里「并行」打开后同时发几个请求。 */
export const AI_PARALLEL_CONCURRENCY = 2;

/**
 * 把任意输入收成 1…{@link AI_CONCURRENCY_MAX} 的整数。
 *
 * 非法值（`undefined` / `NaN` / `0` / 负数）落回 `fallback`，而不是当成 1：
 * 「没传」与「明确要串行」是两件事 —— 调用方传 `1` 就是要串行。
 *
 * @param {unknown} value
 * @param {number} [fallback] 缺省或非法时的取值（默认 1：没特别要求就串行）
 */
export function normalizeConcurrency(value, fallback = 1) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return normalizeConcurrency(fallback, 1);
  return Math.min(AI_CONCURRENCY_MAX, Math.floor(number));
}

/**
 * 以「在飞不超过 `concurrency`」的方式跑完 `items`。
 *
 * @param {Iterable<T>} items
 * @param {(item: T, index: number) => Promise<void> | void} worker
 * @param {object} [options]
 * @param {number | (() => number)} [options.concurrency] 并发度；传函数可让调用方
 *   在运行中途**降级**（例如撞到 429 后从 2 降到 1）。已启动的 worker 不会被打断，
 *   多余的 worker 只是不再领新任务。
 * @param {AbortSignal} [options.signal] 取消后不再领新任务（在飞任务由 worker 自己响应）
 * @returns {Promise<Array<{ index: number, error: Error }>>} worker 抛出的错误，按 index 升序
 */
export async function runBounded(items, worker, { concurrency = 1, signal } = {}) {
  const list = Array.from(items);
  if (list.length === 0) return [];
  const limitAt = () => normalizeConcurrency(
    typeof concurrency === 'function' ? concurrency() : concurrency,
    1,
  );
  // ★ worker 数按**初始**并发度起，之后只减不增：降级（429 后降到 1）时多余的
  //   worker 看到 `workerIndex >= limitAt()` 就退出。反过来做不到 —— 已经退出的
  //   worker 没法「复活」，所以初始并发度就是上限。
  const workerCount = Math.min(limitAt(), list.length);
  let next = 0;
  const errors = [];
  const loop = async (workerIndex) => {
    for (;;) {
      if (signal?.aborted) return;
      if (workerIndex >= limitAt()) return;
      if (next >= list.length) return;
      const index = next;
      next += 1;
      try {
        await worker(list[index], index);
      } catch (error) {
        errors.push({ index, error });
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, (_, workerIndex) => loop(workerIndex)));
  errors.sort((a, b) => a.index - b.index);
  return errors;
}
