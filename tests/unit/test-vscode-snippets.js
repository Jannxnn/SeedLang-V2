// VS Code 片段 ↔ 解析器一致性门禁
//
// 背景：`editors/vscode/snippets/seedlang.json` 从初版就带着三套「符号语法」片段
// （`!s` / `!w` / `?`），展开出 `!s#vA>msg = "Hello"` 这种形式 —— 而 `src/core/parser.ts`
// **从来没有实现过这套语法**，规范里也没有。它就这么在仓库里躺了很久，因为**没有任何东西
// 校验片段与解析器是否一致**：片段是纯数据，测试只看语言本身。
//
// 同一批还藏着两个真语法错：`switch` 少了括号（解析器要求 `switch (expr)`）、
// `catch e` 少了括号（要求 `catch (e)`）。这两个是**用户第一次用片段就会撞上**的错误。
//
// 所以本门禁做的事：把每个片段按占位符默认值展开，交给**真的解析器**，解析不了就红。
// 新增片段时必须同时在 `WRAP` 里分类（语句 / 表达式 / 函数体内），否则「未分类」直接失败 ——
// 这样加片段的人一定会被逼着想一遍它是不是合法代码。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const SNIPPET_PATH = path.join(ROOT, 'editors', 'vscode', 'snippets', 'seedlang.json');

console.log('='.repeat(60));
console.log('  VS Code Snippets ↔ Parser');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log(`[PASS] ${name}`);
        passed++;
    } catch (error) {
        console.log(`[FAIL] ${name}: ${error.message}`);
        failed++;
    }
}

function assert(condition, message) {
    if (!condition) throw new Error(message || 'assertion failed');
}

const snippets = JSON.parse(fs.readFileSync(SNIPPET_PATH, 'utf8'));

/**
 * 片段的**语法位置**分类。三选一：
 *   `stmt`  —— 本身是完整语句，原样解析
 *   `expr`  —— 是表达式，包一层赋值再解析
 *   `inFn`  —— 只能在函数体内出现（如 `return`），包进函数体再解析
 *
 * 故意用显式表而不是自动推断：新增片段若忘了分类，测试会以「未分类」失败，
 * 迫使作者确认它到底是什么。
 */
const WRAP = {
    'Function Declaration': 'stmt',
    'Async Function': 'stmt',
    'Arrow Function': 'expr',
    'If Statement': 'stmt',
    'If-Else Statement': 'stmt',
    'While Loop': 'stmt',
    'For-In Loop': 'stmt',
    'Switch Statement': 'stmt',
    'Match Expression': 'expr',
    'Try-Catch': 'stmt',
    'Interface': 'stmt',
    'Type Alias': 'stmt',
    'Class': 'stmt',
    'Import Statement': 'stmt',
    'Export Statement': 'stmt',
    'print Output': 'stmt',
    'Map Function': 'expr',
    'Filter Function': 'expr',
    'Reduce Function': 'expr',
    'Array Literal': 'expr',
    'Object Literal': 'expr',
    'Range': 'expr',
    'Length': 'expr',
    'Push to Array': 'expr',
    'Comment Block': 'stmt',
    'Variable Declaration': 'stmt',
    'Return Statement': 'inFn',
};

/** 把 `${1:name}` 换成 `name`，`${1}` 换成 `p1`；其余文本原样保留。 */
function expand(body) {
    const text = Array.isArray(body) ? body.join('\n') : String(body);
    return text.replace(/\$\{(\d+)(?::([^}]*))?\}/g, (_, n, def) => (def === undefined ? `p${n}` : def));
}

function wrap(kind, src) {
    if (kind === 'stmt') return src;
    if (kind === 'expr') return `__probe = ${src}`;
    if (kind === 'inFn') return `fn __probe() {\n${src}\n}`;
    throw new Error(`未知分类 "${kind}"`);
}

test('片段文件结构合法（prefix / body / description 齐全，prefix 唯一）', () => {
    const seen = new Map();
    for (const [name, snip] of Object.entries(snippets)) {
        assert(typeof snip.prefix === 'string' && snip.prefix.length > 0, `${name}: 缺少 prefix`);
        assert(Array.isArray(snip.body) && snip.body.length > 0, `${name}: 缺少 body`);
        assert(typeof snip.description === 'string' && snip.description.length > 0, `${name}: 缺少 description`);
        const prev = seen.get(snip.prefix);
        assert(!prev, `prefix "${snip.prefix}" 被 "${prev}" 与 "${name}" 重复占用`);
        seen.set(snip.prefix, name);
    }
});

test('每个片段都做了语法位置分类', () => {
    const missing = Object.keys(snippets).filter((n) => !WRAP[n]);
    assert(missing.length === 0, `未分类：${missing.join(', ')}（在 WRAP 里补一条）`);
    const stale = Object.keys(WRAP).filter((n) => !snippets[n]);
    assert(stale.length === 0, `WRAP 里有已删除的片段：${stale.join(', ')}`);
});

test('所有片段展开后都能被解析器接受', () => {
    const failures = [];
    for (const [name, snip] of Object.entries(snippets)) {
        const kind = WRAP[name];
        if (!kind) continue; // 由上一组负责报错
        const src = wrap(kind, expand(snip.body));
        try {
            parse(src, `snippet-${snip.prefix}.seed`);
        } catch (error) {
            failures.push(`${name} (${snip.prefix}): ${error.message.split('\n')[0]}`);
        }
    }
    assert(failures.length === 0, `\n        展开后无法解析：\n        - ${failures.join('\n        - ')}`);
});

test('不再包含从未实现的符号语法（!s / !w / ?）', () => {
    const offenders = [];
    for (const [name, snip] of Object.entries(snippets)) {
        const text = expand(snip.body);
        if (/#v[A-Za-z]?>|^\?|\?\?>/.test(text) || /^!(s|w)\b/.test(text)) offenders.push(`${name} (${snip.prefix})`);
    }
    assert(
        offenders.length === 0,
        `以下片段仍在生成 parser 不认识的符号语法：${offenders.join(', ')}。` +
            `这套语法在规范与 src/ 里都不存在，要恢复请先实现再放回片段`
    );
});

console.log('');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
