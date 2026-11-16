'use strict';

const { runCacheKey } = require('./run_cache_key');

function resolveRunBytecode(owner, code, options, globalBcCache, maxGlobalCacheSize) {
    let bc;
    const originalCode = code;
    let normalizedCode = code;
    if (typeof normalizedCode === 'string') normalizedCode = normalizedCode.replace(/;/g, '\n');
    // 缓存键 = 源码 + 解析基准目录（sourcePath）。见 run_cache_key.js 的说明。
    const keyCode = typeof normalizedCode === 'string' ? runCacheKey(owner, normalizedCode) : normalizedCode;
    if (keyCode === owner._lastCode) {
        bc = owner._lastBc;
    } else {
        const h = owner.hash(keyCode);
        bc = owner.cache.get(h);
        if (!bc) bc = globalBcCache.get(h);

        if (!bc) {
            let ast;
            let fullAst;
            if (owner.parseCode) {
                const parsedResult = owner.parseCode(normalizedCode);
                fullAst = parsedResult.fullAst;
                ast = parsedResult.simpleAst;
            } else {
                ast = owner.parser.parse(normalizedCode);
                fullAst = ast;
            }

            // The type checker is an optional integration (src/types is not part of the compiled
            // output); skip the pass when it is unavailable instead of throwing on a null access.
            const typeChecker = owner._typeCheckerEnabled && options.typeCheck !== false
                ? owner.typeChecker
                : null;
            if (typeChecker) {
                const typeResult = typeChecker.check(fullAst, {
                    strict: owner.options.strictMode || false
                });
                if (!typeResult.success) {
                    const errorMessages = typeResult.errors.map((e) => e.message).join('\n');
                    const errorReporter = owner._errorReporterOpts ? owner.errorReporter : null;
                    if (errorReporter) {
                        const report = typeResult.errors.map((e) => errorReporter.report({
                            type: 'TypeError',
                            code: 'TYPE_ERROR',
                            message: e.message,
                            line: e.line || 1,
                            column: e.column || 1,
                            context: e.context || '',
                            suggestion: e.suggestion || '',
                            severity: 'error'
                        }, normalizedCode)).join('\n');
                        return {
                            handled: true,
                            result: {
                                success: false,
                                error: report,
                                typeErrors: typeResult.errors,
                                output: []
                            }
                        };
                    }
                    return {
                        handled: true,
                        result: {
                            success: false,
                            error: `Type check failed:\n${errorMessages}`,
                            typeErrors: typeResult.errors,
                            output: []
                        }
                    };
                }
            }

            bc = owner.compiler.compile(ast, {
                sourcePath: owner._vm ? owner._vm._sourcePath : null
            });
            owner.cache.set(h, bc);
            if (globalBcCache.size < maxGlobalCacheSize) {
                globalBcCache.set(h, bc);
            }
        }

        owner._lastCode = keyCode;
        owner._lastBc = bc;
        owner._lastOriginalCode = originalCode;
    }

    return {
        handled: false,
        code: normalizedCode,
        bc
    };
}

module.exports = {
    resolveRunBytecode
};
