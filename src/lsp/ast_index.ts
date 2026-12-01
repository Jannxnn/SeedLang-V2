// SeedLang LSP 文档索引
//
// 编辑器只认「行列位置」，而 AST 节点只带起始行号。这里复用 AST DB 的行模型
// （astToRows）拿到每个节点的 own/subtree 哈希，再补上一条人类可读的地址路径
// （Program/statements[3]/body[0]），让 hover 能直接看到「这个节点在地址空间的哪里」。
//
// 定位策略是行级近似 + 标识符消歧：同一行有多个节点时，取最深的那个；
// 光标落在标识符上时，优先取自身携带该标识符的节点。SeedLang 的 AST 没有
// 结束位置信息，这是当前能做到的最稳妥的定位方式。

import { ASTNode, ProgramNode, Token, TokenType } from '../core/ast';
import { Lexer } from '../core/lexer';
import { parse } from '../core/parser';
import { astToRows } from '../core/ast_store';
import type { AstRow } from '../core/ast_store';

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** LSP 位置：0 基行、0 基字符（UTF-16 code unit） */
export interface DocumentPosition {
  line: number;
  character: number;
}

export interface NodeEntry {
  node: ASTNode;
  row: AstRow;
  /** 人类可读地址，如 `Program/statements[3]/body[0]` */
  address: string;
  depth: number;
  /** 节点自身携带的标识符（声明名、参数名、属性名、被调名…），不含子节点 */
  words: string[];
}

export interface DeclarationSite {
  name: string;
  /** 1 基行号，与 AST / Token 一致 */
  line: number;
  /** 1 基列号 */
  character: number;
  kind: string;
  role: 'name' | 'param' | 'variable' | 'import';
  /** 顶层声明（`Program/statements[i]` 或 `export` 直接包裹的那一层），跨文件解析只看这些 */
  topLevel: boolean;
}

export interface ParseIssue {
  message: string;
  /** 1 基行号，可能缺失 */
  line: number | null;
  /** 1 基列号，可能缺失 */
  column: number | null;
}

export interface DocumentIndex {
  program: ProgramNode | null;
  tokens: Token[];
  entries: NodeEntry[];
  declarations: DeclarationSite[];
  parseError: ParseIssue | null;
}

export interface DefinitionLocation {
  /** 0 基行 */
  line: number;
  /** 0 基字符 */
  character: number;
  length: number;
}

function isIdentifier(value: string): boolean {
  return IDENTIFIER_RE.test(value);
}

/** 收集节点自身的标识符串，遇到子节点就停下（子节点的名字归子节点）。 */
function ownWords(node: ASTNode): string[] {
  const words = new Set<string>();

  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (isIdentifier(value)) words.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value !== null && typeof value === 'object') {
      // 子 AST 节点由它自己的行负责
      if (typeof (value as ASTNode).type === 'string') return;
      for (const item of Object.values(value as Record<string, unknown>)) visit(item);
    }
  };

  for (const [key, value] of Object.entries(node as unknown as Record<string, unknown>)) {
    if (key === 'type' || key === 'line' || key === 'column' || key === 'endLine' || key === 'endColumn') continue;
    visit(value);
  }
  return [...words];
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function findTokenOnLine(tokens: Token[], line: number, value: string): Token | null {
  for (const token of tokens) {
    if (token.line === line && token.value === value) return token;
  }
  return null;
}

function collectDeclarations(entries: NodeEntry[], tokens: Token[]): DeclarationSite[] {
  const sites: DeclarationSite[] = [];

  for (const entry of entries) {
    const line = entry.row.line;
    if (line === null) continue;
    const node = entry.node as unknown as Record<string, unknown>;
    // `export` 只是透明标记：`Program/statements[i]/declaration` 也算顶层
    const topLevel = /^Program\/statements\[\d+\](\/declaration)?$/.test(entry.address);

    const push = (name: unknown, role: DeclarationSite['role']): void => {
      if (typeof name !== 'string' || !isIdentifier(name)) return;
      const token = findTokenOnLine(tokens, line, name);
      sites.push({
        name,
        line,
        character: token ? token.column : 1,
        kind: entry.row.kind,
        role,
        topLevel
      });
    };

    switch (node.type) {
      case 'FunctionDef':
      case 'AsyncFunctionDef':
      case 'CoroutineDef':
      case 'MacroDef':
      case 'ProcMacroDef':
        push(node.name, 'name');
        for (const param of asStringArray(node.params)) push(param, 'param');
        break;
      case 'ClassDef':
      case 'InterfaceDef':
      case 'TypeAlias':
        push(node.name, 'name');
        break;
      case 'VarDecl':
        push(node.name, 'name');
        break;
      case 'ForIn':
        push(node.variable, 'variable');
        break;
      case 'Import':
        push(node.alias, 'import');
        for (const item of asStringArray(node.items)) push(item, 'import');
        break;
      default:
        break;
    }
  }

  return sites;
}

export function analyzeDocument(source: string): DocumentIndex {
  let tokens: Token[] = [];
  try {
    tokens = new Lexer(source).tokenize();
  } catch {
    tokens = [];
  }

  let program: ProgramNode | null = null;
  let parseError: ParseIssue | null = null;
  try {
    program = parse(source);
  } catch (error) {
    const detail = error as { message?: string; line?: number; column?: number };
    parseError = {
      // ParseError / LexerError 的 message 自带 `... Error at L:C - ` 前缀，诊断里去掉
      message: String(detail?.message ?? error).replace(/^(Parse|Lexer) Error at \d+:\d+ - /, ''),
      line: typeof detail?.line === 'number' ? detail.line : null,
      column: typeof detail?.column === 'number' ? detail.column : null
    };
  }

  return buildIndex(tokens, program, parseError);
}

/** 已经有 AST 时复用同一份构建逻辑，避免重复 parse。 */
export function indexFromProgram(source: string, program: ProgramNode): DocumentIndex {
  let tokens: Token[] = [];
  try {
    tokens = new Lexer(source).tokenize();
  } catch {
    tokens = [];
  }
  return buildIndex(tokens, program, null);
}

function buildIndex(
  tokens: Token[],
  program: ProgramNode | null,
  parseError: ParseIssue | null
): DocumentIndex {
  if (!program) {
    return { program: null, tokens, entries: [], declarations: [], parseError };
  }

  const rows: AstRow[] = [];
  const nodes = new Map<number, ASTNode>();
  astToRows(program, (node, row) => {
    rows.push(row);
    nodes.set(row.id, node);
  });

  const byId = new Map<number, AstRow>();
  for (const row of rows) byId.set(row.id, row);

  const entries: NodeEntry[] = rows.map(row => {
    const parts: string[] = [];
    let cursor: AstRow | undefined = row;
    while (cursor && cursor.parentId !== null) {
      parts.unshift(cursor.slot);
      cursor = byId.get(cursor.parentId);
    }
    const node = nodes.get(row.id)!;
    return {
      node,
      row,
      address: ['Program', ...parts].join('/'),
      depth: parts.length,
      words: ownWords(node)
    };
  });

  return { program, tokens, entries, declarations: collectDeclarations(entries, tokens), parseError };
}

/** 光标下的 token；多个候选时取更长的那个（如 `foo` 与 `fo`）。 */
export function tokenAt(tokens: Token[], position: DocumentPosition): Token | null {
  const line = position.line + 1;
  let best: Token | null = null;
  for (const token of tokens) {
    if (token.type === TokenType.EOF) continue;
    if (token.line !== line) continue;
    const start = token.column - 1;
    const end = start + token.value.length;
    if (position.character < start || position.character >= end) continue;
    if (!best || token.value.length > best.value.length) best = token;
  }
  return best;
}

function deepest(entries: NodeEntry[]): NodeEntry {
  let best = entries[0];
  for (const entry of entries) {
    if (entry.depth > best.depth) best = entry;
  }
  return best;
}

/** 位置 → 最具体节点。先按标识符消歧，再退回「本行最深节点」。 */
export function nodeAt(index: DocumentIndex, position: DocumentPosition): NodeEntry | null {
  const line = position.line + 1;
  const onLine = index.entries.filter(entry => entry.row.line === line);
  const token = tokenAt(index.tokens, position);

  if (token && isIdentifier(token.value)) {
    const named = onLine.filter(entry => entry.words.includes(token.value));
    if (named.length > 0) return deepest(named);
  }
  if (onLine.length > 0) return deepest(onLine);

  // 光标落在续行 / 空行：退回最近的上一行节点
  let fallback: NodeEntry | null = null;
  for (const entry of index.entries) {
    const entryLine = entry.row.line;
    if (entryLine === null || entryLine > line) continue;
    if (
      !fallback ||
      entryLine > (fallback.row.line ?? 0) ||
      (entryLine === fallback.row.line && entry.depth > fallback.depth)
    ) {
      fallback = entry;
    }
  }
  return fallback;
}

/** 标识符 → 声明位置；不是标识符或找不到声明时返回 null。 */
export function findDefinition(index: DocumentIndex, position: DocumentPosition): DefinitionLocation | null {
  const token = tokenAt(index.tokens, position);
  if (!token || !isIdentifier(token.value)) return null;

  const sites = index.declarations.filter(site => site.name === token.value);
  if (sites.length === 0) return null;

  const here = sites.find(site => site.line === token.line && site.character === token.column);
  const chosen = here ?? (() => {
    let nearest = sites[0];
    for (const site of sites) {
      if (site.line <= token.line) nearest = site;
    }
    // 没有任何先前声明时（向前引用），退回第一条
    return nearest.line > token.line ? sites[0] : nearest;
  })();

  return { line: chosen.line - 1, character: chosen.character - 1, length: chosen.name.length };
}

/** hover 的 Markdown：地址 + 哈希 + 声明位置。 */
export function hoverMarkdown(index: DocumentIndex, entry: NodeEntry, token: Token | null): string {
  const lines: string[] = [];
  lines.push(`**\`${entry.address}\`** — \`${entry.row.kind}\``);
  lines.push('');
  lines.push(`- 行: ${entry.row.line ?? '?'}`);
  lines.push(`- own: \`${entry.row.ownHash.slice(0, 12)}\``);
  lines.push(`- subtree: \`${entry.row.hash.slice(0, 12)}\``);

  const node = entry.node as unknown as Record<string, unknown>;
  if (typeof node.name === 'string' && node.name) {
    lines.push(`- 名称: \`${node.name}\``);
  }
  if (token && isIdentifier(token.value)) {
    const definition = findDefinition(index, { line: token.line - 1, character: token.column - 1 });
    if (definition) lines.push(`- 定义: 第 ${definition.line + 1} 行`);
  }
  return lines.join('\n');
}

export { isIdentifier };
