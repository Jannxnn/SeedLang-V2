// 除零语义三后端一致性：解释器 / VM / CLC 必须对 `/` 与 `%` 的零除数
// 抛同一个 `Division by zero`，try/catch 里的错误值也必须是同一文本。
//
// 背景（2026-11-24）：BUG 审查的 18 个对抗用例只剩这一项。
//   - 解释器：RuntimeError('Division by zero')；
//   - VM：runFast 给 'division error'，MOD 在常量折叠和运行时都算出 NaN；
//   - CLC：`1/0` 生成 IEEE NaN，`% 0` 在动态值路径把除数替换成 1。
//   - loop-JIT 还把 `1 / 0` 发射成裸 JS `/`，得到 Infinity。
// 本测试守住所有执行路径，并防止三后端一起漂移。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));

console.log('='.repeat(60));
console.log('  Division by Zero Parity Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || r === undefined) { console.log(`[PASS] ${name}`); passed++; }
        else { console.log(`[FAIL] ${name}: ${r}`); failed++; }
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e && e.message ? e.message : String(e)}`);
        failed++;
    }
}

/** 跑一个引擎并归一化：只留程序自己的 stdout 与最后一行 stderr。 */
function runEngine(engine, src, tag) {
    const base = path.join(os.tmpdir(), `seed-divzero-${tag}-${process.pid}`);
    const seed = base + '.seed';
    fs.writeFileSync(seed, src, 'utf8');
    let args;
    let env = process.env;
    if (engine === 'interp') args = [CLI, seed];
    else if (engine === 'vm') args = [CLI, '--vm', seed];
    else {
        args = [CLI, seed, '--compile-c', '--run', '-o', base + '.c'];
        const gcc = findDefaultMingwGcc();
        if (gcc) env = envWithCompilerOnPath(gcc);
    }
    let r;
    try {
        r = spawnSync(process.execPath, args, {
            cwd: ROOT, env, encoding: 'utf8', timeout: 240000,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } finally {
        for (const f of [seed, base + '.c', base + '.exe']) {
            try { fs.unlinkSync(f); } catch { /* 忽略 */ }
        }
    }
    if (r.error) throw r.error;

    let lines = (r.stdout || '').replace(/\r\n/g, '\n').split('\n');
    if (engine === 'clc') {
        const at = lines.findIndex((l) => /^\s+Native:/.test(l));
        lines = at >= 0 ? lines.slice(at + 1) : lines;
    } else {
        lines = lines.filter((l) => !/^\s*\[(General|VM) Mode\]/.test(l));
    }
    let errs = (r.stderr || '').replace(/\r\n/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
    if (engine === 'clc') errs = errs.filter((l) => !l.startsWith('Run error:'));
    return { out: lines.join('\n').trim(), err: errs.length ? errs[errs.length - 1] : '', status: r.status };
}

function compareCase(tag, src, expectOut, expectErr) {
    for (const engine of ['interp', 'vm', 'clc']) {
        let r;
        try { r = runEngine(engine, src, tag); }
        catch (e) { return `${engine} 无法运行: ${e && e.message ? e.message : String(e)}`; }
        if (r.out !== expectOut) return `${engine} stdout=${JSON.stringify(r.out)}，应为 ${JSON.stringify(expectOut)}`;
        if (r.err !== expectErr) return `${engine} stderr=${JSON.stringify(r.err)}，应为 ${JSON.stringify(expectErr)}`;
    }
    return true;
}

function uncaught(tag, src) {
    return compareCase(tag, src, '', 'Runtime Error: Division by zero');
}
function caught(tag, src, expectOut) {
    return compareCase(tag, src, expectOut, '');
}

test('整数除法零除数：三后端都抛 Division by zero', () => uncaught('int-div', 'print(1 / 0)\n'));
test('0 / 0 不是 NaN', () => uncaught('zero-div-zero', 'print(0 / 0)\n'));
test('浮点除法零除数', () => uncaught('dbl-div', 'print(1.5 / 0)\n'));
test('变量作除数（不靠常量折叠）', () => uncaught('var-div', 'z = 0\nprint(1 / z)\n'));
test('整数取模零除数', () => uncaught('int-mod', 'print(7 % 0)\n'));
test('浮点取模零除数', () => uncaught('dbl-mod', 'print(7.5 % 0)\n'));
test('try/catch 捕获除法错误：错误值逐字一致', () =>
    caught('catch-div', 'try { print(1 / 0) } catch(e) { print(e) }\n', 'Division by zero'));
test('try/catch 捕获取模错误：错误值逐字一致', () =>
    caught('catch-mod', 'try { print(7 % 0) } catch(e) { print("caught " + e) }\n', 'caught Division by zero'));
test('类字段作除数', () => uncaught('field-div',
    'class P { init(a b) { this.a = a  this.b = b } }\np = P(1, 0)\nprint(p.a / p.b)\n'));
test('loop-JIT 不能吞掉除零错误', () => uncaught('loop-jit', [
    'fn f() {',
    '  r = 0',
    '  i = 0',
    '  while i < 3 { r = r + 1 / 0  i = i + 1 }',
    '  return r',
    '}',
    'print(f())',
    '',
].join('\n')));

console.log('-'.repeat(60));
console.log(`通过 ${passed} / 失败 ${failed}`);
process.exit(failed === 0 ? 0 : 1);
