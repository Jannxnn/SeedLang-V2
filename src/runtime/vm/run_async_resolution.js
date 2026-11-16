'use strict';

const { runCacheKey } = require('./run_cache_key');

function resolveRunAsyncBytecode(owner, code) {
    const h = owner.hash(runCacheKey(owner, code));
    let bc = owner.cache.get(h);
    if (!bc) {
        const ast = owner.parser.parse(code);
        bc = owner.compiler.compile(ast, {
            sourcePath: owner._vm ? owner._vm._sourcePath : null
        });
        owner.cache.set(h, bc);
    }
    return bc;
}

module.exports = {
    resolveRunAsyncBytecode
};
