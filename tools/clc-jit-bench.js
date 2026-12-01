#!/usr/bin/env node
/**
 * 函数级 CLC-JIT 原型性能对照。
 *
 * 对比：
 *   VM：解释/JS-JIT 执行 N 次 hot(a,5,2,0.5)
 *   native：CLC 生成 C + 原生 runner 执行同样次数
 *
 * 为避开 native runner 进程启动 / 运行时初始化的固定成本，脚本会同时测一组
 * 小样本，用差值估算「每次调用」的增量耗时，并同时报告原始总耗时。
 *
 * 注意：这是阶段 0 原型，native 侧仍是独立 runner，不包含 VM 调用边界；
 * 只证明 CLC 生成的热点函数可作为原生加速岛工作，不代表完整 JIT 收益。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const TOOL = path.join(__dirname, 'clc-jit-prototype.js');
const SEED = path.join(ROOT, 'tests', 'jit', 'hot_loop_parity.seed');

function argValue(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function makeVmSeed(file, reps) {
  const src = [
    'fn hot(a, n, s, t) {',
    '  acc = 0.0',
    '  for (i = 0; i < n; i = i + 1) {',
    '    acc = acc + a[i] * s + t',
    '  }',
    '  return acc',
    '}',
    '',
    'a = [1.0 2.0 3.0 4.0 5.0]',
    'r = 0.0',
    `for (k = 0; k < ${reps}; k = k + 1) {`,
    '  r = r + hot(a, 5.0, 2.0, 0.5)',
    '}',
    'print(r)',
    '',
  ].join('\n');
  fs.writeFileSync(file, src, 'utf8');
}

function lastNumber(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(lines[i])) return Number(lines[i]);
  }
  return NaN;
}

function runVm(tmp, reps) {
  const file = path.join(tmp, `bench_${reps}.seed`);
  makeVmSeed(file, reps);
  const t0 = Date.now();
  const out = execFileSync(process.execPath, [CLI, '--vm', file], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { ms: Date.now() - t0, result: lastNumber(out) };
}

function runNative(reps) {
  const out = execFileSync(process.execPath, [TOOL, SEED, 'hot', '--repeat', String(reps), '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const r = JSON.parse(out.trim());
  return { ms: Number(r.nativeMs), result: Number(r.actual) };
}

function main() {
  const reps = Math.max(2, Number(argValue('--reps', '100000')) || 100000);
  const small = Math.max(1, Math.min(1000, Math.floor(reps / 100)));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-clc-jit-bench-'));
  try {
    const vmBig = runVm(tmp, reps);
    const vmSmall = runVm(tmp, small);
    const nativeBig = runNative(reps);
    const nativeSmall = runNative(small);

    const deltaCalls = reps - small;
    const vmPerCall = (vmBig.ms - vmSmall.ms) / deltaCalls;
    const nativePerCall = (nativeBig.ms - nativeSmall.ms) / deltaCalls;
    const incrementalSpeedup = vmPerCall / nativePerCall;
    const totalSpeedup = vmBig.ms / nativeBig.ms;

    const relErr = Math.abs(vmBig.result - nativeBig.result) / Math.max(1, Math.abs(vmBig.result));
    console.log('='.repeat(68));
    console.log(`  CLC-JIT 原型性能对照 (${reps} calls, small=${small})`);
    console.log('='.repeat(68));
    console.log(`  VM total      ${String(vmBig.ms).padStart(7)} ms   result=${vmBig.result}`);
    console.log(`  native total  ${String(nativeBig.ms).padStart(7)} ms   result=${nativeBig.result}`);
    console.log(`  VM /call      ${vmPerCall.toFixed(4)} ms`);
    console.log(`  native /call  ${nativePerCall.toFixed(4)} ms`);
    console.log(`  speedup       total=${totalSpeedup.toFixed(2)}x  incremental=${incrementalSpeedup.toFixed(2)}x`);
    console.log(`  parity        ${relErr <= 1e-9 ? 'PASS' : 'FAIL ' + relErr}`);

    if (!Number.isFinite(vmBig.result) || relErr > 1e-9) process.exit(1);

    const min = Number(process.env.SEED_CLC_JIT_MIN_SPEEDUP || '0');
    if (min > 0 && incrementalSpeedup < min) {
      console.error(`[bench] incremental speedup ${incrementalSpeedup.toFixed(2)}x < required ${min}x`);
      process.exit(1);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

main();
