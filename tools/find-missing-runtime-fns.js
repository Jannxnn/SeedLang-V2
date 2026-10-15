// 列出「CLC 生成了调用、但 C 运行时没有定义」的符号。
//
// 这类错误表现为 gcc 的 `implicit declaration of function 'sl_X'`：
// CLC 的类型推断**认识** X（所以照常生成调用），但运行时没实现它。
// 与"类型推断不足"是完全不同的 bug 类，修法也不同（补运行时函数即可）。
//
// 用法：node tools/find-missing-runtime-fns.js [并发] [日志文件]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const GCC = process.env.SEED_GCC || 'C:/msys64/ucrt64/bin/gcc.exe';
const JOBS = Number(process.argv[2] || 8);
const LOG = process.argv[3] || path.join('scratch', 'clc-diff2.log');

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'missrt-'));

  /** 缺失符号 -> 出现文件数 */
  const missing = new Map();
  /** 缺失符号 -> 示例文件 */
  const sample = new Map();
  let scanned = 0;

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
      const text = r.stderr || '';
      scanned++;
      const seen = new Set();
      for (const m of text.matchAll(/implicit declaration of function '(\w+)'/g)) {
        const sym = m[1];
        if (seen.has(sym)) continue;
        seen.add(sym);
        missing.set(sym, (missing.get(sym) || 0) + 1);
        if (!sample.has(sym)) sample.set(sym, rel);
      }
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`扫描 ${scanned} 个 build-fail 文件`);
  console.log(`缺失的运行时符号：${missing.size} 个\n`);
  console.log('符号（按影响文件数排序）：');
  for (const [sym, n] of [...missing.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(3)} 文件  ${sym.padEnd(26)} 例: ${sample.get(sym)}`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
