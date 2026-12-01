import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  getClcWin32GccLinkSuffix,
  CLC_GPU_LIBS_MINGW,
  CLC_WIN32_GPU_RT_FILENAME,
  resolveClcWin32GpuRtSourcePath,
  getClcWin32MsvcLinkLibs,
  resolveClcWin32RtSourcePath,
  resolveClcWin32ToolsClcDir,
  resolvePreferredMingwGcc
} from './clc_win32_link';

export type ClcNativeCompileOptions = {
  parallel?: boolean;
  cuda?: boolean;
  clcRequireNative?: boolean;
  /** MinGW/MSVC Win32 link extras; omit for legacy plain console link line */
  clcSubsystem?: 'windows' | 'console';
  /** `c_link "..."` 收集到的额外链接库（由 compileToC 回填）。 */
  cLinkLibs?: string[];
};

/**
 * 控制台程序同样需要 advapi32（注册表）/ shell32（ShellExecute）：
 * `win32.regSubKeyCount` 等内建在控制台与 GUI 两种子系统下都可用。
 * 非 Windows 平台不追加（这些库在 Linux/macOS 上不存在）。
 */
const CLC_CONSOLE_EXTRA_LIBS = ['-ladvapi32', '-lshell32'];

/** MinGW Win32 link flags as argv items (registry/shell libs even without a subsystem). */
function mingwLinkArgs(opt: ClcNativeCompileOptions): string[] {
  const extra = (opt.cLinkLibs || []).map((l) => `-l${l}`);
  if (!opt.clcSubsystem) {
    return [...(process.platform === 'win32' ? CLC_CONSOLE_EXTRA_LIBS : []), ...extra];
  }
  const base = getClcWin32GccLinkSuffix(opt.clcSubsystem);
  /* GPU 后端：只有运行时源在仓库里才追加 D3D12 库，避免无 SDK 环境整体编译失败。 */
  if (opt.clcSubsystem === 'windows' && resolveClcWin32GpuRtSourcePath(__dirname)) {
    return [...base, ...CLC_GPU_LIBS_MINGW.map((l) => `-l${l}`), ...extra];
  }
  return [...base, ...extra];
}

/** MSVC `/link …` tail as argv items. Mirrors the historical shell-string behavior. */
function msvcLinkArgs(opt: ClcNativeCompileOptions): string[] {
  const extra = (opt.cLinkLibs || []).map((l) => (l.endsWith('.lib') ? l : `${l}.lib`));
  if (!opt.clcSubsystem) return ['/link', 'advapi32.lib', 'shell32.lib', ...extra];
  if (opt.clcSubsystem === 'windows') {
    const base = getClcWin32MsvcLinkLibs();
    const gpu = resolveClcWin32GpuRtSourcePath(__dirname)
      ? ' ' + CLC_GPU_LIBS_MINGW.map((l) => `${l}.lib`).join(' ')
      : '';
    return ['/link', '/SUBSYSTEM:WINDOWS', ...(base + gpu).split(/\s+/).filter(Boolean), ...extra];
  }
  return ['/link', '/SUBSYSTEM:CONSOLE', 'advapi32.lib', 'shell32.lib', ...extra];
}

/** Source list as argv items: generated `.c` plus Win32 runtime (+ GPU runtime) when subsystem windows. */
function clcCompileSourceArgs(outputPath: string, options: ClcNativeCompileOptions): string[] {
  if (options.clcSubsystem !== 'windows') {
    return [outputPath];
  }
  const rt = resolveClcWin32RtSourcePath(__dirname);
  if (!fs.existsSync(rt)) {
    console.error(`CLC Win32: required runtime missing: ${rt}`);
    console.error('Expected tools/clc/sl_win32_rt.c in the Seed repo (GUI subsystem needs wWinMain).');
    process.exit(2);
  }
  const gpuRt = resolveClcWin32GpuRtSourcePath(__dirname);
  return gpuRt ? [outputPath, rt, gpuRt] : [outputPath, rt];
}

/**
 * MSYS2/MinGW-w64（ucrt64 / mingw64）的 gcc.exe 自身只依赖 libgcc/libwinpthread，
 * 能正常回答 `--version`；但它拉起的 cc1.exe 还依赖 libgmp/libisl/libmpc/libmpfr/libzstd，
 * 这些 DLL 只存在于编译器所在目录，而该目录默认不在 PATH 上 —— 结果是编译
 * **静默失败**（退出码 1、无任何诊断），曾让本仓库多个脚本把"装了但PATH没配"的
 * MinGW 误判成"没装编译器"。
 * 对策与 tools/resolve-gcc.js 的 envWithCompilerOnPath 一致：把编译器目录注入 PATH。
 * 仅在 gccExe 是路径（含分隔符）时注入；裸命令名（gcc/clang）靠 PATH 解析，无从注入。
 */
function envWithCompilerDirOnPath(gccExe: string): NodeJS.ProcessEnv | undefined {
  if (!gccExe || !/[\\/]/.test(gccExe)) return undefined;
  const dir = path.dirname(gccExe);
  if (!dir || !fs.existsSync(dir)) return undefined;
  const sep = process.platform === 'win32' ? ';' : ':';
  const cur = process.env.PATH || process.env.Path || '';
  const already = cur.split(sep).some((p) => {
    try {
      return p && path.resolve(p) === path.resolve(dir);
    } catch {
      return false;
    }
  });
  if (already) return undefined;
  return { ...process.env, PATH: dir + sep + cur };
}

type CompilerCandidate = {
  name: string;
  /** argv[0]：可执行文件路径或命令名（cl / gcc / clang / nvcc / tcc）。 */
  exe: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
};

/**
 * gcc 的 `-march` 档位：本机实测（Rocket Lake / gcc 15.2，2026-11-23，3~7 轮配对中位数）。
 *
 * | 档位             | nested  | loop    |
 * |------------------|---------|---------|
 * | `x86-64`（默认） | 1.951x  | 1.792x  |
 * | `x86-64-v2`      | 1.858x  | 1.793x  |
 * | `x86-64-v3`      | 1.908x  | 0.961x  |
 * | `x86-64-v4`      | 0.776x  | 0.722x  |
 * | `native`         | 1.000x  | 1.000x  |
 *
 * 两个结论都和直觉相反：
 * 1. GCC 默认档位只有 SSE2，比开向量化慢近一倍 —— 不显式指定等于白扔一半性能。
 * 2. **`x86-64-v4` 比 `native` 还快 23%~26%**。`native` 在本机解析成
 *    `-march=rocketlake`，其专属 `-mtune` 模型倾向发 256-bit 向量；`v4` 走通用
 *    模型、倾向 512-bit，在这两处循环上更划算。GCC 对这颗 CPU 的专属调优是帮倒忙的。
 *
 * 但不能无条件写死 v4：AVX-512 指令在不支持的 CPU 上是**非法指令（SIGILL 崩溃）**，
 * 不是降速。所以先探一次编译机能力，不支持就退回 `native`。
 * `SEED_CLC_MARCH` 可强制覆盖（`x86-64-v4` / `x86-64-v3` / `native` / `none`）。
 */
let cachedMarchFlag: string | null = null;

/** 编译机是否支持 AVX-512（`-march=native` 展开后的 `-mavx512f` 是否为 enabled）。 */
function hostHasAvx512(gccExe: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    const out = String(
      execFileSync(gccExe, ['-march=native', '-Q', '--help=target'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env || process.env,
        timeout: 8000,
        encoding: 'utf8',
      })
    );
    return /-mavx512f\s+\[enabled\]/.test(out);
  } catch {
    return false;
  }
}

function resolveClcMarchFlag(gccExe: string, env?: NodeJS.ProcessEnv): string {
  if (cachedMarchFlag !== null) return cachedMarchFlag;
  const override = (process.env.SEED_CLC_MARCH || '').trim();
  if (override) {
    cachedMarchFlag = override === 'none' ? '' : `-march=${override}`;
    return cachedMarchFlag;
  }
  if (process.arch !== 'x64') {
    cachedMarchFlag = '-march=native';
    return cachedMarchFlag;
  }
  cachedMarchFlag = hostHasAvx512(gccExe, env) ? '-march=x86-64-v4' : '-march=native';
  return cachedMarchFlag;
}

/**
 * gcc 的优化 flag 串（不含 `-I`/`-o` 等路径项）。
 *
 * `-flto`：实测在 array 基准上稳定快 20%（7 轮 0.76~0.85）。CLC 是单文件生成，
 * 收益不来自跨编译单元，而是 LTO 放宽了内联阈值，把 `sl_arr_get`/`sl_arr_push_int`
 * 的编码分派压进了热循环。`SEED_CLC_LTO=0` 可关闭（排查 setjmp/longjmp 相关
 * 稳定性问题时有用）。
 */
function resolveClcOptFlags(gccExe: string, env?: NodeJS.ProcessEnv): string[] {
  const flags = ['-O3'];
  const march = resolveClcMarchFlag(gccExe, env);
  if (march) flags.push(march);
  if (process.env.SEED_CLC_LTO !== '0') flags.push('-flto');
  return flags;
}

/**
 * 回退编译器（PATH 上的裸 `gcc` / `clang`）的 flag 串。
 *
 * 和主候选的区别是**不加 `-flto`**：回退链意味着"主编译器不可用"，此时最该避免的是
 * 再引入链接器差异（clang 需要能用 LTO plugin 的 ld，mingw 环境不一定）。`-march` 则
 * 沿用同一个探测结果 —— 探测失败时 `resolveClcMarchFlag` 会退回 `native`，不会写死 v4。
 */
function resolveFallbackOptFlags(): string[] {
  const march = resolveClcMarchFlag('gcc', process.env);
  return march ? ['-O3', march] : ['-O3'];
}

const COMPILE_TIMEOUT_MS = 300000;
const RUN_TIMEOUT_MS = 30000;
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * 从 `execFileSync` 抛出的错误里取出编译器的诊断文本。
 *
 * 优先只留 `error:` 行 —— 首行常常只是 `dllimport` 之类的 warning，
 * 会让人误以为失败原因是它（实测 diff 工具的报告就踩过这个坑）。
 */
function compilerDiagnostics(err: any, maxLines = 20): string {
  const raw = [err?.stderr, err?.stdout]
    .map((b) => (b ? String(b) : ''))
    .filter(Boolean)
    .join('\n');
  const lines = raw.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  if (lines.length === 0) return '';
  const errs = lines.filter((l) => /error[: ]/i.test(l));
  const shown = errs.length > 0 ? errs : lines;
  const head = shown.slice(0, maxLines);
  if (shown.length > maxLines) head.push(`   … 另有 ${shown.length - maxLines} 条诊断`);
  return head.join('\n');
}

/** 一次编译尝试的结果。`missing` = 编译器根本起不来；`failed` = 跑了但拒绝了代码。 */
type CompileAttempt = { name: string; kind: 'missing' | 'failed'; diagnostics: string };

/**
 * **tcc 的复合字面量限制**（2026-11-24 实测）：
 *
 *     (SlValue[]){ SL_BOX_INT(1), SL_BOX_INT(2) }   → tcc: index too large
 *     (SlValue[]){{ SL_INT, .ival = 1 }, …}        → tcc / gcc 都能编
 *
 * tcc 接受结构体复合字面量本身，但**不接受用函数调用/嵌套复合字面量作为元素初值**。
 * 生成器给 gcc 的 C 保持原样（快照不能动），只在编译回退到 tcc 时把
 * `(SlValue[]){…}` 的元素改写成花括号初始化器。语义逐字等价：tag + union 字段，
 * `SL_BOX_ARR/MAP` 的空指针分支用"运行时选 tag"表达。
 */
function splitTopLevelInitItems(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let par = 0, brace = 0, bracket = 0;
  let inStr = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '(') par++;
    else if (c === ')') par--;
    else if (c === '{') brace++;
    else if (c === '}') brace--;
    else if (c === '[') bracket++;
    else if (c === ']') bracket--;
    else if (c === ',' && par === 0 && brace === 0 && bracket === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.filter(s => s.trim().length > 0);
}

function callArgument(text: string, name: string): string | null {
  const s = text.trim();
  if (!s.startsWith(name + '(') || !s.endsWith(')')) return null;
  return s.slice(name.length + 1, -1);
}

function tccCompatibleSlValueInit(item: string): string {
  const s = item.trim();
  /** 已经是 `{…}` 形态就别动（`sl_display_*` 等运行时里的数组）。 */
  if (s.startsWith('{')) return s;
  let x: string | null;
  if (s === 'sl_null()') return '{ SL_NULL, .ival = 0 }';
  if ((x = callArgument(s, 'SL_BOX_INT')) !== null) return `{ SL_INT, .ival = (long long)(${x}) }`;
  if ((x = callArgument(s, 'sl_int')) !== null) return `{ SL_INT, .ival = (long long)(${x}) }`;
  if ((x = callArgument(s, 'SL_BOX_DBL')) !== null) return `{ SL_DBL, .dval = (double)(${x}) }`;
  if ((x = callArgument(s, 'sl_dbl')) !== null) return `{ SL_DBL, .dval = (double)(${x}) }`;
  if ((x = callArgument(s, 'SL_BOX_STR')) !== null) return `{ SL_STR, .sval = strdup(${x}) }`;
  if ((x = callArgument(s, 'sl_str_view')) !== null) return `{ SL_STR, .sval = (char*)(${x}) }`;
  if ((x = callArgument(s, 'SL_BOX_BOOL')) !== null) return `{ SL_BOOL, .ival = (${x}) ? 1 : 0 }`;
  if ((x = callArgument(s, 'sl_bool')) !== null) return `{ SL_BOOL, .ival = (${x}) ? 1 : 0 }`;
  if ((x = callArgument(s, 'SL_BOX_ARR')) !== null) {
    return `{ (${x}) ? SL_ARR : SL_NULL, .aval = (struct SlArray_s*)(${x}) }`;
  }
  if ((x = callArgument(s, 'SL_BOX_MAP')) !== null) {
    return `{ (${x}) ? SL_MAP : SL_NULL, .mval = (struct SlMap_s*)(${x}) }`;
  }
  if ((x = callArgument(s, 'sl_ptr')) !== null) return `{ SL_PTR, .pval = (void*)(${x}) }`;
  if ((x = callArgument(s, 'sl_closure_ptr')) !== null) {
    return `{ SL_CLOSURE, .pval = (void*)(intptr_t)(long long)(${x}) }`;
  }
  /* 未知形态原样保留：gcc 路径完全不受影响，tcc 仍会明确报错而不是静默错值。 */
  return s;
}

function tccCompatibleCSource(src: string): string | null {
  const marker = '(SlValue[]){';
  if (!src.includes(marker)) return null;
  let out = '', pos = 0;
  for (;;) {
    const start = src.indexOf(marker, pos);
    if (start < 0) { out += src.slice(pos); break; }
    out += src.slice(pos, start);
    /** 扫到与开头配对的 `}`（只数花括号；字符串里的 `{}` 不算）。 */
    let i = start + marker.length, depth = 1, inStr = false, escaped = false;
    for (; i < src.length && depth > 0; i++) {
      const c = src[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') depth--;
    }
    const inner = src.slice(start + marker.length, i - 1);
    const rewritten = splitTopLevelInitItems(inner).map(tccCompatibleSlValueInit).join(', ');
    out += marker + rewritten + '}';
    pos = i;
  }
  return out;
}

/**
 * After writing CLC `.c`, try local gcc / cl / gcc / clang / tcc to produce `exePath` and run once.
 *
 * 实现说明：历史上这里用 execSync 拼 shell 命令字符串。有两个坑：
 * 1) 某些环境（Git Bash / ConPTY 沙箱）中 execSync/spawnSync 以管道启动子进程直接 EBUSY，
 *    连 `node -e` 都起不来，导致"明明装了编译器却一个都试不成"；
 * 2) MSYS2 的 cc1 需要编译器目录下的 DLL（见 envWithCompilerDirOnPath）。
 * 因此改为 execFileSync + argv 数组 + 显式 stdio/环境，两个坑一并绕开。
 */
export function runClcNativeCompile(
  outputPath: string,
  exePath: string,
  options: ClcNativeCompileOptions = {}
): void {
  const ompFlag = options.parallel ? '-fopenmp' : '';
  const gccExe = resolvePreferredMingwGcc();
  /** cc1 等子进程需要编译器目录下的 DLL；运行产物同样需要 libgcc 等运行时 DLL。 */
  const gccEnv = envWithCompilerDirOnPath(gccExe);
  const mingwExtra = mingwLinkArgs(options);
  const clLink = msvcLinkArgs(options);
  const srcArgs = clcCompileSourceArgs(outputPath, options);
  /**
   * tcc 专用的等价 C：只改 `(SlValue[]){…}` 的元素初始化写法，gcc/cl 仍读原文件。
   * 生成物与快照一律保持原样，避免把编译器兜底的兼容问题扩散到代码生成契约。
   */
  let tccSrcArgs = srcArgs;
  let tccRewritePath = '';
  try {
    const rawSrc = fs.readFileSync(outputPath, 'utf8');
    const fixed = tccCompatibleCSource(rawSrc);
    if (fixed && fixed !== rawSrc) {
      tccRewritePath = outputPath.replace(/\.c$/i, '.tcc.c');
      fs.writeFileSync(tccRewritePath, fixed);
      tccSrcArgs = srcArgs.map(a => a === outputPath ? tccRewritePath : a);
    }
  } catch { /* 读不到源文件就保持原参数，错误仍由编译器正常报告 */ }
  const toolsClcDir = resolveClcWin32ToolsClcDir(__dirname);
  const gccInc = fs.existsSync(toolsClcDir) ? ['-I', toolsClcDir] : [];
  const msvcInc = fs.existsSync(toolsClcDir) ? ['/I', toolsClcDir] : [];
  const hasPathGcc = fs.existsSync(gccExe) || gccExe === 'gcc' || gccExe.endsWith('gcc.exe');

  const compilers: CompilerCandidate[] = [];
  if (options.cuda) {
    const cudaBase = 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA';
    let cudaPath = process.env.CUDA_PATH;
    if (!cudaPath && fs.existsSync(cudaBase)) {
      const versions = fs.readdirSync(cudaBase).filter(v => v.startsWith('v')).sort().reverse();
      if (versions.length > 0) cudaPath = path.join(cudaBase, versions[0]);
    }
    if (!cudaPath) cudaPath = path.join(cudaBase, 'v12.4');
    const cudaInclude = `${cudaPath}\\include`;
    const cudaLib = `${cudaPath}\\lib\\x64`;
    if (hasPathGcc) {
      compilers.push({
        name: 'gcc-O3+cuda',
        exe: gccExe,
        args: [
          ...resolveClcOptFlags(gccExe, gccEnv), ...(ompFlag ? [ompFlag] : []), ...gccInc,
          '-I', cudaInclude, '-L', cudaLib, '-lcudart',
          '-o', exePath, ...srcArgs, ...mingwExtra
        ],
        env: gccEnv
      });
    }
    compilers.push({
      name: 'nvcc',
      exe: 'nvcc',
      args: ['-O3', ...gccInc, '-o', exePath.replace('.exe', ''), ...srcArgs, '-lcudart']
    });
  }
  if (hasPathGcc) {
    compilers.push({
      name: 'gcc-O3',
      exe: gccExe,
      args: [
        ...resolveClcOptFlags(gccExe, gccEnv), ...(ompFlag ? [ompFlag] : []), ...gccInc,
        '-o', exePath, ...srcArgs, ...mingwExtra
      ],
      env: gccEnv
    });
  }
  compilers.push({
    name: 'cl',
    exe: 'cl',
    args: [
      '/O2', ...(options.parallel ? ['/openmp'] : []), ...msvcInc,
      `/Fe:"${exePath}"`, ...srcArgs, ...clLink
    ]
  });
  compilers.push({
    name: 'gcc',
    exe: 'gcc',
    args: [
      ...resolveFallbackOptFlags(), ...(ompFlag ? [ompFlag] : []), ...gccInc,
      '-o', exePath.replace('.exe', ''), ...srcArgs, '-lm', ...mingwExtra
    ]
  });
  compilers.push({
    name: 'clang',
    exe: 'clang',
    args: [
      ...resolveFallbackOptFlags(), ...(ompFlag ? [ompFlag] : []), ...gccInc,
      '-o', exePath.replace('.exe', ''), ...srcArgs, '-lm', ...mingwExtra
    ]
  });
  const tccPath = path.resolve(__dirname, '..', '..', 'tools', 'tcc', 'tcc', 'tcc.exe');
  if (fs.existsSync(tccPath)) {
    /**
     * tcc 兜底只编 Win32 外壳，不含 GPU 运行时：tcc 既没有 D3D12 头，
     * 也不支持 `-ld3d12`。带 GPU 的程序在没有 gcc/clang 的机器上会明确失败，
     * 而不是给出一个"能启动但画不出东西"的假产物。
     */
    const tccSources = tccSrcArgs.filter((a) => !a.endsWith(CLC_WIN32_GPU_RT_FILENAME));
    const tccLibs = mingwExtra.filter((a) => !CLC_GPU_LIBS_MINGW.some((l) => a === `-l${l}`));
    compilers.push({
      name: 'tcc',
      exe: tccPath,
      args: [...gccInc, '-o', exePath, ...tccSources, ...tccLibs]
    });
  }

  /**
   * 编译器回退链。
   *
   * ⚠️ 这里**不能**像以前那样 `catch {}` 空吞 —— 那会造成两个静默失败：
   *   ① 生成的 C 有语法/类型错时所有编译器都拒绝，却打印
   *      "(Install cl, gcc, clang, or tcc…)" —— 把"代码生成有 bug"误导成"没装编译器"；
   *   ② gcc 拒绝但 tcc 通过时，用户拿到二进制、**完全不知道 gcc 认为这份代码是错的**。
   *      tcc 语法更宽松；实测 299 个语料里有 175 个 gcc 编不过。
   * 所以这里记录每次尝试的结果，并在降级到更宽松的编译器时**主动警告**。
   */
  const attempts: CompileAttempt[] = [];
  let compiledWith: CompilerCandidate | null = null;
  for (const compiler of compilers) {
    try {
      execFileSync(compiler.exe, compiler.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: compiler.env,
        timeout: COMPILE_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      });
      compiledWith = compiler;
      break;
    } catch (err: any) {
      const code = err?.code;
      const missing = code === 'ENOENT' || code === 'EACCES' || code === 'EPERM';
      attempts.push({
        name: compiler.name,
        kind: missing ? 'missing' : 'failed',
        diagnostics: missing ? '' : compilerDiagnostics(err),
      });
    }
  }
  if (tccRewritePath) {
    try { fs.unlinkSync(tccRewritePath); } catch { /* 清理失败不影响编译结果 */ }
  }

  /** 真正跑起来了却拒绝这份代码的编译器（`missing` 的不算 —— 那是"没装"，不是"代码错"）。 */
  const rejected = attempts.filter((a) => a.kind === 'failed');
  const printRejections = (log: (s: string) => void) => {
    for (const a of rejected) {
      log(`  [${a.name}]`);
      if (a.diagnostics) log(a.diagnostics.split('\n').map((l) => `     ${l}`).join('\n'));
    }
  };

  const requireNative =
    Boolean(options.clcRequireNative) || process.env.SEED_CLC_REQUIRE_NATIVE === '1';
  /** 严格构建：只要"被拒绝过"，即使最终降级编译成功也算失败。 */
  const strictBuild = process.env.SEED_CLC_STRICT_BUILD === '1';

  if (compiledWith) {
    console.log(`   Native: ${exePath} (${compiledWith.name})`);
    /**
     * 降级警告：有编译器**拒绝**了这份代码，却靠更宽松的编译器通过了。
     * 这几乎总是"生成的 C 有缺陷"的信号 —— 必须说出来，否则问题永远藏着。
     */
    if (rejected.length > 0) {
      console.log(`   ⚠ ${rejected.map((a) => a.name).join(' / ')} 拒绝了这份代码，已降级用 ${compiledWith.name} 通过：`);
      printRejections((s) => console.log(s));
      console.log('     （生成代码很可能有缺陷；设 SEED_CLC_STRICT_BUILD=1 可让这种情况直接失败）');
    }
  } else {
    if (rejected.length > 0) {
      // 有编译器**确实跑起来了** —— 所以问题不是"没装编译器"，而是生成的 C 编不过。
      console.error('CLC: 生成的 C 无法编译 —— 不是缺少编译器（下列编译器都跑起来了但拒绝了它）：');
      printRejections((s) => console.error(s));
    } else {
      console.log('   (Install cl, gcc, clang, or tcc to compile to native binary)');
    }
    if (requireNative) {
      console.error('CLC: --clc-require-native / SEED_CLC_REQUIRE_NATIVE: no C compiler succeeded (exit 3)');
      process.exit(3);
    }
  }
  /**
   * 严格构建：只要**有编译器跑起来并拒绝了这份代码**，就算失败 ——
   * 无论最终是降级编译成功，还是全军覆没。这是把"静默降级"变成"显式失败"的开关，
   * 适合放进 CI（`SEED_CLC_STRICT_BUILD=1`）。
   */
  if (strictBuild && rejected.length > 0) {
    console.error('CLC: SEED_CLC_STRICT_BUILD=1 且存在拒绝该代码的编译器（exit 4）');
    process.exit(4);
  }
  if (compiledWith) {
    try {
      /** 产物同样可能需要编译器目录下的运行时 DLL（libgcc 等），一并注入。 */
      const runEnv: NodeJS.ProcessEnv = { ...(gccEnv || process.env) };
      if (options.clcSubsystem === 'windows' && !runEnv.SEED_WIN32_AUTOCLOSE && process.stdout && !process.stdout.isTTY) {
        runEnv.SEED_WIN32_AUTOCLOSE = '1';
      }
      const result = execFileSync(exePath, [], {
        encoding: 'utf-8',
        timeout: RUN_TIMEOUT_MS,
        env: runEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: MAX_BUFFER,
      });
      if (result) process.stdout.write(result);
    } catch (runErr: any) {
      console.error(`   Run error: ${runErr.message}`);
      if (requireNative) {
        console.error('CLC: native run failed under --clc-require-native (exit 4)');
        process.exit(4);
      }
    }
  }
}
