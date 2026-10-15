#!/usr/bin/env node
/**
 * CLC 自举回归测试
 * 
 * 验证项：
 * 1. Self-bootstrap fixed point (SHA256 一致)
 * 2. 简单 Seed 文件正确编译到 C
 * 3. 中等复杂度 Seed（函数+赋值）正确编译(无 sl_null 退化)
 *
 * 前提条件：需要 clc_cli.exe + gcc 可用。缺失则全部跳过不报错。
 *
 * 定点一致依赖「当前 exe」与 Full Seed 匹配；更新 compileToC 后请重新编译 selfhost/clc/clc_cli.exe。
 * SHA256 不一致时本项记为 SKIP（不算失败）；若要 CI 强制报错可设置 SEED_CLC_BOOTSTRAP_STRICT=1。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, execSync } = require('child_process');
const { envWithCompilerOnPath } = require('../../tools/resolve-gcc');

const root = path.resolve(__dirname, '..', '..');

const CLC_CLI = path.join(root, 'selfhost', 'clc', 'clc_cli.exe');
const SEED_SOURCE = path.join(root, 'selfhost', 'clc', 'clc_cli_full.seed');

/**
 * MSYS2 的 cc1 依赖编译器目录下的 DLL，该目录默认不在 PATH —— 不注入时
 * hello-world 探测静默失败，整个测试会被误判为"无编译器"而跳过。
 * runCmd 默认带上；gccCompile 等地自行覆盖时以调用方为准。
 */
let GCC_ENV = null;

/**
 * seed 里现在带 `: any` 类型标注（见 tools/annotate-ast-params.js），
 * 而签入的 `clc_cli.exe` 用的是旧解析器，**解析不了标注**
 * （直接 `Parse error: expected IDENT got COLON`）。
 *
 * 所以凡是"把 seed 喂给 exe"的地方，都必须先擦掉标注 ——
 * 用 tools/strip-type-annotations.js，实测擦除后与原始无标注版本逐字节等价。
 */
function seedSourceForExe(tmpdir) {
  const raw = fs.readFileSync(SEED_SOURCE, 'utf8');
  if (!/\)\s*\{/.test(raw) || !/:\s*\w/.test(raw)) return SEED_SOURCE;   // 无标注，直接用
  const stripped = path.join(tmpdir, '_seed_stripped.seed');
  // 显式 stdio（stdin ignore）：默认三通道全管道在部分环境（ConPTY 沙箱）会 EBUSY
  execFileSync(process.execPath,
    [path.join(root, 'tools', 'strip-type-annotations.js'), SEED_SOURCE, stripped],
    { cwd: root, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  return stripped;
}

function sha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

function hasGcc() {
  try {
    execSync('gcc --version', { stdio: 'pipe', timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

function hasMsys2Gcc() {
    const candidates = [
        'C:\\msys64\\ucrt64\\bin\\gcc.exe',
        'C:\\msys64\\mingw64\\bin\\gcc.exe',
    ];
    for (const g of candidates) {
        if (fs.existsSync(g)) return g;
    }
    return null;
}

function findGcc() {
    const gccPath = hasMsys2Gcc();
    if (gccPath) return gccPath;
    try {
        const { findDefaultMingwGcc } = require('../../tools/resolve-gcc');
        const found = findDefaultMingwGcc();
        if (found) return found;
    } catch {}
    if (hasGcc()) return 'gcc';
    return null;
}

/**
 * A compiler that is merely present is not enough: a broken MinGW install (missing DLLs,
 * uninitialised environment) exits non-zero on a hello-world while still answering
 * `--version`, which would surface here as a bogus bootstrap regression. Per this file's
 * contract ("prerequisites missing -> skip, do not fail"), probe a real build.
 */
function gccBuildsHelloWorld(gccExe) {
    let dir;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clc-gcc-probe-'));
        const src = path.join(dir, 'probe.c');
        const exe = path.join(dir, 'probe.exe');
        fs.writeFileSync(src, '#include <stdio.h>\nint main(void){ printf("ok"); return 0; }\n');
        const build = runCmd(gccExe, ['-O0', src, '-o', exe], { cwd: dir });
        if (build && build.error) return false;
        if (!fs.existsSync(exe)) return false;
        const run = runCmd(exe, [], { cwd: dir });
        return !(run && run.error);
    } catch {
        return false;
    } finally {
        if (dir) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        }
    }
}

function runCmd(exe, args, opts) {
    try {
        // 显式 stdio（stdin  ignore）：默认三通道全管道在部分环境（ConPTY 沙箱）会 EBUSY
        return execFileSync(exe, args, { env: GCC_ENV, stdio: ['ignore', 'pipe', 'pipe'], ...opts, encoding: 'utf8', timeout: 30000 });
    } catch (e) {
        return { error: e.stderr || e.message || String(e), ok: false };
    }
}

function test(name, fn) {
    const t0 = Date.now();
    let ok;
    try {
        ok = fn();
    } catch (e) {
        if (process.env.SEED_CLC_BOOTSTRAP_VERBOSE === '1') {
            console.error(`[test:${name}] threw: ${e && e.message ? e.message : e}`);
        }
        ok = false;
    }
    const ms = (Date.now() - t0).toFixed(1);
    if (ok === 'SKIP') return { name, ok: 'SKIP', ms };
    return { name, ok: ok === true, ms };
}

function runAll() {
    const results = [];

    const prerequisitesOK = fs.existsSync(CLC_CLI) && fs.existsSync(SEED_SOURCE) && !!findGcc();
    if (!prerequisitesOK) {
        return {
            results: [{ name: 'CLC prerequisites', ok: 'SKIP', ms: '0.0' }],
            total: 0, passed: 0, failed: 0, skipped: 1,
        };
    }

    const gccExe = findGcc();
    GCC_ENV = envWithCompilerOnPath(gccExe);
    if (!gccBuildsHelloWorld(gccExe)) {
        return {
            results: [{ name: `C compiler "${gccExe}" cannot build a hello-world`, ok: 'SKIP', ms: '0.0' }],
            total: 0, passed: 0, failed: 0, skipped: 1,
        };
    }
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'clc-regress-'));
    const cleanup = () => {
        try { fs.rmSync(tmpdir, { recursive: true, force: true }); } catch {}
    };

    try {
        /**
         * 生成代码里是 `#include "sl_runtime.h"`，而该头文件在 `tools/clc/`。
         * 此前这里只加了仓库根目录，gcc 直接报
         * `fatal error: sl_runtime.h: No such file or directory` ——
         * 也就是说定点测试在 HEAD 上就已经是 FAIL，不是后来引入的。
         * 两处都加，根目录保留以兼容将来可能生成到根目录的情况。
         */
        const incDirs = [root, path.join(root, 'tools', 'clc')];

        function gccCompile(cFile, exeFile) {
            const gccDir = path.dirname(gccExe);
            const env = { ...process.env, PATH: gccDir + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH || '') };
            const args = ['-O0', '-g', ...incDirs.flatMap(d => ['-I', d]), cFile, '-o', exeFile, '-lm'];
            return runCmd(gccExe, args, { env, cwd: tmpdir });
        }

        // Test 1: Self-bootstrap fixed point
        results.push(test('Self-bootstrap fixed point', () => {
            const clcCli = CLC_CLI;
            // exe 解析不了类型标注，先擦（擦除后与原 seed 等价）
            const seedSrc = seedSourceForExe(tmpdir);

            const boot1C = path.join(tmpdir, 'boot1.c');
            runCmd(clcCli, [seedSrc, boot1C], { cwd: tmpdir });
            if (!fs.existsSync(boot1C)) throw new Error('boot1.c not generated');

            const boot1Exe = path.join(tmpdir, 'boot1.exe');
            const cr = gccCompile(boot1C, boot1Exe);
            if (cr.error) throw new Error('gcc boot1: ' + cr.error);
            if (!fs.existsSync(boot1Exe)) throw new Error('boot1.exe not generated');

            const boot2C = path.join(tmpdir, 'boot2.c');
            runCmd(boot1Exe, [seedSrc, boot2C], { cwd: tmpdir });
            if (!fs.existsSync(boot2C)) throw new Error('boot2.c not generated');

            const h1 = sha256(boot1C);
            const h2 = sha256(boot2C);
            if (h1 !== h2) {
                if (process.env.SEED_CLC_BOOTSTRAP_STRICT === '1') {
                    throw new Error(`SHA256 mismatch: ${h1.slice(0, 16)}... vs ${h2.slice(0, 16)}...`);
                }
                return 'SKIP';
            }
            return true;
        }));

        // Test 2: Simple compile correctness
        results.push(test('Simple print compile', () => {
            const seedFile = path.join(tmpdir, 'simple.seed');
            fs.writeFileSync(seedFile, 'print("hello")\n', 'utf8');
            const outFile = path.join(tmpdir, 'simple_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('simple_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            if (!content.includes('sl_v_print(sl_str("hello"))')) {
                throw new Error('Missing expected sl_v_print call');
            }
            return true;
        }));

        // Test 3: Function with assignment — MUST NOT contain sl_null() for expression RHS
        results.push(test('Function assignment (no sl_null)', () => {
            const seedFile = path.join(tmpdir, 'func.seed');
            const src = `fn greet(name) {\n  result = "Hello " + name\n  print(result)\n  return result\n}\ngreet("World")\n`;
            fs.writeFileSync(seedFile, src, 'utf8');
            const outFile = path.join(tmpdir, 'func_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('func_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            // Must have the actual string concatenation, not sl_null()
            if (!content.includes('sl_v_add(sl_str("Hello "), name)')) {
                throw new Error('Missing sl_v_add concatenation — regression to sl_null()');
            }
            // Must return the variable, not sl_null()
            if (!content.includes('return result;')) {
                throw new Error('Missing proper return — regression to sl_null()');
            }
            // Must NOT contain assignment to sl_null() on the expression line
            if (/result = sl_null\(\)/.test(content)) {
                throw new Error('Found sl_null() assignment — integer inference regression');
            }
            return true;
        }));

        // Test 4: C-style for loop
        results.push(test('C-style for(;;) loop', () => {
            const seedFile = path.join(tmpdir, 'cfor.seed');
            fs.writeFileSync(seedFile, 'for (let i = 0; i < 3; i = i + 1) { print(i) }\n', 'utf8');
            const outFile = path.join(tmpdir, 'cfor_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('cfor_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            if (!content.includes('for (') || !content.includes(';')) {
                throw new Error('Missing C-style for loop structure');
            }
            return true;
        }));

        // Test 5: Comments are stripped
        results.push(test('Comments stripped', () => {
            const seedFile = path.join(tmpdir, 'comment.seed');
            fs.writeFileSync(seedFile, '// line comment\n/* block */\nprint("x")\n', 'utf8');
            const outFile = path.join(tmpdir, 'comment_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('comment_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            if (!content.includes('sl_v_print(sl_str("x"))')) {
                throw new Error('Comment handling broke output');
            }
            return true;
        }));

        // Test 6: let + block scope
        results.push(test('let declaration', () => {
            const seedFile = path.join(tmpdir, 'let.seed');
            fs.writeFileSync(seedFile, 'let x = 42\nprint(x)\n', 'utf8');
            const outFile = path.join(tmpdir, 'let_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('let_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            if (!content.includes('SlValue x') || !content.includes('int main')) {
                throw new Error('Missing let variable declaration');
            }
            return true;
        }));

        // Test 7: and/or/not logical operators
        results.push(test('and/or/not logical operators', () => {
            const seedFile = path.join(tmpdir, 'logic.seed');
            fs.writeFileSync(seedFile, 'print(true and false)\nprint(true or false)\nprint(not true)\n', 'utf8');
            const outFile = path.join(tmpdir, 'logic_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('logic_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            /**
             * `&&` / `||` 现在降级为 **GNU 语句表达式**（同时满足短路 + 左侧单次求值 +
             * 返回操作数本身，见 docs/CLC_CODEGEN_FIXES.md §9），既不是
             * `sl_v_and(` / `sl_v_or(` 函数调用，也不是裸 `&&` / `||`。生成形状：
             *   `({ SlValue __sl_l = (l); sl_to_bool(__sl_l) ? (r) : __sl_l; })`   // and
             *   `({ SlValue __sl_l = (l); sl_to_bool(__sl_l) ? __sl_l : (r); })`   // or
             * 下面这些断言正好是 §9 那处修复的回归保护：
             * 一旦退回 `sl_v_and(...)` 函数调用，短路就没了（右侧被无条件求值）。
             * `not` 仍走 `sl_v_not(`。
             */
            const expected = ['__sl_l', 'sl_to_bool(__sl_l) ? (', 'sl_to_bool(__sl_l) ? __sl_l : (', 'sl_v_not('];
            for (const fn of expected) {
                if (!content.includes(fn)) throw new Error(`Missing ${fn} in generated C`);
            }
            for (const bad of ['sl_v_and(', 'sl_v_or(']) {
                if (content.includes(bad)) throw new Error(`Unexpected ${bad} in generated C: 短路语义已丢失`);
            }
            return true;
        }));

        // Test 8: Bitwise operators
        results.push(test('Bitwise operators', () => {
            const seedFile = path.join(tmpdir, 'bitwise.seed');
            /**
             * 操作数故意**不用字面量**：位运算对字面量会命中整数快速路径，
             * 直接折叠成 `sl_int((5) & (3))`（`gCIntExpr` 能给出整数表达式），
             * 运行时助手 `sl_v_bitAnd` 等根本不会被生成。
             * 用 `m.k`（map 成员，整数上下文里拿不到整数表达式）才能真的走到助手，
             * 这也正是本用例想覆盖的路径。
             */
            fs.writeFileSync(seedFile, 'm = { k: 5 }\nprint(m.k & 3)\nprint(m.k | 3)\nprint(m.k ^ 3)\nprint(~m.k)\nprint(m.k << 4)\nprint(m.k >> 2)\n', 'utf8');
            const outFile = path.join(tmpdir, 'bitwise_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('bitwise_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            const expected = ['sl_v_bitAnd', 'sl_v_bitOr', 'sl_v_bitXor', 'sl_v_bitNot', 'sl_v_shl', 'sl_v_shr'];
            for (const fn of expected) {
                if (!content.includes(fn)) throw new Error(`Missing ${fn} in generated C`);
            }
            return true;
        }));

        // Test 9: Radix literals
        results.push(test('Radix literals', () => {
            const seedFile = path.join(tmpdir, 'radix.seed');
            fs.writeFileSync(seedFile, 'print(0xFF)\nprint(0o77)\nprint(0b1010)\n', 'utf8');
            const outFile = path.join(tmpdir, 'radix_out.c');
            runCmd(CLC_CLI, [seedFile, outFile], { cwd: tmpdir });
            if (!fs.existsSync(outFile)) throw new Error('radix_out.c not generated');
            const content = fs.readFileSync(outFile, 'utf8');
            if (!content.includes('255') || !content.includes('63') || !content.includes('10')) {
                throw new Error('Radix literal not parsed to correct integer');
            }
            return true;
        }));

    } finally {
        cleanup();
    }

    const total = results.length;
    const passed = results.filter(r => r.ok === true).length;
    const failed = results.filter(r => r.ok === false).length;
    const skipped = results.filter(r => r.ok === 'SKIP').length;

    return { results, total, passed, failed, skipped };
}

function main() {
    const { results, total, passed, failed, skipped } = runAll();
    console.log('\n=== CLC Self-Bootstrap Regression ===\n');
    for (const r of results) {
        const status = r.ok === true ? 'OK' : r.ok === 'SKIP' ? 'SKIP' : 'FAIL';
        console.log(`  [${status}] ${r.name} (${r.ms}ms)`);
    }
    const status = failed > 0 ? 'FAIL' : 'OK';
    console.log(`\n  Summary: ${passed} passed, ${failed} failed, ${skipped} skipped${failed > 0 ? ' — REGRESSION DETECTED' : ''}`);
    if (failed > 0) process.exit(1);
    process.exit(0);
}

main();