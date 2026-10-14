#!/usr/bin/env node
/**
 * 对比"旧的顺序式推断"与"新的约束求解器"的结论。
 *
 * 这个工具**不改变生成代码**，只回答问题：
 *   新解算器跟旧逻辑差多少？差在哪些类别？往哪个方向差？
 *
 * 用法：
 *   node tools/clc-solver-compare.js            # 跑整个语料，输出汇总
 *   node tools/clc-solver-compare.js --files    # 另外列出有差异的文件
 *   node tools/clc-solver-compare.js --verbose  # 列出具体条目
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DUMP_DIR = path.join(ROOT, 'tmp', '_typedump');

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

function collectCorpus() {
  const files = [];
  for (const dir of ['tests', 'examples', 'bench', 'selfhost']) walk(path.join(ROOT, dir), files);
  return files.sort();
}

function main() {
  const argv = process.argv.slice(2);
  const showFiles = argv.includes('--files');
  const verbose = argv.includes('--verbose');

  const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
  const files = collectCorpus();

  fs.rmSync(DUMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(DUMP_DIR, { recursive: true });

  const prevDumpEnv = process.env.SEED_CLC_DUMP_TYPES;
  process.env.SEED_CLC_DUMP_TYPES = DUMP_DIR;

  /** 分歧类别统计 */
  const categories = new Map();
  const bump = (cat, detail) => {
    if (!categories.has(cat)) categories.set(cat, { count: 0, samples: [] });
    const e = categories.get(cat);
    e.count++;
    if (e.samples.length < 3) e.samples.push(detail);
  };

  const diffFiles = [];
  const perFile = [];
  let ok = 0;
  let compileFail = 0;
  let solverFail = 0;
  let totalCmp = 0;

  files.forEach((f, i) => {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    const src = fs.readFileSync(f, 'utf8');
    try {
      compileToC(src, { sourcePath: rel, dumpKey: 'f' + i });
    } catch {
      compileFail++;
      return;
    }
    const dumpPath = path.join(DUMP_DIR, 'f' + i + '.json');
    if (!fs.existsSync(dumpPath)) return;
    const d = JSON.parse(fs.readFileSync(dumpPath, 'utf8'));
    if (!d.solver || d.solver.error) {
      solverFail++;
      if (d.solver && d.solver.error) bump('solver-threw', `${rel}: ${d.solver.error}`);
      return;
    }

    const fileDiffs = [];

    // --- 形参类型对比 ---
    for (const [fn, oldTypes] of Object.entries(d.paramTypes)) {
      const solverT = d.solver.paramTypes || {};
      const n = Math.max(oldTypes.length, 0);
      for (let k = 0; k < n; k++) {
        const key = `${fn}#${k}`;
        const o = oldTypes[k];
        const s = solverT[key];
        totalCmp++;
        if (s === undefined) continue;           // 解算器没表态：不算分歧
        if (s === o) continue;
        const cat = `param: ${o} -> ${s}`;
        bump(cat, `${rel} ${key}`);
        fileDiffs.push(`  param ${key}: old=${o} solver=${s}`);
      }
    }

    // --- 返回类型对比 ---
    for (const [fn, o] of Object.entries(d.returnTypes)) {
      const s = (d.solver.returnTypes || {})[fn];
      totalCmp++;
      if (s === undefined || s === o) continue;
      bump(`return: ${o} -> ${s}`, `${rel} ${fn}`);
      fileDiffs.push(`  return ${fn}: old=${o} solver=${s}`);
    }

    if (fileDiffs.length) {
      diffFiles.push(rel);
      perFile.push({ rel, diffs: fileDiffs, stats: d.solver.stats });
    } else ok++;
  });

  process.env.SEED_CLC_DUMP_TYPES = prevDumpEnv;

  console.log('='.repeat(70));
  console.log('CLC 推断对比：旧顺序式逻辑  vs  新约束求解器');
  console.log('='.repeat(70));
  console.log(`  语料文件      : ${files.length}`);
  console.log(`  编译失败      : ${compileFail}`);
  console.log(`  解算器异常    : ${solverFail}`);
  console.log(`  比较条目      : ${totalCmp}`);
  console.log(`  完全一致      : ${ok}`);
  console.log(`  存在分歧      : ${diffFiles.length}`);

  console.log('\n  分歧分类（旧 -> 新）：');
  const sorted = [...categories.entries()].sort((a, b) => b[1].count - a[1].count);
  if (sorted.length === 0) console.log('    （无分歧）');
  for (const [cat, e] of sorted) {
    console.log(`    ${String(e.count).padStart(5)}x  ${cat}`);
    if (verbose) for (const s of e.samples) console.log(`             e.g. ${s}`);
  }

  if (showFiles && diffFiles.length) {
    console.log('\n  有分歧的文件：');
    for (const f of diffFiles.slice(0, 60)) console.log(`    ~ ${f}`);
    if (diffFiles.length > 60) console.log(`    ... 还有 ${diffFiles.length - 60} 个`);
  }

  if (perFile.length) {
    const totalIters = perFile.reduce((a, p) => a + (p.stats?.iterations || 0), 0);
    const avgIters = (totalIters / perFile.length).toFixed(0);
    console.log(`\n  解算器迭代次数（有分歧文件平均）: ${avgIters}`);
  }
  console.log('');
  return 0;
}

process.exit(main());
