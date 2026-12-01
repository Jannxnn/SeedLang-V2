// LSP 符号（大纲 / 工作区搜索）
//
// 两者共用同一张「节点 → SymbolKind」映射表。AST 只记录起始行，所以
// selectionRange 用「声明名 token 的列 + 名字长度」合成 —— 对编辑器大纲来说足够，
// 真正的范围要等 parser 记录结束位置。

import type { NodeEntry } from './ast_index';
import type { WorkspaceFile } from './workspace';

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  /** LSP SymbolKind */
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: { uri: string; range: LspRange };
}

/** LSP SymbolKind：Class=5, Method=6, Interface=11, Function=12, Variable=13, Struct=23 */
const SYMBOL_KIND: Record<string, number> = {
  ClassDef: 5,
  InterfaceDef: 11,
  FunctionDef: 12,
  AsyncFunctionDef: 12,
  CoroutineDef: 12,
  MacroDef: 12,
  ProcMacroDef: 12,
  VarDecl: 13,
  TypeAlias: 23
};

/** 参与大纲 / 工作区搜索的节点类型（AST DB 查询也复用这张表）。 */
export const DECLARATION_KINDS: string[] = Object.keys(SYMBOL_KIND);

export function symbolKindOf(kind: string): number | null {
  return SYMBOL_KIND[kind] ?? null;
}

const DETAIL: Record<string, string> = {
  ClassDef: 'class',
  InterfaceDef: 'interface',
  FunctionDef: 'fn',
  AsyncFunctionDef: 'async fn',
  CoroutineDef: 'coro',
  MacroDef: 'macro',
  ProcMacroDef: 'proc_macro',
  VarDecl: 'var',
  TypeAlias: 'type'
};

function symbolName(entry: NodeEntry): string | null {
  const node = entry.node as unknown as Record<string, unknown>;
  return typeof node.name === 'string' && node.name ? node.name : null;
}

function selectionRangeFor(file: WorkspaceFile, entry: NodeEntry, name: string): LspRange | null {
  const line = entry.row.line;
  if (line === null) return null;
  const token = file.index.tokens.find(item => item.line === line && item.value === name);
  const character = token ? token.column - 1 : 0;
  return {
    start: { line: line - 1, character },
    end: { line: line - 1, character: character + name.length }
  };
}

/** 声明块范围：语句行首 → parser 记录的结束位置（没有结束位置时退回名字范围）。 */
function declarationRangeFor(entry: NodeEntry, selection: LspRange): LspRange {
  const startLine = (entry.row.line ?? 1) - 1;
  const end =
    entry.row.endLine !== null && entry.row.endColumn !== null
      ? { line: entry.row.endLine - 1, character: Math.max(0, entry.row.endColumn - 1) }
      : selection.end;
  return { start: { line: startLine, character: 0 }, end };
}

/** 顶层语句（`export` 视为透明包装）。 */
export function isTopLevelAddress(address: string): boolean {
  return /^Program\/statements\[\d+\](\/declaration)?$/.test(address);
}

function isTopLevel(entry: NodeEntry): boolean {
  return isTopLevelAddress(entry.address);
}

/** 文件大纲：顶层声明 + 类 / interface 的方法。 */
export function documentSymbols(file: WorkspaceFile): LspDocumentSymbol[] {
  const symbols: LspDocumentSymbol[] = [];

  for (const entry of file.index.entries) {
    if (!isTopLevel(entry)) continue;
    const kind = SYMBOL_KIND[entry.row.kind];
    if (!kind) continue;
    const name = symbolName(entry);
    if (!name) continue;
    const selection = selectionRangeFor(file, entry, name);
    if (!selection) continue;

    const symbol: LspDocumentSymbol = {
      name,
      detail: DETAIL[entry.row.kind],
      kind,
      range: declarationRangeFor(entry, selection),
      selectionRange: selection
    };

    if (entry.row.kind === 'ClassDef' || entry.row.kind === 'InterfaceDef') {
      const children: LspDocumentSymbol[] = [];
      for (const child of file.index.entries) {
        if (child.row.kind !== 'FunctionDef') continue;
        if (!child.address.startsWith(`${entry.address}/methods[`)) continue;
        const childName = symbolName(child);
        if (!childName) continue;
        const childSelection = selectionRangeFor(file, child, childName);
        if (!childSelection) continue;
        children.push({
          name: childName,
          detail: 'fn',
          kind: 6,
          range: declarationRangeFor(child, childSelection),
          selectionRange: childSelection
        });
      }
      if (children.length > 0) symbol.children = children;
    }

    symbols.push(symbol);
  }

  return symbols;
}

/** 工作区符号搜索：只扫顶层声明，按名字子串匹配（大小写不敏感）。 */
export function workspaceSymbols(
  files: WorkspaceFile[],
  query: string,
  limit = 200
): LspSymbolInformation[] {
  const needle = query.trim().toLowerCase();
  const symbols: LspSymbolInformation[] = [];

  for (const file of files) {
    if (!file.index.program) continue;
    for (const entry of file.index.entries) {
      if (!isTopLevel(entry)) continue;
      const kind = SYMBOL_KIND[entry.row.kind];
      if (!kind) continue;
      const name = symbolName(entry);
      if (!name) continue;
      if (needle && !name.toLowerCase().includes(needle)) continue;
      const selection = selectionRangeFor(file, entry, name);
      if (!selection) continue;
      symbols.push({
        name,
        kind,
        location: { uri: file.uri, range: declarationRangeFor(entry, selection) }
      });
      if (symbols.length >= limit) return symbols;
    }
  }

  return symbols;
}
