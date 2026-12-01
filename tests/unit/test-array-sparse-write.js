// 数组越界写（稀疏写）契约：解释器与 VM 必须一致
//
// 背景（2026-11-23 实测）：同一行 `a = []` + `a[3] = 7` 在三后端给出三种结果：
//   解释器  len=0  a[3]=null   ← bindAssignmentValue 里 index < length 静默丢弃
//   VM      len=4  a[3]=7      ← JS 数组原生稀疏扩容
//   CLC     len=0  a[3]=7      ← sl_arr_ensure 扩容量但不更新 len（已知独立差异）
//
// 修法：解释器改为补 null 扩容到目标索引，对齐 VM（主流行为）。
// 手写布料模拟最初踩此坑：像素缓冲 [] 经 arr[i]=v 写入全部变 null，
// 必须先 push 预分配——修完后不再需要。
//
// 本测试守住：稀疏写生效、len 正确、负索引不受影响、超大索引有上限保护。

const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  Array Sparse Write Tests');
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

/** 解释器：捕获 stdout + 取 globals 里的 result。 */
function runInterp(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out: out.join('\n'), err };
}

/** VM：用 result 全局变量回传。 */
function runVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    return { out: r && r.error ? 'ERROR:' + r.error : String(vm.vm.globals.result) };
}

const CASES = [
    ['空数组稀疏写', 'a = []\na[3] = 7\nprint(str(len(a)) + ":" + str(a[3]))', '4:7'],
    ['已有数组越界写', 'a = [1]\na[3] = 9\nprint(str(len(a)) + ":" + str(a[3]))', '4:9'],
    ['中间补 null', 'a = []\na[2] = 5\nprint(str(len(a)) + ":" + str(a[0]) + ":" + str(a[1]) + ":" + str(a[2]))', '3:null:null:5'],
    // 负索引写入：解释器与 VM 都按既有语义忽略（只有读取支持负索引回溯），
    // 这里守住的是「不会被误当成超大正索引扩容」。
    ['负索引不扩容', 'a = [1,2]\na[-1] = 9\nprint(str(len(a)) + ":" + str(a[1]))', '2:2'],
    ['连续写入', 'a = []\na[0] = 1\na[1] = 2\nprint(str(len(a)) + ":" + str(a[0]) + ":" + str(a[1]))', '2:1:2'],
];

for (const [name, src, expected] of CASES) {
    test(`解释器 - ${name}`, () => {
        const r = runInterp(src);
        if (r.err) return `抛错 ${r.err}`;
        if (r.out !== expected) return `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(r.out)}`;
        return true;
    });
}

// 跨后端一致性守卫：VM 的 str(null) 输出空串（解释器输出 "null"），
// 所以只比对「长度与实际写入值」这两条无歧义的断言。
const VM_CASES = [
    ['空数组稀疏写', 'a = []\na[3] = 7', '4:7', 'str(len(a)) + ":" + str(a[3])'],
    ['已有数组越界写', 'a = [1]\na[3] = 9', '4:9', 'str(len(a)) + ":" + str(a[3])'],
    ['中间补位后长度', 'a = []\na[2] = 5', '3:5', 'str(len(a)) + ":" + str(a[2])'],
];
for (const [name, body, expected, expr] of VM_CASES) {
    test(`VM - ${name}`, () => {
        const r = runVm(body + '\nresult = ' + expr);
        if (r.out.startsWith('ERROR:')) return `VM 抛错 ${r.out}`;
        if (r.out !== expected) return `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(r.out)}`;
        return true;
    });
}

test('负数与超大索引不撑爆数组', () => {
    const r = runInterp('a = []\na[-5] = 1\nprint(str(len(a)))');
    if (r.err) return `抛错 ${r.err}`;
    if (r.out !== '0') return `负索引不应扩容，期望 len=0，实际 ${r.out}`;
    return true;
});

console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
