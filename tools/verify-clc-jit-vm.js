#!/usr/bin/env node
/**
 * 验证 VM 内函数级 CLC-JIT（in-process WASM）：
 *   1. 不开启 JIT 时输出正确；
 *   2. 开启 JIT 后输出仍正确，并且 wasm 快路径确实执行过；
 *   3. 参数守卫：不同参数集必须各自算出正确结果（不能串缓存）。
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

const CASES = [
  { seed: 'tests/jit/hot_loop_vm_clc.seed', expected: '32500' },
  { seed: 'tests/jit/hot_loop_guard.seed', expected: '8000' },
];

function run(seedRel, withJit) {
  const env = { ...process.env };
  if (withJit) {
    env.SEED_CLC_JIT = '1';
    env.SEED_CLC_JIT_VERBOSE = '1';
  } else {
    delete env.SEED_CLC_JIT;
    delete env.SEED_CLC_JIT_DEMO;
    delete env.SEED_CLC_JIT_VERBOSE;
  }
  const r = spawnSync(process.execPath, [CLI, '--vm', path.join(ROOT, seedRel)], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status !== 0) {
    throw new Error(`VM exited ${r.status}: ${r.stderr || r.stdout}`);
  }
  return { stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '') };
}

function lastLine(text) {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

function main() {
  let failed = false;
  for (const c of CASES) {
    const plainRun = run(c.seed, false);
    const jitRun = run(c.seed, true);
    const plain = lastLine(plainRun.stdout);
    const jitted = lastLine(jitRun.stdout);
    const wasmActive = /wasm fast path active/.test(jitRun.stderr);
    console.log(`[clc-jit-vm] ${path.basename(c.seed)} plain=${plain} jitted=${jitted} wasmActive=${wasmActive}`);

    if (plain !== c.expected || jitted !== c.expected) {
      console.error(`[clc-jit-vm] FAIL ${c.seed}: expected ${c.expected}`);
      failed = true;
      continue;
    }
    if (!wasmActive) {
      console.error(`[clc-jit-vm] FAIL ${c.seed}: wasm fast path was not used`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
  console.log('[clc-jit-vm] PASS');
}

main();
