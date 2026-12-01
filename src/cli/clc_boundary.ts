// CLC 能力边界扫描
//
// 从 cli.ts 的 compileToC 预扫里抽出来：CLC 编译器只生成一份 C，很多解释器 /
// VM 能跑的东西它表达不了。这里只负责**发现**问题并返回结构化条目，
// 由调用方决定怎么呈现 —— CLI 聚合成一条 ClcCompileError，
// LSP 则是逐行诊断（见 src/lsp/diagnostics.ts）。

import { ProgramNode } from '../core/ast';

export type ClcBoundaryKind = 'cap' | 'agent-builtin' | 'nested-fn' | 'indirect-call';

export interface ClcBoundaryIssue {
  kind: ClcBoundaryKind;
  /** 1 基行号；AST 未携带行号时为 null */
  line: number | null;
  /** 被调名 / 函数名 / 被调表达式名 */
  name: string;
  /** 同文件里用户声明过同名符号（仅 agent-builtin 有意义） */
  declared: boolean;
}

/** 只在解释器 / VM 的 Agent 运行时存在的内置（CLC 未实现这些符号）。 */
export const AGENT_ONLY_BUILTINS = new Set([
  'useTool',
  'registerTool',
  'executeCommand',
  'callAPI',
  'logActivity',
  'remember',
  'recall',
  'forget',
  'listMemory',
  'think',
  'task',
  'runTask',
  'listTasks',
  'getState',
  // 宿主网络能力：解释器内置（setupAiBuiltins），CLC 原生侧无 HTTP 宿主
  'llmChat',
  'llmChatStream'
]);

/**
 * 递归键必须同时覆盖**语句体**和**表达式字段** —— 只列语句键会漏掉
 * `result = make(4)(5)(6)` 这类"表达式在 Assignment.value 里"的情况。
 */
const SCAN_KEYS = [
  'body', 'thenBranch', 'then', 'elseBranch', 'else', 'alternate', 'consequent', 'block', 'statements',
  'callee', 'arguments', 'args', 'value', 'right', 'left', 'object', 'property', 'iterable',
  'condition', 'test', 'init', 'update', 'elements', 'properties', 'items', 'expr', 'methods'
];

function lineOf(node: any): number | null {
  const line = node?.line ?? node?.loc?.line;
  return typeof line === 'number' ? line : null;
}

export function scanClcBoundary(program: ProgramNode): ClcBoundaryIssue[] {
  const issues: ClcBoundaryIssue[] = [];
  /** 用户自己声明的名字：同名调用不当作运行期内置，避免误伤。 */
  const declaredNames = new Set<string>();
  const agentSites: Array<{ name: string; line: number | null }> = [];

  (function scanNested(node: any, insideFn: boolean): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) scanNested(item, insideFn);
      return;
    }
    const n = node.type === 'Action' && node.target ? node.target : node;

    if (
      n.type === 'FunctionDef' ||
      n.type === 'AsyncFunctionDef' ||
      n.type === 'CoroutineDef' ||
      n.type === 'MacroDef' ||
      n.type === 'ProcMacroDef'
    ) {
      if (n.name) declaredNames.add(n.name);
      if (Array.isArray(n.params)) for (const param of n.params) declaredNames.add(String(param));
      if (n.type === 'FunctionDef' && insideFn && n.name) {
        issues.push({ kind: 'nested-fn', line: lineOf(n), name: String(n.name), declared: true });
      }
      scanNested(n.body, true);
      return;
    }
    if (n.type === 'ClassDef' || n.type === 'InterfaceDef' || n.type === 'TypeAlias') {
      if (n.name) declaredNames.add(n.name);
    }
    if (n.type === 'VarDecl' && n.name) declaredNames.add(n.name);
    if (n.type === 'ForIn' && n.variable) declaredNames.add(n.variable);
    if (n.type === 'Assignment' && n.target?.type === 'Identifier') declaredNames.add(n.target.name);

    /**
     * `f(x)(y)` 链式调用**已支持**（cExpr 的链式间接调用分支：内层结果按闭包
     * 结构体 / SlValue / boxed 指针三种形态解箱后走 sl_closure_callN），
     * 不再作为能力边界上报。
     */
    if ((n.type === 'Call' || n.type === 'FunctionCall') && n.callee) {
      const calleeType = n.callee.type;
      if (calleeType === 'Identifier' && n.callee.name === 'cap') {
        issues.push({ kind: 'cap', line: lineOf(n), name: 'cap', declared: true });
      }
      if (calleeType === 'Identifier' && AGENT_ONLY_BUILTINS.has(n.callee.name)) {
        agentSites.push({ name: n.callee.name, line: lineOf(n) });
      }
    }

    for (const key of SCAN_KEYS) scanNested(n[key], insideFn);
  })((program as any).statements, false);

  for (const site of agentSites) {
    issues.push({
      kind: 'agent-builtin',
      line: site.line,
      name: site.name,
      declared: declaredNames.has(site.name)
    });
  }

  return issues;
}

/** 面向单条诊断的说明文字（CLI 的聚合文案在 cli.ts 里单独拼）。 */
export function describeClcBoundaryIssue(issue: ClcBoundaryIssue): string {
  switch (issue.kind) {
    case 'cap':
      return 'CLC 不支持 cap(...)：能力注册只在解释器 / VM 可用，需要静态分发';
    case 'agent-builtin':
      return `CLC 不支持 Agent 运行时内置 ${issue.name}(...)；请在宿主侧调用或改成普通函数`;
    case 'nested-fn':
      return `CLC 不支持嵌套函数定义 ${issue.name}；请把 fn 提到顶层`;
    case 'indirect-call':
      return `CLC 不支持调用函数返回的函数 ${issue.name}(…)（柯里化 / 高阶调用）`;
    default:
      return 'CLC 不支持该写法';
  }
}
