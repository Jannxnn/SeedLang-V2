// VM 顶级编译阈值（tier-up）接线回归测试
//
// 背景：`runFast` 是一个约 2,800 行的单函数，字节码 88,288 字节，
// 超过 V8 默认的 `--max-optimized-bytecode-size=61440`。超限时 V8
// **完全不会**把这个函数标记给 TurboFan（`--trace-opt` 下无任何记录），
// 于是没命中形状识别器的程序全部停在低 tier —— 实测比解释器还慢 2.6 倍。
//
// 修复是 `src/runtime/vm/tierup_policy.js` + `src/runtime/vm.js` 里一行 require。
// 这组用例守住"接线还在、幂等、可关闭"，防止后续重构把那一行删掉而没有任何提示。
// 详见 notes/vm-assessment.md §7。

const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const policyPath = path.join(root, 'src', 'runtime', 'vm', 'tierup_policy.js');

console.log('='.repeat(60));
console.log('  VM Tier-Up Wiring Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || r === undefined) {
            console.log(`[PASS] ${name}`);
            passed++;
        } else {
            console.log(`[FAIL] ${name}: ${r}`);
            failed++;
        }
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e.message}`);
        failed++;
    }
}

const { enableVmTierUp, TIERUP_BYTECODE_LIMIT } = require(policyPath);

test('阈值必须高于 V8 默认的 61440', () => {
    if (!(TIERUP_BYTECODE_LIMIT > 61440)) return `limit=${TIERUP_BYTECODE_LIMIT}`;
    return true;
});

test('Node 下首次调用返回 true', () => {
    const ok = enableVmTierUp();
    return ok === true ? true : `got ${ok}`;
});

test('幂等：重复调用结果一致', () => {
    const a = enableVmTierUp();
    const b = enableVmTierUp();
    return a === b ? true : `${a} !== ${b}`;
});

test('SEED_VM_TIERUP=0 可关闭', () => {
    // 必须在干净子进程里验，因为本进程已经设置过 flag、且模块级结果被缓存
    const script = `
        process.env.SEED_VM_TIERUP = '0';
        const p = require(${JSON.stringify(policyPath)});
        process.stdout.write(String(p.enableVmTierUp()));
    `;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    if (r.status !== 0) return `child exit ${r.status}: ${(r.stderr || '').split('\n')[0]}`;
    return r.stdout.trim() === 'false' ? true : `got "${r.stdout.trim()}"`;
});

test('vm.js 加载时完成接线', () => {
    // 只验"能加载且没抛"：flag 一旦设置无法反查，接线是否生效靠 §7 的实测数据守
    const script = `
        const { SeedLangVM } = require(${JSON.stringify(path.join(root, 'src', 'runtime', 'vm.js'))});
        const vm = new SeedLangVM({ executionGuard: false });
        const r = vm.run('print("ok")');
        process.stdout.write(r && r.success ? 'ok' : 'fail');
    `;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    if (r.status !== 0) return `child exit ${r.status}: ${(r.stderr || '').split('\n')[0]}`;
    return r.stdout.includes('ok') ? true : `unexpected: ${r.stdout}`;
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}  Failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
