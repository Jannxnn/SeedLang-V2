import { ProgramNode, StatementNode, ExpressionNode, DeclarationStatement, QuestionStatement, ActionStatement, NounReference, TextLiteral, NumberLiteral, BinaryExpression, CallExpression, GenericCallExpression, SuperCallExpression, BlockStatement, FunctionDef, ReturnStatement, IfStatement, WhileStatement, ForStatement, ForInStatement, ImportStatement, ExportStatement, ClassDef, ObjectLiteral, ArrayLiteral, MemberExpression, AssignmentExpression, LogicalExpression, ConditionalExpression, UnaryExpression, Identifier, TryStatement, ThrowStatement, AsyncFunctionDef, CoroutineDef, YieldStatement, YieldExpression, MacroCall, AwaitExpression, SwitchStatement, InterfaceDef, TypeAlias } from './ast';
import { expandMacrosInProgram } from './macro_expand';
import { assertValidProgram } from './validator';
import { assertNoCNativeFeatures } from './c_native_check';
import { blockingSleep } from './blocking_sleep';
import { YieldSignal } from './coroutine';
import { CapabilityRegistry } from './capabilities';
import { llmChatRequest, streamLlmChatRequest } from './llm_chat';
import {
  InterpreterJit,
  INTERP_JIT_MISS,
  InterpreterJitRuntimeError,
  expressionEligibleForInterpJit,
  scanStatementsForInterpJitCandidates,
  type InterpreterJitBindings
} from './interpreter_jit';

export interface SeedValue {
  type: 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object' | 'function' | 'class' | 'instance' | 'undefined' | 'promise' | 'genericFunction' | 'genericClass' | 'coroutine' | 'map' | 'set';
  value: any;
  properties?: Map<string, SeedValue>;
  frozen?: boolean;
  sealed?: boolean;
  params?: string[];
  closure?: Environment;
  _then?: (resolve: (value: any) => void, reject?: (error: any) => void) => void;
  name?: string;
  genericParams?: string[];
  definition?: any;
  instantiate?: (typeArgs: Map<string, SeedValue>) => SeedValue;
  typeArgs?: Record<string, SeedValue>;
  generator?: Generator<SeedValue, SeedValue, SeedValue>;
  state?: string;
  done?: boolean;
  className?: string;
  superClass?: string;
}

export class Environment {
  private variables: Map<string, SeedValue> = new Map();
  private parent?: Environment;
  /**
   * 控制流块（if / while / for / try / match 分支…）的作用域。
   *
   * 裸赋值（`x = …`）在 VM 里落到**函数级**：`if c { y = 5 }` 之后
   * 函数体里仍能读到 `y`（scn_geometry 的 `key`）。因此新名字要跳过
   * 这些块，定义到最近的函数作用域；显式的 `let` / 声明仍留在当前块。
   */
  readonly isBlockScope: boolean;

  constructor(parent?: Environment, isBlockScope = false) {
    this.parent = parent;
    this.isBlockScope = isBlockScope;
  }

  /**
   * 裸赋值的新名字：定义到最近的函数级作用域（跳过控制流块）。
   * 与 VM 的「函数帧 + 块作用域」口径一致。
   */
  defineInFunctionScope(name: string, value: SeedValue): void {
    let scope: Environment = this;
    while (scope.isBlockScope && scope.parent) scope = scope.parent;
    scope.define(name, value);
  }

  define(name: string, value: SeedValue): void {
    this.variables.set(name, value);
  }

  get(name: string): SeedValue {
    if (this.variables.has(name)) {
      return this.variables.get(name)!;
    }
    if (this.parent) {
      return this.parent.get(name);
    }
    throw new RuntimeError(`Undefined variable: ${name}`);
  }

  assign(name: string, value: SeedValue): void {
    if (this.variables.has(name)) {
      this.variables.set(name, value);
      return;
    }
    if (this.parent) {
      this.parent.assign(name, value);
      return;
    }
    throw new RuntimeError(`Undefined variable: ${name}`);
  }

  has(name: string): boolean {
    if (this.variables.has(name)) return true;
    if (this.parent) return this.parent.has(name);
    return false;
  }

  getAll(): Map<string, SeedValue> {
    return this.variables;
  }

  getParent(): Environment | undefined {
    return this.parent;
  }
}

export class ReturnSignal {
  constructor(public value: SeedValue) {}
}

/**
 * 自尾调用信号：`fn f(n) { return f(n - 1) }` 的尾位置调用不再递归展开 JS 栈，
 * 而是抛出该信号让**当前函数包装器的循环**用新实参重跑函数体（trampoline）。
 *
 * 与 `ReturnSignal` 一样是普通类而非 `Error`：不能被用户 `catch(e)` 吞掉，
 * 各处的 `catch` 都显式放行控制流信号。
 */
export class SelfTailCallSignal {
  constructor(public args: SeedValue[]) {}
}

export class RuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeError';
  }
}

export class BreakException extends Error {
  constructor() {
    super('break');
    this.name = 'BreakException';
  }
}

export class ContinueException extends Error {
  constructor() {
    super('continue');
    this.name = 'ContinueException';
  }
}

export class Interpreter {
  protected globals: Environment;
  protected environment: Environment;
  private nounStore: Map<number, SeedValue> = new Map();
  private output: string[] = [];
  private functions: Map<string, SeedValue> = new Map();
  private classes: Map<string, ClassDef | InterfaceDef> = new Map();
  private macroDefs: Map<string, { params: string[]; body: StatementNode[]; procedural: boolean }> = new Map();
  private fibers: Map<number, { fn: SeedValue; result?: SeedValue }> = new Map();
  private fiberIdCounter: number = 0;
  /**
   * `coroutine.resume` 调用方的环境。
   *
   * 协程挂起时把 `this.environment` 交还给调用方，恢复时再切回协程自己的
   * （可能是循环体内的块环境）。否则挂起后顶层语句会在协程环境里求值，
   * 下一次 resume 又会看到顶层环境，循环内 `i = i + 1` 就报 `Undefined variable`。
   */
  private coroCallerEnv: Environment | null = null;
  private interpJit: InterpreterJit | null = process.env.SEED_INTERP_JIT !== '0' ? new InterpreterJit() : null;
  private jitBindingsCache: InterpreterJitBindings | null = null;
  /** Program-wide: no AST expr node can tier → skip tryExpr/assignment tier hooks for this interpret run. */
  private skipInterpJitTier = false;
  /** When true (default), `print` mirrors lines to `console.log` as well as `getOutput()`. */
  private mirrorPrintToConsole = true;
  /**
   * `import "<path>"` 的模块缓存：解析后的绝对路径 → 该模块的导出（名字 → 值）。
   *
   * 对齐 VM 的 `_fileModuleCache`（src/runtime/vm/import_policy.js）与
   * CLC 的 `seen` 去重：同一模块只执行一次。
   */
  private moduleCache: Map<string, Map<string, SeedValue>> = new Map();
  /**
   * 当前正在执行的文件路径。`import "<相对路径>"` 优先相对**它**解析。
   *
   * 此前只按进程 cwd 解析，于是同一份脚本在不同目录启动会得到不同的 import 结果：
   * `node dist/cli.js examples/clc/demo.seed` 里 `import "physics2d"` 找不到
   * `examples/clc/physics2d.seed`（而被拼成 `<cwd>/physics2d.seed`）。
   * 源文件目录优先、cwd 兜底。三条执行路径（解释器 / CLC / VM）现在同一口径：
   * CLC 见 `cli.ts` 的 `resolveImportPath`，VM 见 `vm/import_policy.js` 的
   * `buildFileModuleCandidates`。
   */
  private sourcePath: string | null = null;

  /**
   * 运行时能力注册：业务代码 `cap(name, ...args)` 会从 handler 栈顶往下找实现。
   * 宿主（测试 / Agent / 沙箱）通过 push() 注入或替换副作用。
   */
  public readonly capabilityRegistry = new CapabilityRegistry();

  /**
   * async fn 驱动器的动态深度：语句执行期间 >0，挂起期间回落到调用方层级。
   * `evaluateAwait` 用它守卫——顶层裸 await（驱动器之外）直接报可读错误，
   * 而不是静默绑一个裸 Promise。
   */
  private asyncDepth = 0;

  /**
   * 当前正在执行的普通函数体深度（fn / lambda / generic fn / 类方法）。
   * `evaluateAwait` 用它区分「async 体内的合法挂起」与
   * 「同步函数体里的 await」——后者永远无法被驱动器解析，直接给出诊断。
   */
  private syncFnDepth = 0;

  /**
   * 内置名快照（`print` / `sum` / `pop` …）。函数体内对这些名字赋值时，
   * 即使全局同名变量已被用户改成普通值，也要**定义局部变量**而不是写穿：
   * VM 按函数表判定同名即遮蔽（实测 `sum = m1.add(m2)` 之后，方法里的
   * `sum = 0` 仍是局部）。解释器原先只看全局当前值是否 callable，
   * 于是把顶层 `sum` 实例冲成 0 → `sum.get(...)` 报
   * `Cannot call non-function: null`（scn_matrix_operations）。
   */
  private builtinNames: Set<string> = new Set();

  /**
   * 当前正在同步执行的函数值（最内层）。尾调用优化（TCO）据此判断
   * `return f(...)` 是否就是「调用自己」；非同步路径（async/coro）不设置它，
   * 因此不会误把普通递归调用当成尾调用。
   */
  private currentFnValue: SeedValue | null = null;

  constructor(opts?: { mirrorPrintToConsole?: boolean; sourcePath?: string }) {
    if (opts && opts.mirrorPrintToConsole === false) {
      this.mirrorPrintToConsole = false;
    }
    if (opts && opts.sourcePath) {
      this.sourcePath = opts.sourcePath;
    }
    this.globals = new Environment();
    this.environment = this.globals;
    this.setupBuiltins();
    this.builtinNames = new Set(this.globals.getAll().keys());
  }

  private setupBuiltins(): void {
    this.globals.define('print', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        const output = args.map(arg => this.stringify(arg)).join(' ');
        this.output.push(output);
        if (this.mirrorPrintToConsole) {
          console.log(output);
        }
        return { type: 'null', value: null };
      }
    });

    this.globals.define('cap', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        if (args.length === 0 || args[0].type !== 'string') {
          throw new RuntimeError('cap(name, ...args) 需要一个字符串能力名');
        }
        const name = args[0].value as string;
        const payload = args.slice(1).map(arg => this.seedToJs(arg));
        const result = this.capabilityRegistry.performOrThrow(name, payload);
        return this.jsToSeed(result);
      }
    });

    this.globals.define('len', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type === 'array') {
          return { type: 'number', value: arr.value.length };
        }
        if (arr.type === 'string') {
          return { type: 'number', value: arr.value.length };
        }
        throw new RuntimeError('len() requires array or string');
      }
    });

    this.globals.define('push', {
      type: 'function',
      value: (arr: SeedValue, item: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('push() requires array');
        arr.value.push(item);
        return arr;
      }
    });

    /**
     * `forEach` —— 之前**根本没有**这个内置（CLC 有 `methodProp === 'forEach'` 分支）。
     * `arr.forEach(f)` 在解释器里报 `Undefined variable: forEach`。
     * 返回值按规范为 null（CLC 侧生成 `(sl_arr_forEach(...), 0)`）。
     */
    this.globals.define('forEach', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('forEach() requires array');
        if (fn.type !== 'function') throw new RuntimeError('forEach() requires function');
        for (const item of arr.value) {
          fn.value(item);
        }
        return { type: 'null', value: null } as SeedValue;
      }
    });

    this.globals.define('type', {
      type: 'function',
      value: (val: SeedValue) => {
        if (val.type === 'map') return { type: 'string', value: 'map' };
        if (val.type === 'set') return { type: 'string', value: 'set' };
        return { type: 'string', value: val.type };
      }
    });

    this.globals.define('str', {
      type: 'function',
      value: (val: SeedValue) => {
        return { type: 'string', value: this.stringify(val) };
      }
    });

    this.globals.define('num', {
      type: 'function',
      value: (val: SeedValue) => {
        if (val.type === 'number') return val;
        if (val.type === 'string') {
          const num = parseFloat(val.value);
          if (isNaN(num)) throw new RuntimeError(`Cannot convert "${val.value}" to number`);
          return { type: 'number', value: num };
        }
        throw new RuntimeError('num() requires string or number');
      }
    });

    this.globals.define('input', {
      type: 'function',
      value: async (prompt?: SeedValue) => {
        if (prompt) process.stdout.write(this.stringify(prompt));
        const readline = require('readline').createInterface({
          input: process.stdin,
          output: process.stdout
        });
        return new Promise<SeedValue>((resolve) => {
          readline.question('', (answer: string) => {
            readline.close();
            resolve({ type: 'string', value: answer });
          });
        });
      }
    });

    this.globals.define('range', {
      type: 'function',
      value: (start: SeedValue, end?: SeedValue, step?: SeedValue) => {
        let startNum: number;
        let endNum: number;
        let stepNum: number = 1;

        if (end === undefined) {
          startNum = 0;
          endNum = start.value as number;
        } else {
          startNum = start.value as number;
          endNum = end.value as number;
          if (step) stepNum = step.value as number;
        }

        if (stepNum === 0) throw new RuntimeError('range() step cannot be zero');

        const result: SeedValue[] = [];
        for (let i = startNum; stepNum > 0 ? i < endNum : i > endNum; i += stepNum) {
          result.push({ type: 'number', value: i });
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('rangeRev', {
      type: 'function',
      value: (a: SeedValue, b?: SeedValue) => {
        if (a.type !== 'number') throw new RuntimeError('rangeRev() expects numeric arguments');
        if (b === undefined) {
          const n = a.value as number;
          const result: SeedValue[] = [];
          for (let i = n - 1; i >= 0; i--) result.push({ type: 'number', value: i });
          return { type: 'array', value: result };
        }
        if (b.type !== 'number') throw new RuntimeError('rangeRev() expects numeric arguments');
        const hi = a.value as number;
        const lo = b.value as number;
        const result: SeedValue[] = [];
        for (let i = hi - 1; i >= lo; i--) result.push({ type: 'number', value: i });
        return { type: 'array', value: result };
      }
    });

    this.globals.define('map', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        if (args.length === 0 || (args.length === 1 && args[0]?.type !== 'array')) {
          const data = new Map<string, SeedValue>();
          if (args.length === 1 && args[0]?.type === 'array') {
            for (const entry of args[0].value) {
              if (entry.type === 'array' && entry.value.length >= 2) {
                const k = entry.value[0];
                data.set(k.type === 'string' ? k.value : String(k.value), entry.value[1]);
              }
            }
          }
          return { type: 'map', value: data };
        }
        const arr = args[0];
        const fn = args[1];
        if (arr.type !== 'array') throw new RuntimeError('map() requires array');
        if (fn.type !== 'function') throw new RuntimeError('map() requires function');
        return { type: 'array', value: arr.value.map((item: SeedValue) => fn.value(item)) };
      }
    });

    const makeMapBuiltin = (name: string, fn: (...args: any[]) => any) => {
      this.globals.define(name, { type: 'function', value: fn });
    };

    makeMapBuiltin('mapSet', (m: SeedValue, key: SeedValue, val: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapSet() expects a map');
      const k = key.type === 'string' ? key.value : String(key.value);
      m.value.set(k, val);
      return m;
    });
    makeMapBuiltin('mapGet', (m: SeedValue, key: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapGet() expects a map');
      const k = key.type === 'string' ? key.value : String(key.value);
      const v = m.value.get(k);
      return v !== undefined ? v : { type: 'null', value: null };
    });
    makeMapBuiltin('mapHas', (m: SeedValue, key: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapHas() expects a map');
      const k = key.type === 'string' ? key.value : String(key.value);
      return { type: 'boolean', value: m.value.has(k) };
    });
    makeMapBuiltin('mapDelete', (m: SeedValue, key: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapDelete() expects a map');
      const k = key.type === 'string' ? key.value : String(key.value);
      return { type: 'boolean', value: m.value.delete(k) };
    });
    makeMapBuiltin('mapKeys', (m: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapKeys() expects a map');
      return { type: 'array', value: Array.from(m.value.keys()).map(k => ({ type: 'string', value: k })) };
    });
    makeMapBuiltin('mapValues', (m: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapValues() expects a map');
      return { type: 'array', value: Array.from(m.value.values()) };
    });
    makeMapBuiltin('mapEntries', (m: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapEntries() expects a map');
      const entries: SeedValue[] = [];
      m.value.forEach((v: SeedValue, k: string) => {
        entries.push({ type: 'array', value: [{ type: 'string', value: k }, v] });
      });
      return { type: 'array', value: entries };
    });
    makeMapBuiltin('mapSize', (m: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapSize() expects a map');
      return { type: 'number', value: m.value.size };
    });
    makeMapBuiltin('mapClear', (m: SeedValue) => {
      if (m.type !== 'map') throw new RuntimeError('mapClear() expects a map');
      m.value.clear();
      return m;
    });

    makeMapBuiltin('set', (...args: SeedValue[]) => {
      const data = new Set<any>();
      if (args.length > 0 && args[0]?.type === 'array') {
        for (const item of args[0].value) data.add(item);
      }
      return { type: 'set', value: data };
    });
    makeMapBuiltin('setAdd', (s: SeedValue, val: SeedValue) => {
      if (s.type !== 'set') throw new RuntimeError('setAdd() expects a set');
      for (const item of s.value) {
        if (item.type === val.type) {
          if (val.type === 'number' && item.value === val.value) return s;
          if (val.type === 'string' && item.value === val.value) return s;
          if (val.type === 'boolean' && item.value === val.value) return s;
        }
      }
      s.value.add(val);
      return s;
    });
    makeMapBuiltin('setHas', (s: SeedValue, val: SeedValue) => {
      if (s.type !== 'set') throw new RuntimeError('setHas() expects a set');
      for (const item of s.value) {
        if (item.type === val.type) {
          if (val.type === 'number' && item.value === val.value) return { type: 'boolean', value: true };
          if (val.type === 'string' && item.value === val.value) return { type: 'boolean', value: true };
          if (val.type === 'boolean' && item.value === val.value) return { type: 'boolean', value: true };
        }
      }
      return { type: 'boolean', value: false };
    });
    makeMapBuiltin('setDelete', (s: SeedValue, val: SeedValue) => {
      if (s.type !== 'set') throw new RuntimeError('setDelete() expects a set');
      for (const item of s.value) {
        if (item.type === val.type) {
          if (val.type === 'number' && item.value === val.value) { s.value.delete(item); return { type: 'boolean', value: true }; }
          if (val.type === 'string' && item.value === val.value) { s.value.delete(item); return { type: 'boolean', value: true }; }
          if (val.type === 'boolean' && item.value === val.value) { s.value.delete(item); return { type: 'boolean', value: true }; }
        }
      }
      return { type: 'boolean', value: false };
    });
    makeMapBuiltin('setSize', (s: SeedValue) => {
      if (s.type !== 'set') throw new RuntimeError('setSize() expects a set');
      return { type: 'number', value: s.value.size };
    });
    makeMapBuiltin('setToArray', (s: SeedValue) => {
      if (s.type !== 'set') throw new RuntimeError('setToArray() expects a set');
      return { type: 'array', value: Array.from(s.value) };
    });
    makeMapBuiltin('setClear', (s: SeedValue) => {
      if (s.type !== 'set') throw new RuntimeError('setClear() expects a set');
      s.value.clear();
      return s;
    });

    this.globals.define('filter', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('filter() requires array');
        if (fn.type !== 'function') throw new RuntimeError('filter() requires function');
        return { type: 'array', value: arr.value.filter((item: SeedValue) => fn.value(item).value) };
      }
    });

    /**
     * `reduce` —— 同时接受两种实参顺序：
     *   函数式 `reduce(arr, init, fn)`（历史写法，CLC 的 `sl_arr_reduce` 也是这个顺序）
     *   方法式 `arr.reduce(fn)` / `arr.reduce(fn, init)`（规范里的写法，JS 同款）
     *
     * 原先只认函数式，方法式传到第二个参数就报
     * `reduce() expects argument order: reduce(arr init fn)`。
     * 用实参类型区分：第二个是函数、且第三个不是函数 → 方法式。
     */
    this.globals.define('reduce', {
      type: 'function',
      value: (arr: SeedValue, a2?: SeedValue, a3?: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('reduce() requires array');
        let fn: SeedValue | undefined;
        let init: SeedValue | undefined;
        if (a2 && a2.type === 'function' && (!a3 || a3.type !== 'function')) {
          fn = a2;
          init = a3;
        } else if (a3 && a3.type === 'function') {
          init = a2;
          fn = a3;
        }
        if (!fn) throw new RuntimeError('reduce() requires a function (reduce(arr init fn) or arr.reduce(fn init))');
        if (init === undefined) {
          if (arr.value.length === 0) return { type: 'null', value: null } as SeedValue;
          let acc0 = arr.value[0];
          for (let i = 1; i < arr.value.length; i++) acc0 = fn.value(acc0, arr.value[i]);
          return acc0;
        }
        let acc = init;
        for (let i = 0; i < arr.value.length; i++) acc = fn.value(acc, arr.value[i]);
        return acc;
      }
    });

    this.globals.define('keys', {
      type: 'function',
      value: (obj: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('keys() requires object');
        return { type: 'array', value: Array.from(obj.properties.keys()).map(k => ({ type: 'string', value: k })) };
      }
    });

    this.globals.define('values', {
      type: 'function',
      value: (obj: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('values() requires object');
        return { type: 'array', value: Array.from(obj.properties.values()) };
      }
    });

    this.globals.define('has', {
      type: 'function',
      value: (obj: SeedValue, key: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('has() requires object');
        return { type: 'boolean', value: obj.properties.has(key.value as string) };
      }
    });

    this.globals.define('get', {
      type: 'function',
      value: (obj: SeedValue, key: SeedValue, defaultValue?: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('get() requires object');
        if (obj.properties.has(key.value as string)) {
          return obj.properties.get(key.value as string)!;
        }
        return defaultValue || { type: 'null', value: null };
      }
    });

    this.globals.define('setProp', {
      type: 'function',
      value: (obj: SeedValue, key: SeedValue, value: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('setProp() requires object');
        obj.properties!.set(key.value as string, value);
        return obj;
      }
    });

    this.globals.define('merge', {
      type: 'function',
      value: (obj1: SeedValue, obj2: SeedValue) => {
        if (obj1.type !== 'object' || !obj1.properties) throw new RuntimeError('merge() requires objects');
        if (obj2.type !== 'object' || !obj2.properties) throw new RuntimeError('merge() requires objects');
        const merged = new Map(obj1.properties);
        obj2.properties.forEach((v, k) => merged.set(k, v));
        return { type: 'object', value: null, properties: merged };
      }
    });

    this.globals.define('copy', {
      type: 'function',
      value: (obj: SeedValue) => {
        if (obj.type === 'array') {
          return { type: 'array', value: [...obj.value] };
        }
        if (obj.type === 'object' && obj.properties) {
          return { type: 'object', value: null, properties: new Map(obj.properties) };
        }
        return obj;
      }
    });

    this.globals.define('reverse', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('reverse() requires array');
        return { type: 'array', value: [...arr.value].reverse() };
      }
    });

    this.globals.define('sort', {
      type: 'function',
      value: (arr: SeedValue, compareFn?: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('sort() requires array');
        const sorted = [...arr.value];
        if (compareFn && compareFn.type === 'function') {
          sorted.sort((a: SeedValue, b: SeedValue) => {
            const result = compareFn.value(a, b);
            return result.value as number;
          });
        } else {
          sorted.sort((a: SeedValue, b: SeedValue) => {
            if (a.type === 'number' && b.type === 'number') return a.value - b.value;
            if (a.type === 'string' && b.type === 'string') return a.value.localeCompare(b.value);
            return 0;
          });
        }
        return { type: 'array', value: sorted };
      }
    });

    this.globals.define('join', {
      type: 'function',
      value: (arr: SeedValue, separator?: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('join() requires array');
        const sep = separator ? separator.value as string : ', ';
        return { type: 'string', value: arr.value.map((v: SeedValue) => this.stringify(v)).join(sep) };
      }
    });

    this.globals.define('split', {
      type: 'function',
      value: (str: SeedValue, separator?: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('split() requires string');
        const sep = separator ? separator.value as string : ' ';
        return { type: 'array', value: str.value.split(sep).map((s: string) => ({ type: 'string', value: s })) };
      }
    });

    this.globals.define('trim', {
      type: 'function',
      value: (str: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('trim() requires string');
        return { type: 'string', value: str.value.trim() };
      }
    });

    this.globals.define('upper', {
      type: 'function',
      value: (str: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('upper() requires string');
        return { type: 'string', value: str.value.toUpperCase() };
      }
    });

    this.globals.define('lower', {
      type: 'function',
      value: (str: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('lower() requires string');
        return { type: 'string', value: str.value.toLowerCase() };
      }
    });

    this.globals.define('contains', {
      type: 'function',
      value: (container: SeedValue, item: SeedValue) => {
        if (container.type === 'string') {
          return { type: 'boolean', value: container.value.includes(this.stringify(item)) };
        }
        if (container.type === 'array') {
          return { type: 'boolean', value: container.value.some((v: SeedValue) => this.isEqual(v, item)) };
        }
        if (container.type === 'object' && container.properties) {
          return { type: 'boolean', value: container.properties.has(this.stringify(item)) };
        }
        return { type: 'boolean', value: false };
      }
    });

    this.globals.define('indexOf', {
      type: 'function',
      value: (container: SeedValue, item: SeedValue) => {
        if (container.type === 'string') {
          return { type: 'number', value: container.value.indexOf(this.stringify(item)) };
        }
        if (container.type === 'array') {
          const index = container.value.findIndex((v: SeedValue) => this.isEqual(v, item));
          return { type: 'number', value: index };
        }
        return { type: 'number', value: -1 };
      }
    });

    this.globals.define('slice', {
      type: 'function',
      value: (container: SeedValue, start: SeedValue, end?: SeedValue) => {
        if (container.type === 'string') {
          return { type: 'string', value: container.value.slice(start.value as number, end?.value as number) };
        }
        if (container.type === 'array') {
          return { type: 'array', value: container.value.slice(start.value as number, end?.value as number) };
        }
        throw new RuntimeError('slice() requires string or array');
      }
    });

    this.globals.define('concat', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        if (args.every(a => a.type === 'string')) {
          return { type: 'string', value: args.map(a => a.value).join('') };
        }
        if (args.every(a => a.type === 'array')) {
          return { type: 'array', value: args.flatMap(a => a.value) };
        }
        throw new RuntimeError('concat() requires all strings or all arrays');
      }
    });

    this.globals.define('min', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        if (args.length === 1 && args[0].type === 'array') {
          const arr = args[0].value as SeedValue[];
          return arr.reduce((min: SeedValue, curr: SeedValue) =>
            min.value < curr.value ? min : curr
          );
        }
        return args.reduce((min: SeedValue, curr: SeedValue) =>
          min.value < curr.value ? min : curr
        );
      }
    });

    this.globals.define('max', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        if (args.length === 1 && args[0].type === 'array') {
          const arr = args[0].value as SeedValue[];
          return arr.reduce((max: SeedValue, curr: SeedValue) =>
            max.value > curr.value ? max : curr
          );
        }
        return args.reduce((max: SeedValue, curr: SeedValue) =>
          max.value > curr.value ? max : curr
        );
      }
    });

    this.globals.define('abs', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('abs() requires number');
        return { type: 'number', value: Math.abs(n.value as number) };
      }
    });

    this.globals.define('floor', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('floor() requires number');
        return { type: 'number', value: Math.floor(n.value as number) };
      }
    });

    this.globals.define('ceil', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('ceil() requires number');
        return { type: 'number', value: Math.ceil(n.value as number) };
      }
    });

    this.globals.define('round', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('round() requires number');
        return { type: 'number', value: Math.round(n.value as number) };
      }
    });

    this.globals.define('pow', {
      type: 'function',
      value: (base: SeedValue, exp: SeedValue) => {
        if (base.type !== 'number' || exp.type !== 'number') throw new RuntimeError('pow() requires numbers');
        return { type: 'number', value: Math.pow(base.value as number, exp.value as number) };
      }
    });

    this.globals.define('sqrt', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('sqrt() requires number');
        return { type: 'number', value: Math.sqrt(n.value as number) };
      }
    });

    this.globals.define('random', {
      type: 'function',
      value: (min?: SeedValue, max?: SeedValue) => {
        const minVal = min ? min.value as number : 0;
        const maxVal = max ? max.value as number : 1;
        return { type: 'number', value: Math.random() * (maxVal - minVal) + minVal };
      }
    });

    this.globals.define('parseInt', {
      type: 'function',
      value: (str: SeedValue, radix?: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('parseInt() requires string');
        const rad = radix ? radix.value as number : 10;
        return { type: 'number', value: parseInt(str.value, rad) };
      }
    });

    this.globals.define('parseFloat', {
      type: 'function',
      value: (str: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('parseFloat() requires string');
        return { type: 'number', value: parseFloat(str.value) };
      }
    });

    this.globals.define('isNaN', {
      type: 'function',
      value: (n: SeedValue) => {
        return { type: 'boolean', value: isNaN(n.value as number) };
      }
    });

    this.globals.define('isFinite', {
      type: 'function',
      value: (n: SeedValue) => {
        return { type: 'boolean', value: isFinite(n.value as number) };
      }
    });

    this.globals.define('toString', {
      type: 'function',
      value: (val: SeedValue) => {
        /**
         * 容器走打印口径 stringify（`[3, 4]` / `{a: 1}`），与 `print` / 字符串
         * 拼接一致；旧实现 `String(val.value)` 对数组给 `[object Object],…`。
         * 标量仍走 String()（null → "null"，与 VM 内置对齐）。
         */
        if (val.type === 'array' || val.type === 'object' || val.type === 'instance') {
          return { type: 'string', value: this.stringify(val) };
        }
        if (val.type === 'null' || val.type === 'undefined') {
          return { type: 'string', value: 'null' };
        }
        return { type: 'string', value: String(val.value) };
      }
    });

    this.globals.define('toBoolean', {
      type: 'function',
      value: (val: SeedValue) => {
        return { type: 'boolean', value: Boolean(val.value) };
      }
    });

    this.globals.define('error', {
      type: 'function',
      value: (message: SeedValue) => {
        throw new RuntimeError(this.stringify(message));
      }
    });

    this.globals.define('assert', {
      type: 'function',
      value: (condition: SeedValue, message?: SeedValue) => {
        if (!this.isTruthy(condition)) {
          throw new RuntimeError(message ? this.stringify(message) : 'Assertion failed');
        }
        return { type: 'null', value: null };
      }
    });

    this.globals.define('time', {
      type: 'function',
      value: () => {
        return { type: 'number', value: Date.now() };
      }
    });

    this.globals.define('timestamp', {
      type: 'function',
      value: () => {
        return { type: 'number', value: Math.floor(Date.now() / 1000) };
      }
    });

    this.globals.define('sleep', {
      type: 'function',
      // 同步阻塞：AST 执行路径不会 await 内置返回的 Promise，原先的 async+setTimeout
      // 写法会让 sleep(400) 实际只耗 ~7ms 就继续执行（静默失效）。
      // 详见 src/core/blocking_sleep.ts 的说明。
      value: (ms: SeedValue) => {
        blockingSleep(ms.value as number);
        return { type: 'null', value: null };
      }
    });

    this.globals.define('jsonParse', {
      type: 'function',
      value: (str: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('jsonParse() requires string');
        try {
          const parsed = JSON.parse(str.value);
          return this.jsToSeed(parsed);
        } catch (e) {
          throw new RuntimeError(`Invalid JSON: ${e}`);
        }
      }
    });

    this.globals.define('jsonStringify', {
      type: 'function',
      value: (val: SeedValue, pretty?: SeedValue) => {
        const jsVal = this.seedToJs(val);
        const spaces = pretty ? 2 : undefined;
        return { type: 'string', value: JSON.stringify(jsVal, null, spaces) };
      }
    });

    this.globals.define('typeof', {
      type: 'function',
      value: (val: SeedValue) => {
        return { type: 'string', value: val.type };
      }
    });

    this.globals.define('instanceof', {
      type: 'function',
      value: (obj: SeedValue, className: SeedValue) => {
        if (obj.type !== 'object') return { type: 'boolean', value: false };
        return { type: 'boolean', value: obj.value === className.value };
      }
    });

    this.globals.define('entries', {
      type: 'function',
      value: (obj: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('entries() requires object');
        return { type: 'array', value: Array.from(obj.properties.entries()).map(([k, v]) => ({
          type: 'array',
          value: [
            { type: 'string', value: k },
            v
          ]
        })) };
      }
    });

    this.globals.define('fromEntries', {
      type: 'function',
      value: (entries: SeedValue) => {
        if (entries.type !== 'array') throw new RuntimeError('fromEntries() requires array');
        const properties = new Map<string, SeedValue>();
        for (const entry of entries.value as SeedValue[]) {
          if (entry.type !== 'array' || entry.value.length !== 2) {
            throw new RuntimeError('Each entry must be a [key, value] pair');
          }
          const [key, value] = entry.value as [SeedValue, SeedValue];
          properties.set(this.stringify(key), value);
        }
        return { type: 'object', value: null, properties };
      }
    });

    this.globals.define('freeze', {
      type: 'function',
      value: (obj: SeedValue) => {
        if (obj.type !== 'object') return obj;
        obj.frozen = true;
        return obj;
      }
    });

    this.globals.define('sealed', {
      type: 'function',
      value: (obj: SeedValue) => {
        if (obj.type !== 'object') return obj;
        obj.sealed = true;
        return obj;
      }
    });

    this.globals.define('clone', {
      type: 'function',
      value: (obj: SeedValue) => {
        return this.deepCopy(obj);
      }
    });

    this.globals.define('deepEqual', {
      type: 'function',
      value: (a: SeedValue, b: SeedValue) => {
        return { type: 'boolean', value: this.deepEqual(a, b) };
      }
    });

    this.globals.define('shallowEqual', {
      type: 'function',
      value: (a: SeedValue, b: SeedValue) => {
        return { type: 'boolean', value: this.shallowEqual(a, b) };
      }
    });

    this.globals.define('pick', {
      type: 'function',
      value: (obj: SeedValue, keys: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('pick() requires object');
        if (keys.type !== 'array') throw new RuntimeError('pick() requires array of keys');
        const picked = new Map<string, SeedValue>();
        for (const key of keys.value as SeedValue[]) {
          const keyStr = this.stringify(key);
          if (obj.properties.has(keyStr)) {
            picked.set(keyStr, obj.properties.get(keyStr)!);
          }
        }
        return { type: 'object', value: null, properties: picked };
      }
    });

    this.globals.define('omit', {
      type: 'function',
      value: (obj: SeedValue, keys: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('omit() requires object');
        if (keys.type !== 'array') throw new RuntimeError('omit() requires array of keys');
        const omitted = new Map(obj.properties);
        for (const key of keys.value as SeedValue[]) {
          omitted.delete(this.stringify(key));
        }
        return { type: 'object', value: null, properties: omitted };
      }
    });

    this.globals.define('defaults', {
      type: 'function',
      value: (obj: SeedValue, defaults: SeedValue) => {
        if (obj.type !== 'object' || !obj.properties) throw new RuntimeError('defaults() requires object');
        if (defaults.type !== 'object' || !defaults.properties) throw new RuntimeError('defaults() requires object');
        const result = new Map(defaults.properties);
        obj.properties.forEach((v, k) => result.set(k, v));
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('tap', {
      type: 'function',
      value: (value: SeedValue, fn: SeedValue) => {
        if (fn.type !== 'function') throw new RuntimeError('tap() requires function');
        fn.value(value);
        return value;
      }
    });

    this.globals.define('pipe', {
      type: 'function',
      value: (...fns: SeedValue[]) => {
        return {
          type: 'function',
          value: (initial: SeedValue) => {
            return fns.reduce((acc: SeedValue, fn: SeedValue) => {
              if (fn.type !== 'function') throw new RuntimeError('pipe() requires functions');
              return fn.value(acc);
            }, initial);
          }
        };
      }
    });

    this.globals.define('compose', {
      type: 'function',
      value: (...fns: SeedValue[]) => {
        return {
          type: 'function',
          value: (initial: SeedValue) => {
            return [...fns].reverse().reduce((acc: SeedValue, fn: SeedValue) => {
              if (fn.type !== 'function') throw new RuntimeError('compose() requires functions');
              return fn.value(acc);
            }, initial);
          }
        };
      }
    });

    this.globals.define('memoize', {
      type: 'function',
      value: (fn: SeedValue) => {
        if (fn.type !== 'function') throw new RuntimeError('memoize() requires function');
        const cache = new Map<string, SeedValue>();
        return {
          type: 'function',
          value: (...args: SeedValue[]) => {
            const key = args.map(a => this.stringify(a)).join(',');
            if (cache.has(key)) return cache.get(key)!;
            const result = fn.value(...args);
            cache.set(key, result);
            return result;
          }
        };
      }
    });

    this.globals.define('debounce', {
      type: 'function',
      value: (fn: SeedValue, ms: SeedValue) => {
        if (fn.type !== 'function') throw new RuntimeError('debounce() requires function');
        let timeoutId: any = null;
        return {
          type: 'function',
          value: (...args: SeedValue[]) => {
            if (timeoutId) clearTimeout(timeoutId);
            timeoutId = setTimeout(() => {
              fn.value(...args);
              timeoutId = null;
            }, ms.value as number);
          }
        };
      }
    });

    this.globals.define('throttle', {
      type: 'function',
      value: (fn: SeedValue, ms: SeedValue) => {
        if (fn.type !== 'function') throw new RuntimeError('throttle() requires function');
        let lastCall = 0;
        return {
          type: 'function',
          value: (...args: SeedValue[]) => {
            const now = Date.now();
            if (now - lastCall >= (ms.value as number)) {
              lastCall = now;
              fn.value(...args);
            }
          }
        };
      }
    });

    this.globals.define('retry', {
      type: 'function',
      value: async (fn: SeedValue, retries: SeedValue, delay?: SeedValue) => {
        if (fn.type !== 'function') throw new RuntimeError('retry() requires function');
        const maxRetries = retries.value as number;
        const delayMs = delay ? delay.value as number : 1000;
        for (let i = 0; i <= maxRetries; i++) {
          try {
            return await fn.value();
          } catch (e) {
            if (i === maxRetries) throw e;
            await new Promise(resolve => setTimeout(resolve, delayMs));
          }
        }
        return { type: 'null', value: null };
      }
    });

    this.globals.define('timeout', {
      type: 'function',
      value: async (fn: SeedValue, ms: SeedValue) => {
        if (fn.type !== 'function') throw new RuntimeError('timeout() requires function');
        return Promise.race([
          fn.value(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new RuntimeError('Operation timed out')), ms.value as number)
          )
        ]);
      }
    });

    this.globals.define('all', {
      type: 'function',
      value: (items: SeedValue) => this.makePromiseAll(items)
    });

    this.globals.define('race', {
      type: 'function',
      value: (items: SeedValue) => this.makePromiseRace(items)
    });

    this.globals.define('env', {
      type: 'function',
      value: (key: SeedValue) => {
        const keyStr = this.stringify(key);
        const allowedEnvKeys = /^(PATH|HOME|USER|LANG|TERM|SHELL|PWD|NODE_ENV|SEED_|PARTICLE_BENCH_)/;
        if (!allowedEnvKeys.test(keyStr)) {
          return { type: 'null', value: null };
        }
        const value = process.env[keyStr];
        return value ? { type: 'string', value } : { type: 'null', value: null };
      }
    });

    this.globals.define('exit', {
      type: 'function',
      value: (code?: SeedValue) => {
        process.exit(code ? code.value as number : 0);
      }
    });

    this.globals.define('args', {
      type: 'function',
      value: () => {
        return { type: 'array', value: process.argv.map(a => ({ type: 'string', value: a })) };
      }
    });

    this.globals.define('PI', {
      type: 'number',
      value: Math.PI
    });

    this.globals.define('E', {
      type: 'number',
      value: Math.E
    });

    this.globals.define('sin', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('sin() requires number');
        return { type: 'number', value: Math.sin(n.value as number) };
      }
    });

    this.globals.define('cos', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('cos() requires number');
        return { type: 'number', value: Math.cos(n.value as number) };
      }
    });

    this.globals.define('tan', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('tan() requires number');
        return { type: 'number', value: Math.tan(n.value as number) };
      }
    });

    this.globals.define('log', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('log() requires number');
        return { type: 'number', value: Math.log(n.value as number) };
      }
    });

    this.globals.define('exp', {
      type: 'function',
      value: (n: SeedValue) => {
        if (n.type !== 'number') throw new RuntimeError('exp() requires number');
        return { type: 'number', value: Math.exp(n.value as number) };
      }
    });

    this.globals.define('replace', {
      type: 'function',
      value: (str: SeedValue, search: SeedValue, replace: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('replace() requires string');
        return { type: 'string', value: str.value.replaceAll(search.value as string, replace.value as string) };
      }
    });

    this.globals.define('startsWith', {
      type: 'function',
      value: (str: SeedValue, prefix: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('startsWith() requires string');
        return { type: 'boolean', value: str.value.startsWith(prefix.value as string) };
      }
    });

    this.globals.define('endsWith', {
      type: 'function',
      value: (str: SeedValue, suffix: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('endsWith() requires string');
        return { type: 'boolean', value: str.value.endsWith(suffix.value as string) };
      }
    });

    this.globals.define('substring', {
      type: 'function',
      value: (str: SeedValue, start: SeedValue, end?: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('substring() requires string');
        return { type: 'string', value: str.value.substring(start.value as number, end?.value as number) };
      }
    });

    this.globals.define('charAt', {
      type: 'function',
      value: (str: SeedValue, index: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('charAt() requires string');
        const char = str.value.charAt(index.value as number);
        return { type: 'string', value: char };
      }
    });

    this.globals.define('codePointAt', {
      type: 'function',
      value: (str: SeedValue, index: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('codePointAt() requires string');
        const cp = str.value.codePointAt(index.value as number);
        return { type: 'number', value: cp ?? -1 };
      }
    });

    this.globals.define('fromCharCode', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        const chars = args.map(a => Number(a.value));
        return { type: 'string', value: String.fromCharCode(...chars) };
      }
    });

    this.globals.define('repeat', {
      type: 'function',
      value: (str: SeedValue, count: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('repeat() requires string');
        return { type: 'string', value: str.value.repeat(count.value as number) };
      }
    });

    this.globals.define('padStart', {
      type: 'function',
      value: (str: SeedValue, length: SeedValue, pad?: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('padStart() requires string');
        const padStr = pad ? pad.value as string : ' ';
        return { type: 'string', value: str.value.padStart(length.value as number, padStr) };
      }
    });

    this.globals.define('padEnd', {
      type: 'function',
      value: (str: SeedValue, length: SeedValue, pad?: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('padEnd() requires string');
        const padStr = pad ? pad.value as string : ' ';
        return { type: 'string', value: str.value.padEnd(length.value as number, padStr) };
      }
    });

    this.globals.define('find', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('find() requires array');
        if (fn.type !== 'function') throw new RuntimeError('find() requires function');
        const result = arr.value.find((item: SeedValue) => fn.value(item).value);
        return result || { type: 'null', value: null };
      }
    });

    this.globals.define('findIndex', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('findIndex() requires array');
        if (fn.type !== 'function') throw new RuntimeError('findIndex() requires function');
        const index = arr.value.findIndex((item: SeedValue) => fn.value(item).value);
        return { type: 'number', value: index };
      }
    });

    this.globals.define('every', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('every() requires array');
        if (fn.type !== 'function') throw new RuntimeError('every() requires function');
        return { type: 'boolean', value: arr.value.every((item: SeedValue) => fn.value(item).value) };
      }
    });

    this.globals.define('some', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('some() requires array');
        if (fn.type !== 'function') throw new RuntimeError('some() requires function');
        return { type: 'boolean', value: arr.value.some((item: SeedValue) => fn.value(item).value) };
      }
    });

    this.globals.define('includes', {
      type: 'function',
      value: (arr: SeedValue, item: SeedValue) => {
        if (arr.type === 'string') {
          return { type: 'boolean', value: arr.value.includes(String(item.value ?? '')) };
        }
        if (arr.type !== 'array') throw new RuntimeError('includes() requires array or string');
        return { type: 'boolean', value: arr.value.some((v: SeedValue) => this.isEqual(v, item)) };
      }
    });

    this.globals.define('flat', {
      type: 'function',
      value: (arr: SeedValue, depth?: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('flat() requires array');
        const d = depth ? depth.value as number : 1;
        const flatten = (a: SeedValue[], currentDepth: number): SeedValue[] => {
          if (currentDepth >= d) return a;
          return a.flatMap((item: SeedValue) => {
            if (item.type === 'array') {
              return flatten(item.value, currentDepth + 1);
            }
            return [item];
          });
        };
        return { type: 'array', value: flatten(arr.value, 0) };
      }
    });

    this.globals.define('fill', {
      type: 'function',
      value: (arr: SeedValue, value: SeedValue, start?: SeedValue, end?: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('fill() requires array');
        const result = [...arr.value];
        const s = start ? start.value as number : 0;
        const e = end ? end.value as number : result.length;
        for (let i = s; i < e; i++) {
          result[i] = value;
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('first', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('first() requires array');
        if (arr.value.length === 0) return { type: 'null', value: null };
        return arr.value[0];
      }
    });

    this.globals.define('last', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('last() requires array');
        if (arr.value.length === 0) return { type: 'null', value: null };
        return arr.value[arr.value.length - 1];
      }
    });

    this.globals.define('take', {
      type: 'function',
      value: (arr: SeedValue, n: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('take() requires array');
        return { type: 'array', value: arr.value.slice(0, n.value as number) };
      }
    });

    this.globals.define('drop', {
      type: 'function',
      value: (arr: SeedValue, n: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('drop() requires array');
        return { type: 'array', value: arr.value.slice(n.value as number) };
      }
    });

    this.globals.define('unique', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('unique() requires array');
        const seen = new Set<string>();
        const result: SeedValue[] = [];
        for (const item of arr.value) {
          const key = this.stringify(item);
          if (!seen.has(key)) {
            seen.add(key);
            result.push(item);
          }
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('count', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('count() requires array');
        if (fn.type !== 'function') throw new RuntimeError('count() requires function');
        let c = 0;
        for (const item of arr.value) {
          if (fn.value(item).value) c++;
        }
        return { type: 'number', value: c };
      }
    });

    this.globals.define('groupBy', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('groupBy() requires array');
        if (fn.type !== 'function') throw new RuntimeError('groupBy() requires function');
        const groups = new Map<string, SeedValue[]>();
        for (const item of arr.value) {
          const key = this.stringify(fn.value(item));
          if (!groups.has(key)) {
            groups.set(key, []);
          }
          groups.get(key)!.push(item);
        }
        const properties = new Map<string, SeedValue>();
        groups.forEach((value, key) => {
          properties.set(key, { type: 'array', value });
        });
        return { type: 'object', value: null, properties };
      }
    });

    this.globals.define('chunk', {
      type: 'function',
      value: (arr: SeedValue, size: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('chunk() requires array');
        const s = size.value as number;
        const result: SeedValue[] = [];
        for (let i = 0; i < arr.value.length; i += s) {
          result.push({ type: 'array', value: arr.value.slice(i, i + s) });
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('flatten', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('flatten() requires array');
        const result: SeedValue[] = [];
        const flatten = (items: SeedValue[]) => {
          for (const item of items) {
            if (item.type === 'array') {
              flatten(item.value);
            } else {
              result.push(item);
            }
          }
        };
        flatten(arr.value);
        return { type: 'array', value: result };
      }
    });

    this.globals.define('zip', {
      type: 'function',
      value: (...arrs: SeedValue[]) => {
        if (arrs.length === 0) return { type: 'array', value: [] };
        if (!arrs.every(a => a.type === 'array')) throw new RuntimeError('zip() requires arrays');
        const minLength = Math.min(...arrs.map(a => a.value.length));
        const result: SeedValue[] = [];
        for (let i = 0; i < minLength; i++) {
          result.push({ type: 'array', value: arrs.map(a => a.value[i]) });
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('unzip', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('unzip() requires array');
        if (arr.value.length === 0) return { type: 'array', value: [] };
        const first = arr.value[0];
        if (first.type !== 'array') throw new RuntimeError('unzip() requires array of arrays');
        const result: SeedValue[] = [];
        for (let i = 0; i < first.value.length; i++) {
          result.push({ type: 'array', value: arr.value.map((a: SeedValue) => (a.value as SeedValue[])[i]) });
        }
        return { type: 'array', value: result };
      }
    });

    // ========== 文件系统函数 ==========
    const fs = require('fs');

    this.globals.define('readFile', {
      type: 'function',
      value: (filePath: SeedValue) => {
        if (filePath.type !== 'string') throw new RuntimeError('readFile() requires string path');
        try {
          const content = fs.readFileSync(filePath.value as string, 'utf-8');
          return { type: 'string', value: content };
        } catch (e) {
          return { type: 'null', value: null };
        }
      }
    });

    this.globals.define('writeFile', {
      type: 'function',
      value: (filePath: SeedValue, content: SeedValue) => {
        if (filePath.type !== 'string') throw new RuntimeError('writeFile() requires string path');
        try {
          fs.writeFileSync(filePath.value as string, content.value as string, 'utf-8');
          return { type: 'boolean', value: true };
        } catch (e) {
          return { type: 'boolean', value: false };
        }
      }
    });

    // 二进制 IO：readFile/writeFile 走 UTF-8 文本，读不了也写不出任意字节。
    // 这两个按「0..255 数字数组」进出，用来处理 zip / 图片 / 字体等媒体。
    this.globals.define('readFileBytes', {
      type: 'function',
      value: (filePath: SeedValue) => {
        if (filePath.type !== 'string') throw new RuntimeError('readFileBytes() requires string path');
        try {
          const buf: Buffer = fs.readFileSync(filePath.value as string);
          const out: SeedValue[] = new Array(buf.length);
          for (let i = 0; i < buf.length; i++) {
            out[i] = { type: 'number', value: buf[i] };
          }
          return { type: 'array', value: out };
        } catch (e) {
          return { type: 'null', value: null };
        }
      }
    });

    this.globals.define('writeFileBytes', {
      type: 'function',
      value: (filePath: SeedValue, bytes: SeedValue) => {
        if (filePath.type !== 'string') throw new RuntimeError('writeFileBytes() requires string path');
        if (bytes.type !== 'array') throw new RuntimeError('writeFileBytes() requires an array of bytes (0..255)');
        const arr = bytes.value as SeedValue[];
        const buf = Buffer.allocUnsafe(arr.length);
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          if (!item || item.type !== 'number') {
            throw new RuntimeError('writeFileBytes() array must contain numbers only');
          }
          buf[i] = Number(item.value) & 0xff;
        }
        try {
          fs.writeFileSync(filePath.value as string, buf);
          return { type: 'boolean', value: true };
        } catch (e) {
          return { type: 'boolean', value: false };
        }
      }
    });

    this.globals.define('exists', {
      type: 'function',
      value: (filePath: SeedValue) => {
        if (filePath.type !== 'string') throw new RuntimeError('exists() requires string path');
        return { type: 'boolean', value: fs.existsSync(filePath.value as string) };
      }
    });

    this.globals.define('listDir', {
      type: 'function',
      value: (dirPath: SeedValue) => {
        if (dirPath.type !== 'string') throw new RuntimeError('listDir() requires string path');
        try {
          const files = fs.readdirSync(dirPath.value as string);
          return { type: 'array', value: files.map((f: string) => ({ type: 'string', value: f })) };
        } catch (e) {
          return { type: 'array', value: [] };
        }
      }
    });

    this.globals.define('isFile', {
      type: 'function',
      value: (filePath: SeedValue) => {
        if (filePath.type !== 'string') throw new RuntimeError('isFile() requires string path');
        try {
          return { type: 'boolean', value: fs.statSync(filePath.value as string).isFile() };
        } catch (e) {
          return { type: 'boolean', value: false };
        }
      }
    });

    this.globals.define('isDir', {
      type: 'function',
      value: (filePath: SeedValue) => {
        if (filePath.type !== 'string') throw new RuntimeError('isDir() requires string path');
        try {
          return { type: 'boolean', value: fs.statSync(filePath.value as string).isDirectory() };
        } catch (e) {
          return { type: 'boolean', value: false };
        }
      }
    });

    // ========== 类型转换与检查 ==========
    this.globals.define('toInt', {
      type: 'function',
      value: (val: SeedValue) => {
        return { type: 'number', value: parseInt(val.value as string, 10) || 0 };
      }
    });

    this.globals.define('toFloat', {
      type: 'function',
      value: (val: SeedValue) => {
        return { type: 'number', value: parseFloat(val.value as string) || 0.0 };
      }
    });

    this.globals.define('toBool', {
      type: 'function',
      value: (val: SeedValue) => {
        return { type: 'boolean', value: !!val.value };
      }
    });

    // ========== 进制转换 ==========
    this.globals.define('toBinary', {
      type: 'function',
      value: (val: SeedValue) => {
        const num = val.type === 'number' ? val.value : parseInt(String(val.value), 10);
        return { type: 'string', value: '0b' + (num >>> 0).toString(2) };
      }
    });

    this.globals.define('toOctal', {
      type: 'function',
      value: (val: SeedValue) => {
        const num = val.type === 'number' ? val.value : parseInt(String(val.value), 10);
        return { type: 'string', value: '0o' + (num >>> 0).toString(8) };
      }
    });

    this.globals.define('toHex', {
      type: 'function',
      value: (val: SeedValue) => {
        const num = val.type === 'number' ? val.value : parseInt(String(val.value), 10);
        return { type: 'string', value: '0x' + (num >>> 0).toString(16).toUpperCase() };
      }
    });

    this.globals.define('parseBase', {
      type: 'function',
      value: (str: SeedValue, base: SeedValue) => {
        const baseNum = base.value as number;
        if (baseNum < 2 || baseNum > 36) {
          throw new RuntimeError('Base must be between 2 and 36');
        }
        return { type: 'number', value: parseInt(str.value as string, baseNum) };
      }
    });

    this.globals.define('formatBase', {
      type: 'function',
      value: (num: SeedValue, base: SeedValue) => {
        const baseNum = base.value as number;
        if (baseNum < 2 || baseNum > 36) {
          throw new RuntimeError('Base must be between 2 and 36');
        }
        return { type: 'string', value: (num.value >>> 0).toString(baseNum).toUpperCase() };
      }
    });

    // ========== 异步编程支持 ==========
    /**
     * `Promise` 命名空间（规范 §7.5）：`Promise.resolve / reject / all / race`。
     * 小写 `promise / resolve / reject / all / race` 作为兼容别名保留。
     */
    const promiseNamespace: SeedValue = { type: 'object', value: null, properties: new Map() };
    promiseNamespace.properties!.set('resolve', {
      type: 'function',
      value: (value: SeedValue) => this.makeResolvedPromise(value)
    });
    promiseNamespace.properties!.set('reject', {
      type: 'function',
      value: (error: SeedValue) => this.makeRejectedPromise(error)
    });
    promiseNamespace.properties!.set('all', {
      type: 'function',
      value: (items: SeedValue) => this.makePromiseAll(items)
    });
    promiseNamespace.properties!.set('race', {
      type: 'function',
      value: (items: SeedValue) => this.makePromiseRace(items)
    });
    this.globals.define('Promise', promiseNamespace);

    this.globals.define('promise', {
      type: 'function',
      value: (executor: SeedValue) => this.makeExecutorPromise(executor)
    });

    this.globals.define('resolve', {
      type: 'function',
      value: (value: SeedValue) => this.makeResolvedPromise(value)
    });

    this.globals.define('reject', {
      type: 'function',
      value: (error: SeedValue) => this.makeRejectedPromise(error)
    });

    // ========== 正则表达式函数 ==========
    this.globals.define('regexMatch', {
      type: 'function',
      value: (str: SeedValue, pattern: SeedValue) => {
        if (str.type !== 'string' || pattern.type !== 'string') throw new RuntimeError('regexMatch() requires strings');
        try {
          const regex = new RegExp(pattern.value as string, 'g');
          const matches = [...str.value.matchAll(regex)];
          return { type: 'array', value: matches.map((m: RegExpMatchArray) => ({ type: 'string', value: m[0] })) };
        } catch (e) {
          return { type: 'array', value: [] };
        }
      }
    });

    this.globals.define('regexTest', {
      type: 'function',
      value: (str: SeedValue, pattern: SeedValue) => {
        if (str.type !== 'string' || pattern.type !== 'string') throw new RuntimeError('regexTest() requires strings');
        try {
          const regex = new RegExp(pattern.value as string);
          return { type: 'boolean', value: regex.test(str.value as string) };
        } catch (e) {
          return { type: 'boolean', value: false };
        }
      }
    });

    this.globals.define('regexReplace', {
      type: 'function',
      value: (str: SeedValue, pattern: SeedValue, replacement: SeedValue) => {
        if (str.type !== 'string' || pattern.type !== 'string' || replacement.type !== 'string') throw new RuntimeError('regexReplace() requires strings');
        try {
          const regex = new RegExp(pattern.value as string, 'g');
          return { type: 'string', value: str.value.replace(regex, replacement.value as string) };
        } catch (e) {
          return str;
        }
      }
    });

    this.globals.define('regexSplit', {
      type: 'function',
      value: (str: SeedValue, pattern: SeedValue) => {
        if (str.type !== 'string' || pattern.type !== 'string') throw new RuntimeError('regexSplit() requires strings');
        try {
          const regex = new RegExp(pattern.value as string);
          const parts = str.value.split(regex);
          return { type: 'array', value: parts.map((p: string) => ({ type: 'string', value: p })) };
        } catch (e) {
          return { type: 'array', value: [{ type: 'string', value: str.value }] };
        }
      }
    });

    // ========== 日期时间函数 ==========
    this.globals.define('date', {
      type: 'function',
      value: (...args: SeedValue[]) => {
        let d: Date;
        if (args.length === 0) {
          d = new Date();
        } else if (args.length === 1 && args[0].type === 'string') {
          d = new Date(args[0].value as string);
        } else if (args.length >= 3) {
          d = new Date(
            args[0].value as number,
            (args[1].value as number) - 1,
            args[2].value as number,
            args[3] ? args[3].value as number : 0,
            args[4] ? args[4].value as number : 0,
            args[5] ? args[5].value as number : 0
          );
        } else {
          d = new Date();
        }

        const properties = new Map<string, SeedValue>();
        properties.set('year', { type: 'number', value: d.getFullYear() });
        properties.set('month', { type: 'number', value: d.getMonth() + 1 });
        properties.set('day', { type: 'number', value: d.getDate() });
        properties.set('hours', { type: 'number', value: d.getHours() });
        properties.set('minutes', { type: 'number', value: d.getMinutes() });
        properties.set('seconds', { type: 'number', value: d.getSeconds() });
        properties.set('milliseconds', { type: 'number', value: d.getMilliseconds() });
        properties.set('weekday', { type: 'number', value: d.getDay() });
        properties.set('timestamp', { type: 'number', value: d.getTime() });
        properties.set('toISOString', {
          type: 'function',
          value: () => ({ type: 'string', value: d.toISOString() })
        });
        properties.set('toLocaleString', {
          type: 'function',
          value: () => ({ type: 'string', value: d.toLocaleString() })
        });
        properties.set('format', {
          type: 'function',
          value: (fmt: SeedValue) => {
            const formatStr = fmt.value as string;
            let result = formatStr
              .replace('YYYY', String(d.getFullYear()))
              .replace('MM', String(d.getMonth() + 1).padStart(2, '0'))
              .replace('DD', String(d.getDate()).padStart(2, '0'))
              .replace('HH', String(d.getHours()).padStart(2, '0'))
              .replace('mm', String(d.getMinutes()).padStart(2, '0'))
              .replace('ss', String(d.getSeconds()).padStart(2, '0'));
            return { type: 'string', value: result };
          }
        });

        return { type: 'object', value: null, properties };
      }
    });

    this.globals.define('dateFormat', {
      type: 'function',
      value: (d: SeedValue, fmt: SeedValue) => {
        if (d.type !== 'object') throw new RuntimeError('dateFormat() requires date object');
        const formatFn = d.properties?.get('format');
        if (formatFn && formatFn.type === 'function') {
          return formatFn.value(fmt);
        }
        return { type: 'string', value: '' };
      }
    });

    // ========== 更多工具函数 ==========
    this.globals.define('deepClone', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        if (val.type === 'null' || val.type === 'undefined') return val;
        if (val.type === 'number' || val.type === 'boolean' || val.type === 'string') return val;
        if (val.type === 'array') {
          return { type: 'array', value: val.value.map((item: SeedValue) => this.deepClone(item)) };
        }
        if (val.type === 'object') {
          const newProps = new Map<string, SeedValue>();
          val.properties?.forEach((v, k) => newProps.set(k, this.deepClone(v)));
          return { type: 'object', value: null, properties: newProps };
        }
        return val;
      }
    });

    this.globals.define('deepMerge', {
      type: 'function',
      value: (target: SeedValue, ...sources: SeedValue[]): SeedValue => {
        if (target.type !== 'object') throw new RuntimeError('deepMerge() requires objects');
        const result = this.deepClone(target);
        for (const source of sources) {
          if (source.type !== 'object') continue;
          source.properties?.forEach((value, key) => {
            if (result.properties!.has(key)) {
              const existing = result.properties!.get(key)!;
              if (existing.type === 'object' && value.type === 'object') {
                result.properties!.set(key, this.deepMerge(existing, value));
              } else {
                result.properties!.set(key, this.deepClone(value));
              }
            } else {
              result.properties!.set(key, this.deepClone(value));
            }
          });
        }
        return result;
      }
    });

    this.globals.define('isEmpty', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        if (val.type === 'null' || val.type === 'undefined') return { type: 'boolean', value: true };
        if (val.type === 'string') return { type: 'boolean', value: (val.value as string).length === 0 };
        if (val.type === 'array') return { type: 'boolean', value: val.value.length === 0 };
        if (val.type === 'object') return { type: 'boolean', value: (val.properties?.size || 0) === 0 };
        return { type: 'boolean', value: false };
      }
    });

    this.globals.define('isNil', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        return { type: 'boolean', value: val.type === 'null' || val.type === 'undefined' };
      }
    });

    this.globals.define('isArray', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        return { type: 'boolean', value: val.type === 'array' };
      }
    });

    this.globals.define('isObject', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        return { type: 'boolean', value: val.type === 'object' };
      }
    });

    this.globals.define('isFunction', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        return { type: 'boolean', value: val.type === 'function' };
      }
    });

    this.globals.define('isString', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        return { type: 'boolean', value: val.type === 'string' };
      }
    });

    this.globals.define('isNumber', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        return { type: 'boolean', value: val.type === 'number' };
      }
    });

    this.globals.define('capitalize', {
      type: 'function',
      value: (str: SeedValue): SeedValue => {
        if (str.type !== 'string') throw new RuntimeError('capitalize() requires string');
        const s = str.value as string;
        return { type: 'string', value: s.charAt(0).toUpperCase() + s.slice(1) };
      }
    });

    this.globals.define('decapitalize', {
      type: 'function',
      value: (str: SeedValue): SeedValue => {
        if (str.type !== 'string') throw new RuntimeError('decapitalize() requires string');
        const s = str.value as string;
        return { type: 'string', value: s.charAt(0).toLowerCase() + s.slice(1) };
      }
    });

    this.globals.define('camelCase', {
      type: 'function',
      value: (str: SeedValue): SeedValue => {
        if (str.type !== 'string') throw new RuntimeError('camelCase() requires string');
        return { type: 'string', value: (str.value as string).replace(/[-_\s]+(.)?/g, (_, c) => c ? c.toUpperCase() : '') };
      }
    });

    this.globals.define('kebabCase', {
      type: 'function',
      value: (str: SeedValue): SeedValue => {
        if (str.type !== 'string') throw new RuntimeError('kebabCase() requires string');
        return { type: 'string', value: (str.value as string).replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase() };
      }
    });

    this.globals.define('snakeCase', {
      type: 'function',
      value: (str: SeedValue): SeedValue => {
        if (str.type !== 'string') throw new RuntimeError('snakeCase() requires string');
        return { type: 'string', value: (str.value as string).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase() };
      }
    });

    this.globals.define('truncate', {
      type: 'function',
      value: (str: SeedValue, length: SeedValue, suffix?: SeedValue): SeedValue => {
        if (str.type !== 'string') throw new RuntimeError('truncate() requires string');
        const s = str.value as string;
        const len = length.value as number;
        const suf = suffix ? suffix.value as string : '...';
        if (s.length <= len) return str;
        return { type: 'string', value: s.slice(0, len - suf.length) + suf };
      }
    });

    this.globals.define('template', {
      type: 'function',
      value: (str: SeedValue, data: SeedValue): SeedValue => {
        if (str.type !== 'string') throw new RuntimeError('template() requires string');
        if (data.type !== 'object') throw new RuntimeError('template() requires object for data');
        let result = str.value as string;
        data.properties?.forEach((value, key) => {
          const placeholder = '{' + key + '}';
          result = result.replace(new RegExp(placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), this.stringify(value));
        });
        return { type: 'string', value: result };
      }
    });

    this.globals.define('sample', {
      type: 'function',
      value: (arr: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('sample() requires array');
        if (arr.value.length === 0) return { type: 'null', value: null };
        return arr.value[Math.floor(Math.random() * arr.value.length)];
      }
    });

    this.globals.define('shuffle', {
      type: 'function',
      value: (arr: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('shuffle() requires array');
        const result = [...arr.value];
        for (let i = result.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [result[i], result[j]] = [result[j], result[i]];
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('difference', {
      type: 'function',
      value: (arr1: SeedValue, arr2: SeedValue): SeedValue => {
        if (arr1.type !== 'array' || arr2.type !== 'array') throw new RuntimeError('difference() requires arrays');
        const set2 = new Set(arr2.value.map((v: SeedValue) => this.stringify(v)));
        return { type: 'array', value: arr1.value.filter((v: SeedValue) => !set2.has(this.stringify(v))) };
      }
    });

    this.globals.define('intersection', {
      type: 'function',
      value: (arr1: SeedValue, arr2: SeedValue): SeedValue => {
        if (arr1.type !== 'array' || arr2.type !== 'array') throw new RuntimeError('intersection() requires arrays');
        const set2 = new Set(arr2.value.map((v: SeedValue) => this.stringify(v)));
        return { type: 'array', value: arr1.value.filter((v: SeedValue) => set2.has(this.stringify(v))) };
      }
    });

    this.globals.define('union', {
      type: 'function',
      value: (arr1: SeedValue, arr2: SeedValue): SeedValue => {
        if (arr1.type !== 'array' || arr2.type !== 'array') throw new RuntimeError('union() requires arrays');
        const seen = new Set<string>();
        const result: SeedValue[] = [];
        for (const item of [...arr1.value, ...arr2.value]) {
          const key = this.stringify(item);
          if (!seen.has(key)) {
            seen.add(key);
            result.push(item);
          }
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('without', {
      type: 'function',
      value: (arr: SeedValue, ...values: SeedValue[]): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('without() requires array');
        const excludeSet = new Set(values.map(v => this.stringify(v)));
        return { type: 'array', value: arr.value.filter((v: SeedValue) => !excludeSet.has(this.stringify(v))) };
      }
    });

    this.globals.define('xor', {
      type: 'function',
      value: (arr1: SeedValue, arr2: SeedValue): SeedValue => {
        if (arr1.type !== 'array' || arr2.type !== 'array') throw new RuntimeError('xor() requires arrays');
        const set1 = new Set(arr1.value.map((v: SeedValue) => this.stringify(v)));
        const set2 = new Set(arr2.value.map((v: SeedValue) => this.stringify(v)));
        const result: SeedValue[] = [];
        for (const item of arr1.value) {
          if (!set2.has(this.stringify(item))) result.push(item);
        }
        for (const item of arr2.value) {
          if (!set1.has(this.stringify(item))) result.push(item);
        }
        return { type: 'array', value: result };
      }
    });

    this.globals.define('partition', {
      type: 'function',
      value: (arr: SeedValue, fn: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('partition() requires array');
        if (fn.type !== 'function') throw new RuntimeError('partition() requires function');
        const truthy: SeedValue[] = [];
        const falsy: SeedValue[] = [];
        for (const item of arr.value) {
          if (fn.value(item).value) {
            truthy.push(item);
          } else {
            falsy.push(item);
          }
        }
        return { type: 'array', value: [{ type: 'array', value: truthy }, { type: 'array', value: falsy }] };
      }
    });

    this.globals.define('compact', {
      type: 'function',
      value: (arr: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('compact() requires array');
        return { type: 'array', value: arr.value.filter((v: SeedValue) => v.type !== 'null' && v.type !== 'undefined') };
      }
    });

    this.globals.define('flattenDeep', {
      type: 'function',
      value: (arr: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('flattenDeep() requires array');
        const result: SeedValue[] = [];
        const seen = new Set<SeedValue>();
        const flatten = (items: SeedValue[], depth: number) => {
          for (const item of items) {
            if (item.type === 'array' && depth > 0) {
              if (seen.has(item)) continue;
              seen.add(item);
              flatten(item.value, depth - 1);
            } else {
              result.push(item);
            }
          }
        };
        flatten(arr.value, Infinity);
        return { type: 'array', value: result };
      }
    });

    this.globals.define('sortBy', {
      type: 'function',
      value: (arr: SeedValue, fn?: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('sortBy() requires array');
        const sorted = [...arr.value];
        if (fn && fn.type === 'function') {
          sorted.sort((a: SeedValue, b: SeedValue) => {
            const fa = fn.value(a);
            const fb = fn.value(b);
            if (fa.type === 'number' && fb.type === 'number') return (fa.value as number) - (fb.value as number);
            if (fa.type === 'string' && fb.type === 'string') return (fa.value as string).localeCompare(fb.value as string);
            return 0;
          });
        } else {
          sorted.sort((a: SeedValue, b: SeedValue) => {
            if (a.type === 'number' && b.type === 'number') return (a.value as number) - (b.value as number);
            if (a.type === 'string' && b.type === 'string') return (a.value as string).localeCompare(b.value as string);
            return 0;
          });
        }
        return { type: 'array', value: sorted };
      }
    });

    this.globals.define('groupBy', {
      type: 'function',
      value: (arr: SeedValue, keyOrFn: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('groupBy() requires array');
        const groups = new Map<string, SeedValue[]>();
        for (const item of arr.value) {
          let groupKey: string;
          if (keyOrFn.type === 'function') {
            groupKey = this.stringify(keyOrFn.value(item));
          } else if (keyOrFn.type === 'string') {
            groupKey = item.type === 'object' ? this.stringify(item.properties?.get(keyOrFn.value as string)) : this.stringify(item);
          } else {
            groupKey = this.stringify(item);
          }
          if (!groups.has(groupKey)) groups.set(groupKey, []);
          groups.get(groupKey)!.push(item);
        }
        const properties = new Map<string, SeedValue>();
        groups.forEach((value, key) => {
          properties.set(key, { type: 'array', value });
        });
        return { type: 'object', value: null, properties };
      }
    });

    this.globals.define('keyBy', {
      type: 'function',
      value: (arr: SeedValue, keyOrFn: SeedValue): SeedValue => {
        if (arr.type !== 'array') throw new RuntimeError('keyBy() requires array');
        const result = new Map<string, SeedValue>();
        for (const item of arr.value) {
          let objKey: string;
          if (keyOrFn.type === 'function') {
            objKey = this.stringify(keyOrFn.value(item));
          } else if (keyOrFn.type === 'string') {
            objKey = item.type === 'object' ? this.stringify(item.properties?.get(keyOrFn.value as string)) : this.stringify(item);
          } else {
            objKey = this.stringify(item);
          }
          result.set(objKey, item);
        }
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('invert', {
      type: 'function',
      value: (obj: SeedValue): SeedValue => {
        if (obj.type !== 'object') throw new RuntimeError('invert() requires object');
        const result = new Map<string, SeedValue>();
        obj.properties?.forEach((value, key) => {
          result.set(this.stringify(value), { type: 'string', value: key });
        });
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('remapValues', {
      type: 'function',
      value: (obj: SeedValue, fn: SeedValue): SeedValue => {
        if (obj.type !== 'object') throw new RuntimeError('mapValues() requires object');
        if (fn.type !== 'function') throw new RuntimeError('mapValues() requires function');
        const result = new Map<string, SeedValue>();
        obj.properties?.forEach((value, key) => {
          result.set(key, fn.value(value));
        });
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('remapKeys', {
      type: 'function',
      value: (obj: SeedValue, fn: SeedValue): SeedValue => {
        if (obj.type !== 'object') throw new RuntimeError('mapKeys() requires object');
        if (fn.type !== 'function') throw new RuntimeError('mapKeys() requires function');
        const result = new Map<string, SeedValue>();
        obj.properties?.forEach((value, key) => {
          const newKey = fn.value({ type: 'string', value: key }).value as string;
          result.set(newKey, value);
        });
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('omitBy', {
      type: 'function',
      value: (obj: SeedValue, fn: SeedValue): SeedValue => {
        if (obj.type !== 'object') throw new RuntimeError('omitBy() requires object');
        if (fn.type !== 'function') throw new RuntimeError('omitBy() requires function');
        const result = new Map<string, SeedValue>();
        obj.properties?.forEach((value, key) => {
          if (!fn.value(value).value) {
            result.set(key, value);
          }
        });
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('pickBy', {
      type: 'function',
      value: (obj: SeedValue, fn: SeedValue): SeedValue => {
        if (obj.type !== 'object') throw new RuntimeError('pickBy() requires object');
        if (fn.type !== 'function') throw new RuntimeError('pickBy() requires function');
        const result = new Map<string, SeedValue>();
        obj.properties?.forEach((value, key) => {
          if (fn.value(value).value) {
            result.set(key, value);
          }
        });
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('toPairs', {
      type: 'function',
      value: (obj: SeedValue): SeedValue => {
        if (obj.type !== 'object') throw new RuntimeError('toPairs() requires object');
        const pairs: SeedValue[] = [];
        obj.properties?.forEach((value, key) => {
          pairs.push({ type: 'array', value: [{ type: 'string', value: key }, value] });
        });
        return { type: 'array', value: pairs };
      }
    });

    this.globals.define('fromPairs', {
      type: 'function',
      value: (pairs: SeedValue): SeedValue => {
        if (pairs.type !== 'array') throw new RuntimeError('fromPairs() requires array');
        const result = new Map<string, SeedValue>();
        for (const pair of pairs.value) {
          if (pair.type === 'array' && pair.value.length >= 2) {
            result.set(pair.value[0].value as string, pair.value[1]);
          }
        }
        return { type: 'object', value: null, properties: result };
      }
    });

    this.globals.define('hasPath', {
      type: 'function',
      value: (obj: SeedValue, path: SeedValue): SeedValue => {
        if (obj.type !== 'object') return { type: 'boolean', value: false };
        if (path.type !== 'string') throw new RuntimeError('hasPath() requires string path');
        const keys = (path.value as string).split('.');
        let current: SeedValue | undefined = obj;
        for (const key of keys) {
          if (!current || current.type !== 'object' || !current.properties?.has(key)) {
            return { type: 'boolean', value: false };
          }
          current = current.properties.get(key);
        }
        return { type: 'boolean', value: true };
      }
    });

    this.globals.define('getPath', {
      type: 'function',
      value: (obj: SeedValue, path: SeedValue, defaultValue?: SeedValue): SeedValue => {
        if (obj.type !== 'object') return defaultValue || { type: 'null', value: null };
        if (path.type !== 'string') throw new RuntimeError('getPath() requires string path');
        const keys = (path.value as string).split('.');
        let current: SeedValue | undefined = obj;
        for (const key of keys) {
          if (!current || current.type !== 'object' || !current.properties?.has(key)) {
            return defaultValue || { type: 'null', value: null };
          }
          current = current.properties.get(key);
        }
        return current || defaultValue || { type: 'null', value: null };
      }
    });

    this.globals.define('setPath', {
      type: 'function',
      value: (obj: SeedValue, path: SeedValue, value: SeedValue): SeedValue => {
        if (obj.type !== 'object') throw new RuntimeError('setPath() requires object');
        if (path.type !== 'string') throw new RuntimeError('setPath() requires string path');
        const keys = (path.value as string).split('.');
        let current = obj;
        for (let i = 0; i < keys.length - 1; i++) {
          const key = keys[i];
          if (!current.properties?.has(key) || current.properties.get(key)?.type !== 'object') {
            current.properties!.set(key, { type: 'object', value: null, properties: new Map() });
          }
          current = current.properties!.get(key)!;
        }
        current.properties!.set(keys[keys.length - 1], value);
        return obj;
      }
    });

    this.globals.define('once', {
      type: 'function',
      value: (fn: SeedValue): SeedValue => {
        if (fn.type !== 'function') throw new RuntimeError('once() requires function');
        let called = false;
        let cachedResult: SeedValue | null = null;
        return {
          type: 'function',
          value: (...args: SeedValue[]) => {
            if (called) return cachedResult!;
            called = true;
            cachedResult = fn.value(...args);
            return cachedResult;
          }
        };
      }
    });

    this.globals.define('after', {
      type: 'function',
      value: (n: SeedValue, fn: SeedValue): SeedValue => {
        if (n.type !== 'number') throw new RuntimeError('after() requires number');
        if (fn.type !== 'function') throw new RuntimeError('after() requires function');
        let count = 0;
        return {
          type: 'function',
          value: (...args: SeedValue[]) => {
            count++;
            if (count >= n.value) return fn.value(...args);
            return { type: 'null', value: null };
          }
        };
      }
    });

    this.globals.define('before', {
      type: 'function',
      value: (n: SeedValue, fn: SeedValue): SeedValue => {
        if (n.type !== 'number') throw new RuntimeError('before() requires number');
        if (fn.type !== 'function') throw new RuntimeError('before() requires function');
        let count = 0;
        return {
          type: 'function',
          value: (...args: SeedValue[]) => {
            count++;
            if (count < n.value) return fn.value(...args);
            return { type: 'null', value: null };
          }
        };
      }
    });

    this.globals.define('wrap', {
      type: 'function',
      value: (fn: SeedValue, wrapper: SeedValue): SeedValue => {
        if (fn.type !== 'function') throw new RuntimeError('wrap() requires function');
        if (wrapper.type !== 'function') throw new RuntimeError('wrap() requires wrapper function');
        return {
          type: 'function',
          value: (...args: SeedValue[]) => wrapper.value(fn, ...args)
        };
      }
    });

    this.globals.define('negate', {
      type: 'function',
      value: (fn: SeedValue): SeedValue => {
        if (fn.type !== 'function') throw new RuntimeError('negate() requires function');
        return {
          type: 'function',
          value: (...args: SeedValue[]) => ({
            type: 'boolean',
            value: !fn.value(...args).value
          })
        };
      }
    });

    this.globals.define('constant', {
      type: 'function',
      value: (val: SeedValue): SeedValue => {
        return {
          type: 'function',
          value: () => val
        };
      }
    });

    this.globals.define('times', {
      type: 'function',
      value: (n: SeedValue, fn: SeedValue): SeedValue => {
        if (n.type !== 'number') throw new RuntimeError('times() requires number');
        if (fn.type !== 'function') throw new RuntimeError('times() requires function');
        const results: SeedValue[] = [];
        for (let i = 0; i < n.value; i++) {
          results.push(fn.value({ type: 'number', value: i }));
        }
        return { type: 'array', value: results };
      }
    });

    this.globals.define('randomInt', {
      type: 'function',
      value: (min: SeedValue, max: SeedValue): SeedValue => {
        return { type: 'number', value: Math.floor(Math.random() * ((max.value as number) - (min.value as number) + 1)) + (min.value as number) };
      }
    });

    this.globals.define('clamp', {
      type: 'function',
      value: (num: SeedValue, min: SeedValue, max: SeedValue): SeedValue => {
        const val = num.value as number;
        const minVal = min.value as number;
        const maxVal = max.value as number;
        return { type: 'number', value: Math.min(Math.max(val, minVal), maxVal) };
      }
    });

    this.globals.define('inRange', {
      type: 'function',
      value: (num: SeedValue, start: SeedValue, end?: SeedValue): SeedValue => {
        const val = num.value as number;
        const startVal = start.value as number;
        const endVal = end ? end.value as number : startVal;
        if (end === undefined) {
          return { type: 'boolean', value: val >= 0 && val < startVal };
        }
        if (startVal <= endVal) {
          return { type: 'boolean', value: val >= startVal && val < endVal };
        }
        return { type: 'boolean', value: val >= endVal && val < startVal };
      }
    });

    /**
     * **P2：补齐解释器缺失的常用内置**（CLC / VM 已有，解释器没有）。
     *
     * 这些名字在 `tools/diff-engines.js --clc` 里被归为
     * `interp-builtin-gap`（解释器报 `Undefined variable`、CLC 正常）。
     * 一并补齐后，数组/字符串的**方法式**调用（`arr.pop()` / `s.replaceAll()`）
     * 也能复用同一份实现（见 `evaluateCall` 的接收者分派）。
     */
    const lenientNumber = (v: SeedValue | undefined): number => {
      if (!v) return 0;
      if (v.type === 'number') return v.value as number;
      if (v.type === 'boolean') return v.value ? 1 : 0;
      if (v.type === 'string') {
        const n = Number(v.value);
        return Number.isFinite(n) ? n : 0;
      }
      return 0;
    };

    this.globals.define('sum', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') return { type: 'number', value: 0 };
        let total = 0;
        for (const item of arr.value) total += lenientNumber(item);
        return { type: 'number', value: total };
      }
    });

    this.globals.define('avg', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array' || arr.value.length === 0) return { type: 'number', value: 0 };
        let total = 0;
        for (const item of arr.value) total += lenientNumber(item);
        return { type: 'number', value: total / arr.value.length };
      }
    });

    /** 空数组返回 null（与 CLC 的 `sl_v_pop` / VM 的宽松出参对齐）。 */
    this.globals.define('pop', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('pop() requires array');
        if (arr.value.length === 0) return { type: 'null', value: null };
        return arr.value.pop() as SeedValue;
      }
    });

    this.globals.define('shift', {
      type: 'function',
      value: (arr: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('shift() requires array');
        if (arr.value.length === 0) return { type: 'null', value: null };
        return arr.value.shift() as SeedValue;
      }
    });

    /**
     * `unshift` 按 CLC 语义**原地前插**、返回 null。
     * （VM 侧返回新数组且不改原数组，属于两引擎既有分歧；语料未使用其返回值。）
     */
    this.globals.define('unshift', {
      type: 'function',
      value: (arr: SeedValue, item: SeedValue) => {
        if (arr.type !== 'array') throw new RuntimeError('unshift() requires array');
        arr.value.unshift(item);
        return { type: 'null', value: null };
      }
    });

    this.globals.define('lastIndexOf', {
      type: 'function',
      value: (target: SeedValue, item: SeedValue) => {
        if (target.type === 'string') {
          return { type: 'number', value: target.value.lastIndexOf(String(item.value ?? '')) };
        }
        if (target.type !== 'array') throw new RuntimeError('lastIndexOf() requires array or string');
        for (let i = target.value.length - 1; i >= 0; i--) {
          if (this.isEqual(target.value[i], item)) return { type: 'number', value: i };
        }
        return { type: 'number', value: -1 };
      }
    });

    /** 容量只影响内存布局，语义上就是空数组。 */
    this.globals.define('withCapacity', {
      type: 'function',
      value: (_n: SeedValue) => ({ type: 'array', value: [] })
    });

    this.globals.define('reserve', {
      type: 'function',
      value: (arr: SeedValue, _n: SeedValue) => arr
    });

    this.globals.define('replaceAll', {
      type: 'function',
      value: (str: SeedValue, search: SeedValue, replacement: SeedValue) => {
        if (str.type !== 'string') throw new RuntimeError('replaceAll() requires string');
        return {
          type: 'string',
          value: str.value.split(String(search.value ?? '')).join(String(replacement.value ?? ''))
        };
      }
    });

    /**
     * `format(template, args)`：CLC 的 `sl_format` 约定第二参是数组、
     * 占位符为 `{}`；VM 的 `format` 用 `$n`。两者都支持，`{}` 优先。
     */
    this.globals.define('format', {
      type: 'function',
      value: (template: SeedValue, ...rest: SeedValue[]) => {
        if (template.type !== 'string') throw new RuntimeError('format() requires string template');
        const values: SeedValue[] = (rest.length === 1 && rest[0].type === 'array')
          ? rest[0].value
          : rest;
        const text = template.value as string;
        let out = '';
        let next = 0;
        for (let i = 0; i < text.length; i++) {
          if (text[i] === '{' && text[i + 1] === '}') {
            const v = values[next++];
            if (v !== undefined) {
              if (v.type === 'number' && !Number.isInteger(v.value)) {
                out += (v.value as number).toFixed(6);
              } else {
                out += this.stringify(v);
              }
            }
            i++;
          } else {
            out += text[i];
          }
        }
        if (out.includes('$')) {
          out = out.replace(/\$(\d+)/g, (_m, d: string) => {
            const v = values[Number(d) - 1];
            return v === undefined ? '' : this.stringify(v);
          });
        }
        return { type: 'string', value: out };
      }
    });

    this.globals.define('int', {
      type: 'function',
      value: (val: SeedValue) => {
        if (val.type === 'number') return { type: 'number', value: Math.trunc(val.value as number) };
        return { type: 'number', value: parseInt(String(val.value ?? ''), 10) || 0 };
      }
    });

    this.globals.define('float', {
      type: 'function',
      value: (val: SeedValue) => {
        if (val.type === 'number') return { type: 'number', value: val.value as number };
        return { type: 'number', value: parseFloat(String(val.value ?? '')) || 0 };
      }
    });

    this.globals.define('isMap', {
      type: 'function',
      value: (val: SeedValue) => ({ type: 'boolean', value: val.type === 'map' })
    });

    this.globals.define('mkdir', {
      type: 'function',
      value: (dirPath: SeedValue) => {
        try {
          fs.mkdirSync(String(dirPath.value));
          return { type: 'number', value: 1 };
        } catch {
          return { type: 'number', value: 0 };
        }
      }
    });

    this.globals.define('remove', {
      type: 'function',
      value: (filePath: SeedValue) => {
        const p = String(filePath.value);
        try {
          fs.unlinkSync(p);
          return { type: 'number', value: 1 };
        } catch {
          try {
            fs.rmdirSync(p);
            return { type: 'number', value: 1 };
          } catch {
            return { type: 'number', value: 0 };
          }
        }
      }
    });

    this.globals.define('getEnv', {
      type: 'function',
      value: (name: SeedValue) => ({
        type: 'string',
        value: process.env[String(name.value)] ?? ''
      })
    });

    this.globals.define('setEnv', {
      type: 'function',
      value: (name: SeedValue, val: SeedValue) => {
        process.env[String(name.value)] = String(val.value ?? '');
        return { type: 'number', value: 1 };
      }
    });

    // ========== 矩阵内置（与 VM 的 matrix.js 同语义：数组的数组） ==========
    const matrixDims = (m: SeedValue, name: string): { rows: number; cols: number } => {
      if (m.type !== 'array' || m.value.length === 0 || m.value[0].type !== 'array') {
        throw new RuntimeError(`${name}() requires a non-empty 2D array`);
      }
      const cols = m.value[0].value.length;
      for (const row of m.value) {
        if (row.type !== 'array' || row.value.length !== cols) {
          throw new RuntimeError(`${name}() requires a rectangular 2D array`);
        }
      }
      return { rows: m.value.length, cols };
    };
    const matrixRow = (vals: number[]): SeedValue => ({
      type: 'array',
      value: vals.map(v => ({ type: 'number', value: v }))
    });
    const matrixNumber = (v: SeedValue): number => {
      if (v.type === 'number') return v.value as number;
      if (v.type === 'string') return Number(v.value) || 0;
      if (v.type === 'boolean') return v.value ? 1 : 0;
      return 0;
    };

    this.globals.define('matAdd', {
      type: 'function',
      value: (a: SeedValue, b: SeedValue) => {
        const da = matrixDims(a, 'matAdd');
        const db = matrixDims(b, 'matAdd');
        if (da.rows !== db.rows || da.cols !== db.cols) {
          throw new RuntimeError('matAdd() dimension mismatch');
        }
        const rows: SeedValue[] = [];
        for (let i = 0; i < da.rows; i++) {
          const vals: number[] = [];
          for (let j = 0; j < da.cols; j++) {
            vals.push(matrixNumber(a.value[i].value[j]) + matrixNumber(b.value[i].value[j]));
          }
          rows.push(matrixRow(vals));
        }
        return { type: 'array', value: rows };
      }
    });

    this.globals.define('matSub', {
      type: 'function',
      value: (a: SeedValue, b: SeedValue) => {
        const da = matrixDims(a, 'matSub');
        const db = matrixDims(b, 'matSub');
        if (da.rows !== db.rows || da.cols !== db.cols) {
          throw new RuntimeError('matSub() dimension mismatch');
        }
        const rows: SeedValue[] = [];
        for (let i = 0; i < da.rows; i++) {
          const vals: number[] = [];
          for (let j = 0; j < da.cols; j++) {
            vals.push(matrixNumber(a.value[i].value[j]) - matrixNumber(b.value[i].value[j]));
          }
          rows.push(matrixRow(vals));
        }
        return { type: 'array', value: rows };
      }
    });

    this.globals.define('matScale', {
      type: 'function',
      value: (a: SeedValue, scalar: SeedValue) => {
        const da = matrixDims(a, 'matScale');
        const s = matrixNumber(scalar);
        const rows: SeedValue[] = [];
        for (let i = 0; i < da.rows; i++) {
          const vals: number[] = [];
          for (let j = 0; j < da.cols; j++) vals.push(matrixNumber(a.value[i].value[j]) * s);
          rows.push(matrixRow(vals));
        }
        return { type: 'array', value: rows };
      }
    });

    this.globals.define('matTranspose', {
      type: 'function',
      value: (a: SeedValue) => {
        const da = matrixDims(a, 'matTranspose');
        const rows: SeedValue[] = [];
        for (let j = 0; j < da.cols; j++) {
          const vals: number[] = [];
          for (let i = 0; i < da.rows; i++) vals.push(matrixNumber(a.value[i].value[j]));
          rows.push(matrixRow(vals));
        }
        return { type: 'array', value: rows };
      }
    });

    this.globals.define('matmul', {
      type: 'function',
      value: (a: SeedValue, b: SeedValue) => {
        const da = matrixDims(a, 'matmul');
        const db = matrixDims(b, 'matmul');
        if (da.cols !== db.rows) {
          throw new RuntimeError(`matmul() dimension mismatch: ${da.cols} != ${db.rows}`);
        }
        const rows: SeedValue[] = [];
        for (let i = 0; i < da.rows; i++) {
          const vals: number[] = [];
          for (let j = 0; j < db.cols; j++) {
            let total = 0;
            for (let k = 0; k < da.cols; k++) {
              total += matrixNumber(a.value[i].value[k]) * matrixNumber(b.value[k].value[j]);
            }
            vals.push(total);
          }
          rows.push(matrixRow(vals));
        }
        return { type: 'array', value: rows };
      }
    });

    this.globals.define('matZeros', {
      type: 'function',
      value: (rowsVal: SeedValue, colsVal?: SeedValue) => {
        const r = Number(rowsVal.value);
        const c = colsVal === undefined ? r : Number(colsVal.value);
        if (!(r > 0) || !(c > 0)) throw new RuntimeError('matZeros() expects positive dimensions');
        const rows: SeedValue[] = [];
        for (let i = 0; i < r; i++) rows.push(matrixRow(new Array(c).fill(0)));
        return { type: 'array', value: rows };
      }
    });

    this.globals.define('matIdentity', {
      type: 'function',
      value: (nVal: SeedValue) => {
        const n = Number(nVal.value);
        if (!(n > 0)) throw new RuntimeError('matIdentity() expects a positive dimension');
        const rows: SeedValue[] = [];
        for (let i = 0; i < n; i++) {
          const vals = new Array(n).fill(0);
          vals[i] = 1;
          rows.push(matrixRow(vals));
        }
        return { type: 'array', value: rows };
      }
    });

    /** 高斯消元 + 部分主元（与 VM 的 matDet 完全一致）。 */
    this.globals.define('matDet', {
      type: 'function',
      value: (a: SeedValue) => {
        const da = matrixDims(a, 'matDet');
        if (da.rows !== da.cols) throw new RuntimeError('matDet() expects a square matrix');
        const n = da.rows;
        const m: number[][] = [];
        for (let i = 0; i < n; i++) {
          m.push(a.value[i].value.map((v: SeedValue) => matrixNumber(v)));
        }
        let det = 1;
        for (let col = 0; col < n; col++) {
          let pivotRow = -1;
          let maxVal = 0;
          for (let row = col; row < n; row++) {
            const v = Math.abs(m[row][col]);
            if (v > maxVal) {
              maxVal = v;
              pivotRow = row;
            }
          }
          if (maxVal === 0) return { type: 'number', value: 0 };
          if (pivotRow !== col) {
            const tmp = m[col];
            m[col] = m[pivotRow];
            m[pivotRow] = tmp;
            det = -det;
          }
          const pivot = m[col][col];
          det *= pivot;
          for (let row = col + 1; row < n; row++) {
            const factor = m[row][col] / pivot;
            for (let j = col + 1; j < n; j++) m[row][j] -= factor * m[col][j];
          }
        }
        return { type: 'number', value: det };
      }
    });

    this.setupCoroutineBuiltins();
    this.setupSchedulerBuiltins();
    this.setupMacroBuiltins();
    this.setupNetworkBuiltins();
    this.setupAiBuiltins();
    this.setupDatabaseBuiltins();
    this.setupGUIBuiltins();
  }

  private setupCoroutineBuiltins(): void {
    const coroutineObj: SeedValue = { type: 'object', value: null, properties: new Map() };

    coroutineObj.properties!.set('resume', {
      type: 'function',
      value: (coro: SeedValue, ...args: SeedValue[]) => {
        /**
         * 已完成的协程再次 `resume` 返回 `null`，不重跑函数体。
         * VM 与 CLC（`sl_coro_resume`）都是这个行为；解释器原先抛
         * `Cannot resume a completed coroutine`，三端不一致（见规范 §7.6）。
         *
         * 推进逻辑抽在 `resumeCoroutineStep` 里，与 `for v in coro` 共用。
         */
        const sendValue: SeedValue = args.length > 0 ? args[0] : { type: 'null', value: null };
        const step = this.resumeCoroutineStep(coro, sendValue);
        // done 那次返回生成器的 `return` 值（默认 null），与旧实现一致；
        // for-in 侧不看这个值（`done` 为真即结束循环）。
        return step.value;
      }
    });

    coroutineObj.properties!.set('status', {
      type: 'function',
      value: (coro: SeedValue) => {
        if (coro.type !== 'coroutine') return { type: 'string', value: 'invalid' };
        return { type: 'string', value: coro.done ? 'done' : (coro.state || 'suspended') };
      }
    });

    coroutineObj.properties!.set('done', {
      type: 'function',
      value: (coro: SeedValue) => {
        if (coro.type !== 'coroutine') return { type: 'boolean', value: true };
        return { type: 'boolean', value: !!coro.done };
      }
    });

    coroutineObj.properties!.set('running', {
      type: 'function',
      value: (coro: SeedValue) => {
        if (coro.type !== 'coroutine') return { type: 'boolean', value: false };
        return { type: 'boolean', value: coro.state === 'running' };
      }
    });

    this.globals.define('coroutine', coroutineObj);
  }

  private setupSchedulerBuiltins(): void {
    const schedulerObj: SeedValue = { type: 'object', value: null, properties: new Map() };

    schedulerObj.properties!.set('spawn', {
      type: 'function',
      value: (fn: SeedValue, ...args: SeedValue[]) => {
        if (fn.type !== 'function') throw new RuntimeError('scheduler.spawn() requires a function');
        const id = ++this.fiberIdCounter;
        const wrappedFn: SeedValue = {
          type: 'function',
          value: () => fn.value(...args)
        };
        this.fibers.set(id, { fn: wrappedFn, result: undefined });
        return { type: 'number', value: id };
      }
    });

    schedulerObj.properties!.set('run', {
      type: 'function',
      value: () => {
        const results: SeedValue[] = [];
        for (const [_id, fiber] of this.fibers) {
          try {
            const result = fiber.fn.value();
            fiber.result = result;
            results.push(result);
          } catch (e) {
            if (e instanceof ReturnSignal) {
              fiber.result = e.value;
              results.push(e.value);
            } else {
              throw e;
            }
          }
        }
        this.fibers.clear();
        return { type: 'array', value: results };
      }
    });

    schedulerObj.properties!.set('fiberCount', {
      type: 'function',
      value: () => {
        return { type: 'number', value: this.fibers.size };
      }
    });

    schedulerObj.properties!.set('kill', {
      type: 'function',
      value: (id: SeedValue) => {
        return { type: 'boolean', value: this.fibers.delete(id.value as number) };
      }
    });

    schedulerObj.properties!.set('killAll', {
      type: 'function',
      value: () => {
        this.fibers.clear();
        return { type: 'null', value: null };
      }
    });

    this.globals.define('scheduler', schedulerObj);
  }

  private setupMacroBuiltins(): void {
    const astObj: SeedValue = { type: 'object', value: null, properties: new Map() };

    const makeNode = (type: string, fields: Record<string, any>): SeedValue => {
      const props = new Map<string, SeedValue>();
      props.set('type', { type: 'string', value: type });
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) props.set(k, v as SeedValue);
      }
      return { type: 'object', value: null, properties: props };
    };

    astObj.properties!.set('num', {
      type: 'function',
      value: (n: SeedValue) => makeNode('NumberLiteral', { value: n })
    });

    astObj.properties!.set('str', {
      type: 'function',
      value: (s: SeedValue) => makeNode('StringLiteral', { value: s })
    });

    astObj.properties!.set('id', {
      type: 'function',
      value: (name: SeedValue) => makeNode('Identifier', { name })
    });

    astObj.properties!.set('bool', {
      type: 'function',
      value: (b: SeedValue) => makeNode('BooleanLiteral', { value: b })
    });

    astObj.properties!.set('binOp', {
      type: 'function',
      value: (op: SeedValue, left: SeedValue, right: SeedValue) => makeNode('BinaryOp', { operator: op, left, right })
    });

    astObj.properties!.set('unaryOp', {
      type: 'function',
      value: (op: SeedValue, operand: SeedValue) => makeNode('Unary', { operator: op, operand })
    });

    astObj.properties!.set('call', {
      type: 'function',
      value: (callee: SeedValue, ...args: SeedValue[]) => makeNode('Call', { callee, arguments: { type: 'array', value: args } })
    });

    astObj.properties!.set('fn', {
      type: 'function',
      value: (name: SeedValue, params: SeedValue, body: SeedValue) => makeNode('FunctionDef', { name, params, body })
    });

    astObj.properties!.set('ret', {
      type: 'function',
      value: (value: SeedValue) => makeNode('Return', { value })
    });

    this.globals.define('ast', astObj);
  }

  private setupNetworkBuiltins(): void {
    const http = require('http');
    const https = require('https');

    this.globals.define('httpGet', {
      type: 'function',
      value: (url: SeedValue, headers?: SeedValue): SeedValue => {
        return {
          type: 'promise',
          value: new Promise((resolve, reject) => {
            const urlStr = url.value as string;
            const client = urlStr.startsWith('https') ? https : http;
            const headerObj: Record<string, string> = {};
            if (headers && headers.type === 'object' && headers.properties) {
              headers.properties.forEach((v, k) => {
                headerObj[k] = v.value as string;
              });
            }

            const req = client.get(urlStr, { headers: headerObj }, (res: any) => {
              let data = '';
              res.on('data', (chunk: string) => { data += chunk; });
              res.on('end', () => {
                resolve({
                  type: 'object',
                  value: null,
                  properties: new Map([
                    ['status', { type: 'number', value: res.statusCode }],
                    ['headers', { type: 'object', value: null, properties: new Map(Object.entries(res.headers).map(([k, v]) => [k, { type: 'string', value: String(v) }])) }],
                    ['body', { type: 'string', value: data }]
                  ])
                });
              });
            });
            req.on('error', (err: Error) => reject(err));
            req.end();
          })
        };
      }
    });

    this.globals.define('httpPost', {
      type: 'function',
      value: (url: SeedValue, body: SeedValue, headers?: SeedValue): SeedValue => {
        return {
          type: 'promise',
          value: new Promise((resolve, reject) => {
            const urlStr = url.value as string;
            const bodyStr = body.type === 'string' ? body.value as string : JSON.stringify(body.value);
            const urlObj = new URL(urlStr);
            const client = urlStr.startsWith('https') ? https : http;

            const headerObj: Record<string, string> = {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(bodyStr))
            };
            if (headers && headers.type === 'object' && headers.properties) {
              headers.properties.forEach((v, k) => {
                headerObj[k] = v.value as string;
              });
            }

            const options = {
              hostname: urlObj.hostname,
              port: urlObj.port || (urlStr.startsWith('https') ? 443 : 80),
              path: urlObj.pathname + urlObj.search,
              method: 'POST',
              headers: headerObj
            };

            const req = client.request(options, (res: any) => {
              let data = '';
              res.on('data', (chunk: string) => { data += chunk; });
              res.on('end', () => {
                resolve({
                  type: 'object',
                  value: null,
                  properties: new Map([
                    ['status', { type: 'number', value: res.statusCode }],
                    ['body', { type: 'string', value: data }]
                  ])
                });
              });
            });
            req.on('error', (err: Error) => reject(err));
            req.write(bodyStr);
            req.end();
          })
        };
      }
    });

    this.globals.define('fetch', {
      type: 'function',
      value: (url: SeedValue, options?: SeedValue): SeedValue => {
        return {
          type: 'promise',
          value: fetch(url.value as string, options ? {
            method: options.properties?.get('method')?.value || 'GET',
            headers: options.properties?.get('headers')?.value,
            body: options.properties?.get('body')?.value
          } : undefined).then(res => ({
            type: 'object',
            value: null,
            properties: new Map([
              ['status', { type: 'number', value: res.status }],
              ['ok', { type: 'boolean', value: res.ok }],
              ['json', { type: 'function', value: () => res.json().then((data: any) => this.jsToSeedValue(data)) }],
              ['text', { type: 'function', value: () => res.text().then((data: string) => ({ type: 'string', value: data })) }]
            ])
          }))
        };
      }
    });

    this.globals.define('jsonRequest', {
      type: 'function',
      value: (url: SeedValue): SeedValue => {
        return {
          type: 'promise',
          value: fetch(url.value as string)
            .then(async (res) => {
              const text = await res.text();
              if (!res.ok) {
                const snippet = text.length > 200 ? `${text.slice(0, 200)}…` : text;
                throw new Error(
                  `jsonRequest failed: HTTP ${res.status} ${res.statusText}${snippet ? `: ${snippet}` : ''}`
                );
              }
              try {
                return JSON.parse(text) as unknown;
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                throw new Error(`jsonRequest: response is not valid JSON (${msg})`);
              }
            })
            .then(data => this.jsToSeedValue(data))
        };
      }
    });
  }

  private setupAiBuiltins(): void {
    // llmChat：LLM 对话的异步友好入口（能力栈 mock / 内置 HTTP 双路径）。
    // 同步前门是 cap('llm.chat', ...)（handler 必须同步返回）；这里的探测
    // 刻意用 perform 而非 performOrThrow——mock 允许返回 Promise，
    // 未处理时回落到内置 HTTP POST（OpenAI 兼容形状皆可，含本地 Ollama）。
    //
    // 响应形状统一为 {status ok body json}：seed 侧只认一种读法
    // （r.json.choices[...]），mock 路径与真实 HTTP 路径不再有形状差。
    // handler 想模拟非 200（限流等）就自己返回完整 {status, json}。
    this.globals.define('llmChat', {
      type: 'function',
      value: (url: SeedValue, payload: SeedValue, options?: SeedValue): SeedValue => {
        if (url.type !== 'string') {
          throw new RuntimeError('llmChat(url, payload) 的 url 必须是字符串');
        }
        const urlStr = url.value as string;
        const payloadJs = this.seedToJs(payload);
        const optionsJs = options ? this.seedToJs(options) : null;

        // 双路径与 Agent 的 runChatLoop 共用：能力栈 mock 优先，未处理时走 HTTP
        const adopted: Promise<SeedValue> = llmChatRequest(
          this.capabilityRegistry,
          urlStr,
          payloadJs,
          optionsJs
        ).then(data => this.jsToSeed(this.normalizeLlmResult(data)));
        return { type: 'promise', value: adopted };
      }
    });

    // llmChatStream：SSE 版本，返回 {status ok body json streamed chunks}；
    // chunks 是按到达顺序累积的 content 增量，json 里已拼成完整 message。
    this.globals.define('llmChatStream', {
      type: 'function',
      value: (url: SeedValue, payload: SeedValue, options?: SeedValue): SeedValue => {
        if (url.type !== 'string') {
          throw new RuntimeError('llmChatStream(url, payload) 的 url 必须是字符串');
        }
        const adopted: Promise<SeedValue> = streamLlmChatRequest(
          this.capabilityRegistry,
          url.value as string,
          this.seedToJs(payload),
          options ? this.seedToJs(options) : null
        ).then(data => this.jsToSeed(data));
        return { type: 'promise', value: adopted };
      }
    });
  }

  /**
   * 能力栈 mock 的返回统一包装成与内置 HTTP 路径相同的形状
   * （{status, ok, body, json}），seed 侧两种路径读法一致。
   * handler 已返回完整响应（含 status 与 json 键）时原样透传。
   */
  private normalizeLlmResult(result: unknown): unknown {
    if (result !== null && typeof result === 'object' && !Array.isArray(result)
        && 'status' in result && 'json' in result) {
      return result;
    }
    return {
      status: 200,
      ok: true,
      body: result === undefined ? '' : JSON.stringify(result),
      json: result ?? null
    };
  }

  private setupDatabaseBuiltins(): void {
    const fs = require('fs');
    const path = require('path');

    const dbPath = path.join(process.cwd(), '.seedlang_db');

    const loadDB = (): Record<string, any> => {
      try {
        if (fs.existsSync(dbPath)) {
          return JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
        }
      } catch (e) {
        console.warn('[Seed] Failed to read or parse .seedlang_db; using empty store.', e);
      }
      return {};
    };

    const saveDB = (data: Record<string, any>): void => {
      fs.writeFileSync(dbPath, JSON.stringify(data, null, 2));
    };

    this.globals.define('dbSet', {
      type: 'function',
      value: (key: SeedValue, value: SeedValue): SeedValue => {
        if (key.type !== 'string') throw new RuntimeError('dbSet() requires string key');
        const keyStr = key.value as string;
        if (keyStr.includes('\0') || keyStr.length === 0 || keyStr.length > 256) {
          throw new RuntimeError('dbSet() key must be 1-256 chars, no null bytes');
        }
        const db = loadDB();
        db[keyStr] = this.seedValueToJS(value);
        saveDB(db);
        return { type: 'boolean', value: true };
      }
    });

    this.globals.define('dbGet', {
      type: 'function',
      value: (key: SeedValue): SeedValue => {
        if (key.type !== 'string') throw new RuntimeError('dbGet() requires string key');
        const db = loadDB();
        const val = db[key.value as string];
        return val !== undefined ? this.jsToSeedValue(val) : { type: 'null', value: null };
      }
    });

    this.globals.define('dbDelete', {
      type: 'function',
      value: (key: SeedValue): SeedValue => {
        if (key.type !== 'string') throw new RuntimeError('dbDelete() requires string key');
        const db = loadDB();
        delete db[key.value as string];
        saveDB(db);
        return { type: 'boolean', value: true };
      }
    });

    this.globals.define('dbKeys', {
      type: 'function',
      value: (): SeedValue => {
        const db = loadDB();
        return { type: 'array', value: Object.keys(db).map(k => ({ type: 'string', value: k })) };
      }
    });

    this.globals.define('dbClear', {
      type: 'function',
      value: (): SeedValue => {
        saveDB({});
        return { type: 'boolean', value: true };
      }
    });

    this.globals.define('dbHas', {
      type: 'function',
      value: (key: SeedValue): SeedValue => {
        const db = loadDB();
        return { type: 'boolean', value: key.value as string in db };
      }
    });
  }

  private setupGUIBuiltins(): void {
    this.globals.define('gui', {
      type: 'object',
      value: null,
      properties: new Map([
        ['alert', {
          type: 'function',
          value: (message: SeedValue): SeedValue => {
            console.log(`\n[ALERT] ${message.value}\n`);
            return { type: 'null', value: null };
          }
        }],
        ['prompt', {
          type: 'function',
          value: (message: SeedValue, defaultValue?: SeedValue): SeedValue => {
            console.log(`[PROMPT] ${message.value}`);
            return defaultValue || { type: 'string', value: '' };
          }
        }],
        ['confirm', {
          type: 'function',
          value: (message: SeedValue): SeedValue => {
            console.log(`[CONFIRM] ${message.value} (y/n)`);
            return { type: 'boolean', value: true };
          }
        }],
        ['log', {
          type: 'function',
          value: (...args: SeedValue[]): SeedValue => {
            console.log(...args.map(a => a.value));
            return { type: 'null', value: null };
          }
        }],
        ['clear', {
          type: 'function',
          value: (): SeedValue => {
            console.clear();
            return { type: 'null', value: null };
          }
        }],
        ['table', {
          type: 'function',
          value: (data: SeedValue): SeedValue => {
            if (data.type === 'array') {
              console.table((data.value as SeedValue[]).map((v: SeedValue) => v.value));
            } else if (data.type === 'object' && data.properties) {
              const obj: Record<string, any> = {};
              data.properties.forEach((v, k) => { obj[k] = v.value; });
              console.table(obj);
            }
            return { type: 'null', value: null };
          }
        }],
        ['progress', {
          type: 'function',
          value: (current: SeedValue, total: SeedValue, label?: SeedValue): SeedValue => {
            const percent = Math.round(((current.value as number) / (total.value as number)) * 100);
            const bar = '█'.repeat(Math.floor(percent / 5)) + '░'.repeat(20 - Math.floor(percent / 5));
            const labelText = label ? label.value : 'Progress';
            console.log(`${labelText}: [${bar}] ${percent}%`);
            return { type: 'null', value: null };
          }
        }]
      ])
    });

    this.globals.define('color', {
      type: 'function',
      value: (r: SeedValue, g: SeedValue, b: SeedValue, a?: SeedValue): SeedValue => {
        const rv = r.value as number;
        const gv = g.value as number;
        const bv = b.value as number;
        const av = a ? a.value as number : 1;
        return {
          type: 'object',
          value: null,
          properties: new Map([
            ['r', { type: 'number', value: rv }],
            ['g', { type: 'number', value: gv }],
            ['b', { type: 'number', value: bv }],
            ['a', { type: 'number', value: av }],
            ['hex', { type: 'string', value: `#${rv.toString(16).padStart(2, '0')}${gv.toString(16).padStart(2, '0')}${bv.toString(16).padStart(2, '0')}` }],
            ['rgb', { type: 'string', value: `rgb(${rv}, ${gv}, ${bv})` }],
            ['rgba', { type: 'string', value: `rgba(${rv}, ${gv}, ${bv}, ${av})` }]
          ])
        };
      }
    });

    this.globals.define('vector', {
      type: 'function',
      value: (x: SeedValue, y: SeedValue, z?: SeedValue): SeedValue => {
        return {
          type: 'object',
          value: null,
          properties: new Map([
            ['x', { type: 'number', value: x.value as number }],
            ['y', { type: 'number', value: y.value as number }],
            ['z', { type: 'number', value: z ? z.value as number : 0 }],
            ['add', {
              type: 'function',
              value: (other: SeedValue): SeedValue => ({
                type: 'object',
                value: null,
                properties: new Map([
                  ['x', { type: 'number', value: (x.value as number) + (other.properties?.get('x')?.value as number || 0) }],
                  ['y', { type: 'number', value: (y.value as number) + (other.properties?.get('y')?.value as number || 0) }],
                  ['z', { type: 'number', value: (z ? z.value as number : 0) + (other.properties?.get('z')?.value as number || 0) }]
                ])
              })
            }],
            ['magnitude', {
              type: 'function',
              value: (): SeedValue => ({
                type: 'number',
                value: Math.sqrt(
                  Math.pow(x.value as number, 2) +
                  Math.pow(y.value as number, 2) +
                  Math.pow(z ? z.value as number : 0, 2)
                )
              })
            }]
          ])
        };
      }
    });
  }

  private jsToSeedValue(val: any): SeedValue {
    if (val === null || val === undefined) return { type: 'null', value: null };
    if (typeof val === 'string') return { type: 'string', value: val };
    if (typeof val === 'number') return { type: 'number', value: val };
    if (typeof val === 'boolean') return { type: 'boolean', value: val };
    if (Array.isArray(val)) return { type: 'array', value: val.map((v: any) => this.jsToSeedValue(v)) };
    if (typeof val === 'object') {
      const props = new Map<string, SeedValue>();
      Object.entries(val).forEach(([k, v]) => props.set(k, this.jsToSeedValue(v)));
      return { type: 'object', value: null, properties: props };
    }
    return { type: 'null', value: null };
  }

  private seedValueToJS(val: SeedValue): any {
    switch (val.type) {
      case 'null':
      case 'undefined':
        return null;
      case 'string':
      case 'number':
      case 'boolean':
        return val.value;
      case 'array':
        return (val.value as SeedValue[]).map(v => this.seedValueToJS(v));
      case 'object':
        if (!val.properties) return {};
        const obj: Record<string, any> = {};
        val.properties.forEach((v, k) => { obj[k] = this.seedValueToJS(v); });
        return obj;
      default:
        return null;
    }
  }

  interpret(program: ProgramNode): SeedValue[] {
    program = expandMacrosInProgram(program);
    /**
     * 静态上下文校验：顶层 `return` / `break` / `continue`、闭包里的 `yield`
     * 给出带行号的诊断，而不是让信号逃逸成 `Error: undefined`。
     * 放在宏展开之后 —— 宏体里的语句此时才落到真实位置。
     */
    assertValidProgram(program);
    assertNoCNativeFeatures(program, '解释器');
    const results: SeedValue[] = [];
    const expandedStmts = this.expandMacros(program.statements);
    this.skipInterpJitTier =
      this.interpJit !== null && !scanStatementsForInterpJitCandidates(expandedStmts);
    for (const stmt of expandedStmts) {
      results.push(this.executeStatement(stmt));
    }
    return results;
  }

  /**
   * **顶层 `await` 的异步驱动器**（`interpret` 的异步镜像）。
   *
   * `interpret()` 是同步签名：顶层 `r = await work()` 只能落到 `evaluateAwait` 的
   * 「返回裸 Promise 当挂起标记」分支，而同步路径没有任何人 await 它 →
   * `r` 绑到的是一个 Promise，`print(r)` 打 `undefined`；VM 则正确给 `done`。
   * 这里对**含 await 的顶层语句**改走 `executeStatementAsync` 并按序 await，
   * 其余语句仍走同步 `executeStatement`（语义与性能都不变）。
   */
  async interpretAsync(program: ProgramNode): Promise<SeedValue[]> {
    program = expandMacrosInProgram(program);
    assertValidProgram(program);
    assertNoCNativeFeatures(program, '解释器');
    const results: SeedValue[] = [];
    const expandedStmts = this.expandMacros(program.statements);
    this.skipInterpJitTier =
      this.interpJit !== null && !scanStatementsForInterpJitCandidates(expandedStmts);
    /** 声明类语句不参与 await 路由：函数体里的 await 属于函数自己，不是顶层挂起。 */
    const isDeclOnly = new Set([
      'FunctionDef', 'AsyncFunctionDef', 'ClassDef', 'CoroutineDef', 'MacroDef',
      'ProcMacroDef', 'InterfaceDef', 'TypeAlias', 'Import', 'Export',
    ]);
    for (const stmt of expandedStmts) {
      const type = String((stmt as any).type || '');
      if (!isDeclOnly.has(type) && this.hasAwait(stmt)) {
        results.push(await this.executeStatementAsync(stmt));
      } else {
        results.push(this.executeStatement(stmt));
      }
    }
    return results;
  }

  private expandMacros(stmts: StatementNode[]): StatementNode[] {
    const result: StatementNode[] = [];
    for (const stmt of stmts) {
      if (stmt.type === 'MacroDef') {
        const md = stmt as any;
        this.macroDefs.set(md.name, { params: md.params, body: md.body, procedural: false });
        continue;
      }
      if (stmt.type === 'ProcMacroDef') {
        const md = stmt as any;
        this.macroDefs.set(md.name, { params: md.params, body: md.body, procedural: true });
        continue;
      }
      result.push(stmt);
    }
    return result;
  }

  private executeStatement(stmt: StatementNode): SeedValue {
    switch (stmt.type) {
      case 'Declaration':
        return this.executeDeclaration(stmt as DeclarationStatement);
      case 'Question':
        return this.executeQuestion(stmt as QuestionStatement);
      case 'Action':
        return this.executeAction(stmt as ActionStatement);
      case 'Block':
        return this.executeBlock(stmt as BlockStatement);
      case 'If':
        return this.executeIf(stmt as IfStatement);
      case 'While':
        return this.executeWhile(stmt as WhileStatement);
      case 'For':
        return this.executeFor(stmt as ForStatement);
      case 'ForIn':
        return this.executeForIn(stmt as ForInStatement);
      case 'AsyncFunctionDef':
        return this.executeAsyncFunctionDef(stmt as AsyncFunctionDef);
      case 'FunctionDef':
        return this.executeFunctionDef(stmt as FunctionDef);
      case 'Return':
        return this.executeReturn(stmt as ReturnStatement);
      case 'Import':
        return this.executeImport(stmt as ImportStatement);
      case 'Export':
        return this.executeExport(stmt as ExportStatement);
      case 'ClassDef':
        return this.executeClassDef(stmt as ClassDef);
      case 'Break':
        throw new BreakException();
      case 'Continue':
        throw new ContinueException();
      case 'Try':
        return this.executeTry(stmt as TryStatement);
      case 'Throw':
        return this.executeThrow(stmt as ThrowStatement);
      case 'CoroutineDef':
        return this.executeCoroutineDef(stmt as CoroutineDef);
      case 'Yield':
        return this.executeYield(stmt as YieldStatement);
      case 'Switch':
        return this.executeSwitch(stmt as SwitchStatement);
      case 'VarDecl':
      case 'LetDecl': {
        const varDecl = stmt as any;
        const varName = varDecl.name;
        const varValue: SeedValue = varDecl.value ? this.evaluate(varDecl.value) : { type: 'null' as const, value: null };
        this.environment.define(varName, varValue);
        return varValue;
      }
      case 'InterfaceDef':
        return this.executeInterfaceDef(stmt as InterfaceDef);
      case 'TypeAlias':
        return this.executeTypeAlias(stmt as TypeAlias);
      case 'WebDirective':
        // Compile-time metadata node; runtime executes it as a no-op.
        return { type: 'null', value: null };
      case 'WebDirectiveBlock':
        return { type: 'null', value: null };
      case 'MacroDef':
      case 'ProcMacroDef':
        return { type: 'null', value: null };
      default:
        throw new RuntimeError(`Unknown statement type: ${stmt.type}`);
    }
  }

  // ===== 异步驱动器（语句粒度挂起，镜像 VM 的 OP.AWAIT / runAsync 模型）=====
  //
  // `evaluateAwait` 在 async 上下文里返回「裸 Promise 当挂起标记」；驱动器在
  // 绑定之前 await 它，拿到真 SeedValue 再复用同步绑定逻辑。interpret() 保持
  // 同步签名——挂起只发生在 async fn 体内，CLI 的 drain 负责等它跑完。
  //
  // await 的支持位置：任意表达式位置。`prepareAwaitTree` 先把整棵表达式树里的
  // Await 子树解析成携带真值的 `Precomputed` 节点，再由同步 `evaluate` 完成剩余
  // 语义（调用 / 成员 / 运算符全部复用，不复制一份异步求值器）。因此
  // `f(await x)`、`print("v:" + await x)` 这类深层位置也能真正挂起；
  // Switch/Match 语句体另有异步镜像。

  /**
   * 异步取值：子树里没有 await 时同步求值（保持 async fn 的同步前缀不被
   * 微任务打断）；有 await 时先做深层解析，再把剩余表达式交给同步求值器。
   * 挂起期间 asyncDepth 回落到调用方层级（顶层守卫不被泄漏的深度骗过），
   * 恢复执行时回到挂起前的 env——async fn 的同步前缀返回后调用方会复位 env。
   */
  private async evaluateValueAsync(expr: ExpressionNode): Promise<SeedValue> {
    const savedEnv = this.environment;
    if (!this.hasAwait(expr)) {
      const value = this.evaluate(expr);
      if (value instanceof Promise) {
        this.asyncDepth--;
        try {
          return await this.suspendOnEnv(value, savedEnv);
        } finally {
          this.asyncDepth++;
        }
      }
      return value;
    }
    const prepared = await this.suspendOnEnv(this.prepareAwaitTree(expr), savedEnv);
    if ((prepared as any).type === 'Precomputed') {
      return (prepared as any).value as SeedValue;
    }
    const value = this.evaluate(prepared);
    if (value instanceof Promise) {
      this.asyncDepth--;
      try {
        return await this.suspendOnEnv(value, savedEnv);
      } finally {
        this.asyncDepth++;
      }
    }
    return value;
  }

  /**
   * 挂起一次 promise，并在恢复时把作用域复位到挂起前的 env。
   * `executeAsyncFunctionDef` 在 async fn 的同步前缀返回后会把 env 还给调用方，
   * 而挂起点的续体随后运行时 env 已被改写；不恢复就会在错误作用域里求值。
   */
  private async suspendOnEnv<T>(promise: Promise<T>, env: Environment): Promise<T> {
    try {
      return await promise;
    } finally {
      this.environment = env;
    }
  }

  /** 深扫描：子树里是否存在需要在本表达式求值期间挂起的 Await。 */
  private hasAwait(node: any): boolean {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (this.hasAwait(item)) return true;
      }
      return false;
    }
    if (node instanceof Map) {
      for (const value of node.values()) {
        if (this.hasAwait(value)) return true;
      }
      return false;
    }
    if (node.type === 'Await') return true;
    if (node.type === 'ArrowFunction') return false; // 函数体调用时才执行
    for (const key in node) {
      if (key === 'line' || key === 'column') continue;
      if (this.hasAwait(node[key])) return true;
    }
    return false;
  }

  /**
   * 深层 await：递归把表达式树里的 Await 换成 `Precomputed`。
   *
   * 返回的树与原树共享所有「不含 await」的子树（不复制）。逻辑/条件表达式
   * 保持短路——先求左值/条件，再只递归被选中的分支；箭头函数体不展开
   * （调用时才执行）。
   */
  private async prepareAwaitTree(expr: ExpressionNode): Promise<ExpressionNode> {
    if (!expr || typeof expr !== 'object') return expr;
    if ((expr as any).type === 'Precomputed') return expr;
    switch (expr.type) {
      case 'Await': {
        const awaitExpr = expr as AwaitExpression;
        const env = this.environment;
        const inner = await this.suspendOnEnv(this.prepareAwaitTree(awaitExpr.expression), env);
        // 复用 evaluateAwait 的 promise/_then 归一化与同步 fn 诊断
        const marker = this.evaluateAwait({ type: 'Await', expression: inner, line: awaitExpr.line } as AwaitExpression);
        let value: SeedValue;
        if (marker instanceof Promise) {
          this.asyncDepth--;
          try {
            value = await this.suspendOnEnv(marker, env);
          } finally {
            this.asyncDepth++;
          }
        } else {
          value = marker;
        }
        return { type: 'Precomputed', value } as any;
      }
      case 'Logical': {
        const logical = expr as LogicalExpression;
        const left = await this.suspendOnEnv(this.evaluateValueAsync(logical.left), this.environment);
        if (logical.operator === 'or') {
          if (this.isTruthy(left)) return { type: 'Precomputed', value: left } as any;
        } else if (logical.operator === 'and') {
          if (!this.isTruthy(left)) return { type: 'Precomputed', value: left } as any;
        } else {
          return expr; // 未知运算符：交给同步求值器报错
        }
        return this.prepareAwaitTree(logical.right);
      }
      case 'Conditional': {
        const cond = expr as ConditionalExpression;
        const test = await this.suspendOnEnv(this.evaluateValueAsync(cond.condition), this.environment);
        return this.prepareAwaitTree(this.isTruthy(test) ? cond.consequent : cond.alternate);
      }
      case 'BinaryOp':
        return this.prepareChildExprs(expr, ['left', 'right']);
      case 'Unary':
        return this.prepareChildExprs(expr, ['operand']);
      case 'Member': {
        const member = expr as MemberExpression;
        const env = this.environment;
        const object = await this.suspendOnEnv(this.prepareAwaitTree(member.object), env);
        let clone: any = null;
        if (object !== member.object) {
          clone = { ...member, object };
        }
        if (member.computed && member.property && typeof member.property === 'object') {
          const property = await this.suspendOnEnv(this.prepareAwaitTree(member.property as ExpressionNode), env);
          if (property !== member.property) {
            clone = clone || { ...member };
            clone.property = property;
          }
        }
        return clone || expr;
      }
      case 'Call': {
        const call = expr as CallExpression;
        const env = this.environment;
        const callee = await this.suspendOnEnv(this.prepareAwaitTree(call.callee), env);
        const args = await this.suspendOnEnv(this.prepareAwaitList(call.args), env);
        if (callee === call.callee && args === call.args) return expr;
        return { ...(expr as any), callee, args } as ExpressionNode;
      }
      case 'GenericCall': {
        const call = expr as GenericCallExpression;
        const env = this.environment;
        const callee = await this.suspendOnEnv(this.prepareAwaitTree(call.callee), env);
        const args = await this.suspendOnEnv(this.prepareAwaitList(call.args), env);
        if (callee === call.callee && args === call.args) return expr;
        return { ...(expr as any), callee, args } as ExpressionNode;
      }
      case 'SuperCallExpression': {
        const call = expr as SuperCallExpression;
        const args = await this.suspendOnEnv(this.prepareAwaitList(call.args), this.environment);
        if (args === call.args) return expr;
        return { ...(expr as any), args } as ExpressionNode;
      }
      case 'ArrayLiteral': {
        const arr = expr as ArrayLiteral;
        const elements = await this.suspendOnEnv(this.prepareAwaitList(arr.elements), this.environment);
        if (elements === arr.elements) return expr;
        return { ...(expr as any), elements } as ExpressionNode;
      }
      case 'ObjectLiteral': {
        const obj = expr as ObjectLiteral;
        const env = this.environment;
        let clone: Map<string, ExpressionNode> | null = null;
        for (const [key, value] of obj.properties) {
          const prepared = await this.suspendOnEnv(this.prepareAwaitTree(value), env);
          if (prepared !== value) {
            if (!clone) clone = new Map(obj.properties);
            clone.set(key, prepared);
          }
        }
        /**
         * **`entries` 也要一起预处理**：`evaluateObject` 现在按 `entries`
         * 求值（支持展开/计算键），若只更新 `properties`，字面量里的
         * `await` 会残留成未求值的 Await 节点（async/await 绑定用例失败）。
         */
        let entriesClone: any[] | null = null;
        const entryList = obj.entries;
        if (Array.isArray(entryList)) {
          for (let i = 0; i < entryList.length; i++) {
            const e = entryList[i];
            const value = await this.suspendOnEnv(this.prepareAwaitTree(e.value as ExpressionNode), env);
            let key = (e as any).key;
            let keyChanged = false;
            if (e.kind === 'computed') {
              const preparedKey = await this.suspendOnEnv(this.prepareAwaitTree(e.key as ExpressionNode), env);
              if (preparedKey !== e.key) { key = preparedKey; keyChanged = true; }
            }
            if (value !== e.value || keyChanged) {
              if (!entriesClone) entriesClone = entryList.slice();
              entriesClone[i] = (keyChanged ? { ...(e as any), key } : { ...(e as any) });
              (entriesClone[i] as any).value = value;
            }
          }
        }
        if (!clone && !entriesClone) return expr;
        return { ...(expr as any), ...(clone ? { properties: clone } : {}), ...(entriesClone ? { entries: entriesClone } : {}) } as ExpressionNode;
      }
      case 'Assignment': {
        // 目标侧一般无副作用，只解析右侧；绑定仍由 evaluateAssignmentCore 负责
        const assign = expr as AssignmentExpression;
        const value = await this.suspendOnEnv(this.prepareAwaitTree(assign.value), this.environment);
        if (value === assign.value) return expr;
        return { ...assign, value } as ExpressionNode;
      }
      case 'Match':
        // Match 是表达式：体内 await 需要整个 match 求值完再作为值
        return {
          type: 'Precomputed',
          value: await this.suspendOnEnv(this.evaluateMatchAsync(expr as any), this.environment)
        } as any;
      default:
        // ArrowFunction / Block / YieldExpr / MacroCall / 字面量 / Identifier 等：
        // 内部不存在需要在此刻挂起的 await 位置，原样返回。
        return expr;
    }
  }

  private async prepareChildExprs(expr: ExpressionNode, keys: string[]): Promise<ExpressionNode> {
    const env = this.environment;
    let clone: any = null;
    for (const key of keys) {
      const child = (expr as any)[key];
      if (!child || typeof child !== 'object') continue;
      const prepared = await this.suspendOnEnv(this.prepareAwaitTree(child), env);
      if (prepared !== child) {
        if (!clone) clone = { ...(expr as any) };
        clone[key] = prepared;
      }
    }
    return clone || expr;
  }

  private async prepareAwaitList(list: ExpressionNode[]): Promise<ExpressionNode[]> {
    const env = this.environment;
    let clone: ExpressionNode[] | null = null;
    for (let i = 0; i < list.length; i++) {
      const prepared = await this.suspendOnEnv(this.prepareAwaitTree(list[i]), env);
      if (prepared !== list[i]) {
        if (!clone) clone = list.slice();
        clone[i] = prepared;
      }
    }
    return clone || list;
  }

  /**
   * async fn 体的语句执行器：能含 await 的语句走异步镜像，
   * 其余语句保持同步语义。asyncDepth 在语句执行期间抬高，
   * 使 evaluateAwait 的顶层守卫只拦「驱动器之外」的 await。
   */
  private async executeStatementAsync(stmt: StatementNode): Promise<SeedValue> {
    this.asyncDepth++;
    try {
      return await this.executeStatementAsyncCore(stmt);
    } finally {
      this.asyncDepth--;
    }
  }

  private async executeStatementAsyncCore(stmt: StatementNode): Promise<SeedValue> {
    switch (stmt.type) {
      case 'Action': {
        const action = stmt as ActionStatement;
        const target = action.target as any;
        if (action.action === 'expr' && target) {
          if (target.type === 'Assignment') {
            const assign = target as AssignmentExpression;
            const value = await this.evaluateValueAsync(assign.value);
            return this.bindAssignmentValue(assign, value);
          }
          // 表达式语句：整棵树走深层异步求值（`print(await x)` / 裸 await 都覆盖）
          return await this.evaluateValueAsync(target);
        }
        return this.executeStatement(stmt);
      }
      case 'Declaration': {
        const decl = stmt as DeclarationStatement;
        if (decl.prefix && decl.prefix.length > 1 && decl.prefix.substring(1) === 's'
            && decl.verb && decl.verb.name === 'A'
            && decl.object && decl.object.type === 'Assignment') {
          const assign = decl.object as AssignmentExpression;
          const varName = (assign.target as Identifier).name;
          const value = await this.evaluateValueAsync(assign.value);
          this.environment.define(varName, value);
          return value;
        }
        return this.executeStatement(stmt);
      }
      case 'VarDecl':
      case 'LetDecl': {
        const varDecl = stmt as any;
        const varValue: SeedValue = varDecl.value
          ? await this.evaluateValueAsync(varDecl.value)
          : { type: 'null' as const, value: null };
        this.environment.define(varDecl.name, varValue);
        return varValue;
      }
      case 'Return': {
        const returnStmt = stmt as ReturnStatement;
        const value: SeedValue = returnStmt.value
          ? await this.evaluateValueAsync(returnStmt.value)
          : { type: 'null' as const, value: null };
        throw new ReturnSignal(value);
      }
      case 'Block': {
        const block = stmt as BlockStatement;
        let result: SeedValue = { type: 'null', value: null };
        for (const s of block.statements) {
          result = await this.executeStatementAsync(s);
        }
        return result;
      }
      case 'If': {
        const ifStmt = stmt as IfStatement;
        const condition = await this.evaluateValueAsync(ifStmt.condition);
        if (this.isTruthy(condition)) {
          return this.executeBranchAsync(ifStmt.thenBranch);
        } else if (ifStmt.elseBranch) {
          return this.executeBranchAsync(ifStmt.elseBranch);
        }
        return { type: 'null', value: null };
      }
      case 'While': {
        const whileStmt = stmt as WhileStatement;
        while (this.isTruthy(await this.evaluateValueAsync(whileStmt.condition))) {
          const previousEnv = this.environment;
          this.environment = new Environment(previousEnv, true);
          try {
            for (const s of whileStmt.body) {
              await this.executeStatementAsync(s);
            }
          } catch (e) {
            if (e instanceof BreakException) break;
            if (e instanceof ContinueException) continue;
            throw e;
          } finally {
            this.environment = previousEnv;
          }
        }
        return { type: 'null', value: null };
      }
      case 'For': {
        const forStmt = stmt as ForStatement;
        const previousEnv = this.environment;
        this.environment = new Environment(previousEnv, true);
        try {
          if (forStmt.init) await this.executeStatementAsync(forStmt.init);
          while (forStmt.condition ? this.isTruthy(await this.evaluateValueAsync(forStmt.condition)) : true) {
            try {
              for (const s of forStmt.body) {
                await this.executeStatementAsync(s);
              }
            } catch (e) {
              if (e instanceof BreakException) return { type: 'null', value: null };
              if (e instanceof ContinueException) { /* continue to update */ }
              else throw e;
            }
            if (forStmt.update) await this.executeStatementAsync(forStmt.update);
          }
        } finally {
          this.environment = previousEnv;
        }
        return { type: 'null', value: null };
      }
      case 'ForIn': {
        const forInStmt = stmt as ForInStatement;
        const iterable = await this.evaluateValueAsync(forInStmt.iterable);
        // 协程迭代（与同步版同语义，循环体可 await）
        if (iterable.type === 'coroutine') {
          const previousEnv = this.environment;
          this.environment = new Environment(previousEnv, true);
          try {
            while (true) {
              const step = this.resumeCoroutineStep(iterable);
              if (step.done) break;
              this.environment.define(forInStmt.variable, step.value);
              try {
                for (const s of forInStmt.body) await this.executeStatementAsync(s);
              } catch (e) {
                if (e instanceof BreakException) break;
                if (e instanceof ContinueException) continue;
                throw e;
              }
            }
          } finally {
            this.environment = previousEnv;
          }
          return { type: 'null', value: null };
        }
        let values: SeedValue[] = [];
        if (iterable.type === 'array') {
          values = iterable.value as SeedValue[];
        } else if (iterable.type === 'string') {
          values = Array.from(iterable.value as string).map((ch) => ({ type: 'string' as const, value: ch }));
        } else if (iterable.type === 'object') {
          values = Object.keys(iterable.value || {}).map((k) => ({ type: 'string' as const, value: k }));
        } else {
          throw new RuntimeError(`Cannot iterate over type: ${iterable.type}`);
        }
        const previousEnv = this.environment;
        this.environment = new Environment(previousEnv, true);
        try {
          for (const item of values) {
            this.environment.define(forInStmt.variable, item);
            try {
              for (const s of forInStmt.body) {
                await this.executeStatementAsync(s);
              }
            } catch (e) {
              if (e instanceof BreakException) break;
              if (e instanceof ContinueException) continue;
              throw e;
            }
          }
        } finally {
          this.environment = previousEnv;
        }
        return { type: 'null', value: null };
      }
      case 'Try': {
        // executeTry 的异步镜像：控制流信号不吞、finally 必跑、挂起信号重放
        const tryStmt = stmt as TryStatement;
        let result: SeedValue = { type: 'null', value: null };
        let pending: any = null;
        let hasPending = false;
        try {
          try {
            for (const s of tryStmt.body) {
              result = await this.executeStatementAsync(s);
            }
          } catch (e) {
            if (e instanceof ReturnSignal || e instanceof BreakException
                || e instanceof ContinueException || e instanceof YieldSignal
                || e instanceof SelfTailCallSignal) {
              throw e;
            }
            if (tryStmt.catchClause) {
              if (tryStmt.catchClause.param) {
                this.environment.define(tryStmt.catchClause.param, {
                  type: 'string',
                  value: e instanceof Error ? e.message : String(e)
                });
              }
              for (const s of tryStmt.catchClause.body) {
                result = await this.executeStatementAsync(s);
              }
            } else {
              throw e;
            }
          }
        } catch (e) {
          // 挂起：可能是错误，也可能是 return / break / continue —— finally 之后原样重放
          pending = e;
          hasPending = true;
        } finally {
          if (tryStmt.finallyBlock) {
            for (const s of tryStmt.finallyBlock) {
              await this.executeStatementAsync(s);
            }
          }
        }
        if (hasPending) throw pending;
        return result;
      }
      case 'Switch': {
        // async 镜像：case 体内的 await 真正挂起（此前走同步语义）
        return this.executeSwitchAsync(stmt as SwitchStatement);
      }
      default:
        // 未镜像的语句类型（Import/ClassDef 等）保持同步语义
        return this.executeStatement(stmt);
    }
  }

  /** If 分支体的异步执行（新作用域，语义同 executeIf 的分支处理）。 */
  private async executeBranchAsync(stmts: StatementNode[]): Promise<SeedValue> {
    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv, true);
    let result: SeedValue = { type: 'null', value: null };
    try {
      for (const s of stmts) {
        result = await this.executeStatementAsync(s);
      }
    } finally {
      this.environment = previousEnv;
    }
    return result;
  }

  private executeDeclaration(decl: DeclarationStatement): SeedValue {
    const prefix = decl.prefix.substring(1);

    switch (prefix) {
      case 's': {
        if (decl.verb && decl.object) {
          const verbName = decl.verb.name;
          
          switch (verbName) {
            case 'A':
              if (decl.object.type === 'Assignment') {
                const assign = decl.object as AssignmentExpression;
                const varName = (assign.target as Identifier).name;
                const value = this.evaluate(assign.value);
                this.environment.define(varName, value);
                return value;
              } else {
                const subjectValue = decl.subject ? this.evaluate(decl.subject) : undefined;
                const objectValue = this.evaluate(decl.object);
                this.environment.define(
                  this.extractIdentifier(subjectValue),
                  objectValue
                );
                return objectValue;
              }
            default:
              const objectValue = this.evaluate(decl.object);
              console.log(`${prefix}: ${verbName} -> ${this.stringify(objectValue)}`);
              return objectValue;
          }
        }
        const subjectValue = decl.subject ? this.evaluate(decl.subject) : undefined;
        return subjectValue || { type: 'null', value: null };
      }
      case 'w': {
        if (decl.subject) {
          this.evaluate(decl.subject);
          if (decl.verb && decl.object) {
            const content = this.evaluate(decl.object);
            this.output.push(this.stringify(content));
            console.log(this.stringify(content));
          }
        }
        return { type: 'null', value: null };
      }
      case 'o': {
        if (decl.subject) {
          return this.evaluate(decl.subject);
        }
        return { type: 'null', value: null };
      }
      case 'c': {
        if (decl.verb && decl.object) {
          return this.evaluate(decl.object);
        }
        return { type: 'null', value: null };
      }
      default:
        if (decl.subject) {
          return this.evaluate(decl.subject);
        }
        return { type: 'null', value: null };
    }
  }

  private executeQuestion(question: QuestionStatement): SeedValue {
    const condition = this.evaluate(question.condition);

    if (this.isTruthy(condition)) {
      if (question.thenBranch && question.thenBranch.length > 0) {
        const previousEnv = this.environment;
        this.environment = new Environment(previousEnv, true);
        try {
          for (const stmt of question.thenBranch) {
            this.executeStatement(stmt);
          }
        } finally {
          this.environment = previousEnv;
        }
      }
    } else if (question.elseBranch && question.elseBranch.length > 0) {
      const previousEnv = this.environment;
      this.environment = new Environment(previousEnv, true);
      try {
        for (const stmt of question.elseBranch) {
          this.executeStatement(stmt);
        }
      } finally {
        this.environment = previousEnv;
      }
    }

    return condition;
  }

  private executeAction(action: ActionStatement): SeedValue {
    switch (action.action) {
      case 'expr':
        if (action.target) return this.evaluate(action.target);
        break;
    }
    return { type: 'null', value: null };
  }

  /**
   * `try / catch / finally`。
   *
   * 两处语义细节都是实测踩出来的：
   *
   * 1. **控制流信号不是错误**。return / break / continue / yield 在解释器里靠抛信号实现，
   *    不能被 catch 当异常吞掉，必须原样向上传播。缺陷实录（修复前）：
   *      fn f(x) { try { if x > 0 { throw "p" } return "ok" } catch(e) { return "caught:" + e } }
   *      f(-1) 本应返回 "ok"，实际返回 "caught:[object Object]"。
   *
   * 2. **finally 之前根本没被执行**（`finallyBlock` 字段解析了却无人读取）。
   *    实测 `try { throw "boom" } catch(e) { print("caught") } finally { print("finally") }`
   *    只打印 `caught`。现在按 JS 语义：finally 一定跑；finally 自己抛出的
   *    return / throw 覆盖挂起的那个，否则挂起的信号（含 return / break）在 finally 之后重放。
   */
  private executeTry(tryStmt: TryStatement): SeedValue {
    let result: SeedValue = { type: 'null', value: null };
    let pending: any = null;
    let hasPending = false;

    try {
      try {
        for (const stmt of tryStmt.body) {
          result = this.executeStatement(stmt);
        }
      } catch (e) {
        if (e instanceof ReturnSignal || e instanceof BreakException
            || e instanceof ContinueException || e instanceof YieldSignal
            || e instanceof SelfTailCallSignal) {
          throw e;
        }
        if (tryStmt.catchClause) {
          if (tryStmt.catchClause.param) {
            this.environment.define(tryStmt.catchClause.param, {
              type: 'string',
              value: e instanceof Error ? e.message : String(e)
            });
          }
          for (const stmt of tryStmt.catchClause.body) {
            result = this.executeStatement(stmt);
          }
        } else {
          throw e;
        }
      }
    } catch (e) {
      // 挂起：可能是错误，也可能是 return / break / continue —— finally 之后原样重放
      pending = e;
      hasPending = true;
    } finally {
      // finally 自身若抛信号（含 return），自然覆盖挂起的那个：这里不 catch 包住
      if (tryStmt.finallyBlock) {
        for (const stmt of tryStmt.finallyBlock) {
          this.executeStatement(stmt);
        }
      }
    }

    if (hasPending) throw pending;
    return result;
  }

  private executeSwitch(switchStmt: SwitchStatement): SeedValue {
    const switchValue = this.evaluate(switchStmt.expression);
    let result: SeedValue = { type: 'null', value: null };

    for (const caseClause of switchStmt.cases) {
      const caseValue = this.evaluate(caseClause.value);
      if (this.valuesEqual(switchValue, caseValue)) {
        try {
          for (const stmt of caseClause.body) {
            result = this.executeStatement(stmt);
          }
        } catch (e) {
          if (e instanceof BreakException) {
            return result;
          }
          throw e;
        }
        return result;
      }
    }

    if (switchStmt.defaultCase) {
      try {
        for (const stmt of switchStmt.defaultCase) {
          result = this.executeStatement(stmt);
        }
      } catch (e) {
        if (e instanceof BreakException) {
          return result;
        }
        throw e;
      }
    }

    return result;
  }

  /** Switch 的异步镜像：case 体逐条走异步执行器，break 语义与同步版一致。 */
  private async executeSwitchAsync(switchStmt: SwitchStatement): Promise<SeedValue> {
    const switchValue = await this.evaluateValueAsync(switchStmt.expression);
    let result: SeedValue = { type: 'null', value: null };

    for (const caseClause of switchStmt.cases) {
      const caseValue = await this.evaluateValueAsync(caseClause.value);
      if (this.valuesEqual(switchValue, caseValue)) {
        try {
          for (const stmt of caseClause.body) {
            result = await this.executeStatementAsync(stmt);
          }
        } catch (e) {
          if (e instanceof BreakException) return result;
          throw e;
        }
        return result;
      }
    }

    if (switchStmt.defaultCase) {
      try {
        for (const stmt of switchStmt.defaultCase) {
          result = await this.executeStatementAsync(stmt);
        }
      } catch (e) {
        if (e instanceof BreakException) return result;
        throw e;
      }
    }

    return result;
  }

  private executeInterfaceDef(interfaceDef: InterfaceDef): SeedValue {
    const interfaceValue: SeedValue = {
      type: 'class',
      value: interfaceDef.name,
      properties: new Map([
        ['__interface__', { type: 'boolean', value: true }],
        ['__properties__', { type: 'array', value: interfaceDef.properties.map(p => ({ name: p.name, type: p.typeExpr })) }],
        ['__methods__', { type: 'array', value: interfaceDef.methods }]
      ])
    };

    this.classes.set(interfaceDef.name, interfaceDef);
    this.environment.define(interfaceDef.name, interfaceValue);
    return interfaceValue;
  }

  private executeTypeAlias(typeAlias: TypeAlias): SeedValue {
    const typeAliasValue: SeedValue = {
      type: 'object',
      value: {
        __typeAlias__: true,
        name: typeAlias.name,
        genericParams: typeAlias.genericParams || [],
        typeExpr: typeAlias.typeExpr
      },
      properties: new Map()
    };

    this.environment.define(typeAlias.name, typeAliasValue);
    return typeAliasValue;
  }

  private valuesEqual(a: SeedValue, b: SeedValue): boolean {
    if (a.type !== b.type) return false;
    if (a.type === 'number') return a.value === b.value || Math.abs((a.value as number) - (b.value as number)) < 0.0001;
    if (a.type === 'string') return a.value === b.value;
    if (a.type === 'boolean') return a.value === b.value;
    return a.value === b.value;
  }

  private executeBlock(block: BlockStatement): SeedValue {
    let result: SeedValue = { type: 'null', value: null };
    for (const stmt of block.statements) {
      result = this.executeStatement(stmt);
    }
    return result;
  }

  private executeIf(ifStmt: IfStatement): SeedValue {
    const condition = this.evaluate(ifStmt.condition);

    if (this.isTruthy(condition)) {
      const previousEnv = this.environment;
      this.environment = new Environment(previousEnv, true);
      let result: SeedValue = { type: 'null', value: null };
      try {
        for (const stmt of ifStmt.thenBranch) {
          result = this.executeStatement(stmt);
        }
      } finally {
        this.environment = previousEnv;
      }
      return result;
    } else if (ifStmt.elseBranch) {
      const previousEnv = this.environment;
      this.environment = new Environment(previousEnv, true);
      let result: SeedValue = { type: 'null', value: null };
      try {
        for (const stmt of ifStmt.elseBranch) {
          result = this.executeStatement(stmt);
        }
      } finally {
        this.environment = previousEnv;
      }
      return result;
    }

    return { type: 'null', value: null };
  }

  private executeWhile(whileStmt: WhileStatement): SeedValue {
    while (this.isTruthy(this.evaluate(whileStmt.condition))) {
      const previousEnv = this.environment;
      this.environment = new Environment(previousEnv, true);
      try {
        for (const stmt of whileStmt.body) {
          this.executeStatement(stmt);
        }
      } catch (e) {
        if (e instanceof BreakException) break;
        if (e instanceof ContinueException) continue;
        throw e;
      } finally {
        this.environment = previousEnv;
      }
    }
    return { type: 'null', value: null };
  }

  private executeFor(forStmt: ForStatement): SeedValue {
    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv, true);

    try {
      if (forStmt.init) this.executeStatement(forStmt.init);

      while (forStmt.condition ? this.isTruthy(this.evaluate(forStmt.condition)) : true) {
        try {
          for (const stmt of forStmt.body) {
            this.executeStatement(stmt);
          }
        } catch (e) {
          if (e instanceof BreakException) return { type: 'null', value: null };
          if (e instanceof ContinueException) { /* continue to update */ }
          else throw e;
        }
        if (forStmt.update) this.executeStatement(forStmt.update);
      }
    } finally {
      this.environment = previousEnv;
    }

    return { type: 'null', value: null };
  }

  private executeForIn(forInStmt: ForInStatement): SeedValue {
    const iterable = this.evaluate(forInStmt.iterable);

    /**
     * `for v in coro`：**边 resume 边迭代**。
     *
     * 原先这里直接落到 `Cannot iterate over type: coroutine`，而 VM 已经支持
     * （`len(coroutine)` 走 `_values` 预展开，见 src/runtime/vm/builtins/collection.js:32）。
     * 有限协程上两种做法结果一致；按需推进的好处是无限生成器不会先把自己跑死。
     */
    if (iterable.type === 'coroutine') {
      const previousEnv = this.environment;
      this.environment = new Environment(previousEnv, true);
      try {
        while (true) {
          const step = this.resumeCoroutineStep(iterable);
          if (step.done) break;
          this.environment.define(forInStmt.variable, step.value);
          try {
            for (const stmt of forInStmt.body) this.executeStatement(stmt);
          } catch (e) {
            if (e instanceof BreakException) break;
            if (e instanceof ContinueException) continue;
            throw e;
          }
        }
      } finally {
        this.environment = previousEnv;
      }
      return { type: 'null', value: null };
    }

    let values: SeedValue[] = [];

    if (iterable.type === 'array') {
      values = iterable.value as SeedValue[];
    } else if (iterable.type === 'string') {
      values = Array.from(iterable.value as string).map((ch) => ({ type: 'string' as const, value: ch }));
    } else if (iterable.type === 'object') {
      values = Object.keys(iterable.value || {}).map((k) => ({ type: 'string' as const, value: k }));
    } else {
      throw new RuntimeError(`Cannot iterate over type: ${iterable.type}`);
    }

    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv, true);
    try {
      for (const item of values) {
        this.environment.define(forInStmt.variable, item);
        try {
          for (const stmt of forInStmt.body) {
            this.executeStatement(stmt);
          }
        } catch (e) {
          if (e instanceof BreakException) break;
          if (e instanceof ContinueException) continue;
          throw e;
        }
      }
    } finally {
      this.environment = previousEnv;
    }

    return { type: 'null', value: null };
  }

  private executeThrow(throwStmt: ThrowStatement): SeedValue {
    const value = this.evaluate(throwStmt.value);
    throw new RuntimeError(this.stringify(value));
  }

  /**
   * **协程体的可挂起语句执行器。**
   *
   * 原先协程体按「顶层语句」逐条执行，`while/if/try` 里的 `yield` 会中断整条
   * 语句、丢失循环状态。这里把控制流结构改写成 generator：`yield*` 递归下钻，
   * `Yield` 用原生 `yield` 真正挂起；叶子语句仍复用同步 `executeStatement`
   * （表达式求值本身不需要挂起）。
   *
   * 作用域与同步版本逐一对应：`if` 分支、`while` 每次迭代、`for` 整个循环、
   * `for-in` 整个循环各自创建块环境。
   */
  private *execCoroStmts(stmts: any[]): Generator<SeedValue, SeedValue, SeedValue> {
    let result: SeedValue = { type: 'null', value: null };
    for (const stmt of (stmts || [])) {
      result = yield* this.execCoroStmt(stmt);
    }
    return result;
  }

  private *execCoroBranch(stmts: any[]): Generator<SeedValue, SeedValue, SeedValue> {
    const previousEnv = this.environment;
    this.environment = new Environment(previousEnv, true);
    try {
      return yield* this.execCoroStmts(stmts);
    } finally {
      this.environment = previousEnv;
    }
  }

  private *execCoroTry(tryStmt: TryStatement): Generator<SeedValue, SeedValue, SeedValue> {
    let result: SeedValue = { type: 'null', value: null };
    let pending: any = null;
    let hasPending = false;

    try {
      try {
        result = yield* this.execCoroStmts(tryStmt.body);
      } catch (e) {
        if (e instanceof ReturnSignal || e instanceof BreakException
            || e instanceof ContinueException || e instanceof YieldSignal
            || e instanceof SelfTailCallSignal) {
          throw e;
        }
        if (tryStmt.catchClause) {
          if (tryStmt.catchClause.param) {
            this.environment.define(tryStmt.catchClause.param, {
              type: 'string',
              value: e instanceof Error ? e.message : String(e)
            });
          }
          result = yield* this.execCoroStmts(tryStmt.catchClause.body);
        } else {
          throw e;
        }
      }
    } catch (e) {
      pending = e;
      hasPending = true;
    } finally {
      if (tryStmt.finallyBlock) {
        yield* this.execCoroStmts(tryStmt.finallyBlock);
      }
    }

    if (hasPending) throw pending;
    return result;
  }

  private *execCoroStmt(stmt: any): Generator<SeedValue, SeedValue, SeedValue> {
    const nullValue: SeedValue = { type: 'null', value: null };
    const node: any = stmt && stmt.type === 'Action' && stmt.target ? stmt.target : stmt;

    switch (node.type) {
      case 'Yield': {
        const value: SeedValue = node.value ? this.evaluate(node.value) : nullValue;
        /**
         * 挂起时把环境交还调用方；恢复后切回**挂起那一刻**的环境
         *（循环体内是块环境，不能只用函数环境）。
         */
        const suspendedEnv = this.environment;
        this.environment = this.coroCallerEnv || suspendedEnv;
        yield value;
        this.environment = suspendedEnv;
        return nullValue;
      }
      case 'Block':
        return yield* this.execCoroStmts(node.statements);
      case 'If': {
        if (this.isTruthy(this.evaluate(node.condition))) {
          return yield* this.execCoroBranch(node.thenBranch);
        }
        if (node.elseBranch) {
          return yield* this.execCoroBranch(node.elseBranch);
        }
        return nullValue;
      }
      case 'While': {
        while (this.isTruthy(this.evaluate(node.condition))) {
          const previousEnv = this.environment;
          this.environment = new Environment(previousEnv, true);
          try {
            yield* this.execCoroStmts(node.body);
          } catch (e) {
            if (e instanceof BreakException) break;
            if (!(e instanceof ContinueException)) throw e;
          } finally {
            this.environment = previousEnv;
          }
        }
        return nullValue;
      }
      case 'For': {
        const previousEnv = this.environment;
        this.environment = new Environment(previousEnv, true);
        try {
          if (node.init) this.executeStatement(node.init);
          while (node.condition ? this.isTruthy(this.evaluate(node.condition)) : true) {
            try {
              yield* this.execCoroStmts(node.body);
            } catch (e) {
              if (e instanceof BreakException) return nullValue;
              if (!(e instanceof ContinueException)) throw e;
            }
            if (node.update) this.executeStatement(node.update);
          }
        } finally {
          this.environment = previousEnv;
        }
        return nullValue;
      }
      case 'ForIn': {
        const iterable = this.evaluate(node.iterable);
        // 协程体内的协程迭代：循环体里的 yield 仍能挂起外层协程
        if (iterable.type === 'coroutine') {
          const previousEnv = this.environment;
          this.environment = new Environment(previousEnv, true);
          try {
            while (true) {
              const step = this.resumeCoroutineStep(iterable);
              if (step.done) break;
              this.environment.define(node.variable, step.value);
              try {
                yield* this.execCoroStmts(node.body);
              } catch (e) {
                if (e instanceof BreakException) break;
                if (e instanceof ContinueException) continue;
                throw e;
              }
            }
          } finally {
            this.environment = previousEnv;
          }
          return nullValue;
        }
        let values: SeedValue[] = [];
        if (iterable.type === 'array') {
          values = iterable.value as SeedValue[];
        } else if (iterable.type === 'string') {
          values = Array.from(iterable.value as string).map((ch) => ({ type: 'string' as const, value: ch }));
        } else if (iterable.type === 'object') {
          values = Object.keys(iterable.value || {}).map((k) => ({ type: 'string' as const, value: k }));
        } else {
          throw new RuntimeError(`Cannot iterate over type: ${iterable.type}`);
        }
        const previousEnv = this.environment;
        this.environment = new Environment(previousEnv, true);
        try {
          for (const item of values) {
            this.environment.define(node.variable, item);
            try {
              yield* this.execCoroStmts(node.body);
            } catch (e) {
              if (e instanceof BreakException) break;
              if (!(e instanceof ContinueException)) throw e;
            }
          }
        } finally {
          this.environment = previousEnv;
        }
        return nullValue;
      }
      case 'Switch': {
        const switchValue = this.evaluate(node.expression);
        for (const caseClause of node.cases) {
          if (this.valuesEqual(switchValue, this.evaluate(caseClause.value))) {
            try {
              return yield* this.execCoroStmts(caseClause.body);
            } catch (e) {
              if (e instanceof BreakException) return nullValue;
              throw e;
            }
          }
        }
        if (node.defaultCase) {
          try {
            return yield* this.execCoroStmts(node.defaultCase);
          } catch (e) {
            if (e instanceof BreakException) return nullValue;
            throw e;
          }
        }
        return nullValue;
      }
      case 'Try':
        return yield* this.execCoroTry(node as TryStatement);
      case 'Break':
        throw new BreakException();
      case 'Continue':
        throw new ContinueException();
      default:
        return this.executeStatement(stmt);
    }
  }

  private executeCoroutineDef(coroDef: CoroutineDef, registerName = true): SeedValue {
    const closureEnv = this.environment;
    const self = this;

    const generatorFactory = function* (...callArgs: SeedValue[]): Generator<SeedValue, SeedValue, SeedValue> {
      const funcEnv = new Environment(closureEnv);
      for (let i = 0; i < coroDef.params.length; i++) {
        funcEnv.define(coroDef.params[i], callArgs[i] || { type: 'null', value: null });
      }
      const previousEnv = self.environment;
      self.environment = funcEnv;
      try {
        try {
          yield* self.execCoroStmts(coroDef.body);
        } catch (e) {
          if (e instanceof ReturnSignal) return e.value;
          if (e instanceof YieldSignal) {
            throw new RuntimeError(
              'yield in expression position is not supported inside a coroutine body; use a yield statement'
            );
          }
          throw e;
        }
      } finally {
        self.environment = previousEnv;
      }
      return { type: 'null', value: null };
    };

    const coroFn: SeedValue = {
      type: 'function',
      value: (...callArgs: SeedValue[]) => {
        const gen = generatorFactory(...callArgs);
        const coro: SeedValue = {
          type: 'coroutine',
          value: null,
          generator: gen,
          state: 'suspended',
          done: false
        };
        return coro;
      }
    };

    if (registerName) {
      this.functions.set(coroDef.name, coroFn);
      this.environment.define(coroDef.name, coroFn);
    }
    return coroFn;
  }

  /**
   * 推进协程一步，返回 `{ done, value }`。
   *
   * `coroutine.resume` 与 `for v in coro` 共用这一份实现：前者取 `value`，
   * 后者在 `done` 为真时结束循环。注意 `done` 那次**不产生迭代值** ——
   * 生成器最后 `return` 的值（我们的协程默认是 `null`）不会进循环体，
   * 与 Python / JS 的迭代器语义一致。
   */
  private resumeCoroutineStep(coro: SeedValue, sendValue?: SeedValue): { done: boolean; value: SeedValue } {
    if (coro.type !== 'coroutine' || !coro.generator) throw new RuntimeError('coroutine.resume() requires a coroutine');
    if (coro.done) return { done: true, value: { type: 'null', value: null } };
    const callerEnv = this.environment;
    const savedCoroCaller = this.coroCallerEnv;
    this.coroCallerEnv = callerEnv;
    try {
      const result = coro.generator.next(sendValue || { type: 'null', value: null });
      if (result.done) {
        coro.done = true;
        coro.state = 'done';
        return { done: true, value: result.value || { type: 'null', value: null } };
      }
      coro.state = 'suspended';
      return { done: false, value: result.value };
    } catch (e) {
      if (e instanceof YieldSignal) {
        coro.state = 'suspended';
        return { done: false, value: e.value as SeedValue };
      }
      if (e instanceof ReturnSignal) {
        coro.done = true;
        coro.state = 'done';
        return { done: true, value: e.value };
      }
      throw e;
    } finally {
      this.coroCallerEnv = savedCoroCaller;
      this.environment = callerEnv;
    }
  }

  private executeYield(yieldStmt: YieldStatement): SeedValue {
    const value: SeedValue = yieldStmt.value ? this.evaluate(yieldStmt.value) : { type: 'null', value: null };
    throw new YieldSignal(value);
  }

  private executeAsyncFunctionDef(fnDef: AsyncFunctionDef): SeedValue {
    /**
     * `async fn` 里出现 `yield` ⇒ 当**协程工厂**（yield 优先于 async）。
     *
     * VM 的 fiber 判定在 ASYNC 包装之前：`async fn ag(n){ yield ... }` 的
     * `ag(3)` 直接就是协程对象，`for v in ag(3)` 能迭代。解释器此前一律返回
     * promise，于是同一个程序在解释器报 `Cannot iterate over type: promise`
     * （VM 正常）—— 三端不一致。这里对齐 VM：有 yield 就交给协程实现。
     */
    if (this.bodyHasYield(fnDef.body)) {
      return this.executeCoroutineDef({ ...fnDef, type: 'CoroutineDef' } as CoroutineDef);
    }

    const closureEnv = this.environment;

    const asyncFn: SeedValue = {
      type: 'function',
      value: (...args: SeedValue[]): SeedValue => {
        // 调用即内联执行（与 VM 路径对齐，修掉 known:async-deferral）：
        // 身体同步跑到第一个真 await 才挂起，之后由语句级驱动器续跑
        //（见 executeStatementAsync）。无 await 的 async fn 同步跑完。
        const callerEnv = this.environment;
        const promise = (async (): Promise<SeedValue> => {
          const previousEnv = this.environment;
          const funcEnv = new Environment(closureEnv);

          for (let i = 0; i < fnDef.params.length; i++) {
            funcEnv.define(fnDef.params[i] || '', args[i] || { type: 'null', value: null });
          }

          this.environment = funcEnv;
          let result: SeedValue = { type: 'null', value: null };
          try {
            for (const stmt of fnDef.body) {
              result = await this.executeStatementAsync(stmt);
            }
          } catch (e) {
            if (e instanceof ReturnSignal) {
              return e.value;
            }
            throw e;
          } finally {
            this.environment = previousEnv;
          }
          return result;
        })();

        // 同步部分结束（跑完或挂在首个 await）：把 env 还给调用方，
        // 让调用方后续的同步语句在正确的作用域里执行。
        // 恢复执行时的 env 由 evaluateValueAsync 的挂起存档接管。
        this.environment = callerEnv;
        return promise as any;
      },
      params: fnDef.params,
      closure: closureEnv
    };

    this.functions.set(fnDef.name || '', asyncFn);
    this.environment.define(fnDef.name || '', asyncFn);
    return asyncFn;
  }

  /**
   * @param registerName 是否把函数名登记到当前作用域与函数表。
   *   **类方法必须传 false**：方法名（如 `pop`）若登记到全局，会和同名内置
   *   互相遮蔽 —— `class Stack { pop() { return pop(this.items) } }` 里的
   *   `pop` 会解析成方法自身，无限递归直到爆栈（scn_stack_queue）。
   */
  /**
   * **自动协程**：函数体里出现 `yield` 就当生成器工厂（与 VM 的 Fiber 行为一致）。
   *
   * 不递归进入嵌套函数/类方法：它们的 `yield` 只影响自身，不把外层函数
   * 变成协程。方法与闭包不参与自动检测（规范 §7.6：只覆盖函数声明）。
   */
  private bodyHasYield(body: any): boolean {
    let found = false;
    const walk = (n: any): void => {
      if (found || !n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        for (const item of n) walk(item);
        return;
      }
      const t = n.type;
      if (t === 'Yield' || t === 'YieldExpression' || t === 'YieldStmt') {
        found = true;
        return;
      }
      if (t === 'FunctionDef' || t === 'CoroutineDef' || t === 'AsyncFunctionDef'
          || t === 'FunctionExpression' || t === 'ArrowFunction' || t === 'Closure'
          || t === 'ClassDef' || t === 'MethodDef') {
        return;
      }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const v = n[k];
        if (v && typeof v === 'object') walk(v);
      }
    };
    walk(body);
    return found;
  }

  private executeFunctionDef(fnDef: FunctionDef, registerName = true): SeedValue {
    const closureEnv = this.environment;
    
    if (fnDef.genericParams && fnDef.genericParams.length > 0) {
      const genericFn: SeedValue = {
        type: 'genericFunction',
        name: fnDef.name,
        genericParams: fnDef.genericParams,
        definition: fnDef,
        closure: closureEnv,
        value: null,
        instantiate: (typeArgs: Map<string, SeedValue>) => {
          return this.instantiateGenericFunction(fnDef, typeArgs, closureEnv);
        }
      };
      if (registerName) {
        this.functions.set(fnDef.name, genericFn);
        this.environment.define(fnDef.name, genericFn);
      }
      return genericFn;
    }

    /**
     * 普通 `fn` 里出现 `yield` ⇒ 自动协程工厂。方法（`registerName === false`）
     * 不参与，避免与 CLC 的方法协程 ABI 产生未定义行为。
     */
    if (registerName && this.bodyHasYield(fnDef.body)) {
      return this.executeCoroutineDef({ ...fnDef, type: 'CoroutineDef' } as CoroutineDef, registerName);
    }

    const fn: SeedValue = {
      type: 'function',
      value: (...args: SeedValue[]) => {
        const previousEnv = this.environment;
        const previousFn = this.currentFnValue;
        let callArgs = args;
        try {
          // TCO：自尾调用时用新实参重跑函数体，而不是递归进入下一层 JS 栈。
          // `count_down(100000)` 这类循环式递归此前直接 `Maximum call stack size exceeded`。
          for (;;) {
            const funcEnv = new Environment(closureEnv);
            for (let i = 0; i < fnDef.params.length; i++) {
              funcEnv.define(fnDef.params[i], callArgs[i] || { type: 'null', value: null });
            }

            if (previousEnv && previousEnv.has('this')) {
              funcEnv.define('this', previousEnv.get('this'));
            }

            // 与 `this` 同理：方法体里的 `super` 需要知道「方法所属的类」。
            // 方法环境把它写进 `__class__`，这里透传进函数自己的环境，
            // 否则方法体内的 super() 会因为父链指向闭包（全局）而丢失该信息。
            if (previousEnv && previousEnv.has('__class__')) {
              funcEnv.define('__class__', previousEnv.get('__class__'));
            }

            this.environment = funcEnv;
            this.currentFnValue = fn;
            let result: SeedValue = { type: 'null', value: null };
            this.syncFnDepth++;
            try {
              for (const stmt of fnDef.body) {
                result = this.executeStatement(stmt);
              }
            } catch (e) {
              if (e instanceof ReturnSignal) {
                return e.value;
              }
              if (e instanceof SelfTailCallSignal) {
                callArgs = e.args;
                continue;
              }
              throw e;
            } finally {
              this.syncFnDepth--;
              this.environment = previousEnv;
              this.currentFnValue = previousFn;
            }

            return result;
          }
        } finally {
          // 兜底还原（正常路径已在内层 finally 还原）。
          this.environment = previousEnv;
          this.currentFnValue = previousFn;
        }
      },
      params: fnDef.params,
      closure: closureEnv
    };

    if (registerName) {
      this.functions.set(fnDef.name, fn);
      this.environment.define(fnDef.name, fn);
    }
    return fn;
  }
  
  private instantiateGenericFunction(fnDef: FunctionDef, typeArgs: Map<string, SeedValue>, closureEnv: Environment): SeedValue {
    const fn: SeedValue = {
      type: 'function',
      value: (...args: SeedValue[]) => {
        const previousEnv = this.environment;
        const funcEnv = new Environment(closureEnv);

        for (const [name, value] of typeArgs) {
          funcEnv.define(name, value);
        }

        for (let i = 0; i < fnDef.params.length; i++) {
          funcEnv.define(fnDef.params[i], args[i] || { type: 'null', value: null });
        }

        this.environment = funcEnv;
        const previousFn = this.currentFnValue;
        this.currentFnValue = fn;
        let result: SeedValue = { type: 'null', value: null };
        this.syncFnDepth++;
        try {
          for (const stmt of fnDef.body) {
            result = this.executeStatement(stmt);
          }
        } catch (e) {
          if (e instanceof ReturnSignal) {
            return e.value;
          }
          throw e;
        } finally {
          this.syncFnDepth--;
          this.environment = previousEnv;
          this.currentFnValue = previousFn;
        }

        return result;
      },
      params: fnDef.params,
      closure: closureEnv,
      typeArgs: Object.fromEntries(typeArgs)
    };
    return fn;
  }
  /**
   * 尾位置的自递归调用 -> `SelfTailCallSignal`（由函数包装器的 TCO 循环接手）。
   *
   * 只识别最稳的形状：`return <标识符>(...)` 且该标识符解析到**当前正在执行的函数本身**。
   * 识别失败时返回 null，退回普通求值（错误信息与行为保持不变）。
   */
  private tryTailCall(call: CallExpression, currentFn: SeedValue): SelfTailCallSignal | null {
    const calleeNode: any = call.callee;
    if (!calleeNode || calleeNode.type !== 'Identifier') return null;
    const name = calleeNode.name as string;
    if (!this.environment.has(name)) return null;
    if (this.environment.get(name) !== currentFn) return null;

    let args = call.args.map((arg) => this.evaluate(arg));
    // 与 evaluateCall 的「单数组实参摊开」保持同一口径，否则尾递归版语义会漂移。
    if (args.length === 1 && args[0]?.type === 'array'
        && Array.isArray(currentFn.params) && currentFn.params.length > 1) {
      args = args[0].value as SeedValue[];
    }
    return new SelfTailCallSignal(args);
  }

  private executeReturn(returnStmt: ReturnStatement): SeedValue {
    if (returnStmt.value && returnStmt.value.type === 'Call' && this.currentFnValue) {
      const tail = this.tryTailCall(returnStmt.value as CallExpression, this.currentFnValue);
      if (tail) throw tail;
    }
    const value: SeedValue = returnStmt.value ? this.evaluate(returnStmt.value) : { type: 'null' as const, value: null };
    throw new ReturnSignal(value);
  }

  /**
   * `import "<path>"` —— 文件模块加载。
   *
   * 语义与 **CLC 的编译期内联**（`selfhost/clc/clc_cli_full.seed` 的 `expandImports`）
   * 对齐：模块顶层执行后**新增的全部全局名**都算导出（不靠 `export` 关键字筛选），
   * `export` 只是透明标记（见 `executeExport`）。这与 VM 的文件模块口径一致 ——
   * `src/runtime/vm/import_policy.js` 的 `resolveFileModule` 就是"跑一遍子 VM，
   * 把相对初始 globals **新增**的名字全部当导出"。
   *
   * ⚠️ **与 VM 的已知分歧**：VM 的 `IMPORT` 操作码只把模块对象压栈，
   * 普通 `import "x"` **不往当前作用域注入任何名字**（只有 `import "x" as m`
   * 会把模块对象绑给 `m`）。所以
   *
   *     import "./lib.seed"
   *     print(greet("world"))     // lib.seed 里的 fn greet
   *
   * 在 VM 下是未定义/`null`，在解释器与 CLC 下都能用。
   * 探针的 `import` 组因此只做多文件自校验、**不**对比解释器
   * （见 tools/clc-feature-probe.js 的 `files` + `expected` 模式）。
   *
   * 路径解析：相对**进程 cwd**（与 VM 的 `resolveFileModule` 一致；CLC 用的是
   * 源文件目录 —— 这处分歧待统一）。先按原路径找，找不到再补 `.seed`。
   */
  /**
   * **内置命名模块表**（`import math` / `import math as m`）。
   *
   * VM 侧有一张内置模块表（`src/runtime/vm/bootstrap_wiring.js` 的
   * `createRuntimeModules`），解释器原先只认磁盘文件，于是 `import math` 报
   * `Module not found: 'math'` —— 与 VM 不一致（CLC 侧另行补齐，见 `src/cli.ts`
   * 的 `CLC_BUILTIN_MODULES`）。
   *
   * 只收录**解释器确实有等价实现**的模块：`math` 的成员直接引用已有的全局内置，
   * `coroutine` / `scheduler` / `regex` 引用已有的全局对象。缺实现的（http /
   * parallel / gpu…）宁可继续报 `Module not found`，也不静默返回空对象 ——
   * 空对象会把"模块不存在"变成难查的 `undefined`。
   */
  private getBuiltinModule(name: string): Map<string, SeedValue> | null {
    const collect = (into: Map<string, SeedValue>, names: string[]): void => {
      for (const n of names) {
        if (this.globals.has(n)) into.set(n, this.globals.get(n));
      }
    };
    if (name === 'math') {
      const mod = new Map<string, SeedValue>();
      collect(mod, ['sin', 'cos', 'tan', 'sqrt', 'pow', 'log', 'exp', 'abs', 'floor', 'ceil', 'round', 'min', 'max']);
      collect(mod, ['PI', 'E']);
      // VM 的 math 模块用小写 `pi` / `e`；这里两个拼写都给，避免跨端踩坑。
      if (mod.has('PI')) mod.set('pi', mod.get('PI')!);
      if (mod.has('E')) mod.set('e', mod.get('E')!);
      return mod.size > 0 ? mod : null;
    }
    const namespaceModules = ['coroutine', 'scheduler', 'regex'];
    if (namespaceModules.includes(name)) {
      const obj = this.globals.has(name) ? this.globals.get(name) : null;
      if (obj && obj.properties) return new Map(obj.properties);
      return null;
    }
    return null;
  }

  private executeImport(importStmt: ImportStatement): SeedValue {
    /**
     * 内置模块优先于磁盘解析：`import math` 不该去找 `math.seed`。
     * 绑定口径与文件模块完全一致（见下方注释）：有别名只绑对象，无别名注入裸名。
     */
    const builtinModule = this.getBuiltinModule(importStmt.module);
    if (builtinModule) {
      if (importStmt.alias) {
        this.environment.define(importStmt.alias, {
          type: 'object',
          value: null,
          properties: new Map(builtinModule),
        });
      } else {
        /**
         * 无别名时的口径（实测对齐 VM）：**模块名本身也是一个命名空间对象**，
         * 同时把成员注入裸名 —— `import math` 之后 `math.sqrt(4)` 与 `sqrt(4)`
         * 都能用（VM 上两种写法都通过，见 scratch/coro-probe/import_*.seed）。
         */
        const namespace: SeedValue = {
          type: 'object',
          value: null,
          properties: new Map(builtinModule),
        };
        this.environment.define(importStmt.module, namespace);
        const names = importStmt.items && importStmt.items.length > 0
          ? importStmt.items
          : Array.from(builtinModule.keys());
        for (const name of names) {
          if (builtinModule.has(name)) this.environment.define(name, builtinModule.get(name)!);
        }
      }
      return { type: 'null', value: null };
    }

    const resolved = this.resolveModulePath(importStmt.module);
    if (!resolved) {
      throw new RuntimeError(`Module not found: '${importStmt.module}'`);
    }

    let exports = this.moduleCache.get(resolved);
    if (!exports) {
      exports = this.loadModule(resolved);
      this.moduleCache.set(resolved, exports);
    }

    // `import "x" as m` → 命名空间对象绑到 m（与 VM 的 alias 行为一致）
    if (importStmt.alias) {
      this.environment.define(importStmt.alias, {
        type: 'object',
        value: null,
        properties: new Map(exports),
      });
    }

    // 口径（与 VM 一致）：
    //   `import "x" as m`     -> **只**绑命名空间对象（不注入裸名）
    //   `import "x"`          -> 注入模块的全部导出名
    //   `import "x" { a, b }` -> 只注入列出的名字
    if (!importStmt.alias) {
      const names = importStmt.items && importStmt.items.length > 0
        ? importStmt.items
        : Array.from(exports.keys());
      for (const name of names) {
        if (exports.has(name)) this.environment.define(name, exports.get(name)!);
      }
    }
    return { type: 'null', value: null };
  }

  /** 把模块路径解析成磁盘上的真实文件：源文件目录优先，cwd 兜底；原路径优先，其次补 `.seed`。 */
  private resolveModulePath(moduleName: string): string | null {
    const fs = require('fs');
    const path = require('path');
    const candidates: string[] = [];
    if (path.isAbsolute(moduleName)) {
      candidates.push(moduleName);
    } else {
      if (this.sourcePath) candidates.push(path.resolve(path.dirname(this.sourcePath), moduleName));
      candidates.push(path.resolve(moduleName));
    }
    for (const base of candidates) {
      for (const p of [base, base + '.seed']) {
        try {
          if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
        } catch (e) {
          // 继续尝试下一个候选
        }
      }
    }
    return null;
  }

  /**
   * 执行一个模块，返回它**新增**的全部全局名（= 导出）。
   *
   * 模块跑在一个以 `globals` 为父的**子环境**里，所以它自己的 `fn` / `let` 定义
   * 落在子环境（不污染全局）；模块里若给**已存在的全局**赋值则会写到 globals，
   * 这里用"跑前快照"把这类新增也收进来 —— 与 `resolveFileModule` 的
   * `initialGlobals` 差集做法一致。
   */
  private loadModule(resolvedPath: string): Map<string, SeedValue> {
    const fs = require('fs');
    const { parse } = require('./parser');
    const source = fs.readFileSync(resolvedPath, 'utf-8');
    const program = parse(source);

    const globalsBefore = new Set(this.globals.getAll().keys());
    const moduleEnv = new Environment(this.globals);
    const previousEnv = this.environment;
    const previousSourcePath = this.sourcePath;
    this.environment = moduleEnv;
    // 模块内部的 import 相对**模块自己**解析
    this.sourcePath = resolvedPath;
    try {
      for (const stmt of program.statements) {
        this.executeStatement(stmt);
      }
    } finally {
      this.environment = previousEnv;
      this.sourcePath = previousSourcePath;
    }

    const exports = new Map<string, SeedValue>();
    for (const [name, value] of moduleEnv.getAll()) exports.set(name, value);
    for (const [name, value] of this.globals.getAll()) {
      if (!globalsBefore.has(name) && !exports.has(name)) exports.set(name, value);
    }
    return exports;
  }

  /**
   * `export` 是**透明标记**：把被声明的语句照常执行即可。
   *
   * 此前这里会 `console.log("Exported: ...")` —— 那是调试残留，既污染程序输出，
   * 又与 CLC（`parseExportStmt` 直接返回内层语句）和 VM（`ast_helpers.js` 的
   * `convertAst` 对 `Export` 直接 unwrap 内层声明）的语义都不符。
   */
  private executeExport(exportStmt: ExportStatement): SeedValue {
    return this.executeStatement(exportStmt.declaration);
  }

  private executeClassDef(classDef: ClassDef): SeedValue {
    const classValue: SeedValue = {
      type: 'class',
      value: classDef.name,
      properties: new Map(),
      superClass: classDef.superClass
    };

    if (classDef.superClass) {
      const parentClassValue = this.environment.get(classDef.superClass);
      if (parentClassValue.type === 'class' && parentClassValue.properties) {
        for (const [key, val] of parentClassValue.properties) {
          if (!classValue.properties!.has(key)) {
            classValue.properties!.set(key, val);
          }
        }
      }
    }

    for (const prop of classDef.properties) {
      const propValue: SeedValue = prop.value ? this.evaluate(prop.value) : { type: 'null' as const, value: null };
      classValue.properties!.set(prop.name, propValue);
    }

    for (const method of classDef.methods) {
      // 类方法不登记到外层作用域（否则 `pop` 之类的方法名会遮蔽同名内置）。
      const methodFn = this.executeFunctionDef(method, false);
      classValue.properties!.set(method.name, methodFn);
    }

    this.classes.set(classDef.name, classDef);
    this.environment.define(classDef.name, classValue);
    return classValue;
  }

  private evaluateNoJit(expr: ExpressionNode): SeedValue {
    if (expr.type === 'Assignment') {
      return this.evaluateAssignmentCore(expr as AssignmentExpression);
    }
    return this.expressionDispatchCore(expr);
  }

  private jitBindings(): InterpreterJitBindings {
    if (!this.jitBindingsCache) {
      this.jitBindingsCache = {
        envGet: (name) => this.environment.get(name),
        assignIdentifier: (name, val) => {
          this.bindIdentifier(name, val as SeedValue);
        },
        evalSlow: (e) => this.evaluateNoJit(e),
        isTruthy: (v) => this.isTruthy(v as SeedValue),
        equalValues: (a, b) => this.isEqual(a as SeedValue, b as SeedValue),
      };
    }
    return this.jitBindingsCache;
  }

  private evaluate(expr: ExpressionNode): SeedValue {
    if (expr.type === 'Assignment') {
      const assign = expr as AssignmentExpression;
      if (this.interpJit && !this.skipInterpJitTier && expressionEligibleForInterpJit(assign.value)) {
        try {
          const hit = this.interpJit.tryAssignment(this.jitBindings(), assign);
          if (hit !== INTERP_JIT_MISS) return hit as SeedValue;
        } catch (e: any) {
          if (e instanceof InterpreterJitRuntimeError) {
            throw new RuntimeError(e.message);
          }
          throw e;
        }
      }
      return this.evaluateAssignmentCore(assign);
    }

    if (this.interpJit && !this.skipInterpJitTier && expressionEligibleForInterpJit(expr)) {
      try {
        const hit = this.interpJit.tryExpr(this.jitBindings(), expr);
        if (hit !== INTERP_JIT_MISS) return hit as SeedValue;
      } catch (e: any) {
        if (e instanceof InterpreterJitRuntimeError) {
          throw new RuntimeError(e.message);
        }
        throw e;
      }
    }

    return this.expressionDispatchCore(expr);
  }

  private expressionDispatchCore(expr: ExpressionNode): SeedValue {
    if ((expr as any).type === 'Precomputed') {
      // 深层 await 的产物：prepareAwaitTree 已把 await 解析成真值
      return (expr as any).value as SeedValue;
    }
    switch (expr.type) {
      case 'NounRef':
        return this.evaluateNounRef(expr as NounReference);
      case 'TextLiteral':
        return { type: 'string', value: (expr as TextLiteral).value };
      case 'NumberLiteral':
        return { type: 'number', value: (expr as NumberLiteral).value };
      case 'BooleanLiteral':
        return { type: 'boolean', value: (expr as any).value };
      case 'NullLiteral':
        return { type: 'null', value: null };
      case 'ArrowFunction':
        return this.evaluateArrowFunction(expr as any);
      case 'BinaryOp':
        return this.evaluateBinary(expr as BinaryExpression);
      case 'Call':
        return this.evaluateCall(expr as CallExpression);
      case 'GenericCall':
        return this.evaluateGenericCall(expr as GenericCallExpression);
      case 'SuperCallExpression':
        return this.evaluateSuperCall(expr as SuperCallExpression);
      case 'ObjectLiteral':
        return this.evaluateObject(expr as ObjectLiteral);
      case 'ArrayLiteral':
        return this.evaluateArray(expr as ArrayLiteral);
      case 'Member':
        return this.evaluateMember(expr as MemberExpression);
      case 'Logical':
        return this.evaluateLogical(expr as LogicalExpression);
      case 'Conditional':
        return this.evaluateConditional(expr as ConditionalExpression);
      case 'Await':
        return this.evaluateAwait(expr as AwaitExpression);
      case 'Unary':
        return this.evaluateUnary(expr as UnaryExpression);
      case 'Identifier':
        return this.evaluateIdentifier(expr as Identifier);
      case 'Block':
        return this.evaluateBlock(expr as any);
      case 'Match':
        return this.evaluateMatch(expr as any);
      case 'YieldExpr':
        return this.evaluateYieldExpr(expr as YieldExpression);
      case 'MacroCall':
        return this.evaluateMacroCall(expr as MacroCall);
      default:
        throw new RuntimeError(`Unknown expression type: ${(expr as any).type}`);
    }
  }

  private evaluateSuperCall(superCall: SuperCallExpression): SeedValue {
    const thisValue = this.environment.get('this');
    if (!thisValue || thisValue.type !== 'instance') {
      throw new RuntimeError('super can only be used inside a class method');
    }
    const args = superCall.args.map(arg => this.evaluate(arg));
    const methodName = (superCall as any).method || 'init';

    // `super` 必须从「**当前正在执行的方法所属的类**」的父类开始查找，
    // 而不是「**实例**的父类」（thisValue.superClass）。
    //
    // 用实例的 superClass 在三层及以上继承时会无限递归：
    // C.init 里的 super() 找到 B.init，进入 B.init 后 this 仍是同一个实例，
    // thisValue.superClass 依旧等于 B → super() 又解析回 B.init。
    // 方法所属类由调用方写进环境的内部绑定 `__class__`（见各方法环境构造处）。
    const ownerName = this.environment.has('__class__')
      ? (this.environment.get('__class__').value as string)
      : undefined;
    let currentClassName: string | undefined;
    if (ownerName && this.environment.has(ownerName)) {
      const ownerClass = this.environment.get(ownerName);
      currentClassName = ownerClass.type === 'class' ? ownerClass.superClass : undefined;
    } else {
      // 兜底：没有方法所属类信息（例如直接调用一个未绑定的方法值）时退回旧行为
      currentClassName = thisValue.superClass;
    }

    while (currentClassName) {
      const classValue = this.environment.get(currentClassName);
      if (classValue.type === 'class' && classValue.properties) {
        const method = classValue.properties.get(methodName);
        if (method && method.type === 'function') {
          const previousEnv = this.environment;
          const methodEnv = new Environment(this.globals);
          methodEnv.define('this', thisValue);
          // 递归调用父类方法时，父类方法里的 super() 要接着往上找
          methodEnv.define('__class__', { type: 'string', value: currentClassName });
          this.environment = methodEnv;
          try {
            return method.value(...args);
          } catch (e) {
            if (e instanceof ReturnSignal) return e.value;
            throw e;
          } finally {
            this.environment = previousEnv;
          }
        }
      }
      currentClassName = classValue.superClass;
    }
    throw new RuntimeError(`No super method '${methodName}' found`);
  }

  private evaluateYieldExpr(yieldExpr: YieldExpression): SeedValue {
    const value: SeedValue = yieldExpr.value ? this.evaluate(yieldExpr.value) : { type: 'null', value: null };
    throw new YieldSignal(value);
  }

  private evaluateMacroCall(macroCall: MacroCall): SeedValue {
    const macro = this.macroDefs.get(macroCall.name);
    if (!macro) throw new RuntimeError(`Undefined macro: ${macroCall.name}`);

    if (macro.procedural) {
      const macroEnv = new Environment(this.globals);
      for (let i = 0; i < macro.params.length; i++) {
        macroEnv.define(macro.params[i], macroCall.args[i] ? this.evaluate(macroCall.args[i]) : { type: 'null', value: null });
      }
      const previousEnv = this.environment;
      this.environment = macroEnv;
      let macroResult: SeedValue = { type: 'null', value: null };
      try {
        for (const stmt of macro.body) {
          try {
            this.executeStatement(stmt);
          } catch (e) {
            if (e instanceof ReturnSignal) {
              macroResult = e.value;
              break;
            }
            throw e;
          }
        }
      } finally {
        this.environment = previousEnv;
      }

      if (macroResult.type === 'object' && macroResult.properties) {
        const nodeType = macroResult.properties.get('type')?.value;
        if (nodeType === 'NumberLiteral') {
          const val = macroResult.properties.get('value');
          return val || { type: 'number', value: 0 };
        }
        if (nodeType === 'StringLiteral') {
          const val = macroResult.properties.get('value');
          return val || { type: 'string', value: '' };
        }
        if (nodeType === 'Identifier') {
          const name = macroResult.properties.get('name');
          if (name) {
            try { return this.environment.get(name.value as string); }
            catch { return name; }
          }
        }
        if (nodeType === 'BinaryOp') {
          const op = macroResult.properties.get('operator')?.value;
          const left = macroResult.properties.get('left');
          const right = macroResult.properties.get('right');
          if (left && right && op) {
            const leftVal = this.evaluateMacroResultNode(left);
            const rightVal = this.evaluateMacroResultNode(right);
            return this.evaluateBinaryOp(op, leftVal, rightVal);
          }
        }
        if (nodeType === 'Unary') {
          const op = macroResult.properties.get('operator')?.value;
          const operand = macroResult.properties.get('operand');
          if (operand && op) {
            const val = this.evaluateMacroResultNode(operand);
            if (op === '-') return { type: 'number', value: -val.value };
            if (op === '!') return { type: 'boolean', value: !val.value };
          }
        }
      }
      return macroResult;
    }

    const argValues = macroCall.args.map(a => this.evaluate(a));
    const macroEnv = new Environment(this.globals);
    for (let i = 0; i < macro.params.length; i++) {
      macroEnv.define(macro.params[i], argValues[i] || { type: 'null', value: null });
    }
    const previousEnv = this.environment;
    this.environment = macroEnv;
    let result: SeedValue = { type: 'null', value: null };
    try {
      for (const stmt of macro.body) {
        try {
          result = this.executeStatement(stmt);
        } catch (e) {
          if (e instanceof ReturnSignal) { result = e.value; break; }
          throw e;
        }
      }
    } finally {
      this.environment = previousEnv;
    }
    return result;
  }

  private evaluateMacroResultNode(node: SeedValue): SeedValue {
    if (node.type === 'number') return node;
    if (node.type === 'string') return node;
    if (node.type === 'object' && node.properties) {
      const nodeType = node.properties.get('type')?.value;
      if (nodeType === 'NumberLiteral') return node.properties.get('value') || { type: 'number', value: 0 };
      if (nodeType === 'Identifier') {
        const name = node.properties.get('name')?.value;
        if (name) {
          try { return this.environment.get(name as string); }
          catch { return { type: 'number', value: 0 }; }
        }
      }
      if (nodeType === 'BinaryOp') {
        const op = node.properties.get('operator')?.value;
        const left = node.properties.get('left');
        const right = node.properties.get('right');
        if (left && right && op) {
          return this.evaluateBinaryOp(op, this.evaluateMacroResultNode(left), this.evaluateMacroResultNode(right));
        }
      }
    }
    return node;
  }

  private evaluateBinaryOp(op: string, left: SeedValue, right: SeedValue): SeedValue {
    switch (op) {
      case '+': return { type: typeof left.value === 'string' || typeof right.value === 'string' ? 'string' : 'number', value: left.value + right.value };
      case '-': return { type: 'number', value: left.value - right.value };
      case '*': return { type: 'number', value: left.value * right.value };
      case '/': return { type: 'number', value: right.value !== 0 ? left.value / right.value : 0 };
      case '%': return { type: 'number', value: left.value % right.value };
      case '<': return { type: 'boolean', value: left.value < right.value };
      case '>': return { type: 'boolean', value: left.value > right.value };
      case '<=': return { type: 'boolean', value: left.value <= right.value };
      case '>=': return { type: 'boolean', value: left.value >= right.value };
      case '==': return { type: 'boolean', value: left.value === right.value };
      case '!=': return { type: 'boolean', value: left.value !== right.value };
      default: return { type: 'number', value: 0 };
    }
  }

  private evaluateBlock(block: { statements: StatementNode[] }): SeedValue {
    let result: SeedValue = { type: 'null', value: null };
    for (const stmt of block.statements) {
      result = this.executeStatement(stmt);
    }
    return result;
  }

  private evaluateMatch(match: any): SeedValue {
    const value = this.evaluate(match.expression);
    
    for (const case_ of match.cases) {
      const bindings = this.matchPattern(case_.pattern, value);
      if (bindings === null) {
        continue;
      }

      // 绑定必须**先**进环境，守卫才看得见它们。
      // 缺陷实录（修复前）：守卫在 `new Environment` 之前求值，于是
      //   match p { {x, y} if x > 3 => "big" _ => "small" }
      // 报 `Undefined`——`x` 还不存在。CLC 侧一直是对的。
      const previousEnv = this.environment;
      this.environment = new Environment(this.environment, true);

      try {
        for (const [name, boundValue] of Object.entries(bindings)) {
          this.environment.define(name, boundValue as SeedValue);
        }

        if (case_.guard) {
          const guardResult = this.evaluate(case_.guard);
          if (!this.isTruthy(guardResult)) {
            this.environment = previousEnv;
            continue;
          }
        }

        let result: SeedValue = { type: 'null', value: null };
        for (const stmt of case_.body) {
          result = this.executeStatement(stmt);
        }
        this.environment = previousEnv;
        return result;
      } catch (e) {
        // 分支体里的 return / break / throw 以信号形式抛出，环境必须复位再继续传播
        this.environment = previousEnv;
        throw e;
      }
    }
    
    throw new RuntimeError('No matching pattern found');
  }

  /** Match 表达式的异步镜像：分支体与守卫都可挂起（由深层 await 解析驱动）。 */
  private async evaluateMatchAsync(match: any): Promise<SeedValue> {
    const value = await this.evaluateValueAsync(match.expression);

    for (const case_ of match.cases) {
      const bindings = this.matchPattern(case_.pattern, value);
      if (bindings === null) {
        continue;
      }

      const previousEnv = this.environment;
      this.environment = new Environment(this.environment, true);

      try {
        for (const [name, boundValue] of Object.entries(bindings)) {
          this.environment.define(name, boundValue as SeedValue);
        }

        if (case_.guard) {
          const guardResult = await this.evaluateValueAsync(case_.guard);
          if (!this.isTruthy(guardResult)) {
            this.environment = previousEnv;
            continue;
          }
        }

        let result: SeedValue = { type: 'null', value: null };
        for (const stmt of case_.body) {
          result = await this.executeStatementAsync(stmt);
        }
        this.environment = previousEnv;
        return result;
      } catch (e) {
        this.environment = previousEnv;
        throw e;
      }
    }

    throw new RuntimeError('No matching pattern found');
  }

  private matchPattern(pattern: any, value: SeedValue): Record<string, SeedValue> | null {
    switch (pattern.kind) {
      case 'wildcard':
        return {};
        
      case 'literal':
        const literalType = this.getTypeName(pattern.value) as SeedValue['type'];
        if (this.isEqual(value, { type: literalType, value: pattern.value })) {
          return {};
        }
        return null;
        
      case 'identifier':
        return { [pattern.name]: value };
        
      case 'range':
        if (value.type === 'number') {
          const num = value.value as number;
          if (num >= pattern.start && num <= pattern.end) {
            return {};
          }
        }
        return null;
        
      case 'or':
        for (const p of pattern.patterns) {
          const result = this.matchPattern(p, value);
          if (result !== null) {
            return result;
          }
        }
        return null;
        
      case 'array': {
        if (value.type !== 'array') return null;
        const arr = value.value as SeedValue[];
        // `[a, ...rest]` 是「至少 len 个」而不是「恰好 len 个」。
        // 修复前写死 `!==`，于是多一个元素就静默落到默认分支（探针打 0 不报错）。
        if (pattern.rest) {
          if (arr.length < pattern.elements.length) return null;
        } else if (arr.length !== pattern.elements.length) {
          return null;
        }

        const bindings: Record<string, SeedValue> = {};
        for (let i = 0; i < pattern.elements.length; i++) {
          const result = this.matchPattern(pattern.elements[i], arr[i]);
          if (result === null) return null;
          Object.assign(bindings, result);
        }
        if (pattern.rest) {
          bindings[pattern.rest] = { type: 'array', value: arr.slice(pattern.elements.length) };
        }
        return bindings;
      }

      case 'object': {
        if (value.type !== 'object') return null;
        // 解释器的对象值长这样：{ type: 'object', value: null, properties: Map }
        // —— 属性在 `.properties` 上，`.value` 是 null。
        // 修复前这里取 `value.value as Map` 然后 `.get(...)`，实测
        // `Runtime Error: Cannot read properties of null (reading 'get')`。
        const obj = (value.properties || new Map()) as Map<string, SeedValue>;
        const objBindings: Record<string, SeedValue> = {};

        for (const prop of pattern.properties) {
          const propValue = obj.get(prop.key);
          if (propValue === undefined) {
            if (prop.default) {
              const defaultVal = this.evaluate(prop.default);
              Object.assign(objBindings, this.matchPattern(prop.pattern, defaultVal) || {});
              continue;
            }
            return null;
          }
          const result = this.matchPattern(prop.pattern, propValue);
          if (result === null) return null;
          Object.assign(objBindings, result);
        }
        
        if (pattern.rest) {
          const restObj = new Map<string, SeedValue>();
          for (const [key, val] of obj) {
            if (!pattern.properties.find((p: any) => p.key === key)) {
              restObj.set(key, val);
            }
          }
          // 与 evaluateObject 一致：属性在 properties 上，value 为 null
          objBindings[pattern.rest] = { type: 'object', value: null, properties: restObj };
        }
        
        return objBindings;
      }

      case 'type': {
        if (this.typeNameMatches(pattern.typeName, value)) {
          if (pattern.pattern) {
            return this.matchPattern(pattern.pattern, value);
          }
          return {};
        }
        return null;
      }

      default:
        return null;
    }
  }

  /**
   * 类型模式（`n is int`）的名字解析。
   *
   * 修复前只做两件事：`getTypeName(value.value) === typeName` 和
   * `value.type === typeName`。于是 `n is int` 恒不匹配（运行时类型名是 `number`），
   * 整个分支被跳过、静默落到默认分支。别名集合与 CLC 侧
   * （`src/cli.ts` 的 `compileMatchPattern`）保持一致，避免两条后端语义漂移。
   */
  private typeNameMatches(typeName: string, value: SeedValue): boolean {
    const t = String(typeName || '').toLowerCase();
    const numeric = ['int', 'integer', 'number', 'num', 'long', 'float', 'double', 'i32', 'i64', 'f64'];
    const stringy = ['string', 'str', 'text', 'char'];
    const boolean = ['bool', 'boolean'];
    const arrays = ['array', 'list'];
    const objects = ['object', 'map', 'dict'];
    const callables = ['function', 'fn', 'func'];

    if (numeric.includes(t)) return value.type === 'number';
    if (stringy.includes(t)) return value.type === 'string';
    if (boolean.includes(t)) return value.type === 'boolean';
    if (arrays.includes(t)) return value.type === 'array';
    if (objects.includes(t)) return value.type === 'object' || value.type === 'map';
    if (callables.includes(t)) return value.type === 'function' || value.type === 'genericFunction';
    if (t === 'null' || t === 'nil') return value.type === 'null' || value.type === 'undefined';
    if (t === 'any' || t === 'unknown') return true;

    // 未收录的名字退回字面比较（保持原来的行为，不擅自扩大匹配面）
    return value.type === typeName || this.getTypeName(value.value) === typeName;
  }

  private getTypeName(value: any): string {
    if (value === null) return 'null';
    if (typeof value === 'number') return 'number';
    if (typeof value === 'string') return 'string';
    if (typeof value === 'boolean') return 'boolean';
    if (Array.isArray(value)) return 'array';
    if (value instanceof Map) return 'object';
    return typeof value;
  }

  private evaluateNounRef(ref: NounReference): SeedValue {
    if (this.nounStore.has(ref.index)) {
      return this.nounStore.get(ref.index)!;
    }
    return { type: 'null', value: null };
  }

  /**
   * 算术运算的数值化（与 VM 的 `normalizeNumericOperand` 对齐）。
   *
   * VM 把「单字符字符串」当作字符码参与 `- * / %` 等算术：
   * `charAt(s i)` 返回 1 字符串，但 `hash * 256 + charAt(...)` 实际按码点计算。
   * 解释器此前直接做 JS 运算，`number * 'a'` → NaN，
   * 于是 rabinKarp 之类的字符串哈希算法结果全错（string_search 场景）。
   */
  private numericValue(v: SeedValue): number {
    const raw = v.value;
    if (typeof raw === 'string') {
      // 数字字符保持数值语义：`"3" * 1` → 3（与 VM 实测及 `test-vm-loop-unroll` 的
      // 「字符串上的 +0 / 0+ / *1 / 1* 保持解释器语义」一致）。
      if (raw.length === 1) {
        return raw >= '0' && raw <= '9' ? Number(raw) : raw.charCodeAt(0);
      }
      const m = raw.match(/^(-?\d+(?:\.\d+)?)(.)$/);
      if (m) return Number(m[1]) + m[2].charCodeAt(0);
      return Number(raw);
    }
    return raw as number;
  }

  private evaluateBinary(bin: BinaryExpression): SeedValue {
    const left = this.evaluate(bin.left);
    const right = this.evaluate(bin.right);

    switch (bin.operator) {
      case '+':
        if (left.type === 'string' || right.type === 'string') {
          return { type: 'string', value: this.stringify(left) + this.stringify(right) };
        }
        return { type: 'number', value: (left.value as number) + (right.value as number) };
      case '-':
        return { type: 'number', value: this.numericValue(left) - this.numericValue(right) };
      case '*':
        return { type: 'number', value: this.numericValue(left) * this.numericValue(right) };
      case '/': {
        const divisor = this.numericValue(right);
        if (divisor === 0) throw new RuntimeError('Division by zero');
        return { type: 'number', value: this.numericValue(left) / divisor };
      }
      case '%': {
        const divisor = this.numericValue(right);
        if (divisor === 0) throw new RuntimeError('Division by zero');
        return { type: 'number', value: this.numericValue(left) % divisor };
      }
      case '==':
        return { type: 'boolean', value: this.isEqual(left, right) };
      case '!=':
        return { type: 'boolean', value: !this.isEqual(left, right) };
      case '<':
        if (left.type === 'string' && right.type === 'string') return { type: 'boolean', value: (left.value as string) < (right.value as string) };
        return { type: 'boolean', value: (left.value as number) < (right.value as number) };
      case '>':
        if (left.type === 'string' && right.type === 'string') return { type: 'boolean', value: (left.value as string) > (right.value as string) };
        return { type: 'boolean', value: (left.value as number) > (right.value as number) };
      case '<=':
        if (left.type === 'string' && right.type === 'string') return { type: 'boolean', value: (left.value as string) <= (right.value as string) };
        return { type: 'boolean', value: (left.value as number) <= (right.value as number) };
      case '>=':
        if (left.type === 'string' && right.type === 'string') return { type: 'boolean', value: (left.value as string) >= (right.value as string) };
        return { type: 'boolean', value: (left.value as number) >= (right.value as number) };
      case '&':
        return { type: 'number', value: (left.value as number) & (right.value as number) };
      case '|':
        return { type: 'number', value: (left.value as number) | (right.value as number) };
      case '^':
        return { type: 'number', value: (left.value as number) ^ (right.value as number) };
      case '<<':
        return { type: 'number', value: (left.value as number) << (right.value as number) };
      case '>>':
        return { type: 'number', value: (left.value as number) >> (right.value as number) };
      case '>>>':
        return { type: 'number', value: (left.value as number) >>> (right.value as number) };
      default:
        throw new RuntimeError(`Unknown binary operator: ${bin.operator}`);
    }
  }

  private evaluateCall(call: CallExpression): SeedValue {
    /**
     * **方法式内置调用**：`arr.map(f)` / `s.upper()` / `arr.join("-")`。
     *
     * 解释器原先只有函数式写法（`map(arr, f)`）：`.map(...)` 先求值成
     * `Member` → `null`，再 `Cannot call non-function: null`。
     * 但 `docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md` 的数组方法表（map/filter/reduce/
     * find/findIndex/every/some/forEach/...）写的是方法式，CLC 也一直按方法式生成
     * （见 `src/cli.ts` 的 `methodProp === 'map'` 等分支）——**默认后端反而是坏的**。
     *
     * 实现：接收者是数组/字符串时，把方法名当内置函数查全局表，接收者作为第一个实参。
     * 这样两套写法共享同一份实现，不会各自漂移。
     */
    const calleeNode: any = call.callee;
    if (calleeNode && calleeNode.type === 'Member' && !calleeNode.computed) {
      const methodName = typeof calleeNode.property === 'string'
        ? calleeNode.property
        : (calleeNode.property?.name || '');
      if (methodName) {
        const receiver = this.evaluate(calleeNode.object);
        if (receiver.type === 'promise' && (methodName === 'then' || methodName === 'catch')) {
          const methodArgs = call.args.map(arg => this.evaluate(arg));
          const onFulfilled = methodName === 'then' ? methodArgs[0] : undefined;
          const onRejected = methodName === 'then' ? methodArgs[1] : methodArgs[0];
          return this.promiseThen(receiver, onFulfilled, onRejected);
        }
        if (receiver.type === 'array' || receiver.type === 'string') {
          const builtin = this.globals.has(methodName) ? this.globals.get(methodName) : null;
          if (builtin && builtin.type === 'function') {
            const methodArgs = call.args.map(arg => this.evaluate(arg));
            try {
              const result = builtin.value(receiver, ...methodArgs);
              if (result instanceof Promise) {
                return { type: 'promise' as const, value: result };
              }
              return result as SeedValue;
            } catch (e) {
              if (e instanceof ReturnSignal) return e.value;
              throw e;
            }
          }
          throw new RuntimeError(`${receiver.type} has no method '${methodName}'`);
        }
      }
    }

    let callee = this.evaluate(call.callee);
    /**
     * **函数名优先于同名变量**（与 VM 对齐）。
     *
     * VM 把函数与内置放进独立函数表，调用点按名字解析函数常量；因此像
     * `fn kmpSearch(...){ len = 0 ... len(pattern) }`（局部变量遮蔽了内置 `len`）
     * 在 VM 里仍能调用 `len()`。解释器此前直接读环境，得到数字 0 →
     * `Cannot call non-function: number`（string_search 场景）。
     *
     * 仅当环境求值结果**不可调用**时才回退到函数表/全局表，
     * 不改变「局部函数变量 / 形参本身是函数」的正常调用。
     */
    if (calleeNode && calleeNode.type === 'Identifier' &&
        callee.type !== 'function' && callee.type !== 'genericFunction' && callee.type !== 'class') {
      const name: string = calleeNode.name;
      const candidates: SeedValue[] = [];
      const fromFunctions = this.functions.get(name);
      if (fromFunctions) candidates.push(fromFunctions);
      if (this.globals.has(name)) candidates.push(this.globals.get(name));
      const callable = candidates.find((c) => c.type === 'function' || c.type === 'genericFunction' || c.type === 'class');
      if (callable) callee = callable;
    }
    let args = call.args.map(arg => this.evaluate(arg));
    /**
     * **单数组实参摊开**（与 VM 对齐）：
     * `fn(args)` 里被调函数声明了多个形参、而实参只有一个数组时，
     * 把数组元素依次作为各形参（`add2([3 4])` → `add2(3, 4)`）。
     * trampoline 场景依赖这一写法；此前数组被当成第一个形参 → `n` 是数组，
     * `n <= 0` 恒假 → 无限递归挂起。
     */
    if (callee.type === 'function' && args.length === 1
        && args[0]?.type === 'array' && Array.isArray(callee.params)
        && callee.params.length > 1) {
      args = args[0].value as SeedValue[];
    }

    if (callee.type === 'class') {
      const instance: SeedValue = {
        type: 'instance',
        value: null,
        properties: new Map(),
        className: callee.value as string,
        superClass: callee.superClass
      };
      const initMethod = callee.properties!.get('init') || callee.properties!.get('__init__') || callee.properties!.get('constructor');
      if (initMethod && initMethod.type === 'function') {
        const previousEnv = this.environment;
        const methodEnv = new Environment(this.globals);
        methodEnv.define('this', instance);
        // init 里的 super() 要从「本类」的父类开始找
        methodEnv.define('__class__', { type: 'string', value: callee.value as string });
        this.environment = methodEnv;
        try {
          initMethod.value(...args);
        } catch (e) {
          if (e instanceof ReturnSignal) { /* init return ignored */ }
          else throw e;
        } finally {
          this.environment = previousEnv;
        }
      }
      return instance;
    }

    if (callee.type === 'function') {
      try {
        const result = callee.value(...args);
        if (result instanceof Promise) {
          return { type: 'promise' as const, value: result };
        }
        return result as SeedValue;
      } catch (e) {
        if (e instanceof ReturnSignal) return e.value;
        throw e;
      }
    }

    // 泛型函数**不带类型实参**的普通调用：`fn id<T>(x)` 直接 `id(42)`。
    // 修复前这里落到函数末尾的 `Cannot call non-function: genericFunction` ——
    // 声明被登记成 `genericFunction`（带 instantiate），而调用只看 `function`。
    // 无类型实参时按空类型参数实例化：泛型参数在函数体里只是「类型占位」，
    // 运行时值来自实参本身，不需要具体类型绑定。CLC 侧本来就支持。
    if (callee.type === 'genericFunction' && typeof callee.instantiate === 'function') {
      const instantiatedFn = callee.instantiate(new Map());
      try {
        const result = instantiatedFn.value(...args);
        if (result instanceof Promise) {
          return { type: 'promise' as const, value: result };
        }
        return result as SeedValue;
      } catch (e) {
        if (e instanceof ReturnSignal) return e.value;
        throw e;
      }
    }

    throw new RuntimeError(`Cannot call non-function: ${callee.type}`);
  }
  
  private evaluateGenericCall(call: GenericCallExpression): SeedValue {
    const callee = this.evaluate(call.callee);
    
    if (callee.type !== 'genericFunction') {
      throw new RuntimeError(`Cannot use generic call syntax on non-generic function: ${callee.type}`);
    }
    
    const typeArgs = new Map<string, SeedValue>();
    for (let i = 0; i < call.typeArgs.length && i < callee.genericParams!.length; i++) {
      const typeArg = call.typeArgs[i];
      const paramName = callee.genericParams![i];
      
      if (typeArg.kind === 'named' && typeArg.typeArgs) {
        typeArgs.set(paramName, { 
          type: 'object', 
          value: typeArg.name,
          properties: new Map(typeArg.typeArgs.map((t: any, idx: number) => [`arg${idx}`, { type: 'string', value: t.name || 'unknown' }]))
        });
      } else {
        typeArgs.set(paramName, { 
          type: 'string', 
          value: (typeArg as any).name || 'unknown' 
        });
      }
    }
    
    const instantiatedFn = callee.instantiate!(typeArgs);
    const args = call.args.map(arg => this.evaluate(arg));
    
    try {
      const result = instantiatedFn.value(...args);
      if (result instanceof Promise) {
        return { type: 'promise' as const, value: result };
      }
      return result as SeedValue;
    } catch (e) {
      if (e instanceof ReturnSignal) return e.value;
      throw e;
    }
  }

  private evaluateObject(obj: ObjectLiteral): SeedValue {
    const properties = new Map<string, SeedValue>();
    /**
     * **必须按 `entries` 求值，不能只看 `properties`。**
     *
     * 解析器把展开 `{...base}` 与计算键 `{[k]: v}` 只放进 `entries`，
     * `properties` 里只有普通 `key: value`。旧实现只遍历 `properties`，
     * 于是 `obj2 = {[k]: "val"}` 得到空对象、`{...base}` 丢掉展开字段
     * （VM / CLC 均正确）。按 `entries` 顺序合并即可保持语义一致。
     */
    const entries = obj.entries;
    if (Array.isArray(entries) && entries.length > 0) {
      for (const entry of entries) {
        if (entry.kind === 'spread') {
          const spreadVal = this.evaluate(entry.value as ExpressionNode);
          if (spreadVal && spreadVal.type === 'object' && spreadVal.properties) {
            spreadVal.properties.forEach((v, k) => properties.set(k, v));
          }
          continue;
        }
        const key = entry.kind === 'computed'
          ? this.seedObjectKey(this.evaluate(entry.key as ExpressionNode))
          : String(entry.key);
        properties.set(key, this.evaluate(entry.value as ExpressionNode));
      }
      return { type: 'object', value: null, properties };
    }
    obj.properties.forEach((value, key) => {
      properties.set(key, this.evaluate(value));
    });
    return { type: 'object', value: null, properties };
  }

  /** 对象键统一转成字符串（与 `obj[key]` 的取值口径一致）。 */
  private seedObjectKey(v: SeedValue): string {
    if (!v) return 'null';
    if (v.type === 'string' || v.type === 'number' || v.type === 'boolean') return String(v.value);
    if (v.type === 'null') return 'null';
    return String(v.value);
  }

  private evaluateArray(arr: ArrayLiteral): SeedValue {
    const elements = arr.elements.map(el => this.evaluate(el));
    return { type: 'array', value: elements };
  }

  private evaluateMember(member: MemberExpression): SeedValue {
    const object = this.evaluate(member.object);
    
    let propertyValue: string | number;
    if (member.computed && typeof member.property !== 'string') {
      const propResult = this.evaluate(member.property as ExpressionNode);
      if (propResult.type === 'number') {
        propertyValue = propResult.value;
      } else if (propResult.type === 'string') {
        propertyValue = propResult.value;
      } else {
        propertyValue = String(propResult.value);
      }
    } else {
      propertyValue = member.property as string;
    }

    if (object.type === 'array') {
      const index = typeof propertyValue === 'number' ? propertyValue : parseInt(propertyValue as string);
      if (!isNaN(index)) {
        const effectiveIndex = index < 0 ? object.value.length + index : index;
        if (effectiveIndex >= 0 && effectiveIndex < object.value.length) {
          return object.value[effectiveIndex];
        }
      }
      if (propertyValue === 'length') {
        return { type: 'number', value: object.value.length };
      }
    }

    if (object.type === 'string') {
      const index = typeof propertyValue === 'number' ? propertyValue : parseInt(propertyValue as string);
      if (!isNaN(index)) {
        const effectiveIndex = index < 0 ? object.value.length + index : index;
        if (effectiveIndex >= 0 && effectiveIndex < object.value.length) {
          return { type: 'string', value: object.value[effectiveIndex] };
        }
      }
      if (propertyValue === 'length') {
        return { type: 'number', value: object.value.length };
      }
    }

    /**
     * 类（静态）成员：`Decorator.addLogging(f)` / `Either.Right(1)` / `Config.PORT`。
     *
     * 此前完全没有这一分支 —— `evaluateMember` 落到末尾返回 null，于是
     * `Cannot call non-function: null`（decorator_pattern / either_monad 等场景）。
     * 静态方法在 `executeClassDef` 里已塞进 `classValue.properties`（父类属性也已合并），
     * 因此查表即可，与方法调用一样返回函数值。
     */
    if (object.type === 'class' && object.properties) {
      const propStr = String(propertyValue);
      if (object.properties.has(propStr)) {
        return object.properties.get(propStr)!;
      }
    }

    if (object.type === 'instance' && object.properties) {
      const propStr = String(propertyValue);
      if (object.properties.has(propStr)) {
        const prop = object.properties.get(propStr)!;
        if (prop.type === 'function') {
          const instance = object;
          const boundFn: SeedValue = {
            type: 'function',
            value: (...callArgs: SeedValue[]) => {
              const previousEnv = this.environment;
              const methodEnv = new Environment(this.globals);
              methodEnv.define('this', instance);
              // 方法所属类 = 实例自己的类（方法定义在实例 properties 上）
              methodEnv.define('__class__', { type: 'string', value: object.className as string });
              this.environment = methodEnv;
              try {
                return prop.value(...callArgs);
              } catch (e) {
                if (e instanceof ReturnSignal) return e.value;
                throw e;
              } finally {
                this.environment = previousEnv;
              }
            },
            params: prop.params,
            closure: prop.closure
          };
          return boundFn;
        }
        return prop;
      }
      let currentClassName = object.className;
      while (currentClassName) {
        const classDef = this.classes.get(currentClassName);
        if (classDef && classDef.type === 'ClassDef') {
          const classValue = this.environment.get(currentClassName);
          if (classValue.type === 'class' && classValue.properties && classValue.properties.has(propStr)) {
            const method = classValue.properties.get(propStr)!;
            if (method.type === 'function') {
              const instance = object;
              // 捕获「方法所属的类」：boundFn 在循环体内创建，而 currentClassName 会被循环推进，
              // 所以先落到局部常量，避免闭包读到推进后的值。
              const ownerName = currentClassName;
              const boundFn: SeedValue = {
                type: 'function',
                value: (...callArgs: SeedValue[]) => {
                  const previousEnv = this.environment;
                  const methodEnv = new Environment(this.globals);
                  methodEnv.define('this', instance);
                  methodEnv.define('__class__', { type: 'string', value: ownerName as string });
                  this.environment = methodEnv;
                  try {
                    return method.value(...callArgs);
                  } catch (e) {
                    if (e instanceof ReturnSignal) return e.value;
                    throw e;
                  } finally {
                    this.environment = previousEnv;
                  }
                },
                params: method.params,
                closure: method.closure
              };
              return boundFn;
            }
            return method;
          }
        }
        const classValue = this.environment.get(currentClassName);
        currentClassName = classValue?.superClass;
      }
    }

    if (object.type === 'object' && object.properties) {
      const propStr = String(propertyValue);
      if (object.properties.has(propStr)) {
        const prop = object.properties.get(propStr)!;
        /**
         * 对象字面量方法需要绑定 `this`：`calc.add(5)` 的 `add` 是
         * `{ add: fn(x) { this.value = this.value + x } }`。此前直接返回裸函数，
         * 调用时作用域链里没有 `this` → `Undefined variable: this`
         * （scn_hell_suite_4 的链式计算器）。与 instance 分支保持同一套绑定方式。
         */
        if (prop.type === 'function') {
          const self = object;
          return {
            type: 'function',
            value: (...callArgs: SeedValue[]) => {
              const previousEnv = this.environment;
              const methodEnv = new Environment(this.globals);
              methodEnv.define('this', self);
              this.environment = methodEnv;
              try {
                return prop.value(...callArgs);
              } catch (e) {
                if (e instanceof ReturnSignal) return e.value;
                throw e;
              } finally {
                this.environment = previousEnv;
              }
            },
            params: prop.params,
            closure: prop.closure
          };
        }
        return prop;
      }
    }

    return { type: 'null', value: null };
  }

  private evaluateAssignmentCore(assign: AssignmentExpression): SeedValue {
    const value = this.evaluate(assign.value);
    return this.bindAssignmentValue(assign, value);
  }

  /**
   * 绑定部分（与取值解耦）：异步驱动器在 await 解析出真值后复用同一段
   * 绑定逻辑，同步路径行为不变。
   */
  /**
   * 裸标识符赋值（解释器慢路径与解释器 JIT 共用同一语义）。
   *
   * 与 VM 对齐的特殊规则：**函数体内的裸赋值不覆盖全局函数/类名**。
   * VM 把函数常量放在独立函数表里，`fn foo(a){...}; fn bar(){ foo = 0 }` 之后
   * `foo(1)` 仍可调用（实测 VM：`A:2`、`type(foo)=function`）。
   * 解释器原先 `assign` 沿作用域链写穿到全局，把全局 `foo` 改成数字，
   * 后面再调用 → `Cannot call non-function: number`
   * （two_pointer / string_search / game_theory / palindrome_dp 等场景）。
   *
   * 这里改为：命中「全局的、值是函数/类的绑定」时，在当前（函数）环境里
   * 定义同名局部变量，遮蔽全局绑定；其余情形保持原有的写穿语义
   * （普通全局变量如 `x = 99` 仍然写穿，见 probe B）。
   */
  private bindIdentifier(name: string, value: SeedValue): void {
    if (!this.environment.has(name)) {
      /**
       * 新名字落到**函数级作用域**（跳过 if/while/for 等控制流块），
       * 与 VM 一致：`if c { key = "x" }` 之后函数体里能读到 `key`
       * （scn_geometry 的斜率分支）。
       */
      this.environment.defineInFunctionScope(name, value);
      return;
    }
    const existing = this.environment.get(name);
    const callable =
      existing.type === 'function' || existing.type === 'genericFunction' ||
      existing.type === 'class' || existing.type === 'genericClass';
    /**
     * 查找当前环境到全局之间的**用户绑定的**同名变量。
     * 闭包写外层函数的局部（`count = count + 1`）必须写穿，不能被
     * "内置名遮蔽"规则截成新局部（否则闭包共享状态失效）。
     */
    let foundBeforeGlobals = false;
    {
      let env: Environment | undefined = this.environment;
      while (env && env !== this.globals) {
        if (env.getAll().has(name)) { foundBeforeGlobals = true; break; }
        env = env.getParent();
      }
    }
    /**
     * 全局名与**内置名**重合时也按局部遮蔽处理（与 VM 的函数表一致）：
     * 顶层 `sum = m1.add(m2)` 之后，方法体里的 `sum = 0` 仍应是局部变量，
     * 不能把全局实例写穿成 0（scn_matrix_operations）。
     */
    if (((callable && this.globals.has(name) && this.globals.get(name) === existing)
        || (this.builtinNames.has(name) && !foundBeforeGlobals))
        && this.environment !== this.globals) {
      this.environment.defineInFunctionScope(name, value);
      return;
    }
    this.environment.assign(name, value);
  }

  private bindAssignmentValue(assign: AssignmentExpression, value: SeedValue): SeedValue {
    if (assign.target.type === 'Identifier') {
      this.bindIdentifier((assign.target as Identifier).name, value);
    } else if (assign.target.type === 'NounRef') {
      const index = (assign.target as NounReference).index;
      this.nounStore.set(index, value);
    } else if (assign.target.type === 'Member') {
      const member = assign.target as MemberExpression;
      const object = this.evaluate(member.object);

      let propertyValue: string;
      if (member.computed && typeof member.property !== 'string') {
        const propResult = this.evaluate(member.property as ExpressionNode);
        propertyValue = propResult.type === 'number' ? String(propResult.value) : String(propResult.value);
      } else {
        propertyValue = member.property as string;
      }

      if (object.type === 'array' && !isNaN(parseInt(propertyValue))) {
        const index = parseInt(propertyValue);
        // 对齐 VM 的 ARRAY_SET：非负整数索引允许稀疏写入并自动扩容（补 null）。
        // 此前这里用 index < length 静默丢弃越界写，导致三后端语义撕裂：
        // 解释器 a=[]; a[3]=7 → len=0/null，VM → len=4/7，CLC → len=0/7。
        // 上限与 VM 默认 _maxArrayIndex 一致，防止 a[1e9]=1 撑爆内存。
        const MAX_ARRAY_INDEX = 1000000;
        if (index >= 0 && index < MAX_ARRAY_INDEX) {
          while (object.value.length < index) object.value.push({ type: 'null', value: null });
          object.value[index] = value;
        }
      } else if (object.type === 'instance' && object.properties) {
        object.properties.set(propertyValue, value);
      } else if (object.type === 'object' && object.properties) {
        object.properties.set(propertyValue, value);
      }
    }

    return value;
  }

  private evaluateArrowFunction(arrowFn: any): SeedValue {
    const closureEnv = this.environment;

    const fn: SeedValue = {
      type: 'function',
      value: (...args: SeedValue[]) => {
        const previousEnv = this.environment;
        const funcEnv = new Environment(closureEnv);

        for (let i = 0; i < arrowFn.params.length; i++) {
          funcEnv.define(arrowFn.params[i], args[i] || { type: 'null', value: null });
        }

        /**
         * 词法捕获 `this` / `__class__`：对象字面量方法 `{ add: fn(x) { this.value = x } }`
         * 里的 `this` 由此拿到调用方（`evaluateMember` 的对象分支）绑定的接收者。
         * 与箭头函数的词法 this 语义一致；顶层箭头函数没有 `this` 时行为不变。
         */
        if (previousEnv && previousEnv.has('this')) {
          funcEnv.define('this', previousEnv.get('this'));
        }
        if (previousEnv && previousEnv.has('__class__')) {
          funcEnv.define('__class__', previousEnv.get('__class__'));
        }

        this.environment = funcEnv;
        const previousFn = this.currentFnValue;
        this.currentFnValue = fn;
        this.syncFnDepth++;
        try {
          return this.evaluate(arrowFn.body);
        } catch (e) {
          if (e instanceof ReturnSignal) return e.value;
          throw e;
        } finally {
          this.syncFnDepth--;
          this.environment = previousEnv;
          this.currentFnValue = previousFn;
        }
      },
      params: arrowFn.params,
      closure: closureEnv
    };

    return fn;
  }

  private evaluateLogical(logical: LogicalExpression): SeedValue {
    const left = this.evaluate(logical.left);

    if (logical.operator === 'or') {
      if (this.isTruthy(left)) return left;
      return this.evaluate(logical.right);
    }

    if (logical.operator === 'and') {
      if (!this.isTruthy(left)) return left;
      return this.evaluate(logical.right);
    }

    throw new RuntimeError(`Unknown logical operator: ${logical.operator}`);
  }

  private evaluateConditional(cond: ConditionalExpression): SeedValue {
    if (this.isTruthy(this.evaluate(cond.condition))) {
      return this.evaluate(cond.consequent);
    }
    return this.evaluate(cond.alternate);
  }

  // ===== Promise API 工具（Promise.resolve/reject/all/race、then、catch 共用）=====

  private toSeedValue(value: any): SeedValue {
    return this.isSeedLike(value) ? value : this.jsToSeedValue(value);
  }

  /** 拒绝原因统一成 SeedValue（字符串/对象），`catch` 才能拿到可打印的值。 */
  private seedErrorValue(error: any): SeedValue {
    if (this.isSeedLike(error)) return error;
    return { type: 'string', value: error instanceof Error ? error.message : String(error) };
  }

  /** SeedLang promise 值 → 原生 Promise（`.then` / `all` / `race` 内部使用）。 */
  private toNativePromise(promiseValue: SeedValue): Promise<SeedValue> {
    if (promiseValue.value instanceof Promise) return promiseValue.value as Promise<SeedValue>;
    if (typeof (promiseValue as any)._then === 'function') {
      return new Promise<SeedValue>((resolve, reject) => {
        (promiseValue as any)._then(
          (value: any) => resolve(this.toSeedValue(value)),
          (error: any) => reject(error)
        );
      });
    }
    return Promise.resolve(this.toSeedValue(promiseValue.value));
  }

  /** 调用 `.then` 的回调；返回 SeedLang promise 时自动摊平。 */
  private invokePromiseCallback(fn: SeedValue | undefined, value: SeedValue): any {
    if (!fn || fn.type !== 'function') return value;
    let out: any;
    try {
      out = fn.value(value);
    } catch (e) {
      if (e instanceof ReturnSignal) out = e.value;
      else throw e;
    }
    if (out && typeof out === 'object' && out.type === 'promise') {
      return this.toNativePromise(out);
    }
    return out;
  }

  /**
   * `p.then(onFulfilled, onRejected)` / `p.catch(onRejected)`。
   * 返回**新的** promise；回调返回 promise 时按 JS 语义摊平。
   */
  private promiseThen(receiver: SeedValue, onFulfilled?: SeedValue, onRejected?: SeedValue): SeedValue {
    const source = this.toNativePromise(receiver);
    const next = source.then(
      (value: SeedValue) => this.invokePromiseCallback(onFulfilled, value),
      (error: any) => {
        if (!onRejected) throw error;
        return this.invokePromiseCallback(onRejected, this.seedErrorValue(error));
      }
    );
    // 用户可能既不 await 也不 catch：附一个空处理器避免进程级 unhandledRejection。
    next.catch(() => {});
    return { type: 'promise', value: next };
  }

  private makeResolvedPromise(value: SeedValue): SeedValue {
    if (value && (value as any).type === 'promise') return value;
    return { type: 'promise', value: Promise.resolve(value) };
  }

  private makeRejectedPromise(error: any): SeedValue {
    const native = Promise.reject(this.seedErrorValue(error));
    native.catch(() => {});
    return { type: 'promise', value: native };
  }

  private makePromiseAll(items: SeedValue): SeedValue {
    if (items.type !== 'array') throw new RuntimeError('Promise.all() requires an array');
    const list = (items.value as SeedValue[]).map(p => this.toNativePromise(p));
    const next = Promise.all(list).then(values => ({ type: 'array' as const, value: values }));
    next.catch(() => {});
    return { type: 'promise', value: next };
  }

  private makePromiseRace(items: SeedValue): SeedValue {
    if (items.type !== 'array') throw new RuntimeError('Promise.race() requires an array');
    const list = (items.value as SeedValue[]).map(p => this.toNativePromise(p));
    const next = Promise.race(list);
    next.catch(() => {});
    return { type: 'promise', value: next };
  }

  /** `promise(executor)`：executor 收到 resolve/reject 两个回调。 */
  private makeExecutorPromise(executor: SeedValue): SeedValue {
    if (executor.type !== 'function') throw new RuntimeError('promise() requires a function');
    const next = new Promise<SeedValue>((resolve, reject) => {
      /**
       * **executor 的 resolve/reject 必须是 SeedLang 函数值**（规范 §7.5）：
       * 之前直接传原生 JS 函数，`type(resolve)` 得到 undefined，把回调存进变量
       * （`d = resolve`）后再调用会报 "Cannot call non-function"。
       */
      const resolveFn: SeedValue = {
        type: 'function',
        params: ['value'],
        value: (v?: SeedValue) => {
          resolve(this.toSeedValue(v));
          return { type: 'null', value: null };
        }
      };
      const rejectFn: SeedValue = {
        type: 'function',
        params: ['error'],
        value: (e?: SeedValue) => {
          reject(this.seedErrorValue(e));
          return { type: 'null', value: null };
        }
      };
      try {
        const out: any = executor.value(resolveFn, rejectFn);
        if (out instanceof Promise) out.then((v: any) => resolve(this.toSeedValue(v)), reject);
      } catch (e) {
        reject(e);
      }
    });
    next.catch(() => {});
    return { type: 'promise', value: next };
  }

  private evaluateAwait(awaitExpr: AwaitExpression): SeedValue {
    const promiseValue = this.evaluate(awaitExpr.expression);

    // 顶层守卫：promise 值（需要挂起才能解析）在驱动器之外无法绑定真值——
    // 以前静默绑一个裸 Promise（后续成员访问全是 null），现在给出可读指引。
    // 同步值（如 sleep() 的返回）继续 passthrough，语义不变。
    const isPromiseLike = promiseValue.value instanceof Promise
      || (typeof promiseValue.value === 'object' && promiseValue.value !== null && promiseValue._then);
    if (isPromiseLike && this.syncFnDepth > 0) {
      throw new RuntimeError(
        'await 出现在非 async 函数体内，无法挂起；请把该函数声明为 async fn'
      );
    }
    if (isPromiseLike && this.asyncDepth === 0) {
      throw new RuntimeError(
        'await 遇到 promise 值只能在 async fn 内解析；顶层请写 async fn main() { ... } 再调用 main()'
      );
    }

    if (promiseValue.value instanceof Promise) {
      // 返回「裸 Promise 当挂起标记」：executeStatementAsync 的取值助手会
      // await 它拿到真 SeedValue 再绑定（镜像 VM 的 OP.AWAIT 挂起模型）。
      return new Promise<SeedValue>((resolve) => {
        (promiseValue.value as Promise<SeedValue>).then(resolve);
      }) as any;
    }

    if (typeof promiseValue.value === 'object' && promiseValue.value !== null && promiseValue._then) {
      return new Promise<SeedValue>((resolve, reject) => {
        promiseValue._then!(
          (value: any) => resolve(this.isSeedLike(value) ? value : this.jsToSeedValue(value)),
          reject
        );
      }) as any;
    }

    return promiseValue;
  }

  /** SeedValue 形状探测：_then 解析值已是 SeedValue 时直传，避免 jsToSeedValue 双重包装。 */
  private isSeedLike(value: any): boolean {
    return value !== null && typeof value === 'object' && typeof value.type === 'string';
  }

  private evaluateUnary(unary: UnaryExpression): SeedValue {
    const operand = this.evaluate(unary.operand);

    switch (unary.operator) {
      case '-':
        return { type: 'number', value: -(operand.value as number) };
      case '!':
      case 'not':
        return { type: 'boolean', value: !this.isTruthy(operand) };
      case '~':
        return { type: 'number', value: ~(operand.value as number) };
      default:
        throw new RuntimeError(`Unknown unary operator: ${unary.operator}`);
    }
  }

  private evaluateIdentifier(ident: Identifier): SeedValue {
    if (this.environment.has(ident.name)) {
      return this.environment.get(ident.name);
    }
    throw new RuntimeError(`Undefined variable: ${ident.name}`);
  }

  private isTruthy(value: SeedValue): boolean {
    if (value.type === 'null' || value.type === 'undefined') return false;
    if (value.type === 'boolean') return value.value === true;
    if (value.type === 'number') return value.value !== 0;
    if (value.type === 'string') return value.value.length > 0;
    return true;
  }

  private isEqual(a: SeedValue, b: SeedValue): boolean {
    if (a.type !== b.type) return false;
    switch (a.type) {
      case 'null':
      case 'undefined':
        return true;
      case 'number':
      case 'boolean':
      case 'string':
        return a.value === b.value;
      case 'array':
        if (a.value.length !== b.value.length) return false;
        return a.value.every((v: SeedValue, i: number) => this.isEqual(v, (b.value as SeedValue[])[i]));
      case 'object':
        if (!a.properties || !b.properties) return false;
        if (a.properties.size !== b.properties.size) return false;
        for (const [key, val] of a.properties) {
          if (!b.properties.has(key) || !this.isEqual(val, b.properties.get(key)!)) return false;
        }
        return true;
      default:
        return false;
    }
  }

  private deepClone(val: SeedValue): SeedValue {
    if (val.type === 'null' || val.type === 'undefined') return val;
    if (val.type === 'number' || val.type === 'boolean' || val.type === 'string') return val;
    if (val.type === 'array') {
      return { type: 'array', value: (val.value as SeedValue[]).map((item: SeedValue) => this.deepClone(item)) };
    }
    if (val.type === 'object') {
      const newProps = new Map<string, SeedValue>();
      val.properties?.forEach((v, k) => newProps.set(k, this.deepClone(v)));
      return { type: 'object', value: null, properties: newProps, frozen: val.frozen, sealed: val.sealed };
    }
    return val;
  }

  private deepMerge(target: SeedValue, source: SeedValue): SeedValue {
    if (target.type !== 'object' || source.type !== 'object') return this.deepClone(source);
    const result = this.deepClone(target);
    source.properties?.forEach((value, key) => {
      if (result.properties!.has(key)) {
        const existing = result.properties!.get(key)!;
        if (existing.type === 'object' && value.type === 'object') {
          result.properties!.set(key, this.deepMerge(existing, value));
        } else {
          result.properties!.set(key, this.deepClone(value));
        }
      } else {
        result.properties!.set(key, this.deepClone(value));
      }
    });
    return result;
  }

  protected stringify(value: SeedValue): string {
    switch (value.type) {
      case 'null':
        return 'null';
      case 'undefined':
        return 'undefined';
      case 'boolean':
        return value.value ? 'true' : 'false';
      case 'number':
        return String(value.value);
      case 'string':
        return value.value;
      case 'array':
        return `[${(value.value as SeedValue[]).map(v => this.stringify(v)).join(', ')}]`;
      case 'object':
        if (value.properties) {
          const props = Array.from(value.properties.entries())
            .map(([k, v]) => `${k}: ${this.stringify(v)}`)
            .join(', ');
          return `{${props}}`;
        }
        return '{}';
      case 'function':
        return '[Function]';
      case 'class':
        return `[Class: ${value.value}]`;
      case 'instance':
        if (value.properties) {
          const props = Array.from(value.properties.entries())
            .map(([k, v]) => `${k}: ${this.stringify(v)}`)
            .join(', ');
          return `${value.className || 'Object'}{${props}}`;
        }
        return `${value.className || 'Object'}{}`;
      default:
        return String(value.value);
    }
  }

  private extractIdentifier(value: SeedValue | undefined): string {
    if (!value) return `var_${this.nounStore.size}`;
    if (value.type === 'string') return value.value;
    if ((value as any).index !== undefined) return `noun_${(value as any).index}`;
    return `var_${this.nounStore.size}`;
  }

  getOutput(): string[] {
    return this.output;
  }

  clearOutput(): void {
    this.output = [];
  }

  getEnvironment(): Environment {
    return this.environment;
  }

  setEnvironment(env: Environment): void {
    this.environment = env;
  }

  getNounStore(): Map<number, SeedValue> {
    return this.nounStore;
  }

  getGlobals(): Map<string, SeedValue> {
    const vars = new Map<string, SeedValue>();
    let current: Environment | undefined = this.globals;
    while (current) {
      current.getAll().forEach((value, name) => {
        if (!vars.has(name)) {
          vars.set(name, value);
        }
      });
      current = current.getParent();
    }
    return vars;
  }

  protected jsToSeed(jsVal: any): SeedValue {
    if (jsVal === null || jsVal === undefined) {
      return { type: 'null', value: null };
    }
    if (typeof jsVal === 'string') {
      return { type: 'string', value: jsVal };
    }
    if (typeof jsVal === 'number') {
      return { type: 'number', value: jsVal };
    }
    if (typeof jsVal === 'boolean') {
      return { type: 'boolean', value: jsVal };
    }
    if (Array.isArray(jsVal)) {
      return { type: 'array', value: jsVal.map((v: any) => this.jsToSeed(v)) };
    }
    if (typeof jsVal === 'object') {
      const properties = new Map<string, SeedValue>();
      for (const key of Object.keys(jsVal)) {
        properties.set(key, this.jsToSeed(jsVal[key]));
      }
      return { type: 'object', value: null, properties };
    }
    if (typeof jsVal === 'function') {
      return { type: 'function', value: jsVal };
    }
    return { type: 'null', value: null };
  }

  protected seedToJs(seedVal: SeedValue): any {
    switch (seedVal.type) {
      case 'null':
      case 'undefined':
        return null;
      case 'string':
      case 'number':
      case 'boolean':
        return seedVal.value;
      case 'array':
        return (seedVal.value as SeedValue[]).map(v => this.seedToJs(v));
      case 'object':
        if (seedVal.properties) {
          const obj: any = {};
          seedVal.properties.forEach((v, k) => {
            obj[k] = this.seedToJs(v);
          });
          return obj;
        }
        return {};
      case 'function':
        return seedVal.value;
      default:
        return null;
    }
  }

  protected deepCopy(val: SeedValue): SeedValue {
    switch (val.type) {
      case 'null':
      case 'undefined':
      case 'string':
      case 'number':
      case 'boolean':
      case 'function':
        return val;
      case 'array':
        return { type: 'array', value: (val.value as SeedValue[]).map(v => this.deepCopy(v)) };
      case 'object':
        if (val.properties) {
          const newProps = new Map<string, SeedValue>();
          val.properties.forEach((v, k) => {
            newProps.set(k, this.deepCopy(v));
          });
          return { type: 'object', value: val.value, properties: newProps, frozen: val.frozen, sealed: val.sealed };
        }
        return val;
      default:
        return val;
    }
  }

  protected deepEqual(a: SeedValue, b: SeedValue): boolean {
    if (a.type !== b.type) return false;
    switch (a.type) {
      case 'null':
      case 'undefined':
        return true;
      case 'string':
      case 'number':
      case 'boolean':
        return a.value === b.value;
      case 'array': {
        const arrA = a.value as SeedValue[];
        const arrB = b.value as SeedValue[];
        if (arrA.length !== arrB.length) return false;
        return arrA.every((v, i) => this.deepEqual(v, arrB[i]));
      }
      case 'object':
        if (!a.properties || !b.properties) return a.properties === b.properties;
        if (a.properties.size !== b.properties.size) return false;
        for (const [key, val] of a.properties) {
          if (!b.properties.has(key) || !this.deepEqual(val, b.properties.get(key)!)) return false;
        }
        return true;
      default:
        return false;
    }
  }

  protected shallowEqual(a: SeedValue, b: SeedValue): boolean {
    if (a.type !== b.type) return false;
    switch (a.type) {
      case 'null':
      case 'undefined':
        return true;
      case 'string':
      case 'number':
      case 'boolean':
        return a.value === b.value;
      case 'array':
        return a.value === b.value;
      case 'object':
        return a.properties === b.properties;
      default:
        return a === b;
    }
  }

  reset(): void {
    this.environment = this.globals;
    this.nounStore.clear();
    this.output = [];
    this.functions.clear();
    this.classes.clear();
  }
}
