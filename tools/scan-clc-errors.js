// 统计 CLC 生成代码的 gcc 错误类型分布（抽样）。
// ⚠️ 必须用**异步 spawn**：本机 spawnSync 调 gcc 会间歇性报 EBUSY，静默拿到 0 条错误。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const GCC = 'C:/msys64/ucrt64/bin/gcc.exe';

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => resolve({ status: null, stdout: out, stderr: err, error: String(e.code || e.message) }));
    p.on('close', (code) => resolve({ status: code, stdout: out, stderr: err, error: '' }));
  });
}

async function main() {
  const logPath = process.argv[3] || path.join('scratch', 'clc-diff.log');
  const log = fs.readFileSync(path.join(ROOT, logPath), 'utf8');
  const files = [...log.matchAll(/\[clc:build-fail\] (\S+)/g)].map((m) => m[1]);
  const SAMPLE = Number(process.argv[2] || 15);
  const picked = [];
  const step = Math.max(1, Math.floor(files.length / SAMPLE));
  for (let i = 0; i < files.length && picked.length < SAMPLE; i += step) picked.push(files[i]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'errscan-'));
  const tally = new Map();
  let totalErrs = 0;
  let ok = 0;

  // 并发 8：单次 gcc 调用约 4 秒，顺序跑太慢
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (;;) {
      const i = next++;
      if (i >= picked.length) return;
      const rel = picked[i];
      const f = path.join(ROOT, rel);
      if (!fs.existsSync(f)) continue;
      const cFile = path.join(tmp, path.basename(rel) + '.c');
      await run(process.execPath, [CLI, f, '--compile-c', '-o', cFile], { timeout: 60000 });
      if (!fs.existsSync(cFile)) continue;
      const r = await run(GCC, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-fsyntax-only', cFile], { timeout: 60000 });
      const errs = ((r.stderr || '').match(/error: [^\n]*/g) || []);
      if (errs.length === 0) {
        console.log(`  [无 error] ${rel}  gccStatus=${r.status} ${(r.error || '').slice(0, 60)}`);
      } else {
        ok++;
      }
      totalErrs += errs.length;
      for (const e of errs) {
        const k = e.replace(/'[^']*'/g, "'X'").replace(/\b\d+\b/g, 'N').slice(0, 110);
        tally.set(k, (tally.get(k) || 0) + 1);
      }
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`\n抽样 ${picked.length} 个 build-fail 文件，其中 ${ok} 个确实报 error，共 ${totalErrs} 条\n`);
  console.log('错误类型分布（前 12）：');
  for (const [k, v] of [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(`  ${String(v).padStart(4)}  ${k}`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
