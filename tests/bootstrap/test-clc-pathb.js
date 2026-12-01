#!/usr/bin/env node
/**
 * 路径 B 门禁（套件入口）：`clc.seed` 重建编译器。
 *
 * 真正的实现在 `tools/clc-seed-bootstrap.js`；这里只负责：
 *   1. 探测本机有没有**真能编译**的 C 编译器（没有就 [SKIP]，不误报回归）；
 *   2. 透传工具输出；
 *   3. 只发一个 [PASS] / [FAIL] 标记，避免与工具自己的标记重复计数。
 *
 * 为什么必须有这一条：路径 B 原先写死 `selfhost/clc/clc_cli.exe` 当 stage0，
 * 而它被 `.gitignore` 的 `*.exe` 忽略 —— **干净检出里永远没有**，于是这条路径
 * 从来不在 CI 里跑。现在工具支持 `--stage0=source`（用 `dist/cli.js` 编
 * `clc_cli_full.seed` 造一个 stage0），零签入二进制也能验。
 *
 * 这里传 `--stage0=auto`（默认）：本地有签入 exe 就用它当参照，CI 没有就自动
 * 从源码重建。两种参照都合法，工具结尾会写明参照是谁——别混读成同一件事。
 *
 * 用法：
 *   node tests/bootstrap/test-clc-pathb.js                 # auto
 *   node tests/bootstrap/test-clc-pathb.js --stage0=source # 强制零签入二进制
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { resolveGcc, compilerBuilds } = require('../../tools/resolve-gcc');

const ROOT = path.resolve(__dirname, '..', '..');
const TOOL = path.join(ROOT, 'tools', 'clc-seed-bootstrap.js');
// 故意比套件里的 timeout: 1800 早 5 分钟：让**本脚本**先超时并打印诊断，
// 否则套件直接 kill 子进程，日志里只剩一句 Timeout —— 正是这轮要消灭的"无诊断失败"。
const TIMEOUT_MS = 25 * 60 * 1000;

const gcc = resolveGcc();
if (!gcc || !compilerBuilds(gcc)) {
    console.log(`[SKIP:no-gcc] 没有可用的 C 编译器（resolveGcc=${gcc || 'null'}），路径 B 无法验证`);
    process.exit(0);
}

const passthrough = process.argv.slice(2).filter((a) => a.startsWith('--stage0='));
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

// 工具自己会打印 [PASS]/[FAIL]，套件按标记计数，重复会让计数翻倍。
const body = ok ? raw.replace(/\[PASS\]/g, '[ ok ]') : raw;
process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);

if (ok) {
    console.log(`[PASS] 路径 B：clc.seed 重建的编译器行为一致 (${secs}s)`);
    process.exit(0);
}
if (timedOut) {
    console.log(`[FAIL] 路径 B：clc.seed 重建的编译器行为一致：超时（${TIMEOUT_MS / 60000} 分钟上限）(${secs}s)`);
} else if (errCode === 'ENOENT') {
    console.log(`[FAIL] 路径 B：clc.seed 重建的编译器行为一致：找不到 ${path.relative(ROOT, TOOL)}（文件未提交？）`);
} else if (crashed) {
    console.log(`[FAIL] 路径 B：clc.seed 重建的编译器行为一致：子进程异常退出（signal=${r.signal || '?'}）(${secs}s)`);
} else if (r.status === 2) {
    console.log(`[FAIL] 路径 B：clc.seed 重建的编译器行为一致：环境/构建缺失（exit 2）——先跑 npm run build，并确认 gcc 可用 (${secs}s)`);
} else {
    console.log(`[FAIL] 路径 B：clc.seed 重建的编译器行为一致：未通过（exit ${r.status}）(${secs}s)`);
}
process.exit(1);
