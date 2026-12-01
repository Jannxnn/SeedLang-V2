/**
 * 负向验证：`sl_arr_get` 加 I32 快路径后，**非 I32 数组在整数上下文里读**会不会变慢。
 *
 * 这种读会落到新的 `sl_arr_get_slow`（noinline），而改前是内联的 switch。
 *
 * 注意选负载时踩过一次坑：`int(a[i])` 对浮点数组走的是 `sl_arr_get_dbl`，根本不经过
 * `sl_arr_get`，两份生成物里连被改的函数都没有差异 —— 那次测出来的 1.054x 纯属噪声。
 * 这里改用 **I64 数组**（元素超过 int32 范围，编码升为 SL_ENC_I64），整数上下文读
 * 一定走 `sl_arr_get` 的慢路径，才是真正要验的回归面。
 *
 * 用法：
 *   node bench/experiments/particle-slowpath-ab.js [--n 200000] [--reps 20]
 *
 * 做法：同一份生成 C 出两份 —— 一份用当前头文件，一份把 `sl_arr_get` 文本还原成改前的
 * 全内联写法；同 flag 编译后交替跑，取「最小墙钟」比。
 */
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { resolveGcc, envWithCompilerOnPath } = require('../../tools/resolve-gcc.js');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.join(__dirname, 'out', 'slowab');
const gcc = resolveGcc();
const envCC = envWithCompilerOnPath(gcc);
const FLAGS = ['-O3', '-march=x86-64-v4', '-flto'];

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const N = Number(arg('n', '200000'));
const REPS = Number(arg('reps', '20'));

const SEED = `
n = int(getEnv("BENCH_N"))
if n < 1 {
  n = 200000
}
a = withCapacity(n)
i = 0
while i < n {
  push(a 3000000000 + i)
  i = i + 1
}
s = 0
k = 0
while k < ${REPS} {
  i = 0
  while i < n {
    s = s + a[i]
    i = i + 1
  }
  k = k + 1
}
print(s)
`;

const OLD_GET = `static inline long long sl_arr_get(SlArray* a, int i) {
    if (a->encoding == SL_ENC_MIXED && a->data[i].type == SL_STR) {
        return (long long)atoll(a->data[i].sval);
    }
    return sl_arr_get_raw(a, i);
}`;

function build() {
  fs.mkdirSync(OUT, { recursive: true });
  const cli = require(path.join(ROOT, 'dist', 'cli.js'));
  const withFast = cli.compileToC(SEED, { clcSubsystem: 'console' });
  fs.writeFileSync(path.join(OUT, 'fast.c'), withFast, 'utf8');

  // 还原成改前写法：把新加的 sl_arr_get/slow 定义整体换回旧的单函数。
  const start = withFast.indexOf('static SL_NOINLINE long long sl_arr_get_slow(SlArray* a, int i);');
  const endMarker = 'static inline long long sl_arr_get_i64(SlArray* a, int i) {';
  const end = withFast.indexOf(endMarker);
  if (start < 0 || end < 0) throw new Error('生成物里找不到 sl_arr_get 定义（头文件变了？）');
  const reverted = withFast.slice(0, start) + OLD_GET + '\n\n' + withFast.slice(end);
  fs.writeFileSync(path.join(OUT, 'old.c'), reverted, 'utf8');

  const built = {};
  for (const v of ['fast', 'old']) {
    const exe = path.join(OUT, `${v}.exe`);
    execFileSync(gcc, [...FLAGS, '-w', path.join(OUT, `${v}.c`), '-o', exe, '-lm'],
      { stdio: ['ignore', 'pipe', 'pipe'], env: envCC });
    built[v] = exe;
  }
  return built;
}

function runOnce(exe) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const c = spawn(exe, [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BENCH_N: String(N) }
    });
    let out = '';
    c.stdout.on('data', d => { out += String(d); });
    c.on('close', code => {
      if (code !== 0) return reject(new Error(`${path.basename(exe)} exit ${code}`));
      resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, out: out.trim() });
    });
  });
}

(async () => {
  const built = build();
  console.log(`非 I32 数组在整数上下文读取：N=${N}  reps=${REPS}`);
  const a0 = await runOnce(built.old);
  const b0 = await runOnce(built.fast);
  console.log('输出:', a0.out, '/', b0.out, a0.out === b0.out ? '一致' : '!! 不一致');
  for (let i = 0; i < 2; i++) { await runOnce(built.old); await runOnce(built.fast); }

  const rs = [], A = [], B = [];
  for (let i = 0; i < 7; i++) {
    const x = await runOnce(built.old);
    const y = await runOnce(built.fast);
    A.push(x.ms); B.push(y.ms); rs.push(y.ms / x.ms);
  }
  const med = v => { const s = [...v].sort((p, q) => p - q); return s[3]; };
  console.log(`改前(全内联 switch) 中位 ${med(A).toFixed(1)}ms`);
  console.log(`改后(快路径+外置慢路径) 中位 ${med(B).toFixed(1)}ms`);
  console.log(`比值 ${med(rs).toFixed(3)}x  [${Math.min(...rs).toFixed(2)}-${Math.max(...rs).toFixed(2)}]  ` +
    `（>1 表示改后更慢）`);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
