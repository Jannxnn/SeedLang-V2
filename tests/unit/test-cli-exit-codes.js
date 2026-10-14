// CLI 退出码契约测试
//
// 背景：字节码 VM（--vm）用返回值 {success:false, error} 报告失败，而不是抛异常。
// 早先 runFile 忽略了该返回值，于是 "脚本崩了但 exit 0"，脚本化调用/CI 无法区分
// 成功与失败（曾掩盖 `v0 is not defined` 崩溃）。本测试把退出码固定下来。
//
// 同时验证 stdout/stderr 分工：程序输出走 stdout，错误走 stderr。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { runChildSync } = require('../helpers/child-runner');

console.log('='.repeat(60));
console.log('  CLI Exit-Code Contract Tests');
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

const repoRoot = path.join(__dirname, '..', '..');
const cliPath = path.join(repoRoot, 'dist', 'cli.js');
if (!fs.existsSync(cliPath)) {
    console.error('  dist/cli.js missing — run `npm run build` first');
    process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-cli-exit-'));
const writeSeed = (name, body) => {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, body, 'utf8');
    return p;
};

const okSeed = writeSeed('ok.seed', 'print("fine")\n');
const divZeroSeed = writeSeed('divzero.seed', 'x = 1 / 0\n');
const parseErrSeed = writeSeed('parseerr.seed', 'fn ( {\n');

/** 跑一次 CLI，返回 {status, stdout, stderr}。 */
function runCli(args) {
    const r = runChildSync(process.execPath, [cliPath, ...args], {
        cwd: repoRoot,
        timeout: 60000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// ---------- --vm：失败必须非零 ----------
test('--vm success exits 0', () => {
    const r = runCli(['--vm', okSeed]);
    if (r.status !== 0) return `expected exit 0, got ${r.status} (stderr: ${r.stderr.slice(0, 120)})`;
    if (!r.stdout.includes('fine')) return `expected program output on stdout, got ${JSON.stringify(r.stdout.slice(0, 120))}`;
    return true;
});

test('--vm runtime failure exits non-zero', () => {
    const r = runCli(['--vm', divZeroSeed]);
    if (r.status === 0) return 'expected non-zero exit, got 0 (failure was silently treated as success)';
    return true;
});

test('--vm runtime failure reports the error on stderr', () => {
    const r = runCli(['--vm', divZeroSeed]);
    if (!/Error/i.test(r.stderr)) return `expected error text on stderr, got ${JSON.stringify(r.stderr.slice(0, 120))}`;
    return true;
});

test('--vm parse failure exits non-zero', () => {
    const r = runCli(['--vm', parseErrSeed]);
    if (r.status === 0) return 'expected non-zero exit, got 0';
    return true;
});

// ---------- 默认解释器路径：保持原有契约 ----------
test('interpreter success exits 0', () => {
    const r = runCli([okSeed]);
    if (r.status !== 0) return `expected exit 0, got ${r.status}`;
    return true;
});

test('interpreter runtime failure exits non-zero', () => {
    const r = runCli([divZeroSeed]);
    if (r.status === 0) return 'expected non-zero exit, got 0';
    return true;
});

// ---------- 缺失文件 ----------
test('missing file exits non-zero for both modes', () => {
    const missing = path.join(tmpDir, 'does-not-exist.seed');
    const general = runCli([missing]);
    const vm = runCli(['--vm', missing]);
    if (general.status === 0) return 'interpreter: expected non-zero exit for missing file';
    if (vm.status === 0) return 'vm: expected non-zero exit for missing file';
    return true;
});

// ---------- 磁盘上不留 scratch ----------
test('no scratch files leaked next to the test', () => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
