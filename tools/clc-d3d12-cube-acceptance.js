#!/usr/bin/env node
/**
 * M6 渲染器试点 · 第三步门禁：Seed 侧 mat4 / 相机 / 顶点组装。
 *
 * 两边做同一件事：
 *   mat4_rot_y + mat4_look_at + mat4_persp + mat4_mul（行主序 + 行向量）
 *   -> 8 个立方体角点 + 12 条边的索引 -> CPU 端 MVP 变换与透视除法
 *   -> UPLOAD 顶点缓冲（24 顶点）-> ClearRenderTargetView + DrawInstanced(24, LINELIST)
 *   -> 屏障到 COPY_SOURCE -> CopyTextureRegion 到 READBACK 缓冲区
 *   -> 栅栏等待 -> Map -> 写 128x128 32bpp BMP
 *
 * 参考侧是 tools/clc/sl_d3d12_cube_ref.c（C + d3d12.h），Seed 侧是
 * examples/clc/d3d12_cube_seed.seed（extern interface，无 C shim）。
 * 判据：
 *   1. 11 项 sizeof/offsetof 布局一致
 *   2. mvp 矩阵位模式校验和一致
 *   3. 24 个变换后顶点的位模式校验和一致
 *   4. 两个 BMP 逐字节一致
 *
 * 用法：
 *   node tools/clc-d3d12-cube-acceptance.js
 *   node tools/clc-d3d12-cube-acceptance.js --keep
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findDefaultMingwGcc, envWithCompilerOnPath } = require('./resolve-gcc');
const { runSeed } = require('./clc-selfhost-compile');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SEED = path.join(ROOT, 'examples', 'clc', 'd3d12_cube_seed.seed');
const REF = path.join(ROOT, 'tools', 'clc', 'sl_d3d12_cube_ref.c');
const GCC = findDefaultMingwGcc();
const ENV = envWithCompilerOnPath(GCC || 'gcc');

const KEEP = process.argv.includes('--keep');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-d3d12-cube-'));

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  console.error(`   work: ${work}`);
  process.exit(1);
}

function run(exe, args, opts = {}) {
  return execFileSync(exe, args, {
    cwd: work,
    env: ENV,
    encoding: 'utf8',
    timeout: 300000,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
}

try {
  if (!GCC) fail('找不到 MinGW gcc（见 tools/resolve-gcc.js）');

  // 1) Seed -> C -> exe，并由 CLI 立即运行（cwd 为临时目录，BMP 落在临时目录）
  const seedOut = runSeed({ seedPath: SEED, work, run, gcc: GCC });

  // 2) C 参考
  run(GCC, ['-O3', '-march=native', REF, '-o', path.join(work, 'ref.exe'), '-ld3d12', '-ld3dcompiler']);
  const refOut = run(path.join(work, 'ref.exe'), []);

  /** Seed 侧 stdout 前面有 CLI 的编译日志，只取纯数字行。 */
  const seedNums = seedOut.trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => /^-?\d+$/.test(l));
  const refNums = refOut.trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => /^-?\d+$/.test(l));

  // 11 项布局 + vs/ps 字节数 + mvp 位和 + 顶点位和
  for (let i = 0; i < 15; i++) {
    if (seedNums[i] !== refNums[i]) {
      fail(`第 ${i + 1} 个数值不同: seed=${seedNums[i]} ref=${refNums[i]}`);
    }
  }

  const seedBmp = path.join(work, 'd3d12_cube_seed.bmp');
  const refBmp = path.join(work, 'd3d12_cube_ref.bmp');
  if (!fs.existsSync(seedBmp)) fail(`Seed 未生成 BMP: ${seedBmp}`);
  if (!fs.existsSync(refBmp)) fail(`C 参考未生成 BMP: ${refBmp}`);

  const a = fs.readFileSync(seedBmp);
  const b = fs.readFileSync(refBmp);
  if (a.length !== b.length) {
    fail(`BMP 大小不同: seed=${a.length} ref=${b.length}`);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diff++;
  }
  if (diff !== 0) {
    fail(`BMP 有 ${diff} 个字节不同（共 ${a.length}）`);
  }

  console.log('PASS d3d12-cube: 布局 + mvp 位和 + 顶点位和 + BMP 全部与 C 参考一致');
  console.log(`   size: ${a.length} bytes`);
  console.log(`   layout: ${refNums.slice(0, 11).join(' ')}`);
  console.log(`   mvp_bits_sum: ${refNums[13]}`);
  console.log(`   vertex_bits_sum: ${refNums[14]}`);
} finally {
  if (!KEEP) {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log(`   kept: ${work}`);
  }
}
