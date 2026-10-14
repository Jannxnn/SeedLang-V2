// sleep 阻塞语义回归测试
//
// 背景：`sleep(ms)` 曾在**两条路径上都不阻塞**：
//   - 解释器侧写成 `async` + `setTimeout`，但 AST 执行路径不会 await 它，
//     `sleep(400)` 实测只耗约 7ms 就继续执行；
//   - VM 侧返回 `new Promise(setTimeout)` 且同样不被 await，实测约 27ms。
//   两处都是**静默失效**：调用不报错，但完全没有等待。
//
// 现已改为同步阻塞（优先 Atomics.wait，不可用时忙等），本测试守住该语义。
//
// 注意阈值取 150ms 而非常接近 200ms：Windows 计时器粒度约 15ms，
// 且 CI 可能更慢，因此只断言"确实等了"（≥150ms）而不做精确下限断言，
// 避免把平台差异误判为缺陷。

const path = require('path');
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  sleep() Blocking Semantics Tests');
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

const SLEEP_MS = 200;
const MIN_EXPECTED = 150;

function timeInterp(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    const t0 = Date.now();
    let err = '';
    try { Interp.run(src); } catch (e) { err = e.message; }
    finally { console.log = ol; console.error = oe; }
    return { ms: Date.now() - t0, out: out.join('|'), err };
}

function timeVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const t0 = Date.now();
    let err = '', out = '';
    try {
        const r = vm.run(src);
        out = ((r && r.output) || []).join('|');
        if (r && !r.success) err = String(r.error).split('\n')[0];
    } catch (e) { err = e.message; }
    return { ms: Date.now() - t0, out, err };
}

test('interpreter: sleep() actually blocks', () => {
    const r = timeInterp(`sleep(${SLEEP_MS})\nprint("done")`);
    if (r.err) return `raised ${r.err}`;
    if (r.ms < MIN_EXPECTED) return `expected >= ${MIN_EXPECTED}ms, took ${r.ms}ms (sleep did not block)`;
    if (r.out !== 'done') return `unexpected output ${JSON.stringify(r.out)}`;
    return true;
});

test('VM: sleep() actually blocks', () => {
    const r = timeVm(`sleep(${SLEEP_MS})\nprint("done")`);
    if (r.err) return `raised ${r.err}`;
    if (r.ms < MIN_EXPECTED) return `expected >= ${MIN_EXPECTED}ms, took ${r.ms}ms (sleep did not block)`;
    if (r.out !== 'done') return `unexpected output ${JSON.stringify(r.out)}`;
    return true;
});

test('VM: sleep() blocks inside an async fn body too', () => {
    // VM 侧 async fn 体是内联执行的，所以这里的阻塞应当立即生效
    const r = timeVm(`async fn w() {\n sleep(${SLEEP_MS})\n print("inside")\n}\nw()\nprint("after")`);
    if (r.err) return `raised ${r.err}`;
    if (r.ms < MIN_EXPECTED) return `expected >= ${MIN_EXPECTED}ms, took ${r.ms}ms`;
    if (!r.out.includes('inside')) return `async body did not run: ${JSON.stringify(r.out)}`;
    return true;
});

test('both paths: sleep(0) and negative do not hang', () => {
    for (const [label, src] of [['sleep(0)', 'sleep(0)\nprint("ok")'], ['sleep(-5)', 'sleep(0 - 5)\nprint("ok")']]) {
        const a = timeInterp(src);
        const b = timeVm(src);
        if (a.err || b.err) return `${label}: interp=${a.err || 'ok'} vm=${b.err || 'ok'}`;
        if (a.ms > 2000 || b.ms > 2000) return `${label} took too long (interp ${a.ms}ms, vm ${b.ms}ms)`;
    }
    return true;
});

test('interpreter: await sleep() blocks', () => {
    const r = timeInterp(`await sleep(${SLEEP_MS})\nprint("done")`);
    if (r.err) return `raised ${r.err}`;
    if (r.ms < MIN_EXPECTED) return `expected >= ${MIN_EXPECTED}ms, took ${r.ms}ms`;
    return true;
});

// 守卫自检：确认上面的断言真的能失败（把阈值设成不可能达到的值时必须报错）
test('guard self-check: the blocking assertion can fail', () => {
    const r = timeInterp('print("no sleep here")');
    // 这段没有 sleep，若把它按 SLEEP_MS 的阈值判定，就应当判定为失败
    if (r.ms >= MIN_EXPECTED) return 'self-check setup failed: non-sleeping program took too long to be a useful control';
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
