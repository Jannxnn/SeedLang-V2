#!/usr/bin/env node
/**
 * CLC->WASM JIT 端到端基准（诚实口径）。
 *
 * 对比同一份 SeedLang 脚本在 --vm 下的两种执行：
 *   plain : 原生字节码 / VM 自带 leaf+loop JS JIT
 *   jit   : 预热阈值后热函数调用改走 in-process wasm
 *
 * 重要结论（2026-11-29 实测）：
 *   对纯数值热点，VM 自带的 leaf/loop JS JIT 已把函数编译成 JS，V8 优化后
 *   与 wasm 同量级。wasm 路线在此类负载上**没有数量级加速**，本基准如实报告。
 *   wasm 的价值是可移植确定性、覆盖 leaf JIT 不认的函数、性能下限稳定，
 *   而不是"比 V8 JIT 更快"。首次运行含 clang 编译（冷启动约 3-4s），缓存命中后
 *   编译降到 ~0.2s。
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SEED = path.join(ROOT, 'tests', 'jit', 'hot_loop_heavy.seed');

function lastNumber(text) {
  const lines = String(text || '').trim().split(/\r?\n/);
  const l = lines[lines.length - 1];
  return l ? Number(l.trim()) : NaN;
}

function run(withJit) {
  const env = { ...process.env };
  if (withJit) env.SEED_CLC_JIT = '1';
  else { delete env.SEED_CLC_JIT; delete env.SEED_CLC_JIT_DEMO; }
  delete env.SEED_CLC_JIT_VERBOSE;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, '--vm', SEED], {
    cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ms = Date.now() - t0;
  if (r.status !== 0) throw new Error(`VM exited ${r.status}: ${r.stderr || r.stdout}`);
  return { ms, result: lastNumber(r.stdout) };
}

function main() {
  // 先预热 wasm 缓存（一次冷编译），再各取多次最小值，测稳态。
  run(true);
  let plainMs = Infinity, jitMs = Infinity, result = null;
  for (let i = 0; i < 5; i++) {
    const p = run(false);
    const j = run(true);
    plainMs = Math.min(plainMs, p.ms);
    jitMs = Math.min(jitMs, j.ms);
    result = j.result;
  }
  const ratio = plainMs / jitMs;
  console.log('='.repeat(66));
  console.log('  CLC->WASM JIT 端到端基准 (缓存命中后的稳态)');
  console.log('='.repeat(66));
  console.log(`  plain VM    ${String(plainMs).padStart(6)} ms`);
  console.log(`  wasm JIT    ${String(jitMs).padStart(6)} ms`);
  console.log(`  plain/wasm  ${ratio.toFixed(2)}x  (>1 表示 wasm 更快)`);
  console.log(`  result      ${result}`);
  console.log('  注：纯数值热点 VM 自带 JS JIT 已很高效，wasm 通常同量级。');
  console.log('  wasm 的价值在可移植确定性 + 覆盖 leaf-JIT 盲区，不承诺数量级加速。');
  // 只做正确性门禁：结果必须一致；不强制速度阈值。
  const plainResult = run(false).result;
  if (plainResult !== result) {
    console.error(`[bench] FAIL: result mismatch plain=${plainResult} jit=${result}`);
    process.exit(1);
  }
  console.log('  parity      PASS');
}

main();
