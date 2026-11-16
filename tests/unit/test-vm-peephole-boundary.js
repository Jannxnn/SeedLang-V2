// peephole 指令边界回归测试
//
// 背景：字节码是「操作码 + 操作数」混排的扁平数字数组，操作数的值完全可能
// 等于某个操作码的编号（最典型：第 21 个全局变量槽位 20 == OP.ADD）。
//
// `Compiler._peephole()` 原来逐字节扫描，把 `ADD(20); RETURN(64)` 融合成
// `ADD_RETURN(146)`，但它同时会命中 **操作数 20 紧跟 RETURN** 的位置：
//
//     GET_GLOBAL 20 RETURN   →   GET_GLOBAL 146 RETURN
//
// VM 读 `globalVals[146]` 得到 undefined，不报错、静默算错。
// 实测影响 `examples/clc/physics2d.seed` 的 `bodyCount()`：VM 返回 undefined，
// 解释器返回 19。
//
// 修复：编译期维护 `_opStarts`（指令起始位置集合），peephole 只在真正的
// 指令起始处匹配；边界信息缺失时直接放弃优化。
// 详见 notes/vm-assessment.md §8。

const path = require('path');
const vmDir = path.join(__dirname, '..', '..', 'src', 'runtime', 'vm');
const { Parser } = require(path.join(vmDir, 'parser.js'));
const { Compiler } = require(path.join(vmDir, 'compiler.js'));
const { OP } = require(path.join(vmDir, 'opcodes.js'));

console.log('='.repeat(60));
console.log('  VM Peephole Boundary Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || r === undefined) {
            console.log(`[PASS] ${name}`);
            passed++;
        } else {
            console.log(`[FAIL] ${name}: ${r}`);
            failed++;
        }
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e.message}`);
        failed++;
    }
}

function compile(src) {
    return new Compiler().compile(new Parser().parse(src));
}

// 造一个「bN 落在指定全局槽位、函数体只有一条 return bN」的源码。
// 这正是最容易踩中误伤的形态：单语句 return 全局。
function slotSource(slot) {
    const lines = [];
    for (let i = 0; i < slot; i++) lines.push(`g${i} = ${i}`);
    lines.push('bN = 7');
    lines.push('fn cnt() {');
    lines.push('    return bN');
    lines.push('}');
    lines.push('print(str(cnt()))');
    return lines.join('\n');
}

test('槽位 20（与 OP.ADD 同号）的字节码必须是 GET_GLOBAL 20，不是 146', () => {
    const bc = compile(slotSource(20));
    const vars = bc.vars;
    const idx = vars.indexOf('bN');
    if (idx !== 20) return `前置条件不成立：bN 槽位=${idx}，期望 20`;

    let sawCorrect = false;
    for (let i = 0; i < bc.code.length - 2; i++) {
        if (bc.code[i] === OP.GET_GLOBAL && bc.code[i + 1] === 20 && bc.code[i + 2] === OP.RETURN) {
            sawCorrect = true;
        }
    }
    if (!sawCorrect) return `没找到 [GET_GLOBAL 20, RETURN] 序列，code=${JSON.stringify(bc.code.slice(0, 40))}`;

    for (let i = 0; i < bc.code.length - 1; i++) {
        if (bc.code[i] === OP.GET_GLOBAL && bc.code[i + 1] === OP.ADD_RETURN) {
            return `GET_GLOBAL 的操作数被改成了 146(ADD_RETURN)，位置 ${i}`;
        }
    }
    return true;
});

test('槽位 0~40 全程：GET_GLOBAL 后不能出现越界索引', () => {
    for (let slot = 0; slot <= 40; slot++) {
        const bc = compile(slotSource(slot));
        const n = bc.vars.length;
        for (let i = 0; i < bc.code.length - 2; i++) {
            if (bc.code[i] !== OP.GET_GLOBAL) continue;
            // 只在 [GET_GLOBAL, idx, RETURN] 这一确定形态上断言，避免把操作数误当操作码
            if (bc.code[i + 2] !== OP.RETURN) continue;
            if (bc.code[i + 1] >= n) return `槽位 ${slot}：GET_GLOBAL 索引 ${bc.code[i + 1]} 越界（vars=${n}）`;
        }
    }
    return true;
});

test('ADD_RETURN 融合仍然生效（不能为了安全把优化丢掉）', () => {
    const bc = compile([
        'fn g(x) { return x }',
        'fn h(x) { return x }',
        'fn f(a b) { return g(a) + h(b) }',
        'print(str(f(1 2)))',
    ].join('\n'));
    const n = bc.code.filter((x) => x === OP.ADD_RETURN).length;
    if (n < 1) return `ADD_RETURN 数量=${n}，融合丢失`;
    return true;
});

test('LT_CONST_RETURN_LOCAL 融合仍然生效', () => {
    const bc = compile([
        'fn f(n) {',
        '    i = 0',
        '    while i < 5 {',
        '        if i < 3 { return i }',
        '        i = i + 1',
        '    }',
        '    return 0',
        '}',
        'print(str(f(1)))',
    ].join('\n'));
    const n = bc.code.filter((x) => x === OP.LT_CONST_RETURN_LOCAL).length;
    if (n < 1) return `LT_CONST_RETURN_LOCAL 数量=${n}，融合丢失`;
    return true;
});

test('端到端：槽位 20 的 cnt() 在 VM 下返回 7', () => {
    const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(slotSource(20));
    if (!r || !r.success) return `运行失败: ${r && r.error}`;
    const out = (r.output || []).join('\n');
    if (out.trim() !== '7') return `输出=${JSON.stringify(out)}，期望 7`;
    return true;
});

test('端到端：物理模块 bodyCount() 不再是 undefined', () => {
    const fs = require('fs');
    const p2d = path.join(__dirname, '..', '..', 'examples', 'clc', 'physics2d.seed');
    if (!fs.existsSync(p2d)) return true; // 语料被移走时跳过，不让测试变成假失败
    const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
    // 直接拼接源码，不用 import：测试套件的工作目录是 tests/，
    // 而 VM 的 import 解析只认 cwd，用 import 会得到假失败。
    const src = fs.readFileSync(p2d, 'utf8') + '\nprint("C=" + str(bodyCount()))\n';
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    if (!r || !r.success) return `运行失败: ${r && r.error}`;
    const out = (r.output || []).join('\n');
    if (!/C=0\b/.test(out)) return `输出=${JSON.stringify(out)}，期望 C=0`;
    return true;
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}   Failed: ${failed}`);
console.log('='.repeat(60));

if (failed > 0) process.exitCode = 1;
