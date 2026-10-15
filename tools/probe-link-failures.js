// 找出「C 语法通过但链接失败」的 build-fail 文件，并报出缺失的符号。
// 这类通常是"缺运行时函数"——确定性、一次能修一批。
// 用法：node tools/probe-link-failures.js [并发] [日志文件]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const GCC = process.env.SEED_GCC || 'C:/msys64/ucrt64/bin/gcc.exe';
const JOBS = Number(process.argv[2] || 8);
const LOG = process.argv[3] || path.join('scratch', 'clc-diff11.log');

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'linkf-'));

  /** 缺失符号 -> 文件列表 */
  const missing = new Map();
  const linkFailFiles = [];

  let next = 0;
  await Promise.all(Array.from({ length: JOBS }, async () => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      const rel = files[i];
      const f = path.join(ROOT, rel);
      if (!fs.existsSync(f)) continue;
      const cFile = path.join(tmp, `${i}.c`);
      const exeFile = path.join(tmp, `${i}.exe`);
      await run(process.execPath, [CLI, f, '--compile-c', '-o', cFile], { timeout: 90000 });
      if (!fs.existsSync(cFile)) continue;
      // 1) 语法检查
      const syn = await run(GCC, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-fsyntax-only', cFile], { timeout: 90000 });
      if ((syn.stderr || '').includes('error:')) continue;   // 语法就不过，不属于本类
      // 2) 完整链接
      const lnk = await run(GCC, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-o', exeFile, cFile, '-lm', '-ladvapi32', '-lshell32'], { timeout: 90000 });
      if (lnk.status === 0 && fs.existsSync(exeFile)) continue;  // 链接成功，不属于本类
      linkFailFiles.push(rel);
      const syms = [...(lnk.stderr || '').matchAll(/undefined reference to [`']([^'`]+)['`]/g)].map((m) => m[1]);
      const uniq = syms.length ? [...new Set(syms)] : ['(无法从 stderr 提取符号)'];
      for (const s of uniq) {
        if (!missing.has(s)) missing.set(s, []);
        missing.get(s).push(rel);
      }
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`语法通过但链接失败：${linkFailFiles.length} 个文件\n`);
  console.log('按缺失符号聚合：');
  for (const [s, list] of [...missing.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${String(list.length).padStart(3)} 文件  ${s}`);
    for (const f of list.slice(0, 4)) console.log(`        ${f}`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
