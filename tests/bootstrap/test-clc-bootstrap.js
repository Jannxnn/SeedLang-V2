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
 *
 * ⚠️ 2026-12-02 修正：哈希不一致**默认就是 FAIL**，不再静默 SKIP。
 * 旧行为（`return 'SKIP'` 除非 SEED_CLC_BOOTSTRAP_STRICT=1）意味着这条门禁只有在
 * 有人手动打开环境变量时才可能变红——而它同时又被 `*.exe` 的 gitignore 挡在 CI 之外，
 * 于是「结构上不可能失败」。静默降级比没有门禁更糟：它会让人以为已经验过了。
 * 想只验证「种子编译器自身收敛」而不依赖签入二进制，用
 *   npm run verify:clc-fixedpoint -- --from-source
 * 那条链从 TS CLC 重建 stage0，零二进制依赖，CI 跑的就是它。
 *
 * `SEED_CLC_BOOTSTRAP_STRICT=1` 仍保留，作用变成「把前置条件缺失的 SKIP 也当失败」。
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
        return execFileSync(exe, args, { env: GCC_ENV, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30000, ...opts });
    } catch (e) {
        return { error: e.stderr || e.stdout || e.message || String(e), ok: false, status: e.status };
    }
}

/** 把子进程失败原因带入断言，避免只剩「文件没生成」这种无诊断失败。 */
function runOrThrow(exe, args, label, opts) {
    const r = runCmd(exe, args, opts);
    if (r && r.error) {
        throw new Error(`${label} failed (exit ${r.status}): ${String(r.error).trim().slice(0, 1200)}`);
    }
    return r;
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

    /**
     * 前置条件缺失时带**原因码**跳过。套件里这条用例声明了
     * skipReasons: ['no-signed-exe', 'no-gcc'] —— 只有这两种原因允许跳过。
     * 别的原因（例如种子文件丢了）会直接算失败：那不是环境差异，是检出坏了。
     */
    const missing = [];
    if (!fs.existsSync(CLC_CLI)) missing.push('no-signed-exe');
    if (!fs.existsSync(SEED_SOURCE)) missing.push('no-seed');
    if (!findGcc()) missing.push('no-gcc');
    if (missing.length > 0) {
        return {
            results: [{ name: 'CLC prerequisites', ok: 'SKIP', reason: missing[0], ms: '0.0' }],
            total: 0, passed: 0, failed: 0, skipped: 1,
        };
    }

    const gccExe = findGcc();
    GCC_ENV = envWithCompilerOnPath(gccExe);
    if (!gccBuildsHelloWorld(gccExe)) {
        return {
            results: [{ name: `C compiler "${gccExe}" cannot build a hello-world`, ok: 'SKIP', reason: 'no-gcc', ms: '0.0' }],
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
            // 484KB 的 C 在 -O0 -g 下编译也会逼近 30s 默认超时，单独放宽。
            return runCmd(gccExe, args, { env, cwd: tmpdir, timeout: 300000 });
        }

        // Test 1: Self-bootstrap fixed point
        results.push(test('Self-bootstrap fixed point', () => {
            const clcCli = CLC_CLI;
            // exe 解析不了类型标注，先擦（擦除后与原 seed 等价）
            const seedSrc = seedSourceForExe(tmpdir);

            const boot1C = path.join(tmpdir, 'boot1.c');
            // ⚠️ 签入编译器编 233KB 的完整种子实测 ~60s，超过 runCmd 的 30s 默认超时，
            // 会被误判成回归。种子每长一次就要重新核这个数——这里给足 5 分钟。
            runOrThrow(clcCli, [seedSrc, boot1C], 'clc_cli.exe -> boot1.c', { cwd: tmpdir, timeout: 300000 });
            if (!fs.existsSync(boot1C)) throw new Error('boot1.c not generated');

            const boot1Exe = path.join(tmpdir, 'boot1.exe');
            const cr = gccCompile(boot1C, boot1Exe);
            if (cr.error) throw new Error('gcc boot1: ' + cr.error);
            if (!fs.existsSync(boot1Exe)) throw new Error('boot1.exe not generated');

            const boot2C = path.join(tmpdir, 'boot2.c');
            // 自举编译是一轮完整 Seed 编译器跑整份 clc_cli_full.seed；30s 在慢机器上
            // 会超时并被误判成语义回归。这里单独放宽，不能用通用命令超时。
            // ⚠️ -O0 构建的编译器实测 ~176s，180s 太紧（并发负载下必然超），给 10 分钟。
            runOrThrow(boot1Exe, [seedSrc, boot2C], 'boot1.exe -> boot2.c', { cwd: tmpdir, timeout: 600000 });
            if (!fs.existsSync(boot2C)) throw new Error('boot2.c not generated');

            const h1 = sha256(boot1C);
            const h2 = sha256(boot2C);
            if (h1 !== h2) {
                // 两种成因必须区分开，否则用户只会看到一句无信息量的 hash 不等：
                //   ① 签入的 clc_cli.exe 过期 —— 它编出的 boot1.c 与种子编译器自己的输出不同；
                //   ② 种子编译器的代码生成不幂等（整数推断翻转 / 常量池顺序变化）。
                // ① 占绝大多数，且重编 exe 就能修。
                throw new Error(
                    `SHA256 mismatch: ${h1.slice(0, 16)}... vs ${h2.slice(0, 16)}...\n` +
                    `        ① 先重编签入编译器：node dist/cli.js selfhost/clc/clc_cli_full.seed --compile-c ` +
                    `-o /tmp/clc.c && gcc -O0 /tmp/clc.c -o selfhost/clc/clc_cli.exe -I tools/clc -lm\n` +
                    `        ② 仍不一致就是代码生成不幂等，用零依赖链定位：` +
                    `npm run verify:clc-fixedpoint -- --from-source --keep`
                );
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
            // Must NOT contain assignment to sl_null() on the expression line.
            // 注意断言要锚定**语句行首**：局部量声明 `SlValue result = sl_null();`
            // 是必需的空值初始化（闭包捕获可能读到尚未赋值的局部量），不是回归。
            if (/^\s*result = sl_null\(\)/m.test(content)) {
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
    const strict = process.env.SEED_CLC_BOOTSTRAP_STRICT === '1';
    console.log('\n=== CLC Self-Bootstrap Regression ===\n');
    for (const r of results) {
        // SKIP 必须带原因码（[SKIP:no-gcc]），套件据此判断这次跳过是否在允许范围内。
        const status = r.ok === true ? 'OK' : r.ok === 'SKIP' ? `SKIP:${r.reason || 'unknown'}` : 'FAIL';
        console.log(`  [${status}] ${r.name} (${r.ms}ms)`);
    }
    const strictSkipFailed = strict && skipped > 0;
    const status = failed > 0 || strictSkipFailed ? 'FAIL' : 'OK';
    const reasons = [];
    if (failed > 0) reasons.push('REGRESSION DETECTED');
    if (strictSkipFailed) reasons.push('STRICT MODE: SKIP treated as FAIL');
    console.log(`\n  Summary: ${passed} passed, ${failed} failed, ${skipped} skipped${reasons.length ? ' — ' + reasons.join(' / ') : ''}`);
    if (failed > 0 || strictSkipFailed) process.exit(1);
    process.exit(0);
}

main();