#!/usr/bin/env node
/**
 * CLC 代码生成快照工具（不需要 C 编译器）。
 *
 * 用途：给 `src/cli.ts` 的类型推断重构提供**行为等价性护栏**。
 * 推断逻辑的任何改动都会反映到生成的 C 上，所以只要对比改动前后所有语料的
 * C 输出哈希，就能在不用 gcc 的情况下发现"本来好好的程序被我改坏了"。
 *
 * 用法：
 *   node tools/clc-codegen-snapshot.js --write    # 写入基线
 *   node tools/clc-codegen-snapshot.js            # 与基线比对，列出差异
 *   node tools/clc-codegen-snapshot.js --show FILE  # 打印单个文件的差异
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const BASELINE = path.join(ROOT, 'tools', 'clc-snapshot-baseline.json');

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      // `tests/unit/_clc_tmp` 是单测运行时生成的临时目录（见 .gitignore），
      // 里面的 .seed 会随测试增减、并非代码变化，扫描时跳过。
      if (e.name === 'node_modules' || e.name.startsWith('.') || e.name === '_clc_tmp') continue;
      walk(full, out);
    } else if (e.isFile() && e.name.endsWith('.seed')) {
      out.push(full);
    }
  }
  return out;
}

function collectCorpus() {
  const files = [];
  for (const dir of ['tests', 'examples', 'bench', 'selfhost']) {
    walk(path.join(ROOT, dir), files);
  }
  return files.sort();
}

function main() {
  const argv = process.argv.slice(2);
  const write = argv.includes('--write');
  const showIdx = argv.indexOf('--show');
  const showFile = showIdx >= 0 ? argv[showIdx + 1] : null;

  const { compileToC } = require(path.join(ROOT, 'dist', 'cli.js'));
  const files = collectCorpus();

  const results = {};
  const failures = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    let code;
    try {
      const src = fs.readFileSync(f, 'utf8');
      // 传 sourcePath：带相对 import 的示例（如 examples/clc/physics2d_*.seed）
      // 需要一个解析基准，否则会被记成 "FAIL: Import error"。
      code = compileToC(src, { sourcePath: f });
    } catch (err) {
      // 编译失败也纳入基线（记录为 FAIL:消息），这样"突然能编了"也会被发现
      failures.push(rel);
      results[rel] = 'FAIL:' + String(err && err.message).slice(0, 200);
      continue;
    }
    results[rel] = crypto.createHash('sha256').update(code).digest('hex').slice(0, 16);
  }

  if (write) {
    fs.writeFileSync(BASELINE, JSON.stringify({
      note: 'CLC 代码生成快照基线。用 tools/clc-codegen-snapshot.js --write 生成。',
      generatedFor: `files=${files.length}`,
      entries: results,
    }, null, 2) + '\n');
    console.log(`Snapshot written: ${files.length} files (${failures.length} compile failures) -> ${path.relative(ROOT, BASELINE)}`);
    return 0;
  }

  if (!fs.existsSync(BASELINE)) {
    console.error('No baseline found. Run with --write first.');
    return 1;
  }
  const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8')).entries;

  if (showFile) {
    const rel = showFile.replace(/\\/g, '/');
    console.log(`baseline: ${base[rel]}`);
    console.log(`current : ${results[rel]}`);
    return 0;
  }

  const changed = [];
  const added = [];
  const removed = [];
  for (const [rel, h] of Object.entries(results)) {
    if (!(rel in base)) added.push(rel);
    else if (base[rel] !== h) changed.push(rel);
  }
  for (const rel of Object.keys(base)) {
    if (!(rel in results)) removed.push(rel);
  }

  console.log('='.repeat(64));
  console.log('CLC codegen snapshot comparison');
  console.log('='.repeat(64));
  console.log(`  corpus files : ${files.length}`);
  console.log(`  unchanged    : ${files.length - changed.length - added.length}`);
  console.log(`  changed      : ${changed.length}`);
  console.log(`  added        : ${added.length}`);
  console.log(`  removed      : ${removed.length}`);

  if (changed.length) {
    console.log('\n  changed files:');
    for (const rel of changed) console.log(`    ~ ${rel}`);
  }
  if (added.length) {
    console.log('\n  added files:');
    for (const rel of added) console.log(`    + ${rel}`);
  }
  if (removed.length) {
    console.log('\n  removed files:');
    for (const rel of removed) console.log(`    - ${rel}`);
  }
  console.log('');
  if (changed.length === 0 && added.length === 0 && removed.length === 0) {
    console.log('[OK] Codegen output identical across the whole corpus.');
    return 0;
  }
  console.log('[DIFF] Codegen output changed — review the list above.');
  return 2;
}

process.exit(main());
