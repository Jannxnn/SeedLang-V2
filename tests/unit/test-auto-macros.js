// 内置自动宏常量：__LINE__ / __FILE__ / __COUNTER__（规范 §7.7）
//
// 词法阶段替换为字面量，解释器 / VM / CLC 共用同一份实现。

const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));
const cli = require(path.join(ROOT, 'dist', 'cli.js'));

console.log('='.repeat(60));
console.log('  Built-in Automatic Constants Tests');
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

function interpOutput(code, filename) {
    const interp = new Interpreter({ mirrorPrintToConsole: false });
    interp.interpret(parse(code, filename));
    return interp.getOutput();
}

ok('__LINE__ is the occurrence line', () => {
    const out = interpOutput('a = __LINE__\nprint(a)\nprint(__LINE__)');
    if (JSON.stringify(out) !== JSON.stringify(['1', '3'])) throw new Error(JSON.stringify(out));
});

ok('__FILE__ uses the supplied path', () => {
    const out = interpOutput('print(__FILE__)', 'tests/sample.seed');
    if (JSON.stringify(out) !== JSON.stringify(['tests/sample.seed'])) throw new Error(JSON.stringify(out));
});

ok('__FILE__ falls back to <anonymous>', () => {
    const out = interpOutput('print(__FILE__)');
    if (JSON.stringify(out) !== JSON.stringify(['<anonymous>'])) throw new Error(JSON.stringify(out));
});

ok('__COUNTER__ increments per occurrence', () => {
    const out = interpOutput('print(__COUNTER__)\nprint(__COUNTER__)\nprint(__COUNTER__)');
    if (JSON.stringify(out) !== JSON.stringify(['0', '1', '2'])) throw new Error(JSON.stringify(out));
});

ok('VM agrees with the interpreter', () => {
    const code = 'print(__LINE__)\nprint(__COUNTER__)\nprint(__COUNTER__)';
    const vm = new SeedLangVM();
    const result = vm.run(code);
    if (!result || result.success === false) throw new Error(result && result.error);
    if (JSON.stringify(result.output || []) !== JSON.stringify(['1', '0', '1'])) {
        throw new Error(JSON.stringify(result.output));
    }
});

ok('CLC substitutes the constants into generated C', () => {
    const c = cli.compileToC('print(__LINE__)\nprint(__FILE__)\nprint(__COUNTER__)', {
        sourcePath: 'tests/sample.seed'
    });
    if (c.includes('__LINE__') || c.includes('__COUNTER__')) {
        throw new Error('macro name leaked into generated C');
    }
    if (!c.includes('tests/sample.seed')) {
        throw new Error('__FILE__ value missing from generated C');
    }
});

console.log('='.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

process.exit(failed === 0 ? 0 : 1);
