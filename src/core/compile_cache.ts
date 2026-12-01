// CLC 代码生成缓存的键计算
//
// 关键点：CLC 的输入不是「源文件字节」，而是「展开 import 之后的 AST + 代码生成选项」。
// 所以键必须建立在 expandImports 之后的程序上，否则依赖文件改了会命中过期缓存。
//
// CACHE_FORMAT 仍保留为兜底版本号；真正的编译器实现改动由 getCompilerFingerprint()
// 自动纳入键，避免忘记递增格式版本时命中旧缓存。

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ProgramNode } from './ast';

export const CLC_CACHE_FORMAT = 'seedlang-clc-cache-v2';

/**
 * 编译器实现指纹。
 *
 * CACHE_FORMAT 只能靠人记得手动递增；实验期代码生成改动很频繁，忘 bump 就会
 * 命中旧缓存，表现为「源码/选项没变但生成物是旧的」。这里改为把真正参与代码
 * 生成的 dist JS 和 CLC runtime 头文件一起 hash 进 key：修改编译器后缓存自然
 * 失效，不再依赖人工纪律。
 *
 * 只 hash dist 下的实际运行代码，不 hash src：CLI 跑的是 dist，src 改了但还没
 * build 时不应该让缓存误失效。
 */
let cachedCompilerFingerprint: string | null = null;

function hashPath(hash: ReturnType<typeof createHash>, filePath: string): void {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return;
    hash.update('\u0000');
    hash.update(path.basename(filePath));
    hash.update('\u0000');
    hash.update(fs.readFileSync(filePath));
  } catch {
    /* 文件不存在时不参与指纹；编译期测试会用稳定的空集合 */
  }
}

function hashJsDir(hash: ReturnType<typeof createHash>, dirPath: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dirPath).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.endsWith('.js')) continue;
    // 排除历史上遗留的临时/备份产物（_cli_r43_tmp.js 等），它们不参与实际编译。
    if (name.startsWith('_')) continue;
    hashPath(hash, path.join(dirPath, name));
  }
}

export function getCompilerFingerprint(): string {
  if (cachedCompilerFingerprint !== null) return cachedCompilerFingerprint;
  const hash = createHash('sha256');
  hash.update('seedlang-compiler-fingerprint-v1');
  const distDir = path.resolve(__dirname, '..');
  const repoRoot = path.resolve(distDir, '..');
  hashJsDir(hash, distDir);
  hashJsDir(hash, path.join(distDir, 'cli'));
  hashJsDir(hash, path.join(distDir, 'core'));
  hashPath(hash, path.join(repoRoot, 'tools', 'clc', 'sl_runtime.h'));
  hashPath(hash, path.join(repoRoot, 'tools', 'clc', 'sl_win32_public.h'));
  hashPath(hash, path.join(repoRoot, 'tools', 'clc', 'sl_win32_rt.c'));
  cachedCompilerFingerprint = hash.digest('hex');
  return cachedCompilerFingerprint;
}

/** 会影响生成 C 文本的选项；其余选项（如 output、time）不参与键。 */
const KEY_OPTIONS = [
  'sourcePath',
  'clcSubsystem',
  'parallel',
  'gpu',
  'cuda',
  'clcStrict',
  'acaeDiagnostics',
  'acaeFuseRangeLoops',
  'noMemo'
] as const;

export function clcCacheKey(
  program: ProgramNode,
  options: Record<string, unknown> = {}
): string {
  const picked: Record<string, unknown> = {};
  for (const key of KEY_OPTIONS) {
    if (options[key] !== undefined) picked[key] = options[key];
  }

  const hash = createHash('sha256');
  hash.update(CLC_CACHE_FORMAT);
  hash.update('\u0000');
  hash.update(getCompilerFingerprint());
  hash.update('\u0000');
  hash.update(JSON.stringify(picked, Object.keys(picked).sort()));
  hash.update('\u0000');
  hash.update(JSON.stringify(program));
  return hash.digest('hex');
}

export const JS_CACHE_FORMAT = 'seedlang-js-cache-v2';

/** 会影响生成 JS 文本的选项。 */
const JS_KEY_OPTIONS = ['minify', 'noMemo'] as const;

/**
 * JS 后端的缓存键：`compileToJS` 不展开 import（模块由 JS 运行时处理），
 * 因此键只需要「源文件字节 + 代码生成选项」。
 */
export function jsCacheKey(source: string, options: Record<string, unknown> = {}): string {
  const picked: Record<string, unknown> = {};
  for (const key of JS_KEY_OPTIONS) {
    if (options[key] !== undefined) picked[key] = options[key];
  }

  const hash = createHash('sha256');
  hash.update(JS_CACHE_FORMAT);
  hash.update('\u0000');
  hash.update(getCompilerFingerprint());
  hash.update('\u0000');
  hash.update(JSON.stringify(picked, Object.keys(picked).sort()));
  hash.update('\u0000');
  hash.update(source);
  return hash.digest('hex');
}
