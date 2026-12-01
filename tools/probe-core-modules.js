#!/usr/bin/env node
/**
 * Phase 4 任务 C（core 层）选块前的可达性探针。
 *
 * 为什么需要它：compiler 的 `probe:compiler-methods` 是方法级的；core 层不是方法，
 * 而是「runFull 巨型 switch + 一堆纯逻辑模块」。所以这一层的探针按**模块导出函数**统计。
 *
 * 做法：在 VM 加载**之前**把每个目标模块的导出函数换成计数包装器。
 * `run_full.js` 顶部是 `const { safeAddValues } = require('./value_ops')`，
 * 只要包装先于它执行，解构拿到的就是包装器。之后跑语料，统计 calls / throws。
 *
 * 判据（与 compiler 探针一致）：`calls > 0` 才值得搬；`calls === 0` 只算能力验证。
 *
 * 用法：
 *   node tools/probe-core-modules.js
 *   node tools/probe-core-modules.js --include='basic/*'   # 只跑某类语料
 *   node tools/probe-core-modules.js --json                # 机器可读
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const VM_DIR = path.join(ROOT, 'src', 'runtime', 'vm');

// 目标模块：core 层里**不含宿主状态**的纯逻辑模块。
// 巨型 switch（run_full / run_fast / run_from_ip / execute_op_inline）与
// jit_* 不在列——它们整块是 VM 实例状态机，不按函数粒度切。
const TARGETS = [
  'value_ops',
  'runtime_safety',
  'object_key_safety',
  'return_ops',
  'execution_budget',
  'frame_limits',
  'amp',
  'shared',
  'fast_builtin_ops',
  'instance_ops',
  'closure_ops',
  'pattern_match_ops',
  'promise_ops',
  'frame_ops',
];

const stats = new Map(); // "module.fn" -> { calls, throws }

function wrapModule(modName) {
  let mod;
  try {
    mod = require(path.join(VM_DIR, modName + '.js'));
  } catch (e) {
    return null;
  }
  if (!mod || typeof mod !== 'object') return null;
  for (const key of Object.keys(mod)) {
    const orig = mod[key];
    if (typeof orig !== 'function') continue;
    const id = `${modName}.${key}`;
    const rec = { calls: 0, throws: 0 };
    stats.set(id, rec);
    const wrapped = function (...args) {
      rec.calls++;
      try {
        return orig.apply(this, args);
      } catch (e) {
        rec.throws++;
        throw e;
      }
    };
    // 保留 name/length，避免有的地方靠 fn.name 判分支
    try {
      Object.defineProperty(wrapped, 'name', { value: orig.name });
      Object.defineProperty(wrapped, 'length', { value: orig.length });
    } catch {}
    mod[key] = wrapped;
  }
  return mod;
}

function main() {
  const argv = process.argv.slice(2);
  const jsonOut = argv.includes('--json');
  const incArg = argv.find((a) => a.startsWith('--include='));
  const includePat = incArg ? incArg.slice('--include='.length) : null;

  for (const t of TARGETS) wrapModule(t);

  // 必须在包装之后才加载 VM
  const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));

  // 语料：tests/ 下全部 .seed
  const files = [];
  (function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.seed')) files.push(p);
    }
  })(path.join(ROOT, 'tests'));
  files.sort();

  const selected = includePat
    ? files.filter((f) => path.relative(path.join(ROOT, 'tests'), f).replace(/\\/g, '/').includes(includePat))
    : files;

  let ran = 0;
  let failed = 0;
  for (const f of selected) {
    try {
      new SeedLangVM({ maxInstructions: 3000000 }).run(fs.readFileSync(f, 'utf8'));
      ran++;
    } catch {
      failed++;
    }
  }

  const rows = [...stats.entries()]
    .map(([id, r]) => ({ id, calls: r.calls, throws: r.throws }))
    .sort((a, b) => b.calls - a.calls);

  if (jsonOut) {
    process.stdout.write(JSON.stringify({ corpus: selected.length, ran, failed, rows }, null, 2));
    return;
  }

  console.log(`\n  语料 ${selected.length} 个（成功 ${ran}，抛错 ${failed}）\n`);
  console.log('  ' + 'calls'.padStart(10) + '  ' + 'throws'.padStart(7) + '  function');
  console.log('  ' + '-'.repeat(56));
  let reachable = 0;
  for (const r of rows) {
    const mark = r.calls > 0 ? ' ' : '·';
    if (r.calls > 0) reachable++;
    console.log(`  ${String(r.calls).padStart(9)}${mark} ${String(r.throws).padStart(7)}  ${r.id}`);
  }
  console.log(`\n  可达 ${reachable}/${rows.length}；0 命中 ${rows.length - reachable} 个（只算能力验证，别搬）`);
}

main();
