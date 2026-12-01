#!/usr/bin/env node
/**
 * Phase 4 任务 C（core 层）门禁：种子实现 vs JS 参考。
 *
 * core 层没有「字节码」可对拍，所以判据换成**穷举值域矩阵**：
 * 对每个被替换的函数，构造一组覆盖全部类型分支的样本，两两组合逐一比对。
 * 比「跑语料输出一致」强得多——语料只会覆盖到少数分支。
 *
 * 结构照 `verify-vm-compiler-seed.js`：
 *   1) 父进程**不能**设开关，否则 JS 参考同源假绿（这里显式 delete + 检查）；
 *   2) 每例都断言「种子确实被调用过」（calls > 0），否则两侧都退化成空跑也会全绿。
 */
'use strict';

const path = require('path');

const ROOT = path.join(__dirname, '..');
const { createSeedCore } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'core_seed.js'));
const { seedEquals: jsSeedEquals } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'value_ops.js'));

// 覆盖 seedEquals 全部分支的样本：
//   - nullish（null / undefined）与 false 的互等
//   - === 命中的同值对（0 / -0 / "" / "0" / true / false / 同一对象引用）
//   - 不命中的跨类型对（"1" vs 1、0 vs false、[] vs []、NaN vs NaN）
const SAMPLES = [
    ['null', null],
    ['undefined', undefined],
    ['false', false],
    ['true', true],
    ['0', 0],
    ['-0', -0],
    ['1', 1],
    ['-1', -1],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['emptyStr', ''],
    ['str0', '0'],
    ['str1', '1'],
    ['strA', 'a'],
    ['emptyArr', []],
    ['arr1', [1]],
    ['emptyObj', {}],
    ['obj1', { a: 1 }],
    ['fn', function sample() {}],
    ['symbol', Symbol('s')],
    ['bigint', 1n],
    ['date', new Date(0)],
];

let total = 0;
let failed = 0;

function main() {
    if (process.env.SEED_VM_CORE_SEED) {
        console.error('  FAIL: 父进程设了 SEED_VM_CORE_SEED，JS 参考会与种子同源（假绿）');
        console.error('        请清掉环境变量后重跑。');
        process.exit(1);
    }

    const seedCore = createSeedCore(true);
    if (!seedCore || typeof seedCore.seedEquals !== 'function') {
        console.error('  FAIL: 种子 seedEquals 未装配成功');
        process.exit(1);
    }

    // 计数包装：证明种子真的被调用了，而不是两侧都走 JS
    let seedCalls = 0;
    const seedFn = seedCore.seedEquals;
    const seedEquals = (a, b) => { seedCalls++; return seedFn(a, b); };

    // 1) 穷举矩阵
    for (let i = 0; i < SAMPLES.length; i++) {
        for (let j = 0; j < SAMPLES.length; j++) {
            const [na, a] = SAMPLES[i];
            const [nb, b] = SAMPLES[j];
            total++;
            let want, wantErr = null;
            try { want = jsSeedEquals(a, b); } catch (e) { wantErr = String(e && e.message || e); }
            let got, gotErr = null;
            try { got = seedEquals(a, b); } catch (e) { gotErr = String(e && e.message || e); }
            if (wantErr !== gotErr || want !== got) {
                console.error(`  FAIL seedEquals(${na}, ${nb}): js=${wantErr ? 'ERR ' + wantErr : want} seed=${gotErr ? 'ERR ' + gotErr : got}`);
                failed++;
            }
        }
    }

    // 2) 别名一致性：同类型但不同引用必须与 JS 一致（[] vs [] 为 false）
    total++;
    if (seedEquals([], []) !== jsSeedEquals([], [])) {
        console.error('  FAIL: 两个不同数组引用应不相等');
        failed++;
    }

    // 3) 防假绿：种子必须真的被调用
    total++;
    if (seedCalls < SAMPLES.length * SAMPLES.length) {
        console.error(`  FAIL: 种子只被调用 ${seedCalls} 次，少于矩阵规模 ${SAMPLES.length * SAMPLES.length}`);
        failed++;
    }

    if (failed) {
        console.error(`\n  RESULT: ${failed}/${total} FAILED`);
        process.exit(1);
    }
    console.log(`  RESULT: ${total}/${total} PASS`);
    console.log(`  seedEquals 穷举 ${SAMPLES.length}×${SAMPLES.length} 值域矩阵逐例一致（种子调用 ${seedCalls} 次）。`);
}

main();
