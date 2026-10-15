// 字节码 VM 的 `import` 绑定回归测试
//
// 背景（2026-10-15）：文件 import 的**绑定口径**三个引擎长期不一致 ——
//
//   import "./lib.seed"
//   print(greet("world"))     // lib.seed 里的 fn greet
//
//   解释器 / CLC：可用（把模块新增的全局名注入当前作用域 / 编译期内联）
//   VM          ：**不可用** —— IMPORT 操作码只把模块对象压栈，不注入任何名字
//
// 本次把 VM 改成与解释器/CLC 同口径：
//   - 普通 `import "x"`  -> 注入模块的导出名（编译期先登记为全局，运行期填值）
//   - `import "x" as m`  -> 只绑命名空间对象 m（不注入裸名）
// 同时把解释器也对齐成"`as` 只绑命名空间"。
//
// 本测试逐条对照 VM 与默认解释器，确保两条路径语义一致。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  VM import Binding Tests');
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

/** 用字节码 VM 跑一段 SeedLang，返回输出行；失败时返回错误描述。 */
function runOnVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    if (!r || !r.success) return { error: String((r && r.error) || 'unknown').split('\n')[0] };
    return { output: (r.output || []).join('|') };
}

/** 用默认解释器跑同一段代码，返回输出行；抛错时返回错误描述。 */
function runOnInterpreter(src) {
    const out = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let error = null;
    try {
        Interp.run(src);
    } catch (e) {
        error = (e && e.message) ? e.message : String(e);
    } finally {
        console.log = origLog;
        console.error = origError;
    }
    return error ? { error } : { output: out.join('|') };
}

/** VM 与解释器输出必须一致，且等于 expected。 */
function expectBothAgree(src, expected, label) {
    const vm = runOnVm(src);
    const it = runOnInterpreter(src);
    if (vm.error) return `${label}: VM 报错 ${vm.error}`;
    if (it.error) return `${label}: 解释器报错 ${it.error}`;
    if (vm.output !== it.output) {
        return `${label}: 两引擎不一致 VM=${JSON.stringify(vm.output)} 解释器=${JSON.stringify(it.output)}`;
    }
    if (vm.output !== expected) {
        return `${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(vm.output)}`;
    }
    return true;
}

// 模块按**进程 cwd** 解析，所以在临时目录里跑。
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-vm-import-'));
process.chdir(DIR);
fs.mkdirSync(path.join(DIR, 'sub'), { recursive: true });
const write = (name, src) => fs.writeFileSync(path.join(DIR, name), src, 'utf8');

write('lib.seed', 'fn greet(n) {\n  return "hi " + n\n}\n');
write('exp.seed', 'export fn one() {\n  return 1\n}\nexport shared = 7\n');
write('side.seed', 'print("side-effect")\nfn shared() {\n  return 7\n}\n');
write('b.seed', 'import "./side.seed"\nfn b() {\n  return shared() + 1\n}\n');
write('a.seed', 'import "./side.seed"\nimport "./b.seed"\nfn a() {\n  return shared() + b()\n}\n');
write('sub/inner.seed', 'fn inner() {\n  return 42\n}\n');
write('nest.seed', 'import "./sub/inner.seed"\nfn outer() {\n  return inner() + 1\n}\n');

// ---------------------------------------------------------------- 普通 import

test('普通 import 注入模块全局名（原分歧：VM 只压栈）', () => expectBothAgree(
    'import "./lib.seed"\nprint(greet("world"))',
    'hi world', 'plain import'));

test('export 是透明标记（无 "Exported:" 噪声）', () => expectBothAgree(
    'import "./exp.seed"\nprint(one())\nprint(shared)',
    '1|7', 'export transparent'));

test('无扩展名路径自动补 .seed', () => expectBothAgree(
    'import "./lib"\nprint(greet("x"))',
    'hi x', 'auto .seed'));

test('嵌套 import', () => expectBothAgree(
    'import "./nest.seed"\nprint(outer())',
    '43', 'nested import'));

test('菱形依赖：同一模块只执行一次', () => expectBothAgree(
    'import "./a.seed"\nprint(a())',
    'side-effect|15', 'diamond dedup'));

// ---------------------------------------------------------------- alias

test('import ... as 绑命名空间（不注入裸名）', () => expectBothAgree(
    'import "./lib.seed" as m\nprint(m.greet("x"))',
    'hi x', 'namespace alias'));

test('import ... as 之后裸名**没有被注入**（两引擎一致）', () => {
    const src = 'import "./lib.seed" as m\nprint(greet("x"))';
    const vm = runOnVm(src);
    const it = runOnInterpreter(src);
    // 解释器：抛 "Undefined variable"；VM：对未定义全局是**宽松**的（输出 null），
    // 这是 VM 的已知特性（known:undefined-leniency），所以不比对文案 ——
    // 只断言"裸名确实没被注入"，即两边都拿不到 greet。
    if (!it.error || !/Undefined variable/.test(it.error)) {
        return `解释器应报 Undefined variable，实际 ${JSON.stringify(it.error || it.output)}`;
    }
    if (vm.error) return `VM 不应报错（对未定义全局宽松），实际 ${vm.error}`;
    if (vm.output === 'hi x') return `VM 不应注入裸名，却拿到了 ${JSON.stringify(vm.output)}`;
    return true;
});

// ---------------------------------------------------------------- 命名内置模块

test('命名内置模块 import parallel as p 在 VM 可用，且不注入裸名', () => {
    const vm = runOnVm('import parallel as p\nprint(map([1, 2] 3))');
    if (vm.error) return `VM 报错 ${vm.error}`;
    if (vm.output !== '[1, 2]') return `期望 [1, 2]（map 仍是内置），实际 ${JSON.stringify(vm.output)}`;
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));

try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) {}

if (failed > 0) process.exit(1);
