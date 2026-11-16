/**
 * CLC 的 match 模式生成：rest / 嵌套解构 / 类型模式。
 *
 * 这些形态在 2026-11-16 之前都是「半实现」，而且**不报错**，只是结果错：
 *
 *   1. `[a, ...rest]` —— 长度条件被写死成 `len == elems.length`，rest 模式永远
 *      匹配不上，静默落到 `_` 分支。
 *   2. 嵌套解构 `[[p, q]]` / `{q: {x}}` —— 条件侧不生成内层判定，绑定侧把
 *      `SlArray*` 当整数传给 `sl_arr_get`，gcc 报
 *      `passing argument 1 ... makes pointer from integer`，整份 C 被拒绝。
 *   3. `n is int` —— 类型名列表里只有 `number`/`num`，`int` 落到默认的
 *      `return '1'`，条件**恒真**，把后面的 `s is string` 全部吃掉。
 *
 * 现状：解释器侧对这些形态支持得比 CLC 更晚（泛型函数调用、对象解构、
 * 类型模式、finally 都还是缺口），所以这里不拿解释器当基准，直接断言 CLC 的输出。
 *
 * 需要本机 C 编译器；没有就整体 SKIP（不是 FAIL）。
 */
const { execFileSync } = require('child_process');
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
const TMPDIR = path.join(os.tmpdir(), `seed-clc-match-${process.pid}-${Date.now()}`);
if (!fs.existsSync(TMPDIR)) fs.mkdirSync(TMPDIR, { recursive: true });

let _cli = null;
function getCli() {
    if (!_cli) _cli = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));
    return _cli;
}

/** 本机编译器能不能用；不能用就整体跳过，避免把环境问题误报成回归。 */
function probeCompiler() {
    if (!GCC) return 'no C compiler found (set SEED_GCC or CC)';
    const src = path.join(TMPDIR, '_probe.c');
    const exe = path.join(TMPDIR, '_probe.exe');
    try {
        fs.writeFileSync(src, '#include <stdio.h>\nint main(void){ printf("ok"); return 0; }\n');
        execFileSync(GCC, ['-O0', '-o', exe, src], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const out = execFileSync(exe, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        return out === 'ok' ? null : 'C compiler produced no output';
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

/** 编译并运行一段 SeedLang，返回 stdout（去尾空白）。 */
function compileAndRun(seedCode) {
    const id = ++testId;
    const cFile = path.join(TMPDIR, `m_${id}.c`);
    const exeFile = path.join(TMPDIR, `m_${id}.exe`);
    try {
        const cCode = getCli().compileToC(seedCode);
        fs.writeFileSync(cFile, cCode);
        execFileSync(GCC, ['-O0', '-w', '-o', exeFile, cFile, '-lm'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        return execFileSync(exeFile, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
console.log('  CLC match pattern tests');
console.log('='.repeat(60));

test('rest 模式 [a, ...rest] 能匹配上（长度条件 >=）', () => {
    const out = compileAndRun(`
arr = [1, 2, 3]
r = match arr {
  [a, ...rest] => a
  _ => 99
}
print(r)
`);
    return out === '1' || `expected 1, got ${JSON.stringify(out)}`;
});

test('rest 模式在恰好等于元素个数时也命中', () => {
    const out = compileAndRun(`
arr = [7]
r = match arr {
  [a, ...rest] => a + 10
  _ => 99
}
print(r)
`);
    return out === '17' || `expected 17, got ${JSON.stringify(out)}`;
});

test('嵌套数组解构 [[p, q]]', () => {
    const out = compileAndRun(`
a = [[1, 2]]
r = match a {
  [[p, q]] => p + q
  _ => 99
}
print(r)
`);
    return out === '3' || `expected 3, got ${JSON.stringify(out)}`;
});

test('嵌套对象解构 {q: {x}}', () => {
    const out = compileAndRun(`
o = {q: {x: 8}}
r = match o {
  {q: {x}} => x
  _ => 99
}
print(r)
`);
    return out === '8' || `expected 8, got ${JSON.stringify(out)}`;
});

test('嵌套模式类型不符时走默认分支（不崩溃）', () => {
    const out = compileAndRun(`
a = [1]
r = match a {
  [[p, q]] => 1
  _ => 99
}
print(r)
`);
    return out === '99' || `expected 99, got ${JSON.stringify(out)}`;
});

test('类型模式 n is int 不吞掉后面的分支', () => {
    const out = compileAndRun(`
v = "hi"
r = match v {
  n is int => "int"
  s is string => "str"
  _ => "other"
}
print(r)
`);
    return out === 'str' || `expected str, got ${JSON.stringify(out)}`;
});

test('类型模式 n is int 在整数上命中', () => {
    const out = compileAndRun(`
v = 42
r = match v {
  n is int => "int"
  s is string => "str"
  _ => "other"
}
print(r)
`);
    return out === 'int' || `expected int, got ${JSON.stringify(out)}`;
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (e) { /* 不存在或被占用都无所谓 */ }
if (failed > 0) process.exit(1);
