// physics2d_demo 三路径一致性回归（VM 侧）
//
// 背景（2026-11-16）：`node dist/cli.js --vm examples/clc/physics2d_demo.seed` 曾直接报
// `Unknown module 'physics2d'` —— VM 的 import 只按进程 cwd 解析，而且**裸模块名**
// （不带 ./ 或 .seed）根本不走文件解析，只当内置模块查表。同一条命令换成默认解释器
// 却能跑，因为解释器/CLC 早就是「源文件目录优先、cwd 兜底」。
//
// 修好后 VM 才真正跑起来，随即暴露两个更深的问题（都在本文件覆盖）：
//   1. 编译期 import 内联用的也是 cwd 口径，导致退化成运行期子 VM 加载 ——
//      子 VM 编译出的函数带着它自己的全局槽位号，在主 VM 里执行静默读到 undefined；
//   2. 编译器把「函数内既赋常量、又自增同名变量」的**模块级全局**当成函数局部
//      （physics2d 的 satNX/satNY），SAT 选出的法向退回 (0,0)，盒子互相穿透。
//
// 本测试的判据就是 demo 自己的判据：4 个 CHECK 全 1，且 VM 与解释器**逐行一致**。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
const { Interpreter } = require(path.join(__dirname, '..', '..', 'dist', 'core', 'interpreter.js'));
const { parse } = require(path.join(__dirname, '..', '..', 'dist', 'core', 'parser.js'));

console.log('='.repeat(60));
console.log('  VM physics2d demo consistency');
console.log('='.repeat(60));

const ROOT = path.join(__dirname, '..', '..');
const DEMO = path.join(ROOT, 'examples', 'clc', 'physics2d_demo.seed');
const SRC = fs.readFileSync(DEMO, 'utf8');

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

function runOnVm() {
    const vm = new SeedLangVM({ executionGuard: false, sourcePath: DEMO });
    const r = vm.run(SRC);
    if (!r || !r.success) return { error: String((r && r.error) || 'unknown') };
    return { lines: (r.output || []).map(String) };
}

/**
 * 用解释器跑同一份源码。不能走 `Interp.run(src)` 快捷入口：它不接 sourcePath，
 * 只能按 cwd 解析 import —— 而这份 demo 的 `import "physics2d"` 只有靠源文件目录才找得到。
 */
function runOnInterpreter() {
    const interp = new Interpreter({ mirrorPrintToConsole: false, sourcePath: DEMO });
    try {
        interp.interpret(parse(SRC));
    } catch (e) {
        return { error: (e && e.message) ? e.message : String(e) };
    }
    return { lines: (interp.getOutput() || []).map(String) };
}

const vmRun = runOnVm();

test('VM 能在 sourcePath 下加载 physics2d（修复前：Unknown module）', () => {
    if (vmRun.error) return `VM 报错 ${vmRun.error.split('\n')[0]}`;
    if (!vmRun.lines.includes('DEMO_DONE')) return '没有跑到 DEMO_DONE';
    return true;
});

test('VM 的 4 个场景 CHECK 全为 1', () => {
    if (vmRun.error) return `VM 报错 ${vmRun.error.split('\n')[0]}`;
    const checks = vmRun.lines.filter(l => /^CHECK S\d+ /.test(l));
    if (checks.length !== 4) return `期望 4 条 CHECK，实际 ${checks.length}`;
    const bad = checks.filter(l => !/^CHECK S\d+ 1$/.test(l));
    if (bad.length) return `未通过：${bad.join(', ')}`;
    return true;
});

test('VM 与解释器输出逐行一致', () => {
    if (vmRun.error) return `VM 报错 ${vmRun.error.split('\n')[0]}`;
    const itRun = runOnInterpreter();
    if (itRun.error) return `解释器报错 ${itRun.error}`;
    const a = vmRun.lines;
    const b = itRun.lines;
    if (a.length !== b.length) return `行数不同 VM=${a.length} 解释器=${b.length}`;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return `第 ${i + 1} 行不同：VM=${JSON.stringify(a[i])} 解释器=${JSON.stringify(b[i])}`;
    }
    return true;
});

test('VM 不再依赖 cwd（换到临时目录仍能跑完）', () => {
    const prev = process.cwd();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-vm-phys-'));
    let r;
    try {
        process.chdir(tmp);
        r = runOnVm();
    } finally {
        process.chdir(prev);
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    }
    if (r.error) return `VM 报错 ${r.error.split('\n')[0]}`;
    if (!r.lines.includes('DEMO_DONE')) return '没有跑到 DEMO_DONE';
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
