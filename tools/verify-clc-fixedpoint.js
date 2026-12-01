#!/usr/bin/env node
/**
 * CLC **不动点**验收（零二进制依赖）。
 *
 * 为什么需要这个工具：原来的自举门禁依赖 `selfhost/clc/clc_cli.exe`，而它被
 * `.gitignore` 的 `*.exe` 忽略 —— **CI 从干净检出永远拿不到它**，于是
 * `tests/bootstrap/test-clc-bootstrap.js` 在 CI 里必然走 `CLC prerequisites -> SKIP`，
 * 再叠加「哈希不一致 -> SKIP」与 `isRequired:false`，这条最重要的门禁**结构上不可能失败**。
 *
 * 本工具从**纯源码**重建整条链，不读任何签入二进制：
 *
 *   clc_cli_full.seed --(TS CLC: node dist/cli.js --compile-c)--> s0.c --gcc--> s0.exe
 *   s0.exe  --(编自己)--> g1.c --gcc--> g1.exe
 *   g1.exe  --(编自己)--> g2.c --gcc--> g2.exe
 *   ...
 *   直到某代生成的 C 与上一代**逐字节相同**。
 *
 * 注意：s0 是 TS CLC 产物（全装箱 `SlValue`），它生成的 C 与种子编译器略有差异，
 * 所以通常要 2 代才收敛（`g1 != g2 == g3`）。这属正常，判据只看「存在相邻两代相同」。
 *
 * 若本地存在签入的 `clc_cli.exe`，默认用它当 stage0（实测 4.3min vs 9.7min）；
 * `--from-source` 强制从 TS CLC 重建，用于确认「干净检出也能通过」——**CI 跑的是这条**。
 * 注意两种 stage0 证明的东西不同：用签入 exe 只证明「exe 与种子编译器一致」，
 * 不证明「零二进制也能重建」。结尾的 [PASS] 措辞会跟着 stage0 变，别混读。
 *
 * 用法：
 *   node tools/verify-clc-fixedpoint.js                # 本地优先用签入 exe
 *   node tools/verify-clc-fixedpoint.js --from-source  # 强制零二进制依赖（CI 用这条）
 *   node tools/verify-clc-fixedpoint.js --max-gens=6 --keep
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveGcc, compilerBuilds, envWithCompilerOnPath } = require('./resolve-gcc');

const ROOT = path.resolve(__dirname, '..');
const SEED = path.join(ROOT, 'selfhost', 'clc', 'clc_cli_full.seed');
const SIGNED_EXE = path.join(ROOT, 'selfhost', 'clc', 'clc_cli.exe');
const TS_CLI = path.join(ROOT, 'dist', 'cli.js');

const argv = process.argv.slice(2);
const FROM_SOURCE = argv.includes('--from-source');
const KEEP = argv.includes('--keep');
const maxArg = argv.find((a) => a.startsWith('--max-gens='));
// 严格解析：`Number('abc')` 是 NaN，循环一次都不执行，最后会报
// "NaN 代内未收敛"——把人往"代码生成不幂等"上带，其实是参数写错了。
const MAX_GENS = (() => {
  if (!maxArg) return 5;
  const n = Number(maxArg.split('=')[1]);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`  [FATAL] --max-gens 需要正整数，收到 "${maxArg.split('=')[1]}"`);
    process.exit(2);
  }
  return n;
})();

// 用 resolveGcc() 而不是 findDefaultMingwGcc()：后者在非 Windows 上恒返回 null，
// 写死它会让本工具在 CI（ubuntu）上直接 FATAL，等于换了个地方继续"结构上跑不到"。
const GCC = resolveGcc();
const ENV = envWithCompilerOnPath(GCC || 'gcc');
const INC = ['-I', path.join(ROOT, 'tools', 'clc'), '-I', ROOT];
// 生成 C 里仍有「整数位当指针用」的历史遗留；GCC 14+ 把 -Wint-conversion 升成硬错误。
const RELAX = ['-w', '-Wno-int-conversion', '-Wno-incompatible-pointer-types',
  '-Wno-int-to-pointer-cast', '-Wno-pointer-to-int-cast'];

function run(exe, args, opts = {}) {
  return execFileSync(exe, args, {
    encoding: 'utf8',
    timeout: opts.timeout || 900000,
    cwd: opts.cwd || ROOT,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 128 * 1024 * 1024,
  });
}

function step(label, fn) {
  const t0 = Date.now();
  try {
    const v = fn();
    const ms = Date.now() - t0;
    console.log(`  ${label.padEnd(34)} ok   ${(ms / 1000).toFixed(1)}s`);
    return v;
  } catch (e) {
    const msg = String((e && (e.stderr || e.message)) || e).trim().slice(0, 600);
    console.error(`  ${label.padEnd(34)} FAIL`);
    console.error(`    ${msg}`);
    process.exit(1);
  }
}

function gccBuild(cFile, exeFile) {
  run(GCC, ['-O0', ...RELAX, ...INC, cFile, '-o', exeFile, '-lm']);
  if (!fs.existsSync(exeFile)) throw new Error(`gcc 没有产出 ${path.basename(exeFile)}`);
  return exeFile;
}

function main() {
  if (!fs.existsSync(SEED)) {
    console.error(`  [FATAL] 找不到种子: ${path.relative(ROOT, SEED)}`);
    process.exit(2);
  }
  if (!GCC) {
    console.error('  [FATAL] 找不到 C 编译器（设 SEED_GCC 或安装 gcc/clang）');
    process.exit(2);
  }
  // "能报 --version" 不等于 "能编译"：MSYS2 的 cc1 缺 DLL 时会静默退出。
  if (!compilerBuilds(GCC)) {
    console.error(`  [FATAL] 编译器 "${GCC}" 无法编译并运行 hello-world`);
    process.exit(2);
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'clc-fixedpoint-'));
  const cleanup = () => { if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} } };

  console.log('\n=== CLC 不动点验收 ===\n');
  console.log(`  seed : ${path.relative(ROOT, SEED)} (${fs.statSync(SEED).size} bytes)`);
  console.log(`  gcc  : ${GCC}`);
  console.log(`  work : ${work}\n`);

  try {
    // ---- stage0：优先用签入 exe，否则从 TS CLC 重建
    let compiler;
    let stage0Label;
    if (!FROM_SOURCE && fs.existsSync(SIGNED_EXE)) {
      compiler = SIGNED_EXE;
      stage0Label = '签入 clc_cli.exe';
      console.log(`  stage0 = ${stage0Label}（加 --from-source 可强制从源码重建）\n`);
    } else {
      if (!fs.existsSync(TS_CLI)) {
        console.error(`  [FATAL] 找不到 ${path.relative(ROOT, TS_CLI)}，先跑 npm run build`);
        process.exit(2);
      }
      const s0c = path.join(work, 's0.c');
      step('TS CLC 编种子 -> s0.c', () => {
        run(process.execPath, [TS_CLI, SEED, '--compile-c', '-o', s0c]);
        if (!fs.existsSync(s0c)) throw new Error('没有产出 s0.c');
      });
      compiler = step('gcc 构建 s0.exe', () => gccBuild(s0c, path.join(work, 's0.exe')));
      stage0Label = 'TS CLC 从源码重建';
      console.log(`  stage0 = ${stage0Label}\n`);
    }

    // ---- 迭代到不动点
    let prevC = null;
    let prevExe = compiler;
    let convergedAt = -1;
    const sizes = [];

    for (let gen = 1; gen <= MAX_GENS; gen++) {
      const c = path.join(work, `g${gen}.c`);
      const exe = path.join(work, `g${gen}.exe`);
      step(`gen ${gen}: 编译种子 -> g${gen}.c`, () => {
        run(prevExe, [SEED, c]);
        if (!fs.existsSync(c)) throw new Error(`没有产出 g${gen}.c`);
      });
      const size = fs.statSync(c).size;
      sizes.push(size);

      if (prevC && fs.readFileSync(prevC).equals(fs.readFileSync(c))) {
        convergedAt = gen;
        console.log(`\n  ★ 不动点：g${gen - 1}.c == g${gen}.c（${size} 字节，逐字节相同）`);
        break;
      }
      step(`gen ${gen}: gcc -> g${gen}.exe`, () => gccBuild(c, exe));
      prevC = c;
      prevExe = exe;
    }

    if (convergedAt < 0) {
      console.error(`\n  [FAIL] ${MAX_GENS} 代内未收敛。各代 C 大小: ${sizes.join(' -> ')}`);
      console.error(`         说明编译器的代码生成不是幂等的（整数推断翻转 / 常量池顺序变化等）。`);
      process.exit(1);
    }

    console.log(`\n  各代 C 大小: ${sizes.join(' -> ')}`);
    console.log(`  stage0 来源: ${stage0Label}`);
    // 措辞必须跟着 stage0 走：用签入 exe 时只证明了「exe 与种子编译器一致」，
    // 没证明「干净检出也能重建」。把两者混为一谈，等于又造一个"以为验过了"。
    const scope = stage0Label === '签入 clc_cli.exe'
      ? '签入 exe 与种子编译器逐字节一致（未验证零二进制路径，加 --from-source 才算）'
      : '从源码重建，不依赖任何签入二进制';
    console.log(`\n  [PASS] 自举不动点：${scope}`);
  } finally {
    cleanup();
    if (KEEP) console.log(`\n  工作目录保留在 ${work}`);
  }
}

main();
