'use strict';
// VM 内置函数 - 运行时引导装配：将各内置模块注册到 VM 全局环境，完成启动时的依赖注入与 API 暴露

const { createCoreBuiltins } = require('./core');
const { createCollectionBuiltins } = require('./collection');
const { createDataBuiltins } = require('./data');
const { createAiAsyncBuiltins } = require('./ai_async');
const { createGraphicsBuiltins } = require('./graphics');
const { createIoBuiltins } = require('./io');
const { createMatrixBuiltins } = require('./matrix');
const { createRegexModule } = require('./regex');
const { createMapSetBuiltins } = require('./map_set');
const { createCapabilityBuiltins } = require('./capabilities');
const { createLlmBuiltins } = require('./llm');
const { createPromiseBuiltins } = require('./promise');
const { createExtrasBuiltins } = require('./extras');
const { createSeedBuiltins } = require('./seed_builtins');

function createRuntimeBuiltins(vmContext, deps) {
    const isInternalMetaKey = deps.isInternalMetaKey;
    const decodeSeedObjectKey = deps.decodeSeedObjectKey;
    const isDangerousObjectKey = deps.isDangerousObjectKey;

    const coreBuiltins = createCoreBuiltins();
    const collectionBuiltins = createCollectionBuiltins(vmContext, {
        isInternalMetaKey,
        decodeSeedObjectKey
    });
    const dataBuiltins = createDataBuiltins({
        isDangerousObjectKey
    });
    const matrixBuiltins = createMatrixBuiltins();
    const aiAsyncBuiltins = createAiAsyncBuiltins();
    const graphicsBuiltins = createGraphicsBuiltins(vmContext);
    const ioBuiltins = createIoBuiltins(vmContext);
    const mapSetBuiltins = createMapSetBuiltins(vmContext);
    const capabilityBuiltins = createCapabilityBuiltins(vmContext);
    const llmBuiltins = createLlmBuiltins(vmContext);
    const promiseBuiltins = createPromiseBuiltins(vmContext);
    const extrasBuiltins = createExtrasBuiltins();

    // VM 自举试点：若开启 SEED_VM_SEED_BUILTINS，用 SeedLang 实现的 builtins
    // 覆盖同名的 JS 版本。默认关闭，行为与未开启时完全一致。
    const seedBuiltins = createSeedBuiltins();

    return {
        /**
         * **协程迭代的内部原语**（只有编译器生成的 for-in 会发这两个名字）。
         *
         * 通用 for-in 走 `keys(iterable)`，而 `keys(coroutine)` 是预展开
         * （整段协程一次跑完）—— 副作用顺序与解释器/CLC 不一致，无限协程还会
         * `Invalid array length`。编译期识别出「对已知协程函数的直接调用」后，
         * 生成 `__coro_done` / `__coro_resume` 的按需循环，这里提供实现。
         * 用 `__` 前缀避免和用户标识符/公开内置冲突。
         */
        '__coro_done': (args) => {
            const c = args[0];
            return !!(c && c._type === 'coroutine' && c.state === 'done');
        },
        /**
         * 供通用 for-in 的运行期分流使用：迭代对象是不是协程。
         * 非协程返回 false，循环走原来的 `keys()` 快照路径。
         */
        '__coro_kind': (args) => {
            const c = args[0];
            return !!(c && c._type === 'coroutine');
        },
        '__coro_resume': (args) => {
            const c = args[0];
            if (!c || c._type !== 'coroutine') return null;
            if (c.state === 'done') return null;
            return vmContext._coroutineResume(c, undefined);
        },
        ...extrasBuiltins,
        ...ioBuiltins,
        ...graphicsBuiltins,
        ...coreBuiltins,
        ...dataBuiltins,
        ...matrixBuiltins,
        ...aiAsyncBuiltins,
        ...mapSetBuiltins,
        ...capabilityBuiltins,
        ...llmBuiltins,
        ...promiseBuiltins,
        ...collectionBuiltins,
        ...seedBuiltins
    };
}

module.exports = {
    createRuntimeBuiltins
};
