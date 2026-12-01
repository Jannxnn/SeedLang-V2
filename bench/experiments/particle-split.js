/**
 * 粒子基准的分段耗时探针。
 *
 * 回答：640×480 / N 颗粒子的这一帧里，时间到底花在
 *   - 绘制（drawBackground + renderDisks + present）
 *   - O(n²) 碰撞（collideResolve）
 *   - 步进 + 两个热函数（step / energyProxy / secondaryHeat）
 * 哪一段。
 *
 * 用法：
 *   node bench/experiments/particle-split.js [--n 3000] [--frames 200] [--rounds 3]
 *
 * 方法（这里踩过两个坑，都写进注释）：
 * 1. **必须去掉保活循环**。seed 跑满帧数后进入 `while win32.pollEvents() {}`，进程不退；
 *    而 stdout 是**全缓冲**的，被 kill 时缓冲区数据全部丢失 —— 之前那版脚本测出来的
 *    「FPS」其实来自 autoclose 定时器截断的那一次运行（帧数 139/133/132，不是 200）。
 *    本脚本在编译前删掉保活循环，让进程打完输出自然退出。
 * 2. **不拿 frames=1 当基线**。窗口创建 + DIB 初始化 + DLL 加载是秒级常量，一次相减会把
 *    噪声放大成负数。改用两个都足够长的帧数（F1/F2）相减，再除以帧差。
 *
 * 删掉某段后 diag 会变，因此本脚本只做耗时归因，不做输出比对；
 * 正确性（diag/collisions 逐位一致）由 particle-flags.js 负责。
 */
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { resolveGcc, envWithCompilerOnPath } = require('../../tools/resolve-gcc.js');

const ROOT = path.resolve(__dirname, '..', '..');
const INC = path.join(ROOT, 'tools', 'clc');
const RT = path.join(INC, 'sl_win32_rt.c');
const SEED = path.join(ROOT, 'examples', 'clc', 'win32_stress_sustained.seed');
const OUT = path.join(__dirname, 'out', 'split');

const gcc = resolveGcc();
const envCC = envWithCompilerOnPath(gcc);
const SFX = ['-static-libgcc', '-municode', '-mconsole',
  '-luser32', '-lgdi32', '-lcomdlg32', '-lwinmm'];
const FLAGS = ['-O3', '-march=x86-64-v4', '-flto'];

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const N = Number(arg('n', '3000'));
const F2 = Number(arg('frames', '240'));   // 长跑帧数
const FLEN = Number(arg('flen', '60'));    // 短跑帧数（用于相减的基线，同样跳过启动）
const ROUNDS = Number(arg('rounds', '3'));

function sh(exe, args) {
  execFileSync(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], env: envCC, encoding: 'utf8' });
}

/** 只在主循环那一段里做删减，避免误伤循环后的收尾调用。 */
function patchLoop(src, removals) {
  const marker = 'while win32.pollEvents() {';
  const at = src.indexOf(marker);
  if (at < 0) throw new Error('找不到主循环');
  let head = src.slice(0, at);
  let tail = src.slice(at);
  for (const [from, to] of removals) {
    if (!tail.includes(from)) throw new Error(`主循环里找不到: ${from.trim()}`);
    tail = tail.replace(from, to);
  }
  return head + tail;
}

/** 去掉收尾的保活循环：否则进程永不退出，stdout 缓冲也永不 flush。 */
function stripHoldLoop(src) {
  const hold = 'if holdAfterStop > 0 {\n    while win32.pollEvents() {\n    }\n}\n';
  if (!src.includes(hold)) throw new Error('找不到保活循环（源码变了？）');
  return src.replace(hold, '');
}

const VARIANTS = {
  full: [],
  norender: [
    ['    drawBackground(frame)\n', ''],
    ['    renderDisks()\n', ''],
    ['    win32.present()\n', '']
  ],
  nocollide: [
    ['    collideResolve()\n', '']
  ],
  simonly: [
    ['    step()\n', ''],
    ['    collideResolve()\n', ''],
    ['    ep = energyProxy()\n', ''],
    ['    sh = secondaryHeat()\n', ''],
    ['    diag = (diag * 1315423911 + collisions * 911382323 + ep + sh + frame + bx[0]) % 2147483647\n',
      '    diag = (diag * 1315423911 + frame) % 2147483647\n']
  ]
};

function build() {
  fs.mkdirSync(OUT, { recursive: true });
  const cli = require(path.join(ROOT, 'dist', 'cli.js'));
  const base = stripHoldLoop(fs.readFileSync(SEED, 'utf8'));
  const rtObj = path.join(OUT, 'rt.obj');
  sh(gcc, [...FLAGS, '-I', INC, '-c', RT, '-o', rtObj]);

  const built = [];
  for (const [id, removals] of Object.entries(VARIANTS)) {
    const patched = removals.length ? patchLoop(base, removals) : base;
    const cFile = path.join(OUT, `${id}.c`);
    fs.writeFileSync(cFile, cli.compileToC(patched, { clcSubsystem: 'windows' }), 'utf8');
    const exe = path.join(OUT, `${id}.exe`);
    sh(gcc, [...FLAGS, '-I', INC, '-o', exe, cFile, rtObj, ...SFX]);
    built.push({ id, exe });
  }
  return built;
}

function runOnce(exe, frames) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PARTICLE_BENCH_FIXED_N: String(N),
      PARTICLE_BENCH_MAX_FRAMES: String(frames),
      PARTICLE_BENCH_DEBUG: '1',
      SEED_WIN32_AUTOCLOSE: '1',
      SEED_WIN32_AUTOCLOSE_MS: '600000'
    };
    const t0 = process.hrtime.bigint();
    const child = spawn(exe, [], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let out = '';
    let err = '';
    const budget = setTimeout(() => { try { child.kill(); } catch {} reject(new Error(`${path.basename(exe)} 超时`)); }, 180000);
    child.stdout.on('data', d => { out += String(d); });
    child.stderr.on('data', d => { err += String(d); });
    child.on('error', e => { clearTimeout(budget); reject(e); });
    child.on('exit', code => {
      clearTimeout(budget);
      const wall = Number(process.hrtime.bigint() - t0) / 1e6;
      if (code !== 0) return reject(new Error(`${path.basename(exe)} exit ${code}: ${err.slice(0, 200)}`));
      const nums = out.split('\n').map(s => s.trim()).filter(s => /^-?\d+(\.\d+)?$/.test(s)).map(Number);
      if (nums.length < 6) return reject(new Error(`${path.basename(exe)} 输出不足: ${JSON.stringify(nums)}`));
      const tail = nums.slice(-6);
      resolve({ wall, frame: tail[0], collisions: tail[1], diag: tail[2], avgFps: tail[5] });
    });
  });
}

const med = a => {
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};


(async () => {
  const built = build();
  console.log(`分段探针：N=${N}  frames=${FLEN}→${F2}  rounds=${ROUNDS}`);
  console.log(`（已去掉保活循环，进程自行退出；每帧成本 = (T${F2} - T${FLEN}) / ${F2 - FLEN}）`);
  for (const v of built) console.log(`  ${v.id.padEnd(9)} ${(fs.statSync(v.exe).size / 1024) | 0} KB`);
  console.log();

  for (const v of built) await runOnce(v.exe, F2);   // 预热

  const acc = Object.fromEntries(built.map(v => [v.id, []]));
  // 两个帧数各取「最小墙钟」再相减：最小值=没被打断的那一次，比逐轮相减更抗调度噪声
  const perFrame = id => (Math.min(...acc[id].map(x => x.longWall))
    - Math.min(...acc[id].map(x => x.shortWall))) / (F2 - FLEN);
  for (let r = 0; r < ROUNDS; r++) {
    const order = built.map((_, i) => built[(i + r) % built.length]);
    for (const v of order) {
      const shortRun = await runOnce(v.exe, FLEN);
      const longRun = await runOnce(v.exe, F2);
      if (longRun.frame !== F2 || shortRun.frame !== FLEN) {
        throw new Error(`${v.id} 帧数不符: ${shortRun.frame}/${longRun.frame}`);
      }
      acc[v.id].push({ shortWall: shortRun.wall, longWall: longRun.wall });
    }
    console.log(`round ${r + 1}: ` + built.map(v =>
      `${v.id} ${perFrame(v.id).toFixed(2)}ms`).join('  '));
  }

  console.log();
  const base = perFrame('full');
  console.log(`每帧成本（N=${N}，${(1000 / base).toFixed(1)} FPS 量级）：`);
  console.log('变体        每帧(ms)   相对 full   推算这一段占');
  for (const v of built) {
    const ms = perFrame(v.id);
    const d = base - ms;
    const label = v.id === 'full' ? '—（基准）'
      : v.id === 'norender' ? `绘制（背景+圆盘+present） ${d.toFixed(2)}ms  ${(d / base * 100).toFixed(0)}%`
        : v.id === 'nocollide' ? `O(n²) 碰撞 ${d.toFixed(2)}ms  ${(d / base * 100).toFixed(0)}%`
          : `步进+热函数+碰撞 ${d.toFixed(2)}ms  ${(d / base * 100).toFixed(0)}%`;
    console.log(`${v.id.padEnd(11)} ${ms.toFixed(2).padStart(7)} ${(ms / base).toFixed(3).padStart(10)}x   ${label}`);
  }
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
