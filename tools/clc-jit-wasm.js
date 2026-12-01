#!/usr/bin/env node
/**
 * CLC -> WASM 热点加速原型（in-process ABI）。
 *
 * 为什么走 WASM：
 *   本机没有 MSVC / node.lib / N-API 头文件 / FFI 模块，做不了传统 native addon。
 *   clang64 支持 wasm32 target，生成的 wasm 可被 Node 的 WebAssembly 在进程内
 *   直接实例化调用 —— 零子进程、零外部依赖。这才是可用的 JIT 加速岛。
 *
 * 路线：
 *   1. 用 CLC 把 SeedLang 热点函数编成 C（复用 clc-jit-prototype 的 compileHotRunner）；
 *   2. 严格抽取 `sl_hot` 函数体，白名单 guard：出现任何不支持的符号就拒绝；
 *   3. 配一个极简 shim（SlArray + sl_arr_get_dbl + 导出 wrapper），clang 编 wasm32；
 *   4. Node in-process instantiate，Float64Array 写数组，直接调用。
 *
 * 白名单函数：hot(a: numeric-array, n: double, s: double, t: double) -> double
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { compileHotRunner } = require('./clc-jit-prototype.js');
const { getCompilerFingerprint } = require('../dist/core/compile_cache.js');

const ROOT = path.join(__dirname, '..');
const CACHE_ROOT = path.join(os.tmpdir(), 'seed-clc-jit-wasm-cache');
const CLANG_CANDIDATES = [
  'C:\\msys64\\clang64\\bin\\clang.exe',
  'C:\\Program Files\\LLVM\\bin\\clang.exe',
];

function resolveClang() {
  if (process.env.SEED_WASM_CLANG && fs.existsSync(process.env.SEED_WASM_CLANG)) {
    return process.env.SEED_WASM_CLANG;
  }
  for (const p of CLANG_CANDIDATES) if (fs.existsSync(p)) return p;
  // PATH 兜底
  try {
    const out = execFileSync('where', ['clang.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const first = String(out).split(/\r?\n/)[0].trim();
    if (first && fs.existsSync(first)) return first;
  } catch {}
  return null;
}

/** 用大括号计数抽取函数定义（跳过前向声明）。 */
function extractFunction(cSource, signaturePrefix) {
  const lines = cSource.split(/\r?\n/);
  let defIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(signaturePrefix) && /\)\s*\{/.test(lines[i])) { defIdx = i; break; }
  }
  if (defIdx < 0) throw new Error(`function definition not found: ${signaturePrefix}`);
  let depth = 0;
  const out = [];
  for (let i = defIdx; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    if (depth === 0 && i > defIdx) break;
  }
  return out.join('\n');
}

/**
 * 严格 guard：拒绝已知函数体会引入副作用/外部依赖的形态。
 *
 * 为什么从白名单改成黑名单：CLC 的数组读取会生成编码分派
 * （SL_ENC_I32/I64 + sl_arr_get + __restrict__ 临时指针），形态随编译器演进变化；
 * 白名单会不断误伤正当代码。黑名单聚焦真正危险的东西：
 *   - 分配/IO/系统函数：malloc/free/realloc/printf/fopen/...
 *   - 函数调用白名单：只允许 shim 提供的纯读取函数；
 *   - 嵌套函数定义（`{ double ...(` 形态）—— shim 布局无法容纳；
 *   - 全局写入：函数体里对 sl_ 全局赋值（本白名单函数应只有局部 sl_vN）。
 */
const DANGEROUS_SYMBOLS = new Set([
  'malloc', 'calloc', 'realloc', 'free', 'printf', 'fprintf', 'sprintf',
  'puts', 'fopen', 'fclose', 'fread', 'fwrite', 'exit', 'abort', 'system',
  'sl_str_from_int', 'sl_display_number', 'sl_arr_new', 'sl_arr_push',
  'sl_arr_set', 'sl_release_arr', 'sl_map_get', 'sl_map_set',
]);
/** shim 里真实提供的、函数体可调用的纯函数。 */
const SHIM_CALLS = new Set([
  'sl_arr_get', 'sl_arr_get_dbl', 'sl_arr_get_slow', 'SL_LIKELY',
]);

function guardFunctionBody(fnSrc) {
  const tokens = fnSrc.match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
  const dangerous = [...new Set(tokens.filter((t) => DANGEROUS_SYMBOLS.has(t)))];
  if (dangerous.length) {
    throw new Error(`sl_hot body uses dangerous symbols: ${dangerous.join(', ')}`);
  }
  // 只允许调用 shim 提供的纯读取函数 + 控制流关键字。
  // 跳过第一行：那是函数签名本身（`double sl_hot(...)`），不是调用。
  const bodyLines = fnSrc.split(/\r?\n/).slice(1).join('\n');
  const calls = bodyLines.match(/[A-Za-z_][A-Za-z0-9_]*\s*\(/g) || [];
  const badCalls = [...new Set(calls
    .map((c) => c.replace(/\s*\($/, ''))
    .filter((name) => !SHIM_CALLS.has(name) && !['if', 'for', 'while', 'switch'].includes(name)))];
  if (badCalls.length) {
    throw new Error(`sl_hot body calls unsupported functions: ${badCalls.join(', ')}`);
  }
  if (!/return\s+sl_acc/.test(fnSrc)) {
    throw new Error('sl_hot body shape unexpected (no `return sl_acc`)');
  }
}

/**
 * 生成 wasm 编译单元：shim + 抽取的 CLC 函数 + 导出 wrapper。
 *
 * shim 必须匹配当前 CLC 数组 ABI（tools/clc/sl_runtime.h）：
 *   SlArray { int encoding; union{...}; int len; int cap; int refcount; }
 * JS 侧统一把数组编码为 SL_ENC_F64（=5），所以生成代码里的 I32/I64 快路径
 * 不会命中，走 else 分支的 sl_arr_get —— shim 只需实现数值编码读取。
 */
const SHIM = [
  '#include <stdint.h>',
  // 编码常量值须与 sl_runtime.h 一致；JS 侧统一传 F64，I32/I64 分支不会命中。
  '#define SL_ENC_I32 3',
  '#define SL_ENC_I64 4',
  '#define SL_ENC_F64 5',
  '#define SL_LIKELY(x) __builtin_expect(!!(x), 1)',
  'typedef struct SlArray_s {',
  '  int encoding;',
  '  union { int* i32; long long* i64; double* f64; };',
  '  int len; int cap; int refcount;',
  '} SlArray;',
  // 生成代码 I32/I64 分支直接访问 a->i32 / a->i64；我们传 F64，分支不执行，
  // 但链接仍需这些字段存在（union 已提供）。sl_arr_get 的 F64 快路径：
  'static double sl_arr_get_dbl(SlArray* a, long long i) { return a->f64[i]; }',
  'static double sl_arr_get(SlArray* a, long long i) {',
  '  if (SL_LIKELY(a->encoding == SL_ENC_F64 && i >= 0 && i < a->len)) return a->f64[i];',
  '  return 0.0;',
  '}',
  'static double sl_arr_get_slow(SlArray* a, long long i) {',
  '  if (a->encoding == SL_ENC_F64 && i >= 0 && i < a->len) return a->f64[i];',
  '  return 0.0;',
  '}',
].join('\n');

function buildWasmC(fnSrc) {
  return [
    SHIM,
    '',
    // 关闭 OpenMP pragma 警告（wasm 下 simd pragma 无意义，clang 会忽略）。
    fnSrc.replace(/#pragma omp simd/g, ''),
    '',
    '__attribute__((export_name("seed_hot")))',
    'double seed_hot(uint32_t a_off, int a_len, double n, double s, double t) {',
    '  SlArray arr;',
    '  arr.encoding = SL_ENC_F64;',
    '  arr.f64 = (double*)(uintptr_t)a_off;',
    '  arr.len = a_len; arr.cap = a_len; arr.refcount = 1;',
    '  return sl_hot(&arr, n, s, t);',
    '}',
    '',
  ].join('\n');
}

/**
 * 编译并缓存 wasm 热点模块。
 * 缓存键：源码 + 编译器指纹 + clang 版本 + 生成器版本，任一变化自动失效。
 */
function compileWasmHot(source, seedPath) {
  const clang = resolveClang();
  if (!clang) throw new Error('clang.exe not found; set SEED_WASM_CLANG');

  const fingerprint = crypto.createHash('sha256');
  fingerprint.update('seed-clc-jit-wasm-v2-array-abi');
  fingerprint.update('\u0000');
  fingerprint.update(getCompilerFingerprint());
  fingerprint.update('\u0000');
  fingerprint.update(source);
  fingerprint.update('\u0000');
  try {
    fingerprint.update(execFileSync(clang, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch {}
  const key = fingerprint.digest('hex').slice(0, 24);

  const dir = path.join(CACHE_ROOT, key);
  const wasmPath = path.join(dir, 'hot.wasm');
  const stamp = path.join(dir, 'built.json');
  const force = process.env.SEED_CLC_JIT_FORCE === '1';
  if (!force && fs.existsSync(wasmPath) && fs.existsSync(stamp)) {
    try {
      if (JSON.parse(fs.readFileSync(stamp, 'utf8')).key === key) return loadWasmHot(wasmPath);
    } catch {}
  }

  // 复用 CLC 生成 C（含严格签名检查），再抽取函数体。
  const cc = compileHotRunner(source, seedPath);
  const genC = fs.readFileSync(cc.generatedC, 'utf8');
  const fnSrc = extractFunction(genC, 'double sl_hot(');
  guardFunctionBody(fnSrc);

  fs.mkdirSync(dir, { recursive: true });
  const wasmC = path.join(dir, 'hot.wasm.c');
  fs.writeFileSync(wasmC, buildWasmC(fnSrc), 'utf8');

  try {
    execFileSync(clang, [
      '--target=wasm32', '-O3', '-nostdlib',
      '-Wl,--no-entry', '-Wl,--export=seed_hot', '-Wl,--export-memory',
      '-o', wasmPath, wasmC,
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  } catch (e) {
    try { fs.rmSync(wasmPath, { force: true }); } catch {}
    const diag = (e.stderr || e.stdout || e.message || String(e));
    throw new Error('clang wasm compile failed: ' + String(diag).slice(0, 500));
  }
  fs.writeFileSync(stamp, JSON.stringify({ key, createdAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  return loadWasmHot(wasmPath);
}

/** Node 进程内加载 wasm，返回同步调用函数。 */
function loadWasmHot(wasmPath) {
  const bytes = fs.readFileSync(wasmPath);
  // WebAssembly.Module 是同步构造，instantiate 也有同步重载，避免 async 污染 VM。
  const module = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(module, {});
  const seedHot = instance.exports.seed_hot;
  const memory = instance.exports.memory;
  if (typeof seedHot !== 'function' || !memory) {
    throw new Error('wasm exports missing seed_hot/memory');
  }
  // 数组写到偏移 8（0 留空），用 Float64Array 视图写入线性内存。
  const SLOT = 8;
  function call(a, n, s, t) {
    if (!Array.isArray(a) || a.length === 0) return undefined;
    const view = new Float64Array(memory.buffer, SLOT, a.length);
    for (let i = 0; i < a.length; i++) {
      const v = Number(a[i]);
      if (!Number.isFinite(v)) return undefined;
      view[i] = v;
    }
    const r = seedHot(SLOT, a.length, n, s, t);
    return Number.isFinite(r) ? r : undefined;
  }
  return { call, wasmPath, module, instance };
}

function readExpect(source) {
  const m = source.match(/^\s*\/\/\s*EXPECT:\s*([-+0-9.eE]+)\s*$/m);
  return m ? Number(m[1]) : null;
}

function main() {
  const seedArg = process.argv[2];
  if (!seedArg) {
    console.error('usage: node tools/clc-jit-wasm.js <seed-file> [--reps N]');
    process.exit(2);
  }
  const repsIdx = process.argv.indexOf('--reps');
  const reps = repsIdx >= 0 ? Math.max(1, Number(process.argv[repsIdx + 1]) || 1) : 1;
  const seedPath = path.resolve(ROOT, seedArg);
  const source = fs.readFileSync(seedPath, 'utf8');
  const expected = readExpect(source);
  const a = [1, 2, 3, 4, 5];

  try {
    const t0 = Date.now();
    const wasm = compileWasmHot(source, seedPath);
    const compileMs = Date.now() - t0;
    const t1 = Date.now();
    let r = 0;
    for (let k = 0; k < reps; k++) r += wasm.call(a, 5, 2, 0.5);
    const callMs = Date.now() - t1;
    console.log(`[clc-jit-wasm] wasm=${path.basename(wasm.wasmPath)}`);
    console.log(`[clc-jit-wasm] compile=${compileMs}ms  ${reps} calls=${callMs}ms  result=${r}`);
    if (expected !== null) {
      const want = expected * reps;
      if (r !== want) throw new Error(`result ${r} != expected ${want}`);
      console.log('[clc-jit-wasm] PASS');
    }
  } catch (e) {
    console.error('[clc-jit-wasm] FAIL: ' + (e && e.message ? e.message : String(e)));
    process.exit(1);
  }
}

module.exports = { compileWasmHot, loadWasmHot, extractFunction, guardFunctionBody, buildWasmC, resolveClang };
if (require.main === module) main();
