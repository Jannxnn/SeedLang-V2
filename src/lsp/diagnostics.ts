// LSP 诊断
//
// 两类来源：
//   1. 词法 / 语法错误（severity: error）—— 解析器给的是 1 基行列，转换成 LSP 的 0 基
//   2. CLC 能力边界（severity: warning）—— 默认后端是解释器，所以只提示
//      「这段代码走 --compile-c 会失败」，不阻断编辑器里的语义
//
// 与 CLI 共用同一份扫描（src/cli/clc_boundary.ts），不会出现编辑器说没问题、
// 编译却报错的分叉。

import { describeClcBoundaryIssue, scanClcBoundary } from '../cli/clc_boundary';
import { desugarTopLevel } from '../cli/clc_desugar';
import type { DocumentIndex } from './ast_index';
import { analyzeStatic } from './static_analysis';
import type { StaticAnalysisContext } from './static_analysis';

export interface LspDiagnosticRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface LspDiagnostic {
  range: LspDiagnosticRange;
  /** 1 = Error, 2 = Warning, 3 = Information, 4 = Hint */
  severity: number;
  source: string;
  message: string;
}

function lineLength(source: string, line: number): number {
  const text = source.split('\n')[line];
  return text ? text.length : 0;
}

function wholeLine(source: string, line: number): LspDiagnosticRange {
  return {
    start: { line, character: 0 },
    end: { line, character: Math.max(1, lineLength(source, line)) }
  };
}

export function collectDiagnostics(
  source: string,
  index: DocumentIndex,
  context?: StaticAnalysisContext
): LspDiagnostic[] {
  const diagnostics: LspDiagnostic[] = [];
  const seen = new Set<string>();

  const push = (diagnostic: LspDiagnostic): void => {
    const key = `${diagnostic.range.start.line}:${diagnostic.range.start.character}:${diagnostic.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diagnostic);
  };

  if (index.parseError) {
    const line = Math.max(0, (index.parseError.line ?? 1) - 1);
    const character = Math.max(0, (index.parseError.column ?? 1) - 1);
    push({
      range: {
        start: { line, character },
        end: { line, character: Math.max(character + 1, lineLength(source, line)) }
      },
      severity: 1,
      source: 'seedlang',
      message: index.parseError.message
    });
  } else if (index.program) {
    // 先脱糖再扫：与 compileToC 的顺序一致，避免误报嵌套 fn
    const scanTarget = {
      ...index.program,
      statements: desugarTopLevel((index.program as unknown as { statements: unknown }).statements)
    };
    for (const issue of scanClcBoundary(scanTarget)) {
      if (issue.line === null) continue;
      // 用户自己声明过同名函数：CLC 不会把它当运行期内置
      if (issue.kind === 'agent-builtin' && issue.declared) continue;
      const line = Math.max(0, issue.line - 1);
      push({
        range: wholeLine(source, line),
        severity: 2,
        source: 'clc',
        message: describeClcBoundaryIssue(issue)
      });
    }

    if (context) {
      for (const issue of analyzeStatic(context)) {
        push({
          range: issue.range,
          severity: issue.severity,
          source: 'seedlang',
          message: issue.message
        });
      }
    }
  }

  return diagnostics;
}
