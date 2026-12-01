// 文件级符号表
//
// 把「一个文件里哪些 token 属于哪个名字、是什么角色」抽成可落库的记录：
//   - LSP 的 references / rename / documentHighlight 都基于同一份记录过滤
//   - AST DB 把记录持久化后，查找引用不必再解析 importer 文件
//
// 记录只描述「位置 + 角色」，不判断绑定关系；绑定（这个名字是不是来自某个
// import、成员访问的接收者是不是 import alias）由调用方结合 import 信息过滤。

import type { DocumentIndex, NodeEntry } from './ast_index';
import { isTopLevelAddress } from './symbols';

/** 只有这些顶层声明参与重命名 / 跨文件引用。 */
export const RENAMEABLE_KINDS = new Set([
  'FunctionDef',
  'AsyncFunctionDef',
  'CoroutineDef',
  'MacroDef',
  'VarDecl',
  'ClassDef',
  'InterfaceDef',
  'TypeAlias'
]);

export type OccurrenceRole =
  | 'declaration'
  | 'import'
  | 'identifier'
  | 'macro'
  | 'forin'
  | 'member'
  | 'type-ref'
  | 'unresolved';

/** 落库的符号命中：1 基行列；`unresolved` 表示该位置定位不到（如多行类型注解）。 */
export interface StoredOccurrence {
  name: string;
  line: number;
  column: number;
  kind: string;
  role: OccurrenceRole;
  topLevel: boolean;
  write: boolean;
  /** role=import：被导入的模块名 */
  module: string | null;
  /** role=import：`as m` 的别名 */
  alias: string | null;
  /** role=member：成员访问的接收者标识符 */
  objectName: string | null;
}

export interface TableOccurrence {
  line: number;
  column: number;
  value: string;
  declaration: boolean;
  write: boolean;
}

export interface OccurrenceContext {
  /** 声明位置（0 基行列）；不传表示该文件不含声明本身 */
  declaration: { line: number; character: number } | null;
  /** 模块名是否指向被重命名符号所在的文件 */
  moduleRefersTo: (moduleName: string) => boolean;
}

interface TokenLike {
  line: number;
  column: number;
  value: string;
}

/**
 * 一个文件里的全部符号命中（与源码 token 一一对应，不重复）。
 *
 * 与早期 `collectFileOccurrences` 的差异：这里对**所有名字**一次算完，
 * `used` 集合只按位置去重——不同名字的 token 不可能重合，所以等价。
 */
export function collectSymbolOccurrences(index: DocumentIndex): StoredOccurrence[] {
  const occurrences: StoredOccurrence[] = [];
  const used = new Set<string>();

  const kindById = new Map<number, string>();
  const parentKind = new Map<number, string>();
  for (const entry of index.entries) kindById.set(entry.row.id, entry.row.kind);
  for (const entry of index.entries) {
    if (entry.row.parentId === null) continue;
    const parent = kindById.get(entry.row.parentId);
    if (parent) parentKind.set(entry.row.id, parent);
  }

  const topLines = index.entries
    .filter(entry => isTopLevelAddress(entry.address))
    .map(entry => entry.row.line)
    .filter((line): line is number => line !== null)
    .sort((left, right) => left - right);

  const rangeEnd = (line: number): number => {
    for (const start of topLines) {
      if (start > line) return start - 1;
    }
    return Number.MAX_SAFE_INTEGER;
  };

  const takeToken = (name: string, startLine: number, endLine: number): TokenLike | null => {
    for (const token of index.tokens) {
      if (token.value !== name) continue;
      if (token.line < startLine || token.line > endLine) continue;
      const key = `${token.line}:${token.column}`;
      if (used.has(key)) continue;
      used.add(key);
      return token;
    }
    return null;
  };

  const push = (
    entry: NodeEntry,
    name: string,
    role: OccurrenceRole,
    line: number,
    token: TokenLike | null,
    extra: { write?: boolean; module?: string | null; alias?: string | null; objectName?: string | null } = {}
  ): void => {
    occurrences.push({
      name,
      line: token ? token.line : line,
      column: token ? token.column : 0,
      kind: entry.row.kind,
      role: token ? role : 'unresolved',
      topLevel: isTopLevelAddress(entry.address),
      write: Boolean(extra.write),
      module: extra.module ?? null,
      alias: extra.alias ?? null,
      objectName: extra.objectName ?? null
    });
  };

  for (const entry of index.entries) {
    const node = entry.node as unknown as Record<string, any>;
    const kind = entry.row.kind;
    const line = entry.row.line;
    if (line === null) continue;

    if (kind === 'Identifier' && typeof node.name === 'string') {
      const write =
        entry.row.slot === 'target' && parentKind.get(entry.row.id) === 'Assignment';
      push(entry, node.name, 'identifier', line, takeToken(node.name, line, line), { write });
    } else if (kind === 'MacroCall' && typeof node.name === 'string') {
      push(entry, node.name, 'macro', line, takeToken(node.name, line, line));
    } else if (kind === 'ForIn' && typeof node.variable === 'string') {
      push(entry, node.variable, 'forin', line, takeToken(node.variable, line, line), { write: true });
    } else if (RENAMEABLE_KINDS.has(kind) && typeof node.name === 'string') {
      push(entry, node.name, 'declaration', line, takeToken(node.name, line, line), { write: true });
    } else if (
      kind === 'Member' &&
      typeof node.property === 'string' &&
      node.object &&
      node.object.type === 'Identifier'
    ) {
      push(entry, node.property, 'member', line, takeToken(node.property, line, line), {
        objectName: String(node.object.name)
      });
    } else if (kind === 'Import') {
      const module = typeof node.module === 'string' ? node.module : null;
      if (module) {
        const alias = typeof node.alias === 'string' ? node.alias : null;
        if (alias) push(entry, alias, 'import', line, takeToken(alias, line, line), { module, alias });
        if (Array.isArray(node.items)) {
          for (const item of node.items) {
            if (typeof item !== 'string') continue;
            push(entry, item, 'import', line, takeToken(item, line, line), { module });
          }
        }
      }
    }

    // 类型注解不是独立节点：在所属顶层语句的行区间里按 token 找
    for (const refName of typeRefNames(node)) {
      push(entry, refName, 'type-ref', line, takeToken(refName, line, rangeEnd(line)));
    }
  }

  return occurrences;
}

/** 把记录过滤成某个名字在当前文件里的引用列表；返回 null 表示有位置定位不到。 */
export function occurrencesFromRecords(
  records: StoredOccurrence[],
  name: string,
  context: OccurrenceContext
): TableOccurrence[] | null {
  const aliasBound = new Set<string>();
  for (const record of records) {
    if (record.role !== 'import' || !record.module) continue;
    if (record.alias && context.moduleRefersTo(record.module)) aliasBound.add(record.alias);
  }

  const occurrences: TableOccurrence[] = [];
  for (const record of records) {
    if (record.name !== name) continue;
    if (record.role === 'unresolved') return null;

    let include = false;
    switch (record.role) {
      case 'declaration':
        include = RENAMEABLE_KINDS.has(record.kind);
        break;
      case 'identifier':
      case 'macro':
      case 'forin':
      case 'type-ref':
        include = true;
        break;
      case 'member':
        include = Boolean(record.objectName && aliasBound.has(record.objectName));
        break;
      case 'import':
        include = Boolean(record.module && context.moduleRefersTo(record.module));
        break;
      default:
        break;
    }
    if (!include) continue;

    occurrences.push({
      line: record.line,
      column: record.column,
      value: name,
      declaration: Boolean(
        context.declaration &&
          record.line === context.declaration.line + 1 &&
          record.column === context.declaration.character + 1
      ),
      write: record.write
    });
  }

  occurrences.sort((left, right) => left.line - right.line || left.column - right.column);
  return occurrences;
}

/* ------------------------------------------------------------------ */
/* 类型引用（与 rename 原先的实现保持一致）                            */
/* ------------------------------------------------------------------ */

function collectTypeNames(type: any, out: string[]): void {
  if (!type || typeof type !== 'object') return;
  switch (type.kind) {
    case 'named':
      if (typeof type.name === 'string') out.push(type.name);
      if (Array.isArray(type.typeArgs)) {
        for (const arg of type.typeArgs) collectTypeNames(arg, out);
      }
      break;
    case 'generic':
      if (typeof type.name === 'string') out.push(type.name);
      break;
    case 'array':
      collectTypeNames(type.elementType, out);
      break;
    case 'union':
      if (Array.isArray(type.types)) {
        for (const item of type.types) collectTypeNames(item, out);
      }
      break;
    case 'function':
      if (Array.isArray(type.params)) {
        for (const item of type.params) collectTypeNames(item, out);
      }
      collectTypeNames(type.returnType, out);
      break;
    case 'object': {
      const properties = type.properties;
      if (properties instanceof Map) {
        for (const value of properties.values()) collectTypeNames(value, out);
      } else if (properties && typeof properties === 'object') {
        for (const value of Object.values(properties)) collectTypeNames(value, out);
      }
      break;
    }
    default:
      break;
  }
}

function collectPatternTypeNames(pattern: any, out: string[]): void {
  if (!pattern || typeof pattern !== 'object') return;
  if (pattern.kind === 'type') {
    if (typeof pattern.typeName === 'string') out.push(pattern.typeName);
    collectPatternTypeNames(pattern.pattern, out);
  } else if (pattern.kind === 'object' && Array.isArray(pattern.properties)) {
    for (const property of pattern.properties) collectPatternTypeNames(property?.pattern, out);
  } else if (pattern.kind === 'array' && Array.isArray(pattern.elements)) {
    for (const element of pattern.elements) collectPatternTypeNames(element, out);
  } else if (pattern.kind === 'or' && Array.isArray(pattern.patterns)) {
    for (const item of pattern.patterns) collectPatternTypeNames(item, out);
  }
}

/** 节点自身携带的类型引用（子节点各自收集）。 */
export function typeRefNames(node: Record<string, any>): string[] {
  const names: string[] = [];
  switch (node.type) {
    case 'FunctionDef':
    case 'AsyncFunctionDef':
    case 'CoroutineDef':
    case 'MacroDef':
    case 'ProcMacroDef':
      if (Array.isArray(node.paramTypes)) {
        for (const type of node.paramTypes) collectTypeNames(type, names);
      }
      collectTypeNames(node.returnType, names);
      break;
    case 'ClassDef':
      if (typeof node.superClass === 'string') names.push(node.superClass);
      if (Array.isArray(node.properties)) {
        for (const property of node.properties) collectTypeNames(property?.type, names);
      }
      break;
    case 'InterfaceDef':
      if (Array.isArray(node.properties)) {
        for (const property of node.properties) collectTypeNames(property?.typeExpr, names);
      }
      break;
    case 'TypeAlias':
      collectTypeNames(node.typeExpr, names);
      break;
    case 'VarDecl':
      collectTypeNames(node.typeExpr ?? node.typeAnnotation, names);
      break;
    case 'Match':
      if (Array.isArray(node.cases)) {
        for (const matchCase of node.cases) {
          collectPatternTypeNames(matchCase?.pattern, names);
        }
      }
      break;
    default:
      break;
  }
  return names;
}
