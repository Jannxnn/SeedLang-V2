// GPU 神经网络全栈回归门禁（bench/nn/gpu_lnn_smoke.seed）
//
// 覆盖：液态单元 / CfC / NCP / LTC / RK4 / Transformer / Hybrid / 严格 LTC /
//       截断 BPTT / GPT 训练 / KV cache 解码 / 批量解码 / checkpoint 往返 /
//       断点续训 / 架构消融。
//
// 判定：
//   - 必须由 gcc-O3 原生编译；降级 tcc 直接失败（历史上 CLC 类型推断退化曾导致
//     数值全面走样，只表现为「悄悄降级 + 参考解失败」）
//   - exe 退出码 0，且全部 SMOKE PASS 标记与不变量（梯度对拍、|diff|=0、
//     参数规模、批量/单条一致性）都出现
//   - 本机无 OpenCL 时默认 SKIP（退出码 0）；SEED_NN_REQUIRE_GPU=1 时视为失败
//
// Env:
//   SEED_NN_COMPILE_TIMEOUT  编译等待（ms，默认 600000）
//   SEED_NN_RUN_TIMEOUT      运行等待（ms，默认 1800000）
//   SEED_NN_REQUIRE_GPU      1 = 无 OpenCL 时失败而不是跳过
//
// 运行：node bench/nn/ci-gate.js   （或 npm run bench:nn:ci）

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SEED = path.join(__dirname, 'gpu_lnn_smoke.seed');
const EXE = path.join(__dirname, process.platform === 'win32' ? 'gpu_lnn_smoke.exe' : 'gpu_lnn_smoke');

function envInt(name, dft) {
    const n = parseInt(process.env[name] || '', 10);
    return Number.isFinite(n) ? n : dft;
}

function tail(text, lines = 25) {
    const arr = String(text).replace(/\r\n/g, '\n').split('\n');
    return arr.slice(-lines).join('\n');
}

function fail(msg) {
    console.error(`[nn-ci] FAIL: ${msg}`);
    process.exit(1);
}

// 每个实验的收尾断言
const PASS_MARKERS = [
    'LNN BPTT SMOKE PASS',
    'CFC GATE SMOKE PASS',
    'NCP SPARSE WIRING PASS',
    'NCP STRUCTURED WIRING PASS',
    'LTC EULER SMOKE PASS',
    'RK4 LTC SMOKE PASS',
    'TRANSFORMER BENCH PASS',
    'HYBRID SMOKE PASS',
    'STRICT LTC SMOKE PASS',
    'TRUNCATED BPTT SMOKE PASS',
    'GPT CAUSAL LM SMOKE PASS',
    'GPT CHECKPOINT ROUNDTRIP PASS',
    'GPT RESUME CHECKPOINT PASS',
    'GPT RESUME CURVE PASS',
    'KV CACHE DECODE SMOKE PASS',
    'BATCH DECODE SMOKE PASS',
    'GPT ABLATION PASS',
    'LONG-RANGE FORGET SWEEP PASS'
];

// 与训练超参无关、只由「实现是否正确」决定的不变量
const INVARIANT_PATTERNS = [
    /BPTT grad check failures = 0/,
    /CfC grad check failures = 0/,
    /LTC grad check failures = 0/,
    /RK4 grad check failures = 0 {2}refFail=0/,
    /TF grad check failures = 0/,
    /Hybrid grad check failures = 0/,
    /StrictLTC grad check failures = 0/,
    /GPT grad check failures = 0/,
    /GPT grad clip check failures = 0/,
    /checkpoint save\/load max \|diff\| = 0(\.0+)?/,
    /KV cache vs full-forward max \|diff\| = 0(\.0+)?/,
    /gpt resume check failures = 0/,
    /resume-curve: continuous=[\d.]+ {2}resumed=[\d.]+ {2}diff=0(\.0+)?/,
    /batch vs single greedy mismatches = 0/,
    /gpt params = 526985\b/
];

function main() {
    if (!fs.existsSync(CLI)) fail(`找不到 ${CLI}（先 npm run build）`);
    if (!fs.existsSync(SEED)) fail(`找不到 ${SEED}`);

    const compileTimeout = envInt('SEED_NN_COMPILE_TIMEOUT', 600000);
    const runTimeout = envInt('SEED_NN_RUN_TIMEOUT', 1800000);
    const t0 = Date.now();

    console.log('[nn-ci] compile: CLC -> C -> native (gcc -O3)');
    const comp = spawnSync(process.execPath, [CLI, SEED, '--compile-c', '--gpu'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: compileTimeout,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024
    });
    if (comp.error) fail(`编译进程失败: ${comp.error.message}`);

    const clog = `${comp.stdout || ''}${comp.stderr || ''}`;
    const nativeLine = clog.split(/\r?\n/).find((l) => /Native:/.test(l));
    if (!nativeLine) fail(`没有生成原生可执行（编译失败）\n${tail(clog)}`);
    if (/\(tcc\)/.test(nativeLine)) {
        fail(`降级到 tcc（必须 gcc-O3）: ${nativeLine.trim()}\n${tail(clog)}`);
    }
    if (!/\(gcc-O3\)/.test(nativeLine)) {
        fail(`编译器不是 gcc-O3: ${nativeLine.trim()}`);
    }
    if (!fs.existsSync(EXE)) fail(`可执行不存在: ${EXE}`);
    // 防止 --compile-c 未真正重编时复用旧 exe 导致假阳性
    if (fs.statSync(EXE).mtimeMs < t0 - 2000) {
        fail(`可执行不是本次编译产物（mtime 过旧）: ${EXE}`);
    }

    let env = process.env;
    try {
        const { findDefaultMingwGcc, envWithCompilerOnPath } = require(path.join(ROOT, 'tools', 'resolve-gcc.js'));
        const gcc = findDefaultMingwGcc();
        if (gcc) env = envWithCompilerOnPath(gcc);
    } catch (_) {
        /* 找不到 gcc 时按当前环境运行 */
    }

    console.log(`[nn-ci] run: ${path.basename(EXE)}`);
    const run = spawnSync(EXE, [], {
        // 与 CLI 一致从仓库根运行：checkpoint 路径是 bench/nn/*.ckpt 形式的相对路径
        cwd: ROOT,
        encoding: 'utf8',
        timeout: runTimeout,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024
    });
    const out = `${run.stdout || ''}${run.stderr || ''}`;

    if (/OpenCL 不可用/.test(out)) {
        if (process.env.SEED_NN_REQUIRE_GPU === '1') fail('本机 OpenCL 不可用（SEED_NN_REQUIRE_GPU=1）');
        console.log('[nn-ci] SKIP: 本机 OpenCL 不可用');
        process.exit(0);
    }
    if (run.error) fail(`运行失败: ${run.error.message}`);
    if (run.status !== 0) fail(`退出码 ${run.status}\n${tail(out)}`);

    const missing = [];
    for (const m of PASS_MARKERS) {
        if (!out.includes(m)) missing.push(`标记 ${m}`);
    }
    for (const re of INVARIANT_PATTERNS) {
        if (!re.test(out)) missing.push(`不变量 ${re}`);
    }
    const failLines = out.split(/\r?\n/).filter((l) => /(^|\s)FAIL\s/.test(l));
    if (missing.length || failLines.length) {
        if (failLines.length) console.error(`[nn-ci] 程序内失败行:\n${failLines.join('\n')}`);
        if (missing.length) console.error(`[nn-ci] 缺少检查项:\n  ${missing.join('\n  ')}`);
        fail('回归检查未通过');
    }

    const grab = (re) => {
        const m = out.match(re);
        return m ? m[1] : '?';
    };
    console.log(`[nn-ci] gpt final loss = ${grab(/gpt final loss = ([\d.]+)/)}` +
        `  val = ${grab(/gpt val loss\s+= ([\d.]+)/)}` +
        `  ppl = ${grab(/ppl = ([\d.]+)/)}` +
        `  params = ${grab(/gpt params = (\d+)/)}`);
    console.log(`[nn-ci] PASS (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}

main();
