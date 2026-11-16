// 解释器侧**方法式内置调用**的回归测试：`arr.map(f)` / `s.upper()`
//
// 背景（2026-11-16 实测）：
//   解释器只有函数式写法（`map(arr, f)`），方法式一律 `Cannot call non-function: null`
//   —— `.map(...)` 先求值成 `Member`，而数组/字符串上没有名为 map 的属性。
//   但规范 documents 里的数组方法表写的是方法式，CLC 也一直按方法式生成
//   （`src/cli.ts` 的 `methodProp === 'map'/'filter'/…` 分支）。
//   **默认后端反而是坏的那一端。**
//
// 修法：`evaluateCall` 在接收者是数组/字符串时，把方法名当内置函数查全局表，
// 接收者作为第一个实参传入 —— 两套写法共享同一份实现。
//
// 顺带补了两个缺口：
//   - `forEach` 内置**根本不存在**（CLC 有），`arr.forEach(f)` 报 Undefined variable；
//   - `reduce` 只认 `reduce(arr, init, fn)`，`arr.reduce(fn)` 报实参顺序错误。

const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  Interpreter Method-Call Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || result === undefined) {
            console.log(`[PASS] ${name}`);
            passed++;
        } else {
            console.log(`[FAIL] ${name}: ${result}`);
            failed++;
        }
    } catch (error) {
        console.log(`[FAIL] ${name}: ${error.message}`);
        failed++;
    }
}

function run(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out: out.join('\n'), err };
}

function expectOut(src, expected, label) {
    const r = run(src);
    if (r.err) return `${label}: 抛错 ${r.err}`;
    if (r.out !== expected) return `${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(r.out)}`;
    return true;
}

test('arr.map(fn literal)', () => expectOut(
    'nums = [1, 2, 3]\nprint(nums.map(fn(x) { return x * 2 }))',
    '[2, 4, 6]', 'map closure'));

test('arr.map(具名函数)', () => expectOut(
    'fn dbl(x) { return x * 2 }\nnums = [1, 2, 3]\nprint(nums.map(dbl))',
    '[2, 4, 6]', 'map named fn'));

test('arr.filter / find / findIndex', () => expectOut(
    'nums = [1, 2, 3, 4]\nprint(nums.filter(fn(x) { return x % 2 == 0 }))\nprint(nums.find(fn(x) { return x > 2 }))\nprint(nums.findIndex(fn(x) { return x > 2 }))',
    '[2, 4]\n3\n2', 'filter/find/findIndex'));

test('arr.some / every', () => expectOut(
    'nums = [1, 2, 3]\nprint(nums.some(fn(x) { return x == 2 }))\nprint(nums.every(fn(x) { return x > 0 }))',
    'true\ntrue', 'some/every'));

test('arr.forEach 能执行闭包（原缺陷：forEach 不存在）', () => expectOut(
    'total = 0\nnums = [1, 2, 3]\nnums.forEach(fn(x) { total = total + x })\nprint(total)',
    '6', 'forEach'));

test('arr.reduce(fn) 不带初始值（原缺陷：实参顺序报错）', () => expectOut(
    'nums = [1, 2, 3, 4]\nprint(nums.reduce(fn(a, b) { return a + b }))',
    '10', 'reduce no init'));

test('arr.reduce(fn, init) 带初始值', () => expectOut(
    'nums = [1, 2, 3]\nprint(nums.reduce(fn(a, b) { return a + b }, 10))',
    '16', 'reduce with init'));

test('函数式写法与历史顺序仍然可用', () => expectOut(
    'nums = [1, 2, 3]\nprint(map(nums, fn(x) { return x + 1 }))\nprint(reduce(nums, 0, fn(a, b) { return a + b }))',
    '[2, 3, 4]\n6', 'functional form still works'));

test('字符串方法：trim / upper / split / startsWith', () => expectOut(
    's = "  hi  "\nprint(s.trim())\nprint(s.trim().upper())\nprint("a,b,c".split(","))\nprint("abc".startsWith("ab"))',
    'hi\nHI\n[a, b, c]\ntrue', 'string methods'));

test('数组方法：join / sort / reverse / includes / indexOf', () => expectOut(
    // 解释器的 sort / reverse 返回**新数组**（不改原数组），所以后面仍按原顺序断言
    'nums = [3, 1, 2]\nprint(nums.join("-"))\nprint(nums.sort())\nprint(nums.reverse())\nprint(nums.includes(2))\nprint(nums.indexOf(2))',
    '3-1-2\n[1, 2, 3]\n[2, 1, 3]\ntrue\n2', 'array misc methods'));

test('不存在的数组方法给出明确报错（不是 Cannot call non-function）', () => {
    const r = run('nums = [1]\nprint(nums.nope())');
    if (!r.err) return 'expected an error';
    if (!/has no method 'nope'/.test(r.err)) return `unexpected message: ${r.err}`;
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
