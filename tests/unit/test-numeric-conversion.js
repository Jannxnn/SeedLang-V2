// 数值转换契约：`int` / `num` / `float` 在三后端必须一致
//
// 背景（2026-11-23 做诚实基准时暴露的三个真 bug）：
//   1) CLC 里 `int("500")` 生成 `(long long)("500")` —— 把**字符串指针**强转成整数，
//      得到的是地址而不是 500。解释器/VM 是解析数字，同一行代码三种结果。
//   2) VM 根本没有 `num`（`num("17")` → Undefined variable: num）。
//   3) CLC 的 `num` 无条件走 `sl_toNumber(...)`（形参是 const char*），
//      `num(3.5)` 会生成非法 C。
//
// 本测试守住：字符串解析口径（parseInt / parseFloat）、数值直通，
// 以及 CLC 生成物里不得再出现"把字符串指针强转成整数"。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  Numeric Conversion Tests (int / num / float)');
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
    'print(int("42"))',
    'print(num("17"))',
    'print(int("3.9"))',
    'print(int("abc"))',
    'print(float("2.5"))',
    'print(int(7.9))',
].join('\n') + '\n';

const EXPECTED = ['42', '17', '3', '0', '2.5', '7'];

function runOnInterpreter(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out, err };
}

function runOnVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    if (!r || !r.success) return { error: String((r && r.error) || 'unknown').split('\n')[0] };
    return { out: (r.output || []).map(String) };
}

test('解释器：int/num/float 解析口径', () => {
    const r = runOnInterpreter(SRC);
    if (r.err) return `抛错 ${r.err}`;
    for (let i = 0; i < EXPECTED.length; i++) {
        if (String(r.out[i]) !== EXPECTED[i]) return `第 ${i + 1} 行期望 ${EXPECTED[i]}，实际 ${r.out[i]}`;
    }
    return true;
});

test('VM：int/num/float 解析口径', () => {
    const r = runOnVm(SRC);
    if (r.error) return `抛错 ${r.error}`;
    for (let i = 0; i < EXPECTED.length; i++) {
        if (String(r.out[i]) !== EXPECTED[i]) return `第 ${i + 1} 行期望 ${EXPECTED[i]}，实际 ${r.out[i]}`;
    }
    return true;
});

test('CLC 生成物：int(字符串) 必须解析而不是强转指针', () => {
    const cli = path.join(__dirname, '..', '..', 'dist', 'cli.js');
    const tmp = path.join(os.tmpdir(), `seed-numconv-${process.pid}.seed`);
    const out = tmp.replace(/\.seed$/, '.c');
    fs.writeFileSync(tmp, 'print(int("500"))\n');
    try {
        execFileSync(process.execPath, [cli, tmp, '--compile-c', '-o', out], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 120000,
        });
        const c = fs.readFileSync(out, 'utf8');
        if (/\(long long\)\(\s*"/.test(c)) return 'int("...") 仍然被强转成指针';
        if (!/atoll\(/.test(c)) return 'int("...") 未走 atoll 解析';
        return true;
    } finally {
        for (const f of [tmp, out]) { try { fs.unlinkSync(f); } catch {} }
    }
});

test('CLC 生成物：num(数字) 不得把数字传给 const char* 形参', () => {
    const cli = path.join(__dirname, '..', '..', 'dist', 'cli.js');
    const tmp = path.join(os.tmpdir(), `seed-numarg-${process.pid}.seed`);
    const out = tmp.replace(/\.seed$/, '.c');
    fs.writeFileSync(tmp, 'print(num(3.5))\n');
    try {
        execFileSync(process.execPath, [cli, tmp, '--compile-c', '-o', out], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 120000,
        });
        const c = fs.readFileSync(out, 'utf8');
        if (/sl_toNumber\(3\.5\)/.test(c)) return 'num(数字) 仍走了 const char* 的 sl_toNumber';
        return true;
    } finally {
        for (const f of [tmp, out]) { try { fs.unlinkSync(f); } catch {} }
    }
});

console.log('-'.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
