'use strict';
/**
 * VM 编译期「未定义标识符」静态检查。
 *
 * 背景（docs/VM_CHARACTERISTICS.md §3）：VM 执行前把全局槽位预填 null，
 * 于未定义名不存在 `undefined` 区分，拼错名字会静默得到 null。
 * 这里在**编译期**从 AST 分析：读取了、但从未在源码任何位置写入/声明、
 * 也不是内置/模块名的标识符，直接报错。
 *
 * 设计边界（避免误报，务必保持）：
 *   1. 合法集合 = 源码中出现过的所有「写入名」 ∪ 宿主内置/模块名（owner.globals 的键）。
 *      宿主注入的全局（如 host.setGlobal('answer', 42)）因此不会误报。
 *   2. 只把 `id` / `identifier` / `Identifier` 节点当「变量读取」；
 *      `member.property` 是字符串，天然跳过。
 *   3. `this` / `super` / 编译器保留名（`__*`）不检查。
 *   4. 这是**宽松**检查：只要名字在任意作用域被赋值过就算已定义（不做作用域精确分析），
 *      目的是抓拼写错误，不是实现 JS 的 TDZ / 块级作用域规则。
 *   5. 通过 options.strictUndefined === false 可关闭（默认开启）。
 */

const ID_TYPES = new Set(['id', 'identifier', 'Identifier']);
const ASSIGN_TYPES = new Set(['assign', 'Assign', 'assignment', 'Assignment', 'varDecl', 'VarDecl', 'LetDecl', 'ConstDecl']);
const FN_TYPES = new Set([
    'function', 'Function', 'arrow', 'ArrowFunction', 'method', 'lambda', 'Lambda',
    'CoroutineDef', 'coroutineDef', 'macroDef', 'procMacroDef'
]);
const CLASS_TYPES = new Set(['class', 'ClassDef', 'Class']);
// this/super/arguments/字面量为语言关键字；export/import 等语句关键字在部分 AST 里
// 也会被包成 id，需一并排除，否则编译期检查会把语法关键字当变量名误报。
const IGNORE_NAMES = new Set([
    'this', 'super', 'arguments', 'null', 'true', 'false', 'undefined',
    'export', 'import', 'from', 'as', 'default', 'new', 'delete', 'typeof', 'void',
    // proc_macro 的编译期 AST 构造上下文（由宏展开器注入，非用户变量）
    'ast',
    // 协程 API：运行期由 coroutine 模块注入 globals，编译期还看不到
    'resume', 'yield', 'coroutine'
]);

function isId(node) {
    return !!node && ID_TYPES.has(node.type) && typeof node.name === 'string';
}

function nameOfTarget(node) {
    if (!node) return null;
    // 解析器里 forIn.keyVar / function.params 等字段直接是字符串名字
    if (typeof node === 'string') return node;
    if (isId(node)) return node.name;
    // 解构 / 数组模式：[a, b] = ...
    if (Array.isArray(node.elements)) {
        return node.elements.map(nameOfTarget).filter(Boolean);
    }
    if (node.type === 'rest' || node.type === 'Rest') return nameOfTarget(node.argument || node.value);
    if (node.type === 'object' || node.type === 'ObjectPattern') {
        const out = [];
        for (const prop of node.properties || []) {
            const n = nameOfTarget(prop.value || prop.target || prop);
            if (n) out.push(n);
        }
        return out;
    }
    return null;
}

function addNames(target, out) {
    const n = nameOfTarget(target);
    if (typeof n === 'string') out.add(n);
    else if (Array.isArray(n)) n.forEach((x) => out.add(x));
}

/**
 * 收集 AST 中所有「写入 / 声明」的名字。
 */
function collectDefined(node, defined) {
    if (!node || typeof node !== 'object') return;

    // match case 的绑定模式：{ kind: 'identifier', name: 'x' }（无 type 字段）
    if (node.kind === 'identifier' && typeof node.name === 'string') {
        defined.add(node.name);
    }

    if (ASSIGN_TYPES.has(node.type)) {
        /* 完整 parser 的 `VarDecl` / `LetDecl` 把名字放在 `node.name`（字符串），
         * 没有 pattern/left/target。漏掉它时函数内 `let z = 1` 的 z 不进合法集合，
         * 读取处被静态检查报成 Undefined variable（实测 --vm 全军覆没）。 */
        addNames(node.pattern || node.left || node.target || node.name, defined);
    } else if (FN_TYPES.has(node.type)) {
        if (node.name) defined.add(node.name);
        const params = node.params || [];
        for (const p of params) addNames(p, defined);
    } else if (CLASS_TYPES.has(node.type)) {
        if (node.name) defined.add(node.name);
    } else if (node.type === 'forIn' || node.type === 'ForIn' || node.type === 'forOf' || node.type === 'ForOf') {
        addNames(node.keyVar || node.variable || node.name, defined);
    } else if (node.type === 'try' || node.type === 'Try') {
        // catch 参数在本解析器里是 { type: 'undefined', param: 'e' }
        const cc = node.catchClause || node.catch || node.handler;
        if (cc && typeof cc === 'object' && typeof cc.param === 'string') defined.add(cc.param);
        if (cc && typeof cc === 'object' && cc.variable) addNames(cc.variable, defined);
    } else if (node.type === 'import' || node.type === 'Import') {
        if (typeof node.alias === 'string') defined.add(node.alias);
    } else if (node.type === 'macro' || node.type === 'Macro') {
        if (typeof node.name === 'string') defined.add(node.name);
        for (const p of node.params || []) addNames(p, defined);
    }

    for (const key of Object.keys(node)) {
        const value = node[key];
        if (Array.isArray(value)) {
            for (const child of value) collectDefined(child, defined);
        } else if (value && typeof value === 'object') {
            collectDefined(value, defined);
        }
    }
}

/**
 * 收集「读取」的标识符及其行号（首次出现）。
 */
function collectReads(node, reads) {
    if (!node || typeof node !== 'object') return;

    if (isId(node)) {
        const name = node.name;
        if (!IGNORE_NAMES.has(name) && !name.startsWith('__') && !reads.has(name)) {
            reads.set(name, Number.isFinite(node.line) ? node.line : 0);
        }
        // id 节点无子节点，直接返回
        return;
    }

    // 写入位置的目标不应算「读取」；跳过 assign/varDecl 的 left/pattern，
    // 但仍遍历其右侧表达式。
    if (ASSIGN_TYPES.has(node.type)) {
        const rhs = node.value !== undefined ? node.value : node.right;
        collectReads(rhs, reads);
        // 解构右侧/计算属性可能含读取，但主体是写入目标，跳过
        for (const key of Object.keys(node)) {
            if (key === 'value' || key === 'right' || key === 'left' || key === 'pattern' || key === 'target' || key === 'type') continue;
            const value = node[key];
            if (Array.isArray(value)) value.forEach((c) => collectReads(c, reads));
            else if (value && typeof value === 'object') collectReads(value, reads);
        }
        // 数组/对象解构中的计算键：[a[i]] = ... 的 i 需读取
        const target = node.pattern || node.left || node.target;
        if (target && typeof target === 'object') {
            const elements = Array.isArray(target.elements) ? target.elements : [];
            for (const el of elements) {
                if (el && el.type === 'index') collectReads(el.index || el.property, reads);
            }
        }
        return;
    }

    // 函数/方法名与参数名是声明，不是读取；只遍历 body。
    if (FN_TYPES.has(node.type)) {
        collectReads(node.body, reads);
        return;
    }
    if (CLASS_TYPES.has(node.type)) {
        // extends 子句需读取；superName 被 IGNORE 过滤
        collectReads(node.superClass || node.extends || node.parent, reads);
        collectReads(node.body, reads);
        return;
    }
    if (node.type === 'forIn' || node.type === 'ForIn' || node.type === 'forOf' || node.type === 'ForOf') {
        collectReads(node.iterable, reads);
        collectReads(node.body, reads);
        return;
    }
    if (node.type === 'import' || node.type === 'Import') {
        // import 的 moduleName 是字符串，不读变量
        return;
    }
    if (node.type === 'macro' || node.type === 'Macro') {
        collectReads(node.body, reads);
        return;
    }
    if (node.type === 'try' || node.type === 'Try') {
        collectReads(node.block || node.body, reads);
        collectReads(node.catchClause || node.catch || node.handler, reads);
        collectReads(node.finallyBlock || node.finally, reads);
        return;
    }

    for (const key of Object.keys(node)) {
        const value = node[key];
        if (Array.isArray(value)) {
            for (const child of value) collectReads(child, reads);
        } else if (value && typeof value === 'object') {
            collectReads(value, reads);
        }
    }
}

/**
 * 找出「读取了但未定义」的标识符。
 *
 * @param {object} ast 源码 AST
 * @param {Set<string>|object} knownGlobals 宿主内置的全局名集合（owner.globals 的键）
 * @returns {Array<{name: string, line: number}>}
 */
function findUndefinedGlobals(ast, knownGlobals) {
    const defined = new Set();
    collectDefined(ast, defined);

    const reads = new Map();
    collectReads(ast, reads);

    // 接受 Set / 数组（名字列表）/ 对象（globals 字典）三种形态
    let known;
    if (knownGlobals instanceof Set) {
        known = knownGlobals;
    } else if (Array.isArray(knownGlobals)) {
        known = new Set(knownGlobals);
    } else {
        known = new Set(Object.keys(knownGlobals || {}));
    }

    const out = [];
    for (const [name, line] of reads) {
        if (!defined.has(name) && !known.has(name)) out.push({ name, line });
    }
    return out;
}

/**
 * 从 VM owner 构造「已知全局名」列表。
 *
 * 必须同时取三个来源：
 *   - `builtins` / `modules`：vm.reset() 会清空 globals，但内置与模块仍在；
 *     只取 globals 会把 len / push 这类内置误报成未定义（实测 regression 套件）。
 *   - `globals`：宿主通过 setGlobal 注入的名字在这里（reset 后重新累积）。
 * 取不到时返回 null，调用方据此跳过检查。
 */
function knownGlobalsFromOwner(owner) {
    const vm = owner && owner._vm;
    if (!vm) return null;
    const names = new Set();
    for (const source of [vm.globals, vm.builtins, vm.modules]) {
        if (source && typeof source === 'object') {
            for (const key of Object.keys(source)) names.add(key);
        }
    }
    return names.size > 0 ? names : null;
}

module.exports = {
    findUndefinedGlobals,
    knownGlobalsFromOwner,
    collectDefined,
    collectReads
};
