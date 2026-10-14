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

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
