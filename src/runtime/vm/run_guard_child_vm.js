'use strict';

function tryHandleRunWithChildVm(owner, options, runInChildVm) {
    const hasRunPreserveGlobals = Object.prototype.hasOwnProperty.call(options, 'preserveGlobals');
    const runIsolated = options.isolatedRun === true;
    if (!runIsolated && !hasRunPreserveGlobals) return null;

    const requestedPreserveGlobals = runIsolated ? false : options.preserveGlobals !== false;
    if (requestedPreserveGlobals === owner._vm.preserveGlobals) return null;

    const childOptions = { ...(owner.options || {}), preserveGlobals: requestedPreserveGlobals };
    // run 级 sourcePath 也要带到子 VM：隔离运行换的是 VM 实例，源文件没变，
    // import 的解析基准不能跟着丢回 cwd。
    if (Object.prototype.hasOwnProperty.call(options, 'sourcePath')) {
        childOptions.sourcePath = options.sourcePath;
    }
    const forwardedOptions = { ...options };
    delete forwardedOptions.isolatedRun;
    delete forwardedOptions.preserveGlobals;

    return {
        handled: true,
        result: runInChildVm(childOptions, forwardedOptions)
    };
}

module.exports = {
    tryHandleRunWithChildVm
};
