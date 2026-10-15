// 摸清「指针类型不匹配」类 build-fail 的实际形态：
// 提取首个错误里冲突的**变量名**与**类型对**，按变量聚合，判断是不是同一个模式。
// 用法：node tools/probe-ptr-mismatch.js [并发] [日志文件]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const GCC = process.env.SEED_GCC || 'C:/msys64/ucrt64/bin/gcc.exe';
const JOBS = Number(process.argv[2] || 8);
const LOG = process.argv[3] || path.join('scratch', 'clc-diff7.log');

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => resolve({ status: null, stdout: out, stderr: err }));
    p.on('close', (code) => resolve({ status: code, stdout: out, stderr: err }));
  });
}

async function main() {
  const log = fs.readFileSync(path.join(ROOT, LOG), 'utf8');
  const files = [...new Set([...log.matchAll(/\[clc:build-fail\] (\S+)/g)].map((m) => m[1]))];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptrmm-'));

  const byVar = new Map();   // 变量名 -> 文件数
  const byPair = new Map();  // 类型对 -> 文件数
  const samples = new Map();
  let matched = 0;

  let next = 0;
  await Promise.all(Array.from({ length: JOBS }, async () => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      const rel = files[i];
      const f = path.join(ROOT, rel);
      if (!fs.existsSync(f)) continue;
      const cFile = path.join(tmp, `${i}.c`);
      await run(process.execPath, [CLI, f, '--compile-c', '-o', cFile], { timeout: 90000 });
      if (!fs.existsSync(cFile)) continue;
      const r = await run(GCC, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-fsyntax-only', cFile], { timeout: 90000 });
      const errs = (r.stderr || '').match(/error: [^\n]*/g) || [];
      if (errs.length === 0) continue;
      // 只关心"指针类型不匹配"这一类
      const first = errs.find((e) => /incompatible pointer type|incompatible type for argument/.test(e)) || errs[0];
      if (!/incompatible pointer type|incompatible type for argument/.test(first)) continue;
      matched++;
      // 变量名：sl_xxx（取最长的一个，通常是出错的左值）
      const vars = [...first.matchAll(/\bsl_([A-Za-z_]\w*)/g)].map((m) => m[1]);
      const v = vars[0] || '?';
      byVar.set(v, (byVar.get(v) || 0) + 1);
      if (!samples.has(v)) samples.set(v, `${rel}\n        ${first.slice(0, 130)}`);
      // 类型对：把 'X' {aka …} 归一化
      const types = [...first.matchAll(/'([^']+)'/g)].map((m) => m[1].replace(/ \{aka .*?\}/, '')).filter((t) => t.startsWith('Sl') || t === 'char *' || t === 'long long int');
      const pair = types.slice(0, 2).join('  ←  ');
      byPair.set(pair, (byPair.get(pair) || 0) + 1);
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`匹配「指针类型不匹配」的文件：${matched} 个\n`);
  console.log('按类型对聚合：');
  for (const [k, v] of [...byPair.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    console.log(`  ${String(v).padStart(4)}  ${k}`);
  }
  console.log('\n按出错变量聚合（前 12）：');
  for (const [k, v] of [...byVar.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(`  ${String(v).padStart(4)}  sl_${k}`);
    if (samples.has(k)) console.log(`        ${samples.get(k)}`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
