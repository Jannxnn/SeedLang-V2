/**
 * CLC (compileToC) 输出测试
 *
 * ⚠️ 资源与副作用说明（改这个文件前请先读）
 *
 * 本文件含 **101 处**"生成 C → 调本机 C 编译器编译 → 运行产物"的测试。
 * 也就是说：只要本机 C 编译器可用，跑一次就会产生**上百次编译器进程启动**
 * （每次 gcc 还会拉起 cc1 / as / ld），并**运行上百个生成的可执行文件**。
 *
 * 因此请遵守以下约束，避免把开发机拖慢或产生可见干扰：
 *
 *   1. **不要在这个文件里构建/运行 GUI 程序**（见文件末尾 Win32 GUI 测试的说明）。
 *   2. 单个编译/运行都已设 timeout，勿去掉；新增同类测试必须同样设 timeout。
 *   3. 若需大批量调用，请显式降级或分批，不要默认堆到一次运行里。
 *
 * 环境开关：
 *   CLC_OPT=O1|O2|O3          编译优化档位（默认 -O0，最快）
 *   SEED_CLC_WIN32_GUI_TEST=1 显式启用会弹窗的 Win32 GUI 测试（默认跳过）
 *   CLC_MAX_GC_RUNS=<n>       限制真正执行编译的用例数（用于在慢机器上限流）
 */
/**
 * ⚠️ **一律用 `execFileSync`，不要用 `execSync`**。
 *
 * `execSync` 在 Windows 上要经 `cmd.exe`，而本机（ConPTY 沙箱）**间歇性地连 cmd.exe 都
 * spawn 不出来** —— 报 `spawnSync C:\WINDOWS\system32\cmd.exe EBUSY`，
 * 于是**上百个用例成片假失败**（实测：118 条里 102 条全是这个错，一条断言都没跑到）。
 * `tools/scan-clc-errors.js` 早为同一原因改用异步 spawn；这里用 `execFileSync` 直连
 * gcc/exe，根本不创建 shell，问题消失。stdio 也显式写 `['ignore','pipe','pipe']`
 * —— 三通道全管道同样会 EBUSY。
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

console.log('='.repeat(60));
console.log('  CLC (compileToC) Output Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;
let skipped = 0;

/**
 * Sentinel returned by compiler-dependent helpers when no usable C compiler exists.
 * The assert* helpers unwrap it into an exception so a SKIP propagates out of nested
 * test bodies instead of leaking into string operations inside them.
 */
const SKIP = Symbol('skip');

function skipIfUnavailable(value) {
    if (value === SKIP) throw SKIP;
    return value;
}

/** Read the captured stdout of a compiled SeedLang program as trimmed lines. */
function outputLines(output) {
    return skipIfUnavailable(output).split('\n').map((l) => l.trim()).filter(Boolean);
}

/** Assert one line of compiled-program stdout. Returns an error string, or nothing when OK. */
function assertLine(output, index, expected, label) {
    const lines = outputLines(output);
    if (lines[index] !== expected) {
        return `${label || `line ${index}`}: expected ${expected} got ${lines[index]}`;
    }
}

function test(name, fn) {
    try {
        const result = fn();
        if (result === SKIP) {
            console.log(`  [SKIP] ${name}`);
            skipped++;
        } else if (result === true || result === undefined) {
            console.log(`  [OK] ${name}`);
            passed++;
        } else {
            console.log(`  [FAIL] ${name}: ${result}`);
            failed++;
        }
    } catch (e) {
        if (e === SKIP) {
            console.log(`  [SKIP] ${name}`);
            skipped++;
            return;
        }
        console.log(`  [FAIL] ${name}: ${e.message}`);
        failed++;
    }
}

const { resolveGcc, envWithCompilerOnPath } = require(path.join(__dirname, '..', '..', 'tools', 'resolve-gcc.js'));
function resolveTestGcc() {
    const g = resolveGcc();
    return g ? g.replace(/^"|"$/g, '') : null;
}
const GCC = resolveTestGcc();
/**
 * gcc 所在目录必须排在 PATH 前面。否则在 Windows/MinGW 上会出问题：
 * `gcc.exe` 自身能跑（--version 正常），但它拉起的 `cc1.exe` 还需要
 * libgmp/libisl/libmpc/libmpfr/libzstd，这些 DLL 只在编译器自己的 bin 目录里，
 * 该目录默认不在 PATH 上 —— 于是编译**静默失败**（退出码 1、无诊断输出），
 * 看起来像"工具链损坏"。把目录注入 PATH 即可修复。
 */
const GCC_ENV = envWithCompilerOnPath(GCC);
const TMPDIR = path.join(__dirname, '_clc_tmp');
if (!fs.existsSync(TMPDIR)) fs.mkdirSync(TMPDIR, { recursive: true });

/**
 * Compiler-dependent tests must SKIP (not FAIL) when no usable C compiler is present,
 * matching tests/bootstrap/test-clc-bootstrap.js. A compiler that is present but cannot
 * build even a hello-world — e.g. a broken MinGW install — counts as unusable, otherwise
 * an environment problem masquerades as ~100 CLC regressions in the `--full` tier.
 */
function probeCCompiler() {
    if (!GCC) return 'no C compiler found on PATH (set SEED_GCC or CC)';
    const src = path.join(TMPDIR, 'probe_hello.c');
    const exe = path.join(TMPDIR, 'probe_hello.exe');
    try {
        fs.writeFileSync(src, '#include <stdio.h>\nint main(void){ printf("ok"); return 0; }\n');
        // 显式 stdio（stdin ignore）：默认三通道全管道在部分环境（ConPTY 沙箱）会 EBUSY，
        // 会让探测误判"编译器坏了"，进而把上百个 CLC 用例全部静默 SKIP。
        execFileSync(GCC, ['-O0', '-o', exe, src], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const out = execFileSync(exe, [], { encoding: 'utf-8', timeout: 15000, env: GCC_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        if (out !== 'ok') return `C compiler produced no output when running a hello-world`;
        return null;
    } catch (e) {
        const detail = String((e && (e.stderr || e.message)) || e).split('\n')[0].slice(0, 160);
        return `C compiler "${GCC}" is present but cannot build a hello-world: ${detail}`;
    } finally {
        try { fs.unlinkSync(src); } catch (e) {}
        try { fs.unlinkSync(exe); } catch (e) {}
    }
}

const COMPILER_SKIP_REASON = probeCCompiler();
if (COMPILER_SKIP_REASON) {
    console.log(`  [SKIP-NOTE] Compiler-dependent tests will be skipped: ${COMPILER_SKIP_REASON}\n`);
}

let _cli = null;
function getCli() {
    if (!_cli) _cli = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));
    return _cli;
}

/**
 * 真正执行"编译 + 运行"的用例计数，用于限流。
 * 本文件有 101 处此类测试，每处都会启动一次 C 编译器（gcc 还会再拉起 cc1/as/ld）
 * 并运行一个可执行文件。在慢机器或需要控制负载时，用 CLC_MAX_GC_RUNS 设上限，
 * 超出的用例按 SKIP 处理（而不是失败）——避免"为了跑测试把机器拖慢"。
 *
 * 默认 0 = 不限制（保持原有覆盖面），需要限流时显式设置。
 */
const MAX_GC_RUNS = parseInt(process.env.CLC_MAX_GC_RUNS || '0', 10) || 0;
let gcRuns = 0;

function compileAndRun(seedCode, testId) {
    const cFile = path.join(TMPDIR, `test_${testId}.c`);
    const exeFile = path.join(TMPDIR, `test_${testId}.exe`);
    if (COMPILER_SKIP_REASON) return SKIP;
    if (MAX_GC_RUNS > 0 && gcRuns >= MAX_GC_RUNS) return SKIP;
    gcRuns++;
    try {
        const cli = getCli();
        const cCode = cli.compileToC(seedCode);
        fs.writeFileSync(cFile, cCode);
        const optLevel = process.env.CLC_OPT || '-O0';
        execFileSync(GCC, [optLevel, '-o', exeFile, cFile, '-lm'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, env: GCC_ENV });
        const output = execFileSync(exeFile, [], { encoding: 'utf-8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        return output;
    } finally {
        try { fs.unlinkSync(cFile); } catch (e) {}
        try { fs.unlinkSync(exeFile); } catch (e) {}
    }
}

let testId = 0;

const CLC_REGRESSION_SEED_DIR = path.join(__dirname, 'clc_regression');
function compileAndRunSeedFile(filename) {
    const abs = path.join(CLC_REGRESSION_SEED_DIR, filename);
    if (!fs.existsSync(abs)) throw new Error(`missing CLC regression seed: ${abs}`);
    const source = fs.readFileSync(abs, 'utf8');
    return compileAndRun(source, ++testId);
}

test('math builtins: abs/min/max/round/pow/floor/ceil', () => {
    const output = compileAndRun(`
print(abs(-42))
print(min(3 7))
print(max(3 7))
print(round(3.6))
print(pow(2 10))
print(floor(3.9))
print(ceil(3.2))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '42') return `abs: expected 42 got ${lines[0]}`;
    if (lines[1] !== '3') return `min: expected 3 got ${lines[1]}`;
    if (lines[2] !== '7') return `max: expected 7 got ${lines[2]}`;
    if (lines[3] !== '4') return `round: expected 4 got ${lines[3]}`;
    if (lines[4] !== '1024') return `pow: expected 1024 got ${lines[4]}`;
    if (lines[5] !== '3') return `floor: expected 3 got ${lines[5]}`;
    if (lines[6] !== '4') return `ceil: expected 4 got ${lines[6]}`;
});

test('CLC: pow with double base must not be truncated to long long', () => {
    /**
     * 回归：`pow` 的代码生成曾无条件写 `(long long)pow(a, b)`，而类型推断
     * （exprType / localExprType 都是"首实参 double ⇒ double"）判定结果是
     * double。于是变量按 double 声明、表达式却已经被截断：
     * `pow(0.1, 3.0)` 得 0，`pow(nh, 48.0)` 得 0 —— 幂运算静默失效。
     * 路径追踪的塑料高光和色调映射 gamma 都踩过。
     */
    const src = `
x = 0.5
p = pow(x 3.0)
print(p)
q = pow(2 10)
print(q)
`;
    const output = compileAndRun(src, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '0.125') return `pow(double base): expected 0.125 got ${lines[0]}`;
    if (lines[1] !== '1024') return `pow(int base): expected 1024 got ${lines[1]}`;

    const c = getCli().compileToC(`x = 0.5\np = pow(x 3.0)\nprint(p)`, { clcSubsystem: 'windows' });
    if (/\(long long\)pow\(/.test(c)) {
        return 'pow with a double base still emitted a (long long) cast';
    }
});

test('CLC: random(lo hi) on array slot uses sl_arr_set_int not sl_arr_set_dbl', () => {
    const cli = getCli();
    const c = cli.compileToC(
        `enemyX = []
enemyX[0] = 100
i = 0
dr = 0 - 1
enemyX[i] = enemyX[i] + random(dr 1)
print(enemyX[0])`,
        { clcSubsystem: 'windows' }
    );
    if (c.includes('sl_arr_set_dbl(sl_enemyX')) {
        return 'enemyX[i] += random(...) must not promote array to double (breaks Win32 games)';
    }
    if (!c.includes('sl_arr_set_int(sl_enemyX')) return 'expected sl_arr_set_int for enemyX';
});

test('CLC runtime: arr[i]= upgrades U8 storage when value > 255', () => {
    const output = compileAndRun(
        `
arr = []
arr[0] = 400
print(arr[0])
`,
        ++testId
    );
    const lines = outputLines(output);
    if (lines[0] !== '400') return `expected 400 (empty [] starts as U8; old sl_arr_set_int truncated), got ${lines[0]}`;
});

test('builtin random: two-arg inclusive range', () => {
    const output = compileAndRun(`
ok = 1
i = 0
while i < 200 {
    x = random(50 590)
    if x < 50 || x > 590 { ok = 0 }
    y = random(1 100)
    if y < 1 || y > 100 { ok = 0 }
    i = i + 1
}
print(ok)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '1') return `expected all samples in [lo,hi], got ok=${lines[0]}`;
});

test('array builtins: len/sum/indexOf/includes/sort/reverse', () => {
    const output = compileAndRun(`
arr = [5 3 8 1 9 2]
print(len(arr))
print(sum(arr))
print(indexOf(arr 8))
print(includes(arr 3))
print(includes(arr 4))
sorted = sort(arr)
print(sorted[0])
print(sorted[5])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '6') return `len: expected 6 got ${lines[0]}`;
    if (lines[1] !== '28') return `sum: expected 28 got ${lines[1]}`;
    if (lines[2] !== '2') return `indexOf: expected 2 got ${lines[2]}`;
    if (lines[3] !== 'true') return `includes(3): expected true got ${lines[3]}`;
    if (lines[4] !== 'false') return `includes(4): expected false got ${lines[4]}`;
    if (lines[5] !== '1') return `sorted[0]: expected 1 got ${lines[5]}`;
    if (lines[6] !== '9') return `sorted[5]: expected 9 got ${lines[6]}`;
});

test('array builtins: range/pop/push', () => {
    const output = compileAndRun(`
r = range(5)
print(r[0])
print(r[4])
arr = [10 20 30]
p = pop(arr)
print(p)
push(arr 40)
print(arr[2])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '0') return `range[0]: expected 0 got ${lines[0]}`;
    if (lines[1] !== '4') return `range[4]: expected 4 got ${lines[1]}`;
    if (lines[2] !== '30') return `pop: expected 30 got ${lines[2]}`;
    if (lines[3] !== '40') return `push: expected 40 got ${lines[3]}`;
});

test('string builtins: upper/lower/trim/replace/substring', () => {
    const output = compileAndRun(`
print(upper("hello"))
print(lower("WORLD"))
print(trim("  hi  "))
print(replace("cat dog cat" "cat" "fish"))
print(substring("abcdef" 2 5))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'HELLO') return `upper: expected HELLO got ${lines[0]}`;
    if (lines[1] !== 'world') return `lower: expected world got ${lines[1]}`;
    if (lines[2] !== 'hi') return `trim: expected hi got ${lines[2]}`;
    if (lines[3] !== 'fish dog fish') return `replace: expected 'fish dog fish' got '${lines[3]}'`;
    if (lines[4] !== 'cde') return `substring: expected cde got ${lines[4]}`;
});

test('string builtins: UTF-16 index semantics (CJK)', () => {
    /* 字符串索引类内建必须按 UTF-16 code unit 计（与解释器/JS 一致）。
       回归点：len 按 code unit、charAt/substring/indexOf 却按 UTF-8 字节，
       含中文时 `while j < len(s) { t += charAt(s, j) }` 会截断/错位。 */
    const output = compileAndRun(`
s = "a中b"
print(len(s))
print(charAt(s 1))
print(substring(s 1 2))
print(indexOf(s "中"))
print(s.length)
print(padStart("中" 3 "-"))
t = ""
j = 0
while j < len(s) {
  t = t + charAt(s j)
  j = j + 1
}
print(t == s)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '3') return `len: expected 3 got ${lines[0]}`;
    if (lines[1] !== '中') return `charAt: expected 中 got ${lines[1]}`;
    if (lines[2] !== '中') return `substring: expected 中 got ${lines[2]}`;
    if (lines[3] !== '1') return `indexOf: expected 1 got ${lines[3]}`;
    if (lines[4] !== '3') return `length: expected 3 got ${lines[4]}`;
    if (lines[5] !== '--中') return `padStart: expected --中 got ${lines[5]}`;
    if (lines[6] !== 'true') return `roundtrip: expected true got ${lines[6]}`;
});

test('string builtins: startsWith/endsWith/repeat/len', () => {
    const output = compileAndRun(`
print(startsWith("hello" "he"))
print(endsWith("hello" "lo"))
print(repeat("ab" 3))
print(len("hello"))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'true') return `startsWith: expected true got ${lines[0]}`;
    if (lines[1] !== 'true') return `endsWith: expected true got ${lines[1]}`;
    if (lines[2] !== 'ababab') return `repeat: expected ababab got ${lines[2]}`;
    if (lines[3] !== '5') return `len: expected 5 got ${lines[3]}`;
});

test('type/conversion: toString/str/parseInt/parseFloat', () => {
    const output = compileAndRun(`
print(toString(42))
print(str(42))
print(parseInt("123"))
print(parseFloat("3.14") > 3.0)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '42') return `toString: expected 42 got ${lines[0]}`;
    if (lines[1] !== '42') return `str: expected 42 got ${lines[1]}`;
    if (lines[2] !== '123') return `parseInt: expected 123 got ${lines[2]}`;
});

test('for-in with array', () => {
    const output = compileAndRun(`
arr = [10 20 30 40 50]
total = 0
for x in arr {
    total = total + x
}
print(total)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '150') return `expected 150 got ${lines[0]}`;
});

test('for-in with range()', () => {
    const output = compileAndRun(`
s = 0
for i in range(5) {
    s = s + i
}
print(s)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `expected 10 got ${lines[0]}`;
});

test('for(;;) loop', () => {
    const output = compileAndRun(`
s = 0
for (i = 0; i < 10; i = i + 1) {
    s = s + i
}
print(s)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '45') return `expected 45 got ${lines[0]}`;
});

test('class with constructor and methods', () => {
    const output = compileAndRun(`
class Point {
    init(x y) {
        this.x = x
        this.y = y
    }
    sumSquare() {
        return this.x * this.x + this.y * this.y
    }
}
p = Point(3 4)
print(p.sumSquare())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '25') return `expected 25 got ${lines[0]}`;
});

test('class inheritance', () => {
    const output = compileAndRun(`
class Animal {
    init(name) {
        this.name = name
    }
    speak() {
        return this.name + " speaks"
    }
}
class Dog extends Animal {
    init(name breed) {
        super(name)
        this.breed = breed
    }
}
d = Dog("Rex" "Lab")
print(d.name)
print(d.breed)
print(d.speak())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'Rex') return `name: expected Rex got ${lines[0]}`;
    if (lines[1] !== 'Lab') return `breed: expected Lab got ${lines[1]}`;
    if (lines[2] !== 'Rex speaks') return `speak: expected 'Rex speaks' got '${lines[2]}'`;
});

test('class method override', () => {
    const output = compileAndRun(`
class Shape {
    init(name) {
        this.name = name
    }
    describe() {
        return this.name
    }
}
class Circle extends Shape {
    init(name radius) {
        this.name = name
        this.radius = radius
    }
    describe() {
        return this.name + " r=" + this.radius
    }
}
c = Circle("Sun" 5)
print(c.describe())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'Sun r=5') return `expected 'Sun r=5' got '${lines[0]}'`;
});

/**
 * `init` 形参类型必须**同时**写回字段与形参 —— 两者不一致就会生成编不过的 C。
 *
 * 原缺陷（见 docs/CLC_CLASS_STATUS.md §8）：`inferParamTypesFromUsage` 把
 * 「形参存进字段」当字符串证据，于是形参成 `char*`，而字段（`exprType` 默认）
 * 仍是 `long long`，生成
 *     typedef struct { long long v; } SlC;
 *     SlC* sl_C_new(char* sl_v) { ... self->v = sl_v; }   // gcc: assignment to
 *                                                          // 'long long int' from 'char *'
 * 只有"字段既没被数值使用、又只被当作任意值使用"时才暴露 ——
 * 所以既有用例（字段都参与算术）全都绕过了它。
 */
test('class init param inferred from call site: int arg + field only printed', () => {
    const output = compileAndRun(`
class C {
    init(v) {
        this.v = v
    }
}
c = C(44)
print(c.v)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '44') return `expected 44 got ${lines[0]}`;
});

test('class init param: string arg still works (no regression)', () => {
    const output = compileAndRun(`
class A {
    init(name) {
        this.name = name
    }
}
a = A("cat")
print(a.name)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'cat') return `expected 'cat' got '${lines[0]}'`;
});

test('class init param: numeric field still works (no regression)', () => {
    const output = compileAndRun(`
class P {
    init(x y) {
        this.x = x
        this.y = y
    }
    sumSquare() {
        return this.x * this.x + this.y * this.y
    }
}
p = P(3 4)
print(p.sumSquare())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '25') return `expected 25 got ${lines[0]}`;
});

/**
 * 调用点实参**不是字面量**时也必须判对 —— 这几条是"只认字面量"版本的漏网之鱼。
 * 关键：`exprType` 对顶层变量在那一刻还给不出答案，所以类推断另外查了一份
 * "顶层字面量赋值"表（见 `topLevelLiteralTypes`）。
 */
test('class init param: int variable argument', () => {
    const output = compileAndRun(`
x = 44
class C {
    init(v) {
        this.v = v
    }
}
c = C(x)
print(c.v)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '44') return `expected 44 got ${lines[0]}`;
});

test('class init param: string variable argument', () => {
    const output = compileAndRun(`
s = "dog"
class A {
    init(name) {
        this.name = name
    }
}
a = A(s)
print(a.name)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'dog') return `expected 'dog' got '${lines[0]}'`;
});

test('class init param: expression argument', () => {
    const output = compileAndRun(`
class C {
    init(v) {
        this.v = v
    }
}
c = C(1 + 2)
print(c.v)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '3') return `expected 3 got ${lines[0]}`;
});

test('class init param: function-call argument', () => {
    const output = compileAndRun(`
fn f() {
    return 44
}
class C {
    init(v) {
        this.v = v
    }
}
c = C(f())
print(c.v)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '44') return `expected 44 got ${lines[0]}`;
});

/**
 * 函数形参：**只有调用点证据、没有"用法"证据**时也必须判对。
 *
 * 原缺陷：定点循环里 `inferFunctionParamTypesFromCalls` → `analyzeFunctionTypes`，
 * 后者会把前者刚写下的结论覆盖掉。于是
 *   fn f(nums) { for n in nums { ... } }
 *   f([1 2 3])
 * 里 `nums` 落成 `long long`，而调用处给的是 `SlArray*` → gcc 报
 * `passing argument 1 of 'sl_f' makes integer from pointer without a cast`。
 * （`len(nums)` / `nums[0]` 能work，正因为它们有**用法**证据。）
 * 修法：定点循环后再跑一次调用点推断，让调用点证据最后落地。
 */
test('function param: array literal argument with only for-in usage', () => {
    const output = compileAndRun(`
fn f(nums) {
    s = 0
    for n in nums {
        s = s + n
    }
    return s
}
print(f([1 2 3]))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '6') return `expected 6 got ${lines[0]}`;
});

/** 同上，但实参是**顶层数组变量** —— 它不在任何函数的局部表里，
 *  `argType()` 因此必须回落到顶层字面量赋值表。 */
test('function param: top-level array variable argument', () => {
    const output = compileAndRun(`
arr = [1 2 3]
fn f(nums) {
    s = 0
    for n in nums {
        s = s + n
    }
    return s
}
print(f(arr))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '6') return `expected 6 got ${lines[0]}`;
});

test('object literal with SlMap', () => {
    const output = compileAndRun(`
obj = { name: "Alice" age: 30 score: 95 }
print(obj.name)
print(obj.age)
obj.score = 100
print(obj.score)
print(has(obj "name"))
print(has(obj "email"))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'Alice') return `name: expected Alice got ${lines[0]}`;
    if (lines[1] !== '30') return `age: expected 30 got ${lines[1]}`;
    if (lines[2] !== '100') return `score: expected 100 got ${lines[2]}`;
    if (lines[3] !== 'true') return `has(name): expected true got ${lines[3]}`;
    if (lines[4] !== 'false') return `has(email): expected false got ${lines[4]}`;
});

test('switch/case and try/catch', () => {
    const output = compileAndRun(`
x = 5
switch (x) {
    case 1: print("one")
    case 5: print("five")
    default: print("other")
}
try {
    print("before throw")
    throw 42
    print("after throw")
} catch (e) {
    print("caught: " + e)
}
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'five') return `switch: expected five got ${lines[0]}`;
    if (lines[1] !== 'before throw') return `try: expected 'before throw' got '${lines[1]}'`;
    if (lines[2] !== 'caught: 42') return `catch: expected 'caught: 42' got '${lines[2]}'`;
});

test('while loop', () => {
    const output = compileAndRun(`
i = 0
s = 0
while i < 5 {
    s = s + i
    i = i + 1
}
print(s)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `expected 10 got ${lines[0]}`;
});

test('map/filter/reduce', () => {
    const output = compileAndRun(`
fn double(n) { return n * 2 }
fn is_even(n) { return n % 2 == 0 }
fn add(a b) { return a + b }
arr = [1 2 3 4 5]
doubled = map(arr double)
print(doubled[0])
print(doubled[1])
evens = filter(arr is_even)
print(len(evens))
total = reduce(arr 0 add)
print(total)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '2') return `map[0]: expected 2 got ${lines[0]}`;
    if (lines[1] !== '4') return `map[1]: expected 4 got ${lines[1]}`;
    if (lines[2] !== '2') return `filter: expected 2 got ${lines[2]}`;
    if (lines[3] !== '15') return `reduce: expected 15 got ${lines[3]}`;
});

test('clamp and trig functions', () => {
    const output = compileAndRun(`
print(clamp(15 0 10))
print(clamp(-5 0 10))
print(clamp(5 0 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `clamp(15): expected 10 got ${lines[0]}`;
    if (lines[1] !== '0') return `clamp(-5): expected 0 got ${lines[1]}`;
    if (lines[2] !== '5') return `clamp(5): expected 5 got ${lines[2]}`;
});

test('break and continue', () => {
    const output = compileAndRun(`
s = 0
for (i = 0; i < 10; i = i + 1) {
    if i == 5 { break }
    s = s + i
}
print(s)
s2 = 0
for (j = 0; j < 10; j = j + 1) {
    if j % 2 == 0 { continue }
    s2 = s2 + j
}
print(s2)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `break: expected 10 got ${lines[0]}`;
    if (lines[1] !== '25') return `continue: expected 25 got ${lines[1]}`;
});

test('recursive fibonacci', () => {
    const output = compileAndRun(`
fn fib(n) {
    if n <= 1 { return n }
    return fib(n - 1) + fib(n - 2)
}
print(fib(10))
print(fib(20))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '55') return `fib(10): expected 55 got ${lines[0]}`;
    if (lines[1] !== '6765') return `fib(20): expected 6765 got ${lines[1]}`;
});

test('nested for loops', () => {
    const output = compileAndRun(`
sum = 0
for (i = 0; i < 5; i = i + 1) {
    for (j = 0; j < 5; j = j + 1) {
        sum = sum + i * j
    }
}
print(sum)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '100') return `expected 100 got ${lines[0]}`;
});

test('closure: map with anonymous function', () => {
    const output = compileAndRun(`
arr = [1 2 3 4 5]
doubled = map(arr fn(x) { return x * 2 })
print(doubled[0])
print(doubled[2])
print(doubled[4])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '2') return `doubled[0]: expected 2 got ${lines[0]}`;
    if (lines[1] !== '6') return `doubled[2]: expected 6 got ${lines[1]}`;
    if (lines[2] !== '10') return `doubled[4]: expected 10 got ${lines[2]}`;
});

test('closure: filter with anonymous function', () => {
    const output = compileAndRun(`
arr = [1 2 3 4 5 6]
evens = filter(arr fn(x) { return x % 2 == 0 })
print(len(evens))
print(evens[0])
print(evens[1])
print(evens[2])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '3') return `len: expected 3 got ${lines[0]}`;
    if (lines[1] !== '2') return `evens[0]: expected 2 got ${lines[1]}`;
    if (lines[2] !== '4') return `evens[1]: expected 4 got ${lines[2]}`;
    if (lines[3] !== '6') return `evens[2]: expected 6 got ${lines[3]}`;
});

test('closure: reduce with anonymous function', () => {
    const output = compileAndRun(`
arr = [1 2 3 4 5]
total = reduce(arr 0 fn(acc x) { return acc + x })
print(total)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '15') return `expected 15 got ${lines[0]}`;
});

test('closure: map/filter/reduce combined', () => {
    const output = compileAndRun(`
arr = [1 2 3 4 5 6 7 8 9 10]
result = reduce(filter(map(arr fn(x) { return x * x }) fn(x) { return x > 20 }) 0 fn(acc x) { return acc + x })
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '355') return `expected 355 got ${lines[0]}`;
});

test('closure: method call syntax with anonymous function', () => {
    const output = compileAndRun(`
arr = [10 20 30]
doubled = arr.map(fn(x) { return x * 2 })
print(doubled[0])
print(doubled[1])
print(doubled[2])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '20') return `doubled[0]: expected 20 got ${lines[0]}`;
    if (lines[1] !== '40') return `doubled[1]: expected 40 got ${lines[1]}`;
    if (lines[2] !== '60') return `doubled[2]: expected 60 got ${lines[2]}`;
});

test('closure: anonymous function assigned to variable', () => {
    const output = compileAndRun(`
add = fn(a b) { return a + b }
print(add(3 4))
print(add(10 20))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '7') return `add(3,4): expected 7 got ${lines[0]}`;
    if (lines[1] !== '30') return `add(10,20): expected 30 got ${lines[1]}`;
});

test('closure: single-arg anonymous function assigned to variable', () => {
    const output = compileAndRun(`
double = fn(x) { return x * 2 }
print(double(5))
print(double(21))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `double(5): expected 10 got ${lines[0]}`;
    if (lines[1] !== '42') return `double(21): expected 42 got ${lines[1]}`;
});

test('closure: closure with captured variable', () => {
    const output = compileAndRun(`
n = 10
multiply = fn(x) { return x * n }
print(multiply(5))
n = 20
print(multiply(5))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '50') return `multiply(5) with n=10: expected 50 got ${lines[0]}`;
    if (lines[1] !== '100') return `multiply(5) with n=20: expected 100 got ${lines[1]}`;
});

test('closure: closure passed as argument to user function', () => {
    const output = compileAndRun(`
fn apply(f x) { return f(x) }
result = apply(fn(x) { return x * x } 7)
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '49') return `expected 49 got ${lines[0]}`;
});

test('match: literal and wildcard patterns', () => {
    const output = compileAndRun(`
x = 42
result = match x {
    0 => 1
    1 => 2
    _ => 99
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '99') return `expected 99 got ${lines[0]}`;
});

test('match: range pattern', () => {
    const output = compileAndRun(`
x = 5
result = match x {
    1..3 => 10
    4..6 => 20
    _ => 30
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '20') return `expected 20 got ${lines[0]}`;
});

test('match: or pattern', () => {
    const output = compileAndRun(`
x = 2
result = match x {
    1 | 2 | 3 => 100
    _ => 0
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '100') return `expected 100 got ${lines[0]}`;
});

test('match: identifier pattern with binding', () => {
    const output = compileAndRun(`
x = 42
result = match x {
    0 => 1
    n => n * 2
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '84') return `expected 84 got ${lines[0]}`;
});

test('match: string match', () => {
    const output = compileAndRun(`
s = "hello"
result = match s {
    "world" => 1
    _ => 2
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '2') return `expected 2 got ${lines[0]}`;
});

test('macro: declarative macro with return', () => {
    const output = compileAndRun(`
macro square(x) {
    return x * x
}
result = square!(7)
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '49') return `expected 49 got ${lines[0]}`;
});

test('macro: declarative macro with multiple params', () => {
    const output = compileAndRun(`
macro max(a b) {
    if a > b { return a }
    return b
}
result = max!(15 42)
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '42') return `expected 42 got ${lines[0]}`;
});

test('macro: macro with loop', () => {
    const output = compileAndRun(`
macro factorial(n) {
    result = 1
    i = 1
    while i <= n {
        result = result * i
        i = i + 1
    }
    return result
}
print(factorial!(5))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '120') return `expected 120 got ${lines[0]}`;
});

test('match: array destructuring pattern', () => {
    const output = compileAndRun(`
arr = [10 20 30]
result = match arr {
    [a b c] => a + b + c
    _ => 0
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '60') return `expected 60 got ${lines[0]}`;
});

test('match: array pattern with literal match', () => {
    const output = compileAndRun(`
arr = [1 2 3]
result = match arr {
    [1 2 3] => 111
    [1 _ 3] => 13
    _ => 0
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '111') return `expected 111 got ${lines[0]}`;
});

test('match: object destructuring pattern', () => {
    const output = compileAndRun(`
obj = { x: 10 y: 20 }
result = match obj {
    {x: a y: b} => a + b
    _ => 0
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '30') return `expected 30 got ${lines[0]}`;
});

test('match: guard condition', () => {
    const output = compileAndRun(`
x = 15
result = match x {
    n if n > 10 => 100
    n if n > 5 => 50
    _ => 0
}
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '100') return `expected 100 got ${lines[0]}`;
});

test('io/fs: writeFile and readFile', () => {
    const tmpFile = path.join(TMPDIR, `io_test_${++testId}.txt`);
    const output = compileAndRun(`
writeFile("${tmpFile.replace(/\\/g, '\\\\')}" "hello world")
content = readFile("${tmpFile.replace(/\\/g, '\\\\')}")
print(content)
`, testId);
    try { fs.unlinkSync(tmpFile); } catch (e) {}
    const lines = outputLines(output);
    if (lines[0] !== 'hello world') return `expected 'hello world' got '${lines[0]}'`;
});

test('io/fs: fileExists', () => {
    const tmpFile = path.join(TMPDIR, `exists_test_${++testId}.txt`);
    fs.writeFileSync(tmpFile, 'test');
    const output = compileAndRun(`
print(fileExists("${tmpFile.replace(/\\/g, '\\\\')}"))
print(fileExists("${tmpFile.replace(/\\/g, '\\\\')}_nonexistent"))
`, testId);
    try { fs.unlinkSync(tmpFile); } catch (e) {}
    const lines = outputLines(output);
    if (lines[0] !== '1') return `exists: expected 1 got ${lines[0]}`;
    if (lines[1] !== '0') return `nonexistent: expected 0 got ${lines[1]}`;
});

test('io/fs: mkdir and remove', () => {
    const tmpDir = path.join(TMPDIR, `mkdir_test_${++testId}`);
    const tmpFile = path.join(tmpDir, 'test.txt');
    const output = compileAndRun(`
print(mkdir("${tmpDir.replace(/\\/g, '\\\\')}"))
print(fileExists("${tmpDir.replace(/\\/g, '\\\\')}"))
writeFile("${tmpFile.replace(/\\/g, '\\\\')}" "data")
print(fileExists("${tmpFile.replace(/\\/g, '\\\\')}"))
print(remove("${tmpFile.replace(/\\/g, '\\\\')}"))
print(fileExists("${tmpFile.replace(/\\/g, '\\\\')}"))
`, testId);
    try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
    const lines = outputLines(output);
    if (lines[0] !== '1') return `mkdir: expected 1 got ${lines[0]}`;
    if (lines[1] !== '1') return `exists after mkdir: expected 1 got ${lines[1]}`;
    if (lines[2] !== '1') return `file exists: expected 1 got ${lines[2]}`;
    if (lines[3] !== '1') return `remove: expected 1 got ${lines[3]}`;
    if (lines[4] !== '0') return `file gone: expected 0 got ${lines[4]}`;
});

test('destructuring: array assignment', () => {
    const output = compileAndRun(`
[a b c] = [10 20 30]
print(a)
print(b)
print(c)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `a: expected 10 got ${lines[0]}`;
    if (lines[1] !== '20') return `b: expected 20 got ${lines[1]}`;
    if (lines[2] !== '30') return `c: expected 30 got ${lines[2]}`;
});

test('destructuring: function return value', () => {
    const output = compileAndRun(`
fn coords() {
  return [3 4]
}
[x y] = coords()
print(x)
print(y)
print(x + y)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '3') return `x: expected 3 got ${lines[0]}`;
    if (lines[1] !== '4') return `y: expected 4 got ${lines[1]}`;
    if (lines[2] !== '7') return `x+y: expected 7 got ${lines[2]}`;
});

test('destructuring: inside function', () => {
    const output = compileAndRun(`
fn test() {
  [a b] = [100 200]
  return a + b
}
print(test())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '300') return `expected 300 got ${lines[0]}`;
});

test('destructuring: swap variables', () => {
    const output = compileAndRun(`
x = 1
y = 2
[x y] = [y x]
print(x)
print(y)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '2') return `x: expected 2 got ${lines[0]}`;
    if (lines[1] !== '1') return `y: expected 1 got ${lines[1]}`;
});

test('bitwise: unsigned right shift >>>', () => {
    const output = compileAndRun(`
x = 8 >>> 2
y = -1 >>> 1
print(x)
print(y > 0)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '2') return `x: expected 2 got ${lines[0]}`;
    if (lines[1] !== 'true') return `y>0: expected true got ${lines[1]}`;
});

test('super: method call expression', () => {
    const output = compileAndRun(`
class Base {
  init(x) {
    this.x = x
  }
  double() {
    return this.x * 2
  }
}
class Child extends Base {
  init(x y) {
    super(x)
    this.y = y
  }
  triple() {
    return super.double() + this.y
  }
}
c = Child(5 3)
print(c.x)
print(c.double())
print(c.triple())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '5') return `c.x: expected 5 got ${lines[0]}`;
    if (lines[1] !== '10') return `c.double(): expected 10 got ${lines[1]}`;
    if (lines[2] !== '13') return `c.triple(): expected 13 got ${lines[2]}`;
});

test('string: trimStart and trimEnd', () => {
    const output = compileAndRun(`
s = "  hello  "
a = trimStart(s)
b = trimEnd(s)
print(len(a))
print(len(b))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '7') return `trimStart len: expected 7 got ${lines[0]}`;
    if (lines[1] !== '7') return `trimEnd len: expected 7 got ${lines[1]}`;
});

test('string: method syntax trimStart/trimEnd', () => {
    const output = compileAndRun(`
s = "  hello  "
print(len(s.trimStart()))
print(len(s.trimEnd()))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '7') return `trimStart len: expected 7 got ${lines[0]}`;
    if (lines[1] !== '7') return `trimEnd len: expected 7 got ${lines[1]}`;
});

test('class: string property safe access', () => {
    const output = compileAndRun(`
class Item {
  init(name) {
    this.name = name
  }
  greet() {
    return this.name + "!"
  }
}
i = Item("apple")
print(i.greet())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'apple!') return `expected 'apple!' got '${lines[0]}'`;
});

test('io/fs: listDir', () => {
    const tmpDir = path.join(TMPDIR, `listdir_test_${++testId}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'a');
    fs.writeFileSync(path.join(tmpDir, 'b.txt'), 'b');
    const output = compileAndRun(`
files = listDir("${tmpDir.replace(/\\/g, '\\\\')}")
print(len(files))
`, ++testId);
    try { fs.rmSync(tmpDir, { recursive: true }); } catch (e) {}
    const lines = outputLines(output);
    if (lines[0] !== '2') return `expected 2 files got ${lines[0]}`;
});

test('date: dateFormat', () => {
    const output = compileAndRun(`
ts = time()
result = dateFormat(ts "%Y")
print(len(result))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '4') return `year length: expected 4 got ${lines[0]}`;
});

test('json: parse and get', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"name\\": \\"hello\\", \\"count\\": 42}")
s = data.getStr("name")
n = data.get("count")
print(s)
print(n)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'hello') return `name: expected hello got ${lines[0]}`;
    if (lines[1] !== '42') return `count: expected 42 got ${lines[1]}`;
});

test('json: nested object with getMap', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"user\\": {\\"name\\": \\"Alice\\", \\"age\\": 30}, \\"active\\": true}")
user = data.getMap("user")
name = user.getStr("name")
age = user.get("age")
active = data.get("active")
print(name)
print(age)
print(active)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'Alice') return `name: expected Alice got ${lines[0]}`;
    if (lines[1] !== '30') return `age: expected 30 got ${lines[1]}`;
    if (lines[2] !== '1') return `active: expected 1 got ${lines[2]}`;
});

test('json: array with getArr', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"items\\": [10, 20, 30], \\"count\\": 3}")
items = data.getArr("items")
first = items[0]
print(first)
print(items.len())
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `first: expected 10 got ${lines[0]}`;
    if (lines[1] !== '3') return `len: expected 3 got ${lines[1]}`;
});

test('json: stringify', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"name\\": \\"hello\\", \\"count\\": 42}")
result = jsonStringify(data)
print(len(result))
`, ++testId);
    const lines = outputLines(output);
    if (!lines[0] || parseInt(lines[0]) < 10) return `stringify length too short: ${lines[0]}`;
});

test('map: has and set methods', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"name\\": \\"test\\"}")
h1 = data.has("name")
h2 = data.has("missing")
data.set("added" 99)
v = data.get("added")
print(h1)
print(h2)
print(v)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '1') return `has name: expected 1 got ${lines[0]}`;
    if (lines[1] !== '0') return `has missing: expected 0 got ${lines[1]}`;
    if (lines[2] !== '99') return `added: expected 99 got ${lines[2]}`;
});

test('string: toLower/toUpper/replaceAll', () => {
    const output = compileAndRun(`
s = "Hello World"
print(s.toLower())
print(s.toUpper())
print(s.replaceAll("o" "0"))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'hello world') return `toLower: expected hello world got ${lines[0]}`;
    if (lines[1] !== 'HELLO WORLD') return `toUpper: expected HELLO WORLD got ${lines[1]}`;
    if (lines[2] !== 'Hell0 W0rld') return `replaceAll: expected Hell0 W0rld got ${lines[2]}`;
});

test('string: strEq/strNe comparison', () => {
    const output = compileAndRun(`
print(strEq("abc" "abc"))
print(strEq("abc" "def"))
print(strNe("abc" "abc"))
print(strNe("abc" "def"))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'true') return `strEq same: expected true got ${lines[0]}`;
    if (lines[1] !== 'false') return `strEq diff: expected false got ${lines[1]}`;
    if (lines[2] !== 'false') return `strNe same: expected false got ${lines[2]}`;
    if (lines[3] !== 'true') return `strNe diff: expected true got ${lines[3]}`;
});

test('string: format with placeholders', () => {
    const output = compileAndRun(`
name = "World"
arr = [name 42]
result = format("Hello {}! Count: {}" arr)
print(result)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'Hello World! Count: 42') return `format: expected 'Hello World! Count: 42' got '${lines[0]}'`;
});

test('env: getEnv', () => {
    const output = compileAndRun(`
path = getEnv("PATH")
print(len(path))
`, ++testId);
    const lines = outputLines(output);
    if (!lines[0] || parseInt(lines[0]) < 10) return `PATH length too short: ${lines[0]}`;
});

test('array: mixed string/int elements', () => {
    const output = compileAndRun(`
arr = ["hello" 42]
print(len(arr))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '2') return `len: expected 2 got ${lines[0]}`;
});

test('string: == and != operators', () => {
    const output = compileAndRun(`
a = "hello"
b = "hello"
c = "world"
print(a == b)
print(a == c)
print(a != c)
print(a != b)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'true') return `eq same: expected true got ${lines[0]}`;
    if (lines[1] !== 'false') return `eq diff: expected false got ${lines[1]}`;
    if (lines[2] !== 'true') return `ne diff: expected true got ${lines[2]}`;
    if (lines[3] !== 'false') return `ne same: expected false got ${lines[3]}`;
});

test('string: < > <= >= operators', () => {
    const output = compileAndRun(`
a = "apple"
b = "banana"
print(a < b)
print(b > a)
print(a <= b)
print(b >= a)
print(a <= "apple")
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'true') return `lt: expected true got ${lines[0]}`;
    if (lines[1] !== 'true') return `gt: expected true got ${lines[1]}`;
    if (lines[2] !== 'true') return `le: expected true got ${lines[2]}`;
    if (lines[3] !== 'true') return `ge: expected true got ${lines[3]}`;
    if (lines[4] !== 'true') return `le equal: expected true got ${lines[4]}`;
});

test('for-in: iterate over SlMap keys', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"name\\": \\"Alice\\", \\"age\\": 30, \\"city\\": \\"NYC\\"}")
count = 0
for key in data {
  count = count + 1
}
print(count)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '3') return `count: expected 3 got ${lines[0]}`;
});

test('for-in: iterate SlMap with value access', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"name\\": \\"Bob\\", \\"score\\": 95}")
for key in data {
  if key == "name" {
    v = data.getStr(key)
    print(v)
  }
}
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'Bob') return `name: expected Bob got ${lines[0]}`;
});

test('type() with container values from jsonParse', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"price\\": 9.99, \\"name\\": \\"test\\", \\"active\\": true, \\"items\\": [1,2,3]}")
print(type(data.get("price")))
print(type(data.get("name")))
print(type(data.get("active")))
print(type(data.get("items")))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'number') return `price type: expected number got ${lines[0]}`;
    if (lines[1] !== 'string') return `name type: expected string got ${lines[1]}`;
    if (lines[2] !== 'boolean') return `active type: expected boolean got ${lines[2]}`;
    if (lines[3] !== 'array') return `items type: expected array got ${lines[3]}`;
});

test('getDbl() extracts double from map', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"price\\": 9.99, \\"tax\\": 0.5}")
p = data.getDbl("price")
t = data.getDbl("tax")
print(p + t)
`, ++testId);
    const lines = outputLines(output);
    const val = parseFloat(lines[0]);
    if (Math.abs(val - 10.49) > 0.01) return `sum: expected ~10.49 got ${lines[0]}`;
});

test('isNumber/isString/isArray with container values', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"price\\": 9.99, \\"name\\": \\"test\\", \\"items\\": [1,2,3]}")
print(isNumber(data.get("price")))
print(isString(data.get("name")))
print(isArray(data.get("items")))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'true') return `isNumber: expected true got ${lines[0]}`;
    if (lines[1] !== 'true') return `isString: expected true got ${lines[1]}`;
    if (lines[2] !== 'true') return `isArray: expected true got ${lines[2]}`;
});

test('map set with type-aware boxing', () => {
    const output = compileAndRun(`
data = jsonParse("{\\"count\\": 10}")
data.set("name" "hello")
print(data.getStr("name"))
data.set("count" 42)
print(data.get("count"))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'hello') return `name: expected hello got ${lines[0]}`;
    if (lines[1] !== '42') return `count: expected 42 got ${lines[1]}`;
});

test('type() with array index access', () => {
    const output = compileAndRun(`
arr = [10 20 30]
print(type(arr[0]))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'number') return `type: expected number got ${lines[0]}`;
});

test('range(lo hi 1): literal step 1 uses 2-arg ACAE path (sum 1..10)', () => {
    const output = compileAndRun(`
s = 0
for i in range(1 11 1) {
  s = s + i
}
print(s)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '55') return `expected 55 got ${lines[0]}`;
});

test('ACAE diagnostics: C output contains ACAE block when acaeDiagnostics', () => {
    const cli = getCli();
    const c = cli.compileToC(`s = 0
arr = range(10)
for i in range(10) {
  s = s + arr[i]
  print(s)
}`, { acaeDiagnostics: true, parallel: true });
    if (!c.includes('ACAE diagnostics')) return 'missing ACAE diagnostics header';
    if (!c.includes('printf') && !c.includes('I/O')) return 'expected diagnostic to mention I/O or printf';
});

test('ACAE for-in array + --parallel: OpenMP parallel+simd reduction on peeled iter', () => {
    const cli = getCli();
    const c = cli.compileToC(`s = 0
arr = [1 2 3 4 5]
for v in arr {
  s = s + v
}
print(s)
`, { parallel: true });
    if (!c.includes('#pragma omp parallel reduction')) return 'expected #pragma omp parallel reduction';
    if (!c.includes('#pragma omp for simd')) return 'expected #pragma omp for simd';
    // 变量名 `arr` 与运行时 `sl_arr` 撞名时会被改写成 `arr_v`（见 CLC 标识符改名），
    // 因此这里只断言"peeled 的 for 循环遍历数组"，不写死具体后缀。
    if (!/for \(int _i = 0; _i < sl_arr\w*->len; _i\+\+\)/.test(c)) return 'expected peeled for (int _i) over sl_arr';
});

test('ACAE fuse: consecutive identical for-in range + diagnostics', () => {
    const cli = getCli();
    const c = cli.compileToC(`s1 = 0
s2 = 0
for i in range(10) {
  s1 = s1 + i
}
for i in range(10) {
  s2 = s2 + i
}
print(s1)
print(s2)
`, { acaeDiagnostics: true, acaeFuseRangeLoops: true });
    if (!c.includes('Fused consecutive')) return 'expected fusion diagnostic';
});

test('rangeRev: for-in sums, len, empty interval, variable hi', () => {
    const output = compileAndRun(`
s = 0
for i in rangeRev(11 1) {
  s = s + i
}
print(s)
t = 0
for i in rangeRev(4) {
  t = t + i
}
print(t)
print(len(rangeRev(5)))
print(len(rangeRev(0)))
u = 0
for i in rangeRev(3 3) {
  u = u + 1
}
print(u)
n = 6
v = 0
for i in rangeRev(n 2) {
  v = v + i
}
print(v)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '55') return `rangeRev(11 1) sum: expected 55 got ${lines[0]}`;
    if (lines[1] !== '6') return `rangeRev(4) sum: expected 6 got ${lines[1]}`;
    if (lines[2] !== '5') return `len(rangeRev(5)): expected 5 got ${lines[2]}`;
    if (lines[3] !== '0') return `len(rangeRev(0)): expected 0 got ${lines[3]}`;
    if (lines[4] !== '0') return `rangeRev(3 3) iterations: expected 0 got ${lines[4]}`;
    if (lines[5] !== '14') return `rangeRev(n 2) with n=6: 5+4+3+2=14, got ${lines[5]}`;
});

test('getClcUnsupportedBoundary lists known AST kinds', () => {
    const cli = getCli();
    const b = cli.getClcUnsupportedBoundary();
    if (!b || !Array.isArray(b.statements) || !b.statements.includes('Import')) {
        return `unexpected boundary: ${JSON.stringify(b)}`;
    }
    if (!Array.isArray(b.expressions) || !b.expressions.includes('GenericCall')) {
        return `unexpected expr boundary: ${JSON.stringify(b.expressions)}`;
    }
});

test('compileToC rejects unsupported language features with a clear diagnostic', () => {
    const cli = getCli();
    try {
        cli.compileToC('fn id(x) { return x }\nprint(id<int>(3))');
        return 'expected ClcCompileError for generic call';
    } catch (e) {
        if (!e || e.name !== 'ClcCompileError') return `wrong error type: ${e && e.name}`;
        const msg = String(e.message);
        if (!msg.includes('GenericCall')) return `diagnostic should name the construct: ${msg}`;
        if (!msg.includes('不支持')) return `diagnostic should explain it is unsupported: ${msg}`;
    }
});

test('compileToC auto-detects coroutines in plain fn yield', () => {
    const cli = getCli();
    const c = cli.compileToC('fn gen() {\n  yield 1\n}\nc = gen()\nprint(coroutine.resume(c))');
    if (!c.includes('sl_coro_make')) return 'expected sl_coro_make for plain fn yield';
    if (!c.includes('sl_coro_yield')) return 'expected sl_coro_yield for plain fn yield';
});

test('compileToC rejects top-level yield with a diagnostic', () => {
    const cli = getCli();
    try {
        cli.compileToC('yield 1');
        return 'expected ClcCompileError for top-level yield';
    } catch (e) {
        if (!e || e.name !== 'ClcCompileError') return `wrong error type: ${e && e.name}`;
        const msg = String(e.message);
        if (!msg.includes('yield')) return `diagnostic should mention yield: ${msg}`;
    }
});

test('compileToC prints coroutine results inside string concatenation', () => {
    const cli = getCli();
    const c = cli.compileToC('coro g() {\n  yield 1\n}\nprint("r=" + coroutine.resume(g()))');
    if (!c.includes('sl_to_str(sl_v_add(')) {
        const bad = c.split('\n').find(l => l.includes('printf') && l.includes('sl_v_add'));
        return `expected dynamic concat to print via sl_to_str, got: ${bad || '(none)'}`;
    }
});

test('compileToC lowers async/await to the Promise runtime', () => {
    const cli = getCli();
    const c = cli.compileToC(
        'async fn f(x) {\n  return await Promise.resolve(x)\n}\n' +
        'async fn main() {\n  print(await Promise.all([Promise.resolve(1) f(2)]))\n}\nmain()'
    );
    if (!c.includes('sl_promise_resolve')) return 'expected sl_promise_resolve';
    if (!c.includes('sl_await(')) return 'expected sl_await';
    if (!c.includes('sl_promise_all_vals')) return 'expected sl_promise_all_vals';
    if (c.includes('await;')) return 'await leaked into generated C';
    /* 真异步：async 调用点生成 Fiber 任务，main 末尾驱动调度器。 */
    if (!c.includes('#define SL_NEED_ASYNC 1')) return 'expected SL_NEED_ASYNC';
    if (!c.includes('sl_async_spawn(__async_wrap_')) return 'expected sl_async_spawn at async call sites';
    if (!c.includes('sl_scheduler_run();')) return 'expected sl_scheduler_run at end of main';
});

test('CLC Promise: then / catch / executor / chain', () => {
    const output = compileAndRun(`
p = Promise.resolve(41)
p.then((v) => { print("then:" + toString(v + 1)) })
bad = Promise.reject("boom")
bad.catch((e) => { print("caught:" + e) })
q = promise((resolve reject) => {
    resolve(5)
})
q.then((v) => { print("exec:" + toString(v)) })
r = q.then((v) => { return v * 2 })
r.then((v) => { print("chain:" + toString(v)) })
`, ++testId);
    const lines = outputLines(output);
    const want = ['then:42', 'caught:boom', 'exec:5', 'chain:10'];
    for (let i = 0; i < want.length; i++) {
        if (lines[i] !== want[i]) return `line ${i}: expected ${want[i]} got ${lines[i]}`;
    }
});

test('CLC Promise: all / lowercase resolve+all aliases', () => {
    const output = compileAndRun(`
allp = Promise.all([Promise.resolve(1) Promise.resolve(2)])
allp.then((arr) => { print("all:" + toString(len(arr))) })
async fn main() {
    a = await resolve(9)
    print("resolve:" + toString(a))
    b = await all([resolve(3) resolve(4)])
    print("aliasAll:" + toString(b))
}
main()
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'all:2') return `all: expected all:2 got ${lines[0]}`;
    if (lines[1] !== 'resolve:9') return `resolve alias: expected resolve:9 got ${lines[1]}`;
    if (lines[2] !== 'aliasAll:[3, 4]') return `all alias: expected aliasAll:[3, 4] got ${lines[2]}`;
});

test('CLC Promise: deferred resolve resumes a suspended task', () => {
    const output = compileAndRun(`
saved = Promise.resolve(null)
p = promise((resolve reject) => { saved = resolve })
async fn waiter() {
    v = await p
    print("resumed:" + toString(v))
}
waiter()
print("before-settle")
saved(42)
print("after-settle")
`, ++testId);
    const lines = outputLines(output);
    const want = ['before-settle', 'after-settle', 'resumed:42'];
    for (let i = 0; i < want.length; i++) {
        if (lines[i] !== want[i]) return `line ${i}: expected ${want[i]} got ${lines[i]}`;
    }
});

test('CLC Promise: deferred rejection is caught across a suspension', () => {
    const output = compileAndRun(`
rej = Promise.resolve(null)
p = promise((resolve reject) => { rej = reject })
async fn waiter() {
    try {
        await p
    } catch(e) {
        print("caught:" + e)
    }
    print("after-catch")
}
waiter()
print("before")
rej("bad")
print("after")
`, ++testId);
    const lines = outputLines(output);
    const want = ['before', 'after', 'caught:bad', 'after-catch'];
    for (let i = 0; i < want.length; i++) {
        if (lines[i] !== want[i]) return `line ${i}: expected ${want[i]} got ${lines[i]}`;
    }
});

test('compileToC lowers coro/yield to the fiber runtime', () => {
    const cli = getCli();
    const c = cli.compileToC('coro g() {\n  yield 1\n}\nc = g()\nprint(coroutine.resume(c))');
    if (!c.includes('sl_coro_yield')) return 'expected sl_coro_yield in generated C';
    if (!c.includes('sl_coro_make')) return 'expected sl_coro_make at the call site';
    if (!c.includes('SL_NEED_CORO')) return 'expected SL_NEED_CORO runtime section';
});

/**
 * `import` 现在是**编译期内联**（`expandImports`），不再是"未实现"的占位。
 * 原用例断言 clcStrict 对 `import math` 抛 `ClcCompileError`（那时 ImportStmt 会被
 * 当成未支持特性记 warning）—— 该前提已失效：现在 `expandImports` 在 clcStrict
 * 校验**之前**就把 import 解析掉了，模块不存在时直接报 `Import error`。
 */
test('compileToC reports a clear error for a missing import module', () => {
    const cli = getCli();
    try {
        cli.compileToC('import "./__no_such_module__"', { clcStrict: true });
        return 'expected an error for a missing module';
    } catch (e) {
        if (!String(e && e.message).includes('Import error')) {
            return `wrong error: ${e.name} ${e.message}`;
        }
    }
});

test('compileToC inlines a local import at compile time', () => {
    const cli = getCli();
    const lib = path.join(TMPDIR, 'inl_lib.seed');
    const main = path.join(TMPDIR, 'inl_main.seed');
    fs.writeFileSync(lib, 'fn answer() {\n  return 42\n}\n');
    const mainSrc = 'import "./inl_lib.seed"\nprint(answer())\n';
    fs.writeFileSync(main, mainSrc);
    try {
        const c = cli.compileToC(mainSrc, { sourcePath: main });
        if (!c.includes('sl_answer')) return 'expected imported fn to be inlined (sl_answer missing)';
        if (/ImportStmt/.test(c)) return 'ImportStmt should have been inlined away before codegen';
    } finally {
        try { fs.unlinkSync(lib); } catch (e) {}
        try { fs.unlinkSync(main); } catch (e) {}
    }
});

test('Win32 GUI CLC: compileToC uses sl_user_main when clcSubsystem windows', () => {
    const cli = getCli();
    const c = cli.compileToC('print(1)', { clcSubsystem: 'windows' });
    if (!c.includes('sl_user_main')) return 'expected sl_user_main in C output';
    if (c.includes('int main(')) return 'should not emit int main for Win32 GUI mode';
    if (!c.includes('wWinMain') && !c.includes('sl_win32_rt')) {
        return 'expected Win32 hint (wWinMain or sl_win32_rt) in header comment';
    }
    if (!c.includes('sl_win32_pixel_buffer')) return 'expected sl_win32_pixel_buffer forward decl';
});

test('Win32 GUI: win32.present lowers to sl_win32_present', () => {
    const cli = getCli();
    const c = cli.compileToC('win32.present()', { clcSubsystem: 'windows' });
    if (!c.includes('sl_win32_present()')) return 'expected sl_win32_present() in C output';
});

test('Win32 GUI: win32.setPixel uses sl_win32_pixel_buffer', () => {
    const cli = getCli();
    const c = cli.compileToC('win32.setPixel(0 0 255)', { clcSubsystem: 'windows' });
    if (!c.includes('sl_win32_pixel_buffer')) return 'expected pixel buffer write path';
});

test('Win32 GUI: win32.pollEvents lowers to sl_win32_poll_events', () => {
    const cli = getCli();
    const c = cli.compileToC('while win32.pollEvents() { win32.present() }', { clcSubsystem: 'windows' });
    if (!c.includes('sl_win32_poll_events()')) return 'expected sl_win32_poll_events in C output';
});

test('Win32 GUI CLC: nested while under pollEvents skips outer loopVarShadow (_wl accum)', () => {
    const cli = getCli();
    const seed = `accumMs = 0
FRAME_MS = 16
ticks = 0
while win32.pollEvents() {
    accumMs = accumMs + 1
    steps = 0
    while accumMs >= FRAME_MS && steps < 2 {
        accumMs = accumMs - FRAME_MS
        steps = steps + 1
        ticks = ticks + 1
    }
    win32.present()
}`;
    const c = cli.compileToC(seed, { clcSubsystem: 'windows' });
    const um = c.indexOf('int sl_user_main');
    const pollCall = c.indexOf('while ((long long)sl_win32_poll_events');
    if (um < 0 || pollCall < 0) return 'expected sl_user_main and poll driver while';
    // Shadow locals are declared with the variable's inferred C type (long long for the
    // numeric accumulators here), so match the declaration shape rather than a stale type.
    const shadowDecl = (name) => new RegExp(`\\b\\w+\\s+_wl_${name}\\s*=`);
    const beforePoll = c.slice(um, pollCall);
    if (shadowDecl('accumMs').test(beforePoll)) {
        return 'outer poll loop must not hoist accumMs/steps as _wl_* (breaks nested fixed-step loop)';
    }
    const afterPoll = c.slice(pollCall, pollCall + 900);
    if (!shadowDecl('accumMs').test(afterPoll)) {
        return 'inner fixed-step while should still use loopVarShadow for accumMs';
    }
});

test('Win32 GUI: win32.perfMillis lowers to sl_win32_perf_millis', () => {
    const cli = getCli();
    const c = cli.compileToC('t = win32.perfMillis()', { clcSubsystem: 'windows' });
    if (!c.includes('sl_win32_perf_millis()')) return 'expected sl_win32_perf_millis in C output';
});

test('Win32 GUI: win32.setWindowTitle / setWindowTitleFmt lower to sl_win32_set_window_title_*', () => {
    const cli = getCli();
    const c1 = cli.compileToC('win32.setWindowTitle("cap")', { clcSubsystem: 'windows' });
    if (!c1.includes('sl_win32_set_window_title_utf8')) {
        return 'expected sl_win32_set_window_title_utf8 in C output';
    }
    const c2 = cli.compileToC(
        'win32.setWindowTitleFmt("a%lldb%lldc%lldd%llde%lldf" 1 2 3 4 5)',
        { clcSubsystem: 'windows' }
    );
    if (!c2.includes('sl_win32_set_window_title_fmt')) {
        return 'expected sl_win32_set_window_title_fmt in C output';
    }
});

test('Win32 GUI: win32.drawText / drawInt lower to sl_win32_draw_*', () => {
    const cli = getCli();
    const c = cli.compileToC(
        `win32.drawText(10 20 0xFFFFFFFF "Hi")
win32.drawInt(30 40 0xFFFFFFFF 42)`,
        { clcSubsystem: 'windows' }
    );
    if (!c.includes('sl_win32_draw_text')) return 'expected sl_win32_draw_text in C output';
    if (!c.includes('sl_win32_draw_int')) return 'expected sl_win32_draw_int in C output';
});

test('Win32 GUI CLC: MinGW links sl_win32_rt.c (Windows + gcc only)', () => {
    if (process.platform !== 'win32') return SKIP;
    if (COMPILER_SKIP_REASON) return SKIP;
    /**
     * 该测试会**构建并运行一个真正的 Win32 GUI 程序**，因此会在屏幕上弹出窗口、
     * 抢焦点，并额外消耗资源。默认必须跳过 —— 自动化测试不应有可见副作用。
     *
     * 背景：本测试过去因为"编译器不可用"一直被跳过，所以问题没暴露；一旦 gcc 变得真正可用
     * （例如把编译器目录注入 PATH 之后），它就会开始真的弹窗。想跑时显式开启：
     *   SEED_CLC_WIN32_GUI_TEST=1 node tests/unit/test-compile-to-c.js
     */
    if (process.env.SEED_CLC_WIN32_GUI_TEST !== '1') return SKIP;
    const RT = path.join(__dirname, '..', '..', 'tools', 'clc', 'sl_win32_rt.c');
    if (!fs.existsSync(RT)) return `missing runtime ${RT}`;
    const cli = getCli();
    const id = ++testId;
    const cFile = path.join(TMPDIR, `win32_${id}.c`);
    const exeFile = path.join(TMPDIR, `win32_${id}.exe`);
    /* Must call win32.present(): SEED_WIN32_AUTOCLOSE arms SetTimer on first present; print-only
       sl_user_main never presents and would block forever in GetMessage below wWinMain. */
    const cCode = cli.compileToC('win32.present()', { clcSubsystem: 'windows' });
    fs.writeFileSync(cFile, cCode);
    try {
        const optLevel = process.env.CLC_OPT || '-O0';
        const inc = path.join(__dirname, '..', '..', 'tools', 'clc');
        const linkMs = parseInt(process.env.SEED_CLC_WIN32_LINK_TEST_MS || '', 10) || 180000;
        execFileSync(GCC, [optLevel, `-I${inc}`, '-o', exeFile, cFile, RT,
            '-mwindows', '-municode', '-luser32', '-lgdi32', '-lcomdlg32', '-lwinmm'],
            { stdio: ['ignore', 'pipe', 'pipe'], timeout: linkMs, env: GCC_ENV });
        execFileSync(exeFile, [], {
            encoding: 'utf-8',
            timeout: 30000,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...GCC_ENV, SEED_WIN32_AUTOCLOSE: '1' }
        });
    } finally {
        try {
            fs.unlinkSync(cFile);
        } catch (e) {}
        try {
            fs.unlinkSync(exeFile);
        } catch (e) {}
    }
});

test('[regression] F64 array: sl_arr_get_dbl preserves double values', () => {
    const output = compileAndRun(`
arr = [0.0 0.0 0.0]
arr[0] = 3.14
arr[1] = 2.718
arr[2] = 1.414
v0 = arr[0]
v1 = arr[1]
v2 = arr[2]
print(floor(v0 * 100))
print(floor(v1 * 100))
print(floor(v2 * 100))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '314') return `arr[0]: expected 314 got ${lines[0]}`;
    if (lines[1] !== '271') return `arr[1]: expected 271 got ${lines[1]}`;
    if (lines[2] !== '141') return `arr[2]: expected 141 got ${lines[2]}`;
});

test('[regression] F64 array: sl_arr_set_dbl writes double without truncation', () => {
    const output = compileAndRun(`
arr = [0.0 0.0 0.0]
arr[0] = 0.5
arr[1] = 1.5
arr[2] = 2.5
s = arr[0] + arr[1] + arr[2]
print(floor(s * 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '45') return `sum: expected 45 got ${lines[0]}`;
});

test('[regression] abs(double) uses fabs, not llabs', () => {
    const output = compileAndRun(`
x = abs(-3.7)
print(floor(x * 10))
y = abs(-42)
print(y)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '37') return `abs(-3.7): expected 37 got ${lines[0]}`;
    if (lines[1] !== '42') return `abs(-42): expected 42 got ${lines[1]}`;
});

test('[regression] % with double uses fmod', () => {
    const output = compileAndRun(`
x = 7.5 % 2.0
print(floor(x * 10))
y = 7 % 3
print(y)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '15') return `7.5%2.0: expected 15 got ${lines[0]}`;
    if (lines[1] !== '1') return `7%3: expected 1 got ${lines[1]}`;
});

test('[regression] min/max with double uses fmin/fmax', () => {
    const output = compileAndRun(`
a = min(3.5 2.0)
print(floor(a * 10))
b = max(3.5 2.0)
print(floor(b * 10))
c = min(3 7)
print(c)
d = max(3 7)
print(d)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '20') return `min(3.5 2.0): expected 20 got ${lines[0]}`;
    if (lines[1] !== '35') return `max(3.5 2.0): expected 35 got ${lines[1]}`;
    if (lines[2] !== '3') return `min(3 7): expected 3 got ${lines[2]}`;
    if (lines[3] !== '7') return `max(3 7): expected 7 got ${lines[3]}`;
});

test('[regression] BinaryOp propagates double type', () => {
    const output = compileAndRun(`
a = 1 + 2.5
b = 3.5 - 1
c = 2 * 1.5
d = 7.0 / 2
print(floor(a * 10))
print(floor(b * 10))
print(floor(c * 10))
print(floor(d * 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '35') return `1+2.5: expected 35 got ${lines[0]}`;
    if (lines[1] !== '25') return `3.5-1: expected 25 got ${lines[1]}`;
    if (lines[2] !== '30') return `2*1.5: expected 30 got ${lines[2]}`;
    if (lines[3] !== '35') return `7.0/2: expected 35 got ${lines[3]}`;
});

test('[regression] Unary minus and Conditional propagate double', () => {
    const output = compileAndRun(`
a = -2.5
b = -(3 - 1.5)
c = 1 > 0 ? 3.14 : 0
d = 0 > 1 ? 0 : 2.71
print(floor(a * 100) + 500)
print(floor(b * 100) + 500)
print(floor(c * 100))
print(floor(d * 100))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '250') return `-2.5: expected 250 got ${lines[0]}`;
    if (lines[1] !== '350') return `-(3-1.5): expected 350 got ${lines[1]}`;
    if (lines[2] !== '314') return `ternary 3.14: expected 314 got ${lines[2]}`;
    if (lines[3] !== '271') return `ternary 2.71: expected 271 got ${lines[3]}`;
});

test('[regression] Nested array access arr[i][j] returns SlArray* element', () => {
    const output = compileAndRun(`
row0 = [1 2 3]
row1 = [4 5 6]
grid = [row0 row1]
print(grid[0][0])
print(grid[0][2])
print(grid[1][1])
print(grid[1][2])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '1') return `grid[0][0]: expected 1 got ${lines[0]}`;
    if (lines[1] !== '3') return `grid[0][2]: expected 3 got ${lines[1]}`;
    if (lines[2] !== '5') return `grid[1][1]: expected 5 got ${lines[2]}`;
    if (lines[3] !== '6') return `grid[1][2]: expected 6 got ${lines[3]}`;
});

test('[regression] Nested array write arr[i][j] = val uses SlArray* element', () => {
    const output = compileAndRun(`
row0 = [0 0 0]
row1 = [0 0 0]
grid = [row0 row1]
grid[0][1] = 42
grid[1][2] = 99
print(grid[0][1])
print(grid[1][2])
print(grid[0][0])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '42') return `grid[0][1]: expected 42 got ${lines[0]}`;
    if (lines[1] !== '99') return `grid[1][2]: expected 99 got ${lines[1]}`;
    if (lines[2] !== '0') return `grid[0][0]: expected 0 got ${lines[2]}`;
});

test('[regression] Map property returns SlArray* correctly', () => {
    const output = compileAndRun(`
data = { items: [10 20 30] }
items = data.items
print(items[0])
print(items[2])
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '10') return `items[0]: expected 10 got ${lines[0]}`;
    if (lines[1] !== '30') return `items[2]: expected 30 got ${lines[1]}`;
});

test('[regression CLC seed] sl_map_store_value: map return retains local SlArray* (see clc_regression/)', () => {
    const output = compileAndRunSeedFile('regression_clc_map_local_arrays.seed');
    const lines = outputLines(output);
    if (lines[0] !== '8') return `xs[1]: expected 8 got ${lines[0]}`;
    if (lines[1] !== '1') return `ys[0]: expected 1 got ${lines[1]}`;
    if (lines[2] !== '42') return `tag: expected 42 got ${lines[2]}`;
});

test('[regression CLC seed] sl_map_store_value: nested SlMap* in literal (see clc_regression/)', () => {
    const output = compileAndRunSeedFile('regression_clc_map_nested_slmap.seed');
    const lines = outputLines(output);
    if (lines[0] !== '100') return `wrap.k: expected 100 got ${lines[0]}`;
});

test('[regression CLC seed] sl_map_set replace key releases old SlArray* (see clc_regression/)', () => {
    const output = compileAndRunSeedFile('regression_clc_map_set_replace_array.seed');
    const lines = outputLines(output);
    if (lines[0] !== '10') return `nums[0]: expected 10 got ${lines[0]}`;
    if (lines[1] !== '20') return `nums[1]: expected 20 got ${lines[1]}`;
});

test('[regression] Map property returns double correctly', () => {
    const output = compileAndRun(`
fn makeData() {
    return { price: 9.99 count: 5 }
}
d = makeData()
total = d.price * d.count
print(floor(total * 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '499') return `total: expected 499 got ${lines[0]}`;
});

test('[regression] push() infers double element type', () => {
    const output = compileAndRun(`
arr = []
push(arr 1.5)
push(arr 2.5)
push(arr 3.5)
s = arr[0] + arr[1] + arr[2]
print(floor(s * 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '75') return `sum: expected 75 got ${lines[0]}`;
});

test('[regression] sl_arr_avg F64 fast path returns double', () => {
    const output = compileAndRun(`
arr = [2.0 4.0 6.0]
a = avg(arr)
print(floor(a * 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '40') return `avg: expected 40 got ${lines[0]}`;
});

test('[regression] Function return type inferred as SlMap* for map returns', () => {
    const output = compileAndRun(`
fn getCoord() {
    return { x: 3 y: 7 }
}
c = getCoord()
print(c.x)
print(c.y)
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '3') return `c.x: expected 3 got ${lines[0]}`;
    if (lines[1] !== '7') return `c.y: expected 7 got ${lines[1]}`;
});

test('[regression] NumberLiteral with decimal point inferred as double', () => {
    const output = compileAndRun(`
x = 3.0
y = x + 1
print(floor(y * 10))
z = 5.0 * 2
print(floor(z * 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '40') return `3.0+1: expected 40 got ${lines[0]}`;
    if (lines[1] !== '100') return `5.0*2: expected 100 got ${lines[1]}`;
});

test('[regression] Physics-style double array computation (physics_demo_clc pattern)', () => {
    const output = compileAndRun(`
pos = [0.0 0.0]
vel = [1.5 2.0]
pos[0] = pos[0] + vel[0]
pos[1] = pos[1] + vel[1]
pos[0] = pos[0] + vel[0]
pos[1] = pos[1] + vel[1]
print(floor(pos[0] * 10))
print(floor(pos[1] * 10))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '30') return `pos[0]: expected 30 got ${lines[0]}`;
    if (lines[1] !== '40') return `pos[1]: expected 40 got ${lines[1]}`;
});

test('[regression] Nested array with double elements (lumen_lite pattern)', () => {
    const output = compileAndRun(`
row0 = [0.0 0.0 0.0]
row1 = [0.0 0.0 0.0]
grid = [row0 row1]
grid[0][1] = 5.5
grid[1][2] = 7.25
v1 = grid[0][1]
v2 = grid[1][2]
print(floor(v1 * 100))
print(floor(v2 * 100))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '550') return `grid[0][1]: expected 550 got ${lines[0]}`;
    if (lines[1] !== '725') return `grid[1][2]: expected 725 got ${lines[1]}`;
});

test('while-loop string reset (StringBuilder opt must resync length)', () => {
    // Regression: a tracked string var fully reassigned inside the loop (`seg = ""`)
    // used to be rewritten to `_sb_seg.data = strdup("")` WITHOUT resetting `.len`.
    // Later `sl_sb_append` then wrote at the stale offset -> silent wrong result.
    // This exact shape broke compile-time `import` inlining: the seed's `importNormalize`
    // returned an empty path ("Import error: module not found: ").
    const output = compileAndRun(`
fn tail(s) {
  seg = ""
  i = 0
  n = len(s)
  while i < n {
    c = charAt(s i)
    if c == "/" { seg = "" } else { seg = seg + c }
    i = i + 1
  }
  return seg
}
print(tail("ab/cd"))
print(tail("xy"))
`, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== 'cd') return `reset-then-append: expected cd got ${lines[0]}`;
    if (lines[1] !== 'xy') return `no-reset path: expected xy got ${lines[1]}`;
});

/**
 * R1（运行时变量被误内联成字面量标识符）回归。
 *
 * `node[k]`（键类型未知）会把 `node` 推断成 SlArray*；此时 `node.type` 曾生成
 * `sl_arr_get(sl_node, (long long)type)` —— 字段名变成裸 C 标识符，gcc/tcc 都拒编。
 * 正确语义是「读映射字段」：字段名必须带引号走 sl_map_get。
 */
test('R1: static member name on array-inferred object stays a quoted map key', () => {
    const seed = `fn probe(node, keysOf) {
  ks = keysOf(node)
  i = 0
  while i < len(ks) {
    k = ks[i]
    v = node[k]
    i = i + 1
  }
  return node.type
}
print(probe({type: 7}, (o)=>["type"]))
`;
    const c = getCli().compileToC(seed);
    if (/\(long long\)type\b/.test(c)) return 'field name leaked as bare C identifier';
    if (!/sl_map_get\(\(SlMap\*\)\(sl_node\), "type"/.test(c)) return 'missing quoted map-key read';
    const output = compileAndRun(seed, ++testId);
    const lines = outputLines(output);
    if (lines[0] !== '7') return `expected 7 got ${lines[0]}`;
});

// Leave no artefacts behind: this test creates TMPDIR for its C/EXE scratch files.
try {
    if (fs.readdirSync(TMPDIR).length === 0) fs.rmdirSync(TMPDIR);
} catch (e) {}

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed, ${skipped} skipped`);
console.log('-'.repeat(60));
if (COMPILER_SKIP_REASON) {
    console.log(`  Note: ${skipped} test(s) not executed — ${COMPILER_SKIP_REASON}`);
} else if (skipped > 0) {
    console.log(`  Note: ${skipped} test(s) skipped (platform or prerequisite not applicable).`);
}
if (failed > 0) process.exit(1);
