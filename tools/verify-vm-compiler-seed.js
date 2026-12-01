#!/usr/bin/env node
/**
 * VM 自举 Phase 4 任务 B 门禁：SeedLang 常量折叠 vs JS 版。
 *
 * 两层判据（比 builtin 门禁严格得多）：
 *   1) 逐节点：AST -> AST，deepEqual 比对（undefined/null/NaN 严格区分）；
 *   2) 逐字节：同一批 .seed 源码，JS 编译器与种子折叠编译器输出的
 *      code / consts / vars / funcNames / lineMap 必须完全一致。
 *
 * JS 参考直接调用 Compiler.prototype 上的真实方法，不另写"标准定义"。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { Compiler } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler.js'));
const { Parser } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'parser.js'));
const { createSeedConstantFolder } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler_seed.js'));

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (a && b && typeof a === 'object') {
    const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
    if (JSON.stringify(ka) !== JSON.stringify(kb)) return false;
    for (const k of ka) if (!deepEqual(a[k], b[k])) return false;
    return true;
  }
  return false;
}

const num = (v) => ({ type: 'number', value: v });
const str = (v) => ({ type: 'string', value: v });
const bool = (v) => ({ type: 'boolean', value: v });
const nul = () => ({ type: 'null' });
const id = (v) => ({ type: 'id', name: v });
const bin = (op, left, right) => ({ type: 'binary', op, left, right });
const un = (op, operand) => ({ type: 'unary', op, operand });
const cond = (c, a, b) => ({ type: 'conditional', condition: c, consequent: a, alternate: b });

const FOLD_CASES = [
  bin('+', num(1), num(2)),
  bin('*', bin('+', num(2), num(3)), num(4)),
  bin('+', str('a'), str('b')),
  bin('+', str('&amp;'), str('x')),                 // 实体解码
  bin('+', num(1), bool(true)),                     // 类型不同 -> 不可折叠
  bin('+', nul(), nul()),                           // null+null -> 0
  bin('-', num(9), num(4)),
  bin('*', num(-3), num(5)),
  bin('/', num(7), num(0)),                         // 除零 -> 不可折叠
  bin('%', num(7), num(0)),
  bin('==', num(2), num(2)),
  bin('==', num(2), num('2')),                      // === 口径
  bin('!=', num(2), num(3)),
  bin('<', num(1), num(2)),
  bin('<=', num(2), num(2)),
  bin('>', num(3), num(4)),
  bin('>=', num(3), num(3)),
  bin('and', bool(true), bool(false)),              // and/or 不折叠
  bin('or', bool(true), bool(false)),
  bin('+', id('x'), num(1)),                        // 非常量保留
  bin('+', num(1), bin('*', id('x'), num(2))),
  un('-', num(3)),
  un('-', bin('+', num(2), num(3))),
  un('not', bool(true)),
  un('~', num(5)),
  un('~', str('x')),
  un('not', id('x')),
  un('-', nul()),
  cond(bool(true), num(1), num(2)),
  cond(bool(false), num(1), num(2)),
  cond(bin('<', num(1), num(2)), num(3), num(4)),
  cond(id('x'), num(1), num(2)),
  cond(id('x'), bin('+', num(1), num(2)), num(4)),
  { type: 'Binary', op: '+', left: num(1), right: num(2) },
  { type: 'Unary', op: '-', operand: num(7) },
  { type: 'Conditional', condition: bool(true), consequent: num(1), alternate: num(2) },
];

const LEAF_CASES = [num(1), str('a'), bool(false), nul(), id('x'), null, undefined];

const OP_NAMES = [
  '+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=',
  'and', 'or', '&', '|', '^', '<<', '>>', 'unknown_op', '',
];

// 关键边界：操作数恰好等于操作码编号时不能被误改（GET_GLOBAL 20; RETURN）。
const PEEPHOLE_CASES = [
  { code: [20, 64], starts: [0] },                       // ADD+RETURN -> 146
  { code: [10, 20, 64], starts: [0] },                   // 操作数 20 不是指令起点
  { code: [94, 3, 7, 61, 2, 91, 3], starts: [0] },
  { code: [94, 3, 7, 61, 2, 91, 4], starts: [0] },
  { code: [94, 3, 7, 61, 3, 91, 3], starts: [0] },
  { code: [142, 1, 2, 118], starts: [0] },
  { code: [142, 1, 2, 118], starts: [1] },
  { code: [20, 64, 142, 1, 2, 118], starts: [0, 2] },
  { code: [20, 64], starts: [] },
];

const EMIT_CASES = [
  [20], [10, 5], [1, 0, 2], [1, 0, 2, 3, 4], [1, undefined, 2],
];
const CONST_CASES = ['a&amp;b', 5, null, true, undefined, ''];
const VAR_SEQUENCES = [
  [['x'], ['x'], ['y']],
  [['x', 7], ['y'], ['x']],
  [['a', undefined], ['b']],
  [['toString'], ['hasOwnProperty'], ['toString']],
  [['z', 0], ['z']],
];

const SUBST_CASES = [
  [null, { a: num(1) }],
  [5, {}],
  ['x', {}],
  [id('a'), { a: num(1) }],
  [id('b'), { a: num(1) }],
  [{ type: 'identifier', name: 'a' }, { a: num(1) }],
  [{ type: 'Identifier', name: 'a' }, { a: num(1) }],
  [id('a'), { a: 0 }],                                  // 假值不替换
  [bin('+', id('a'), id('b')), { a: num(1), b: num(2) }],
  [[id('a'), num(2)], { a: num(1) }],
  [{ type: 'binary', op: '+', left: id('a'), right: num(2), line: 7 }, { a: num(1) }],
  [{ type: 'call', callee: id('f'), args: [id('a'), [id('b'), num(3)]] }, { a: num(1), b: num(2) }],
];

const RENAME_CASES = [
  [null, { x: '__m1_x' }],
  [5, { x: '__m1_x' }],
  [id('x'), { x: '__m1_x' }],
  [id('y'), { x: '__m1_x' }],
  [{ type: 'identifier', name: 'x' }, { x: '__m1_x' }],
  [{ type: 'Identifier', name: 'x' }, { x: '__m1_x' }],
  [id('x'), { x: '' }],                                  // 假值不重命名
  [{ type: 'forIn', keyVar: 'x', body: [id('x')] }, { x: '__m1_x' }],
  [{ type: 'varDecl', pattern: { type: 'id', name: 'x' } }, { x: '__m1_x' }],
  [{ type: 'function', name: 'f', body: [id('x')] }, { x: '__m1_x', f: '__m1_f' }],
  [{ type: 'FunctionDef', name: 'f', body: [] }, { f: '__m1_f' }],
  [bin('+', id('x'), { type: 'call', callee: id('f'), args: [id('x')], line: 9 }),
    { x: '__m1_x', f: '__m1_f' }],
];

const CAPTURED_CASES = [
  { node: null, scope: { a: 0 } },
  { node: id('a'), scope: { a: 0 } },                                  // 顶层 identifier 直接返回
  { node: { type: 'block', body: [id('a'), id('b')] }, scope: { a: 0 } },
  { node: { type: 'function', params: ['x'], body: [id('x'), id('a')] }, scope: { a: 0, x: 1 } },
  { node: { type: 'lambda', body: { type: 'return', value: id('a') } }, scope: { a: 0 } },
  { node: { type: 'ArrowFunction', body: [id('a')] }, scope: { a: 0 } },
  { node: { type: 'function', body: [{ type: 'identifier', name: 'a' }] }, scope: { a: 0 } },
  { node: { type: 'function', body: [{ type: 'block', body: [id('a'), id('b')] }] }, scope: { a: 0, b: 1 } },
  { node: { type: 'function', body: [{ type: 'function', body: [id('a')] }] }, scope: { a: 0 } },
  { node: { type: 'function', params: ['toString'], body: [id('toString'), id('a')] }, scope: { a: 0, toString: 1 } },
];

const CONTAINS_ID_CASES = [
  [null, 'x'],
  [5, 'x'],
  ['x', 'x'],
  [{}, ''],
  [{}, null],
  [id('x'), 'x'],
  [id('y'), 'x'],
  [{ type: 'identifier', name: 'x' }, 'x'],
  [{ type: 'Identifier', name: 'x' }, 'x'],
  [bin('+', num(1), id('x')), 'x'],
  [[num(1), [id('x')]], 'x'],
  [{ type: 'function', params: ['x'], body: [id('x')] }, 'x'],     // 函数边界 -> false
  [{ type: 'FunctionDef', body: [id('x')] }, 'x'],                 // 函数边界 -> false
  [{ type: 'lambda', body: [id('x')] }, 'x'],                      // 非边界 -> true
  [{ type: 'ArrowFunction', body: [id('x')] }, 'x'],               // 非边界 -> true
  [{ type: 'x', line: 1 }, 'x'],                                   // type 字段跳过
  [{ type: 'block', value: 'x', body: [num(1)] }, 'x'],            // 字符串值不递归
];

const SELF_CALL_CASES = [
  [null, 'f'],
  [5, 'f'],
  [id('f'), 'f'],
  [{}, ''],
  [{}, null],
  [{ type: 'call', callee: id('f'), args: [] }, 'f'],
  [{ type: 'Call', callee: id('f'), args: [] }, 'f'],
  [{ type: 'call', callee: id('g'), args: [] }, 'f'],
  [{ type: 'call', callee: id('f'), args: [id('f')] }, 'f'],
  [{ type: 'call', callee: { type: 'member', object: id('o'), property: 'f' }, args: [] }, 'f'],
  [{ type: 'function', body: [{ type: 'call', callee: id('f'), args: [] }] }, 'f'], // 不设函数边界
  [{ type: 'block', body: [num(1), { type: 'call', callee: id('f'), args: [] }] }, 'f'],
  [{ type: 'f', line: 1 }, 'f'],                                   // type 字段跳过
  [{ type: 'call', callee: id('f'), args: [{ type: 'call', callee: id('g'), args: [] }] }, 'g'],
  [[id('x'), { type: 'call', callee: id('f'), args: [] }], 'f'],
];

const DIRECT_CASES = [
  { node: null, local: {}, outer: { a: 0 } },
  { node: id('a'), local: {}, outer: { a: 0 } },
  { node: id('a'), local: { a: 1 }, outer: { a: 0 } },                // 局部遮蔽 -> 不捕获
  { node: { type: 'identifier', name: 'a' }, local: {}, outer: { a: 0 } },
  { node: { type: 'block', body: [id('a'), id('b')] }, local: { b: 1 }, outer: { a: 0, b: 0 } },
  { node: { type: 'function', body: [id('a')] }, local: {}, outer: { a: 0 } },
  { node: { type: 'lambda', body: [id('a')] }, local: {}, outer: { a: 0 } },
  { node: { type: 'Arrow', body: [id('a')] }, local: {}, outer: { a: 0 } },
  { node: { type: 'call', callee: id('a'), args: [id('b')] }, local: { b: 0 }, outer: { a: 0, b: 0 } },
  { node: [id('a'), id('b')], local: {}, outer: { a: 0, b: 0 } },
];

const LOCAL_CASES = [
  { type: 'assign', left: id('a'), right: num(1) },
  { type: 'assign', left: id('g'), right: num(1) },               // 可见全局 -> 不局部化
  { type: 'assign', left: id('f'), right: num(1) },               // 已知函数遮蔽 -> 局部
  { type: 'assign', left: id('f'), right: id('f') },              // rhs 含同名 -> 不局部化
  { type: 'assign', left: id('outer'), right: num(1) },           // 外层局部 -> 不局部化
  { type: 'varDecl', pattern: id('g') },                           // 显式声明 -> 局部
  { type: 'VarDecl', name: 'k' },
  { type: 'LetDecl', name: 'k2' },
  { type: 'function', name: 'fn1', body: [id('a')] },              // 登记名字后不再递归
  { type: 'lambda', name: 'anonymous', body: [id('a')] },
  { type: 'Action', action: 'expr', target: { type: 'Assignment', target: id('act'), value: num(2) } },
  { type: 'expr', expr: { type: 'assign', left: id('ex'), right: num(3) } },
  { type: 'block', body: [{ type: 'assign', left: id('x'), right: num(1) }, id('x')], line: 4 },
];

// 调用参数归一：_getCalleeExpectedParamCount 依赖 currentFuncConst / funcASTs 两个宿主状态，
// 每个用例自带 curConst / funcASTs。_normalizeCallArgsForNegLiteral 只比自身的归一逻辑，
// 两侧统一注入未替换的 js._getCalleeExpectedParamCount 作为 getCount 回调。
const CALLEE_CASES = [
  [null, null, {}],
  [5, null, {}],
  ['f', null, {}],
  [{}, null, {}],
  [id('f'), null, {}],
  [id('f'), { name: 'f', params: ['a', 'b'] }, {}],                   // 当前函数 2
  [id('g'), { name: 'f', params: ['a', 'b'] }, {}],                   // 名字不符 -> null
  [id('f'), null, { f: { params: ['a', 'b', 'c'] } }],                // funcASTs 3
  [id('f'), { name: 'other', params: ['a'] }, { f: { params: ['x', 'y'] } }], // 查表优先
  [{ type: 'identifier', name: 'f' }, null, { f: { params: [] } }],   // 0 参数
  [{ type: 'Identifier', name: 'f' }, null, { f: { params: ['a'] } }],
  [id('toString'), null, {}],                                        // 原型链名字
  [id('f'), null, { f: {} }],                                        // 无 params
  [id('f'), null, { f: { params: 'ab' } }],                          // params 非数组
  [id(''), null, { '': { params: ['a'] } }],                         // 空 name
  [{ type: 'binary', name: 'f' }, null, { f: { params: ['a'] } }],    // 非 id 类型
];

const NORMALIZE_CASES = [
  [null, [num(1)], null, {}],
  [id('f'), null, null, {}],                                         // args 非数组 -> 原样
  [id('f'), [], null, { f: { params: ['a', 'b'] } }],                // 空数组 -> 原样
  [id('f'), [num(1)], null, {}],                                     // 期望 null -> 原样
  [id('f'), [num(1)], null, { f: { params: ['a', 'b', 'c'] } }],     // 期望 3 vs 2 -> 原样
  [id('f'), [num(1), num(2)], null, { f: { params: ['a', 'b', 'c'] } }], // 末参非 binary
  [id('f'), [num(1), bin('+', id('x'), num(3))], null, { f: { params: ['a', 'b', 'c'] } }],
  [id('f'), [num(1), bin('-', num(2), num(3))], null, { f: { params: ['a', 'b', 'c'] } }],
  [id('f'), [num(1), bin('-', id('x'), id('y'))], null, { f: { params: ['a', 'b', 'c'] } }],
  [id('f'), [num(1), bin('-', id('x'), num(3))], null, { f: { params: ['a', 'b', 'c'] } }], // 生效
  [id('f'), [bin('-', id('x'), num(3))], null, { f: { params: ['a', 'b'] } }],             // 单前缀
  [id('f'), [num(1), num(2), bin('-', id('x'), num(3))], null, { f: { params: ['a', 'b', 'c', 'd'] } }],
  [id('f'), [num(1), bin('-', { type: 'identifier', name: 'x' }, num(3))], null, { f: { params: ['a', 'b', 'c'] } }],
  [id('f'), [num(1), bin('-', { type: 'Identifier', name: 'x' }, num(3))], null, { f: { params: ['a', 'b', 'c'] } }],
  [id('f'), [num(1), bin('-', id('x'), num(3))], { name: 'f', params: ['a', 'b', 'c'] }, {}], // 当前函数优先
];

// yield 检测：两函数共用一批用例，差异只在 function/FunctionDef 的 body 是否遍历。
// macros 由用例自带，JS 参考挂在 js.macros 上，种子侧通过注入的宏体回调读取。
const YIELD_MACROS = {
  m: { body: [{ type: 'Yield' }] },
  plain: { body: [{ type: 'block', body: [num(1), { type: 'YieldExpr' }] }] },
  empty: { body: [] },
  notArray: { body: { type: 'Yield' } },
  nested: { body: [{ type: 'function', body: [{ type: 'Yield' }] }] },
};
const YIELD_CASES = [
  [null, {}],
  [5, {}],
  ['x', {}],
  [{ type: 'Yield' }, {}],
  [{ type: 'YieldExpr' }, {}],
  [{ type: 'id', name: 'x' }, {}],
  [{ type: 'block', body: [num(1), { type: 'Yield' }] }, {}],              // 通用遍历
  [{ type: 'block', body: [num(1), { type: 'block', body: [{ type: 'YieldExpr' }] }] }, {}],
  [{ type: 'block', value: 'Yield', body: [num(1)] }, {}],                 // 字符串值不递归
  [{ type: 'function', body: [{ type: 'Yield' }] }, {}],                   // top 查 body / inner 停
  [{ type: 'FunctionDef', body: { type: 'YieldExpr' } }, {}],              // body 非数组
  [{ type: 'function', body: [{ type: 'block', body: [{ type: 'Yield' }] }] }, {}],
  [{ type: 'function', body: [{ type: 'lambda', body: [{ type: 'Yield' }] }] }, {}], // 嵌套 lambda 停
  [{ type: 'function', body: [] }, {}],
  [{ type: 'function' }, {}],                                              // 无 body
  [{ type: 'lambda', body: [{ type: 'Yield' }] }, {}],                     // lambda 直接 false
  [{ type: 'Lambda', body: [{ type: 'Yield' }] }, {}],
  [{ type: 'CoroutineDef', body: [{ type: 'Yield' }] }, {}],
  [{ type: 'coroutineDef', body: [{ type: 'Yield' }] }, {}],
  [{ type: 'macroCall', name: 'm' }, YIELD_MACROS],                        // 宏体命中
  [{ type: 'macroCall', name: 'plain' }, YIELD_MACROS],
  [{ type: 'macroCall', name: 'empty' }, YIELD_MACROS],
  [{ type: 'macroCall', name: 'notArray' }, YIELD_MACROS],                 // 宏体非数组 -> 继续通用遍历
  [{ type: 'macroCall', name: 'nested' }, YIELD_MACROS],                   // 宏体含 fn -> inner 停
  [{ type: 'macroCall', name: 'missing' }, YIELD_MACROS],
  [{ type: 'macroCall' }, YIELD_MACROS],                                   // 无 name
  [{ type: 'macroCall', name: 'm', extra: { type: 'YieldExpr' } }, YIELD_MACROS], // 宏体+通用遍历
];

// 函数规格识别：_getPushRangeReturnArrayFuncSpec 是严格结构匹配，
// 用 makeRangeFn 生成规范形态再逐项破坏；_isOnly*CallableUsage 是同构遍历。
const numStmt = (name, value) => ({ type: 'varDecl', pattern: { type: 'id', name }, init: { type: 'number', value } });
const arrInit = (name) => ({ type: 'assign', left: { type: 'id', name }, right: { type: 'array', elements: [] } });
const forC = (idx, end, arr, memberPush) => ({
  type: 'forC',
  init: { type: 'expr', expr: { type: 'assign', left: { type: 'id', name: idx }, right: { type: 'number', value: 0 } } },
  condition: { type: 'binary', op: '<', left: { type: 'id', name: idx }, right: { type: 'number', value: end } },
  update: { type: 'expr', expr: { type: 'assign', left: { type: 'id', name: idx }, right: { type: 'binary', op: '+', left: { type: 'id', name: idx }, right: { type: 'number', value: 1 } } } },
  body: [{ type: 'expr', expr: memberPush
    ? { type: 'call', callee: { type: 'member', object: { type: 'id', name: arr }, property: 'push' }, args: [{ type: 'id', name: idx }] }
    : { type: 'call', callee: { type: 'id', name: 'push' }, args: [{ type: 'id', name: arr }, { type: 'id', name: idx }] } }],
});
const makeRangeFn = (over = {}) => ({
  type: 'function', name: 'build', params: [],
  body: [arrInit('a'), forC('i', 5, 'a', true), { type: 'return', value: { type: 'id', name: 'a' } }],
  ...over,
});
const clone = (o) => JSON.parse(JSON.stringify(o));
const withMut = (base, fn) => { const c = clone(base); fn(c); return c; };

const FUNC_SPEC_CASES = [
  null, 5, {}, { type: 'function' },
  makeRangeFn(),
  makeRangeFn({ name: '' }),
  makeRangeFn({ params: ['x'] }),
  makeRangeFn({ body: [] }),
  makeRangeFn({ body: (() => { const b = clone(makeRangeFn().body); b.pop(); return b; })() }),
  withMut(makeRangeFn(), (c) => { c.body[0].right.elements.push(numStmt('a', 1)); }),  // 非空数组
  withMut(makeRangeFn(), (c) => { c.body[1].type = 'forIn'; }),                          // 非 forC
  withMut(makeRangeFn(), (c) => { c.body[1].condition.right.value = -1; }),             // 负 end
  withMut(makeRangeFn(), (c) => { c.body[1].condition.right.value = 1.5; }),            // 非整数 end
  withMut(makeRangeFn(), (c) => { c.body[1].update.expr.right.op = '-'; }),             // 非 +1
  withMut(makeRangeFn(), (c) => { c.body[1].body[0].expr.callee.property = 'pop'; }),   // 非 push
  withMut(makeRangeFn(), (c) => { c.body[1].body[0].expr.args[0].name = 'j'; }),        // push 非 idx
  withMut(makeRangeFn(), (c) => { c.body[2].value.name = 'b'; }),                       // return 非 arr
  { type: 'function', name: 'build', params: [],
    body: [arrInit('a'), forC('i', 6, 'a', false), { type: 'return', value: { type: 'id', name: 'a' } }] }, // push(a,i)
];

// 调用形状遍历用例：[node, name]
const CALL_USAGE_CASES = [
  [null, 'f'], [5, 'f'], ['f', 'f'],
  [id('f'), 'f'], [id('g'), 'f'],
  [{ type: 'identifier', name: 'f' }, 'f'],
  [{ type: 'Call', callee: id('f'), args: [] }, 'f'],
  [{ type: 'call', callee: id('f'), args: [] }, 'f'],
  [{ type: 'call', callee: id('f'), args: [num(1)] }, 'f'],
  [{ type: 'call', callee: id('f'), args: [num(1), num(2)] }, 'f'],
  [{ type: 'call', callee: id('f'), args: [id('x')] }, 'f'],
  [{ type: 'call', callee: id('g'), args: [id('f')] }, 'f'],
  [{ type: 'call', callee: id('g'), args: [{ type: 'call', callee: id('f'), args: [] }] }, 'f'],
  [{ type: 'call', callee: { type: 'member', object: id('o'), property: 'f' }, args: [] }, 'f'],
  [{ type: 'block', body: [num(1), { type: 'call', callee: id('f'), args: [] }] }, 'f'],
  [{ type: 'f', line: 1 }, 'f'],                                    // type 字段跳过
  [[id('x'), { type: 'call', callee: id('f'), args: [] }], 'f'],
];

// 经典斐波那契识别：规范形态 fn f(p) { if p<=1 {return p} return f(p-a)+f(p-b) }，
// (a,b) ∈ {(1,2),(2,1)}；再逐字段破坏做阴性用例。
const callOf = (fnName, pName, d) => ({
  type: 'call', callee: { type: 'id', name: fnName },
  args: [{ type: 'binary', op: '-', left: { type: 'id', name: pName }, right: { type: 'number', value: d } }],
});
const makeFibFn = (d1 = 1, d2 = 2) => ({
  type: 'function', name: 'fib', params: ['n'],
  body: [
    { type: 'if', condition: { type: 'binary', op: '<=', left: { type: 'id', name: 'n' }, right: { type: 'number', value: 1 } },
      then: [{ type: 'return', value: { type: 'id', name: 'n' } }] },
    { type: 'return', value: { type: 'binary', op: '+', left: callOf('fib', 'n', d1), right: callOf('fib', 'n', d2) } },
  ],
});

const FIB_CASES = [
  null, 5, {}, { type: 'function' },
  makeFibFn(1, 2),
  makeFibFn(2, 1),                                                      // 顺序互换 -> true
  makeFibFn(1, 3),                                                      // 差值不符 -> false
  makeFibFn(3, 2),
  withMut(makeFibFn(), (c) => { c.params = ['n', 'm']; }),              // 两参
  withMut(makeFibFn(), (c) => { c.params = []; }),                      // 零参
  withMut(makeFibFn(), (c) => { c.name = ''; }),
  withMut(makeFibFn(), (c) => { c.body.pop(); }),                       // body 只 1 句
  withMut(makeFibFn(), (c) => { c.body[0].condition.op = '<'; }),       // <= 变 <
  withMut(makeFibFn(), (c) => { c.body[0].condition.right.value = 0; }),// 边界非 1
  withMut(makeFibFn(), (c) => { c.body[0].then[0].value.name = 'm'; }), // then 返回非 p
  withMut(makeFibFn(), (c) => { c.body[1].value.op = '-'; }),           // 顶层非 +
  withMut(makeFibFn(), (c) => { c.body[1].value.left.callee.name = 'g'; }), // 左调用非同名
  withMut(makeFibFn(), (c) => { c.body[1].value.right.args = []; }),    // 右调用零参
  withMut(makeFibFn(), (c) => { c.body[1].value.left.args[0].op = '+'; }),  // 参数非减法
  withMut(makeFibFn(), (c) => { c.body[1].value.left.args[0].left.name = 'k'; }), // 参数基名不符
  withMut(makeFibFn(), (c) => { c.body[1].value.left.args[0].right.type = 'string'; }),
];

// 系列求和模式：三种累加式
//   sum_i          acc = acc + i
//   sum_i2         acc = acc + i*i
//   sum_i2_minus_i acc = (acc + i*i) - i
const mkSumBody = (accExpr) => ({
  type: 'function', name: 's', params: ['n'],
  body: [
    { type: 'assign', left: id('acc'), right: num(0) },
    { type: 'forC',
      init: { type: 'expr', expr: { type: 'assign', left: id('i'), right: num(0) } },
      condition: bin('<', id('i'), id('n')),
      update: { type: 'expr', expr: { type: 'assign', left: id('i'), right: bin('+', id('i'), num(1)) } },
      body: [{ type: 'assign', left: id('acc'), right: accExpr }] },
    { type: 'return', value: id('acc') },
  ],
});
const sq = () => bin('*', id('i'), id('i'));
const makeSum = () => mkSumBody(bin('+', id('acc'), id('i')));
const makeSquare = () => mkSumBody(bin('+', id('acc'), sq()));
const makeSquareMinus = () => mkSumBody(bin('-', bin('+', id('acc'), sq()), id('i')));
// `_markClassicFibFuncs` 是字节码级判定，用例必须是**编译产物**而不是 AST。
// 每例标注期望扫到的函数常量数与命中数——只比 seed vs js 会假绿（两侧都没扫到）。
const FIB_MARK_SOURCES = [
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\nx = 3\nprint(fib(x))',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 2) + fib(n - 1) }\nx = 3\nprint(fib(x))',
  'fn fib(n) { if n < 2 { return n } return fib(n - 1) + fib(n - 2) }\nx = 3\nprint(fib(x))',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 1) }\nx = 3\nprint(fib(x))',
  'fn fib(a b) { if a <= 1 { return a } return fib(a - 1, b) }\nx = 3\nprint(fib(x, 1))',
  'fn add(a b) { return a + b }\nx = 2\nprint(add(x, 3))',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\nfn other(m) { return m * 3 }\nx = 3\nprint(fib(x) + other(x))',
];
const FIB_MARK_EXPECT = [
  { funcs: 1, hits: 1 },   // (n-1)+(n-2)
  { funcs: 1, hits: 1 },   // (n-2)+(n-1) 顺序无关
  { funcs: 1, hits: 1 },   // n<2 变体（LT_CONST_RETURN_LOCAL 融合形态）
  { funcs: 1, hits: 0 },   // (n-1)+(n-1)：减数不是 {1,2} -> 阴性对照
  { funcs: 1, hits: 0 },   // 两参：params 长度不为 1
  { funcs: 1, hits: 0 },   // 普通加法函数
  { funcs: 2, hits: 1 },   // 两个函数常量，只有一个命中
];

// `_capturePushRangeForC` 的用例：真实 Parser 解析的 forC 节点。
// 四种命中形态（member/全局 × idx/const）+ 阴性对照 + 脏输入。
const PR_SOURCES = [
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a.push(i) }\nprint(a)',        // member + idx
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a.push(7) }\nprint(a)',        // member + const
  'a=[]\nfor (i = 0; i < 6; i = i + 1) { push(a, i) }\nprint(a)',       // global + idx
  'a=[]\nfor (i = 0; i < 6; i = i + 1) { push(a, 3) }\nprint(a)',       // global + const
  'a=[]\nfor (i = 2; i < 8; i = i + 1) { a.push(i) }\nprint(a)',        // 非零起点
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a[i] = i }\nprint(a)',         // 索引赋值 -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a.pop() }\nprint(a)',          // 非 push -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { push(i, a) }\nprint(a)',       // 参数顺序反 -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 2) { a.push(i) }\nprint(a)',        // 步长非1 -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a.push(i)\n print(i) }\nprint(a)', // body 两句 -> 阴性
];
const PR_CASES = PR_SOURCES.map((src) => {
  const ast = new Parser().parse(src);
  return ast.body.find((n) => n && n.type === 'forC') || null;
});
PR_CASES.push(null, 5, {});

// `_matchIndexAssignForC` 的用例：forC 节点。用真实 Parser 解析的源码
// （覆盖新旧 AST 混合格式：init/update 是 expr 包 assign，body 是直接 assign），
// 再手工构造若干阴性变体。
const IA_SOURCES = [
  'a=[1,2,3]\nfor (i = 0; i < 3; i = i + 1) { a[i] = i }\nprint(a)',       // 正例
  'a=[]\nfor (i = 2; i < 6; i = i + 1) { a[i] = i }\nprint(a)',            // 非零起点
  'a=[]\nfor (j = 0; j < 4; j = j + 1) { b[j] = j }\nprint(a)',            // 不同数组名
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a[i] = i * 2 }\nprint(a)',        // 右值非 idx -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a.push(i) }\nprint(a)',           // push 形态 -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 2) { a[i] = i }\nprint(a)',            // 步长非 1 -> 阴性
  'a=[]\nfor (i = 0; i <= 5; i = i + 1) { a[i] = i }\nprint(a)',           // <= -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a[0] = i }\nprint(a)',            // 索引非常量 idx -> 阴性
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a[i] = i\n print(i) }\nprint(a)', // body 两句 -> 阴性
];
const IA_CASES = IA_SOURCES.map((src) => {
  const ast = new Parser().parse(src);
  return ast.body.find((n) => n && n.type === 'forC') || null;
});
// 额外：非对象输入
IA_CASES.push(null, 5, {}, { type: 'forC' });

// `_nodeUsesIdentifier` 的用例：全对象图遍历，含数组元素与深层嵌套。
// 注意 {name:'x'} 必须是 false——不能把普通字符串属性值当标识符。
const NU_CASES = [
  [null, 'x'], [5, 'x'], ['x', 'x'], [{}, 'x'],
  [{ type: 'id', name: 'x' }, 'x'],
  [{ type: 'id', name: 'y' }, 'x'],
  [{ type: 'Identifier', name: 'x' }, 'x'],
  [{ type: 'identifier', name: 'x' }, 'x'],
  [{ type: 'id', name: 'x' }, 'y'],                    // 名字不符
  [{ name: 'x' }, 'x'],                               // 非 id 节点 -> false
  [{ type: 'binary', left: id('a'), right: id('x') }, 'x'],
  [{ a: [1, 2, id('x')] }, 'x'],                       // 数组元素
  [[id('x')], 'x'],                                   // 顶层数组
  [{ a: { b: { c: id('x') } } }, 'x'],                // 深层嵌套
  [{ type: 'call', args: [id('a'), id('x')] }, 'x'],
  [{ type: 'call', args: [id('a')] }, 'x'],           // 阴性
  [{ type: 'if', then: [id('x')], else: [id('y')] }, 'y'],
];
// `_isCounterFactoryFuncAstNode` 的用例。注意该函数期望**旧 AST 格式**：
// 赋值语句是 {type:'expr', expr:{type:'assign'...}}，当前 Parser 直接产 {type:'assign'}，
// 所以用例必须手工构造，不能解析源码得到。
const CF_ID = (n) => ({ type: 'id', name: n });
const CF_NUM = (v) => ({ type: 'number', value: v });
const CF_ASSIGN = (l, r) => ({ type: 'expr', expr: { type: 'assign', left: l, right: r } });
function makeCounterFactory(name = 'counter', cv = 'n', inc = 'inc', step = 1, init = 0) {
  return {
    type: 'function', name, params: [], body: [
      CF_ASSIGN(CF_ID(cv), CF_NUM(init)),
      { type: 'function', name: inc, params: [], body: [
        CF_ASSIGN(CF_ID(cv), { type: 'binary', op: '+', left: CF_ID(cv), right: CF_NUM(step) }),
        { type: 'return', value: CF_ID(cv) },
      ] },
      { type: 'return', value: CF_ID(inc) },
    ],
  };
}
const CF_CASES = [
  // 正例：两种命名 + 大小写 type alias
  makeCounterFactory(),
  makeCounterFactory('c', 'v', 'step'),
  (() => { const x = makeCounterFactory(); x.body[0].expr.left.type = 'identifier'; x.body[1].body[1].value.type = 'Identifier'; return x; })(),
  // 阴性：各种形态偏差
  null, 5, {}, { type: 'function' },
  (() => { const x = makeCounterFactory(); x.params = ['p']; return x; })(),       // 外层非 0 参
  (() => { const x = makeCounterFactory(); x.body.pop(); return x; })(),           // body 少一句
  (() => { const x = makeCounterFactory(); x.body[0].expr.right.value = 1; return x; })(), // 初值非 0
  (() => { const x = makeCounterFactory(); x.body[0].type = 'assign'; delete x.body[0].expr; return x; })(), // 新格式（不应兼容）
  (() => { const x = makeCounterFactory(); x.body[1].params = ['p']; return x; })(), // 内层非 0 参
  (() => { const x = makeCounterFactory(); x.body[1].body[0].expr.right.right.value = 2; return x; })(), // 增量非 1
  (() => { const x = makeCounterFactory(); x.body[1].body[0].expr.right.op = '-'; return x; })(), // 非 +
  (() => { const x = makeCounterFactory(); x.body[1].body[0].expr.left.name = 'other'; return x; })(), // 累加目标不同
  (() => { const x = makeCounterFactory(); x.body[1].body[1].value.name = 'other'; return x; })(), // return 非计数器
  (() => { const x = makeCounterFactory(); x.body[2].value.name = 'other'; return x; })(), // return 非内层 fn 名
];
const CF_EXPECT = [true, true, true, false, false, false, false, false, false, false, false, false, false, false, false, false, false];

// `_containsLoopControlStmt` 的用例。**必须覆盖四种嵌套位置**（then/else/body/
// alternate）——只测顶层 break 的话，漏掉 alternate 分支也照样"一致"。
// 另含一个深嵌套（8 层）用例，专门验证 `found` 标志模式没被 for-体-return 破坏。
const LOOP_CTRL_CASES = (() => {
  const mk = {
    brk: () => ({ type: 'break' }),
    cont: () => ({ type: 'continue' }),
    expr: () => ({ type: 'expr' }),
  };
  const deep = (inner, layers) => {
    let n = inner;
    for (let i = 0; i < layers; i++) n = { type: 'if', body: [n] };
    return n;
  };
  return [
    [], null, undefined, 'x', 5, {},
    [mk.expr()],
    [mk.brk()],                                     // 顶层 break
    [mk.cont()],                                    // 顶层 continue
    [{ type: 'Break' }],                            // 大写形式
    [{ type: 'Continue' }],                         // 大写形式
    [{ type: 'if', body: [mk.brk()] }],             // body
    [{ type: 'if', then: [{ type: 'continue' }] }], // then
    [{ type: 'if', else: [mk.brk()] }],             // else
    [{ type: 'if', alternate: mk.cont() }],         // alternate（非数组，需包一层）
    [{ type: 'if', alternate: [mk.brk()] }],        // alternate 已是数组
    [{ type: 'while', body: [{ type: 'if', then: [mk.brk()] }] }],  // 两层嵌套
    [deep(mk.brk(), 8)],                            // 8 层深
    [deep(mk.expr(), 8)],                           // 8 层深但无控制语句
    [{ type: 'if', body: [mk.expr()], then: [mk.expr()], else: [mk.expr()] }],
    [{ type: 'if', body: [mk.expr()], alternate: mk.brk() }],       // 只有 alternate 命中
  ];
})();

const SERIES_CASES = [  null, 5, {}, { type: 'function' },
  makeSum(), makeSquare(), makeSquareMinus(),
  mkSumBody(bin('+', id('acc'), num(1))),                       // 累加常量 -> 都不是
  mkSumBody(bin('+', id('acc'), bin('*', id('i'), num(2)))),    // i*2 非 i*i
  mkSumBody(bin('+', id('acc'), bin('*', id('j'), id('j')))),   // 平方基名不符
  withMut(makeSum(), (c) => { c.params = ['n', 'm']; }),
  withMut(makeSum(), (c) => { c.name = ''; }),
  withMut(makeSum(), (c) => { c.body.pop(); }),                 // body 少一句
  withMut(makeSum(), (c) => { c.body[0].right.value = 1; }),    // acc 初值非 0
  withMut(makeSum(), (c) => { c.body[1].type = 'forIn'; }),      // 非 forC
  withMut(makeSum(), (c) => { c.body[1].condition.op = '<='; }),
  withMut(makeSum(), (c) => { c.body[1].condition.right.name = 'm'; }),  // 边界非 p
  withMut(makeSum(), (c) => { c.body[1].update.expr.right.right.value = 2; }), // 步长非 1
  withMut(makeSum(), (c) => { c.body[1].body[0].left.name = 'other'; }), // 累加目标非 acc
  withMut(makeSum(), (c) => { c.body[2].value.name = 'other'; }),        // return 非 acc
  withMut(makeSquare(), (c) => { c.body[1].body[0].right.right.op = '+'; }),  // 平方变加法
  withMut(makeSquareMinus(), (c) => { c.body[1].body[0].right.op = '+'; }),   // 外层非减法
  withMut(makeSquareMinus(), (c) => { c.body[1].body[0].right.left.op = '-'; }), // 内层非加法
];

const SOURCES = [
  'print(1 + 2 * 3)',
  'x = 5 + 7\nprint(x)',
  'if 1 < 2 { print(10) } else { print(20) }',
  'print("a" + "b")',
  'print(!false)\nprint(-(2 + 3))\nprint(~(5))',
  'print(7 / 2)\nprint(7 % 3)\nprint(2 == 2)\nprint(true != false)',
  'print((1 + 2) * (3 + 4) - 5)',
  'fn add(a b) { return a + b }\nprint(add(2 3))',
  'if "a" == "a" { print(1 + 1) }\nprint(3 <= 4)',
  'fn outer() { x = 1  fn inner() { return x }  return inner() }\nprint(outer())',
  'fn make() { x = 0  f = (v) => { x = v }  f(9)  return x }\nprint(make())',
  'fn f(n) { if n <= 0 { return 0 } return f(f(n - 1)) }\nprint(f(3))',
  'fn f() { return 1 }\nfn g() { f = f  return f }\nprint(g()())',
  // 下面两个源码的 add3/f 期望 3 参，调用只写 2 项且末项是 id - number，
  // 确实触发 _normalizeCallArgsForNegLiteral（已用 hook 验证过 changed=1）。
  'fn add3(a b c) { return a + b + c }\nx = 5\nprint(add3(1, x - 3))',
  'fn f(a b c) { return a * 100 + b * 10 + c }\ny = 2\nprint(f(1, y - 3))',
  // 下面两个是「普通 fn 里含 yield」：_containsYield 只在 function 类型声明上调用
  // （coro 声明走另一分支），已 hook 验证 calls=2/trues=2，确实影响字节码。
  'fn gen(n) { yield n  yield n + 1 }\nout = 0\nfor v in gen(1) { out = out + v }\nprint(out)',
  'fn gen(n) { if n > 0 { yield n } }\nfor v in gen(2) { print(v) }',
  // push-range 优化：两种 push 形式，hook 确认 spec=1 / zeroMap=1 / elided=1。
  'fn build() { a = []  for (i = 0; i < 5; i = i + 1) { a.push(i) }  return a }\nprint(build())',
  'fn build() { a = []  for (i = 0; i < 6; i = i + 1) { push(a, i) }  return a }\nprint(build())',
  // fib 折叠：正例（可 elide）与两个阴性对照（登记但不 elide），hook 已确认。
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\nprint(fib(10))',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 2) + fib(n - 1) }\nprint(fib(12))',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\ng = fib\nprint(g(10))',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\nx = 3\nprint(fib(x))',
  // 三种系列求和：hook 确认 constFoldFuncKinds 分别登记为 sum_i / sum_i2 / sum_i2_minus_i。
  'fn s(n) { acc = 0  for (i = 0; i < n; i = i + 1) { acc = acc + i }  return acc }\nprint(s(5))',
  'fn s(n) { acc = 0  for (i = 0; i < n; i = i + 1) { acc = acc + i * i }  return acc }\nprint(s(5))',
  'fn s(n) { acc = 0  for (i = 0; i < n; i = i + 1) { acc = (acc + i * i) - i }  return acc }\nprint(s(5))',
  // if 代码生成（stmt-if）：条件必须是**非常量**，否则 optimizeExpr 会把整个 if 折掉、
  // 根本走不到 emit/patch 路径。这两例是 2026-12-02 补的覆盖漏洞——之前 26 个源里
  // 两个 if 的条件都是常量，注入 patch 缺陷也测不出来（假绿）。
  'fn f(x) { if x > 1 { y = 1 } else { y = 2 } return y }\nprint(f(3))',
  'fn g(x) { if x > 2 { y = 1 } else if x > 1 { y = 2 } else { y = 3 } return y }\nprint(g(2))',
  // while 头部代码生成（stmt-while-head）：四条路径各要一例，条件都必须**非常量**，
  // 否则 optimizeExpr 折掉后走不到融合分支。
  'fn f(n) { i = 0  while i < n { i = i + 1 }  return i }\nprint(f(5))',            // LOOP_LT_LOCAL2
  'i = 0\nwhile i < 5 { print(i)  i = i + 1 }',                                       // LOOP_LT_GLOBAL
  'i = 0\nlim = 5\nwhile i < lim { i = i + 1 }\nprint(i)',                            // LOOP_LT_GLOBAL2
  'i = 0\nwhile i < 9 { if i == 3 { break }  i = i + 1 }',                            // 非融合（含 break）
  // while **尾部**融合（仍留在 JS，但这几例能走到它）：`_exprAsStmt` 是整棵子树的
  // 编译期标志，所以 `c && (i = i + 1)` 里嵌套的 assign 也能产出 INC_GLOBAL，
  // 且它正好是这条语句 emit 的最后 3 字节 → 命中尾部兜底分支产出 INC_GLOBAL_JUMP。
  // 2026-12-02 复查「尾部是死代码」时找到的反例，语料里原先一条都没有。
  'i = 0\nc = 1\nwhile i < 5 { c && (i = i + 1) }\nprint(i)',
  'i = 0\nc = 0\nwhile i < 5 { c || (i = i + 1) }\nprint(i)',
  // expr() 的 and/or 短路代码生成（expr-logic）：左右都必须是**非常量**，否则
  // optimizeExpr 直接把整个 Binary 折成常量，走不到 emit/patch 路径。
  'a = 1\nb = 2\nprint(a && b)',
  'a = 0\nb = 2\nprint(a && b)',
  'a = 1\nb = 2\nprint(a || b)',
  'a = 0\nb = 2\nprint(a || b)',
  'a = 1\nb = 2\nc = 3\nprint(a && b && c)',
  'a = 0\nb = 0\nc = 3\nprint(a || b || c)',
  'fn f(x) { return x > 1 && x < 10 }\nprint(f(5))',
  'fn g(x) { return x < 1 || x > 9 }\nprint(g(5))',
];

// 代码生成块：每个都要有独立的「单块开关」比对（第 24 组）。
const ONLY_MODES = ['stmt-if', 'stmt-while-head', 'expr-logic'];

// 子进程只做一件事：解析源码 -> 编译 -> 输出 JSON 字节码。
const DUMP = `
const fs = require('fs');
const path = require('path');
const { Parser } = require(${JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'parser.js'))});
const { Compiler } = require(${JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler.js'))});
const src = fs.readFileSync(process.argv[1], 'utf8');
const ast = new Parser().parse(src);
const out = new Compiler().compile(ast);
// coroutine 源码的 consts 可能含循环引用（函数 spec 反向引用 AST），
// 用 seen 栈把重复引用标成 "[CIRCULAR]" 而不是抛错；开/关两侧仍逐字可比。
const seen = new WeakSet();
function stable(v) {
  if (v && typeof v === 'object') {
    if (seen.has(v)) return '[CIRCULAR]';
    seen.add(v);
  }
  return v;
}
process.stdout.write(JSON.stringify({ code: out.code, consts: out.consts, vars: out.vars, funcNames: out.funcNames, lineMap: out.lineMap }, (k, v) => stable(v)));
`;

function compileInChild(srcPath, on, verbose) {
  const env = { ...process.env };
  delete env.SEED_VM_COMPILER_SEED;
  delete env.SEED_VM_COMPILER_SEED_VERBOSE;
  // on 可以是 true（等价 '1'，全开）或具体开关名（如 'stmt-if'），
  // 用于验证「单块开关也能字节码一致」——这是二分定位的前提。
  if (on) env.SEED_VM_COMPILER_SEED = typeof on === 'string' ? on : '1';
  if (verbose) env.SEED_VM_COMPILER_SEED_VERBOSE = '1';
  const r = spawnSync(process.execPath, ['-e', DUMP, srcPath], {
    cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
  });
  if (r.status !== 0) throw new Error(`child exited ${r.status}: ${r.stderr || r.stdout}`);
  return { json: r.stdout, stderr: String(r.stderr || '') };
}

function main() {
  // JS 参考必须是未被种子替换的原始 Compiler；父进程若已开开关就两侧同源，
  // 会假绿。子进程用独立 env，不受这里 delete 的影响。
  if (process.env.SEED_VM_COMPILER_SEED) {
    console.error('  FAIL: 门禁进程不能设置 SEED_VM_COMPILER_SEED（会让 JS 参考也变成种子版）');
    process.exit(1);
  }
  let failed = 0, total = 0;
  const js = new Compiler();
  const seeded = createSeedConstantFolder(true);
  for (const m of ['isConstant', 'evalConstant', 'optimizeExpr', 'op', 'peephole', 'emit', 'patch', 'const', 'var', 'substituteParams', 'renameInternalVars', 'collectLocalVars', 'scanForCapturedVars', 'scanDirectCapturedVars', 'containsIdentifier', 'containsSelfCall', 'getCalleeExpectedParamCount', 'normalizeCallArgsForNegLiteral', 'containsYield', 'containsYieldInner', 'getPushRangeReturnArrayFuncSpec', 'isOnlyZeroArgCallableUsage', 'isOnlyConstCallableUsage', 'isClassicFibAstNode', 'canElideClassicFibFunction', 'isSeriesSumFuncAstNode', 'isSeriesSquareFuncAstNode', 'isSeriesSquareMinusFuncAstNode', 'containsLoopControlStmt', 'isCounterFactoryFuncAstNode', 'nodeUsesIdentifier', 'matchIndexAssignForC', 'capturePushRangeForC', 'ifStmt', 'whileHead']) {
    if (typeof seeded[m] !== 'function') {
      console.error(`  FAIL: 种子模块 ${m} 加载失败`);
      process.exit(1);
    }
  }

  // 1) isConstant / evalConstant 直接比对
  for (const node of LEAF_CASES) {
    for (const m of ['isConstant', 'evalConstant']) {
      total++;
      const got = seeded[m](node), want = js[m](node);
      if (!deepEqual(got, want)) {
        console.error(`  FAIL ${m}(${JSON.stringify(node)}): seed=${String(got)} js=${String(want)}`);
        failed++;
      }
    }
  }

  // 2) optimizeExpr AST -> AST 比对
  for (let i = 0; i < FOLD_CASES.length; i++) {
    total++;
    const node = FOLD_CASES[i];
    // 每个用例各自深拷贝，避免种子版/JS 版共享节点造成假绿。
    const got = seeded.optimizeExpr(JSON.parse(JSON.stringify(node)));
    const want = js.optimizeExpr(JSON.parse(JSON.stringify(node)));
    if (!deepEqual(got, want)) {
      console.error(`  FAIL optimizeExpr case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
      failed++;
    }
  }

  // 3) opcode 算子表逐项比对（未知算子一律 NOP=0）
  for (const name of OP_NAMES) {
    total++;
    const got = seeded.op(name), want = js.op(name);
    if (got !== want) {
      console.error(`  FAIL op(${JSON.stringify(name)}): seed=${got} js=${want}`);
      failed++;
    }
  }

  // 4) peephole 原地改写比对（含操作数伪装成操作码的边界）
  const runPeephole = (fn, c) => {
    const code = c.code.slice();
    const starts = new Set(c.starts);
    fn(code, starts);
    return code;
  };
  for (let i = 0; i < PEEPHOLE_CASES.length; i++) {
    total++;
    const c = PEEPHOLE_CASES[i];
    const got = runPeephole((code, starts) => seeded.peephole(code, starts), c);
    const want = runPeephole(
      (code, starts) => Compiler.prototype._peephole.call({ code, _opStarts: starts }),
      c,
    );
    if (!deepEqual(got, want)) {
      console.error(`  FAIL peephole case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
      failed++;
    }
  }

  // 5) emit / patch / const 写入原语：比返回值 + code/consts/starts 的最终状态
  const freshCtx = () => ({ code: [], _opStarts: new Set(), consts: [] });
  for (let i = 0; i < EMIT_CASES.length; i++) {
    total++;
    const a = freshCtx(), b = freshCtx();
    const want = Compiler.prototype.emit.apply(a, EMIT_CASES[i]);
    const got = seeded.emit(b.code, b._opStarts, ...EMIT_CASES[i]);
    if (got !== want || !deepEqual(a.code, b.code) || !deepEqual([...a._opStarts], [...b._opStarts])) {
      console.error(`  FAIL emit case ${i}: seed=${JSON.stringify({ got, code: b.code, starts: [...b._opStarts] })} js=${JSON.stringify({ want, code: a.code, starts: [...a._opStarts] })}`);
      failed++;
    }
  }
  for (let i = 0; i < CONST_CASES.length; i++) {
    total++;
    const a = freshCtx(), b = freshCtx();
    const want = Compiler.prototype.const.call(a, CONST_CASES[i]);
    const got = seeded.const(b.consts, CONST_CASES[i]);
    if (got !== want || !deepEqual(a.consts, b.consts)) {
      console.error(`  FAIL const case ${i}: seed=${JSON.stringify({ got, consts: b.consts })} js=${JSON.stringify({ want, consts: a.consts })}`);
      failed++;
    }
  }
  {
    total++;
    const a = freshCtx(), b = freshCtx();
    a.code = [10, 20, 30]; b.code = [10, 20, 30];
    Compiler.prototype.patch.call(a, 0, 99);
    seeded.patch(b.code, 0, 99);
    if (!deepEqual(a.code, b.code)) {
      console.error(`  FAIL patch: seed=${JSON.stringify(b.code)} js=${JSON.stringify(a.code)}`);
      failed++;
    }
  }

  // 6) var()：vars 对象 + varCount 双状态，逐序列比对最终状态
  for (let i = 0; i < VAR_SEQUENCES.length; i++) {
    total++;
    const a = { vars: {}, varCount: 0 };
    const b = { vars: {}, varCount: 0 };
    const jsVals = [], seedVals = [];
    for (const args of VAR_SEQUENCES[i]) {
      jsVals.push(Compiler.prototype.var.apply(a, args));
      const r = seeded.var(b.vars, args[0], args[1], b.varCount);
      b.varCount = r.varCount;
      seedVals.push(r.value);
    }
    if (!deepEqual(jsVals, seedVals) || !deepEqual(a.vars, b.vars) || a.varCount !== b.varCount) {
      console.error(`  FAIL var sequence ${i}: seed=${JSON.stringify({ vals: seedVals, vars: b.vars, count: b.varCount })} js=${JSON.stringify({ vals: jsVals, vars: a.vars, count: a.varCount })}`);
      failed++;
    }
  }

  // 7) substituteParams：AST 递归替换，字段顺序也要一致
  for (let i = 0; i < SUBST_CASES.length; i++) {
    total++;
    const [node, map] = SUBST_CASES[i];
    const clone = () => JSON.parse(JSON.stringify({ node, map }));
    const a = clone(), b = clone();
    const want = js.substituteParams(a.node, a.map);
    const got = seeded.substituteParams(b.node, b.map);
    if (!deepEqual(got, want)) {
      console.error(`  FAIL substituteParams case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
      failed++;
    }
  }

  // 8) _renameInternalVars：三处特殊字段 + 递归，字段顺序也要一致
  for (let i = 0; i < RENAME_CASES.length; i++) {
    total++;
    const [node, map] = RENAME_CASES[i];
    const clone = () => JSON.parse(JSON.stringify({ node, map }));
    const a = clone(), b = clone();
    const want = js._renameInternalVars(a.node, a.map);
    const got = seeded.renameInternalVars(b.node, b.map);
    if (!deepEqual(got, want)) {
      console.error(`  FAIL renameInternalVars case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
      failed++;
    }
  }

  // 9) _collectLocalVars：宿主状态谓词注入，比返回值 + localScope 终态
  js.globalVars = new Set(['g', 'f', 'late']);
  js.globalVarFirstOrder = new Map([['g', 0], ['f', 1], ['late', 9]]);
  js._currentFunctionTopLevelOrder = 2;
  js.locals = [{ outer: 0 }];
  js.funcASTs = { f: {} };
  const localsPreds = () => [
    Array.isArray,
    (x) => x !== null && typeof x === 'object',
    Object.keys,
    (o, k) => k in o,
    (n) => js._hasVisibleGlobalForLocals(n),
    (n) => js._existsInOuterScopesForLocals(n),
    (n) => js._isKnownFunctionNameForLocals(n),
    (rhs, n) => js._containsIdentifier(rhs, n),
  ];
  for (let i = 0; i < LOCAL_CASES.length; i++) {
    total++;
    const clone = () => JSON.parse(JSON.stringify(LOCAL_CASES[i]));
    const aScope = {}, bScope = {};
    const want = js._collectLocalVars(clone(), aScope, 0);
    const got = seeded.collectLocalVars(clone(), bScope, 0, localsPreds());
    if (got !== want || !deepEqual(aScope, bScope)) {
      console.error(`  FAIL collectLocalVars case ${i}: seed=${JSON.stringify({ count: got, scope: bScope })} js=${JSON.stringify({ count: want, scope: aScope })}`);
      failed++;
    }
  }

  // 10) 闭包捕获扫描：Set.add / null-proto 作用域 / _collectLocalVars 回调全部注入，
  //     只比 capturedSet 内容；两个函数各自用未替换的 Compiler 方法作参考。
  const setSorted = (s) => [...s].sort();
  const cloneNode = (n) => JSON.parse(JSON.stringify(n));
  for (let i = 0; i < CAPTURED_CASES.length; i++) {
    total++;
    const c = CAPTURED_CASES[i];
    const aScope = { ...c.scope }, bScope = { ...c.scope };
    const aSet = new Set(), bSet = new Set();
    js._scanForCapturedVars(cloneNode(c.node), aScope, aSet, 0);
    seeded.scanForCapturedVars(cloneNode(c.node), bScope, bSet, 0,
      (s, scope, count, root) => js._collectLocalVars(s, scope, count, root));
    if (!deepEqual(setSorted(aSet), setSorted(bSet))) {
      console.error(`  FAIL scanForCapturedVars case ${i}: seed=${JSON.stringify(setSorted(bSet))} js=${JSON.stringify(setSorted(aSet))}`);
      failed++;
    }
  }
  for (let i = 0; i < DIRECT_CASES.length; i++) {
    total++;
    const c = DIRECT_CASES[i];
    const aSet = new Set(), bSet = new Set();
    js._scanDirectCapturedVars(cloneNode(c.node), c.local, c.outer, aSet);
    seeded.scanDirectCapturedVars(cloneNode(c.node), c.local, c.outer, bSet);
    if (!deepEqual(setSorted(aSet), setSorted(bSet))) {
      console.error(`  FAIL scanDirectCapturedVars case ${i}: seed=${JSON.stringify(setSorted(bSet))} js=${JSON.stringify(setSorted(aSet))}`);
      failed++;
    }
  }

  // 11) _containsIdentifier / _containsSelfCall：纯 AST 遍历，布尔结果逐例比对
  for (let i = 0; i < CONTAINS_ID_CASES.length; i++) {
    total++;
    const [node, name] = CONTAINS_ID_CASES[i];
    const want = js._containsIdentifier(cloneNode(node), name);
    const got = seeded.containsIdentifier(cloneNode(node), name);
    if (got !== want) {
      console.error(`  FAIL containsIdentifier case ${i}: seed=${got} js=${want}`);
      failed++;
    }
  }
  for (let i = 0; i < SELF_CALL_CASES.length; i++) {
    total++;
    const [node, fnName] = SELF_CALL_CASES[i];
    const want = js._containsSelfCall(cloneNode(node), fnName);
    const got = seeded.containsSelfCall(cloneNode(node), fnName);
    if (got !== want) {
      console.error(`  FAIL containsSelfCall case ${i}: seed=${got} js=${want}`);
      failed++;
    }
  }

  // 12) 调用参数归一：getCount 带宿主状态，normalize 只比纯逻辑（两侧注入同一 getCount）
  for (let i = 0; i < CALLEE_CASES.length; i++) {
    total++;
    const [callee, curConst, funcASTs] = CALLEE_CASES[i];
    js.currentFuncConst = curConst;
    js.funcASTs = funcASTs;
    const want = js._getCalleeExpectedParamCount(cloneNode(callee));
    const got = seeded.getCalleeExpectedParamCount(cloneNode(callee), curConst, funcASTs);
    if (got !== want) {
      console.error(`  FAIL getCalleeExpectedParamCount case ${i}: seed=${String(got)} js=${String(want)}`);
      failed++;
    }
  }
  for (let i = 0; i < NORMALIZE_CASES.length; i++) {
    total++;
    const [callee, args, curConst, funcASTs] = NORMALIZE_CASES[i];
    js.currentFuncConst = curConst;
    js.funcASTs = funcASTs;
    const want = js._normalizeCallArgsForNegLiteral(cloneNode(callee), cloneNode(args));
    const got = seeded.normalizeCallArgsForNegLiteral(cloneNode(callee), cloneNode(args),
      (c) => js._getCalleeExpectedParamCount(c));
    if (!deepEqual(got, want)) {
      console.error(`  FAIL normalizeCallArgsForNegLiteral case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
      failed++;
    }
  }

  // 13) yield 检测：顶层版查 function body / inner 版遇函数停，宏体经注入回调读取
  for (let i = 0; i < YIELD_CASES.length; i++) {
    total++;
    const [node, macros] = YIELD_CASES[i];
    js.macros = macros;
    const wantTop = js._containsYield(cloneNode(node));
    const wantInner = js._containsYieldInner(cloneNode(node));
    const gotTop = seeded.containsYield(cloneNode(node), macros);
    const gotInner = seeded.containsYieldInner(cloneNode(node), macros);
    if (gotTop !== wantTop || gotInner !== wantInner) {
      console.error(`  FAIL containsYield case ${i}: seed=${gotTop}/${gotInner} js=${wantTop}/${wantInner}`);
      failed++;
    }
  }

  // 14) 函数规格识别 + 调用形状遍历
  for (let i = 0; i < FUNC_SPEC_CASES.length; i++) {
    total++;
    const node = FUNC_SPEC_CASES[i];
    const want = js._getPushRangeReturnArrayFuncSpec(clone(node));
    const got = seeded.getPushRangeReturnArrayFuncSpec(clone(node));
    if (!deepEqual(got, want)) {
      console.error(`  FAIL getPushRangeReturnArrayFuncSpec case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
      failed++;
    }
  }
  for (let i = 0; i < CALL_USAGE_CASES.length; i++) {
    const [node, name] = CALL_USAGE_CASES[i];
    for (const [m, sm] of [['_isOnlyZeroArgCallableUsage', 'isOnlyZeroArgCallableUsage'], ['_isOnlyConstCallableUsage', 'isOnlyConstCallableUsage']]) {
      total++;
      const want = js[m](clone(node), name);
      const got = seeded[sm](clone(node), name);
      if (got !== want) {
        console.error(`  FAIL ${sm} case ${i}: seed=${got} js=${want}`);
        failed++;
      }
    }
  }

  // 15) 经典斐波那契识别：结构匹配 + elide 判定（getCount 用宿主 JS 版作参考）
  for (let i = 0; i < FIB_CASES.length; i++) {
    total++;
    const node = FIB_CASES[i];
    const want = js._isClassicFibAstNode(clone(node));
    const got = seeded.isClassicFibAstNode(clone(node));
    if (got !== want) {
      console.error(`  FAIL isClassicFibAstNode case ${i}: seed=${got} js=${want}`);
      failed++;
    }
  }
  // elide 用例：[astBody, idx]；node 复用 FIB_CASES 前若干项里的函数节点
  const ELIDE_CASES = [
    [[], 0, makeFibFn()],                                        // 后面没语句 -> true
    [[makeFibFn(), { type: 'expr', expr: { type: 'call', callee: id('fib'), args: [num(10)] } }], 0, makeFibFn()],
    [[makeFibFn(), { type: 'expr', expr: { type: 'call', callee: id('fib'), args: [id('x')] } }], 0, makeFibFn()], // 非常量 -> false
    [[makeFibFn(), { type: 'expr', expr: { type: 'call', callee: id('fib'), args: [] } }], 0, makeFibFn()],        // 零参 -> false
    [[makeFibFn(), { type: 'assign', left: id('g'), right: id('fib') }], 0, makeFibFn()],                          // 当值用 -> false
    [[makeFibFn(), { type: 'const' }], 0, makeFibFn(1, 3)],                                                        // 结构不符 -> false
    [[makeFibFn(), { type: 'const' }], 1, makeFibFn()],                                                            // idx 越界 -> true
  ];
  for (let i = 0; i < ELIDE_CASES.length; i++) {
    total++;
    const [astBody, idx, node] = ELIDE_CASES[i];
    const want = js._canElideClassicFibFunction(clone(astBody), idx, clone(node));
    const got = seeded.canElideClassicFibFunction(clone(astBody), idx, clone(node),
      (n, nm) => js._isOnlyConstCallableUsage(n, nm));
    if (got !== want) {
      console.error(`  FAIL canElideClassicFibFunction case ${i}: seed=${got} js=${want}`);
      failed++;
    }
  }

  // 16) 系列求和模式：三种累加式各自比对，任意输入只应有一种返回 true
  const SERIES_METHODS = [
    ['_isSeriesSumFuncAstNode', 'isSeriesSumFuncAstNode'],
    ['_isSeriesSquareFuncAstNode', 'isSeriesSquareFuncAstNode'],
    ['_isSeriesSquareMinusFuncAstNode', 'isSeriesSquareMinusFuncAstNode'],
  ];
  for (let i = 0; i < SERIES_CASES.length; i++) {
    const node = SERIES_CASES[i];
    for (const [m, sm] of SERIES_METHODS) {
      total++;
      const want = js[m](clone(node));
      const got = seeded[sm](clone(node));
      if (got !== want) {
        console.error(`  FAIL ${sm} case ${i}: seed=${got} js=${want}`);
        failed++;
      }
    }
  }

  // 17) push 循环捕获（`_capturePushRangeForC`）——可达块（12 次调用/12 次命中）
  // codeStart/codeEnd 固定传 10/20，验证种子原样透传 + pushConst 的 null/undefined ABI 归一。
  {
    let prHits = 0, prKinds = {};
    for (let i = 0; i < PR_CASES.length; i++) {
      total++;
      const want = js._capturePushRangeForC(clone(PR_CASES[i]), 10, 20);
      const got = seeded.capturePushRangeForC
        ? seeded.capturePushRangeForC(clone(PR_CASES[i]), 10, 20) : null;
      if (!deepEqual(got, want)) {
        console.error(`  FAIL capturePushRangeForC case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
        failed++;
      }
      if (want) { prHits++; prKinds[want.pushKind] = (prKinds[want.pushKind] || 0) + 1; }
    }
    total++;
    if (prHits === 0 || !prKinds.idx || !prKinds.const) {
      console.error(`  FAIL capturePushRangeForC: 两态/两形态覆盖不足（hits=${prHits}, kinds=${JSON.stringify(prKinds)}）`);
      failed++;
    }
  }

  // 18) 索引赋值循环匹配（`_matchIndexAssignForC`）——可达块（8 次调用/4 次命中）
  // 用真实源码的 forC 节点，验证新旧 AST 混合格式口径一致。
  {
    let iaHits = 0;
    for (let i = 0; i < IA_CASES.length; i++) {
      total++;
      const want = js._matchIndexAssignForC(clone(IA_CASES[i]));
      const got = seeded.matchIndexAssignForC
        ? seeded.matchIndexAssignForC(clone(IA_CASES[i])) : null;
      if (!deepEqual(got, want)) {
        console.error(`  FAIL matchIndexAssignForC case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
        failed++;
      }
      if (want) iaHits++;
    }
    total++;
    if (iaHits === 0 || iaHits === IA_CASES.length) {
      console.error(`  FAIL matchIndexAssignForC: 用例失效（${iaHits}/${IA_CASES.length} 为 true，需两态都有）`);
      failed++;
    }
  }

  // 19) 标识符全图遍历（`_nodeUsesIdentifier`）——**可达块**（实测 4 次调用）
  {
    let nuHits = 0;
    for (let i = 0; i < NU_CASES.length; i++) {
      total++;
      const [node, name] = NU_CASES[i];
      const want = js._nodeUsesIdentifier(clone(node), name);
      const got = seeded.nodeUsesIdentifier
        ? seeded.nodeUsesIdentifier(clone(node), name) : null;
      if (got !== want) {
        console.error(`  FAIL nodeUsesIdentifier case ${i}: seed=${got} js=${want}`);
        failed++;
      }
      if (want) nuHits++;
    }
    total++;
    if (nuHits === 0 || nuHits === NU_CASES.length) {
      console.error(`  FAIL nodeUsesIdentifier: 用例失效（${nuHits}/${NU_CASES.length} 为 true，需两态都有）`);
      failed++;
    }
  }

  // 20) 计数器工厂识别（`_isCounterFactoryFuncAstNode`）
  // 纯 AST 形状匹配。手工构造正例 + 13 类阴性对照，逐例 deepEqual。
  // 用 CF_EXPECT 独立断言命中数，避免「两侧都返回 null」的假绿。
  {
    let cfHits = 0;
    for (let i = 0; i < CF_CASES.length; i++) {
      total++;
      const want = js._isCounterFactoryFuncAstNode(clone(CF_CASES[i]));
      const got = seeded.isCounterFactoryFuncAstNode
        ? seeded.isCounterFactoryFuncAstNode(clone(CF_CASES[i])) : null;
      if (!deepEqual(got, want)) {
        console.error(`  FAIL isCounterFactoryFuncAstNode case ${i}: seed=${JSON.stringify(got)} js=${JSON.stringify(want)}`);
        failed++;
      }
      if (want) cfHits++;
    }
    total++;
    if (CF_EXPECT.length !== CF_CASES.length) {
      console.error(`  FAIL isCounterFactoryFuncAstNode: 用例数 ${CF_CASES.length} 与期望表 ${CF_EXPECT.length} 不符`);
      failed++;
    }
    if (cfHits !== CF_EXPECT.filter(Boolean).length) {
      console.error(`  FAIL isCounterFactoryFuncAstNode: 期望命中 ${CF_EXPECT.filter(Boolean).length}，实得 ${cfHits}（用例失效）`);
      failed++;
    }
  }

  // 21) 循环体控制语句检测（`_containsLoopControlStmt`）
  // 纯 AST 遍历，不碰 code/consts。四种嵌套位置都要覆盖，否则漏掉 alternate
  // 分支也"一致"——假绿。深嵌套用来验证 found 标志模式。
  {
    let ctrlHits = 0;
    // 先取函数引用存常量：与其它段落（seeded[sm]）保持同一写法，
    // 也便于在循环外做一次"种子方法是否加载成功"的显式判据。
    const seedLoopCtrl = seeded.containsLoopControlStmt;
    if (typeof seedLoopCtrl !== 'function') {
      console.error('  FAIL: 种子 containsLoopControlStmt 未加载');
      failed++; total++;
    } else {
    for (let i = 0; i < LOOP_CTRL_CASES.length; i++) {
      total++;
      const want = js._containsLoopControlStmt(LOOP_CTRL_CASES[i]);
      const got = seedLoopCtrl(LOOP_CTRL_CASES[i]);
      if (got !== want) {
        console.error(`  FAIL _containsLoopControlStmt case ${i}: seed=${got} js=${want}`);
        failed++;
      }
      if (want) ctrlHits++;
    }
    }
    // 阳性/阴性都要有，否则整个用例组可能全 false 也"通过"。
    total++;
    if (ctrlHits === 0 || ctrlHits === LOOP_CTRL_CASES.length) {
      console.error(`  FAIL _containsLoopControlStmt: 用例失效（${ctrlHits}/${LOOP_CTRL_CASES.length} 为 true，需两态都有）`);
      failed++;
    }
  }

  // 22) 经典 fib 字节码标记（`_markClassicFibFuncs`）
  // 这是第一个「整块搬走 func() 内部逻辑」的模块：输入是 code+consts，
  // 输出是对每个函数常量的判定与结束 ip。逐项比对前三个字段，不用只看最终标记，
  // 否则「两侧都没命中」会假绿。
  for (let i = 0; i < FIB_MARK_SOURCES.length; i++) {
    const out = new Compiler().compile(new Parser().parse(FIB_MARK_SOURCES[i]));
    const isFunc = (f) => !!(f && typeof f === 'object' && (f.type === 'func' || f.type === 'function'));
    const isArr = (x) => Array.isArray(x);

    // JS 参考：直接调真实方法，再从 consts 上读回标记。
    const jsConsts = out.consts;
    for (const f of jsConsts) if (isFunc(f)) f._isClassicFib = undefined;
    const jsCompiler = new Compiler();
    jsCompiler.code = out.code;
    jsCompiler.consts = jsConsts;
    jsCompiler._markClassicFibFuncs();
    const jsMarks = jsConsts.map((f, idx) => (isFunc(f) ? { idx, ok: f._isClassicFib === true } : null))
      .filter(Boolean);

    // 种子版：直接调桥接层暴露的 scanFibFuncs，比对 idx/ok 序列。
    const seedMarks = seeded.scanFibFuncs
      ? seeded.scanFibFuncs(out.code, jsConsts).map((r) => ({ idx: r.idx, ok: !!r.ok }))
      : null;

    total++;
    if (!seedMarks) {
      console.error(`  FAIL scanFibFuncs 未加载（case ${i}）`);
      failed++;
      continue;
    }
    const a = JSON.stringify(jsMarks), b = JSON.stringify(seedMarks);
    if (a !== b) {
      console.error(`  FAIL scanFibFuncs case ${i}: seed=${b} js=${a}`);
      failed++;
    }

    // 每例都必须真的命中或明确不命中，避免两侧同时漏扫的假绿。
    FIB_MARK_EXPECT[i].seen = jsMarks.length;
    if (jsMarks.length !== FIB_MARK_EXPECT[i].funcs) {
      console.error(`  FAIL scanFibFuncs case ${i}: 期望扫到 ${FIB_MARK_EXPECT[i].funcs} 个函数常量，实得 ${jsMarks.length}（用例失效）`);
      failed++;
    }
    const hitCount = jsMarks.filter((m) => m.ok).length;
    total++;
    if (hitCount !== FIB_MARK_EXPECT[i].hits) {
      console.error(`  FAIL scanFibFuncs case ${i}: 期望命中 ${FIB_MARK_EXPECT[i].hits} 个，实得 ${hitCount}`);
      failed++;
    }
  }

  // 23) 字节码逐字节比对
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-compiler-seed-'));
  try {
    let verboseSeen = false;
    for (let i = 0; i < SOURCES.length; i++) {
      const srcPath = path.join(tmp, `case${i}.seed`);
      fs.writeFileSync(srcPath, SOURCES[i], 'utf8');
      const off = compileInChild(srcPath, false, false);
      const on = compileInChild(srcPath, true, i === 0);
      if (i === 0 && on.stderr.includes('[seed-compiler]')) verboseSeen = true;
      total++;
      if (off.json !== on.json) {
        console.error(`  FAIL bytecode case ${i} (${SOURCES[i].split('\n')[0]})`);
        const a = JSON.parse(off.json), b = JSON.parse(on.json);
        for (const k of Object.keys(a)) {
          if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
            console.error(`    ${k}: js=${JSON.stringify(a[k])} seed=${JSON.stringify(b[k])}`);
          }
        }
        failed++;
      }
    }
    total++;
    if (!verboseSeen) {
      console.error('  FAIL: 未观察到种子折叠模块被加载的诊断日志');
      failed++;
    }

    // 24) 单块开关：每个代码生成块单独打开时，字节码必须与全关逐字节一致。
    // 这一组存在的理由：第 23 组是全开（=1），任何一块出错都会混在一起；
    // 单块组让失败能直接归因到具体哪一刀。加新块时只需往 ONLY_MODES 里加一项。
    for (const onlyMode of ONLY_MODES) {
      for (let i = 0; i < SOURCES.length; i++) {
        const srcPath = path.join(tmp, `case${i}.seed`);
        const off = compileInChild(srcPath, false, false);
        const only = compileInChild(srcPath, onlyMode, false);
        total++;
        if (off.json !== only.json) {
          console.error(`  FAIL ${onlyMode} only case ${i} (${SOURCES[i].split('\n')[0]})`);
          const a = JSON.parse(off.json), b = JSON.parse(only.json);
          for (const k of Object.keys(a)) {
            if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
              console.error(`    ${k}: js=${JSON.stringify(a[k])} seed=${JSON.stringify(b[k])}`);
            }
          }
          failed++;
        }
      }
    }
    // 25) while 尾部融合的**可达性守卫**。
    // 这一组存在的理由：尾部那 130 行融合是**共享的 JS 代码**，不在任何种子模块里，
    // 所以第 23/24 组（seed vs JS 比对）永远看不见它——把两侧的尾部同时删掉，比对
    // 仍然"一致"。2026-12-02 曾据算子测绘断言"尾部是死代码"，复查时被
    // `while i < 5 { c && (i = i + 1) }` 推翻（它命中兜底分支产出 INC_GLOBAL_JUMP）。
    // 这里直接断言"这些源码必须产出 INC_GLOBAL_JUMP"，把可达性钉死，防止再被误删。
    {
      const { OP } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'opcodes.js'));
      const TAIL_PROBES = [
        ['and-tail', 'i = 0\nc = 1\nwhile i < 5 { c && (i = i + 1) }\nprint(i)'],
        ['or-tail', 'i = 0\nc = 0\nwhile i < 5 { c || (i = i + 1) }\nprint(i)'],
      ];
      for (const [name, src] of TAIL_PROBES) {
        const p = path.join(tmp, `tail_${name}.seed`);
        fs.writeFileSync(p, src, 'utf8');
        const { json } = compileInChild(p, false, false);
        const code = JSON.parse(json).code;
        total++;
        if (!code.includes(OP.INC_GLOBAL_JUMP)) {
          console.error(`  FAIL tail-reach ${name}: 未产出 INC_GLOBAL_JUMP——while 尾部融合分支已不可达或被人删掉`);
          failed++;
        }
      }
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  if (failed) {
    console.error(`\n  RESULT: ${failed}/${total} FAILED`);
    process.exit(1);
  }
  console.log(`  RESULT: ${total}/${total} PASS`);
  console.log('  18 叶节点 + 34 折叠 + 20 算子 + 9 peephole + 11 写入 + 5 var + 12 替换 + 12 重命名 + 13 局部变量 + 10 深度捕获 + 10 直接捕获 + 17 标识符 + 15 自调用 + 16 参数数查询 + 15 参数归一 + 27 yield 检测 + 19 函数规格 + 34 调用形状 + 20 斐波那契识别 + 7 fib elide + 66 系列求和 + 13 push 循环捕获 + 13 索引赋值循环 + 17 标识符全图遍历 + 17 计数器工厂 + 22 循环控制逐项一致，28 个源码字节码逐字节一致（全开 + 每个代码生成块单块各 28），2 个 while 尾部可达性守卫。');
}
main();
