// `--format --ast` 回归测试
//
// 守住三件事：
//   1. AST 格式化后的代码仍能被解析，且结构与原代码一致（语义等价）
//   2. 输出是幂等的（再格式化一次字节不变）
//   3. 默认 `--format` 仍然保留注释，AST 模式才丢注释

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));

console.log('='.repeat(60));
console.log('  AST Format Tests');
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

const canonical = value => JSON.stringify(normalize(value));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seedlang-format-'));
const sourcePath = path.join(dir, 'input.seed');
const astPath = path.join(dir, 'ast.seed');
const astPath2 = path.join(dir, 'ast2.seed');
const plainPath = path.join(dir, 'plain.seed');

const source = [
    '// 注释应当只在 AST 模式下丢失',
    'class Box {',
    '  fn init(value) {',
    '    this.value = value',
    '  }',
    '}',
    'fn total(items) {',
    '  sum = 0',
    '  for i in items {',
    '    sum = sum + i',
    '  }',
    '  return sum',
    '}',
    'b = Box("x")',
    'data = { name: "seed" count: 3 }',
    'if data.count > 1 {',
    '  print(data.name)',
    '}',
    'print(total([1, 2, 3]))',
    ''
].join('\n');

fs.writeFileSync(sourcePath, source);

function cli(args) {
    return spawnSync(process.execPath, [path.join(ROOT, 'dist', 'cli.js'), ...args], {
        encoding: 'utf8'
    });
}

const astRun = cli(['--format', '--ast', sourcePath, '-o', astPath]);

test('--format --ast 执行成功', () => {
    assert(astRun.status === 0, `exit ${astRun.status}: ${astRun.stderr}`);
    assert(fs.existsSync(astPath), '未生成输出文件');
});

test('AST 格式化保持语义等价', () => {
    const formatted = fs.readFileSync(astPath, 'utf8');
    assert(!formatted.includes('//'), 'AST 模式应丢弃注释');
    assert(canonical(parse(formatted)) === canonical(parse(source)), '格式化前后 AST 结构不一致');
});

test('AST 格式化幂等', () => {
    const second = cli(['--format', '--ast', astPath, '-o', astPath2]);
    assert(second.status === 0, `第二次格式化失败: ${second.stderr}`);
    assert(
        fs.readFileSync(astPath, 'utf8') === fs.readFileSync(astPath2, 'utf8'),
        '两次格式化结果不一致'
    );
});

test('默认 --format 保留注释', () => {
    const plain = cli(['--format', sourcePath, '-o', plainPath]);
    assert(plain.status === 0, `默认格式化失败: ${plain.stderr}`);
    assert(fs.readFileSync(plainPath, 'utf8').includes('//'), '默认格式化不应丢注释');
});

console.log('');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
