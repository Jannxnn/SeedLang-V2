'use strict';

/**
 * 函数级 CLC-JIT 的 VM 接入点（阶段 2，in-process WASM ABI）。
 *
 * 为什么是 WASM：
 *   本机没有 MSVC / node.lib / N-API 头文件 / FFI；子进程 runner 每次调用
 *   spawn 一次（实测 1000 次 = 107s），不可用。CLC 生成的热点函数可被 clang
 *   编成 wasm32，由 Node 的 WebAssembly 在进程内同步调用 —— 零子进程。
 *
 * 语义安全边界：
 *   - 白名单纯函数 hot(a: numeric-array, n, s, t) -> double，无副作用、不碰全局；
 *   - 源码必须显式写 `// @clc-jit hot` 才启用；
 *   - 参数 guard 失败 / 编译失败 / wasm 异常，一律返回 undefined，
 *     让 run_fast 退回原字节码路径；
 *   - 一次 wasm 异常永久关闭 hook，绝不让偶发错误变成语义分歧。
 *
 * 编译时机（2026-11-29 修正）：
 *   一次性 wasm 编译成本约 200ms（缓存命中）/ 3.7s（冷）。安装阶段无条件编译
 *   会让只调用 hot 一两次的脚本白白付这笔钱（实测端到端 642ms -> 845ms）。
 *   因此改成 lazy：安装阶段只记录 directive 和源码路径，等 run_fast 真的看到
 *   hot 函数调用、且调用次数达到阈值时才编译。短脚本不受惩罚。
 *
 * 开关：SEED_CLC_JIT=1（正式）或 SEED_CLC_JIT_DEMO=1（兼容旧门禁脚本）。
 */
const fs = require('fs');
const path = require('path');

function enabled() {
  return process.env.SEED_CLC_JIT === '1' || process.env.SEED_CLC_JIT_DEMO === '1';
}

function verbose() {
  return process.env.SEED_CLC_JIT_VERBOSE === '1';
}

function findClosure(vm, name) {
  const idx = vm._globalNameIdx && typeof vm._globalNameIdx.get === 'function'
    ? vm._globalNameIdx.get(name)
    : -1;
  const v = typeof idx === 'number' && idx >= 0 ? vm._globalVals?.[idx] : vm.globals?.[name];
  return v && v._type === 'closure' ? v : null;
}

function makeWasmNative(fn, getWasm) {
  const threshold = Math.max(1, Number(process.env.SEED_CLC_JIT_THRESHOLD || '4') || 4);
  let calls = 0;
  let loggedNative = false;
  let nativeCalls = 0;
  let wasmMod = null;

  return function clcNative(a, n, s, t) {
    calls++;
    if (calls < threshold) return undefined;
    // 参数 guard：只接受数值数组 + 三个有限 number。
    if (!Array.isArray(a) || a.length === 0) return undefined;
    if (typeof n !== 'number' || typeof s !== 'number' || typeof t !== 'number') return undefined;
    if (!Number.isFinite(n) || !Number.isFinite(s) || !Number.isFinite(t)) return undefined;

    // lazy 编译：只在函数真的被调用到阈值后才付编译成本。
    if (!wasmMod) {
      try {
        wasmMod = getWasm();
      } catch (e) {
        fn._clcNative = null;
        if (verbose()) console.error(`[clc-jit] compile failed: ${e && e.message ? e.message : String(e)}`);
        return undefined;
      }
      if (!wasmMod) return undefined;
    }

    try {
      if (verbose() && !loggedNative) {
        loggedNative = true;
        console.error(`[clc-jit] first wasm call after ${calls} VM calls`);
      }
      const value = wasmMod.call(a, n, s, t);
      if (value === undefined) return undefined; // wasm 内部 guard 失败
      nativeCalls++;
      if (verbose() && nativeCalls === 1) {
        console.error('[clc-jit] wasm fast path active (in-process)');
      }
      return value;
    } catch (e) {
      // 一次 wasm 异常就永久退回：JIT 不能把偶发错误变成语义分歧。
      fn._clcNative = null;
      if (verbose()) {
        console.error(`[clc-jit] deopt: ${e && e.message ? e.message : String(e)}`);
      }
      return undefined;
    }
  };
}

/**
 * 函数对象是在字节码执行到函数定义时才创建的，所以安装阶段不能直接找到 hot；
 * 改为在 run_fast 的调用点首次看到 hot 时再绑定 lazy wrapper。
 */
function ensureClcNative(vm, fn) {
  if (!vm._clcJitPending || !fn || fn._clcJitBound) return;
  const name = fn._funcRef?.name || fn._name || fn.name;
  if (name !== 'hot') return;
  fn._clcJitBound = true;

  // getWasm 延迟到真正调用阈值时才执行，这里只闭包捕获必要状态。
  const getWasm = () => {
    if (vm._clcJitWasm) return vm._clcJitWasm;
    if (!vm._clcJitSource || !vm._clcJitSourcePath) return null;
    let tool;
    try {
      tool = require('../../../tools/clc-jit-wasm.js');
    } catch (e) {
      if (verbose()) console.error(`[clc-jit] tool load failed: ${e && e.message ? e.message : String(e)}`);
      return null;
    }
    const mod = tool.compileWasmHot(vm._clcJitSource, vm._clcJitSourcePath);
    vm._clcJitWasm = mod;
    if (verbose()) console.error(`[clc-jit] installed wasm module (${path.basename(mod.wasmPath)})`);
    return mod;
  };

  fn._clcNative = makeWasmNative(fn, getWasm);
  if (verbose()) console.error('[clc-jit] bound hot function (lazy wasm)');
}

function maybeInstall(vm) {
  if (verbose()) {
    console.error(`[clc-jit] maybeInstall enabled=${enabled()} installed=${vm._clcJitInstalled} source=${vm._sourcePath}`);
  }
  if (!enabled() || vm._clcJitInstalled) return;
  vm._clcJitInstalled = true;

  const sourcePath = vm._sourcePath;
  if (!sourcePath || !fs.existsSync(sourcePath)) return;
  const source = fs.readFileSync(sourcePath, 'utf8');
  const hasDirective = /@clc-jit\s+hot\b/.test(source);
  if (verbose()) console.error(`[clc-jit] directive=${hasDirective}`);
  if (!hasDirective) return;

  // 只记录待编译状态；真正的 wasm 编译推迟到 hot 被调到阈值时（见 makeWasmNative）。
  vm._clcJitPending = true;
  vm._clcJitSource = source;
  vm._clcJitSourcePath = sourcePath;
  if (verbose()) console.error('[clc-jit] marked pending (lazy compile on hot threshold)');
}

module.exports = { maybeInstall, ensureClcNative, enabled };
