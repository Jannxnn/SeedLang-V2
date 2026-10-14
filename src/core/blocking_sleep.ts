/**
 * 同步阻塞睡眠 —— 解释器（AST 路径）侧的 `sleep(ms)` 实现。
 *
 * 为什么必须是同步阻塞，而不是 `await new Promise(setTimeout)`：
 *   AST 执行路径是同步的，它**不会 await** 内置函数返回的 Promise。
 *   原先 `sleep` 写成 async 后，`sleep(400)` 实测只耗 7ms 就继续执行——
 *   Promise 被丢在后台，脚本照常往下跑，等于静默失效。
 *   同理 `await sleep(400)` 也只耗 1ms（`await` 路径同样没有真正等待）。
 *   因此这里改为**同步阻塞**，让 `sleep(ms)` 的语义与文档一致。
 *
 * 实现要点：优先 `Atomics.wait`（真正挂起线程，不烧 CPU）；
 * 若宿主不允许在当前线程使用（部分环境会抛错），退化为忙等。
 *
 * 注意：VM 路径有一份等价实现（`src/runtime/vm/builtins/ai_async.js` 的 `sleep`），
 * 因 `allowJs` 未开启、两侧构建产物不同而无法共用同一文件；修改时请同步。
 */
export function blockingSleep(ms: number): void {
  const n = Math.max(0, Number(ms) || 0);
  if (n <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    let remaining = n;
    while (remaining > 0) {
      // 分片等待：单次上限 1s，避免平台上的超长等待限制
      const chunk = Math.min(remaining, 1000);
      Atomics.wait(view, 0, 0, chunk);
      remaining -= chunk;
    }
  } catch {
    // Atomics.wait 在当前线程不可用 -> 忙等兜底
    const deadline = Date.now() + n;
    while (Date.now() < deadline) {
      /* spin */
    }
  }
}
