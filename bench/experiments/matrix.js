/**
 * 编译器 / flag 矩阵实验（临时脚本，不进仓库）
 *
 * 目的：回答「-O3 -march=native 是不是最优」「哪些隐性 flag 有真实收益」。
 * 方法：每个 test 生成一次 C，用不同 flag 编译多份 exe，交错采样 + 每轮内部配对。
 * 判据：per-round ratio 的中位数（同轮两次测量面对同一段系统状态，比跨轮取最小稳）。
 */
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DIR = __dirname;
const GCC = 'C:\\msys64\\ucrt64\\bin\\gcc.exe';
const GCC_DIR = path.dirname(GCC);
const env = { ...process.env, PATH: `${GCC_DIR};${process.env.PATH || ''}` };

const TESTS = [
  { name: 'fib', n: '42', reps: '3' },
  { name: 'loop', n: '1000000000' },
  { name: 'array', n: '80000000' },
  { name: 'nested', n: '25000' },
  { name: 'math', n: '50000000' },
];

const VARIANTS = [
  { id: 'O2', flags: ['-O2'] },
  { id: 'O3', flags: ['-O3'] },
  { id: 'O3n', flags: ['-O3', '-march=native'] },
  { id: 'O2n', flags: ['-O2', '-march=native'] },
  { id: 'O3n+ipa', flags: ['-O3', '-march=native', '-fipa-pta'] },
  { id: 'O3n+lto', flags: ['-O3', '-march=native', '-flto'] },
  { id: 'Ofast', flags: ['-Ofast', '-march=native'] },
  { id: 'O3n+noplt', flags: ['-O3', '-march=native', '-fno-plt'] },
  {
    id: 'O3n+param',
    flags: ['-O3', '-march=native', '--param', 'large-function-insns=100000',
      '--param', 'large-function-growth=1000', '--param', 'inline-unit-growth=200'],
  },
];

function sh(cmd, args) {
  const r = cp.spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} failed: ${String(r.stderr || '').slice(0, 300)}`);
  return r;
}

function build(test) {
  const cFile = path.join(DIR, `${test.name}.c`);
  if (!fs.existsSync(cFile)) {
    sh(process.execPath, [path.join(ROOT, 'dist', 'cli.js'),
      path.join(ROOT, 'bench', 'honest', 'seedlang', `${test.name}.seed`),
      '--compile-c', '--no-memo', '-o', cFile]);
  }
  const exes = {};
  for (const v of VARIANTS) {
    const exe = path.join(DIR, `${test.name}__${v.id.replace(/[+]/g, '_')}.exe`);
    sh(GCC, [...v.flags, cFile, '-o', exe, '-lm']);
    exes[v.id] = exe;
  }
  return exes;
}

function runOnce(exe, test) {
  const t0 = process.hrtime.bigint();
  const r = cp.spawnSync(exe, [], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, BENCH_N: test.n, BENCH_REPS: test.reps || '1' },
    encoding: 'utf8',
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.status !== 0) throw new Error(`${path.basename(exe)} exit ${r.status}`);
  return { ms, out: String(r.stdout).trim() };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const runs = parseInt(process.argv[2] || '3', 10);
const only = process.argv[3] ? process.argv[3].split(',') : null;
const tests = only ? TESTS.filter(t => only.includes(t.name)) : TESTS;
const base = 'O3n';

console.log('compiler/flag matrix  (baseline = O3n = -O3 -march=native, 生产路径当前配置)');
console.log(`gcc: ${GCC}   runs: ${runs}`);
console.log();

for (const test of tests) {
  let exes;
  try { exes = build(test); } catch (e) { console.log(`${test.name}: BUILD FAILED ${e.message}`); continue; }

  // 预热一轮，避免首次页面缓存/杀软扫描影响
  for (const v of VARIANTS) runOnce(exes[v.id], test);

  const ratios = {};
  const outs = {};
  for (const v of VARIANTS) { ratios[v.id] = []; outs[v.id] = new Set(); }

  for (let r = 0; r < runs; r++) {
    // 每轮内轮换起点，抵消固定顺序偏差
    const order = VARIANTS.map((_, i) => VARIANTS[(i + r) % VARIANTS.length]);
    const ms = {};
    for (const v of order) {
      const res = runOnce(exes[v.id], test);
      ms[v.id] = res.ms;
      outs[v.id].add(res.out);
    }
    for (const v of VARIANTS) ratios[v.id].push(ms[v.id] / ms[base]);
  }

  const consistent = new Set(VARIANTS.map(v => [...outs[v.id]].join('|'))).size === 1;

  console.log(`── ${test.name}  n=${test.n}  ${consistent ? '全部输出一致' : '⚠ 输出不一致!'}`);
  const sorted = VARIANTS.map(v => ({ id: v.id, r: median(ratios[v.id]) })).sort((a, b) => a.r - b.r);
  for (const s of sorted) {
    const mark = s.id === base ? ' ←base' : '';
    const delta = s.id === base ? '' : ` (${((s.r - 1) * 100).toFixed(1)}%)`;
    console.log(`   ${s.id.padEnd(12)} ${s.r.toFixed(3)}x${delta}${mark}`);
  }
  console.log();
}
