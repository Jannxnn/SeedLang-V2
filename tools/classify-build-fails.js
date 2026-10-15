// 把 build-fail 文件按**首个 gcc 错误**归类，得出剩余工作的优先级。
// 用法：node tools/classify-build-fails.js [并发] [日志文件]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const GCC = process.env.SEED_GCC || 'C:/msys64/ucrt64/bin/gcc.exe';
const JOBS = Number(process.argv[2] || 8);
const LOG = process.argv[3] || path.join('scratch', 'clc-diff5.log');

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

/** 把一条 gcc 错误归到一个"根因类别"。顺序即优先级（先匹配先归类）。 */
const RULES = [
  [/implicit declaration of function '(\w+)'/, (m) => `缺运行时函数 ${m[1]}`],
  [/increment of read-only variable/, () => 'CONST 提升误判（已修，应消失）'],
  [/too many arguments to function '(\w+)'|too few arguments to function '(\w+)'/, () => '高阶函数：函数当值传递'],
  [/called object .* is not a function/, () => '高阶函数：调用非函数'],
  [/undeclared/, () => '作用域/声明缺失（闭包或嵌套 fn 参数）'],
  [/makes integer from pointer without a cast|makes pointer from integer without a cast/, () => '类型推断：整数/指针混淆'],
  [/incompatible pointer type|incompatible type for argument/, () => '类型推断：指针类型不匹配'],
  [/aggregate value used where an integer was expected/, () => '类型推断：结构体当整数'],
  [/invalid type argument of '->'/, () => '类型推断：非指针解引用'],
  [/redeclared|redefinition/, () => '重复定义'],
];

async function main() {
  const log = fs.readFileSync(path.join(ROOT, LOG), 'utf8');
  const files = [...new Set([...log.matchAll(/\[clc:build-fail\] (\S+)/g)].map((m) => m[1]))];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clsfail-'));
  const tally = new Map();
  const samples = new Map();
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
      const errs = (r.stderr || '').match(/error: [^\n]*/g) || [];
      scanned++;
      if (errs.length === 0) {
        tally.set('（无 error —— 可能只是链接失败）', (tally.get('（无 error —— 可能只是链接失败）') || 0) + 1);
        if (!samples.has('（无 error —— 可能只是链接失败）')) samples.set('（无 error —— 可能只是链接失败）', rel);
        else samples.set('（无 error —— 可能只是链接失败）', samples.get('（无 error —— 可能只是链接失败）') + '  ' + rel);
        continue;
      }
      const first = errs[0];
      let cat = '其他';
      for (const [re, fn] of RULES) {
        const m = first.match(re);
        if (m) { cat = fn(m); break; }
      }
      tally.set(cat, (tally.get(cat) || 0) + 1);
      if (!samples.has(cat)) samples.set(cat, `${rel}  →  ${first.slice(0, 110)}`);
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`扫描 ${scanned} 个 build-fail 文件\n`);
  console.log('按根因归类（首个错误）：');
  for (const [k, v] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(v).padStart(4)}  ${k}`);
    if (samples.has(k)) console.log(`        例: ${samples.get(k)}`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
