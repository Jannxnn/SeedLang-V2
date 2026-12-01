'use strict';
/**
 * VM 自举 Phase 4 任务 B：用 SeedLang 实现编译器的纯函数子模块。
 *
 * 种子源码：
 *   selfhost/vm/const_fold.seed  -> isConstant / evalConstant / optimizeExpr
 *   selfhost/vm/opcodes.seed     -> op（算子名 -> opcode 数值）
 *   selfhost/vm/peephole.seed    -> _peephole（字节码局部优化）
 *   selfhost/vm/emit.seed        -> emit / patch / const（字节码写入原语）
 *   selfhost/vm/var.seed         -> var（变量槽位分配，返回 {value,varCount}）
 *   selfhost/vm/ast_substitute.seed -> substituteParams（AST 递归替换）
 *   selfhost/vm/ast_rename.seed     -> _renameInternalVars（AST 内部变量重命名）
 *   selfhost/vm/ast_locals.seed     -> _collectLocalVars（局部变量收集，宿主谓词注入）
 *   selfhost/vm/ast_captured.seed   -> _scanForCapturedVars / _scanDirectCapturedVars
 *                                      （闭包捕获扫描，Set/作用域工厂/_collectLocalVars 注入）
 *   selfhost/vm/ast_contains.seed   -> _containsIdentifier / _containsSelfCall
 *                                      （AST 标识符/自调用检测）
 *   selfhost/vm/call_args.seed      -> _getCalleeExpectedParamCount /
 *                                      _normalizeCallArgsForNegLiteral
 *                                      （调用参数归一，宿主状态/getCount/isInt 注入）
 *   selfhost/vm/ast_yield.seed      -> _containsYield / _containsYieldInner
 *                                      （yield 检测，macros 宿主状态注入）
 *   selfhost/vm/func_spec.seed      -> _getPushRangeReturnArrayFuncSpec /
 *                                      _isOnlyZeroArgCallableUsage / _isOnlyConstCallableUsage
 *                                      （函数规格识别 + 调用形状遍历）
 *   selfhost/vm/fib_spec.seed       -> _isClassicFibAstNode / _canElideClassicFibFunction
 *                                      （经典斐波那契识别，isOnlyConstUsage 回调注入）
 *   selfhost/vm/fib_mark.seed       -> _markClassicFibFuncs（字节码级 fib 标记）
 *   selfhost/vm/loop_control.seed   -> _containsLoopControlStmt（循环体控制语句检测）
 *   selfhost/vm/counter_factory.seed -> _isCounterFactoryFuncAstNode（计数器工厂识别）
 *   selfhost/vm/node_uses_id.seed   -> _nodeUsesIdentifier（标识符全图遍历）
 *   selfhost/vm/index_assign.seed    -> _matchIndexAssignForC（索引赋值循环匹配）
 *   selfhost/vm/push_range.seed      -> _capturePushRangeForC（push 循环捕获）
 *   selfhost/vm/series_spec.seed    -> _isSeriesSumFuncAstNode / _isSeriesSquareFuncAstNode /
 *                                      _isSeriesSquareMinusFuncAstNode（系列求和模式识别）
 *   selfhost/vm/fib_mark.seed       -> _markClassicFibFuncs（字节码级经典 fib 标记）
 *   selfhost/vm/stmt_if.seed        -> ifStmt（if 语句代码生成，驱动式 ABI）
 *   selfhost/vm/stmt_while_head.seed -> _whileHeader（while 头部代码生成，驱动式 ABI）
 *
 * 本文件负责编译种子并包装成 Compiler 期望的方法签名。
 * 开关 SEED_VM_COMPILER_SEED：
 *   1 / all          各块都替换
 *   constant-fold    只替换常量折叠
 *   opcode           只替换算子表
 *   peephole         只替换字节码局部优化
 *   emit             只替换字节码写入原语
 *   var              只替换变量槽位分配
 *   ast              替换 substitute/rename/collectLocalVars 三块
 *   locals           只替换 _collectLocalVars
 *   captured         只替换闭包捕获扫描两块
 *   contains         只替换 _containsIdentifier / _containsSelfCall
 *   callee-args      只替换 _getCalleeExpectedParamCount / _normalizeCallArgsForNegLiteral
 *   yield            只替换 _containsYield / _containsYieldInner
 *   func-spec        只替换 _getPushRangeReturnArrayFuncSpec / _isOnly*CallableUsage
 *   fib              只替换 _isClassicFibAstNode / _canElideClassicFibFunction
 *   series           只替换 _isSeriesSum/Square/SquareMinusFuncAstNode 三个
 *   fib-mark         只替换 _markClassicFibFuncs（字节码级 fib 标记扫描）
 *   loop-control     只替换 _containsLoopControlStmt
 *   counter-factory  只替换 _isCounterFactoryFuncAstNode
 *   node-uses-id     只替换 _nodeUsesIdentifier
 *   index-assign     只替换 _matchIndexAssignForC
 *   push-range       只替换 _capturePushRangeForC
 *   stmt-if          只替换 ifStmt（if 语句代码生成）
 *   stmt-while-head  只替换 _whileHeader（while 头部代码生成）
 *   expr-logic       只替换 expr() 的 and/or 短路代码生成
 *   空               全关，返回的对象各字段都是 null，Compiler 走原 JS 方法。
 *
 * 运行时原生 R1：SEED_VM_COMPILER_NATIVE=opcode|opcodes|1|all
 *   只把 op 切到 CLC 原生 exe；纯函数按算子名缓存，避免每个字节码都 spawn。
 * 运行时原生 R2：SEED_VM_COMPILER_NATIVE=constant-fold|const-fold
 *   把 const_fold 三函数切到常驻原生 exe（文件请求/响应），默认保留 JS 回退。
 *   SEED_VM_COMPILER_NATIVE_STRICT=1 时原生装配/调用失败直接抛错，不静默回退。
 *
 * force=true 供门禁在进程内强制取种子实现，用于和 JS 版逐节点比对。
 */
const fs = require('fs');
const path = require('path');
const { OP } = require('./opcodes');

const ROOT = path.join(__dirname, '..', '..', '..');
const SEED_DIR = path.join(ROOT, 'selfhost', 'vm');

let cached = null;
let cachedOp = null;
let cachedPeephole = null;
let cachedEmit = null;
let cachedVar = null;
let cachedAst = null;
let cachedCaptured = null;
let cachedContains = null;
let cachedCallArgs = null;
let cachedYield = null;
let cachedFuncSpec = null;
let cachedFibSpec = null;
let cachedSeriesSpec = null;
let cachedFibMark = null;
let cachedLoopControl = null;
let cachedCounterFactory = null;
let cachedNodeUsesId = null;
let cachedIndexAssign = null;
let cachedPushRange = null;
let cachedStmtIf = null;
let cachedWhileHead = null;
let cachedShortCircuit = null;

function switchMode() {
  return process.env.SEED_VM_COMPILER_SEED || '';
}

function nativeMode() {
  return process.env.SEED_VM_COMPILER_NATIVE || '';
}

function nativeStrict() {
  return process.env.SEED_VM_COMPILER_NATIVE_STRICT === '1';
}

function verbose() {
  return process.env.SEED_VM_COMPILER_SEED_VERBOSE === '1';
}

// ⚠️ 所有种子编译时必须关掉 JS 编译器的自动记忆化（noMemo）：
// memo key 是 JSON.stringify([...args])，函数型参数会被串成 null；
// 对 emit/collectLocalVars 这种「原地改写参数对象」的递归函数，
// 相同的 (node, scope, count) 会命中上一轮缓存并跳过副作用 —— 实测导致
// scn_memoization 的 key 变量没登记成局部，字节码从 SET_LOCAL 变 SET_GLOBAL。
function loadJsCompiler() {
  try {
    return require(path.join(ROOT, 'dist', 'cli', 'js_compiler.js')).compileToJS;
  } catch (e) {
    if (verbose()) console.error(`[seed-compiler] js_compiler load failed: ${e.message}`);
    return null;
  }
}

function createSeedConstantFolder(force) {
  const mode = force === true ? 'all' : switchMode();
  const native = nativeMode();
  const wantNativeOp = native === '1' || native === 'all' || native === 'opcode' || native === 'opcodes';
  const wantNativeFold = native === '1' || native === 'all' || native === 'constant-fold' || native === 'const-fold';
  const wantFold = mode === '1' || mode === 'all' || mode === 'constant-fold' || wantNativeFold;
  const wantOp = mode === '1' || mode === 'all' || mode === 'opcode' || wantNativeOp;
  const wantPeephole = mode === '1' || mode === 'all' || mode === 'peephole';
  const wantEmit = mode === '1' || mode === 'all' || mode === 'emit';
  const wantVar = mode === '1' || mode === 'all' || mode === 'var';
  const wantAst = mode === '1' || mode === 'all' || mode === 'ast';
  const wantLocals = wantAst || mode === 'locals';
  const wantCaptured = mode === '1' || mode === 'all' || mode === 'captured';
  const wantContains = mode === '1' || mode === 'all' || mode === 'contains';
  const wantCallArgs = mode === '1' || mode === 'all' || mode === 'callee-args';
  const wantYield = mode === '1' || mode === 'all' || mode === 'yield';
  const wantFuncSpec = mode === '1' || mode === 'all' || mode === 'func-spec';
  const wantFib = mode === '1' || mode === 'all' || mode === 'fib';
  const wantSeries = mode === '1' || mode === 'all' || mode === 'series';
  const wantFibMark = mode === '1' || mode === 'all' || mode === 'fib-mark';
  const wantLoopControl = mode === '1' || mode === 'all' || mode === 'loop-control';
  const wantCounterFactory = mode === '1' || mode === 'all' || mode === 'counter-factory';
  const wantNodeUsesId = mode === '1' || mode === 'all' || mode === 'node-uses-id';
  const wantIndexAssign = mode === '1' || mode === 'all' || mode === 'index-assign';
  const wantPushRange = mode === '1' || mode === 'all' || mode === 'push-range';
  const wantStmtIf = mode === '1' || mode === 'all' || mode === 'stmt-if';
  const wantWhileHead = mode === '1' || mode === 'all' || mode === 'stmt-while-head';
  const wantShortCircuit = mode === '1' || mode === 'all' || mode === 'expr-logic';
  const result = {
    isConstant: null, evalConstant: null, optimizeExpr: null,
    op: null, peephole: null, emit: null, patch: null, const: null, var: null,
    substituteParams: null, renameInternalVars: null, collectLocalVars: null,
    scanForCapturedVars: null, scanDirectCapturedVars: null,
    containsIdentifier: null, containsSelfCall: null,
    getCalleeExpectedParamCount: null, normalizeCallArgsForNegLiteral: null,
    containsYield: null, containsYieldInner: null,
    getPushRangeReturnArrayFuncSpec: null, isOnlyZeroArgCallableUsage: null, isOnlyConstCallableUsage: null,
    isClassicFibAstNode: null, canElideClassicFibFunction: null,
    isSeriesSumFuncAstNode: null, isSeriesSquareFuncAstNode: null, isSeriesSquareMinusFuncAstNode: null,
    scanFibFuncs: null, markFibFunc: null,
    containsLoopControlStmt: null,
    isCounterFactoryFuncAstNode: null,
    nodeUsesIdentifier: null,
    matchIndexAssignForC: null,
    capturePushRangeForC: null,
    ifStmt: null,
    whileHead: null,
    shortCircuit: null,
  };
  if (!wantFold && !wantOp && !wantPeephole && !wantEmit && !wantVar && !wantAst && !wantLocals && !wantCaptured && !wantContains && !wantCallArgs && !wantYield && !wantFuncSpec && !wantFib && !wantSeries && !wantFibMark && !wantLoopControl && !wantCounterFactory && !wantNodeUsesId && !wantIndexAssign && !wantPushRange && !wantStmtIf && !wantWhileHead && !wantShortCircuit) return result;

  const compileToJS = loadJsCompiler();
  if (!compileToJS) return result;
  // 实体解码是 amp.js 的既有纯工具，不是编译器逻辑；作为宿主函数注入。
  const { _decodeAmpCompressedString: dec } = require('./amp');

  if (wantFold) {
    if (!cached) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'const_fold.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          isConstant: typeof isConstantSeed === 'function' ? isConstantSeed : null,
          eval: typeof evalSeed === 'function' ? evalSeed : null,
          optimize: typeof optimizeSeed === 'function' ? optimizeSeed : null,
        };`)();
        for (const k of ['isConstant', 'eval', 'optimize']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        cached = {
          isConstant: (node) => fns.isConstant(node),
          evalConstant: (node) => fns.eval(node, dec),
          optimizeExpr: (node) => fns.optimize(node, dec),
        };
        if (verbose()) console.error('[seed-compiler] const_fold.seed -> isConstant/evalConstant/optimizeExpr (JS)');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] const_fold FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    let foldImpl = cached;
    if (foldImpl && wantNativeFold) {
      try {
        const { createNativeFold } = require('./native_fold');
        const nativeFold = createNativeFold();
        const jsFold = cached;
        let nativeDead = false;
        const call = (name, node) => {
          if (!nativeDead) {
            try {
              return nativeFold[name](node);
            } catch (e) {
              if (nativeStrict()) throw e;
              nativeDead = true;
              if (verbose() || force) {
                console.error(`[seed-compiler] native const_fold ${name} FAIL: ${e && e.message ? e.message : String(e)}`);
              }
            }
          }
          return jsFold[name](node);
        };
        foldImpl = {
          isConstant: (node) => call('isConstant', node),
          evalConstant: (node) => call('evalConstant', node),
          optimizeExpr: (node) => call('optimizeExpr', node),
          native: true,
          nativeStats: nativeFold.stats,
        };
        if (verbose()) console.error('[seed-compiler] native const_fold.seed -> isConstant/evalConstant/optimizeExpr');
      } catch (e) {
        if (nativeStrict()) throw e;
        if (verbose() || force) {
          console.error(`[seed-compiler] native const_fold FAIL: ${e && e.message ? e.message : String(e)}`);
        }
      }
    }
    if (foldImpl) Object.assign(result, foldImpl);
  }

  if (wantOp) {
    if (!cachedOp && wantNativeOp) {
      try {
        const { createNativeOp } = require('./native_seed');
        cachedOp = createNativeOp();
        if (verbose()) console.error('[seed-compiler] native opcodes.seed -> op');
      } catch (e) {
        if (nativeStrict()) throw e;
        if (verbose() || force) {
          console.error(`[seed-compiler] native opcodes FAIL: ${e && e.message ? e.message : String(e)}`);
        }
      }
    }
    if (!cachedOp) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'opcodes.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof opSeed === "function" ? opSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function opSeed not found');
        // 映射表是共享数据，不是编译逻辑；算子名 -> opcode 数值。
        const map = {
          '+': OP.ADD, '-': OP.SUB, '*': OP.MUL, '/': OP.DIV, '%': OP.MOD,
          '==': OP.EQ, '!=': OP.NE, '<': OP.LT, '<=': OP.LE, '>': OP.GT, '>=': OP.GE,
          'and': OP.AND, 'or': OP.OR,
          '&': OP.BITAND, '|': OP.BITOR, '^': OP.BITXOR, '<<': OP.SHL, '>>': OP.SHR,
        };
        cachedOp = (name) => fn(name, map);
        if (verbose()) console.error('[seed-compiler] opcodes.seed -> op (JS)');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] opcodes FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    result.op = cachedOp;
  }

  if (wantPeephole) {
    if (!cachedPeephole) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'peephole.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof peepholeSeed === "function" ? peepholeSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function peepholeSeed not found');
        cachedPeephole = (code, starts) => fn(code, starts);
        if (verbose()) console.error('[seed-compiler] peephole.seed -> _peephole');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] peephole FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    result.peephole = cachedPeephole;
  }

  if (wantEmit) {
    if (!cachedEmit) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'emit.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          emit: typeof emitSeed === 'function' ? emitSeed : null,
          patch: typeof patchSeed === 'function' ? patchSeed : null,
          const: typeof constSeed === 'function' ? constSeed : null,
        };`)();
        for (const k of ['emit', 'patch', 'const']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        cachedEmit = {
          emit: (code, starts, op, arg, arg2, arg3, arg4) =>
            fns.emit(code, starts, (s, i) => s.add(i), op, arg, arg2, arg3, arg4),
          patch: (code, pos, value) => fns.patch(code, pos, value),
          const: (consts, v) => fns.const(consts, v, dec),
        };
        if (verbose()) console.error('[seed-compiler] emit.seed -> emit/patch/const');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] emit FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedEmit) Object.assign(result, cachedEmit);
  }

  if (wantVar) {
    if (!cachedVar) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'var.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof varSeed === "function" ? varSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function varSeed not found');
        const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
        cachedVar = (vars, name, idx, varCount) => fn(vars, hasOwn, name, idx, varCount);
        if (verbose()) console.error('[seed-compiler] var.seed -> var');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] var FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    result.var = cachedVar;
  }

  if (wantAst) {
    if (!cachedAst) {
      try {
        const isArr = (x) => Array.isArray(x);
        const isObj = (x) => x !== null && typeof x === 'object';
        const keysOf = (x) => Object.keys(x);
        const load = (file, exportName) => {
          const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, file), 'utf8'), { noMemo: true });
          const fn = new Function(jsCode + `\nreturn typeof ${exportName} === "function" ? ${exportName} : null;`)();
          if (typeof fn !== 'function') throw new Error(`seed function ${exportName} not found`);
          return (node, map) => fn(node, map, isArr, isObj, keysOf);
        };
        cachedAst = {
          substituteParams: load('ast_substitute.seed', 'substituteSeed'),
          renameInternalVars: load('ast_rename.seed', 'renameSeed'),
        };
        if (verbose()) console.error('[seed-compiler] ast_substitute/ast_rename.seed -> substituteParams/renameInternalVars');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] ast FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedAst) Object.assign(result, cachedAst);
  }

  if (wantLocals) {
    try {
      if (!result.collectLocalVars) {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'ast_locals.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof collectSeed === "function" ? collectSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function collectSeed not found');
        result.collectLocalVars = (node, localScope, localCount, preds) =>
          fn(node, localScope, localCount, preds[0], preds[1], preds[2], preds[3],
             preds[4], preds[5], preds[6], preds[7]);
        if (verbose()) console.error('[seed-compiler] ast_locals.seed -> _collectLocalVars');
      }
    } catch (e) {
      if (verbose() || force) console.error(`[seed-compiler] ast_locals FAIL: ${e && e.message ? e.message : String(e)}`);
    }
  }

  if (wantCaptured) {
    if (!cachedCaptured) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'ast_captured.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          scanFor: typeof scanForSeed === 'function' ? scanForSeed : null,
          scanDirect: typeof scanDirectSeed === 'function' ? scanDirectSeed : null,
        };`)();
        for (const k of ['scanFor', 'scanDirect']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        const isArr = (x) => Array.isArray(x);
        const isObj = (x) => x !== null && typeof x === 'object';
        const keysOf = (x) => Object.keys(x);
        const hasIn = (o, k) => k in o;
        const addCaptured = (s, n) => s.add(n);
        const newScope = () => Object.create(null);
        const isFnBoundary = (t) => t === 'function' || t === 'FunctionDef'
          || t === 'lambda' || t === 'Lambda' || t === 'ArrowFunction' || t === 'Arrow';
        const isIdType = (t) => t === 'identifier' || t === 'id' || t === 'Identifier';
        cachedCaptured = {
          // collectLocal 由 compiler.js 以 this._collectLocalVars 注入：该档独立开启时
          // 仍走宿主 JS 版；与 locals 档同时开启时才走种子版。
          scanForCapturedVars: (node, localScope, capturedSet, depth, collectLocal) =>
            fns.scanFor(node, localScope, capturedSet, depth === undefined ? 0 : depth, collectLocal,
              isArr, isObj, keysOf, hasIn, addCaptured, newScope, isFnBoundary, isIdType),
          scanDirectCapturedVars: (node, localScope, outerScope, capturedSet) =>
            fns.scanDirect(node, localScope, outerScope, capturedSet,
              isArr, isObj, keysOf, hasIn, addCaptured, isFnBoundary, isIdType),
        };
        if (verbose()) console.error('[seed-compiler] ast_captured.seed -> _scanForCapturedVars/_scanDirectCapturedVars');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] ast_captured FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedCaptured) Object.assign(result, cachedCaptured);
  }

  if (wantContains) {
    if (!cachedContains) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'ast_contains.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          containsId: typeof containsIdSeed === 'function' ? containsIdSeed : null,
          containsSelfCall: typeof containsSelfCallSeed === 'function' ? containsSelfCallSeed : null,
        };`)();
        for (const k of ['containsId', 'containsSelfCall']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        const isArr = (x) => Array.isArray(x);
        const isObj = (x) => x !== null && typeof x === 'object';
        const keysOf = (x) => Object.keys(x);
        // 注意：_containsIdentifier 只把 function/FunctionDef 当边界；
        // lambda/Arrow 仍要递归。_containsSelfCall 则完全不设函数边界。
        const isFnBoundary = (t) => t === 'function' || t === 'FunctionDef';
        const isIdType = (t) => t === 'identifier' || t === 'id' || t === 'Identifier';
        const isCallType = (t) => t === 'call' || t === 'Call';
        cachedContains = {
          containsIdentifier: (node, name) =>
            fns.containsId(node, name, isArr, isObj, keysOf, isFnBoundary, isIdType),
          containsSelfCall: (node, fnName) =>
            fns.containsSelfCall(node, fnName, isArr, isObj, keysOf, isIdType, isCallType),
        };
        if (verbose()) console.error('[seed-compiler] ast_contains.seed -> _containsIdentifier/_containsSelfCall');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] ast_contains FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedContains) Object.assign(result, cachedContains);
  }

  if (wantCallArgs) {
    if (!cachedCallArgs) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'call_args.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          getCount: typeof getCalleeParamCountSeed === 'function' ? getCalleeParamCountSeed : null,
          normalize: typeof normalizeArgsSeed === 'function' ? normalizeArgsSeed : null,
        };`)();
        for (const k of ['getCount', 'normalize']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        const isArr = (x) => Array.isArray(x);
        const isIdType = (t) => t === 'identifier' || t === 'id' || t === 'Identifier';
        const isInt = (x) => Number.isInteger(x);
        cachedCallArgs = {
          getCalleeExpectedParamCount: (callee, curConst, funcASTs) =>
            fns.getCount(callee, curConst, funcASTs, isArr, isIdType),
          // getCount 回调由 compiler.js 传 this._getCalleeExpectedParamCount：
          // callee-args 档独立开时走宿主 JS 版；与 callee 档同开时才走种子版。
          normalizeCallArgsForNegLiteral: (callee, args, getCount) =>
            fns.normalize(callee, args, getCount, isArr, isIdType, isInt),
        };
        if (verbose()) console.error('[seed-compiler] call_args.seed -> _getCalleeExpectedParamCount/_normalizeCallArgsForNegLiteral');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] call_args FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedCallArgs) Object.assign(result, cachedCallArgs);
  }

  if (wantYield) {
    if (!cachedYield) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'ast_yield.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          containsYield: typeof containsYieldSeed === 'function' ? containsYieldSeed : null,
          containsYieldInner: typeof containsYieldInnerSeed === 'function' ? containsYieldInnerSeed : null,
        };`)();
        for (const k of ['containsYield', 'containsYieldInner']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        const isArr = (x) => Array.isArray(x);
        const isObj = (x) => x !== null && typeof x === 'object';
        const keysOf = (x) => Object.keys(x);
        // 宏体由 compiler.js 传 this.macros 注入：JS 版是 this.macros[name] && .body，
        // 这里用回调把宿主状态读出来，种子只判断「有数组宏体 -> 递归检测」。
        const macroBody = (macros) => (name) => {
          const m = macros && macros[name];
          return m ? m.body : null;
        };
        cachedYield = {
          containsYield: (node, macros) =>
            fns.containsYield(node, isArr, isObj, keysOf, macroBody(macros)),
          containsYieldInner: (node, macros) =>
            fns.containsYieldInner(node, isArr, isObj, keysOf, macroBody(macros)),
        };
        if (verbose()) console.error('[seed-compiler] ast_yield.seed -> _containsYield/_containsYieldInner');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] ast_yield FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedYield) Object.assign(result, cachedYield);
  }

  if (wantFuncSpec) {
    if (!cachedFuncSpec) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'func_spec.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          spec: typeof getPushRangeReturnArrayFuncSpecSeed === 'function' ? getPushRangeReturnArrayFuncSpecSeed : null,
          usage: typeof onlyCallableUsageSeed === 'function' ? onlyCallableUsageSeed : null,
        };`)();
        for (const k of ['spec', 'usage']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        const isArr = (x) => Array.isArray(x);
        const isObj = (x) => x !== null && typeof x === 'object';
        const isIdType = (t) => t === 'id' || t === 'identifier' || t === 'Identifier';
        const isInt = (x) => Number.isInteger(x);
        // JS 版 isNum(n,v)：n.type==='number' && typeof n.value==='number' && (v===undefined || n.value===v)
        // 种子传 null 表示「不检查具体值」（Node 里没有 undefined 透传的 ABI 口径）。
        const isNumValue = (n, v) => !!(n && n.type === 'number' && typeof n.value === 'number'
          && (v === null || n.value === v));
        // property 可能是字符串，也可能是 {name}/{value} 节点，按 JS 版取值顺序。
        const propName = (p) => typeof p === 'string' ? p : (p && (p.name ?? p.value));
        cachedFuncSpec = {
          getPushRangeReturnArrayFuncSpec: (node) =>
            fns.spec(node, isArr, isObj, isIdType, isNumValue, isInt, propName),
          isOnlyZeroArgCallableUsage: (node, name) =>
            fns.usage(node, name, 'zero', isArr, isObj, isIdType, Object.keys),
          isOnlyConstCallableUsage: (node, name) =>
            fns.usage(node, name, 'const', isArr, isObj, isIdType, Object.keys),
        };
        if (verbose()) console.error('[seed-compiler] func_spec.seed -> _getPushRangeReturnArrayFuncSpec/_isOnly*CallableUsage');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] func_spec FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedFuncSpec) Object.assign(result, cachedFuncSpec);
  }

  if (wantFib) {
    if (!cachedFibSpec) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'fib_spec.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          isFib: typeof isClassicFibAstNodeSeed === 'function' ? isClassicFibAstNodeSeed : null,
          canElide: typeof canElideClassicFibFunctionSeed === 'function' ? canElideClassicFibFunctionSeed : null,
        };`)();
        for (const k of ['isFib', 'canElide']) {
          if (typeof fns[k] !== 'function') throw new Error(`seed function ${k} not found`);
        }
        const isArr = (x) => Array.isArray(x);
        const isObj = (x) => x !== null && typeof x === 'object';
        const isIdType = (t) => t === 'id' || t === 'identifier' || t === 'Identifier';
        cachedFibSpec = {
          isClassicFibAstNode: (node) => fns.isFib(node, isArr, isObj, isIdType),
          // isOnlyConstUsage 由 compiler.js 传 this._isOnlyConstCallableUsage：
          // fib 档独立开时走宿主 JS 版；与 func-spec 档同开时才走种子版。
          canElideClassicFibFunction: (astBody, idx, node, isOnlyConstUsage) =>
            fns.canElide(astBody, idx, node, isArr, isObj, isIdType, isOnlyConstUsage),
        };
        if (verbose()) console.error('[seed-compiler] fib_spec.seed -> _isClassicFibAstNode/_canElideClassicFibFunction');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] fib_spec FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedFibSpec) Object.assign(result, cachedFibSpec);
  }

  if (wantSeries) {
    if (!cachedSeriesSpec) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'series_spec.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof isSeriesFuncSeed === "function" ? isSeriesFuncSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function isSeriesFuncSeed not found');
        const isArr = (x) => Array.isArray(x);
        const isIdType = (t) => t === 'id' || t === 'identifier' || t === 'Identifier';
        // isNumValue(n, null) 表示只校验 "是 number 节点且 value 是数字"，不校验具体值。
        const isNumValue = (n, v) => !!(n && n.type === 'number' && typeof n.value === 'number'
          && (v === null || n.value === v));
        cachedSeriesSpec = {
          isSeriesSumFuncAstNode: (node) => fn(node, 'sum', isArr, isIdType, isNumValue),
          isSeriesSquareFuncAstNode: (node) => fn(node, 'square', isArr, isIdType, isNumValue),
          isSeriesSquareMinusFuncAstNode: (node) => fn(node, 'squareMinus', isArr, isIdType, isNumValue),
        };
        if (verbose()) console.error('[seed-compiler] series_spec.seed -> _isSeriesSum/Square/SquareMinusFuncAstNode');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] series_spec FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedSeriesSpec) Object.assign(result, cachedSeriesSpec);
  }

  if (wantFibMark) {
    if (!cachedFibMark) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'fib_mark.seed'), 'utf8'), { noMemo: true });
        const fns = new Function(jsCode + `\nreturn {
          mark: typeof markFibFuncSeed === 'function' ? markFibFuncSeed : null,
          scan: typeof scanFibFuncsSeed === 'function' ? scanFibFuncsSeed : null,
        };`)();
        if (typeof fns.mark !== 'function' || typeof fns.scan !== 'function') {
          throw new Error('seed function markFibFuncSeed / scanFibFuncsSeed not found');
        }
        // OP 数值表以**数组**注入（顺序见下面 OP_ORDER）。用数组而不是 map[name]：
        // 该函数扫描整个常量池，按名字查表在每个字节上都发生，数组下标快且 CLC 更稳。
        const OP_ORDER = [
          'LT_CONST_RETURN_LOCAL',   // 0
          'SELF_RECURSIVE_SUB_CONST',// 1
          'GET_LOCAL',               // 2
          'CONST',                   // 3
          'LE',                      // 4
          'JUMP_FALSE',              // 5
          'RETURN_LOCAL',            // 6
          'ADD_RETURN',              // 7
          'RETURN',                  // 8
          'RETURN_SIMPLE',           // 9
        ];
        const opArr = OP_ORDER.map((k) => {
          const v = OP[k];
          if (typeof v !== 'number') throw new Error(`OP.${k} 缺失，无法注入 fib_mark 种子`);
          return v;
        });
        const isArr = (x) => Array.isArray(x);
        const isFunc = (f) => !!(f && typeof f === 'object'
          && (f.type === 'func' || f.type === 'function'));
        cachedFibMark = {
          // 返回 [{idx, ok, ip}]；ok/ip 与 JS 版逐项一致（门禁会验证）。
          scanFibFuncs: (code, consts) => fns.scan(code, consts, opArr, isFunc, isArr),
          // 单函数判定，供逐项 oracle 比对。
          markFibFunc: (code, consts, f) => fns.mark(code, consts, f, opArr, isFunc, isArr),
        };
        if (verbose()) console.error('[seed-compiler] fib_mark.seed -> _markClassicFibFuncs');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] fib_mark FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedFibMark) Object.assign(result, cachedFibMark);
  }

  if (wantLoopControl) {
    if (!cachedLoopControl) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'loop_control.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof hasLoopControlSeed === "function" ? hasLoopControlSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function hasLoopControlSeed not found');
        // 递归靠宿主注入回调：种子代码里不写 this.，避免依赖绑定形式。
        const isArr = (x) => Array.isArray(x);
        const self = (stmts) => !!fn(stmts, self, isArr);
        cachedLoopControl = { containsLoopControlStmt: (stmts) => self(stmts) };
        if (verbose()) console.error('[seed-compiler] loop_control.seed -> _containsLoopControlStmt');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] loop_control FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedLoopControl) Object.assign(result, cachedLoopControl);
  }

  if (wantCounterFactory) {
    if (!cachedCounterFactory) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'counter_factory.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof counterFactorySpecSeed === "function" ? counterFactorySpecSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function counterFactorySpecSeed not found');
        const isArr = (x) => Array.isArray(x);
        const isId = (n, name) => !!(n && (n.type === 'id' || n.type === 'identifier' || n.type === 'Identifier')
          && (name == null || name === undefined || n.name === name));
        const isNum = (n, v) => !!(n && n.type === 'number' && typeof n.value === 'number'
          && (v == null || v === undefined || n.value === v));
        cachedCounterFactory = {
          isCounterFactoryFuncAstNode: (node) => fn(node, isId, isNum, isArr),
        };
        if (verbose()) console.error('[seed-compiler] counter_factory.seed -> _isCounterFactoryFuncAstNode');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] counter_factory FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedCounterFactory) Object.assign(result, cachedCounterFactory);
  }

  if (wantNodeUsesId) {
    if (!cachedNodeUsesId) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'node_uses_id.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof nodeUsesIdSeed === "function" ? nodeUsesIdSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function nodeUsesIdSeed not found');
        const isObj = (x) => x !== null && typeof x === 'object';
        const isArr = (x) => Array.isArray(x);
        const keysOf = (o) => Object.keys(o);
        const isId = (n, name) => !!(n && (n.type === 'id' || n.type === 'identifier' || n.type === 'Identifier') && n.name === name);
        const self = (node, name) => !!fn(node, name, self, isObj, isArr, keysOf, isId);
        cachedNodeUsesId = { nodeUsesIdentifier: (node, name) => self(node, name) };
        if (verbose()) console.error('[seed-compiler] node_uses_id.seed -> _nodeUsesIdentifier');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] node_uses_id FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedNodeUsesId) Object.assign(result, cachedNodeUsesId);
  }

  if (wantIndexAssign) {
    if (!cachedIndexAssign) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'index_assign.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof matchIndexAssignSeed === "function" ? matchIndexAssignSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function matchIndexAssignSeed not found');
        const isObj = (x) => x !== null && typeof x === 'object';
        const isId = (n, name) => !!(n && (n.type === 'id' || n.type === 'identifier' || n.type === 'Identifier')
          && (name == null || name === undefined || n.name === name));
        const isNum = (n) => !!(n && n.type === 'number' && typeof n.value === 'number');
        cachedIndexAssign = {
          // CLC 的闭包有固定 arity：种子里把 isId 拆成 isId1/isId2 两个形参，
          // 这里注入同一个 JS 函数两次，JS 侧语义不变。
          matchIndexAssignForC: (node) => fn(node, isObj, isId, isId, isNum),
        };
        if (verbose()) console.error('[seed-compiler] index_assign.seed -> _matchIndexAssignForC');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] index_assign FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedIndexAssign) Object.assign(result, cachedIndexAssign);
  }

  if (wantPushRange) {
    if (!cachedPushRange) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'push_range.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof capturePushRangeSeed === "function" ? capturePushRangeSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function capturePushRangeSeed not found');
        const isObj = (x) => x !== null && typeof x === 'object';
        const isId = (n, name) => !!(n && (n.type === 'id' || n.type === 'identifier' || n.type === 'Identifier')
          && (name == null || name === undefined || n.name === name));
        const isNum = (n) => !!(n && n.type === 'number' && typeof n.value === 'number');
        // member 的 property 三种形态（string / id / literal）归一成字符串。
        const propOf = (c) => {
          const p = c && c.property;
          return typeof p === 'string' ? p : ((p && (p.name !== undefined ? p.name : p.value)) ?? null);
        };
        cachedPushRange = {
          capturePushRangeForC: (node, codeStart, codeEnd) => {
            const r = fn(node, codeStart, codeEnd, isObj, isId, isNum, propOf);
            if (!r) return null;
            // ABI 归一：种子里 null 表示"无 pushConst"，JS 基准是 undefined。
            // 与 builtins 的 'raw'/'exact' 归一同类，不能让 null 漏到下游。
            return { ...r, pushConst: r.pushConst === null ? undefined : r.pushConst };
          },
        };
        if (verbose()) console.error('[seed-compiler] push_range.seed -> _capturePushRangeForC');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] push_range FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedPushRange) Object.assign(result, cachedPushRange);
  }

  if (wantStmtIf) {
    if (!cachedStmtIf) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'stmt_if.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof ifStmtSeed === "function" ? ifStmtSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function ifStmtSeed not found');
        // 驱动式 ABI：种子负责控制流，宿主把九个能力作为独立形参注入。
        // 不能传一个带方法的宿主对象——CLC 对形参对象上的成员调用会生成 sl_unknown。
        cachedStmtIf = {
          ifStmt: (node, h) => fn(node, h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], h[8], h[9]),
        };
        if (verbose()) console.error('[seed-compiler] stmt_if.seed -> ifStmt');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] stmt_if FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedStmtIf) Object.assign(result, cachedStmtIf);
  }

  if (wantWhileHead) {
    if (!cachedWhileHead) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'stmt_while_head.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof whileHeadSeed === "function" ? whileHeadSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function whileHeadSeed not found');
        // 驱动式 ABI：种子选融合路径并直接 emit，返回 [mode, endPos, usedLoopLt]。
        cachedWhileHead = {
          whileHead: (oc, start, ctl, h) => fn(oc, start, ctl, h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], h[8], h[9], h[10]),
        };
        if (verbose()) console.error('[seed-compiler] stmt_while_head.seed -> _whileHeader');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] stmt_while_head FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedWhileHead) Object.assign(result, cachedWhileHead);
  }

  if (wantShortCircuit) {
    if (!cachedShortCircuit) {
      try {
        const jsCode = compileToJS(fs.readFileSync(path.join(SEED_DIR, 'expr_short_circuit.seed'), 'utf8'), { noMemo: true });
        const fn = new Function(jsCode + '\nreturn typeof shortCircuitSeed === "function" ? shortCircuitSeed : null;')();
        if (typeof fn !== 'function') throw new Error('seed function shortCircuitSeed not found');
        // 驱动式 ABI：种子管 and/or 的 emit + patch，宿主注入 expr/emit1/emit2/patch/codeLen。
        cachedShortCircuit = {
          shortCircuit: (kind, left, right, h) => fn(kind, left, right, h[0], h[1], h[2], h[3], h[4], h[5]),
        };
        if (verbose()) console.error('[seed-compiler] expr_short_circuit.seed -> expr() and/or');
      } catch (e) {
        if (verbose() || force) console.error(`[seed-compiler] expr_short_circuit FAIL: ${e && e.message ? e.message : String(e)}`);
      }
    }
    if (cachedShortCircuit) Object.assign(result, cachedShortCircuit);
  }

  return result;
}

module.exports = { createSeedConstantFolder, switchMode };
