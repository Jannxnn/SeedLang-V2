// VM 的两个既有缺口（2026-11-24 BUG 审查）：
// 1. 函数内 let/var 声明的名字没进「已定义」集合，读取被静态检查报 Undefined variable；
// 2. format 只实现 $n 占位，{} 占位原样输出（解释器两种都支持，{} 优先）。
// 本测试逐字比对解释器 / VM / CLC 三后端。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

let passed = 0;
let failed = 0;

function run(args) {
    return execFileSync(process.execPath, [CLI, ...args], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 240000,
    }).toString().replace(/\r\n/g, '\n');
}

function body(out, marker) {
    const lines = out.split('\n');
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(marker)) {
            return lines.slice(i + 1).map(l => l.trim()).filter(Boolean).join('\n');
        }
    }
    return '<NO MARKER> ' + out.slice(-300);
}

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || r === undefined) { console.log(`[PASS] ${name}`); passed++; }
        else { console.log(`[FAIL] ${name}: ${r}`); failed++; }
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e.message}`); failed++;
    }
}

function compare3(tag, src, expected) {
    const base = path.join(os.tmpdir(), `sl-vmfix-${tag}-${process.pid}`);
    const seed = base + '.seed';
    fs.writeFileSync(seed, src);
    const interp = body(run([seed, '--run']), 'Running:');
    const vm = body(run([seed, '--vm']), 'Running:');
    let clc = '';
    try {
        clc = body(run([seed, '--compile-c', '--run', '-o', base + '.c']), 'Native:');
    } catch (e) {
        clc = 'CLC 失败: ' + String((e && e.stderr) || e).slice(0, 200);
    } finally {
        for (const f of [seed, base + '.c', base + '.exe']) { try { fs.unlinkSync(f); } catch { /* 忽略 */ } }
    }
    for (const [nm, got] of [['VM', vm], ['CLC', clc]]) {
        if (got !== interp) return `${nm} ${JSON.stringify(got)} != 解释器 ${JSON.stringify(interp)}`;
    }
    if (interp !== expected) return `解释器 ${JSON.stringify(interp)} != 期望 ${JSON.stringify(expected)}`;
    return true;
}

console.log('='.repeat(60));
console.log('  VM declaration & format tests');
console.log('='.repeat(60));

test('函数内 let / var 声明：三后端一致', () => compare3('let', [
    'fn f() {',
    '  let a = 1',
    '  var b = "s"',
    '  print(a)',
    '  print(b)',
    '  return a',
    '}',
    'print(f())',
].join('\n') + '\n', '1\ns\n1'));

test('format 的 {} 与 $n 占位：三后端一致', () => compare3('format', [
    'print(format("v={}", 1 / 3))',
    'print(format("x$1y", 7))',
    'print(format("{} {}", 1, "x"))',
    'print(format("{}", [1 2]))',
].join('\n') + '\n', 'v=0.333333\nx7y\n1 x\n1'));

console.log('-'.repeat(60));
console.log(`Passed: ${passed}, Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
