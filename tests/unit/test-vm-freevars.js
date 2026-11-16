// VM 自由变量作用域回归测试
//
// 背景：字节码 VM 的 runFast 快路径会把"叶子函数"（无捕获的简单函数）编译成本机 JS
// 闭包（_nativeFn）。该编译把全局变量读写成 `v<idx>`，但包在外面的 wrapper 只声明形参
// （a0..aN），不声明 `v<idx>`。因此只要叶子函数读取一个它并不"拥有"的变量——例如
// 闭包捕获顶层数组 `fn m(n) { return a[n] }`——运行时就抛 `v0 is not defined`。
//
// 修复：jit_compiler 的 _finishLeafSrc 在返回生成源码前检查是否引用了未声明的 `v<idx>`，
// 命中则拒绝编译该叶子函数，交给能正确解析自由变量的字节码路径执行。
//
// 本测试同时对照默认解释器，确保两条路径语义一致（避免"修好一个、写坏另一个"）。

const path = require('path');
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  VM Free-Variable Scope Regression Tests');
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

/** 用字节码 VM 跑一段 SeedLang，返回输出行；失败时返回错误描述。 */
function runOnVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    if (!r || !r.success) return { error: String((r && r.error) || 'unknown').split('\n')[0] };
    return { output: (r.output || []).join('|') };
}

/** 用默认解释器跑同一段代码，返回输出行。 */
function runOnInterpreter(src) {
    const out = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    try {
        Interp.run(src);
    } finally {
        console.log = origLog;
        console.error = origError;
    }
    return { output: out.join('|') };
}

// 每条用例：名称、源码、期望输出（两引擎都必须给出该结果）
const CASES = [
    ['free array indexed inside fn', 'a = [1.5 2.5]\nfn m(n) { return a[n] }\nprint(m(1))', '2.5'],
    ['free string used inside fn', 's = "hi"\nfn m() { return s + "!" }\nprint(m())', 'hi!'],
    ['free array iterated inside fn', 'a = [1 2 3]\nfn m() { n = 0\n for v in a { n = n + v }\n return n }\nprint(m())', '6'],
    ['free array written inside fn', 'a = [1 2]\nfn m() { a[0] = 9 }\nm()\nprint(a[0])', '9'],
    ['free array summed in while loop', 'a = [1.0 2.0 3.0]\nfn m() { t = 0.0\n i = 0\n while i < len(a) { t = t + a[i]\n i = i + 1 }\n return t }\nprint(m())', '6'],
    ['free number read inside fn', 'x = 7\nfn m(n) { return x + n }\nprint(m(1))', '8'],
    ['free array via len() inside fn', 'a = [1.5 2.5]\nfn m() { return len(a) }\nprint(m())', '2'],
    ['array parameter indexed in fn', 'fn m(arr) { return arr[0] }\nprint(m([9.5 8.5]))', '9.5'],
    ['local array indexed in fn', 'fn m() { b = [4.5]\n return b[0] }\nprint(m())', '4.5'],
    ['top-level array indexed', 'a = [1.5 2.5]\nprint(a[1])', '2.5'],
    ['closure over outer local in nested fn', 'fn outer() { k = 3\n fn inner() { return k * 2 }\n return inner() }\nprint(outer())', '6'],
    // 顶部声明的名字在解释器 / CLC 里都是**文件级全局**，函数之间必须共享。
    // 编译器曾把「函数内既赋常量、又自增同名变量」当作局部临时量：
    //   readPair 里 nx = 0.0 ... nx = 0.0 - nx  => nx 变局部
    //   pick 写的是全局 => readPair 读到的仍是自己的 0
    // physics2d.seed 的 SAT（satNX/satNY）正是这个形状，实测盒子互相穿透。
    ['cross-fn global with self-updating assign', 'nx = 0.0\nny = 0.0\nfn pick(ax ay) { nx = ax\n ny = ay\n return 0 }\nfn readPair() { nx = 0.0\n ny = 0.0\n pick(0.0 1.0)\n if nx + ny < 99.0 { nx = 0.0 - nx\n ny = 0.0 - ny }\n return nx * 10.0 + ny }\nprint(readPair())\nprint(nx * 10.0 + ny)', '-1|-1'],
    ['cross-fn global written by callee', 'g = 0.0\nfn bump() { g = g + 1.0 }\nfn get() { return g }\nbump()\nbump()\nprint(get())', '2'],
];

for (const [name, src, expected] of CASES) {
    test(`VM: ${name}`, () => {
        const r = runOnVm(src);
        if (r.error) return `VM raised ${r.error}`;
        if (r.output !== expected) return `expected ${JSON.stringify(expected)}, got ${JSON.stringify(r.output)}`;
        return true;
    });

    test(`Interpreter agrees: ${name}`, () => {
        const r = runOnInterpreter(src);
        if (r.output !== expected) return `expected ${JSON.stringify(expected)}, got ${JSON.stringify(r.output)}`;
        return true;
    });
}

test('VM: source using a method call still resolves after the guard', () => {
    // 守卫按 `\bv<idx>\b` 判定，方法调用/内置调用都不得被误伤。
    const r = runOnVm('a = [3.0 4.0]\nfn m(x) { return floor(x) }\nprint(m(len(a)))');
    if (r.error) return `VM raised ${r.error}`;
    if (r.output !== '2') return `expected "2", got ${JSON.stringify(r.output)}`;
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
