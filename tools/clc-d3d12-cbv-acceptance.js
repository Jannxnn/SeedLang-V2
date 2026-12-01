#!/usr/bin/env node
/**
 * M6 渲染器试点 · 第七步门禁：常量缓冲（CBV）+ 每对象矩阵 + 两次绘制。
 *
 * 两边做同一件事：
 *   model0 = rot_y(30)+x=+1.2，model1 = rot_y(-30)+x=-1.2 -> mvp0/mvp1（UPLOAD CBV 两个槽）
 *   根签名 = DESCRIPTOR_TABLE(CBV b0) + DESCRIPTOR_TABLE(SRV t0) + STATIC_SAMPLER(s0)
 *   程序化 8x8 棋盘 R8G8B8A8 -> UPLOAD 缓冲 -> CopyTextureRegion -> DEFAULT 纹理
 *   着色器可见 CBV_SRV_UAV 堆 3 个描述符：SRV(0) / CBV0(1) / CBV1(2)
 *   两次 DrawIndexedInstanced(36)，绘制间切换根描述符表 0 -> 回读 -> 128x128 BMP
 *
 * 参考侧是 tools/clc/sl_d3d12_cbv_ref.c（C + d3d12.h），Seed 侧是
 * examples/clc/d3d12_cbv_seed.seed（extern interface，无 C shim）。
 * 判据：20 项布局 + vs/ps 字节数 + mvp0/mvp1/顶点位和 + vb GPU VA + 纹理字节和 + BMP 逐字节。
 *
 * 用法：
 *   node tools/clc-d3d12-cbv-acceptance.js
 *   node tools/clc-d3d12-cbv-acceptance.js --keep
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
const SEED = path.join(ROOT, 'examples', 'clc', 'd3d12_cbv_seed.seed');
const REF = path.join(ROOT, 'tools', 'clc', 'sl_d3d12_cbv_ref.c');
const GCC = findDefaultMingwGcc();
const ENV = envWithCompilerOnPath(GCC || 'gcc');

const KEEP = process.argv.includes('--keep');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-d3d12-cbv-'));

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  console.error(`   work: ${work}`);
  process.exit(1);
}

function run(exe, args) {
  return execFileSync(exe, args, {
    cwd: work,
    env: ENV,
    encoding: 'utf8',
    timeout: 300000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

try {
  if (!GCC) fail('找不到 MinGW gcc（见 tools/resolve-gcc.js）');

  const seedOut = runSeed({ seedPath: SEED, work, run, gcc: GCC });

  run(GCC, ['-O3', '-march=native', REF, '-o', path.join(work, 'ref.exe'), '-ld3d12', '-ld3dcompiler']);
  const refOut = run(path.join(work, 'ref.exe'), []);

  const seedNums = seedOut.trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => /^-?\d+$/.test(l));
  const refNums = refOut.trim().split(/\r?\n/).map((l) => l.trim()).filter((l) => /^-?\d+$/.test(l));

  // 20 项布局 + vs/ps 字节数 + mvp0/mvp1 位和 + 顶点位和 + vb GPU VA + 纹理字节和
  for (let i = 0; i < 27; i++) {
    if (seedNums[i] !== refNums[i]) {
      fail(`第 ${i + 1} 个数值不同: seed=${seedNums[i]} ref=${refNums[i]}`);
    }
  }

  const seedBmp = path.join(work, 'd3d12_cbv_seed.bmp');
  const refBmp = path.join(work, 'd3d12_cbv_ref.bmp');
  if (!fs.existsSync(seedBmp)) fail(`Seed 未生成 BMP: ${seedBmp}`);
  if (!fs.existsSync(refBmp)) fail(`C 参考未生成 BMP: ${refBmp}`);

  const a = fs.readFileSync(seedBmp);
  const b = fs.readFileSync(refBmp);
  if (a.length !== b.length) fail(`BMP 大小不同: seed=${a.length} ref=${b.length}`);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diff++;
  }
  if (diff !== 0) fail(`BMP 有 ${diff} 个字节不同（共 ${a.length}）`);

  console.log('PASS d3d12-cbv: 布局 + 着色器字节数 + 位和/VA/纹理和 + BMP 全部一致');
  console.log(`   size: ${a.length} bytes`);
  console.log(`   layout(20): ${refNums.slice(0, 20).join(' ')}`);
  console.log(`   shader bytes: vs=${refNums[20]} ps=${refNums[21]}`);
  console.log(`   mvp0_bits_sum: ${refNums[22]}`);
  console.log(`   mvp1_bits_sum: ${refNums[23]}`);
  console.log(`   vertex_bits_sum: ${refNums[24]}`);
  console.log(`   vb_gpu_va: ${refNums[25]}`);
  console.log(`   texture_byte_sum: ${refNums[26]}`);
} finally {
  if (!KEEP) {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log(`   kept: ${work}`);
  }
}
