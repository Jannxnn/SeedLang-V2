// tcc 兜底路径：MIXED 数组字面量必须能编过且与解释器一致
//
// 背景（2026-11-24）：仓库自带 tcc（tools/tcc/tcc/tcc.exe）是"机器上只有 tcc"
// 时的正式兜底编译器。它接受结构体复合字面量，但**不接受用函数调用/嵌套复合
// 字面量当元素初值**：
//
//     (SlValue[]){ SL_BOX_INT(1), SL_BOX_INT(2) }   → tcc: index too large
//     (SlValue[]){{ SL_INT, .ival = 1 }, …}        → tcc / gcc 都能编
//
// 修法放在 cli_clc_native.ts（只在 tcc 编译前把 C 改写一遍），生成物与快照不动。
// 本测试用非法的 -march 让 gcc 候选失败，强制走 tcc，再比对解释器输出。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const Interp = require(path.join(ROOT, 'dist', 'index.js'));
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));
const TCC = path.join(ROOT, 'tools', 'tcc', 'tcc', 'tcc.exe');

// tcc 是 Windows 本机兜底资产，不随发布包跨平台分发；CI/Linux 没有它时明确跳过。
if (!fs.existsSync(TCC)) {
    console.log('[SKIP] CLC tcc fallback tests: tools/tcc/tcc/tcc.exe is not available');
    process.exit(0);
}

console.log('='.repeat(60));
console.log('  CLC tcc fallback tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || r === undefined) { console.log(`[PASS] ${name}`); passed++; }
        else { console.log(`[FAIL] ${name}: ${r}`); failed++; }
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e.message}`); failed++;
    }
}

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

function runWithTcc(src, tmpBase) {
    const seed = tmpBase + '.seed', c = tmpBase + '.c', exe = tmpBase + '.exe';
    fs.writeFileSync(seed, src);
    const gcc = findDefaultMingwGcc();
    const env = Object.assign({}, gcc ? envWithCompilerOnPath(gcc) : process.env,
        { SEED_CLC_MARCH: 'not-a-real-march' });
    try {
        const raw = execFileSync(process.execPath, [CLI, seed, '--compile-c', '--run', '-o', c], {
            stdio: ['ignore', 'pipe', 'pipe'], timeout: 240000, env,
        }).toString().replace(/\r\n/g, '\n');
        const lines = raw.split('\n');
        if (!lines.some(l => /^\s+Native:.*\(tcc\)/.test(l))) return { err: `没有走 tcc：${raw.slice(-300)}` };
        const at = lines.findIndex(l => /^\s+Native:/.test(l));
        /* Native 行之后还会跟"降级警告"，那不是程序 stdout。 */
        const prog = lines.slice(at + 1).filter(l =>
            !/^\s*⚠|^\s+\[gcc|^\s+cc1\.exe|生成代码很可能有缺陷/.test(l));
        return { out: prog.join('\n').trim() };
    } catch (e) {
        return { err: String((e && e.stderr) || (e && e.message) || e).slice(0, 400) };
    } finally {
        for (const f of [seed, c, exe, c.replace(/\.c$/i, '.tcc.c')]) {
            try { fs.unlinkSync(f); } catch { /* 忽略 */ }
        }
    }
}

function compare(name, src) {
    const a = runOnInterpreter(src);
    const b = runWithTcc(src, path.join(os.tmpdir(), `seed-tcc-${name}-${process.pid}`));
    if (a.err) return `解释器抛错 ${a.err}`;
    if (b.err) return `tcc 路径失败 ${b.err}`;
    const la = a.out.split('\n'), lb = b.out.split('\n');
    for (let i = 0; i < Math.max(la.length, lb.length); i++) {
        if (la[i] !== lb[i]) return `第 ${i + 1} 行：解释器 ${JSON.stringify(la[i])} vs tcc ${JSON.stringify(lb[i])}`;
    }
    return true;
}

const SRC_MIXED = [
    'print([1 2.5 "x" true null])',
    'd = {"a": [1 null] "b": true}',
    'print(jsonStringify(d))',
    'print(jsonStringify(1.5))',
    'print(format("{} {}", 1, "x"))',
    'fn apply(f v) { return f(v) }',
    'g = fn(x) { return x + 1 }',
    'print(apply(g 4))',
    'a = [1 2]',
    'print(a.map(fn(x) { return x * 2 }))',
].join('\n') + '\n';

test('MIXED 数组字面量 / JSON 标量 / format / 闭包实参', () => compare('mixed', SRC_MIXED));

const SRC_NULL = [
    'x = null',
    'print(x)',
    'let y = null',
    'print(y)',
    'print([1 null 2])',
].join('\n') + '\n';

test('null 变量与带洞数组', () => compare('null', SRC_NULL));

console.log('-'.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
