#!/usr/bin/env node
/**
 * CLC 不动点门禁（套件入口，零二进制依赖）。
 *
 * 真正的实现在 `tools/verify-clc-fixedpoint.js`；这里只做三件事：
 *   1. 探测本机有没有**真能编译**的 C 编译器（没有就 [SKIP]，不误报回归）；
 *   2. 调工具，把它的输出透传出来；
 *   3. 只发一个 [PASS] / [FAIL] 标记，避免与工具自己的标记重复计数。
 *
 * 为什么必须有这一条：`tests/bootstrap/test-clc-bootstrap.js` 依赖
 * `selfhost/clc/clc_cli.exe`，而它被 `.gitignore` 的 `*.exe` 忽略 —— CI 从干净检出
 * 永远拿不到 stage0，那条门禁在 CI 里**必然 SKIP**。这条从纯源码重建整条链，
 * 不读任何签入二进制，所以它在 CI 里是能真的变红的。
 *
 * 用法：
 *   node tests/bootstrap/test-clc-fixedpoint.js               # 本地有 exe 就用（快）
 *   node tests/bootstrap/test-clc-fixedpoint.js --from-source # 强制从 TS CLC 重建（CI）
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { resolveGcc, compilerBuilds } = require('../../tools/resolve-gcc');

const ROOT = path.resolve(__dirname, '..', '..');
const TOOL = path.join(ROOT, 'tools', 'verify-clc-fixedpoint.js');
// 故意比套件里的 timeout: 1800 早 5 分钟：让**本脚本**先超时并打印诊断，
// 否则套件直接 kill 子进程，日志里只剩一句 Timeout —— 正是这轮要消灭的"无诊断失败"。
const TIMEOUT_MS = 25 * 60 * 1000;

const gcc = resolveGcc();
if (!gcc || !compilerBuilds(gcc)) {
    // 环境缺失 ≠ 回归。CI 的 native-full job 一定装了 gcc，所以这条 SKIP 在 CI 里不会出现。
    console.log(`[SKIP:no-gcc] 没有可用的 C 编译器（resolveGcc=${gcc || 'null'}），无法验证`);
    process.exit(0);
}

const passthrough = process.argv.slice(2).filter((a) => a === '--from-source');
const t0 = Date.now();
const r = spawnSync(process.execPath, [TOOL, ...passthrough], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
});

const raw = `${r.stdout || ''}${r.stderr || ''}`;
const secs = ((Date.now() - t0) / 1000).toFixed(1);
// 三种"没拿到结果"必须分开报：ENOENT（脚本不在）、ETIMEDOUT（跑太久）、
// 被信号杀死（崩溃）。一律写成"超时或崩溃"会把人往错误方向带。
const errCode = r.error && r.error.code;
const crashed = r.status === null;
const timedOut = crashed && errCode === 'ETIMEDOUT';
const ok = r.status === 0 && !crashed;

// 工具自己会打印 [PASS]/[FAIL]，套件是按标记计数的，重复标记会让计数翻倍。
const body = ok ? raw.replace(/\[PASS\]/g, '[ ok ]') : raw;
process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);

if (ok) {
    console.log(`[PASS] CLC 不动点 (${secs}s)`);
    process.exit(0);
}
if (timedOut) {
    console.log(`[FAIL] CLC 不动点：超时（${TIMEOUT_MS / 60000} 分钟上限）(${secs}s)`);
} else if (errCode === 'ENOENT') {
    console.log(`[FAIL] CLC 不动点：找不到 ${path.relative(ROOT, TOOL)}（文件未提交？）`);
} else if (crashed) {
    console.log(`[FAIL] CLC 不动点：子进程异常退出（signal=${r.signal || '?'}）(${secs}s)`);
} else if (r.status === 2) {
    console.log(`[FAIL] CLC 不动点：环境/构建缺失（exit 2）——先跑 npm run build，并确认 gcc 可用 (${secs}s)`);
} else {
    console.log(`[FAIL] CLC 不动点：未通过（exit ${r.status}）(${secs}s)`);
}
process.exit(1);
