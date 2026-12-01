// 嵌套 `fn` 脱糖（CLC 专用）
//
// 嵌套 `fn name(...) {...}` → 闭包变量赋值 `name = fn(...) {...}`。
//
// 此前 CLC 在 strict 预扫里直接拒绝嵌套 fn——语料里 ~24 个文件因此编不过
// （dfs/backtracking/union-find 系 + closure 系）。而闭包机制（`compileClosure`
// + `sl_closure_callN`）对**函数表达式**本来就是支持的，缺的只是把"声明形态"
// 归一到"赋值形态"。
//
// 语义：捕获沿用闭包的**按值复制**（指针型捕获——数组/映射——内容变异正确，
// 与解释器一致，覆盖 dfs 系的绝大多数用法）；标量捕获的**重新赋值**不回传外层
// （既有闭包限制）。
//
// 与 CLI 共用：LSP 的诊断必须扫同一份脱糖后的 AST，否则会在编辑器里误报
// 「CLC 不支持嵌套函数定义」——而 `--compile-c` 实际是能编译的。

/**
 * @param node 语句数组或任意 AST 片段
 * @param insideFn 当前是否位于函数体内（顶层传 false）
 */
export function desugarNestedFns(node: any, insideFn: boolean): any {
  if (Array.isArray(node)) return node.map((item: any) => desugarNestedFns(item, insideFn));
  if (!node || typeof node !== 'object') return node;

  if (node.type === 'FunctionDef') {
    if (insideFn && node.name) {
      /**
       * 嵌套 fn 声明 → 闭包变量赋值；函数体继续递归（更深层的嵌套 fn 同样脱糖）。
       */
      const fnExpr: any = { ...node, type: 'Function' };
      fnExpr.body = Array.isArray(fnExpr.body)
        ? fnExpr.body.map((item: any) => desugarNestedFns(item, true))
        : desugarNestedFns(fnExpr.body, true);
      return {
        type: 'Assignment',
        target: { type: 'Identifier', name: node.name },
        value: fnExpr
      };
    }
    /**
     * 顶层函数：保持形态，体内以 insideFn=true 递归。
     */
    const out: any = { ...node };
    out.body = Array.isArray(node.body)
      ? node.body.map((item: any) => desugarNestedFns(item, true))
      : desugarNestedFns(node.body, true);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'body') continue;
      const value = node[key];
      if (Array.isArray(value)) out[key] = value.map((item: any) => desugarNestedFns(item, insideFn));
      else if (value && typeof value === 'object') out[key] = desugarNestedFns(value, insideFn);
    }
    return out;
  }

  /**
   * ⚠️ ClassDef **不特判**：方法由类机制编译（sl_Class_method 独立函数），
   * 若把 insideFn=true 传进类体，方法 FunctionDef 会被误转成闭包赋值、
   * 类整个被摧毁（实测 CLC class Field Types 0/3）。方法内的嵌套 fn 维持
   * scanNested 的原行为（不脱糖）——这类才是 CLC 真正编不过的。
   */
  const out: any = { ...node };
  for (const key of Object.keys(node)) {
    if (key === 'type') continue;
    const value = node[key];
    if (Array.isArray(value)) out[key] = value.map((item: any) => desugarNestedFns(item, insideFn));
    else if (value && typeof value === 'object') out[key] = desugarNestedFns(value, insideFn);
  }
  return out;
}

/** 顶层入口：返回脱糖后的 statements 数组（不修改入参）。 */
export function desugarTopLevel(statements: any): any {
  return desugarNestedFns(statements, false);
}
