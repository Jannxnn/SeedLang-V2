// VM 常量上界循环展开回归测试
//
// 背景：字节码 VM 的 JIT 会把「上界是字面量」的 while 循环展开（4 倍或 2 倍）。
// 展开前它会先把循环体里的计数器自增语句剥离，因为递进由 for 的第三段负责。
//
// 缺陷：剥离只用两条正则 —— `i++;` 和 `i+=1;`。但本编译器在多数情况下生成的是
// `i=(i+1);`，正则匹配不到。于是展开出来的形状是：
//     for(;i<N;i+=4){ ...body(含 i=i+1)... }
// 每轮实际前进 5，跳过元素。表现分两种，都很糟：
//   - 上界 100 的数组求和只累加 80 个元素（静默算错，不报错）
//   - 上界正好等于数组长度时越界读到 undefined，结果变成 NaN
//
// 修复：补一条 `i=(i+1);` 的剥离规则；并加护栏——剥离后若循环体仍在写循环变量，
// 直接放弃展开，走朴素循环。展开只是性能优化，正确性优先。
//
// 这组用例覆盖 8/12/16/100 四种上界（分别命中 4 倍展开、4 倍展开、整倍、非整倍），
// 并对照解释器——两条后端必须给出同一答案。

const path = require('path');
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  VM Loop Unroll Regression Tests');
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

/** 用字节码 VM 跑一段 SeedLang，返回输出行；失败时返回错误描述。 */
function runOnVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    if (!r || !r.success) return { error: String((r && r.error) || 'unknown').split('\n')[0] };
    return { output: (r.output || []).join('|') };
}

/** 用解释器跑同一段代码（Interp.run 直接打印到 console，这里截获）。 */
function runOnInterp(src) {
    const out = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    try {
        Interp.run(src);
    } catch (e) {
        return { error: String(e && e.message || e).split('\n')[0] };
    } finally {
        console.log = origLog;
        console.error = origError;
    }
    return { output: out.join('|') };
}

/** 断言 VM 输出与解释器一致。 */
function sameAsInterp(src, label) {
    const a = runOnVm(src);
    const b = runOnInterp(src);
    if (a.error) return `VM 报错: ${a.error}`;
    if (b.error) return `解释器报错: ${b.error}`;
    if (a.output !== b.output) return `${label} 不一致: VM=${a.output} / interp=${b.output}`;
    return true;
}

const arr8 = `
a = []
k = 0
while k < 8 { push(a k + 1.0) k = k + 1 }
`;
const arr100 = `
a = []
k = 0
while k < 100 { push(a 1.0) k = k + 1 }
`;

// 上界 8：恰好等于数组长度，修复前越界读 undefined → NaN
test('上界 8 的数组求和（4 倍展开边界）', () =>
    sameAsInterp(arr8 + `
fn s8(arr) { s = 0.0 j = 0 while j < 8 { s = s + arr[j] j = j + 1 } return s }
print("R " + str(s8(a)))
`, 'bound8'));

// 上界 16：数组更长，越界不触发，但会跳元素
test('上界 16 的数组求和（4 倍展开）', () => {
    const src = `
a = []
k = 0
while k < 16 { push(a k + 1.0) k = k + 1 }
fn s16(arr) { s = 0.0 j = 0 while j < 16 { s = s + arr[j] j = j + 1 } return s }
print("R " + str(s16(a)))
`;
    const r = runOnVm(src);
    if (r.error) return `VM 报错: ${r.error}`;
    // 1..16 求和 = 136
    return r.output === 'R 136' ? true : `期望 R 136，实际 ${r.output}`;
});

// 上界 100：修复前只累加 80 个（每轮前进 5，读 4 个）
test('上界 100 的数组求和（非整倍 4 倍展开）', () => {
    const src = arr100 + `
fn s100(arr) { s = 0.0 j = 0 while j < 100 { s = s + arr[j] j = j + 1 } return s }
print("R " + str(s100(a)))
`;
    const r = runOnVm(src);
    if (r.error) return `VM 报错: ${r.error}`;
    return r.output === 'R 100' ? true : `期望 R 100，实际 ${r.output}`;
});

// 上界 4/6：2 倍展开分支，同样不能被自增污染
test('上界 4 与 6 的数组求和（2 倍展开）', () =>
    sameAsInterp(arr8 + `
fn s4(arr) { s = 0.0 j = 0 while j < 4 { s = s + arr[j] j = j + 1 } return s }
fn s6(arr) { s = 0.0 j = 0 while j < 6 { s = s + arr[j] j = j + 1 } return s }
print("R " + str(s4(a)) + " " + str(s6(a)))
`, 'bound4/6'));

// 循环体里同时读写数组（写回），确认展开没有把下标算错
test('展开循环内的数组写回', () =>
    sameAsInterp(`
a = []
k = 0
while k < 12 { push(a k + 0.0) k = k + 1 }
fn bump(arr) {
    j = 0
    while j < 12 { arr[j] = arr[j] * 2.0 + 1.0 j = j + 1 }
    return arr[11]
}
print("R " + str(bump(a)) + " " + str(a[0]))
`, 'writeback'));

// ---------- 全局上限（LOOP_LT_GLOBAL2，2026-11-18） ----------
//
// `while i < limit`（右端为全局变量）此前不融合 → 不命中 loop-JIT。
// 新操作码 LOOP_LT_GLOBAL2 融合后走与 op 96 相同的基建。
// 上限为活读：体中修改 limit 的语义必须与解释器一致。

test('全局上限的数组求和（顶层 LOOP_LT_GLOBAL2）', () =>
    sameAsInterp(`
a = []
k = 0
while k < 8 { push(a k + 1.0) k = k + 1 }
limit = 8
t = 0.0
j = 0
while j < limit { t = t + a[j] j = j + 1 }
print("R " + str(t))
`, 'gv-limit-sum'));

test('嵌套全局上限循环（三层，MLP 形状）', () =>
    sameAsInterp(`
n = 8
acc = 0.0
s = 0
while s < n {
    j = 0
    while j < n {
        k = 0
        while k < n { acc = acc + 1.0 k = k + 1 }
        j = j + 1
    }
    s = s + 1
}
print("R " + str(acc))
`, 'gv-nested'));

test('体中修改上限（活读语义）', () =>
    sameAsInterp(`
limit = 6
t = 0.0
j = 0
while j < limit {
    t = t + 1.0
    limit = limit - 1
    j = j + 1
}
print("R " + str(t))
`, 'gv-live-limit'));

test('全局上限循环命中 loop-JIT 缓存', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
limit = 10
t = 0.0
j = 0
while j < limit { t = t + j j = j + 1 }
`);
    if (!r || !r.success) return 'VM 运行失败';
    const entries = Object.values(vm._vm._loopJitCache || {});
    return entries.some(v => typeof v === 'function') ? true
        : 'LOOP_LT_GLOBAL2 未命中 loop-JIT（缓存: ' + JSON.stringify(entries.map(v => typeof v)) + '）';
});

// ---------- 方法调用（2026-11-19） ----------
//
// loop-JIT 把 `obj.method(...)` 内联成 JS 调用后，语句级 POP 曾把被丢弃的表达式
// 静默吞掉：`while i < N { p.bump(1) i = i + 1 }` 里的 bump 等于没执行（输出错误
// 且无声）。这条用例锁住「方法调用语句必须保留副作用」。
test('循环里的方法调用语句保留副作用', () =>
    sameAsInterp(`
class Point {
  fn init(x) { this.x = x }
  fn bump(d) { this.x = this.x + d }
  fn get() { return this.x }
}
p = Point(0)
i = 0
while i < 10 { p.bump(2) i = i + 1 }
print("R " + str(p.get()))
`, 'method-stmt-pop'));

test('简单方法体命中原生编译缓存', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
class C { fn init(v) { this.v = v } fn twice() { return this.v * 2 } }
c = C(3)
print(c.twice())
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    const out = (r.output || []).join('|');
    if (out !== '6') return `输出异常: ${out}`;
    const cls = (vm._vm._globalVals || []).find(v => v && v._type === 'class' && v.name === 'C');
    if (!cls) return '未找到 class C';
    return typeof cls.methods.twice._nativeMethod === 'function'
        ? true : 'twice 未编译为原生方法';
});

test('含循环的方法回退解释路径且结果正确', () =>
    sameAsInterp(`
class M {
  fn init() { this.n = 0 }
  fn addWhile(k) {
    j = 0
    while j < k { this.n = this.n + 1 j = j + 1 }
    return this.n
  }
}
m = M()
print("R " + str(m.addWhile(5)))
`, 'method-fallback'));

test('实例方法包装在实例间共享（调用点保持单态）', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
class K { fn init(v) { this.v = v } fn val() { return this.v } }
a = K(1)
b = K(2)
print(a.val())
print(b.val())
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    const out = (r.output || []).join('|');
    if (out !== '1|2') return `输出异常: ${out}`;
    const gv = vm._vm._globalVals || [];
    const a = gv.find(v => v && v._type === 'instance' && v._class === 'K' && v.v === 1);
    const b = gv.find(v => v && v._type === 'instance' && v._class === 'K' && v.v === 2);
    if (!a || !b) return '未找到实例';
    if (a.val !== b.val) return '包装函数未共享（调用点会退化为多态）';
    if (Object.prototype.hasOwnProperty.call(a, 'val')) return '方法仍是实例自有属性（应在共享原型上）';
    if (a.val() !== 1 || b.val() !== 2) return `this 绑定错误: a.val()=${a.val()} b.val()=${b.val()}`;
    return true;
});

test('类构造循环命中 loop-JIT（Box(i) → __call 运行时分派）', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
class Box { fn init(v) { this.v = v } fn get() { return this.v } }
i = 0
sum = 0
while i < 2000 { b = Box(i)  sum = sum + b.get()  i = i + 1 }
print("R " + str(sum))
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    const out = (r.output || []).join('|');
    if (out !== 'R 1999000') return `输出异常: ${out}`;
    const loops = Object.values(vm._vm._loopJitCache || {});
    return loops.some(f => typeof f === 'function') ? true : '类构造循环未命中 loop-JIT';
});

test('new 构造循环命中 loop-JIT 且结果正确', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
class Box { fn init(v) { this.v = v } fn get() { return this.v } }
i = 0
sum = 0
while i < 2000 { b = new Box(i)  sum = sum + b.get()  i = i + 1 }
print("R " + str(sum))
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    const out = (r.output || []).join('|');
    if (out !== 'R 1999000') return `输出异常: ${out}`;
    const loops = Object.values(vm._vm._loopJitCache || {});
    return loops.some(f => typeof f === 'function') ? true : 'new 构造循环未命中 loop-JIT';
});

test('实例内部引用移到共享原型（自有字段只剩 _type/_class + 用户字段）', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
class S { fn init(v) { this.v = v } fn val() { return this.v } }
s = S(7)
print(s.val())
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    if ((r.output || []).join('|') !== '7') return `输出异常: ${(r.output || []).join('|')}`;
    const gv = vm._vm._globalVals || [];
    const s = gv.find(v => v && v._type === 'instance');
    if (!s) return '未找到实例';
    if (Object.prototype.hasOwnProperty.call(s, '_methods')) return '_methods 仍是实例自有字段（应在共享原型上）';
    if (Object.prototype.hasOwnProperty.call(s, '_superClass')) return '_superClass 仍是实例自有字段（应在共享原型上）';
    const cls = gv.find(v => v && v._type === 'class' && v.name === 'S');
    if (!cls || s._methods !== cls.methods) return '原型上的 _methods 与 class 方法表不一致';
    return true;
});

test('原型方法直接是原生 this 版本（不再经过包装跳）', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
class K { fn init(v) { this.v = v } fn val() { return this.v } }
a = K(1)
b = K(2)
print(a.val())
print(b.val())
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    if ((r.output || []).join('|') !== '1|2') return `输出异常: ${(r.output || []).join('|')}`;
    const gv = vm._vm._globalVals || [];
    const a = gv.find(v => v && v._type === 'instance' && v.v === 1);
    if (!a) return '未找到实例';
    // 包装函数声明了 (a0,a1,a2)（length=3）；this 版原生方法 length=形参个数=0
    if (a.val.length !== 0) return `原型方法仍是包装函数（length=${a.val.length}）`;
    if (a.val() !== 1) return `this 绑定错误: ${a.val()}`;
    return true;
});

test('VM 类继承：原型上的 _superClass 仍能解析父类成员', () =>
    sameAsInterp(`
class Animal {
  fn init(name) { this.name = name }
  fn speak() { return this.name }
}
class Dog extends Animal {
  fn init(name) { super(name)  this.kind = "dog" }
  fn intro() { return this.speak() + ":" + this.kind }
}
d = Dog("rex")
print("R " + d.intro())
`, 'vm-inherit'));

test('多参构造（3/4 参）参数绑定正确', () =>
    sameAsInterp(`
class P3 {
  fn init(a b c) { this.s = a * 100 + b * 10 + c }
  fn get() { return this.s }
}
class P4 {
  fn init(a b c d) { this.s = a + b * 10 + c * 100 + d * 1000 }
  fn get() { return this.s }
}
p = P3(1 2 3)
q = P4(1 2 3 4)
print("R " + str(p.get()) + " " + str(q.get()))
`, 'ctor-arity'));

test('同一 VM 依次跑不同程序不复用错误的 loop-JIT 缓存', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const progA = `
sum = 0
i = 0
while i < 10 { sum = sum + i  i = i + 1 }
print(sum)
`;
    const progB = `
t = 0
k = 0
while k < 5 { t = t + 10  k = k + 1 }
print(t)
`;
    const outOf = (target) => {
        const r = target.run(progA);
        if (!r || !r.success) return { error: String((r && r.error) || 'unknown') };
        const ra = (r.output || []).join('|');
        const r2 = target.run(progB);
        if (!r2 || !r2.success) return { error: String((r2 && r2.error) || 'unknown') };
        const rb = (r2.output || []).join('|');
        const r3 = target.run(progA);
        const ra2 = r3 && r3.success ? (r3.output || []).join('|') : 'error';
        return { ra, rb, ra2 };
    };
    const fresh = outOf(new SeedLangVM({ executionGuard: false }));
    const shared = outOf(vm);
    if (fresh.error || shared.error) return `VM 报错: ${fresh.error || shared.error}`;
    if (fresh.ra !== '45' || fresh.rb !== '50') return `基线异常: ${fresh.ra} / ${fresh.rb}`;
    if (shared.ra !== fresh.ra || shared.rb !== fresh.rb || shared.ra2 !== fresh.ra) {
        return `共享 VM 复用了错误的循环 JIT: ${shared.ra} / ${shared.rb} / ${shared.ra2}（期望 45 / 50 / 45）`;
    }
    return true;
});

// ---------- 小数常量与 JIT 源码优化（2026-11-19） ----------
//
// `_optimizeJitVSrc` 曾把 `v1*0.5` 当成 `v1*0` 优化成 `0.5`（**静默算错**），
// 把 `v1+0.01` 当成 `v1+0` 优化成 `v1.01`（语法错误 → 整条循环 JIT 失效，
// 回退解释路径）。修复：`0` 后必须不是数字或小数点。
test('循环内小数乘法不被误优化（x * 0.5）', () =>
    sameAsInterp(`
x = 10.0
i = 0
while i < 3 { x = x * 0.5  i = i + 1 }
print("R " + str(x))
`, 'decimal-mul-half'));

test('循环内小数乘法不被误优化（x * 0.25）', () =>
    sameAsInterp(`
x = 8.0
i = 0
while i < 2 { x = x * 0.25  i = i + 1 }
print("R " + str(x))
`, 'decimal-mul-quarter'));

test('push 实参里的小数加法仍命中 loop-JIT', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
acc = 0.0
h = []
i = 0
while i < 4 { acc = acc + 0.01  push(h acc + 0.01)  i = i + 1 }
print(len(h))
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    if ((r.output || []).join('|') !== '4') return `输出异常: ${(r.output || []).join('|')}`;
    const fns = Object.values(vm._vm._loopJitCache || {});
    return fns.some(f => typeof f === 'function')
        ? true
        : '含小数加法的循环未命中 loop-JIT（源码优化产生了非法 JS）';
});

test('循环内字符串拼接不被误优化（s = s + 1）', () =>
    sameAsInterp(`
s = "a"
i = 0
while i < 3 { s = s + 1  i = i + 1 }
print("R " + s)
`, 'string-concat-plus1'));

test('字符串上的 +0 / 0+ / *1 / 1* 保持解释器语义', () =>
    sameAsInterp(`
s = "3"
a = null
b = null
c = null
d = null
i = 0
while i < 2 {
  a = s + 0
  b = 0 + s
  c = s * 1
  d = 1 * s
  i = i + 1
}
print("R " + a + " " + b + " " + type(c) + " " + d)
`, 'string-algebra'));

test('常量烘焙的运行守卫：条件赋值后仍按真实上限执行', () => {
    const make = flag => `
flag = ${flag}
n = 10
if flag == 1 { n = 20 }
i = 0
sum = 0
while i < n { sum = sum + 1  i = i + 1 }
print("R " + str(sum))
`;
    const a = sameAsInterp(make(0), 'baked-guard-0');
    if (a !== true) return a;
    return sameAsInterp(make(1), 'baked-guard-1');
});

// for-in 融合循环（run_fast 的 JUMP_FALSE 处识别 GET idx / GET keys / len / LT）
test('for-in 数组求和与解释器一致', () =>
    sameAsInterp(`
a = [1 2 3 4 5]
s = 0
for x in a { s = s + x * 2 }
print("R " + str(s))
`, 'forin-sum'));

test('for-in 数组循环命中融合 JIT', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
a = [1 2 3 4 5]
s = 0
for x in a { s = s + x }
print(s)
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    if ((r.output || []).join('|') !== '15') return `输出异常: ${(r.output || []).join('|')}`;
    const fns = Object.values(vm._vm._forInJitCache || {});
    return fns.some(f => typeof f === 'function') ? true : 'for-in 未命中融合 JIT';
});

test('for-in 空数组不进入循环体', () =>
    sameAsInterp(`
s = 0
for x in [] { s = s + 1 }
print("R " + str(s))
`, 'forin-empty'));

test('for-in 里的 break / continue 回退解释路径且结果正确', () =>
    sameAsInterp(`
s = 0
for x in [1 2 3 4 5] {
  if x == 3 { continue }
  if x > 4 { break }
  s = s + x
}
print("R " + str(s))
`, 'forin-break-continue'));

test('for-in 里含 print 调用时不丢输出', () =>
    sameAsInterp(`
for w in ["a" "b"] { print(w) }
`, 'forin-print'));

test('嵌套 for-in 与函数内 for-in 结果正确', () =>
    sameAsInterp(`
fn sumAll(arr) {
  var s = 0
  for x in arr { s = s + x }
  return s
}
t = 0
for row in [[1 2] [3 4]] {
  t = t + sumAll(row)
}
print("R " + str(t))
`, 'forin-nested-fn'));

test('同一 VM 依次跑不同程序不复用错误的 for-in JIT 缓存', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const a = vm.run(`
a = [1 2 3]
s = 0
for x in a { s = s + x }
print(s)
`);
    // 结果对象是 VM 复用的缓存，第二次 run 会原地改写 output，必须先快照。
    const aOut = (a && a.output || []).join('|');
    const aOk = !!a && a.success;
    const b = vm.run(`
b = [10 20]
t = 0
for y in b { t = t + y }
print(t)
`);
    const bOut = (b && b.output || []).join('|');
    if (!aOk || aOut !== '6') return `首个程序输出异常: ${aOut}`;
    if (!b || !b.success || bOut !== '30') return `第二个程序输出异常: ${bOut}`;
    return true;
});

test('for-in 体内 if 分支与解释器一致', () =>
    sameAsInterp(`
s = 0
for x in [1 2 3 4 5 6] {
  if x % 2 == 0 { s = s + x }
}
print("R " + str(s))
`, 'forin-if'));

test('for-in 体内 if 分支命中融合 JIT', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
a = [1 2 3 4 5 6]
s = 0
for x in a {
  if x % 2 == 0 { s = s + x }
}
print(s)
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    if ((r.output || []).join('|') !== '12') return `输出异常: ${(r.output || []).join('|')}`;
    const fns = Object.values(vm._vm._forInJitCache || {});
    return fns.some(f => typeof f === 'function') ? true : '带 if 的 for-in 未命中融合 JIT';
});

test('for-in 体内 if/else 命中融合 JIT 且结果正确', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
s = 0
for x in [1 2 3] {
  if x > 1 { s = s + 10 } else { s = s + 1 }
}
print(s)
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    const out = (r.output || []).join('|');
    if (out !== '21') return `输出异常: ${out}`;
    const fns = Object.values(vm._vm._forInJitCache || {});
    return fns.some(f => typeof f === 'function') ? true : '带 if/else 的 for-in 未命中融合 JIT';
});

test('for-in 体内对象属性访问命中融合 JIT', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
items = [{ v: 1 } { v: 2 } { v: 3 } { v: 4 }]
s = 0
for it in items {
  if it.v > 2 { s = s + it.v }
}
print(s)
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    const out = (r.output || []).join('|');
    if (out !== '7') return `输出异常: ${out}`;
    const fns = Object.values(vm._vm._forInJitCache || {});
    return fns.some(f => typeof f === 'function') ? true : '对象属性访问的 for-in 未命中融合 JIT';
});

test('for-in 体内嵌套 if 命中融合 JIT', () => {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(`
s = 0
for x in [1 2 3 4] {
  if x > 1 {
    if x < 4 { s = s + x }
  }
}
print(s)
`);
    if (!r || !r.success) return `VM 运行失败: ${(r && r.error) || 'unknown'}`;
    const out = (r.output || []).join('|');
    if (out !== '5') return `输出异常: ${out}`;
    const fns = Object.values(vm._vm._forInJitCache || {});
    return fns.some(f => typeof f === 'function') ? true : '嵌套 if 的 for-in 未命中融合 JIT';
});

test('for-in 体内越界元素读取按 null 参与运算', () =>
    sameAsInterp(`
a = [1 2 3]
s = 0
for x in a {
  s = s + a[9]
}
print("R " + str(s))
`, 'forin-oob-read'));

test('for-in 对象迭代命中融合 JIT 且与回退路径一致', () => {
    const src = `
o = { a: 1 b: 2 }
s = 0
for v in o {
  s = s + v
}
print(s)
`;
    const jitVm = new SeedLangVM({ executionGuard: false });
    const jit = jitVm.run(src);
    const baseVm = new SeedLangVM({ executionGuard: false });
    baseVm._vm._compileGlobalLoop = () => null;
    const base = baseVm.run(src);
    const jitOut = (jit && jit.output || []).join('|');
    const baseOut = (base && base.output || []).join('|');
    if (jitOut !== baseOut) return `JIT 与回退路径不一致: ${jitOut} / ${baseOut}`;
    const fns = Object.values(jitVm._vm._forInJitCache || {});
    return fns.some(f => typeof f === 'function') ? true : '对象迭代未命中融合 JIT';
});

console.log('-'.repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);