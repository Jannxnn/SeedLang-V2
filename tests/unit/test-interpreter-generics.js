// 解释器侧**泛型**的回归测试
//
// 背景（2026-11-16 实测）：`fn id<T>(x) { return x }` 声明后直接调用 `id(42)`
// 报 `Runtime Error: Cannot call non-function: genericFunction`。
//
// 根因：`executeFunctionDef` 给带泛型参数的函数登记的是 `type: 'genericFunction'`
// （带 `instantiate`），而 `evaluateCall` 只认 `type === 'function'` —— 于是
// **只有 `id<int>(42)` 这种显式泛型调用能走通**（那条路是 evaluateGenericCall），
// 最普通的写法反而一直报错。CLC 侧本来就支持。
//
// 修法：普通调用遇到 genericFunction 时按**空类型参数**实例化再调用 ——
// 泛型参数在函数体里只是类型占位，运行时值来自实参本身。

const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  Interpreter Generics Tests');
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

test('泛型函数的普通调用 id(42)（原缺陷：Cannot call non-function）', () => expectOut(
    'fn id<T>(x) {\n  return x\n}\nprint(id(42))',
    '42', 'plain generic call'));

test('带类型标注的泛型函数 id<T>(x: T)', () => expectOut(
    'fn id<T>(x: T) {\n  return x\n}\nprint(id("hi"))',
    'hi', 'annotated generic call'));

test('多类型参数 fn pair<A B>', () => expectOut(
    'fn pair<A B>(a: A, b: B) {\n  return a\n}\nprint(pair(1, "x"))',
    '1', 'multi type params'));

test('泛型函数体里用运算符（+ 同时对数字/字符串生效）', () => expectOut(
    'fn add<T>(a, b) {\n  return a + b\n}\nprint(add(2, 3))\nprint(add("a", "b"))',
    '5\nab', 'generic body with +'));

test('泛型类带字段标注 class Box<T> { value: T }', () => expectOut(
    'class Box<T> {\n  value: T\n  init(v) { this.value = v }\n}\nb = Box(7)\nprint(b.value)',
    '7', 'generic class annotated field'));

test('泛型函数递归调用自身', () => expectOut(
    'fn sumTo<T>(n) {\n  if n <= 0 {\n    return 0\n  }\n  return n + sumTo(n - 1)\n}\nprint(sumTo(4))',
    '10', 'generic recursive'));

test('泛型类多字段 + 方法形参标注 init(a: A, b: B)', () => expectOut(
    'class Pair<A B> {\n  first: A\n  second: B\n  init(a: A, b: B) {\n    this.first = a\n    this.second = b\n  }\n}\np = Pair(7, "x")\nprint(p.first)\nprint(p.second)',
    '7\nx', 'generic class multi-field'));

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
