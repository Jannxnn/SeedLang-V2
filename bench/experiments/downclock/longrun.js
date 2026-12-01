/* CLC 真实产物的长负载对比：8 进程并发同时跑，比较 v4 / v3 的总墙钟。
 * 目的：验证「AVX-512 长时间高负载会降频、收益缩水」在真实生成代码上是否成立。 */
const { spawn } = require('child_process');
const path = require('path');

const DIR = path.join(__dirname, 'prod');
const CONC = Number(process.env.CONC || 8);

function one(exe, n) {
  return new Promise((res, rej) => {
    const t0 = process.hrtime.bigint();
    const p = spawn(exe, [], {
      env: { ...process.env, BENCH_N: String(n), BENCH_REPS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (c) => {
      if (c !== 0) return rej(new Error(path.basename(exe) + ' exit ' + c));
      res({ ms: Number(process.hrtime.bigint() - t0) / 1e6, out: out.trim() });
    });
  });
}

async function burst(exe, n) {
  const t0 = process.hrtime.bigint();
  const rs = await Promise.all(Array.from({ length: CONC }, () => one(exe, n)));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const outs = new Set(rs.map((r) => r.out));
  return { ms, ok: outs.size === 1, out: [...outs][0] };
}

(async () => {
  const test = process.argv[2] || 'nested';
  const n = Number(process.argv[3] || 400000);
  const rounds = Number(process.argv[4] || 2);
  const A = path.join(DIR, `${test}_v4.exe`);
  const B = path.join(DIR, `${test}_v3.exe`);

  // 校准一次，确认单轮时长足够长（>10s）
  console.log(`校准 ${test} N=${n} ...`);
  const calib = await burst(A, n);
  console.log(`  单轮约 ${(calib.ms / 1000).toFixed(1)}s  输出一致=${calib.ok}\n`);

  const ratios = [];
  for (let r = 0; r < rounds; r++) {
    // 交替顺序，抵消热机偏差
    const first = r % 2 === 0 ? 'v4' : 'v3';
    const a = first === 'v4' ? await burst(A, n) : await burst(B, n);
    const b = first === 'v4' ? await burst(B, n) : await burst(A, n);
    const v4 = first === 'v4' ? a : b;
    const v3 = first === 'v4' ? b : a;
    const ratio = v4.ms / v3.ms;
    ratios.push(ratio);
    console.log(
      `轮 ${r + 1}: v4 ${(v4.ms / 1000).toFixed(1)}s  v3 ${(v3.ms / 1000).toFixed(1)}s  ` +
        `v4/v3 = ${ratio.toFixed(3)}x  ${v4.ok && v3.ok ? '(输出一致)' : '⚠ 输出不一致'}`
    );
  }
  const s = [...ratios].sort((x, y) => x - y);
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  console.log(`\n${test}: v4/v3 中位 = ${med.toFixed(3)}x  (${rounds} 轮, ${CONC} 进程并发, N=${n})`);
  console.log(med < 1 ? `→ AVX-512 长负载下仍然更快 ${((1 - med) * 100).toFixed(1)}%` : `→ AVX-512 长负载下反而慢 ${((med - 1) * 100).toFixed(1)}%`);
})();
