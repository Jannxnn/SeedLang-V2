'use strict';
/**
 * VM 自举试点（Phase 4）：用 SeedLang 源码实现的 builtins。
 *
 * 目标：证明"VM 的一部分可以由 SeedLang 自己实现，并在 VM 里真实生效"。
 * 路线：SeedLang 源码 -> compileToJS -> JS 函数 -> 包装成 VM builtin ABI(args[])。
 *
 * 这不是性能优化（JS 版一样快），是**自举能力**验证：
 *   - 实现源码是 .seed，不是 .js；
 *   - 通过开关可切到 SeedLang 版，与 JS 版逐例对照；
 *   - 行为一致才能替换，符合拆分计划的强约束"先保持行为一致，再追求性能"。
 *
 * 当前覆盖（34 项，分 10 个 seed 文件）：
 *   clamp / sign / hypot（extras.js + 新增）
 *   abs / pow / sqrt / atan2 / sin / cos / log / log2 / log10 / exp（core.js 数学）
 *   sum / avg（collection.js 数组统计，含循环与下标）
 *   isNumber / isNaN / isString / isBoolean（collection.js 类型判定）
 *   toNumber / int / float / num / toInt / toFloat / number / bool（数值转换）
 *   upper / lower / trim / trimStart / trimEnd（core.js 字符串）
 *   unique / zip（collection.js 数组，Set 语义与嵌套数组）
 * 开关：SEED_VM_SEED_BUILTINS=clamp,sum,... 或 =all；默认关闭。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..', '..');
const SEED_DIR = path.join(ROOT, 'selfhost', 'vm');

/**
 * 每个 seed builtin：seed 源文件 + seed 函数名 + 期望参数个数。
 * params 是 ABI 层类型归一（VM 的 JS 值 -> SeedLang 函数形参）：
 *   'raw'   原值透传，缺失填 defaults[i]（默认 0）；对应 core.js 的 `x ?? 0`
 *   'exact' 严格透传，连 null/undefined 也不归一；类型判定必须用这个模式
 *   'num'   Number(x) || 0；对应 extras.js 的数值口径
 *   'array' 非数组归 []；让 seed 函数可以放心用 len/下标
 *   'str'   String(x ?? '')；对应 core.js 的字符串口径（不许出现 "null"）
 * 多个 builtin 可共用同一 seed 文件，编译结果按文件缓存。
 */
const REGISTRY = {
  clamp: { file: 'clamp.seed', fn: 'clampSeed', arity: 3 },
  sign: { file: 'sign.seed', fn: 'signSeed', arity: 1 },
  hypot: { file: 'hypot.seed', fn: 'hypotSeed', arity: 2 },
  abs: { file: 'math_basic.seed', fn: 'absSeed', arity: 1 },
  pow: { file: 'math_basic.seed', fn: 'powSeed', arity: 2 },
  sqrt: { file: 'math_basic.seed', fn: 'sqrtSeed', arity: 1 },
  atan2: { file: 'math_basic.seed', fn: 'atan2Seed', arity: 2 },
  sin: { file: 'math_basic.seed', fn: 'sinSeed', arity: 1 },
  cos: { file: 'math_basic.seed', fn: 'cosSeed', arity: 1 },
  log: { file: 'math_log.seed', fn: 'logSeed', arity: 1, defaults: [1] },
  log2: { file: 'math_log.seed', fn: 'log2Seed', arity: 1, defaults: [1] },
  log10: { file: 'math_log.seed', fn: 'log10Seed', arity: 1, defaults: [1] },
  exp: { file: 'math_log.seed', fn: 'expSeed', arity: 1 },
  sum: { file: 'sum_avg.seed', fn: 'sumSeed', arity: 1, params: ['array'] },
  avg: { file: 'sum_avg.seed', fn: 'avgSeed', arity: 1, params: ['array'] },

  // 类型判定：必须保留原始 JS 类型，不能走 'num'/'str' 归一。
  isNumber: { file: 'predicates.seed', fn: 'isNumberSeed', arity: 1, params: ['exact'] },
  isNaN: { file: 'predicates.seed', fn: 'isNaNSeed', arity: 1, params: ['exact'] },
  isString: { file: 'predicates.seed', fn: 'isStringSeed', arity: 1, params: ['exact'] },
  isBoolean: { file: 'predicates.seed', fn: 'isBooleanSeed', arity: 1, params: ['exact'] },

  // 数值转换：parseFloat/parseInt 口径，NaN 归 0 由 seed 里的 || 完成。
  toNumber: { file: 'conversions.seed', fn: 'toNumberSeed', arity: 1 },
  int: { file: 'conversions.seed', fn: 'intSeed', arity: 1 },
  float: { file: 'conversions.seed', fn: 'floatSeed', arity: 1 },
  num: { file: 'conversions.seed', fn: 'numSeed', arity: 1 },
  toInt: { file: 'conversions.seed', fn: 'toIntSeed', arity: 1 },
  toFloat: { file: 'conversions.seed', fn: 'toFloatSeed', arity: 1 },
  number: { file: 'conversions.seed', fn: 'numberSeed', arity: 1 },
  bool: { file: 'conversions.seed', fn: 'boolSeed', arity: 1 },

  // 字符串：'str' 在桥接层完成 String(v ?? '')，与 JS 参考同口径。
  upper: { file: 'strings.seed', fn: 'upperSeed', arity: 1, params: ['str'] },
  lower: { file: 'strings.seed', fn: 'lowerSeed', arity: 1, params: ['str'] },
  trim: { file: 'strings.seed', fn: 'trimSeed', arity: 1, params: ['str'] },
  trimStart: { file: 'strings.seed', fn: 'trimStartSeed', arity: 1, params: ['str'] },
  trimEnd: { file: 'strings.seed', fn: 'trimEndSeed', arity: 1, params: ['str'] },

  // 数组：unique 必须保留非数组原值，故用 'raw' + defaults:[[]] 对齐 `args[0] ?? []`。
  unique: { file: 'collections.seed', fn: 'uniqueSeed', arity: 1, defaults: [[]] },
  zip: { file: 'collections.seed', fn: 'zipSeed', arity: 2, params: ['array', 'array'] },
};

let cache = null;
let fileCache = null;

function coerceArg(v, mode, def) {
  if (mode === 'exact') return v;
  if (mode === 'array') return Array.isArray(v) ? v : [];
  if (mode === 'num') return Number(v ?? def) || 0;
  // core.js 字符串 builtin 的口径是 String(args[0] ?? '')。
  // 先 ?? '' 再 String：String(null)/String(undefined) 会变成 "null"/"undefined"，
  // 与 JS 参考的 '' 不一致。
  if (mode === 'str') return String(v ?? '');
  return v ?? def;
}

function enabledFor(name) {
  const sw = process.env.SEED_VM_SEED_BUILTINS || '';
  return sw === 'all' || sw.split(',').map((s) => s.trim()).includes(name);
}

/**
 * 加载并编译所有已启用的 seed builtins。
 * 返回 { name: (args) => value }，未启用或失败的名字不出现。
 */
function createSeedBuiltins() {
  if (cache) return cache;
  cache = {};
  fileCache = new Map();
  const active = Object.keys(REGISTRY).filter(enabledFor);
  if (active.length === 0) return cache;

  // 延迟 require：普通 VM 启动不触碰 JS 编译器。
  let compileToJS;
  try {
    compileToJS = require(path.join(ROOT, 'dist', 'cli', 'js_compiler.js')).compileToJS;
  } catch (e) {
    if (process.env.SEED_VM_SEED_BUILTINS_VERBOSE === '1') {
      console.error(`[seed-builtins] js_compiler load failed: ${e.message}`);
    }
    return cache;
  }

  // 一个 seed 文件可能导出多个 builtin（如 math_basic.seed 导出 6 个），
  // 一次编译后统一取出，避免同文件重复走 compileToJS。
  const fnsByFile = new Map();
  for (const spec of Object.values(REGISTRY)) {
    if (!fnsByFile.has(spec.file)) fnsByFile.set(spec.file, new Set());
    fnsByFile.get(spec.file).add(spec.fn);
  }

  for (const name of active) {
    const spec = REGISTRY[name];
    try {
      let fns = fileCache.get(spec.file);
      if (!fns) {
        const seedPath = path.join(SEED_DIR, spec.file);
        const source = fs.readFileSync(seedPath, 'utf8');
        const jsCode = compileToJS(source, {});
        const names = Array.from(fnsByFile.get(spec.file));
        const exports = names
          .map((n) => `${n}: typeof ${n} === 'function' ? ${n} : null`)
          .join(', ');
        // 用 new Function 在隔离作用域求值，只暴露 seed 编译产物。
        // 产物是纯函数，无副作用、无 IO；source 来自仓库内固定文件。
        fns = new Function(jsCode + `\nreturn { ${exports} };`);
        fns = fns();
        fileCache.set(spec.file, fns);
        if (process.env.SEED_VM_SEED_BUILTINS_VERBOSE === '1') {
          console.error(`[seed-builtins] compiled ${spec.file} -> ${names.join(',')}`);
        }
      }
      const fn = fns[spec.fn];
      if (typeof fn !== 'function') throw new Error(`seed function ${spec.fn} not found in compiled JS`);
      // SeedLang -> JS 的参数是位参；VM builtin ABI 是 args[]。做一层适配。
      cache[name] = (args) => {
        const a = Array.isArray(args) ? args : [];
        const p = [];
        for (let i = 0; i < spec.arity; i++) {
          const def = spec.defaults && i < spec.defaults.length ? spec.defaults[i] : 0;
          const mode = spec.params && spec.params[i] ? spec.params[i] : 'raw';
          p.push(coerceArg(a[i], mode, def));
        }
        return fn(...p);
      };
      if (process.env.SEED_VM_SEED_BUILTINS_VERBOSE === '1') {
        console.error(`[seed-builtins] ${name} <- ${spec.file} (${spec.fn})`);
      }
    } catch (e) {
      // 编译失败不能静默降级成错结果：这里让该 builtin 缺席，由调用方按未定义处理；
      // 同时用诊断输出暴露失败，避免"假绿"。
      if (process.env.SEED_VM_SEED_BUILTINS_VERBOSE === '1') {
        console.error(`[seed-builtins] FAIL ${name}: ${e && e.message ? e.message : String(e)}`);
      }
    }
  }
  return cache;
}

module.exports = { createSeedBuiltins, enabledFor, REGISTRY };
