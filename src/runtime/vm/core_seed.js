'use strict';
/**
 * Phase 4 任务 C（core 层）的种子桥接。
 *
 * 与 `compiler_seed.js` 同型：默认全关，开关打开才编译种子并替换 JS 实现。
 * 区别是 core 层的目标不是 Compiler 的方法，而是 `run_full` / `run_fast` 依赖的
 * **纯逻辑模块导出函数**（`value_ops` / `object_key_safety` / `frame_limits` …）。
 *
 * 为什么只挑这几个：`tools/probe-core-modules.js` 量过 65 个导出函数，35 个可达，
 * 但绝大多数要么是 3 行守卫（`ensureOperandHeadroom` 950 万次），要么是宿主对象
 * 记账（`resolveCallCvArr` 789K 次全是 `_cvArr` / `frameCache`），要么依赖 JS 专有
 * 语义（`charCodeAt` / `String()` / 数组展开 / 异常）。详见
 * `docs/VM_BOOTSTRAP_HANDOFF.md` 任务 C 专节。
 *
 * 开关 `SEED_VM_CORE_SEED=1|all|value-equals`
 *   1 / all          全开
 *   value-equals     只替换 value_ops.seedEquals
 *   空               全关，返回的对象各字段都是 null，调用方走原 JS 实现。
 *
 * `force=true` 供门禁在进程内强制取种子实现，用于和 JS 版逐例比对。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const SEED_DIR = path.join(ROOT, 'selfhost', 'vm');

let cachedValueEquals = null;

function switchMode() {
  return process.env.SEED_VM_CORE_SEED || '';
}

function verbose() {
  return process.env.SEED_VM_CORE_SEED_VERBOSE === '1';
}

function loadJsCompiler() {
  try {
    return require(path.join(ROOT, 'dist', 'cli', 'js_compiler.js')).compileToJS;
  } catch (e) {
    if (verbose()) console.error(`[seed-core] js_compiler load failed: ${e.message}`);
    return null;
  }
}

function createSeedCore(force) {
  const mode = force === true ? 'all' : switchMode();
  const wantValueEquals = mode === '1' || mode === 'all' || mode === 'value-equals';
  const result = { seedEquals: null };
  if (!wantValueEquals) return result;

  const compileToJS = loadJsCompiler();
  if (!compileToJS) return result;

  if (wantValueEquals) {
    if (!cachedValueEquals) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'value_equals.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof seedEqualsSeed === "function" ? seedEqualsSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function seedEqualsSeed not found');
        cachedValueEquals = { seedEquals: (a, b) => fn(a, b) };
        if (verbose()) console.error('[seed-core] value_equals.seed -> value_ops.seedEquals');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-core] value_equals FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedValueEquals) Object.assign(result, cachedValueEquals);
  }

  return result;
}

module.exports = { createSeedCore };
