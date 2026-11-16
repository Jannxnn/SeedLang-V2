/**
 * CLC 的异常语义：`finally` 必须执行，且 `try/finally`（无 catch）不能吞掉异常。
 *
 * 修复前（2026-11-16）的两处错误：
 *
 *   1. **`try/finally` 没有 catch 时吞异常。** 生成的是
 *      `if (setjmp(...) == 0) { ... } else { /* 什么都不做 *\/ }`，
 *      longjmp 落到本层后直接往下走，执行完 finally 就当异常已经处理过了，
 *      外层 catch 永远收不到。实测嵌套用例：解释器输出 `outer: inner`，
 *      CLC 只输出 `fin`。
 *   2. **未捕获异常直接段错误。** `throw` 生成的是
 *      `longjmp(sl_catch_buf[sl_catch_depth - 1], 1)`，而 `sl_catch_depth` 为 0 时
 *      下标是 -1 —— 越界访问 jmp_buf 数组。实测 exit 139，stderr 只有 shell 的
 *      "Segmentation fault"，而 ROADMAP 里写的是"写 stderr + exit(1)"。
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
const TMPDIR = path.join(os.tmpdir(), `seed-clc-try-${process.pid}-${Date.now()}`);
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

/** 编译并运行，返回 { stdout, stderr, status }（不因非零退出码抛异常）。 */
function compileAndRun(seedCode) {
    const id = ++testId;
    const cFile = path.join(TMPDIR, `t_${id}.c`);
    const exeFile = path.join(TMPDIR, `t_${id}.exe`);
    try {
        const cCode = getCli().compileToC(seedCode);
        fs.writeFileSync(cFile, cCode);
        execFileSync(GCC, ['-O0', '-w', '-o', exeFile, cFile, '-lm'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const r = spawnSync(exeFile, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        // Windows 上 printf 输出 CRLF；断言按 \n 写，这里统一归一化。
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
console.log('  CLC try / finally / throw tests');
console.log('='.repeat(60));

test('finally 在正常路径上也执行', () => {
    const r = compileAndRun(`
try {
  print("body")
} catch(e) {
  print("never")
} finally {
  print("fin")
}
print("after")
`);
    const want = 'body\nfin\nafter';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('try/finally（无 catch）执行 finally 后把异常交给外层 catch', () => {
    const r = compileAndRun(`
try {
  try {
    throw "inner"
  } finally {
    print("fin")
  }
} catch(e) {
  print("outer: " + e)
}
`);
    const want = 'fin\nouter: inner';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('未捕获异常：写 stderr 并以 1 退出（不是段错误）', () => {
    const r = compileAndRun(`
throw "boom"
print("after")
`);
    if (r.stdout !== '') return `expected empty stdout, got ${JSON.stringify(r.stdout)}`;
    if (r.status !== 1) return `expected exit 1, got ${r.status}`;
    if (!/Runtime Error: boom/.test(r.stderr)) return `stderr should mention "Runtime Error: boom", got ${JSON.stringify(r.stderr)}`;
    return true;
});

test('catch 正常处理后不重复抛出', () => {
    const r = compileAndRun(`
try {
  throw "x"
} catch(e) {
  print("caught: " + e)
}
print("after")
`);
    const want = 'caught: x\nafter';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

// ---------------------------------------------------------------- try 体内的 return
//
// 修复前（2026-11-16）：C 里的 `return` 直接跳函数出口，而 finally 只是拼在 try 块
// **后面**的一段顺序代码 —— 于是 try 体内的 return 会跳过 finally。
// 实测 `fn f(v) { try { match … } finally { print("fin") } }` CLC 输出 `7`，
// 解释器输出 `fin` + `7`。

test('try 体内的 return 会先跑 finally（match 分支里也成立）', () => {
    const r = compileAndRun(`
fn f(v) {
  try {
    r = match v {
      1 => { return 7 }
      _ => { r = 3 }
    }
  } finally {
    print("fin")
  }
  return 0
}
print(f(1))
print(f(2))
`);
    const want = 'fin\n7\nfin\n0';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('循环体内的 return 也会先跑 finally', () => {
    const r = compileAndRun(`
fn g() {
  i = 0
  try {
    while i < 3 {
      i = i + 1
      if i == 2 { return i }
    }
  } finally {
    print("loop-fin")
  }
  return -1
}
print(g())
`);
    const want = 'loop-fin\n2';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('返回值在 finally 之前求值（finally 改变量不影响返回值）', () => {
    const r = compileAndRun(`
fn h() {
  x = 10
  try {
    return x
  } finally {
    x = 99
  }
}
print(h())
`);
    const want = '10';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('catch 块里的 return 同样先跑 finally', () => {
    const r = compileAndRun(`
fn k() {
  try {
    throw "x"
  } catch(e) {
    return 2
  } finally {
    print("catch-fin")
  }
}
print(k())
`);
    const want = 'catch-fin\n2';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (e) { /* 不存在或被占用都无所谓 */ }
if (failed > 0) process.exit(1);
