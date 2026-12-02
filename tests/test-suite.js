#!/usr/bin/env node
/**
 * SeedLang 全量测试套件入口：运行所有分类测试并生成完整报告
 *
 * 用法:
 *   node test-suite.js              # 默认 standard 模式
 *   node test-suite.js --quick      # 快速模式：核心测试，<30s
 *   node test-suite.js --standard   # 标准模式：功能+集成，2-5min
 *   node test-suite.js --full       # 完整模式：所有测试，含性能/压力
 *   node test-suite.js --quiet      # 静默模式（可与上述组合）
 *   node test-suite.js --parallel 4 # 并行数（默认 CPU 核数）
 */

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const cliArgs = process.argv.slice(2);
const isQuiet = cliArgs.includes('--quiet');

const TIER_QUICK = 'quick';
const TIER_STANDARD = 'standard';
const TIER_FULL = 'full';

let tier = TIER_STANDARD;
if (cliArgs.includes('--quick')) tier = TIER_QUICK;
else if (cliArgs.includes('--full')) tier = TIER_FULL;

let parallelArg = cliArgs.indexOf('--parallel');
let concurrency = 1;
if (parallelArg !== -1 && cliArgs[parallelArg + 1]) {
    concurrency = Math.max(1, parseInt(cliArgs[parallelArg + 1]) || 1);
} else if (tier === TIER_QUICK || tier === TIER_STANDARD) {
    concurrency = Math.min(os.cpus().length, 4);
}

function logVerbose(...args) {
    if (!isQuiet) {
        if (progressLineActive) {
            process.stdout.write('\n');
            progressLineActive = false;
            lastProgressLen = 0;
        }
        console.log(...args);
    }
}

let progressLineActive = false;
let lastProgressLen = 0;

function writeProgress(text) {
    if (!isQuiet) {
        const pad = text.length < lastProgressLen ? ' '.repeat(lastProgressLen - text.length) : '';
        process.stdout.write(`\r${text}${pad}`);
        lastProgressLen = text.length;
        progressLineActive = true;
    }
}

function clearProgress() {
    if (progressLineActive) {
        process.stdout.write('\r' + ' '.repeat(lastProgressLen || 80) + '\r');
        lastProgressLen = 0;
        progressLineActive = false;
    }
}

const allTestFiles = [
    { name: 'Bootstrap Smoke Test', file: 'bootstrap/test-bootstrap-smoke.js', expected: 10, isRequired: true, tier: TIER_QUICK },
    { name: 'Bootstrap Compare Test', file: 'bootstrap/test-bootstrap-compare.js', expected: 17, isRequired: true, tier: TIER_STANDARD },
    // ⚠️ 这两条是自举的核心门禁，历史上都是"结构上不可能失败"的：
    //   · test-clc-bootstrap 依赖 selfhost/clc/clc_cli.exe，而它被 .gitignore 的 *.exe
    //     忽略 —— CI 从干净检出永远拿不到 stage0，于是必然 SKIP；SKIP 又被当成成功。
    //     现在前置条件缺失仍 SKIP，但**哈希不一致已经是 FAIL**，并且必须给足超时
    //     （签入编译器编种子 ~60s + 自举编译 ~176s + 两次 gcc，默认 120s 会直接误杀）。
    //   · test-clc-fixedpoint 从纯源码重建整条链，零二进制依赖，CI 里跑的就是它。
    { name: 'CLC Self-Bootstrap Regression', file: 'bootstrap/test-clc-bootstrap.js', expected: 9, isRequired: true, serial: true, timeout: 1800, tier: TIER_FULL, skipReasons: ['no-signed-exe', 'no-gcc'] },
    { name: 'CLC Fixed-Point (from source)', file: 'bootstrap/test-clc-fixedpoint.js', expected: 1, isRequired: true, serial: true, timeout: 1800, tier: TIER_FULL, skipReasons: ['no-gcc'] },
    // 路径 B（clc.seed 重建编译器）原先写死签入 exe 当 stage0，干净检出里永远没有它，
    // 于是这条路径从来不在 CI 里跑。工具现在支持 --stage0=source，本地/CI 都能验。
    { name: 'CLC Path B (clc.seed rebuild)', file: 'bootstrap/test-clc-pathb.js', expected: 1, isRequired: true, serial: true, timeout: 1800, tier: TIER_FULL, skipReasons: ['no-gcc'] },
    { name: 'JIT Compiler Unit Test', file: 'unit/test-jit-memory.js', expected: 44, format: 'unit', tier: TIER_QUICK },
    { name: 'Runtime Safety Unit Test', file: 'unit/test-safety-errors.js', expected: 28, format: 'unit', tier: TIER_QUICK },
    { name: 'Core Module Unit Test', file: 'unit/test-core-modules.js', expected: 20, format: 'unit', tier: TIER_QUICK },
    { name: 'VM Free-Variable Scope Regression', file: 'unit/test-vm-freevars.js', expected: 27, format: 'unit', tier: TIER_QUICK },
    { name: 'CLI Exit-Code Contract', file: 'unit/test-cli-exit-codes.js', expected: 8, format: 'unit', tier: TIER_QUICK },
    { name: 'VM Builtin Contract', file: 'unit/test-vm-builtin-contract.js', expected: 19, format: 'unit', tier: TIER_QUICK },
    { name: 'CLC Symbol Contract', file: 'unit/test-clc-symbols.js', expected: 9, format: 'unit', tier: TIER_QUICK },
    { name: 'CLC Corpus Symbol Scan', file: 'unit/test-clc-corpus-symbols.js', expected: 5, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC Inference Regression', file: 'unit/test-clc-inference-regression.js', expected: 4, format: 'unit', tier: TIER_QUICK },
    // match 的 rest / 嵌套解构 / 类型模式，以及 try/finally 的异常传播。
    // 都需要本机 C 编译器；没有就整组 SKIP。
    { name: 'CLC match Patterns', file: 'unit/test-clc-match-patterns.js', expected: 7, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC try/finally Semantics', file: 'unit/test-clc-try-finally.js', expected: 8, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC class Field Types', file: 'unit/test-clc-class-fields.js', expected: 3, format: 'unit', tier: TIER_STANDARD },
    // 2026-11-26 检测报告 7 条缺陷的回归：子类继承构造 / 除法进位运算 / 宏展开 /
    // import as 别名 / 解释器顶层 await / seed-format 拆箭头 / console 子系统的 -municode。
    { name: 'CLC Diagnosed Fixes', file: 'unit/test-clc-diagnosed-fixes.js', expected: 7, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC Array Methods', file: 'unit/test-clc-array-methods.js', expected: 5, format: 'unit', tier: TIER_STANDARD },
    // 稀疏/越界下标写：CLC 必须与解释器一样「扩 len、空洞补 null」（2026-11-23）。
    { name: 'CLC Array Grow', file: 'unit/test-clc-array-grow.js', expected: 6, format: 'unit', tier: TIER_STANDARD },
    // print 口径：容器/元素的文本必须与解释器一致（2026-11-24）。
    { name: 'CLC Print Format', file: 'unit/test-clc-print-format.js', expected: 3, format: 'unit', tier: TIER_STANDARD },
    // jsonStringify 口径：紧凑 JSON / 最短往返浮点 / 布尔数组，以及 VM 带洞数组打印（2026-11-24）。
    { name: 'CLC JSON Format', file: 'unit/test-clc-json-format.js', expected: 6, format: 'unit', tier: TIER_STANDARD },
    // 负索引回溯（数组+字符串）三后端一致；类构造链的调用点类型推断（2026-11-24）。
    { name: 'CLC Negative Index & Class Chain', file: 'unit/test-clc-index-and-chain.js', expected: 6, format: 'unit', tier: TIER_STANDARD },
    // 数字格式化：print / 拼接 / toString / jsonStringify 统一走 ECMAScript 最短往返（2026-11-24）。
    { name: 'CLC Number Format', file: 'unit/test-clc-number-format.js', expected: 11, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC tcc Fallback', file: 'unit/test-clc-tcc-fallback.js', expected: 2, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC CUDA Text Rewrite', file: 'unit/test-clc-cuda.js', expected: 22, format: 'unit', tier: TIER_STANDARD },
    // 2026-12-02：C 原生互操作（extern / struct / 指针 / 定宽整数 / COM vtable）。
    { name: 'C Native Parser', file: 'unit/test-c-native-parse.js', expected: 11, format: 'unit', tier: TIER_QUICK },
    { name: 'C Native Codegen', file: 'unit/test-c-native-codegen.js', expected: 10, format: 'unit', tier: TIER_QUICK },
    { name: 'C Native Backend Boundaries', file: 'unit/test-c-native-backend-boundaries.js', expected: 5, format: 'unit', tier: TIER_QUICK },
    // 需要本机 C 编译器做 ABI 对拍；没有就 SKIP。
    { name: 'C Native ABI', file: 'unit/test-c-native-abi.js', expected: 2, format: 'unit', tier: TIER_STANDARD },
    // 同一类被不同类型构造 ⇒ 冲突字段降级为 SlValue（2026-11-24）。
    { name: 'CLC Dynamic Class Field', file: 'unit/test-clc-dynamic-field.js', expected: 9, format: 'unit', tier: TIER_STANDARD },
    { name: 'VM Declaration & Format', file: 'unit/test-vm-declaration-format.js', expected: 2, format: 'unit', tier: TIER_STANDARD },
    // 除零语义：解释器 / VM / CLC 的错误文本与 try/catch 错误值逐字一致（2026-11-24）。
    { name: 'Division by Zero Parity', file: 'unit/test-division-by-zero.js', expected: 10, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC closure Capture / ABI', file: 'unit/test-clc-closure-capture.js', expected: 10, format: 'unit', tier: TIER_STANDARD },
    { name: 'CLC map Field Types', file: 'unit/test-clc-map-field-types.js', expected: 5, format: 'unit', tier: TIER_STANDARD },
    { name: 'Array Sparse Write', file: 'unit/test-array-sparse-write.js', expected: 9, format: 'unit', tier: TIER_QUICK },
    { name: 'let Scope Contract', file: 'unit/test-let-scope.js', expected: 10, format: 'unit', tier: TIER_QUICK },
    { name: 'Numeric Conversion Contract', file: 'unit/test-numeric-conversion.js', expected: 4, format: 'unit', tier: TIER_QUICK },
    { name: 'VM Loop Unroll Regression', file: 'unit/test-vm-loop-unroll.js', expected: 26, format: 'unit', tier: TIER_QUICK },
    { name: 'VM Tier-Up Wiring', file: 'unit/test-vm-tierup.js', expected: 5, format: 'unit', tier: TIER_QUICK },
    { name: 'VM Peephole Boundary', file: 'unit/test-vm-peephole-boundary.js', expected: 6, format: 'unit', tier: TIER_QUICK },
    { name: 'VM physics2d Demo Consistency', file: 'unit/test-vm-physics2d-demo.js', expected: 4, format: 'unit', tier: TIER_STANDARD },
    { name: 'sleep Blocking Semantics', file: 'unit/test-sleep-blocks.js', expected: 6, format: 'unit', tier: TIER_STANDARD },
    { name: 'try/catch Control-Flow Signals', file: 'unit/test-try-catch-control-flow.js', expected: 17, format: 'unit', tier: TIER_QUICK },
    // match 的对象/rest/类型模式与泛型调用：解释器（默认后端）此前落后于 CLC，
    // 两侧语义现已对齐。纯解释器用例，不需要 C 编译器。
    { name: 'Interpreter match Patterns', file: 'unit/test-interpreter-match-patterns.js', expected: 16, format: 'unit', tier: TIER_QUICK },
    { name: 'Interpreter Generics', file: 'unit/test-interpreter-generics.js', expected: 7, format: 'unit', tier: TIER_QUICK },
    { name: 'Interpreter Method Calls', file: 'unit/test-interpreter-methods.js', expected: 11, format: 'unit', tier: TIER_QUICK },
    { name: 'Interpreter import/export', file: 'unit/test-interpreter-import.js', expected: 9, format: 'unit', tier: TIER_QUICK },
    { name: 'VM import Binding', file: 'unit/test-vm-import.js', expected: 14, format: 'unit', tier: TIER_QUICK },
    { name: 'Diff-Engine Classifier', file: 'unit/test-diff-classifier.js', expected: 20, format: 'unit', tier: TIER_QUICK },
    // AST DB 依赖 Node 22.5+ 的内置 node:sqlite。在更老的 Node 上它跑不了，
    // 只能跳过——但必须说清是"没有 sqlite"，不能说"跳过"就算完（见 §1.3 第五层）。
    { name: 'AST DB / Patch / Merge', file: 'unit/test-ast-db.js', expected: 34, format: 'unit', tier: TIER_QUICK, skipReasons: ['no-sqlite'] },
    { name: 'Runtime Capabilities', file: 'unit/test-capabilities.js', expected: 17, format: 'unit', tier: TIER_QUICK },
    { name: 'LLM Capability', file: 'unit/test-llm-capability.js', expected: 22, format: 'unit', tier: TIER_QUICK },
    { name: 'Interpreter async/await Binding', file: 'unit/test-async-await.js', expected: 20, format: 'unit', tier: TIER_QUICK },
    { name: 'Promise API / Async Semantics', file: 'unit/test-promise-api.js', expected: 8, format: 'unit', tier: TIER_QUICK },
    { name: 'Coroutine Interp/VM Parity', file: 'unit/test-coroutine-parity.js', expected: 7, format: 'unit', tier: TIER_QUICK },
    { name: 'AST Validation', file: 'unit/test-ast-validation.js', expected: 12, format: 'unit', tier: TIER_QUICK },
    { name: 'Built-in Automatic Constants', file: 'unit/test-auto-macros.js', expected: 6, format: 'unit', tier: TIER_QUICK },
    { name: 'AST Format', file: 'unit/test-format-ast.js', expected: 4, format: 'unit', tier: TIER_QUICK },
    // 片段文件从初版就带着 parser 不认识的「符号语法」，以及 switch/catch 缺括号；
    // 因为片段是纯数据，语言侧的测试永远看不到它。这组把它接到真解析器上。
    { name: 'VS Code Snippets', file: 'unit/test-vscode-snippets.js', expected: 4, format: 'unit', tier: TIER_QUICK },
    // 39 条里有 2 条走 AST DB 索引，同样依赖 node:sqlite（Node >= 22.5）。
    { name: 'Language Server (LSP)', file: 'unit/test-lsp.js', expected: 39, format: 'unit', tier: TIER_QUICK, skipReasons: ['no-sqlite'] },
    // 网络 / npm 相关组串行跑：并行时曾连续多轮卡在 npm install 的 300s 子进程超时
    { name: 'Published Package Usability', file: 'unit/test-published-package.js', expected: 7, format: 'unit', timeout: 300, serial: true, tier: TIER_STANDARD },
    { name: 'Concurrent Safety Unit Test', file: 'unit/test-concurrent.js', expected: 22, format: 'unit', tier: TIER_STANDARD },
    { name: 'New Features Unit Test', file: 'unit/test-new-features.js', expected: 34, format: 'unit', tier: TIER_STANDARD },
    { name: 'Advanced Optimization Test', file: 'unit/test-advanced-optimizations.js', expected: 25, format: 'unit', tier: TIER_STANDARD },
    { name: 'Token Counter Test', file: 'unit/test-token-counter.js', expected: 17, format: 'unit', tier: TIER_QUICK },
    { name: 'compileToJS Output Test', file: 'unit/test-compile-to-js.js', expected: 16, format: 'unit', timeout: 300, tier: TIER_QUICK },
    { name: 'Stability Deliverable (Seed golden)', file: 'deliverables/test-stability-deliverable.js', expected: 2, format: 'unit', tier: TIER_QUICK },
    // 实测要跑 100+ 次 gcc，真实耗时 10–20 分钟（本机 19m54s），远超默认的 120s。
    // 不给显式 timeout 就会在 --full 下被**误杀成假失败**（表现为 "15/114" 这类残缺计数，
    // 而不是 "(Timeout)"）。慢机器上可用 CLC_MAX_GC_RUNS 限流。
    { name: 'CLC compileToC Test', file: 'unit/test-compile-to-c.js', expected: 135, format: 'unit', timeout: 1800, tier: TIER_FULL },
    { name: 'Document Consistency Test', file: 'integration/test-doc-consistency.js', expected: 0, isRequired: true, slow: true, tier: TIER_FULL },
    { name: 'Seed Syntax Guard Test', file: 'integration/test-seed-syntax-guard.js', expected: 1, format: 'summary', tier: TIER_QUICK },
    { name: 'Language Spec Test', file: 'core/test-language-spec.js', expected: 38, format: 'spec', tier: TIER_QUICK },
    { name: 'Feature Enhancement Test', file: 'features/test-features.js', expected: 35, format: 'summary', tier: TIER_STANDARD },
    { name: 'External Language Integration Test', file: 'integration/test-integration.js', expected: 26, format: 'summary', tier: TIER_STANDARD },
    { name: 'Toolchain Test', file: 'integration/test-tools.js', expected: 20, format: 'summary', tier: TIER_STANDARD },
    { name: 'Semantic Boundary Integration Test', file: 'integration/test-semantic-boundaries.js', expected: 14, format: 'summary', tier: TIER_STANDARD },
    { name: 'Architecture Test', file: 'core/test-architecture.js', expected: 251, tier: TIER_STANDARD },
    { name: 'Comprehensive Test', file: 'core/test-comprehensive.js', expected: 29, tier: TIER_STANDARD, dedup: 'js-compat' },
    { name: 'Hell Test', file: 'scenarios/test-hell.js', expected: 15, tier: TIER_FULL },
    { name: 'Closure Test', file: 'features/test-closure.js', expected: 11, format: 'summary', tier: TIER_QUICK },
    { name: 'Ultimate Challenge Test', file: 'scenarios/test-ultimate.js', expected: 10, tier: TIER_FULL },
    { name: 'Stress Test', file: 'performance/test-stress.js', expected: 28, tier: TIER_FULL },
    { name: 'Enterprise Test', file: 'scenarios/test-enterprise.js', expected: 25, tier: TIER_FULL },
    { name: 'JavaScript Compatibility Test', file: 'core/test-js-compatibility.js', expected: 36, tier: TIER_STANDARD },
    { name: 'Class and Object Test', file: 'features/test-class.js', expected: 9, tier: TIER_STANDARD },
    { name: 'Class Inheritance Test', file: 'features/test-inheritance.js', expected: 12, format: 'result', tier: TIER_STANDARD },
    { name: 'Runtime Error Path Test', file: 'features/test-runtime-errors.js', expected: 22, format: 'result', tier: TIER_FULL },
    { name: 'Bitwise Operation Test', file: 'features/test-bitwise.js', expected: 37, format: 'result', tier: TIER_STANDARD },
    { name: 'Radix Literal Test', file: 'features/test-radix-literals.js', expected: 31, format: 'result', tier: TIER_STANDARD },
    { name: 'Standard Library Extended Test', file: 'features/test-stdlib-extended.js', expected: 40, format: 'result', tier: TIER_STANDARD },
    { name: 'Template String & Syntax Guard Test', file: 'features/test-template-and-syntax.js', expected: 16, format: 'result', tier: TIER_STANDARD },
    { name: 'Web Runtime Scenario Test', file: 'scenarios/test-web-runtime.js', expected: 9, tier: TIER_FULL },
    { name: 'Game Runtime Scenario Test', file: 'scenarios/test-game-runtime.js', expected: 9, tier: TIER_FULL },
    { name: 'AI Agent Scenario Test', file: 'scenarios/test-ai-agent.js', expected: 9, tier: TIER_FULL },
    { name: 'Pattern Matching Test', file: 'features/test-pattern-matching.js', expected: 32, format: 'result', tier: TIER_STANDARD },
    { name: 'Generics System Test', file: 'features/test-generics.js', expected: 21, format: 'result', tier: TIER_STANDARD },
    { name: 'Coroutine Test', file: 'features/test-coroutine.js', expected: 6, format: 'result', tier: TIER_STANDARD },
    { name: 'Fiber Test', file: 'features/test-fiber.js', expected: 46, format: 'result', tier: TIER_STANDARD },
    { name: 'Macro System Test', file: 'features/test-macro.js', expected: 6, format: 'result', tier: TIER_STANDARD },
    { name: 'Parallel Computing Test', file: 'features/test-parallel.js', expected: 6, format: 'result', tier: TIER_STANDARD },
    { name: 'Error Handling Test', file: 'features/test-error-handling.js', expected: 10, format: 'result', tier: TIER_QUICK },
    { name: 'Boundary Condition Test', file: 'features/test-boundary.js', expected: 20, format: 'result', tier: TIER_STANDARD },
    { name: 'Type System Test', file: 'features/test-type-system.js', expected: 20, format: 'result', tier: TIER_STANDARD },
    { name: 'Module System Test', file: 'features/test-module.js', expected: 10, format: 'result', tier: TIER_STANDARD },
    { name: 'Seed File Runner Test', file: 'seed/test-seed-runner.js', expected: 287, format: 'summary', timeout: 600, tier: TIER_FULL },
    { name: 'Async Deep Test', file: 'features/test-async-deep.js', expected: 10, format: 'result', tier: TIER_STANDARD },
    { name: 'Memory Stress Test', file: 'performance/test-memory-stress.js', expected: 10, format: 'result', tier: TIER_FULL },
    { name: 'Extreme Boundary Test', file: 'extreme/test-extreme-boundaries.js', expected: 69, format: 'summary', tier: TIER_FULL },
    { name: 'Concurrent Race Test', file: 'extreme/test-concurrent-race.js', expected: 10, format: 'result', tier: TIER_FULL },
    { name: 'Exception Chain Test', file: 'extreme/test-exception-chain.js', expected: 15, format: 'result', tier: TIER_FULL },
    { name: 'Parser Extreme Test', file: 'extreme/test-parser-extreme.js', expected: 28, format: 'result', tier: TIER_FULL },
    { name: 'Nightmare Test', file: 'extreme/test-nightmare.js', expected: 26, format: 'unit', tier: TIER_STANDARD },
    { name: 'Fuzzing Test', file: 'special/test-fuzzing.js', expected: 73, format: 'summary', tier: TIER_FULL },
    { name: 'Performance Benchmark Test', file: 'performance/test-benchmark.js', expected: 41, format: 'benchmark', slow: true, tier: TIER_FULL },
    { name: 'Performance Comparison Test', file: 'performance/comparison.js', expected: 0, format: 'comparison', slow: true, tier: TIER_FULL },
    { name: 'Security Test', file: 'special/test-security.js', expected: 63, format: 'summary', tier: TIER_FULL },
    { name: 'Regression Test', file: 'special/test-regression.js', expected: 82, format: 'summary', tier: TIER_STANDARD },
    { name: 'Language Stability Test', file: 'special/test-language-stability.js', expected: 128, format: 'summary', tier: TIER_FULL },
    { name: 'Cross-Platform Compatibility Test', file: 'special/test-cross-platform.js', expected: 87, format: 'summary', tier: TIER_FULL },
    { name: 'Code Coverage Test', file: 'coverage/test-coverage.js', expected: 95, format: 'coverage', tier: TIER_FULL },
    { name: 'End-to-End Test', file: 'e2e/test-e2e.js', expected: 12, format: 'summary', tier: TIER_STANDARD },
    { name: 'Multi-Module Integration Test', file: 'integration/test-multi-module.js', expected: 13, format: 'summary', tier: TIER_STANDARD },
    { name: 'Snapshot Test', file: 'snapshot/test-snapshot.js', expected: 3, format: 'summary', tier: TIER_QUICK },
    { name: 'Contract Test', file: 'contract/test-contract.js', expected: 7, format: 'summary', tier: TIER_STANDARD },
    { name: 'Load Test', file: 'performance/test-load.js', expected: 4, format: 'summary', tier: TIER_FULL },
    { name: 'Fault Injection Test', file: 'fault-injection/test-fault-injection.js', expected: 8, format: 'summary', tier: TIER_STANDARD },
    { name: 'Node.js Version Compatibility Test', file: 'special/test-node-compatibility.js', expected: 10, format: 'summary', tier: TIER_STANDARD },
    { name: 'Extended Feature Tests', file: 'features/test-extended-features.js', expected: 78, format: 'result', tier: TIER_FULL },
    { name: 'Game Logic & Compiler Edge Case Tests', file: 'features/test-game-logic.js', expected: 37, format: 'result', tier: TIER_STANDARD },
    { name: 'Scheduler Test', file: 'features/test-scheduler.js', expected: 15, format: 'result', tier: TIER_STANDARD },
    { name: 'Proc Macro Test', file: 'features/test-proc-macro.js', expected: 20, format: 'result', tier: TIER_STANDARD },
    { name: 'Infrastructure Integration Test', file: 'integration/test-infrastructure.js', expected: 24, format: 'result', tier: TIER_STANDARD },
    { name: 'Boundary & Stress Test', file: 'extreme/test-boundary-stress.js', expected: 24, format: 'result', tier: TIER_FULL }
];

const TIER_ORDER = { [TIER_QUICK]: 0, [TIER_STANDARD]: 1, [TIER_FULL]: 2 };
const testFiles = allTestFiles.filter(t => TIER_ORDER[t.tier] <= TIER_ORDER[tier]);

let totalPassed = 0;
let totalFailed = 0;
let totalTests = 0;
const failedTests = [];
const failureDetails = [];
const skippedTests = [];
const testTimes = [];
const startTime = Date.now();
let completedCount = 0;
const totalCount = testFiles.length;

const SLOW_THRESHOLD = 5;
const STREAM_THRESHOLD = 10;

const tierLabels = { quick: 'Quick (<30s)', standard: 'Standard (2-5min)', full: 'Full (10-30min)' };
logVerbose('\n+============================================================+');
logVerbose('|          SeedLang Test Suite                               |');
logVerbose(`|          Mode: ${tierLabels[tier].padEnd(44)}|`);
logVerbose(`|          ${totalCount} test groups to run (concurrency: ${concurrency})       |`);
logVerbose('+============================================================+\n');

/**
 * 记录一条 SKIP（同名去重）。
 * SKIP 不是失败，但也不能算"验过了"——汇总里必须单独列出来，
 * 否则"全绿"会掩盖"这条门禁根本没跑"。
 */
function noteSkip(name, output) {
    if (skippedTests.some((t) => t.name === name)) return;
    const line = ((output.match(/\[SKIP[^\]]*\]/) || [''])[0]).trim().slice(0, 160);
    skippedTests.push({ name, reason: line });
}

/**
 * 记录一条失败，并**保留子进程输出**。
 *
 * 之前这里只存 `result: '37/39'`，于是 CI 上一条红掉的用例在日志里只留下一串数字：
 * 想定位得自己复现一遍——而"只在 Linux 上红"的用例，在 Windows 开发机上根本复现不了。
 * 现在把输出里最像"哪里错了"的几行一起存下来，汇总时打印。
 */
function fail(testFile, result, output) {
    failedTests.push({ name: testFile.name, result });
    if (typeof output === 'string' && output.length > 0) {
        failureDetails.push({ name: testFile.name, excerpt: excerptFailure(output) });
    }
}

/**
 * 从子进程输出里挑出诊断行。
 * 优先挑明确报错/断言不符的行；一条都没有就退回**尾部若干行**
 * （很多测试是先把预期/实际打出来、最后才失败，尾部信息量最大）。
 */
function excerptFailure(output) {
    const MAX_LINES = 25;
    const MAX_CHARS = 4000;
    const lines = output.split(/\r?\n/);
    const interesting = lines.filter((l) =>
        /\[FAIL\]|\[ERROR\]|✗|✘|Error|error:|Assertion|expected|Expected|Exception|at Object|at Module|期望|不符|失败/.test(l)
    );
    const picked = (interesting.length > 0 ? interesting : lines).slice(-MAX_LINES);
    let text = picked.join('\n').trim();
    if (text.length > MAX_CHARS) text = '...' + text.slice(-MAX_CHARS);
    return text;
}

/** 取 SKIP 的**原因码**：`[SKIP:no-gcc]` → `no-gcc`；裸 `[SKIP]` → `''`；没有 SKIP → null。 */function skipCodeOf(output) {
    const m = output.match(/\[SKIP(?::([A-Za-z0-9_-]+))?\]/);
    return m ? (m[1] || '') : null;
}

/**
 * 判定一次 SKIP 是否**在允许范围内**。
 *
 * 这是 `isRequired` 补不上的那个洞：`isRequired: true` 只保证"文件存在"，
 * 而测试完全可以自己 `[SKIP]` 掉——于是"必跑"变成一句空话。
 * 现在用例可以声明 `skipReasons: ['no-gcc', ...]`：
 *   · 未声明 → 不约束（历史行为，避免大面积误伤）
 *   · 声明了 → 必须给出原因码，且原因在名单内；否则按**失败**处理
 * 这样"环境缺失"仍可跳过，但"不知道为什么跳过"会立刻变红。
 */
function skipVerdict(testFile, output) {
    const code = skipCodeOf(output);
    const allow = testFile.skipReasons;
    if (!Array.isArray(allow)) return { allowed: true, code };
    if (!code) return { allowed: false, code: '' };
    return { allowed: allow.includes(code), code };
}

function parseTestResults(output) {
    let passed = 0;
    let failed = 0;

    const passMatch = output.match(/通过:\s*(\d+)/);
    const failMatch = output.match(/失败:\s*(\d+)/);
    const passMatchEn = output.match(/Passed:\s*(\d+)/);
    const failMatchEn = output.match(/Failed:\s*(\d+)/);

    passed = passMatch ? parseInt(passMatch[1]) : (passMatchEn ? parseInt(passMatchEn[1]) : 0);
    failed = failMatch ? parseInt(failMatch[1]) : (failMatchEn ? parseInt(failMatchEn[1]) : 0);

    if (passed === 0 && failed === 0) {
        const resultsMatch = output.match(/Results?:\s*(\d+)\s*passed[,\s]*(\d+)\s*failed/i);
        if (resultsMatch) {
            passed = parseInt(resultsMatch[1]);
            failed = parseInt(resultsMatch[2]);
        }
    }
    if (passed === 0 && failed === 0) {
        const executionMatch = output.match(/Execution:\s*passed=(\d+),\s*failed=(\d+)/i);
        if (executionMatch) {
            passed = parseInt(executionMatch[1]);
            failed = parseInt(executionMatch[2]);
        }
    }

    const okCount = (output.match(/\[PASS\]|\[OK\]/g) || []).length;
    const failCount = (output.match(/\[FAIL\]/g) || []).length;
    if (okCount + failCount > passed + failed) {
        passed = okCount;
        failed = failCount;
    }

    return { passed, failed, total: passed + failed };
}

function runTestFileAsync(testFile) {
    return new Promise((resolve) => {
        const testPath = path.join(__dirname, testFile.file);

        if (!fs.existsSync(testPath)) {
            if (testFile.isRequired !== false) {
                const message = `Required test file not found: ${testPath}`;
                console.error(`[FAIL] ${testFile.name}: ${message}`);
                fail(testFile, message, '');
                return resolve({ passed: 0, failed: 1, total: 1, time: 0 });
            }
            logVerbose(`  [Skip] ${testFile.name}... File not found`);
            return resolve({ passed: 0, failed: 0, total: 0, time: 0 });
        }

        const isLarge = testFile.expected >= STREAM_THRESHOLD || testFile.slow;
        const slowTag = testFile.slow ? ' [SLOW]' : '';
        const largeTag = isLarge ? ` (~${testFile.expected} cases)` : '';

        const t0 = Date.now();
        let output = '';
        let timedOut = false;

        const forceFlush = path.join(__dirname, '_force_flush.js');
        const child = spawn(process.execPath, ['-r', forceFlush, testPath], {
            cwd: __dirname,
            windowsHide: true,
            shell: false,
            windowsVerbatimArguments: false,
            stdio: ['pipe', 'pipe', 'pipe']
        });

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, (testFile.timeout || 120) * 1000);

        child.stdout.on('data', (data) => { output += data.toString(); });
        child.stderr.on('data', (data) => { output += data.toString(); });

        child.on('close', (code) => {
            clearTimeout(timer);
            completedCount++;
            const progress = `[${completedCount}/${totalCount}]`;
            const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
            const crashed = code === null || (code !== 0 && code !== 1);

            if (testFile.format === 'coverage') {
                const coverageMatch = output.match(/(?:覆盖率|Coverage):\s*([\d.]+)%/);
                if (coverageMatch) {
                    const coverage = parseFloat(coverageMatch[1]);
                    const passed = coverage >= testFile.expected ? 1 : 0;
                    const failed = coverage < testFile.expected ? 1 : 0;
                    if (passed) {
                        logVerbose(`${progress} [OK] ${testFile.name} (Coverage: ${coverage}%) [${elapsed}s]`);
                    } else {
                        logVerbose(`${progress} [FAIL] ${testFile.name} (Coverage: ${coverage}%, Expected: ${testFile.expected}%) [${elapsed}s]`);
                        fail(testFile, `Coverage: ${coverage}%`, output);
                    }
                    return resolve({ passed, failed, total: 1, time: parseFloat(elapsed) });
                }
            } else if (testFile.format === 'benchmark') {
                const benchMatch = output.match(/(\d+)\s*个性能测试/);
                const benchMatchEn = output.match(/(\d+)\s*performance tests/);
                const passMatch = output.match(/Passed:\s*(\d+)/);
                const failMatch = output.match(/Failed:\s*(\d+)/);
                let benchPassed = benchMatch ? parseInt(benchMatch[1]) : (benchMatchEn ? parseInt(benchMatchEn[1]) : 0);
                let benchFailed = 0;
                if (!benchPassed && passMatch) {
                    benchPassed = parseInt(passMatch[1]);
                    benchFailed = failMatch ? parseInt(failMatch[1]) : 0;
                }
                if (benchFailed > 0) {
                    logVerbose(`${progress} [FAIL] ${testFile.name} (${benchFailed} benchmarks failed) [${elapsed}s]`);
                    fail(testFile, `${benchFailed} benchmarks failed`, output);
                    return resolve({ passed: benchPassed, failed: benchFailed, total: benchPassed + benchFailed, time: parseFloat(elapsed) });
                }
                logVerbose(`${progress} [OK] ${testFile.name} (${benchPassed} benchmarks) [${elapsed}s]`);
                return resolve({ passed: benchPassed, failed: 0, total: benchPassed, time: parseFloat(elapsed) });
            } else if (testFile.format === 'comparison') {
                if (code === 0) {
                    logVerbose(`${progress} [OK] ${testFile.name} (comparison completed) [${elapsed}s]`);
                    return resolve({ passed: 1, failed: 0, total: 1, time: parseFloat(elapsed) });
                } else {
                    logVerbose(`${progress} [FAIL] ${testFile.name} (execution error) [${elapsed}s]`);
                    fail(testFile, 'Execution error', output);
                    return resolve({ passed: 0, failed: 1, total: 1, time: parseFloat(elapsed) });
                }
            }

            const { passed, failed, total } = parseTestResults(output);

            if (timedOut) {
                logVerbose(`${progress} [FAIL] ${testFile.name} (Timeout) [${elapsed}s]`);
                fail(testFile, 'Timeout', output);
                return resolve({ passed, failed: failed || testFile.expected, total: total || testFile.expected, time: parseFloat(elapsed) });
            }

            if (crashed && total === 0) {
                logVerbose(`${progress} [FAIL] ${testFile.name} (Crashed, exit: ${code}) [${elapsed}s]`);
                fail(testFile, `Crashed (exit: ${code})`, output);
                return resolve({ passed: 0, failed: testFile.expected, total: testFile.expected, time: parseFloat(elapsed) });
            }

            if (failed > 0) {
                logVerbose(`${progress} [FAIL] ${testFile.name} (${passed}/${total}) [${elapsed}s]`);
                fail(testFile, `${passed}/${total}`, output);
            } else if (total === 0) {
                // A file may legitimately self-skip (missing C compiler, wrong platform, absent
                // optional corpus). It reports [SKIP] and exits 0; that is not an unparsed result.
                const selfSkipped = /\[SKIP[^\]]*\]/.test(output) && code === 0;
                if (selfSkipped) {
                    const v = skipVerdict(testFile, output);
                    if (!v.allowed) {
                        // 声明了允许原因却给了别的原因（或干脆不给）——这不是"环境缺失"，
                        // 是"门禁悄悄失效了"。按失败处理，并说清楚期望什么。
                        const why = v.code ? `unexpected skip: ${v.code}` : 'skip without reason code';
                        logVerbose(`${progress} [FAIL] ${testFile.name} (${why}) [${elapsed}s]`);
                        fail(testFile, `${why} (allowed: ${testFile.skipReasons.join('/')})`, output);
                        return resolve({ passed: 0, failed: 1, total: 1, time: parseFloat(elapsed) });
                    }
                    logVerbose(`${progress} [SKIP] ${testFile.name} (${v.code || 'prerequisites not met'}) [${elapsed}s]`);
                    // SKIP 不是失败，但**必须可见**：一条永远 SKIP 的门禁等于没有门禁。
                    // 记下来，汇总时单独列一节，避免"全绿"掩盖"根本没跑"。
                    noteSkip(testFile.name, output);
                } else {
                    logVerbose(`${progress} [FAIL] ${testFile.name} (No results parsed) [${elapsed}s]`);
                    fail(testFile, 'No results parsed', output);
                }
            } else {
                // 边界：**部分跳过**。一个测试组可能只跳过其中几条（例如有 gcc 但缺
                // 某个平台特性），此时 total > 0、整体算通过，跳过的部分却没人记账。
                // 只要输出里出现过 [SKIP] 就记一笔，理由带上原文。
                //
                // 这里也必须过 skipVerdict：否则"声明了 skipReasons"的用例只要整体
                // 通过，就能用任意原因偷偷跳过几条——白名单只挡住了整组跳过那一半。
                if (/\[SKIP[^\]]*\]/.test(output) && code === 0) {
                    const v = skipVerdict(testFile, output);
                    if (!v.allowed) {
                        const why = v.code ? `unexpected skip: ${v.code}` : 'skip without reason code';
                        logVerbose(`${progress} [FAIL] ${testFile.name} (${why}) [${elapsed}s]`);
                        fail(testFile, `${why} (allowed: ${testFile.skipReasons.join('/')})`, output);
                        return resolve({ passed, failed: failed + 1, total: total + 1, time: parseFloat(elapsed) });
                    }
                    noteSkip(testFile.name, output);
                }
                const elapsedNum = parseFloat(elapsed);
                const slowWarn = elapsedNum >= SLOW_THRESHOLD ? ' ⚠' : '';
                logVerbose(`${progress} [OK] ${testFile.name} (${passed}/${total}) [${elapsed}s]${slowWarn}`);
            }

            resolve({ passed, failed, total, time: parseFloat(elapsed) });
        });
    });
}

async function runParallel(tests, concurrency) {
    const results = [];
    const queue = [...tests];
    const running = new Set();

    return new Promise((resolveAll) => {
        function next() {
            while (running.size < concurrency && queue.length > 0) {
                const testFile = queue.shift();
                const p = runTestFileAsync(testFile).then(result => {
                    running.delete(p);
                    results.push({ testFile, result });
                    totalPassed += result.passed;
                    totalFailed += result.failed;
                    totalTests += result.total;
                    if (result.time > 0) testTimes.push({ name: testFile.name, time: result.time, slow: !!testFile.slow });
                    next();
                });
                running.add(p);
            }
            if (running.size === 0 && queue.length === 0) {
                resolveAll(results);
            }
        }
        next();
    });
}

async function runSequential(tests) {
    for (const testFile of tests) {
        const result = await runTestFileAsync(testFile);
        totalPassed += result.passed;
        totalFailed += result.failed;
        totalTests += result.total;
        if (result.time > 0) testTimes.push({ name: testFile.name, time: result.time, slow: !!testFile.slow });
    }
}

const activeChildren = [];

process.on('SIGINT', () => {
    for (const child of activeChildren) {
        try { child.kill(); } catch (e) {}
    }
    clearProgress();
    process.exit(130);
});

(async () => {
    const serialTests = testFiles.filter(t => t.serial);
    const parallelTests = testFiles.filter(t => !t.serial);
    if (concurrency > 1 && parallelTests.length > 0) {
        logVerbose(`Running with concurrency: ${concurrency}\n`);
        await runParallel(parallelTests, concurrency);
    } else {
        await runSequential(parallelTests);
    }
    // `serial` 组放到最后逐个跑：避免与并行组争抢 npm / 网络 / 子进程
    if (serialTests.length > 0) await runSequential(serialTests);

    const endTime = Date.now();
    const duration = ((endTime - startTime) / 1000).toFixed(2);

    const slowTime = testTimes.filter(t => t.slow).reduce((s, t) => s + t.time, 0);
    const fastTime = (parseFloat(duration) - slowTime).toFixed(2);

    console.log('\n============================================================');
    console.log('                      Test Summary');
    console.log('============================================================\n');
    console.log(`  Mode: ${tierLabels[tier]}`);
    console.log(`  Total tests: ${totalTests}`);
    console.log(`  Passed: ${totalPassed}`);
    console.log(`  Failed: ${totalFailed}`);
    console.log(`  Skipped: ${skippedTests.length}`);
    console.log(`  Duration: ${duration}s (functional: ${fastTime}s, slow-perf: ${slowTime.toFixed(2)}s)\n`);

    if (skippedTests.length > 0) {
        // 单独成节，不塞进 verbose 日志：SKIP 是"未验证"，不是"通过"。
        console.log('Skipped tests (NOT verified — prerequisites missing):');
        for (const t of skippedTests) {
            console.log(`  - ${t.name}${t.reason ? `: ${t.reason.replace(/^\[SKIP\]\s*/, '')}` : ''}`);
        }
        console.log('');
    }

    testTimes.sort((a, b) => b.time - a.time);
    console.log('Top 10 slowest tests:');
    for (let i = 0; i < Math.min(10, testTimes.length); i++) {
        const t = testTimes[i];
        const tag = t.slow ? ' [SLOW]' : '';
        console.log(`  ${i + 1}. ${t.name}: ${t.time.toFixed(2)}s${tag}`);
    }
    console.log('');

    if (failedTests.length > 0) {
        console.log('Failed tests:');
        for (const test of failedTests) {
            console.log(`  - ${test.name}: ${test.result}`);
        }
        console.log('');
    }

    if (failureDetails.length > 0) {
        // 没有这一节时，CI 上一条红掉的用例只留下一句 `37/39`，
        // 定位得自己重跑一遍；而"只在 Linux 上红"的用例本地根本复现不了。
        console.log('Failure details (child process output):');
        for (const d of failureDetails) {
            if (!d.excerpt) continue;
            console.log(`\n  ── ${d.name} ${'─'.repeat(Math.max(0, 56 - d.name.length))}`);
            for (const line of d.excerpt.split('\n')) console.log(`  | ${line}`);
        }
        console.log('');
    }

    if (totalFailed > 0) {
        console.log(`[FAIL] ${totalFailed} tests failed, please check!`);
        process.exit(1);
    } else {
        console.log('[OK] All tests passed!');
        process.exit(0);
    }
})();
