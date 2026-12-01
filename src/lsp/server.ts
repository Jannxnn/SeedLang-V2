#!/usr/bin/env node
// SeedLang 最小 Language Server（stdio JSON-RPC）
//
// 能力：
//   - hover：显示光标处节点的稳定地址（Program/.../body[0]）与 own/subtree 哈希
//   - definition：标识符 → 声明位置（fn / class / let / for-in / import），支持跨文件一跳
//   - formatting：AST 打印器输出；源码含注释时退回保留注释的缩进整理
//
// 文档内容来自 didOpen / didChange；被 `import` 引用的文件按需从磁盘读取并缓存。

import * as path from 'path';
import { Token } from '../core/ast';
import { printProgram } from '../core/ast_printer';
import { formatCode } from '../cli/cli_dev_tools';
import {
  analyzeDocument,
  hoverMarkdown,
  isIdentifier,
  nodeAt,
  tokenAt
} from './ast_index';
import type { DocumentIndex, DocumentPosition } from './ast_index';
import { WorkspaceIndex, uriToPath } from './workspace';
import type { WorkspaceFile } from './workspace';
import { collectDiagnostics } from './diagnostics';
import { findDocumentHighlights, findReferences, prepareRename, renameSymbol } from './rename';
import { documentSymbols, workspaceSymbols } from './symbols';
import type { LspSymbolInformation } from './symbols';
import { AstDbIndex } from './ast_db';
import { SEMANTIC_TOKEN_MODIFIERS, SEMANTIC_TOKEN_TYPES, semanticTokens } from './semantic_tokens';
import { buildCodeActions } from './code_actions';
import { foldingRanges, selectionRanges } from './ranges';

interface DocumentEntry {
  text: string;
  index: DocumentIndex;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: any;
}

const documents = new Map<string, DocumentEntry>();
const workspace = new WorkspaceIndex();
/** 可选的 AST DB 索引：只有数据库已存在时启用（服务器不替用户建库）。 */
let astDb: AstDbIndex | null = null;
let shutdownRequested = false;

function documentIndex(uri: string): DocumentEntry | null {
  return documents.get(uri) ?? null;
}

/** 把内存文档包装成工作区文件（磁盘路径可能为 null，例如 untitled:）。 */
function workspaceFile(uri: string): WorkspaceFile | null {
  const doc = documents.get(uri);
  if (!doc) return null;
  return { uri, path: uriToPath(uri), text: doc.text, index: doc.index };
}

/** 跨文件解析时优先用编辑器里未落盘的缓冲区。 */
function openFile(uri: string): WorkspaceFile | null {
  return workspaceFile(uri);
}

/** 编辑器里已打开、尚未落盘的缓冲区。 */
function openFilesList(): WorkspaceFile[] {
  const openFiles: WorkspaceFile[] = [];
  for (const uri of documents.keys()) {
    const file = workspaceFile(uri);
    if (file) openFiles.push(file);
  }
  return openFiles;
}

/** 重命名需要「声明文件 + 所有 import 它的文件」，包括未落盘的缓冲区。 */
function renameOptions(): { workspace: WorkspaceIndex; getOpenFile: (uri: string) => WorkspaceFile | null; openFiles: WorkspaceFile[] } {
  return { workspace, getOpenFile: openFile, openFiles: openFilesList() };
}

/** 工作区符号搜索的文件集合：打开的缓冲区优先，其余按磁盘索引。 */
function workspaceFiles(): WorkspaceFile[] {
  const files: WorkspaceFile[] = [];
  const seen = new Set<string>();
  const add = (file: WorkspaceFile | null): void => {
    if (!file || seen.has(file.uri)) return;
    seen.add(file.uri);
    files.push(file);
  };
  for (const uri of documents.keys()) add(workspaceFile(uri));
  for (const filePath of workspace.seedFilePaths()) add(workspace.fileForPath(filePath));
  return files;
}

/**
 * 工作区符号：打开的缓冲区优先；有 AST DB 时只查库，不再解析磁盘上的其余文件。
 * 未保存的缓冲区不写库，所以按 URI 覆盖掉 DB 里的同一文件。
 */
function workspaceSymbolResults(query: string): LspSymbolInformation[] {
  const openFiles = openFilesList();
  const fromOpen = workspaceSymbols(openFiles, query);
  if (!astDb) return workspaceSymbols(workspaceFiles(), query);

  const openUris = new Set(openFiles.map(file => file.uri));
  const fromDb = astDb
    .symbols(workspace, query)
    .filter(symbol => !openUris.has(symbol.location.uri));
  return [...fromOpen, ...fromDb].slice(0, 200);
}

/** AST DB 默认取工作区根下的 `.seedlang_ast.db`，也可由 initializationOptions.astDb 指定。 */
function openAstDb(rootPath: string | null, options: any): AstDbIndex | null {
  const configured = options && typeof options.astDb === 'string' ? options.astDb : null;
  const dbPath = configured
    ? path.resolve(rootPath ?? process.cwd(), configured)
    : rootPath
      ? path.join(rootPath, '.seedlang_ast.db')
      : null;
  return dbPath ? AstDbIndex.open(dbPath) : null;
}

/** 推送诊断：解析错误 + CLC 能力边界 + 静态检查（重复 / 未使用）。 */
function publishDiagnostics(uri: string, text: string, index: DocumentIndex): void {
  const file = workspaceFile(uri);
  const diagnostics = collectDiagnostics(
    text,
    index,
    file ? { workspace, file, openFiles: openFilesList() } : undefined
  );
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, diagnostics }
  });
}

function send(message: Record<string, unknown>): void {
  const json = JSON.stringify(message);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
}

function respond(id: number | string | null | undefined, result: unknown): void {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, result });
}

function respondError(id: number | string | null | undefined, message: string): void {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, error: { code: -32603, message } });
}

function toPosition(position: any): DocumentPosition | null {
  if (!position || typeof position.line !== 'number' || typeof position.character !== 'number') {
    return null;
  }
  return { line: position.line, character: position.character };
}

function toRange(token: Token): Record<string, unknown> {
  const start = { line: token.line - 1, character: token.column - 1 };
  return { start, end: { line: start.line, character: start.character + token.value.length } };
}

/** 逐字符扫描，忽略字符串里的 `//`。 */
function hasComment(source: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') return true;
  }
  return false;
}

function handleHover(uri: string, position: DocumentPosition): unknown {
  const doc = documentIndex(uri);
  if (!doc || !doc.index.program) return null;

  const entry = nodeAt(doc.index, position);
  if (!entry) return null;

  const token = tokenAt(doc.index.tokens, position);
  let value = hoverMarkdown(doc.index, entry, token);

  // 本地找不到、但能解析到 import 的目标文件时，补一条跨文件定义提示
  const file = workspaceFile(uri);
  if (token && isIdentifier(token.value) && file) {
    const definition = workspace.definitionAt(file, position, openFile);
    if (definition && definition.uri !== uri) {
      const targetPath = uriToPath(definition.uri);
      const label = targetPath ? path.basename(targetPath) : definition.uri;
      value += `\n- 定义: ${label} 第 ${definition.location.line + 1} 行`;
    }
  }

  const result: Record<string, unknown> = {
    contents: { kind: 'markdown', value }
  };
  if (token && isIdentifier(token.value)) result.range = toRange(token);
  return result;
}

function handleDefinition(uri: string, position: DocumentPosition): unknown {
  const file = workspaceFile(uri);
  if (!file || !file.index.program) return null;

  const definition = workspace.definitionAt(file, position, openFile);
  if (!definition) return null;

  const { line, character, length } = definition.location;
  return [
    {
      uri: definition.uri,
      range: {
        start: { line, character },
        end: { line, character: character + length }
      }
    }
  ];
}

function handleFormatting(uri: string): unknown {
  const doc = documentIndex(uri);
  if (!doc || !doc.index.program) return null;

  // AST 不保存注释：有注释时退回缩进整理，避免格式化把注释删掉
  const formatted = hasComment(doc.text) ? formatCode(doc.text) : printProgram(doc.index.program);
  if (formatted === doc.text) return [];

  const lines = doc.text.split('\n');
  return [
    {
      range: {
        start: { line: 0, character: 0 },
        end: { line: lines.length - 1, character: lines[lines.length - 1].length }
      },
      newText: formatted
    }
  ];
}

function dispatch(message: RpcMessage): void {
  const method = message.method;
  if (!method) return;
  const params = message.params ?? {};
  const id = message.id;

  switch (method) {
    case 'initialize':
      {
        const rootPath =
          uriToPath(String(params.rootUri ?? '')) ??
          (typeof params.rootPath === 'string' ? params.rootPath : null);
        workspace.setRoot(rootPath);
        astDb = openAstDb(rootPath, params.initializationOptions);
        workspace.setDbLookup(astDb);
      }
      respond(id, {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1 },
          hoverProvider: true,
          definitionProvider: true,
          documentFormattingProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          referencesProvider: true,
          documentHighlightProvider: true,
          codeActionProvider: { codeActionKinds: ['quickfix'] },
          foldingRangeProvider: true,
          selectionRangeProvider: true,
          semanticTokensProvider: {
            legend: { tokenTypes: SEMANTIC_TOKEN_TYPES, tokenModifiers: SEMANTIC_TOKEN_MODIFIERS },
            full: true
          },
          renameProvider: { prepareProvider: true }
        },
        serverInfo: { name: 'seedlang-lsp', version: '0.1.0' }
      });
      return;

    case 'initialized':
    case '$/cancelRequest':
    case 'textDocument/didSave':
    case 'textDocument/didClose':
      if (method === 'textDocument/didClose' && params.textDocument) {
        const uri = String(params.textDocument.uri);
        documents.delete(uri);
        send({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri, diagnostics: [] }
        });
      }
      return;

    case 'shutdown':
      shutdownRequested = true;
      respond(id, null);
      return;

    case 'exit':
      astDb?.close();
      process.exit(shutdownRequested ? 0 : 1);
      return;

    case 'textDocument/didOpen': {
      const item = params.textDocument;
      if (!item || typeof item.uri !== 'string' || typeof item.text !== 'string') return;
      const index = analyzeDocument(item.text);
      documents.set(item.uri, { text: item.text, index });
      publishDiagnostics(item.uri, item.text, index);
      return;
    }

    case 'textDocument/didChange': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const changes = params.contentChanges;
      if (!uri || !Array.isArray(changes) || changes.length === 0) return;
      // change: 1（全量同步）：最后一条就是完整文本
      const text = String(changes[changes.length - 1].text ?? '');
      const index = analyzeDocument(text);
      documents.set(uri, { text, index });
      publishDiagnostics(uri, text, index);
      return;
    }

    case 'textDocument/hover': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const position = toPosition(params.position);
      if (!uri || !position) return respond(id, null);
      respond(id, handleHover(uri, position));
      return;
    }

    case 'textDocument/definition': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const position = toPosition(params.position);
      if (!uri || !position) return respond(id, null);
      respond(id, handleDefinition(uri, position));
      return;
    }

    case 'textDocument/formatting': {
      const uri = params.textDocument && String(params.textDocument.uri);
      if (!uri) return respond(id, null);
      respond(id, handleFormatting(uri));
      return;
    }

    case 'textDocument/documentSymbol': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const file = uri ? workspaceFile(uri) : null;
      respond(id, file ? documentSymbols(file) : null);
      return;
    }

    case 'textDocument/semanticTokens/full': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const file = uri ? workspaceFile(uri) : null;
      if (!file || !file.index.program) return respond(id, null);
      respond(id, semanticTokens(file));
      return;
    }

    case 'textDocument/references': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const position = toPosition(params.position);
      const file = uri ? workspaceFile(uri) : null;
      if (!file || !position) return respond(id, null);
      const includeDeclaration = !params.context || params.context.includeDeclaration !== false;
      respond(id, findReferences(file, position, includeDeclaration, renameOptions()));
      return;
    }

    case 'textDocument/documentHighlight': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const position = toPosition(params.position);
      const file = uri ? workspaceFile(uri) : null;
      if (!file || !position) return respond(id, null);
      respond(id, findDocumentHighlights(file, position, renameOptions()));
      return;
    }

    case 'textDocument/codeAction': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const file = uri ? workspaceFile(uri) : null;
      const range = params.range;
      if (!file || !range || !range.start || !range.end) return respond(id, null);
      respond(id, buildCodeActions({ workspace, file, openFiles: openFilesList() }, range));
      return;
    }

    case 'textDocument/foldingRange': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const file = uri ? workspaceFile(uri) : null;
      if (!file || !file.index.program) return respond(id, null);
      respond(id, foldingRanges(file));
      return;
    }

    case 'textDocument/selectionRange': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const file = uri ? workspaceFile(uri) : null;
      if (!file || !file.index.program || !Array.isArray(params.positions)) return respond(id, null);
      const positions = params.positions
        .map((position: any) => toPosition(position))
        .filter((position: DocumentPosition | null): position is DocumentPosition => position !== null);
      respond(id, selectionRanges(file, positions));
      return;
    }

    case 'workspace/symbol': {
      const query = typeof params.query === 'string' ? params.query : '';
      respond(id, workspaceSymbolResults(query));
      return;
    }

    case 'textDocument/prepareRename': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const position = toPosition(params.position);
      const file = uri ? workspaceFile(uri) : null;
      if (!file || !position) return respond(id, null);
      respond(id, prepareRename(file, position, renameOptions()));
      return;
    }

    case 'textDocument/rename': {
      const uri = params.textDocument && String(params.textDocument.uri);
      const position = toPosition(params.position);
      const file = uri ? workspaceFile(uri) : null;
      const newName = typeof params.newName === 'string' ? params.newName : '';
      if (!file || !position || !newName) return respond(id, null);
      respond(id, renameSymbol(file, position, newName, renameOptions()));
      return;
    }

    default:
      // 未实现的方法对请求回 null，对通知静默
      respond(id, null);
      return;
  }
}

let buffer = Buffer.alloc(0);

function pump(): void {
  const separator = Buffer.from('\r\n\r\n');
  for (;;) {
    const headerEnd = buffer.indexOf(separator);
    if (headerEnd < 0) return;

    const header = buffer.subarray(0, headerEnd).toString('ascii');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    const bodyStart = headerEnd + separator.length;
    if (!match) {
      buffer = buffer.subarray(bodyStart);
      continue;
    }

    const length = Number(match[1]);
    if (buffer.length < bodyStart + length) return;

    const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
    buffer = buffer.subarray(bodyStart + length);

    let message: RpcMessage;
    try {
      message = JSON.parse(body);
    } catch {
      continue;
    }
    try {
      dispatch(message);
    } catch (error) {
      respondError(message.id, error instanceof Error ? error.message : String(error));
    }
  }
}

process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  pump();
});
process.stdin.on('end', () => process.exit(shutdownRequested ? 0 : 1));
process.stdin.resume();
