/**
 * A/B：把「边读边写的 while 循环」也纳入 ACAE（编码分派提到循环外）到底值多少。
 *
 * 对照组用编译器自带的开关 `SEED_CLC_ACAE_SET=0`（关掉新路径，回到每次元素访问
 * 都重新分派的生成物），实验组用默认值。同 seed、同 flag、同帧数口径、交替跑。
 *
 * 用法：
 *   node bench/experiments/particle-acae-ab.js [--n 3000] [--frames 240] [--flen 60] [--rounds 3]
 *
 * 判据：
 *   1. 每档跑两个帧数（FLEN / FRAMES），墙钟差除以帧差 → 纯逐帧成本；
 *   2. 两组的 frame/collisions/diag **必须逐位一致**（快不能来自算错）；
 *   3. 多轮交替跑取每轮最小值，避免频率/热漂移系统性偏袒某一侧。
 *
 * 坑（同 particle-flags.js，勿删）：
 *   - 必须 -mconsole 链接，否则 GUI 子系统吞掉 stdout；
 *   - seed 结尾的保活循环要删掉，否则进程不退、stdout 全缓冲的内容丢失；
 *   - 运行时 sl_win32_rt.c 必须用与变体相同的 flag 编译（否则绘制代码跑在 SSE2 上）。
 */
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { resolveGcc, envWithCompilerOnPath } = require('../../tools/resolve-gcc.js');

const ROOT = path.resolve(__dirname, '..', '..');
const INC = path.join(ROOT, 'tools', 'clc');
const RT = path.join(INC, 'sl_win32_rt.c');
const SEED = path.join(ROOT, 'examples', 'clc', 'win32_stress_sustained.seed');
const OUT = path.join(__dirname, 'out', 'acae');

const gcc = resolveGcc();
const envCC = envWithCompilerOnPath(gcc);
const FLAGS = ['-O3', '-march=x86-64-v4', '-flto'];
const SFX = ['-static-libgcc', '-municode', '-mconsole',
  '-luser32', '-lgdi32', '-lcomdlg32', '-lwinmm'];

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const N = Number(arg('n', '3000'));
const FRAMES = Number(arg('frames', '240'));
const FLEN = Number(arg('flen', '60'));
const ROUNDS = Number(arg('rounds', '3'));

function sh(exe, args) {
  execFileSync(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], env: envCC, encoding: 'utf8' });
}

function build() {
  fs.mkdirSync(OUT, { recursive: true });
  const cli = require(path.join(ROOT, 'dist', 'cli.js'));
  const raw = fs.readFileSync(SEED, 'utf8');
  const hold = 'if holdAfterStop > 0 {\n    while win32.pollEvents() {\n    }\n}\n';
  if (!raw.includes(hold)) throw new Error('seed 的保活循环变了，本脚本需要同步');
  const src = raw.replace(hold, '');

  const variants = [
    { id: 'noacae', off: true },
    { id: 'acae', off: false }
  ];
  const built = [];
  for (const v of variants) {
    const cFile = path.join(OUT, `${v.id}.c`);
    const saved = process.env.SEED_CLC_ACAE_SET;
    if (v.off) process.env.SEED_CLC_ACAE_SET = '0';
    else delete process.env.SEED_CLC_ACAE_SET;
    fs.writeFileSync(cFile, cli.compileToC(src, { clcSubsystem: 'windows' }), 'utf8');
    if (saved === undefined) delete process.env.SEED_CLC_ACAE_SET;
    else process.env.SEED_CLC_ACAE_SET = saved;

    const rtObj = path.join(OUT, `rt_${v.id}.obj`);
    const exe = path.join(OUT, `${v.id}.exe`);
    sh(gcc, [...FLAGS, '-I', INC, '-c', RT, '-o', rtObj]);
    sh(gcc, [...FLAGS, '-I', INC, '-o', exe, cFile, rtObj, ...SFX]);
    built.push({ id: v.id, exe, cFile });
  }
  return built;
}

function numericTail(text) {
  return text.split('\n')
    .map(l => l.trim())
    .filter(l => /^-?\d+(\.\d+)?$/.test(l))
    .map(Number);
}

/** 跑一次：等到进程自己退出（保活循环已在构建时删掉），用 close 保证 stdout 已排空。 */
function runOnce(exe, frames, budgetMs) {
  return new Promise((resolve, reject) => {
    const env = {
      ...envCC,
      PARTICLE_BENCH_FIXED_N: String(N),
      PARTICLE_BENCH_MAX_FRAMES: String(frames),
      PARTICLE_BENCH_DEBUG: '1',
      SEED_WIN32_AUTOCLOSE: '1',
      SEED_WIN32_AUTOCLOSE_MS: '600000'
    };
    const t0 = process.hrtime.bigint();
    const child = spawn(exe, [], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let out = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      reject(new Error(`${path.basename(exe)} 超时（${budgetMs}ms）`));
    }, budgetMs);

    child.stdout.on('data', d => { out += d.toString(); });
    child.on('error', e => {
      if (done) return;
      done = true; clearTimeout(timer); reject(e);
    });
    child.on('close', code => {
      if (done) return;
      done = true; clearTimeout(timer);
      const wall = Number(process.hrtime.bigint() - t0) / 1e6;
      const nums = numericTail(out);
      if (nums.length < 3) return reject(new Error(`${path.basename(exe)} exit ${code}，输出不足`));
      const tail = nums.slice(-6);
      resolve({ wall, frame: tail[0], collisions: tail[1], diag: tail[2], code });
    });
  });
}

const built = build();
console.log(`粒子 ACAE A/B：N=${N}  帧数 ${FLEN}/${FRAMES}  ${ROUNDS} 轮交替`);
for (const v of built) console.log(`  ${v.id.padEnd(7)} → ${v.exe}`);
console.log();

const acc = Object.fromEntries(built.map(v => [v.id, []]));
const outs = Object.fromEntries(built.map(v => [v.id, new Set()]));

(async () => {
  for (const v of built) await runOnce(v.exe, FRAMES, 180000); // 预热

  for (let r = 0; r < ROUNDS; r++) {
    const order = built.map((_, i) => built[(i + r) % built.length]);
    for (const v of order) {
      const shortRun = await runOnce(v.exe, FLEN, 180000);
      const longRun = await runOnce(v.exe, FRAMES, 180000);
      if (longRun.frame !== FRAMES || shortRun.frame !== FLEN) {
        throw new Error(`${v.id} 帧数不符（${shortRun.frame}/${longRun.frame}），测量不可信`);
      }
      acc[v.id].push({ shortWall: shortRun.wall, longWall: longRun.wall });
      outs[v.id].add(`${longRun.frame}|${longRun.collisions}|${longRun.diag}`);
    }
    console.log(`round ${r + 1}: ` + built.map(v => {
      const rows = acc[v.id];
      const ms = (Math.min(...rows.map(x => x.longWall)) - Math.min(...rows.map(x => x.shortWall)))
        / (FRAMES - FLEN);
      return `${v.id} 每帧 ${ms.toFixed(2)}ms`;
    }).join('  '));
  }

  console.log();
  const summary = {};
  for (const v of built) {
    const rows = acc[v.id];
    const ms = (Math.min(...rows.map(x => x.longWall)) - Math.min(...rows.map(x => x.shortWall)))
      / (FRAMES - FLEN);
    summary[v.id] = ms;
    const outSet = [...outs[v.id]];
    console.log(`${v.id.padEnd(7)} 每帧 ${ms.toFixed(2)}ms   ${(1000 / ms).toFixed(1)} fps   输出 ${outSet.length === 1 ? '唯一' : '!! 不一致'} ${outSet.join(' / ')}`);
  }
  const ratio = summary['noacae'] / summary['acae'];
  console.log(`\n加速比 ${ratio.toFixed(3)}x（acae 相对 noacae）`);
  if (outs['noacae'].size !== 1 || outs['acae'].size !== 1) {
    console.log('!! 两组输出不一致，数字作废');
    process.exitCode = 1;
  } else if ([...outs['noacae']][0] !== [...outs['acae']][0]) {
    console.log('!! 两组 diag 不一致，数字作废');
    process.exitCode = 1;
  }
})().catch(e => { console.error(e.message); process.exitCode = 1; });
