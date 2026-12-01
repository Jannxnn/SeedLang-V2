#!/usr/bin/env node
/**
 * M6 渲染器试点 · 第一步门禁：Seed 语言级 COM 驱动 D3D12 离屏清屏。
 *
 * 两边做同一件事：
 *   D3D12CreateDevice -> queue / allocator / graphics command list / RTV heap
 *   -> 64x64 R8G8B8A8_UNORM 渲染目标 -> ClearRenderTargetView
 *   -> 屏障到 COPY_SOURCE -> CopyTextureRegion 到 READBACK 缓冲区
 *   -> 栅栏等待 -> Map -> 写 32bpp BMP
 *
 * 参考侧是 tools/clc/sl_d3d12_clear_ref.c（C + d3d12.h），Seed 侧是
 * examples/clc/d3d12_clear_seed.seed（extern interface，无 C shim）。
 * 判据：两个 BMP 逐字节一致。
 *
 * 用法：
 *   node tools/clc-d3d12-clear-acceptance.js
 *   node tools/clc-d3d12-clear-acceptance.js --keep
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
const SEED = path.join(ROOT, 'examples', 'clc', 'd3d12_clear_seed.seed');
const REF = path.join(ROOT, 'tools', 'clc', 'sl_d3d12_clear_ref.c');
const GCC = findDefaultMingwGcc();
const ENV = envWithCompilerOnPath(GCC || 'gcc');

const KEEP = process.argv.includes('--keep');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-d3d12-clear-'));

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
  run(GCC, ['-O2', REF, '-o', path.join(work, 'ref.exe'), '-ld3d12']);
  run(path.join(work, 'ref.exe'), []);

  const seedBmp = path.join(work, 'd3d12_clear_seed.bmp');
  const refBmp = path.join(work, 'd3d12_clear_ref.bmp');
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

  console.log('PASS d3d12-clear: Seed BMP == C ref BMP（逐字节一致）');
  console.log(`   size: ${a.length} bytes`);
  console.log(`   seed stdout: ${seedOut.trim().split(/\r?\n/).join(' | ')}`);
} finally {
  if (!KEEP) {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log(`   kept: ${work}`);
  }
}
