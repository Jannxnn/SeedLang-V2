// 运行时能力注册（capability）回归测试
//
// 守住的核心语义：
//   1. 业务代码只用 `cap(name, ...args)`，实现由宿主 handler 栈决定
//   2. 栈顶优先；返回 CAP_UNHANDLED 时继续往下找
//   3. 没有 handler 时**报错**，而不是静默返回 null（静默失败是这类机制最危险的模式）
//   4. 参数/返回值在 SeedValue 与 JS 值之间正确转换

const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
const { CAP_UNHANDLED, CAPABILITIES, CapabilityRegistry } = require(path.join(ROOT, 'dist', 'core', 'capabilities.js'));
const { AgentRuntime } = require(path.join(ROOT, 'dist', 'runtime', 'agent.js'));
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  Runtime Capability Tests');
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

function run(source) {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.interpret(parse(source));
    return interpreter.getOutput();
}

test('没有 handler 时 cap 报错而不是静默返回', () => {
    let message = '';
    try {
        run('cap("missing.capability")');
    } catch (error) {
        message = error.message;
    }
    assert(/没有能力处理器响应/.test(message), `期望能力缺失错误，实际: ${message}`);
});

test('handler 的返回值进入程序', () => {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.capabilityRegistry.push((name, args) =>
        name === 'config.read' && args[0] === 'db.host' ? 'localhost' : CAP_UNHANDLED
    );
    interpreter.interpret(parse('print(cap("config.read", "db.host"))'));
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['localhost']), '能力返回值未生效');
});

test('handler 收到 JS 化的参数', () => {
    const seen = [];
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.capabilityRegistry.push((name, args) => {
        seen.push([name, args]);
        return null;
    });
    interpreter.interpret(parse('cap("probe", 1, "s", [1 2], { a: 1 })'));
    assert(seen.length === 1, 'handler 未被调用');
    assert(seen[0][0] === 'probe', `能力名错误: ${seen[0][0]}`);
    assert(
        JSON.stringify(seen[0][1]) === JSON.stringify([1, 's', [1, 2], { a: 1 }]),
        `参数转换错误: ${JSON.stringify(seen[0][1])}`
    );
});

test('栈顶 handler 优先，卸载后回落到下一层', () => {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.capabilityRegistry.push(() => 'bottom');
    const disposeTop = interpreter.capabilityRegistry.push(() => 'top');

    interpreter.interpret(parse('print(cap("x"))'));
    assert(interpreter.getOutput().pop() === 'top', '栈顶 handler 未生效');

    disposeTop();
    interpreter.interpret(parse('print(cap("x"))'));
    assert(interpreter.getOutput().pop() === 'bottom', '卸载后未回落到下层');
});

test('with 作用域结束自动卸载 handler', () => {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    const value = interpreter.capabilityRegistry.with(() => 'scoped', () =>
        interpreter.capabilityRegistry.perform('x', [])
    );
    assert(value === 'scoped', 'with 作用域内未生效');
    assert(interpreter.capabilityRegistry.handlerCount === 0, 'with 退出后 handler 未卸载');
});

test('CAP_UNHANDLED 继续向下传递', () => {
    const registry = new Interpreter({ mirrorPrintToConsole: false }).capabilityRegistry;
    registry.push((name, args) => (name === 'x' ? 'bottom' : CAP_UNHANDLED));
    registry.push(() => CAP_UNHANDLED);
    assert(registry.perform('x', []) === 'bottom', '未继续向下寻找 handler');
});

test('AgentRuntime.setCapability 注册单个能力', () => {
    const agent = new AgentRuntime({ mirrorPrintToConsole: false });
    agent.setCapability('tool.echo', value => `echo:${value}`);
    assert(agent.capabilityRegistry.perform('tool.echo', ['hi']) === 'echo:hi', '能力未注册');
    assert(agent.capabilityRegistry.perform('tool.other', []) === CAP_UNHANDLED, '其他能力不应被响应');
});

test('返回值按 SeedValue 规则转换（对象/数组）', () => {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.capabilityRegistry.push(() => ({ ok: true, items: [1, 2] }));
    interpreter.interpret(parse('result = cap("probe")\nprint(result.ok)\nprint(len(result.items))'));
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['true', '2']), '返回值转换错误');
});

test('AgentRuntime.readFile 经过 fs.read 能力', () => {
    const agent = new AgentRuntime({ mirrorPrintToConsole: false });
    agent.setCapability(CAPABILITIES.fsRead, filePath => `mock:${filePath}`);
    agent.runAgent('print(readFile("x.txt"))');
    assert(agent.getOutput().pop() === 'mock:x.txt', 'readFile 未走能力栈');
});

test('AgentRuntime.executeCommand 经过 process.exec 能力', () => {
    const agent = new AgentRuntime({ mirrorPrintToConsole: false });
    agent.setCapability(CAPABILITIES.processExec, command => ({ stdout: `exec:${command}`, code: 0 }));
    agent.runAgent('result = executeCommand("ls")\nprint(result.stdout)');
    assert(agent.getOutput().pop() === 'exec:ls', 'executeCommand 未走能力栈');
});

test('agent.useTool 也走能力栈', () => {
    const agent = new AgentRuntime({ mirrorPrintToConsole: false });
    agent.setCapability(CAPABILITIES.tool('lookup'), params => ({ id: params.id }));
    agent.runAgent('result = agent.useTool("lookup", { id: 7 })\nprint(result.data.id)');
    assert(agent.getOutput().pop() === '7', 'agent.useTool 未走能力栈');
});

test('异步能力处理器被明确拒绝', () => {
    const agent = new AgentRuntime({ mirrorPrintToConsole: false });
    agent.setCapability(CAPABILITIES.fsRead, async () => 'late');
    let message = '';
    try {
        agent.runAgent('readFile("x")');
    } catch (error) {
        message = error.message;
    }
    assert(/同步返回/.test(message), `期望同步约束错误，实际: ${message}`);
});

test('VM 通过注入的注册表支持 cap', () => {
    const registry = new CapabilityRegistry();
    registry.push((name, args) => (name === 'probe.vm' ? `vm:${args[0]}` : CAP_UNHANDLED));
    const vm = new SeedLangVM({ executionGuard: false, capabilityRegistry: registry });
    const result = vm.run('print(cap("probe.vm", "x"))');
    assert(result && result.success, `VM 执行失败: ${result && result.error}`);
    assert(result.output.join('') === 'vm:x', `输出异常: ${JSON.stringify(result.output)}`);
});

test('VM 未注入注册表时 cap 报错', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const result = vm.run('cap("probe.vm")');
    assert(result && result.success === false, '期望 VM 报错');
    assert(/未配置能力注册表/.test(String(result.error)), `错误信息异常: ${result.error}`);
});

test('CLC 对 cap 给出明确编译错误', () => {
    const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
    let message = '';
    try {
        compileToC('print(cap("probe"))', {});
    } catch (error) {
        message = error.message;
    }
    assert(/CLC 不支持运行时能力调用/.test(message), `期望 CLC 能力诊断，实际: ${message}`);
});

test('CLC 对 Agent 内置给出明确编译错误', () => {
    const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
    let message = '';
    try {
        compileToC('useTool("search")', {});
    } catch (error) {
        message = error.message;
    }
    assert(/CLC 不支持 Agent 运行时内置调用/.test(message), `期望 Agent 内置诊断，实际: ${message}`);
    assert(/useTool/.test(message), `诊断里应包含具体名字，实际: ${message}`);
});

test('用户自定义同名函数不被 CLC 误拒', () => {
    const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
    const c = compileToC('fn task() { return 1 }\nprint(task())', {});
    assert(typeof c === 'string' && c.length > 0, '应正常生成 C');
});

console.log('');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
