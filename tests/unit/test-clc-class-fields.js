/**
 * CLC 类字段类型：**形参名 ≠ 字段名** 的构造器。
 *
 * 修复前（2026-11-16）两个独立缺陷叠在一起：
 *
 *   1. 调用点推断（`Pair(7, "x")`）只按「形参序号」落地，并且把
 *      `initInfo.params[i]` 直接当字段名去查 ——
 *      `init(a, b) { this.first = a  this.second = b }` 里 `a`/`b` 根本不是字段，
 *      于是字段保持默认 `long long`，而形参被改成 `char*`，生成
 *        typedef struct { long long first; long long second; } SlPair;
 *        sl_Pair_init(SlPair* self, long long sl_a, char* sl_b) { self->second = sl_b; }
 *      gcc: assignment to 'long long int' from 'char *'
 *   2. 方法形参根本不支持类型标注：`init(a: A, b: B)` 报
 *      `Parse Error - Expected ')' after parameters`，而 `fn f(x: T)` 一直是合法的。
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
const TMPDIR = path.join(os.tmpdir(), `seed-clc-class-${process.pid}-${Date.now()}`);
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
    const cFile = path.join(TMPDIR, `c_${id}.c`);
    const exeFile = path.join(TMPDIR, `c_${id}.exe`);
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
console.log('  CLC class field-type tests');
console.log('='.repeat(60));

test('泛型类多字段：init(a, b) 写进 first/second（名字不同）', () => {
    const r = compileAndRun(`
class Pair<A B> {
  first: A
  second: B
  init(a, b) {
    this.first = a
    this.second = b
  }
}
p = Pair(7, "x")
print(p.first)
print(p.second)
`);
    const want = '7\nx';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('方法形参类型标注 init(a: A, b: B) 能解析', () => {
    const r = compileAndRun(`
class Pair<A B> {
  first: A
  second: B
  init(a: A, b: B) {
    this.first = a
    this.second = b
  }
}
p = Pair(1, "y")
print(p.first)
print(p.second)
`);
    const want = '1\ny';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

test('非泛型类同样受益：形参名与字段名不同', () => {
    const r = compileAndRun(`
class Rec {
  id: int
  name: string
  init(k, n) {
    this.id = k
    this.name = n
  }
}
r = Rec(3, "abc")
print(r.id)
print(r.name)
`);
    const want = '3\nabc';
    return r.stdout === want || `expected ${JSON.stringify(want)}, got ${JSON.stringify(r.stdout)}`;
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (e) { /* 不存在或被占用都无所谓 */ }
if (failed > 0) process.exit(1);
