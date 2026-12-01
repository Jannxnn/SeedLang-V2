// SeedLang AST DB 回归测试
//
// 覆盖：AST↔行模型往返、跨版本稳定身份、diff、按地址 patch、三方 merge（含冲突标记）、
// CLC 代码生成缓存。
//
// 依赖 Node 22.5+ 的内置 node:sqlite。
// 跳过时**必须带原因码** `[SKIP:no-sqlite]`：套件靠它判断这次跳过是不是环境缺失。
// 裸 `[SKIP]` 会被 test-suite 视为"不知道为什么不跑"，在声明了 skipReasons 的用例上直接算失败。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let sqliteAvailable = true;
try {
    require('node:sqlite');
} catch (error) {
    sqliteAvailable = false;
}

if (!sqliteAvailable) {
    console.log(`[SKIP:no-sqlite] node:sqlite unavailable (requires Node >= 22.5, current ${process.version})`);
    process.exit(0);
}

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
const { AstStore, astToRows, rowsToAst } = require(path.join(ROOT, 'dist', 'core', 'ast_store.js'));
const { printProgram } = require(path.join(ROOT, 'dist', 'core', 'ast_printer.js'));
const { clcCacheKey, jsCacheKey, getCompilerFingerprint } = require(path.join(ROOT, 'dist', 'core', 'compile_cache.js'));
const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));

console.log('='.repeat(60));
console.log('  AST DB / Patch / Merge Tests');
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

/** 结构比较：忽略 line/column 与 undefined 值，Map 也参与比较，键序归一化 */
function normalize(value) {
    if (value instanceof Map) {
        const out = {};
        for (const [key, item] of value) out[String(key)] = normalize(item);
        return { __map: out };
    }
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value).sort()) {
            if (key === 'line' || key === 'column' || key === 'endLine' || key === 'endColumn') continue;
            if (value[key] === undefined) continue;
            out[key] = normalize(value[key]);
        }
        return out;
    }
    return value;
}

function canonical(value) {
    return JSON.stringify(normalize(value));
}

function run(program) {
    const interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter.interpret(program);
    return interpreter.getOutput();
}

const dbPath = path.join(os.tmpdir(), `seedlang-ast-test-${process.pid}-${Date.now()}.db`);
const store = AstStore.open(dbPath);

try {
    // ---------- 行模型 ----------
    test('AST → 行 → AST 往返一致', () => {
        const source = 'fn add(a b) { return a + b }\nprint(add(1 2))\n';
        const ast = parse(source);
        const restored = rowsToAst(astToRows(ast));
        assert(canonical(ast) === canonical(restored), '行模型往返结构不一致');
    });

    test('打印 → 重新解析 结构一致（含对象字面量）', () => {
        const source = [
            'class Point {',
            '  fn init(x y) {',
            '    this.x = x',
            '    this.y = y',
            '  }',
            '}',
            'p = { name: "A" age: 1 }',
            'if p.age > 0 {',
            '  print(p.name)',
            '}',
            ''
        ].join('\n');
        const ast = parse(source);
        const reprinted = parse(printProgram(ast));
        assert(canonical(ast) === canonical(reprinted), '打印往返结构不一致');
    });

    // ---------- 持久化与稳定身份 ----------
    const v1Source = 'print("a")\nprint("b")\n';
    const v2Source = 'print("a")\nprint("c")\n';
    const v1 = store.save('stable.seed', v1Source, parse(v1Source));
    const v2 = store.save('stable.seed', v2Source, parse(v2Source), { baseFileId: v1.fileId });

    test('save → load 往返一致', () => {
        assert(canonical(store.load(v1.fileId)) === canonical(parse(v1Source)), 'load 结果与源码不一致');
    });

    test('未改动节点沿用稳定身份', () => {
        assert(v2.stableCreated === 0, `期望新增身份 0，实际 ${v2.stableCreated}`);
        assert(v2.stableReused === v2.nodeCount, '期望全部身份复用');
    });

    test('改动节点保持同一地址', () => {
        const before = store.loadVersionRows(v1.fileId).filter(row => row.kind === 'TextLiteral');
        const after = store.loadVersionRows(v2.fileId).filter(row => row.kind === 'TextLiteral');
        const target = before.find(row => JSON.parse(row.payload).value === 'b');
        const changed = after.find(row => JSON.parse(row.payload).value === 'c');
        assert(target && changed, '找不到目标字面量');
        assert(target.stableId === changed.stableId, '修改后稳定身份发生了变化');
    });

    test('diff 按身份对齐并识别改动', () => {
        const diff = store.diff(v1.fileId, v2.fileId);
        assert(diff.added === 0 && diff.removed === 0, `期望 0 新增/删除，实际 ${diff.added}/${diff.removed}`);
        assert(diff.changed > 0, '期望至少 1 个改动节点');
        assert(diff.unchanged >= 4, '期望未改动节点被识别');
    });

    // ---------- 按地址 patch ----------
    const literal = store
        .loadVersionRows(v1.fileId)
        .find(row => row.kind === 'TextLiteral' && JSON.parse(row.payload).value === 'a');
    const patchResult = store.patch(v1.fileId, literal.stableId, '"patched"');

    test('patch 按地址替换并更新源码', () => {
        assert(patchResult.source.includes('"patched"'), '补丁后的源码缺少新字面量');
        assert(patchResult.replacedStableId === literal.stableId, '被替换地址发生变化');
        assert(patchResult.addedStableIds.length === 0 && patchResult.removedStableIds.length === 0, '字面量替换不应新增/移除身份');
    });

    test('patch 后旧地址仍指向同一节点', () => {
        const row = store.nodeByAddress(patchResult.fileId, literal.stableId);
        assert(row && row.kind === 'TextLiteral', '地址在新版本中丢失');
        assert(JSON.parse(String(row.payload)).value === 'patched', '地址指向的内容未更新');
    });

    test('patch 拒绝不可赋值的 Assignment.target', () => {
        const guardSource = 'x = 1\n';
        const guardSaved = store.save('guard.seed', guardSource, parse(guardSource));
        const assign = store
            .loadVersionRows(guardSaved.fileId)
            .find(row => row.kind === 'Identifier' && row.slot === 'target');
        assert(assign, '找不到赋值目标 Identifier');
        let threw = false;
        try {
            store.patch(guardSaved.fileId, assign.stableId, 'x + 1');
        } catch (error) {
            threw = /Assignment\.target/.test(error.message);
        }
        assert(threw, '期望抛出 Assignment.target 约束错误');
    });

    // ---------- 三方 merge ----------
    const saveTrio = (key, base, ours, theirs) => {
        const baseSaved = store.save(key, base, parse(base));
        const oursSaved = store.save(key, ours, parse(ours), { baseFileId: baseSaved.fileId });
        const theirsSaved = store.save(key, theirs, parse(theirs), { baseFileId: baseSaved.fileId });
        return store.merge(baseSaved.fileId, oursSaved.fileId, theirsSaved.fileId);
    };

    test('merge 合并两侧不同改动', () => {
        const merged = saveTrio(
            'clean.seed',
            'x = 1\nprint(x)\n',
            'x = 2\nprint(x)\n',
            'x = 1\nprint(x)\nprint("theirs")\n'
        );
        assert(merged.conflicts.length === 0, `期望 0 冲突，实际 ${merged.conflicts.length}`);
        const output = run(merged.program);
        assert(JSON.stringify(output) === JSON.stringify(['2', 'theirs']), `合并执行结果异常: ${output.join(',')}`);
    });

    test('merge 冲突生成可执行的标记源码', () => {
        const merged = saveTrio('conflict.seed', 'print("a")\n', 'print("ours")\n', 'print("theirs")\n');
        assert(merged.conflicts.length === 1, `期望 1 处冲突，实际 ${merged.conflicts.length}`);
        assert(merged.markedSource.includes('<<<<<<<'), '缺少冲突起始标记');
        assert(merged.markedSource.includes('// print("theirs")'), 'theirs 侧应被注释');
        const output = run(parse(merged.markedSource));
        assert(JSON.stringify(output) === JSON.stringify(['ours']), '带标记源码应按 ours 执行');
    });

    test('merge 去重两侧相同新增', () => {
        const merged = saveTrio('dup.seed', 'print(1)\n', 'print(1)\nprint(2)\n', 'print(1)\nprint(2) \n');
        assert(merged.conflicts.length === 0, '期望无冲突');
        const output = run(merged.program);
        assert(JSON.stringify(output) === JSON.stringify(['1', '2']), `重复新增未去重: ${output.join(',')}`);
    });

    // ---------- CLC 缓存 ----------
    test('编译器指纹可用于缓存失效', () => {
        const fp = getCompilerFingerprint();
        assert(typeof fp === 'string' && fp.length >= 32, `编译器指纹异常: ${fp}`);
        const a = fp;
        const b = getCompilerFingerprint();
        assert(a === b, '同一编译器版本的指纹必须稳定');
    });

    test('CLC 缓存键对选项敏感、对相同输入稳定', () => {
        const program = parse('print("cache")\n');
        const a = clcCacheKey(program, { sourcePath: 'a.seed', parallel: true });
        const b = clcCacheKey(parse('print("cache")\n'), { sourcePath: 'a.seed', parallel: true });
        const c = clcCacheKey(program, { sourcePath: 'a.seed', parallel: false });
        assert(a === b, '相同输入应产生相同键');
        assert(a !== c, '不同代码生成选项应产生不同键');
    });

    test('CLC 缓存可写入并读回', () => {
        const key = clcCacheKey(parse('print(1)\n'), { sourcePath: 'cache.seed' });
        store.putClcCache(key, 'cache.seed', 'int main() { return 0; }');
        const cached = store.getClcCache(key);
        assert(cached === 'int main() { return 0; }', '缓存读回内容不一致');
        const stats = store.clcCacheStats();
        assert(stats.entries === 1 && stats.bytes > 0, '缓存统计异常');
    });

    test('JS 缓存键对选项敏感、对相同输入稳定', () => {
        const a = jsCacheKey('print(1)\n', { minify: true });
        const b = jsCacheKey('print(1)\n', { minify: true });
        const c = jsCacheKey('print(1)\n', { minify: false });
        assert(a === b, '相同输入应产生相同键');
        assert(a !== c, '不同代码生成选项应产生不同键');
    });

    test('JS 缓存可写入并读回', () => {
        const key = jsCacheKey('print(2)\n', {});
        store.putJsCache(key, 'js.seed', 'console.log(2);');
        const cached = store.getJsCache(key);
        assert(cached === 'console.log(2);', 'JS 缓存读回内容不一致');
        const stats = store.jsCacheStats();
        assert(stats.entries === 1 && stats.bytes > 0, 'JS 缓存统计异常');
    });

    test('JS 函数子树缓存复用未改动函数', () => {
        const { compileToJS } = require(path.join(ROOT, 'dist', 'cli', 'js_compiler.js'));
        const cacheMap = new Map();
        const snippetCache = {
            get: key => cacheMap.get(key) || null,
            put: (key, entry) => cacheMap.set(key, entry)
        };

        const before = 'fn a(x) {\n  return x + 1\n}\nfn b(x) {\n  return x * 2\n}\nprint(a(1))\nprint(b(2))\n';
        const first = compileToJS(before, {}, snippetCache);
        assert(cacheMap.size === 2, `应缓存 2 个函数，实际 ${cacheMap.size}`);

        const after = 'fn a(x) {\n  return x + 2\n}\nfn b(x) {\n  return x * 2\n}\nprint(a(1))\nprint(b(2))\n';
        let hits = 0;
        const trackingCache = {
            get: key => {
                const entry = cacheMap.get(key);
                if (entry) hits++;
                return entry || null;
            },
            put: (key, entry) => cacheMap.set(key, entry)
        };
        const reused = compileToJS(after, {}, trackingCache);
        assert(hits === 1, `应只命中未改动的 b，实际 ${hits}`);
        assert(reused === compileToJS(after), '命中缓存的输出应与直接编译一致');

        // 位置元数据不参与键：整体加空行不应让缓存失效
        hits = 0;
        const shifted = `\n\n${before}`;
        const shiftedOut = compileToJS(shifted, {}, trackingCache);
        assert(hits === 2, `改行号不应失效，实际命中 ${hits}`);
        assert(shiftedOut === compileToJS(shifted), '行号偏移后输出应一致');

        // 片段依赖的运行时 helper 要随片段一起恢复
        const helperSource = 'fn count(x) {\n  return len(x)\n}\nprint(count([1 2 3]))\n';
        const helperMap = new Map();
        const helperCache = {
            get: key => helperMap.get(key) || null,
            put: (key, entry) => helperMap.set(key, entry)
        };
        const helperFirst = compileToJS(helperSource, {}, helperCache);
        assert(helperFirst.includes('function __len__('), '首次编译应带 len helper');
        const hitOnlyCache = {
            get: key => helperMap.get(key) || null,
            put: () => {
                throw new Error('不应重新生成函数');
            }
        };
        const helperSecond = compileToJS(helperSource, {}, hitOnlyCache);
        assert(helperSecond === helperFirst, 'helper 片段复用后输出应一致');
        assert(first.length === compileToJS(before).length, '首次输出应与无缓存一致');
    });

    test('相同内容的新路径继承稳定身份（改名/复制）', () => {
        const source = 'print("rename")\n';
        const first = store.save('rename_a.seed', source, parse(source));
        const second = store.save('rename_b.seed', source, parse(source));
        assert(second.stableCreated === 0, `期望新增身份 0，实际 ${second.stableCreated}`);
        assert(second.stableReused === second.nodeCount, '期望全部身份复用');
        const ids = fileId =>
            store
                .loadVersionRows(fileId)
                .map(row => row.stableId)
                .sort((a, b) => a - b);
        assert(
            JSON.stringify(ids(first.fileId)) === JSON.stringify(ids(second.fileId)),
            '跨文件稳定身份不一致'
        );
    });

    test('显式改名 + 改内容时保持身份', () => {
        const oldSource = 'fn keep() { return 1 }\nprint(keep())\n';
        const newSource = 'fn keep() { return 1 }\nprint(keep())\nprint("added")\n';
        const oldSaved = store.save('move_old.seed', oldSource, parse(oldSource));
        const newSaved = store.save('move_new.seed', newSource, parse(newSource), {
            baseFileId: oldSaved.fileId
        });

        const oldFn = store.loadVersionRows(oldSaved.fileId).find(row => row.kind === 'FunctionDef');
        const newFn = store.loadVersionRows(newSaved.fileId).find(row => row.kind === 'FunctionDef');
        assert(oldFn && newFn, '找不到 FunctionDef');
        assert(oldFn.stableId === newFn.stableId, '改名后函数地址发生了变化');
        assert(newSaved.stableCreated > 0, '新增语句应分配新身份');
    });

    // ---------- 自动相似度改名（2026-11-19） ----------
    //
    // 新路径没有历史、内容也不与任何文件完全相同时，按结构相似度认领稳定身份。
    // 反例保护优先：小文件、无关文件、多个同样相似的候选都不得自动合并。
    const AUTO_OLD = [
        'fn alpha(x) { return x + 1 }',
        'fn beta(y) { return y * 2 }',
        'fn gamma(z) { return z - 3 }',
        'print(alpha(1))',
        'print(beta(2))',
        'print(gamma(3))',
        ''
    ].join('\n');
    const AUTO_NEW = AUTO_OLD.replace('return x + 1', 'return x + 10');
    const autoOld = store.save('auto_old.seed', AUTO_OLD, parse(AUTO_OLD));
    const autoNew = store.save('auto_new.seed', AUTO_NEW, parse(AUTO_NEW));

    test('自动识别改名 + 小改动并沿用稳定身份', () => {
        assert(autoNew.autoRenamedFrom, '未识别出改名来源');
        assert(autoNew.autoRenamedFrom.fileId === autoOld.fileId, '识别到的来源不对');
        assert(autoNew.stableReused >= 8, `期望大量身份复用，实际 ${autoNew.stableReused}`);
        const oldFns = store.loadVersionRows(autoOld.fileId).filter(row => row.kind === 'FunctionDef');
        const newFns = store.loadVersionRows(autoNew.fileId).filter(row => row.kind === 'FunctionDef');
        const betaOld = oldFns.find(row => JSON.parse(row.payload).name === 'beta');
        const betaNew = newFns.find(row => JSON.parse(row.payload).name === 'beta');
        assert(betaOld && betaNew && betaOld.stableId === betaNew.stableId, '未改动函数的地址未延续');
    });

    test('多个同样相似的候选时不自动合并（反例保护）', () => {
        const base = AUTO_OLD + 'print("x")\nprint("y")\n';
        const a = store.save('amb_a.seed', base, parse(base));
        const b = store.save('amb_b.seed', base, parse(base));
        assert(a.fileId !== b.fileId, '两个路径应各自有版本');
        const changed = base.replace('return y * 2', 'return y * 20');
        const c = store.save('amb_c.seed', changed, parse(changed));
        assert(!c.autoRenamedFrom, `歧义时不应自动认领身份: ${JSON.stringify(c.autoRenamedFrom)}`);
    });

    test('无关文件不误合并', () => {
        const unrelatedA = 'fn one() { return 1 }\nprint(one())\n';
        store.save('unrel_a.seed', unrelatedA, parse(unrelatedA));
        const unrelatedB = 'class Q {\n  fn init() { this.v = 9 }\n  fn get() { return this.v }\n}\nq = Q()\nprint(q.get())\n';
        const savedB = store.save('unrel_b.seed', unrelatedB, parse(unrelatedB));
        assert(!savedB.autoRenamedFrom, `无关文件不应合并: ${JSON.stringify(savedB.autoRenamedFrom)}`);
    });

    test('小文件不参与自动改名', () => {
        store.save('tiny_a.seed', 'print(1)\n', parse('print(1)\n'));
        const tinyB = store.save('tiny_b.seed', 'print(2)\n', parse('print(2)\n'));
        assert(!tinyB.autoRenamedFrom, '小文件不应自动合并');
    });

    test('autoRename:false 关闭自动识别', () => {
        const src = AUTO_OLD.replace('return z - 3', 'return z - 30');
        const saved = store.save('auto_off.seed', src, parse(src), { autoRename: false });
        assert(!saved.autoRenamedFrom, '显式关闭时不应自动识别');
        assert(saved.stableCreated > 0, '关闭后应分配全新身份');
    });

    // ---------- 工作区索引 ----------
    test('语句结束位置落库并在读回后保留', () => {
        const source = 'fn span(x) {\n  if x > 1 {\n    return x\n  }\n  return 0\n}\nprint(span(2))\n';
        const saved = store.save('ws_span.seed', source, parse(source));
        const reloaded = store.load(saved.fileId);
        const fn = reloaded.statements[0];
        assert(fn.endLine === 6 && fn.endColumn === 2, `fn 结束位置不对: ${fn.endLine}:${fn.endColumn}`);
        assert(fn.body[0].endLine === 4, `if 结束行不对: ${fn.body[0].endLine}`);
        assert(reloaded.statements[1].line === 7, '表达式语句应带行号');
    });

    test('listFiles 每个路径只返回最新版本', () => {
        const first = store.save('ws_scan.seed', 'print(1)\n', parse('print(1)\n'));
        store.save('ws_scan.seed', 'print(2)\n', parse('print(2)\n'));
        const latest = store
            .listFiles()
            .filter(info => info.path.endsWith('ws_scan.seed'));
        const versions = store
            .listFiles({ allVersions: true })
            .filter(info => info.path.endsWith('ws_scan.seed'));
        assert(versions.length === 2, `应有 2 个版本，实际 ${versions.length}`);
        assert(latest.length === 1, `最新版应只有 1 条，实际 ${latest.length}`);
        assert(latest[0].latest === true && latest[0].fileId !== first.fileId, '应指向最新版本');
    });

    test('findByKind 跨文件返回地址', () => {
        const a = store.save('ws_a.seed', 'fn alpha() { return 1 }\n', parse('fn alpha() { return 1 }\n'));
        store.save('ws_b.seed', 'fn beta() { return 2 }\n', parse('fn beta() { return 2 }\n'));
        const hits = store
            .findByKind('FunctionDef')
            .filter(hit => hit.path.endsWith('ws_a.seed') || hit.path.endsWith('ws_b.seed'));
        assert(hits.length === 2, `应命中 2 个函数，实际 ${hits.length}`);
        const alpha = hits.find(hit => hit.path.endsWith('ws_a.seed'));
        assert(alpha.address === 'Program/statements[0]', `地址不对: ${alpha.address}`);
        assert(alpha.line === 1, `行号不对: ${alpha.line}`);
        assert(alpha.fileId === a.fileId, 'fileId 不对');
    });

    test('findByName 精确匹配 payload 字符串', () => {
        const source = 'fn uniqueName() { return 1 }\nprint(uniqueName())\n';
        store.save('ws_name.seed', source, parse(source));
        const hits = store.findByName('uniqueName').filter(hit => hit.path.endsWith('ws_name.seed'));
        assert(hits.length === 2, `应命中声明与调用，实际 ${hits.length}`);
        const call = hits.find(hit => hit.address.endsWith('/callee'));
        assert(
            call && call.address === 'Program/statements[1]/target/args[0]/callee',
            `调用地址不对: ${call && call.address}`
        );
        const miss = store.findByName('uniqueNameX').filter(hit => hit.path.endsWith('ws_name.seed'));
        assert(miss.length === 0, '不应模糊命中');
    });

    test('save 记录顶层声明位置（名称列）', () => {
        const source = 'fn alpha(x) {\n  return x\n}\nlet beta = 1\n';
        store.save('decl_sites.seed', source, parse(source));
        const alpha = store.findDeclarationSite('decl_sites.seed', 'alpha');
        assert(alpha && alpha.line === 1 && alpha.column === 4, `alpha 位置不对: ${JSON.stringify(alpha)}`);
        assert(alpha.kind === 'FunctionDef', `kind 不对: ${alpha.kind}`);
        const beta = store.findDeclarationSite('decl_sites.seed', 'beta');
        assert(beta && beta.line === 4 && beta.column === 5, `beta 位置不对: ${JSON.stringify(beta)}`);
        assert(store.findDeclarationSite('decl_sites.seed', 'missing') === null, '不存在的名字应返回 null');
    });

    test('findModuleImports 返回 import 边', () => {
        const source = 'import "lib"\nimport "other" as o\nprint(o.value)\n';
        store.save('imp_edges.seed', source, parse(source));
        const edges = store
            .findModuleImports()
            .filter(record => record.path.endsWith('imp_edges.seed'));
        assert(edges.length === 2, `应返回 2 条 import，实际 ${edges.length}`);
        assert(
            edges.some(record => record.module === 'lib') && edges.some(record => record.module === 'other'),
            `模块名不对: ${JSON.stringify(edges)}`
        );
    });

    test('符号表落库：声明 / import / 成员访问', () => {
        const { AstDbIndex } = require(path.join(ROOT, 'dist', 'lsp', 'ast_db.js'));
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-ast-symbols-'));
        const filePath = path.join(dir, 'sym_seed.seed');
        const source = 'import "lib" as m\nfn use() { return m.twice(1) }\nprint(use())\n';
        fs.writeFileSync(filePath, source);
        const dbPath = path.join(dir, 'ast.db');
        AstStore.open(dbPath).close();

        const db = AstDbIndex.open(dbPath);
        db.sync([filePath]);
        const useRecords = db.symbolRecords(filePath, 'use');
        assert(useRecords && useRecords.length === 2, `use 应命中声明与调用: ${JSON.stringify(useRecords)}`);
        assert(
            useRecords.some(record => record.role === 'declaration' && record.write === true),
            '应记录声明角色'
        );
        const twice = db.symbolRecords(filePath, 'twice');
        assert(
            twice && twice.length === 1 && twice[0].role === 'member' && twice[0].objectName === 'm',
            `成员记录不对: ${JSON.stringify(twice)}`
        );
        const alias = db.symbolRecords(filePath, 'm');
        assert(
            alias && alias.some(record => record.role === 'import' && record.module === 'lib' && record.alias === 'm'),
            `import 记录不对: ${JSON.stringify(alias)}`
        );
        const missing = db.symbolRecords(filePath, 'missing');
        assert(missing && missing.length === 0, '不存在的名字应返回空');
        db.close();
    });

    test('findDeclarations 取声明名并支持子串过滤', () => {
        const source = 'fn declAlpha() { return 1 }\nlet declBeta = 2\n';
        store.save('ws_decl.seed', source, parse(source));
        const kinds = ['FunctionDef', 'VarDecl'];
        const all = store
            .findDeclarations(kinds)
            .filter(hit => hit.path.endsWith('ws_decl.seed'));
        assert(all.length === 2, `应命中 2 个声明，实际 ${all.length}`);
        assert(
            all.some(hit => hit.name === 'declAlpha') && all.some(hit => hit.name === 'declBeta'),
            `声明名不对: ${JSON.stringify(all.map(hit => hit.name))}`
        );
        assert(
            all.every(hit => hit.endLine !== null && hit.endColumn !== null),
            '声明应带结束位置'
        );
        const narrowed = store
            .findDeclarations(kinds, { match: 'beta' })
            .filter(hit => hit.path.endsWith('ws_decl.seed'));
        assert(narrowed.length === 1 && narrowed[0].name === 'declBeta', '子串过滤不对');
    });

    test('--index 目录模式索引所有 .seed', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-ast-index-'));
        fs.writeFileSync(path.join(dir, 'one.seed'), 'fn one() { return 1 }\nprint(one())\n');
        fs.writeFileSync(path.join(dir, 'two.seed'), 'print(2)\n');
        const dbPath = path.join(dir, 'ast.db');
        const runCli = args =>
            spawnSync(process.execPath, [path.join(ROOT, 'tools', 'ast-db.js'), ...args], { encoding: 'utf8' });

        const first = runCli(['--index', dir, '--db', dbPath]);
        assert(first.status === 0, `索引失败: ${first.stderr}`);
        assert(first.stdout.includes('新增/更新 2'), `输出异常: ${first.stdout}`);

        const second = runCli(['--index', dir, '--db', dbPath]);
        assert(second.status === 0, `重复索引失败: ${second.stderr}`);
        assert(second.stdout.includes('内容未变 2'), `重复索引应复用版本: ${second.stdout}`);

        const listed = runCli(['--files', '--db', dbPath]);
        assert(listed.status === 0 && listed.stdout.includes('已索引文件 (2)'), `--files 输出异常: ${listed.stdout}`);

        const byKind = runCli(['--find-kind', 'FunctionDef', '--db', dbPath]);
        assert(byKind.status === 0 && byKind.stdout.includes('Program/statements[0]'), `--find-kind 输出异常: ${byKind.stdout}`);

        const byName = runCli(['--find-name', 'one', '--db', dbPath]);
        assert(byName.status === 0 && byName.stdout.includes('共 2 处'), `--find-name 应命中声明与调用: ${byName.stdout}`);
    });
} finally {
    store.close();
}

console.log('');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
