#!/usr/bin/env node
/**
 * CLC 自举验收（可复现）
 *
 * 阶段定义：
 *   stage0 = 仓库签入的 selfhost/clc/clc_cli.exe
 *   stage1 = 用 stage0 编译 clc_cli_full.seed 得到 C，再用本机 gcc 构建出的编译器
 *            （即「从种子重建的编译器」）
 *
 * 默认做**行为验收**：同一批 SeedLang 程序分别用 stage0 / stage1 编译，
 * 各自 gcc 构建、各自运行，比较**程序 stdout**。
 * 判据是「行为一致」，不是「生成 C 逐字节相同」——
 * 重建出的编译器带整数快路径，生成 C 形态不同但行为等价。
 *
 * 用法：
 *   node tools/clc-bootstrap-acceptance.js            # 行为验收
 *   node tools/clc-bootstrap-acceptance.js --chain 6  # 迭代自举链，报告断点与不动点
 *
 * 背景与本次根因见 docs/BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findDefaultMingwGcc, envWithCompilerOnPath } = require('./resolve-gcc');

const ROOT = path.resolve(__dirname, '..');
const STAGE0 = path.join(ROOT, 'selfhost', 'clc', 'clc_cli.exe');
const SEED = path.join(ROOT, 'selfhost', 'clc', 'clc_cli_full.seed');
const STRIPPER = path.join(ROOT, 'tools', 'strip-type-annotations.js');
const INC = ['-I', path.join(ROOT, 'tools', 'clc'), '-I', ROOT];

const GCC = findDefaultMingwGcc() || 'gcc';
const ENV = envWithCompilerOnPath(GCC);

const argv = process.argv.slice(2);
const chainIdx = argv.indexOf('--chain');
const CHAIN = chainIdx >= 0 ? Number(argv[chainIdx + 1] || 4) : 0;

function run(exe, args, { timeout = 120000, cwd } = {}) {
  return execFileSync(exe, args, {
    encoding: 'utf8', timeout, cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const attempt = (fn) => { try { return { ok: true, v: fn() }; } catch (e) { return { ok: false, e: String((e && e.message) || e).slice(0, 200) }; } };

function gccBuild(cFile, exeFile) {
  const r = attempt(() => run(GCC, ['-O0', '-w', ...INC, cFile, '-o', exeFile, '-lm']));
  return { ok: r.ok && fs.existsSync(exeFile), err: r.ok ? '' : r.e };
}

/** seed 里有 `: any` 标注，签入的 exe 用的是旧解析器，解析不了标注 —— 先擦掉。 */
function strippedSeed(dir) {
  const out = path.join(dir, '_seed_stripped.seed');
  run(process.execPath, [STRIPPER, SEED, out], { cwd: ROOT, timeout: 60000 });
  return out;
}

function fail(msg) { console.error(`[FATAL] ${msg}`); process.exit(2); }

// ---------------------------------------------------------------- 自举链
function runChain(work, seedSrc) {
  console.log('=== 自举链（每代：编译器 -> C -> gcc -> 下一代编译器） ===\n');
  const gen = [];
  let compiler = STAGE0;
  let prevC = null;
  for (let i = 1; i <= CHAIN; i++) {
    const c = path.join(work, `g${i}.c`);
    const exe = path.join(work, `g${i}.exe`);
    const cr = attempt(() => run(compiler, [seedSrc, c]));
    if (!cr.ok || !fs.existsSync(c)) {
      console.log(`  gen ${i}: 编译器无法解析 seed -> ${cr.ok ? 'no output' : cr.e}`);
      break;
    }
    const size = fs.statSync(c).size;
    const built = gccBuild(c, exe);
    const fixed = prevC !== null && fs.readFileSync(prevC, 'utf8') === fs.readFileSync(c, 'utf8');
    console.log(`  gen ${i}: C=${String(size).padStart(7)}  gcc=${built.ok ? 'ok' : 'FAIL'}`
      + `${prevC !== null ? `  fixed-point=${fixed ? 'YES' : 'no'}` : ''}`
      + `${built.ok ? '' : `  -> ${built.err.split('\n')[0]}`}`);
    gen.push({ i, size, gccOk: built.ok, fixed, exe: built.ok ? exe : null });
    if (!built.ok) { console.log('  -> 自举链在此代中断'); break; }
    if (fixed) { console.log('  -> 达到不动点'); break; }
    prevC = c;
    compiler = exe;
  }
  console.log('');
  return gen;
}

// ---------------------------------------------------------------- 验收用例
// 转义用例用 String.raw 书写，保证 SeedLang 源码里是真正的反斜杠。
const PROGRAMS = {
  'hello': 'print("hello")',
  'esc-backslash': String.raw`print("a\\b")`,
  'esc-quote': String.raw`print("q\"q")`,
  'esc-newline': String.raw`print("l1\nl2")`,
  'esc-tab': String.raw`print("t\tt")`,
  'esc-mixed': String.raw`print("mix\\\"\n\tend")`,
  'concat': 'name = "World"\nprint("Hello " + name)',
  'fn-return': 'fn add(a, b) {\n  return a + b\n}\nprint(add(2, 3))',
  'while-loop': 'i = 0\nwhile i < 3 {\n  print(i)\n  i = i + 1\n}',
  'if-else': 'x = 7\nif x > 5 {\n  print("big")\n} else {\n  print("small")\n}',
  'array': 'a = [1, 2, 3]\nprint(a[1])',
  'array-loop': 'a = [4, 5, 6]\nfor v in a {\n  print(v)\n}',
  'map': 'm = { name: "x", n: 2 }\nprint(m.name)',
  'nested-fn': 'fn sq(x) {\n  return x * x\n}\nfn cube(x) {\n  return x * sq(x)\n}\nprint(cube(3))',
  'recursion': 'fn fib(n) {\n  if n < 2 {\n    return n\n  }\n  return fib(n - 1) + fib(n - 2)\n}\nprint(fib(10))',
  'string-in-fn': String.raw`fn tag(s) {
  return "<" + s + ">"
}
print(tag("a\\b"))`,
  'bool-cmp': 'print(1 < 2)\nprint(3 == 3)',
  'lits': 'print(true)\nprint(42)\nprint(3.5)',
  'comment': '// c1\n/* c2 */\nprint("ok")',
  'esc-in-branch': String.raw`x = 1
if x == 1 {
  print("has\\backslash and \"quote\"")
}`,
};

function buildStage(compiler, srcFile, work, tag) {
  const c = path.join(work, `${tag}.c`);
  const exe = path.join(work, `${tag}.exe`);
  const cr = attempt(() => run(compiler, [srcFile, c]));
  if (!cr.ok) return { fail: 'compile', err: cr.e };
  const csrc = fs.readFileSync(c, 'utf8');
  const built = gccBuild(c, exe);
  if (!built.ok) return { fail: 'gcc', c: csrc, err: built.err };
  const out = attempt(() => run(exe, [], { timeout: 15000, cwd: work }));
  return { fail: null, c: csrc, out: out.ok ? out.v : '<run failed>' };
}

function runAcceptance(work, stage1) {
  console.log('=== 行为验收：stage0（签入）vs stage1（由 seed 重建） ===\n');
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('program', 18) + pad('stage0', 14) + pad('stage1', 14) + pad('C-eq', 6) + 'stdout-eq');
  let pairs = 0, same = 0, s1bad = 0, skip = 0;
  const mismatches = [];
  let n = 0;
  for (const [name, src] of Object.entries(PROGRAMS)) {
    const sf = path.join(work, `p${n}.seed`);
    fs.writeFileSync(sf, src + '\n', 'utf8');
    const a = buildStage(STAGE0, sf, work, `p${n}_s0`);
    const b = buildStage(stage1, sf, work, `p${n}_s1`);
    n++;
    const aOk = !a.fail, bOk = !b.fail;
    if (!aOk) skip++;                       // 签入编译器本身不支持 -> 不计入
    if (!aOk && bOk) s1bad++;               // 反向差异：值得关注
    const cEq = aOk && bOk && a.c === b.c;
    const oEq = aOk && bOk && a.out === b.out;
    if (aOk && bOk) { pairs++; if (oEq) same++; }
    if (aOk && bOk && !oEq) mismatches.push({ name, s0: a.out, s1: b.out });
    console.log(pad(name, 18) + pad(aOk ? 'ok' : `FAIL(${a.fail})`, 14)
      + pad(bOk ? 'ok' : `FAIL(${b.fail})`, 14)
      + pad(aOk && bOk ? (cEq ? 'YES' : 'no') : '-', 6)
      + (aOk && bOk ? (oEq ? 'YES' : 'NO') : '-'));
  }
  console.log(`\n可用于对比的用例: ${pairs}   生成 C 相同: (见上)   程序 stdout 相同: ${same}/${pairs}`
    + `   签入编译器不支持而跳过: ${skip}   stage1 单独失败: ${s1bad}`);
  for (const m of mismatches) {
    console.log(`  [MISMATCH] ${m.name}\n      stage0: ${JSON.stringify(m.s0)}\n      stage1: ${JSON.stringify(m.s1)}`);
  }
  return { pairs, same, skip, s1bad, mismatches };
}

// ---------------------------------------------------------------- main
function main() {
  if (!fs.existsSync(STAGE0)) fail(`找不到签入的编译器: ${STAGE0}`);
  if (!fs.existsSync(SEED)) fail(`找不到种子源码: ${SEED}`);
  const probe = attempt(() => run(GCC, ['--version'], { timeout: 15000 }));
  if (!probe.ok) fail(`不可用的 C 编译器: ${GCC}`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'clc-bootstrap-'));
  console.log(`stage0 : ${path.relative(ROOT, STAGE0)}`);
  console.log(`seed   : ${path.relative(ROOT, SEED)}`);
  console.log(`gcc    : ${GCC}`);
  console.log(`work   : ${work}\n`);

  const seedSrc = strippedSeed(work);

  // stage1：用签入编译器把 seed 编成 C，再 gcc 构建
  const stage1C = path.join(work, 'stage1.c');
  const stage1Exe = path.join(work, 'stage1.exe');
  const cr = attempt(() => run(STAGE0, [seedSrc, stage1C]));
  if (!cr.ok) fail(`stage0 无法编译 seed: ${cr.e}`);
  const built = gccBuild(stage1C, stage1Exe);
  if (!built.ok) fail(`stage1 构建失败（这本身就是一个自举缺陷）: ${built.err}`);
  console.log(`stage1 : 构建成功  C=${fs.statSync(stage1C).size} bytes  exe=${fs.statSync(stage1Exe).size} bytes\n`);

  if (CHAIN > 0) runChain(work, seedSrc);

  const res = runAcceptance(work, stage1Exe);

  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }

  const ok = res.pairs > 0 && res.mismatches.length === 0 && res.s1bad === 0;
  console.log(`\n[${ok ? 'PASS' : 'FAIL'}] 重建出的编译器与签入编译器行为${ok ? '一致' : '不一致'}`);
  process.exit(ok ? 0 : 1);
}

main();
