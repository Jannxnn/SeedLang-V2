#!/usr/bin/env node
/**
 * Phase 4 收口判据：自举开关的**运行时代价**。
 *
 * 目的：回答「能不能把 SEED_VM_*_SEED 默认打开」——即自举成果能不能真的进生产路径。
 * 现在全部默认关闭，等于自举代码从未被执行。
 *
 * 方法：交替 A/B（避免系统噪声单向偏移），每组跑 ROUNDS 轮取**中位数**。
 * 三种开关族分别量，不只量「全开」——否则无法归因是哪一族贵。
 *
 *   node tools/bench-seed-switches.js
 *   node tools/bench-seed-switches.js --rounds=7 --workload=core
 */
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');

const argv = process.argv.slice(2);
const roundsArg = argv.find((a) => a.startsWith('--rounds='));
const ROUNDS = roundsArg ? Number(roundsArg.split('=')[1]) : 5;
const workloadArg = argv.find((a) => a.startsWith('--workload='));
const WORKLOAD = workloadArg ? workloadArg.split('=')[1] : 'core';

// 计算密集 + 覆盖相等/算术/字符串的语料。scenarios 太大（1.9M），不适合反复跑。
const WORKLOADS = {
  core: [
    'tests/seed/core/core_compare_chain.seed',
    'tests/seed/core/core_math_mix.seed',
    'tests/seed/core/core_assign_chain.seed',
    'tests/seed/core/core_concat.seed',
    'tests/seed/core/core_object_update.seed',
    'tests/seed/core/core_array_reverse_len.seed',
    'tests/seed/extreme/ext_deep_loop.seed',
    'tests/seed/extreme/ext_nested_loop.seed',
    'tests/seed/extreme/ext_recursive_depth.seed',
    'tests/seed/extreme/ext_array_growth.seed',
  ],
};

const MODES = [
  ['off', {}],
  ['compiler', { SEED_VM_COMPILER_SEED: 'all' }],
  ['builtins', { SEED_VM_SEED_BUILTINS: 'all' }],
  ['core', { SEED_VM_CORE_SEED: 'value-equals' }],
  ['all', { SEED_VM_COMPILER_SEED: 'all', SEED_VM_SEED_BUILTINS: 'all', SEED_VM_CORE_SEED: 'value-equals' }],
];

const RUNNER = `
const fs=require('fs'),path=require('path');
const ROOT=${JSON.stringify(ROOT)};
const {SeedLangVM}=require(path.join(ROOT,'src/runtime/vm.js'));
const files=${JSON.stringify(WORKLOADS[WORKLOAD] || WORKLOADS.core)};
let outChars=0;
const c0=process.cpuUsage(); const t0=process.hrtime.bigint();
for(let r=0;r<40;r++){
  for(const f of files){
    const r2=new SeedLangVM({maxInstructions:50000000}).run(fs.readFileSync(path.join(ROOT,f),'utf8'));
    if(!r2.success) { process.stdout.write('FAIL '+f+' '+r2.error); process.exit(1); }
    outChars += (r2.output||[]).join('').length;
  }
}
const cpu=process.cpuUsage(c0); const ms=Number(process.hrtime.bigint()-t0)/1e6; const cpuMs=(cpu.user+cpu.system)/1000;
process.stdout.write(JSON.stringify({ms, cpuMs, outChars}));
`;

function runOnce(extraEnv) {
  const env = { ...process.env };
  delete env.SEED_VM_COMPILER_SEED;
  delete env.SEED_VM_SEED_BUILTINS;
  delete env.SEED_VM_CORE_SEED;
  delete env.SEED_VM_COMPILER_SEED_VERBOSE;
  delete env.SEED_VM_CORE_SEED_VERBOSE;
  delete env.SEED_VM_SEED_BUILTINS_VERBOSE;
  Object.assign(env, extraEnv);
  const r = cp.spawnSync(process.execPath, ['-e', RUNNER], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 300000,
  });
  if (r.status !== 0) throw new Error(`runner exited ${r.status}: ${r.stderr || r.stdout}`);
  const j = JSON.parse(r.stdout);
  return { ms: j.ms, cpuMs: j.cpuMs };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function main() {
  // 用 **CPU 时间**（user+system）做判据，不用墙钟：这台机器上墙钟抖动可达 ±80%，
  // 同一模式下能从 433ms 跳到 936ms，中位数会被偶发尖峰带偏。CPU 时间反映真实消耗。
  const samples = new Map(MODES.map(([name]) => [name, []]));
  const walls = new Map(MODES.map(([name]) => [name, []]));
  for (const [, env] of MODES) runOnce(env); // 预热，排除 JIT / 文件缓存冷启动

  for (let r = 0; r < ROUNDS; r++) {
    for (const [name, env] of MODES) {
      const s = runOnce(env);
      samples.get(name).push(s.cpuMs);
      walls.get(name).push(s.ms);
    }
  }

  const base = median(samples.get('off'));
  console.log(`\n  工作负载 ${WORKLOAD}（40 轮 × ${(WORKLOADS[WORKLOAD] || []).length} 文件），${ROUNDS} 组交替 A/B，取中位数`);
  console.log(`  判据用 CPU 时间（user+sys），墙钟抖动可达 ±80% 不可用\n`);
  console.log('  ' + 'mode'.padEnd(12) + 'cpu(ms)'.padStart(10) + 'vs off'.padStart(10) + '  wall(ms)'.padStart(11) + '   cpu samples');
  console.log('  ' + '-'.repeat(78));
  for (const [name] of MODES) {
    const xs = samples.get(name);
    const med = median(xs);
    const wall = median(walls.get(name));
    const delta = base > 0 ? ((med - base) / base) * 100 : 0;
    const tag = name === 'off' ? '' : `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%`;
    console.log(`  ${name.padEnd(12)}${med.toFixed(1).padStart(10)}${tag.padStart(10)}${wall.toFixed(0).padStart(11)}   ${xs.map((x) => x.toFixed(0)).join(', ')}`);
  }
  console.log('');
}

main();
