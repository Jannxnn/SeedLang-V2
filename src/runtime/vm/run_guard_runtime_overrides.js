'use strict';

const { applyRunGuardExecutionLimitOverrides } = require('./run_guard_execution_limit_overrides');
const { applyRunGuardImportPolicyOverrides } = require('./run_guard_import_policy_overrides');

/**
 * run 级 sourcePath 覆盖：`vm.run(src, { sourcePath: "examples/clc/demo.seed" })`。
 *
 * 只影响文件 import 的解析基准目录（源文件目录优先、cwd 兜底），不参与 guard 判定。
 * 显式传 `null` / `''` 表示清回纯 cwd 口径。未传时保留构造时的值。
 */
function applyRunSourcePathOverride(owner, options) {
    if (!options || !Object.prototype.hasOwnProperty.call(options, 'sourcePath')) return;
    const value = options.sourcePath;
    owner._vm._sourcePath = typeof value === 'string' && value ? value : null;
}

function applyRunGuardRuntimeOverrides(owner, options) {
    applyRunSourcePathOverride(owner, options);
    const hasExecutionLimitOverride = applyRunGuardExecutionLimitOverrides(owner, options);
    const hasImportPolicyOverride = applyRunGuardImportPolicyOverrides(owner, options);
    const runtimeGuardOverridesActive = hasExecutionLimitOverride || hasImportPolicyOverride || owner._vm._executionGuardEnabled;

    owner._vm._runtimeGuardOverridesActive = runtimeGuardOverridesActive;
    return runtimeGuardOverridesActive;
}

module.exports = {
    applyRunGuardRuntimeOverrides
};
