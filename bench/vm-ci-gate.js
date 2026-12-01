#!/usr/bin/env node
/**
 * VM 稳态性能门（CI 口径）。
 *
 * 为什么是 steady 而不是默认模式：`vm_vs_js` 默认每个 rep 新建 VM，测到的主要是
 * 「VM 构造 + 字节码编译 + loop-JIT 构建」的冷启动成本；同一负载热跑通常快 3–10 倍。
 * 性能回归应该看稳态，所以门禁固定用 `--steady`。
 *
 * 判定：
 *   1) 所有负载 parity 必须为 true（输出与手写 JS / 解释器一致）
 *   2) 每个负载的 VM 绝对耗时 <= baseline.vmMs * slack（默认 slack=2.5，机器差异大）
 *
 * 用法：
 *   node bench/vm-ci-gate.js                 # 跑门禁
 *   node bench/vm-ci-gate.js --write-baseline # 用当前结果刷新基线
 *   SEED_VM_GATE_SLACK=3 node bench/vm-ci-gate.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BASELINE_PATH = path.join(__dirname, 'vm-ci-baseline.json');
const SLACK = Math.max(1, Number(process.env.SEED_VM_GATE_SLACK) || 2.5);
const REPS = Math.max(1, Number(process.env.SEED_VM_GATE_REPS) || 3);
const WARM = Math.max(0, Number(process.env.SEED_VM_GATE_WARM) || 2);

function runBenchJson() {
    const r = spawnSync(process.execPath, [
        path.join(__dirname, 'vm_vs_js.js'),
        '--steady', '--json',
        '--reps', String(REPS),
        '--warm', String(WARM)
    ], { encoding: 'utf8', timeout: 600000, cwd: ROOT });
    if (r.status !== 0) {
        throw new Error(`vm_vs_js 运行失败（exit ${r.status}）: ${(r.stderr || r.stdout || '').slice(-400)}`);
    }
    const text = (r.stdout || '').trim();
    const start = text.indexOf('{');
    if (start < 0) throw new Error(`vm_vs_js 未输出 JSON: ${text.slice(-200)}`);
    return JSON.parse(text.slice(start));
}

function loadBaseline() {
    if (!fs.existsSync(BASELINE_PATH)) return null;
    try { return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')); } catch (_) { return null; }
}

function main() {
    const writeBaseline = process.argv.includes('--write-baseline');
    const report = runBenchJson();
    const results = report.results || [];
    if (results.length === 0) throw new Error('基准没有返回任何负载');

    if (writeBaseline) {
        const workloads = {};
        for (const r of results) workloads[r.name] = { vmMs: Number(r.vm.toFixed(2)) };
        fs.writeFileSync(BASELINE_PATH, JSON.stringify({
            generatedAt: new Date().toISOString(),
            mode: 'steady',
            reps: REPS,
            warm: WARM,
            workloads
        }, null, 2) + '\n', 'utf8');
        console.log(`[baseline] 已写入 ${path.relative(ROOT, BASELINE_PATH)}`);
        for (const [name, w] of Object.entries(workloads)) console.log(`  ${name.padEnd(8)} ${w.vmMs} ms`);
        return;
    }

    const baseline = loadBaseline();
    const failures = [];

    console.log('='.repeat(68));
    console.log('  VM 稳态性能门（steady，slack=' + SLACK + '×）');
    console.log('='.repeat(68));
    console.log('  workload   vm(ms)   ceiling   parity   result');

    for (const r of results) {
        const base = baseline && baseline.workloads ? baseline.workloads[r.name] : null;
        // 亚毫秒负载（fib 闭式、object 小循环）落在计时器噪声里，只查 parity，不查绝对耗时
        const tooSmall = base && base.vmMs < 1;
        const ceiling = base && !tooSmall ? base.vmMs * SLACK : NaN;
        let ok = true;
        const reasons = [];
        if (!r.parity) { ok = false; reasons.push('parity ✗'); }
        if (!base) {
            reasons.push('无基线（仅记录）');
        } else if (tooSmall) {
            reasons.push('太小，仅 parity');
        } else if (r.vm > ceiling) {
            ok = false;
            reasons.push(`超基线 ${(r.vm / base.vmMs).toFixed(2)}×`);
        }
        if (!ok) failures.push(`${r.name}: ${reasons.join(' / ')}`);
        console.log(
            '  ' + r.name.padEnd(10) +
            String(r.vm.toFixed(2)).padStart(7) + '   ' +
            (Number.isFinite(ceiling) ? String(ceiling.toFixed(1)).padStart(7) : '      -') + '   ' +
            (r.parity ? '  ✓   ' : '  ✗   ') + '   ' +
            (ok ? 'PASS' : 'FAIL ' + reasons.join(' / '))
        );
    }

    if (!baseline) {
        console.log('\n[gate] 没有基线文件，本次仅记录。运行 --write-baseline 生成。');
        return;
    }

    const missing = Object.keys(baseline.workloads).filter(n => !results.some(r => r.name === n));
    if (missing.length) failures.push(`基线中的负载未运行: ${missing.join(', ')}`);

    if (failures.length) {
        console.log('\n[gate] FAIL');
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
    console.log('\n[gate] PASS');
}

try {
    main();
} catch (e) {
    console.error('[gate] 执行失败: ' + (e && e.message ? e.message : e));
    process.exit(1);
}
