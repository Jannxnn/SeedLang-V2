/**
 * CLC 映射字段类型回归：字段用作字符串内置实参时的分派。
 *
 * 2026-11-16 修的两处：
 *   1. `seedFunctionParamTypesFromStructure` 只认首参是 Identifier，
 *      `includes(expr.value, ".")` 这种**字段访问**首参完全漏掉，字段被推成 long long，
 *      生成 `sl_arr_includes(sl_to_int(sl_map_get(expr,"value",…)), ".")` —— 两处类型错。
 *      现补一条从字符串内置实参反推字段类型的规则。
 *   2. `cExpr` 的 Member 兜底分支无条件生成 `sl_to_int(sl_map_get(obj, prop, …))`，
 *      即使字段提示明确是 `char*`。对象的静态类型常被推错（自举产物里
 *      `isIntExpr(expr)` 的 expr 是 char*、实际是映射），于是映射取值被 `sl_to_int`
 *      成整数、与字符串字面量比较恒 false，并级联出成百上千条 int/pointer 错误。
 *      现按字段提示分派 `.sval` / `.mval` / `.aval` / `.dval`，必要时把对象强转成 SlMap*。
 *
 * 量化：`selfhost/clc/clc.seed` 的 gcc 错误 312 → 84。
 *
 * 需要本机 C 编译器；没有就整体 SKIP。
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { resolveGcc, envWithCompilerOnPath } = require(path.join(__dirname, '..', '..', 'tools', 'resolve-gcc.js'));
const GCC = (() => {
    const g = resolveGcc();
    return g ? g.replace(/^"|"$/g, '') : null;
})();
const GCC_ENV = envWithCompilerOnPath(GCC);
const TMPDIR = path.join(os.tmpdir(), `seed-clc-fields-${process.pid}-${Date.now()}`);
if (!fs.existsSync(TMPDIR)) fs.mkdirSync(TMPDIR, { recursive: true });

const CLI = path.join(__dirname, '..', '..', 'dist', 'cli.js');
let _cli = null;
function getCli() {
    if (!_cli) _cli = require(CLI);
    return _cli;
}

function probeCompiler() {
    if (!GCC) return 'no C compiler found (set SEED_GCC or CC)';
    const src = path.join(TMPDIR, '_probe.c');
    const exe = path.join(TMPDIR, '_probe.exe');
    try {
        fs.writeFileSync(src, '#include <stdio.h>\nint main(void){ printf("ok"); return 0; }\n');
        execFileSync(GCC, ['-O0', '-o', exe, src], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const r = spawnSync(exe, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        return (r.stdout || '').trim() === 'ok' ? null : 'C compiler produced no output';
    } catch (e) {
        return 'C compiler unusable: ' + String((e && e.stderr) || e.message).split('\n')[0].slice(0, 120);
    } finally {
        try { fs.unlinkSync(src); } catch (e) { /* 忽略 */ }
        try { fs.unlinkSync(exe); } catch (e) { /* 忽略 */ }
    }
}

const SKIP_REASON = probeCompiler();
if (SKIP_REASON) console.log(`  [SKIP-NOTE] ${SKIP_REASON}\n`);

let testId = 0;

function runInterpreter(seedCode) {
    const f = path.join(TMPDIR, `i_${++testId}.seed`);
    fs.writeFileSync(f, seedCode);
    try {
        const r = spawnSync(process.execPath, [CLI, f], { encoding: 'utf-8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
        return (r.stdout || '').replace(/\r\n/g, '\n').split('\n')
            .filter(l => !/^\[General Mode\]/.test(l)).join('\n').trim();
    } finally {
        try { fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
    }
}

function compileAndRun(seedCode) {
    const id = ++testId;
    const cFile = path.join(TMPDIR, `a_${id}.c`);
    const exeFile = path.join(TMPDIR, `a_${id}.exe`);
    try {
        const cCode = getCli().compileToC(seedCode);
        fs.writeFileSync(cFile, cCode);
        execFileSync(GCC, ['-O0', '-w', '-o', exeFile, cFile, '-lm'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env: GCC_ENV });
        const r = spawnSync(exeFile, [], { encoding: 'utf-8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
        return { stdout: (r.stdout || '').replace(/\r\n/g, '\n').trim(), cCode };
    } finally {
        try { fs.rmSync(cFile, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
        try { fs.rmSync(exeFile, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (e) { /* 忽略 */ }
    }
}

function parity(seedCode) {
    const want = runInterpreter(seedCode);
    const got = compileAndRun(seedCode);
    return got.stdout === want || `interpreter ${JSON.stringify(want)}, clc ${JSON.stringify(got.stdout)}`;
}

let passed = 0, failed = 0, skipped = 0;
function test(name, fn) {
    if (SKIP_REASON) { console.log(`  [SKIP] ${name}`); skipped++; return; }
    try {
        const r = fn();
        if (r === true || r === undefined) { console.log(`  [OK] ${name}`); passed++; }
        else { console.log(`  [FAIL] ${name}: ${r}`); failed++; }
    } catch (e) {
        console.log(`  [FAIL] ${name}: ${String(e.message).split('\n')[0]}`);
        failed++;
    }
}

console.log('='.repeat(60));
console.log('  CLC map field types');
console.log('='.repeat(60));

test('字段作 includes 首参：走字符串版、值一致', () => {
    const src = `
fn hasDot(expr) {
  return includes(expr.value ".")
}
x = {value: "a.b"}
y = {value: "ab"}
if hasDot(x) { print("yes") } else { print("no") }
if hasDot(y) { print("yes") } else { print("no") }
`;
    const r = compileAndRun(src);
    if (!r.cCode.includes('sl_str_includes')) {
        return 'generated C did not use sl_str_includes (field type still lost)';
    }
    const want = runInterpreter(src);
    return r.stdout === want || `interpreter ${JSON.stringify(want)}, clc ${JSON.stringify(r.stdout)}`;
});

test('字段与字符串字面量比较：恒假问题已消除', () => parity(`
fn kind(expr) {
  if expr.type == "NumberLiteral" { return "num" }
  return "other"
}
a = {type: "NumberLiteral"}
b = {type: "Identifier"}
print(kind(a))
print(kind(b))
`));

test('递归映射形参 + 多字段（自举语料 isIntExpr 形态）', () => parity(`
fn isIntExpr(expr) {
  if expr.type == "NumberLiteral" {
    return includes(expr.value ".")
  }
  if expr.type == "BinaryExpr" {
    return isIntExpr(expr.left) && isIntExpr(expr.right)
  }
  return false
}
x = {type: "NumberLiteral", value: "12"}
y = {type: "NumberLiteral", value: "1.5"}
if isIntExpr(x) { print("int") } else { print("float") }
if isIntExpr(y) { print("int") } else { print("float") }
`));

test('同一映射对象上的布尔字段也统一强转', () => parity(`
fn f(expr) {
  if expr.type == "Member" {
    if expr.computed { return 1 }
  }
  return 0
}
x = {type: "Member", computed: true}
y = {type: "Member", computed: false}
print(f(x))
print(f(y))
`));

test('顶层嵌套映射字段（原缺陷：编译过但运行时空指针 / 打印 0）', () => parity(`
s = '{"user":{"name":"Ada"}}'
o = jsonParse(s)
result = o.user.name
print(result)
`));

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}, Skipped: ${skipped}`);
try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (e) { /* 不存在或被占用都无所谓 */ }
if (failed > 0) process.exit(1);
