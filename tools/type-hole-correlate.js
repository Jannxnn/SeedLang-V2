// 把「类型推断落点」与「实际 gcc 错误」关联，收敛成可执行的 bug 清单。
//
// 为什么需要这一步：
//   单纯统计落点会把大量**良性**项排在最前面 —— 实测 `passed`（普通整数计数器，
//   `long long` 对它是对的）出现在 77/94 个失败文件里，靠次数排序只会淹掉真问题。
//
// 关联方式：用**符号名**做连接键。
//   生成的 C 里变量 `x` 叫 `sl_x`，所以 gcc 的
//     error: 'sl_a' undeclared
//   对应追踪里的 `unknown-identifier  a`。
//   一个落点若从未被本文件的任何错误点名，就判为"未被牵连"。
//   这不需要改 codegen（不用往生成代码里塞行号标记），靠名字即可分离良性与有害。
//
// 用法：node tools/type-hole-correlate.js [并发] [日志文件]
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

/** 从落点详情里取"根标识符"——它就是生成 C 里 `sl_` 后面那一段。 */
function rootOf(kind, detail) {
  if (kind === 'unknown-identifier') return detail;
  if (kind === 'unknown-member') return String(detail).split('.')[0];
  return null; // unknown-member-call 的详情是类型名而非变量名，无法按名连接
}

async function main() {
  const log = fs.readFileSync(path.join(ROOT, LOG), 'utf8');
  const files = [...new Set([...log.matchAll(/\[clc:build-fail\] (\S+)/g)].map((m) => m[1]))];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'typehole-'));

  /** 被错误点名：`种类\t名字` -> 命中文件数 */
  const implicated = new Map();
  /** 未被点名：`种类\t名字` -> 命中文件数 */
  const benign = new Map();
  /** 该文件有多少落点 / 多少被点名 */
  let filesScanned = 0;

  let next = 0;
  await Promise.all(Array.from({ length: JOBS }, async () => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      const rel = files[i];
      const f = path.join(ROOT, rel);
      if (!fs.existsSync(f)) continue;
      const cFile = path.join(tmp, `${i}.c`);

      const gen = await run(process.execPath, [CLI, f, '--compile-c', '-o', cFile],
        { timeout: 90000, env: { ...process.env, SEED_CLC_TYPE_TRACE: '1' } });
      const text = `${gen.stdout || ''}${gen.stderr || ''}`;
      const tm = text.match(/\[CLC TYPE-TRACE\] 类型推断未命中 (\d+) 次，(\d+) 种：\n([\s\S]*?)(?:\n\n|$)/);
      if (!tm || !fs.existsSync(cFile)) continue;

      const gccRes = await run(GCC, ['-O2', '-I', path.join(ROOT, 'tools', 'clc'), '-fsyntax-only', cFile],
        { timeout: 90000 });
      const errText = gccRes.stderr || '';
      /** 本文件错误里出现过的所有 `sl_xxx` 符号名 */
      const namedSymbols = new Set([...errText.matchAll(/\bsl_([A-Za-z_]\w*)/g)].map((m) => m[1]));
      const hasErrors = /error:/.test(errText);

      filesScanned++;
      const holes = [];
      for (const line of tm[3].split('\n')) {
        const mm = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
        if (!mm) continue;
        holes.push({ n: Number(mm[1]), kind: mm[2], detail: mm[3] });
      }
      for (const h of holes) {
        const root = rootOf(h.kind, h.detail);
        const key = `${h.kind}\t${h.detail}`;
        const hit = hasErrors && root !== null && namedSymbols.has(root);
        const map = hit ? implicated : benign;
        map.set(key, (map.get(key) || 0) + 1);
      }
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  const show = (m, title) => {
    console.log(`\n${title}`);
    const rows = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 22);
    if (rows.length === 0) { console.log('  （无）'); return; }
    for (const [k, v] of rows) {
      const [kind, detail] = k.split('\t');
      console.log(`  ${String(v).padStart(4)} 文件  ${kind.padEnd(22)} ${detail}`);
    }
  };

  console.log(`关联分析：扫描 ${filesScanned} 个 build-fail 文件`);
  console.log(`被 gcc 错误点名的落点：${implicated.size} 种`);
  console.log(`未被点名的落点：${benign.size} 种`);
  show(implicated, '★ 被编译错误点名（很可能就是错误原因，按出现文件数排序）：');
  show(benign, '○ 未被点名（良性或间接，先别动它们）：');
}

main().catch((e) => { console.error(e); process.exit(2); });
