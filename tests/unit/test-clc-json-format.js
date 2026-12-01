// jsonStringify 的格式口径：CLC 必须与解释器的 `JSON.stringify` 逐字一致
//
// 背景（2026-11-24）。修前四条分歧：
//
//   jsonStringify([1 2 3])       解释器 [1,2,3]        CLC [1, 2, 3]
//   jsonStringify({"k": "v"})    解释器 {"k":"v"}       CLC {"k": "v"}
//   jsonStringify([1.5])         解释器 [1.5]           CLC [1.500000]
//   jsonStringify([true false])  解释器 [true,false]    CLC [1,0]
//
// 根因：紧凑化（去空格）、浮点用了 `%.6f`、布尔在 C 侧只是 I32 没有 tag。
// 修法：运行时 `sl_json_format_dbl`（最短往返 + 去指数前导零）、去空格、
// `sl_json_stringify_arr_b(arr, boolElems)`；数组字面量里 `true` 改装箱成
// `SL_BOX_BOOL`（原先落到 `SL_BOX_INT(1)`，`print` / `jsonStringify` 都丢 tag）。
//
// 顺带守住 VM 的带洞数组打印：`a[5] = 9` 在 VM 里是 JS 稀疏数组，
// `map().join()` 会给 `[1, 2, 3, , , 9]`，解释器/CLC 是 `[1, 2, 3, null, null, 9]`。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const Interp = require(path.join(ROOT, 'dist', 'index.js'));
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));

console.log('='.repeat(60));
console.log('  CLC JSON Format Tests');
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
    'print(jsonStringify([1 2 3]))',
    'print(jsonStringify({"k": "v", "n": 2}))',
    'print(jsonStringify([1.5 "x" true]))',
    'print(jsonStringify([]))',
    'print(jsonStringify({}))',
    'print(jsonStringify([[1] [2]]))',
    'print(jsonStringify([true false]))',
    'print(jsonStringify([0.1 2.5 100]))',
    'a = [1 2 3]',
    'print(jsonStringify(a))',
    'b = [true false true]',
    'print(jsonStringify(b))',
    'print(b)',
    'print(b[0])',
    'print([1.5 "x" true])',
    'print(1 0 true false)',
    'm = {"list": [1 2], "ok": true}',
    'print(jsonStringify(m))',
    'print(m)',
].join('\n') + '\n';

const HOLE_SRC = [
    'a = [1 2 3]',
    'a[5] = 9',
    'print(a)',
    'print(len(a))',
    'print(a[3])',
].join('\n') + '\n';

function runOnInterpreter(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out: out.join('\n').trim(), err };
}

function runOnVm(src, tmpBase) {
    const seed = tmpBase + '.seed';
    fs.writeFileSync(seed, src);
    try {
        const raw = execFileSync(process.execPath, [CLI, seed, '--vm'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 120000,
        }).toString().replace(/\r\n/g, '\n');
        const lines = raw.split('\n');
        const at = lines.findIndex((l) => /^\[VM Mode\]/.test(l));
        return { out: lines.slice(at < 0 ? 0 : at + 1).join('\n').trim() };
    } catch (e) {
        return { err: String((e && e.stderr) || (e && e.message) || e).slice(0, 400) };
    } finally {
        try { fs.unlinkSync(seed); } catch { /* 忽略 */ }
    }
}

/** `--compile-c --run` 的编译日志与程序 stdout 混在一起，按 `Native:` 行切开。 */
function clcRun(src, tmpBase) {
    const seed = tmpBase + '.seed';
    const c = tmpBase + '.c';
    const exe = tmpBase + '.exe';
    fs.writeFileSync(seed, src);
    const gcc = findDefaultMingwGcc();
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
        return { err: String((e && e.stderr) || (e && e.message) || e).slice(0, 400) };
    } finally {
        for (const f of [seed, c, exe]) { try { fs.unlinkSync(f); } catch { /* 忽略 */ } }
    }
}

const interp = runOnInterpreter(SRC);
const clc = clcRun(SRC, path.join(os.tmpdir(), `seed-jsonfmt-${process.pid}`));

test('jsonStringify 与解释器逐行一致', () => {
    if (interp.err) return `解释器抛错 ${interp.err}`;
    if (clc.err) return `编译/运行失败 ${clc.err}`;
    const a = interp.out.split('\n');
    const b = clc.out.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i] !== b[i]) return `第 ${i + 1} 行：解释器 ${JSON.stringify(a[i])} vs CLC ${JSON.stringify(b[i])}`;
    }
    return true;
});

test('JSON 是紧凑形态（无空格）', () => {
    const lines = clc.out.split('\n');
    if (lines[0] !== '[1,2,3]') return `数组给了 ${JSON.stringify(lines[0])}`;
    if (lines[1] !== '{"k":"v","n":2}') return `映射给了 ${JSON.stringify(lines[1])}`;
    return true;
});

test('浮点用最短往返（1.5 / 0.1，不是 1.500000）', () => {
    const lines = clc.out.split('\n');
    if (lines[2] !== '[1.5,"x",true]') return `混合数组给了 ${JSON.stringify(lines[2])}`;
    if (lines[7] !== '[0.1,2.5,100]') return `浮点数组给了 ${JSON.stringify(lines[7])}`;
    return true;
});

test('布尔数组输出 true/false（不是 1/0）', () => {
    const lines = clc.out.split('\n');
    if (lines[6] !== '[true,false]') return `字面量给了 ${JSON.stringify(lines[6])}`;
    if (lines[9] !== '[true,false,true]') return `变量给了 ${JSON.stringify(lines[9])}`;
    if (lines[11] !== 'true') return `元素给了 ${JSON.stringify(lines[11])}`;    return true;
});

test('jsonStringify 仍带引号（与 print 口径不同）', () => {
    const lines = clc.out.split('\n');
    if (!lines[1].includes('"k"')) return `映射键没有引号：${JSON.stringify(lines[1])}`;
    if (lines[2].indexOf('"x"') < 0) return `字符串没有引号：${JSON.stringify(lines[2])}`;
    return true;
});

const vmHole = runOnVm(HOLE_SRC, path.join(os.tmpdir(), `seed-vmhole-${process.pid}`));

test('VM 带洞数组打印成 null（不是 JS 稀疏空位）', () => {
    if (vmHole.err) return `VM 失败 ${vmHole.err}`;
    const lines = vmHole.out.split('\n');
    if (lines[0] !== '[1, 2, 3, null, null, 9]') return `VM 给了 ${JSON.stringify(lines[0])}`;
    if (lines[1] !== '6') return `len 是 ${lines[1]}，应为 6`;
    if (lines[2] !== 'null') return `a[3] 是 ${lines[2]}，应为 null`;
    return true;
});

console.log('-'.repeat(60));
console.log(`通过: ${passed}  失败: ${failed}`);
if (failed > 0) process.exit(1);
