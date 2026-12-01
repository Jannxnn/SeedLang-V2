// SeedLang AST ↔ SQLite 行模型
//
// 设计要点：
// 1. 每个 AST 节点一行，父子关系用 parent_id 显式存储，节点因此「可寻址」。
// 2. 非节点字段（标量、空数组、纯标量数组）序列化进 payload；嵌套的普通对象/数组
//    会被展平成 `a.b` / `a[0].c` 这类路径，保证任意深度的节点都能单独成行。
// 3. 每个节点带 subtree_hash（子树结构哈希），为后续增量复用与三方合并留出接口。
// 4. stable_id 跨版本稳定：新版本优先按子树哈希认领旧身份，其次按
//    (父身份, slot, ord, kind) 位置认领；改过的节点因此保留地址。
//
// 存储位置只是原型验证：运行时仍走内存 AST，SQLite 作为可查询的持久层。

import { createHash } from 'crypto';
import { ASTNode, ProgramNode, StatementNode } from './ast';
import { Lexer } from './lexer';
import { hashOwnContent, hashSubtree } from './ast_hash';
import { patchVersion, replacementNodeFromSource, subtreeRows, validateReplacement } from './ast_patch';
import { printIndent, printProgram, printStatement } from './ast_printer';
import type { PatchVersionRow } from './ast_patch';

export interface AstRow {
  id: number;
  parentId: number | null;
  /** 父节点里的挂载路径，如 `statements[2]`、`namedArgs.value` */
  slot: string;
  /** 同一父节点、同一路径族内的顺序（数组下标；非数组为 0） */
  ord: number;
  kind: string;
  line: number | null;
  column: number | null;
  /** 语句结束行（1 基）；表达式节点为 null */
  endLine: number | null;
  /** 语句结束列（1 基，取末 token 末尾） */
  endColumn: number | null;
  /** 只看自身内容（类型 + payload），不含子节点，也不含行号 */
  ownHash: string;
  /** 整棵子树的结构哈希 */
  hash: string;
  payload: string;
}

export interface SaveOptions {
  /** 认领稳定身份的基准版本；不传则用同路径最近一次写入的版本 */
  baseFileId?: number | null;
  /**
   * 自动相似度改名检测（默认开启）。
   * 仅在没有显式 baseFileId、且同路径/同内容都未命中时生效。
   */
  autoRename?: boolean;
}

/** 自动识别出的「改名/移动来源」。 */
export interface RenameCandidate {
  fileId: number;
  path: string;
  /** 0..1，越大越像；候选必须唯一最优才会被采用 */
  score: number;
}

export interface PatchResult {
  /** 补丁后的源码（由 ast_printer 生成） */
  source: string;
  program: ProgramNode;
  /** 补丁产生的新版本 id */
  fileId: number;
  replacedStableId: number;
  replacedKind: string;
  removedStableIds: number[];
  addedStableIds: number[];
  ancestorStableIds: number[];
}

export interface SaveResult {
  fileId: number;
  rootId: number;
  nodeCount: number;
  contentHash: string;
  /** 同一路径 + 同一内容哈希已存在时为 true，不会重复写入节点 */
  reused: boolean;
  /** 从上一版本继承到身份的节点数 */
  stableReused: number;
  /** 本次新分配身份的节点数 */
  stableCreated: number;
  /** 自动相似度识别到的改名来源；未识别时为 null */
  autoRenamedFrom?: RenameCandidate | null;
}

export interface AstDiff {
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
  addedIds: number[];
  removedIds: number[];
  changedIds: number[];
}

export type MergeConflictKind = 'add/add' | 'modify/modify' | 'delete/modify';

export interface StoredFileInfo {
  fileId: number;
  path: string;
  contentHash: string;
  updatedAt: number;
  nodes: number;
  /** 是否为该路径的最新版本 */
  latest: boolean;
}

export interface NodeLocation {
  fileId: number;
  path: string;
  nodeId: number;
  stableId: number;
  kind: string;
  line: number | null;
  endLine: number | null;
  endColumn: number | null;
  /** 声明名（取 payload 的 `name` 或 `variable`）；无名字的节点为 null */
  name: string | null;
  /** 与 LSP 同一口径的可读地址，如 `Program/statements[3]/body[0]` */
  address: string;
}

/** 顶层声明位置：名字 token 的 1 基行列，供 LSP 精确跳转。 */
export interface DeclarationSiteInfo {
  path: string;
  name: string;
  kind: string;
  line: number;
  column: number;
}

/** 一条 import 边：哪个文件、导入了哪个模块名（不解析目标）。 */
export interface ModuleImportRecord {
  fileId: number;
  path: string;
  module: string;
  line: number | null;
}

/** 落库的符号命中（1 基行列），供 LSP 直接过滤引用。 */
export interface SymbolOccurrenceRow {
  name: string;
  line: number;
  column: number;
  kind: string;
  role: string;
  topLevel: boolean;
  write: boolean;
  module: string | null;
  alias: string | null;
  objectName: string | null;
}

export interface MergeConflict {
  stableId: number;
  kind: MergeConflictKind;
  message: string;
}

export interface MergeStats {
  keptOurs: number;
  keptTheirs: number;
  agreed: number;
  dropped: number;
}

export interface MergeResult {
  program: ProgramNode;
  /** 合并结果源码；有冲突时该语句块会带 // <<<<<<< / ======= / >>>>>>> 标记 */
  markedSource: string;
  conflicts: MergeConflict[];
  stats: MergeStats;
}

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS source_file (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  root_id INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE (path, content_hash)
);
CREATE TABLE IF NOT EXISTS ast_node (
  id INTEGER PRIMARY KEY,
  stable_id INTEGER,
  file_id INTEGER NOT NULL,
  parent_id INTEGER,
  slot TEXT NOT NULL,
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER,
  column_no INTEGER,
  end_line INTEGER,
  end_column INTEGER,
  own_hash TEXT,
  subtree_hash TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ast_node_file ON ast_node(file_id);
CREATE INDEX IF NOT EXISTS idx_ast_node_parent ON ast_node(parent_id);
CREATE INDEX IF NOT EXISTS idx_ast_node_kind ON ast_node(file_id, kind);
CREATE INDEX IF NOT EXISTS idx_ast_node_hash ON ast_node(subtree_hash);
CREATE TABLE IF NOT EXISTS clc_cache (
  cache_key TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  c_source TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS js_cache (
  cache_key TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  js_source TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS js_stmt_cache (
  cache_key TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  code TEXT NOT NULL,
  helpers TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS declaration_site (
  file_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL,
  column_no INTEGER NOT NULL,
  top_level INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (file_id, name, line, column_no)
);
CREATE INDEX IF NOT EXISTS idx_declaration_site_name ON declaration_site(name);
CREATE TABLE IF NOT EXISTS symbol_occurrence (
  file_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  line INTEGER NOT NULL,
  column_no INTEGER NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL,
  top_level INTEGER NOT NULL DEFAULT 0,
  is_write INTEGER NOT NULL DEFAULT 0,
  module TEXT,
  alias TEXT,
  object_name TEXT,
  PRIMARY KEY (file_id, name, line, column_no, role)
);
CREATE INDEX IF NOT EXISTS idx_symbol_occurrence_name ON symbol_occurrence(name, file_id);
`;

export function isAstNode(value: unknown): value is ASTNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

// JSON 无法表达 undefined，而解析器会产出 `value: undefined` 这类显式键。
// 用一个单键对象作哨兵，保证 `'key' in node` 的语义在往返后不变。
const UNDEFINED_MARK = { __seedlang_undefined__: true };

function isUndefinedMark(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    (value as Record<string, unknown>)['__seedlang_undefined__'] === true
  );
}

function reviveUndefined(value: unknown): unknown {
  if (isUndefinedMark(value)) return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = reviveUndefined(value[i]);
    return value;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) record[key] = reviveUndefined(record[key]);
    return record;
  }
  return value;
}

function encodePayload(payload: Record<string, unknown>): string {
  return JSON.stringify(payload, (_key, value) => (value === undefined ? UNDEFINED_MARK : value));
}

function decodePayload(text: string): Record<string, unknown> {
  return reviveUndefined(JSON.parse(text)) as Record<string, unknown>;
}

/** payload 里是否有任意字符串值精确等于 name（用于跨文件按名字查询）。 */
function payloadHasString(text: string, name: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const visit = (value: unknown): boolean => {
    if (typeof value === 'string') return value === name;
    if (Array.isArray(value)) return value.some(visit);
    if (value !== null && typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).some(visit);
    }
    return false;
  };
  return visit(parsed);
}

/** 把非节点数据展平进 payload：节点跳过，纯标量结构整体保留，混合结构按路径拆分。 */
function flattenScalars(value: unknown, path: string, out: Record<string, unknown>): void {
  if (isAstNode(value)) return;

  if (Array.isArray(value)) {
    const pureScalar = value.every(item => item === null || typeof item !== 'object');
    if (value.length === 0 || pureScalar) {
      out[path] = value;
      return;
    }
    value.forEach((item, index) => flattenScalars(item, `${path}[${index}]`, out));
    return;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      flattenScalars(item, `${path}.${key}`, out);
    }
    return;
  }

  out[path] = value;
}

/** 收集某个字段下所有节点，路径精确到数组下标 / 对象成员。 */
function collectChildren(
  value: unknown,
  path: string,
  ord: number,
  out: Array<{ path: string; node: ASTNode; ord: number }>
): void {
  if (isAstNode(value)) {
    out.push({ path, node: value, ord });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectChildren(item, `${path}[${index}]`, index, out));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      collectChildren(item, path ? `${path}.${key}` : key, 0, out);
    }
  }
}

/**
 * 把 AST 拆成扁平行。id 为文件内局部序号（1 开始），写库时整体平移。
 *
 * `onNode` 先序回调（父节点先于子节点），供 LSP 这类需要「行 → 节点」映射的
 * 调用方复用同一套遍历与哈希，避免再写一遍 flatten 规则。
 */
export function astToRows(
  program: ProgramNode,
  onNode?: (node: ASTNode, row: AstRow) => void
): AstRow[] {
  const rows: AstRow[] = [];
  let seq = 0;

  const walk = (node: ASTNode, parentId: number | null, slot: string, ord: number): AstRow => {
    const id = ++seq;
    const payload: Record<string, unknown> = {};
    const children: Array<{ path: string; node: ASTNode; ord: number }> = [];

    for (const [key, value] of Object.entries(node as unknown as Record<string, unknown>)) {
      // line / column / endLine / endColumn 有独立列，不能再进 payload——否则位置会污染内容哈希
      if (key === 'type' || key === 'line' || key === 'column' || key === 'endLine' || key === 'endColumn') continue;
      // ObjectLiteral.properties 是 entries 的派生 Map，JSON 无法表达，
      // 落库时跳过，读回时由 entries 重建（见 rowsToAst）
      if (node.type === 'ObjectLiteral' && key === 'properties') continue;
      collectChildren(value, key, 0, children);
      flattenScalars(value, key, payload);
    }

    const maybeColumn = (node as ASTNode & { column?: number }).column;
    const ownHash = hashOwnContent(node.type, payload);
    const row: AstRow = {
      id,
      parentId,
      slot,
      ord,
      kind: node.type,
      line: typeof node.line === 'number' ? node.line : null,
      column: typeof maybeColumn === 'number' ? maybeColumn : null,
      endLine: typeof node.endLine === 'number' ? node.endLine : null,
      endColumn: typeof node.endColumn === 'number' ? node.endColumn : null,
      ownHash,
      hash: '',
      payload: encodePayload(payload)
    };
    rows.push(row);
    if (onNode) onNode(node, row);

    const childHashes: string[] = [];
    for (const child of children) {
      childHashes.push(walk(child.node, id, child.path, child.ord).hash);
    }
    row.hash = hashSubtree(ownHash, childHashes);
    return row;
  };

  walk(program, null, '', 0);
  return rows;
}

function pathTokens(path: string): string[] {
  return path.match(/[^.[\]]+/g) ?? [];
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const tokens = pathTokens(path);
  if (tokens.length === 0) return;

  let current: any = target;
  for (let i = 0; i < tokens.length - 1; i++) {
    const key = tokens[i];
    const nextIsIndex = /^\d+$/.test(tokens[i + 1]);
    if (current[key] === undefined || current[key] === null || typeof current[key] !== 'object') {
      current[key] = nextIsIndex ? [] : {};
    }
    current = current[key];
  }

  const last = tokens[tokens.length - 1];
  current[/^\d+$/.test(last) ? Number(last) : last] = value;
}

/** 把行还原成 AST。按 parent_id 重建树，slot 决定挂载路径。 */
export function rowsToAst(
  rows: AstRow[],
  onNode?: (node: ASTNode, row: AstRow) => void
): ProgramNode {
  if (rows.length === 0) throw new Error('ast_node 为空，无法还原 AST');

  let root: AstRow | null = null;
  const childrenOf = new Map<number, AstRow[]>();

  for (const row of rows) {
    if (row.parentId === null) {
      if (root) throw new Error('存在多个根节点（parent_id 为 NULL 的行）');
      root = row;
      continue;
    }
    const list = childrenOf.get(row.parentId);
    if (list) list.push(row);
    else childrenOf.set(row.parentId, [row]);
  }

  if (!root) throw new Error('找不到根节点（parent_id 为 NULL 的行）');
  const rootRow: AstRow = root;

  const build = (row: AstRow): ASTNode => {
    const node: Record<string, unknown> = { type: row.kind };
    if (row.line !== null) node.line = row.line;
    if (row.column !== null) node.column = row.column;
    if (row.endLine !== null) node.endLine = row.endLine;
    if (row.endColumn !== null) node.endColumn = row.endColumn;

    for (const [path, value] of Object.entries(decodePayload(row.payload))) {
      setPath(node, path, value);
    }

    const kids = (childrenOf.get(row.id) ?? []).slice().sort((a, b) => a.ord - b.ord || a.id - b.id);
    for (const kid of kids) setPath(node, kid.slot, build(kid));

    // ObjectLiteral.properties 不入库，按 entries 顺序重建等价 Map
    if (row.kind === 'ObjectLiteral' && node.properties === undefined && Array.isArray(node.entries)) {
      const properties = new Map<string, ASTNode>();
      for (const entry of node.entries as Array<Record<string, unknown>>) {
        if (entry && entry['kind'] === 'property') {
          properties.set(String(entry['key']), entry['value'] as ASTNode);
        }
      }
      node.properties = properties;
    }

    onNode?.(node as unknown as ASTNode, row);
    return node as unknown as ASTNode;
  };

  return build(rootRow) as ProgramNode;
}

interface PrevNode {
  stableId: number;
  parentStableId: number | null;
  slot: string;
  ord: number;
  kind: string;
  hash: string;
}

/**
 * 为新版本的每个节点认领稳定身份。
 *
 * 优先级：
 *   1. 子树哈希完全相同，且父身份 / slot / ord 一致（原封不动）
 *   2. 子树哈希相同，父身份与 slot 一致（同位置内重排）
 *   3. 子树哈希相同（移动到了别处）
 *   4. (父身份, slot, ord, kind) 一致（原地修改，内容变了但身份保留）
 *   5. 都没有 → 分配新身份
 *
 * 一个旧身份只能被一个节点认领，避免两个相同子树抢到同一地址。
 */
function assignStableIds(
  rows: AstRow[],
  previous: PrevNode[],
  nextIdStart: number
): { map: Map<number, number>; reused: number; created: number } {
  const byHash = new Map<string, PrevNode[]>();
  const byPosition = new Map<string, PrevNode[]>();

  for (const node of previous) {
    const hashList = byHash.get(node.hash);
    if (hashList) hashList.push(node);
    else byHash.set(node.hash, [node]);

    const positionKey = `${node.parentStableId ?? -1}|${node.slot}|${node.ord}|${node.kind}`;
    const positionList = byPosition.get(positionKey);
    if (positionList) positionList.push(node);
    else byPosition.set(positionKey, [node]);
  }

  const used = new Set<number>();
  const map = new Map<number, number>();
  let nextId = nextIdStart;
  let reused = 0;
  let created = 0;

  // 阶段一：只按子树哈希认领。必须先全局跑完，否则「插入的新节点」会凭位置
  // 抢走「被挤到后面的旧节点」的身份。行序为前序，父身份总是先于子节点确定。
  for (const row of rows) {
    const parentStableId = row.parentId === null ? null : map.get(row.parentId) ?? null;
    const candidates = (byHash.get(row.hash) ?? []).filter(node => !used.has(node.stableId));
    const picked: PrevNode | undefined =
      candidates.find(
        node =>
          node.parentStableId === parentStableId && node.slot === row.slot && node.ord === row.ord
      ) ??
      candidates.find(node => node.parentStableId === parentStableId && node.slot === row.slot) ??
      candidates.find(node => node.slot === row.slot) ??
      candidates[0];
    if (!picked) continue;
    used.add(picked.stableId);
    map.set(row.id, picked.stableId);
    reused++;
  }

  // 阶段二：剩下的是哈希对不上的节点（原地修改 / 真正新增），
  // 只有同父同位置同类型时才认领旧身份，否则分配新身份。
  for (const row of rows) {
    if (map.has(row.id)) continue;
    const parentStableId = row.parentId === null ? null : map.get(row.parentId) ?? null;
    const positionKey = `${parentStableId ?? -1}|${row.slot}|${row.ord}|${row.kind}`;
    const picked = (byPosition.get(positionKey) ?? []).find(node => !used.has(node.stableId));

    if (picked) {
      used.add(picked.stableId);
      map.set(row.id, picked.stableId);
      reused++;
    } else {
      map.set(row.id, nextId++);
      created++;
    }
  }

  return { map, reused, created };
}

interface VersionNode {
  stableId: number;
  parentStableId: number | null;
  slot: string;
  ord: number;
  kind: string;
  line: number | null;
  column: number | null;
  endLine: number | null;
  endColumn: number | null;
  ownHash: string;
  hash: string;
  payload: string;
}

/** slot 是否落在语句位置（冲突标记只能加在语句上） */
const STATEMENT_SLOT_RE =
  /^(statements|body|thenBranch|elseBranch|finallyBlock|defaultCase|directives|declaration|init|update|catchClause\.body|cases\[\d+\]\.body)(\[|$)/;

function isStatementSlot(slot: string): boolean {
  return STATEMENT_SLOT_RE.test(slot);
}

/** 有名字、可被跨文件引用的顶层声明类型。 */
const DECLARATION_NAME_KINDS = new Set([
  'FunctionDef',
  'AsyncFunctionDef',
  'CoroutineDef',
  'MacroDef',
  'ProcMacroDef',
  'ClassDef',
  'InterfaceDef',
  'TypeAlias',
  'VarDecl'
]);

interface RawDeclarationSite {
  name: string;
  kind: string;
  line: number | null;
}

/** 顶层声明（`export` 透明包装）：名字 + 起始行，列由源码 token 补齐。 */
function topLevelDeclarationSites(program: ProgramNode): RawDeclarationSite[] {
  const sites: RawDeclarationSite[] = [];
  for (const raw of program.statements as unknown as Array<Record<string, any>>) {
    let stmt: Record<string, any> | null = raw;
    if (stmt && stmt.type === 'Export' && stmt.declaration) {
      stmt = stmt.declaration as Record<string, any>;
    }
    if (!stmt || !DECLARATION_NAME_KINDS.has(String(stmt.type))) continue;
    const name =
      typeof stmt.name === 'string'
        ? stmt.name
        : typeof stmt.variable === 'string'
          ? stmt.variable
          : null;
    if (!name) continue;
    sites.push({
      name,
      kind: String(stmt.type),
      line: typeof stmt.line === 'number' ? stmt.line : null
    });
  }
  return sites;
}

/** 两个字符串集合的 Jaccard 相似度（0..1）；任一为空视为无证据。 */
function jaccardSets(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const small = a.size <= b.size ? a : b;
  const large = a.size <= b.size ? b : a;
  for (const value of small) if (large.has(value)) inter++;
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/** 从 payload 里取声明名（`name` / `variable`）；没有或损坏返回 null。 */
function payloadName(text: string): string | null {
  if (!text.includes('"name"') && !text.includes('"variable"')) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const name = parsed['name'];
    if (typeof name === 'string') return name;
    const variable = parsed['variable'];
    if (typeof variable === 'string') return variable;
  } catch {
    /* 损坏 payload 不计入证据 */
  }
  return null;
}

/** 自动改名检测用的文件指纹（按 fileId 缓存；版本是追加写入，fileId 内容不可变）。 */
interface RenameFingerprint {
  nodes: number;
  /** 顶层语句的子树哈希（未改动的顶层节点会原样命中） */
  topHashes: Set<string>;
  /** 声明名（fn / class / let 等） */
  names: Set<string>;
}

export class AstStore {
  private readonly db: SqliteDb;
  private readonly renameFingerprints = new Map<number, RenameFingerprint>();

  private constructor(db: SqliteDb) {
    this.db = db;
  }

  static open(dbPath: string): AstStore {
    let sqlite: { DatabaseSync: new (path: string) => SqliteDb };
    try {
      // node:sqlite 是 Node 22.5+ 内置模块；本项目 @types/node 仍为 20，故走 require。
      sqlite = require('node:sqlite');
    } catch {
      throw new Error('当前 Node 不支持 node:sqlite（需要 Node >= 22.5）');
    }
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(SCHEMA);
    AstStore.migrate(db);
    return new AstStore(db);
  }

  /** 老库补列：stable_id 是后加的，缺失时按行 id 回填。 */
  private static migrate(db: SqliteDb): void {
    const columns = db.prepare('PRAGMA table_info(ast_node)').all();
    const hasColumn = (name: string): boolean => columns.some(column => column['name'] === name);
    if (!hasColumn('stable_id')) {
      db.exec('ALTER TABLE ast_node ADD COLUMN stable_id INTEGER;');
    }
    if (!hasColumn('own_hash')) {
      db.exec('ALTER TABLE ast_node ADD COLUMN own_hash TEXT;');
    }
    // 语句结束位置是后加的；老库补空列即可（缺失时按 null 处理）
    if (!hasColumn('end_line')) {
      db.exec('ALTER TABLE ast_node ADD COLUMN end_line INTEGER;');
    }
    if (!hasColumn('end_column')) {
      db.exec('ALTER TABLE ast_node ADD COLUMN end_column INTEGER;');
    }
    db.exec('UPDATE ast_node SET stable_id = id WHERE stable_id IS NULL;');
    // 老行没有自身哈希，用子树哈希兜底（只影响旧版本参与合并的精度）
    db.exec('UPDATE ast_node SET own_hash = subtree_hash WHERE own_hash IS NULL;');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ast_node_stable ON ast_node(file_id, stable_id);');
  }

  /** 已入库版本的文件指纹（按 fileId 缓存；版本追加写入，fileId 的内容不可变）。 */
  private fileFingerprint(fileId: number): RenameFingerprint {
    const cached = this.renameFingerprints.get(fileId);
    if (cached) return cached;
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS c FROM ast_node WHERE file_id = ?')
      .get(fileId);
    const rootRow = this.db.prepare('SELECT root_id FROM source_file WHERE id = ?').get(fileId);
    const rootId = rootRow ? Number(rootRow['root_id']) : -1;
    const topHashes = new Set<string>();
    const topRows = this.db
      .prepare('SELECT subtree_hash FROM ast_node WHERE file_id = ? AND parent_id = ?')
      .all(fileId, rootId);
    for (const record of topRows) topHashes.add(String(record['subtree_hash']));
    const names = new Set<string>();
    const payloadRows = this.db.prepare('SELECT payload FROM ast_node WHERE file_id = ?').all(fileId);
    for (const record of payloadRows) {
      const name = payloadName(String(record['payload']));
      if (name) names.add(name);
    }
    const fingerprint: RenameFingerprint = {
      nodes: Number(countRow?.['c'] ?? 0),
      topHashes,
      names
    };
    this.renameFingerprints.set(fileId, fingerprint);
    return fingerprint;
  }

  /** 待写入文件的指纹（不落库）。 */
  private rowsFingerprint(rows: AstRow[]): RenameFingerprint {
    const topHashes = new Set<string>();
    const names = new Set<string>();
    const rootId = rows.length > 0 ? rows[0].id : -1;
    for (const row of rows) {
      if (row.parentId === rootId) topHashes.add(row.hash);
      const name = payloadName(row.payload);
      if (name) names.add(name);
    }
    return { nodes: rows.length, topHashes, names };
  }

  /**
   * 自动相似度改名检测：新路径没有历史、内容也不与任何文件完全相同时，
   * 找出结构上高度相似且**唯一**的旧文件，拿它做稳定身份基准。
   *
   * 指标：0.6 × 顶层子树哈希 Jaccard + 0.3 × 声明名 Jaccard + 0.1 × 大小比。
   * 反例保护（宁可漏判，不可误并）：
   *   - 节点数 < 8 或大小比 < 0.5 的候选不参与
   *   - score ≥ 0.55 且（哈希 Jaccard ≥ 0.4 或名字 Jaccard ≥ 0.8）
   *   - 最佳与次优差距 ≥ 0.1（次优 < 0.5 时不受此限）
   */
  findRenameCandidate(rows: AstRow[], sourcePath: string): RenameCandidate | null {
    if (rows.length < 8) return null;
    const target = this.rowsFingerprint(rows);
    const candidates = this.listFiles()
      .filter(info => info.path !== sourcePath)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 200);
    let best: RenameCandidate | null = null;
    let second = 0;
    for (const info of candidates) {
      if (info.nodes < 8) continue;
      const sizeRatio = Math.min(target.nodes, info.nodes) / Math.max(target.nodes, info.nodes);
      if (sizeRatio < 0.5) continue;
      const fp = this.fileFingerprint(info.fileId);
      const hashScore = jaccardSets(target.topHashes, fp.topHashes);
      const nameScore = jaccardSets(target.names, fp.names);
      if (hashScore < 0.4 && nameScore < 0.8) continue;
      const score = 0.6 * hashScore + 0.3 * nameScore + 0.1 * sizeRatio;
      if (score < 0.55) continue;
      if (!best || score > best.score) {
        if (best) second = Math.max(second, best.score);
        best = { fileId: info.fileId, path: info.path, score };
      } else if (score > second) {
        second = score;
      }
    }
    if (!best) return null;
    if (second >= 0.5 && best.score - second < 0.1) return null; // 歧义：宁可不动
    return best;
  }

  /** 写入一个文件的 AST。内容哈希命中时直接复用已有版本。 */
  save(sourcePath: string, source: string, program: ProgramNode, options?: SaveOptions): SaveResult {
    const contentHash = createHash('sha256').update(source).digest('hex');

    // 同一路径 + 同一内容只存一份版本。注意：这份版本的身份是基于它当时的
    // 基准版本算出来的，重复合并时若换了 base，复用到的身份可能有偏差。
    const existing = this.db
      .prepare('SELECT id, root_id FROM source_file WHERE path = ? AND content_hash = ?')
      .get(sourcePath, contentHash);
    if (existing) {
      const fileId = Number(existing['id']);
      const nodeCount = this.nodeCount(fileId);
      // 老库补声明位置：表是后加的，命中旧版本时顺手回填
      this.ensureDeclarationSites(fileId, program, source);
      return {
        fileId,
        rootId: Number(existing['root_id']),
        nodeCount,
        contentHash,
        reused: true,
        stableReused: nodeCount,
        stableCreated: 0
      };
    }

    const rows = astToRows(program);

    // 基准版本：显式指定（三方合并的两侧）优先，其次同路径最近一次写入，
    // 最后退到「内容完全相同的其他路径」——用于文件改名/复制后的身份延续。
    const baseFileId = options && options.baseFileId != null ? Number(options.baseFileId) : null;
    let previousVersion = baseFileId
      ? this.db.prepare('SELECT id FROM source_file WHERE id = ?').get(baseFileId)
      : this.db
          .prepare('SELECT id FROM source_file WHERE path = ? ORDER BY updated_at DESC, id DESC LIMIT 1')
          .get(sourcePath);

    if (!previousVersion && !baseFileId) {
      previousVersion = this.db
        .prepare(
          'SELECT id FROM source_file WHERE content_hash = ? ORDER BY updated_at DESC, id DESC LIMIT 1'
        )
        .get(contentHash);
    }

    // 自动相似度改名：路径是新的、内容也不完全等于任何已存版本，但结构与某个
    // 旧文件高度相似（且唯一）时，用它做身份基准。
    let autoRenamedFrom: RenameCandidate | null = null;
    if (!previousVersion && !baseFileId && (!options || options.autoRename !== false)) {
      const candidate = this.findRenameCandidate(rows, sourcePath);
      if (candidate) {
        previousVersion = { id: candidate.fileId };
        autoRenamedFrom = candidate;
      }
    }
    const previousRows: PrevNode[] = previousVersion
      ? this.db
          .prepare(
            `SELECT n.stable_id, n.slot, n.ord, n.kind, n.subtree_hash, p.stable_id AS parent_stable_id
             FROM ast_node n LEFT JOIN ast_node p ON p.id = n.parent_id
             WHERE n.file_id = ?`
          )
          .all(Number(previousVersion['id']))
          .map(record => ({
            stableId: Number(record['stable_id']),
            parentStableId:
              record['parent_stable_id'] === null ? null : Number(record['parent_stable_id']),
            slot: String(record['slot']),
            ord: Number(record['ord']),
            kind: String(record['kind']),
            hash: String(record['subtree_hash'])
          }))
      : [];

    const maxStableRow = this.db
      .prepare('SELECT IFNULL(MAX(stable_id), 0) AS max_stable FROM ast_node')
      .get();
    const stableIds = assignStableIds(rows, previousRows, Number(maxStableRow?.['max_stable'] ?? 0) + 1);

    const inserted = this.insertVersion(sourcePath, contentHash, rows, stableIds.map);
    this.ensureDeclarationSites(inserted.fileId, program, source);
    return {
      fileId: inserted.fileId,
      rootId: inserted.rootId,
      nodeCount: rows.length,
      contentHash,
      reused: false,
      stableReused: stableIds.reused,
      stableCreated: stableIds.created,
      autoRenamedFrom
    };
  }

  /** 插入一个版本的全部行；稳定身份由调用方决定。 */
  private insertVersion(
    sourcePath: string,
    contentHash: string,
    rows: AstRow[],
    stableIds: Map<number, number>
  ): { fileId: number; rootId: number } {
    const maxIdRow = this.db.prepare('SELECT IFNULL(MAX(id), 0) AS max_id FROM ast_node').get();
    const baseId = Number(maxIdRow?.['max_id'] ?? 0);
    const idMap = new Map<number, number>();
    for (const row of rows) idMap.set(row.id, baseId + row.id);

    this.db.exec('BEGIN');
    try {
      const inserted = this.db
        .prepare('INSERT INTO source_file (path, content_hash, root_id, updated_at) VALUES (?, ?, NULL, ?)')
        .run(sourcePath, contentHash, Date.now());
      const fileId = Number(inserted.lastInsertRowid);

      const insertNode = this.db.prepare(
        'INSERT INTO ast_node (id, stable_id, file_id, parent_id, slot, ord, kind, line, column_no, end_line, end_column, own_hash, subtree_hash, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      for (const row of rows) {
        insertNode.run(
          idMap.get(row.id)!,
          stableIds.get(row.id)!,
          fileId,
          row.parentId === null ? null : idMap.get(row.parentId)!,
          row.slot,
          row.ord,
          row.kind,
          row.line,
          row.column,
          row.endLine,
          row.endColumn,
          row.ownHash,
          row.hash,
          row.payload
        );
      }

      const rootId = idMap.get(rows[0].id)!;
      this.db.prepare('UPDATE source_file SET root_id = ? WHERE id = ?').run(rootId, fileId);
      this.db.exec('COMMIT');
      return { fileId, rootId };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  load(fileId: number): ProgramNode {
    const raw = this.db
      .prepare(
        'SELECT id, parent_id, slot, ord, kind, line, column_no, end_line, end_column, own_hash, subtree_hash, payload FROM ast_node WHERE file_id = ? ORDER BY id'
      )
      .all(fileId);

    const rows: AstRow[] = raw.map(record => ({
      id: Number(record['id']),
      parentId: record['parent_id'] === null ? null : Number(record['parent_id']),
      slot: String(record['slot']),
      ord: Number(record['ord']),
      kind: String(record['kind']),
      line: record['line'] === null ? null : Number(record['line']),
      column: record['column_no'] === null ? null : Number(record['column_no']),
      endLine: record['end_line'] === null || record['end_line'] === undefined ? null : Number(record['end_line']),
      endColumn:
        record['end_column'] === null || record['end_column'] === undefined ? null : Number(record['end_column']),
      ownHash: String(record['own_hash'] ?? ''),
      hash: String(record['subtree_hash']),
      payload: String(record['payload'])
    }));

    return rowsToAst(rows);
  }

  latestFile(sourcePath: string): number | null {
    const record = this.db
      .prepare('SELECT id FROM source_file WHERE path = ? ORDER BY updated_at DESC, id DESC LIMIT 1')
      .get(sourcePath);
    return record ? Number(record['id']) : null;
  }

  /** 某路径最新版本里的顶层声明位置：名字 token 的 1 基行 + 列。 */
  findDeclarationSite(filePath: string, name: string): DeclarationSiteInfo | null {
    const record = this.db
      .prepare(
        `SELECT s.name, s.kind, s.line, s.column_no, f.path
         FROM declaration_site s JOIN source_file f ON f.id = s.file_id
         WHERE f.id = (SELECT id FROM source_file WHERE path = ? ORDER BY updated_at DESC, id DESC LIMIT 1)
           AND s.name = ?
         ORDER BY s.line LIMIT 1`
      )
      .get(filePath, name);
    if (!record) return null;
    return {
      path: String(record['path']),
      name: String(record['name']),
      kind: String(record['kind']),
      line: Number(record['line']),
      column: Number(record['column_no'])
    };
  }

  /**
   * 工作区里的 import 边（默认只看每个路径的最新版本）。
   * LSP 用它找「谁 import 了我」，不必解析全部源文件。
   */
  findModuleImports(options: { allVersions?: boolean } = {}): ModuleImportRecord[] {
    const fileIds = options.allVersions ? null : this.listFiles().map(info => info.fileId);
    if (fileIds && fileIds.length === 0) return [];

    const sql =
      `SELECT n.file_id, n.line, n.payload, f.path
       FROM ast_node n JOIN source_file f ON f.id = n.file_id
       WHERE n.kind = 'Import'` +
      (fileIds ? ` AND n.file_id IN (${fileIds.map(() => '?').join(',')})` : '') +
      ` ORDER BY f.path, n.line`;

    const records = this.db.prepare(sql).all(...(fileIds ?? []));
    const imports: ModuleImportRecord[] = [];
    for (const record of records) {
      let module = '';
      try {
        const payload = decodePayload(String(record['payload']));
        module = typeof payload['module'] === 'string' ? payload['module'] : '';
      } catch {
        continue;
      }
      if (!module) continue;
      imports.push({
        fileId: Number(record['file_id']),
        path: String(record['path']),
        module,
        line: record['line'] === null || record['line'] === undefined ? null : Number(record['line'])
      });
    }
    return imports;
  }

  countSymbolOccurrences(fileId: number): number {
    const record = this.db
      .prepare('SELECT COUNT(*) AS n FROM symbol_occurrence WHERE file_id = ?')
      .get(fileId);
    return Number(record?.['n'] ?? 0);
  }

  /** 写入一个版本的符号命中（已存在则覆盖）。 */
  putSymbolOccurrences(fileId: number, rows: SymbolOccurrenceRow[]): void {
    if (rows.length === 0) return;
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO symbol_occurrence
         (file_id, name, line, column_no, kind, role, top_level, is_write, module, alias, object_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.db.exec('BEGIN');
    try {
      for (const row of rows) {
        insert.run(
          fileId,
          row.name,
          row.line,
          row.column,
          row.kind,
          row.role,
          row.topLevel ? 1 : 0,
          row.write ? 1 : 0,
          row.module,
          row.alias,
          row.objectName
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 某个版本里名字为 `name` 的符号命中（按源码顺序）。 */
  findSymbolOccurrences(fileId: number, name: string): SymbolOccurrenceRow[] {
    return this.db
      .prepare(
        `SELECT name, line, column_no, kind, role, top_level, is_write, module, alias, object_name
         FROM symbol_occurrence WHERE file_id = ? AND name = ?
         ORDER BY line, column_no`
      )
      .all(fileId, name)
      .map(record => ({
        name: String(record['name']),
        line: Number(record['line']),
        column: Number(record['column_no']),
        kind: String(record['kind']),
        role: String(record['role']),
        topLevel: Number(record['top_level']) === 1,
        write: Number(record['is_write']) === 1,
        module: record['module'] === null || record['module'] === undefined ? null : String(record['module']),
        alias: record['alias'] === null || record['alias'] === undefined ? null : String(record['alias']),
        objectName:
          record['object_name'] === null || record['object_name'] === undefined
            ? null
            : String(record['object_name'])
      }));
  }

  /** 补齐某个版本的顶层声明位置；表里已有数据时跳过（老库借此回填）。 */
  private ensureDeclarationSites(fileId: number, program: ProgramNode, source: string): void {
    const existing = Number(
      this.db.prepare('SELECT COUNT(*) AS n FROM declaration_site WHERE file_id = ?').get(fileId)?.['n'] ?? 0
    );
    if (existing > 0) return;

    const sites = topLevelDeclarationSites(program);
    if (sites.length === 0) return;

    let tokens: Array<{ line: number; column: number; value: string }>;
    try {
      tokens = new Lexer(source).tokenize();
    } catch {
      return;
    }
    const byLine = new Map<number, Array<{ line: number; column: number; value: string }>>();
    for (const token of tokens) {
      const list = byLine.get(token.line);
      if (list) list.push(token);
      else byLine.set(token.line, [token]);
    }

    const insert = this.db.prepare(
      'INSERT OR REPLACE INTO declaration_site (file_id, name, kind, line, column_no, top_level) VALUES (?, ?, ?, ?, ?, 1)'
    );
    this.db.exec('BEGIN');
    try {
      for (const site of sites) {
        if (site.line === null) continue;
        const token = (byLine.get(site.line) ?? []).find(item => item.value === site.name);
        if (!token) continue;
        insert.run(fileId, site.name, site.kind, site.line, token.column);
      }
      this.db.exec('COMMIT');
    } catch {
      this.db.exec('ROLLBACK');
    }
  }

  getNode(id: number): Record<string, unknown> | null {
    return this.db.prepare('SELECT * FROM ast_node WHERE id = ?').get(id) ?? null;
  }

  /** 按「版本 + 稳定身份」取节点，即对外暴露的地址寻址方式。 */
  nodeByAddress(fileId: number, stableId: number): Record<string, unknown> | null {
    return (
      this.db
        .prepare('SELECT * FROM ast_node WHERE file_id = ? AND stable_id = ?')
        .get(fileId, stableId) ?? null
    );
  }

  /** 读出一个版本的全部行（含稳定身份），供补丁/分析使用。 */
  loadVersionRows(fileId: number): PatchVersionRow[] {
    const raw = this.db
      .prepare(
        `SELECT id, stable_id, parent_id, slot, ord, kind, line, column_no, end_line, end_column, own_hash, subtree_hash, payload
         FROM ast_node WHERE file_id = ? ORDER BY id`
      )
      .all(fileId);

    return raw.map(record => ({
      id: Number(record['id']),
      stableId: Number(record['stable_id']),
      parentId: record['parent_id'] === null ? null : Number(record['parent_id']),
      slot: String(record['slot']),
      ord: Number(record['ord']),
      kind: String(record['kind']),
      line: record['line'] === null ? null : Number(record['line']),
      column: record['column_no'] === null ? null : Number(record['column_no']),
      endLine: record['end_line'] === null || record['end_line'] === undefined ? null : Number(record['end_line']),
      endColumn:
        record['end_column'] === null || record['end_column'] === undefined ? null : Number(record['end_column']),
      ownHash: String(record['own_hash'] ?? ''),
      hash: String(record['subtree_hash']),
      payload: String(record['payload'])
    }));
  }

  /**
   * 按稳定地址替换子树，并写入一个新版本。
   *
   * `replacementSource` 可以是语句片段（目标为语句时）或表达式片段（目标为表达式时）。
   * 被替换节点保留原 stable_id，所以地址在编辑后依然有效。
   */
  patch(fileId: number, targetStableId: number, replacementSource: string): PatchResult {
    const version = this.db.prepare('SELECT id, path FROM source_file WHERE id = ?').get(fileId);
    if (!version) throw new Error(`版本不存在: #${fileId}`);
    const sourcePath = String(version['path']);

    const rows = this.loadVersionRows(fileId);
    const target = rows.find(row => row.stableId === targetStableId);
    if (!target) {
      throw new Error(`地址不存在: 版本 #${fileId} 没有稳定身份 #${targetStableId}`);
    }

    const replacementNode = replacementNodeFromSource(replacementSource, target.kind);
    const parent = target.parentId === null ? null : rows.find(row => row.id === target.parentId) ?? null;
    validateReplacement(target.kind, parent ? parent.kind : null, target.slot, replacementNode.type);
    const replacementRows = astToRows(replacementNode as unknown as ProgramNode);

    const maxStable = Number(
      this.db.prepare('SELECT IFNULL(MAX(stable_id), 0) AS n FROM ast_node').get()?.['n'] ?? 0
    );
    const outcome = patchVersion(rows, targetStableId, replacementRows, maxStable + 1);
    const program = rowsToAst(outcome.rows);
    const source = printProgram(program);

    const contentHash = createHash('sha256').update(source).digest('hex');
    const existing = this.db
      .prepare('SELECT id FROM source_file WHERE path = ? AND content_hash = ?')
      .get(sourcePath, contentHash);

    const newFileId = existing
      ? Number(existing['id'])
      : this.insertVersion(sourcePath, contentHash, outcome.rows, outcome.stableIds).fileId;

    return {
      source,
      program,
      fileId: newFileId,
      replacedStableId: targetStableId,
      replacedKind: target.kind,
      removedStableIds: outcome.removedStableIds,
      addedStableIds: outcome.addedStableIds,
      ancestorStableIds: outcome.ancestorStableIds
    };
  }

  /** 结构差异：按稳定身份对齐，再比较子树哈希判断内容是否变化。 */
  diff(previousFileId: number, nextFileId: number): AstDiff {
    const snapshot = (fileId: number): Map<number, string> => {
      const map = new Map<number, string>();
      for (const record of this.db
        .prepare('SELECT stable_id, subtree_hash FROM ast_node WHERE file_id = ?')
        .all(fileId)) {
        map.set(Number(record['stable_id']), String(record['subtree_hash']));
      }
      return map;
    };

    const before = snapshot(previousFileId);
    const after = snapshot(nextFileId);
    const result: AstDiff = {
      added: 0,
      removed: 0,
      changed: 0,
      unchanged: 0,
      addedIds: [],
      removedIds: [],
      changedIds: []
    };

    for (const [stableId, hash] of after) {
      if (!before.has(stableId)) {
        result.added++;
        result.addedIds.push(stableId);
      } else if (before.get(stableId) !== hash) {
        result.changed++;
        result.changedIds.push(stableId);
      } else {
        result.unchanged++;
      }
    }
    for (const stableId of before.keys()) {
      if (!after.has(stableId)) {
        result.removed++;
        result.removedIds.push(stableId);
      }
    }

    return result;
  }

  private loadVersion(fileId: number): Map<number, VersionNode> {
    const rows = this.db
      .prepare(
        `SELECT n.stable_id, p.stable_id AS parent_stable_id, n.slot, n.ord, n.kind, n.line,
                n.column_no, n.end_line, n.end_column, n.own_hash, n.subtree_hash, n.payload
         FROM ast_node n LEFT JOIN ast_node p ON p.id = n.parent_id
         WHERE n.file_id = ?`
      )
      .all(fileId);

    const map = new Map<number, VersionNode>();
    for (const record of rows) {
      const stableId = Number(record['stable_id']);
      map.set(stableId, {
        stableId,
        parentStableId:
          record['parent_stable_id'] === null ? null : Number(record['parent_stable_id']),
        slot: String(record['slot']),
        ord: Number(record['ord']),
        kind: String(record['kind']),
        line: record['line'] === null ? null : Number(record['line']),
        column: record['column_no'] === null ? null : Number(record['column_no']),
        endLine: record['end_line'] === null || record['end_line'] === undefined ? null : Number(record['end_line']),
        endColumn:
          record['end_column'] === null || record['end_column'] === undefined ? null : Number(record['end_column']),
        ownHash: String(record['own_hash'] ?? ''),
        hash: String(record['subtree_hash']),
        payload: String(record['payload'])
      });
    }
    return map;
  }

  /**
   * 三方结构合并：base 为共同祖先，ours / theirs 必须都是基于 base 保存的版本。
   *
   * 按稳定身份逐节点判定：
   *   - 两侧自身内容相同 → 一致，取 ours
   *   - 只有一侧相对 base 改过 → 取改过的一侧
   *   - 两侧都改且不同 → 冲突，默认保留 ours
   *   - 一侧删除、另一侧未改 → 删除；另一侧改过 → delete/modify 冲突
   *
   * 子节点改动不会传染父节点：父节点只看自己的 payload（own_hash）。
   */
  merge(baseFileId: number, oursFileId: number, theirsFileId: number): MergeResult {
    const base = this.loadVersion(baseFileId);
    const ours = this.loadVersion(oursFileId);
    const theirs = this.loadVersion(theirsFileId);

    const chosen = new Map<number, VersionNode>();
    const conflicts: MergeConflict[] = [];
    const stats: MergeStats = { keptOurs: 0, keptTheirs: 0, agreed: 0, dropped: 0 };
    const label = (node: VersionNode | undefined, id: number): string =>
      node ? `${node.kind} #${id}` : `#${id}`;

    const ids = new Set<number>();
    for (const map of [base, ours, theirs]) for (const id of map.keys()) ids.add(id);

    for (const id of ids) {
      const ancestor = base.get(id);
      const mine = ours.get(id);
      const other = theirs.get(id);

      if (mine && other) {
        if (mine.ownHash === other.ownHash) {
          chosen.set(id, mine);
          stats.agreed++;
        } else if (ancestor && ancestor.ownHash === mine.ownHash) {
          chosen.set(id, other);
          stats.keptTheirs++;
        } else if (ancestor && ancestor.ownHash === other.ownHash) {
          chosen.set(id, mine);
          stats.keptOurs++;
        } else {
          chosen.set(id, mine);
          stats.keptOurs++;
          conflicts.push({
            stableId: id,
            kind: ancestor ? 'modify/modify' : 'add/add',
            message: `${label(mine, id)} 两侧都改了${ancestor ? '' : '（新增）'}，默认保留 ours`
          });
        }
        continue;
      }

      if (mine) {
        if (!ancestor) {
          chosen.set(id, mine);
          stats.keptOurs++;
        } else if (ancestor.ownHash === mine.ownHash) {
          stats.dropped++;
        } else {
          chosen.set(id, mine);
          stats.keptOurs++;
          conflicts.push({
            stableId: id,
            kind: 'delete/modify',
            message: `${label(mine, id)} theirs 删除、ours 修改，默认保留 ours`
          });
        }
        continue;
      }

      if (other) {
        if (!ancestor) {
          chosen.set(id, other);
          stats.keptTheirs++;
        } else if (ancestor.ownHash === other.ownHash) {
          stats.dropped++;
        } else {
          chosen.set(id, other);
          stats.keptTheirs++;
          conflicts.push({
            stableId: id,
            kind: 'delete/modify',
            message: `${label(other, id)} ours 删除、theirs 修改，默认保留 theirs`
          });
        }
        continue;
      }

      stats.dropped++;
    }

    // 两侧各自新增了完全相同的一段子树：稳定身份不同但结构相同，只保留一份
    const additionKey = (node: VersionNode): string =>
      `${node.parentStableId ?? -1}|${node.slot}|${node.hash}`;
    const oursAdditions = new Map<string, number>();
    for (const node of chosen.values()) {
      if (!base.has(node.stableId) && !theirs.has(node.stableId)) {
        oursAdditions.set(additionKey(node), node.stableId);
      }
    }
    for (const node of chosen.values()) {
      if (base.has(node.stableId) || ours.has(node.stableId)) continue;
      if (oursAdditions.has(additionKey(node))) {
        chosen.delete(node.stableId);
        stats.dropped++;
      }
    }

    // 父节点被删除时，整棵子树一起失效
    let pruned = true;
    while (pruned) {
      pruned = false;
      for (const [id, node] of chosen) {
        if (node.parentStableId !== null && !chosen.has(node.parentStableId)) {
          chosen.delete(id);
          stats.dropped++;
          pruned = true;
        }
      }
    }

    const roots = [...chosen.values()].filter(node => node.parentStableId === null);
    if (roots.length === 0) {
      throw new Error('合并后没有根节点（Program 被两侧同时删除？）');
    }
    const root = roots.find(node => base.has(node.stableId)) ?? roots[0];

    const children = new Map<number, VersionNode[]>();
    for (const node of chosen.values()) {
      if (node.parentStableId === null) continue;
      const list = children.get(node.parentStableId);
      if (list) list.push(node);
      else children.set(node.parentStableId, [node]);
    }

    const ordered: VersionNode[] = [];
    const localIds = new Map<number, number>();
    const visit = (node: VersionNode): void => {
      localIds.set(node.stableId, ordered.length + 1);
      ordered.push(node);
      for (const child of children.get(node.stableId) ?? []) visit(child);
    };
    visit(root);

    const rows: AstRow[] = ordered.map(node => ({
      id: localIds.get(node.stableId)!,
      parentId: node.parentStableId === null ? null : localIds.get(node.parentStableId)!,
      slot: node.slot,
      ord: node.ord,
      kind: node.kind,
      line: node.line,
      column: node.column,
      endLine: node.endLine,
      endColumn: node.endColumn,
      ownHash: node.ownHash,
      hash: node.hash,
      payload: node.payload
    }));

    const stableIdByLocalId = new Map<number, number>();
    for (const [stableId, localId] of localIds) stableIdByLocalId.set(localId, stableId);

    const nodeStableId = new WeakMap<object, number>();
    const program = rowsToAst(rows, (node, row) => {
      const stableId = stableIdByLocalId.get(row.id);
      if (stableId !== undefined) nodeStableId.set(node as unknown as object, stableId);
    });

    const markedSource = this.renderWithConflictMarkers(
      program,
      conflicts,
      chosen,
      nodeStableId,
      theirsFileId
    );

    return { program, markedSource, conflicts, stats };
  }

  /** 把冲突语句渲染成 git 风格标记块；未冲突文件原样打印。 */
  private renderWithConflictMarkers(
    program: ProgramNode,
    conflicts: MergeConflict[],
    chosen: Map<number, VersionNode>,
    nodeStableId: WeakMap<object, number>,
    theirsFileId: number
  ): string {
    if (conflicts.length === 0) return printProgram(program);

    const theirsRows = this.loadVersionRows(theirsFileId);

    // 冲突节点 → 最近的语句祖先（标记只能落在语句行上）
    const statementOf = (stableId: number): number | null => {
      let current = chosen.get(stableId);
      while (current) {
        if (isStatementSlot(current.slot)) return current.stableId;
        current =
          current.parentStableId === null ? undefined : chosen.get(current.parentStableId);
      }
      return null;
    };

    const theirsTextByStatement = new Map<number, string[]>();
    for (const conflict of conflicts) {
      const statementStableId = statementOf(conflict.stableId);
      if (statementStableId === null) continue;

      let theirsText: string;
      try {
        theirsText = printStatement(
          rowsToAst(subtreeRows(theirsRows, statementStableId)) as unknown as StatementNode,
          0
        );
      } catch {
        theirsText = `// 无法渲染 theirs 侧节点 #${conflict.stableId}`;
      }

      const list = theirsTextByStatement.get(statementStableId);
      if (list) list.push(theirsText);
      else theirsTextByStatement.set(statementStableId, [theirsText]);
    }

    return printProgram(program, {
      replaceStatement: (node, text, level) => {
        const stableId = nodeStableId.get(node as unknown as object);
        if (stableId === undefined) return null;
        const theirsTexts = theirsTextByStatement.get(stableId);
        if (!theirsTexts || theirsTexts.length === 0) return null;

        const pad = printIndent(level);
        const lines = [`// <<<<<<< ours (node #${stableId})`, `${pad}${text}`, `${pad}// =======`];
        for (const theirsText of theirsTexts) {
          // theirs 侧注释掉：带标记的文件仍然按 ours 执行，解冲突时手动放开
          for (const line of theirsText.split('\n')) {
            lines.push(`${pad}// ${line}`);
          }
        }
        lines.push(`${pad}// >>>>>>> theirs`);
        return lines.join('\n');
      }
    });
  }

  childrenOf(id: number): Record<string, unknown>[] {
    return this.db
      .prepare('SELECT id, slot, ord, kind, line, subtree_hash FROM ast_node WHERE parent_id = ? ORDER BY slot, ord')
      .all(id);
  }

  nodeCount(fileId: number): number {
    const record = this.db.prepare('SELECT COUNT(*) AS n FROM ast_node WHERE file_id = ?').get(fileId);
    return Number(record?.['n'] ?? 0);
  }

  kindStats(fileId: number): Array<{ kind: string; count: number }> {
    return this.db
      .prepare('SELECT kind, COUNT(*) AS n FROM ast_node WHERE file_id = ? GROUP BY kind ORDER BY n DESC')
      .all(fileId)
      .map(record => ({ kind: String(record['kind']), count: Number(record['n']) }));
  }

  stats(): { files: number; nodes: number } {
    const files = Number(this.db.prepare('SELECT COUNT(*) AS n FROM source_file').get()?.['n'] ?? 0);
    const nodes = Number(this.db.prepare('SELECT COUNT(*) AS n FROM ast_node').get()?.['n'] ?? 0);
    return { files, nodes };
  }

  /** 已入库的文件版本；默认每个路径只返回最新版本（工作区索引的查询入口）。 */
  listFiles(options: { allVersions?: boolean } = {}): StoredFileInfo[] {
    const rows = this.db
      .prepare(
        `SELECT f.id, f.path, f.content_hash, f.updated_at,
                (SELECT COUNT(*) FROM ast_node n WHERE n.file_id = f.id) AS nodes
         FROM source_file f ORDER BY f.path, f.updated_at DESC, f.id DESC`
      )
      .all();

    const infos: StoredFileInfo[] = rows.map(record => ({
      fileId: Number(record['id']),
      path: String(record['path']),
      contentHash: String(record['content_hash']),
      updatedAt: Number(record['updated_at']),
      nodes: Number(record['nodes']),
      latest: false
    }));
    if (options.allVersions) return infos;

    const seen = new Set<string>();
    const latest: StoredFileInfo[] = [];
    for (const info of infos) {
      if (seen.has(info.path)) continue;
      seen.add(info.path);
      info.latest = true;
      latest.push(info);
    }
    return latest;
  }

  /** 跨文件按节点类型查询（默认只看每个路径的最新版本）。 */
  findByKind(kind: string, options: { limit?: number; allVersions?: boolean } = {}): NodeLocation[] {
    const fileIds = options.allVersions ? null : this.listFiles().map(info => info.fileId);
    if (fileIds && fileIds.length === 0) return [];
    const limit = options.limit && options.limit > 0 ? options.limit : 200;

    const sql =
      `SELECT n.id, n.stable_id, n.kind, n.line, n.file_id, f.path
       FROM ast_node n JOIN source_file f ON f.id = n.file_id
       WHERE n.kind = ?` +
      (fileIds ? ` AND n.file_id IN (${fileIds.map(() => '?').join(',')})` : '') +
      ` ORDER BY f.path, n.line, n.id LIMIT ?`;

    return this.db
      .prepare(sql)
      .all(kind, ...(fileIds ?? []), limit)
      .map(record => this.toNodeLocation(record));
  }

  /**
   * 跨文件按名字查询：先按 payload 做 LIKE 收窄，再解析 JSON 精确比对一个字符串值。
   * 命中字段可能是 `name` / `variable` / `properties[0].key` 等，所以不做键名假设。
   */
  findByName(name: string, options: { kinds?: string[]; limit?: number; allVersions?: boolean } = {}): NodeLocation[] {
    const fileIds = options.allVersions ? null : this.listFiles().map(info => info.fileId);
    if (fileIds && fileIds.length === 0) return [];
    const limit = options.limit && options.limit > 0 ? options.limit : 200;
    const kinds = options.kinds && options.kinds.length > 0 ? options.kinds : null;
    const escaped = name.replace(/[%_\\]/g, char => `\\${char}`);

    const sql =
      `SELECT n.id, n.stable_id, n.kind, n.line, n.file_id, n.payload, f.path
       FROM ast_node n JOIN source_file f ON f.id = n.file_id
       WHERE n.payload LIKE ? ESCAPE '\\'` +
      (kinds ? ` AND n.kind IN (${kinds.map(() => '?').join(',')})` : '') +
      (fileIds ? ` AND n.file_id IN (${fileIds.map(() => '?').join(',')})` : '') +
      ` ORDER BY f.path, n.line, n.id LIMIT ?`;

    return this.db
      .prepare(sql)
      .all(`%${escaped}%`, ...(kinds ?? []), ...(fileIds ?? []), limit)
      .filter(record => payloadHasString(String(record['payload']), name))
      .map(record => this.toNodeLocation(record));
  }

  /** 逐层向上拼出可读地址（与 LSP 的 `Program/statements[i]/...` 同一口径）。 */
  private addressOfNode(nodeId: number): string {
    const parts: string[] = [];
    const stmt = this.db.prepare('SELECT id, parent_id, slot FROM ast_node WHERE id = ?');
    let current = stmt.get(nodeId);
    let guard = 0;
    while (current && current['parent_id'] !== null && guard++ < 512) {
      parts.unshift(String(current['slot']));
      current = stmt.get(Number(current['parent_id']));
    }
    return ['Program', ...parts].join('/');
  }

  /**
   * 跨文件声明检索：按节点类型取节点，可选按名字子串过滤。
   *
   * 声明名直接从 payload 里读（`name` 或 `variable`），不在 schema 里加列；
   * SQL 先按 payload LIKE 收窄，再在 JS 里做大小写不敏感的子串比对。
   */
  findDeclarations(
    kinds: string[],
    options: { match?: string; limit?: number; allVersions?: boolean } = {}
  ): NodeLocation[] {
    if (kinds.length === 0) return [];
    const fileIds = options.allVersions ? null : this.listFiles().map(info => info.fileId);
    if (fileIds && fileIds.length === 0) return [];
    const limit = options.limit && options.limit > 0 ? options.limit : 2000;
    const match = options.match && options.match.length > 0 ? options.match : null;
    const escaped = match ? match.replace(/[%_\\]/g, char => `\\${char}`) : '';

    const sql =
      `SELECT n.id, n.stable_id, n.kind, n.line, n.end_line, n.end_column, n.file_id, n.payload, f.path
       FROM ast_node n JOIN source_file f ON f.id = n.file_id
       WHERE n.kind IN (${kinds.map(() => '?').join(',')})` +
      (match ? ` AND n.payload LIKE ? ESCAPE '\\'` : '') +
      (fileIds ? ` AND n.file_id IN (${fileIds.map(() => '?').join(',')})` : '') +
      ` ORDER BY f.path, n.line, n.id LIMIT ?`;

    const params: unknown[] = [...kinds];
    if (match) params.push(`%${escaped}%`);
    if (fileIds) params.push(...fileIds);
    params.push(limit);

    return this.db
      .prepare(sql)
      .all(...params)
      .map(record => this.toNodeLocation(record))
      .filter(item => {
        if (!item.name) return false;
        return match ? item.name.toLowerCase().includes(match.toLowerCase()) : true;
      });
  }

  private toNodeLocation(record: Record<string, unknown>): NodeLocation {
    let name: string | null = null;
    if (typeof record['payload'] === 'string') {
      const payload = decodePayload(record['payload']);
      if (typeof payload['name'] === 'string') name = payload['name'];
      else if (typeof payload['variable'] === 'string') name = payload['variable'];
    }
    const optionalNumber = (value: unknown): number | null =>
      value === null || value === undefined ? null : Number(value);

    return {
      fileId: Number(record['file_id']),
      path: String(record['path']),
      nodeId: Number(record['id']),
      stableId: Number(record['stable_id'] ?? 0),
      kind: String(record['kind']),
      line: optionalNumber(record['line']),
      endLine: optionalNumber(record['end_line']),
      endColumn: optionalNumber(record['end_column']),
      name,
      address: this.addressOfNode(Number(record['id']))
    };
  }

  /** 读取 CLC 代码生成缓存；键由调用方按「展开 import 后的 AST + 选项」计算。 */
  getClcCache(cacheKey: string): string | null {
    const record = this.db.prepare('SELECT c_source FROM clc_cache WHERE cache_key = ?').get(cacheKey);
    return record ? String(record['c_source']) : null;
  }

  putClcCache(cacheKey: string, sourcePath: string, cSource: string): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO clc_cache (cache_key, path, c_source, bytes, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(cacheKey, sourcePath, cSource, Buffer.byteLength(cSource), Date.now());
  }

  clcCacheStats(): { entries: number; bytes: number } {
    const record = this.db
      .prepare('SELECT COUNT(*) AS n, IFNULL(SUM(bytes), 0) AS b FROM clc_cache')
      .get();
    return { entries: Number(record?.['n'] ?? 0), bytes: Number(record?.['b'] ?? 0) };
  }

  /** 读取 JS 后端代码生成缓存；键由 clcCacheKey 的同族函数计算。 */
  getJsCache(cacheKey: string): string | null {
    const record = this.db.prepare('SELECT js_source FROM js_cache WHERE cache_key = ?').get(cacheKey);
    return record ? String(record['js_source']) : null;
  }

  putJsCache(cacheKey: string, sourcePath: string, jsSource: string): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO js_cache (cache_key, path, js_source, bytes, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(cacheKey, sourcePath, jsSource, Buffer.byteLength(jsSource), Date.now());
  }

  jsCacheStats(): { entries: number; bytes: number } {
    const record = this.db
      .prepare('SELECT COUNT(*) AS n, IFNULL(SUM(bytes), 0) AS b FROM js_cache')
      .get();
    return { entries: Number(record?.['n'] ?? 0), bytes: Number(record?.['b'] ?? 0) };
  }

  /** 读取 JS 后端「单个函数」的代码片段缓存；键 = 子树哈希 + 编译上下文。 */
  getJsStmtCache(cacheKey: string): { code: string; helpers: string[] } | null {
    const record = this.db
      .prepare('SELECT code, helpers FROM js_stmt_cache WHERE cache_key = ?')
      .get(cacheKey);
    if (!record) return null;
    let helpers: string[] = [];
    try {
      const parsed = JSON.parse(String(record['helpers']));
      if (Array.isArray(parsed)) helpers = parsed.map(String);
    } catch {
      // 旧的/损坏的 helpers 列按空处理
    }
    return { code: String(record['code']), helpers };
  }

  putJsStmtCache(cacheKey: string, sourcePath: string, code: string, helpers: string[]): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO js_stmt_cache (cache_key, path, code, helpers, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(cacheKey, sourcePath, code, JSON.stringify(helpers), Date.now());
  }

  close(): void {
    this.db.close();
  }
}
