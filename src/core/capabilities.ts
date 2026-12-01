// 运行时能力注册（阶段 A：无新语法）
//
// 业务代码通过 `cap(name, ...args)` 声明「我需要某个能力」，
// 具体实现由宿主压入 handler 栈决定：
//   - 生产：真实 IO / 网络
//   - 测试：mock
//   - Agent：沙箱、审计、重试
//
// 语义刻意保持简单：同步、无 continuation、最后一个压入的 handler 优先。
// handler 返回 CAP_UNHANDLED 表示「我不处理」，继续往下找。

export const CAP_UNHANDLED = Symbol('seedlang.capability.unhandled');

export type CapabilityHandler = (name: string, args: unknown[]) => unknown;

/** 标准能力名。宿主注册时用常量，避免字符串拼写错误。 */
export const CAPABILITIES = {
  fsRead: 'fs.read',
  fsWrite: 'fs.write',
  processExec: 'process.exec',
  netHttp: 'net.http',
  /**
   * LLM 对话能力。同步前门 `cap("llm.chat", ...)` 要求 handler 同步返回；
   * 异步友好入口是内置 `llmChat(url, payload)`——它用 perform 探测 handler，
   * 未处理时回落到内置 HTTP POST，因此宿主 mock / 真实 API 两态自然分层。
   */
  llmChat: 'llm.chat',
  /** 工具能力名：`CAPABILITIES.tool('search') === 'tool.search'` */
  tool: (name: string): string => `tool.${name}`
} as const;

export class CapabilityRegistry {
  private handlers: CapabilityHandler[] = [];

  /** 压入一个 handler，返回卸载函数（重复调用安全）。 */
  push(handler: CapabilityHandler): () => void {
    this.handlers.push(handler);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const index = this.handlers.lastIndexOf(handler);
      if (index >= 0) this.handlers.splice(index, 1);
    };
  }

  /** 在 handler 作用域内执行同步函数，退出时自动卸载。 */
  with<T>(handler: CapabilityHandler, fn: () => T): T {
    const dispose = this.push(handler);
    try {
      return fn();
    } finally {
      dispose();
    }
  }

  /** 从栈顶往下寻找能处理该能力的 handler；都不处理时返回 CAP_UNHANDLED。 */
  perform(name: string, args: unknown[]): unknown {
    for (let i = this.handlers.length - 1; i >= 0; i--) {
      const result = this.handlers[i](name, args);
      if (result !== CAP_UNHANDLED) return result;
    }
    return CAP_UNHANDLED;
  }

  /**
   * perform 的严格版本：未处理或返回 Promise 时直接抛错。
   * 解释器 / Agent / VM 共用这套语义，避免三处各写一遍判断。
   */
  performOrThrow(name: string, args: unknown[]): unknown {
    const result = this.perform(name, args);
    if (result === CAP_UNHANDLED) {
      throw new Error(`没有能力处理器响应 "${name}"`);
    }
    if (result instanceof Promise) {
      throw new Error(`能力 "${name}" 的处理器必须同步返回（暂不支持异步能力）`);
    }
    return result;
  }

  get handlerCount(): number {
    return this.handlers.length;
  }

  clear(): void {
    this.handlers = [];
  }
}
