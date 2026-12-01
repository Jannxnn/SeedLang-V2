// CLC 符号契约测试：--compile-c 生成的 C 引用的 sl_* 符号必须在 runtime 里存在
//
// 背景：CLC 把 SeedLang 的 `exit(n)` 降低为 `sl_exit(n)`，但 tools/clc/sl_runtime.h 里
// 从来没有定义过它。于是任何用了 exit() 的程序经 --compile-c 生成的 C 都无法链接
// （tcc: undefined symbol 'sl_exit'），并且**静默**破坏了自举链路——
// selfhost/clc/clc_cli.seed 与 clc_cli_full.seed 的错误分支都调用 exit(1)。
//
// 本测试守住两点：
//   1) exit() 生成的 C 不再引用未定义符号；
//   2) 生成的 C 里出现的 sl_<小写> 符号，只要不是用户全局变量，就必须在 runtime 头里找得到。
//
// 判定逻辑抽成纯函数 findMissingSymbols()，并用合成 runtime 文本做自检（见文件末尾），
// 保证"守卫本身是有效的"——否则一个永远返回 true 的检查毫无价值。

const fs = require('fs');
const path = require('path');
const cli = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));

console.log('='.repeat(60));
console.log('  CLC Symbol Contract Tests');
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

const ROOT = path.join(__dirname, '..', '..');
const RUNTIME = fs.readFileSync(path.join(ROOT, 'tools', 'clc', 'sl_runtime.h'), 'utf8');

// runtime 内部的全局对象，由匿名 struct 定义（`} sl_gpu;`）或非常规类型声明
// （`static jmp_buf sl_catch_buf[64];`），形态检查无法通用识别，逐个核实后列入白名单。
const RUNTIME_INTERNAL_GLOBALS = new Set([
    'sl_catch_buf',   // static jmp_buf sl_catch_buf[64];
    'sl_gpu',         // 匿名 struct 实例（} sl_gpu;），见 #ifdef SL_GPU
    'sl_gpu_pool',    // 匿名 struct 实例（} sl_gpu_pool;）
    'sl_cuda',        // 匿名 struct 实例（} sl_cuda;），见 #ifdef SL_CUDA
]);

/** 去掉 C 注释，避免注释里的名字被当成"已提供" */
function stripCComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/**
 * runtime 文本是否**真正提供**该符号。
 * 必须匹配声明/定义形态，而不是子串搜索：`_REMOVED_sl_exit(` 这类改名残留里依然含有
 * `sl_exit`，朴素正则会误判为"已提供"。
 */
function runtimeProvides(runtimeText, sym) {
    if (RUNTIME_INTERNAL_GLOBALS.has(sym)) return true;
    const code = stripCComments(runtimeText);
    const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = [
        new RegExp(`#\\s*define\\s+${esc}\\b`),                          // 宏
        new RegExp(`(?:^|[^A-Za-z0-9_])${esc}\\s*\\(`, 'm'),             // 函数定义/声明
        new RegExp(`\\b(?:long long|double|int|char|void|SlValue|SlArray|SlMap|unsigned|jmp_buf)\\b[^;\\n]*[^A-Za-z0-9_]${esc}\\b\\s*(?:=|;|\\[)`), // 变量定义
    ];
    return patterns.some((p) => p.test(code));
}

/**
 * 找出生成 C 里引用、但既不在 runtime 提供、也不是用户自定义全局的 sl_<小写> 符号。
 *
 * 注意：生成的 C **内嵌了整份 sl_runtime.h**，所以不能简单地"在生成物里找到类型声明"
 * 就算已提供——否则 runtime 里的任何符号都会被认为是用户声明，检查永远通过。
 * 判定顺序：runtime 提供 -> 通过；否则必须是生成器输出的用户全局（带类型的声明或赋值）。
 */
function findMissingSymbols(cCode, runtimeText) {
    // 用户全局的声明/赋值形态（生成器输出，形如 `SlArray* sl_xs;` / `sl_xs = ...` / `sl_xs[0] = ...`）
    const code = stripCComments(cCode);
    const userGlobal = (sym) => {
        const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^A-Za-z0-9_])${esc}\\s*(?:=|;|\\[)`, 'm').test(code);
    };

    const refs = new Set();
    // `(?!\s*##)`：`#define SL_DEF_CLOSURE_BOX(N) … sl_closure_box##N …` 里的
    // token 粘贴片段不是符号引用（真正被引用的 `sl_closure_box1` 仍会单独检查）。
    const re = /\b(sl_[a-z][A-Za-z0-9_]*)\b(?!\s*##)/g;
    let m;
    while ((m = re.exec(code)) !== null) {
        // 生成器偶尔产出 `sl_gpu_` 这类带尾下划线的中间名，归一化到基础名再判定
        refs.add(m[1].replace(/_+$/, ''));
    }
    return [...refs].filter((s) => !runtimeProvides(runtimeText, s) && !userGlobal(s));
}

// ---------- 1. exit() 的降低 ----------
test('exit() does not emit an undefined sl_exit', () => {
    const c = cli.compileToC('exit(1)\n');
    if (!/\bsl_exit\b/.test(c)) return 'expected the CLC lowering to reference sl_exit()';
    if (!runtimeProvides(RUNTIME, 'sl_exit')) return 'sl_exit() is emitted but not provided by tools/clc/sl_runtime.h';
    return true;
});

test('exit() in nested positions still resolves', () => {
    const sources = [
        'x = 1\nif x == 1 {\n exit(1)\n}\n',
        'fn bail() {\n exit(2)\n}\nbail()\n',
        'i = 0\nwhile i < 3 {\n exit(0)\n}\n',
    ];
    for (const src of sources) {
        const c = cli.compileToC(src);
        if (/\bsl_exit\b/.test(c) && !runtimeProvides(RUNTIME, 'sl_exit')) {
            return `sl_exit emitted for: ${JSON.stringify(src.slice(0, 40))}`;
        }
    }
    return true;
});

// ---------- 2. 通用契约：生成的 sl_* 符号必须可解析 ----------
test('no generated sl_* symbol is missing from the runtime', () => {
    const sample = `
print("hello")
xs = [1 2 3]
push(xs, 4)
s = join(xs, ",")
m = { a: 1 b: 2 }
k = keys(m)
v = values(m)
t = upper("x") + lower("Y") + trim(" z ")
n = abs(-1) + floor(1.5) + ceil(1.2) + sqrt(4.0) + min(1 2) + max(3 4)
j = jsonStringify(m)
p = jsonParse("{}")
l = len(xs)
if l > 0 { print(s) }
i = 0
while i < 3 { i = i + 1 }
exit(0)
`;
    const missing = findMissingSymbols(cli.compileToC(sample), RUNTIME);
    if (missing.length) return `generated C references symbols absent from sl_runtime.h: ${missing.join(', ')}`;
    return true;
});

// ---------- 3. 守卫自检：合成 runtime 文本，确保检查真的会失败 ----------
// 没有这一段，上面的测试可能只是个永远为真的断言。
test('guard self-check: detects a deleted definition', () => {
    const c = cli.compileToC('exit(1)\n');
    const removed = RUNTIME.replace(/static long long sl_exit\(long long code\) \{[\s\S]*?\n\}/, '/* removed */');
    if (removed === RUNTIME) return 'self-check setup failed: could not remove sl_exit definition';
    const missing = findMissingSymbols(c, removed);
    if (!missing.includes('sl_exit')) return `guard failed to flag sl_exit when removed (got: ${missing.join(', ') || 'none'})`;
    return true;
});

test('guard self-check: does not accept a renamed definition', () => {
    const c = cli.compileToC('exit(1)\n');
    const renamed = RUNTIME.replace(/static long long sl_exit\(/, 'static long long _REMOVED_sl_exit(');
    if (renamed === RUNTIME) return 'self-check setup failed: could not rename sl_exit definition';
    const missing = findMissingSymbols(c, renamed);
    if (!missing.includes('sl_exit')) return `guard accepted a renamed definition — '$&' substring matching is too loose`;
    return true;
});

test('guard self-check: a real definition passes', () => {
    const c = cli.compileToC('exit(1)\n');
    const missing = findMissingSymbols(c, RUNTIME);
    if (missing.includes('sl_exit')) return 'guard wrongly flags sl_exit as missing when it is defined';
    return true;
});

// ---------- 4. 作用域冲突诊断：函数内裸赋值写穿同名顶层变量 ----------
// 三端语义一致（已存在的顶层变量 = 全局），所以这不是生成错误；但作者常误以为是局部。
// 诊断只在「该名字同时是顶层循环的计数变量」时触发 —— 这是真正会让循环不收敛的形态
// （实测：顶层 `while f < N` 的 f 被函数写成 0.4，循环永不结束；自举编译器的 tokenize 的 i 同理）。
function scopeNotesOf(src) {
    const notes = [];
    cli.compileToC(src, { onScopeNote: (m) => notes.push(m) });
    return notes;
}

test('scope note: function writes a top-level loop counter', () => {
    const notes = scopeNotesOf([
        'f = 0',
        'fn step() {',
        '    f = 0.4',
        '    return 0',
        '}',
        'while f < 3 {',
        '    step()',
        '    f = f + 1',
        '}',
        'print(f)',
        ''
    ].join('\n'));
    if (notes.length !== 1) return `expected exactly 1 scope note, got ${notes.length}: ${notes.join(' | ')}`;
    if (!/step\(\)/.test(notes[0]) || !/`f`/.test(notes[0])) return `note does not name the function/var: ${notes[0]}`;
    return true;
});

test('scope note: `let` shadows the top-level name, no note', () => {
    const notes = scopeNotesOf([
        'f = 0',
        'fn step() {',
        '    let f = 0.4',
        '    return f',
        '}',
        'while f < 3 {',
        '    step()',
        '    f = f + 1',
        '}',
        'print(f)',
        ''
    ].join('\n'));
    return notes.length === 0 ? true : `unexpected scope note for let-shadowed local: ${notes[0]}`;
});

test('scope note: intentional global init from a function stays quiet', () => {
    // pwGeometry() 这类「函数专门用来初始化全局常量」不能报，否则该诊断就没法用了。
    const notes = scopeNotesOf([
        'w = 640',
        'h = 480',
        'fn geom() {',
        '    w = 320',
        '    h = 240',
        '    return 0',
        '}',
        'geom()',
        'print(w + h)',
        ''
    ].join('\n'));
    return notes.length === 0 ? true : `unexpected scope note for intentional global init: ${notes[0]}`;
});

test('strict scope: collision fails, `clc:global-ok` explicitly allows global write', () => {
    const bare = [
        'f = 0',
        'fn step() {',
        '    f = 0.4',
        '    return 0',
        '}',
        'while f < 3 {',
        '    step()',
        '    f = f + 1',
        '}',
        'print(f)',
        ''
    ].join('\n');
    try {
        cli.compileToC(bare, { clcScopeStrict: true });
        return 'strict mode accepted an unannotated top-level collision';
    } catch (e) {
        if (!/作用域冲突/.test(e.message)) return `unexpected strict error: ${e.message}`;
    }
    const annotated = bare.replace('    f = 0.4', '    f = 0.4  // clc:global-ok');
    try {
        cli.compileToC(annotated, { clcScopeStrict: true });
    } catch (e) {
        return `annotated intentional global write still failed: ${e.message}`;
    }
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
