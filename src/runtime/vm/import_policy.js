'use strict';

const { isSensitiveImportModule } = require('./global_guard_policy');
const fs = require('fs');
const path = require('path');

const _fileModuleCache = new Map();

function buildAllowedImportSet(modules, allowedImports, allowSensitiveImports) {
    if (Array.isArray(allowedImports)) {
        const s = new Set();
        for (const name of allowedImports) {
            if (typeof name === 'string' && name) s.add(name);
        }
        return s;
    }
    const s = new Set();
    for (const name of Object.keys(modules || {})) {
        if (!allowSensitiveImports && isSensitiveImportModule(name)) continue;
        s.add(name);
    }
    return s;
}

/**
 * 相对模块名的候选绝对路径：**源文件目录优先，cwd 兜底**。
 *
 * 与解释器（`Interpreter.resolveModulePath`）和 CLC（`cli.ts` 的 `resolveImportPath`）
 * 同口径。此前 VM 只认 `path.resolve(process.cwd(), name)`，于是
 * `node dist/cli.js --vm examples/clc/physics2d_demo.seed` 里的
 * `import "physics2d"` 被拼成 `<cwd>/physics2d.seed`，报 `Unknown module 'physics2d'`；
 * 同一份脚本从别的目录启动、或从仓库根跑子目录里的脚本，结果都不同。
 *
 * 只按源文件目录解析也不够：脚本里写 `import "examples/clc/lib.seed"`（仓库根口径）
 * 时会被拼成 `examples/clc/examples/clc/lib.seed`。两个候选都做存在性检查，
 * 按顺序取第一个存在的，两种写法都能成立。
 */
function buildFileModuleCandidates(name, sourcePath) {
    if (path.isAbsolute(name)) return [name];
    const candidates = [];
    if (typeof sourcePath === 'string' && sourcePath) {
        // sourcePath 可能是相对路径（CLI 传的就是用户给的值），先 resolve 再取 dirname。
        candidates.push(path.resolve(path.dirname(path.resolve(sourcePath)), name));
    }
    const fromCwd = path.resolve(process.cwd(), name);
    if (!candidates.includes(fromCwd)) candidates.push(fromCwd);
    return candidates;
}

/** 按候选顺序找真实文件：原路径优先，其次补 `.seed`。找不到返回 null。 */
function findModuleFile(candidates) {
    for (const base of candidates) {
        for (const p of [base, base + '.seed']) {
            try {
                if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
            } catch (e) {
                // 权限 / 竞态：继续尝试下一个候选
            }
        }
    }
    return null;
}

function resolveImportModule(modules, allowedImportSet, name, owner, sourcePath) {
    if (typeof name !== 'string' || !name) {
        return { ok: false, error: 'Invalid import module name' };
    }
    if (Object.prototype.hasOwnProperty.call(modules, name)) {
        if (!allowedImportSet || !allowedImportSet.has(name)) {
            return { ok: false, error: `Module '${name}' is blocked by import policy` };
        }
        return { ok: true, value: { _type: 'module', exports: modules[name] } };
    }
    if (name.startsWith('./') || name.startsWith('../') || name.endsWith('.seed')) {
        return resolveFileModule(name, owner, sourcePath);
    }
    // 裸名（如 `import "physics2d"`）：内置命名模块未命中，再按文件解析一次 ——
    // 解释器把每个 import 都当文件，VM 必须能认出同样的脚本。
    // 文件也不存在时仍报原来的 `Unknown module`，不改错误文案。
    const asFile = resolveFileModule(name, owner, sourcePath);
    if (asFile.ok) return asFile;
    return { ok: false, error: `Unknown module '${name}'` };
}

function resolveFileModule(name, owner, sourcePath) {
    const modulePath = findModuleFile(buildFileModuleCandidates(name, sourcePath));
    if (!modulePath) {
        return { ok: false, error: `Module file not found: '${name}'` };
    }
    // 缓存按**解析后的绝对路径**做键（解释器 moduleCache 同口径）：
    // 同一文件被 "./lib" 与 "./lib.seed"、或被不同目录的文件以不同相对写法引用时
    // 只会执行一次；只按字面量 name 做键会把同一模块跑两遍。
    const cacheKey = path.resolve(modulePath);
    if (_fileModuleCache.has(cacheKey)) {
        return { ok: true, value: _fileModuleCache.get(cacheKey) };
    }
    try {
        const source = fs.readFileSync(modulePath, 'utf-8');
        if (!owner || typeof owner !== 'function') {
            return { ok: false, error: `Cannot load file module '${name}': no VM constructor` };
        }
        // 把模块自身路径交给子 VM：模块内部的嵌套 import 相对**它自己**解析，
        // 而不是相对进程 cwd。
        const subVM = new owner({ maxInstructions: 50000000, sourcePath: modulePath });
        const initialGlobals = new Set(Object.keys(subVM.vm.globals || {}));
        const result = subVM.run(source);
        if (!result.success) {
            return { ok: false, error: `Error loading module '${name}': ${result.error}` };
        }
        const exports = {};
        if (subVM.vm && subVM.vm.globals) {
            const globals = subVM.vm.globals;
            for (const key of Object.keys(globals)) {
                if (initialGlobals.has(key) || key.startsWith('__') || key === 'result') continue;
                exports[key] = globals[key];
            }
        }
        const moduleObj = { _type: 'module', exports };
        _fileModuleCache.set(cacheKey, moduleObj);
        return { ok: true, value: moduleObj };
    } catch (e) {
        return { ok: false, error: `Failed to load module '${name}': ${e.message}` };
    }
}

module.exports = {
    buildAllowedImportSet,
    resolveImportModule
};
