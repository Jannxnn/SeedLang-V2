#!/usr/bin/env node
/**
 * JIT 语义 oracle 门禁（四路差分）。
 *
 * 同一组数值热点样例，四路独立执行并比对结果：
 *   1. AST 解释器          node dist/cli.js <file>
 *   2. 字节码 VM           node dist/cli.js --vm <file>
 *   3. CLC 原生            compileToC -> gcc -> exe
 *   4. WASM（in-process）  CLC 生成 C -> clang wasm32 -> wasm.call
 *
 * wasm 这一路的价值不是速度，而是**确定性**：它不依赖 V8 的形状命中/tier-up，
 * 结果只取决于 CLC 生成代码 + clang，可作为将来恢复整程序 JIT 时的语义基线。
 *
 * 样例刻意覆盖 JS JIT 容易折叠/specialize 出错的形态：
 *   多分支 if/else、嵌套循环、多局部变量、break、浮点缩放。
 * 除零/字符串拼接这类语义边界不在这里（wasm 白名单只吃纯标量函数体），
 * 由 tools/diff-engines.js 的三后端差分覆盖。
 *
 * 用法:
 *   node tools/verify-jit-oracle.js             # 全部样例
 *   node tools/verify-jit-oracle.js --only N    # 只跑第 N 个（0-based，调试用）
 *   node tools/verify-jit-oracle.js --skip-wasm # 跳过 wasm（clang 不可用时）
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const TOOL_WASM = path.join(__dirname, 'clc-jit-wasm.js');
const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
const { resolveGcc, envWithCompilerOnPath } = require('./resolve-gcc');
const { compileWasmHot } = require('./clc-jit-wasm.js');

const argv = process.argv.slice(2);
const valueOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const ONLY = argv.includes('--only') ? Number(valueOf('--only', '-1')) : -1;
const SKIP_WASM = argv.includes('--skip-wasm');
const TOL = 1e-9;

// ---------------------------------------------------------------------------
// 样例：body 是 hot 函数体（必须以 return acc 结尾，满足 wasm guard）
// ---------------------------------------------------------------------------
const SAMPLES = [
  {
    name: 'linear',
    body: `  acc = 0.0
  for (i = 0; i < n; i = i + 1) {
    acc = acc + a[i] * s + t
  }
  return acc`,
    a: [1, 2, 3, 4, 5], n: 5, s: 2, t: 0.5, reps: 1000,
  },
  {
    name: 'branch',
    body: `  acc = 0.0
  for (i = 0; i < n; i = i + 1) {
    v = a[i]
    if v < 2.0 { acc = acc + v * s }
    else { if v < 4.0 { acc = acc + v * t } else { acc = acc - v } }
  }
  return acc`,
    a: [1, 2, 3, 4, 5], n: 5, s: 2, t: 0.5, reps: 1000,
  },
  {
    name: 'nested-loop',
    body: `  acc = 0.0
  for (i = 0; i < n; i = i + 1) {
    for (j = 0; j < n; j = j + 1) {
      acc = acc + a[i] * a[j] * s + t
    }
  }
  return acc`,
    a: [1, 2, 3, 4, 5], n: 5, s: 2, t: 0.5, reps: 200,
  },
  {
    name: 'break',
    body: `  acc = 0.0
  for (i = 0; i < n; i = i + 1) {
    v = a[i] * s + t
    if v > 8.0 { break }
    acc = acc + v
  }
  return acc`,
    a: [1, 2, 3, 4, 5], n: 5, s: 2, t: 0.5, reps: 1000,
  },
  {
    name: 'manyvars',
    body: `  v0 = a[0] * 1
  v1 = a[1] * 2
  v2 = a[2] * 3
  v3 = a[3] * 4
  v4 = a[4] * 5
  v5 = v0 + v1
  v6 = v2 + v3
  v7 = v4 + v5
  v8 = v6 + v7
  acc = v8 + s + t
  return acc`,
    a: [1, 2, 3, 4, 5], n: 5, s: 2, t: 0.5, reps: 1000,
  },
  {
    name: 'float-scale',
    body: `  acc = 0.0
  for (i = 0; i < n; i = i + 1) {
    acc = acc + a[i] * s
    acc = acc * 0.999
    acc = acc + t * 0.001
  }
  return acc`,
    a: [1.1, 2.2, 3.3, 4.4, 5.5], n: 5, s: 0.333, t: 7.7, reps: 1000,
  },
];

function makeSource(sample) {
  const arr = sample.a.join(' ');
  const callArgs = `${sample.n} ${sample.s} ${sample.t}`;
  return [
    '// @clc-jit hot',
    `fn hot(a: any, n: double, s: double, t: double) {`,
    sample.body,
    '}',
    `a = [${arr}]`,
    'r = 0.0',
    `for (k = 0; k < ${sample.reps}; k = k + 1) {`,
    `  r = r + hot(a, ${callArgs})`,
    '}',
    'print(r)',
    '',
  ].join('\n');
}

function lastNumber(text) {
  const lines = String(text || '').trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(lines[i])) return Number(lines[i]);
  }
  return NaN;
}

function runCli(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...(env || {}) },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  });
  if (r.status !== 0) throw new Error(`CLI exited ${r.status}: ${r.stderr || r.stdout}`);
  return lastNumber(r.stdout);
}

function runInterp(file) { return runCli([file]); }
function runVm(file) { return runCli(['--vm', file]); }

function runClc(source, file) {
  const cCode = compileToC(source, { sourcePath: file });
  const gcc = resolveGcc();
  const env = envWithCompilerOnPath(gcc) || process.env;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jit-oracle-clc-'));
  try {
    const cFile = path.join(tmp, 'p.c');
    const exe = path.join(tmp, 'p.exe');
    fs.writeFileSync(cFile, cCode, 'utf8');
    execFileSync(gcc, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-o', exe, cFile, '-lm'],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
    const r = spawnSync(exe, [], { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    if (r.status !== 0) throw new Error(`clc exe exited ${r.status}: ${r.stderr || r.stdout}`);
    return lastNumber(r.stdout);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

function runWasm(source, file, sample) {
  const wasm = compileWasmHot(source, file);
  let r = 0;
  for (let k = 0; k < sample.reps; k++) {
    const v = wasm.call(sample.a, sample.n, sample.s, sample.t);
    if (v === undefined) throw new Error('wasm call returned undefined (guard failed)');
    r += v;
  }
  return r;
}

function close(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) / scale <= TOL;
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jit-oracle-'));
  let failed = 0;
  try {
    const samples = ONLY >= 0 ? [SAMPLES[ONLY]].filter(Boolean) : SAMPLES;
    if (samples.length === 0) {
      console.error(`--only ${ONLY} out of range (0..${SAMPLES.length - 1})`);
      process.exit(2);
    }
    console.log(`JIT oracle: ${samples.length} samples, tolerance=${TOL}`);
    console.log('-'.repeat(78));
    for (const s of samples) {
      const file = path.join(tmp, s.name + '.seed');
      const source = makeSource(s);
      fs.writeFileSync(file, source, 'utf8');
      const row = { name: s.name };
      try {
        row.interp = runInterp(file);
        row.vm = runVm(file);
        row.clc = runClc(source, file);
        row.wasm = SKIP_WASM ? NaN : runWasm(source, file, s);
        const vals = [row.interp, row.vm, row.clc].concat(SKIP_WASM ? [] : [row.wasm]);
        const ok = vals.every((v) => close(v, vals[0]));
        row.ok = ok;
        if (!ok) failed++;
      } catch (e) {
        row.ok = false;
        row.error = e && e.message ? e.message : String(e);
        failed++;
      }
      const fmt = (v) => Number.isFinite(v) ? v.toFixed(6) : String(v);
      console.log(`  ${row.ok ? 'PASS' : 'FAIL'} ${s.name.padEnd(14)} interp=${fmt(row.interp)} vm=${fmt(row.vm)} clc=${fmt(row.clc)} wasm=${SKIP_WASM ? 'skip' : fmt(row.wasm)}${row.error ? '  ERR=' + row.error.slice(0, 80) : ''}`);
    }
    console.log('-'.repeat(78));
    if (failed) {
      console.log(`  RESULT: ${failed}/${samples.length} FAILED`);
      process.exit(1);
    }
    console.log(`  RESULT: ${samples.length}/${samples.length} PASS (四路一致)`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

main();
