#!/usr/bin/env node
/**
 * CLC **路径 C** 验收（可复现）：TypeScript CLC 自举出来的编译器是否可用。
 *
 * 三条自举路径：
 *   A = 签入的 `selfhost/clc/clc_cli.exe`（由 `clc.seed` 构建，工作正常）
 *   B = `clc.seed` 重新生成编译器
 *   C = **TypeScript CLC**（`node dist/cli.js --compile-c`）编译 `clc_cli_full.seed`
 *
 * 本工具走的是路径 C，也就是目标里写的那条验证路径：
 *
 *   clc_cli_full.seed --(TS CLC)--> C --(gcc)--> 编译器二进制 --(它自己)--> 真实程序
 *
 * 判据是**行为一致**：同一批 SeedLang 程序分别由 A 与 C 产物编译、各自 gcc 构建、
 * 各自运行，比较**程序 stdout**。
 *
 * 用法：
 *   node tools/clc-ts-acceptance.js              # 完整跑一遍
 *   node tools/clc-ts-acceptance.js --keep       # 保留工作目录（默认固定为 <tmp>/clc-ts-accept）
 *
 * 与 `tools/clc-bootstrap-acceptance.js` 的分工：那个走路径 A 并迭代自举链，
 * 这个走路径 C；两者共用同一套"行为一致"判据。
 *
 * 背景、已知缺陷与下一轮入口见 docs/CLC_TYPE_ANNOTATIONS.md §43。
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
const TS_CLI = path.join(ROOT, 'dist', 'cli.js');
const STRIPPER = path.join(ROOT, 'tools', 'strip-type-annotations.js');

const GCC = findDefaultMingwGcc() || 'gcc';
const ENV = envWithCompilerOnPath(GCC);
const INC = ['-I', path.join(ROOT, 'tools', 'clc'), '-I', ROOT];
/**
 * 生成 C 里仍有"整数位当指针用"的历史遗留（见 docs/CLC_TYPE_ANNOTATIONS.md），
 * GCC 14 把 `-Wint-conversion` 升成硬错误，所以这里明确降级为警告。
 */
const RELAX = ['-Wno-int-conversion', '-Wno-incompatible-pointer-types',
  '-Wno-int-to-pointer-cast', '-Wno-pointer-to-int-cast'];

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');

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

/** 转义用例用 String.raw 书写，保证 SeedLang 源码里是真正的反斜杠。 */
const PROGRAMS = {
  'hello': 'print("hello")',
  'esc-backslash': String.raw`print("a\\b")`,
  'esc-newline': String.raw`print("l1\nl2")`,
  'esc-tab': String.raw`print("t\tt")`,
  'int-var': 'x = 1\nprint(x)',
  'int-arith': 'n = 2 + 3\nprint(n)',
  'concat': 'name = "World"\nprint("Hello " + name)',
  'if-else': 'x = 7\nif x > 5 {\n  print("big")\n} else {\n  print("small")\n}',
  'while-loop': 'i = 0\nwhile i < 3 {\n  print(i)\n  i = i + 1\n}',
  'fn-return': 'fn add(a, b) {\n  return a + b\n}\nprint(add(2, 3))',
  'nested-fn': 'fn sq(x) {\n  return x * x\n}\nfn cube(x) {\n  return x * sq(x)\n}\nprint(cube(3))',
  'recursion': 'fn fib(n) {\n  if n < 2 {\n    return n\n  }\n  return fib(n - 1) + fib(n - 2)\n}\nprint(fib(10))',
  'array-index': 'a = [4, 5, 6]\nprint(a[1])',
  'array-loop': 'a = [4, 5, 6]\nfor v in a {\n  print(v)\n}',
  'array-loop-str': 'a = ["x", "y"]\nfor v in a {\n  print(v)\n}',
  'map': 'm = { name: "x", n: 2 }\nprint(m.name)',
  'bool-cmp': 'print(1 < 2)\nprint(3 == 3)',
  'comment': '// c1\n/* c2 */\nprint("ok")',
};

/**
 * **只有路径 C 能过的程序**（不计入 PASS/FAIL，只作信息展示）。
 *
 * 签入的 `clc_cli.exe`（由 `clc.seed` 构建）在 `for x in range(...)` 上生成
 * `range(sl_int(0), sl_int(3))`，而运行时只有 `sl_arr_range(...)` —— gcc 直接编不过。
 * `clc_cli_full.seed` 补上了 `range`/`rangeRev` 的降级（见 `rangeIterC`），
 * 所以**路径 C 的编译器现在能正确编译并运行它们**。
 * 路径 A 要等 `clc_cli.exe` 重建（即路径 B 打通）后才会跟着好。
 */
const PATH_C_ONLY = {
  'range(lo hi)': ['for i in range(0 3) {\n  print(i)\n}\n', '0\r\n1\r\n2\r\n'],
  'range(2 args off)': ['for i in range(2 5) {\n  print(i)\n}\n', '2\r\n3\r\n4\r\n'],
  'range(1 arg)': ['for i in range(3) {\n  print(i)\n}\n', '0\r\n1\r\n2\r\n'],
  'range(3 args)': ['for i in range(0 6 2) {\n  print(i)\n}\n', '0\r\n2\r\n4\r\n'],
  'range sum': ['s = 0\nfor i in range(1 4) {\n  s = s + i\n}\nprint(s)\n', '6\r\n'],
  'rangeRev(1 arg)': ['for i in rangeRev(3) {\n  print(i)\n}\n', '2\r\n1\r\n0\r\n'],
  'rangeRev(2 args)': ['for i in rangeRev(3 1) {\n  print(i)\n}\n', '2\r\n1\r\n'],
};

function gccBuild(cFile, exeFile) {
  const r = attempt(() => run(GCC, ['-O0', '-w', ...RELAX, ...INC, cFile, '-o', exeFile, '-lm']));
  if (!r.ok) return { ok: false, err: r.e, log: '' };
  if (!fs.existsSync(exeFile)) return { ok: false, err: 'no output binary', log: '' };
  return { ok: true };
}

/** 用某个编译器把 srcFile 编成 C、gcc 构建、运行，返回 stdout。 */
function buildAndRun(compiler, srcFile, work, tag) {
  const c = path.join(work, `${tag}.c`);
  const exe = path.join(work, `${tag}.exe`);
  const cr = attempt(() => run(compiler, [srcFile, c]));
  if (!cr.ok) return { fail: 'compile',
    err: `编译器无法处理该程序（这是签入编译器也可能有的限制）: ${cr.e}` };
  if (!fs.existsSync(c)) return { fail: 'compile', err: '编译器没有产出 .c' };
  const built = gccBuild(c, exe);
  if (!built.ok) return { fail: 'gcc', err: built.err.split('\n').slice(0, 3).join(' / ') };
  const out = attempt(() => run(exe, [], { timeout: 20000, cwd: work }));
  return { fail: null, out: out.ok ? out.v : `<run failed: ${out.e}>` };
}

function fail(msg) { console.error(`[FATAL] ${msg}`); process.exit(2); }

function main() {
  if (!fs.existsSync(STAGE0)) fail(`找不到签入的编译器: ${STAGE0}`);
  if (!fs.existsSync(SEED)) fail(`找不到种子源码: ${SEED}`);
  if (!fs.existsSync(TS_CLI)) fail(`找不到 TS 编译器产物: ${TS_CLI}（先跑 npm run build）`);
  if (!attempt(() => run(GCC, ['--version'], { timeout: 15000 })).ok) fail(`不可用的 C 编译器: ${GCC}`);

  const work = KEEP
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'clc-ts-accept-'))
    : path.join(os.tmpdir(), 'clc-ts-accept');
  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 首次运行目录不存在 */ } }
  fs.mkdirSync(work, { recursive: true });

  console.log('=== 路径 C：TypeScript CLC 自举验收 ===\n');
  console.log(`stage0 : ${path.relative(ROOT, STAGE0)}`);
  console.log(`seed   : ${path.relative(ROOT, SEED)}`);
  console.log(`gcc    : ${GCC}`);
  console.log(`work   : ${work}\n`);

  // ---- 路径 C：TS CLC 把种子编成 C，再 gcc 构建出"自举编译器"
  const tsC = path.join(work, 'stage_c.c');
  const tsExe = path.join(work, 'stage_c.exe');
  const tc = attempt(() => run(process.execPath, [TS_CLI, SEED, '--compile-c', '-o', tsC]));
  if (!tc.ok) fail(`TS CLC 无法编译种子: ${tc.e}`);
  const seedSize = fs.statSync(SEED).size;
  console.log(`TS CLC 产物 : ${fs.statSync(tsC).size} bytes (种子 ${seedSize} bytes)`);
  const tsBuilt = gccBuild(tsC, tsExe);
  if (!tsBuilt.ok) fail(`TS 产物构建失败（这本身就是一个自举缺陷）: ${tsBuilt.err}`);
  console.log(`stage C     : 构建成功  exe=${fs.statSync(tsExe).size} bytes\n`);

  // ---- 行为验收：stage0 vs stage C
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('program', 18) + pad('stage0', 12) + pad('stage C', 12) + 'stdout-eq');
  let pairs = 0, same = 0, s0Bad = 0, cBad = 0;
  const diffs = [];
  let n = 0;
  for (const [name, src] of Object.entries(PROGRAMS)) {
    const tag = `p${n++}`;
    const sf = path.join(work, `${tag}.seed`);
    fs.writeFileSync(sf, src + '\n', 'utf8');
    const a = buildAndRun(STAGE0, sf, work, `${tag}_s0`);
    const c = buildAndRun(tsExe, sf, work, `${tag}_c`);
    const aOk = !a.fail, cOk = !c.fail;
    if (!aOk) s0Bad++;
    if (!cOk) cBad++;
    let verdict = '-';
    if (aOk && cOk) {
      pairs++;
      if (a.out === c.out) { same++; verdict = 'YES'; } else { verdict = 'NO'; diffs.push({ name, a: a.out, c: c.out }); }
    } else if (!cOk) {
      diffs.push({ name, a: aOk ? a.out : `FAIL(${a.fail})`, c: `FAIL(${c.fail}): ${c.err}` });
    }
    console.log(pad(name, 18) + pad(aOk ? 'ok' : `FAIL(${a.fail})`, 12) + pad(cOk ? 'ok' : `FAIL(${c.fail})`, 12) + verdict);
  }

  console.log(`\n可用于对比的用例: ${pairs}   程序 stdout 相同: ${same}/${pairs}`
    + `   签入编译器不支持: ${s0Bad}   stage C 单独失败: ${cBad}`);
  for (const d of diffs) {
    console.log(`  [DIFF] ${d.name}\n      stage0 : ${JSON.stringify(String(d.a).slice(0, 160))}`
      + `\n      stage C: ${JSON.stringify(String(d.c).slice(0, 260))}`);
  }

  // ---- 仅供参考：只有路径 C 能编译的程序（签入编译器在这些例子上编不过）
  let cOnly = 0;
  const cOnlyBad = [];
  let idx = 0;
  console.log('\n--- 只有路径 C 能过的程序（不计入 PASS/FAIL）---');
  for (const [name, [src, want]] of Object.entries(PATH_C_ONLY)) {
    const tag = `o${idx++}`;
    const sf = path.join(work, `${tag}.seed`);
    fs.writeFileSync(sf, src + '\n', 'utf8');
    const c = buildAndRun(tsExe, sf, work, tag);
    let verdict;
    if (c.fail) { verdict = `FAIL(${c.fail}): ${c.err}`; }
    else if (c.out === want) { verdict = 'OK'; cOnly++; }
    else { verdict = `MISMATCH got=${JSON.stringify(c.out)} want=${JSON.stringify(want)}`; }
    if (verdict !== 'OK') cOnlyBad.push(`${name}: ${verdict}`);
    console.log(pad(name, 20) + verdict);
  }
  console.log(`路径 C 单独可用: ${cOnly}/${Object.keys(PATH_C_ONLY).length}`);

  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } }

  const ok = pairs > 0 && diffs.length === 0;
  console.log(`\n[${ok ? 'PASS' : 'FAIL'}] 路径 C 自举出的编译器与签入编译器行为${ok ? '一致' : '不一致'}`);
  if (cOnlyBad.length) {
    console.log('[NOTE] 路径 C 单独用例未全过（不影响上面的结论）:');
    for (const b of cOnlyBad) console.log('   ' + b);
  }
  process.exit(ok ? 0 : 1);
}

main();
