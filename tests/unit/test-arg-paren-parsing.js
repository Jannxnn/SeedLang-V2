/**
 * 实参括号解析回归：`f(a (b))` 里的 `(b)` 是第二个实参，不是「调用 a」。
 *
 * 修复前：parseCall 只要看到 LPAREN 就当调用，于是 `push(out (cr >>> 8) & 255)`
 * 会把 out 当成被调用对象，运行期报 "Cannot call non-function: array"。
 * 修复后：参数列表内只有 '(' 紧贴前一个 token 才算调用（parser.isAdjacentToPrevious）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`[PASS] ${name}`);
    passed++;
  } catch (e) {
    console.log(`[FAIL] ${name}: ${e.message}`);
    failed++;
  }
}

function runSeed(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-arg-'));
  const file = path.join(dir, 'probe.seed');
  fs.writeFileSync(file, source, 'utf-8');
  return execFileSync(process.execPath, [CLI, file], { cwd: ROOT, encoding: 'utf-8' });
}

test('紧贴括号仍是调用：f(x)', () => {
  const out = runSeed('fn add(a b) { return a + b }\nprint("r=" + toString(add(2 3)))');
  assert.match(out, /r=5/);
});

test('空格 + 括号是下一个实参：f(x (3))', () => {
  const out = runSeed('fn add(a b) { return a + b }\nx = 2\nprint("r=" + toString(add(x (3))))');
  assert.match(out, /r=5/);
});

test('push(o (v >>> 8) & 255) 按第二实参算，不再报 array', () => {
  const src = [
    'o = []',
    'v = 258',
    'push(o v & 255)',
    'push(o (v >>> 8) & 255)',
    'print("len=" + toString(len(o)) + " b0=" + toString(o[0]) + " b1=" + toString(o[1]))'
  ].join('\n');
  const out = runSeed(src);
  assert.match(out, /len=2 b0=2 b1=1/);
});

test('嵌套调用 + 括号实参：f(g(1) (2))', () => {
  const src = [
    'fn inc(v) { return v + 1 }',
    'fn add(a b) { return a + b }',
    'print("r=" + toString(add(inc(1) (2))))'
  ].join('\n');
  const out = runSeed(src);
  assert.match(out, /r=4/);
});

test('数组字面量实参不回归：f([1 2 3])', () => {
  const src = [
    'fn total(arr) { return len(arr) }',
    'print("n=" + toString(total([1 2 3])))'
  ].join('\n');
  const out = runSeed(src);
  assert.match(out, /n=3/);
});

test('多行实参列表不受影响', () => {
  const src = [
    'fn add3(a b c) { return a + b + c }',
    'print("r=" + toString(add3(',
    '  1',
    '  (2)',
    '  3',
    ')))'
  ].join('\n');
  const out = runSeed(src);
  assert.match(out, /r=6/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
