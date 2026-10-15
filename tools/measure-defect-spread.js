// 回答"能不能一次修一大片"：统计每个 build-fail 文件有**几种不同缺陷**，
// 以及每种缺陷**出现在多少个文件**里。
//
// 判据：
//   - 若多数文件只有 1–2 种缺陷 → 存在共同瓶颈，集中修划算；
//   - 若多数文件有 5+ 种缺陷 → 是"每文件多层叠加"，只能逐个啃，不存在捷径。
// 注意与 classify-build-fails.js 的区别：那个只看**首个**错误，这个看**全部**。
//
// 用法：node tools/measure-defect-spread.js [并发] [日志文件]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const GCC = process.env.SEED_GCC || 'C:/msys64/ucrt64/bin/gcc.exe';
/**
 * ⚠️ **必须把编译器目录注入 PATH**（`C:\msys64\ucrt64\bin` 不在系统 PATH 上）。
 *
 * 否则 gcc.exe 会**静默失败**：退出码 1、stdout/stderr **一个字都没有**
 * （cc1 等子进程找不到同目录的 DLL）。实测：同一份有错的文件，
 * 不注入 PATH 时 gcc 零输出，注入后才打印
 * `error: implicit declaration of function ...`。
 *
 * 后果很隐蔽：本工具的 `errs.length === 0 → continue` 会把"编译器根本没跑起来"
 * 和"这个文件编译通过"混为一谈 —— 实测这样跑出来是 **"扫描 0 个 build-fail 文件"**，
 * 而日志里明明有 118 个。
 *
 * `tools/diff-engines.js` 一直有这层注入（`envWithCompilerOnPath`），
 * 另外 5 个诊断工具都没有 —— 别再加新的漏网之鱼。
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

/** 把一条 gcc 错误归一化成"缺陷签名"（去掉标识符/行号，保留形状）。 */
function signature(msg) {
  let s = msg.replace(/^error: /, '');
  s = s.replace(/'[^']*'/g, "'X'");           // 引号里的标识符/类型
  s = s.replace(/\b[A-Za-z_]\w*\.c:\d+:\d+:?\s*/g, ''); // 文件名:行:列
  s = s.replace(/\[-W[^\]]*\]/g, '').trim();
  return s;
}

async function main() {
  const log = fs.readFileSync(path.join(ROOT, LOG), 'utf8');
  const files = [...new Set([...log.matchAll(/\[clc:build-fail\] (\S+)/g)].map((m) => m[1]))];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'defect-'));

  /** 签名 -> 出现该签名的文件数 */
  const sigFiles = new Map();
  /** 每个文件的缺陷签名数 */
  const perFile = [];
  /** 只含 1 种缺陷的文件 -> 那个签名（判断"只差一步"的文件是否同一缺陷） */
  const singleDefect = new Map();
  let scanned = 0;
  /** gcc 非 0 退出但零诊断 —— 编译器没跑起来，不是"编译通过" */
  let silentGccFailures = 0;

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
      if (errs.length === 0) {
        // 非 0 退出却**一条诊断都没有** = 编译器自身没跑起来（见 GCC_ENV 的注释），
        // 绝不能当成"这个文件编译通过" —— 否则整个度量会悄悄变成 0。
        if (r.status !== 0) silentGccFailures++;
        continue;
      }
      scanned++;
      const sigs = new Set(errs.map(signature));
      perFile.push(sigs.size);
      if (sigs.size === 1) { const k = [...sigs][0]; singleDefect.set(k, (singleDefect.get(k)||0)+1); }
      for (const s of sigs) sigFiles.set(s, (sigFiles.get(s) || 0) + 1);
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  perFile.sort((a, b) => a - b);
  const median = perFile[Math.floor(perFile.length / 2)] || 0;
  const dist = new Map();
  for (const n of perFile) dist.set(n, (dist.get(n) || 0) + 1);

  console.log(`扫描 ${scanned} 个 build-fail 文件\n`);
  if (silentGccFailures > 0) {
    console.log(`⚠️ ${silentGccFailures} 个文件：gcc 非 0 退出但**零诊断** —— 编译器没跑起来，`);
    console.log('   这些文件既没算"有缺陷"也没算"通过"。先确认 PATH 注入（见文件头 GCC_ENV）。\n');
  }
  console.log('每个文件的**不同缺陷数**分布：');
  for (const [n, c] of [...dist.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`  ${String(n).padStart(2)} 种缺陷 : ${String(c).padStart(3)} 个文件  ${'█'.repeat(Math.min(c, 40))}`);
  }
  console.log(`\n中位数 = ${median} 种/文件`);
  console.log(`只有 1 种缺陷的文件：${perFile.filter((n) => n === 1).length} 个`);

  console.log('\n【只有 1 种缺陷的 20 个文件】它们的缺陷分别是什么：');
  for (const [s, n] of [...singleDefect.entries()].sort((a,b)=>b[1]-a[1])) {
    console.log('  ' + String(n).padStart(3) + ' 文件  ' + s.slice(0, 95));
  }
  console.log('\n出现文件数最多的缺陷签名（潜在共同瓶颈，前 12）：');
  for (const [s, n] of [...sigFiles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(`  ${String(n).padStart(3)} 文件  ${s.slice(0, 100)}`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
