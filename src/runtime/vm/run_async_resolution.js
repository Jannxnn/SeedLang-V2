'use strict';

const { runCacheKey } = require('./run_cache_key');
const { findUndefinedGlobals, knownGlobalsFromOwner } = require('./undefined_globals');

function resolveRunAsyncBytecode(owner, code) {
    const h = owner.hash(runCacheKey(owner, code));
    let bc = owner.cache.get(h);
    if (!bc) {
        const ast = owner.parser.parse(code);
        bc = owner.compiler.compile(ast, {
            sourcePath: owner._vm ? owner._vm._sourcePath : null
        });
        // 编译期未定义标识符检查（与同步路径 run_bytecode_resolution.js 对齐）。
        // 必须在 compile 之后：import 内联带来的名字此时才进入 compiler.globalVars。
        // runAsyncOrchestrator 有 try/catch，抛出的错误会转成结果对象。
        const options = owner.options || {};
        if (options.strictUndefined !== false) {
            const knownGlobals = knownGlobalsFromOwner(owner);
            if (knownGlobals) {
                try {
                    const undefineds = findUndefinedGlobals(
                        ast,
                        [...knownGlobals, ...(owner.compiler.globalVars || [])]
                    );
                    if (undefineds.length > 0) {
                        const first = undefineds[0];
                        const lineInfo = first.line ? ` (line ${first.line})` : '';
                        const err = new Error(`Undefined variable: ${first.name}${lineInfo}`);
                        err.name = 'ReferenceError';
                        err.undefinedGlobals = undefineds;
                        throw err;
                    }
                } catch (checkErr) {
                    if (checkErr && checkErr.undefinedGlobals) throw checkErr;
                    if (process.env.SEED_DEBUG_UNDEFINED_CHECK) {
                        console.warn('[undefined-check]', checkErr && checkErr.message);
                    }
                }
            }
        }
        owner.cache.set(h, bc);
    }
    return bc;
}

module.exports = {
    resolveRunAsyncBytecode
};
