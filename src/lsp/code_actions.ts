// LSP 快速修复（codeAction）
//
// 目前只处理静态诊断里能安全自动改写的两类：
//   - 未被引用的顶层声明 → 删除整条语句（`export` 包裹时删整条 export）
//   - 未使用的 import 名字 → 删除该项；只剩这一项时删整行
//
// 重复声明不提供修复：删哪一条、改成什么名字都需要人来判断。

import type { NodeEntry } from './ast_index';
import { analyzeStatic } from './static_analysis';
import type { StaticAnalysisContext, StaticIssue } from './static_analysis';
import type { WorkspaceFile } from './workspace';

export interface CodeActionRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface CodeActionTextEdit {
  range: CodeActionRange;
  newText: string;
}

export interface LspCodeAction {
  title: string;
  kind: string;
  edit: { changes: Record<string, CodeActionTextEdit[]> };
}

function intersects(left: CodeActionRange, right: CodeActionRange): boolean {
  const leftStart = left.start.line * 100000 + left.start.character;
  const leftEnd = left.end.line * 100000 + left.end.character;
  const rightStart = right.start.line * 100000 + right.start.character;
  const rightEnd = right.end.line * 100000 + right.end.character;
  return leftStart <= rightEnd && rightStart <= leftEnd;
}

function isTopLevelAddress(address: string): boolean {
  return /^Program\/statements\[\d+\](\/declaration)?$/.test(address);
}

/** 从声明起始行删到语句结束（并吃掉后面的换行）。 */
function deletionRange(file: WorkspaceFile, line: number, endLine: number | null): CodeActionRange {
  const lines = file.text.split('\n');
  const lastIndex = (endLine ?? line) - 1;
  if (lastIndex + 1 < lines.length) {
    return { start: { line: line - 1, character: 0 }, end: { line: lastIndex + 1, character: 0 } };
  }
  return {
    start: { line: line - 1, character: 0 },
    end: { line: lastIndex, character: (lines[lastIndex] ?? '').length }
  };
}

function findStatementEntry(file: WorkspaceFile, line: number, name: string): NodeEntry | null {
  const entry = file.index.entries.find(candidate => {
    if (!isTopLevelAddress(candidate.address)) return false;
    if (candidate.row.line !== line) return false;
    const node = candidate.node as unknown as Record<string, any>;
    return node.name === name || node.variable === name;
  });
  return entry ?? null;
}

/** `export fn foo()`：要删的是外层 Export，否则会留下裸 `export`。 */
function enclosingStatement(file: WorkspaceFile, entry: NodeEntry): NodeEntry {
  if (!entry.address.endsWith('/declaration') || entry.row.parentId === null) return entry;
  const byId = new Map(file.index.entries.map(item => [item.row.id, item]));
  return byId.get(entry.row.parentId) ?? entry;
}

function unusedDeclarationAction(file: WorkspaceFile, issue: StaticIssue): LspCodeAction | null {
  const entry = findStatementEntry(file, issue.range.start.line + 1, issue.name);
  if (!entry) return null;
  const statement = enclosingStatement(file, entry);
  const range = deletionRange(file, statement.row.line ?? issue.range.start.line + 1, statement.row.endLine);
  return {
    title: `删除未使用声明 ${issue.name}`,
    kind: 'quickfix',
    edit: { changes: { [file.uri]: [{ range, newText: '' }] } }
  };
}

function unusedImportAction(file: WorkspaceFile, issue: StaticIssue): LspCodeAction | null {
  const line = issue.range.start.line + 1;
  for (const entry of file.index.entries) {
    if (entry.row.kind !== 'Import') continue;
    const node = entry.node as unknown as Record<string, any>;
    const alias = typeof node.alias === 'string' ? node.alias : null;
    const items: string[] = Array.isArray(node.items) ? node.items.map(String) : [];

    if (alias === issue.name) {
      const statement = enclosingStatement(file, entry);
      return {
        title: `删除未使用的 import 行`,
        kind: 'quickfix',
        edit: {
          changes: {
            [file.uri]: [
              {
                range: deletionRange(file, statement.row.line ?? line, statement.row.endLine),
                newText: ''
              }
            ]
          }
        }
      };
    }

    if (!items.includes(issue.name)) continue;

    // 只剩这一项：整行删掉
    if (items.length === 1) {
      return {
        title: `删除未使用的 import 行`,
        kind: 'quickfix',
        edit: {
          changes: {
            [file.uri]: [
              { range: deletionRange(file, entry.row.line ?? line, entry.row.endLine), newText: '' }
            ]
          }
        }
      };
    }

    // 多项：只删这一项（连同前面一个空格）
    const token = file.index.tokens.find(item => item.line === line && item.value === issue.name);
    if (!token) return null;
    const lines = file.text.split('\n');
    const lineText = lines[line - 1] ?? '';
    let startCharacter = token.column - 1;
    if (lineText[startCharacter - 1] === ' ') startCharacter -= 1;
    return {
      title: `移除 import 项 ${issue.name}`,
      kind: 'quickfix',
      edit: {
        changes: {
          [file.uri]: [
            {
              range: {
                start: { line: line - 1, character: startCharacter },
                end: { line: line - 1, character: token.column - 1 + token.value.length }
              },
              newText: ''
            }
          ]
        }
      }
    };
  }
  return null;
}

/** 与请求范围相交的静态问题 → 可应用的快速修复。 */
export function buildCodeActions(context: StaticAnalysisContext, range: CodeActionRange): LspCodeAction[] {
  const actions: LspCodeAction[] = [];
  for (const issue of analyzeStatic(context)) {
    if (!intersects(issue.range, range)) continue;
    if (issue.code === 'unused-declaration') {
      const action = unusedDeclarationAction(context.file, issue);
      if (action) actions.push(action);
      continue;
    }
    if (issue.code === 'unused-import') {
      const action = unusedImportAction(context.file, issue);
      if (action) actions.push(action);
    }
  }
  return actions;
}
