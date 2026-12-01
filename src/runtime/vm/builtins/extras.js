'use strict';
// VM 内置函数 - 补齐项：date / clamp / has / isMap / replaceAll。
//
// 语义来源：src/core/interpreter.ts 的同名内置（解释器为语义基准）。
// 刻意**不**补文件 IO / getEnv / setEnv：那是 VM 沙箱的有意边界，
// 见 builtins/io.js 顶部说明与 docs/VM_CHARACTERISTICS.md §1。
//
// 内置签名统一为 (args) => value；args 是已求值的实参数组。

function createExtrasBuiltins() {
    return {
        /**
         * date() -> 日期对象；date("iso") / date(y m d [hh mm ss]) 亦可。
         * 字段与解释器一致：year/month/day/hours/minutes/seconds/milliseconds/
         * weekday/timestamp，另有 toISOString() / toLocaleString()。
         */
        date: (args) => {
            let d;
            try {
                if (args.length === 0) {
                    d = new Date();
                } else if (args.length === 1 && typeof args[0] === 'string') {
                    d = new Date(args[0]);
                } else if (args.length >= 3) {
                    d = new Date(
                        Number(args[0]) || 0,
                        (Number(args[1]) || 0) - 1,
                        Number(args[2]) || 0,
                        Number(args[3]) || 0,
                        Number(args[4]) || 0,
                        Number(args[5]) || 0
                    );
                } else {
                    d = new Date();
                }
                if (Number.isNaN(d.getTime())) d = new Date();
            } catch {
                d = new Date();
            }
            return {
                year: d.getFullYear(),
                month: d.getMonth() + 1,
                day: d.getDate(),
                hours: d.getHours(),
                minutes: d.getMinutes(),
                seconds: d.getSeconds(),
                milliseconds: d.getMilliseconds(),
                weekday: d.getDay(),
                timestamp: d.getTime(),
                toISOString: () => d.toISOString(),
                toLocaleString: () => d.toLocaleString()
            };
        },

        /** clamp(value, lo, hi) -> Math.min(Math.max(v, lo), hi) */
        clamp: (args) => {
            const v = Number(args[0]) || 0;
            const lo = Number(args[1]) || 0;
            const hi = Number(args[2]) || 0;
            return Math.min(Math.max(v, lo), hi);
        },

        /**
         * has(obj, key) -> 对象/Map 是否含该键。
         * 解释器只对 object 定义；VM 额外支持 Map（_type:'map'），与 mapHas 一致。
         */
        has: (args) => {
            const obj = args[0];
            const key = args[1];
            if (obj && obj._type === 'map' && obj._data instanceof Map) {
                return obj._data.has(key);
            }
            if (obj === null || obj === undefined || typeof obj !== 'object') {
                throw new Error('has() requires object');
            }
            return Object.prototype.hasOwnProperty.call(obj, String(key));
        },

        /** isMap(value) -> 是否为 Map 实例 */
        isMap: (args) => !!(args[0] && args[0]._type === 'map'),

        /** replaceAll(str, search, replacement) -> 字符串全局替换 */
        replaceAll: (args) => {
            if (typeof args[0] !== 'string') throw new Error('replaceAll() requires string');
            return args[0].split(String(args[1] ?? '')).join(String(args[2] ?? ''));
        }
    };
}

module.exports = { createExtrasBuiltins };
