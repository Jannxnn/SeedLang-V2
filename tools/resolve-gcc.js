/**
 * Resolve a C compiler executable for scripts and CI.
 * Order: SEED_GCC → CC → GCC (must exist if path-like) → Windows repo default → gcc → clang on PATH.
 */
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

/** Search common MinGW-w64 install locations on Windows. */
function findDefaultMingwGcc() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    process.env.SEED_MINGW_ROOT && `${process.env.SEED_MINGW_ROOT}\\bin\\x86_64-w64-mingw32-gcc.exe`,
    'C:\\msys64\\mingw64\\bin\\x86_64-w64-mingw32-gcc.exe',
    'C:\\msys64\\ucrt64\\bin\\gcc.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function stripQuotes(s) {
  const t = String(s).trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function dumpVersionOk(cmd, shell) {
  try {
    if (shell === true) {
      execSync(`${cmd} -dumpversion`, { stdio: 'pipe', timeout: 8000 });
    } else {
      // execFileSync + argv：避免 execSync 拼 shell 时在部分环境（ConPTY 沙箱）EBUSY
      execFileSync(cmd, ['-dumpversion'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns {string|null} Compiler command (quoted path or bare name for PATH)
 */
function resolveGcc() {
  const shell = process.platform === 'win32';
  for (const envKey of ['SEED_GCC', 'CC', 'GCC']) {
    const raw = process.env[envKey];
    if (!raw) continue;
    const v = stripQuotes(raw);
    if (fs.existsSync(v)) return v.includes(' ') ? `"${v}"` : v;
    if (dumpVersionOk(v, shell)) return v;
  }
  if (process.platform === 'win32') {
    const found = findDefaultMingwGcc();
    if (found) return found.includes(' ') ? `"${found}"` : found;
  }
  for (const name of ['gcc', 'clang']) {
    if (dumpVersionOk(name, shell)) return name;
  }
  return null;
}

/**
 * Last-resort Windows MinGW path, for scripts that want the known repo default without
 * probing PATH. Resolved at require time; `null` when no default install is present
 * (and always `null` off Windows). Scripts must treat null as "no compiler" — never pass
 * it to path.* or exec.
 */
const WIN_DEFAULT_GCC = process.platform === 'win32' ? findDefaultMingwGcc() : null;

/**
 * True when `gcc` **names** a compiler: an existing file, or a bare `gcc` / `clang`
 * command (with optional .exe) to be found on PATH. Rejects null and undefined so
 * fallbacks that resolve to nothing cannot reach `path.basename`.
 *
 * 注意：这只判断"名字看起来可用"，**不保证该编译器真能编译**。
 * 需要"确实能编译"时请用 compilerBuilds()——本仓库遇到过 `gcc --version` 正常、
 * 但 `cc1.exe` 静默退出（退出码 1、无诊断）的情况，此时 isUsableGcc 仍返回 true。
 */
function isUsableGcc(gcc) {
  if (!gcc || typeof gcc !== 'string') return false;
  const bare = /^(gcc|clang)(\.exe)?$/i;
  try {
    if (fs.existsSync(gcc)) return true;
  } catch {
    return false;
  }
  return bare.test(path.basename(gcc));
}

/**
 * 真实探测：该编译器是否**确实能编译并运行**一个 hello-world。
 * 用于把"装了但坏了"的编译器与"能用"的编译器区分开（见 isUsableGcc 的说明）。
 * 探测在系统临时目录进行，不触碰仓库；失败一律返回 false。
 *
 * 注意：探测内部会应用 envWithCompilerOnPath —— MSYS2 的 cc1 依赖编译器目录下的
 * DLL，不注入 PATH 时连探测本身都会静默失败，把好编译器误判成坏的。
 * 另外用 execFileSync + argv（而非 execSync 拼 shell 字符串）：某些环境
 * （Git Bash / ConPTY 沙箱）中 execSync 以管道起子进程会直接 EBUSY。
 *
 * @param {string} gcc 编译器路径或命令名
 * @returns {boolean}
 */
function compilerBuilds(gcc) {
  if (!gcc || typeof gcc !== 'string') return false;
  const os = require('os');
  let dir = null;
  const env = envWithCompilerOnPath(gcc);
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-cc-probe-'));
    const src = path.join(dir, 'probe.c');
    const exe = path.join(dir, process.platform === 'win32' ? 'probe.exe' : 'probe');
    fs.writeFileSync(src, '#include <stdio.h>\nint main(void){ printf("ok"); return 0; }\n');
    execFileSync(gcc, ['-O0', '-o', exe, src], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env
    });
    if (!fs.existsSync(exe)) return false;
    const out = execFileSync(exe, [], {
      encoding: 'utf8', timeout: 15000, env, stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    return out === 'ok';
  } catch {
    return false;
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
}

module.exports = { resolveGcc, findDefaultMingwGcc, WIN_DEFAULT_GCC, isUsableGcc, compilerBuilds, envWithCompilerOnPath };

/**
 * 返回一份把编译器目录加到 PATH 前面的环境副本。
 *
 * 为什么必须这么做：Windows 上的 MinGW / MSYS2 编译器（实测 MSYS2 ucrt64 的 gcc 15.2.0）
 * 里，`gcc.exe` 自己只依赖 libgcc/libwinpthread，因此**能正常报告 --version**；
 * 但它调用的 `cc1.exe` 额外依赖 libgmp/libisl/libmpc/libmpfr/libzstd，
 * **这些 DLL 只存在于 `ucrt64\bin`，而该目录默认不在 PATH 上**。
 * 结果：gcc 启动后无法拉起 cc1，编译**静默失败**（退出码 1、无任何诊断输出）。
 *
 * 这会让"编译器已安装但不可用"看起来像"工具链损坏"。把编译器所在目录注入 PATH 即可修复：
 *
 *   const { execFileSync } = require('child_process');
 *   const { resolveGcc, envWithCompilerOnPath } = require('./resolve-gcc.js');
 *   execFileSync(resolveGcc(), ['-o', 'a.exe', 'a.c'], { env: envWithCompilerOnPath(resolveGcc()) });
 *
 * @param {string} gcc 编译器路径（可带引号）或裸命令名
 * @returns {NodeJS.ProcessEnv}
 */
function envWithCompilerOnPath(gcc) {
  const env = { ...process.env };
  if (!gcc || typeof gcc !== 'string') return env;
  const exe = stripQuotes(gcc);
  // 裸命令名（靠 PATH 解析）无需处理
  if (!/[\\/]/.test(exe)) return env;
  let dir = '';
  try {
    dir = path.dirname(exe);
  } catch {
    return env;
  }
  if (!dir || !fs.existsSync(dir)) return env;
  const sep = process.platform === 'win32' ? ';' : ':';
  const cur = env.PATH || env.Path || '';
  if (!cur.split(sep).some((p) => p && path.resolve(p) === path.resolve(dir))) {
    env.PATH = dir + sep + cur;
  }
  return env;
}
