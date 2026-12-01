#!/usr/bin/env node
/**
 * 函数级 CLC-JIT 原型工具（阶段 0）。
 *
 * 目标不是完整运行时 JIT，而是先把后续接入 VM 必须成立的三件事跑通：
 *   1. 从 SeedLang 源里编译出带 unboxed 签名的 CLC C；
 *   2. 用一个原生 runner 调用该函数，确认 CLC 生成的函数可以被本地代码直接调用；
 *   3. 结果与 // EXPECT: 声明比对，形成可回归门禁。
 *
 * 当前只支持白名单函数：
 *   hot(a: numeric-array, n: double, s: double, t: double) -> double
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { compileToC } = require('../dist/cli.js');
const { getCompilerFingerprint } = require('../dist/core/compile_cache.js');
const { resolveGcc, envWithCompilerOnPath } = require('./resolve-gcc');

const ROOT = path.join(__dirname, '..');
const CACHE_ROOT = path.join(os.tmpdir(), 'seed-clc-jit-cache');
const SPEC = {
  cName: 'sl_hot',
  sampleArgs: ['1,2,3,4,5', '5', '2', '0.5'],
};

function readExpect(source) {
  const m = source.match(/^\s*\/\/\s*EXPECT:\s*([-+0-9.eE]+)\s*$/m);
  return m ? Number(m[1]) : null;
}

function cString(p) {
  return p.replace(/\\/g, '/').replace(/"/g, '\\"');
}

function writeRunnerC(runnerPath, generatedC) {
  const src = [
    '#define main seed_generated_main_DISABLED',
    '#include "' + cString(generatedC) + '"',
    '#undef main',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    '',
    'static SlArray* parse_array(const char* text) {',
    '  SlArray* a = sl_arr_new(16);',
    '  const char* p = text;',
    '  while (p && *p) {',
    '    char* end = NULL;',
    '    double v = strtod(p, &end);',
    '    sl_arr_push_dbl(a, v);',
    '    if (!end || *end != \',\') break;',
    '    p = end + 1;',
    '  }',
    '  return a;',
    '}',
    '',
    'int main(int argc, char** argv) {',
    '  if (argc < 5 || argc > 6) { fprintf(stderr, "usage: runner <array> <n> <s> <t> [repeat]\\n"); return 2; }',
    '  SlArray* a = parse_array(argv[1]);',
    '  double n = strtod(argv[2], NULL);',
    '  double s = strtod(argv[3], NULL);',
    '  double t = strtod(argv[4], NULL);',
    '  int repeat = argc == 6 ? atoi(argv[5]) : 1;',
    '  if (repeat < 1) repeat = 1;',
    '  double r = 0.0;',
    '  for (int k = 0; k < repeat; k++) r += sl_hot(a, n, s, t);',
    '  printf("%.17g\\n", r);',
    '  return 0;',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(runnerPath, src, 'utf8');
}

/**
 * 编译并缓存 hot runner。缓存键包含源码与编译器指纹，编译器/运行时变化会自动失效。
 * 返回 { exe, env, generatedC }。
 */
function compileHotRunner(source, seedPath) {
  const hash = crypto.createHash('sha256');
  hash.update('seed-clc-jit-runner-v1');
  hash.update('\u0000');
  hash.update(getCompilerFingerprint());
  hash.update('\u0000');
  hash.update(source);
  const key = hash.digest('hex').slice(0, 24);
  const dir = path.join(CACHE_ROOT, key);
  const generatedC = path.join(dir, 'hot.generated.c');
  const runnerC = path.join(dir, 'hot.runner.c');
  const exe = path.join(dir, 'hot.runner.exe');
  const stamp = path.join(dir, 'built.json');

  const force = process.env.SEED_CLC_JIT_FORCE === '1';
  if (!force && fs.existsSync(exe) && fs.existsSync(stamp)) {
    try {
      const meta = JSON.parse(fs.readFileSync(stamp, 'utf8'));
      if (meta.key === key) return { exe, env: envWithCompilerOnPath(resolveGcc()) || process.env, generatedC };
    } catch {}
  }

  fs.mkdirSync(dir, { recursive: true });
  const cCode = compileToC(source, { sourcePath: seedPath || 'inline.seed' });
  if (!cCode.includes(`double ${SPEC.cName}(`)) {
    throw new Error(`generated C lacks unboxed signature for ${SPEC.cName}`);
  }
  fs.writeFileSync(generatedC, cCode, 'utf8');
  writeRunnerC(runnerC, generatedC);

  const gcc = resolveGcc();
  const env = envWithCompilerOnPath(gcc) || process.env;
  try {
    execFileSync(gcc, [
      '-O2',
      '-I', path.join(ROOT, 'tools', 'clc'),
      '-o', exe,
      runnerC,
      '-lm',
    ], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    try { fs.rmSync(exe, { force: true }); } catch {}
    throw e;
  }
  fs.writeFileSync(stamp, JSON.stringify({ key, createdAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  return { exe, env, generatedC };
}

function callHotRunner(runner, args) {
  return String(execFileSync(runner.exe, args, {
    cwd: path.dirname(runner.exe),
    env: runner.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })).trim();
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const repeatIdx = argv.indexOf('--repeat');
  const repeat = repeatIdx >= 0 ? Math.max(1, Number(argv[repeatIdx + 1]) || 1) : 1;
  const positional = argv.filter((a, i) => !a.startsWith('--') && !(repeatIdx >= 0 && i === repeatIdx + 1));
  const seedArg = positional[0];
  const funcName = positional[1] || 'hot';
  if (!seedArg) {
    console.error('usage: node tools/clc-jit-prototype.js <seed-file> [function-name] [--repeat N] [--json]');
    process.exit(2);
  }
  if (funcName !== 'hot') {
    console.error(`clc-jit-prototype: unsupported function "${funcName}" (only hot is whitelisted)`);
    process.exit(2);
  }

  const seedPath = path.resolve(ROOT, seedArg);
  if (!fs.existsSync(seedPath)) {
    console.error(`clc-jit-prototype: seed not found: ${seedArg}`);
    process.exit(2);
  }
  const source = fs.readFileSync(seedPath, 'utf8');
  const expected = readExpect(source);

  try {
    const runner = compileHotRunner(source, seedPath);
    const runArgs = repeat === 1 ? SPEC.sampleArgs : [...SPEC.sampleArgs, String(repeat)];
    const t0 = Date.now();
    const out = callHotRunner(runner, runArgs);
    const nativeMs = Date.now() - t0;
    const actual = Number(out);
    if (!Number.isFinite(actual)) {
      throw new Error(`native runner returned non-number: ${JSON.stringify(out)}`);
    }
    const want = expected === null ? null : expected * repeat;
    if (json) {
      console.log(JSON.stringify({ actual, expected: want, nativeMs, repeat }));
    } else {
      console.log(`[clc-jit] native output: ${out}`);
      if (want !== null) console.log(`[clc-jit] expected:      ${want}`);
      console.log(`[clc-jit] native time:   ${nativeMs}ms (repeat=${repeat})`);
    }
    if (want !== null && actual !== want) {
      throw new Error('native output differs from // EXPECT');
    }
    if (!json) console.log('[clc-jit] PASS');
  } catch (e) {
    console.error('[clc-jit] FAIL: ' + (e && e.message ? e.message : String(e)));
    process.exit(1);
  }
}

module.exports = { compileHotRunner, callHotRunner, readExpect };

if (require.main === module) main();
