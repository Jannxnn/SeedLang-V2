'use strict';

const { runCacheKey } = require('./run_cache_key');
const { findUndefinedGlobals, knownGlobalsFromOwner } = require('./undefined_globals');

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

                /**
                 * 与解释器 / CLC 共享的 AST 上下文校验：
                 * 顶层 return / break / continue、闭包里的 yield 给出带行号诊断。
                 * 只在第一次解析时跑；校验不过的源码不会进入 bc 缓存。
                 */
                const { validateProgram, ValidationError } = require('../../../dist/core/validator.js');
                const issues = validateProgram(fullAst);
                if (issues.length > 0) {
                    return {
                        handled: true,
                        result: { success: false, error: new ValidationError(issues).message, output: [] }
                    };
                }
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

            /**
             * 编译期「未定义标识符」检查（默认开启，strictUndefined:false 可关）。
             *
             * 必须在 compile **之后**：编译器会把 `import "<文件>"` 内联进 AST，
             * 被导入模块的顶层定义在编译期才进入 compiler.globalVars；
             * 只扫主文件 AST 会把 greet / whoami 这类合法名字误报成未定义。
             *
             * 合法集合 = AST 中写入的名字 ∪ compiler.globalVars（含 import 内联）
             *          ∪ owner._vm 的 builtins/modules/globals（含 reset 后的内置与 host 注入）。
             */
            // 关闭开关可来自 run(code, options) 或构造时的 owner.options
            const strictUndefined = options.strictUndefined !== false
                && owner.options?.strictUndefined !== false
                && process.env.SEED_DISABLE_UNDEFINED_CHECK !== '1';
            if (strictUndefined) {
                const knownGlobals = knownGlobalsFromOwner(owner);
                if (knownGlobals) {
                    try {
                        const astForCheck = fullAst && fullAst.body ? fullAst : ast;
                        const undefineds = findUndefinedGlobals(
                            astForCheck,
                            [...knownGlobals, ...(owner.compiler.globalVars || [])]
                        );
                        if (undefineds.length > 0) {
                            const first = undefineds[0];
                            const lineInfo = first.line ? ` (line ${first.line})` : '';
                            return {
                                handled: true,
                                result: {
                                    success: false,
                                    error: `Undefined variable: ${first.name}${lineInfo}`,
                                    undefinedGlobals: undefineds,
                                    output: []
                                }
                            };
                        }
                    } catch (checkErr) {
                        // 检查器自身异常不应阻断执行（保守降级）
                        if (process.env.SEED_DEBUG_UNDEFINED_CHECK) {
                            console.warn('[undefined-check]', checkErr && checkErr.message);
                        }
                    }
                }
            }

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
