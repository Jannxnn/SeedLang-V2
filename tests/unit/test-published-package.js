// 发布包可用性测试：以**真实用户方式**验证安装后的第一条命令
//
// 背景：此前的缺陷全部集中在这里——`files` 里缺 `tools/clc/sl_runtime.h` 会让
// `dist/cli/clc_runtime.js` 在**模块加载期**抛错，于是安装后 `seedlang <任何文件>`
// 直接崩溃；缺 `src/runtime` 则让 `--vm` 崩。这些缺陷能长期存在，是因为
// **没有任何测试按真实用户路径跑过**：既有测试全部用
// `node <repo>/dist/cli.js` 这种开发者用法，绕开了打包/安装环节。
//
// 本测试补上这一环：npm pack -> 安装到临时目录 -> 通过 bin 垫片执行命令。
// 它验证的正是 README「快速开始」里那几条命令。
//
// 环境要求：需要可用的 npm。若 npm 不可用或离线，测试自行跳过（不误报为失败）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

console.log('='.repeat(60));
console.log('  Published Package Usability Tests');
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

/**
 * 子进程执行。
 * 默认 shell:false —— 直接 spawn 可执行文件，不经过命令行解析，
 * 因此含空格的绝对路径（本机 process.execPath 就含空格）不需要引号，也不会被 shell 吃掉反斜杠。
 *
 * 只有 npm / npx 这类在 Windows 上需要解析 .cmd 垫片的命令才走 shell:true；
 * 此时**不要**传含空格的路径（早期版本在这里踩过两次坑：漏引号、以及 shell 吞反斜杠，
 * 两次都表现为"产物不可运行"的假失败）。
 */
function run(cmd, args, opts = {}) {
    const { shell = false, ...rest } = opts;
    // 显式 stdio（stdin ignore）：默认三通道全管道在部分环境（ConPTY 沙箱）会 EBUSY
    const r = spawnSync(cmd, args, {
        encoding: 'utf8',
        timeout: 300000,
        shell,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...rest,
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error ? String(r.error.message) : '' };
}

/** npm / npx 需要 shell 以便在 Windows 解析 .cmd */
function runNpm(cmd, args, opts = {}) {
    return run(cmd, args, { ...opts, shell: process.platform === 'win32' });
}

function npmAvailable() {
    const r = runNpm('npm', ['--version'], { timeout: 60000 });
    return r.status === 0 && /\d/.test(r.stdout);
}

if (!npmAvailable()) {
    console.log('[SKIP] npm 不可用，跳过发布包测试');
    console.log('-'.repeat(60));
    console.log('  Results: 0 passed, 0 failed, 1 skipped');
    console.log('-'.repeat(60));
    process.exit(0);
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-pkg-test-'));
const env = { ...process.env, npm_config_cache: path.join(stage, '_npmcache') };
let tarball = null;
let consumer = null;
let installed = false;

// ---------- 打包 ----------
test('npm pack succeeds', () => {
    const packDir = path.join(stage, 'pack');
    fs.mkdirSync(packDir, { recursive: true });
    const r = runNpm('npm', ['pack', '--pack-destination', packDir], { cwd: ROOT, env });
    if (r.status !== 0) return `npm pack failed: ${(r.stderr || r.stdout).slice(-200)}`;
    const f = fs.readdirSync(packDir).find((x) => x.endsWith('.tgz'));
    if (!f) return 'no .tgz produced';
    tarball = path.join(packDir, f);
    return true;
});

// ---------- 安装 ----------
test('npm install <tgz> succeeds', () => {
    if (!tarball) return 'no tarball from previous step';
    consumer = path.join(stage, 'consumer');
    fs.mkdirSync(consumer, { recursive: true });
    fs.writeFileSync(path.join(consumer, 'package.json'),
        JSON.stringify({ name: 'consumer', version: '1.0.0', private: true }, null, 2), 'utf8');
    // 离线时不要重试三次（默认 2 次重试 × 60s 超时会顶到套件 300s 超时）：
    // 一次快速失败后由下面的网络错误分支自跳过。
    const r = runNpm('npm', ['install', tarball, '--no-audit', '--no-fund', '--fetch-retries=0', '--fetch-timeout=15000'], { cwd: consumer, env });
    if (r.status !== 0) {
        const out = `${r.stderr || ''}${r.stdout || ''}`;
        // 离线环境（registry 不可达）按文件头约定自跳过，不误报为缺陷：
        // 安装 tarball 仍需要拉取 package.json 里的运行时依赖。
        if (/ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|network/i.test(out)) {
            console.log('[SKIP] 无法访问 npm registry（离线），跳过发布包安装检查');
            fs.rmSync(stage, { recursive: true, force: true });
            process.exit(0);
        }
        return `npm install failed: ${out.slice(-200)}`;
    }
    installed = true;
    return true;
});

// ---------- 关键：安装后 CLI 能启动 ----------
test('installed CLI starts (--help)', () => {
    if (!installed) return 'not installed';
    const r = runNpm('npx', ['--no-install', 'seedlang', '--help'], { cwd: consumer, env });
    // 此前的缺陷正是"模块加载期抛错"，表现为任意命令都崩
    if (r.status !== 0) {
        const err = (r.stderr || '').split('\n').filter((l) => /Error/.test(l))[0] || '';
        return `exit ${r.status} ${err.slice(0, 160)}`;
    }
    if (!/SeedLang/.test(r.stdout)) return 'help output missing';
    return true;
});

// ---------- README 快速开始第一条命令 ----------
test('README quickstart: seedlang hello.seed runs', () => {
    if (!installed) return 'not installed';
    fs.writeFileSync(path.join(consumer, 'hello.seed'), 'print("Hello World")\n', 'utf8');
    const r = runNpm('npx', ['--no-install', 'seedlang', 'hello.seed'], { cwd: consumer, env });
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(-160)}`;
    if (!r.stdout.includes('Hello World')) return `unexpected output: ${JSON.stringify(r.stdout.slice(-120))}`;
    return true;
});

// ---------- --vm 需要 src/runtime 被一起打包 ----------
test('package ships src/runtime so --vm works', () => {
    if (!installed) return 'not installed';
    const r = runNpm('npx', ['--no-install', 'seedlang', '--vm', 'hello.seed'], { cwd: consumer, env });
    if (r.status !== 0) return `exit ${r.status}: ${(r.stderr || '').slice(-160)}`;
    if (!r.stdout.includes('Hello World')) return `unexpected output: ${JSON.stringify(r.stdout.slice(-120))}`;
    return true;
});

// ---------- 编译产物可运行 ----------
test('--compile output is runnable JavaScript', () => {
    if (!installed) return 'not installed';
    const r = runNpm('npx', ['--no-install', 'seedlang', '--compile', 'hello.seed', '-o', 'out.js'], { cwd: consumer, env });
    if (r.status !== 0) return `compile failed: ${(r.stderr || '').slice(-160)}`;
    const outFile = path.join(consumer, 'out.js');
    if (!fs.existsSync(outFile)) return 'out.js not produced';
    // execPath 含空格，必须让 run() 负责加引号
    const rr = run(process.execPath, [outFile], { cwd: consumer, shell: false });
    if (rr.status !== 0) return `node out.js failed: ${(rr.stderr || rr.error || '').slice(-160)}`;
    if (!rr.stdout.includes('Hello World')) return `unexpected output ${JSON.stringify(rr.stdout.slice(-60))}`;
    return true;
});

// ---------- 清理 ----------
test('temp stage cleaned up', () => {
    fs.rmSync(stage, { recursive: true, force: true });
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
