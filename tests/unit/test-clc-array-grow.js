// CLC 稀疏/越界下标写的契约：**扩长度、空洞补 null**（与解释器 / VM 一致）
//
// 背景（2026-11-23 第二轮）：解释器与 VM 早已把 `a[5] = 9` 实现成「扩 len 到 6、
// 中间补 null」，CLC 原生只 `sl_arr_ensure` 扩了 **cap**、不动 **len**：
//
//   a = [1 2 3]; a[3] = 9
//   解释器  len=4  a[3]=9
//   CLC     len=3  a[3]=9          ← len 骗人；b[4] 这类空洞读还是堆上的垃圾值
//
// 修法：运行时 `sl_arr_extend_to`（有真实空洞时升级 MIXED 并补 sl_null）+
// 三个 setter 的越界分支 + `sl_arr_get*` 的边界检查；ACAE 剥掉 setter 的循环
// 也在裸写前加了 `i < len` 守卫（`acaeRewriteSlArrSetIntForArray`）。
//
// 本测试守住：len 扩展、写入值、空洞读的确定性、负下标不破坏堆、
// 以及「预分配 + 稀疏写 + push」混合场景。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const Interp = require(path.join(ROOT, 'dist', 'index.js'));
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));

console.log('='.repeat(60));
console.log('  CLC Array Grow (sparse write) Tests');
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

const SRC = [
    'a = [1 2 3]',
    'a[3] = 9',
    'print(len(a))',
    'print(a[3])',
    'print(a)',
    'b = [1 2 3]',
    'b[6] = 7',
    'print(len(b))',
    'print(b[6])',
    'print(b)',
    'c = []',
    'c[2] = 5',
    'print(len(c))',
    'print(c[2])',
    'd = withCapacity(8)',
    'd[0] = 3',
    'd[2] = 7',
    'print(len(d))',
    'print(d[2] + 1)',
    'e = [1 2 3]',
    'e[-1] = 9',
    'print(len(e))',
    's = [1 2 3]',
    's[3] = 4',
    'push(s 5)',
    'print(s)',
    'print(len(s))',
].join('\n') + '\n';

function runOnInterpreter(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out: out.join('\n'), err };
}

function runOnVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    if (!r || !r.success) return { err: String((r && r.error) || 'unknown').split('\n')[0] };
    return { out: (r.output || []).map(String).join('\n') };
}

/**
 * CLC：`--compile-c --run -o <x>.c` 会生成 `<x>.c` + `<x>.exe` 并执行。
 * 程序 stdout 混在编译日志后面（最后一行 `   Native: … (gcc-O3)` 之后才是它），
 * 所以按这一行切开。
 */
function clcRun(src, tmpBase) {
    const seed = tmpBase + '.seed';
    const c = tmpBase + '.c';
    const exe = tmpBase + '.exe';
    fs.writeFileSync(seed, src);
    const gcc = findDefaultMingwGcc();
    /* 编译与运行都要 MinGW 目录在 PATH 上：cc1 找不到依赖库会静默失败。 */
    const env = gcc ? envWithCompilerOnPath(gcc) : process.env;
    try {
        const raw = execFileSync(process.execPath, [CLI, seed, '--compile-c', '--run', '-o', c], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 240000,
            env,
        }).toString().replace(/\r\n/g, '\n');
        const lines = raw.split('\n');
        const at = lines.findIndex((l) => /^\s+Native:/.test(l));
        if (at < 0) return { err: `没有找到 Native 行：${raw.slice(-300)}` };
        return { out: lines.slice(at + 1).join('\n').trim() };
    } catch (e) {
        return { err: String((e && e.stderr) || (e && e.message) || e).slice(0, 300) };
    } finally {
        for (const f of [seed, c, exe]) { try { fs.unlinkSync(f); } catch { /* 忽略 */ } }
    }
}

const interp = runOnInterpreter(SRC);
const vm = runOnVm(SRC);
const clc = clcRun(SRC, path.join(os.tmpdir(), `seed-arrgrow-${process.pid}`));

test('VM 的 len / 写入值语义与解释器一致（整数组打印除外）', () => {
    if (interp.err) return `解释器抛错 ${interp.err}`;
    if (vm.err) return `VM 抛错 ${vm.err}`;
    /**
     * VM 打印**空洞**时是 JS 数组的 join 形态 `[1, 2, 3, , , , 7]`（空槽），
     * 解释器是 `null`。这是既有的格式化差异（与本次 CLC 修复无关），
     * 所以只比对长度与元素值行。
     */
    const a = interp.out.split('\n');
    const b = vm.out.split('\n');
    for (const i of [0, 1, 3, 4, 6, 7, 8, 9, 10, 12]) {
        if (a[i] !== b[i]) return `第 ${i + 1} 行：解释器 ${JSON.stringify(a[i])} vs VM ${JSON.stringify(b[i])}`;
    }
    return true;
});

test('CLC 与解释器逐行一致', () => {
    if (clc.err) return `编译/运行失败 ${clc.err}`;
    const a = interp.out.split('\n');
    const b = clc.out.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i] !== b[i]) return `第 ${i + 1} 行：解释器 ${JSON.stringify(a[i])} vs CLC ${JSON.stringify(b[i])}`;
    }
    return true;
});

test('len 扩展：a[3]=9 → 4，b[6]=7 → 7', () => {
    const lines = clc.out.split('\n');
    if (lines[0] !== '4') return `a 的 len 是 ${lines[0]}，应为 4`;
    if (lines[3] !== '7') return `b 的 len 是 ${lines[3]}，应为 7`;
    return true;
});

test('整数组打印：紧邻追加不留洞，稀疏写的空洞是 null', () => {
    const lines = clc.out.split('\n');
    if (lines[2] !== '[1, 2, 3, 9]') return `a = ${lines[2]}`;
    if (lines[5] !== '[1, 2, 3, null, null, null, 7]') return `b = ${lines[5]}`;
    return true;
});

test('负下标写入不破坏堆（len 不变、不崩）', () => {
    const lines = clc.out.split('\n');
    if (lines[10] !== '3') return `e 的 len 是 ${lines[10]}，应为 3`;
    return true;
});

test('越界读给 null（不是堆垃圾、也不是 0）', () => {
    /* 解释器对越界读给 null；CLC 走 `sl_arr_get*` 的边界检查后同样是 null。
       负下标另有语义：解释器做回溯（`a[-1]` 取末元素），2026-11-24 起 VM/CLC
       也已对齐（见 test-clc-index-and-chain.js），这里只用正数越界。 */
    const r = clcRun('a = [1 2 3]\nprint(a[10])\nprint(a[10] + 1)\n', path.join(os.tmpdir(), `seed-arroob-${process.pid}`));
    if (r.err) return `编译/运行失败 ${r.err}`;
    const out = r.out.split('\n');
    if (out[0] !== 'null') return `越界读得到 ${JSON.stringify(out[0])}，应为 null`;
    if (out[1] !== '1') return `null + 1 得到 ${JSON.stringify(out[1])}，应为 1`;
    return true;
});

console.log('-'.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
