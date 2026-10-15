// 性能基准：同一计算任务，比较
//   SeedLang 解释器 / SeedLang VM / SeedLang→C(CLC) / Python / Node
// 任务选纯计算（无 I/O），避免环境差异干扰。
//
// 用法：node tools/perf-benchmark.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const NODE = process.execPath;
const PY = 'C:/Users/www61/.workbuddy-ai/binaries/python/envs/default/Scripts/python.exe';
const GCC = process.env.SEED_GCC || 'C:/msys64/ucrt64/bin/gcc.exe';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-'));

// ---------- 任务：埃拉托斯特尼筛 + 累加（纯计算）----------
const SEED = `fn sieve(n) {
    flags = []
    for i in range(n + 1) { push(flags true) }
    flags[0] = false
    flags[1] = false
    i = 2
    while i * i <= n {
        if flags[i] == true {
            j = i * i
            while j <= n {
                flags[j] = false
                j = j + i
            }
        }
        i = i + 1
    }
    cnt = 0
    for k in range(n + 1) {
        if flags[k] == true { cnt = cnt + 1 }
    }
    return cnt
}
total = 0
for r in range(20) {
    total = total + sieve(200000)
}
print(total)
`;

const PY_CODE = `def sieve(n):
    flags = [True] * (n + 1)
    flags[0] = flags[1] = False
    i = 2
    while i * i <= n:
        if flags[i]:
            for j in range(i * i, n + 1, i):
                flags[j] = False
        i += 1
    return sum(flags)


total = 0
for _ in range(20):
    total += sieve(200000)
print(total)
`;

const JS_CODE = `function sieve(n) {
  const flags = new Array(n + 1).fill(true);
  flags[0] = flags[1] = false;
  for (let i = 2; i * i <= n; i++) {
    if (flags[i]) {
      for (let j = i * i; j <= n; j += i) flags[j] = false;
    }
  }
  let cnt = 0;
  for (let k = 0; k <= n; k++) if (flags[k]) cnt++;
  return cnt;
}
let total = 0;
for (let r = 0; r < 20; r++) total += sieve(200000);
console.log(total);
`;

function timeIt(label, fn) {
  const t0 = Date.now();
  let out = '';
  try {
    out = fn();
  } catch (e) {
    console.log(`  ${label.padEnd(28)} 失败: ${String(e.message).split('\n')[0].slice(0, 70)}`);
    return null;
  }
  const ms = Date.now() - t0;
  console.log(`  ${label.padEnd(28)} ${String(ms).padStart(7)} ms   out=${String(out).trim().slice(0, 20)}`);
  return ms;
}

function main() {
  const seedFile = path.join(TMP, 'bench.seed');
  fs.writeFileSync(seedFile, SEED);
  const pyFile = path.join(TMP, 'bench.py');
  fs.writeFileSync(pyFile, PY_CODE);
  const jsFile = path.join(TMP, 'bench.js');
  fs.writeFileSync(jsFile, JS_CODE);

  console.log('任务：埃拉托斯特尼筛(200000) × 20 轮，纯计算\n');

  const results = {};

  results.python = timeIt('Python 3.13', () => execFileSync(PY, [pyFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  results.node = timeIt('Node 22', () => execFileSync(NODE, [jsFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  results.interp = timeIt('SeedLang 解释器', () => execFileSync(NODE, [path.join(ROOT, 'dist', 'cli.js'), seedFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  results.vm = timeIt('SeedLang VM', () => execFileSync(NODE, [path.join(ROOT, 'dist', 'cli.js'), seedFile, '--vm'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));

  // CLC → C → 原生
  const cFile = path.join(TMP, 'bench.c');
  const exeFile = path.join(TMP, 'bench.exe');
  try {
    execFileSync(NODE, [path.join(ROOT, 'dist', 'cli.js'), seedFile, '--compile-c', '-o', cFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync(GCC, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-o', exeFile, cFile, '-lm'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    results.clc = timeIt('SeedLang→C (gcc -O2)', () => execFileSync(exeFile, [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (e) {
    const msg = (e.stderr || e.stdout || e.message || '').toString();
    const err = (msg.match(/error: [^\n]*/) || [msg.split('\n')[0]])[0];
    console.log(`  ${'SeedLang→C (gcc -O2)'.padEnd(28)} 失败: ${err.slice(0, 70)}`);
  }

  console.log('\n相对 Python 的加速比：');
  for (const [k, v] of Object.entries(results)) {
    if (v == null || !results.python) continue;
    console.log(`  ${k.padEnd(10)} ${(results.python / v).toFixed(2)}x`);
  }

  fs.rmSync(TMP, { recursive: true, force: true });
}

main();
