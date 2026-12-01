// LSP 折叠范围 / 选区范围
//
// 两者都只依赖 AST 的位置信息：
//   - 折叠用语句的 start..endLine（parser 已补齐）
//   - 选区用节点父子链，从 token 逐层扩到语句、块、文件

import type { NodeEntry } from './ast_index';
import { nodeAt, tokenAt } from './ast_index';
import type { WorkspaceFile } from './workspace';

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspFoldingRange {
  startLine: number;
  endLine: number;
  kind?: string;
}

export interface LspSelectionRange {
  range: LspRange;
  parent?: LspSelectionRange;
}

/** 可折叠的语句：只要跨多行就折叠（import 单独标记）。 */
export function foldingRanges(file: WorkspaceFile, limit = 500): LspFoldingRange[] {
  const ranges: LspFoldingRange[] = [];
  const seen = new Set<string>();

  for (const entry of file.index.entries) {
    const start = entry.row.line;
    const end = entry.row.endLine;
    if (start === null || end === null || end <= start) continue;
    const key = `${start}:${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ranges.push({
      startLine: start - 1,
      endLine: end - 1,
      kind: entry.row.kind === 'Import' ? 'imports' : undefined
    });
    if (ranges.length >= limit) break;
  }

  ranges.sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine);
  return ranges;
}

function lineLength(lines: string[], line: number): number {
  return (lines[line] ?? '').length;
}

function lineRange(entry: NodeEntry, lines: string[]): LspRange {
  const start = Math.max(0, (entry.row.line ?? 1) - 1);
  const endLine = Math.max(start, (entry.row.endLine ?? entry.row.line ?? 1) - 1);
  return {
    start: { line: start, character: 0 },
    end: { line: endLine, character: lineLength(lines, endLine) }
  };
}

function sameRange(left: LspRange, right: LspRange): boolean {
  return (
    left.start.line === right.start.line &&
    left.start.character === right.start.character &&
    left.end.line === right.end.line &&
    left.end.character === right.end.character
  );
}

function contains(outer: LspRange, inner: LspRange): boolean {
  const outerStart = outer.start.line * 100000 + outer.start.character;
  const outerEnd = outer.end.line * 100000 + outer.end.character;
  const innerStart = inner.start.line * 100000 + inner.start.character;
  const innerEnd = inner.end.line * 100000 + inner.end.character;
  return outerStart <= innerStart && innerEnd <= outerEnd;
}

/** 从光标位置逐层扩展到语句块、函数、文件。 */
export function selectionRanges(file: WorkspaceFile, positions: LspPosition[]): LspSelectionRange[] {
  const lines = file.text.split('\n');
  const wholeFile: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: Math.max(0, lines.length - 1), character: lineLength(lines, lines.length - 1) }
  };
  if (!file.index.program) {
    return positions.map(() => ({ range: wholeFile }));
  }

  const byId = new Map(file.index.entries.map(entry => [entry.row.id, entry]));
  return positions.map(position => {
    const entry = nodeAt(file.index, position);
    const token = tokenAt(file.index.tokens, position);

    // 从最内层节点往上走，收集祖先链（含 Program）
    const chain: NodeEntry[] = [];
    let cursor: NodeEntry | undefined = entry ?? undefined;
    let guard = 0;
    while (cursor && guard++ < 256) {
      chain.push(cursor);
      cursor = cursor.row.parentId === null ? undefined : byId.get(cursor.row.parentId);
    }

    // 候选按「由内向外」排列：token → 最内层节点 → 祖先 → Program → 整个文件
    const candidates: LspRange[] = [];
    if (token) {
      const tokenStart = { line: token.line - 1, character: token.column - 1 };
      candidates.push({
        start: tokenStart,
        end: { line: tokenStart.line, character: tokenStart.character + token.value.length }
      });
    }
    for (const item of chain) candidates.push(lineRange(item, lines));
    candidates.push(wholeFile);

    // 只保留真正扩大且包住前一层的范围
    const nested: LspRange[] = [];
    for (const range of candidates) {
      const last = nested[nested.length - 1];
      if (last && sameRange(last, range)) continue;
      if (last && !contains(range, last)) continue;
      nested.push(range);
    }

    // LSP 要求 range 是最内层、parent 逐层向外，所以从最外层往内组装
    let result: LspSelectionRange | undefined;
    for (let i = nested.length - 1; i >= 0; i--) {
      result = { range: nested[i], ...(result ? { parent: result } : {}) };
    }
    return result ?? { range: wholeFile };
  });
}
