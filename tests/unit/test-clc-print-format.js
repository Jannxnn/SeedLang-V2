// CLC 的 print 口径：容器与数组元素必须与解释器的 `stringify` 一致
//
// 背景（2026-11-24）：print 原来复用 **JSON 序列化器**（`sl_json_stringify_*`），
// 于是同一个程序三条引擎给出不同文本：
//
//   print([1.5 2.5])    解释器 [1.5, 2.5]      CLC [1.500000, 2.500000]
//   print(["x" "y"])    解释器 [x, y]          CLC ["x", "y"]
//   print(a[3])（空洞） 解释器 null            CLC 0
//   print([true false]) 解释器 [true, false]   CLC [1, 0]
//
// 修法：运行时新增只服务打印的 `sl_display_str` / `sl_display_arr` /
// `sl_display_map`（规则抄解释器），`jsonStringify()` 仍走原 JSON 序列化器。
// 数组元素（`print(a[i])`）改走 `sl_arr_getval` + 运行时 tag，静态类型没有
// null 位型也不再丢信息。
//
// 本测试守住：浮点/字符串/布尔数组、带洞数组、混合数组、嵌套容器、
// 映射、映射字段、函数形参、类字段，逐行与解释器相同。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const Interp = require(path.join(ROOT, 'dist', 'index.js'));
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));

console.log('='.repeat(60));
console.log('  CLC Print Format Tests');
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
    'a[5] = 9',
    'print(a[3])',              // 空洞 → null
    'print(a)',                 // [1, 2, 3, null, null, 9]
    'b = [1.5 2.5]',
    'print(b)',                 // 浮点用最短表示
    'print(b[0])',
    'c = []',
    'push(c "x")',
    'push(c "y")',
    'print(c)',                 // 字符串不带引号
    'print(c[1])',
    't = [true false true]',
    'print(t)',                 // 布尔数组
    'print(t[0])',
    'd = [1 "x"]',
    'print(d)',                 // 混合数组按 tag
    'print(d[1])',
    'm = {"k": "v", "arr": [1.5 2]}',
    'print(m)',                 // {k: v, arr: [1.5, 2]}
    'print(m.arr)',
    'rows = [[1.5] ["s"]]',
    'print(rows)',
    'print(rows[0][0])',
    'print(1 "a" [2])',         // 多实参：每个按各自类型
    'fn show(items: [double]) {',
    '  print(items)',
    '  print(items[1])',
    '}',
    'show(b)',
    'class Box {',
    '  init(v) { this.v = v }',
    '  dump() {',
    '    print(this.v)',
    '    print(this.v[1])',
    '  }',
    '}',
    'bx = Box([1.5 2.5])',
    'bx.dump()',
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
    return { out: out.join('\n'), err };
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
const clc = clcRun(SRC, path.join(os.tmpdir(), `seed-printfmt-${process.pid}`));

test('CLC 与解释器逐行一致', () => {
    if (interp.err) return `解释器抛错 ${interp.err}`;
    if (clc.err) return `编译/运行失败 ${clc.err}`;
    const a = interp.out.split('\n');
    const b = clc.out.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i] !== b[i]) {
            return `第 ${i + 1} 行：解释器 ${JSON.stringify(a[i])} vs CLC ${JSON.stringify(b[i])}`;
        }
    }
    return true;
});

test('关键行的字面形态（防止两边一起漂移）', () => {
    if (clc.err) return `编译/运行失败 ${clc.err}`;
    const lines = clc.out.split('\n');
    const expect = [
        ['null', '空洞元素'],
        ['[1, 2, 3, null, null, 9]', '带洞数组'],
        ['[1.5, 2.5]', '浮点数组'],
        ['1.5', '浮点元素'],
        ['[x, y]', '字符串数组（无引号）'],
        ['y', '字符串元素'],
        ['[true, false, true]', '布尔数组'],
        ['true', '布尔元素'],
        ['[1, x]', '混合数组'],
        ['x', '混合数组里的字符串'],
        ['{k: v, arr: [1.5, 2]}', '映射'],
        ['[1.5, 2]', '映射字段里的数组'],
        ['[[1.5], [s]]', '嵌套容器'],
        ['1.5', '嵌套容器里的浮点'],
        ['1 a [2]', '多实参'],
    ];
    for (let i = 0; i < expect.length; i++) {
        const [want, what] = expect[i];
        if (lines[i] !== want) return `${what}：得到 ${JSON.stringify(lines[i])}，应为 ${JSON.stringify(want)}`;
    }
    return true;
});

test('jsonStringify 仍是 JSON（不受打印口径影响）', () => {
    /* 打印口径改的是 print；jsonStringify 必须保持带引号的 JSON 形态。 */
    const r = clcRun('s = jsonStringify(["x" "y"])\nprint(s)\n', path.join(os.tmpdir(), `seed-jsonfmt-${process.pid}`));
    if (r.err) return `编译/运行失败 ${r.err}`;
    if (!/"[^"]*x[^"]*"/.test(r.out)) return `jsonStringify 输出 ${JSON.stringify(r.out)}，不像 JSON`;
    return true;
});

console.log('-'.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
