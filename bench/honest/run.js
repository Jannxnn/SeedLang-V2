/**
 * 诚实版基准（native 组）：C / C++ / Rust / Seed-CLC。
 *
 * 为什么需要它：`bench/run.js` 里六项负载都是编译期常量，
 * gcc -O2 会把整段循环折叠成常量输出（实测 nested 6400 次外层循环仍是 56ms），
 * 于是"耗时"基本只剩 Windows 进程启动的 ~50ms —— 比率全是噪声。
 *
 * 这里让规模来自运行期（Seed 用 getEnv，native 用 getenv），
 * 编译器无法折叠；每项负载调到 native 约 100~300ms，启动占比 <10%。
 *
 * 优化 flag（2026-11-23 统一）：四条路径此前各用 `-O2`，与生产 CLC 路径的
 * `-O3 -march=x86-64-v4 -flto` 不一致，导致"Seed 慢"里混着 flag 差。
 * 现在默认全部对齐最高档，并可用 BENCH_MARCH / BENCH_OPT / BENCH_LTO 覆盖：
 *   BENCH_MARCH=x86-64-v3 BENCH_LTO=0 node bench/honest/run.js
 * 注意 `-march=x86-64-v4` 要求 AVX-512，异构机器请显式降档。
 *
 * 用法：node bench/honest/run.js [--runs 3] [--only fib,nested]
 */
const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const { resolveGcc, envWithCompilerOnPath } = require('../../tools/resolve-gcc.js');

const ROOT = path.resolve(__dirname, '..', '..');
const DIR = __dirname;
const SRC = path.join(DIR, 'sources');
const BIN = path.join(DIR, 'bin');
const CLI = path.join(ROOT, 'dist', 'cli.js');

const gcc = resolveGcc();
const gpp = process.env.SEED_GPP || 'g++';
const rustc = process.env.SEED_RUSTC || 'rustc';
const env = envWithCompilerOnPath(gcc);

/* 四条路径共用同一档优化，避免"某条路径用了更好的 flag"污染对比。 */
const BENCH_MARCH = process.env.BENCH_MARCH || 'x86-64-v4';
const BENCH_OPT = process.env.BENCH_OPT || '3';
const BENCH_LTO = process.env.BENCH_LTO !== '0';
const OPT_CFLAGS = [`-O${BENCH_OPT}`, `-march=${BENCH_MARCH}`, ...(BENCH_LTO ? ['-flto'] : [])];
const OPT_RUSTFLAGS = ['-C', `opt-level=${BENCH_OPT}`, '-C', `target-cpu=${BENCH_MARCH}`];

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (k, d) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  return {
    runs: Math.max(1, parseInt(get('--runs', '3'), 10) || 3),
    only: get('--only', '') ? get('--only', '').split(',').map(s => s.trim()) : null,
  };
}

function sh(cmd, args, opts = {}) {
  const r = cp.spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env, encoding: 'utf8', ...opts });
  if (r.status !== 0) throw new Error(`${path.basename(cmd)} ${args.join(' ')}\n${String(r.stderr || '').slice(0, 500)}`);
}

/**
 * 每项的工作量：让 native 侧落在数百 ms，启动开销可忽略。
 *
 * fib 用 42 而不是 39：n=39 时 C 侧约 180ms，其中 50ms 是进程启动，
 * 而本机 200ms 级测量的抖动就有 ±8%（实测同一对二进制先量出 1.08x、再量出 0.98x）。
 * n=42 时单次约 500ms，启动占比降到 10% 以下，抖动对结论的影响同步变小。
 */
const TESTS = [
  { name: 'fib', n: '42', reps: 3, unit: 'calls' },
  { name: 'loop', n: '1000000000', unit: 'iters' },
  { name: 'array', n: '80000000', unit: 'elems' },
  { name: 'nested', n: '25000', unit: 'inner iters' },
  { name: 'string', n: '20000000', unit: 'chars' },
  { name: 'math', n: '50000000', unit: 'iters' },
];

function build() {
  if (!fs.existsSync(BIN)) fs.mkdirSync(BIN, { recursive: true });
  const built = {};

  try {
    sh(gcc, [...OPT_CFLAGS, path.join(SRC, 'bench.c'), '-o', path.join(BIN, 'bench_c.exe'), '-lm']);
    built.C = path.join(BIN, 'bench_c.exe');
  } catch (e) { console.log(`  C     build FAILED: ${e.message.split('\n')[0]}`); }

  try {
    sh(gpp, [...OPT_CFLAGS, path.join(SRC, 'bench.cpp'), '-o', path.join(BIN, 'bench_cpp.exe'), '-lm']);
    built['C++'] = path.join(BIN, 'bench_cpp.exe');
  } catch (e) { console.log(`  C++   build FAILED: ${e.message.split('\n')[0]}`); }

  try {
    sh(rustc, [...OPT_RUSTFLAGS, '-o', path.join(BIN, 'bench_rust.exe'), path.join(SRC, 'bench.rs')]);
    built.Rust = path.join(BIN, 'bench_rust.exe');
  } catch (e) { console.log(`  Rust  build FAILED: ${e.message.split('\n')[0]}`); }

  // Seed-CLC：每项一个 .seed（用 getEnv 取规模，避免被折叠）
  for (const t of TESTS) {
    const seedFile = path.join(DIR, 'seedlang', `${t.name}.seed`);
    const cFile = path.join(BIN, `bench_${t.name}.c`);
    const exe = path.join(BIN, `bench_${t.name}.exe`);
    try {
      sh(process.execPath, [CLI, seedFile, '--compile-c', '--no-memo', '-o', cFile]);
      sh(gcc, [...OPT_CFLAGS, cFile, '-o', exe, '-lm']);
      built[`clc:${t.name}`] = exe;
    } catch (e) {
      console.log(`  Seed-CLC ${t.name} build FAILED: ${e.message.split('\n')[0]}`);
    }
  }
  return built;
}

function timeOnce(exe, args, extraEnv) {
  const t0 = process.hrtime.bigint();
  const r = cp.spawnSync(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, ...(extraEnv || {}) }, encoding: 'utf8' });
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, out: String(r.stdout).trim(), code: r.status };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * 取最小值而不是中位数：Windows 上进程启动与系统干扰只会**加**时间，
 * 最小值最接近"这台机器空闲时"的真实成本（实测同一项两次运行可差 15%）。
 */
function best(xs) {
  return Math.min(...xs);
}

function main() {
  const { runs, only } = parseArgs();
  const tests = only ? TESTS.filter(t => only.includes(t.name)) : TESTS;

  console.log('================================================================');
  console.log('  SeedLang Honest Benchmark (native group)');
  console.log('================================================================');
  console.log(`  GCC: ${gcc}`);
  console.log(`  Runs: ${runs}   Workload sized at runtime, no constant folding`);
  console.log(`  Table = min ms; ratios = median of per-round pairs (whole-program, incl. startup)`);
  console.log();

  const built = build();
  console.log();

  const langs = ['C', 'C++', 'Rust', 'Seed-CLC'];
  const rows = [];
  const COL = 13;

  // 交错采样：同一轮里把所有语言各跑一次，并轮换起点，抵消顺序/漂移偏差。
  // 比率按"每一轮内部配对"计算：同一次采样里的两个程序面对的是同一段系统状态，
  // 比"各自取最小值再相除"稳得多（后者可能挑到不同轮次的幸运样本）。
  for (const t of tests) {
    const acc = {};
    const outs = {};
    const rounds = [];
    for (const l of langs) acc[l] = [];
    for (let k = 0; k < runs; k++) {
      const order = langs.slice(k % langs.length).concat(langs.slice(0, k % langs.length));
      const round = {};
      for (const l of order) {
        const exe = l === 'Seed-CLC' ? built[`clc:${t.name}`] : built[l];
        if (!exe) continue;
        const extra = { BENCH_N: t.n, BENCH_REPS: String(t.reps || 1) };
        const r = l === 'Seed-CLC'
          ? timeOnce(exe, [], extra)
          : timeOnce(exe, [t.name], extra);
        acc[l].push(r.ms);
        round[l] = r.ms;
        outs[l] = r.out;
        if (r.code !== 0) outs[l] = `<exit ${r.code}>`;
      }
      rounds.push(round);
    }
    rows.push({ test: t, acc, outs, rounds });
  }

  const header = 'Benchmark'.padEnd(12) + langs.map(l => l.padStart(COL)).join('');
  console.log(header);
  console.log('-'.repeat(header.length));

  for (const { test, acc, outs } of rows) {
    const cells = langs.map(l => (acc[l].length ? best(acc[l]).toFixed(0) : '---').padStart(COL));
    console.log(`${test.name.padEnd(12)}${cells.join('')}`);
    // 输出一致性：同组语言必须给出同一个结果
    const vals = langs.filter(l => acc[l].length).map(l => outs[l]);
    if (new Set(vals).size > 1) {
      console.log(`  ! output mismatch: ${langs.filter(l => acc[l].length).map(l => `${l}=${outs[l]}`).join('  ')}`);
    }
  }

  console.log();
  console.log('  Seed-CLC / native ratio (median of per-round pairs; <1.0 = Seed faster):');
  let sum = 0, cnt = 0;
  for (const { test, acc, rounds } of rows) {
    if (!acc['Seed-CLC'].length) continue;
    const parts = [];
    for (const l of ['C', 'C++', 'Rust']) {
      if (!acc[l].length) continue;
      const rs = rounds
        .filter(r => typeof r[l] === 'number' && typeof r['Seed-CLC'] === 'number')
        .map(r => r['Seed-CLC'] / r[l]);
      if (!rs.length) continue;
      const m = median(rs);
      sum += m; cnt++;
      parts.push(`${l} ${m.toFixed(2)}x [${Math.min(...rs).toFixed(2)}-${Math.max(...rs).toFixed(2)}]`);
    }
    console.log(`    ${test.name.padEnd(10)} n=${String(test.n).padEnd(12)} ${parts.join('   ')}`);
  }
  if (cnt) console.log(`\n    Average: ${(sum / cnt).toFixed(2)}x  (1.0x = parity)`);
  console.log();
}

main();
