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
const { classify, CATEGORY } = require(path.join(__dirname, '..', '..', 'tools', 'diff-engines.js'));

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

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
