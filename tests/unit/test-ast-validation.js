// AST 上下文校验：解释器 / VM / CLC 三端共享的诊断
//
// 覆盖：
//   - 顶层 return / break / continue → 带行号错误
//   - 循环里的 break / continue 合法
//   - 函数里的 return、具名函数里的 yield 合法
//   - 匿名函数 / 类方法里的 yield → 错误

const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));
const cli = require(path.join(ROOT, 'dist', 'cli.js'));

console.log('='.repeat(60));
console.log('  AST Validation Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function ok(name, fn) {
    try {
        fn();
        console.log(`[OK] ${name}`);
        passed++;
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e && e.message}`);
        failed++;
    }
}

function runInterp(code) {
    const interp = new Interpreter();
    interp.interpret(parse(code));
    return interp.getOutput();
}

function expectInterpError(code, needle) {
    try {
        runInterp(code);
    } catch (e) {
        const msg = String((e && e.message) || '');
        if (!msg.includes(needle)) throw new Error(`expected "${needle}", got: ${msg}`);
        return msg;
    }
    throw new Error('expected an error, but the interpreter accepted the program');
}

function expectVmError(code, needle) {
    const result = new SeedLangVM().run(code);
    if (!result || result.success !== false) {
        throw new Error('expected VM failure, got success');
    }
    const msg = String(result.error || '');
    if (!msg.includes(needle)) throw new Error(`expected "${needle}", got: ${msg}`);
}

ok('interpreter: top-level return', () => {
    expectInterpError('return 1', 'return outside a function');
});

ok('interpreter: top-level break', () => {
    expectInterpError('break', 'break outside a loop or switch');
});

ok('interpreter: top-level continue', () => {
    expectInterpError('continue', 'continue outside a loop');
});

ok('interpreter: break/continue inside loop is fine', () => {
    runInterp(`
i = 0
while i < 5 {
  i = i + 1
  if i == 2 { continue }
  if i == 4 { break }
}
print(i)
`);
});

ok('interpreter: return inside named fn is fine', () => {
    const out = runInterp('fn f() { return 7 }\nprint(f())');
    if (out[0] !== '7') throw new Error(`got ${JSON.stringify(out)}`);
});

ok('interpreter: yield inside named fn is fine', () => {
    runInterp('fn g() { yield 1 }\nc = g()\nprint(coroutine.resume(c))');
});

ok('interpreter: yield inside anonymous fn is rejected', () => {
    expectInterpError('f = fn() { yield 1 }', 'yield is only allowed inside a named function body');
});

ok('interpreter: yield inside class method is rejected', () => {
    expectInterpError('class C {\n  m() { yield 1 }\n}', 'yield is only allowed inside a named function body');
});

ok('vm: top-level break', () => {
    expectVmError('break', 'break outside a loop or switch');
});

ok('vm: top-level return', () => {
    expectVmError('return 1', 'return outside a function');
});

ok('vm: valid loop still runs', () => {
    const result = new SeedLangVM().run('i = 0\nwhile i < 3 { i = i + 1 }\nprint(i)');
    if (!result || result.success === false) throw new Error(`VM failed: ${result && result.error}`);
    const out = JSON.stringify(result.output || []);
    if (out !== JSON.stringify(['3'])) throw new Error(`output: ${out}`);
});

ok('clc: top-level break is rejected at compile time', () => {
    try {
        cli.compileToC('break');
    } catch (e) {
        const msg = String((e && e.message) || '');
        if (!msg.includes('break outside a loop or switch')) {
            throw new Error(`unexpected message: ${msg}`);
        }
        return;
    }
    throw new Error('expected ClcCompileError for top-level break');
});

console.log('='.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

process.exit(failed === 0 ? 0 : 1);
