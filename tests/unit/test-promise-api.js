// Promise API + async/await 语义（规范 §7.5）
// 覆盖 Promise.resolve/reject/all/race、then/catch 链、小写兼容别名、await 同步值透传。
// 同一份程序在解释器与 VM 上逐行比对。

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
const { drainInterpretStatementResults } = require(path.join(ROOT, 'dist', 'cli', 'cli_async_drain.js'));
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  Promise API / Async Semantics Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

async function runInterp(body) {
    const interp = new Interpreter({ mirrorPrintToConsole: false });
    const results = interp.interpret(parse(`${body}\nmain()`));
    await drainInterpretStatementResults(results);
    return interp.getOutput();
}

async function runVm(body) {
    const vm = new SeedLangVM();
    const result = await vm.runAsync(`${body}\nawait main()`);
    if (!result || result.success === false) {
        throw new Error(`VM failed: ${result && result.error}`);
    }
    return result.output || [];
}

async function test(name, body, expected) {
    try {
        const interpOut = await runInterp(body);
        const vmOut = await runVm(body);
        const a = JSON.stringify(interpOut);
        const b = JSON.stringify(vmOut);
        const c = JSON.stringify(expected);
        if (a !== c) throw new Error(`interp got ${a}, expected ${c}`);
        if (b !== c) throw new Error(`vm got ${b}, expected ${c}`);
        console.log(`[OK] ${name}`);
        passed++;
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e && e.message}`);
        failed++;
    }
}

(async () => {
    await test('Promise.resolve + await', `
async fn main() {
  v = await Promise.resolve(7)
  print(v)
}
`, ['7']);

    await test('then returns a new promise', `
async fn main() {
  p = Promise.resolve(3).then(fn(x) { return x * 2 })
  print(await p)
}
`, ['6']);

    await test('then chain flattens', `
async fn main() {
  v = await Promise.resolve(5).then(fn(x) { return x + 1 }).then(fn(x) { return x * 2 })
  print(v)
}
`, ['12']);

    await test('catch receives the rejection value', `
async fn main() {
  msg = await Promise.reject("boom").catch(fn(e) { return "caught:" + e })
  print(msg)
}
`, ['caught:boom']);

    await test('Promise.all resolves to an array', `
async fn main() {
  arr = await Promise.all([Promise.resolve(1) Promise.resolve(2)])
  print(arr)
}
`, ['[1, 2]']);

    await test('Promise.race takes the first settled', `
async fn main() {
  v = await Promise.race([Promise.resolve("first") Promise.resolve("second")])
  print(v)
}
`, ['first']);

    await test('lowercase resolve alias', `
async fn main() {
  v = await resolve(9)
  print(v)
}
`, ['9']);

    await test('await on a sync value passes through', `
async fn main() {
  v = await 5
  print(v)
}
`, ['5']);

    console.log('='.repeat(60));
    console.log(`Passed: ${passed}`);
    console.log(`Failed: ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
})();
