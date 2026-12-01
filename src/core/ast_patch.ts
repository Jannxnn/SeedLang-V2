// 按稳定地址替换 AST 子树
//
// 输入是一个版本的扁平行（带 stable_id）和一段替换源码，
// 输出替换后的扁平行 + 新的稳定身份分配。纯函数，不碰数据库。
//
// 语义：
//   - 被替换节点保留自己的 stable_id（地址不因编辑而失效）
//   - 它的旧子节点身份全部消失
//   - 替换片段里的新节点分配新身份
//   - 从父节点到根的子树哈希逐层重算

import { ASTNode } from './ast';
import type { AstRow } from './ast_store';
import { hashSubtree } from './ast_hash';
import { parse } from './parser';

export interface PatchVersionRow extends AstRow {
  stableId: number;
}

export interface PatchOutcome {
  rows: AstRow[];
  /** 行内局部 id → 稳定身份 */
  stableIds: Map<number, number>;
  removedStableIds: number[];
  addedStableIds: number[];
  ancestorStableIds: number[];
}

const STATEMENT_KINDS = new Set([
  'Action',
  'VarDecl',
  'FunctionDef',
  'AsyncFunctionDef',
  'CoroutineDef',
  'MacroDef',
  'ProcMacroDef',
  'Return',
  'Yield',
  'Break',
  'Continue',
  'Throw',
  'If',
  'While',
  'For',
  'ForIn',
  'Question',
  'Try',
  'Switch',
  'Import',
  'Export',
  'ClassDef',
  'InterfaceDef',
  'TypeAlias',
  'WebDirective',
  'WebDirectiveBlock',
  'Block',
  'Declaration'
]);

const ASSIGNABLE_KINDS = new Set(['Identifier', 'Member']);

/**
 * 槽位约束：替换片段放进目标槽位后，至少要在语法/DOM 结构上成立。
 *
 * 目前拦两类确定会产出废代码的情况：
 *   1. 替换 Program 根节点（地址语义针对文件内节点，不是整个文件）
 *   2. Assignment.target 被换成不可赋值的表达式（例如 `(x + 1) = 2`）
 *
 * 更细的类型检查属于解释器/CLC 的职责，不在这一层做。
 */
export function validateReplacement(
  targetKind: string,
  parentKind: string | null,
  slot: string,
  replacementKind: string
): void {
  if (targetKind === 'Program') {
    throw new Error('不支持按地址替换整个 Program 根节点；请改换下面的语句或表达式节点');
  }
  if (parentKind === 'Assignment' && slot === 'target' && !ASSIGNABLE_KINDS.has(replacementKind)) {
    throw new Error(
      `Assignment.target 需要可赋值节点（Identifier / Member），替换片段是 ${replacementKind}`
    );
  }
}

/**
 * 从替换源码里取出要插入的节点。
 *
 * - 目标是语句 → 替换片段必须恰好一条语句
 * - 目标是表达式 → 替换片段按表达式解析（`x + 1` 会被包成 Action，取其中的表达式）
 */
export function replacementNodeFromSource(source: string, targetKind: string): ASTNode {
  const program = parse(source);
  if (program.statements.length !== 1) {
    throw new Error(`替换片段必须恰好包含一条语句或表达式，实际有 ${program.statements.length} 条`);
  }

  const first = program.statements[0] as unknown as Record<string, any>;
  if (!STATEMENT_KINDS.has(targetKind)) {
    if (first.type !== 'Action' || first.action !== 'expr') {
      throw new Error(`目标节点是表达式（${targetKind}），替换片段也必须是表达式`);
    }
    return first.target as ASTNode;
  }
  return first as unknown as ASTNode;
}

/**
 * 从版本行里截取以某个稳定身份为根的子树，重编号后可直接喂给 rowsToAst。
 * 用于合并冲突时把另一侧的语句渲染成源码。
 */
export function subtreeRows(rows: PatchVersionRow[], stableId: number): AstRow[] {
  const root = rows.find(row => row.stableId === stableId);
  if (!root) throw new Error(`地址不存在: 没有稳定身份 #${stableId}`);

  const children = new Map<number, PatchVersionRow[]>();
  for (const row of rows) {
    if (row.parentId === null) continue;
    const list = children.get(row.parentId);
    if (list) list.push(row);
    else children.set(row.parentId, [row]);
  }

  const keep = new Set<number>([root.id]);
  const queue: PatchVersionRow[] = [root];
  while (queue.length > 0) {
    const node = queue.pop()!;
    for (const child of children.get(node.id) ?? []) {
      keep.add(child.id);
      queue.push(child);
    }
  }

  const ordered = rows.filter(row => keep.has(row.id));
  const localIds = new Map<number, number>();
  ordered.forEach((row, index) => localIds.set(row.id, index + 1));

  return ordered.map(row => ({
    id: localIds.get(row.id)!,
    parentId: row.id === root.id ? null : localIds.get(row.parentId!)!,
    slot: row.slot,
    ord: row.ord,
    kind: row.kind,
    line: row.line,
    column: row.column,
    endLine: row.endLine,
    endColumn: row.endColumn,
    ownHash: row.ownHash,
    hash: row.hash,
    payload: row.payload
  }));
}

interface TreeNode {
  stableId: number;
  row: AstRow;
  children: TreeNode[];
}

function emptyRow(row: AstRow): AstRow {
  return {
    id: 0,
    parentId: null,
    slot: row.slot,
    ord: row.ord,
    kind: row.kind,
    line: row.line,
    column: row.column,
    endLine: row.endLine,
    endColumn: row.endColumn,
    ownHash: row.ownHash,
    hash: row.hash,
    payload: row.payload
  };
}

function groupChildren<T extends AstRow>(rows: T[]): {
  root: T | undefined;
  children: Map<number, T[]>;
} {
  const children = new Map<number, T[]>();
  let root: T | undefined;
  for (const row of rows) {
    if (row.parentId === null) {
      root = row;
      continue;
    }
    const list = children.get(row.parentId);
    if (list) list.push(row);
    else children.set(row.parentId, [row]);
  }
  for (const list of children.values()) list.sort((a, b) => a.id - b.id);
  return { root, children };
}

function buildVersionTree(rows: PatchVersionRow[]): TreeNode {
  const { root, children } = groupChildren(rows);
  if (!root) throw new Error('版本没有根节点');

  const build = (row: PatchVersionRow): TreeNode => ({
    stableId: row.stableId,
    row: emptyRow(row),
    children: (children.get(row.id) ?? []).map(build)
  });
  return build(root);
}

function buildReplacementTree(rows: AstRow[]): TreeNode {
  const { root, children } = groupChildren(rows);
  if (!root) throw new Error('替换片段没有根节点');

  const build = (row: AstRow, stableId: number): TreeNode => ({
    stableId,
    row: emptyRow(row),
    children: (children.get(row.id) ?? []).map(child => build(child, -1))
  });
  return build(root, -1);
}

export function patchVersion(
  rows: PatchVersionRow[],
  targetStableId: number,
  replacementRows: AstRow[],
  nextStableId: number
): PatchOutcome {
  let root = buildVersionTree(rows);

  const parentOf = new Map<TreeNode, TreeNode>();
  let target: TreeNode | null = null;

  const locate = (node: TreeNode): boolean => {
    if (node.stableId === targetStableId) {
      target = node;
      return true;
    }
    for (const child of node.children) {
      parentOf.set(child, node);
      if (locate(child)) return true;
    }
    return false;
  };

  if (!locate(root)) {
    throw new Error(`地址不存在: 没有稳定身份 #${targetStableId}`);
  }
  const targetNode: TreeNode = target!;

  const removedStableIds: number[] = [];
  const collectRemoved = (node: TreeNode): void => {
    for (const child of node.children) {
      removedStableIds.push(child.stableId);
      collectRemoved(child);
    }
  };
  collectRemoved(targetNode);

  const replacementRoot = buildReplacementTree(replacementRows);
  replacementRoot.stableId = targetNode.stableId;
  replacementRoot.row.slot = targetNode.row.slot;
  replacementRoot.row.ord = targetNode.row.ord;

  const addedStableIds: number[] = [];
  let nextId = nextStableId;
  const assignNewIds = (node: TreeNode, isRoot: boolean): void => {
    if (!isRoot) {
      node.stableId = nextId++;
      addedStableIds.push(node.stableId);
    }
    for (const child of node.children) assignNewIds(child, false);
  };
  assignNewIds(replacementRoot, true);

  const parent = parentOf.get(targetNode) ?? null;
  if (parent) {
    const index = parent.children.indexOf(targetNode);
    parent.children[index] = replacementRoot;
  } else {
    root = replacementRoot;
  }

  // 从直接父节点往上重算子树哈希；自身内容哈希不变
  const ancestorStableIds: number[] = [];
  let current = parent;
  while (current) {
    ancestorStableIds.push(current.stableId);
    current.row.hash = hashSubtree(
      current.row.ownHash,
      current.children.map(child => child.row.hash)
    );
    current = parentOf.get(current) ?? null;
  }

  const outRows: AstRow[] = [];
  const stableIds = new Map<number, number>();
  let seq = 0;
  const flatten = (node: TreeNode, parentId: number | null): void => {
    const id = ++seq;
    stableIds.set(id, node.stableId);
    outRows.push({
      id,
      parentId,
      slot: node.row.slot,
      ord: node.row.ord,
      kind: node.row.kind,
      line: node.row.line,
      column: node.row.column,
      endLine: node.row.endLine,
      endColumn: node.row.endColumn,
      ownHash: node.row.ownHash,
      hash: node.row.hash,
      payload: node.row.payload
    });
    for (const child of node.children) flatten(child, id);
  };
  flatten(root, null);

  return { rows: outRows, stableIds, removedStableIds, addedStableIds, ancestorStableIds };
}
