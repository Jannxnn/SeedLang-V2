#!/usr/bin/env node
/**
 * CLC **路径 B** 验收（可复现）：用 `clc.seed` 重建编译器。
 *
 * 三条自举路径（见 docs/BOOTSTRAP_STATUS.md）：
 *   A = 签入的 `selfhost/clc/clc_cli.exe`
 *   B = **本工具**：`clc.seed` 重新生成编译器
 *   C = TypeScript CLC 编 `clc_cli_full.seed`（见 tools/clc-ts-acceptance.js）
 *
 * 路径 B 的实际形态（此前文档里"用 clc.seed 生成 C → 编译 → 得到编译器"的准确展开）：
 *
 *   clc.seed ──(签入编译器 clc_cli.exe)──> seedRunner.c ──gcc──> seedRunner.exe
 *   seedRunner.exe ──(它内部固定读 clc_cli_full.seed)──> 完整编译器的 C
 *   完整编译器的 C ──gcc──> stageB.exe        ← "从 clc.seed 重建出来的编译器"
 *
 * `clc.seed` **不是** CLI 编译器：它把输入/输出路径写死（`readFile("selfhost/clc/clc_cli_full.seed")`
 * / `writeFile("selfhost/clc/clc_cli_full.c")`），所以必须在一个放好
 * `selfhost/clc/clc_cli_full.seed` 的**临时 cwd** 里运行它，免得污染仓库。
 *
 * 判据与另外两个工具一致：**行为一致**（同一批 SeedLang 程序分别由 stage0 / stageB
 * 编译、各自 gcc 构建、各自运行，比较程序 stdout）。
 *
 * 用法：
 *   node tools/clc-seed-bootstrap.js            # 行为验收
 *   node tools/clc-seed-bootstrap.js --chain 4  # 继续迭代 stageB 编种子，报告不动点
 *   node tools/clc-seed-bootstrap.js --keep     # 保留工作目录
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findDefaultMingwGcc, envWithCompilerOnPath } = require('./resolve-gcc');

const ROOT = path.resolve(__dirname, '..');
const STAGE0 = path.join(ROOT, 'selfhost', 'clc', 'clc_cli.exe');
const SEED_B = path.join(ROOT, 'selfhost', 'clc', 'clc.seed');
const SEED_FULL = path.join(ROOT, 'selfhost', 'clc', 'clc_cli_full.seed');

const GCC = findDefaultMingwGcc() || 'gcc';
const ENV = envWithCompilerOnPath(GCC);
const INC = ['-I', path.join(ROOT, 'tools', 'clc'), '-I', ROOT];
const RELAX = ['-Wno-int-conversion', '-Wno-incompatible-pointer-types',
  '-Wno-int-to-pointer-cast', '-Wno-pointer-to-int-cast'];

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const chainIdx = argv.indexOf('--chain');
const CHAIN = chainIdx >= 0 ? Number(argv[chainIdx + 1] || 3) : 0;

function run(exe, args, opts = {}) {
  return execFileSync(exe, args, {
    encoding: 'utf8', timeout: opts.timeout || 300000, cwd: opts.cwd || ROOT,
    env: ENV, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024 * 1024,
  });
}
const attempt = (fn) => {
  try { return { ok: true, v: fn() }; }
  catch (e) { return { ok: false, e: String((e && e.message) || e).slice(0, 200) }; }
};
function gccBuild(cFile, exeFile) {
  const r = attempt(() => run(GCC, ['-O0', '-w', ...RELAX, ...INC, cFile, '-o', exeFile, '-lm']));
  return { ok: r.ok && fs.existsSync(exeFile), err: r.ok ? '' : r.e };
}

const PROGRAMS = {
  'hello': 'print("hello")',
  'esc-backslash': String.raw`print("a\\b")`,
  'int-arith': 'n = 2 + 3\nprint(n)',
  'concat': 'name = "World"\nprint("Hello " + name)',
  'if-else': 'x = 7\nif x > 5 {\n  print("big")\n} else {\n  print("small")\n}',
  'while-loop': 'i = 0\nwhile i < 3 {\n  print(i)\n  i = i + 1\n}',
  'fn-return': 'fn add(a, b) {\n  return a + b\n}\nprint(add(2, 3))',
  'nested-fn': 'fn sq(x) {\n  return x * x\n}\nfn cube(x) {\n  return x * sq(x)\n}\nprint(cube(3))',
  'recursion': 'fn fib(n) {\n  if n < 2 {\n    return n\n  }\n  return fib(n - 1) + fib(n - 2)\n}\nprint(fib(10))',
  'array-loop': 'a = [4, 5, 6]\nfor v in a {\n  print(v)\n}',
  'array-loop-str': 'a = ["x", "y"]\nfor v in a {\n  print(v)\n}',
  'map': 'm = { name: "x", n: 2 }\nprint(m.name)',
  'range': 'for i in range(0 3) {\n  print(i)\n}',
};

function buildAndRun(compiler, srcFile, work, tag) {
  const c = path.join(work, `${tag}.c`);
  const exe = path.join(work, `${tag}.exe`);
  const cr = attempt(() => run(compiler, [srcFile, c]));
  if (!cr.ok || !fs.existsSync(c)) return { fail: 'compile', err: cr.ok ? 'no .c' : cr.e };
  const built = gccBuild(c, exe);
  if (!built.ok) return { fail: 'gcc', err: built.err.split('\n').slice(0, 3).join(' / ') };
  const out = attempt(() => run(exe, [], { timeout: 20000, cwd: work }));
  return { fail: null, out: out.ok ? out.v : `<run failed: ${out.e}>` };
}

function fail(msg) { console.error(`[FATAL] ${msg}`); process.exit(2); }

function main() {
  for (const f of [STAGE0, SEED_B, SEED_FULL]) if (!fs.existsSync(f)) fail(`缺少 ${f}`);
  if (!attempt(() => run(GCC, ['--version'], { timeout: 15000 })).ok) fail(`不可用的 C 编译器: ${GCC}`);

  const work = KEEP ? fs.mkdtempSync(path.join(os.tmpdir(), 'clc-seed-')) : path.join(os.tmpdir(), 'clc-seed-boot');
  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 首次运行 */ } }
  fs.mkdirSync(work, { recursive: true });

  console.log('=== 路径 B：用 clc.seed 重建编译器 ===\n');
  console.log(`clc.seed : ${path.relative(ROOT, SEED_B)} (${fs.statSync(SEED_B).size} bytes)`);
  console.log(`stage0   : ${path.relative(ROOT, STAGE0)}`);
  console.log(`gcc      : ${GCC}`);
  console.log(`work     : ${work}\n`);

  // ---- 1) stage0 把 clc.seed 编成 C，构建出 seedRunner
  const runnerC = path.join(work, 'seedrunner.c');
  const runnerExe = path.join(work, 'seedrunner.exe');
  const cr = attempt(() => run(STAGE0, [SEED_B, runnerC]));
  if (!cr.ok) fail(`stage0 无法编译 clc.seed: ${cr.e}`);
  const rb = gccBuild(runnerC, runnerExe);
  if (!rb.ok) fail(`seedRunner 构建失败: ${rb.err}`);
  console.log(`seedRunner : ${fs.statSync(runnerC).size} bytes C -> ${fs.statSync(runnerExe).size} bytes exe`);

  // ---- 2) 在临时 cwd 里跑 seedRunner（它固定读 selfhost/clc/clc_cli_full.seed）
  const sd = path.join(work, 'sd');
  fs.mkdirSync(path.join(sd, 'selfhost', 'clc'), { recursive: true });
  fs.copyFileSync(SEED_FULL, path.join(sd, 'selfhost', 'clc', 'clc_cli_full.seed'));
  const rt = attempt(() => run(runnerExe, [], { cwd: sd, timeout: 600000 }));
  if (!rt.ok) fail(`seedRunner 运行失败: ${rt.e}`);
  const fullC = path.join(sd, 'selfhost', 'clc', 'clc_cli_full.c');
  if (!fs.existsSync(fullC)) fail('seedRunner 没有产出完整编译器的 C');
  const stageB = path.join(work, 'stageB.exe');
  const sb = gccBuild(fullC, stageB);
  if (!sb.ok) fail(`重建出的编译器构建失败（这本身就是一个自举缺陷）: ${sb.err}`);
  console.log(`stageB     : ${fs.statSync(fullC).size} bytes C -> ${fs.statSync(stageB).size} bytes exe\n`);

  // ---- 3) 行为验收：stage0 vs stageB
  console.log('=== 行为验收：stage0（签入）vs stageB（由 clc.seed 重建） ===\n');
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('program', 18) + pad('stage0', 12) + pad('stageB', 12) + 'stdout-eq');
  let pairs = 0, same = 0, s0Bad = 0, bBad = 0;
  const diffs = [];
  let n = 0;
  for (const [name, src] of Object.entries(PROGRAMS)) {
    const tag = `p${n++}`;
    const sf = path.join(work, `${tag}.seed`);
    fs.writeFileSync(sf, src + '\n', 'utf8');
    const a = buildAndRun(STAGE0, sf, work, `${tag}_s0`);
    const b = buildAndRun(stageB, sf, work, `${tag}_b`);
    const aOk = !a.fail, bOk = !b.fail;
    if (!aOk) s0Bad++;
    if (!bOk) bBad++;
    let verdict = '-';
    if (aOk && bOk) {
      pairs++;
      if (a.out === b.out) { same++; verdict = 'YES'; }
      else { verdict = 'NO'; diffs.push({ name, a: a.out, b: b.out }); }
    } else if (!bOk) {
      diffs.push({ name, a: aOk ? a.out : `FAIL(${a.fail})`, b: `FAIL(${b.fail}): ${b.err}` });
    }
    console.log(pad(name, 18) + pad(aOk ? 'ok' : `FAIL(${a.fail})`, 12) + pad(bOk ? 'ok' : `FAIL(${b.fail})`, 12) + verdict);
  }
  console.log(`\n可用于对比的用例: ${pairs}   程序 stdout 相同: ${same}/${pairs}`
    + `   签入编译器不支持: ${s0Bad}   stageB 单独失败: ${bBad}`);
  for (const d of diffs) {
    console.log(`  [DIFF] ${d.name}\n      stage0 : ${JSON.stringify(String(d.a).slice(0, 160))}`
      + `\n      stageB : ${JSON.stringify(String(d.b).slice(0, 260))}`);
  }

  // ---- 4) 可选：继续迭代，看是否收敛到不动点
  let chainOk = true;
  let fixedPointExe = null;
  if (CHAIN > 0) {
    console.log('\n=== 自举链（stageB 再编 clc_cli_full.seed） ===\n');
    let prevC = fullC;
    let compiler = stageB;
    for (let gen = 2; gen <= CHAIN + 1; gen++) {
      const c = path.join(work, `g${gen}.c`);
      const exe = path.join(work, `g${gen}.exe`);
      const r = attempt(() => run(compiler, [SEED_FULL, c]));
      if (!r.ok || !fs.existsSync(c)) { console.log(`  gen ${gen}: 编译种子失败 -> ${r.ok ? 'no .c' : r.e}`); chainOk = false; break; }
      const built = gccBuild(c, exe);
      const fixed = fs.readFileSync(prevC, 'utf8') === fs.readFileSync(c, 'utf8');
      console.log(`  gen ${gen}: C=${fs.statSync(c).size}  gcc=${built.ok ? 'ok' : 'FAIL'}` +
        `  fixed-point=${fixed ? 'YES' : 'no'}` + (built.ok ? '' : `\n      -> ${built.err.split('\n')[0]}`));
      if (!built.ok) { chainOk = false; break; }
      if (fixed) { console.log('  -> 达到不动点（本代生成的 C 与上一代**逐字节相同**）'); fixedPointExe = exe; break; }
      prevC = c;
      compiler = exe;
    }

    /**
     * **不动点还要过行为验收**：C 逐字节相同只说明"自己印自己"，
     * 还要确认这个不动点编译器**编出来的程序**与签入编译器一致。
     */
    if (fixedPointExe) {
      console.log('\n--- 不动点编译器的行为验收（对签入编译器）---');
      const fpPad = (s, n) => String(s).padEnd(n);
      let fpPairs = 0, fpSame = 0;
      const fpDiffs = [];
      let k = 0;
      for (const [name, src] of Object.entries(PROGRAMS)) {
        const tag = `fp${k++}`;
        const sf = path.join(work, `${tag}.seed`);
        fs.writeFileSync(sf, src + '\n', 'utf8');
        const a = buildAndRun(STAGE0, sf, work, `${tag}_s0`);
        const b = buildAndRun(fixedPointExe, sf, work, `${tag}_fp`);
        if (!a.fail && !b.fail) { fpPairs++; if (a.out === b.out) fpSame++; else fpDiffs.push(name); }
        else if (!b.fail === false) fpDiffs.push(`${name}(stage0=${a.fail || 'ok'},fp=${b.fail || 'ok'})`);
      }
      console.log(`  可对比 ${fpPairs} 例，stdout 相同 ${fpSame}/${fpPairs}`
        + (fpDiffs.length ? `  差异: ${fpDiffs.join(', ')}` : ''));
      if (fpPairs === 0 || fpDiffs.length) chainOk = false;
    }
  }

  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } }

  /**
   * **两个判据分开报告**：
   *   1) 行为一致 —— 本工具的**核心判据**（"由 clc.seed 重建的编译器是否可用"）；
   *   2) 自举链不动点 —— 只有 `--chain` 时才检查，属于**更强的**目标，未达成不代表 (1) 不成立。
   * 混在一起报会让"行为一致但链未收敛"看起来像整体失败。
   */
  const behaviourOk = pairs > 0 && diffs.length === 0;
  console.log(`\n[${behaviourOk ? 'PASS' : 'FAIL'}] 行为一致：由 clc.seed 重建出的编译器与签入编译器`
    + `（${same}/${pairs}，stageB 单独失败 ${bBad}）`);
  let ok = behaviourOk;
  if (CHAIN > 0) {
    console.log(`[${chainOk ? 'PASS' : 'FAIL'}] 自举链不动点（含不动点编译器的行为验收）`
      + (chainOk ? '' : '：仍有代次失败或未收敛，见上方逐代输出与 docs/CLC_TYPE_ANNOTATIONS.md §46'));
    ok = ok && chainOk;
  }
  process.exit(ok ? 0 : 1);
}

main();
