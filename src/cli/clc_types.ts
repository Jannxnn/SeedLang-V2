/**
 * CLC 不支持的 AST 节点 → 给用户的提示。
 *
 * 注意：`Await` / `AsyncFunctionDef` / `CoroutineDef` / `Yield` **不在此表** ——
 * 它们有专用降级路径（`lowerAsyncAwait` 把 async 函数同步化、`await x` 取 `x`；
 * `coro` + `yield` 由 Windows Fiber 运行时承载），不会落到 `cExpr` / `cStmt`
 * 的默认分支。把它们列成"不支持"会和实际实现矛盾。
 */
export const CLC_EXPR_UNSUPPORTED_HINTS: Readonly<Record<string, string>> = {
  YieldExpr: 'internal: yield expression should have been normalized to Yield',
  GenericCall: 'generics are not supported in CLC',
  NounRef: 'natural language references are not supported in CLC',
  Block: 'block expressions are not supported in CLC',
};

export const CLC_STMT_UNSUPPORTED_HINTS: Readonly<Record<string, string>> = {
  Import: 'internal: ImportStmt should have been inlined by expandImports before codegen',
  Export: 'internal: ExportStmt should have been unwrapped by expandImports before codegen',
  InterfaceDef: 'interfaces are not supported in CLC (experimental feature)',
  TypeAlias: 'type aliases are not supported in CLC (experimental feature)',
  TypeAnnotation: 'type annotations are not supported in CLC (experimental feature)',
  WebDirective: 'web directives are not applicable in C backend',
  WebDirectiveBlock: 'web directives are not applicable in C backend',
  Declaration: 'natural language declarations are not supported in CLC',
  Question: 'natural language questions are not supported in CLC',
};

export function getClcUnsupportedBoundary(): { expressions: string[]; statements: string[] } {
  return {
    expressions: Object.keys(CLC_EXPR_UNSUPPORTED_HINTS).sort(),
    statements: Object.keys(CLC_STMT_UNSUPPORTED_HINTS).sort(),
  };
}

export class ClcCompileError extends Error {
  readonly warnings: readonly string[];
  readonly exitCode = 2;
  constructor(warnings: string[]) {
    const list = warnings.length > 0 ? warnings : ['(no detail)'];
    /**
     * 单条问题时直接把原文当消息（调用方通常已经写成完整句子，例如能力边界
     * 的聚合诊断）；多条时逐条列出，避免只显示 "First: …" 而丢掉其余信息。
     */
    const body = list.length === 1
      ? list[0]
      : `${list.length} 个问题：\n  - ${list.join('\n  - ')}`;
    super(body);
    this.name = 'ClcCompileError';
    this.warnings = warnings;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
