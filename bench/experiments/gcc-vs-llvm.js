/**
 * GCC vs LLVM(clang) 对比 —— 同一份 CLC 生成的 C，同一档 -march=x86-64-v4。
 * 临时实验脚本。
 */
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const GCC = 'C:\\msys64\\ucrt64\\bin\\gcc.exe';
const CLANG = 'C:\\msys64\\clang64\\bin\\clang.exe';
const env = {
  ...process.env,
  PATH: [path.dirname(CLANG), path.dirname(GCC), process.env.PATH || ''].join(';'),
};

const TESTS = [
  { name: 'fib', n: '42', reps: '3' },
  { name: 'loop', n: '1000000000' },
  { name: 'array', n: '80000000' },
  { name: 'nested', n: '25000' },
  { name: 'string', n: '20000000' },
  { name: 'math', n: '50000000' },
];

const VARIANTS = [
  { id: 'gcc', exe: GCC, flags: ['-O3', '-march=x86-64-v4', '-flto', '-w'] },
  { id: 'clang', exe: CLANG, flags: ['-O3', '-march=x86-64-v4', '-w'] },
  { id: 'clang+lto', exe: CLANG, flags: ['-O3', '-march=x86-64-v4', '-flto', '-w'] },
];

function sh(cmd, args) {
  const r = cp.spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${path.basename(cmd)}: ${String(r.stderr || '').slice(-400)}`);
}

function runOnce(exe, t) {
  const t0 = process.hrtime.bigint();
  const r = cp.spawnSync(exe, [], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, BENCH_N: t.n, BENCH_REPS: t.reps || '1' },
    encoding: 'utf8',
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.status !== 0) throw new Error(`${path.basename(exe)} exit ${r.status}`);
  return { ms, out: String(r.stdout).trim() };
}

function med(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const runs = parseInt(process.argv[2] || '3', 10);
const rows = [];

console.log('GCC 15.2 (ucrt64)  vs  LLVM clang 21.1.8 (clang64)');
console.log('同一份 CLC 生成的 C，同为 -O3 -march=x86-64-v4');
console.log();

for (const t of TESTS) {
  const c = path.join(__dirname, `${t.name}.c`);
  if (!fs.existsSync(c)) {
    sh(process.execPath, [path.join(ROOT, 'dist', 'cli.js'),
      path.join(ROOT, 'bench', 'honest', 'seedlang', `${t.name}.seed`),
      '--compile-c', '--no-memo', '-o', c]);
  }
  const exes = {};
  for (const v of VARIANTS) {
    const e = path.join(__dirname, `${t.name}__x_${v.id.replace(/[+]/g, '_')}.exe`);
    sh(v.exe, [...v.flags, c, '-o', e, '-lm']);
    exes[v.id] = e;
  }
  for (const v of VARIANTS) runOnce(exes[v.id], t);

  const ratios = {}, outs = {}, abs = {};
  for (const v of VARIANTS) { ratios[v.id] = []; outs[v.id] = new Set(); abs[v.id] = []; }
  for (let r = 0; r < runs; r++) {
    const order = VARIANTS.map((_, i) => VARIANTS[(i + r) % VARIANTS.length]);
    const ms = {};
    for (const v of order) {
      const res = runOnce(exes[v.id], t);
      ms[v.id] = res.ms;
      outs[v.id].add(res.out);
    }
    for (const v of VARIANTS) { ratios[v.id].push(ms[v.id] / ms['gcc']); abs[v.id].push(ms[v.id]); }
  }
  const ok = new Set(VARIANTS.map(v => [...outs[v.id]].join('|'))).size === 1;
  const line = VARIANTS.map(v => `${v.id}=${med(ratios[v.id]).toFixed(3)}x`).join('  ');
  console.log(`${t.name.padEnd(7)} ${ok ? 'ok ' : '⚠ '} gcc ${med(abs['gcc']).toFixed(0)}ms  ${line}`);
  rows.push(Object.fromEntries(VARIANTS.map(v => [v.id, med(ratios[v.id])])));
}

console.log('\n中位比（gcc = 1.000）:');
for (const v of VARIANTS) {
  const m = med(rows.map(r => r[v.id]));
  console.log(`  ${v.id.padEnd(10)} ${m.toFixed(3)}x  (${((m - 1) * 100).toFixed(1)}%)`);
}
