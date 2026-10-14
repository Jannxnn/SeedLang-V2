#!/usr/bin/env node
/**
 * 模型形状负载的三后端对照基准：默认解释器 / --vm 字节码 / --compile-c 原生。
 *
 * 为什么需要这个脚本：
 *   README 与 docs/VM_CHARACTERISTICS.md 都强调"勿把 VM 与 CLC 混谈"，但仓库里此前
 *   没有一处用**同一份源码、同一个负载**横向比较这三条路径。本脚本专门做这件事，
 *   并把测量口径写清楚，避免得出"语言很快/很慢"这类无法归因的结论。
 *
 * 建议用途（诚实口径）：
 *   报数字时必须写明走的是哪条路径、C 侧用的是什么编译器与优化档位。
 *   C 侧读数受编译器优化能力影响极大——本例可用 TCC（优化很弱）或 gcc/clang（-O2）。
 *
 * 用法:
 *   node tools/bench-model-paths.js                  # 跑默认负载
 *   node tools/bench-model-paths.js --reps 3         # 重复次数
 *   node tools/bench-model-paths.js --skip-c         # 跳过 C 侧（无可用编译器时）
 *   SEED_GCC=<path> node tools/bench-model-paths.js  # 指定 C 编译器
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { envWithCompilerOnPath } = require('./resolve-gcc.js');

const ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------------------
// 负载：两层 MLP 前向传播（与 README 里出现的 workload 同形）
//   X[BN x IN] . W1[IN x HID] + b1 -> ReLU -> . W2[HID x OUT]
// 注意 reduce 与实参分隔用本语言 canonical 写法（空格分隔），不使用逗号。
// ---------------------------------------------------------------------------
function buildSeed(bn, inn, hid, out, iters) {
  return `BN = ${bn}
IN = ${inn}
HID = ${hid}
OUT = ${out}
ITERS = ${iters}

X = []
W1 = []
W2 = []
B1 = 0.1
B2 = 0.2

fn initData() {
    i = 0
    while i < BN * IN {
        push(X, i % 17 * 0.01)
        i = i + 1
    }
    i = 0
    while i < IN * HID {
        push(W1, i % 13 * 0.01)
        i = i + 1
    }
    i = 0
    while i < HID * OUT {
        push(W2, i % 11 * 0.01)
        i = i + 1
    }
}

fn forward() {
    acc = 0.0
    b = 0
    while b < BN {
        j = 0
        while j < HID {
            z = B1
            k = 0
            while k < IN {
                z = z + X[b * IN + k] * W1[k * HID + j]
                k = k + 1
            }
            if z < 0.0 { z = 0.0 }
            k = 0
            while k < OUT {
                acc = acc + z * W2[j * OUT + k]
                k = k + 1
            }
            j = j + 1
        }
        b = b + 1
    }
    return acc + B2
}

fn main() {
    initData()
    t0 = time()
    rep = 0
    s = 0.0
    while rep < ITERS {
        s = s + forward()
        rep = rep + 1
    }
    t1 = time()
    print("checksum=" + toString(floor(s)))
    print("elapsed_ms=" + toString(t1 - t0))
}
main()
`;
}

/**
 * 迭代次数按负载规模自适应：目标是让**最慢**的后端单次运行控制在 ~14s 以内，
 * 同时保证原生 C 侧的耗时足够长，不至于被毫秒级计时粒度淹没。
 */
function chooseIters(macs) {
  const budget = 14_000; // ms，针对最慢路径（AST 解释器）
  const slowestMmacPerSec = 1.3; // 保守下界（实测解释器约 1.37–1.40）
  const msPerPass = macs / (slowestMmacPerSec * 1000);
  const iters = Math.floor(budget / msPerPass);
  return Math.max(1, Math.min(64, iters));
}

function macsFor(bn, inn, hid, out) {
  return 2 * bn * inn * hid + 2 * bn * hid * out;
}

// ---------------------------------------------------------------------------
// 各后端
// ---------------------------------------------------------------------------

function runInterpreter(src) {
  const { Interp } = loadEntry();
  const out = [];
  const ol = console.log, oe = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => out.push(a.join(' '));
  const t0 = process.hrtime.bigint();
  let err = '';
  try {
    // 写临时文件后走 CLI 语义更接近真实使用；这里直接用库入口
    Interp.run(src);
  } catch (e) { err = e.message; }
  const t1 = process.hrtime.bigint();
  console.log = ol; console.error = oe;
  return { hostMs: Number(t1 - t0) / 1e6, output: out, err };
}

function runVm(src) {
  const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));
  const vm = new SeedLangVM({ executionGuard: false });
  const t0 = process.hrtime.bigint();
  const r = vm.run(src);
  const t1 = process.hrtime.bigint();
  return {
    hostMs: Number(t1 - t0) / 1e6,
    output: (r && r.output) || [],
    err: r && r.error ? String(r.error).split('\n')[0] : '',
  };
}

function parseOutput(lines) {
  const grab = (k) => {
    const hit = (lines || []).find((l) => String(l).startsWith(k + '='));
    return hit ? hit.slice(k.length + 1) : null;
  };
  return { checksum: grab('checksum'), langMs: grab('elapsed_ms') };
}

function findCCompiler() {
  const { resolveGcc, isUsableGcc, compilerBuilds } = require(path.join(ROOT, 'tools', 'resolve-gcc.js'));
  const candidates = [];

  let cc = resolveGcc();
  if (cc) cc = String(cc).replace(/^"|"$/g, '');
  if (isUsableGcc(cc)) candidates.push({ cmd: cc, kind: 'system' });

  const tcc = path.join(ROOT, 'tools', 'tcc', 'tcc', 'tcc.exe');
  if (fs.existsSync(tcc)) candidates.push({ cmd: tcc, kind: 'bundled-tcc' });

  // 关键：必须**真实探测**该编译器能否编译，而不是只看文件是否存在。
  // 本机系统 gcc 能报 --version、cc1.exe 却静默失败，只查存在性会选到坏编译器。
  for (const c of candidates) {
    if (compilerBuilds(c.cmd)) return c;
    console.log(`[probe] ${c.kind} (${c.cmd}) 无法编译 hello-world，跳过`);
  }
  return null;
}

function runNativeC(src, ccInfo, optLevel) {
  const cli = require(path.join(ROOT, 'dist', 'cli.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-model-bench-'));
  /** MSYS2 的 cc1 依赖编译器目录下的 DLL，该目录默认不在 PATH —— 不注入会静默失败。 */
  const ccEnv = envWithCompilerOnPath(ccInfo.cmd);
  try {
    const cFile = path.join(dir, 'bench.c');
    const exeFile = path.join(dir, process.platform === 'win32' ? 'bench.exe' : 'bench');
    fs.writeFileSync(cFile, cli.compileToC(src), 'utf8');

    // execFileSync + argv + 显式 stdio：避免 spawnSync 管道在部分环境（ConPTY 沙箱）EBUSY
    try {
      execFileSync(ccInfo.cmd, [`-${optLevel}`, '-I', ROOT, '-I', path.join(ROOT, 'tools', 'clc'), '-o', exeFile, cFile], {
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, env: ccEnv, maxBuffer: 64 * 1024 * 1024,
      });
    } catch (e) {
      const msg = (((e.stderr || '') + (e.stdout || ''))).split('\n').filter((l) => /error/i.test(l))[0];
      return { err: `C build failed: ${msg || 'unknown'}` };
    }
    const t0 = process.hrtime.bigint();
    let output;
    try {
      output = execFileSync(exeFile, [], {
        encoding: 'utf8', timeout: 600000, env: ccEnv,
        stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
      });
    } catch (e) {
      return { err: `C run failed: ${e.message}` };
    }
    const t1 = process.hrtime.bigint();
    return {
      hostMs: Number(t1 - t0) / 1e6,
      output: String(output || '').split('\n').map((s) => s.trim()).filter(Boolean),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 测量原生可执行文件的**固定启动开销**（进程创建 + 动态链接 + 退出）。
 * 必要性：TCC 产物的启动开销可达 ~100ms 量级，若直接拿整段墙钟折算吞吐，
 * 会把启动开销算进计算时间，使小负载的 C 侧读数严重偏低（本脚本开发时实测到
 * ITERS=1 时约 115ms 固定开销，占整段墙钟的 80%+）。
 * 做法：用同一编译器构建并运行一个空 main，取其墙钟作为基线。
 */
function measureNativeStartupMs(ccInfo, optLevel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-model-base-'));
  /** MSYS2 的 cc1 依赖编译器目录下的 DLL，该目录默认不在 PATH —— 不注入会静默失败。 */
  const ccEnv = envWithCompilerOnPath(ccInfo.cmd);
  try {
    const cFile = path.join(dir, 'empty.c');
    const exeFile = path.join(dir, process.platform === 'win32' ? 'empty.exe' : 'empty');
    fs.writeFileSync(cFile, 'int main(void){ return 0; }\n', 'utf8');
    // execFileSync + argv + 显式 stdio：避免 spawnSync 管道在部分环境（ConPTY 沙箱）EBUSY
    try {
      execFileSync(ccInfo.cmd, [`-${optLevel}`, '-o', exeFile, cFile], {
        stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 120000, env: ccEnv,
      });
    } catch {
      return null;
    }
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = process.hrtime.bigint();
      try {
        execFileSync(exeFile, [], {
          encoding: 'utf8', timeout: 60000, env: ccEnv, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        return null;
      }
      const t1 = process.hrtime.bigint();
      best = Math.min(best, Number(t1 - t0) / 1e6);
    }
    return best;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
let loadEntryCache = null;
function loadEntry() {
  if (!loadEntryCache) loadEntryCache = { Interp: require(path.join(ROOT, 'dist', 'index.js')) };
  return loadEntryCache;
}

// ---------------------------------------------------------------------------
function main() {
  const argv = process.argv.slice(2);
  const reps = Number((argv.includes('--reps') ? argv[argv.indexOf('--reps') + 1] : '1')) || 1;
  const skipC = argv.includes('--skip-c');
  const optLevel = (argv.includes('--opt') ? argv[argv.indexOf('--opt') + 1] : 'O2');
  const forceIters = argv.includes('--iters') ? Number(argv[argv.indexOf('--iters') + 1]) : 0;

  // 默认负载：与模型形状对应，同时不触发 TCC 的 compound-literal 上限
  const BN = 64, IN = 256, HID = 256, OUT = 10;
  const macs = macsFor(BN, IN, HID, OUT);
  const iters = forceIters > 0 ? forceIters : chooseIters(macs);
  const src = buildSeed(BN, IN, HID, OUT, iters);
  const totalMacs = macs * iters;

  console.log('='.repeat(78));
  console.log('  Model-shaped workload: 2-layer MLP forward pass');
  console.log(`  X[${BN}x${IN}] . W1[${IN}x${HID}] -> ReLU -> W2[${HID}x${OUT}]`);
  console.log(`  ${macs.toLocaleString()} MACs per forward pass x ${iters} iterations = ${totalMacs.toLocaleString()} MACs`);
  console.log('='.repeat(78));

  const cc = skipC ? null : findCCompiler();
  if (!skipC && !cc) console.log('\n[skip] no usable C compiler found (set SEED_GCC / CC, or pass --skip-c)');

  // 原生侧的固定启动开销（进程创建/链接/退出），需要从 C 侧墙钟里扣除
  let nativeStartupMs = null;
  if (cc) {
    nativeStartupMs = measureNativeStartupMs(cc, optLevel);
    if (nativeStartupMs !== null) {
      console.log(`\n[baseline] native process startup overhead: ${nativeStartupMs.toFixed(1)} ms (subtracted from the C row)`);
    }
  }

  const rows = [];
  for (let rep = 0; rep < reps; rep++) {
    // 解释器
    {
      const r = runInterpreter(src);
      const p = parseOutput(r.output);
      rows.push({ backend: 'interpreter (AST)', ...r, ...p });
    }
    // VM
    {
      const r = runVm(src);
      const p = parseOutput(r.output);
      rows.push({ backend: '--vm (bytecode)', ...r, ...p });
    }
    // 原生 C
    if (cc) {
      const r = runNativeC(src, cc, optLevel);
      const p = parseOutput(r.output);
      const computeMs = (r.hostMs !== undefined && nativeStartupMs !== null)
        ? Math.max(0, r.hostMs - nativeStartupMs)
        : r.hostMs;
      rows.push({ backend: `--compile-c -> ${cc.kind} -${optLevel}`, ...r, ...p, computeMs });
    }
  }

  console.log('');
  const hdr = [
    'backend'.padEnd(34),
    'compute ms'.padStart(11),
    'per pass ms'.padStart(12),
    'MMAC/s'.padStart(9),
    'checksum'.padStart(11),
  ].join('');
  console.log(hdr);
  console.log('-'.repeat(hdr.length));
  for (const r of rows) {
    if (r.err) { console.log(`${r.backend.padEnd(34)}${('  ERROR: ' + r.err).slice(0, 60)}`); continue; }
    // 三条路径都按"扣除各自固定开销后的计算时间"折算，口径一致
    const compute = r.computeMs !== undefined ? r.computeMs : r.hostMs;
    const mmac = compute > 0 ? (totalMacs / compute / 1000).toFixed(1) : 'n/a';
    console.log([
      r.backend.padEnd(34),
      compute.toFixed(1).padStart(11),
      (compute / iters).toFixed(1).padStart(12),
      String(mmac).padStart(9),
      String(r.checksum ?? 'n/a').padStart(11),
    ].join(''));
  }

  console.log('');
  console.log(`  负载: ${iters} 次前向传播，共 ${totalMacs.toLocaleString()} MACs`);
  console.log('');
  console.log('读数说明（诚实口径）:');
  console.log('  - compute ms : 扣除各自的固定启动开销后的计算墙钟。解释器/VM 的"启动开销"很小');
  console.log('                （同一进程内计时段），原生侧则需扣掉进程创建+动态链接（上面已给出基线）。');
  console.log('  - per pass ms: compute ms / 迭代次数，便于与单次前向传播对照。');
  console.log('  - MMAC/s     : 以 compute ms 折算，用于判断数量级与方向，不是标准测评。');
  console.log('  - 若迭代次数太少，原生侧仍会被残余开销污染（用 --iters 加大重试）。');
  console.log('  - C 侧性能高度依赖编译器与档位：本机可用的 TCC 优化能力很弱，');
  console.log('    gcc/clang -O2 通常明显更快；请勿把本表当成语言本身的性能结论。');
}

if (require.main === module) main();
