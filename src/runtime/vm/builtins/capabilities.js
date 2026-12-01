'use strict';
// VM 内置：cap(name, ...args)
//
// 注册表由宿主注入：new SeedLangVM({ capabilityRegistry })。
// 与解释器共用 dist/core/capabilities 里的 CapabilityRegistry，
// 因此同一套 handler 在三引擎（解释器 / VM）之间可以复用。

function createCapabilityBuiltins(vmContext) {
    return {
        cap: (args) => {
            const name = args[0];
            if (typeof name !== 'string') {
                throw new Error('cap(name, ...args) 需要一个字符串能力名');
            }
            const registry = vmContext.capabilityRegistry;
            if (!registry || typeof registry.performOrThrow !== 'function') {
                throw new Error('VM: 未配置能力注册表（new SeedLangVM({ capabilityRegistry })）');
            }
            return registry.performOrThrow(name, args.slice(1));
        }
    };
}

module.exports = {
    createCapabilityBuiltins
};
