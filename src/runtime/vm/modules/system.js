'use strict';

function createSystemModules(vm, deps) {
    const fs = deps.fs;
    const path = deps.path;

    const validateFsPath = (p) => {
        if (!p || typeof p !== 'string') return null;
        const resolved = path.resolve(vm.dir, p);
        const base = path.resolve(vm.dir);
        if (!resolved.startsWith(base + path.sep) && resolved !== base) return null;
        return resolved;
    };

    const sanitizeJson = (obj) => {
        if (obj === null || typeof obj !== 'object') return obj;
        const clean = Array.isArray(obj) ? [] : Object.create(null);
        for (const key of Object.keys(obj)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            clean[key] = sanitizeJson(obj[key]);
        }
        return clean;
    };

    const safeJsonParse = (str) => {
        try {
            return sanitizeJson(JSON.parse(str));
        } catch {
            return null;
        }
    };

    return {
        fs: {
            read: (args) => {
                const p = validateFsPath(args[0]);
                if (!p) return null;
                try {
                    return fs.readFileSync(p, 'utf-8');
                } catch {
                    return null;
                }
            },
            write: (args) => {
                const p = validateFsPath(args[0]);
                if (!p) return false;
                try {
                    fs.writeFileSync(p, String(args[1]));
                    return true;
                } catch {
                    return false;
                }
            },
            exists: (args) => {
                const p = validateFsPath(args[0]);
                if (!p) return false;
                return fs.existsSync(p);
            },
            delete: (args) => {
                const p = validateFsPath(args[0]);
                if (!p) return false;
                try {
                    fs.unlinkSync(p);
                    return true;
                } catch {
                    return false;
                }
            },
            mkdir: (args) => {
                const p = validateFsPath(args[0]);
                if (!p) return false;
                try {
                    fs.mkdirSync(p, { recursive: true });
                    return true;
                } catch {
                    return false;
                }
            },
            list: (args) => {
                const p = args[0] ? validateFsPath(args[0]) : vm.dir;
                if (!p) return [];
                return fs.readdirSync(p);
            },
            cwd: () => vm.dir,
            cd: (args) => {
                const p = validateFsPath(args[0]);
                if (!p) return false;
                vm.dir = p;
                return true;
            }
        },
        json: {
            stringify: (args) => JSON.stringify(args[0]),
            parse: (args) => safeJsonParse(args[0])
        },
        // 命名注意：不要叫 `time`。`time()` 是本语言文档化的**内置函数**（返回毫秒时间戳，
        // 与 timestamp() 配套、与默认解释器一致）。这里若再导出一个名为 time 的模块，
        // initGlobalsWithBuiltins 会因"模块后于内置合并"而用模块对象覆盖掉该函数，
        // 导致 vm 下 time() 静默返回 null（曾把 11 秒的负载报成 1ms）。
        datetime: {
            now: () => Date.now(),
            date: () => new Date().toLocaleDateString(),
            time: () => new Date().toLocaleTimeString()
        }
    };
}

module.exports = {
    createSystemModules
};
