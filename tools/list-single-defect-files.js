// 列出「只有 1 种缺陷」的 build-fail 文件及其缺陷，按缺陷分组。
// 这些是"只差一步"的文件，是性价比最高的修复目标。
// 用法：node tools/list-single-defect-files.js [并发] [日志文件]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const GCC = process.env.SEED_GCC || 'C:/msys64/ucrt64/bin/gcc.exe';
/**
 * ⚠️ **必须把编译器目录注入 PATH**（`C:\msys64\ucrt64\bin` 不在系统 PATH 上），
 * 否则 gcc.exe 会**静默失败**（退出码 1、零诊断），本工具会把每个文件都当成
 * "没有错误" → 输出"只有 1 种缺陷的文件：0 个"。
 * 同批工具里只有 `diff-engines.js` 一直有这层注入。见 `measure-defect-spread.js` 的文件头。
 */
const { envWithCompilerOnPath } = require('./resolve-gcc.js');
const GCC_ENV = envWithCompilerOnPath(GCC);
const JOBS = Number(process.argv[2] || 8);
const LOG = process.argv[3] || path.join('scratch', 'clc-diff10.log');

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

function signature(msg) {
  let s = msg.replace(/^error: /, '');
  s = s.replace(/'[^']*'/g, "'X'");
  s = s.replace(/\b[A-Za-z_]\w*\.c:\d+:\d+:?\s*/g, '');
  s = s.replace(/\[-W[^\]]*\]/g, '').trim();
  return s;
}

async function main() {
  const log = fs.readFileSync(path.join(ROOT, LOG), 'utf8');
  const files = [...new Set([...log.matchAll(/\[clc:build-fail\] (\S+)/g)].map((m) => m[1]))];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'single-'));

  /** 签名 -> [{file, raw}] */
  const groups = new Map();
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
      const r = await run(GCC, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-fsyntax-only', cFile], { timeout: 90000, env: GCC_ENV });
      const errs = (r.stderr || '').match(/error: [^\n]*/g) || [];
      if (errs.length === 0) continue;
      const sigs = new Set(errs.map(signature));
      if (sigs.size !== 1) continue;
      const sig = [...sigs][0];
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push({ file: rel, raw: errs[0].slice(0, 120) });
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  const total = [...groups.values()].reduce((s, g) => s + g.length, 0);
  console.log(`只有 1 种缺陷的文件：${total} 个，分 ${groups.size} 组\n`);
  for (const [sig, list] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`【${list.length} 个】${sig.slice(0, 100)}`);
    for (const it of list) console.log(`      ${it.file}`);
    console.log(`      例: ${list[0].raw}\n`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
