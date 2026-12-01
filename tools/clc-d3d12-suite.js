#!/usr/bin/env node
/**
 * M6/M7 全量 D3D12 门禁：按步骤顺序跑 clear -> anim 共 9 个 acceptance 脚本。
 * 任一步失败都会在汇总里标记，并以非 0 退出；--keep 透传给各步（保留临时目录）。
 *
 * 默认由 TypeScript CLC 编译 seed；`--selfhost` 改用签入的 selfhost 编译器
 * （`selfhost/clc/clc_cli.exe`），用于 M7「selfhost 同步」的行为验收。
 *
 * 用法：
 *   node tools/clc-d3d12-suite.js
 *   node tools/clc-d3d12-suite.js --selfhost
 *   node tools/clc-d3d12-suite.js --keep
 */
'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const STEPS = ['clear', 'triangle', 'cube', 'mvp', 'solid', 'texture', 'cbv', 'light', 'anim'];
const SELFHOST = process.argv.includes('--selfhost');
if (SELFHOST) process.env.CLC_SELFHOST = '1';
const passthrough = process.argv.slice(2).filter((a) => a === '--keep');

console.log(`compiler: ${SELFHOST ? 'selfhost (selfhost/clc/clc_cli.exe)' : 'ts clc (dist/cli.js)'}`);

let failed = 0;
const t0 = Date.now();

for (const step of STEPS) {
  const script = path.join(ROOT, 'tools', `clc-d3d12-${step}-acceptance.js`);
  const t = Date.now();
  try {
    execFileSync(process.execPath, [script, ...passthrough], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600000,
    });
    console.log(`[PASS] ${step} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  } catch (e) {
    failed++;
    console.log(`[FAIL] ${step} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    const out = `${e.stdout || ''}${e.stderr || ''}`.trim();
    if (out) console.log(out.split(/\r?\n/).slice(-20).join('\n'));
  }
}

const total = ((Date.now() - t0) / 1000).toFixed(1);
if (failed === 0) {
  console.log(`\nPASS d3d12-suite: ${STEPS.length}/${STEPS.length} 通过 (${total}s)`);
  process.exit(0);
} else {
  console.log(`\nFAIL d3d12-suite: ${STEPS.length - failed}/${STEPS.length} 通过 (${total}s)`);
  process.exit(1);
}
