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

console.log('-'.repeat(60));
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
