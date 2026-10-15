// 解释器 `import` / `export` 的回归测试
//
// 背景（修复前实测）：解释器的文件 import 是**半成品**，与 CLC 已实现并验证过的
// 编译期内联语义不一致：
//
//   1. 普通 `import "./lib.seed"` **什么都不注入** —— 只有写了 `{ a, b }` 才把列出的
//      名字带进当前作用域。于是
//         import "./lib.seed"
//         print(greet("world"))     // lib.seed 里的 fn greet
//      直接 `Runtime Error: Undefined variable: greet`。
//   2. `export` 会 `console.log("Exported: ...")` —— 调试残留，污染程序输出，
//      也与 CLC（`parseExportStmt` 直接返回内层语句）和 VM（`ast_helpers.js` 对
//      `Export` 直接 unwrap）的语义都不符。
//   3. 没有模块缓存：同一模块被 import 多次就重复执行。
//
// 现在的口径（与 CLC 的 `expandImports` 一致）：模块顶层执行后**新增的全部全局名**
// 都算导出；`export` 是透明标记；同一模块只执行一次。
//
// ⚠️ 已知的引擎分歧（本测试**不**覆盖）：VM 的 `IMPORT` 操作码只把模块对象压栈，
// 普通 `import "x"` 不往当前作用域注入名字。探针的 import 组因此只做多文件自校验、
// 不对比解释器。见 src/core/interpreter.ts 的 `executeImport` 注释。

const fs = require('fs');
const os = require('os');
const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  Interpreter import/export Tests');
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

/** 跑一段 SeedLang，返回 { out, err }（out 为 print 输出，按行拼接） */
function run(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out: out.join('\n'), err };
}

function expectOut(src, expected, label) {
    const r = run(src);
    if (r.err) return `${label}: 抛错 ${r.err}`;
    if (r.out !== expected) return `${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(r.out)}`;
    return true;
}

// 模块按**进程 cwd** 解析（与 VM 的 resolveFileModule 一致），所以在临时目录里跑。
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-import-'));
process.chdir(DIR);
fs.mkdirSync(path.join(DIR, 'sub'), { recursive: true });
const write = (name, src) => fs.writeFileSync(path.join(DIR, name), src, 'utf8');

write('lib.seed', 'fn greet(n) {\n  return "hi " + n\n}\n');
write('exp.seed', 'export fn one() {\n  return 1\n}\nexport shared = 7\n');
write('part.seed', 'fn a() {\n  return 1\n}\nfn b() {\n  return 2\n}\n');
write('side.seed', 'print("side-effect")\nfn shared() {\n  return 7\n}\n');
write('b.seed', 'import "./side.seed"\nfn b() {\n  return shared() + 1\n}\n');
write('a.seed', 'import "./side.seed"\nimport "./b.seed"\nfn a() {\n  return shared() + b()\n}\n');
write('sub/inner.seed', 'fn inner() {\n  return 42\n}\n');
write('nest.seed', 'import "./sub/inner.seed"\nfn outer() {\n  return inner() + 1\n}\n');

// ---------------------------------------------------------------- 普通 import

test('普通 import 暴露模块新增的全部全局名（原缺陷）', () => expectOut(
    'import "./lib.seed"\nprint(greet("world"))',
    'hi world', 'plain import'));

test('export 是透明标记：不产生 "Exported:" 噪声', () => expectOut(
    'import "./exp.seed"\nprint(one())\nprint(shared)',
    '1\n7', 'export transparent'));

test('无扩展名路径自动补 .seed', () => expectOut(
    'import "./lib"\nprint(greet("x"))',
    'hi x', 'auto .seed'));

test('嵌套 import（模块自身再 import）', () => expectOut(
    'import "./nest.seed"\nprint(outer())',
    '43', 'nested import'));

test('同一模块只执行一次（菱形依赖去重）', () => expectOut(
    'import "./a.seed"\nprint(a())',
    'side-effect\n15', 'diamond dedup'));

// ---------------------------------------------------------------- alias / items

test('import ... as 绑定命名空间对象', () => expectOut(
    'import "./lib.seed" as m\nprint(m.greet("x"))',
    'hi x', 'namespace alias'));

test('import ... { a } 只注入列出的名字', () => expectOut(
    'import "./part.seed" { a }\nprint(a())',
    '1', 'named import'));

test('import ... { a } 不注入未列出的名字', () => {
    const r = run('import "./part.seed" { a }\nprint(b())');
    if (!/Undefined variable: b/.test(r.err)) {
        return `期望 b 未定义，实际 err=${JSON.stringify(r.err)} out=${JSON.stringify(r.out)}`;
    }
    return true;
});

// ---------------------------------------------------------------- 错误路径

test('缺模块报清晰错误', () => {
    const r = run('import "./__no_such_module__"\nprint(1)');
    if (!/Module not found/.test(r.err)) return `期望 Module not found，实际 ${JSON.stringify(r.err)}`;
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));

// 清理临时目录
try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) {}

if (failed > 0) process.exit(1);
