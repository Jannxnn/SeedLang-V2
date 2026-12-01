#!/usr/bin/env node
/**
 * VM 自举门禁：验证 SeedLang 实现的 builtins 在 VM 里真实生效且行为一致。
 *
 * 覆盖 34 个 builtin / 10 个 seed 文件：
 *   1. clamp（extras.js）+ sign / hypot（新增）—— 含 NaN/Infinity 边界；
 *   2. abs / pow / sqrt / atan2 / sin / cos / log / log2 / log10 / exp（core.js）；
 *   3. sum / avg（collection.js）—— 种子里用循环 + 数组下标，不是公式包装；
 *   4. isNumber / isNaN / isString / isBoolean —— 类型判定必须走 'exact' ABI，
 *      否则 undefined 被填成 0 会让 isNumber(undefined) 假绿；
 *   5. toNumber / int / float / num / toInt / toFloat / number / bool —— parseFloat
 *      与 Number 口径不同（"12px" / "" / Infinity），逐字对齐；
 *   6. upper / lower / trim / trimStart / trimEnd —— 'str' ABI 的 String(v ?? '')；
 *   7. unique / zip —— 数组返回值，用 deepEqual 比对（NaN/对象键/-0）；
 *   8. 直接比对桥接层原始返回值（避开 print 显示归一），含 Object.is 对 NaN/-0 判定；
 *   9. VM 端到端脚本 + 诊断日志，证明加载的是 seed 文件而非 JS 版。
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

// JS 参考实现：逐条抄自被替换的 JS builtin，而不是"标准数学定义"，
// 否则缺省值和 NaN 口径会与真实语义脱钩。
const JS_REF = {
  clamp: ([v, lo, hi]) => {
    const nv = Number(v) || 0, nlo = Number(lo) || 0, nhi = Number(hi) || 0;
    return Math.min(Math.max(nv, nlo), nhi);
  },
  sign: ([v]) => {
    const x = Number.isNaN(Number(v)) ? 0 : Number(v);
    return x < 0 ? -1 : (x > 0 ? 1 : 0);
  },
  hypot: ([a, b]) => {
    const x = Number.isNaN(Number(a)) ? 0 : Number(a);
    const y = Number.isNaN(Number(b)) ? 0 : Number(b);
    return Math.sqrt(x * x + y * y);
  },
  abs: ([x]) => Math.abs(x ?? 0),
  pow: ([a, b]) => Math.pow(a ?? 0, b ?? 0),
  sqrt: ([x]) => Math.sqrt(x ?? 0),
  atan2: ([a, b]) => Math.atan2(a ?? 0, b ?? 0),
  sin: ([x]) => Math.sin(x ?? 0),
  cos: ([x]) => Math.cos(x ?? 0),
  log: ([x]) => Math.log(x ?? 1),
  log2: ([x]) => Math.log2(x ?? 1),
  log10: ([x]) => Math.log10(x ?? 1),
  exp: ([x]) => Math.exp(x ?? 0),
  sum: ([arr]) => {
    const a = arr ?? [];
    if (!Array.isArray(a)) return 0;
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Number(a[i]) || 0;
    return s;
  },
  avg: ([arr]) => {
    const a = arr ?? [];
    if (!Array.isArray(a) || a.length === 0) return 0;
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Number(a[i]) || 0;
    return s / a.length;
  },

  // collection.js:312-320 —— isNaN 是 Number.isNaN，不是全局 isNaN
  isNumber: ([v]) => typeof v === 'number' && !isNaN(v),
  isNaN: ([v]) => Number.isNaN(v),
  isString: ([v]) => typeof v === 'string',
  isBoolean: ([v]) => typeof v === 'boolean',

  // collection.js:312,335,336,338,321,329 + data.js:58-59
  toNumber: ([v]) => parseFloat(v) || 0,
  int: ([v]) => parseInt(v) || 0,
  float: ([v]) => parseFloat(v) || 0,
  num: ([v]) => parseFloat(v) || 0,
  toInt: ([v]) => parseInt(v) || 0,
  toFloat: ([v]) => parseFloat(v) || 0,
  number: ([v]) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'string') return parseFloat(v) || 0;
    return 0;
  },
  bool: ([v]) => {
    if (v === null || v === undefined || v === 0 || v === '' || v === false) return false;
    if (Array.isArray(v) && v.length === 0) return false;
    return true;
  },

  // core.js:28-30,77-78
  upper: ([s]) => String(s ?? '').toUpperCase(),
  lower: ([s]) => String(s ?? '').toLowerCase(),
  trim: ([s]) => String(s ?? '').trim(),
  trimStart: ([s]) => String(s ?? '').trimStart(),
  trimEnd: ([s]) => String(s ?? '').trimEnd(),

  // collection.js:476-486,501-509
  unique: ([arr]) => {
    const a = arr ?? [];
    if (!Array.isArray(a)) return a;
    const seen = new Set();
    const result = [];
    for (const item of a) {
      const key = typeof item === 'object' && item !== null ? JSON.stringify(item) : item;
      if (!seen.has(key)) { seen.add(key); result.push(item); }
    }
    return result;
  },
  zip: ([x, y]) => {
    const a = x ?? [];
    const b = y ?? [];
    if (!Array.isArray(a) || !Array.isArray(b)) return [];
    const len = Math.min(a.length, b.length);
    const result = [];
    for (let i = 0; i < len; i++) result.push([a[i], b[i]]);
    return result;
  },
};

const CASES = {
  clamp: [
    [15, 0, 10], [-3, 0, 10], [5, 0, 10], [7.5, 2.2, 6.6],
    [-100, -50, -20], [1, 5, 5], [0, 0, 0],
    [NaN, 0, 10], [Infinity, 0, 10], [-Infinity, 0, 10], [NaN, NaN, NaN],
  ],
  sign: [[-3.5], [0], [7], [-0.0001], [1e-9], [NaN], [Infinity], [-Infinity]],
  hypot: [[3, 4], [5, 12], [0, 0], [-3, -4], [1, 1], [NaN, 3], [Infinity, 1]],
  abs: [[-3.5], [0], [7], ['5'], [null], [NaN], [Infinity], [-Infinity], []],
  pow: [[2, 10], [-2, 3], [2, -1], [0, 0], ['2', '3'], [NaN, 2], [Infinity, 0], [2]],
  sqrt: [[9], [2], [0], [-1], [NaN], [Infinity], []],
  atan2: [[1, 1], [0, 0], [-1, 0], [NaN, 1], [1], []],
  sin: [[0], [Math.PI / 2], [NaN], [Infinity], []],
  cos: [[0], [Math.PI], [NaN], []],
  log: [[Math.E], [1], [0], [-1], [NaN], []],
  log2: [[8], [1], [0], []],
  log10: [[100], [1], [0], []],
  exp: [[0], [1], [-Infinity], [NaN], []],
  sum: [[[1, 2, 3]], [[]], [[1, '2', null, NaN, Infinity]], ['123'], [42], [null], [undefined], [[-0]]],
  avg: [[[1, 2, 3]], [[]], ['123'], [42], [[1, NaN, 2]], [[-5, 5]], [undefined]],

  isNumber: [[1], [-0], [NaN], [Infinity], ['3'], [null], [true], [undefined], []],
  isNaN: [[NaN], [0], ['abc'], [null], [undefined], [Infinity], []],
  isString: [['abc'], [''], [1], [null], [undefined], [true], []],
  isBoolean: [[true], [false], [0], [1], ['true'], [null], [undefined], []],

  toNumber: [['12.5'], ['12px'], [''], [null], [undefined], [NaN], [Infinity], ['0x10'], [[]], [[1, 2]]],
  int: [['42'], ['42px'], ['3.9'], [''], [null], [undefined], [-3.9], ['0x10']],
  float: [['12.5'], ['12px'], [''], [null], [undefined], [NaN], [Infinity], ['0x10']],
  num: [['17'], ['NaN'], [''], [null], [undefined], [Infinity], [42]],
  toInt: [['42'], ['42px'], ['3.9'], [''], [null], [undefined], [-3.9]],
  toFloat: [['12.5'], ['12px'], [''], [null], [undefined], [NaN], [Infinity]],
  number: [[5], [NaN], [Infinity], ['17'], ['NaN'], [''], [null], [true], [[]], [undefined]],
  bool: [[0], [1], [-0], [''], ['x'], [false], [true], [null], [undefined], [[]], [[1]], [[0]], []],

  upper: [['abc'], ['aB c'], [null], [undefined], [123], [''], []],
  lower: [['ABC'], ['aB c'], [null], [undefined], [123], [''], []],
  trim: [['  hi \n'], ['\t a b \t'], [null], [undefined], [123], [''], ['  ']],
  trimStart: [['  hi  '], ['\t a b \t'], [null], [undefined], [123], [''], ['  ']],
  trimEnd: [['  hi  '], ['\t a b \t'], [null], [undefined], [123], [''], ['  ']],

  unique: [
    [[1, 2, 2, 3, 1]], [[]], [[1, 1, NaN, NaN]], [['a', 'b', 'a']],
    [[{ a: 1 }, { a: 1 }, { b: 2 }]], [[-0, 0]], ['123'], [42], [null], [undefined],
  ],
  zip: [
    [[1, 2], ['a', 'b', 'c']], [[], []], [[1], []], [[1, 2, 3], ['x']],
    ['abc', [1]], [42, [1]], [null, null], [undefined, undefined],
  ],
};

const EXPECTED_NAMES = [
  'abs', 'atan2', 'avg', 'bool', 'clamp', 'cos', 'exp', 'float', 'hypot', 'int',
  'isBoolean', 'isNaN', 'isNumber', 'isString', 'log', 'log10', 'log2', 'lower',
  'num', 'number', 'pow', 'sign', 'sin', 'sqrt', 'sum', 'toFloat', 'toInt',
  'toNumber', 'trim', 'trimEnd', 'trimStart', 'unique', 'upper', 'zip',
];

function runVm(seedPath, env, allowFail) {
  const r = spawnSync(process.execPath, [CLI, '--vm', seedPath], {
    cwd: ROOT,
    env: { ...process.env, ...(env || {}) },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  });
  if (r.status !== 0 && !allowFail) throw new Error(`VM exited ${r.status}: ${r.stderr || r.stdout}`);
  return {
    lines: String(r.stdout).trim().split(/\r?\n/).map(s => s.trim()).filter((s) => s && !s.startsWith('[VM Mode]')),
    stderr: String(r.stderr || ''),
  };
}

// 数组类 builtin 返回引用，Object.is 不够用；递归比对并保留 NaN/-0 口径。
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (a && b && typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function fmt(v) {
  if (Number.isNaN(v)) return 'NaN';
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return '[' + v.map(fmt).join(', ') + ']';
  return JSON.stringify(v) === undefined ? String(v) : JSON.stringify(v);
}

function main() {
  const fs = require('fs');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-seed-builtins-'));
  let failed = 0;
  let total = 0;

  try {
    // 1) 直接通过桥接层验证原始数值（最严格，避开 print 的显示归一）
    process.env.SEED_VM_SEED_BUILTINS = 'all';
    const bridge = require(path.join(ROOT, 'src', 'runtime', 'vm', 'builtins', 'seed_builtins.js'));
    const builtins = bridge.createSeedBuiltins();
    const loaded = Object.keys(builtins).sort();
    total++;
    if (JSON.stringify(loaded) !== JSON.stringify(EXPECTED_NAMES)) {
      console.error(`  FAIL: seed builtins loaded = ${loaded.join(',')} (期望 ${EXPECTED_NAMES.join(',')})`);
      failed++;
    }

    for (const [name, cases] of Object.entries(CASES)) {
      if (typeof builtins[name] !== 'function') {
        console.error(`  FAIL: builtin ${name} 未加载`);
        failed += cases.length;
        total += cases.length;
        continue;
      }
      for (const c of cases) {
        total++;
        const got = builtins[name](c);
        const want = JS_REF[name](c);
        const ok = deepEqual(got, want);
        if (!ok) {
          console.error(`  FAIL ${name}(${c.map(fmt).join(',')}): seed=${fmt(got)} js=${fmt(want)}`);
          failed++;
        }
      }
    }

    // 2) VM 端到端：真实脚本里横跨三个 seed 文件调用 builtin
    const seedSrc = [
      'print(clamp(15 0 10))',
      'print(sign(-3.5))',
      'print(hypot(3.0 4.0))',
      'print(abs(-3.5))',
      'print(pow(2.0 10.0))',
      'print(sqrt(9.0))',
      'print(atan2(1.0 1.0))',
      'print(log2(8.0))',
      'print(sum([1 2 3]))',
      'print(avg([1 2 3 4]))',
      'print(upper("aB c"))',
      'print(trim("  hi  "))',
      'print(isNumber(3.0))',
      'print(isNaN(sqrt(-1.0)))',
      'print(int("12px"))',
      'print(number("17"))',
      'print(bool([]))',
      'print(zip([1 2] ["a" "b"]))',
      'print(unique([1 2 2 3]))',
      '',
    ].join('\n');
    const seedPath = path.join(tmp, 'multi.seed');
    fs.writeFileSync(seedPath, seedSrc, 'utf8');
    const vmRun = runVm(seedPath, {
      SEED_VM_SEED_BUILTINS: 'all',
      SEED_VM_SEED_BUILTINS_VERBOSE: '1',
    });
    total++;
    const wantVm = [
      '10', '-1', '5', '3.5', '1024', '3', '0.7853981633974483', '3', '6', '2.5',
      'AB C', 'hi', 'true', 'true', '12', '17', 'false', '[[1, a], [2, b]]', '[1, 2, 3]',
    ];
    if (JSON.stringify(vmRun.lines) !== JSON.stringify(wantVm)) {
      console.error(`  FAIL VM 端到端: got=${vmRun.lines.join(' ')} want=${wantVm.join(' ')}`);
      failed++;
    }
    // 3) 诊断日志：每个启用的 seed 文件都被编译，每个 builtin 都标注来源
    const touchedFiles = new Set();
    for (const name of EXPECTED_NAMES) {
      total++;
      const file = bridge.REGISTRY[name].file;
      touchedFiles.add(file);
      if (!vmRun.stderr.includes(`${name} <- ${file}`)) {
        console.error(`  FAIL: 未证明 ${name} 加载自 ${file}`);
        failed++;
      }
    }
    total++;
    if (touchedFiles.size !== 10) {
      console.error(`  FAIL: 期望 10 个 seed 文件，实际 ${touchedFiles.size}`);
      failed++;
    }

    // 4) opt-in 反证：默认关闭时新 builtin 不能凭空出现
    const off = runVm(seedPath, { SEED_VM_SEED_BUILTINS: '' }, true);
    total++;
    if (!/Undefined variable|undefined/i.test(off.stderr)) {
      console.error('  FAIL: 默认关闭时未观察到未定义变量错误');
      failed++;
    }

    if (failed) {
      console.error(`\n  RESULT: ${failed}/${total} FAILED`);
      process.exit(1);
    }
    console.log(`  RESULT: ${total}/${total} PASS`);
    console.log('  34 个 SeedLang builtins 在 VM 中生效，与 JS 参考逐例一致（含 NaN/Infinity/-0、类型判定与字符串/数组返回值）。');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

main();
