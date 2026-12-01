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
 *   node tools/diff-engines.js --clc                # 第二路换成 CLC（--compile-c → gcc → exe）
 *   node tools/diff-engines.js --clc --limit 20     # 只跑前 20 个（快速冒烟）
 *   node tools/diff-engines.js <file-or-dir> ...    # 指定文件或目录
 *   node tools/diff-engines.js --timeout 20000      # 单次运行超时（毫秒）
 *   node tools/diff-engines.js --verbose            # 打印每个文件的双边输出
 *   node tools/diff-engines.js --only-divergent     # 只列分歧项
 *
 * --clc 模式的分类：
 *   clc:match          两边 stdout 与退出码一致
 *   clc:divergent      两边都跑通但输出不同  -> **需要关注**
 *   clc:build-fail     生成的 C 用 gcc 编不过 -> **需要关注**
 *   clc:compile-fail   CLC 拒绝编译（且不像已知未支持特性） -> **需要关注**
 *   clc:unsupported    命中 import/coro/async/await/yield 等已知缺口（预期内）
 *   clc:interp-builtin-gap  解释器缺该内置（pop/shift/sum/format…），CLC 有（预期内）
 *   clc:gui-skip       用了 win32.*，需要窗口消息循环，不参与比对
 *   clc:timeout        任一侧超时
 *
 * 退出码：0 = 无非预期分歧；1 = 存在需要关注的分歧。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { resolveGcc, envWithCompilerOnPath } = require('./resolve-gcc');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const TOOLS_CLC = path.join(ROOT, 'tools', 'clc');
const RT_SRC = path.join(TOOLS_CLC, 'sl_win32_rt.c');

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
/** 切到 CLC 差分模式：第二路从「字节码 VM」换成「--compile-c → gcc → 原生 exe」。 */
const CLC_MODE = flag('--clc');
/** 只跑前 N 个文件（快速冒烟用）。 */
const LIMIT = Number(valueOf('--limit', '0')) || 0;
/**
 * 并发度。实测单个用例约 10 秒，其中 `user` CPU 时间不到 0.3 秒 ——
 * 瓶颈是 **Windows 进程启动开销**（node 启动 + 120KB 运行时的 gcc 解析），
 * 不是计算。所以并行几乎线性加速：顺序跑 299 个要 ~50 分钟，8 并发约 7 分钟。
 */
const JOBS = Math.max(1, Number(valueOf('--jobs', '8')) || 8);
const targets = argv.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a));

// ---------------------------------------------------------------------------
// 归类规则
// ---------------------------------------------------------------------------

/** VM 明确不提供的内置（见 docs/VM_CHARACTERISTICS.md 第 1 节） */
// 2026-11-23：date/clamp/has/isMap/replaceAll 已在 builtins/extras.js 补齐，
// 这里只剩**有意不提供**的文件 IO（VM 沙箱边界，见 builtins/io.js）。
const VM_MISSING_BUILTINS = ['readFile', 'writeFile', 'exists', 'listDir', 'mkdir', 'remove'];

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
/**
 * 异步跑一个子进程，返回 `{status, stdout, stderr, timedOut, error}`。
 *
 * 从 spawnSync 改成异步是为了**并行**（见 JOBS 的说明：瓶颈是进程启动开销，
 * 不是 CPU）。显式 stdio（stdin ignore）：默认三通道全管道在部分环境
 * （ConPTY 沙箱）会 EBUSY。
 */
function runProc(cmd, args, { cwd = ROOT, env = process.env, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ status: null, stdout: '', stderr: '', timedOut: false, error: String(e.code || e.message) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 可能已自行退出 */ }
      finish({ status: null, stdout, stderr, timedOut: true, error: 'ETIMEDOUT' });
    }, timeout);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish({ status: null, stdout, stderr, timedOut: false, error: String(e.code || e.message) }));
    child.on('close', (code) => finish({ status: code, stdout, stderr, timedOut: false, error: '' }));
  });
}

async function runEngine(file, mode) {
  const args = mode === 'vm' ? [CLI, '--vm', file] : [CLI, file];
  const r = await runProc(process.execPath, args, { cwd: ROOT });
  return {
    ok: r.status === 0,
    status: r.status,
    timedOut: r.timedOut,
    stdout: normalizeOutput(r.stdout || ''),
    stderr: r.stderr || '',
    error: r.error || '',
  };
}

/** 去掉 CLI 的模式横幅，只留程序自身输出 */
function normalizeOutput(raw) {
  return raw
    // 原生 exe 在 Windows 文本模式下输出 CRLF，node 输出 LF —— 不归一化会把
    // 每个程序都误报成分歧（实测 test_clc.seed 只差这一个 \r）。
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*\[(General|VM|Web|Agent|Game|Graphics) Mode\]/.test(l))
    .join('\n')
    .trim();
}

/**
 * 「解释器可能缺失、但 CLC / VM 支持」的内置**候选清单**。
 *
 * ⚠️ 2026-11-30 实测：这些名字现在**全部已存在**于解释器（见
 * `notes/language-boundary-verification.md`）。清单保留仅为两处用途：
 *   1) 单元测试 test-diff-classifier.js 的回归夹具；
 *   2) 将来若真出现解释器未注册的内置，分类规则能识别。
 * **不要**把本清单当作「当前缺口」的实时状态——真实缺口用
 * `node tools/probe-interp-builtins.js` 探测。
 *
 * 关键：分类判据必须校验解释器的真实错误（Undefined variable: <name>），
 * 不能只看源码里出现过这些名字，否则会把真回归洗白成 known。
 */
const INTERP_MISSING_BUILTINS = [
  'sum', 'avg',
  'pop', 'shift', 'unshift', 'forEach', 'lastIndexOf', 'withCapacity', 'reserve',
  'replaceAll', 'format', 'int', 'float', 'isMap', 'mkdir', 'remove', 'getEnv', 'setEnv',
  /**
   * 矩阵内置：**只在 VM 与 CLC 运行时里有**（`src/runtime/vm/builtins/matrix.js`），
   * 解释器完全没有。补齐 C 运行时之后这些文件 CLC 能跑、解释器报
   * `Undefined variable: matmul` —— 属预期内的解释器缺口，不能算 clc:divergent。
   */
  'matmul', 'matAdd', 'matSub', 'matScale', 'matTranspose', 'matDet', 'matZeros', 'matIdentity',
];

/**
 * 去掉 SeedLang 的注释，只留代码部分。
 *
 * 用途：`gpu.*` / `win32.*` 的判定不能看注释 —— `cuda_tex_probe.seed` 开头
 * 只是写了「`gpu.tex()` 当纹理采样回来…」，却因此被当成 GUI 程序，
 * 白白套上 `--subsystem windows` 并超时。
 */
function stripSeedComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/**
 * 依赖 `win32.*` / `gpu.*` 的脚本面向 CLC/Win32，解释器侧无这两个命名空间。
 *
 * `gpu.*` 也要算进来：`gpu.begin/camera/light/mesh` 只是 D3D12 前门，
 * 链接期要 `--subsystem windows` 才带 `sl_gpu_*` 运行时（seedthree.seed 这类
 * 纯库文件没有 `win32.`，但一样只能在 GUI 目标里成程序）。
 */
function usesWin32Namespace(source) {
  const code = stripSeedComments(source);
  return /\bwin32\s*\./.test(code) || /\bgpu\s*\./.test(code);
}

function isKnownModuleGap(source, ip, vm) {
  if (!usesWin32Namespace(source)) return false;
  return /Undefined variable:\s*(win32|gpu)\b/.test(ip.stderr + ip.stdout) && vm.ok;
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
  // 2026-11-23：VM 编译期检查后，有意不提供的内置（文件 IO）从"静默 null"变成
  // 明确报错——解释器 ok、VM 失败。这仍是有意沙箱边界，不算真分歧。
  // 关键约束：报错名必须恰好是 VM_MISSING_BUILTINS 里的名字，且源码确实调用了它，
  // 否则不能洗白真 bug（test-diff-classifier.js 有专门用例守住）。
  if (ip.ok && !vm.ok) {
    const names = undefinedNames(vm.stderr + vm.stdout);
    if (names.size > 0 && [...names].every((n) => VM_MISSING_BUILTINS.includes(n)) &&
        [...names].some((n) => new RegExp(`\\b${n}\\s*\\(`).test(source))) {
      return CATEGORY.KNOWN_BUILTIN_GAP;
    }
  }
  return CATEGORY.DIVERGENT;
}

// ---------------------------------------------------------------------------
// CLC 差分（--clc）：解释器(AST)  vs  --compile-c → gcc → 原生 exe
// ---------------------------------------------------------------------------

/**
 * 为什么单独做这一路：
 *   解释器（AST）与 CLC 是**两条独立实现**：前者是语义基准，后者是唯一能产出原生
 *   二进制的路径。两条实现跑同一份源码、比对输出，是最通用的正确性检验手段。
 *   本轮实测：CLC 的真实缺陷大多**不报错**——要么生成编不过的 C，要么静默给出错值
 *   （i32 数组错配、listDir 索引取值、includes 落到数组版却"偶然正确"）。
 *   两类都不会让解释器报错，只有差分能抓住。
 *
 * 为什么**自己调 gcc**，而不是只相信 CLI 的链接结果：
 *   `src/cli/cli_clc_native.ts` 现在会记录每次编译器拒绝并在降级时打印诊断，
 *   `SEED_CLC_STRICT_BUILD=1` 还能让降级直接失败；但 diff 工具显式用同一个 gcc
 *   编译生成的 .c，可以把 build-fail 单独分类，避免编译器回退链的噪声干扰结论。
 */
const CLC_CATEGORY = {
  MATCH: 'clc:match',
  DIVERGENT: 'clc:divergent',
  BUILD_FAIL: 'clc:build-fail',
  COMPILE_FAIL: 'clc:compile-fail',
  UNSUPPORTED: 'clc:unsupported',
  INTERP_BUILTIN_GAP: 'clc:interp-builtin-gap',
  GUI_SKIP: 'clc:gui-skip',
  TIMEOUT: 'clc:timeout',
};

/**
 * CLC 明确不实现的特性（见 ROADMAP「CLC 待实现特性」）。命中即视为预期内，不计失败。
 *
 * ⚠️ **这份清单一旦过宽，就会把真回归"洗白"成预期内** —— 这是本工具最危险的失效模式。
 * 加/留任何一条之前必须**实测** CLC 确实拒绝它。两条历史记录：
 *
 *   - `export <fn|class|let|const>` **已移除（2026-10-15）**。CLC 早就把 `export` 当
 *     **透明标记**（`parseExportStmt` 直接返回内层语句），实测 `export fn` /
 *     `export let` / `export const` / `export class` 四种形式都能编译并正确运行 ——
 *     留着它只会让所有用 export 的语料**跳过 CLC 评估**，真实回归无人发现。
 *   - `import <标识符>` **2026-11-30 收窄**：CLC 现在支持内置命名模块
 *     （`CLC_BUILTIN_MODULES`，当前只有 `math`），`import math` / `import math as m`
 *     都能编译并运行，实测三端输出一致（2 / 3 / 4,true）。但 `import http` 这类
 *     CLC 没有实现的模块**仍然被拒**（报 `module not found`），所以判据按**模块名**
 *     区分，不再一刀切跳过所有命名 import。
 *     `import "./x.seed"` 不受影响（文件 import 一直支持）。
 */
const CLC_UNSUPPORTED = [
  /**
   * `coro` / `async fn` / `await` / `yield` **已移除（2026-11-21）**：
   * CLC 现在支持这些特性（async 同步降级；coro 用 Windows Fiber），
   * 继续把它们列为 unsupported 会让使用这些特性的语料**跳过差分**，
   * 真实回归无人发现 —— 与本文件头部警告的失效模式相同。
   */
];

/**
 * CLC 支持的内置命名模块（与 `src/cli.ts` 的 `CLC_BUILTIN_MODULES` 保持一致）。
 * 新增一个必须同步两处，否则门禁会把"已支持"当"不支持"而跳过差分。
 */
const CLC_BUILTIN_MODULES = new Set(['math']);

function clcUnsupportedReason(source) {
  for (const [re, why] of CLC_UNSUPPORTED) if (re.test(source)) return why;
  // 命名模块 import：白名单外的模块 CLC 没有实现，跳过差分
  const namedImport = /\bimport\s+([A-Za-z_]\w*)/g;
  let m;
  while ((m = namedImport.exec(source)) !== null) {
    if (!CLC_BUILTIN_MODULES.has(m[1])) return 'import';
  }
  return null;
}

/**
 * `win32.*` / `gpu.*` 需要窗口消息循环与 D3D12 运行时，无法在无头环境比对输出
 * —— 只编译（`--subsystem windows`）不运行。
 */
function usesWin32(source) {
  const code = stripSeedComments(source);
  return /\bwin32\s*\./.test(code) || /\bgpu\s*\./.test(code);
}

/**
 * CLC 有一条**有意为之**的约定：程序里没有 `print(...)` 且顶层存在 `result` 变量时，
 * 生成的 main 末尾会自动 `printf("%lld\n", sl_result)`（见 `src/cli.ts` 的 `hasResult`）。
 * 这对应 `tests/seed` 语料的 `// EXPECT:` 约定（runner 在 VM 里直接读 `globals.result`，
 * 见 tests/seed/test-seed-runner.js），解释器侧不打印。
 *
 * 所以比对前要把这一行摘掉，否则整批语料都会被误报成分歧；摘掉的那行另行与
 * `// EXPECT:` 比对 —— 这是额外白送的一重校验。
 */
function sourceHasPrint(source) {
  return /\bprint\s*\(/.test(source);
}
function expectComment(source) {
  const m = source.match(/^\s*\/\/\s*EXPECT:\s*(.+?)\s*$/m);
  return m ? m[1] : null;
}

function classifyClc(source, ip, clc) {
  if (ip.timedOut || clc.timedOut) return CLC_CATEGORY.TIMEOUT;
  if (usesWin32(source)) return CLC_CATEGORY.GUI_SKIP;
  if (clc.stage === 'clc') {
    /**
     * CLC 主动拒绝（未支持特性）→ 预期内，不算失败。
     *
     * 优先按**错误消息**判断，而不是正则猜源码：CLC 自己知道为什么不支持，
     * 消息比启发式可靠得多（如「CLC 不支持嵌套函数定义」）。
     * 源码正则只作为兜底，覆盖那些 CLC 尚未主动拒绝、但仍属已知缺口的写法。
     */
    if (/CLC 不支持/.test(clc.stderr)) return CLC_CATEGORY.UNSUPPORTED;
    return clcUnsupportedReason(source) ? CLC_CATEGORY.UNSUPPORTED : CLC_CATEGORY.COMPILE_FAIL;
  }
  if (clc.stage === 'gcc') return CLC_CATEGORY.BUILD_FAIL;

  /**
   * 解释器缺某内置、CLC 有 —— 属**解释器侧缺口**，预期内。
   *
   * 判据必须看**解释器的真实错误**：仅凭源码里出现 `pop(...)` 就洗白是危险的——
   * 解释器现在已补齐 pop/shift/sum/matmul 等（实测见 probe-interp-builtins.js），
   * 若因别的原因失败也会被旧判据误判成「预期内差异」，把真回归漏掉。
   * 只有明确报 `Undefined variable: <名字>` 且名字在候选清单里，才算已知缺口。
   */
  if (!ip.ok && clc.ok) {
    const missing = undefinedNames(ip.stderr + ip.stdout);
    if (missing.size > 0 && [...missing].every((n) => INTERP_MISSING_BUILTINS.includes(n))) {
      return CLC_CATEGORY.INTERP_BUILTIN_GAP;
    }
  }

  let clcOut = clc.stdout;
  let autoPrinted = null;
  if (!sourceHasPrint(source) && /\bresult\b/.test(source)) {
    const lines = clcOut.split('\n');
    autoPrinted = lines[lines.length - 1];
    clcOut = lines.slice(0, -1).join('\n').trim();
  }

  if (clc.ok === ip.ok && clcOut === ip.stdout) {
    // 顺带核对自动打印出来的 result 是否等于 `// EXPECT:` 声明值（仅比较数字，
    // 避免 bool/null 的格式化差异引入假分歧）。
    const exp = expectComment(source);
    if (exp !== null && autoPrinted !== null && /^-?\d+(\.\d+)?$/.test(exp)) {
      if (Number(autoPrinted) !== Number(exp)) return CLC_CATEGORY.DIVERGENT;
    }
    return CLC_CATEGORY.MATCH;
  }
  return CLC_CATEGORY.DIVERGENT;
}

async function runClc(file, tmpDir, source) {
  const stem = path.basename(file).replace(/[^\w.-]/g, '_');
  const cFile = path.join(tmpDir, stem + '.c');
  const exeFile = path.join(tmpDir, stem + '.exe');
  const gui = usesWin32(source);
  const gcc = resolveGcc();
  const env = envWithCompilerOnPath(gcc);
  const common = { cwd: ROOT, env };

  const clcArgs = [CLI, file, '--compile-c', '-o', cFile];
  if (gui) clcArgs.push('--subsystem', 'windows');
  const c = await runProc(process.execPath, clcArgs, common);
  if (!fs.existsSync(cFile)) {
    return { stage: 'clc', ok: false, status: c.status, stdout: '', stderr: `${c.stdout || ''}${c.stderr || ''}`, timedOut: c.timedOut };
  }

  const linkArgs = gui
    ? ['-O2', '-mwindows', '-municode', '-I', TOOLS_CLC, '-o', exeFile, cFile, RT_SRC,
       '-lm', '-luser32', '-lgdi32', '-lcomdlg32', '-lwinmm', '-ladvapi32', '-lshell32']
    : ['-O2', '-I', TOOLS_CLC, '-o', exeFile, cFile, '-lm', '-ladvapi32', '-lshell32'];
  const l = await runProc(gcc, linkArgs, common);
  if (!fs.existsSync(exeFile)) {
    return { stage: 'gcc', ok: false, status: l.status, stdout: '', stderr: l.stderr || '', timedOut: l.timedOut };
  }

  const r = await runProc(exeFile, [], {
    ...common,
    env: { ...env, SEED_WIN32_AUTOCLOSE: '1', SEED_WIN32_AUTOCLOSE_MS: '1500' },
  });
  return {
    stage: 'run',
    ok: r.status === 0,
    status: r.status,
    timedOut: r.timedOut,
    stdout: normalizeOutput(r.stdout || ''),
    stderr: r.stderr || '',
  };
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

async function main() {
  if (!fs.existsSync(CLI)) {
    console.error('dist/cli.js 不存在 —— 请先运行 `npm run build`');
    process.exit(2);
  }

  let files = resolveTargets();
  if (files.length === 0) {
    console.error('没有找到可比的 .seed 文件');
    process.exit(2);
  }
  if (LIMIT > 0) files = files.slice(0, LIMIT);

  const second = CLC_MODE ? 'CLC 原生（--compile-c → gcc）' : '字节码 VM';
  console.log('='.repeat(78));
  console.log(`  差分测试：默认解释器(AST)  vs  ${second}`);
  console.log(`  ${files.length} 个 .seed 文件，单次超时 ${TIMEOUT_MS}ms，并发 ${JOBS}`);
  if (CLC_MODE) {
    const gcc = resolveGcc();
    console.log(`  gcc: ${gcc}`);
    console.log('  注：显式用 gcc 编译生成的 .c，以便把 build-fail 与运行分歧分开。');
  }
  console.log('='.repeat(78));

  const tmpDir = CLC_MODE ? fs.mkdtempSync(path.join(os.tmpdir(), 'seed-diff-clc-')) : '';
  const rows = new Array(files.length);
  let done = 0;

  const worker = async (file, idx) => {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    let source = '';
    try { source = fs.readFileSync(file, 'utf8'); } catch { /* 忽略读取失败，交给引擎报 */ }
    const ip = await runEngine(file, 'interp');
    if (CLC_MODE) {
      const clc = await runClc(file, tmpDir, source);
      rows[idx] = { rel, category: classifyClc(source, ip, clc), ip, second: clc, source };
    } else {
      const vm = await runEngine(file, 'vm');
      rows[idx] = { rel, category: classify(source, ip, vm), ip, second: vm, source };
    }
    done++;
    // 全量跑要十几分钟，没有进度输出会让人以为卡死。
    if (done % 20 === 0 || done === files.length) {
      process.stderr.write(`  [${done}/${files.length}] ${rows[idx].category}  ${rel}\n`);
    }
  };

  try {
    let next = 0;
    const runners = Array.from({ length: Math.min(JOBS, files.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= files.length) return;
        await worker(files[i], i);
      }
    });
    await Promise.all(runners);
  } finally {
    if (CLC_MODE && tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }
    }
  }

  // ---- 报告 ----
  const counts = {};
  for (const r of rows) counts[r.category] = (counts[r.category] || 0) + 1;

  const interesting = rows.filter((r) => r.category !== (CLC_MODE ? CLC_CATEGORY.MATCH : CATEGORY.MATCH));
  const shown = ONLY_DIVERGENT ? interesting : rows;

  if (VERBOSE) {
    for (const r of shown) {
      console.log(`\n--- ${r.rel}  [${r.category}] ---`);
      console.log(`  解释器: ok=${r.ip.ok} exit=${r.ip.status} out=${JSON.stringify(r.ip.stdout.slice(0, 200))}`);
      console.log(`  第二路: ok=${r.second.ok} exit=${r.second.status} stage=${r.second.stage || '-'} out=${JSON.stringify(r.second.stdout.slice(0, 200))}`);
      if (!r.ip.ok) console.log(`  解释器 err: ${(r.ip.stderr.split('\n').filter(Boolean)[0] || '').slice(0, 140)}`);
      if (!r.second.ok) console.log(`  第二路 err: ${(r.second.stderr.split('\n').filter(Boolean)[0] || '').slice(0, 140)}`);
    }
  } else {
    const hdr = ['file'.padEnd(50), 'class'.padStart(18), 'ip'.padStart(6), 'clc'.padStart(6)].join('');
    console.log('');
    console.log(hdr);
    console.log('-'.repeat(hdr.length));
    for (const r of shown) {
      console.log([
        r.rel.padEnd(50).slice(0, 50),
        r.category.padStart(18),
        String(r.ip.timedOut ? 'T/O' : r.ip.ok ? 'ok' : 'ERR').padStart(6),
        String(r.second.timedOut ? 'T/O' : r.second.ok ? 'ok' : 'ERR').padStart(6),
      ].join(''));
    }
  }

  console.log('');
  console.log('-'.repeat(78));
  for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(v).padStart(4)}  ${k}`);
  }
  console.log('-'.repeat(78));

  const needAttention = CLC_MODE
    ? [CLC_CATEGORY.DIVERGENT, CLC_CATEGORY.BUILD_FAIL, CLC_CATEGORY.COMPILE_FAIL]
    : [CATEGORY.DIVERGENT];
  const flagged = rows.filter((r) => needAttention.includes(r.category));
  const timeouts = rows.filter((r) => r.category === (CLC_MODE ? CLC_CATEGORY.TIMEOUT : CATEGORY.TIMEOUT));

  if (flagged.length === 0 && timeouts.length === 0) {
    console.log(CLC_MODE
      ? '  没有需要关注的分歧（clc:unsupported / gui-skip 为预期内）'
      : '  没有需要关注的分歧（known:* 为已记录的既定差异，非缺陷）');
    process.exit(0);
  }

  if (flagged.length) {
    console.log(`\n  需要关注 (${flagged.length})：不属于已知差异，应逐个人工确认是缺陷还是新差异：`);
    for (const r of flagged) {
      console.log(`    - [${r.category}] ${r.rel}`);
      console.log(`        ip : ok=${r.ip.ok} out=${JSON.stringify(r.ip.stdout.slice(0, 110))}`);
      console.log(`        第二路: ok=${r.second.ok} stage=${r.second.stage || '-'} out=${JSON.stringify(r.second.stdout.slice(0, 110))}`);
      // 优先展示第一条 `error:` —— 首行往往只是 dllimport 之类的 warning，
      // 会让人误以为失败原因是它。
      const errLines = (r.second.stderr || '').split('\n').filter(Boolean);
      const firstErr = errLines.find((l) => /error:/.test(l)) || errLines[0];
      if (firstErr) console.log(`        err: ${firstErr.slice(0, 150)}`);
    }
  }
  if (timeouts.length) {
    console.log(`\n  超时 (${timeouts.length})：${timeouts.map((r) => r.rel).join(', ')}`);
  }
  process.exit(1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(2);
  });
}

// 导出供单元测试直接验证分类规则。
// 分类器一旦过宽，就会把真分歧"洗白"成 known —— 这是本工具最危险的失效模式，
// 因此必须能被独立测试（见 tests/unit/test-diff-classifier.js）。
module.exports = {
  classify,
  CATEGORY,
  normalizeOutput,
  VM_MISSING_BUILTINS,
  INTERP_MISSING_BUILTINS,
  classifyClc,
  clcUnsupportedReason,
  CLC_CATEGORY,
};
