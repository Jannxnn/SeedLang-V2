/**
 * V8 分层编译阈值调整（仅 VM 路径启用）
 *
 * 背景：`run_fast.js` 的 `runFast` 是一整个 ~2800 行的分派函数，
 * 字节码实测 **88,288 字节**，超过 V8 默认的 `--max-optimized-bytecode-size=61440`。
 * 超限的后果不是"慢一点"，而是 V8 **根本不会把这个函数标记给 TurboFan**：
 * `--trace-opt` 下默认阈值完全看不到 runFast 的任何优化记录，
 * 连 Maglev 之后的顶级 tier 都不会尝试，函数永久停在中低层。
 *
 * 实测（`scratch/gg/m8.seed`，120 万次迭代的纯全局读写循环）：
 *   默认阈值        3120~3244 ms
 *   放开到 128 KB    286~296 ms        （10.8×）
 * 放开后 `--trace-opt` 出现
 *   `marking <JSFunction runFast> for optimization to TURBOFAN ... OSR`
 * 编译耗时 69~79 ms，一次性的。
 *
 * 为什么要动宿主而不是改 VM：
 *   这是宿主（Node/V8）的准入阈值问题，不是字节码或算法问题；VM 侧无论怎么
 *   微调操作码都不会改变"这个函数永远拿不到顶级编译"的事实。
 *   结构性的正解仍是把分派拆小（见 notes/vm-assessment.md §7），但那是重构，
 *   在此之前这个开关是唯一能拿到的确定性收益。
 *
 * 风险与约束：
 *   - 只在 Node 下生效；浏览器/嵌入式宿主直接跳过（`process.versions.node` 判定）。
 *   - 进程级生效，会把"允许顶级编译的函数大小"整体放宽，编译停顿与内存可能上升；
 *     实测解释器路径与启动时间无可测变化（见 notes 表格）。
 *   - 可用 `SEED_VM_TIERUP=0` 关闭，回到 V8 默认行为。
 *   - 只调 tiering，不碰语义：同样的字节码，同样的结果。
 *
 * @module runtime/vm/tierup_policy
 */
'use strict';

/** 目标阈值（字节）。runFast 实测 88,288，取 128 KB 留出后续增长余量。 */
const TIERUP_BYTECODE_LIMIT = 131072;

let _applied = null;

/**
 * 放宽 V8 顶级编译的字节码上限。幂等；重复调用返回首次结果。
 * @returns {boolean} 是否已生效
 */
function enableVmTierUp() {
    if (_applied !== null) return _applied;
    _applied = false;
    try {
        if (typeof process === 'undefined' || !process.versions || !process.versions.node) return false;
        if (process.env && process.env.SEED_VM_TIERUP === '0') return false;
        const v8 = require('v8');
        if (!v8 || typeof v8.setFlagsFromString !== 'function') return false;
        v8.setFlagsFromString(`--max-optimized-bytecode-size=${TIERUP_BYTECODE_LIMIT}`);
        _applied = true;
    } catch (_) {
        _applied = false;
    }
    return _applied;
}

module.exports = { enableVmTierUp, TIERUP_BYTECODE_LIMIT };
