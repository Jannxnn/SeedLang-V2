'use strict';
// VM Promise 辅助：把 SeedLang 闭包/JS 函数统一成原生 Promise 回调，并处理拒绝值。

function seedErrorValue(err) {
    if (err === null || err === undefined) return 'null';
    if (typeof err === 'object' && err._type) return err;
    if (err instanceof Error) return err.message;
    return String(err);
}

/** 调用一个 SeedLang 可调用值；参数是逐个值（与 VM 的 CALL 约定一致）。 */
function callSeedWithArgs(vm, fn, values) {
    if (!fn) return null;
    if (fn._type === 'closure') return vm._callClosure(fn, values);
    if (typeof fn === 'function') return fn(...values);
    return null;
}

function callSeedCallback(vm, fn, value) {
    return callSeedWithArgs(vm, fn, [value]);
}

/** 附一个空拒绝处理器，避免用户既不 await 也不 catch 时进程级 unhandledRejection。 */
function attachHandled(promise) {
    try {
        promise.catch(() => {});
    } catch (_) {
        /* Promise 之外的伪 thenable：忽略 */
    }
    return promise;
}

/** `p.then(onFulfilled, onRejected)` / `p.catch(onRejected)`。 */
function promiseMethod(vm, receiver, kind, args) {
    const list = args || [];
    const onFulfilled = kind === 'then' ? list[0] : null;
    const onRejected = kind === 'then' ? list[1] : list[0];
    const next = receiver.then(
        (value) => callSeedCallback(vm, onFulfilled, value),
        (err) => {
            if (!onRejected) throw err;
            return callSeedCallback(vm, onRejected, seedErrorValue(err));
        }
    );
    return attachHandled(next);
}

module.exports = {
    seedErrorValue,
    callSeedWithArgs,
    callSeedCallback,
    attachHandled,
    promiseMethod
};
