#!/usr/bin/env node
/**
 * CLC **语言特性探针**：验证「重建出的编译器」对某个语言特性的支持，且语义与解释器一致。
 *
 * 为什么单独一个工具：`tools/clc-bootstrap-acceptance.js`（路径 A）的判据是
 * 「重建编译器 ≈ 签入编译器」，所以**签入编译器还不支持的新特性**不能放进去
 * （会出现 `stage1 单独失败`/反向差异而被判 FAIL）。新特性需要独立验证。
 *
 * 流程：
 *   1) 签入编译器 + 擦掉类型标注的种子 -> C -> gcc -> stage1（重建出的编译器）
 *   2) stage1 编译探针程序 -> C -> gcc -> 运行
 *   3) 解释器（node dist/cli.js）跑同一探针，作为**语义基准**
 *   4) 两边 stdout 归一化后逐字节比对（`expectError` 的探针改为比对退出码与 stderr）
 *
 * 用法：
 *   node tools/clc-feature-probe.js              # 全部探针
 *   node tools/clc-feature-probe.js match        # 只跑某一组
 *   node tools/clc-feature-probe.js --keep       # 保留工作目录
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
const CLI = path.join(ROOT, 'dist', 'cli.js');
const INC = ['-I', path.join(ROOT, 'tools', 'clc'), '-I', ROOT];

const GCC = findDefaultMingwGcc() || 'gcc';
const ENV = envWithCompilerOnPath(GCC);

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ONLY = argv.find((a) => !a.startsWith('--'));

function run(exe, args, { timeout = 300000, cwd } = {}) {
  return execFileSync(exe, args, {
    encoding: 'utf8', timeout, cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const attempt = (fn) => {
  try { return { ok: true, v: fn() }; }
  catch (e) {
    return {
      ok: false,
      e: String((e && e.message) || e).slice(0, 200),
      status: e && e.status,
      stdout: (e && e.stdout) || '',
      stderr: (e && e.stderr) || '',
    };
  }
};

/** 归一化：CRLF -> LF、去掉解释器的 [General Mode] 横幅行、去首尾空白。 */
function norm(s) {
  return String(s)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\[General Mode\] Running:/.test(l))
    .join('\n')
    .trim();
}

// ---------------------------------------------------------------- 探针程序
const PROBES = {
  match: [
    {
      name: 'match-literal-int',
      src: 'x = 2\nr = match x {\n  1 => "one"\n  2 => "two"\n  _ => "other"\n}\nprint(r)',
    },
    {
      name: 'match-in-fn',
      src: 'fn label(n) {\n  return match n {\n    0 => "zero"\n    _ => "nonzero"\n  }\n}\nprint(label(0))\nprint(label(5))',
    },
    {
      name: 'match-stmt-level',
      src: 'x = 2\nmatch x {\n  1 => print("one")\n  _ => print("other")\n}',
    },
    {
      name: 'match-nested',
      src: 'x = 1\ny = 2\nr = match x {\n  1 => match y {\n    2 => "inner-two"\n    _ => "inner-other"\n  }\n  _ => "outer-other"\n}\nprint(r)',
    },
    {
      name: 'match-string',
      src: 's = "b"\nr = match s {\n  "a" => "is-a"\n  "b" => "is-b"\n  _ => "other"\n}\nprint(r)',
    },
    {
      name: 'match-bool',
      src: 'b = true\nr = match b {\n  true => "yes"\n  false => "no"\n}\nprint(r)',
    },
    {
      name: 'match-in-loop',
      src: 'fn classify(n) {\n  return match n {\n    0 => "zero"\n    1 => "one"\n    _ => "many"\n  }\n}\ni = 0\nwhile i < 3 {\n  print(classify(i))\n  i = i + 1\n}',
    },
    {
      name: 'match-no-match-error',
      expectError: true,
      src: 'x = 9\nr = match x {\n  1 => "one"\n}\nprint(r)',
    },
  ],
};

function fail(msg) { console.error(`[FATAL] ${msg}`); process.exit(2); }

function gccBuild(cFile, exeFile, work) {
  const r = attempt(() => run(GCC, ['-O0', '-w', ...INC, cFile, '-o', exeFile, '-lm'], { cwd: work }));
  return { ok: r.ok && fs.existsSync(exeFile), err: r.ok ? '' : (r.stderr || r.e || '') };
}

function main() {
  for (const f of [STAGE0, SEED, CLI]) if (!fs.existsSync(f)) fail(`缺少 ${f}`);
  if (!attempt(() => run(GCC, ['--version'], { timeout: 15000 })).ok) fail(`不可用的 C 编译器: ${GCC}`);

  const work = KEEP
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'clc-feature-'))
    : path.join(os.tmpdir(), 'clc-feature-probe');
  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 首次运行 */ } }
  fs.mkdirSync(work, { recursive: true });

  console.log('=== CLC 特性探针 ===\n');
  console.log(`stage0 : ${path.relative(ROOT, STAGE0)}`);
  console.log(`seed   : ${path.relative(ROOT, SEED)}`);
  console.log(`gcc    : ${GCC}`);
  console.log(`work   : ${work}\n`);

  // ---- 1) 重建编译器：签入编译器 + 擦掉类型标注的种子 -> C -> gcc -> stage1
  const stripped = path.join(work, '_seed_stripped.seed');
  const sr = attempt(() => run(process.execPath, [STRIPPER, SEED, stripped], { cwd: ROOT, timeout: 60000 }));
  if (!sr.ok) fail(`擦除类型标注失败: ${sr.e}`);

  const stage1C = path.join(work, 'stage1.c');
  const stage1Exe = path.join(work, 'stage1.exe');
  const cr = attempt(() => run(STAGE0, [stripped, stage1C]));
  if (!cr.ok) fail(`签入编译器无法编译种子: ${cr.e}`);
  const sb = gccBuild(stage1C, stage1Exe, work);
  if (!sb.ok) fail(`重建出的编译器构建失败（这本身就是一个自举缺陷）: ${sb.err.split('\n').slice(0, 3).join(' / ')}`);
  console.log(`stage1 : 构建成功  C=${fs.statSync(stage1C).size} bytes  exe=${fs.statSync(stage1Exe).size} bytes\n`);

  // ---- 2) 逐组跑探针
  let total = 0, pass = 0;
  const failures = [];

  for (const [group, probes] of Object.entries(PROBES)) {
    if (ONLY && ONLY !== group) continue;
    console.log(`=== 特性组：${group} ===\n`);
    const pad = (s, n) => String(s).padEnd(n);
    console.log(pad('probe', 24) + pad('compiled', 12) + pad('interp', 12) + 'verdict');

    let n = 0;
    for (const p of probes) {
      total++;
      const tag = `${group}${n++}`;
      const sf = path.join(work, `${tag}.seed`);
      const cFile = path.join(work, `${tag}.c`);
      const exe = path.join(work, `${tag}.exe`);
      fs.writeFileSync(sf, p.src + '\n', 'utf8');

      // (a) 编译并运行（用重建出的编译器）
      const cc = attempt(() => run(stage1Exe, [sf, cFile]));
      let cRes = { fail: 'compile' };
      if (cc.ok && fs.existsSync(cFile)) {
        const b = gccBuild(cFile, exe, work);
        if (b.ok) {
          const r = attempt(() => run(exe, [], { timeout: 20000, cwd: work }));
          cRes = r.ok
            ? { fail: null, out: norm(r.v), code: 0 }
            : { fail: null, out: norm(r.stdout), code: r.status, errOut: norm(r.stderr) };
        } else { cRes = { fail: 'gcc', err: b.err.split('\n')[0] }; }
      }

      // (b) 解释器作为语义基准
      const ir = attempt(() => run(process.execPath, [CLI, sf], { cwd: ROOT, timeout: 60000 }));
      const iRes = ir.ok
        ? { fail: null, out: norm(ir.v), code: 0 }
        : { fail: null, out: norm(ir.stdout), code: ir.status, errOut: norm(ir.stderr) };

      // (c) 判定
      let verdict = 'NO';
      let ok = false;
      if (p.expectError) {
        const cErr = cRes.fail === null && cRes.code !== 0
          && /No matching pattern found/.test(cRes.errOut || '');
        const iErr = iRes.fail === null && iRes.code !== 0
          && /No matching pattern found/.test(iRes.errOut || '');
        ok = cErr && iErr;
        verdict = ok ? 'YES' : 'NO';
      } else if (cRes.fail === null && iRes.fail === null) {
        ok = cRes.out === iRes.out;
        verdict = ok ? 'YES' : 'NO';
      }
      if (ok) pass++; else failures.push({ name: p.name, c: cRes, i: iRes, expectError: !!p.expectError });

      console.log(pad(p.name, 24)
        + pad(cRes.fail ? `FAIL(${cRes.fail})` : (p.expectError ? `err${cRes.code}` : 'ok'), 12)
        + pad(iRes.fail ? `FAIL(${iRes.fail})` : (p.expectError ? `err${iRes.code}` : 'ok'), 12)
        + verdict);
    }
    console.log('');
  }

  for (const f of failures) {
    console.log(`  [DIFF] ${f.name}`);
    console.log(`      compiled : ${JSON.stringify(String(f.c.errOut || f.c.out || f.c.err || '').slice(0, 200))}`);
    console.log(`      interp   : ${JSON.stringify(String(f.i.errOut || f.i.out || '').slice(0, 200))}`);
  }

  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } }

  const ok = total > 0 && pass === total;
  console.log(`\n[${ok ? 'PASS' : 'FAIL'}] 探针 ${pass}/${total} 与解释器语义一致`);
  process.exit(ok ? 0 : 1);
}

main();
