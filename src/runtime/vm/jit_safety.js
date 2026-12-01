'use strict';

function validateJitConsts(consts) {
    if (!consts) return true;
    const DANGEROUS_PATTERNS = [/\beval\b/, /\bFunction\b/, /\brequire\b/, /\bprocess\b/, /\bglobal\b/, /\b__proto__\b/, /\bconstructor\b/, /\bprototype\b/];
    for (let i = 0; i < consts.length; i++) {
        const v = consts[i];
        if (typeof v === 'string') {
            for (const pat of DANGEROUS_PATTERNS) {
                if (pat.test(v)) return false;
            }
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
            if (v.type === 'func' || v.type === 'coroutine_def' || v._type === 'class') continue;
            const keys = Object.keys(v);
            for (const key of keys) {
                if (typeof key === 'string') {
                    for (const pat of DANGEROUS_PATTERNS) {
                        if (pat.test(key)) return false;
                    }
                }
                const val = v[key];
                if (typeof val === 'string') {
                    for (const pat of DANGEROUS_PATTERNS) {
                        if (pat.test(val)) return false;
                    }
                }
            }
        }
    }
    return true;
}

function safeNewFunction(...args) {
    // 变参约定：最后一个实参是函数体，其余是形参名（字符串或数组，允许混用）。
    // 历史教训：本函数曾是 (argNames, body) 两参签名，而 loop-JIT/整程序 JIT 的
    // 调用点是 ('g', '__b', fullSrc) 三参——第三个参数（真正的源码）被静默丢弃，
    // 生成 new Function('g', '__b') 即 function(g){ __b } 这种垃圾函数，
    // 调用必抛 "__b is not defined"，缓存被打成 null，整个 JIT 层从未生效过。
    if (args.length < 2) return null;
    const body = args[args.length - 1];
    const paramNames = [];
    for (let i = 0; i < args.length - 1; i++) {
        const a = args[i];
        if (Array.isArray(a)) {
            for (const name of a) paramNames.push(name);
        } else if (typeof a === 'string') {
            paramNames.push(a);
        }
    }
    if (typeof body !== 'string') return null;
    const DANGEROUS = [/\beval\s*\(/, /\bFunction\s*\(/, /\brequire\s*\(/, /\bprocess\./, /\bglobal\./, /\b__proto__\s*[=\[]/, /\bconstructor\s*[=\[]/, /\bprototype\s*[=\[]/];
    for (const pat of DANGEROUS) {
        if (pat.test(body)) return null;
    }
    try {
        return new Function(...paramNames, body);
    } catch(e) {
        return null;
    }
}

module.exports = {
    validateJitConsts,
    safeNewFunction
};
