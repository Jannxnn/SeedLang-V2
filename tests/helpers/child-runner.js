'use strict';
/**
 * 同步子进程运行助手 —— spawnSync / execSync 的 EBUSY 环境变通版。
 *
 * 背景：部分 Windows 环境（Git Bash / ConPTY 沙箱）中，child_process.spawnSync /
 * execSync 以管道（stdio: 'pipe'，即默认行为）启动子进程会失败并返回 EBUSY，
 * 连 `node -e "process.exit(0)"` 都起不来，导致所有依赖子进程的测试假失败
 * （曾一次性打翻 30 个用例：CLI 退出码契约、架构、回归、compileToJS 四组）。
 * 实测：把子进程 stdio 重定向到文件描述符（而非管道）可正常启动，退出码与
 * stdout/stderr 捕获均正常，且保持同步语义；异步 spawn 同样不受影响。
 *
 * 用法与 spawnSync 一致（同步返回，不依赖事件循环）：
 *   const { runChildSync } = require('../helpers/child-runner');
 *   const r = runChildSync(process.execPath, [cliPath, '--vm', file], { cwd: root, timeout: 60000 });
 *   r.status / r.signal / r.stdout / r.stderr / r.error
 *
 * execChildSync 是 execSync 的替代：非零退出时抛出异常（message 含 stderr），
 * 成功时返回 stdout 字符串。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * 同步运行子进程并捕获输出。
 * @param {string} cmd 可执行文件（建议传 process.execPath 或绝对路径）
 * @param {string[]} args 参数数组（无需 shell 引号转义）
 * @param {{cwd?: string, env?: object, timeout?: number}} [options]
 * @returns {{status: number|null, signal: string|null, stdout: string, stderr: string, error: Error|null}}
 */
function runChildSync(cmd, args = [], options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-child-'));
    const outPath = path.join(dir, 'stdout.txt');
    const errPath = path.join(dir, 'stderr.txt');
    let outFd = null;
    let errFd = null;
    try {
        outFd = fs.openSync(outPath, 'w');
        errFd = fs.openSync(errPath, 'w');
        const r = spawnSync(cmd, args, {
            cwd: options.cwd || process.cwd(),
            env: options.env || process.env,
            timeout: options.timeout,
            stdio: ['ignore', outFd, errFd],
            windowsHide: true,
        });
        fs.closeSync(outFd);
        outFd = null;
        fs.closeSync(errFd);
        errFd = null;
        let stdout = '';
        let stderr = '';
        try { stdout = fs.readFileSync(outPath, 'utf8'); } catch (e) { /* 子进程没写 stdout */ }
        try { stderr = fs.readFileSync(errPath, 'utf8'); } catch (e) { /* 子进程没写 stderr */ }
        return {
            status: r.status,
            signal: r.signal,
            stdout,
            stderr,
            error: r.error || null,
        };
    } finally {
        if (outFd !== null) { try { fs.closeSync(outFd); } catch (e) { /* 已关闭 */ } }
        if (errFd !== null) { try { fs.closeSync(errFd); } catch (e) { /* 已关闭 */ } }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 临时目录清理失败不致命 */ }
    }
}

/**
 * execSync 的同步替代：非零退出（或启动失败）时抛出，成功返回 stdout。
 * @returns {string} stdout 内容
 */
function execChildSync(cmd, args = [], options = {}) {
    const r = runChildSync(cmd, args, options);
    if (r.error) throw r.error;
    if (r.status !== 0) {
        const err = new Error(`Command failed: ${cmd} ${args.join(' ')}\n${r.stderr}`);
        err.status = r.status;
        err.stdout = r.stdout;
        err.stderr = r.stderr;
        throw err;
    }
    return r.stdout;
}

module.exports = { runChildSync, execChildSync };
