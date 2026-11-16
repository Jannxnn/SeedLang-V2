/**
 * CLC 的**数组高阶方法**（方法式）回归测试。
 *
 * 2026-11-16 修的三处：
 *   1. `arr.reduce(fn)`（单实参）落到 `sl_arr_reduce(obj, args[0], 0)`，
 *      而 `args[0]` 是闭包占位符 `__CLOSURE_ARG__` → C 里出现未声明标识符。
 *   2. `arr.find(fn)` 的返回值被当元素用，但运行时 `sl_arr_find_closure` 返回的是
 *      「装进长度 1 数组」的元素（C 无法返回多态）→
 *      `assignment to 'long long int' from 'SlArray *'`。
 *   3. 占位符判据只看方法名不看接收者，用户类里的同名方法（`Observable.map`）
 *      也会被塞进占位符 → 整段生成逻辑删除。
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
// 临时目录放到系统临时区：仓库里不会留下 .c/.exe 残渣（Windows 上句柄释放滞后，
// 删不干净时会污染 git status）
const TMPDIR = path.join(os.tmpdir(), `seed-clc-arr-${process.pid}-${Date.now()}`);
if (!fs.existsSync(TMPDIR)) fs.mkdirSync(TMPDIR, { recursive: true });

let _cli = null;
function getCli() {
    if (!_cli) _cli = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));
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

function compileAndRun(seedCode) {
    const id = ++testId;
    const cFile = path.join(TMPDIR, `a_${id}.c`);
    const exeFile = path.join(TMPDIR, `a_${id}.exe`);
    try {
        const cCode = getCli().compileToC(seedCode);
        if (cCode.includes('__CLOSURE_ARG__')) {
            throw new Error('生成的 C 里仍含占位符 __CLOSURE_ARG__');
        }
        fs.writeFileSync(cFile, cCode);
        execFileSync(GCC, ['-O0', '-w', '-o', exeFile, cFile, '-lm'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const r = spawnSync(exeFile, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        return {
            stdout: (r.stdout || '').replace(/\r\n/g, '\n').trim(),
            stderr: (r.stderr || '').replace(/\r\n/g, '\n').trim(),
            status: r.status,
        };
    } finally {
        // Windows 上子进程句柄可能还没释放：带重试删除，避免临时文件堆积
        try { fs.rmSync(cFile, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
        try { fs.rmSync(exeFile, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
    }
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
console.log('  CLC array higher-order methods');
console.log('='.repeat(60));

test('arr.map / arr.filter 与闭包', () => {
    const r = compileAndRun(`
nums = [1, 2, 3, 4]
print(nums.map(fn(x) { return x * 2 }))
print(nums.filter(fn(x) { return x % 2 == 0 }))
`);
    const want = '[2, 4, 6, 8]\n[2, 4]';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('arr.reduce(fn) 不带初始值（原缺陷：占位符写进 C）', () => {
    const r = compileAndRun(`
nums = [1, 2, 3, 4]
print(nums.reduce(fn(a, b) { return a + b }))
`);
    const want = '10';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('arr.reduce(fn, init) 带初始值', () => {
    const r = compileAndRun(`
nums = [1, 2, 3]
print(nums.reduce(fn(a, b) { return a + b }, 10))
`);
    const want = '16';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('arr.find(fn) 返回元素本身（原缺陷：把 SlArray* 当元素）', () => {
    const r = compileAndRun(`
nums = [1, 2, 3]
f = nums.find(fn(x) { return x > 1 })
print(f)
`);
    const want = '2';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('arr.some / every / forEach / findIndex', () => {
    const r = compileAndRun(`
nums = [1, 2, 3]
print(nums.some(fn(x) { return x == 2 }))
print(nums.every(fn(x) { return x > 0 }))
print(nums.findIndex(fn(x) { return x > 2 }))
total = 0
nums.forEach(fn(x) { print(x) })
`);
    // some/every 是布尔语义：第三轮让 `print` 对这类内置也按 true/false 输出，
    // 与解释器一致（此前 CLC 打 1、解释器打 true）。
    const want = 'true\ntrue\n2\n1\n2\n3';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (e) { /* 不存在或被占用都无所谓 */ }
if (failed > 0) process.exit(1);
