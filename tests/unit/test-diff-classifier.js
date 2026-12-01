// 差分测试分类器单元测试
//
// 背景：tools/diff-engines.js 用两条独立实现（AST 解释器 / 字节码 VM）跑同一份源码并比对。
// 它最有价值的输出是 DIVERGENT（真正需要关注的分歧），而最危险的失效模式是**分类器过宽**——
// 把真分歧误判成 known:* 而"洗白"。开发过程中确实发生过：早期版本把"解释器报
// Undefined variable、VM 静默给值"一律视为已知差异，于是真 bug 被掩盖。
//
// 本测试用**合成**的引擎结果直接验证分类规则，不依赖真实运行，因此确定、快速。
// 其中包含若干"必须判为 DIVERGENT"的用例，专门守住"不要过度归类"这条线。

const path = require('path');
const { classify, CATEGORY, clcUnsupportedReason, classifyClc, CLC_CATEGORY } = require(path.join(__dirname, '..', '..', 'tools', 'diff-engines.js'));

console.log('='.repeat(60));
console.log('  Diff-Engine Classifier Tests');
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

/** 构造一个引擎结果 */
function eng({ ok = true, out = '', err = '', timedOut = false } = {}) {
    return { ok, status: ok ? 0 : 1, timedOut, stdout: out, stderr: err };
}

const expect = (label, source, ip, vm, want) => {
    const got = classify(source, ip, vm);
    return got === want ? true : `expected ${want}, got ${got}`;
};

// ---------- 一致 ----------
test('identical output and status -> match', () =>
    expect('same', 'print("x")', eng({ out: 'x' }), eng({ out: 'x' }), CATEGORY.MATCH));

test('both fail identically -> match', () =>
    expect('same-fail', 'print("x")', eng({ ok: false }), eng({ ok: false }), CATEGORY.MATCH));

// ---------- 超时 ----------
test('either side timing out -> timeout', () =>
    expect('t/o', 'print("x")', eng({ timedOut: true }), eng({ out: 'x' }), CATEGORY.TIMEOUT));

// ---------- VM 调试噪声 ----------
test('VM-only [LEAF-DBG] noise -> known:vm-debug-noise', () =>
    expect('noise', 'print("x")', eng({ out: 'x' }), eng({ out: '[LEAF-DBG] localCount > 20: 23\nx' }), CATEGORY.KNOWN_VM_DEBUG_NOISE));

// ---------- 解释器递归深度 ----------
test('interpreter stack overflow vs VM ok -> known:interp-depth-limit', () =>
    expect('depth', 'fn f(n){ return f(n-1) }\nf(9)',
        eng({ ok: false, err: 'Runtime Error: Maximum call stack size exceeded' }),
        eng({ out: 'done' }),
        CATEGORY.KNOWN_INTERP_DEPTH_LIMIT));

// ---------- win32 命名空间 ----------
test('win32.* script: interpreter lacks namespace -> known:module-gap', () =>
    expect('win32', 'while win32.pollEvents() { win32.present() }',
        eng({ ok: false, err: 'Runtime Error: Undefined variable: win32' }),
        eng({ out: '' }),
        CATEGORY.KNOWN_MODULE_GAP));

test('win32 failure WITHOUT namespace usage must stay divergent', () =>
    expect('win32-no', 'print("plain")',
        eng({ ok: false, err: 'Runtime Error: Undefined variable: win32' }),
        eng({ out: 'plain' }),
        CATEGORY.DIVERGENT));

// ---------- 未定义名宽松（必须窄） ----------
test('interpreter Undefined variable for a VM-missing builtin -> known:undefined-leniency', () =>
    expect('undef-builtin', 'x = readFile("a")',
        eng({ ok: false, err: 'Runtime Error: Undefined variable: readFile' }),
        eng({ out: '' }),
        CATEGORY.KNOWN_UNDEFINED_LENIENCY));

test('CRITICAL: Undefined variable for a NON-builtin name must stay divergent', () =>
    // 这正是早期版本被"洗白"的情形：用户变量拼错，解释器报错、VM 静默给 null
    expect('undef-user', 'print(toString(noSuchVar))',
        eng({ ok: false, err: 'Runtime Error: Undefined variable: noSuchVar' }),
        eng({ out: 'null' }),
        CATEGORY.DIVERGENT));

// ---------- 解释器缺内置（sum） ----------
test('interpreter missing sum, VM has it -> known:interp-builtin-gap', () =>
    expect('interp-gap', 'print(toString(sum([1 2])))',
        eng({ ok: false, err: 'Runtime Error: Undefined variable: sum' }),
        eng({ out: '3' }),
        CATEGORY.KNOWN_INTERP_BUILTIN_GAP));

// ---------- VM 静默内置缺失（readFile -> null） ----------
test('interpreter ok but VM silently returns null for readFile -> known:builtin-gap', () =>
    expect('silent-gap', 'x = readFile("p")\nprint(x)',
        eng({ out: 'SeedLang' }),
        eng({ out: 'null' }),
        CATEGORY.KNOWN_BUILTIN_GAP));

test('value divergence WITHOUT a missing builtin must stay divergent', () =>
    expect('value-div', 'h = [3 7]\nprint(toString(min(h 5)))',
        eng({ out: '5' }),
        eng({ out: 'NaN' }),
        CATEGORY.DIVERGENT));

// ---------- async fn ----------
test('async fn body divergence -> known:async-deferral', () =>
    expect('async', 'async fn w() { print("in") }\nw()',
        eng({ out: '' }),
        eng({ out: 'in' }),
        CATEGORY.KNOWN_ASYNC_DEFERRAL));

// ---------- 自检：分类器对"未知形状"必须保守 ----------
test('guard self-check: unseen divergence shape is never silently known', () => {
    // 一个不属于任何已知类别的分歧，必须落到 DIVERGENT
    const got = classify('a = 1', eng({ out: 'AAA' }), eng({ out: 'BBB' }));
    return got === CATEGORY.DIVERGENT ? true : `classifier was too permissive: ${got}`;
});

// ---------------------------------------------------------------- CLC 侧：CLC_UNSUPPORTED 清单
//
// 同一个"过宽就洗白"的风险也存在于 CLC 那一侧：`CLC_UNSUPPORTED` 命中的语料会被
// 归到 `clc:unsupported` 而**不计失败**。所以这份清单必须逐条实测过。
// 历史事故：`export <fn|class|let|const>` 一直在清单里，但 CLC 早已把 `export` 当
// 透明标记（`parseExportStmt` 直接返回内层语句）—— 于是所有用 export 的语料都
// 被跳过 CLC 评估，真实回归无人发现（2026-10-15 移除）。

test('CLC: `export fn` 不再算缺口（CLC 当透明标记，实测可编译运行）', () =>
    clcUnsupportedReason('export fn f() { return 1 }') === null
        ? true : `仍被判为缺口: ${clcUnsupportedReason('export fn f() { return 1 }')}`);

test('CLC: `export let` / `export const` / `export class` 同样不算缺口', () => {
    for (const src of ['export let x = 1', 'export const y = 2', 'export class C { }']) {
        const why = clcUnsupportedReason(src);
        if (why !== null) return `"${src}" 仍被判为缺口: ${why}`;
    }
    return true;
});

test('CLC: 文件 import `import "./x.seed"` 不算缺口', () =>
    clcUnsupportedReason('import "./x.seed"') === null
        ? true : '文件 import 现在被支持，不应判为缺口');

test('CLC: 内置命名模块 `import math` 不再算缺口（2026-11-30 起支持）', () =>
    clcUnsupportedReason('import math\nprint(math.sqrt(4))') === null
        ? true : `期望 null，实际 ${JSON.stringify(clcUnsupportedReason('import math\nprint(math.sqrt(4))'))}`);

test('CLC: 无实现的内置模块 `import http` 仍算缺口', () =>
    clcUnsupportedReason('import http\nprint(1)') === 'import'
        ? true : `期望 'import'，实际 ${JSON.stringify(clcUnsupportedReason('import http\nprint(1)'))}`);

test('CLC: `macro` 不再算缺口（三端实测：square!(7)→49、m!(41)→42）', () =>
    clcUnsupportedReason('macro m(x) { return x + 1 }') === null
        ? true : `仍被判为缺口: ${clcUnsupportedReason('macro m(x) { return x + 1 }')}`);

// 2026-11-21：coro / async fn / await / yield 已在 CLC 实现并跑通（见 notes/clc-gap-audit.md §44/§45），
// 不再列为缺口；否则这些语料会被永久 skip，掩盖真实分歧。
test('CLC: coro / async fn / await / yield 不再算缺口', () => {
    const cases = [
        'coro c() { }',
        'async fn f() { }',
        'await x',
        'yield x',
    ];
    for (const src of cases) {
        const got = clcUnsupportedReason(src);
        if (got !== null) return `"${src}": 期望 null，实际 ${JSON.stringify(got)}`;
    }
    return true;
});

test('CLC: 普通程序不被判为缺口', () =>
    clcUnsupportedReason('fn f() { return 1 }\nprint(f())') === null
        ? true : '普通程序不应命中缺口清单');

// 2026-11-30：旧判据只看源码里有没有 pop/sum 等名字就把解释器失败洗白成
// clc:interp-builtin-gap。这些内置现已全部补齐，若因**别的原因**失败必须
// 判为 divergent，否则真回归被漏报。
test('CLC: 源码含已知内置名但解释器报其它错 -> divergent（不洗白）', () => {
    const ip = { ok: false, stdout: '', stderr: 'Runtime Error: Wrong number of arguments to sum', timedOut: false };
    const clc = { ok: true, stdout: '6', stderr: '', timedOut: false };
    const got = classifyClc('print(sum([1 2 3]))', ip, clc);
    return got === CLC_CATEGORY.DIVERGENT ? true : `期望 divergent，实际 ${got}`;
});

test('CLC: 真缺某内置（Undefined variable: pop）仍识别为 interp-builtin-gap', () => {
    const ip = { ok: false, stdout: '', stderr: 'Runtime Error: Undefined variable: pop', timedOut: false };
    const clc = { ok: true, stdout: '3', stderr: '', timedOut: false };
    const got = classifyClc('print(pop(arr))', ip, clc);
    return got === CLC_CATEGORY.INTERP_BUILTIN_GAP ? true : `期望 interp-builtin-gap，实际 ${got}`;
});

// 2026-11-30：`gpu.*` 与 `win32.*` 一样只能在 `--subsystem windows` 目标里成程序
// （sl_gpu_* 运行时只在 GUI 链接里提供）。漏判会把 seedthree.seed 这类纯 GPU 库
// 当成普通程序编译，报 implicit declaration 的假 build-fail。
test('CLC: 代码里用 gpu.* -> gui-skip', () => {
    const ip = { ok: false, stdout: '', stderr: 'Runtime Error: Undefined variable: gpu', timedOut: false };
    const clc = { ok: false, stdout: '', stderr: "'sl_gpu_begin' undeclared", timedOut: false, stage: 'gcc' };
    const got = classifyClc('gpu.begin(0 0 0)\nprint(1)', ip, clc);
    return got === CLC_CATEGORY.GUI_SKIP ? true : `期望 gui-skip，实际 ${got}`;
});

// 注释里的 `gpu.` 不是用法：cuda_tex_probe.seed 只在说明文字里提到 `gpu.tex()`，
// 曾被误判成 GUI 程序，白套 --subsystem windows 并超时。
test('CLC: 只有注释提到 gpu.* -> 不算 GUI（不误判）', () => {
    const ip = { ok: true, stdout: 'ok', stderr: '', timedOut: false };
    const clc = { ok: true, stdout: 'ok', stderr: '', timedOut: false };
    const got = classifyClc('// 对照 gpu.tex() 的采样结果\nprint("ok")', ip, clc);
    return got === CLC_CATEGORY.MATCH ? true : `期望 match，实际 ${got}`;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
