#!/usr/bin/env node
/**
 * M6 渲染器试点 · 第九步门禁：轨道相机动画 + 多帧输出。
 *
 * 两边做同一件事：
 *   共 4 帧；第 f 帧相机 yaw=15*f 度，eye=(3.2*sin,1.2,3.2*cos) 看向原点；透视不变
 *   两个立方体模型固定（rot_y ±30 + 平移 x=±1.2），每帧重算 view/mvp
 *   每帧独立 512B UPLOAD CBV（两槽 0/256）+ 独立 allocator/command list
 *   描述符堆 = 1 SRV + 8 CBV（2 对象 x 4 帧）= 9，CBV 槽 = 1+f*2+obj
 *   顶点 24 个交错 { POSITION, NORMAL }，stride 24；输入布局 2 元素
 *   一次 ExecuteCommandLists(4) -> 回读 4*65536 字节 -> 每帧一个 128x128 BMP
 *
 * 参考侧是 tools/clc/sl_d3d12_anim_ref.c（C + d3d12.h），Seed 侧是
 * examples/clc/d3d12_anim_seed.seed（extern interface，无 C shim）。
 * 判据：20 项布局 + vs/ps + 每帧 view/mvp0/mvp1 位和 + 顶点位和 + 索引和
 *       + vb VA/大小 + 纹理和（共 39）+ 4 个 BMP 逐字节。
 *
 * 用法：
 *   node tools/clc-d3d12-anim-acceptance.js
 *   node tools/clc-d3d12-anim-acceptance.js --keep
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
const SEED = path.join(ROOT, 'examples', 'clc', 'd3d12_anim_seed.seed');
const REF = path.join(ROOT, 'tools', 'clc', 'sl_d3d12_anim_ref.c');
const GCC = findDefaultMingwGcc();
const ENV = envWithCompilerOnPath(GCC || 'gcc');

const KEEP = process.argv.includes('--keep');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-d3d12-anim-'));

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

  // 20 项布局 + vs/ps + 每帧(view,mvp0,mvp1)=12 + 顶点位和 + vb VA/大小
  // + 索引和 + 纹理字节和 = 39
  for (let i = 0; i < 39; i++) {
    if (seedNums[i] !== refNums[i]) {
      fail(`第 ${i + 1} 个数值不同: seed=${seedNums[i]} ref=${refNums[i]}`);
    }
  }

  // 4 帧 BMP 逐字节对拍。
  for (let f = 0; f < 4; f++) {
    const seedBmp = path.join(work, `d3d12_anim_seed_${f}.bmp`);
    const refBmp = path.join(work, `d3d12_anim_ref_${f}.bmp`);
    if (!fs.existsSync(seedBmp)) fail(`Seed 未生成 BMP: ${seedBmp}`);
    if (!fs.existsSync(refBmp)) fail(`C 参考未生成 BMP: ${refBmp}`);

    const a = fs.readFileSync(seedBmp);
    const b = fs.readFileSync(refBmp);
    if (a.length !== b.length) fail(`第 ${f} 帧 BMP 大小不同: seed=${a.length} ref=${b.length}`);
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) diff++;
    }
    if (diff !== 0) fail(`第 ${f} 帧 BMP 有 ${diff} 个字节不同（共 ${a.length}）`);
  }

  console.log('PASS d3d12-anim: 布局 + 着色器字节数 + 每帧矩阵位和/顶点/索引/VA/纹理和 + 4 帧 BMP 全部一致');
  console.log(`   layout(20): ${refNums.slice(0, 20).join(' ')}`);
  console.log(`   shader bytes: vs=${refNums[20]} ps=${refNums[21]}`);
  for (let f = 0; f < 4; f++) {
    const o = 22 + f * 3;
    console.log(`   frame ${f}: view=${refNums[o]} mvp0=${refNums[o + 1]} mvp1=${refNums[o + 2]}`);
  }
  console.log(`   vertex_bits_sum: ${refNums[34]}`);
  console.log(`   vb_gpu_va: ${refNums[35]}`);
  console.log(`   vb_size: ${refNums[36]}`);
  console.log(`   index_sum: ${refNums[37]}`);
  console.log(`   texture_byte_sum: ${refNums[38]}`);
  console.log(`   frame pixel sums: ${refNums.slice(39, 43).join(' ')}`);
} finally {
  if (!KEEP) {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log(`   kept: ${work}`);
  }
}
