#!/usr/bin/env node
/**
 * 差分测试：同一份 .seed 分别跑 **默认解释器（AST）** 与 **字节码 VM**，比对结果。
 *
 * 为什么值得做：
 *   本语言有两条相互独立的实现（src/core 的 AST 解释器、src/runtime/vm 的字节码 VM）。
 *   两条独立实现跑同一份源码、比对输出，是一个**通用**的正确性检验手段——
 *   它在开发中真实抓到过缺陷（例如 VM 下"函数读取闭包捕获的数组"抛 `v0 is not defined`，
 *   该缺陷会让任何多层模型结构直接崩溃）。
 *
 * 实现方式：通过 CLI 起**子进程**，而不是同进程调用 API。原因：
 *   - 子进程天然隔离全局状态与缓存，避免两次运行互相污染；
 *   - 单次挂死/崩溃不会带走整个比对过程（可设超时）。
 *   依赖 `--vm` 失败时返回非零退出码（见 tests/unit/test-cli-exit-codes.js）。
 *
 * 已知且**非缺陷**的分歧（默认归类为 known，不计入失败）：
 *   1. VM 内置集更窄：无 readFile/writeFile/exists/listDir/date/mkdir/remove。
 *      -> 两边都报错，或解释器能跑而 VM 报 "is not a function"/undefined。
 *   2. **未定义全局名**：解释器报 `Undefined variable: X` 硬错误；VM 静默求值为 null。
 *      这是 VM 的既定（宽松）设计，已记录于 docs/VM_CHARACTERISTICS.md。
 *   3. **async fn 函数体**：解释器用 setTimeout(...,0) 延后执行，同步阶段先结束时不会运行；
 *      VM 内联执行。两边输出可能不同。
 *   以上三类会被单独归类并在报告中说明，而不是混进"失败"里掩盖真正的分歧。
 *
 * 用法:
 *   node tools/diff-engines.js                      # 扫描 tests/seed 与 examples 下的 .seed
 *   node tools/diff-engines.js <file-or-dir> ...    # 指定文件或目录
 *   node tools/diff-engines.js --timeout 20000      # 单次运行超时（毫秒）
 *   node tools/diff-engines.js --verbose            # 打印每个文件的双边输出
 *   node tools/diff-engines.js --only-divergent     # 只列分歧项
 *
 * 退出码：0 = 无非预期分歧；1 = 存在需要关注的分歧。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const valueOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const TIMEOUT_MS = Number(valueOf('--timeout', '15000')) || 15000;
const VERBOSE = flag('--verbose');
const ONLY_DIVERGENT = flag('--only-divergent');
const targets = argv.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a));

// ---------------------------------------------------------------------------
// 归类规则
// ---------------------------------------------------------------------------

/** VM 明确不提供的内置（见 docs/VM_CHARACTERISTICS.md 第 1 节） */
const VM_MISSING_BUILTINS = ['readFile', 'writeFile', 'exists', 'listDir', 'mkdir', 'remove', 'date'];

/** 结果分类 */
const CATEGORY = {
  MATCH: 'match',
  DIVERGENT: 'divergent',
  KNOWN_BUILTIN_GAP: 'known:builtin-gap',
  KNOWN_UNDEFINED_LENIENCY: 'known:undefined-leniency',
  KNOWN_ASYNC_DEFERRAL: 'known:async-deferral',
  KNOWN_VM_DEBUG_NOISE: 'known:vm-debug-noise',
  KNOWN_INTERP_DEPTH_LIMIT: 'known:interp-depth-limit',
  KNOWN_MODULE_GAP: 'known:module-gap',
  KNOWN_INTERP_BUILTIN_GAP: 'known:interp-builtin-gap',
  TIMEOUT: 'timeout',
};

/** 解释器侧报"未定义变量"时，取出名字 */
function undefinedNames(text) {
  const names = new Set();
  const re = /Undefined variable:\s*([A-Za-z_]\w*)/g;
  let m;
  while ((m = re.exec(text)) !== null) names.add(m[1]);
  return names;
}

/**
 * VM 的"未定义名静默变 null"是既定宽松设计，但**不能无条件放行**：
 * 只有当解释器指的是 VM 明确不提供的名字（即上表 VM_MISSING_BUILTINS）时，
 * 才可归为已知差异。否则必须当作真分歧报告——否则这条规则会把真 bug 也"洗白"。
 */
function isKnownUndefinedLeniency(ip, vm) {
  if (vm.ok !== true) return false;
  const names = undefinedNames(ip.stderr + ip.stdout);
  if (names.size === 0) return false;
  return [...names].every((n) => VM_MISSING_BUILTINS.includes(n));
}

/** VM 把调试输出混进 stdout（例如 [LEAF-DBG]...），属于噪声污染，不应算真分歧 */
function isVmDebugNoise(ip, vm) {
  if (!/\[LEAF-DBG\]|\[LEAF-\w+\]|DEBUG:/.test(vm.stdout)) return false;
  const stripped = vm.stdout.replace(/^\s*\[(?:LEAF-DBG|LEAF-\w+)\][^\n]*\n?/gm, '').replace(/^\s*DEBUG:[^\n]*\n?/gm, '').trim();
  return stripped === ip.stdout && ip.ok === vm.ok;
}

/** 解释器因递归过深崩，而 VM 正常 —— 已知的实现差异（VM 有尾调用/更深帧处理） */
function isInterpDepthLimit(ip, vm) {
  return !ip.ok && vm.ok && /call stack|stack size|recursion|stack overflow/i.test(ip.stderr);
}

/** 解释器能跑，但 VM 因缺内置而静默给出错值（如 readFile -> null） */
function isSilentBuiltinGap(source, ip, vm) {
  if (!ip.ok || !vm.ok) return false;
  if (ip.stdout === vm.stdout) return false;
  return VM_MISSING_BUILTINS.some((b) => new RegExp(`\\b${b}\\s*\\(`).test(source));
}

function mentionsMissingVMBuiltin(text) {
  return VM_MISSING_BUILTINS.some((b) => new RegExp(`\\b${b}\\b`).test(text));
}

function usesAsyncFn(source) {
  return /\basync\s+fn\b/.test(source);
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------
function runEngine(file, mode) {
  const args = mode === 'vm' ? [CLI, '--vm', file] : [CLI, file];
  // 显式 stdio（stdin ignore）：默认三通道全管道在部分环境（ConPTY 沙箱）会 EBUSY
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  return {
    ok: r.status === 0,
    status: r.status,
    timedOut,
    stdout: normalizeOutput(r.stdout || ''),
    stderr: r.stderr || '',
    error: r.error ? r.error.code || String(r.error.message) : '',
  };
}

/** 去掉 CLI 的模式横幅，只留程序自身输出 */
function normalizeOutput(raw) {
  return raw
    .split('\n')
    .filter((l) => !/^\s*\[(General|VM|Web|Agent|Game|Graphics) Mode\]/.test(l))
    .join('\n')
    .trim();
}

/** 解释器侧缺失的内置（这些是 VM 有、解释器没有；与 VM_MISSING_BUILTINS 方向相反） */
const INTERP_MISSING_BUILTINS = ['sum'];

/** 依赖 `win32.*` 的脚本面向 CLC/Win32，解释器侧无此命名空间 */
function usesWin32Namespace(source) {
  return /\bwin32\s*\./.test(source);
}

function isKnownModuleGap(source, ip, vm) {
  if (!usesWin32Namespace(source)) return false;
  return /Undefined variable:\s*win32/.test(ip.stderr + ip.stdout) && vm.ok;
}

/** 解释器缺某个内置（如 sum），而 VM 有 */
function isKnownInterpBuiltinGap(ip, vm) {
  if (vm.ok !== true) return false;
  const names = undefinedNames(ip.stderr + ip.stdout);
  if (names.size === 0) return false;
  return [...names].every((n) => INTERP_MISSING_BUILTINS.includes(n));
}

function classify(source, ip, vm) {
  if (ip.timedOut || vm.timedOut) return CATEGORY.TIMEOUT;
  if (ip.stdout === vm.stdout && ip.ok === vm.ok) return CATEGORY.MATCH;

  if (isVmDebugNoise(ip, vm)) return CATEGORY.KNOWN_VM_DEBUG_NOISE;
  if (isInterpDepthLimit(ip, vm)) return CATEGORY.KNOWN_INTERP_DEPTH_LIMIT;
  if (isKnownModuleGap(source, ip, vm)) return CATEGORY.KNOWN_MODULE_GAP;
  if (isKnownUndefinedLeniency(ip, vm)) return CATEGORY.KNOWN_UNDEFINED_LENIENCY;
  if (isKnownInterpBuiltinGap(ip, vm)) return CATEGORY.KNOWN_INTERP_BUILTIN_GAP;
  if (isSilentBuiltinGap(source, ip, vm)) return CATEGORY.KNOWN_BUILTIN_GAP;
  if (usesAsyncFn(source)) return CATEGORY.KNOWN_ASYNC_DEFERRAL;
  // 两边都失败且提及缺失内置 -> 内置集差异
  if (!ip.ok && !vm.ok &&
      (mentionsMissingVMBuiltin(ip.stderr + ip.stdout) || mentionsMissingVMBuiltin(vm.stderr + vm.stdout))) {
    return CATEGORY.KNOWN_BUILTIN_GAP;
  }
  return CATEGORY.DIVERGENT;
}

// ---------------------------------------------------------------------------
function collectSeeds(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'target' || e.name === 'vm') continue; // tests/seed/vm 属未公开语料
      collectSeeds(p, acc);
    } else if (e.name.endsWith('.seed')) {
      acc.push(p);
    }
  }
  return acc;
}

function resolveTargets() {
  if (targets.length > 0) {
    const out = [];
    for (const t of targets) {
      const abs = path.isAbsolute(t) ? t : path.join(ROOT, t);
      if (!fs.existsSync(abs)) { console.error(`skip (not found): ${t}`); continue; }
      if (fs.statSync(abs).isDirectory()) collectSeeds(abs, out);
      else out.push(abs);
    }
    return out;
  }
  const out = [];
  collectSeeds(path.join(ROOT, 'tests', 'seed'), out);
  collectSeeds(path.join(ROOT, 'examples'), out);
  return out;
}

function main() {
  if (!fs.existsSync(CLI)) {
    console.error('dist/cli.js 不存在 —— 请先运行 `npm run build`');
    process.exit(2);
  }

  const files = resolveTargets();
  if (files.length === 0) {
    console.error('没有找到可比的 .seed 文件');
    process.exit(2);
  }

  console.log('='.repeat(78));
  console.log('  差分测试：默认解释器(AST)  vs  字节码 VM');
  console.log(`  ${files.length} 个 .seed 文件，单次超时 ${TIMEOUT_MS}ms`);
  console.log('='.repeat(78));

  const rows = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    let source = '';
    try { source = fs.readFileSync(file, 'utf8'); } catch { /* 忽略读取失败，交给引擎报 */ }
    const ip = runEngine(file, 'interp');
    const vm = runEngine(file, 'vm');
    const category = classify(source, ip, vm);
    rows.push({ rel, category, ip, vm });
  }

  // ---- 报告 ----
  const counts = {};
  for (const r of rows) counts[r.category] = (counts[r.category] || 0) + 1;

  const interesting = rows.filter((r) => r.category !== CATEGORY.MATCH);
  const shown = ONLY_DIVERGENT ? interesting : rows;

  if (VERBOSE) {
    for (const r of shown) {
      console.log(`\n--- ${r.rel}  [${r.category}] ---`);
      console.log(`  解释器: ok=${r.ip.ok} exit=${r.ip.status} out=${JSON.stringify(r.ip.stdout.slice(0, 200))}`);
      console.log(`  VM    : ok=${r.vm.ok} exit=${r.vm.status} out=${JSON.stringify(r.vm.stdout.slice(0, 200))}`);
      if (!r.ip.ok) console.log(`  解释器 err: ${(r.ip.stderr.split('\n').filter(Boolean)[0] || '').slice(0, 140)}`);
      if (!r.vm.ok) console.log(`  VM err    : ${(r.vm.stderr.split('\n').filter(Boolean)[0] || '').slice(0, 140)}`);
    }
  } else {
    const hdr = ['file'.padEnd(52), 'class'.padStart(12), 'ip'.padStart(6), 'vm'.padStart(6)].join('');
    console.log('');
    console.log(hdr);
    console.log('-'.repeat(hdr.length));
    for (const r of shown) {
      console.log([
        r.rel.padEnd(52).slice(0, 52),
        r.category.padStart(12),
        String(r.ip.timedOut ? 'T/O' : r.ip.ok ? 'ok' : 'ERR').padStart(6),
        String(r.vm.timedOut ? 'T/O' : r.vm.ok ? 'ok' : 'ERR').padStart(6),
      ].join(''));
    }
  }

  console.log('');
  console.log('-'.repeat(78));
  for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(v).padStart(4)}  ${k}`);
  }
  console.log('-'.repeat(78));

  const divergent = rows.filter((r) => r.category === CATEGORY.DIVERGENT);
  const timeouts = rows.filter((r) => r.category === CATEGORY.TIMEOUT);

  if (divergent.length === 0 && timeouts.length === 0) {
    console.log('  没有需要关注的分歧（known:* 为已记录的既定差异，非缺陷）');
    process.exit(0);
  }

  if (divergent.length) {
    console.log(`\n  需要关注的分歧 (${divergent.length})：这些不属于已知差异，应逐个人工确认是缺陷还是新差异：`);
    for (const r of divergent) {
      console.log(`    - ${r.rel}`);
      console.log(`        ip: ok=${r.ip.ok} out=${JSON.stringify(r.ip.stdout.slice(0, 120))}`);
      console.log(`        vm: ok=${r.vm.ok} out=${JSON.stringify(r.vm.stdout.slice(0, 120))}`);
    }
  }
  if (timeouts.length) {
    console.log(`\n  超时 (${timeouts.length})：${timeouts.map((r) => r.rel).join(', ')}`);
  }
  process.exit(1);
}

if (require.main === module) main();

// 导出供单元测试直接验证分类规则。
// 分类器一旦过宽，就会把真分歧"洗白"成 known —— 这是本工具最危险的失效模式，
// 因此必须能被独立测试（见 tests/unit/test-diff-classifier.js）。
module.exports = { classify, CATEGORY, normalizeOutput, VM_MISSING_BUILTINS, INTERP_MISSING_BUILTINS };
