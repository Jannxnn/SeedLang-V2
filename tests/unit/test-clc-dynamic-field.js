// 类字段在不同构造点类型冲突 ⇒ 降级为动态值 SlValue（2026-11-24）
//
// 背景：`class P { init(a, b) { this.a = a; this.b = b } }`
// 同时 `P(1, "x")` 和 `P("y", 2)` 时，结构体的字段与构造函数形参只能有一种
// C 类型。原先先到先得：`self->a` 是 long long，`sl_P_new` 的第二处调用却传
// char* → gcc `makes pointer from integer without a cast`（tcc 降级后运行崩溃）。
//
// 修法：构造点证据出现「数字 vs 指针」冲突时，字段与写入它的 init 形参一起
// 降级成 SlValue；构造/赋值/读取各处的装箱与解箱已经存在，补齐 cStmt 的
// 外部字段赋值与 super() 转交的字段映射。
//
// 本测试守住：直接打印、方法内算术/拼接/赋值、类外/分支内赋值、继承转交。

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const Interp = require(path.join(ROOT, 'dist', 'index.js'));
const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc'));

console.log('='.repeat(60));
console.log('  CLC dynamic class field tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || r === undefined) { console.log(`[PASS] ${name}`); passed++; }
        else { console.log(`[FAIL] ${name}: ${r}`); failed++; }
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e.message}`); failed++;
    }
}

function runOnInterpreter(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out: out.join('\n'), err };
}

function clcRun(src, tmpBase) {
    const seed = tmpBase + '.seed';
    const c = tmpBase + '.c';
    const exe = tmpBase + '.exe';
    fs.writeFileSync(seed, src);
    const gcc = findDefaultMingwGcc();
    const env = gcc ? envWithCompilerOnPath(gcc) : process.env;
    try {
        const raw = execFileSync(process.execPath, [CLI, seed, '--compile-c', '--run', '-o', c], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 240000,
            env,
        }).toString().replace(/\r\n/g, '\n');
        const lines = raw.split('\n');
        const at = lines.findIndex((l) => /^\s+Native:/.test(l));
        if (at < 0) return { err: `没有找到 Native 行：${raw.slice(-400)}` };
        return { out: lines.slice(at + 1).join('\n').trim() };
    } catch (e) {
        return { err: String((e && e.stderr) || (e && e.message) || e).slice(0, 500) };
    } finally {
        for (const f of [seed, c, exe]) { try { fs.unlinkSync(f); } catch { /* 忽略 */ } }
    }
}

function compare(name, src, tag) {
    const a = runOnInterpreter(src);
    const b = clcRun(src, path.join(os.tmpdir(), `${tag}-${process.pid}`));
    if (a.err) return `解释器抛错 ${a.err}`;
    if (b.err) return `编译/运行失败 ${b.err}`;
    const la = a.out.split('\n');
    const lb = b.out.split('\n');
    for (let i = 0; i < Math.max(la.length, lb.length); i++) {
        if (la[i] !== lb[i]) {
            return `第 ${i + 1} 行：解释器 ${JSON.stringify(la[i])} vs CLC ${JSON.stringify(lb[i])}`;
        }
    }
    return true;
}

const SRC_BASIC = [
    'class P {',
    '  init(a, b) {',
    '    this.a = a',
    '    this.b = b',
    '  }',
    '  dump() {',
    '    print(this.a)',
    '    print(this.b)',
    '  }',
    '}',
    'P(1, "x").dump()',
    'P("y", 2).dump()',
].join('\n') + '\n';

test('交叉类型的构造点：两个字段都按运行时 tag 打印', () =>
    compare('basic', SRC_BASIC, 'sl-dynfield-basic'));

const SRC_METHODS = [
    'class P {',
    '  init(a, b) {',
    '    this.a = a',
    '    this.b = b',
    '  }',
    '  sum() { return this.a + 1 }',
    '  setA(v) { this.a = v }',
    '  show() { print("a=" + this.a) }',
    '}',
    'p = P(1, "x")',
    'q = P("y", 2)',
    'print(p.a)',
    'print(q.b)',
    'print(p.sum())',
    'p.setA(7)',
    'print(p.a)',
    'p.setA("str")',
    'print(p.a)',
    'p.show()',
    'print(p.a == 7)',
    'print(p.a == "str")',
].join('\n') + '\n';

test('动态字段参与算术 / 拼接 / 比较 / 方法内赋值', () =>
    compare('methods', SRC_METHODS, 'sl-dynfield-methods'));

const SRC_OUTSIDE = [
    'class P {',
    '  init(a, b) {',
    '    this.a = a',
    '    this.b = b',
    '  }',
    '  setIf(v) {',
    '    if v != null {',
    '      this.a = v',
    '    }',
    '  }',
    '  getA() { return this.a }',
    '}',
    'p = P(1, "x")',
    'q = P("y", 2)',
    'p.setIf("nested")',
    'print(p.a)',
    'p.setIf(9)',
    'print(p.a)',
    'print(p.getA())',
    'print(q.getA())',
    'p.a = 42',
    'print(p.a)',
    'p.a = "outer"',
    'print(p.a)',
].join('\n') + '\n';

test('类外赋值与分支内赋值都按字段类型装箱', () =>
    compare('outside', SRC_OUTSIDE, 'sl-dynfield-outside'));

const SRC_INHERIT = [
    'class A {',
    '  init(x) { this.x = x }',
    '  show() { print(this.x) }',
    '}',
    'class B extends A {',
    '  init(y) { super(y) }',
    '}',
    'a = A(1)',
    'b = B("s")',
    'a.show()',
    'b.show()',
].join('\n') + '\n';

test('经 super() 转交的字段：祖先与子类形参一起降级', () =>
    compare('inherit', SRC_INHERIT, 'sl-dynfield-inherit'));

const SRC_CONTAINERS = [
    'class P {',
    '  init(a) { this.a = a }',
    '}',
    'p = P([1 2])',
    'q = P({"k": 3})',
    'print(p.a)',
    'print(q.a)',
    'print(len(p.a))',
    'print(p.a[1])',
    'print(q.a.k)',
    'p.a = [4 5]',
    'print(p.a)',
].join('\n') + '\n';

test('两种指针类型冲突（数组 vs 映射）也降级，读写不静默错值', () =>
    compare('containers', SRC_CONTAINERS, 'sl-dynfield-containers'));

const SRC_DYNAMIC_RETURN = [
    'class P {',
    '  init(a) { this.a = a }',
    '  get() { return this.a }',
    '}',
    'p = P(7)',
    'q = P("s")',
    'fn id(x) { return x }',
    'print(id(p.a))',
    'print(id(q.a))',
    'g = fn(x) { return x }',
    'print(g(p.a))',
].join('\n') + '\n';

test('动态形参的函数返回不再截成整数', () =>
    compare('dynamic-return', SRC_DYNAMIC_RETURN, 'sl-dynfield-return'));

const SRC_NULL_RETURN = [
    'fn f() {',
    '  let z = null',
    '  print(z)',
    '  return z',
    '}',
    'print(f())',
].join('\n') + '\n';

test('动态局部量 return 按运行时 tag 返回', () =>
    compare('null-return', SRC_NULL_RETURN, 'sl-dynfield-nullreturn'));

const SRC_METHOD_LOCAL = [
    'class P {',
    '  init(a) { this.a = a }',
    '  calc() {',
    '    t = this.a',
    '    return t + 1',
    '  }',
    '}',
    'p = P(4)',
    'q = P("t")',
    'print(p.calc())',
    'print(q.calc())',
].join('\n') + '\n';

test('方法内动态局部量与返回类型同步升级', () =>
    compare('method-local', SRC_METHOD_LOCAL, 'sl-dynfield-methodlocal'));

const SRC_UNARY = [
    'class P {',
    '  init(a) { this.a = a }',
    '}',
    'p = P(1)',
    'q = P("x")',
    'print(p.a + 1)',
    'print(q.a + "!")',
    'print(-p.a)',
    'print(-q.a)',
].join('\n') + '\n';

test('动态字段的一元负号走运行时取负', () =>
    compare('unary', SRC_UNARY, 'sl-dynfield-unary'));

console.log('-'.repeat(60));
console.log(`Passed: ${passed}, Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
