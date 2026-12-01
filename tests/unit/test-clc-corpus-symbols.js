// CLC 全语料符号体检（不依赖任何 C 编译器）
//
// 背景：tools/clc/sl_runtime.h 里从未定义过 `sl_exit`，而 CLC 把 `exit(n)` 降低为
// `sl_exit(n)`。于是 examples/ 与 selfhost/ 下所有使用 exit() 的程序经 --compile-c
// 生成的 C 都无法链接——包括自举链路的 clc_cli.seed / clc_cli_full.seed，
// 也就是"自己编译自己"是断的，且只在链接期以硬错误暴露。
//
// 单点测试（test-clc-symbols.js）只覆盖构造出的最小用例；本测试把**仓库里的每一份
// .seed** 都过一遍完整生成路径，守住"生成物只引用真实存在的符号"这条契约。
//
// 之所以不调用 C 编译器：本机 gcc 不可用、tcc 对少数复杂用例有自身限制（会误报）。
// 符号级校验可在任何环境稳定运行，且正是本次缺陷所在的层面。
// 编译器可用时（SEED_CORPUS_CC=1）额外做一次真实编译交叉验证。

const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const cli = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));

console.log('='.repeat(60));
console.log('  CLC Corpus Symbol Tests (no C compiler required)');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const result = fn();
        if (result === true || result === undefined) {
            console.log(`[PASS] ${name}`);
            passed++;
        } else {
            console.log(`[FAIL] ${name}: ${result}`);
            failed++;
        }
    } catch (error) {
        console.log(`[FAIL] ${name}: ${error.message}`);
        failed++;
    }
}

const ROOT = path.join(__dirname, '..', '..');
const RUNTIME = fs.readFileSync(path.join(ROOT, 'tools', 'clc', 'sl_runtime.h'), 'utf8');

/**
 * 链接期运行时模块（与生成物分开编译、最后一起链进去）。
 * 这些文件里的函数**确实存在**，只是不在 sl_runtime.h 里：
 *   - sl_win32_rt.c  : Win32 GUI 后端（win32.* 的实现体）
 *   - sl_gpu_rt.c    : D3D12 渲染后端（gpu.* 的实现体）
 * 判「符号是否存在」时必须把它们算进 runtime，否则会把「在另一个编译单元里」误判成「缺失」。
 * 注意：`RUNTIME` 本身仍只用于 splitUserCode 定位内嵌头，不能混入别的文件。
 */
const RUNTIME_EXTRA = ['sl_win32_rt.c', 'sl_gpu_rt.c']
    .map((name) => {
        const p = path.join(ROOT, 'tools', 'clc', name);
        return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    })
    .join('\n');

// runtime 内部全局对象：由匿名 struct（`} sl_gpu;`）或非常规类型（`static jmp_buf sl_catch_buf[64];`）
// 定义，形态检查无法通用识别；已逐个核实存在，列入白名单。
const RUNTIME_INTERNAL_GLOBALS = new Set(['sl_catch_buf', 'sl_gpu', 'sl_gpu_pool', 'sl_cuda']);

/**
 * 已知且**有正当理由**的未解析符号，逐条说明原因。
 * 加入这里必须是经过核实的判断，不是为了让测试变绿。
 */
const KNOWN_UNRESOLVED = new Map([
    ['selfhost/clc/clc_cli.seed:sl_compileToC',
        'clc_cli.seed 调用的是 CLC 的 `compileToC` 内置，而该内置并不在 --compile-c 的能力集内' +
        '（它属于 SeedLang→C 编译器本身，不是 SeedLang→C 的运行时）。因此这份 seed 只能由 ' +
        'clc.seed（自举）编译，不能由 --compile-c 编译，属于设计边界而非缺陷。'],
]);

function stripCComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/**
 * 去掉 C 字符串/字符字面量。
 * 必要步骤：CLC 自举程序本身会**构造 C 源码字符串**（例如
 * `sl_code = sl_strcat_inplace(sl_code, "#define abs sl_abs\n")`），
 * 不剥离字面量就会把生成器要输出的名字误判成"引用了不存在的符号"。
 */
function stripCLiterals(src) {
    return src
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''");
}

/** 同时剥离注释与字面量，只保留真正的代码 token */
function stripToCode(src) {
    return stripCLiterals(stripCComments(src));
}

function runtimeProvides(runtimeText, sym) {
    if (RUNTIME_INTERNAL_GLOBALS.has(sym)) return true;
    const code = stripToCode(runtimeText);
    const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [
        new RegExp(`#\\s*define\\s+${esc}\\b`),
        new RegExp(`(?:^|[^A-Za-z0-9_])${esc}\\s*\\(`, 'm'),
        new RegExp(`\\b(?:long long|double|int|char|void|SlValue|SlArray|SlMap|unsigned|jmp_buf)\\b[^;\\n]*[^A-Za-z0-9_]${esc}\\b\\s*(?:=|;|\\[)`),
    ].some((p) => p.test(code));
}

/**
 * 生成物引用了、但既非 runtime 提供、又非生成器自身定义的 sl_<小写> 符号。
 *
 * 生成物的结构是确定的：`前导(#include 等) + 逐字内嵌的 sl_runtime.h + 用户代码`
 * （已实测：runtime 头逐字出现，其后即用户代码）。因此先按该结构切出**用户代码**，
 * 只在用户代码里判定，避免被内嵌 runtime 干扰。
 *
 * 用户代码里：
 *   - 用户函数/变量由生成器加 sl_ 前缀输出（`char* sl_gCStmt(...) {`、`char* sl_source;`），算已定义；
 *   - 形参名（`(char* sl_tp)`）会出现在签名与调用里，靠"定义形态"识别即可排除；
 *   - 只有真的没有任何定义、也不在 runtime 里的符号才是缺陷（`sl_exit` 就是这一类）。
 */
function splitUserCode(cCode, runtimeText) {
    const code = cCode.replace(/\r\n/g, '\n');
    const rt = runtimeText.replace(/\r\n/g, '\n');
    const firstLine = rt.split('\n')[0];
    const start = code.indexOf(firstLine);
    if (start < 0) return null; // 内嵌 runtime 未找到，无法切分
    return code.slice(start + rt.length);
}

function findMissingSymbols(cCode, runtimeText) {
    const userCode = stripToCode(splitUserCode(cCode, runtimeText) || cCode);

    // 收集用户代码里"定义形态"的 sl_* 名字。
    // 生成器输出的形态很规整：一行以**类型**开头、以 '{' 或 ';' 结尾。
    // 类型不限于内建：SeedLang 的 class 会生成 `SlMob*` / `SlPlayer*` 这类类型名，
    // 所以按"行首是类型标识符"判定，而不是枚举类型表。
    // 关键：行首那个标识符**不能**是 sl_ 开头，否则裸调用 `sl_exit(1);` 会被误判成声明
    // （self-check 抓到过这个回归）。
    const DECL_HEAD = /^\s*(?:static\s+)?(?:inline\s+)?(?:const\s+)?(?!sl_)[A-Za-z_]\w*\s*\**\s*/;
    const defined = new Set();
    for (const raw of userCode.split('\n')) {
        const t = raw.trim();
        if (!t) continue;
        if (/^#\s*define\s+(sl_[A-Za-z0-9_]+)/.test(t)) {
            defined.add(/^#\s*define\s+(sl_[A-Za-z0-9_]+)/.exec(t)[1]);
            continue;
        }
        const looksLikeDecl = DECL_HEAD.test(t) && /[{;]\s*$/.test(t) && /\bsl_[A-Za-z0-9_]+/.test(t);
        if (!looksLikeDecl) continue;
        // 声明行里出现的所有 sl_* 名字都算已定义或用到的形参/局部名：
        // 定义名在类型之后，形参名在括号内，两者都在这一行里，登记即可。
        for (const nm of t.match(/\b(sl_[A-Za-z0-9_]+)/g) || []) defined.add(nm);
        const paren = t.match(/\(([^()]*)\)/);
        if (paren) {
            for (const nm of paren[1].match(/\b(sl_[A-Za-z0-9_]+)/g) || []) defined.add(nm);
        }
    }

    const refs = new Set();
    const re = /\b(sl_[a-z][A-Za-z0-9_]*)\b/g;
    let m;
    while ((m = re.exec(userCode)) !== null) refs.add(m[1].replace(/_+$/, ''));

    return [...refs].filter((s) => !defined.has(s) && !runtimeProvides(runtimeText, s) &&
        !runtimeProvides(RUNTIME_EXTRA, s));
}

function collectSeeds(dir, acc = []) {
    if (!fs.existsSync(dir)) return acc;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name === 'node_modules' || e.name === 'target') continue;
            // examples/browser 是解释器/VM 专用的 Agent 种子（cap(...) 能力调用
            // 需要 AST 解释器的运行时注册，CLC 静态分发按设计直接报错拒绝），
            // 不属于"应能编译到 C"的语料，跳过。
            if (e.name === 'browser' && dir.includes('examples')) continue;
            collectSeeds(p, acc);
        } else if (e.name.endsWith('.seed')) {
            acc.push(p);
        }
    }
    return acc;
}

const allSeeds = [
    ...collectSeeds(path.join(ROOT, 'examples')),
    ...collectSeeds(path.join(ROOT, 'selfhost')),
];

// CI 只验证提交后的语料，避免本机未跟踪的实验种子改变门禁结果。
// 本地仍默认扫描全部 .seed；可用 --tracked-only 或环境变量复现 CI 口径。
const trackedOnly = process.argv.includes('--tracked-only') || process.env.SEED_CORPUS_TRACKED_ONLY === '1';
let SEEDS = allSeeds;
if (trackedOnly) {
    const output = execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--', 'examples', 'selfhost'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tracked = new Set(output.split('\0')
        .filter(f => f.endsWith('.seed'))
        .map(f => path.resolve(ROOT, f)));
    SEEDS = allSeeds.filter(f => tracked.has(path.resolve(f)));
    console.log(`       [tracked-only: ${SEEDS.length}/${allSeeds.length} seed files]`);
}

test('corpus is discoverable', () => {
    if (SEEDS.length === 0) return 'no .seed files found under examples/ or selfhost/';
    console.log(`       (${SEEDS.length} seed files)`);
    return true;
});

test('every seed compiles to C without throwing', () => {
    const failures = [];
    for (const f of SEEDS) {
        try {
            const c = cli.compileToC(fs.readFileSync(f, 'utf8'), { sourcePath: f });
            if (!c || typeof c !== 'string' || c.length < 1000) {
                failures.push(`${path.relative(ROOT, f)}: suspicious output (${c ? c.length : 0} bytes)`);
            }
        } catch (e) {
            failures.push(`${path.relative(ROOT, f)}: ${String(e.message).split('\n')[0]}`);
        }
    }
    if (failures.length) return failures.join(' | ');
    return true;
});

test('no seed emits a reference to a symbol missing from the runtime', () => {
    const failures = [];
    for (const f of SEEDS) {
        let c;
        try {
            c = cli.compileToC(fs.readFileSync(f, 'utf8'), { sourcePath: f });
        } catch (e) {
            continue; // 由上一条测试报告
        }
        const rel = path.relative(ROOT, f).replace(/\\/g, '/');
        const missing = findMissingSymbols(c, RUNTIME)
            .filter((s) => !KNOWN_UNRESOLVED.has(`${rel}:${s}`));
        if (missing.length) {
            failures.push(`${rel} -> ${missing.join(', ')}`);
        }
    }
    if (failures.length) {
        return `generated C references undefined symbols:\n       ${failures.join('\n       ')}`;
    }
    return true;
});

test('the bootstrap entry seeds specifically do not reference undefined symbols', () => {
    // 自举链路是最关键的用例，单独再断言一次，避免语料扫描被跳过时静默失守
    const boot = [
        'selfhost/clc/clc_cli.seed',
        'selfhost/clc/clc_cli_full.seed',
        'selfhost/clc/clc.seed',
    ];
    const problems = [];
    for (const rel of boot) {
        const f = path.join(ROOT, rel);
        if (!fs.existsSync(f)) { problems.push(`${rel}: missing`); continue; }
        const missing = findMissingSymbols(cli.compileToC(fs.readFileSync(f, 'utf8'), { sourcePath: f }), RUNTIME)
            .filter((s) => !KNOWN_UNRESOLVED.has(`${rel}:${s}`));
        if (missing.length) problems.push(`${rel}: ${missing.join(', ')}`);
    }
    if (problems.length) return problems.join(' | ');
    return true;
});

test('guard self-check: corpus check fails when sl_exit is removed', () => {
    // 保证上面几条断言不是恒真的：把 runtime 里的定义去掉，必须能报出来
    const removed = RUNTIME.replace(/static long long sl_exit\(long long code\) \{[\s\S]*?\n\}/, '/* removed */');
    if (removed === RUNTIME) return 'self-check setup failed: sl_exit definition not found';
    const f = path.join(ROOT, 'selfhost', 'clc', 'clc_cli_full.seed');
    const missing = findMissingSymbols(cli.compileToC(fs.readFileSync(f, 'utf8'), { sourcePath: f }), removed);
    if (!missing.includes('sl_exit')) {
        return `guard failed to flag sl_exit (got: ${missing.join(', ') || 'none'})`;
    }
    return true;
});

// 可选：编译器可用时做真实编译交叉验证（默认关闭，避免把环境限制当成缺陷）
if (process.env.SEED_CORPUS_CC === '1') {
    test('cross-check: generated C compiles with the available C compiler', () => {
        const { resolveGcc, isUsableGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc.js'));
        const cc = resolveGcc();
        if (!isUsableGcc(cc)) return 'SEED_CORPUS_CC=1 but no usable C compiler found';
        const ccPath = String(cc).replace(/^"|"$/g, '');
        const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'clc-corpus-'));
        const failures = [];
        // 自举入口 seed 调用 compileToC 等「编译器自身」的内置，--compile-c 的
        // 能力集刻意不含它们（见 KNOWN_UNRESOLVED 的逐条说明）：这些文件只能由
        // clc.seed 自举链编译，gcc 语法检查对它们不适用，跳过而不是硬造声明。
        const CC_SKIP = new Set(['selfhost/clc/clc_cli.seed', 'selfhost/clc/clc_cli_full.seed']);
        try {
            for (const f of SEEDS) {
                const rel = path.relative(ROOT, f).replace(/\\/g, '/');
                if (CC_SKIP.has(rel)) continue;
                const cFile = path.join(tmp, path.basename(f) + '.c');
                // win32.*/gpu.* 的 extern 声明只在 clcSubsystem==='windows' 时发射
                // （cli.ts 的 clcWinGui 分支）。不传 subsystem 时生成的是控制台 C，
                // GUI 符号全部隐式声明 → gcc 14+ 当错误。语料里 GUI 示例必须按
                // GUI 子系统编译才符合真实使用方式（--compile-c --subsystem windows）。
                const src = fs.readFileSync(f, 'utf8');
                const isGui = /\b(win32|gpu)\s*\./.test(src);
                /**
                 * GUI（Win32 / GPU）示例在非 Windows 上**没有可检查的意义**：
                 * `sl_win32_*` / `sl_gpu_*` 的实现体是 `sl_win32_rt.c` / `sl_gpu_rt.c`，
                 * 而它们的全局量（`sl_win32_fb_w` 等）只在 Windows 后端里定义。
                 * 在 Linux 上 `-fsyntax-only` 会一路报 "undeclared / implicit declaration"，
                 * 但这既不说明生成代码有问题，也不代表这些示例能在 Linux 上跑。
                 * 跳过它们，别把平台差异记成语料缺陷。
                 */
                if (isGui && process.platform !== 'win32') continue;
                fs.writeFileSync(cFile, cli.compileToC(src, { sourcePath: f, ...(isGui ? { clcSubsystem: 'windows' } : {}) }), 'utf8');
                /**
                 * 与真实构建路径同一组宽容参数（见 tools/verify-clc-fixedpoint.js 的 RELAX）。
                 *
                 * 注意 `-w` **压不住**这里的问题：GCC 14 起
                 * `-Wincompatible-pointer-types` 与 `-Wimplicit-function-declaration`
                 * 都是**错误**而非警告，必须用 `-Wno-error=` 降级。实测：
                 *   无参数 → 5 条错误；只加 `-w` → 仍是 5 条；`-Wno-error=*` → 2 条。
                 * 剩下 2 条是真正的代码生成缺陷（`sl_isNaN` 收到 `SlValue` 而形参是
                 * `double`，与不动点门禁里 `sl_set_toArray` 那类"装箱值当标量/指针用"同源），
                 * **不是参数问题，别再用参数去盖**。
                 */
                const RELAX = ['-w', '-Wno-int-conversion', '-Wno-incompatible-pointer-types',
                    '-Wno-int-to-pointer-cast', '-Wno-pointer-to-int-cast',
                    '-Wno-error=implicit-function-declaration',
                    '-Wno-error=incompatible-pointer-types',
                    '-Wno-error=int-conversion'];
                // 显式 stdio（stdin ignore）+ 编译器目录入 PATH：否则沙箱里 EBUSY、
                // MSYS2 上 cc1 静默失败，会把环境限制当成语料缺陷。
                const r = spawnSync(ccPath, ['-fsyntax-only', ...RELAX, '-I', ROOT, '-I', path.join(ROOT, 'tools', 'clc'), cFile], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'], env: envWithCompilerOnPath(ccPath) });
                if (r.status !== 0) {
                    const msg = ((r.stderr || '') + (r.stdout || '')).split('\n').filter((l) => /error/.test(l))[0] || 'unknown';
                    failures.push(`${path.relative(ROOT, f)}: ${msg.slice(0, 100)}`);
                }
            }
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
        if (failures.length) return failures.join(' | ');
        return true;
    });
} else {
    console.log('[SKIP] compiler cross-check (set SEED_CORPUS_CC=1 to enable)');
}

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
