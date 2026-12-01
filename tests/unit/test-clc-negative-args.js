/**
 * CLC/Parser：参数列表里的「一元负号实参」不得被吞进前一个参数（2026-11-28 修复）。
 *
 * 背景：SeedLang 参数用空格分隔（不是逗号）。`shouldSplitNegativeArgument()`
 * 旧实现只认 `-` 后紧跟 NUMBER（`-1`），所以 `-ca` / `-sa` 这类负变量参数
 * 被当成上一个参数的二元减号：
 *
 *   vert(x y z -ca 0.0 -sa 0.0 0.0 side 0 255 0)   // 12 个实参
 *   → sl_vert(sl_x, sl_y, sl_z - sl_ca, ..., 0, 255, 0)  // 只剩 10 个，gcc 拒绝
 *
 * 修法：`isNegativeOperandStart()` 把 next 放宽到任意值起始 token（数字/标识符/
 * 括号等），同时保留列号判据区分：
 *   - `x -ca`  → 两个参数（`-` 与 x 间有空格、`-` 紧贴 c）
 *   - `x-ca`   → 一个表达式（`-` 紧贴 x）
 *   - `x - ca` → 二元减法（`-` 两侧都有空格）
 *
 * 本测试直接断言 compileToC() 生成的 C 文本，不需要 C 编译器。
 */
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const CLI = require(path.join(ROOT, 'dist', 'cli.js'));

console.log('='.repeat(60));
console.log('  CLC Negative Argument Split Tests');
console.log('='.repeat(60));

let passed = 0, failed = 0;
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

function compiled(src) {
    return CLI.compileToC(src, { subsystem: 'console' });
}

test('负变量实参 -ca / -sa 各自占一个参数位', () => {
    const c = compiled(`
fn vert(a b c d e f g h i j k l) { return a }
fn oneLog(x z ang) {
    ca = cos(ang)
    sa = sin(ang)
    return vert(x z 0.0 -ca 0.0 -sa 0.0 0.0 1 0 255 0)
}
print(oneLog(1.0 2.0 0.5))
`);
    // 生成调用应有 12 个逗号分隔的实参，且 -sl_ca / -sl_sa 独立成项
    if (!c.includes('-sl_ca')) return 'missing standalone -sl_ca argument';
    if (!c.includes('-sl_sa')) return 'missing standalone -sl_sa argument';
    const m = c.match(/sl_vert\(([^;]*?)\)\s*;/);
    if (!m) return 'no sl_vert call found';
    const nArgs = m[1].split(',').length;
    if (nArgs !== 12) return `expected 12 args, got ${nArgs}: ${m[1]}`;
    return true;
});

test('前一参数是复合表达式时 -ca 仍独立（z-dz-oz -ca）', () => {
    const c = compiled(`
fn vert(a b c d e) { return a }
x = 1.0
dx = 0.2
ox = 0.1
z = 2.0
dz = 0.3
oz = 0.1
ca = 0.5
print(vert(x-dx-ox 0.0 z-dz-oz -ca 0.0))
`);
    if (!c.includes('-sl_ca')) return 'missing standalone -sl_ca after BinaryOp';
    const m = c.match(/sl_vert\(([^;]*?)\)\s*;/);
    if (!m) return 'no sl_vert call found';
    const nArgs = m[1].split(',').length;
    if (nArgs !== 5) return `expected 5 args, got ${nArgs}: ${m[1]}`;
    return true;
});

test('负数字字面量 -1 / -2 仍是独立参数（旧行为不回归）', () => {
    const c = compiled(`
fn f(a b c d e) { return a }
x = 10.0
sa = 2.0
print(f(-1 -2 x -3 sa))
`);
    if (!c.match(/sl_f\(-1,\s*-2,\s*sl_x,\s*-3,\s*sl_sa\)/)) {
        const m = c.match(/sl_f\([^;]*\)\s*;/);
        return 'unexpected: ' + (m ? m[0] : 'no call');
    }
    return true;
});

test('空格两侧的 - 仍是二元减法 x - ca', () => {
    const c = compiled(`
fn f(a b c) { return a }
x = 10.0
ca = 3.0
print(f(x - ca ca 3))
`);
    if (!c.match(/sl_f\(sl_x - sl_ca,\s*sl_ca,\s*3\)/)) {
        const m = c.match(/sl_f\([^;]*\)\s*;/);
        return 'unexpected: ' + (m ? m[0] : 'no call');
    }
    return true;
});

test('紧贴的 - 仍是二元减法 x-ca（负号不误切）', () => {
    const c = compiled(`
fn f(a b) { return a }
x = 10.0
ca = 3.0
print(f(x-ca ca))
`);
    if (!c.match(/sl_f\(sl_x - sl_ca,\s*sl_ca\)/)) {
        const m = c.match(/sl_f\([^;]*\)\s*;/);
        return 'unexpected: ' + (m ? m[0] : 'no call');
    }
    return true;
});

test('负成员 -a.b 也可作为独立参数', () => {
    const c = compiled(`
fn g(a b) { return a }
class Box { init(v) { this.v = v } }
b = Box(2.0)
print(g(-b.v 1))
`);
    if (!c.includes('-sl_m')) {
        // 成员访问的生成形式随实现而变，只要调用没被吞掉参数即可
        const m = c.match(/sl_g\(([^;]*?)\)\s*;/);
        if (!m) return 'no sl_g call found';
        if (m[1].split(',').length !== 2) return `expected 2 args, got ${m[1]}`;
    }
    return true;
});

console.log('-'.repeat(60));
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
