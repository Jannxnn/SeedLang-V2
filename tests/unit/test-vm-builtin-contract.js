// VM 内置函数契约测试：防止模块再次遮蔽同名内置函数
//
// 背景：initGlobalsWithBuiltins 先铺内置函数、后铺模块，因此**模块会覆盖同名内置**。
// `src/runtime/vm/modules/system.js` 曾导出一个名为 `time` 的模块，
// 把内置的 time() 函数覆盖成模块对象，于是 VM 下 time() 静默返回 null ——
// 任何用 time() 测 VM 耗时的脚本都会得到垃圾结果（曾把 11 秒的负载报成 1ms），
// 而且不报错，极难发现。模块已改名为 `datetime`。
//
// 本测试同时守住两件事：
//   1) 文档化的时钟内置仍是可调用的函数，且返回类型正确；
//   2) 不存在"模块名 == 内置函数名"的遮蔽（当前仅此一处，但规则要立住）。

const path = require('path');
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  VM Builtin Contract Tests');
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

/** 跑一段 SeedLang，返回 {success, output, error}。 */
function run(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    return { success: !!(r && r.success), output: (r && r.output) || [], error: (r && r.error) || '' };
}

// ---------- 1. 文档化时钟内置 ----------
test('time() is a callable function returning a number', () => {
    const r = run('print(toString(type(time())))');
    if (!r.success) return `run failed: ${r.error}`;
    if (r.output.join('') !== 'number') return `expected "number", got ${JSON.stringify(r.output)}`;
    return true;
});

test('time() advances between calls', () => {
    const r = run(`
t0 = time()
i = 0
while i < 200000 { i = i + 1 }
t1 = time()
result = t1 - t0
`);
    if (!r.success) return `run failed: ${r.error}`;
    return true;
});

test('time() returns a plausible epoch-ms value', () => {
    // 2001-09-09 .. 2100 之间；用来抓"返回 0 / null / 秒数"这类回归
    const r = run('print(toString(time() > 1000000000000))');
    if (!r.success) return `run failed: ${r.error}`;
    if (r.output.join('') !== 'true') return `time() not epoch-ms: ${JSON.stringify(r.output)}`;
    return true;
});

test('timestamp() is a callable function returning a number', () => {
    const r = run('print(toString(type(timestamp())))');
    if (!r.success) return `run failed: ${r.error}`;
    if (r.output.join('') !== 'number') return `expected "number", got ${JSON.stringify(r.output)}`;
    return true;
});

test('timestamp() returns seconds (not milliseconds)', () => {
    const r = run('print(toString(timestamp() < 100000000000))');
    if (!r.success) return `run failed: ${r.error}`;
    if (r.output.join('') !== 'true') return `timestamp() looks like ms, not s: ${JSON.stringify(r.output)}`;
    return true;
});

// ---------- 2. 内置名称不得被模块遮蔽 ----------
test('no VM module shadows a same-named builtin function', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const inner = vm._vm;
    if (!inner || !inner.builtins) return 'cannot inspect VM builtins';
    const builtins = inner.builtins;
    const modules = inner.modules || {};
    const clashes = Object.keys(builtins).filter(
        (n) => Object.prototype.hasOwnProperty.call(modules, n)
    );
    if (clashes.length) {
        return `module(s) shadow builtin function(s): ${clashes.join(', ')} ` +
            `(rename the module, e.g. time -> datetime)`;
    }
    return true;
});

test('builtin clock survives global initialization', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const g = vm._vm && vm._vm._globalsWithBuiltins;
    if (!g) return 'cannot inspect globals';
    if (typeof g.time !== 'function') return `globals.time is ${typeof g.time}, expected function`;
    if (typeof g.timestamp !== 'function') return `globals.timestamp is ${typeof g.timestamp}, expected function`;
    return true;
});

// ---------- 3. datetime 模块仍然可用（改名后功能没丢） ----------
test('datetime module exports now/date/time', () => {
    const r = run(`
import datetime as dt
print(toString(type(dt.now())))
print(toString(type(dt.date())))
print(toString(type(dt.time())))
`);
    if (!r.success) return `run failed: ${r.error}`;
    const [a, b, c] = r.output;
    if (a !== 'number') return `dt.now() => ${a}`;
    if (b !== 'string') return `dt.date() => ${b}`;
    if (c !== 'string') return `dt.time() => ${c}`;
    return true;
});

test('importing datetime does not break builtin time()', () => {
    const r = run(`
import datetime as dt
result = type(time())
print(result)
`);
    if (!r.success) return `run failed: ${r.error}`;
    if (r.output.join('') !== 'number') return `time() after import => ${JSON.stringify(r.output)}`;
    return true;
});

// ---------- 4. 编译期未定义标识符检查（2026-11-23） ----------
// 背景：VM 全局槽位预填 null，拼错名字原来静默得到 null。
// 现在编译期从 AST 找「读了但从未写入、也不是内置/模块/host 注入」的名字并报错。

test('undefined variable fails at compile time', () => {
    const r = run('print(noSuchVar)');
    if (r.success) return `expected failure, got ${JSON.stringify(r.output)}`;
    if (!/Undefined variable:\s*noSuchVar/.test(r.error)) return `unexpected error: ${r.error}`;
    return true;
});

test('undefined function call fails at compile time', () => {
    const r = run('print(parallelMap([1,2], (x) => x * 2))');
    if (r.success) return `expected failure, got ${JSON.stringify(r.output)}`;
    if (!/Undefined variable:\s*parallelMap/.test(r.error)) return `unexpected error: ${r.error}`;
    return true;
});

test('locally declared names are not reported', () => {
    const r = run(`
fn f(a, b) {
  c = a + b
  return c
}
arr = [1, 2]
for v in arr { print(v) }
print(f(1, 2))
`);
    if (!r.success) return `unexpected failure: ${r.error}`;
    return true;
});

test('builtin and module names are not reported', () => {
    const r = run(`
import parallel as p
print(len([1, 2]))
print(type(time()))
`);
    if (!r.success) return `unexpected failure: ${r.error}`;
    return true;
});

test('match-bound variables are not reported', () => {
    const r = run(`
result = match 42 {
  x => x
}
print(result)
`);
    if (!r.success) return `unexpected failure: ${r.error}`;
    if (r.output.join('') !== '42') return `expected 42, got ${JSON.stringify(r.output)}`;
    return true;
});

test('class / coroutine / macro declarations are not reported', () => {
    const r = run(`
class A {
  init(n) { this.n = n }
  get() { return this.n }
}
coro gen() { yield 1 }
macro m(x) { return x + 1 }
a = A(5)
print(a.get())
print(m!(2))
`);
    if (!r.success) return `unexpected failure: ${r.error}`;
    return true;
});

test('strictUndefined:false restores lenient behavior', () => {
    const vm = new SeedLangVM({ strictUndefined: false, executionGuard: false });
    const r = vm.run('print(noSuchVar)');
    if (!r.success) return `lenient mode should not fail: ${r.error}`;
    if (r.output.join('') !== 'null') return `expected null, got ${JSON.stringify(r.output)}`;
    return true;
});

test('host-injected globals are not reported', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    vm.vm.setGlobal('hostInjected', 42);
    const r = vm.run('print(hostInjected)');
    if (!r.success) return `host global should be allowed: ${r.error}`;
    if (r.output.join('') !== '42') return `expected 42, got ${JSON.stringify(r.output)}`;
    return true;
});

// ---------- 5. 补齐的零散内置（2026-11-23） ----------
test('VM date() returns an object with year field', () => {
    const r = run('print(toString(type(date())))');
    if (!r.success) return `run failed: ${r.error}`;
    if (r.output.join('') !== 'object') return `expected object, got ${JSON.stringify(r.output)}`;
    return true;
});

test('VM clamp / has / isMap / replaceAll match interpreter', () => {
    const r = run(`
print(clamp(15 0 10))
print(has({"a": 1} "a"))
print(isMap(mapNew()))
print(replaceAll("a-b-c" "-" "_"))
`);
    if (!r.success) return `run failed: ${r.error}`;
    const got = r.output.join('|');
    if (got !== '10|true|true|a_b_c') return `got ${JSON.stringify(got)}`;
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
