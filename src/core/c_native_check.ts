/**
 * 解释器 / VM 的 C 原生互操作边界检查。
 *
 * CLC 支持 extern/struct/union/enum/指针等原生语法，但解释器和 VM 没有对应的
 * 原生 ABI。这里统一给出明确错误，避免未知节点被静默忽略或产生错误结果。
 */

const DECL_TYPES: Record<string, string> = {
  ExternBlock: 'extern 块',
  ExternFn: 'extern 函数',
  ExternInterfaceDef: 'extern interface',
  StructDef: 'struct/union',
  EnumDef: 'enum',
  CImport: 'c_import',
  CLink: 'c_link',
};

const EXPR_TYPES: Record<string, string> = {
  Cast: 'as 类型转换',
  Sizeof: 'sizeof',
  Offsetof: 'offsetof',
  StructLiteral: '结构体字面量',
};

const TYPE_KINDS: Record<string, string> = {
  pointer: '指针类型',
  'fixed-array': '定长数组类型',
  cnum: 'C 定宽整数/浮点类型',
};

export function findCNativeFeatures(program: any): string[] {
  const issues: string[] = [];
  const seen = new Set<any>();
  let count = 0;

  const add = (label: string, line: number | undefined) => {
    if (count >= 20) return;
    const msg = line ? `${label}（第 ${line} 行）` : label;
    if (!issues.includes(msg)) issues.push(msg);
    count++;
  };

  const visit = (node: any) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    if (typeof node.type === 'string' && DECL_TYPES[node.type]) {
      add(DECL_TYPES[node.type], node.line);
    }
    if (typeof node.type === 'string' && EXPR_TYPES[node.type]) {
      add(EXPR_TYPES[node.type], node.line);
    }
    if (typeof node.kind === 'string' && TYPE_KINDS[node.kind]) {
      add(TYPE_KINDS[node.kind], node.line);
    }
    if (node.arrow === true) add('p->field 指针成员访问', node.line);
    if (node.wide === true) add('w"..." 宽字符串', node.line);

    for (const key of Object.keys(node)) {
      if (key === 'parent' || key === 'loc' || key === 'range' || key === 'raw') continue;
      visit(node[key]);
    }
  };

  visit(program);
  return issues;
}

export function assertNoCNativeFeatures(program: any, backend: string): void {
  const issues = findCNativeFeatures(program);
  if (issues.length === 0) return;
  throw new Error(
    `${backend} 不支持 C 原生互操作：${issues.join('、')}。` +
    `这些特性仅 CLC 支持，请使用 --compile-c。`
  );
}
