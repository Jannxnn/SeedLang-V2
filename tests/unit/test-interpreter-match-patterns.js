// 解释器侧 `match` 模式的回归测试
//
// 背景（2026-11-16 实测，全部由 tools 探针复现）：
//   解释器在 match 的**四种形态**上落后于 CLC —— 而 CLC 那侧才是对的，
//   所以默认后端（解释器）反而是少数派：
//
//   1. 对象解构 `{x, y}`  → `Runtime Error: Cannot read properties of null (reading 'get')`
//      根因：解释器的对象值把属性放在 `.properties`（Map），`.value` 是 null；
//      matchPattern 却当成 `value.value as Map` 去 `.get()`。
//   2. 数组 `...rest`      → 静默落到默认分支（长度条件写死 `!==`）
//   3. 对象 `...rest`      → 绑定出来的对象 `.value` 是 Map，与 evaluateObject 的形状不一致
//   4. 类型模式 `n is int` → 恒不匹配（运行时类型名是 `number`，别名表里没有 `int`）
//   5. 守卫看不见绑定     → 守卫在 `new Environment` 之前求值，`match p { {x,y} if x > 3 }`
//      报 `Undefined`。CLC 侧一直是对的。
//
// 本测试守住这五条语义；CLC 侧由 unit/test-clc-match-patterns.js 覆盖。

const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  Interpreter match-Pattern Tests');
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

/** 跑一段 SeedLang，返回 { out, err }（out 为 print 输出，按行拼接） */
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

// ---------------------------------------------------------------- 对象解构

test('对象解构 {x, y}（原缺陷：Cannot read properties of null）', () => expectOut(
    'p = {x: 5, y: 7}\nr = match p {\n  {x, y} => x + y\n  _ => 0\n}\nprint(r)',
    '12', 'object destructuring'));

test('嵌套对象 {q: {x}}', () => expectOut(
    'p = {q: {x: 8}}\nr = match p {\n  {q: {x}} => x\n  _ => 99\n}\nprint(r)',
    '8', 'nested object'));

test('对象模式缺字段时落到下一个分支', () => expectOut(
    'p = {x: 5}\nr = match p {\n  {a, b} => 1\n  {x} => 2\n  _ => 99\n}\nprint(r)',
    '2', 'object miss falls through'));

test('对象 rest 绑定剩余字段（形状与对象字面量一致）', () => expectOut(
    'p = {x: 1, y: 2, z: 3}\nq = match p {\n  {x, ...others} => others\n  _ => 0\n}\nprint(q.y + q.z)',
    '5', 'object rest'));

// ---------------------------------------------------------------- 数组解构

test('数组 rest 绑定剩余元素', () => expectOut(
    'arr = [1, 2, 3]\nr = match arr {\n  [a, ...rest] => rest\n  _ => 0\n}\nprint(len(r))\nprint(r[0] + r[1])',
    '2\n5', 'array rest'));

test('数组 rest 也接受恰好等长的数组', () => expectOut(
    'arr = [1]\nr = match arr {\n  [a, ...rest] => rest\n  _ => 0\n}\nprint(len(r))',
    '0', 'array rest with empty tail'));

test('数组长度不足时 rest 模式不匹配', () => expectOut(
    'arr = [1]\nr = match arr {\n  [a, b, ...rest] => 1\n  _ => 99\n}\nprint(r)',
    '99', 'array rest arity'));

test('嵌套数组 [[p, q]]', () => expectOut(
    'a = [[1, 2]]\nr = match a {\n  [[p, q]] => p + q\n  _ => 99\n}\nprint(r)',
    '3', 'nested array'));

// ---------------------------------------------------------------- 类型模式

test('类型模式 n is int 能匹配数字（原缺陷：恒不匹配）', () => expectOut(
    'v = 42\nr = match v {\n  n is int => "int"\n  _ => "other"\n}\nprint(r)',
    'int', 'type int'));

test('类型模式不抢分支：字符串落到 s is string', () => expectOut(
    'v = "hi"\nr = match v {\n  n is int => "int"\n  s is string => "str"\n  _ => "other"\n}\nprint(r)',
    'str', 'type string after int'));

test('类型别名 number / bool / array 都能识别', () => expectOut(
    'a = match 1 { x is number => "num" _ => "no" }\nb = match true { x is bool => "bool" _ => "no" }\nc = match [1] { x is array => "arr" _ => "no" }\nprint(a)\nprint(b)\nprint(c)',
    'num\nbool\narr', 'type aliases'));

// ---------------------------------------------------------------- 守卫

test('守卫能看见解构绑定（原缺陷：Undefined）', () => expectOut(
    'arr = [4, 5]\nr = match arr {\n  [a, b] if a < b => "asc"\n  [a, b] if a > b => "desc"\n  _ => "other"\n}\nprint(r)',
    'asc', 'guard sees bindings'));

test('守卫为假时继续匹配下一个分支（绑定不泄漏）', () => expectOut(
    'p = {x: 1, y: 2}\nr = match p {\n  {x, y} if x > 3 => "big"\n  {x, y} => "small:" + x\n  _ => "other"\n}\nprint(r)',
    'small:1', 'guard false falls through'));

// ---------------------------------------------------------------- 其他形态

test('or 模式与区间模式', () => expectOut(
    'a = match 2 { 1 | 2 => "one-two" _ => "no" }\nb = match 7 { n if n > 100 => "huge" 0..9 => "digit" _ => "no" }\nprint(a)\nprint(b)',
    'one-two\ndigit', 'or / range'));

test('语句形式的 match（不是表达式）分支里的 return 不影响外层', () => expectOut(
    'fn f(v) {\n  match v {\n    1 => { print("one") }\n    _ => { print("other") }\n  }\n  return "done"\n}\nprint(f(1))\nprint(f(2))',
    'one\ndone\nother\ndone', 'statement match'));

test('分支体里的 return 能正常返回（环境复位后传播）', () => expectOut(
    'fn f(v) {\n  r = match v {\n    1 => { return "one" }\n    _ => { r2 = "x" }\n  }\n  return "after"\n}\nprint(f(1))\nprint(f(2))',
    'one\nafter', 'return inside branch'));

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
