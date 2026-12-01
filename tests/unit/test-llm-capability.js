// LLM 调用能力（llm.chat + llmChat 内置）回归测试
//
// 守住的核心语义：
//   1. `llmChat(url, payload)` 返回 Promise SeedValue；能力栈有 handler 时
//      mock 优先（同步值或 Promise 都允许），未处理时回落到内置 HTTP POST
//   2. 同步前门 `cap("llm.chat", ...)` 与 llmChat 共用同一能力名，维持
//      "handler 必须同步返回" 的既有语义
//   3. 默认 HTTP 路径对 OpenAI 兼容形状（含本地 Ollama）成立：POST JSON，
//      返回 { status ok body json }
//   4. CLC 侧 llmChat 进 Agent 内置诊断名单
//
// 全部离线：真 HTTP 路径用本地临时 http 服务器验证，不连任何外部 API。

const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
const { CAP_UNHANDLED, CAPABILITIES } = require(path.join(ROOT, 'dist', 'core', 'capabilities.js'));
const { CapabilityRegistry } = require(path.join(ROOT, 'dist', 'core', 'capabilities.js'));
const { runChatLoop } = require(path.join(ROOT, 'dist', 'core', 'agent_chat.js'));
const { AgentRuntime } = require(path.join(ROOT, 'dist', 'runtime', 'agent.js'));
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  LLM Capability Tests');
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
const svObject = entries => ({ type: 'object', value: null, properties: new Map(entries) });

/** 直接从 globals 取 llmChat 内置的 JS 函数（绕开顶层 await 语法依赖）。 */
function llmChatFn() {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    return { interpreter, fn: interpreter.globals.get('llmChat').value };
}

// 本地 mock LLM 服务器（OpenAI 兼容形状）：/echo 回显 messages，/text 返回纯文本
const captured = { auth: null };
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        captured.auth = req.headers.authorization || null;
        if (req.url === '/sse') {
            res.setHeader('Content-Type', 'text/event-stream');
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'he' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'llo' } }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }
        if (req.url === '/text') {
            res.setHeader('Content-Type', 'text/plain');
            res.end('plain-not-json');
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

test('CAPABILITIES.llmChat 常量注册', () => {
    assert(CAPABILITIES.llmChat === 'llm.chat', `期望 'llm.chat'，实际: ${CAPABILITIES.llmChat}`);
});

test('能力栈 mock（同步 handler）优先于内置 HTTP', async () => {
    const { interpreter, fn } = llmChatFn();
    const seen = [];
    interpreter.capabilityRegistry.push((name, args) => {
        if (name !== 'llm.chat') return CAP_UNHANDLED;
        seen.push(args);
        return { ok: true, reply: 'mocked' };
    });
    const ret = fn(
        svString('http://mock.example/v1/chat/completions'),
        svObject([['model', svString('test-model')]])
    );
    assert(ret.type === 'promise', 'llmChat 应返回 promise SeedValue');
    const result = await ret.value;
    assert(result.type === 'object', 'mock 返回值应转为 object SeedValue');
    assert(result.properties.get('status').value === 200, 'mock 路径应归一为 {status,...}');
    const json = result.properties.get('json');
    assert(json.properties.get('reply').value === 'mocked', '未采纳 mock 返回值');
    assert(seen.length === 1 && seen[0][0] === 'http://mock.example/v1/chat/completions',
        'handler 未收到 url');
    assert(seen[0][1] && seen[0][1].model === 'test-model', 'payload 未转 JS 值');
    assert(seen[0][2] === null, '缺省 options 应传 null');
    assert(captured.auth === null, 'mock 路径不应发起真实 HTTP');
});

test('能力栈 mock（Promise handler）被 await', async () => {
    const { interpreter, fn } = llmChatFn();
    interpreter.capabilityRegistry.push((name, args) =>
        name === 'llm.chat' ? Promise.resolve({ late: true, n: args[1].n }) : CAP_UNHANDLED);
    const ret = fn(svString('http://mock.example'), svObject([['n', { type: 'number', value: 7 }]]));
    const result = await ret.value;
    const json = result.properties.get('json');
    assert(json.properties.get('late').value === true, 'Promise mock 未被 await');
    assert(json.properties.get('n').value === 7, 'Promise mock 的参数转换错误');
});

test('未处理时走内置 HTTP（OpenAI 兼容回显）', async () => {
    assert(serverPort > 0, '本地 mock 服务器未就绪');
    const { fn } = llmChatFn();
    const ret = fn(
        svString(`http://127.0.0.1:${serverPort}/v1/chat/completions`),
        svObject([['messages', { type: 'array', value: [
            svObject([['role', svString('user')], ['content', svString('hello seed')]])
        ] }]])
    );
    const result = await ret.value;
    assert(result.properties.get('status').value === 200, `status 异常: ${result.properties.get('status').value}`);
    assert(result.properties.get('ok').value === true, 'ok 应为 true');
    const json = result.properties.get('json');
    assert(json && json.type === 'object', 'json 应解析为 object');
    const content = json.properties.get('choices')
        .value[0].properties.get('message').properties.get('content');
    assert(content.value === 'echo:hello seed', `回显异常: ${content.value}`);
    assert(result.properties.get('body').type === 'string', 'body 应为原始字符串');
});

test('options.headers 透传 Authorization', async () => {
    const { fn } = llmChatFn();
    const ret = fn(
        svString(`http://127.0.0.1:${serverPort}/v1/chat/completions`),
        svObject([['model', svString('m')]]),
        svObject([['headers', svObject([['Authorization', svString('Bearer test-key')]])]])
    );
    await ret.value;
    assert(captured.auth === 'Bearer test-key', `Authorization 未透传: ${captured.auth}`);
});

test('非 JSON 响应时 json 为 null、body 保留原文', async () => {
    const { fn } = llmChatFn();
    const ret = fn(svString(`http://127.0.0.1:${serverPort}/text`), svObject([['x', svString('1')]]));
    const result = await ret.value;
    assert(result.properties.get('json').type === 'null', '非 JSON 响应 json 应为 null');
    assert(result.properties.get('body').value === 'plain-not-json', 'body 应保留原文');
});

test('不可达 URL 时 Promise reject', async () => {
    const { fn } = llmChatFn();
    const ret = fn(svString('http://127.0.0.1:1/v1/chat/completions'), svObject([['x', svString('1')]]));
    let message = '';
    try {
        await ret.value;
    } catch (error) {
        message = error.message || String(error);
    }
    assert(message !== '', '不可达 URL 应 reject 而非静默成功');
});

test('handler 返回完整响应（含 status）时原样透传', async () => {
    const { interpreter, fn } = llmChatFn();
    const full = { status: 429, ok: false, body: 'rate limited', json: null };
    interpreter.capabilityRegistry.push((name) =>
        name === 'llm.chat' ? Promise.resolve(full) : CAP_UNHANDLED);
    const ret = fn(svString('http://mock.example'), svObject([['x', svString('1')]]));
    const result = await ret.value;
    assert(result.properties.get('status').value === 429, '完整响应应透传 status');
    assert(result.properties.get('ok').value === false, '完整响应应透传 ok');
    assert(result.properties.get('body').value === 'rate limited', '完整响应应透传 body');
    assert(result.properties.get('json').type === 'null', '完整响应应透传 json');
});

test('同步前门 cap("llm.chat") 走同一能力名', () => {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.capabilityRegistry.push((name, args) =>
        name === 'llm.chat' ? { model: args[1].model, via: 'cap-door' } : CAP_UNHANDLED);
    interpreter.interpret(parse(
        'result = cap("llm.chat" "http://mock" {model: "m1"})\nprint(result.via)\nprint(result.model)'
    ));
    assert(JSON.stringify(interpreter.getOutput()) === JSON.stringify(['cap-door', 'm1']),
        `cap 同步门输出异常: ${JSON.stringify(interpreter.getOutput())}`);
});

test('cap("llm.chat") 对异步 handler 仍报同步约束', () => {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.capabilityRegistry.push((name) =>
        name === 'llm.chat' ? Promise.resolve({}) : CAP_UNHANDLED);
    let message = '';
    try {
        interpreter.interpret(parse('cap("llm.chat" "u" {})'));
    } catch (error) {
        message = error.message;
    }
    assert(/同步返回/.test(message), `期望同步约束错误，实际: ${message}`);
});

test('AgentRuntime.setCapability 覆盖 llm.chat 默认路径', () => {
    const agent = new AgentRuntime({ mirrorPrintToConsole: false });
    agent.setCapability(CAPABILITIES.llmChat, (url, payload) => ({ url, mocked: true, model: payload.model }));
    const result = agent.capabilityRegistry.perform('llm.chat', ['http://mock', { model: 'm2' }, null]);
    assert(result && result.mocked === true, 'setCapability 未覆盖 llm.chat');
    assert(result.model === 'm2', '覆盖 handler 参数错误');
});

test('CLC 对 llmChat 给出 Agent 内置诊断', () => {
    const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
    let message = '';
    try {
        compileToC('llmChat("http://mock" {model: "m"})', {});
    } catch (error) {
        message = error.message;
    }
    assert(/CLC 不支持 Agent 运行时内置调用/.test(message), `期望 Agent 内置诊断，实际: ${message}`);
    assert(/llmChat/.test(message), `诊断里应包含具体名字，实际: ${message}`);

    let streamMessage = '';
    try {
        compileToC('llmChatStream("http://mock" {model: "m"})', {});
    } catch (error) {
        streamMessage = error.message;
    }
    assert(
        /CLC 不支持 Agent 运行时内置调用/.test(streamMessage) && /llmChatStream/.test(streamMessage),
        `llmChatStream 缺少 Agent 内置诊断，实际: ${streamMessage}`
    );
});

test('llmChatStream 解释器内置：SSE 增量拼接', async () => {
    assert(serverPort > 0, '本地 mock 服务器未就绪');
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    const fn = interpreter.globals.get('llmChatStream').value;
    const ret = fn(
        svString(`http://127.0.0.1:${serverPort}/sse`),
        svObject([['model', svString('m')]])
    );
    const result = await ret.value;
    const chunks = result.properties.get('chunks').value.map(chunk => chunk.value);
    assert(JSON.stringify(chunks) === JSON.stringify(['he', 'llo']), `增量不对: ${JSON.stringify(chunks)}`);
    assert(result.properties.get('streamed').value === true, 'streamed 应为 true');
    const content = result.properties
        .get('json').properties
        .get('choices').value[0].properties
        .get('message').properties
        .get('content');
    assert(content.value === 'hello', `拼接后的内容不对: ${content.value}`);
});

test('llmChatStream 走能力栈 mock 时也有 chunks', async () => {
    const registry = new CapabilityRegistry();
    registry.push(name =>
        name === 'llm.chat'
            ? { choices: [{ message: { role: 'assistant', content: 'mock-stream' } }] }
            : CAP_UNHANDLED);
    const vm = new SeedLangVM({ capabilityRegistry: registry });
    const result = await vm._vm.builtins.llmChatStream(['http://mock', { model: 'm' }]);
    assert(result.streamed === true, 'mock 路径 streamed 应为 true');
    assert(JSON.stringify(result.chunks) === JSON.stringify(['mock-stream']), `mock chunks 不对: ${JSON.stringify(result.chunks)}`);
});

test('llmChatStream VM 内置：SSE 增量拼接', async () => {
    assert(serverPort > 0, '本地 mock 服务器未就绪');
    const vm = new SeedLangVM({ capabilityRegistry: new CapabilityRegistry() });
    const result = await vm._vm.builtins.llmChatStream([
        `http://127.0.0.1:${serverPort}/sse`,
        { model: 'm' }
    ]);
    assert(JSON.stringify(result.chunks) === JSON.stringify(['he', 'llo']), `VM chunks 不对: ${JSON.stringify(result.chunks)}`);
    assert(result.json.choices[0].message.content === 'hello', `VM 拼接内容不对: ${JSON.stringify(result.json)}`);
});

test('VM llmChat 能力栈 mock（同步 handler）优先于内置 HTTP', async () => {
    const registry = new CapabilityRegistry();
    const seen = [];
    registry.push((name, args) => {
        if (name !== 'llm.chat') return CAP_UNHANDLED;
        seen.push(args);
        return { ok: true, reply: 'vm-mock' };
    });
    const vm = new SeedLangVM({ capabilityRegistry: registry });
    const result = await vm._vm.builtins.llmChat(['http://mock.example', { model: 'm' }]);
    assert(result.status === 200 && result.ok === true, `VM mock 路径应归一为 {status:200}: ${JSON.stringify(result)}`);
    assert(result.json && result.json.reply === 'vm-mock', 'VM 未采纳 mock 返回值');
    assert(seen.length === 1 && seen[0][0] === 'http://mock.example', 'VM handler 未收到 url');
    assert(seen[0][1] && seen[0][1].model === 'm', 'VM payload 未按 JS 值传入');
    assert(captured.auth === null, 'VM mock 路径不应发起真实 HTTP');
});

test('VM llmChat 在种子代码里可 await（Promise handler）', async () => {
    const registry = new CapabilityRegistry();
    registry.push(name =>
        name === 'llm.chat' ? Promise.resolve({ reply: 'vm-seed-mock' }) : CAP_UNHANDLED);
    const vm = new SeedLangVM({ capabilityRegistry: registry });
    const result = await vm.runAsync(
        'async fn main() {\n  r = await llmChat("http://mock" {model: "m"})\n  print(r.status)\n  print(r.json.reply)\n}\nmain()\n'
    );
    assert(result && result.success, `VM 运行失败: ${result && result.error}`);
    assert(
        JSON.stringify(result.output) === JSON.stringify(['200', 'vm-seed-mock']),
        `VM 种子侧 await 输出异常: ${JSON.stringify(result.output)}`
    );
});

test('VM llmChat 未处理时走内置 HTTP（与解释器同形状）', async () => {
    assert(serverPort > 0, '本地 mock 服务器未就绪');
    const vm = new SeedLangVM({ capabilityRegistry: new CapabilityRegistry() });
    const result = await vm._vm.builtins.llmChat([
        `http://127.0.0.1:${serverPort}/v1/chat/completions`,
        { messages: [{ role: 'user', content: 'vm hello' }] }
    ]);
    assert(result.status === 200 && result.ok === true, `status 异常: ${JSON.stringify(result)}`);
    const content = result.json
        && result.json.choices
        && result.json.choices[0].message.content;
    assert(content === 'echo:vm hello', `回显异常: ${content}`);
    assert(typeof result.body === 'string', 'body 应为原始字符串');
});

test('runChatLoop 单轮直接给出最终回答', async () => {
    const registry = new CapabilityRegistry();
    let calls = 0;
    registry.push((name) => {
        if (name !== 'llm.chat') return CAP_UNHANDLED;
        calls++;
        return { choices: [{ message: { role: 'assistant', content: 'hi seed' } }] };
    });
    const result = await runChatLoop(registry, 'http://mock', [{ role: 'user', content: 'hello' }]);
    assert(result.stopped === 'final' && result.final && result.final.content === 'hi seed',
        `单轮结果异常: ${JSON.stringify(result.final)}`);
    assert(calls === 1 && result.rounds.length === 0, '单轮不应产生工具轮次');
    assert(result.messages.length === 2, `messages 应含 user + assistant: ${result.messages.length}`);
});

test('runChatLoop 工具调用闭环：执行 tool_calls 后继续请求', async () => {
    const registry = new CapabilityRegistry();
    const toolArgs = [];
    registry.push((name, args) => {
        if (name === CAPABILITIES.tool('echo')) {
            toolArgs.push(args[0]);
            return { echoed: args[0].text };
        }
        if (name !== 'llm.chat') return CAP_UNHANDLED;
        const messages = args[1].messages;
        const last = messages[messages.length - 1];
        if (last.role === 'tool') {
            return { choices: [{ message: { role: 'assistant', content: `tool done: ${last.content}` } }] };
        }
        return {
            choices: [{
                message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'echo', arguments: JSON.stringify({ text: 'ping' }) }
                    }]
                }
            }]
        };
    });

    const result = await runChatLoop(registry, 'http://mock', [{ role: 'user', content: 'use echo' }]);
    assert(result.stopped === 'final', `未收敛: ${JSON.stringify(result)}`);
    assert(result.final && result.final.content === 'tool done: {"echoed":"ping"}',
        `最终回答异常: ${JSON.stringify(result.final)}`);
    assert(toolArgs.length === 1 && toolArgs[0].text === 'ping', '工具未收到解析后的参数');
    assert(
        result.messages.some(message => message.role === 'tool' && message.tool_call_id === 'call_1'),
        '缺少 tool 消息'
    );
    assert(
        result.rounds.length === 1 && result.rounds[0].toolCalls[0].result.echoed === 'ping',
        `轮次记录异常: ${JSON.stringify(result.rounds)}`
    );
});

test('runChatLoop 达到 maxRounds 时停止', async () => {
    const registry = new CapabilityRegistry();
    registry.push((name, args) => {
        if (name === CAPABILITIES.tool('noop')) return { ok: true };
        if (name !== 'llm.chat') return CAP_UNHANDLED;
        return {
            choices: [{
                message: {
                    role: 'assistant',
                    tool_calls: [{ id: 'loop', function: { name: 'noop', arguments: '{}' } }]
                }
            }]
        };
    });
    const result = await runChatLoop(registry, 'http://mock', [{ role: 'user', content: 'loop' }], undefined, { maxRounds: 2 });
    assert(result.stopped === 'maxRounds', `应因轮次上限停止: ${result.stopped}`);
    assert(result.rounds.length === 2, `应记录 2 轮: ${result.rounds.length}`);
    assert(result.messages.filter(message => message.role === 'tool').length === 2, '每轮都应追加 tool 消息');
});

test('AgentRuntime.chatWithTools 与 agent.chat 共用闭环', async () => {
    const agent = new AgentRuntime({ mirrorPrintToConsole: false });
    agent.setCapability(CAPABILITIES.llmChat, (_url, payload) => {
        const messages = payload.messages;
        const last = messages[messages.length - 1];
        if (last.role === 'tool') {
            return { choices: [{ message: { role: 'assistant', content: 'agent final' } }] };
        }
        return {
            choices: [{
                message: {
                    role: 'assistant',
                    tool_calls: [{ id: 'c1', function: { name: 'lookup', arguments: '{"q":"x"}' } }]
                }
            }]
        };
    });
    let seen = null;
    agent.setCapability(CAPABILITIES.tool('lookup'), args => {
        seen = args;
        return { rows: 1 };
    });

    const result = await agent.chatWithTools('http://mock', [{ role: 'user', content: 'q' }]);
    assert(result.final && result.final.content === 'agent final', 'chatWithTools 未收敛');
    assert(seen && seen.q === 'x', '工具参数未透传');

    const chat = agent.globals.get('agent').properties.get('chat').value;
    const seedResult = await chat(
        svString('http://mock'),
        { type: 'array', value: [svObject([['role', svString('user')], ['content', svString('q')]])] }
    ).value;
    assert(seedResult.properties.get('stopped').value === 'final', 'seed 侧闭环未收敛');
    assert(
        seedResult.properties.get('final').properties.get('content').value === 'agent final',
        'seed 侧最终回答异常'
    );
});

(async () => {
    // 等本地服务器就绪后再跑异步用例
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
