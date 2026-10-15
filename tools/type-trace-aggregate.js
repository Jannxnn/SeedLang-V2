// 在全语料上跑类型推断落点追踪，聚合出"改一处能修一大片"的优先级清单。
// 用法：node tools/type-trace-aggregate.js [并发] [日志文件]
//   依赖 dist/cli.js 已构建；只统计能走到代码生成的文件（被主动拒绝的不计）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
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
  // 关注「生成 C 但编不过」的文件 —— 它们是最需要类型信息的
  const log = fs.readFileSync(path.join(ROOT, LOG), 'utf8');
  const files = [...new Set([...log.matchAll(/\[clc:build-fail\] (\S+)/g)].map((m) => m[1]))];

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'typetrace-'));
  const agg = new Map();
  /** 名字 -> 出现在多少个**不同**的失败文件里。
   *  只看总次数会被"单个文件里刷 300 次"的局部噪声带偏；文件数才反映系统性程度。 */
  const fileCount = new Map();
  const perKind = new Map();
  let scanned = 0;
  let total = 0;

  let next = 0;
  await Promise.all(Array.from({ length: JOBS }, async () => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      const rel = files[i];
      const f = path.join(ROOT, rel);
      if (!fs.existsSync(f)) continue;
      const r = await run(process.execPath, [CLI, f, '--compile-c', '-o', path.join(tmp, `${i}.c`)],
        { timeout: 90000, env: { ...process.env, SEED_CLC_TYPE_TRACE: '1' } });
      const text = `${r.stdout || ''}${r.stderr || ''}`;
      const m = text.match(/\[CLC TYPE-TRACE\] 类型推断未命中 (\d+) 次，(\d+) 种：\n([\s\S]*?)(?:\n\n|$)/);
      if (!m) return void scanned++;
      scanned++;
      total += Number(m[1]);
      const seenHere = new Set();
      for (const line of m[3].split('\n')) {
        const mm = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
        if (!mm) continue;
        const [, n, kind, detail] = mm;
        agg.set(`${kind}\t${detail}`, (agg.get(`${kind}\t${detail}`) || 0) + Number(n));
        perKind.set(kind, (perKind.get(kind) || 0) + Number(n));
        seenHere.add(`${kind}\t${detail}`);
      }
      for (const k of seenHere) fileCount.set(k, (fileCount.get(k) || 0) + 1);
    }
  }));
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log(`扫描 ${scanned} 个 build-fail 文件，类型推断未命中合计 ${total} 次\n`);
  console.log('按种类汇总：');
  for (const [k, v] of [...perKind.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(v).padStart(6)}  ${k}`);
  }
  console.log('\n按「出现的失败文件数」排序（系统性 > 局部噪声）：');
  const ranked = [...agg.entries()].sort((a, b) => {
    const fa = fileCount.get(a[0]) || 0;
    const fb = fileCount.get(b[0]) || 0;
    return fb - fa || b[1] - a[1];
  });
  for (const [k, v] of ranked.slice(0, 25)) {
    const [kind, detail] = k.split('\t');
    console.log(`  ${String(fileCount.get(k) || 0).padStart(4)} 文件 / ${String(v).padStart(5)} 次  ${kind.padEnd(22)} ${detail}`);
  }
}

main().catch((e) => { console.error(e); process.exit(2); });
