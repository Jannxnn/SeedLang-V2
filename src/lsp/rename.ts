// LSP 重命名 / 引用查找（仅顶层值符号）
//
// 判定链路是「光标 → 声明 → 声明所在文件 → 引用」：
//   1. 用工作区索引把光标处的名字解析到真正的声明（可跨 import）
//   2. 只接受**顶层值声明**：fn / async fn / coro / macro / let-var-const / class / interface / type
//   3. 声明文件里只要存在任何同名局部绑定（参数、局部变量、for-in、match 绑定、
//      lambda 参数、catch 参数），就**拒绝**重命名 —— 宁可不动，也不产出半改的代码
//   4. 重命名范围 = 声明文件 + 工作区里直接 import 它的文件
//
// 符号命中来自 `symbol_table.ts`；有 AST DB 时 importer 文件只查库、不再解析。

import { Token } from '../core/ast';
import type { DefinitionLocation, DocumentIndex, DocumentPosition } from './ast_index';
import { isIdentifier, tokenAt } from './ast_index';
import { uriToPath } from './workspace';
import type { ImportSource, WorkspaceFile, WorkspaceIndex } from './workspace';
import { collectSymbolOccurrences, occurrencesFromRecords, RENAMEABLE_KINDS } from './symbol_table';
import type { OccurrenceContext, TableOccurrence } from './symbol_table';

export interface RenameTextEdit {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  newText: string;
}

export interface RenameResult {
  changes: Record<string, RenameTextEdit[]>;
}

export interface RenameOptions {
  workspace: WorkspaceIndex;
  /** 编辑器里已打开、尚未落盘的缓冲区 */
  getOpenFile?: (uri: string) => WorkspaceFile | null;
  openFiles?: WorkspaceFile[];
}

/** SeedLang 的关键字：改名成这些会让代码直接编不过。 */
const RESERVED = new Set([
  'fn', 'async', 'coro', 'yield', 'return', 'import', 'export', 'class', 'extends',
  'let', 'var', 'const', 'if', 'else', 'while', 'for', 'in', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'switch', 'case', 'default', 'match', 'type',
  'interface', 'macro', 'proc_macro', 'new', 'true', 'false', 'null', 'this', 'super'
]);

interface ResolvedSymbol {
  name: string;
  token: Token;
  declaring: WorkspaceFile;
  declaration: DefinitionLocation;
}

interface TargetSource extends ImportSource {
  /** 该文件里的声明位置（只有声明文件才有） */
  declaration: DefinitionLocation | null;
}

function occurrenceRange(item: TableOccurrence): RenameTextEdit['range'] {
  const start = { line: item.line - 1, character: item.column - 1 };
  return { start, end: { line: start.line, character: start.character + item.value.length } };
}

/** match 模式里的标识符绑定（`case x:`）也算局部绑定。 */
function patternBinds(pattern: any, name: string): boolean {
  if (!pattern || typeof pattern !== 'object') return false;
  if (pattern.kind === 'identifier') return pattern.name === name;
  if (pattern.kind === 'object') {
    if (pattern.rest === name) return true;
    return Array.isArray(pattern.properties)
      && pattern.properties.some((property: any) => patternBinds(property?.pattern, name));
  }
  if (pattern.kind === 'array') {
    return Array.isArray(pattern.elements)
      && pattern.elements.some((element: any) => patternBinds(element, name));
  }
  if (pattern.kind === 'or') {
    return Array.isArray(pattern.patterns)
      && pattern.patterns.some((item: any) => patternBinds(item, name));
  }
  if (pattern.kind === 'type') return patternBinds(pattern.pattern, name);
  return false;
}

/** 声明文件里是否存在同名局部绑定。
 *
 * `declarations` 已覆盖函数参数、局部 let、for-in；这里补上 AST 里不是独立
 * 节点的那几类：lambda 参数、catch 参数、match 模式绑定。
 */
function hasShadowingDeclaration(index: DocumentIndex, name: string): boolean {
  if (index.declarations.some(site => !site.topLevel && site.name === name)) return true;

  for (const entry of index.entries) {
    const node = entry.node as unknown as Record<string, any>;
    if (node.type === 'ArrowFunction' && Array.isArray(node.params) && node.params.includes(name)) {
      return true;
    }
    if (node.type === 'Try' && node.catchClause && node.catchClause.param === name) {
      return true;
    }
    if (node.type === 'Match' && Array.isArray(node.cases)) {
      for (const matchCase of node.cases) {
        if (patternBinds(matchCase?.pattern, name)) return true;
      }
    }
  }
  return false;
}

function resolveSymbol(
  file: WorkspaceFile,
  position: DocumentPosition,
  options: RenameOptions
): ResolvedSymbol | null {
  if (!file.index.program) return null;

  const token = tokenAt(file.index.tokens, position);
  if (!token || !isIdentifier(token.value)) return null;
  const name = token.value;

  const definition = options.workspace.definitionAt(file, position, options.getOpenFile);
  if (!definition) return null;

  const declaring = definition.uri === file.uri
    ? file
    : options.getOpenFile?.(definition.uri)
      ?? options.workspace.fileForPath(uriToPath(definition.uri) ?? '');
  if (!declaring || !declaring.index.program) return null;

  const declaration = declaring.index.declarations.find(
    site => site.topLevel && site.name === name && site.line === definition.location.line + 1
  );
  if (!declaration || !RENAMEABLE_KINDS.has(declaration.kind)) return null;
  if (hasShadowingDeclaration(declaring.index, name)) return null;

  return { name, token, declaring, declaration: definition.location };
}

export function prepareRename(
  file: WorkspaceFile,
  position: DocumentPosition,
  options: RenameOptions
): { range: RenameTextEdit['range']; placeholder: string } | null {
  const symbol = resolveSymbol(file, position, options);
  if (!symbol) return null;
  const start = { line: symbol.token.line - 1, character: symbol.token.column - 1 };
  return {
    range: { start, end: { line: start.line, character: start.character + symbol.name.length } },
    placeholder: symbol.name
  };
}

export function renameSymbol(
  file: WorkspaceFile,
  position: DocumentPosition,
  newName: string,
  options: RenameOptions
): RenameResult | null {
  if (!isIdentifier(newName) || RESERVED.has(newName)) return null;

  const symbol = resolveSymbol(file, position, options);
  if (!symbol || symbol.name === newName) return null;

  const targets = targetsFor(file, symbol, options);
  const changes: Record<string, RenameTextEdit[]> = {};
  for (const target of targets) {
    const occurrences = occurrencesForTarget(target, symbol, options);
    // 有任何引用定位不到（例如多行类型注解）就整体拒绝，避免产出漏改的代码
    if (occurrences === null) return null;
    if (occurrences.length > 0) {
      changes[target.uri] = occurrences.map(item => ({
        range: occurrenceRange(item),
        newText: newName
      }));
    }
  }

  return Object.keys(changes).length > 0 ? { changes } : null;
}

/** 符号所在文件 + 所有直接 import 它的文件（去重）。 */
function targetsFor(file: WorkspaceFile, symbol: ResolvedSymbol, options: RenameOptions): TargetSource[] {
  const targets: TargetSource[] = [
    {
      uri: symbol.declaring.uri,
      path: symbol.declaring.path,
      file: symbol.declaring,
      declaration: symbol.declaration
    }
  ];
  const declaringPath = symbol.declaring.path;
  if (declaringPath) {
    for (const source of options.workspace.importSourcesOf(declaringPath, options.openFiles ?? [])) {
      if (targets.some(target => target.uri === source.uri)) continue;
      targets.push({ ...source, declaration: null });
    }
  }
  if (!targets.some(target => target.uri === file.uri)) {
    targets.push({
      uri: file.uri,
      path: file.path,
      file,
      declaration: symbol.declaring.uri === file.uri ? symbol.declaration : null
    });
  }
  return targets;
}

/** 一个目标文件的命中；优先用内存索引 / AST DB，最后才解析磁盘文件。 */
function occurrencesForTarget(
  target: TargetSource,
  symbol: ResolvedSymbol,
  options: RenameOptions
): TableOccurrence[] | null {
  const declaringPath = symbol.declaring.path;
  const filePath = target.path;
  const context: OccurrenceContext = {
    declaration: target.declaration ?? null,
    moduleRefersTo: (moduleName: string) =>
      Boolean(declaringPath && options.workspace.moduleRefersTo(filePath, moduleName, declaringPath))
  };

  if (target.file) {
    return occurrencesFromRecords(collectSymbolOccurrences(target.file.index), symbol.name, context);
  }

  if (filePath) {
    const records = options.workspace.symbolRecords(filePath, symbol.name);
    if (records) return occurrencesFromRecords(records, symbol.name, context);

    const parsed = options.workspace.fileForPath(filePath);
    if (parsed) {
      return occurrencesFromRecords(collectSymbolOccurrences(parsed.index), symbol.name, context);
    }
  }

  return null;
}

export interface SymbolLocation {
  uri: string;
  range: RenameTextEdit['range'];
}

/** 查找符号的全部引用；`includeDeclaration` 控制是否包含声明本身。 */
export function findReferences(
  file: WorkspaceFile,
  position: DocumentPosition,
  includeDeclaration: boolean,
  options: RenameOptions
): SymbolLocation[] | null {
  const symbol = resolveSymbol(file, position, options);
  if (!symbol) return null;

  const locations: SymbolLocation[] = [];
  for (const target of targetsFor(file, symbol, options)) {
    const occurrences = occurrencesForTarget(target, symbol, options);
    if (occurrences === null) return null;
    for (const item of occurrences) {
      if (!includeDeclaration && item.declaration) continue;
      locations.push({ uri: target.uri, range: occurrenceRange(item) });
    }
  }
  return locations;
}

/** 当前文件内的同名命中（LSP DocumentHighlightKind：Text=1 / Read=2 / Write=3）。 */
export function findDocumentHighlights(
  file: WorkspaceFile,
  position: DocumentPosition,
  options: RenameOptions
): Array<{ range: RenameTextEdit['range']; kind: number }> | null {
  const symbol = resolveSymbol(file, position, options);
  if (!symbol) return null;

  const target: TargetSource = {
    uri: file.uri,
    path: file.path,
    file,
    declaration: symbol.declaring.uri === file.uri ? symbol.declaration : null
  };
  const occurrences = occurrencesForTarget(target, symbol, options);
  if (occurrences === null) return null;

  return occurrences.map(item => ({
    range: occurrenceRange(item),
    kind: item.write ? 3 : 1
  }));
}

export { typeRefNames } from './symbol_table';
