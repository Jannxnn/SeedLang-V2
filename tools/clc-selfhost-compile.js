#!/usr/bin/env node
/**
 * M7 · D3D12 门禁的编译器切换器。
 *
 * 默认（`CLC_SELFHOST` 未设）：与原行为一致 —— 走 TypeScript CLC
 * （`node dist/cli.js <seed> --compile-c`，它自己 gcc 构建并运行）。
 *
 * `CLC_SELFHOST=1`：改用**签入的 selfhost 编译器**（`selfhost/clc/clc_cli.exe`）
 * 把 seed 编成 C，再按 seed 里的 `c_link` 声明补链接库，gcc 构建并运行。
 * 这样同一套验收判据（数值 + BMP 逐字节）可以同时验证两条编译路径。
 *
 * 用法（由 tools/clc-d3d12-suite.js --selfhost 设置环境变量）：
 *   CLC_SELFHOST=1 node tools/clc-d3d12-clear-acceptance.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const STAGE0 = path.join(ROOT, 'selfhost', 'clc', 'clc_cli.exe');
const TS_CLI = path.join(ROOT, 'dist', 'cli.js');

/**
 * 生成 C 里仍有"整数位当指针用"的历史遗留（见 docs/CLC_TYPE_ANNOTATIONS.md），
 * GCC 14 把 `-Wint-conversion` 升成硬错误，所以这里明确降级为警告。
 */
const RELAX = ['-Wno-int-conversion', '-Wno-incompatible-pointer-types',
  '-Wno-int-to-pointer-cast', '-Wno-pointer-to-int-cast'];

/**
 * 与 TypeScript CLC 选同一套优化档位（`src/cli/clc_cli_native.ts` 的
 * `resolveClcOptFlags`）。**这一步不是性能优化，而是判据要求**：
 * `-O3 -march=... -flto` 下 GCC 会做 FMA 收缩（`a*b+c` 融合），浮点位模式
 * 与 `-O2`（默认 SSE2）不同；D3D12 门禁用 `sl_cn_f32_bits_sum` 对拍矩阵位和，
 * 档位不一致会表现为"数值不同"，但源码与语义并没有差异。
 */
function resolveOptFlags(gcc) {
  const forced = process.env.SEED_CLC_MARCH;
  let march = '';
  if (forced) {
    march = forced === 'none' ? '' : `-march=${forced}`;
  } else {
    try {
      const out = execFileSync(gcc, ['-march=native', '-Q', '--help=target'],
        { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
      march = /-mavx512f\s+\[enabled\]/.test(out) ? '-march=x86-64-v4' : '-march=native';
    } catch {
      march = '-march=native';
    }
  }
  const flags = ['-O3'];
  if (march) flags.push(march);
  if (process.env.SEED_CLC_LTO !== '0') flags.push('-flto');
  return flags;
}

/** 从 seed 源码里收集 `c_link "a" "b"` → `['-la', '-lb']`。 */
function linkLibs(seedSource) {
  const libs = [];
  const lineRe = /^\s*c_link\s+(.+)$/gm;
  let line;
  while ((line = lineRe.exec(seedSource))) {
    const quoted = /"([^"]+)"/g;
    let q;
    while ((q = quoted.exec(line[1]))) libs.push(`-l${q[1]}`);
  }
  return libs;
}

/**
 * 编译并运行 seed，返回程序的 stdout。
 * @param {{seedPath: string, work: string, run: Function, gcc: string}} opts
 *   `run(exe, args)`：调用方（各 acceptance 脚本）已有的执行器（cwd=work、env=ENV）。
 *   `gcc`：MinGW gcc 路径。
 */
function runSeed({ seedPath, work, run, gcc }) {
  if (process.env.CLC_SELFHOST !== '1') {
    return run(process.execPath, [TS_CLI, seedPath, '--compile-c', '-o', path.join(work, 'seed.c')]);
  }
  if (!fs.existsSync(STAGE0)) {
    throw new Error(`CLC_SELFHOST=1 但找不到签入的 selfhost 编译器: ${STAGE0}`);
  }
  if (!gcc) throw new Error('CLC_SELFHOST=1 需要 MinGW gcc（见 tools/resolve-gcc.js）');

  const cFile = path.join(work, 'seed.c');
  run(STAGE0, [seedPath, cFile]);

  const exe = path.join(work, 'seed_selfhost.exe');
  const libs = linkLibs(fs.readFileSync(seedPath, 'utf8'));
  run(gcc, [...resolveOptFlags(gcc), '-w', ...RELAX, cFile,
    '-I', path.join(ROOT, 'tools', 'clc'), '-I', ROOT,
    '-o', exe, ...libs]);
  return run(exe, []);
}

module.exports = { runSeed };
