// LSP 工作区索引
//
// 单文件索引只能回答「本文件的声明在哪」。这里补上跨文件的一跳：
// 读被 `import` 引用的文件、缓存它的索引，把光标下的标识符解析到真正声明它的文件。
//
// 模块解析口径与解释器 / VM 一致（见 interpreter.resolveModulePath）：
//   - 绝对路径直接试
//   - 相对路径优先按**导入方所在目录**解析，其次工作区根目录，最后 cwd
//   - 原路径优先，其次补 `.seed`
//
// `import` 的绑定语义（与 interpreter.executeImport 一致）：
//   `import "x"`          → 注入模块全部导出
//   `import "x" { a b }`  → 只注入列出的名字
//   `import "x" as m`     → 只绑命名空间对象 m（`m.a` 才可见）
//
// 缓存按 mtime 失效；编辑器里已打开、尚未落盘的文件由调用方通过 getOpenFile 覆盖。

import * as fs from 'fs';
import * as path from 'path';
import { analyzeDocument, findDefinition, nodeAt, tokenAt } from './ast_index';
import type { DefinitionLocation, DocumentIndex, DocumentPosition } from './ast_index';
import type { StoredOccurrence } from './symbol_table';

export interface WorkspaceFile {
  uri: string;
  /** 磁盘路径；纯内存文档（untitled:）为 null */
  path: string | null;
  text: string;
  index: DocumentIndex;
}

export interface CrossFileDefinition {
  uri: string;
  location: DefinitionLocation;
}

/**
 * AST DB 侧索引的最小接口（由 `ast_db.ts` 实现）。
 * workspace 只依赖接口，避免和 ast_db 形成运行时循环依赖。
 */
export interface WorkspaceDbLookup {
  /** 顶层声明的精确位置；库里有但缺位置表时返回 null，调用方退回解析。 */
  declarationSite(
    filePath: string,
    name: string
  ): { line: number; character: number; length: number } | null;
  /** 工作区全部 import 边（未解析目标）。 */
  importRecords(): Array<{ path: string; module: string }>;
  /** 文件里的符号命中；null 表示库不可用，调用方退回解析。 */
  symbolRecords(filePath: string, name: string): StoredOccurrence[] | null;
  /** 让库与磁盘对齐；`unindexed` 表示存在无法入库的文件（语法错误等）。 */
  sync(filePaths: string[]): { present: Set<string>; unindexed: string[] };
}

/** importer 的来源：有 AST DB 时可以只有路径，没有解析结果。 */
export interface ImportSource {
  uri: string;
  path: string | null;
  file: WorkspaceFile | null;
}

export function pathToUri(filePath: string): string {
  const normalized = path.resolve(filePath).replace(/\\/g, '/');
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
  return `file://${encodeURI(withLeadingSlash)}`;
}

export function uriToPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  let filePath = decodeURIComponent(uri.slice('file://'.length));
  // Windows：`/g:/Seed/a.seed` → `g:/Seed/a.seed`
  if (/^\/[A-Za-z]:/.test(filePath)) filePath = filePath.slice(1);
  return path.normalize(filePath);
}

function samePath(left: string, right: string): boolean {
  // 调用方可能传 `file://` URI 或带正斜杠的路径，先统一成绝对路径再比较
  const a = path.resolve(uriToPath(left) ?? left);
  const b = path.resolve(uriToPath(right) ?? right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export class WorkspaceIndex {
  private rootPath: string | null = null;
  private cache = new Map<string, { mtimeMs: number; file: WorkspaceFile }>();
  /** importersOf 的短时缓存：诊断会在每次输入时调用，避免每键扫描全目录 */
  private importersCache = new Map<string, { at: number; sources: ImportSource[] }>();
  /** 可选的 AST DB：定义跳转与 importer 发现优先查库，避免解析整个工作区 */
  private dbLookup: WorkspaceDbLookup | null = null;

  setRoot(rootPath: string | null): void {
    this.rootPath = rootPath;
  }

  setDbLookup(lookup: WorkspaceDbLookup | null): void {
    this.dbLookup = lookup;
    this.importersCache.clear();
  }

  getRoot(): string | null {
    return this.rootPath;
  }

  /** 读取并索引一个磁盘文件；mtime 未变时直接复用缓存。 */
  fileForPath(filePath: string): WorkspaceFile | null {
    const cached = this.cache.get(filePath);
    try {
      const stat = fs.statSync(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs) return cached.file;
      const text = fs.readFileSync(filePath, 'utf8');
      const file: WorkspaceFile = {
        uri: pathToUri(filePath),
        path: filePath,
        text,
        index: analyzeDocument(text)
      };
      this.cache.set(filePath, { mtimeMs: stat.mtimeMs, file });
      return file;
    } catch {
      return cached ? cached.file : null;
    }
  }

  /** 与解释器一致的模块解析：导入方目录优先，工作区根目录兜底；原路径优先，其次补 `.seed`。 */
  resolveModule(fromPath: string | null, moduleName: string): string | null {
    const candidates: string[] = [];
    if (path.isAbsolute(moduleName)) {
      candidates.push(moduleName);
    } else {
      if (fromPath) candidates.push(path.resolve(path.dirname(fromPath), moduleName));
      if (this.rootPath) candidates.push(path.resolve(this.rootPath, moduleName));
      candidates.push(path.resolve(moduleName));
    }

    for (const base of candidates) {
      for (const candidate of [base, `${base}.seed`]) {
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // 试下一个候选
        }
      }
    }
    return null;
  }

  /**
   * 工作区里的 `.seed` 文件（跳过 node_modules / dist / .git 等）。
   * 只有重命名需要枚举 import 关系时才走这条路，普通跳转不会扫全目录。
   */
  seedFilePaths(limit = 2000): string[] {
    if (!this.rootPath) return [];
    const out: string[] = [];
    const skip = new Set(['node_modules', 'dist', 'build', 'target', 'out']);
    const walk = (dir: string, depth: number): void => {
      if (out.length >= limit || depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of entries) {
        if (out.length >= limit) return;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (!skip.has(item.name) && !item.name.startsWith('.')) walk(full, depth + 1);
        } else if (item.isFile() && item.name.endsWith('.seed')) {
          out.push(full);
        }
      }
    };
    walk(this.rootPath, 0);
    return out;
  }

  /** 同一目录下的 `.seed` 文件（诊断的跨文件使用检查只扫这一层）。 */
  siblingFiles(filePath: string): WorkspaceFile[] {
    const dir = path.dirname(filePath);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const files: WorkspaceFile[] = [];
    for (const name of names) {
      if (!name.endsWith('.seed')) continue;
      const file = this.fileForPath(path.join(dir, name));
      if (file) files.push(file);
    }
    return files;
  }

  /** 直接 import 了 `targetPath` 的文件（声明文件本身除外）。 */
  importersOf(targetPath: string, extraFiles: WorkspaceFile[] = []): WorkspaceFile[] {
    const files: WorkspaceFile[] = [];
    for (const source of this.importSourcesOf(targetPath, extraFiles)) {
      const file = source.file ?? (source.path ? this.fileForPath(source.path) : null);
      if (file) files.push(file);
    }
    return files;
  }

  /**
   * importer 的来源。有 AST DB 时只返回路径，不解析文件；
   * DB 不可用或存在无法入库的文件时，退回逐文件解析。
   */
  importSourcesOf(targetPath: string, extraFiles: WorkspaceFile[] = []): ImportSource[] {
    const now = Date.now();
    const cached = this.importersCache.get(targetPath);
    if (cached && extraFiles.length === 0 && now - cached.at < 2000) return cached.sources;

    const sources: ImportSource[] = [];
    const seen = new Set<string>();
    const addPath = (filePath: string): void => {
      if (samePath(filePath, targetPath)) return;
      const uri = pathToUri(filePath);
      if (seen.has(uri)) return;
      seen.add(uri);
      sources.push({ uri, path: filePath, file: null });
    };

    const diskPaths = this.seedFilePaths();
    let usedDb = false;
    if (this.dbLookup) {
      const { unindexed } = this.dbLookup.sync(diskPaths);
      // 有文件没法入库（语法错误等）时退回全量扫描，避免漏掉 importer
      if (unindexed.length === 0) {
        usedDb = true;
        for (const record of this.dbLookup.importRecords()) {
          const resolved = this.resolveModule(record.path, record.module);
          if (resolved && samePath(resolved, targetPath)) addPath(record.path);
        }
      }
    }

    if (!usedDb) {
      for (const filePath of diskPaths) {
        const file = this.fileForPath(filePath);
        if (file && this.importsModule(file, targetPath)) addPath(filePath);
      }
    }

    for (const file of extraFiles) {
      if (!file.uri || !this.importsModule(file, targetPath)) continue;
      if (file.path && samePath(file.path, targetPath)) continue;
      const existing = sources.find(source => source.uri === file.uri);
      if (existing) {
        existing.file = file;
        continue;
      }
      if (seen.has(file.uri)) continue;
      seen.add(file.uri);
      sources.push({ uri: file.uri, path: file.path, file });
    }

    if (extraFiles.length === 0) this.importersCache.set(targetPath, { at: now, sources });
    return sources;
  }

  /** 模块名是否指向 targetPath（import 解析口径与运行时一致）。 */
  moduleRefersTo(fromPath: string | null, moduleName: string, targetPath: string): boolean {
    const resolved = this.resolveModule(fromPath, moduleName);
    return Boolean(resolved && samePath(resolved, targetPath));
  }

  /** 磁盘文件的符号命中；没有 AST DB 时返回 null。 */
  symbolRecords(filePath: string, name: string): StoredOccurrence[] | null {
    return this.dbLookup ? this.dbLookup.symbolRecords(filePath, name) : null;
  }

  importsModule(file: WorkspaceFile, targetPath: string): boolean {
    for (const entry of file.index.entries) {
      if (entry.row.kind !== 'Import') continue;
      const node = entry.node as unknown as Record<string, any>;
      if (!node || typeof node.module !== 'string') continue;
      const resolved = this.resolveModule(file.path, node.module);
      if (resolved && samePath(resolved, targetPath)) return true;
    }
    return false;
  }

  /**
   * 位置 → 定义。先查本文件，再按 import 绑定查一跳目标文件。
   * `getOpenFile` 让编辑器里未保存的缓冲区优先于磁盘内容。
   *
   * 注意：`import "x" { a }` 会把 a 记成本文件的声明（import 行）。这种情况
   * 仍继续往目标文件找；找不到时才退回 import 行本身。
   */
  definitionAt(
    file: WorkspaceFile,
    position: DocumentPosition,
    getOpenFile?: (uri: string) => WorkspaceFile | null
  ): CrossFileDefinition | null {
    if (!file.index.program) return null;

    const local = findDefinition(file.index, position);
    const localIsImport = local
      ? nodeAt(file.index, { line: local.line, character: local.character })?.row.kind === 'Import'
      : false;
    if (local && !localIsImport) return { uri: file.uri, location: local };

    const token = tokenAt(file.index.tokens, position);
    if (token && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(token.value)) {
      const remote = this.resolveAcrossImports(file, token.value, position, getOpenFile);
      if (remote) return remote;
    }

    return local ? { uri: file.uri, location: local } : null;
  }

  /** 在本文件的 import 绑定里找 `name` 的顶层声明（单跳，不递归）。 */
  private resolveAcrossImports(
    file: WorkspaceFile,
    name: string,
    position: DocumentPosition,
    getOpenFile?: (uri: string) => WorkspaceFile | null
  ): CrossFileDefinition | null {
    // `m.a` 里的 a：只有当 m 是本文件的 import alias 时才跨文件解析
    let namespaceAlias: string | null = null;
    const entry = nodeAt(file.index, position);
    const node = entry ? (entry.node as unknown as Record<string, any>) : null;
    if (node && node.type === 'Member' && node.object && node.object.type === 'Identifier') {
      namespaceAlias = String(node.object.name);
    }

    for (const importEntry of file.index.entries) {
      if (importEntry.row.kind !== 'Import') continue;
      const importNode = importEntry.node as unknown as Record<string, any>;
      const moduleName = typeof importNode.module === 'string' ? importNode.module : '';
      if (!moduleName) continue;

      const alias = typeof importNode.alias === 'string' ? importNode.alias : null;
      const items: string[] = Array.isArray(importNode.items) ? importNode.items.map(String) : [];

      if (namespaceAlias) {
        if (alias !== namespaceAlias) continue;
      } else {
        if (alias) continue; // `import "x" as m` 不注入裸名
        if (items.length > 0 && !items.includes(name)) continue;
      }

      const resolved = this.resolveModule(file.path, moduleName);
      if (!resolved) continue;

      const targetUri = pathToUri(resolved);
      const open = getOpenFile?.(targetUri) ?? null;
      if (!open) {
        // 磁盘文件优先查 AST DB：只读声明位置，不必解析整个目标文件
        const site = this.dbLookup?.declarationSite(resolved, name);
        if (site) return { uri: targetUri, location: site };
      }
      const target = open ?? this.fileForPath(resolved);
      if (!target || !target.index.program) continue;

      const declaration = target.index.declarations.find(item => item.topLevel && item.name === name);
      if (!declaration) continue;

      return {
        uri: target.uri,
        location: {
          line: declaration.line - 1,
          character: declaration.character - 1,
          length: declaration.name.length
        }
      };
    }

    return null;
  }
}
