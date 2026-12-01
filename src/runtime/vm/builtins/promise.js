'use strict';
// VM 内置 - Promise API（规范 §7.5）：Promise.resolve/reject/all/race + 小写兼容别名。

const { seedErrorValue, callSeedWithArgs, attachHandled } = require('../promise_ops');

function asNative(value) {
    return value instanceof Promise ? value : Promise.resolve(value === undefined ? null : value);
}

function createPromiseBuiltins(vmContext) {
    const resolve = (value) => Promise.resolve(value === undefined ? null : value);
    const reject = (err) => attachHandled(Promise.reject(seedErrorValue(err)));
    const all = (items) => {
        const list = Array.isArray(items) ? items : [];
        return attachHandled(Promise.all(list.map(asNative)));
    };
    const race = (items) => {
        const list = Array.isArray(items) ? items : [];
        return attachHandled(Promise.race(list.map(asNative)));
    };

    // `Promise.resolve(...)` 走普通对象成员访问：GET 会把方法绑成 (args) => fn(...args)。
    const namespace = { resolve, reject, all, race };

    return {
        Promise: namespace,
        resolve: (args) => resolve(args[0]),
        reject: (args) => reject(args[0]),
        all: (args) => all(args[0]),
        race: (args) => race(args[0]),
        /** 兼容旧写法 `promise(executor)`：executor 收到 resolve/reject 两个回调。 */
        promise: (args) => {
            const executor = args[0];
            if (!executor) return Promise.resolve(null);
            const next = new Promise((res, rej) => {
                const resFn = (...values) => res(values.length <= 1 ? values[0] : values);
                const rejFn = (...values) => rej(seedErrorValue(values.length <= 1 ? values[0] : values));
                try {
                    const out = callSeedWithArgs(vmContext, executor, [resFn, rejFn]);
                    if (out && typeof out.then === 'function') out.then(res, rej);
                } catch (e) {
                    rej(e);
                }
            });
            return attachHandled(next);
        }
    };
}

module.exports = { createPromiseBuiltins };
