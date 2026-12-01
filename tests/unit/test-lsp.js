// SeedLang LSP 回归测试
//
// 直接通过 stdio 与 `dist/lsp/server.js` 走 JSON-RPC：不模拟编辑器，
// 只验证协议层的三个能力真的返回了东西，且地址/行号与 AST DB 一致。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const { pathToUri } = require(path.join(ROOT, 'dist', 'lsp', 'workspace.js'));

console.log('='.repeat(60));
console.log('  SeedLang LSP Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;
let skipped = 0;

/**
 * 有两条用例要走 AST DB 索引，而 AST DB 依赖 Node 22.5+ 的内置 `node:sqlite`。
 * 在更老的 Node 上它们**不是失败，是跑不了** —— 但也不能静默消失：
 * 打印带原因码的 `[SKIP:no-sqlite]`，套件会把它记进 Skipped 清单。
 */
const sqliteAvailable = (() => {
    try {
        require('node:sqlite');
        return true;
    } catch {
        return false;
    }
})();

async function testOrSkip(name, fn) {
    if (!sqliteAvailable) {
        console.log(`[SKIP:no-sqlite] ${name}`);
        skipped++;
        return;
    }
    await test(name, fn);
}

async function test(name, fn) {
    try {
        await fn();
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

class LspClient {
    constructor() {
        this.child = spawn(process.execPath, [path.join(ROOT, 'dist', 'lsp', 'server.js')], {
            stdio: ['pipe', 'pipe', 'pipe']
        });
        this.buffer = Buffer.alloc(0);
        this.nextId = 1;
        this.pending = new Map();
        this.notifications = [];
        this.notifyWaiters = [];
        this.stderr = '';
        this.child.stdout.on('data', chunk => this.onData(chunk));
        this.child.stderr.on('data', chunk => { this.stderr += chunk.toString(); });
    }

    onData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const separator = Buffer.from('\r\n\r\n');
        for (;;) {
            const headerEnd = this.buffer.indexOf(separator);
            if (headerEnd < 0) return;
            const header = this.buffer.subarray(0, headerEnd).toString('ascii');
            const match = /Content-Length:\s*(\d+)/i.exec(header);
            const bodyStart = headerEnd + separator.length;
            if (!match) {
                this.buffer = this.buffer.subarray(bodyStart);
                continue;
            }
            const length = Number(match[1]);
            if (this.buffer.length < bodyStart + length) return;
            const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
            this.buffer = this.buffer.subarray(bodyStart + length);
            const message = JSON.parse(body);
            const resolver = this.pending.get(message.id);
            if (resolver) {
                this.pending.delete(message.id);
                resolver(message.result);
                continue;
            }
            if (message.method) {
                this.notifications.push(message);
                const waiterIndex = this.notifyWaiters.findIndex(
                    waiter => waiter.method === message.method && waiter.predicate(message)
                );
                if (waiterIndex >= 0) {
                    const [waiter] = this.notifyWaiters.splice(waiterIndex, 1);
                    waiter.resolve(message);
                }
            }
        }
    }

    write(message) {
        const json = JSON.stringify({ jsonrpc: '2.0', ...message });
        this.child.stdin.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    }

    request(method, params) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`请求超时: ${method}`));
            }, 5000);
            this.pending.set(id, result => {
                clearTimeout(timer);
                resolve(result);
            });
            this.write({ id, method, params });
        });
    }

    notify(method, params) {
        this.write({ method, params });
    }

    clearNotifications() {
        this.notifications.length = 0;
    }

    waitForNotification(method, predicate = () => true) {
        const existing = this.notifications.find(message => message.method === method && predicate(message));
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.notifyWaiters = this.notifyWaiters.filter(waiter => waiter.resolve !== wrapped);
                reject(new Error(`通知超时: ${method}`));
            }, 5000);
            const wrapped = message => {
                clearTimeout(timer);
                resolve(message);
            };
            this.notifyWaiters.push({ method, predicate, resolve: wrapped });
        });
    }

    dispose() {
        this.child.kill();
    }
}

const SOURCE = [
    'fn add(a b) {',
    '  return a + b',
    '}',
    '',
    'print(add(1 2))',
    ''
].join('\n');

const URI = 'file:///tmp/lsp-sample.seed';

// 工作区测试用的真实目录：import 解析相对 main 所在目录，所以必须落盘
const WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'seedlang-lsp-ws-'));
const LIB_PATH = path.join(WORKSPACE_DIR, 'lib.seed');
fs.writeFileSync(LIB_PATH, 'fn twice(x) {\n  return x * 2\n}\n');
const LIB_URI = pathToUri(LIB_PATH);
const MAIN_URI = pathToUri(path.join(WORKSPACE_DIR, 'main.seed'));

async function main() {
    const client = new LspClient();

    await test('initialize 声明 hover / definition / formatting', async () => {
        const result = await client.request('initialize', {
            processId: null,
            rootUri: pathToUri(WORKSPACE_DIR),
            capabilities: {}
        });
        assert(result && result.capabilities, '没有 capabilities');
        assert(result.capabilities.hoverProvider === true, '缺少 hoverProvider');
        assert(result.capabilities.definitionProvider === true, '缺少 definitionProvider');
        assert(result.capabilities.documentFormattingProvider === true, '缺少 documentFormattingProvider');
        assert(result.capabilities.semanticTokensProvider, '缺少 semanticTokensProvider');
        assert(
            Array.isArray(result.capabilities.semanticTokensProvider.legend.tokenTypes),
            'semantic tokens 缺少 legend'
        );
        client.notify('initialized', {});
    });

    await test('didOpen 后 hover 返回稳定地址', async () => {
        client.notify('textDocument/didOpen', {
            textDocument: { uri: URI, languageId: 'seedlang', version: 1, text: SOURCE }
        });
        // 第 5 行 `print(add(1 2))` 里的 add（0 基列 6）
        const hover = await client.request('textDocument/hover', {
            textDocument: { uri: URI },
            position: { line: 4, character: 6 }
        });
        assert(hover && hover.contents, 'hover 为空');
        const value = hover.contents.value;
        assert(value.includes('Program/statements[1]/target/args[0]/callee'), `地址不对:\n${value}`);
        assert(value.includes('Identifier'), '节点类型不对');
    });

    await test('hover 带 own / subtree 哈希与定义行', async () => {
        const hover = await client.request('textDocument/hover', {
            textDocument: { uri: URI },
            position: { line: 4, character: 6 }
        });
        const value = hover.contents.value;
        assert(/own: `[0-9a-f]{12}`/.test(value), `缺少 own 哈希:\n${value}`);
        assert(/subtree: `[0-9a-f]{12}`/.test(value), `缺少 subtree 哈希:\n${value}`);
        assert(value.includes('定义: 第 1 行'), `缺少定义行:\n${value}`);
    });

    await test('definition 从调用跳到 fn 声明', async () => {
        const locations = await client.request('textDocument/definition', {
            textDocument: { uri: URI },
            position: { line: 4, character: 6 }
        });
        assert(Array.isArray(locations) && locations.length === 1, 'definition 应返回一个位置');
        const { range, uri } = locations[0];
        assert(uri === URI, 'uri 不一致');
        assert(range.start.line === 0, `应跳到第 1 行，实际 ${range.start.line + 1}`);
        assert(range.start.character === 3, `列不对: ${range.start.character}`);
        assert(range.end.character - range.start.character === 3, '长度应为 3');
    });

    await test('definition 在声明处返回自身', async () => {
        const locations = await client.request('textDocument/definition', {
            textDocument: { uri: URI },
            position: { line: 0, character: 4 }
        });
        assert(Array.isArray(locations) && locations[0].range.start.line === 0, '声明处应返回自身');
    });

    await test('formatting 用 AST 打印器重排', async () => {
        const messy = 'fn square(n) {\nreturn n * n\n}\nprint(square(3))\n';
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 2 },
            contentChanges: [{ text: messy }]
        });
        const edits = await client.request('textDocument/formatting', {
            textDocument: { uri: URI },
            options: { tabSize: 2, insertSpaces: true }
        });
        assert(Array.isArray(edits) && edits.length === 1, '应返回一个编辑');
        const text = edits[0].newText;
        assert(text.includes('  return n * n'), `缩进未生效:\n${text}`);
        assert(text.endsWith('\n'), '缺少结尾换行');
        assert(text.trim() !== messy.trim(), '内容没有变化');
    });

    await test('含注释时 formatting 保留注释', async () => {
        const withComment = '// 保留我\nfn square(n) {\nreturn n * n\n}\n';
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 3 },
            contentChanges: [{ text: withComment }]
        });
        const edits = await client.request('textDocument/formatting', {
            textDocument: { uri: URI },
            options: { tabSize: 2, insertSpaces: true }
        });
        assert(Array.isArray(edits) && edits.length === 1, '应返回一个编辑');
        assert(edits[0].newText.includes('// 保留我'), '注释被删掉了');
        assert(edits[0].newText.includes('  return n * n'), '缩进未生效');
    });

    await test('语法错误时 hover 返回 null 且服务不崩溃', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 4 },
            contentChanges: [{ text: 'fn broken( {\n' }]
        });
        const hover = await client.request('textDocument/hover', {
            textDocument: { uri: URI },
            position: { line: 0, character: 3 }
        });
        assert(hover === null, '语法错误时应返回 null');

        // 恢复后仍可用
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 5 },
            contentChanges: [{ text: SOURCE }]
        });
        const restored = await client.request('textDocument/hover', {
            textDocument: { uri: URI },
            position: { line: 0, character: 4 }
        });
        assert(restored && restored.contents, '恢复后 hover 应可用');
    });

    await test('未知请求返回 null 而不是报错', async () => {
        const result = await client.request('textDocument/codeLens', {
            textDocument: { uri: URI }
        });
        assert(result === null, '未知方法应返回 null');
    });

    await test('语法错误发布 error 诊断', async () => {
        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 6 },
            contentChanges: [{ text: 'fn broken( {\n' }]
        });
        const note = await client.waitForNotification('textDocument/publishDiagnostics');
        const diagnostics = note.params.diagnostics;
        assert(diagnostics.length === 1, `应只有 1 条诊断，实际 ${diagnostics.length}`);
        assert(diagnostics[0].severity === 1, '应为 error');
        assert(diagnostics[0].range.start.line === 0, `行号不对: ${diagnostics[0].range.start.line}`);
        assert(diagnostics[0].message.length > 0, '诊断消息为空');
        assert(!diagnostics[0].message.includes('Parse Error at'), '消息里不应保留位置前缀');
    });

    await test('cap 调用发布 CLC warning 诊断', async () => {
        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 7 },
            contentChanges: [{ text: 'x = cap("fs.read" "a.txt")\nprint(x)\n' }]
        });
        const note = await client.waitForNotification('textDocument/publishDiagnostics');
        const diagnostics = note.params.diagnostics.filter(item => item.source === 'clc');
        assert(diagnostics.length >= 1, `应有 CLC 诊断: ${JSON.stringify(note.params.diagnostics)}`);
        assert(diagnostics[0].severity === 2, 'CLC 诊断应为 warning');
        assert(diagnostics[0].range.start.line === 0, `应指向第 1 行: ${diagnostics[0].range.start.line}`);
        assert(diagnostics[0].message.includes('cap'), `消息应提到 cap: ${diagnostics[0].message}`);
    });

    await test('嵌套 fn 不误报（CLC 已脱糖）', async () => {
        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 8 },
            contentChanges: [{
                text: 'fn outer() {\n  fn inner() { return 1 }\n  return inner()\n}\nprint(outer())\n'
            }]
        });
        const note = await client.waitForNotification('textDocument/publishDiagnostics');
        assert(note.params.diagnostics.length === 0, `不应有诊断: ${JSON.stringify(note.params.diagnostics)}`);
    });

    await test('用户自定义同名函数不触发 CLC 诊断', async () => {
        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: URI, version: 9 },
            contentChanges: [{ text: 'fn task() { return 1 }\nprint(task())\n' }]
        });
        const note = await client.waitForNotification('textDocument/publishDiagnostics');
        assert(note.params.diagnostics.length === 0, `不应有诊断: ${JSON.stringify(note.params.diagnostics)}`);
    });

    function openMain(text) {
        client.notify('textDocument/didOpen', {
            textDocument: { uri: MAIN_URI, languageId: 'seedlang', version: 1, text }
        });
    }

    await test('跨文件 definition：裸 import 跳到库文件', async () => {
        openMain('import "lib"\nprint(twice(2))\n');
        const locations = await client.request('textDocument/definition', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 6 }
        });
        assert(Array.isArray(locations) && locations.length === 1, '应返回一个位置');
        assert(locations[0].uri === LIB_URI, `应跳到 lib.seed，实际 ${locations[0].uri}`);
        assert(locations[0].range.start.line === 0, `行号不对: ${locations[0].range.start.line}`);
        assert(locations[0].range.start.character === 3, `列号不对: ${locations[0].range.start.character}`);
    });

    await test('跨文件 definition：items 形式跳过 import 行', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 2 },
            contentChanges: [{ text: 'import "lib" { twice }\nprint(twice(2))\n' }]
        });
        const locations = await client.request('textDocument/definition', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 6 }
        });
        assert(locations && locations[0].uri === LIB_URI, `应跳到 lib.seed，实际 ${JSON.stringify(locations)}`);
        assert(locations[0].range.start.line === 0, '应跳到函数定义行');
    });

    await test('跨文件 definition：alias 命名空间成员', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 3 },
            contentChanges: [{ text: 'import "lib" as u\nprint(u.twice(2))\n' }]
        });
        const locations = await client.request('textDocument/definition', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 8 }
        });
        assert(locations && locations[0].uri === LIB_URI, `应跳到 lib.seed，实际 ${JSON.stringify(locations)}`);
        assert(locations[0].range.start.character === 3, '应指向 twice');
    });

    await test('未导入的名字不跨文件解析', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 4 },
            contentChanges: [{ text: 'print(twice(2))\n' }]
        });
        const locations = await client.request('textDocument/definition', {
            textDocument: { uri: MAIN_URI },
            position: { line: 0, character: 6 }
        });
        assert(locations === null, `不应解析，实际 ${JSON.stringify(locations)}`);
    });

    await test('hover 显示跨文件定义的文件名', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 5 },
            contentChanges: [{ text: 'import "lib"\nprint(twice(2))\n' }]
        });
        const hover = await client.request('textDocument/hover', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 6 }
        });
        assert(hover && hover.contents, 'hover 为空');
        assert(hover.contents.value.includes('lib.seed'), `应提到 lib.seed:\n${hover.contents.value}`);
        assert(hover.contents.value.includes('第 1 行'), `应提到第 1 行:\n${hover.contents.value}`);
    });

    const LOCAL_FN = 'fn twice(x) {\n  return x\n}\nprint(twice(2))\n';

    await test('prepareRename 返回占位符', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 10 },
            contentChanges: [{ text: LOCAL_FN }]
        });
        const result = await client.request('textDocument/prepareRename', {
            textDocument: { uri: MAIN_URI },
            position: { line: 3, character: 6 }
        });
        assert(result && result.placeholder === 'twice', `占位符不对: ${JSON.stringify(result)}`);
        assert(result.range.start.line === 3 && result.range.start.character === 6, '范围应指向光标处');
    });

    await test('重命名本地函数：声明与调用一起改', async () => {
        const result = await client.request('textDocument/rename', {
            textDocument: { uri: MAIN_URI },
            position: { line: 3, character: 6 },
            newName: 'double'
        });
        assert(result && result.changes, 'rename 结果为空');
        const edits = result.changes[MAIN_URI];
        assert(edits && edits.length === 2, `应有 2 处编辑，实际 ${JSON.stringify(result.changes)}`);
        assert(edits.every(edit => edit.newText === 'double'), '新名字不对');
        const lines = edits.map(edit => edit.range.start.line).sort();
        assert(lines[0] === 0 && lines[1] === 3, `应改第 1、4 行，实际 ${lines}`);
    });

    await test('重命名跨文件符号：库与导入方都改', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 11 },
            contentChanges: [{ text: 'import "lib" { twice }\nprint(twice(2))\n' }]
        });
        const result = await client.request('textDocument/rename', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 6 },
            newName: 'double'
        });
        assert(result && result.changes, 'rename 结果为空');
        assert(result.changes[LIB_URI] && result.changes[LIB_URI].length === 1, '库文件应改声明');
        assert(result.changes[MAIN_URI] && result.changes[MAIN_URI].length === 2, '导入方应改 import 项与调用');
        assert(result.changes[LIB_URI][0].range.start.line === 0, '库声明应在第 1 行');
    });

    await test('重命名 alias 成员访问', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 12 },
            contentChanges: [{ text: 'import "lib" as u\nprint(u.twice(2))\n' }]
        });
        const result = await client.request('textDocument/rename', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 8 },
            newName: 'double'
        });
        assert(result && result.changes, 'rename 结果为空');
        assert(result.changes[MAIN_URI] && result.changes[MAIN_URI].length === 1, '只应改成员访问');
        assert(result.changes[LIB_URI] && result.changes[LIB_URI].length === 1, '库声明应一起改');
    });

    await test('存在同名局部绑定时拒绝重命名', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 13 },
            contentChanges: [{ text: 'fn twice(x) {\n  let twice = 1\n  return twice\n}\nprint(twice(2))\n' }]
        });
        const result = await client.request('textDocument/prepareRename', {
            textDocument: { uri: MAIN_URI },
            position: { line: 4, character: 6 }
        });
        assert(result === null, `应拒绝遮蔽的重命名，实际 ${JSON.stringify(result)}`);
    });

    await test('非法新名与非值符号被拒绝', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 14 },
            contentChanges: [{ text: LOCAL_FN }]
        });
        for (const newName of ['if', 'bad name', '1abc']) {
            const result = await client.request('textDocument/rename', {
                textDocument: { uri: MAIN_URI },
                position: { line: 3, character: 6 },
                newName
            });
            assert(result === null, `应拒绝新名 ${newName}`);
        }
    });

    await test('类重命名会同步类型注解', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 15 },
            contentChanges: [{
                text: 'class Vec {\n  fn init(x) { this.x = x }\n}\nfn mag(v: Vec): Vec {\n  return v\n}\n'
            }]
        });
        const prepare = await client.request('textDocument/prepareRename', {
            textDocument: { uri: MAIN_URI },
            position: { line: 0, character: 6 }
        });
        assert(prepare && prepare.placeholder === 'Vec', `类应可重命名: ${JSON.stringify(prepare)}`);

        const result = await client.request('textDocument/rename', {
            textDocument: { uri: MAIN_URI },
            position: { line: 0, character: 6 },
            newName: 'P2'
        });
        assert(result && result.changes && result.changes[MAIN_URI], 'rename 结果为空');
        const edits = result.changes[MAIN_URI];
        assert(edits.length === 3, `应为 声明 + 参数注解 + 返回注解 共 3 处，实际 ${edits.length}`);
        const lines = edits.map(edit => edit.range.start.line).sort();
        assert(lines[0] === 0 && lines[1] === 3 && lines[2] === 3, `行号不对: ${lines}`);
        assert(edits.every(edit => edit.newText === 'P2'), '新名字不对');
    });

    await test('documentSymbol 返回类与方法层次', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 16 },
            contentChanges: [{
                text: 'class Box {\n  fn size() { return 1 }\n}\nfn total(a) { return a }\nlet count = 0\n'
            }]
        });
        const symbols = await client.request('textDocument/documentSymbol', {
            textDocument: { uri: MAIN_URI }
        });
        assert(Array.isArray(symbols), `应返回数组: ${JSON.stringify(symbols)}`);
        const names = symbols.map(symbol => symbol.name);
        assert(names.includes('Box') && names.includes('total') && names.includes('count'), `缺少符号: ${names}`);

        const box = symbols.find(symbol => symbol.name === 'Box');
        assert(box.kind === 5, `类 kind 应为 5，实际 ${box.kind}`);
        assert(box.children && box.children.length === 1 && box.children[0].name === 'size', '类方法应作为子节点');
        assert(box.range.start.line === 0 && box.range.end.line === 2, `类范围不对: ${box.range.start.line}-${box.range.end.line}`);
        assert(box.children[0].range.end.line === 1, `方法范围应覆盖函数体，实际 ${box.children[0].range.end.line}`);

        const total = symbols.find(symbol => symbol.name === 'total');
        assert(total.kind === 12, `函数 kind 应为 12，实际 ${total.kind}`);
        assert(total.selectionRange.start.line === 3, `行号不对: ${total.selectionRange.start.line}`);
        assert(total.selectionRange.start.character === 3, `列号不对: ${total.selectionRange.start.character}`);

        const count = symbols.find(symbol => symbol.name === 'count');
        assert(count.kind === 13, `变量 kind 应为 13，实际 ${count.kind}`);
    });

    await test('workspace/symbol 搜索工作区声明', async () => {
        const symbols = await client.request('workspace/symbol', { query: 'twice' });
        assert(Array.isArray(symbols) && symbols.length >= 1, `应找到符号: ${JSON.stringify(symbols)}`);
        const fromLib = symbols.find(symbol => symbol.location.uri === LIB_URI);
        assert(fromLib && fromLib.name === 'twice', '应找到 lib.seed 里的 twice');
        assert(fromLib.kind === 12, '应为函数');
    });

    await testOrSkip('workspace/symbol 走 AST DB 并增量同步磁盘变更', async () => {
        const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seedlang-lsp-db-'));
        const alphaPath = path.join(dbDir, 'alpha.seed');
        const betaPath = path.join(dbDir, 'beta.seed');
        fs.writeFileSync(alphaPath, 'fn alphaFn() {\n  return 1\n}\n');
        fs.writeFileSync(betaPath, 'fn betaFn() {\n  return 2\n}\n');

        const { AstStore } = require(path.join(ROOT, 'dist', 'core', 'ast_store.js'));
        const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
        const dbPath = path.join(dbDir, '.seedlang_ast.db');
        const store = AstStore.open(dbPath);
        for (const filePath of [alphaPath, betaPath]) {
            const text = fs.readFileSync(filePath, 'utf8');
            store.save(path.resolve(filePath), text, parse(text));
        }
        store.close();

        const dbClient = new LspClient();
        try {
            await dbClient.request('initialize', {
                processId: null,
                rootUri: pathToUri(dbDir),
                initializationOptions: { astDb: dbPath },
                capabilities: {}
            });
            dbClient.notify('initialized', {});

            const symbols = await dbClient.request('workspace/symbol', { query: 'alpha' });
            assert(
                symbols.length === 1 && symbols[0].name === 'alphaFn',
                `应命中 alphaFn: ${JSON.stringify(symbols)}`
            );
            assert(symbols[0].kind === 12, `应为函数: ${JSON.stringify(symbols[0])}`);
            assert(
                symbols[0].location.range.end.line === 2,
                `声明范围应到函数结束: ${JSON.stringify(symbols[0].location.range)}`
            );

            // 库里没有、但磁盘更新的文件按 mtime 增量补录
            fs.appendFileSync(alphaPath, 'fn gammaFn() {\n  return 3\n}\n');
            const future = new Date(Date.now() + 5000);
            fs.utimesSync(alphaPath, future, future);
            const added = await dbClient.request('workspace/symbol', { query: 'gamma' });
            assert(
                added.length === 1 && added[0].name === 'gammaFn',
                `增量同步失败: ${JSON.stringify(added)}`
            );

            const beta = await dbClient.request('workspace/symbol', { query: 'betaFn' });
            assert(
                beta.length === 1 && beta[0].location.uri === pathToUri(betaPath),
                `beta 位置不对: ${JSON.stringify(beta)}`
            );
        } finally {
            dbClient.dispose();
        }
    });

    function decodeSemanticTokens(data) {
        const tokens = [];
        let line = 0;
        let character = 0;
        for (let i = 0; i < data.length; i += 5) {
            const deltaLine = data[i];
            const deltaChar = data[i + 1];
            line += deltaLine;
            character = deltaLine === 0 ? character + deltaChar : deltaChar;
            tokens.push({
                line,
                character,
                length: data[i + 2],
                type: data[i + 3],
                modifiers: data[i + 4]
            });
        }
        return tokens;
    }

    await testOrSkip('definition/references 复用 AST DB 索引', async () => {
        const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seedlang-lsp-refs-'));
        const libPath = path.join(dbDir, 'lib.seed');
        const mainPath = path.join(dbDir, 'main.seed');
        const otherPath = path.join(dbDir, 'other.seed');
        fs.writeFileSync(libPath, 'fn twiceFn(x) {\n  return x * 2\n}\n');
        fs.writeFileSync(mainPath, 'import "lib"\nprint(twiceFn(2))\n');
        fs.writeFileSync(otherPath, 'import "lib"\nprint(twiceFn(3))\n');

        const { AstStore } = require(path.join(ROOT, 'dist', 'core', 'ast_store.js'));
        const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
        const dbPath = path.join(dbDir, '.seedlang_ast.db');
        const store = AstStore.open(dbPath);
        for (const filePath of [libPath, mainPath, otherPath]) {
            const text = fs.readFileSync(filePath, 'utf8');
            store.save(path.resolve(filePath), text, parse(text));
        }
        store.close();

        const dbClient = new LspClient();
        try {
            await dbClient.request('initialize', {
                processId: null,
                rootUri: pathToUri(dbDir),
                initializationOptions: { astDb: dbPath },
                capabilities: {}
            });
            dbClient.notify('initialized', {});
            // 只打开 main；lib / other 全留在磁盘上，由 DB 提供位置
            dbClient.notify('textDocument/didOpen', {
                textDocument: {
                    uri: pathToUri(mainPath),
                    languageId: 'seedlang',
                    version: 1,
                    text: fs.readFileSync(mainPath, 'utf8')
                }
            });

            const locations = await dbClient.request('textDocument/definition', {
                textDocument: { uri: pathToUri(mainPath) },
                position: { line: 1, character: 6 }
            });
            assert(
                Array.isArray(locations) && locations.length === 1,
                `definition 应返回一个位置: ${JSON.stringify(locations)}`
            );
            assert(locations[0].uri === pathToUri(libPath), `应跳到 lib: ${locations[0].uri}`);
            assert(
                locations[0].range.start.line === 0 && locations[0].range.start.character === 3,
                `声明位置不对: ${JSON.stringify(locations[0].range)}`
            );

            const refs = await dbClient.request('textDocument/references', {
                textDocument: { uri: pathToUri(mainPath) },
                position: { line: 1, character: 6 },
                context: { includeDeclaration: true }
            });
            const uris = new Set(refs.map(item => item.uri));
            assert(
                uris.has(pathToUri(libPath)) && uris.has(pathToUri(mainPath)) && uris.has(pathToUri(otherPath)),
                `引用应覆盖声明与两个 importer: ${JSON.stringify([...uris])}`
            );
        } finally {
            dbClient.dispose();
        }
    });

    await test('符号表记录可脱离 AST 复现引用', async () => {
        const { analyzeDocument } = require(path.join(ROOT, 'dist', 'lsp', 'ast_index.js'));
        const { collectSymbolOccurrences, occurrencesFromRecords } = require(
            path.join(ROOT, 'dist', 'lsp', 'symbol_table.js')
        );
        const source = 'import "lib" as m\nfn use() { return m.twice(1) }\nprint(use())\n';
        const records = collectSymbolOccurrences(analyzeDocument(source));
        assert(
            records.some(record => record.role === 'import' && record.name === 'm' && record.module === 'lib'),
            `缺少 import 记录: ${JSON.stringify(records)}`
        );
        assert(
            records.some(record => record.role === 'declaration' && record.name === 'use'),
            '缺少声明记录'
        );
        assert(
            records.some(record => record.role === 'member' && record.name === 'twice' && record.objectName === 'm'),
            '缺少成员记录'
        );

        const matched = occurrencesFromRecords(records, 'twice', {
            declaration: null,
            moduleRefersTo: moduleName => moduleName === 'lib'
        });
        assert(matched && matched.length === 1 && matched[0].line === 2, `成员过滤失败: ${JSON.stringify(matched)}`);
        const unmatched = occurrencesFromRecords(records, 'twice', {
            declaration: null,
            moduleRefersTo: () => false
        });
        assert(unmatched && unmatched.length === 0, '模块不匹配时不应命中成员访问');
    });

    await test('semanticTokens 标记声明、关键字与成员', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 17 },
            contentChanges: [{ text: 'fn add(a b) {\n  return a + b\n}\nprint(add(1 2))\nobj.extra = 1\n' }]
        });
        const result = await client.request('textDocument/semanticTokens/full', {
            textDocument: { uri: MAIN_URI }
        });
        assert(result && Array.isArray(result.data), '应返回 data');
        assert(result.data.length % 5 === 0, 'data 长度应为 5 的倍数');
        const tokens = decodeSemanticTokens(result.data);

        const keyword = tokens.find(token => token.line === 0 && token.character === 0);
        assert(keyword && keyword.type === 15, `fn 应为 keyword: ${JSON.stringify(keyword)}`);

        const declaration = tokens.find(token => token.line === 0 && token.character === 3);
        assert(
            declaration && declaration.type === 12 && declaration.modifiers === 1,
            `add 应为函数声明: ${JSON.stringify(declaration)}`
        );

        const param = tokens.find(token => token.line === 0 && token.character === 7);
        assert(param && param.type === 7, `a 应为 parameter: ${JSON.stringify(param)}`);

        const property = tokens.find(token => token.line === 4 && token.character === 4);
        assert(property && property.type === 9, `extra 应为 property: ${JSON.stringify(property)}`);

        const number = tokens.find(token => token.line === 4 && token.character === 12);
        assert(number && number.type === 19, `1 应为 number: ${JSON.stringify(number)}`);
    });

    await test('references 跨文件查找并受 includeDeclaration 控制', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 18 },
            contentChanges: [{ text: 'import "lib" { twice }\nprint(twice(2))\ntwice(3)\n' }]
        });
        const withDeclaration = await client.request('textDocument/references', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 6 },
            context: { includeDeclaration: true }
        });
        assert(Array.isArray(withDeclaration), '应返回位置数组');
        assert(withDeclaration.length === 4, `应命中 4 处，实际 ${withDeclaration.length}`);
        assert(
            withDeclaration.some(location => location.uri === LIB_URI),
            '应包含库文件里的声明'
        );

        const withoutDeclaration = await client.request('textDocument/references', {
            textDocument: { uri: MAIN_URI },
            position: { line: 1, character: 6 },
            context: { includeDeclaration: false }
        });
        assert(withoutDeclaration.length === 3, `不含声明应为 3 处，实际 ${withoutDeclaration.length}`);
        assert(
            withoutDeclaration.every(location => location.uri !== LIB_URI),
            '不含声明时不应返回库文件'
        );
    });

    await test('documentHighlight 区分读写', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 19 },
            contentChanges: [{ text: 'let counter = 0\ncounter = counter + 1\nprint(counter)\n' }]
        });
        const highlights = await client.request('textDocument/documentHighlight', {
            textDocument: { uri: MAIN_URI },
            position: { line: 0, character: 4 }
        });
        assert(Array.isArray(highlights) && highlights.length === 4, `应有 4 处高亮: ${JSON.stringify(highlights)}`);
        const kinds = highlights.map(item => item.kind);
        assert(JSON.stringify(kinds) === JSON.stringify([3, 3, 1, 1]), `读写类型不对: ${kinds}`);
    });

    await test('静态诊断：未使用声明、重复声明、未使用 import', async () => {
        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 20 },
            contentChanges: [{
                text: 'import "lib" { twice }\nfn used() { return 1 }\nfn unusedFn() { return 2 }\nlet unusedVar = 3\nfn dup() { return 1 }\nfn dup() { return 2 }\nprint(used())\n'
            }]
        });
        const note = await client.waitForNotification(
            'textDocument/publishDiagnostics',
            message => message.params.uri === MAIN_URI
        );
        const messages = note.params.diagnostics.map(item => item.message);
        assert(messages.some(message => message.includes('未被引用的顶层声明 unusedFn')), `缺少 unusedFn: ${messages}`);
        assert(messages.some(message => message.includes('未被引用的顶层声明 unusedVar')), `缺少 unusedVar: ${messages}`);
        assert(messages.some(message => message.includes('重复的顶层声明 dup')), `缺少重复声明: ${messages}`);
        assert(messages.some(message => message.includes('导入的 twice 未使用')), `缺少未使用 import: ${messages}`);
        assert(!messages.some(message => message.includes('未被引用的顶层声明 used')), 'used 被误报');
        assert(!messages.some(message => message.includes('未被引用的顶层声明 dup')), '重复声明不应再报未使用');
    });

    await test('被 import 的文件不报未使用声明', async () => {
        const libSource = 'fn twice(x) {\n  return x * 2\n}\n';
        client.notify('textDocument/didOpen', {
            textDocument: { uri: LIB_URI, languageId: 'seedlang', version: 1, text: libSource }
        });
        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 21 },
            contentChanges: [{ text: 'import "lib"\nprint(twice(1))\n' }]
        });
        // 先等这次发布落地，避免下面误取到它的（空）诊断
        await client.waitForNotification(
            'textDocument/publishDiagnostics',
            message => message.params.uri === MAIN_URI
        );

        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: LIB_URI, version: 2 },
            contentChanges: [{ text: libSource }]
        });
        const libNote = await client.waitForNotification(
            'textDocument/publishDiagnostics',
            message => message.params.uri === LIB_URI
        );
        const libMessages = libNote.params.diagnostics.map(item => item.message);
        assert(!libMessages.some(message => message.includes('未被引用')), `模块文件不应报未使用: ${libMessages}`);

        client.clearNotifications();
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 22 },
            contentChanges: [{ text: 'import "lib" { twice }\nimport "lib" as u\nprint(1)\n' }]
        });
        const mainNote = await client.waitForNotification(
            'textDocument/publishDiagnostics',
            message => message.params.uri === MAIN_URI
        );
        const mainMessages = mainNote.params.diagnostics.map(item => item.message);
        assert(mainMessages.some(message => message.includes('导入的 twice 未使用')), `缺少 items 未使用: ${mainMessages}`);
        assert(mainMessages.some(message => message.includes('导入的 u 未使用')), `缺少 alias 未使用: ${mainMessages}`);
    });

    await test('codeAction 删除未使用声明', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 23 },
            contentChanges: [{ text: 'fn unusedFn() {\n  return 1\n}\nprint(1)\n' }]
        });
        const actions = await client.request('textDocument/codeAction', {
            textDocument: { uri: MAIN_URI },
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
            context: { diagnostics: [] }
        });
        assert(Array.isArray(actions) && actions.length === 1, `应返回 1 个修复: ${JSON.stringify(actions)}`);
        assert(actions[0].title.includes('删除未使用声明 unusedFn'), `标题不对: ${actions[0].title}`);
        const edit = actions[0].edit.changes[MAIN_URI][0];
        assert(edit.newText === '', '应为删除');
        assert(edit.range.start.line === 0 && edit.range.end.line === 3, `范围不对: ${JSON.stringify(edit.range)}`);
    });

    await test('codeAction 移除未使用 import 项', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 24 },
            contentChanges: [{ text: 'import "lib" { twice other }\nprint(1)\n' }]
        });
        const actions = await client.request('textDocument/codeAction', {
            textDocument: { uri: MAIN_URI },
            range: { start: { line: 0, character: 15 }, end: { line: 0, character: 20 } },
            context: { diagnostics: [] }
        });
        assert(Array.isArray(actions) && actions.length === 1, `应只返回 twice 的修复: ${JSON.stringify(actions)}`);
        assert(actions[0].title === '移除 import 项 twice', `标题不对: ${actions[0].title}`);
        const edit = actions[0].edit.changes[MAIN_URI][0];
        assert(
            edit.range.start.character === 14 && edit.range.end.character === 20,
            `范围不对: ${JSON.stringify(edit.range)}`
        );
        assert(edit.newText === '', '应为删除');
    });

    await test('foldingRange 折叠多行语句', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 25 },
            contentChanges: [{
                text: 'class Box {\n  fn size() {\n    return 1\n  }\n}\nfn main() {\n  print(1)\n}\n'
            }]
        });
        const ranges = await client.request('textDocument/foldingRange', {
            textDocument: { uri: MAIN_URI }
        });
        assert(Array.isArray(ranges), `应返回数组: ${JSON.stringify(ranges)}`);
        const has = (start, end) => ranges.some(range => range.startLine === start && range.endLine === end);
        assert(has(0, 4), `缺少类折叠: ${JSON.stringify(ranges)}`);
        assert(has(1, 3), '缺少方法折叠');
        assert(has(5, 7), '缺少函数折叠');
    });

    await test('selectionRange 从 token 逐层扩到文件', async () => {
        client.notify('textDocument/didChange', {
            textDocument: { uri: MAIN_URI, version: 26 },
            contentChanges: [{
                text: 'fn f(x) {\n  if x > 1 {\n    return x\n  }\n  return 0\n}\n'
            }]
        });
        const [selection] = await client.request('textDocument/selectionRange', {
            textDocument: { uri: MAIN_URI },
            positions: [{ line: 2, character: 11 }]
        });
        assert(selection && selection.range, '应返回选区');
        assert(selection.range.start.line === 2, `最内层应命中 token: ${JSON.stringify(selection.range)}`);

        const chain = [];
        for (let cursor = selection; cursor; cursor = cursor.parent) chain.push(cursor.range);
        assert(
            chain.some(range => range.start.line === 1 && range.end.line === 3),
            `链中应包含 if 块: ${JSON.stringify(chain)}`
        );
        assert(chain.some(range => range.start.line === 0 && range.end.line === 5), '链中应包含函数');
        assert(chain.length >= 3, `链太短: ${chain.length}`);
    });

    client.dispose();

    console.log('');
    console.log(`Passed: ${passed}`);
    console.log(`Failed: ${failed}`);
    if (skipped > 0) console.log(`Skipped: ${skipped} (no-sqlite)`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
    console.log(`[FAIL] LSP 会话异常: ${error.message}`);
    console.log('');
    console.log(`Passed: ${passed}`);
    console.log(`Failed: ${failed + 1}`);
    process.exit(1);
});
