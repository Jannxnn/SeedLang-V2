// 解释器 async/await 绑定回归测试（语句粒度挂起驱动器）
//
// 守住的核心语义（2026-11-18 修复后）：
//   1. async fn 内 `r = await <promise 内置>` 绑定的是解析后的真 SeedValue
//      （此前绑裸 Promise，成员访问全 null）——与 VM 的 test-async-deep 对齐
//   2. async fn 调用即内联执行（无 setTimeout(0) 延迟）：无 await 的身体
//      同步跑完，known:async-deferral（身体可能永不执行）不再存在
//   3. 顶层裸 await 明确报错并给出写法指引（此前静默绑垃圾值）
//   4. await 支持任意表达式位置：赋值右侧 / 声明值 / return 值 / 条件 /
//      for-in / 裸 await / 调用实参 / 二元运算 / 字面量 / 成员接收者，
//      Switch/Match 体内也真正挂起（深层解析为 Precomputed 节点）
//
// 全部离线：HTTP 用本地 mock 服务器。

const path = require('path');
const http = require('http');
const os = require('os');
const fs = require('fs');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
const { CAP_UNHANDLED } = require(path.join(ROOT, 'dist', 'core', 'capabilities.js'));

console.log('='.repeat(60));
console.log('  Interpreter async/await Binding Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;
const asyncTests = [];

function test(name, fn) {
    if (fn.constructor.name === 'AsyncFunction') {
        asyncTests.push({ name, fn });
        return;
    }
    try {
        fn();
        console.log(`[PASS] ${name}`);
        passed++;
    } catch (error) {
        console.log(`[FAIL] ${name}: ${error.message}`);
        failed++;
    }
}

async function runAsyncTests() {
    for (const { name, fn } of asyncTests) {
        try {
            await fn();
            console.log(`[PASS] ${name}`);
            passed++;
        } catch (error) {
            console.log(`[FAIL] ${name}: ${error.message}`);
            failed++;
        }
    }
}

function assert(condition, message) {
    if (!condition) throw new Error(message || 'assertion failed');
}

const svString = value => ({ type: 'string', value });

/** 跑 seed：mock llm.chat handler 可选；返回 { interpreter, results }。 */
function runSeed(source, { mockLlm = false } = {}) {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    if (mockLlm) {
        interpreter.capabilityRegistry.push((name, args) => {
            if (name !== 'llm.chat') return CAP_UNHANDLED;
            const payload = args[1] || {};
            const last = payload.messages[payload.messages.length - 1];
            return {
                choices: [{
                    message: { role: 'assistant', content: `mock:${last ? last.content : ''}` },
                    finish_reason: 'stop'
                }]
            };
        });
    }
    const results = interpreter.interpret(parse(source));
    return { interpreter, results };
}

/** async fn main() 应该是最后一条语句：拿走它的 promise 结果。 */
function mainPromise(results) {
    const last = results[results.length - 1];
    assert(last && last.type === 'promise' && last.value instanceof Promise,
        `最后一条语句应是 promise SeedValue，实际: ${last && last.type}`);
    return last.value;
}

// 本地 mock HTTP 服务器：/json 回 OpenAI 形状，/hello 回纯文本
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        if (req.url === '/hello') {
            res.setHeader('Content-Type', 'text/plain');
            res.end('hello-from-mock');
            return;
        }
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (e) { parsed = {}; }
        const first = (parsed.messages && parsed.messages[0] && parsed.messages[0].content) || '';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: `echo:${first}` } }]
        }));
    });
});
let serverPort = 0;
server.listen(0, '127.0.0.1', () => { serverPort = server.address().port; });

test('async fn 内 await llmChat 绑定真值（mock 优先）', async () => {
    const { interpreter, results } = runSeed(`
async fn main() {
  r = await llmChat("http://mock.example/v1" {model: "m" messages: [{role: "user" content: "hi"}]})
  print(r.json.choices[0].message.content)
}
main()
`, { mockLlm: true });
    await mainPromise(results);
    assert(interpreter.getOutput().includes('mock:hi'),
        `绑定失败，输出: ${JSON.stringify(interpreter.getOutput())}`);
});

test('while 循环逐轮 await（test-async-deep 的解释器对位用例）', async () => {
    const { interpreter, results } = runSeed(`
async fn double(n) { return n * 2 }
async fn main() {
  i = 0
  out = []
  while i < 3 {
    r = await double(i)
    push(out r)
    i = i + 1
  }
  print(join(out ","))
}
main()
`);
    await mainPromise(results);
    assert(interpreter.getOutput().pop() === '0,2,4',
        `循环 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('return await f() 透传真值', async () => {
    const { results } = runSeed(`
async fn inner() { return 21 }
async fn main() { return await inner() }
main()
`);
    const value = await mainPromise(results);
    assert(value.type === 'number' && value.value === 21,
        `return await 透传异常: ${JSON.stringify(value)}`);
});

test('条件里的 await（if / while）', async () => {
    const { interpreter, results } = runSeed(`
async fn flag() { return true }
async fn done() { return false }
async fn main() {
  if await flag() { print("yes") }
  while await done() { print("never") }
  print("loop-skipped")
}
main()
`);
    await mainPromise(results);
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['yes', 'loop-skipped']),
        `条件 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('无 await 的 async fn 内联执行（去 setTimeout 延迟）', () => {
    const { interpreter, results } = runSeed(`
async fn quick() { print("inline-run") }
quick()
`);
    // 关键断言：interpret() 同步返回时输出已经在——身体不再被 setTimeout 推迟
    assert(interpreter.getOutput().includes('inline-run'),
        `内联执行失败（输出仍被延迟）: ${JSON.stringify(interpreter.getOutput())}`);
    const last = results[results.length - 1];
    assert(last.type === 'promise', 'async fn 调用仍应返回 promise SeedValue');
});

test('await resolve(42) 得数字而非 {type,value} 双包壳', async () => {
    const { interpreter, results } = runSeed(`
async fn main() {
  n = await resolve(42)
  print(type(n))
  print(n)
  o = await resolve({a: 7})
  print(o.a)
}
main()
`);
    await mainPromise(results);
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['number', '42', '7']),
        `_then 归一化异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('try/catch 捕获 await reject（Try 异步镜像）', async () => {
    const { interpreter, results } = runSeed(`
async fn main() {
  try {
    x = await reject("boom")
    print("unreachable")
  } catch (e) {
    print("caught:" + e)
  }
}
main()
`);
    await mainPromise(results);
    assert(interpreter.getOutput().pop() === 'caught:boom',
        `reject 捕获异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('async fn 内调用同步 fn 组合', async () => {
    const { interpreter, results } = runSeed(`
fn half(n) { return n / 2 }
async fn double(n) { return n * 2 }
async fn main() {
  v = await double(4)
  print(half(v))
}
main()
`);
    await mainPromise(results);
    assert(interpreter.getOutput().pop() === '4',
        `同步/异步组合异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('顶层裸 await 明确报错（不再静默绑垃圾值）', () => {
    let message = '';
    try {
        runSeed('x = await resolve(5)');
    } catch (error) {
        message = error.message;
    }
    assert(/async fn/.test(message), `期望顶层 await 指引错误，实际: ${message}`);
});

test('同步 fn 体内 await 明确报错（不再泄漏裸 Promise）', async () => {
    const { results } = runSeed(`
fn helper() { return await resolve(5) }
async fn main() {
  return helper()
}
main()
`);
    let message = '';
    try {
        await results[results.length - 1].value;
    } catch (error) {
        message = error.message || String(error);
    }
    assert(/非 async/.test(message), `期望同步 fn 内 await 的诊断，实际: ${message}`);
});

test('await httpGet 走内置 HTTP（本地 mock 服务器）', async () => {
    assert(serverPort > 0, '本地 mock 服务器未就绪');
    const { interpreter, results } = runSeed(`
async fn main() {
  r = await httpGet("http://127.0.0.1:${serverPort}/hello")
  print(r.status)
  print(r.body)
}
main()
`);
    await mainPromise(results);
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['200', 'hello-from-mock']),
        `httpGet 绑定异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('async fn 同步抛错经 promise reject 传播（不砸穿调用方）', async () => {
    const { interpreter, results } = runSeed(`
async fn bad() { throw "boom-sync" }
bad()
print("caller-survived")
`);
    // bad() 是第 2 条语句；最后一条 print 证明同步调用方没被砸穿
    const callResult = results[1];
    assert(callResult && callResult.type === 'promise', 'async fn 调用应返回 promise');
    assert(interpreter.getOutput().includes('caller-survived'),
        '同步调用方应继续执行');
    let message = '';
    try {
        await callResult.value;
    } catch (error) {
        message = error.message || String(error);
    }
    assert(/boom-sync/.test(message), `期望拒绝携带 boom-sync，实际: ${message}`);
});

test('CLI 端到端：async fn main + await llmChat（真实 HTTP 路径）', async () => {
    assert(serverPort > 0, '本地 mock 服务器未就绪');
    const { exec } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-async-'));
    const seedPath = path.join(dir, 'main.seed');
    fs.writeFileSync(seedPath, `
async fn main() {
  r = await llmChat("http://127.0.0.1:${serverPort}/v1/chat/completions" {messages: [{role: "user" content: "hi"}]})
  print("reply:" + r.json.choices[0].message.content)
}
main()
`);
    try {
        // 必须异步 exec：子进程要请求本进程内的 mock 服务器，
        // spawnSync 会冻结事件循环造成「子等响应、父等子」的死锁。
        const stdout = await new Promise((resolve, reject) => {
            exec(`node "${path.join(ROOT, 'dist', 'cli.js')}" "${seedPath}"`,
                { encoding: 'utf-8', timeout: 60000, windowsHide: true },
                (error, stdout) => error ? reject(new Error(`${error.message}\nstdout: ${stdout}`)) : resolve(stdout));
        });
        assert(/reply:echo:hi/.test(stdout), `CLI 端到端输出异常: ${stdout}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('调用实参里的 await（含嵌套调用）', async () => {
    const { interpreter, results } = runSeed(`
async fn double(n) { return n * 2 }
fn add(a b) { return a + b }
async fn main() {
  print(await double(3))
  print(add(1 await double(2)))
}
main()
`);
    await mainPromise(results);
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['6', '5']),
        `调用实参 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('二元运算 / 一元运算里的 await', async () => {
    const { interpreter, results } = runSeed(`
async fn double(n) { return n * 2 }
async fn main() {
  print("v:" + await double(4))
  print(-(await double(3)))
}
main()
`);
    await mainPromise(results);
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['v:8', '-6']),
        `运算符内 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('数组 / 对象字面量元素里的 await', async () => {
    const { interpreter, results } = runSeed(`
async fn double(n) { return n * 2 }
async fn main() {
  arr = [await double(1) await double(2)]
  o = {x: await double(3)}
  print(arr[0] arr[1] o.x)
}
main()
`);
    await mainPromise(results);
    assert(interpreter.getOutput().pop() === '2 4 6',
        `字面量内 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('成员访问接收者是 await 结果', async () => {
    const { interpreter, results } = runSeed(`
async fn make() { return {name: "deep"} }
async fn main() {
  print((await make()).name)
}
main()
`);
    await mainPromise(results);
    assert(interpreter.getOutput().pop() === 'deep',
        `成员接收者 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('逻辑短路：左值已决定时不求值右侧 await', async () => {
    const { interpreter, results } = runSeed(`
fn noisy() { print("should-not-run") return true }
async fn main() {
  if false and await noisy() { print("then") }
  print(true or await noisy())
  print("done")
}
main()
`);
    await mainPromise(results);
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['true', 'done']),
        `短路语义破坏: ${JSON.stringify(interpreter.getOutput())}`);
});

test('switch 体内 await 真正挂起', async () => {
    const { interpreter, results } = runSeed(`
async fn double(n) { return n * 2 }
async fn main() {
  x = 2
  switch (x) {
    case 1:
      print("one")
      break
    case 2:
      r = await double(5)
      print(r)
      break
    default:
      print("other")
  }
}
main()
`);
    await mainPromise(results);
    assert(interpreter.getOutput().pop() === '10',
        `switch 体内 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('match 分支体 await 真正挂起', async () => {
    const { interpreter, results } = runSeed(`
async fn double(n) { return n * 2 }
async fn main() {
  r = match 2 {
    1 => 10
    2 => await double(21)
    _ => 0
  }
  print(r)
}
main()
`);
    await mainPromise(results);
    assert(interpreter.getOutput().pop() === '42',
        `match 分支内 await 异常: ${JSON.stringify(interpreter.getOutput())}`);
});

(async () => {
    const waitReady = async () => {
        for (let i = 0; i < 50 && !serverPort; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    };
    await waitReady();
    await runAsyncTests();
    server.close();
    console.log('');
    console.log(`Passed: ${passed}`);
    console.log(`Failed: ${failed}`);
    process.exit(failed > 0 ? 1 : 0);
})();
