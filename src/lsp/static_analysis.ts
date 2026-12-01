// 静态诊断：重复声明 / 未使用声明 / 未使用 import
//
// 面向 AI 生成代码：这些问题解释器和 CLC 都不会报错，但会越积越多。
// 判定刻意保守：
//   - 只检查**顶层**声明（局部变量噪音太大）
//   - `export` 包裹的声明视为公开 API，不报未使用
//   - 名字在声明文件或任一直接 import 方里出现过就算已使用
//   - 裸 `import "x"` 不知道注入了哪些名字，不报未使用
//
// 复用重命名的类型引用收集（typeRefNames），所以类型注解也算使用。

import type { DeclarationSite } from './ast_index';
import { typeRefNames } from './symbol_table';
import type { WorkspaceFile, WorkspaceIndex } from './workspace';

export interface StaticIssue {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  severity: number;
  message: string;
  /** 出问题的名字（供 codeAction 精确定位声明） */
  name: string;
  /** 供 codeAction 判断可用的修复方式 */
  code: 'duplicate-declaration' | 'unused-declaration' | 'unused-import';
}

export interface StaticAnalysisContext {
  workspace: WorkspaceIndex;
  file: WorkspaceFile;
  openFiles?: WorkspaceFile[];
}

const UNUSED_KINDS = new Set([
  'FunctionDef',
  'AsyncFunctionDef',
  'CoroutineDef',
  'MacroDef',
  'ProcMacroDef',
  'VarDecl'
]);

const DUPLICATE_KINDS = new Set([
  ...UNUSED_KINDS,
  'ClassDef',
  'InterfaceDef',
  'TypeAlias'
]);

function issueRange(line: number, character: number, length: number): StaticIssue['range'] {
  return {
    start: { line: line - 1, character: character - 1 },
    end: { line: line - 1, character: character - 1 + length }
  };
}

/** 文件里出现过的名字（含类型注解）。声明名本身不是 Identifier 节点，不会被算进来。 */
function collectUsedNames(file: WorkspaceFile): Set<string> {
  const used = new Set<string>();
  for (const entry of file.index.entries) {
    const node = entry.node as unknown as Record<string, any>;
    if (entry.row.kind === 'Identifier' && typeof node.name === 'string') used.add(node.name);
    else if (entry.row.kind === 'MacroCall' && typeof node.name === 'string') used.add(node.name);
    for (const name of typeRefNames(node)) used.add(name);
  }
  return used;
}

function exportedLines(file: WorkspaceFile): Set<number> {
  const lines = new Set<number>();
  for (const entry of file.index.entries) {
    if (!/^Program\/statements\[\d+\]\/declaration$/.test(entry.address)) continue;
    if (entry.row.line !== null) lines.add(entry.row.line);
  }
  return lines;
}

export function analyzeStatic(context: StaticAnalysisContext): StaticIssue[] {
  const file = context.file;
  if (!file.index.program) return [];

  const issues: StaticIssue[] = [];
  const topLevel = file.index.declarations.filter((site: DeclarationSite) => site.topLevel);

  // 1) 重复的顶层声明
  const byName = new Map<string, DeclarationSite[]>();
  for (const site of topLevel) {
    if (site.role !== 'name' || !DUPLICATE_KINDS.has(site.kind)) continue;
    const list = byName.get(site.name);
    if (list) list.push(site);
    else byName.set(site.name, [site]);
  }
  for (const [name, sites] of byName) {
    if (sites.length < 2) continue;
    const sorted = [...sites].sort((left, right) => left.line - right.line);
    for (let i = 1; i < sorted.length; i++) {
      issues.push({
        range: issueRange(sorted[i].line, sorted[i].character, name.length),
        severity: 2,
        message: `重复的顶层声明 ${name}（另一处在第 ${sorted[0].line} 行）`,
        name,
        code: 'duplicate-declaration'
      });
    }
  }

  // 2) 使用集合：本文件 + 同目录 / 已打开文件里的 import 方
  //    只扫同一层目录：全工作区解析会让每次输入都卡住（实测 300 个文件约 18s）
  const used = collectUsedNames(file);
  const importers = new Map<string, WorkspaceFile>();
  if (file.path) {
    for (const candidate of context.workspace.siblingFiles(file.path)) {
      if (candidate.uri === file.uri) continue;
      if (context.workspace.importsModule(candidate, file.path)) importers.set(candidate.uri, candidate);
    }
    for (const open of context.openFiles ?? []) {
      if (!open.path || open.uri === file.uri) continue;
      if (context.workspace.importsModule(open, file.path)) importers.set(open.uri, open);
    }
  }
  for (const importer of importers.values()) {
    for (const name of collectUsedNames(importer)) used.add(name);
  }

  // 3) 未使用的顶层声明
  //    规则：文件被别处 import 时，它的顶层名字就是模块导出（类似 TS 的 exported 豁免），
  //    不报未使用；否则当作脚本，逐个检查。export 包裹的声明始终视为公开 API。
  const exported = exportedLines(file);
  const isModule = importers.size > 0;
  const duplicateNames = new Set<string>();
  for (const [name, sites] of byName) {
    if (sites.length > 1) duplicateNames.add(name);
  }
  if (!isModule) {
    for (const site of topLevel) {
      if (site.role !== 'name' || !UNUSED_KINDS.has(site.kind)) continue;
      if (exported.has(site.line) || duplicateNames.has(site.name)) continue;
      if (used.has(site.name)) continue;
      issues.push({
        range: issueRange(site.line, site.character, site.name.length),
        severity: 2,
        message: `未被引用的顶层声明 ${site.name}`,
        name: site.name,
        code: 'unused-declaration'
      });
    }
  }

  // 4) 未使用的 import 名字（裸 import 不检查）
  for (const site of topLevel) {
    if (site.role !== 'import') continue;
    if (used.has(site.name)) continue;
    issues.push({
      range: issueRange(site.line, site.character, site.name.length),
      severity: 2,
      message: `导入的 ${site.name} 未使用`,
      name: site.name,
      code: 'unused-import'
    });
  }

  return issues;
}
