#!/usr/bin/env node
/**
 * M6 渲染器试点 · 第八步门禁：顶点法线 + 方向光（Lambert）+ 世界矩阵进 CBV。
 *
 * 两边做同一件事：
 *   world0 = rot_y(30)+x=+1.2，world1 = rot_y(-30)+x=-1.2；mvp0/mvp1 = world*view*proj
 *   CBV 每槽 = mvp(64) + world(64) + lightDir(16) + lightColor(16)，两个 256 对齐槽
 *   顶点 24 个（6 面 x 4）交错 { POSITION, NORMAL }，stride 24；输入布局 2 元素
 *   根签名 = DESCRIPTOR_TABLE(CBV b0) + DESCRIPTOR_TABLE(SRV t0) + STATIC_SAMPLER(s0)
 *   PS = 棋盘纹理 * (0.25 + Lambert)，两次 DrawIndexedInstanced(36) -> 128x128 BMP
 *
 * 参考侧是 tools/clc/sl_d3d12_light_ref.c（C + d3d12.h），Seed 侧是
 * examples/clc/d3d12_light_seed.seed（extern interface，无 C shim）。
 * 判据：20 项布局 + vs/ps 字节数 + mvp/world/光照/顶点位和 + 索引和 + vb VA/大小 + 纹理和 + BMP。
 *
 * 用法：
 *   node tools/clc-d3d12-light-acceptance.js
 *   node tools/clc-d3d12-light-acceptance.js --keep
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
const SEED = path.join(ROOT, 'examples', 'clc', 'd3d12_light_seed.seed');
const REF = path.join(ROOT, 'tools', 'clc', 'sl_d3d12_light_ref.c');
const GCC = findDefaultMingwGcc();
const ENV = envWithCompilerOnPath(GCC || 'gcc');

const KEEP = process.argv.includes('--keep');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-d3d12-light-'));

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

  // 20 项布局 + vs/ps + mvp0/mvp1 + world0/world1 + lightDir/lightColor
  // + 顶点位和 + 索引和 + vb VA/大小 + 纹理字节和 = 33
  for (let i = 0; i < 33; i++) {
    if (seedNums[i] !== refNums[i]) {
      fail(`第 ${i + 1} 个数值不同: seed=${seedNums[i]} ref=${refNums[i]}`);
    }
  }

  const seedBmp = path.join(work, 'd3d12_light_seed.bmp');
  const refBmp = path.join(work, 'd3d12_light_ref.bmp');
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

  console.log('PASS d3d12-light: 布局 + 着色器字节数 + 位和/索引/VA/纹理和 + BMP 全部一致');
  console.log(`   size: ${a.length} bytes`);
  console.log(`   layout(20): ${refNums.slice(0, 20).join(' ')}`);
  console.log(`   shader bytes: vs=${refNums[20]} ps=${refNums[21]}`);
  console.log(`   mvp0_bits_sum: ${refNums[22]}`);
  console.log(`   mvp1_bits_sum: ${refNums[23]}`);
  console.log(`   world0_bits_sum: ${refNums[24]}`);
  console.log(`   world1_bits_sum: ${refNums[25]}`);
  console.log(`   light_dir_bits_sum: ${refNums[26]}`);
  console.log(`   light_color_bits_sum: ${refNums[27]}`);
  console.log(`   vertex_bits_sum: ${refNums[28]}`);
  console.log(`   vb_gpu_va: ${refNums[29]}`);
  console.log(`   vb_size: ${refNums[30]}`);
  console.log(`   index_sum: ${refNums[31]}`);
  console.log(`   texture_byte_sum: ${refNums[32]}`);
} finally {
  if (!KEEP) {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log(`   kept: ${work}`);
  }
}
