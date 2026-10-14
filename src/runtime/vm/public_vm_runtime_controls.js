'use strict';

/**
 * Optional integration modules below live in the dev tree (src/types, src/safety, src/errors)
 * and are NOT part of the compiled TypeScript output, so they can be absent — a published
 * install ships only src/runtime, and a stripped checkout may drop them. Loading them is
 * best-effort: a missing module must degrade the integration to null rather than break the VM.
 * A null result is cached so a missing module is not re-required on every access.
 */
function optionalRequire(spec, load) {
    try {
        return load();
    } catch (e) {
        if (e && e.code !== 'MODULE_NOT_FOUND') {
            console.warn(`[SeedLangVM] optional integration '${spec}' failed to load: ${e.message}`);
        }
        return null;
    }
}

function optionalConstruct(owner, flag, spec, construct) {
    if (owner[flag] !== null && owner[flag] !== undefined) return owner[flag];
    owner[flag] = optionalRequire(spec, construct);
    return owner[flag];
}

function setGraphicsHostOnVm(owner, host) {
    if (host !== null && host !== undefined && typeof host !== 'object') {
        throw new Error('setGraphicsHost(host) expects object or null');
    }
    owner._vm._seedGraphicsHost = host || null;
    return true;
}

function getTypeCheckerForVm(owner) {
    if (!owner._typeCheckerEnabled) return null;
    return optionalConstruct(owner, '_typeChecker', 'types/type-checker', () => {
        const { TypeChecker } = require('../../types/type-checker.js');
        return new TypeChecker();
    });
}

function getSafetyForVm(owner) {
    if (!owner._safetyOpts) return null;
    return optionalConstruct(owner, '_safety', 'safety/runtime-safety', () => {
        const { RuntimeSafety } = require('../../safety/runtime-safety.js');
        return new RuntimeSafety(owner._safetyOpts);
    });
}

function getErrorReporterForVm(owner) {
    if (!owner._errorReporterOpts) return null;
    return optionalConstruct(owner, '_errorReporter', 'errors/error-reporter', () => {
        const { ErrorReporter } = require('../../errors/error-reporter.js');
        return new ErrorReporter(owner._errorReporterOpts);
    });
}

function resetVmPublicState(owner, createReadOnlyGlobalsProxy) {
    owner._vm.globals = Object.create(null);
    owner._vm._globalVals = null;
    owner._vm._jitFastPath = null;
    owner._vm.output = [];
    owner._vm.callStack = [];
    owner._readonlyGlobalsProxy = createReadOnlyGlobalsProxy(owner);
    if (owner._safety) {
        owner.safety.clearErrors();
    }
}

module.exports = {
    setGraphicsHostOnVm,
    getTypeCheckerForVm,
    getSafetyForVm,
    getErrorReporterForVm,
    resetVmPublicState
};
