#!/usr/bin/env node
/**
 * M6 渲染器试点 · 第二步门禁：Seed 语言级 COM 驱动 D3D12 最小三角形。
 *
 * 两边做同一件事：
 *   D3D12CreateDevice -> queue / allocator / graphics command list / RTV heap
 *   -> 空根签名（D3D12SerializeRootSignature + CreateRootSignature）
 *   -> D3DCompile 现场编译 VS/PS -> CreateGraphicsPipelineState
 *   -> UPLOAD 堆顶点缓冲（3 顶点）-> ClearRenderTargetView + DrawInstanced(3)
 *   -> 屏障到 COPY_SOURCE -> CopyTextureRegion 到 READBACK 缓冲区
 *   -> 栅栏等待 -> Map -> 写 32bpp BMP
 *
 * 参考侧是 tools/clc/sl_d3d12_triangle_ref.c（C + d3d12.h），Seed 侧是
 * examples/clc/d3d12_triangle_seed.seed（extern interface，无 C shim）。
 * 判据：两个 BMP 逐字节一致。
 *
 * 用法：
 *   node tools/clc-d3d12-triangle-acceptance.js
 *   node tools/clc-d3d12-triangle-acceptance.js --keep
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
const SEED = path.join(ROOT, 'examples', 'clc', 'd3d12_triangle_seed.seed');
const REF = path.join(ROOT, 'tools', 'clc', 'sl_d3d12_triangle_ref.c');
const GCC = findDefaultMingwGcc();
const ENV = envWithCompilerOnPath(GCC || 'gcc');

const KEEP = process.argv.includes('--keep');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-d3d12-triangle-'));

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

  // 2) C 参考（需要 d3d12 + d3dcompiler）
  run(GCC, ['-O2', REF, '-o', path.join(work, 'ref.exe'), '-ld3d12', '-ld3dcompiler']);
  const refOut = run(path.join(work, 'ref.exe'), []);

  const seedBmp = path.join(work, 'd3d12_triangle_seed.bmp');
  const refBmp = path.join(work, 'd3d12_triangle_ref.bmp');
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

  /**
   * 布局自检：两边都会打印 sizeof/offsetof（前 11 个纯数字行）。结构体布局一旦
   * 与 d3d12.h 不一致，即使 BMP 偶然相同也说明不了问题，所以一并比对。
   * Seed 侧 stdout 前面还有 CLI 的编译日志，先只取纯数字行。
   */
  const seedLines = seedOut.trim().split(/\r?\n/).map((l) => l.trim());
  const refLines = refOut.trim().split(/\r?\n/).map((l) => l.trim());
  const seedNums = seedLines.filter((l) => /^-?\d+$/.test(l));
  for (let i = 0; i < 11; i++) {
    if (seedNums[i] !== refLines[i]) {
      fail(`布局输出第 ${i + 1} 行不同: seed=${seedNums[i]} ref=${refLines[i]}`);
    }
  }

  console.log('PASS d3d12-triangle: Seed BMP == C ref BMP（逐字节一致）');
  console.log(`   size: ${a.length} bytes`);
  console.log(`   layout: ${refLines.slice(0, 11).join(' ')}`);
  console.log(`   seed stdout: ${seedNums.slice(11).join(' | ')}`);
} finally {
  if (!KEEP) {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log(`   kept: ${work}`);
  }
}
