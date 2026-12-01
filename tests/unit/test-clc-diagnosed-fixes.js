/**
 * **检测报告里 7 个已定位缺陷的回归测试**（2026-11-26 修复）。
 *
 * 每一例都写成「修复前的可复现形态 → 修复后的期望输出」，全部对得上才算过：
 *
 *   1. CLC：子类省略 `init` 时构造参数丢失（gcc 拒绝；tcc 降级后静默丢字段）
 *   2. CLC：整数除法结果（double）参与位运算 → `invalid operands to binary |`
 *      （raiden_win32.seed 现场重编必死在这条）
 *   3. CLC：宏调用被降级成 `(sl_macro_x(args), 0)` 恒返回 0
 *   4. CLC：`import "x" as m` 别名生成 `sl_unknown` / 未声明符号
 *   5. 解释器：顶层 `await <用户 async fn>()` 绑到裸 Promise（打印 undefined，VM 正常）
 *   6. tools/seed-format：`=>` 被运算符空格规则拆成 `= >`，格式化后无法解析
 *   7. `--subsystem console` 带上 `-municode` → ld 找不到 `wWinMain`（必然降级 tcc）
 *
 * 1–4 需要本机 C 编译器；没有就这四条 SKIP。5–7 与编译器无关，始终执行。
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveGcc, envWithCompilerOnPath } = require(path.join(__dirname, '..', '..', 'tools', 'resolve-gcc.js'));
const GCC = (() => {
    const g = resolveGcc();
    return g ? g.replace(/^"|"$/g, '') : null;
})();
const GCC_ENV = envWithCompilerOnPath(GCC);
const TMPDIR = path.join(os.tmpdir(), `seed-clc-diag-${process.pid}-${Date.now()}`);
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

function compileAndRun(seedCode, options = {}) {
    const id = ++testId;
    const cFile = path.join(TMPDIR, `d_${id}.c`);
    const exeFile = path.join(TMPDIR, `d_${id}.exe`);
    try {
        const cCode = getCli().compileToC(seedCode, options);
        fs.writeFileSync(cFile, cCode);
        execFileSync(GCC, ['-O0', '-w', '-o', exeFile, cFile, '-lm'], {
            stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV,
        });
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

/** 只看生成的 C（不需要编译器）：用于断言「不再出现静默错值的形状」。 */
function compileOnly(seedCode, options = {}) {
    return getCli().compileToC(seedCode, options);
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
    run(name, fn);
}

function run(name, fn) {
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

function expectStdout(r, want) {
    const w = want.trim();
    return r.stdout === w || `expected ${JSON.stringify(w)}, got ${JSON.stringify(r.stdout)}`;
}

console.log('='.repeat(60));
console.log('  CLC / interpreter diagnosed-fix regression tests');
console.log('='.repeat(60));

// ---- 1. 子类省略 init ----
test('子类省略 init 时继承父类构造签名（不再 too many arguments）', () => {
    const r = compileAndRun(`
class Animal {
  init(n) { this.n = n }
  speak() { return "sound:" + this.n }
}
class Cat extends Animal {
  speak() { return "meow:" + this.n }
}
c = Cat("Rin")
print(c.n)
print(c.speak())
d = Animal("Bob")
print(d.speak())
`);
    return expectStdout(r, 'Rin\nmeow:Rin\nsound:Bob');
});

// ---- 2. 整数除法参与位运算 ----
test('除法结果参与 & | 时按整数运算（raiden 的 ratio * 0x01000000）', () => {
    const r = compileAndRun(`
life = 30
maxLife = 60
ratio = life * 255 / maxLife
print(ratio)
c = 255 & 0x00FFFFFF | (ratio * 0x01000000)
print(c)
`);
    return expectStdout(r, '127.5\n2139095295');
});

// ---- 3. 宏 ----
test('宏调用在 CLC 里真正展开（不再恒返回 0）', () => {
    const r = compileAndRun(`
macro twice(x) { x * 2 }
print(twice!(21))
print(twice!(5))
`);
    const out = expectStdout(r, '42\n10');
    if (out !== true) return out;
    const c = compileOnly('macro twice(x) { x * 2 }\nprint(twice!(1))\n');
    return !/sl_macro_/.test(c) || 'generated C still references sl_macro_* placeholders';
});

// ---- 4. import as ----
test('import "x" as m 的别名成员访问（不再 sl_unknown / sl_lib undeclared）', () => {
    const libPath = path.join(TMPDIR, 'diag_mod_lib.seed');
    const mainPath = path.join(TMPDIR, 'diag_mod_main.seed');
    fs.writeFileSync(libPath, 'export fn triple(x) { return x * 3 }\nexport NAME = "lib"\n');
    const mainSrc = 'import diag_mod_lib as lib\nprint(lib.triple(7))\nprint(lib.NAME)\n';
    fs.writeFileSync(mainPath, mainSrc);
    const r = compileAndRun(mainSrc, { sourcePath: mainPath });
    const out = expectStdout(r, '21\nlib');
    if (out !== true) return out;
    const c = compileOnly(mainSrc, { sourcePath: mainPath });
    return !/sl_unknown/.test(c) || 'generated C still emits sl_unknown';
});

// ---- 5. 解释器顶层 await ----
run('解释器顶层 await <async fn> 得到真值（与 VM 一致）', () => {
    // 走真实 CLI 路径（就是用户踩到的场景），比对解释器与 --vm 两条后端的输出。
    const src = path.join(TMPDIR, 'diag_top_await.seed');
    fs.writeFileSync(src, 'async fn work() { sleep(10)  return "done" }\nr = await work()\nprint(r)\n');
    const cli = path.join(__dirname, '..', '..', 'dist', 'cli.js');
    const read = (extra) => {
        const r = spawnSync(process.execPath, [cli, src, ...extra], {
            encoding: 'utf-8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
        });
        const lines = (r.stdout || '').replace(/\r\n/g, '\n').trim().split('\n').map(s => s.trim()).filter(Boolean);
        return lines[lines.length - 1] || '';
    };
    const interpOut = read([]);
    const vmOut = read(['--vm']);
    if (interpOut !== 'done') return `interpreter printed ${JSON.stringify(interpOut)} (want "done")`;
    if (vmOut !== interpOut) return `interpreter ${JSON.stringify(interpOut)} != VM ${JSON.stringify(vmOut)}`;
    return true;
});

// ---- 6. seed-format 不拆 => ----
run('seed-format 保留 => （格式化后仍可解析）', () => {
    // 走真实 CLI（seed-format.js 是脚本入口，require 它会打印用法）
    const file = path.join(TMPDIR, 'diag_fmt.seed');
    fs.writeFileSync(file, 'ys = map([1 2 3] (x) => x * x)\nr = match 7 { 1..5 => "low" _ => "high" }\n');
    const tool = path.join(__dirname, '..', '..', 'tools', 'seed-format.js');
    const r = spawnSync(process.execPath, [tool, 'format', file], { encoding: 'utf-8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.status !== 0) return `seed-format failed: ${String(r.stderr || '').split('\n')[0]}`;
    const out = fs.readFileSync(file, 'utf-8');
    if (/=\s+>/.test(out)) return `arrow corrupted: ${JSON.stringify(out)}`;
    if ((out.match(/=>/g) || []).length !== 3) return `expected 3 arrows, got ${JSON.stringify(out)}`;
    // 再解析一遍：格式化产物必须仍然合法
    const { parse } = require(path.join(__dirname, '..', '..', 'dist', 'core', 'parser.js'));
    parse(out, '<fmt>');
    return true;
});

// ---- 7. console 子系统不带 -municode ----
run('console 子系统的链接参数里没有 -municode（否则 ld 找不到 wWinMain）', () => {
    const { getClcWin32GccLinkSuffix } = require(path.join(__dirname, '..', '..', 'dist', 'cli', 'clc_win32_link.js'));
    const consoleFlags = getClcWin32GccLinkSuffix('console');
    if (consoleFlags.includes('-municode')) return `console flags still include -municode: ${consoleFlags.join(' ')}`;
    if (!consoleFlags.includes('-mconsole')) return `console flags missing -mconsole: ${consoleFlags.join(' ')}`;
    const guiFlags = getClcWin32GccLinkSuffix('windows');
    if (!guiFlags.includes('-municode')) return 'GUI flags lost -municode (wWinMain entry needs it)';
    return true;
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
if (failed > 0) process.exit(1);
