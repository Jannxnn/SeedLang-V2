/**
 * 粒子基准（win32_stress_sustained）的编译 flag 对比。
 *
 * 回答：CLI 默认 flag 从 `-O3 -march=native` 换成 `-O3 -march=x86-64-v4 -flto` 后，
 * 粒子场景（640×480、O(n²) 碰撞、实心圆绘制）实际快了多少；同 flag 下与 C++ 参考实现差多少。
 *
 * 用法：
 *   node bench/experiments/particle-flags.js [--n 8000] [--frames 600]
 *
 * 判据：同一变体跑两个帧数（FLEN 与 FRAMES）取墙钟差，再除以帧差，得到纯逐帧成本；
 * 同时校验各变体 diag / collisions 完全一致（防「快是因为算错了」）。
 *
 * 三个坑（都踩过）：
 * 1. 必须用 -mconsole 链接，否则 GUI 子系统会把 stdout 吞掉。
 * 2. seed 跑满帧数后进入 `while win32.pollEvents() {}` 保活循环、不再重绘 —— 窗口看起来
 *    「卡住不动」。本脚本在编译前删掉该循环，让进程打完输出自然退出。
 * 3. stdout 是**全缓冲**的：进程被 kill 时缓冲区里的内容不会 flush。上一版靠 autoclose
 *    定时器结束进程，结果 200 帧的跑次实际只跑到 132/133/139 帧，测出来的数字全部作废。
 */
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { resolveGcc, envWithCompilerOnPath } = require('../../tools/resolve-gcc.js');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const INC = path.join(ROOT, 'tools', 'clc');
const RT = path.join(INC, 'sl_win32_rt.c');
const SEED = path.join(ROOT, 'examples', 'clc', 'win32_stress_sustained.seed');
const CPP = path.join(ROOT, 'examples', 'particle_bench_win32', 'particle_bench.cpp');
const OUT = path.join(__dirname, 'out');

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const N = Number(arg('n', '8000'));
const FRAMES = Number(arg('frames', '600'));
const ROUNDS = Number(arg('rounds', '5'));
const FLEN = Number(arg('flen', '60'));

const VARIANTS = [
  { id: 'seed-old', kind: 'c', flags: ['-O3', '-march=native'] },
  { id: 'seed-v4', kind: 'c', flags: ['-O3', '-march=x86-64-v4'] },
  { id: 'seed-new', kind: 'c', flags: ['-O3', '-march=x86-64-v4', '-flto'] },
  { id: 'cpp-new', kind: 'cpp', flags: ['-O3', '-march=x86-64-v4', '-flto'] }
];

const gcc = resolveGcc();
const envCC = envWithCompilerOnPath(gcc);
const gpp = /gcc\.exe$/i.test(gcc) ? gcc.replace(/gcc\.exe$/i, 'g++.exe') : 'g++';
// 与 tools/verify-particle-bench-consistency.js 同口径：-mconsole 让 printf 可见
const SFX = ['-static-libgcc', '-static-libstdc++', '-municode', '-mconsole',
  '-luser32', '-lgdi32', '-lcomdlg32', '-lwinmm'];

function sh(exe, args, opts = {}) {
  execFileSync(exe, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: envCC,
    encoding: 'utf8',
    ...opts
  });
}

function build() {
  fs.mkdirSync(OUT, { recursive: true });
  const cli = require(CLI);
  // 去掉收尾的保活循环（`while win32.pollEvents() {}`）：进程不退出的话 stdout 全缓冲的
  // 内容永远不会 flush，只能靠 autoclose 定时器结束进程 —— 那会把长跑截断在定时器到点的那一帧
  // （曾出现 132/133/139 帧的「200 帧」运行），测出来的逐帧成本根本不是目标帧数下的值。
  const raw = fs.readFileSync(SEED, 'utf8');
  const hold = 'if holdAfterStop > 0 {\n    while win32.pollEvents() {\n    }\n}\n';
  if (!raw.includes(hold)) throw new Error('seed 的保活循环变了，particle-flags 需要同步');
  const src = raw.replace(hold, '');
  const cFile = path.join(OUT, 'stress.c');
  fs.writeFileSync(cFile, cli.compileToC(src, { clcSubsystem: 'windows' }), 'utf8');

  const built = [];
  for (const v of VARIANTS) {
    const exe = path.join(OUT, `${v.id}.exe`);
    // 运行时必须用与变体相同的 flag 编译：生产路径（cli_clc_native.ts 的 clcCompileSourceArgs）
    // 把 sl_win32_rt.c 当成第二个编译单元一起交给 gcc，用的是同一组 -O/-march/-flto。
    // 早期版本这里固定 -O2 且不带 -march，绘制代码实际跑在 SSE2 上，等于给 Seed 变体穿小鞋。
    const rtObj = path.join(OUT, `rt_${v.id}.obj`);
    sh(gcc, [...v.flags, '-I', INC, '-c', RT, '-o', rtObj]);
    if (v.kind === 'c') {
      sh(gcc, [...v.flags, '-I', INC, '-o', exe, cFile, rtObj, ...SFX]);
    } else {
      const obj = path.join(OUT, `${v.id}.obj`);
      sh(gpp, [...v.flags, '-std=c++17', '-I', INC, '-c', CPP, '-o', obj]);
      sh(gpp, [...v.flags, '-o', exe, obj, rtObj, ...SFX]);
    }
    built.push({ ...v, exe });
  }
  return built;
}

function numericTail(text) {
  return text.split('\n')
    .map(l => l.trim())
    .filter(l => /^-?\d+(\.\d+)?$/.test(l))
    .map(Number);
}

/**
 * 跑一次并「读到最终输出就杀掉进程」。
 *
 * 为什么不能等它自己退出：seed 跑满帧数后会进入 `while win32.pollEvents() {}` 保活循环
 * （只为让窗口留着给人看），不再重绘 —— 在自动化测量里这就是一个卡住不动的窗口，
 * 只能靠 SEED_WIN32_AUTOCLOSE 定时器关闭。所以这里改成：stdout 静默 250ms 且已拿到
 * 结尾数字，就立刻 kill，窗口随之消失。
 */
function runOnce(exe, frames, budgetMs) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PARTICLE_BENCH_FIXED_N: String(N),
      PARTICLE_BENCH_MAX_FRAMES: String(frames),
      PARTICLE_BENCH_DEBUG: '1',
      SEED_WIN32_AUTOCLOSE: '1',
      // 只作兜底：正常情况下程序自己退出（构建时已删保活循环）
      SEED_WIN32_AUTOCLOSE_MS: '600000'
    };
    const t0 = process.hrtime.bigint();
    const child = spawn(exe, [], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let out = '';
    let lastDataAt = 0;
    let done = false;
    const killTimer = setTimeout(() => {
      if (!done) { done = true; try { child.kill(); } catch {} reject(new Error(`${path.basename(exe)} 超时（${budgetMs}ms）`)); }
    }, budgetMs);

    const finish = () => {
      if (done) return;
      const nums = numericTail(out);
      if (nums.length < 3) return;             // 还没打出结尾三行
      done = true;
      clearTimeout(killTimer);
      const wall = (lastDataAt - Number(t0)) / 1e6;
      // 注意：这里不再 kill。stdout 是全缓冲的，kill 会丢掉缓冲区里尚未 flush 的输出；
      // 构建时已删掉保活循环，进程打完就会自己退出。
      const tail = nums.slice(-6);
      resolve({
        wall,
        frame: tail[0],
        collisions: tail[1],
        diag: tail[2],
        fpsMin: tail.length === 6 ? tail[3] : NaN,
        fpsMax: tail.length === 6 ? tail[4] : NaN,
        avgFps: tail.length === 6 ? tail[5] : NaN
      });
    };

    child.stdout.on('data', d => {
      out += d.toString();
      lastDataAt = Number(process.hrtime.bigint());
      // 不再按「静默 250ms」提前收尾：stdout 全缓冲，数据是整块到达的，
      // 靠静默判断会在运行中途误判（曾经因此在 139/200 帧处截断）。
    });
    child.on('error', e => { if (!done) { done = true; clearTimeout(killTimer); reject(e); } });
    child.on('close', code => {
      if (done) return;
      // 用 close 而不是 exit：close 在 stdio 流排空之后才触发，否则可能读不到缓冲里的结尾输出
      lastDataAt = Number(process.hrtime.bigint());
      done = true;
      clearTimeout(killTimer);
      const nums = numericTail(out);
      if (nums.length < 3) return reject(new Error(`${path.basename(exe)} exit ${code}，输出不足`));
      const tail = nums.slice(-6);
      resolve({
        wall: (lastDataAt - Number(t0)) / 1e6,
        frame: tail[0], collisions: tail[1], diag: tail[2],
        fpsMin: tail.length === 6 ? tail[3] : NaN,
        fpsMax: tail.length === 6 ? tail[4] : NaN,
        avgFps: tail.length === 6 ? tail[5] : NaN
      });
    });
  });
}

const med = a => {
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const built = build();
console.log(`粒子基准：N=${N}（全程固定）  基线/正式帧数=${FLEN}/${FRAMES}  ${ROUNDS} 轮取中位`);
if (FRAMES < 200) console.log('提示：frames < 200 时进程启动噪声会淹没逐帧差异，结果只作冒烟用。');
for (const v of built) console.log(`  ${v.id.padEnd(9)} ${v.flags.join(' ')}  → ${(fs.statSync(v.exe).size / 1024) | 0} KB`);
console.log();

// 每档测两个帧数（FLEN 与 FRAMES），相减再除以帧差。
// 不用 frames=1 当基线：窗口创建 + DIB 初始化是秒级常量，一次相减会把噪声放大成负数
// （上一版就测出过 -1155 fps）。程序自报的 FPS 也不单独用 —— 它按整数毫秒算，3ms/4ms 只有
// 333/250 两档，5% 的差异会被量化吃掉。
const acc = Object.fromEntries(built.map(v => [v.id, []]));
const outs = Object.fromEntries(built.map(v => [v.id, new Set()]));

(async () => {
  for (const v of built) await runOnce(v.exe, FRAMES, 120000); // 预热：冷启动 DLL / 首次 GDI 资源分配

  for (let r = 0; r < ROUNDS; r++) {
    const order = built.map((_, i) => built[(i + r) % built.length]);
    for (const v of order) {
      const shortRun = await runOnce(v.exe, FLEN, 120000);
      const longRun = await runOnce(v.exe, FRAMES, 120000);
      if (longRun.frame !== FRAMES || shortRun.frame !== FLEN) {
        throw new Error(`${v.id} 帧数不符（${shortRun.frame}/${longRun.frame}），测量不可信`);
      }
      acc[v.id].push({ ...longRun, shortWall: shortRun.wall, longWall: longRun.wall });
      outs[v.id].add(`${longRun.frame}|${longRun.collisions}|${longRun.diag}`);
    }
    console.log(`round ${r + 1}: ` + built.map(v => {
      const rows = acc[v.id];
      const ms = (Math.min(...rows.map(x => x.longWall)) - Math.min(...rows.map(x => x.shortWall)))
        / (FRAMES - FLEN);
      return `${v.id} ${(1000 / ms).toFixed(1)}fps (每帧 ${ms.toFixed(2)}ms)`;
    }).join('  '));
  }

  const consistent = new Set(Object.values(outs).map(s => [...s].join(','))).size === 1;
  console.log();
  console.log(`输出一致性: ${consistent ? '各变体 diag / collisions 完全相同' : '⚠ 不一致（结果不可比）'}`);
  const framesSeen = built.map(v => med(acc[v.id].map(x => x.frame)));
  console.log(`帧数校验: ${framesSeen.join(' / ')}（目标 ${FRAMES}）`);
  console.log();
  console.log('变体        每帧(ms)   折算FPS   vs seed-old   程序自报FPS');
  // 各帧数取「最小墙钟」再相减：最小值的含义是「没有被打断的那一次」，
  // 对 C++ 这种启动开销抖到几秒的二进制，中位数会被冷启动拖成负数。
  const perFrame = id => (Math.min(...acc[id].map(x => x.longWall))
    - Math.min(...acc[id].map(x => x.shortWall))) / (FRAMES - FLEN);
  const baseMs = perFrame('seed-old');
  for (const v of built) {
    const ms = perFrame(v.id);
    const selfFps = med(acc[v.id].map(x => x.avgFps));
    console.log(`${v.id.padEnd(11)} ${ms.toFixed(2).padStart(7)} ${(1000 / ms).toFixed(1).padStart(9)}   ${(ms / baseMs).toFixed(3)}x      ${selfFps.toFixed(1)}`);
  }
})();
