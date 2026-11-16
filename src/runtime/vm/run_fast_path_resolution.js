'use strict';

const { runCacheKey } = require('./run_cache_key');

function resolveRunFastPathBytecode(owner, code) {
    // 与 run_bytecode_resolution 用同一个键：源码 + 解析基准目录。
    const keyCode = runCacheKey(owner, code);
    if (keyCode === owner._lastCode) {
        return { fallbackToRun: false, bc: owner._lastBc };
    }

    const h = owner.hash(keyCode);
    const bc = owner.cache.get(h);
    if (!bc) {
        return { fallbackToRun: true };
    }

    owner._lastCode = keyCode;
    owner._lastBc = bc;
    return { fallbackToRun: false, bc };
}

module.exports = {
    resolveRunFastPathBytecode
};
