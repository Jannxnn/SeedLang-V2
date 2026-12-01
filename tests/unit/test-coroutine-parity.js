// 解释器 vs VM：协程语义一致性（规范 §7.6）
//
// 守住的核心语义：
//   1. 普通 fn 里出现 yield ⇒ 自动协程工厂（与 VM Fiber 一致）
//   2. 显式 coro 与自动检测行为相同
//   3. 身体执行完 / return 后，resume 返回 return 值；已完成再 resume 返回 null
//   4. status / done / running 三端可用

const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  Coroutine Interpreter/VM Parity Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, code) {
    try {
        const interp = new Interpreter();
        interp.interpret(parse(code));
        const interpOut = interp.getOutput();

        const vm = new SeedLangVM();
        const vmResult = vm.run(code);
        if (!vmResult || vmResult.success === false) {
            throw new Error(`VM failed: ${vmResult && vmResult.error}`);
        }
        const vmOut = vmResult.output || [];

        const a = JSON.stringify(interpOut);
        const b = JSON.stringify(vmOut);
        if (a !== b) {
            throw new Error(`output mismatch\n  interp = ${a}\n  vm     = ${b}`);
        }
        console.log(`[OK] ${name}: ${a}`);
        passed++;
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e && e.message}`);
        failed++;
    }
}

test('plain fn auto-coroutine', `
fn gen() {
  yield 0
  yield 1
  return "done"
}
c = gen()
print(coroutine.status(c))
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.done(c))
`);

test('explicit coro behaves the same', `
coro gen() {
  yield "a"
  yield "b"
}
c = gen()
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.done(c))
`);

test('resume after completion returns null', `
fn gen() {
  yield 1
}
c = gen()
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.done(c))
print(coroutine.resume(c))
`);

test('status and running surface', `
fn gen() {
  yield 1
}
c = gen()
print(coroutine.status(c))
print(coroutine.running(c))
print(coroutine.resume(c))
print(coroutine.status(c))
print(coroutine.done(c))
`);

/**
 * 循环 / try-finally 内的 yield：解释器现在也能真正挂起并恢复循环状态，
 * 与 VM / CLC 一致。
 */
test('yield inside loop suspends correctly', `
fn gen(limit) {
  i = 0
  while i < limit {
    yield i
    i = i + 1
  }
  return "done"
}
c = gen(2)
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.done(c))
`);

test('yield inside try/finally', `
fn gen() {
  i = 0
  while i < 2 {
    try {
      yield i
    } finally {
      i = i + 1
    }
  }
}
c = gen()
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.done(c))
`);

test('break and continue inside coroutine loop', `
fn gen() {
  i = 0
  while true {
    i = i + 1
    if i == 2 { continue }
    if i == 4 { break }
    yield i
  }
  return "end"
}
c = gen()
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.done(c))
`);

console.log('='.repeat(60));
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

process.exit(failed === 0 ? 0 : 1);
