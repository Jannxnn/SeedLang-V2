// LSP 的 AST DB 侧索引
//
// `workspace/symbol` 原来要解析工作区里每一个 `.seed` 文件；文件一多，第一次搜索
// 就是秒级。这里改成读已有的 SQLite AST DB（`--ast-db` 生成的 `.seedlang_ast.db`），
// 只对「mtime 晚于入库时间」的文件重新解析，之后跨会话都是热的。
//
// 只在 DB 文件已经存在时才启用：服务器不替用户创建数据库。编辑器里未保存的缓冲区
// 由调用方覆盖，不写入 DB。

import * as fs from 'fs';
import * as path from 'path';
import { AstStore } from '../core/ast_store';
import type { NodeLocation, SymbolOccurrenceRow } from '../core/ast_store';
import type { ProgramNode } from '../core/ast';
import { parse } from '../core/parser';
import { pathToUri } from './workspace';
import type { WorkspaceIndex } from './workspace';
import { indexFromProgram } from './ast_index';
import { collectSymbolOccurrences } from './symbol_table';
import type { OccurrenceRole, StoredOccurrence } from './symbol_table';
import { DECLARATION_KINDS, isTopLevelAddress, symbolKindOf } from './symbols';
import type { LspSymbolInformation } from './symbols';

export class AstDbIndex {
  private constructor(private readonly store: AstStore) {}

  /** 打开一个已存在的 AST DB；文件不存在或 Node 不支持 `node:sqlite` 时返回 null。 */
  static open(dbPath: string): AstDbIndex | null {
    if (!fs.existsSync(dbPath)) return null;
    try {
      return new AstDbIndex(AstStore.open(dbPath));
    } catch {
      return null;
    }
  }

  /**
   * 让 DB 与磁盘对齐：mtime 晚于入库时间（或从未入库）的文件重新解析并存为新版本。
   * `present` 是当前磁盘上仍存在的路径（过滤库里已删除的文件）；
   * `unindexed` 是无法入库的文件（语法错误等），调用方据此决定是否退回全量扫描。
   */
  sync(filePaths: string[]): { present: Set<string>; unindexed: string[] } {
    const present = new Set<string>();
    const unindexed: string[] = [];
    let latest: Map<string, number>;
    try {
      latest = new Map(this.store.listFiles().map(info => [path.resolve(info.path), info.updatedAt]));
    } catch {
      for (const filePath of filePaths) unindexed.push(path.resolve(filePath));
      return { present, unindexed };
    }

    for (const filePath of filePaths) {
      const resolved = path.resolve(filePath);
      present.add(resolved);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        present.delete(resolved);
        continue;
      }
      const updatedAt = latest.get(resolved);
      if (updatedAt !== undefined && updatedAt >= stat.mtimeMs) continue;
      try {
        const text = fs.readFileSync(resolved, 'utf8');
        const program = parse(text);
        const saved = this.store.save(resolved, text, program);
        this.ensureSymbolRecords(saved.fileId, text, program);
      } catch {
        // 半成品/语法错误的文件沿用旧版本；记下来让调用方退回全量扫描
        unindexed.push(resolved);
      }
    }
    return { present, unindexed };
  }

  /** 补齐一个版本的符号表；已有数据时跳过（老库自愈）。 */
  private ensureSymbolRecords(fileId: number, text: string, program: ProgramNode): void {
    if (this.store.countSymbolOccurrences(fileId) > 0) return;
    const index = indexFromProgram(text, program);
    const rows = collectSymbolOccurrences(index).map(
      (item): SymbolOccurrenceRow => ({
        name: item.name,
        line: item.line,
        column: item.column,
        kind: item.kind,
        role: item.role,
        topLevel: item.topLevel,
        write: item.write,
        module: item.module,
        alias: item.alias,
        objectName: item.objectName
      })
    );
    this.store.putSymbolOccurrences(fileId, rows);
  }

  /**
   * 某个文件里名字为 `name` 的符号命中。
   * 返回 null 表示库不可用或文件无法解析，调用方应退回解析该文件。
   */
  symbolRecords(filePath: string, name: string): StoredOccurrence[] | null {
    const resolved = path.resolve(filePath);
    this.sync([resolved]);

    let fileId = this.store.latestFile(resolved);
    if (fileId === null) return null;

    if (this.store.countSymbolOccurrences(fileId) === 0) {
      try {
        const text = fs.readFileSync(resolved, 'utf8');
        const program = parse(text);
        fileId = this.store.save(resolved, text, program).fileId;
        this.ensureSymbolRecords(fileId, text, program);
      } catch {
        return null;
      }
    }
    return this.store.findSymbolOccurrences(fileId, name).map(
      (row): StoredOccurrence => ({ ...row, role: row.role as OccurrenceRole })
    );
  }

  /** 顶层声明的精确位置：库里没有声明表（老版本）时解析一次并回填。 */
  declarationSite(
    filePath: string,
    name: string
  ): { line: number; character: number; length: number } | null {
    const resolved = path.resolve(filePath);
    this.sync([resolved]);

    const toLocation = (site: { line: number; column: number } | null) =>
      site ? { line: site.line - 1, character: site.column - 1, length: name.length } : null;

    let site = this.store.findDeclarationSite(resolved, name);
    if (!site) {
      try {
        const text = fs.readFileSync(resolved, 'utf8');
        const program = parse(text);
        // 同内容会命中已有版本，但 save 会顺手回填声明位置表
        const saved = this.store.save(resolved, text, program);
        this.ensureSymbolRecords(saved.fileId, text, program);
        site = this.store.findDeclarationSite(resolved, name);
      } catch {
        return null;
      }
    }
    return toLocation(site);
  }

  /** 工作区全部 import 边（未解析目标），供 workspace 找直接 importer。 */
  importRecords(): Array<{ path: string; module: string }> {
    try {
      return this.store
        .findModuleImports()
        .map(record => ({ path: path.resolve(record.path), module: record.module }));
    } catch {
      return [];
    }
  }

  /** 工作区符号：只查磁盘上的顶层声明；未保存的缓冲区由调用方覆盖。 */
  symbols(workspace: WorkspaceIndex, query: string, limit = 200): LspSymbolInformation[] {
    const { present } = this.sync(workspace.seedFilePaths());
    const symbols: LspSymbolInformation[] = [];

    let declarations: NodeLocation[];
    try {
      declarations = this.store.findDeclarations(DECLARATION_KINDS, { match: query, limit });
    } catch {
      return [];
    }

    for (const location of declarations) {
      if (!location.name || !isTopLevelAddress(location.address)) continue;
      if (!present.has(path.resolve(location.path))) continue;
      const kind = symbolKindOf(location.kind);
      if (kind === null) continue;

      const startLine = (location.line ?? 1) - 1;
      const endLine = (location.endLine ?? location.line ?? 1) - 1;
      const endCharacter = location.endColumn !== null ? Math.max(0, location.endColumn - 1) : 0;
      symbols.push({
        name: location.name,
        kind,
        location: {
          uri: pathToUri(location.path),
          range: {
            start: { line: startLine, character: 0 },
            end: { line: endLine, character: endCharacter }
          }
        }
      });
      if (symbols.length >= limit) break;
    }

    return symbols;
  }

  close(): void {
    try {
      this.store.close();
    } catch {
      // 已关闭
    }
  }
}
