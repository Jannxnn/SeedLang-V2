/**
 * 共享 AST 语义校验（规范 §7.6 / 基础控制流）。
 *
 * 目的：把「顶层 return / break / continue、闭包里的 yield」这类**静态就能判定**
 * 的错误，从各引擎的偶然运行期表现（`Error: break`、`Error: undefined`、
 * `Maximum call stack size exceeded`）统一成带行号的诊断。
 *
 * 只做与执行上下文有关、不需要类型信息的检查：
 *   - return 必须在函数体内；
 *   - break 必须在循环或 switch 内；
 *   - continue 必须在循环内；
 *   - yield 必须在具名函数（`fn` / `coro`）体内（方法、匿名函数不支持）。
 *
 * 宏体跳过：宏在展开后才真正参与执行，展开后的代码会重新走这条校验。
 */

export type ValidationIssueKind =
  | 'return-outside-function'
  | 'break-outside-loop'
  | 'continue-outside-loop'
  | 'yield-outside-function';

export interface ValidationIssue {
  kind: ValidationIssueKind;
  line: number | null;
  message: string;
}

type FunctionContext = 'none' | 'named' | 'coro' | 'method' | 'anonymous';

interface Context {
  fn: FunctionContext;
  inLoop: boolean;
  breakable: boolean;
}

const LOOP_TYPES = new Set(['While', 'For', 'ForIn', 'ForStatement', 'WhileStatement']);
const MACRO_TYPES = new Set(['MacroDef', 'ProcMacroDef']);
const YIELD_TYPES = new Set(['Yield', 'YieldExpression', 'YieldStmt', 'YieldExpr']);

const lineOf = (node: any): number | null => {
  const line = node?.line ?? node?.loc?.line;
  return typeof line === 'number' ? line : null;
};

export function validateProgram(program: any): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const report = (kind: ValidationIssueKind, node: any, text: string): void => {
    const line = lineOf(node);
    issues.push({ kind, line, message: `${text}${line !== null ? ` (line ${line})` : ''}` });
  };

  const walk = (node: any, ctx: Context): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, ctx);
      return;
    }

    // NL 编译器包装：`Action` 只是把语句藏进 target。
    const n: any = node.type === 'Action' && node.target ? node.target : node;
    const t = n.type;

    if (t === 'Break') {
      if (!ctx.breakable) report('break-outside-loop', n, 'break outside a loop or switch');
      return;
    }
    if (t === 'Continue') {
      if (!ctx.inLoop) report('continue-outside-loop', n, 'continue outside a loop');
      return;
    }
    if (t === 'Return' || t === 'ReturnStatement') {
      if (ctx.fn === 'none') report('return-outside-function', n, 'return outside a function');
      return;
    }
    if (YIELD_TYPES.has(t)) {
      if (ctx.fn !== 'named' && ctx.fn !== 'coro') {
        report('yield-outside-function', n,
          'yield is only allowed inside a named function body (fn or coro)');
      }
      return;
    }

    if (MACRO_TYPES.has(t)) return;

    if (t === 'FunctionDef' || t === 'CoroutineDef' || t === 'AsyncFunctionDef') {
      const fnCtx: Context = {
        fn: t === 'CoroutineDef' ? 'coro' : 'named',
        inLoop: false,
        breakable: false
      };
      walk(n.body, fnCtx);
      return;
    }
    if (t === 'ArrowFunction') {
      walk(n.body, { fn: 'anonymous', inLoop: false, breakable: false });
      return;
    }
    if (t === 'ClassDef' || t === 'InterfaceDef') {
      /**
       * 类方法在 AST 里也是 `FunctionDef`，但**不参与自动协程**（解释器以
       * `registerName=false` 创建，CLC 也不自动登记）。这里按方法上下文单独走，
       * 保证 `yield` 在方法体里会被报出来。
       */
      for (const m of (n.methods || [])) {
        walk(m?.body, { fn: 'method', inLoop: false, breakable: false });
      }
      // 字段初始化器 / 其它表达式仍按当前上下文扫描（不含语句控制流）。
      for (const k of Object.keys(node)) {
        if (k === 'methods' || k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const v = node[k];
        if (v && typeof v === 'object') walk(v, ctx);
      }
      return;
    }

    let childCtx = ctx;
    if (LOOP_TYPES.has(t)) {
      childCtx = { ...ctx, inLoop: true, breakable: true };
    } else if (t === 'Switch' || t === 'SwitchStatement') {
      // C 风格：switch 里允许 break（continue 仍要求循环）。
      const caseCtx: Context = { ...ctx, breakable: true };
      for (const c of (n.cases || [])) walk(c?.body, caseCtx);
      walk(n.defaultCase, caseCtx);
      walk(n.expression, ctx);
      return;
    } else if (t === 'Match' || t === 'MatchExpression') {
      // match 分支体可能含语句；不改变循环/break 上下文。
      for (const arm of (n.arms || n.cases || [])) walk(arm, ctx);
      return;
    }

    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
      const v = node[k];
      if (v && typeof v === 'object') walk(v, childCtx);
    }
  };

  walk(program, { fn: 'none', inLoop: false, breakable: false });
  return issues;
}

export class ValidationError extends Error {
  readonly issues: readonly ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    const list = issues.length > 0 ? issues.slice(0, 8).map(i => i.message) : ['(no detail)'];
    super(list.join('; '));
    this.name = 'ValidationError';
    this.issues = issues;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** 有错误就抛；返回的 issue 列表方便调用方按自己的错误类型重新包装。 */
export function assertValidProgram(program: any): void {
  const issues = validateProgram(program);
  if (issues.length > 0) throw new ValidationError(issues);
}
