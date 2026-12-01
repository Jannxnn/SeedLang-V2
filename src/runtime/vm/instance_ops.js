'use strict';

const { OP, RETURN_OPS: _RETURN_OPS, VALID_OPCODES: _VALID_OPCODES } = require('./opcodes');
const { isDangerousObjectKey } = require('./object_key_safety');
const { snapshotFrSlice, restoreFrSlice } = require('./frame_ops');

function invokeHostMethod(vm, instance, method, args, methodName) {
    if (!vm || !method || typeof vm._executeOpInline !== 'function') return null;
    const savedCode = vm.code;
    const savedConsts = vm.consts;
    const savedVars = vm.vars;
    const savedIp = vm.ip;
    const savedStack = vm.stack;
    const savedFp = vm._fp;
    const savedLocals = vm.locals;
    const savedCaptured = vm.capturedVars;
    const savedShared = vm.sharedCaptured;
    const savedCurrentClass = vm.currentClass;
    const savedSp = vm._sp;
    const savedFrameTop = vm._frameTop;
    const framesSnapshot = vm.frames && vm.frames.length ? vm.frames.slice() : [];
    const frSnapDepth = savedFrameTop > 0 ? savedFrameTop : 1;
    const frSnap = snapshotFrSlice(vm, frSnapDepth);
    try {
        const methodRef = { _type: 'method', instance, method, methodName };
        vm.stack = [methodRef];
        if (Array.isArray(args) && args.length > 0) {
            for (let i = 0; i < args.length; i++) vm.stack.push(args[i]);
        }
        vm._fp = 0;
        vm.locals = vm._emptyLocals || [];
        vm.capturedVars = null;
        vm.sharedCaptured = null;
        vm.code = Array.isArray(args) && args.length > 0 ? [args.length] : [];
        vm.consts = [];
        vm.vars = [];
        vm.ip = 0;
        vm._executeOpInline(Array.isArray(args) && args.length > 0 ? OP.CALL : OP.CALL0);
        return vm.stack.length > 0 ? vm.stack[vm.stack.length - 1] : null;
    } finally {
        vm.code = savedCode;
        vm.consts = savedConsts;
        vm.vars = savedVars;
        vm.ip = savedIp;
        vm.stack = savedStack;
        vm._fp = savedFp;
        vm.locals = savedLocals;
        vm.capturedVars = savedCaptured;
        vm.sharedCaptured = savedShared;
        vm.currentClass = savedCurrentClass;
        vm._sp = savedSp;
        vm._frameTop = 0;
        restoreFrSlice(vm, frSnap);
        const fm = vm.frames || (vm.frames = []);
        fm.length = 0;
        for (let i = 0; i < framesSnapshot.length; i++) fm.push(framesSnapshot[i]);
        vm._frameTop = savedFrameTop;
    }
}

/**
 * 实例方法的 own-property 函数：**同一 (VM, method) 共享一个函数对象**。
 *
 * 为什么不每个实例一个闭包：loop-JIT 会把 `obj.method(...)` 内联成 JS 调用，
 * 若每次实例化都生成新闭包，同一条调用点会看到 N 个不同函数（V8 直接变 megamorphic，
 * 无法内联）。共享包装后调用点保持单态，且包装内部只做「一跳」到原生方法体。
 *
 * 原生方法体与 VM 实例无关（纯 `self + args`），缓存在 method 对象上跨 VM 复用；
 * 回退路径需要 `vm` 执行解释，因此包装按 VM 分开缓存，避免跨 VM 误用状态。
 */
function _methodWrapperFor(vm, method, methodName) {
    if (!method) return null;
    const native = (vm && typeof vm._compileSimpleMethod === 'function')
        ? vm._compileSimpleMethod(method) : null;
    if (native) {
        if (method._nativeWrapper === undefined) {
            method._nativeWrapper = function (a0, a1, a2) {
                switch (arguments.length) {
                    case 0: return native(this);
                    case 1: return native(this, a0);
                    case 2: return native(this, a0, a1);
                    case 3: return native(this, a0, a1, a2);
                    default: {
                        const extra = new Array(arguments.length);
                        for (let i = 0; i < extra.length; i++) extra[i] = arguments[i];
                        return native(this, ...extra);
                    }
                }
            };
        }
        return method._nativeWrapper;
    }
    if (!vm) {
        return function () { return invokeHostMethod(null, this, method, Array.prototype.slice.call(arguments), methodName); };
    }
    let cache = vm._methodWrapperCache;
    if (!cache) cache = vm._methodWrapperCache = new Map();
    let wrapper = cache.get(method);
    if (wrapper === undefined) {
        wrapper = function (a0, a1, a2) {
            const n = arguments.length;
            let args;
            if (n === 0) args = [];
            else if (n === 1) args = [a0];
            else if (n === 2) args = [a0, a1];
            else if (n === 3) args = [a0, a1, a2];
            else { args = new Array(n); for (let i = 0; i < n; i++) args[i] = arguments[i]; }
            return invokeHostMethod(vm, this, method, args, methodName);
        };
        cache.set(method, wrapper);
    }
    return wrapper;
}

/**
 * 每个 class 的方法原型（按 VM 隔离，因为回退包装会捕获 vm 执行状态）。
 * 方法包装本来就已经按 (VM, method) 共享，这里只是把它挂到原型上：
 * 实例不再逐个 defineProperty 自己的方法属性（实测建对象时间占 32%）。
 *
 * `_methods` / `_superClass` 也挂在原型上（非枚举）：它们是只读的内部引用，
 * 通过原型链读取语义不变，但实例的自有字段从 4 个降到 2 个。实测
 * `Object.create(proto)` + 4 字段的分配成本约为 +2 字段的 2.6 倍（200k 实例
 * 23.5ms → 9.0ms），构造密集负载的 GC 压力主要就来自这里。
 */
function _instanceProtoFor(vm, methods, superClass) {
    let cache = vm._instanceProtoCache;
    if (!cache) cache = vm._instanceProtoCache = new WeakMap();
    let proto = cache.get(methods);
    if (proto === undefined) {
        proto = Object.create(null);
        Object.defineProperty(proto, '_methods', {
            configurable: true, enumerable: false, writable: true, value: methods,
        });
        Object.defineProperty(proto, '_superClass', {
            configurable: true, enumerable: false, writable: true, value: superClass,
        });
        for (const methodName of Object.keys(methods)) {
            if (isDangerousObjectKey(methodName)) continue;
            const method = methods[methodName];
            const wrapper = _methodWrapperFor(vm, method, methodName);
            /**
             * 原生方法优先直接挂原型：`_compileSimpleMethod` 会同时产出 `this` 版
             * （`function(a0){var l0=this;…}`），`p.norm()` 就只剩一次直接调用；
             * 否则退回共享包装（包装内部再分派到解释器）。
             */
            const protoValue = (method && method._nativeThisMethod) || wrapper;
            Object.defineProperty(proto, methodName, {
                configurable: true,
                enumerable: false,
                writable: true,
                value: protoValue,
            });
        }
        cache.set(methods, proto);
    }
    return proto;
}

function _makeInstance(proto, className, methods, superClass) {
    const instance = proto ? Object.create(proto) : Object.create(null);
    instance._type = 'instance';
    instance._class = className;
    if (!proto) {
        // 无 VM（或没有方法表）时保持自包含，语义与原型路径一致
        instance._methods = methods;
        instance._superClass = superClass;
    }
    return instance;
}

function createSafeInstance(className, methods, superClass, vm = null) {
    const proto = (vm && methods && typeof methods === 'object') ? _instanceProtoFor(vm, methods, superClass) : null;
    return _makeInstance(proto, className, methods, superClass);
}

/** init 体无法原生编译时的逐 op 执行路径（原 instantiateClassObject 的后半段）。 */
function _runInitBytecode(vm, cls, initMethod, instance, args, argOffset) {
    const savedCode = vm.code;
    const savedConsts = vm.consts;
    const savedVars = vm.vars;
    const savedIp = vm.ip;
    const savedFrameTopPre = vm._frameTop;
    const ctorFrSnapDepth = savedFrameTopPre > 0 ? savedFrameTopPre : 1;
    const ctorFrSnap = snapshotFrSlice(vm, ctorFrSnapDepth);
    vm._syncFrames();
    const savedFrames = vm.frames.slice();
    const savedStack = vm.stack;
    const savedLocals = vm.locals;
    const savedCaptured = vm.capturedVars;
    const savedShared = vm.sharedCaptured;
    const savedCurrentClass = vm.currentClass;
    const savedFp = vm._fp;
    const savedFrameTop = savedFrameTopPre;

    vm.currentClass = cls.name;
    vm.code = initMethod.code;
    vm.consts = initMethod.consts;
    vm.vars = initMethod.vars || [];
    vm.ip = 0;
    vm.stack = [instance];
    vm._fp = 0;
    vm.locals = [initMethod.localScope || {}];
    vm.capturedVars = null;
    vm.sharedCaptured = null;
    (initMethod.params || []).forEach((_, i) => vm.stack.push(args ? args[argOffset + i] : undefined));
    vm.frames = [];
    vm._frameTop = 0;

    while (true) {
        const subOp = vm.code[vm.ip++];
        if (subOp === undefined || subOp === OP.HALT || !_VALID_OPCODES.has(subOp)) break;
        if (_RETURN_OPS.has(subOp)) break;
        vm._executeOpInline(subOp);
    }

    vm.currentClass = savedCurrentClass;
    vm.code = savedCode;
    vm.consts = savedConsts;
    vm.vars = savedVars;
    vm.ip = savedIp;
    vm._frameTop = 0;
    restoreFrSlice(vm, ctorFrSnap);
    const ctorFm = vm.frames || (vm.frames = []);
    ctorFm.length = 0;
    for (let ci = 0; ci < savedFrames.length; ci++) ctorFm.push(savedFrames[ci]);
    vm._syncFromFrames();
    vm.stack = savedStack;
    vm.locals = savedLocals;
    vm.capturedVars = savedCaptured;
    vm.sharedCaptured = savedShared;
    vm._fp = savedFp;
    vm._frameTop = savedFrameTop;
    return instance;
}

/**
 * 每个 class 的构造快路径（按 VM 缓存到 class 对象上）。
 *
 * 收起三处每实例固定开销：`_instanceProtoFor` 的 WeakMap 查找、方法表
 * `init/__init__/constructor` 的三次查找、`_compileSimpleMethod` 调用。
 * 构造器按实参个数分派到预解析好的 0/1/2/3 参路径，原生 init 直调。
 */
function _classCtorFor(vm, cls) {
    const cached = cls._ctor;
    if (cached !== undefined && cls._ctorVm === vm) return cached;

    const proto = (cls.methods && typeof cls.methods === 'object')
        ? _instanceProtoFor(vm, cls.methods, cls.superClass)
        : null;
    const initMethod = cls.methods ? (cls.methods.init || cls.methods['__init__'] || cls.methods.constructor) : null;
    const hasInit = !!(initMethod && initMethod.code);
    // 简单 init 体走原生编译（与实例方法同一套编译器），避免逐 op 内联的固定开销
    let nativeInit = null;
    if (hasInit && !vm._executionGuardEnabled && typeof vm._compileSimpleMethod === 'function') {
        nativeInit = vm._compileSimpleMethod(initMethod);
    }

    const make0 = () => {
        const instance = _makeInstance(proto, cls.name, cls.methods, cls.superClass);
        if (nativeInit) nativeInit(instance);
        else if (hasInit) _runInitBytecode(vm, cls, initMethod, instance, null, 0);
        return instance;
    };
    const make1 = (a0) => {
        const instance = _makeInstance(proto, cls.name, cls.methods, cls.superClass);
        if (nativeInit) nativeInit(instance, a0);
        else if (hasInit) _runInitBytecode(vm, cls, initMethod, instance, [a0], 0);
        return instance;
    };
    const make2 = (a0, a1) => {
        const instance = _makeInstance(proto, cls.name, cls.methods, cls.superClass);
        if (nativeInit) nativeInit(instance, a0, a1);
        else if (hasInit) _runInitBytecode(vm, cls, initMethod, instance, [a0, a1], 0);
        return instance;
    };
    const make3 = (a0, a1, a2) => {
        const instance = _makeInstance(proto, cls.name, cls.methods, cls.superClass);
        if (nativeInit) nativeInit(instance, a0, a1, a2);
        else if (hasInit) _runInitBytecode(vm, cls, initMethod, instance, [a0, a1, a2], 0);
        return instance;
    };

    const ctor = function (a0, a1, a2) {
        switch (arguments.length) {
            case 0: return make0();
            case 1: return make1(a0);
            case 2: return make2(a0, a1);
            case 3: return make3(a0, a1, a2);
            default: {
                const instance = _makeInstance(proto, cls.name, cls.methods, cls.superClass);
                if (!hasInit) return instance;
                const args = new Array(arguments.length);
                for (let i = 0; i < args.length; i++) args[i] = arguments[i];
                if (nativeInit) nativeInit(instance, ...args);
                else _runInitBytecode(vm, cls, initMethod, instance, args, 0);
                return instance;
            }
        }
    };
    // 非枚举缓存字段：不污染 class 对象的 `Object.keys` / 展开语义
    Object.defineProperty(cls, '_ctor', { configurable: true, writable: true, enumerable: false, value: ctor });
    Object.defineProperty(cls, '_ctorVm', { configurable: true, writable: true, enumerable: false, value: vm });
    return ctor;
}

/**
 * `args` 可以是数组，也可以是 JIT 传进来的 `arguments` 对象（配合 `argOffset`
 * 跳过第一个实参 fn）——后者用于避免循环里每次构造都先分配实参数组。
 */
function instantiateClassObject(vm, cls, args, argOffset = 0) {
    const ctor = _classCtorFor(vm, cls);
    const n = args ? args.length - argOffset : 0;
    switch (n) {
        case 0: return ctor();
        case 1: return ctor(args[argOffset]);
        case 2: return ctor(args[argOffset], args[argOffset + 1]);
        case 3: return ctor(args[argOffset], args[argOffset + 1], args[argOffset + 2]);
        default: {
            const rest = new Array(n);
            for (let i = 0; i < n; i++) rest[i] = args[argOffset + i];
            return ctor.apply(null, rest);
        }
    }
}

function isSafeArrayIndex(index, maxArrayIndex) {
    return Number.isInteger(index) && index >= 0 && index < maxArrayIndex;
}

function isPrivateInstanceKey(key) {
    if (typeof key !== 'string') return false;
    if (!key.startsWith('_')) return false;
    return key !== '_type' && key !== '_class' && key !== '_methods' && key !== '_superClass';
}

function canAccessInstanceKey(vm, obj, key) {
    if (!obj || obj._type !== 'instance') return true;
    if (!isPrivateInstanceKey(key)) return true;
    return vm.currentClass === obj._class;
}

function resolveMethodStart(method) {
    if (!method) return 0;
    if (method._start !== undefined) return method._start;
    if (method.start !== undefined) return method.start;
    return 0;
}

function buildMethodLocalScope(method, forceStatic = null) {
    if (!method) return null;
    if (method.localScope) return { ...method.localScope };
    const localMap = {};
    let hasLocal = false;
    const isStatic = forceStatic !== null ? !!forceStatic : !!method.isStatic;
    if (!isStatic) {
        localMap.this = 0;
        hasLocal = true;
    }
    const paramBase = isStatic ? 0 : 1;
    const methodParams = method.params || [];
    for (let i = 0; i < methodParams.length; i++) {
        localMap[methodParams[i]] = paramBase + i;
        hasLocal = true;
    }
    const capturedNames = [];
    const capturedSeen = new Set();
    const methodConsts = method.consts;
    if (Array.isArray(methodConsts)) {
        for (let ci = 0; ci < methodConsts.length; ci++) {
            const c = methodConsts[ci];
            if (!c || c.type !== 'func' || !Array.isArray(c.capturedVars)) continue;
            for (let i = 0; i < c.capturedVars.length; i++) {
                const name = c.capturedVars[i];
                if (!capturedSeen.has(name) && localMap[name] === undefined) {
                    capturedSeen.add(name);
                    capturedNames.push(name);
                }
            }
        }
    }
    if (capturedNames.length > 0) {
        const usedIdx = new Set(Object.values(localMap));
        const setLocalIdx = [];
        const mCode = method.code || [];
        for (let ci = 0; ci < mCode.length; ci++) {
            if (mCode[ci] !== OP.SET_LOCAL) continue;
            const li = mCode[ci + 1];
            if (typeof li !== 'number' || usedIdx.has(li)) continue;
            if (!setLocalIdx.includes(li)) setLocalIdx.push(li);
            ci++;
        }
        const assignCount = Math.min(capturedNames.length, setLocalIdx.length);
        for (let i = 0; i < assignCount; i++) {
            localMap[capturedNames[i]] = setLocalIdx[i];
            hasLocal = true;
        }
    }
    return hasLocal ? localMap : null;
}

module.exports = {
    invokeHostMethod,
    createSafeInstance,
    instantiateClassObject,
    _classCtorFor,
    isSafeArrayIndex,
    isPrivateInstanceKey,
    canAccessInstanceKey,
    resolveMethodStart,
    buildMethodLocalScope
};
