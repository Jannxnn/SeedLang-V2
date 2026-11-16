/**
 * CLC 闭包捕获 / 闭包 ABI 回归测试。
 *
 * 2026-11-16 第三轮修的四处（都属于「闭包」这条线，但根因各不相同）：
 *
 *   1. **顶层变量被误判成闭包局部** —— `s = 0` 之后 `nums.forEach(fn(x) { s = s + x })`
 *      里 `s` 被 `scanBodyLocals` 登记成闭包自己的局部，生成 `long long sl_s = 0;`
 *      遮蔽全局，累加结果丢失（解释器 6，CLC 0）。
 *   2. **局部变量按值捕获** —— 闭包写函数内局部同样是影子变量。现只对
 *      「不逃逸」的数组回调（同步调用）按引用捕获（ctx 里存 `&sl_v`）。
 *   3. **零参数闭包签名不符** —— `SlClosure.fn` 固定是 `long long(*)(void*, long long)`，
 *      零参数闭包生成 `(void*)` → gcc `incompatible pointer type`。
 *   4. **类方法形参被当整数** —— `find(predicate)` 里 `predicate(...)` 说明它是闭包，
 *      但方法那条类型推断只认 `len/push`，形参留 `long long` →
 *      `called object 'sl_pred' is not a function` + 调用点 `incompatible type`。
 *
 * 另外两处顺带修的元素类型问题也压在这里当护栏：
 *   5. 数组回调的**元素类型提示缺失** —— `words.forEach(fn(w) { out = out + w })`
 *      生成 `sl_strcat(out, sl_itoa(w))`，字符串被当整数（输出 18 位数字）。
 *   6. 数组**形参**的元素类型只能从调用点推断 —— `fn joinAll(words)` + `joinAll(["a","b"])`。
 *
 * 判据统一用「与解释器逐行一致」，避免各写一份期望值。
 *
 * 需要本机 C 编译器；没有就整体 SKIP。
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { resolveGcc, envWithCompilerOnPath } = require(path.join(__dirname, '..', '..', 'tools', 'resolve-gcc.js'));
const GCC = (() => {
    const g = resolveGcc();
    return g ? g.replace(/^"|"$/g, '') : null;
})();
const GCC_ENV = envWithCompilerOnPath(GCC);
const TMPDIR = path.join(os.tmpdir(), `seed-clc-closure-${process.pid}-${Date.now()}`);
if (!fs.existsSync(TMPDIR)) fs.mkdirSync(TMPDIR, { recursive: true });

const CLI = path.join(__dirname, '..', '..', 'dist', 'cli.js');

let _cli = null;
function getCli() {
    if (!_cli) _cli = require(CLI);
    return _cli;
}

function probeCompiler() {
    if (!GCC) return 'no C compiler found (set SEED_GCC or CC)';
    const src = path.join(TMPDIR, '_probe.c');
    const exe = path.join(TMPDIR, '_probe.exe');
    try {
        fs.writeFileSync(src, '#include <stdio.h>\nint main(void){ printf("ok"); return 0; }\n');
        execFileSync(GCC, ['-O0', '-o', exe, src], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const r = spawnSync(exe, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        return (r.stdout || '').trim() === 'ok' ? null : 'C compiler produced no output';
    } catch (e) {
        return 'C compiler unusable: ' + String((e && e.stderr) || e.message).split('\n')[0].slice(0, 120);
    } finally {
        try { fs.unlinkSync(src); } catch (e) { /* 忽略 */ }
        try { fs.unlinkSync(exe); } catch (e) { /* 忽略 */ }
    }
}

const SKIP_REASON = probeCompiler();
if (SKIP_REASON) console.log(`  [SKIP-NOTE] ${SKIP_REASON}\n`);

let testId = 0;

/** 解释器跑同一份源码，返回去掉横幅后的 stdout */
function runInterpreter(seedCode) {
    const f = path.join(TMPDIR, `i_${++testId}.seed`);
    fs.writeFileSync(f, seedCode);
    try {
        const r = spawnSync(process.execPath, [CLI, f], { encoding: 'utf-8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
        return (r.stdout || '')
            .replace(/\r\n/g, '\n')
            .split('\n')
            .filter(l => !/^\[General Mode\]/.test(l))
            .join('\n')
            .trim();
    } finally {
        try { fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
    }
}

function compileAndRun(seedCode) {
    const id = ++testId;
    const cFile = path.join(TMPDIR, `a_${id}.c`);
    const exeFile = path.join(TMPDIR, `a_${id}.exe`);
    try {
        const cCode = getCli().compileToC(seedCode);
        fs.writeFileSync(cFile, cCode);
        execFileSync(GCC, ['-O0', '-w', '-o', exeFile, cFile, '-lm'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const r = spawnSync(exeFile, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        return {
            stdout: (r.stdout || '').replace(/\r\n/g, '\n').trim(),
            stderr: (r.stderr || '').replace(/\r\n/g, '\n').trim(),
            status: r.status,
        };
    } finally {
        try { fs.rmSync(cFile, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
        try { fs.rmSync(exeFile, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
    }
}

/** CLC 与解释器输出必须逐行一致 */
function parity(seedCode) {
    const want = runInterpreter(seedCode);
    const got = compileAndRun(seedCode);
    if (got.stdout === want) return true;
    return `interpreter ${JSON.stringify(want)}, clc ${JSON.stringify(got.stdout)}`
        + (got.stderr ? ` (stderr ${JSON.stringify(got.stderr.split('\n')[0])})` : '');
}

let passed = 0;
let failed = 0;
let skipped = 0;

function test(name, fn) {
    if (SKIP_REASON) {
        console.log(`  [SKIP] ${name}`);
        skipped++;
        return;
    }
    try {
        const r = fn();
        if (r === true || r === undefined) {
            console.log(`  [OK] ${name}`);
            passed++;
        } else {
            console.log(`  [FAIL] ${name}: ${r}`);
            failed++;
        }
    } catch (e) {
        console.log(`  [FAIL] ${name}: ${String(e.message).split('\n')[0]}`);
        failed++;
    }
}

console.log('='.repeat(60));
console.log('  CLC closure capture / ABI');
console.log('='.repeat(60));

test('闭包写**顶层**变量（原缺陷：被当成闭包局部遮蔽）', () => parity(`
nums = [1, 2, 3]
s = 0
nums.forEach(fn(x) { s = s + x })
print(s)
print(nums.some(fn(x) { s = s + 100  return x == 99 }))
print(s)
`));

test('闭包写**函数内局部**变量（仅不逃逸的数组回调按引用捕获）', () => parity(`
fn sumAll(nums) {
  total = 0
  nums.forEach(fn(x) { total = total + x })
  return total
}
print(sumAll([1, 2, 3]))
fn countOdd(nums) {
  n = 0
  nums.forEach(fn(x) { if x % 2 == 1 { n = n + 1 } })
  return n
}
print(countOdd([1, 2, 3, 4, 5]))
`));

test('连续两次 forEach 累加到同一局部', () => parity(`
fn totalOf(nums) {
  t = 0
  nums.forEach(fn(x) { t = t + x })
  nums.forEach(fn(x) { t = t + x })
  return t
}
print(totalOf([1, 2, 3]))
`));

test('零参数闭包（原缺陷：函数指针签名不匹配）', () => parity(`
f = fn() { return 42 }
print(f())
g = fn() { print("hi") }
g()
`));

test('类方法形参是闭包（原缺陷：被推成 long long）', () => parity(`
class TreeNode {
  init(value) { this.value = value  this.children = [] }
  addChild(node) { push(this.children node) }
  find(predicate) {
    if predicate(this.value) { return this.value }
    return null
  }
}
root = TreeNode(42)
print(root.find(fn(v) { return v > 10 }))
print(root.find(fn(v) { return v > 100 }) == null)
`));

test('闭包作为普通函数形参（回归护栏）', () => parity(`
fn apply(f, x) { return f(x) }
print(apply(fn(v) { return v * 2 }, 21))
fn twice(f) { return f(f(1)) }
print(twice(fn(v) { return v + 3 }))
`));

test('字符串元素的数组回调（原缺陷：sl_itoa(指针)）', () => parity(`
words = ["a", "b", "c"]
out = ""
words.forEach(fn(w) { out = out + w })
print(out)
`));

test('数组形参的元素类型从调用点推断', () => parity(`
fn joinAll(words) {
  out = ""
  for w in words { out = out + w }
  return out
}
print(joinAll(["a", "b"]))
fn sumAll2(nums) {
  t = 0
  for x in nums { t = t + x }
  return t
}
print(sumAll2([1, 2, 3]))
`));

test('方法内闭包捕获方法局部量与 this', () => parity(`
class Foo {
  init() { this.x = 5 }
  read() { return this.x }
  make() {
    y = 7
    return fn() { return y + this.x }
  }
}
f = Foo()
print(f.read())
g = f.make()
print(g())
`));

test('类方法返回类型：字符串字段 / 新实例 / 链式调用', () => parity(`
class Box {
  init(v) { this.v = v }
  get() { return this.v }
  clone() { return Box(this.v * 2) }
  name() { return "box" }
}
b = Box(21)
print(b.get())
c = b.clone()
print(c.get())
print(b.name())
`));

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (e) { /* 不存在或被占用都无所谓 */ }
if (failed > 0) process.exit(1);
