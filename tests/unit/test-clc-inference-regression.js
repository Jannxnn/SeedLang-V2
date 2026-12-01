#!/usr/bin/env node
/**
 * CLC 类型/作用域推断回归：只检查**生成的 C**，不需要 gcc，毫秒级。
 *
 * 覆盖 2026-11-16 修掉的三类缺陷：
 *  1. 只由形参比较 + return 的函数，返回类型被推成 long long → 浮点被截断
 *     （fmin(1.5, 2.5) == 1）。
 *  2. 嵌套数组字面量 `[[1.5 2.5] ...]` 的元素读取走整数访问器 → 1.5 变 1。
 *  3. 顶层 while 把全局提升成 _wl_ 本地副本，循环体里的函数读到旧值
 *     （HUD 数字不刷新）。
 */
const { compileToC } = require('../../dist/cli.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    const r = fn();
    if (r === true) {
      passed++;
      console.log('[PASS] ' + name);
    } else {
      failed++;
      console.log('[FAIL] ' + name + ': ' + r);
    }
  } catch (e) {
    failed++;
    console.log('[FAIL] ' + name + ': ' + (e && e.message ? e.message : String(e)));
  }
}

function compile(src) {
  return compileToC(src, { sourcePath: 'regression.seed' });
}

test('float-return helper keeps double signature', () => {
  const c = compile([
    'fn fmin(a b) {',
    '    if a < b { return a }',
    '    return b',
    '}',
    'print(fmin(1.5 2.5))',
  ].join('\n'));
  if (!/double sl_fmin\(double sl_a, double sl_b\)/.test(c)) {
    return 'expected "double sl_fmin(double, double)", got: ' +
      (c.match(/(long long|double) sl_fmin\([^)]*\)/) || ['(none)'])[0];
  }
  return true;
});

test('nested array literal reads through double accessor', () => {
  const c = compile([
    'm = [[1.5 2.5] [3.5 4.5]]',
    'print(m[0][0])',
  ].join('\n'));
  if (!/sl_arr_get_dbl\(/.test(c)) return 'no sl_arr_get_dbl() in generated code';
  return true;
});

test('top-level loop does not shadow globals when calling a user function', () => {
  const c = compile([
    'gShown = 0',
    'fn render() { return gShown }',
    'i = 0',
    'while i < 3 {',
    '    gShown = gShown + 1',
    '    print(render())',
    '    i = i + 1',
    '}',
  ].join('\n'));
  if (/_wl_gShown/.test(c)) return 'global gShown was hoisted to _wl_gShown despite render() call';
  return true;
});

test('pure loop still keeps the hoisting optimisation', () => {
  const c = compile([
    'n = 0',
    'i = 0',
    'while i < 10 {',
    '    n = n + 1',
    '    i = i + 1',
    '}',
    'print(n)',
  ].join('\n'));
  if (!/_wl_n/.test(c)) return 'expected _wl_n hoisting for a call-free loop (optimisation lost)';
  return true;
});

/**
 * **`: double` 标注必须能被 CLC 认出来**（2026-11-22 修）。
 *
 * 解析器把所有 C 风格类型词都归一到 SeedLang 的 `number`，CLC 的
 * `cTypeFromTypeNode` 又把 `number` 映射成 `long long` —— 于是 `: double`
 * **完全无效**，而且不报错。类型求解器通常会按用法证据把它"救"回 double，
 * 所以这个缺陷长期不可见；只有"形参只被读、没有算术证据"时才漏出来。
 *
 * 真实事故：`scratch/scenes/_core.seed` 的 `fn trace(ox: double …)` 生成
 * `long long sl_ox`，弹射后 `ox = px+dx*0.0035` 的 `px` 被截断，光线起点
 * 被拉到 x=0 —— 球面只有正中一条竖带还是对的，两侧整片纯黑。
 *
 * 这里直接断言**解析结果**（不是 C 签名）：C 签名那一层会被求解器掩盖，
 * 断言 AST 才真正守住"浮点与整数必须可区分"这个契约。
 */
test('parser keeps ": double" distinguishable from ": int"', () => {
  const { parse } = require('../../dist/core/parser.js');
  const prog = parse('fn f(a: double b: int c: string) { print(a) }');
  const fn = (prog.body || prog.statements || []).find((s) => s.type === 'FunctionDef');
  if (!fn || !Array.isArray(fn.paramTypes)) return 'no paramTypes on FunctionDef';
  const [a, b, c] = fn.paramTypes;
  if (!a || a.name !== 'number' || a.isFloat !== true) {
    return '": double" must carry isFloat: true, got ' + JSON.stringify(a);
  }
  if (!b || b.name !== 'number' || b.isFloat === true) {
    return '": int" must not be marked float, got ' + JSON.stringify(b);
  }
  if (!c || c.name !== 'string') return '": string" broken, got ' + JSON.stringify(c);
  return true;
});

test('": double" annotation lands on C double', () => {
  const c = compile([
    'fn inner(a: double b: double) {',
    '    print(a b)',
    '}',
    'fn outer(ox: double dx: double) {',
    '    inner(ox dx)',
    '}',
    'outer(1.5 2.5)',
  ].join('\n'));
  const sig = (c.match(/sl_outer\([^)]*\)/) || ['(none)'])[0];
  if (sig !== 'sl_outer(double sl_ox, double sl_dx)') {
    return 'expected "sl_outer(double sl_ox, double sl_dx)", got: ' + sig;
  }
  return true;
});

test('": int" annotation still lands on long long', () => {
  const c = compile([
    'fn f(n: int m: int) {',
    '    print(n m)',
    '}',
    'f(1 2)',
  ].join('\n'));
  const sig = (c.match(/sl_f\([^)]*\)/) || ['(none)'])[0];
  if (sig !== 'sl_f(long long sl_n, long long sl_m)') {
    return 'expected integer signature, got: ' + sig;
  }
  return true;
});

/**
 * **同名局部数组不得污染别的函数里的形参/全局数组元素类型**（2026-12-01 修）。
 *
 * `arrayElementTypes` 是按名字全程序共享的：`fn zeros() { let a = [] … }`
 * 会把名字 `a` 登记成数组；别处 `ARR[i] = a`（a 是形参）再看 `exprType('a')`
 * 就得到 `SlArray*`，于是 `ARR` 的元素被当成数组，读侧生成 `.aval` 解箱，
 * 数值直接变指针（实测生成 C 无法编译）。
 *
 * 修复：下标赋值的 RHS 是当前函数的局部量/形参时，先按本函数作用域的类型落地。
 */
test('local array name must not pollute another function parameter type', () => {
  const c = compile([
    'ARR = []',
    'fn zeros(n: int) {',
    '    let a = []',
    '    let i = 0',
    '    while i < n {',
    '        push(a 0.0)',
    '        i = i + 1',
    '    }',
    '    return a',
    '}',
    'fn setv(i: int a: int) {',
    '    ARR[i] = a',
    '}',
    'fn getv(i: int) {',
    '    return ARR[i] * 2.0',
    '}',
    'zeros(2)',
    'setv(0 5)',
    'print(getv(0))',
  ].join('\n'));
  if (/sl_arr_getval\(sl_ARR,\s*[^)]*\)\.aval/.test(c)) {
    return 'ARR was inferred as array-of-arrays (polluted by an unrelated local named "a")';
  }
  if (!/sl_arr_get(?:_dbl)?\(sl_ARR,/.test(c)) {
    return 'expected a numeric accessor for ARR (sl_arr_get / sl_arr_get_dbl)';
  }
  return true;
});

test('string-only method receivers infer char* parameters', () => {
  const c = compile([
    'fn trimStartSeed(s) { return s.trimStart() }',
    'fn upperSeed(s) { return s.upper() }',
  ].join('\n'));
  for (const name of ['trimStartSeed', 'upperSeed']) {
    const sig = (c.match(new RegExp(`sl_${name}\\([^)]*\\)`)) || ['(none)'])[0];
    if (!sig.includes('char* sl_s')) return `expected char* parameter for ${name}, got: ${sig}`;
    if (!new RegExp(`(?:static inline )?char\\* sl_${name}\\(`).test(c)) {
      return `expected char* return type for ${name}, got: ${sig}`;
    }
  }
  return true;
});

test('file byte builtins constrain path and array parameters', () => {
  const c = compile([
    'fn save(path out) {',
    '    writeFileBytes(path out)',
    '}',
  ].join('\n'));
  const sig = (c.match(/sl_save\([^)]*\)/) || ['(none)'])[0];
  if (!sig.includes('char* sl_path') || !sig.includes('SlArray* sl_out')) {
    return `expected char* path and SlArray* out, got: ${sig}`;
  }
  return true;
});

test('numeric parameter usage wins over string method inference', () => {
  const c = compile([
    'fn f(s) {',
    '    print(s.trimStart())',
    '    return s + 1',
    '}',
  ].join('\n'));
  const sig = (c.match(/sl_f\([^)]*\)/) || ['(none)'])[0];
  if (!sig.includes('long long sl_s')) return `expected numeric parameter to stay long long, got: ${sig}`;
  return true;
});

console.log('------------------------------------------------------------');
console.log(`  Results: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
