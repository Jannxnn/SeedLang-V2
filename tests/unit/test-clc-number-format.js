// CLC 的数字格式化：必须逐字等于解释器的 `String(number)`（ECMAScript）
//
// 背景（2026-11-24）：解释器里数字就是 JS 的 number，`print` / 字符串拼接 /
// `toString` / `jsonStringify` 全都落到 `String(x)`（或 `JSON.stringify`，
// 其数字部分也是 `Number::toString`）。CLC 原先把这些位置写成 `%g` / `%.10g`，
// 于是同一条语句三个引擎三种文本：
//
//   print(0.1 + 0.2)   解释器 0.30000000000000004   CLC 0.3
//   print(1 / 3)       解释器 0.3333333333333333    CLC 0.333333
//   print(1e20)        解释器 100000000000000000000 CLC 1e+20（而且是 int 强转，值都错）
//   jsonStringify(1e20) 解释器 "100000000000000000000"  CLC 编不过
//
// 修法：运行时只留一份 `sl_format_number`（ECMAScript 四段判据 + 最短往返尾数），
// `sl_dtoa` / `sl_to_str` / 打印 / JSON 全部改走它；数字字面量的静态类型补上
// 「超出 2^53 就是 double」；`jsonStringify` 的标量实参不再发给 `SlMap*` 版本。
//
// 本测试守住：浮点标量、指数边界、大整数、`toString` / 字符串拼接、
// `jsonStringify` 标量、`null` 字面量与数组里的 null。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const Interp = require(path.join(ROOT, 'dist', 'index.js'));
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));

console.log('='.repeat(60));
console.log('  CLC Number Format Tests');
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

function compare(name, src, tmpTag) {
    const a = runOnInterpreter(src);
    const b = clcRun(src, path.join(os.tmpdir(), `${tmpTag}-${process.pid}`));
    if (a.err) return `解释器抛错 ${a.err}`;
    if (b.err) return `编译/运行失败 ${b.err}`;
    const la = a.out.split('\n');
    const lb = b.out.split('\n');
    for (let i = 0; i < Math.max(la.length, lb.length); i++) {
        if (la[i] !== lb[i]) {
            return `第 ${i + 1} 行：解释器 ${JSON.stringify(la[i])} vs CLC ${JSON.stringify(lb[i])}`;
        }
    }
    return true;
}

const SRC_DOUBLE = [
    'print(0.1 + 0.2)',
    'print(1 / 3)',
    'print(2.0)',
    'print(1e20)',
    'print(1e21)',
    'print(1e-7)',
    'print(1e-6)',
    'print(123456789012345678)',
    'print(1e300)',
    'print(5e-324)',
    'print(-0.0)',
    'print(2.5 * 2)',
].join('\n') + '\n';

const EXPECT_DOUBLE = [
    '0.30000000000000004',
    '0.3333333333333333',
    '2',
    '100000000000000000000',
    '1e+21',
    '1e-7',
    '0.000001',
    '123456789012345680',
    '1e+300',
    '5e-324',
    '0',
    '5',
];

test('浮点 print 与解释器逐行一致', () => compare('dbl', SRC_DOUBLE, 'seed-numfmt-dbl'));

test('浮点 print 的字面形态（防止两边一起漂移）', () => {
    const r = clcRun(SRC_DOUBLE, path.join(os.tmpdir(), `seed-numfmt-dbl2-${process.pid}`));
    if (r.err) return `编译/运行失败 ${r.err}`;
    const lines = r.out.split('\n');
    for (let i = 0; i < EXPECT_DOUBLE.length; i++) {
        if (lines[i] !== EXPECT_DOUBLE[i]) {
            return `第 ${i + 1} 行：得到 ${JSON.stringify(lines[i])}，应为 ${JSON.stringify(EXPECT_DOUBLE[i])}`;
        }
    }
    return true;
});

const SRC_CONCAT = [
    'print("v=" + (1 / 3))',
    'print(toString(0.1 + 0.2))',
    'print("big=" + 1e20)',
    'print(str(2.5))',
    'print("n=" + 1e-7)',
].join('\n') + '\n';

test('字符串拼接 / toString 用同一格式', () => compare('cat', SRC_CONCAT, 'seed-numfmt-cat'));

test('拼接的关键形态', () => {
    const r = clcRun(SRC_CONCAT, path.join(os.tmpdir(), `seed-numfmt-cat2-${process.pid}`));
    if (r.err) return `编译/运行失败 ${r.err}`;
    const want = [
        'v=0.3333333333333333',
        '0.30000000000000004',
        'big=100000000000000000000',
        '2.5',
        'n=1e-7',
    ];
    const lines = r.out.split('\n');
    for (let i = 0; i < want.length; i++) {
        if (lines[i] !== want[i]) return `第 ${i + 1} 行：${JSON.stringify(lines[i])} ≠ ${JSON.stringify(want[i])}`;
    }
    return true;
});

const SRC_JSON = [
    'print(jsonStringify(1))',
    'print(jsonStringify("x"))',
    'print(jsonStringify(true))',
    'print(jsonStringify(null))',
    'print(jsonStringify(1.5))',
    'print(jsonStringify(1e20))',
    'print(jsonStringify([1e20 2]))',
    'd = {"k": 1e20}',
    'print(jsonStringify(d))',
].join('\n') + '\n';

test('jsonStringify 标量与解释器一致', () => compare('json', SRC_JSON, 'seed-numfmt-json'));

test('jsonStringify 标量的关键形态', () => {
    const r = clcRun(SRC_JSON, path.join(os.tmpdir(), `seed-numfmt-json2-${process.pid}`));
    if (r.err) return `编译/运行失败 ${r.err}`;
    const want = [
        '1',
        '"x"',
        'true',
        'null',
        '1.5',
        '100000000000000000000',
        '[100000000000000000000,2]',
        '{"k":100000000000000000000}',
    ];
    const lines = r.out.split('\n');
    for (let i = 0; i < want.length; i++) {
        if (lines[i] !== want[i]) return `第 ${i + 1} 行：${JSON.stringify(lines[i])} ≠ ${JSON.stringify(want[i])}`;
    }
    return true;
});

const SRC_NULL = [
    'print(null)',
    'print([1 null 2])',
    'print([null])',
    'm = {"a": null}',
    'print(m)',
    'print(jsonStringify(m))',
    'print(1 null 2.5)',
].join('\n') + '\n';

test('null 字面量打印与解释器一致', () => compare('null', SRC_NULL, 'seed-numfmt-null'));

test('null 的关键形态', () => {
    const r = clcRun(SRC_NULL, path.join(os.tmpdir(), `seed-numfmt-null2-${process.pid}`));
    if (r.err) return `编译/运行失败 ${r.err}`;
    const want = [
        'null',
        '[1, null, 2]',
        '[null]',
        '{a: null}',
        '{"a":null}',
        '1 null 2.5',
    ];
    const lines = r.out.split('\n');
    for (let i = 0; i < want.length; i++) {
        if (lines[i] !== want[i]) return `第 ${i + 1} 行：${JSON.stringify(lines[i])} ≠ ${JSON.stringify(want[i])}`;
    }
    return true;
});

const SRC_FORMAT = [
    'print(format("v={}", 1 / 3))',
    'print(format("{} {}", 0.1 + 0.2, 7))',
    'print(format("{}", [1 2]))',
    'print(format("plain"))',
    'a = [3 4]',
    'print(format("{} {} {}", 1, "x", true))',
    'print(format("{}", [a]))',
].join('\n') + '\n';

test('format 内置是 toFixed(6)，与 print 口径不同但也要一致', () => {
    /**
     * 解释器的 `format` 刻意用 `toFixed(6)`（interpreter.ts），所以这里
     * **不能**跟着 print 改成最短往返。这条测试就是防"顺手统一"。
     */
    return compare('fmt', SRC_FORMAT, 'seed-numfmt-format');
});

test('format 的关键形态', () => {
    const r = clcRun(SRC_FORMAT, path.join(os.tmpdir(), `seed-numfmt-format2-${process.pid}`));
    if (r.err) return `编译/运行失败 ${r.err}`;
    const want = ['v=0.333333', '0.300000 7', '1', 'plain', '1 x true', '[3, 4]'];
    const lines = r.out.split('\n');
    for (let i = 0; i < want.length; i++) {
        if (lines[i] !== want[i]) return `第 ${i + 1} 行：${JSON.stringify(lines[i])} ≠ ${JSON.stringify(want[i])}`;
    }
    return true;
});

const SRC_NULLVAR = [
    'x = null',
    'print(x)',
    'print(x == null)',
    'let y = null',
    'print(y)',
    'fn f() {',
    '  let z = null',
    '  print(z)',
    '}',
    'f()',
].join('\n') + '\n';

test('只赋值一次 null 的变量（顶层/let/函数内）按运行时 tag 打印', () => {
    /**
     * `null` 的静态类型是 long long，曾被当成 0 打出来。
     * 只处理「唯一一次赋值就是 null」这一种：一旦后面还有赋值，改成 SlValue
     * 会让 `return x` / 指针强转生成编不过的 C（语料里实测 4 处回归）。
     */
    return compare('nullvar', SRC_NULLVAR, 'seed-numfmt-nullvar');
});

console.log('-'.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
