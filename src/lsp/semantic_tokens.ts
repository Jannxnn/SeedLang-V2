// LSP 语义高亮（semantic tokens）
//
// 词法层的 token 已经带精确行列，再叠加两样 AST 信息：
//   1. 声明表（名字 → function / class / parameter / variable…）
//   2. 成员访问的 `.prop`（Member 节点的 property）
//
// 输出是 LSP 规定的 delta 编码：每个 token 5 个整数
// [deltaLine, deltaStartChar, length, tokenTypeIndex, tokenModifiersBitset]。
// 关键字 / 字符串 / 数字直接来自 lexer；注释被 lexer 丢弃，所以这里没有 comment。

import { Token, TokenType } from '../core/ast';
import type { DocumentIndex } from './ast_index';
import type { WorkspaceFile } from './workspace';

/** 顺序即协议里的 tokenType 下标，不要重排。 */
export const SEMANTIC_TOKEN_TYPES = [
  'namespace',
  'type',
  'class',
  'enum',
  'interface',
  'struct',
  'typeParameter',
  'parameter',
  'variable',
  'property',
  'enumMember',
  'event',
  'function',
  'method',
  'macro',
  'keyword',
  'modifier',
  'comment',
  'string',
  'number',
  'regexp',
  'operator',
  'decorator'
];

export const SEMANTIC_TOKEN_MODIFIERS = ['declaration'];

const TYPE_INDEX = new Map(SEMANTIC_TOKEN_TYPES.map((name, index) => [name, index]));
const DECLARATION_BIT = 1 << SEMANTIC_TOKEN_MODIFIERS.indexOf('declaration');

const KEYWORDS = new Set([
  'fn', 'async', 'coro', 'yield', 'return', 'import', 'export', 'class', 'extends',
  'let', 'var', 'const', 'if', 'else', 'while', 'for', 'in', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'switch', 'case', 'default', 'match', 'type',
  'interface', 'macro', 'proc_macro', 'new', 'true', 'false', 'null', 'this', 'super'
]);

function declarationTypeName(kind: string, role: string): string {
  if (kind === 'ClassDef') return 'class';
  if (kind === 'InterfaceDef') return 'interface';
  if (kind === 'TypeAlias') return 'type';
  if (kind === 'MacroDef' || kind === 'ProcMacroDef') return 'macro';
  if (role === 'param') return 'parameter';
  if (role === 'variable') return 'variable';
  if (kind === 'FunctionDef' || kind === 'AsyncFunctionDef' || kind === 'CoroutineDef') return 'function';
  return 'variable';
}

interface TokenSpan {
  line: number; // 0 基
  character: number; // 0 基
  length: number;
  typeName: string;
  modifiers: number;
}

function tokenLength(token: Token): number {
  // 字符串字面量的 value 不含引号
  return token.type === TokenType.STRING_LITERAL ? token.value.length + 2 : token.value.length;
}

/** 逐 token 分类（不做 delta 编码，便于测试与调试）。 */
export function classifySemanticTokens(index: DocumentIndex): TokenSpan[] {
  const declarations = new Map<string, string>();
  for (const site of index.declarations) {
    declarations.set(`${site.line}:${site.character}`, declarationTypeName(site.kind, site.role));
  }

  const spans: TokenSpan[] = [];
  let previous: Token | null = null;

  for (const token of index.tokens) {
    if (token.type === TokenType.EOF) continue;

    let typeName: string | null = null;
    let modifiers = 0;

    const declared = declarations.get(`${token.line}:${token.column}`);
    if (declared) {
      typeName = declared;
      modifiers = DECLARATION_BIT;
    } else if (token.type === TokenType.TEXT && KEYWORDS.has(token.value)) {
      typeName = 'keyword';
    } else if (token.type === TokenType.STRING_LITERAL) {
      typeName = 'string';
    } else if (token.type === TokenType.NUMBER) {
      typeName = 'number';
    } else if (token.type === TokenType.TEXT && previous && previous.type === TokenType.DOT) {
      typeName = 'property';
    } else if (token.type === TokenType.TEXT) {
      typeName = 'variable';
    }

    previous = token;
    if (!typeName) continue;

    spans.push({
      line: token.line - 1,
      character: token.column - 1,
      length: tokenLength(token),
      typeName,
      modifiers
    });
  }

  return spans;
}

/** LSP `semanticTokens/full` 的 data（delta 编码）。 */
export function semanticTokens(file: WorkspaceFile): { data: number[] } {
  const data: number[] = [];
  let previousLine = 0;
  let previousCharacter = 0;

  for (const span of classifySemanticTokens(file.index)) {
    const deltaLine = span.line - previousLine;
    const deltaCharacter = deltaLine === 0 ? span.character - previousCharacter : span.character;
    data.push(
      deltaLine,
      deltaCharacter,
      span.length,
      TYPE_INDEX.get(span.typeName) ?? TYPE_INDEX.get('variable')!,
      span.modifiers
    );
    previousLine = span.line;
    previousCharacter = span.character;
  }

  return { data };
}
