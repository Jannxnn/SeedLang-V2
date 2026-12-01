// 负索引读取 + 类构造链的调用点推断
//
// 负索引（2026-11-24）：解释器 `evaluateMember` 里是
//   `effectiveIndex = index < 0 ? len + index : index`
// 即 `a[-1]` 取末元素，归一化后仍越界给 null。VM 与 CLC 此前一律 null。
// 修法：CLC 运行时四个读路径（sl_arr_get_slow / get_dbl / getval /
// get_i64_checked / get_i64_raw）先 `if (i < 0) i += a->len;`；
// VM 的四处 ARRAY_GET（execute_op_inline / run_from_ip / run_fast 内部快路径 /
// run_full）同理。写入仍按解释器语义**忽略**负下标（不回溯）。
//
// 类构造链（2026-11-24）：`P(1, "x").dump()` 的内层构造调用此前没被
// `inferClassParamTypesFromExpr` 扫到（外层 Call 的 callee 是 Member，
// calleeName 为空就直接跳过了），于是 `P_init` 的第二个形参停在 long long，
// 生成 `sl_P_new(1, "x")` → gcc `makes integer from pointer without a cast`。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const Interp = require(path.join(ROOT, 'dist', 'index.js'));
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));

console.log('='.repeat(60));
console.log('  CLC Negative Index & Class Chain Tests');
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

const NEG_SRC = [
    'a = [1 2 3]',
    'print(a[-1])',      // 3
    'print(a[-3])',      // 1
    'print(a[-4])',      // null（归一化后仍越界）
    'print(a[-2] + a[0])', // 3
    'b = [1.5 2.5 3.5]',
    'print(b[-1])',      // 3.5
    'c = []',
    'push(c "x")',
    'push(c "y")',
    'print(c[-1])',      // y
    'e = [1 2 3]',
    'e[-1] = 5',         // 负下标写入：解释器忽略
    'print(len(e))',     // 3
    'print(e[-1])',      // 3（仍是原末元素）
    's = "abcd"',
    'print(s[-1])',      // d
].join('\n') + '\n';

const CHAIN_SRC = [
    'class P {',
    '  init(a, b) {',
    '    this.first = a',
    '    this.second = b',
    '  }',
    '  dump() {',
    '    print(this.first)',
    '    print(this.second)',
    '  }',
    '}',
    'P(1, "x").dump()',
    /**
     * 同名字段被**不同类型**构造（`P("y", 2)`）不在本测试内：CLC 是静态类型，
     * 字段只能有一个类型，"第一个调用点优先"，第二个调用点必然编不过。
     * 这是已知限制，与链式调用无关（见 notes 记录）。
     */
    'class Box {',
    '  init(v) { this.v = v }',
    '  dump() {',
    '    print(this.v)',
    '    print(this.v[1])',
    '  }',
    '}',
    'Box([1.5 2.5]).dump()',
    'Box([1 2 3]).dump()',
    'print("done")',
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
        return { err: String((e && e.stderr) || (e && e.message) || e).slice(0, 500) };
    } finally {
        for (const f of [seed, c, exe]) { try { fs.unlinkSync(f); } catch { /* 忽略 */ } }
    }
}

function diffLines(a, b, who) {
    const x = a.split('\n');
    const y = b.split('\n');
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if (x[i] !== y[i]) return `第 ${i + 1} 行：解释器 ${JSON.stringify(x[i])} vs ${who} ${JSON.stringify(y[i])}`;
    }
    return null;
}

const negInterp = runOnInterpreter(NEG_SRC);
const negVm = runOnVm(NEG_SRC, path.join(os.tmpdir(), `seed-negvm-${process.pid}`));
const negClc = clcRun(NEG_SRC, path.join(os.tmpdir(), `seed-negclc-${process.pid}`));

test('负索引：解释器基准输出形状正确', () => {
    if (negInterp.err) return `解释器抛错 ${negInterp.err}`;
    const l = negInterp.out.split('\n');
    if (l[0] !== '3' || l[1] !== '1' || l[2] !== 'null') return `前三行 ${JSON.stringify(l.slice(0, 3))}`;
    return true;
});

test('负索引：VM 与解释器逐行一致', () => {
    if (negVm.err) return `VM 失败 ${negVm.err}`;
    return diffLines(negInterp.out, negVm.out, 'VM') || true;
});

test('负索引：CLC 与解释器逐行一致', () => {
    if (negClc.err) return `编译/运行失败 ${negClc.err}`;
    return diffLines(negInterp.out, negClc.out, 'CLC') || true;
});

test('负下标写入被忽略（不回溯、len 不变）', () => {
    const l = negClc.out.split('\n');
    if (l[6] !== '3') return `len 是 ${l[6]}，应为 3`;
    if (l[7] !== '3') return `e[-1] 是 ${l[7]}，应为 3（原末元素）`;
    return true;
});

const chainInterp = runOnInterpreter(CHAIN_SRC);
const chainClc = clcRun(CHAIN_SRC, path.join(os.tmpdir(), `seed-chain-${process.pid}`));

test('类构造链：CLC 能编译并通过', () => {
    if (chainClc.err) return `编译失败 ${chainClc.err}`;
    return true;
});

test('类构造链：CLC 与解释器逐行一致', () => {
    if (chainInterp.err) return `解释器抛错 ${chainInterp.err}`;
    if (chainClc.err) return `编译/运行失败 ${chainClc.err}`;
    return diffLines(chainInterp.out, chainClc.out, 'CLC') || true;
});

console.log('-'.repeat(60));
console.log(`通过: ${passed}  失败: ${failed}`);
if (failed > 0) process.exit(1);
