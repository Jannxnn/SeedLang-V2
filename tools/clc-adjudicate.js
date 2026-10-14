#!/usr/bin/env node
/**
 * CLC 类型结论的**仲裁工具**（按编译结果判定，而不是按类型字符串）。
 *
 * ## 为什么需要它
 *
 * 第 3 轮的实测结论是反直觉的：约束求解器的类型信息量全面超过旧的顺序式推断，
 * 但把它接进 codegen 会让 bootstrap 的 gcc 报错数**上升**（1538 → 1589~1692）。
 * 也就是说"某个推断看起来更对"并不等于"生成的 C 更能编译过"。
 *
 * 继续比较类型字符串没有意义 —— 必须让 **C 编译器**当裁判：
 * 同一个输入分别在两种模式下生成 C，各自编译，比较真实的编译结果。
 *
 * ## 用法
 *
 *   node tools/clc-adjudicate.js <file.seed> [更多文件...]
 *   node tools/clc-adjudicate.js --corpus          # 跑整个 tests/seed 语料
 *   node tools/clc-adjudicate.js --modes vars,all <file>
 *
 * 输出：每个文件在每种模式下的「编译成功与否 + 错误数 + 主要错误类别」，
 * 以及相对默认模式的差值。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
const { resolveGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc.js'));

const ALL_MODES = ['', 'params', 'returns', 'vars', 'params,returns', 'params,vars', 'all'];

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      walk(full, out);
    } else if (e.isFile() && e.name.endsWith('.seed')) out.push(full);
  }
  return out;
}

/** 把 gcc 的错误行归一化成"类别"，便于跨文件聚合 */
function classify(errLines) {
  const counts = new Map();
  for (const raw of errLines) {
    const l = raw.replace(/^.*?: error: /, '').trim();
    // 把引号里的具体符号名抹掉，只留模式
    const norm = l
      .replace(/'[^']*'/g, "'X'")
      .replace(/\b(?:tmp|G:)[\\/][^\s:]*/g, 'FILE')
      .replace(/\d+/g, 'N');
    counts.set(norm, (counts.get(norm) || 0) + 1);
  }
  return counts;
}

function compileOne(gcc, cPath, exePath) {
  const env = envWithCompilerOnPath(gcc);
  // 显式 stdio（stdin ignore）：默认三通道全管道在部分环境（ConPTY 沙箱）会 EBUSY
  const r = spawnSync(gcc, ['-O1', '-w', '-o', exePath, cPath, '-lm'],
    { encoding: 'utf8', env, timeout: 300000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = (r.stderr || '') + (r.stdout || '');
  const errLines = stderr.split(/\r?\n/).filter(l => l.includes(': error:'));
  return { ok: r.status === 0, errors: errLines, count: errLines.length };
}

function runFile(gcc, tmpDir, seedPath, modes) {
  const src = fs.readFileSync(seedPath, 'utf8');
  const rel = path.relative(ROOT, seedPath).replace(/\\/g, '/');
  const results = [];
  for (const mode of modes) {
    const prev = process.env.SEED_CLC_SOLVER;
    if (mode) process.env.SEED_CLC_SOLVER = mode; else delete process.env.SEED_CLC_SOLVER;
    let cCode;
    try {
      cCode = compileToC(src, {});
    } catch (e) {
      results.push({ mode: mode || 'default', genFailed: true, msg: String(e && e.message).slice(0, 120) });
      if (prev === undefined) delete process.env.SEED_CLC_SOLVER; else process.env.SEED_CLC_SOLVER = prev;
      continue;
    }
    if (prev === undefined) delete process.env.SEED_CLC_SOLVER; else process.env.SEED_CLC_SOLVER = prev;

    const tag = (mode || 'default').replace(/[^a-z,]/gi, '_');
    const cPath = path.join(tmpDir, tag + '.c');
    const exePath = path.join(tmpDir, tag + '.exe');
    fs.writeFileSync(cPath, cCode);
    const res = compileOne(gcc, cPath, exePath);
    results.push({
      mode: mode || 'default',
      ok: res.ok,
      count: res.count,
      classes: classify(res.errors),
    });
  }
  return { rel, results };
}

function main() {
  const argv = process.argv.slice(2);
  const gcc = resolveGcc();
  if (!gcc) {
    console.error('No usable C compiler found. See tools/resolve-gcc.js.');
    return 1;
  }

  let modes = ['', 'params', 'params,returns', 'all'];
  const mi = argv.indexOf('--modes');
  if (mi >= 0) { modes = argv[mi + 1].split(',').map(s => s.trim()); argv.splice(mi, 2); }

  let files;
  const ci = argv.indexOf('--corpus');
  if (ci >= 0) {
    argv.splice(ci, 1);
    files = [...walk(path.join(ROOT, 'tests', 'seed')), ...walk(path.join(ROOT, 'examples'))];
  } else {
    files = argv.filter(a => !a.startsWith('--')).map(a => path.resolve(ROOT, a));
  }
  if (files.length === 0) {
    console.error('Usage: node tools/clc-adjudicate.js [--corpus] [--modes a,b] <file.seed>...');
    return 1;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clc-adj-'));
  const rows = [];
  let done = 0;
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const r = runFile(gcc, tmpDir, f, modes);
    rows.push(r);
    done++;
    if (done % 25 === 0) process.stderr.write(`  ...${done}/${files.length}\n`);
  }

  // ---- 汇总 ----
  const base = modes[0] || 'default';
  const agg = new Map();
  for (const m of modes) {
    const key = m || 'default';
    agg.set(key, { total: 0, ok: 0, better: 0, worse: 0, same: 0, classDelta: new Map() });
  }

  const interesting = [];
  for (const r of rows) {
    const b = r.results.find(x => x.mode === (base || 'default'));
    if (!b || b.genFailed) continue;
    for (const x of r.results) {
      const a = agg.get(x.mode);
      if (x.genFailed) continue;
      a.total++;
      if (x.ok) a.ok++;
      const d = (x.count || 0) - (b.count || 0);
      if (d < 0) a.better++; else if (d > 0) a.worse++; else a.same++;
      // 类别差值
      const keys = new Set([...(b.classes?.keys() || []), ...(x.classes?.keys() || [])]);
      for (const k of keys) {
        const dv = (x.classes?.get(k) || 0) - (b.classes?.get(k) || 0);
        if (dv !== 0) a.classDelta.set(k, (a.classDelta.get(k) || 0) + dv);
      }
      if (d !== 0 && r.results.length > 1) {
        interesting.push({ rel: r.rel, mode: x.mode, base: b.count, cur: x.count, d });
      }
    }
  }

  console.log('='.repeat(72));
  console.log('CLC 结论仲裁（按真实编译结果）');
  console.log('='.repeat(72));
  console.log(`  compiler : ${gcc}`);
  console.log(`  files    : ${rows.length}`);
  console.log(`  modes    : ${modes.map(m => m || 'default').join(', ')}`);
  console.log(`  base     : ${base}`);
  console.log('');

  for (const m of modes) {
    const a = agg.get(m || 'default');
    const name = (m || 'default').padEnd(16);
    console.log(`  ${name} compiled-ok=${String(a.ok).padStart(4)}/${a.total}  `
      + `better=${String(a.better).padStart(4)} worse=${String(a.worse).padStart(4)} same=${String(a.same).padStart(4)}`);
  }

  console.log('\n  相对 base 的错误类别净变化（正=更差）：');
  for (const m of modes) {
    if ((m || 'default') === (base || 'default')) continue;
    const a = agg.get(m || 'default');
    const entries = [...a.classDelta.entries()].filter(([, v]) => v !== 0).sort((x, y) => y[1] - x[1]);
    if (entries.length === 0) { console.log(`    [${m || 'default'}] 无变化`); continue; }
    console.log(`    [${m || 'default'}]`);
    for (const [k, v] of entries.slice(0, 6)) {
      console.log(`      ${v > 0 ? '+' : ''}${String(v).padStart(5)}  ${k.slice(0, 72)}`);
    }
  }

  if (interesting.length) {
    console.log(`\n  逐文件差异最大的 15 条：`);
    interesting.sort((a2, b2) => Math.abs(b2.d) - Math.abs(a2.d));
    for (const i of interesting.slice(0, 15)) {
      console.log(`    ${i.d > 0 ? '+' : ''}${String(i.d).padStart(5)}  [${i.mode}] ${i.base}->${i.cur}  ${i.rel}`);
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('');
  return 0;
}

process.exit(main());
