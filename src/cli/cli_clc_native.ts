import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  getClcWin32GccLinkSuffix,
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
};

/**
 * 控制台程序同样需要 advapi32（注册表）/ shell32（ShellExecute）：
 * `win32.regSubKeyCount` 等内建在控制台与 GUI 两种子系统下都可用。
 * 非 Windows 平台不追加（这些库在 Linux/macOS 上不存在）。
 */
const CLC_CONSOLE_EXTRA_LIBS = ['-ladvapi32', '-lshell32'];

/** MinGW Win32 link flags as argv items (registry/shell libs even without a subsystem). */
function mingwLinkArgs(opt: ClcNativeCompileOptions): string[] {
  if (!opt.clcSubsystem) {
    return process.platform === 'win32' ? [...CLC_CONSOLE_EXTRA_LIBS] : [];
  }
  return getClcWin32GccLinkSuffix(opt.clcSubsystem);
}

/** MSVC `/link …` tail as argv items. Mirrors the historical shell-string behavior. */
function msvcLinkArgs(opt: ClcNativeCompileOptions): string[] {
  if (!opt.clcSubsystem) return ['/link', 'advapi32.lib', 'shell32.lib'];
  if (opt.clcSubsystem === 'windows') {
    return ['/link', '/SUBSYSTEM:WINDOWS', ...getClcWin32MsvcLinkLibs().split(/\s+/).filter(Boolean)];
  }
  return ['/link', '/SUBSYSTEM:CONSOLE', 'advapi32.lib', 'shell32.lib'];
}

/** Source list as argv items: generated `.c` plus Win32 runtime when subsystem windows. */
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
  return [outputPath, rt];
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
          '-O3', '-march=native', ...(ompFlag ? [ompFlag] : []), ...gccInc,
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
        '-O3', '-march=native', ...(ompFlag ? [ompFlag] : []), ...gccInc,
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
      '-O2', ...(ompFlag ? [ompFlag] : []), ...gccInc,
      '-o', exePath.replace('.exe', ''), ...srcArgs, '-lm', ...mingwExtra
    ]
  });
  compilers.push({
    name: 'clang',
    exe: 'clang',
    args: [
      '-O2', ...(ompFlag ? [ompFlag] : []), ...gccInc,
      '-o', exePath.replace('.exe', ''), ...srcArgs, '-lm', ...mingwExtra
    ]
  });
  const tccPath = path.resolve(__dirname, '..', '..', 'tools', 'tcc', 'tcc', 'tcc.exe');
  if (fs.existsSync(tccPath)) {
    compilers.push({
      name: 'tcc',
      exe: tccPath,
      args: [...gccInc, '-o', exePath, ...srcArgs, ...mingwExtra]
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
