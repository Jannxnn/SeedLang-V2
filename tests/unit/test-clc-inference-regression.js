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

console.log('------------------------------------------------------------');
console.log(`  Results: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
