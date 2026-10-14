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

/** MinGW Win32 link flags as argv items (empty when no subsystem requested). */
function mingwLinkArgs(opt: ClcNativeCompileOptions): string[] {
  if (!opt.clcSubsystem) return [];
  return getClcWin32GccLinkSuffix(opt.clcSubsystem);
}

/** MSVC `/link …` tail as argv items. Mirrors the historical shell-string behavior. */
function msvcLinkArgs(opt: ClcNativeCompileOptions): string[] {
  if (!opt.clcSubsystem) return ['/link'];
  if (opt.clcSubsystem === 'windows') {
    return ['/link', '/SUBSYSTEM:WINDOWS', ...getClcWin32MsvcLinkLibs().split(/\s+/).filter(Boolean)];
  }
  return ['/link', '/SUBSYSTEM:CONSOLE'];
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

  let compiled = false;
  for (const compiler of compilers) {
    try {
      execFileSync(compiler.exe, compiler.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: compiler.env,
        timeout: COMPILE_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      });
      console.log(`   Native: ${exePath} (${compiler.name})`);
      compiled = true;
      break;
    } catch {
      /* try next */
    }
  }

  const requireNative =
    Boolean(options.clcRequireNative) || process.env.SEED_CLC_REQUIRE_NATIVE === '1';
  if (!compiled) {
    console.log(`   (Install cl, gcc, clang, or tcc to compile to native binary)`);
    if (requireNative) {
      console.error('CLC: --clc-require-native / SEED_CLC_REQUIRE_NATIVE: no C compiler succeeded (exit 3)');
      process.exit(3);
    }
  } else {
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
