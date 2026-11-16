#!/usr/bin/env node

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { parse } from './core/parser';
import { printUsage } from './cli/cli_usage';
import { runFile, runEval, watchFile } from './cli/cli_run_modes';
import { runClcNativeCompile } from './cli/cli_clc_native';
import { formatCode, lintCode, showStats } from './cli/cli_dev_tools';
import { parseCliArgs } from './cli/cli_argv';
import { startRepl } from './cli/cli_repl';
import { SL_RUNTIME } from './cli/clc_runtime';
import { collectLocalVars } from './cli/compiler_shared';
import { solveTypes } from './cli/clc_constraint_solver';
import { CLC_EXPR_UNSUPPORTED_HINTS, CLC_STMT_UNSUPPORTED_HINTS, ClcCompileError, getClcUnsupportedBoundary } from './cli/clc_types';
export { getClcUnsupportedBoundary };
import { compileToJS, findMemoizableFunctions } from './cli/js_compiler';
import { appendSourceMappingUrl, buildSeedCompileSourceMap } from './cli/seed_source_map';

/** ACAE: pairwise `a==b && b==c` — never emit C's wrong `encoding==encoding==…`. */
function acaeArraysShareEncodingExpr(uniqueArrs: string[]): string {
  if (uniqueArrs.length <= 1) return '1';
  const a0 = `sl_${uniqueArrs[0]}->encoding`;
  return uniqueArrs.slice(1).map(a => `${a0} == sl_${a}->encoding`).join(' && ');
}

/** Replace `sl_arr_set_int(sl_arr, idx, val)` for one array; val may contain nested `()`. */
function acaeRewriteSlArrSetIntForArray(code: string, arr: string, enc: 'i32' | 'i64'): string {
  const prefix = `sl_arr_set_int(sl_${arr},`;
  const field = enc === 'i32' ? 'i32' : 'i64';
  const cast = enc === 'i32' ? '' : '(long long)';
  const access = enc === 'i32' ? `_sl_r_${arr}` : `sl_${arr}->${field}`;
  let out = '';
  let i = 0;
  while (i < code.length) {
    const at = code.indexOf(prefix, i);
    if (at === -1) {
      out += code.slice(i);
      break;
    }
    out += code.slice(i, at);
    let p = at + prefix.length;
    while (p < code.length && /\s/.test(code[p])) p++;
    let depth = 0;
    const i0 = p;
    let valid = false;
    for (; p < code.length; p++) {
      const ch = code[p];
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (depth > 0) depth--;
        else break;
      } else if (ch === ',' && depth === 0) {
        valid = true;
        break;
      }
    }
    if (!valid) {
      out += code.slice(at, at + prefix.length);
      i = at + prefix.length;
      continue;
    }
    const indexExpr = code.slice(i0, p).trim();
    p++;
    while (p < code.length && /\s/.test(code[p])) p++;
    depth = 0;
    const v0 = p;
    let valueEnd = -1;
    for (; p < code.length; p++) {
      const ch = code[p];
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (depth === 0) {
          valueEnd = p;
          break;
        }
        depth--;
      }
    }
    if (valueEnd < 0) {
      out += code.slice(at);
      break;
    }
    const valExpr = code.slice(v0, valueEnd).trim();
    out += `${access}[${indexExpr}] = ${cast}(${valExpr});`;
    p = valueEnd + 1;
    while (p < code.length && /\s/.test(code[p])) p++;
    if (p < code.length && code[p] === ';') p++;
    i = p;
  }
  return out;
}

/**
 * Rewrite `sl_arr_get(sl_${arr}, <index>)` to direct `->i32` / `->i64` access.
 * Index may contain nested `()` (e.g. casts); a naive `[^)]+` regex truncates those and leaves boxed gets.
 */
function acaeRewriteSlArrGetForArray(code: string, arr: string, enc: 'i32' | 'i64'): string {
  const field = enc === 'i32' ? 'i32' : 'i64';
  const cast = enc === 'i32' ? '' : '';
  const access = enc === 'i32' ? `_sl_r_${arr}` : `sl_${arr}->${field}`;
  const idNeedle = `sl_${arr}`;
  let out = '';
  let i = 0;
  while (i < code.length) {
    const callAt = code.indexOf('sl_arr_get(', i);
    if (callAt === -1) {
      out += code.slice(i);
      break;
    }
    let p = callAt + 'sl_arr_get('.length;
    while (p < code.length && /\s/.test(code[p])) p++;
    if (p + idNeedle.length > code.length || code.slice(p, p + idNeedle.length) !== idNeedle) {
      out += code.slice(i, callAt + 1);
      i = callAt + 1;
      continue;
    }
    const afterId = p + idNeedle.length;
    if (afterId < code.length && /[A-Za-z0-9_]/.test(code[afterId])) {
      out += code.slice(i, callAt + 1);
      i = callAt + 1;
      continue;
    }
    p = afterId;
    while (p < code.length && /\s/.test(code[p])) p++;
    if (p >= code.length || code[p] !== ',') {
      out += code.slice(i, callAt + 1);
      i = callAt + 1;
      continue;
    }
    p++;
    while (p < code.length && /\s/.test(code[p])) p++;
    const indexStart = p;
    let depth = 0;
    let indexEnd = -1;
    for (; p < code.length; p++) {
      const ch = code[p];
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (depth === 0) {
          indexEnd = p;
          break;
        }
        depth--;
      }
    }
    if (indexEnd < 0) {
      out += code.slice(i);
      break;
    }
    const indexExpr = code.slice(indexStart, indexEnd).trim();
    out += code.slice(i, callAt);
    out += `${cast}${access}[${indexExpr}]`;
    p = indexEnd + 1;
    i = p;
  }
  return out;
}

function acaeBodyWithDirectGetsSets(bodyCode: string, uniqueArrs: string[], enc: 'i32' | 'i64'): string {
  let c = bodyCode;
  for (const arr of uniqueArrs) {
    c = acaeRewriteSlArrGetForArray(c, arr, enc);
  }
  for (const arr of uniqueArrs) {
    c = acaeRewriteSlArrSetIntForArray(c, arr, enc);
  }
  if (enc === 'i32') {
    c = c.replace(/\bsl_(\w+) \* sl_(\w+)\b/g, 'sl_$1 * sl_$2');
  }
  return c;
}

function acaeI32RestrictDecls(uniqueArrs: string[]): string {
  return uniqueArrs.map(a => `int * __restrict__ _sl_r_${a} = sl_${a}->i32;`).join(' ');
}

function acaeI32ShadowVars(bodyCode: string, arrayVarNames?: Set<string>): string {
  const assigned = new Set<string>();
  const accumulator = new Set<string>();
  const assignRe = /\bsl_(\w+)\s*(=|\+\+|--|\+=|-=)/g;
  let m;
  while ((m = assignRe.exec(bodyCode)) !== null) {
    const name = m[1];
    // Statement-expr temps from Win32 fast setPixel: sl__px / sl__py / sl__pc (regex group is _px/_py/_pc).
    if (/^_(px|py|pc)$/.test(name)) continue;
    if (/^(frame|particleCount|W|H|BGSTEP|MAXF|FIXED_PARTICLE_N|STOP_AT_FRAMES|PIXEL_HUD|diag|smoothFps|lastPerfMs|nowMs|dtm|inst)$/.test(name)) continue;
    if (arrayVarNames && arrayVarNames.has(name)) continue;
    assigned.add(name);
    if (m[2] === '+=' || m[2] === '-=') {
      accumulator.add(name);
    }
  }
  const selfAccRe = /\bsl_(\w+)\s*=\s*[^;]*\bsl_\1\b/g;
  let sam;
  while ((sam = selfAccRe.exec(bodyCode)) !== null) {
    accumulator.add(sam[1]);
  }
  const readRe = /\bsl_(\w+)\b/g;
  let rm: RegExpExecArray | null;
  while ((rm = readRe.exec(bodyCode)) !== null) {
    const name = rm[1];
    if (name.length > 2 && /^(particleCount)$/.test(name)) {
      continue;
    }
  }
  const idxRe = /_sl_r_\w+\[\s*sl_(\w+)\s*\]/g;
  let im: RegExpExecArray | null;
  while ((im = idxRe.exec(bodyCode)) !== null) {
    const name = im[1];
    if (/^_(px|py|pc)$/.test(name)) continue;
    if (/^(frame|W|H|BGSTEP|MAXF|FIXED_PARTICLE_N|STOP_AT_FRAMES|PIXEL_HUD|diag|smoothFps|lastPerfMs|nowMs|dtm|inst)$/.test(name)) continue;
    if (arrayVarNames && arrayVarNames.has(name)) continue;
    assigned.add(name);
  }
  for (const acc of accumulator) {
    assigned.delete(acc);
  }
  if (assigned.size === 0) return '';
  return ' ' + [...assigned].map(v => `int _si_${v} = (int)sl_${v};`).join(' ');
}

/**
 * loopVarShadow rewrites the whole while-body string, replacing every `sl_x` with `_wl_x`. If the body
 * already contains a nested while/for that emitted its own `_wl_x` block (e.g. `(int)sl_accumMs`), an
 * outer rewrite would corrupt that inner init and/or nest `{ int _wl_x = (int)_wl_x }` shadows.
 * Skip the optimization on this while when the body AST contains any nested loop.
 */
/**
 * 循环体里是否调用了**用户函数**。
 *
 * 顶层 while 会把循环体内被赋值的全局整型变量提升成 `_wl_x` 本地副本，循环结束后
 * 才写回（见 `loopVarShadow`）。只要循环体里出现函数调用，这个优化就是错的：
 *
 *     gShown = 0
 *     while i < 3 { gShown = gShown + 1  print(render())  i = i + 1 }
 *
 * 生成 `render()` 读的是全局 `sl_gShown`（仍是 0），循环体写的却是 `_wl_gShown`
 * （1/2/3）—— 实测输出 `0 0 0`，解释器是 `1 2 3`。Win32 HUD "按键后数字不刷新"
 * 就是这条（当时的规避办法是把状态塞进 wDiag 数组）。
 *
 * 有用户函数调用时不提升，正确性优先；纯计算循环仍保留优化。
 */
function clcBodyCallsUserFunction(nodes: any, isUserFn: (n: string) => boolean): boolean {
  if (!nodes || typeof nodes !== 'object') return false;
  if (Array.isArray(nodes)) return nodes.some((n) => clcBodyCallsUserFunction(n, isUserFn));
  if (nodes.type === 'Call' || nodes.type === 'CallExpression') {
    const callee = nodes.callee;
    if (callee && callee.type === 'Identifier' && isUserFn(callee.name)) return true;
  }
  for (const k of Object.keys(nodes)) {
    if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
    const v = (nodes as any)[k];
    if (v && typeof v === 'object' && clcBodyCallsUserFunction(v, isUserFn)) return true;
  }
  return false;
}

function clcWhileBodyContainsNestedLoop(stmts: any[]): boolean {
  if (!Array.isArray(stmts)) return false;
  for (const s of stmts) {
    if (!s || typeof s !== 'object') continue;
    const t = s.type;
    if (t === 'While' || t === 'WhileStatement' || t === 'ForIn' || t === 'For' || t === 'ForStmt' || t === 'ForStatement') {
      return true;
    }
    for (const k of Object.keys(s)) {
      const v = (s as any)[k];
      if (Array.isArray(v) && clcWhileBodyContainsNestedLoop(v)) return true;
    }
  }
  return false;
}

/**
 * 编译期模块内联 —— CLC 的 `import`（与种子 selfhost/clc/clc_cli_full.seed 的
 * expandImports 保持同一语义）。
 *
 * 语义对齐 VM 的文件模块（src/runtime/vm/import_policy.js 的 resolveFileModule）：
 * 模块顶层执行后新增的全部定义都成为导出，`export` 只是透明标记。CLC 只生成单个
 * .c，所以 import 在编译期解析：**相对源文件目录优先、cwd 兜底**（2026-11-16 与
 * 解释器统一），自动补 `.seed`，`seen` 做循环 import 检测与重复去重（同一模块只内联一次）。
 */
function resolveImportPath(basePath: string | undefined, raw: string): string {
  let rel = raw;
  if (!rel.endsWith('.seed')) rel += '.seed';
  if (path.isAbsolute(rel)) return path.normalize(rel);
  // [2026-11-16] 与解释器统一：**源文件目录优先，cwd 兜底**。
  // 只按 cwd 解析时，`node dist/cli.js examples/clc/demo.seed` 里的
  // `import "physics2d"` 会被拼成 `<cwd>/physics2d.seed`；只按源文件目录时，
  // 从仓库根写的 `import "scratch/lib.seed"` 会被拼成 `scratch/scratch/lib.seed`。
  // 两个候选都做存在性检查，按顺序取第一个存在的，两种写法都能成立。
  // basePath 可能是相对路径（CLI 传的是用户给的值），必须先 resolve 再取 dirname。
  const dir = basePath ? path.dirname(path.resolve(basePath)) : process.cwd();
  const candidates = [
    path.normalize(path.join(dir, rel)),
    path.normalize(path.resolve(process.cwd(), rel)),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function expandImports(
  program: any,
  basePath?: string,
  seen: Set<string> = new Set<string>()
): void {
  const out: any[] = [];
  for (const stmt of program.statements) {
    if (stmt.type === 'Import') {
      const resolved = resolveImportPath(basePath, stmt.module);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (!fs.existsSync(resolved)) {
        throw new Error(`Import error: module not found: ${resolved}`);
      }
      const modProgram = parse(fs.readFileSync(resolved, 'utf-8'));
      expandImports(modProgram, resolved, seen);
      for (const m of modProgram.statements) out.push(m);
      continue;
    }
    if (stmt.type === 'Export') {
      out.push(stmt.declaration);
      continue;
    }
    out.push(stmt);
  }
  program.statements = out;
}

export function compileToC(source: string, options: any = {}): string {
  const program = parse(source);
  // Resolve `import` statements by inlining the referenced files' top-level definitions.
  expandImports(program, options.sourcePath);
  /**
   * **嵌套 `fn name(...) {...}` 脱糖为闭包变量赋值 `name = fn(...) {...}`。**
   *
   * 此前 CLC 在 strict 预扫（scanNested，429 行）直接拒绝嵌套 fn——语料里
   * ~24 个文件因此编不过（dfs/backtracking/union-find 系 + closure 系）。
   * 而闭包机制（`compileClosure` + `sl_closure_callN`）对**函数表达式**本来就是
   * 支持的（`closure.seed` 的 `return fn(b){...}` 是 bootstrap P0 用例），
   * 分析侧对嵌套 fn 的闭包登记（analyzeNode 的 localClosures /
   * closureParamCounts / closureReturnTypes）也已存在——缺的只是把"声明形态"
   * 归一到"赋值形态"。
   *
   * 语义：捕获沿用闭包的**按值复制**（指针型捕获——数组/映射——内容变异
   * 正确，与解释器一致，覆盖 dfs 系的绝大多数用法）；标量捕获的**重新赋值**
   * 不回传外层（既有闭包限制，见闭包捕获的说明）——`closure_counter` 的
   * `count = count + 1` 在 CLC 下不回传，但该文件只被解释器断言（EXPECT
   * 仅 tests/seed/test-seed-runner.js 消费），无 CLC 侧回归。
   */
  const desugarNestedFns = (node: any, insideFn: boolean): any => {
    if (Array.isArray(node)) return node.map((s: any) => desugarNestedFns(s, insideFn));
    if (!node || typeof node !== 'object') return node;
    if (node.type === 'FunctionDef') {
      if (insideFn && node.name) {
        /**
         * 嵌套 fn 声明 → 闭包变量赋值 `name = fn(...) {...}`；函数体继续
         * 递归（更深层的嵌套 fn 同样脱糖）。
         */
        const fnExpr: any = { ...node, type: 'Function' };
        fnExpr.body = Array.isArray(fnExpr.body)
          ? fnExpr.body.map((e: any) => desugarNestedFns(e, true))
          : desugarNestedFns(fnExpr.body, true);
        return {
          type: 'Assignment',
          target: { type: 'Identifier', name: node.name },
          value: fnExpr,
        };
      }
      /**
       * 顶层函数：保持形态，体内以 insideFn=true 递归。
       */
      const out: any = { ...node };
      out.body = Array.isArray(node.body)
        ? node.body.map((e: any) => desugarNestedFns(e, true))
        : desugarNestedFns(node.body, true);
      for (const k of Object.keys(node)) {
        if (k === 'type' || k === 'body') continue;
        const v = node[k];
        if (Array.isArray(v)) out[k] = v.map((e: any) => desugarNestedFns(e, insideFn));
        else if (v && typeof v === 'object') out[k] = desugarNestedFns(v, insideFn);
      }
      return out;
    }
    /**
     * ⚠️ ClassDef **不特判**：方法由类机制编译（sl_Class_method 独立函数），
     * 若把 insideFn=true 传进类体，方法 FunctionDef 会被误转成闭包赋值、
     * 类整个被摧毁（实测 CLC class Field Types 0/3）。方法内的嵌套 fn 维持
     * scanNested 的原行为（不脱糖）。
     */
    const out: any = { ...node };
    for (const k of Object.keys(node)) {
      if (k === 'type') continue;
      const v = node[k];
      if (Array.isArray(v)) out[k] = v.map((e: any) => desugarNestedFns(e, insideFn));
      else if (v && typeof v === 'object') out[k] = desugarNestedFns(v, insideFn);
    }
    return out;
  };
  program.statements = desugarNestedFns(program.statements, false);
  if (options.verbose) options.acaeDiagnostics = true;
  const clcWarnings: string[] = [];
  /**
   * 类型推断的"未命中"记录（设 `SEED_CLC_TYPE_TRACE=1` 时输出）。
   *
   * 现状：`exprType` / `localExprType` 判不出来时**静默返回 `long long`**。
   * 这是本项目最大的缺陷来源 —— 已经修掉的 `listDir` 元素类型、`push` 元素类型、
   * `includes` 落到数组版，全是这个默认值的下游表现，且**都不报错、只给错值**。
   *
   * 这里**不动默认值**（改了会一次性推翻整个代码生成），而是先把"落点"变成可观测的：
   * 每次回退记一条，编译结束按 `种类:名字` 聚合输出。有了清单才知道该优先修哪几类，
   * 而不是继续一个个撞（实测全语料 94 个 build-fail 里约 63% 是类型不匹配）。
   *
   * 关闭时不记录，零开销。
   */
  const typeHoles = new Map<string, number>();
  const noteTypeHole = (kind: string, detail: string) => {
    if (!process.env.SEED_CLC_TYPE_TRACE) return;
    const key = `${kind}\t${detail}`;
    typeHoles.set(key, (typeHoles.get(key) || 0) + 1);
  };
  const acaeDiag: string[] = [];
  const { locals: topLocals, initExprs: topInitExprs, forInScopedVars: topForInScoped } = collectLocalVars(program.statements, [], new Set());
  for (const v of topForInScoped) topLocals.add(v);
  const memoizable = options.noMemo ? new Set<string>() : findMemoizableFunctions(program);

  /**
   * **拒绝**嵌套函数定义（`fn` 写在另一个函数体内）—— CLC 不支持这个特性。
   *
   * 为什么必须硬报错而不是忽略：后果不是"少个功能"，而是**静默生成错代码**。
   * 实测 `tests/seed/scenarios/scn_union_find.seed`（`fn dfs` 嵌在 `fn findCircleNum`
   * 里、`fn find` 嵌在 `fn accountsMerge` 里）有两种表现：
   *   ① 嵌套函数被整个丢掉 → 调用点仍生成 `sl_dfs(...)`，但该函数从未定义
   *      → gcc `implicit declaration of function 'sl_dfs'`；
   *   ② 名字与内置撞车时更隐蔽：`fn find(x)` 被丢掉后，`find(x)` 落到内置数组版
   *      `sl_arr_find(arr, undefined)` —— `undefined` 是个 C 标识符，
   *      于是 `error: 'undefined' undeclared`。
   * 与其吐出一份编不过的 C（再被编译器回退链吞掉），不如在这里说清楚原因。
   */
  const nestedFnNames: string[] = [];
  /** 被调用者是表达式（而非函数名）的调用点 —— 即柯里化/高阶调用 `f(x)(y)`。 */
  const indirectCallLines: string[] = [];
  (function scanNested(node: any, insideFn: boolean): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const x of node) scanNested(x, insideFn);
      return;
    }
    const n = node.type === 'Action' && node.target ? node.target : node;
    if (n.type === 'FunctionDef') {
      if (insideFn && n.name) nestedFnNames.push(n.name);
      scanNested(n.body, true);
      return;
    }
    /**
     * `f(x)(y)`：被调用者本身是 Call。
     *
     * CLC 表达不了"调用一个表达式求值出来的函数"，而 `cExpr` 的 Call 分支在拿不到
     * 被调用者名字时会**兜底成字面量 `unknown`**（见 `calleeObj?.name || … || 'unknown'`），
     * 于是生成 `sl_unknown(6)` —— 一个从未定义的符号。
     * 实测 `tests/seed/basic/closure_adder_chain.seed`（柯里化 `make(4)(5)(6)`）。
     */
    if ((n.type === 'Call' || n.type === 'FunctionCall') && n.callee) {
      const ct = n.callee.type;
      if (ct === 'Call' || ct === 'FunctionCall') {
        const inner = n.callee.callee;
        const innerName = inner?.name || inner?.property?.name || inner?.property || '?';
        indirectCallLines.push(`${innerName}(…)（第 ${n.line ?? n.loc?.line ?? '?'} 行）`);
      }
    }
    /**
     * 递归键必须同时覆盖**语句体**和**表达式字段** —— 只列语句键会漏掉
     * `result = make(4)(5)(6)` 这类"表达式在 Assignment.value 里"的情况
     * （实测：漏了 value 导致柯里化检测完全没触发）。
     */
    for (const k of [
      'body', 'thenBranch', 'then', 'elseBranch', 'else', 'alternate', 'consequent', 'block', 'statements',
      'callee', 'arguments', 'args', 'value', 'right', 'left', 'object', 'property', 'iterable',
      'condition', 'test', 'init', 'update', 'elements', 'properties', 'items', 'expr',
    ]) {
      scanNested(n[k], insideFn);
    }
  })(program.statements, false);
  if (indirectCallLines.length > 0) {
    const uniq = [...new Set(indirectCallLines)];
    throw new ClcCompileError([
      `CLC 不支持调用「函数返回的函数」（柯里化 / 高阶调用）：${uniq.slice(0, 6).join(', ')}` +
        `${uniq.length > 6 ? ` …共 ${uniq.length} 处` : ''}。` +
        '这类调用点会生成未定义的符号 `sl_unknown(...)`，请改写为显式中间变量。',
    ]);
  }
  if (nestedFnNames.length > 0) {
    const uniq = [...new Set(nestedFnNames)];
    throw new ClcCompileError([
      `CLC 不支持嵌套函数定义（fn 写在函数体内）：${uniq.slice(0, 8).join(', ')}` +
        `${uniq.length > 8 ? ` …共 ${uniq.length} 个` : ''}。` +
        '请把 fn 提到顶层 —— 否则调用点会生成未定义的符号，或与内置（如 find）撞名而静默变成数组操作。',
    ]);
  }


  // 当前正在生成的 for-in 循环变量 -> 元素类型（见 forInElemTypes 的说明）。
  const forInElemTypes = new Map<string, string>();
  /**
   * 函数名 -> (数组形参名 -> 元素类型)，来自**显式标注** `[T]`。
   *
   * 例：`fn scan(stmts: [any])` → `scan → { stmts: 'SlMap*' }`。
   * 供 for-in 选择正确的元素访问器（`.mval` 而不是 `sl_arr_get`）。
   *
   * 必须在函数顶部声明：它由 `analyzeFunctionTypes`（远早于下面那些类型集合的
   * 定义处执行）写入，声明放低了会踩 TDZ，异常被吞掉后表现为"标注完全没生效"。
   */
  const funcParamAnnotElemTypes = new Map<string, Map<string, string>>();

  const integerVars = new Set<string>();
  const floatVars = new Set<string>();
  const boolVars = new Set<string>();
  const stringVars = new Set<string>();
  const arrayVars = new Set<string>();
  const objectVars = new Set<string>();
  /** `set()` 构造的集合变量（对应 C 的 SlSet*）。 */
  const setVars = new Set<string>();
  const objectFields = new Map<string, Map<string, string>>();
  /**
   * **跨函数的字段类型提示**，键 `${变量名}_${字段名}`（与 `funcLocalVarTypes`
   * 里字段的存放形式一致）。
   *
   * 只记录**正向证据**：某处出现 `x.field == "字面量"` 这类字符串用法时，
   * 才登记为 `char*`。用于补上"某函数内没有该字段的字符串证据、于是字段被当整数"
   * 的缺口 —— 典型是 `pExpect` 里的 `if t.type != tp`：`tp` 是字符串（调用点传字面量
   * 推出来的），但 `t.type` 落成 `long long`，生成整数比较，解析器第一步就失败。
   */
  const fieldTypeHints = new Map<string, string>();

  /**
   * **顶层语句的嵌套成员链也要登记字段类型。**
   *
   * `scanAnyMember` 住在 `analyzeFunctionTypes` 里，只扫函数体；于是顶层的
   *   o = jsonParse(s)
   *   result = o.user.name          // o.user 是嵌套映射
   * 拿不到 `o_user → SlMap*`，编译后运行时 0xC0000005（实测 scn_json_pipeline）。
   * 必须**早于顶层变量类型登记**调用，否则 `sl_result` 仍被声明成 long long。
   *
   * 遇到函数/类定义就停，避免与函数内那条 pass 重复登记。
   */
  function scanTopLevelMemberChains(): void {
    const visit = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
      if (n.type === 'Member' && !n.computed && n.object?.type === 'Member' && !n.object.computed) {
        const key = memberChainKey(n.object);
        const base = memberChainBase(n.object);
        // 顶层扫描里 base 本来就是全局名，不需要 !topLocals.has(base) 那道护栏
        if (key && base && !fieldTypeHints.has(key)) fieldTypeHints.set(key, 'SlMap*');
      }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const ch = (n as any)[k];
        if (Array.isArray(ch)) ch.forEach(visit);
        else if (ch && typeof ch === 'object') visit(ch);
      }
    };
    for (const st of program.statements) visit(st);
  }
  scanTopLevelMemberChains();

  /**
   * **按字段名**收集的"字符串字段"证据（不同于 `fieldTypeHints` 的"对象名_字段名"键）。
   *
   * 用途：对象本身也是成员访问时（`s.init.type == "LetDecl"`），拿不到稳定的对象名，
   * 只能按字段名判定。实测 `gCollectVars` 里 `s.type` 被正确判成字符串，
   * 而 `s.init.type` 落成整数比较（`sl_to_int(...) == "LetDecl"` 恒假）——就是缺这一条。
   */
  const fieldNameHints = new Set<string>();
  /**
   * **按字段名的数组证据**（与 `fieldNameHints` 对称）。
   *
   * 只有数组能被 `for … in` 迭代，所以"该字段名出现在 for-in 的迭代对象里"
   * 就是它装数组的**结构性证据**。用途见 `scanAnyMember` 里注册处的说明。
   */
  const fieldArrayNameHints = new Set<string>();
  /**
   * `returnFieldsOf` 的缓存。
   *
   * **必须在这里（compileToC 顶部附近）声明**：`exprType` 在符号分析阶段
   * 就会被调用，而它可能间接走到 `returnFieldsOf`；声明放低了会踩 TDZ，
   * 表现为 `Cannot access 'returnedFieldsCache' before initialization`。
   */
  const returnedFieldsCache = new Map<string, Map<string, string> | undefined>();
  /**
   * 函数名 → `FunctionDef` 节点。
   *
   * 同样**必须早声明**：`returnFieldsOf` 会从 `exprType` 走到这里，
   * 而 `exprType` 在符号分析阶段就被调用了（踩过一次 TDZ）。
   */
  const functionDefNodes = new Map<string, any>();
  for (const s0 of program.statements as any[]) {
    if (s0.type === 'FunctionDef' && s0.name) functionDefNodes.set(s0.name, s0);
  }
  /**
   * **返回数组的内置函数** → 元素类型。
   *
   * `funcReturnArrayElemTypes` 只覆盖**用户函数**，内置函数一个都没有。
   * 后果（实测，TS 产物**段错误**的根因）：
   *   `argsList = args(argc, argv)` 的元素类型没被登记 → `argsList[i]` 走整数访问器
   *   `sl_arr_get(...)`（正确应是 `sl_arr_getval(...).sval`）→ 每个实参都变成 `0`
   *   → `sourcePath` 变成 0 → `sl_readFile(0)` → **0xC0000005**，空输入也崩。
   *
   * 只登记**运行时可以确认是字符串元素**的（见 `tools/clc/sl_runtime.h`）：
   * `sl_args` 推 `sl_str(strdup(argv[i]))`，`sl_str_split` / `sl_map_keys` 同样推 `sl_str(...)`。
   */
  const BUILTIN_ARRAY_ELEM_TYPES: Record<string, string> = {
    args: 'char*', split: 'char*', keys: 'char*', mapKeys: 'char*',
    /**
     * `listDir(p)` → `sl_listDir` 返回的每一项都是 `sl_str(name)`（字符串）。
     * 缺了这条，`items = listDir(p)` 的元素类型会退成 `long long`，
     * 索引读取走 `sl_arr_get`（i64 访问器）而不是 `sl_arr_getval` ——
     * 实测 `print(items[0])` 解释器得 `7-Zip`、CLC 原生得垃圾整数（指针低位）。
     */
    listDir: 'char*',
    /**
     * `setToArray(s)` → `sl_set_toArray` 返回**装箱**元素的 `SlArray*`。
     * 种子里集合装的都是名字/关键字（字符串），元素类型按 `char*`。
     * 缺了这条，`for v in setToArray(vars)` 会掉进"按整数迭代"的兜底：
     * 上界是**指针被当成整数**、循环变量是下标 —— 实测直接 0xC0000005。
     */
    setToArray: 'char*',
  };
  const funcParamTypes = new Map<string, string[]>();
  const funcReturnTypes = new Map<string, string>();
  const funcReturnArrayElemTypes = new Map<string, string>();
  const funcReturnFields = new Map<string, Map<string, string>>();
  const funcLocalVars = new Map<string, Set<string>>();
  const funcLocalVarTypes = new Map<string, Map<string, string>>();
  /**
   * **按函数的局部数组元素类型**（`名字 -> 元素类型`）。
   *
   * `analyzeFunctionTypes` 内部一直在算 `localArrayElementTypes`，但只用于
   * 推导 `funcReturnArrayElemTypes`，**代码生成阶段看不到**。于是
   * `arrayElemTypeOf` 只能退到全局 `funcLocalVarTypes` —— 而那张表存的是
   * **变量类型**（`'SlArray*'`），被当成**元素类型**返回。
   *
   * 实测（TS CLC 编 `clc_cli_full.seed`，`collectIntArraysInStmts`）：
   *   `sub = collectIntArraysInStmts(...)`，`for n in sub { push(found n) }`
   *   `arrayElemTypeOf('sub')` 返回 `'SlArray*'`（元素其实全是 `char*`），
   *   循环变量被声明成 `SlArray* sl_n = sl_arr_getval(sl_sub,_i).aval;`。
   */
  const funcLocalArrayElemTypes = new Map<string, Map<string, string>>();
  /**
   * **函数形参的数组元素类型**（`函数名 -> 形参名 -> 元素类型`），由调用点推断。
   *
   * 此前只有"类型标注"（`fn f(xs: [string])`）会登记元素类型，普通写法
   *   fn joinAll(words) { out = ""  for w in words { out = out + w } }
   *   joinAll(["a", "b"])
   * 里 `words` 只被推成 `SlArray*`，元素类型无从得知 → 循环变量被声明成
   * `long long`，`out + w` 生成 `sl_strcat(out, sl_itoa(w))`，输出一串数字；
   * 或者直接 gcc 报 `passing argument 2 of 'sl_strcat_inplace' makes pointer from integer`。
   */
  const funcParamElemTypes = new Map<string, Map<string, string>>();
  const classDefs = new Map<string, { properties: Map<string, string>; methods: Map<string, { params: string[]; returnType: string }>; superClass?: string }>();
  const instanceVars = new Map<string, string>();
  const macroDefs = new Map<string, { params: string[]; hasReturn: boolean }>();
  const runtimeFuncNames = new Set(['abs','sqrt','floor','ceil','round','pow','min','max','sin','cos','tan','log','exp','clamp','asin','acos','atan','atan2','log2','log10','random','sort','reverse','indexOf','includes','join','sum','avg','upper','lower','trim','replace','substring','split','charAt','startsWith','endsWith','repeat','toString','str','num','int','float','toFloat','parseInt','parseFloat','type','typeof','keys','values','has','time','PI','E','range','rangeRev','find','findIndex','every','some','forEach','flat','fill','strIndexOf','strIncludes','strLen','concat','unique','slice','pop','shift','push','reserve','withCapacity','len','map','filter','reduce','print','printf','mapSet','mapGet','mapHas','mapDelete','mapKeys','mapValues','mapEntries','mapSize','mapClear','mapForEach','setAdd','setHas','setDelete','setSize','setToArray','setClear','setForEach']);
  const userFuncRenames = new Map<string, string>();
  const userFuncNames = new Set<string>();
  let currentClassName: string | null = null;
  let currentFuncName: string | null = null;
  /**
   * **闭包体上下文**：compileClosure 生成闭包体时 currentFuncName 被置 null，
   * 体 内的调用点（含**自递归** `dfs(r+1, c)`）无法经 funcLocalVarTypes 判定
   * 被调用者是不是闭包变量——记录"本闭包捕获了哪些名字 + 外层函数名"，
   * 调用路径据此查外层的类型表，把 `sl_dfs(...)` 生成
   * `sl_closure_callN(_c->dfs, ...)`（捕获名改写后），而不是裸调用。
   */
  let currentClosureCaptured: Set<string> | null = null;
  let currentClosureOuterFn: string | null = null;
  /**
   * **对象字面量方法闭包的 this 绑定**（第三十二轮）：`{ insert: fn(val){ this.root
   * ... } }` 的 `this` 指向字面量自身（调用点 `obj.insert(5)` 的动态绑定在解释器
   * 里即如此）——闭包捕获字面量（SlMap*）进 ctx.self，`this.X` 走 map 读写。
   * 此前 this 按类实例编译成 `self->X`，非类上下文里 self 未声明
   * （实测 hell_suite_4 'self' undeclared ×10）。
   */
  let currentClosureSelfMap = false;
  /**
   * 闭包 ABI 类型按参数数分层（0-1 → SlClosure，2 → SlClosure2，3 → SlClosure3，
   * 4+ → SlClosure4）。⚠️ function 声明（提升）：exprType 在定点循环即调用。
   */
  function closureTypeForParams(pc: number): string {
    if (pc >= 4) return 'SlClosure4';
    if (pc === 3) return 'SlClosure3';
    if (pc === 2) return 'SlClosure2';
    return 'SlClosure';
  }
  function isClosureType(t: string | undefined): boolean {
    return !!t && t.startsWith('SlClosure');
  }
  let currentFuncParams: string[] = [];
  /**
   * 当前**词法上**包着这条语句的 `finally` 块（由内向外逆序无关，按栈序存）。
   *
   * 用途只有一个：`return` 必须先把挂起的 finally 跑完再返回。
   * C 里的 `return` 是直接跳函数出口，而 finally 是**拼在 try 块后面**的一段顺序代码，
   * 于是 `try { r = match v { 1 => { return 7 } ... } } finally { print("fin") }`
   * 在 CLC 下打印 `7` 而解释器打印 `fin`（实测 2026-11-16）。
   *
   * 语义顺序按 JS：先求返回值（存 `_ret`），再跑 finally（由内向外），最后 return。
   * 因此 finally 里改的变量**不会**影响已求出的返回值。
   */
  let activeFinallys: any[][] = [];
  let currentFuncInitExprs: Map<string, any> | null = null;
  const closureTypeVars = new Set<string>();
  const closureParamCounts = new Map<string, number>();
  const generatedWrappers = new Set<string>();
  const capturedTopVars = new Set<string>();
  const arrayElementTypes = new Map<string, string>();
  /**
   * 数组表达式 → 元素类型（给闭包形参当类型提示用）。
   *
   * `SlClosure.fn` 的形参固定是 `long long`，元素若是字符串 / 浮点 / 映射，
   * 就靠这个提示在闭包体内还原成 `(char*)sl_x_arg` 之类。缺少提示时形参被推成
   * `long long`，于是
   *   words.forEach(fn(w) { out = out + w })
   * 生成 `sl_strcat(out, sl_itoa(w))` —— 字符串被当整数打印（实测输出 18 位数字）。
   */
  const elemTypeOfArrayNode = (n: any): string => {
    if (!n) return 'long long';
    // 复用已有的 `arrayElemTypeOf`：它已经会查「本函数的参数标注」与
    // 「本函数的局部数组元素类型」，只用全局表的话，函数内 `nums.map(fn(x){…})`
    // 里 `x` 会被推成 long long（元素其实是字符串 → 输出一串数字）。
    if (n.type === 'Identifier') return arrayElemTypeOf(n.name);
    return 'long long';
  };
  /**
   * 映射变量的**值类型**（`m[k] = v` 里 v 的类型）。
   *
   * 为什么需要：读取路径 `m[k]` 以前**无条件**生成
   * `sl_to_int(sl_map_get(m, k, sl_int(0)))` —— 于是当值是字符串/数组/映射时，
   * 整条读取都被当整数处理。实测 `cache[key].timestamp`（值是映射）生成
   * `sl_map_get(sl_to_int(sl_map_get(...)), "timestamp", …)`，
   * 对一个映射调 `sl_to_int`，gcc 报 `makes pointer from integer`。
   * 这是**静默错值**类缺陷（值本身合法时也照样给错），比编译失败更危险。
   *
   * 对应 `arrayElementTypes`，填充点见分析阶段的索引赋值分支。
   */
  const mapValueTypes = new Map<string, string>();
  /** Top-level locals assigned from `arr[i]` where elements are class pointers (e.g. `mob = mobs[mi]`). */
  const topLocalClassPtrTypes = new Map<string, string>();
  const forInIterVars = new Set<string>();
  const noPreExtractVars = new Set<string>();
  const closureReturnTypes = new Map<string, string>();
  const funcReferencedTopVars = new Set<string>();
  const userFuncParamCounts = new Map<string, number>();
  for (const stmt of program.statements) {
    if (stmt.type === 'FunctionDef') {
      userFuncNames.add((stmt as any).name);
      userFuncParamCounts.set((stmt as any).name, ((stmt as any).params || []).length);
    }
  }
  let _closureId = 0;
  /** computeClosureTypes 的临时表键计数（见该函数注释） */
  let _clTypesCounter = 0;
  /** 脱糖闭包的调用点形参提示（名 → 逐位类型；只收 strong 级证据，冲突位 = long long） */
  const closureParamHints = new Map<string, string[]>();
  let destrCounter = 0;

  function ensureClosureWrapper(fnName: string, paramCount: number): string {
    const suffix = paramCount <= 1 ? '' : String(paramCount);
    const wrapperName = `_cl_wrap${suffix}_${fnName}`;
    if (generatedWrappers.has(wrapperName)) return wrapperName;
    generatedWrappers.add(wrapperName);
    if (paramCount <= 1) {
      funcDefs.push(`static long long ${wrapperName}(void* _ctx, long long _a0) { return sl_${fnName}(_a0); }`);
    } else if (paramCount === 2) {
      funcDefs.push(`static long long ${wrapperName}(void* _ctx, long long _a0, long long _a1) { return sl_${fnName}(_a0, _a1); }`);
    } else {
      const params = Array.from({ length: paramCount }, (_, i) => `long long _a${i}`).join(', ');
      const args = Array.from({ length: paramCount }, (_, i) => `_a${i}`).join(', ');
      funcDefs.push(`static long long ${wrapperName}(void* _ctx, ${params}) { return sl_${fnName}(${args}); }`);
    }
    return wrapperName;
  }

  function parentHasProperty(superClassName: string | undefined | null, propName: string): boolean {
    if (!superClassName) return false;
    const parentCls = classDefs.get(superClassName);
    if (!parentCls) return false;
    if (parentCls.properties.has(propName)) return true;
    return parentHasProperty(parentCls.superClass, propName);
  }

  /**
   * @param captureLocalsByRef
   *   「这个闭包**不会逃逸**」—— 只在作为数组方法回调（`map/filter/forEach/…`）时传 true。
   *   那种调用是同步的，回调在调用返回前就结束，所以把捕获的**函数局部变量**改成
   *   存指针（`_ctx.total = &sl_total`）是安全的，闭包体里的赋值才能写穿。
   *
   *   不能无条件这么做：闭包可能被返回 / 存进容器而活过栈帧，那时指针就悬空。
   *   而「嵌套 fn + 返回」本来就被严格预检拒掉（`validateStrictSupport`），
   *   所以只有这一条路需要显式标注。
   */
  /**
   * **闭包作用域化类型计算**（第二十九轮）：独立扫闭包体（赋值字面量 /
   * for-in 变量与元素 / push 元素），产出闭包自己的 varTypes / elemTypes 与
   * **返回类型**。retType 用临时表键注册 varTypes 后按 exprType 求值——
   * 此前分析期（analyzeFunctionTypes 的赋值形态登记）拿不到闭包返回类型
   * （compileClosure 在 codegen 期才 set），`t = makeTree(d)` 的 decl 落
   * long long 而调用结果带 (SlMap*) 强转 → 1 条 int/pointer 错/处。
   * ⚠️ function 声明（提升）：分析定点循环即调用。临时键用后即删。
   */
  function computeClosureTypes(fnNode: any, paramTypeHints: string[] = []): { varTypes: Map<string, string>; elemTypes: Map<string, string>; retType: string } {
    const params = fnNode.params || [];
    let rawBody = fnNode.body || [];
    if (rawBody.type === 'Block' || rawBody.type === 'BlockStatement') rawBody = rawBody.statements || [];
    const cbody: any[] = Array.isArray(rawBody) ? rawBody : (rawBody ? [rawBody] : []);
    const varTypes = new Map<string, string>();
    const elemTypes = new Map<string, string>();
    const cSetType = (n: string, t: string) => { if (n && !varTypes.has(n)) varTypes.set(n, t); };
    params.forEach((p: any, pi: number) => {
      const pn = typeof p === 'string' ? p : p.name;
      const hint = pi < paramTypeHints.length ? paramTypeHints[pi] : undefined;
      if (hint) cSetType(pn, hint);
    });
    const scan = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow' || n.type === 'FunctionDef') {
        if (n.type === 'FunctionDef' && n.name) cSetType(n.name, closureTypeForParams((n.params || []).length));
        return;
      }
      if (n.type === 'Assignment' || n.type === 'Assign' || n.type === 'VarDecl' || n.type === 'LetDecl') {
        const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
        const v = n.value || n.right || n.init;
        const tn = t?.name || (typeof t === 'string' ? t : null);
        if (tn && v) {
          const et = exprType(v);
          if (et && et !== 'long long') cSetType(tn, et);
          else if (v.type === 'ArrayLiteral' && (v.elements || []).length > 0) {
            const el = exprType(v.elements[0]);
            if (el !== 'long long' && !elemTypes.has(tn)) elemTypes.set(tn, el);
          }
        }
      }
      if (n.type === 'ForIn' && n.variable && n.iterable) {
        const itT = exprType(n.iterable);
        if (itT === 'SlArray*') {
          if (n.iterable.type === 'Identifier') cSetType(n.iterable.name, 'SlArray*');
          cSetType(n.variable, 'SlArray*');
          let el = 'long long';
          if (n.iterable.type === 'ArrayLiteral' && (n.iterable.elements || []).length > 0) el = exprType(n.iterable.elements[0]);
          else if (n.iterable.type === 'Identifier') {
            el = elemTypes.get(n.iterable.name) || arrayElementTypes.get(n.iterable.name) || 'long long';
          }
          if (el !== 'long long' && !elemTypes.has(n.variable)) elemTypes.set(n.variable, el);
        }
        else if (itT === 'SlMap*') {
          /** map 迭代产出键（字符串）——mapKeys 的既有序列 */
          if (n.iterable.type === 'Identifier') cSetType(n.iterable.name, 'SlMap*');
          cSetType(n.variable, 'char*');
        }
      }
      if ((n.type === 'Call' || n.type === 'FunctionCall') && (n.arguments || n.args || [])[0]?.type === 'Identifier') {
        const cn = n.callee?.name || '';
        const callArgs = n.arguments || n.args || [];
        const recv = callArgs[0].name;
        if (cn === 'push' && callArgs[1] && !elemTypes.has(recv)) {
          const el = exprType(callArgs[1]);
          if (el !== 'long long') elemTypes.set(recv, el);
        }
      }
      for (const k of Object.keys(n)) {
        if (k === 'type') continue;
        const ch = n[k];
        if (Array.isArray(ch)) ch.forEach(scan);
        else if (ch && typeof ch === 'object') scan(ch);
      }
    };
    cbody.forEach((s: any) => scan(s));
    const tmpKey = `_cltypes_${fnNode.name || 'anon'}_${_clTypesCounter++}`;
    funcLocalVarTypes.set(tmpKey, varTypes);
    const savedCfn = currentFuncName;
    currentFuncName = tmpKey;
    const savedClCap = currentClosureCaptured;
    const savedClOuter = currentClosureOuterFn;
    currentClosureCaptured = null;
    currentClosureOuterFn = null;
    let retType = 'long long';
    for (const s of cbody) {
      if ((s.type === 'Return' || s.type === 'ReturnStatement') && s.value) {
        const et = exprType(s.value);
        if (et !== 'long long') { retType = et; break; }
      }
    }
    currentFuncName = savedCfn;
    currentClosureCaptured = savedClCap;
    currentClosureOuterFn = savedClOuter;
    funcLocalVarTypes.delete(tmpKey);
    return { varTypes, elemTypes, retType };
  }

  function compileClosure(fnNode: any, isReduce: boolean = false, paramTypeHints: string[] = [], sourceArrayName: string = '', captureLocalsByRef: boolean = false, selfMapMode: boolean = false, selfExpr: string = ''): string {
    const cid = ++_closureId;
    /** 闭包体后面会把 currentClassName 清掉，先记下"这个闭包写在哪个类的方法里" */
    const thisClass = currentClassName;
    const params = fnNode.params || [];
    let rawBody = fnNode.body || [];
    if (rawBody.type === 'Block' || rawBody.type === 'BlockStatement') rawBody = rawBody.statements || [];
    const stmtTypes = new Set(['Return', 'ReturnStatement', 'VarDecl', 'LetDecl', 'IfStatement', 'If', 'WhileStatement', 'While', 'ForIn', 'For', 'ForStmt', 'ForStatement', 'Switch', 'SwitchStmt', 'Try', 'TryStmt', 'Throw', 'ThrowStmt', 'Break', 'Continue', 'Assignment', 'ClassDef', 'FunctionDef']);
    const isExprBody = !Array.isArray(rawBody) && !stmtTypes.has(rawBody.type);
    let body: any[];
    if (isExprBody) {
      body = [{ type: 'Return', value: rawBody }];
    } else {
      body = Array.isArray(rawBody) ? rawBody : [rawBody];
    }
    const fnName = fnNode.name || `_cl_${cid}`;
    const capturedVars = new Map<string, string>();

    const scanCaptured = (node: any, localScope: Set<string>) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Identifier' && node.name) {
        const n = node.name;
        if (!localScope.has(n) && !['print','len','push','reserve','withCapacity','pop','shift','map','filter','reduce','abs','sqrt','floor','ceil','round','pow','min','max','sin','cos','tan','log','exp','range','rangeRev','sort','reverse','indexOf','includes','join','sum','avg','upper','lower','trim','replace','substring','split','charAt','startsWith','endsWith','repeat','toString','str','num','int','float','toFloat','parseInt','parseFloat','type','typeof','keys','values','has','time','random','PI','E','clamp','slice','concat','unique','find','findIndex','every','some','forEach','flat','fill','strIndexOf','strIncludes','strLen','asin','acos','atan','atan2','log2','log10'].includes(n)) {
          const topLevel = topLocals.has(n) || stringVars.has(n) || arrayVars.has(n) || objectVars.has(n) || instanceVars.has(n) || objectFields.has(n);
          /**
           * **类方法体没有 `currentFuncInitExprs`**（那是普通 `fn` 那条路设的），
           * 方法局部量只记在 `funcLocalVarTypes` 里。此前闭包里引用方法局部量
           * （`fn make() { y = 7  return fn() { return y } }`）一律看不见 →
           * 生成 `sl_y` 未声明（实测 mcl1.seed）。
           */
          const methodLocals = currentFuncName ? funcLocalVarTypes.get(currentFuncName) : undefined;
          const funcLevel = (currentFuncInitExprs && currentFuncInitExprs.has(n))
            || (methodLocals && methodLocals.has(n));
          const paramLevel = currentFuncParams && currentFuncParams.includes(n);
          if (topLevel) { capturedVars.set(n, 'top'); capturedTopVars.add(n); }
          else if (funcLevel || paramLevel) capturedVars.set(n, 'local');
        }
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'loc' || key === 'range') continue;
        const child = node[key];
        if (Array.isArray(child)) {
          child.forEach((c: any) => scanCaptured(c, localScope));
        } else if (child && typeof child === 'object') {
          scanCaptured(child, localScope);
        }
      }
    };

    const paramNames: Set<string> = new Set<string>(params.map((p: any) => typeof p === 'string' ? p : p.name));
    const bodyLocalVars: Set<string> = new Set<string>();
    const parentScopeVars = new Set<string>();
    if (currentFuncInitExprs) {
      for (const k of currentFuncInitExprs.keys()) parentScopeVars.add(k);
    }
    {
      const methodLocals = currentFuncName ? funcLocalVarTypes.get(currentFuncName) : undefined;
      if (methodLocals) for (const k of methodLocals.keys()) parentScopeVars.add(k);
    }
    if (currentFuncParams) {
      for (const p of currentFuncParams) parentScopeVars.add(p);
    }
    /**
     * 「这个名字是**程序顶层**变量，不是闭包自己的局部」。
     *
     * 与 `scanCaptured` 里的 `topLevel` 判据同一集合 —— 那边早就按这个把
     * 顶层变量登记成捕获（`_c->x`），但**赋值**这条路上漏了：
     *
     *   s = 0
     *   nums.forEach(fn(x) { s = s + x })
     *
     * 闭包体里的 `s = s + x` 被 `scanBodyLocals` 当成"闭包自己的局部"（因为
     * 顶层作用域不是 `currentFuncInitExprs`），于是生成
     *   static long long sl_closure__cl_1_1(void* _ctx, long long sl_x) {
     *       long long sl_s = 0;      // ← 全新局部，外面的 sl_s 永远是 0
     *       sl_s += sl_x;
     * 与解释器（`Environment.assign` 沿作用域链找到顶层 `s` 并写穿）不一致。
     *
     * 这也正是审计里记的「闭包捕获是值复制，赋值不回传」的真因之一：
     * 捕获机制本身（`kind === 'top'` → ctx 里存指针）是好的，是压根没被登记为捕获。
     */
    const isProgramTopVar = (n: string): boolean =>
      topLocals.has(n) || stringVars.has(n) || arrayVars.has(n)
      || objectVars.has(n) || instanceVars.has(n) || objectFields.has(n);
    const isFreeName = (tname: string): boolean =>
      !parentScopeVars.has(tname) && !paramNames.has(tname) && !isProgramTopVar(tname);
    const scanBodyLocals = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if ((node.type === 'Assignment' || node.type === 'VarDecl') && node.target?.name) {
        const tname = node.target.name;
        if (isFreeName(tname)) {
          bodyLocalVars.add(tname);
        }
      }
      if (node.type === 'For' || node.type === 'ForStmt' || node.type === 'ForStatement') {
        if (node.init?.target?.name) {
          const tname = node.init.target.name;
          if (isFreeName(tname)) {
            bodyLocalVars.add(tname);
          }
        }
      }
      if (node.type === 'ForIn' && node.variable) {
        if (isFreeName(node.variable)) {
          bodyLocalVars.add(node.variable);
        }
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'loc' || key === 'range') continue;
        const child = node[key];
        /**
         * **不进闭包体**（与 collectLocalVars / analyzeNode 的沙箱同一语义）：
         * 嵌套闭包（Function/Arrow 表达式）的局部量不是本闭包的 bodyLocalVars。
         */
        if (child && typeof child === 'object'
            && ((child as any).type === 'Function' || (child as any).type === 'ArrowFunction' || (child as any).type === 'Arrow')) {
          continue;
        }
        if (Array.isArray(child)) child.forEach((c: any) => scanBodyLocals(c));
        else if (child && typeof child === 'object') scanBodyLocals(child);
      }
    };
    body.forEach((s: any) => scanBodyLocals(s));
    const allLocal: Set<string> = new Set([...paramNames, ...bodyLocalVars]);
    body.forEach((s: any) => scanCaptured(s, allLocal));

    /**
     * **闭包体里用 `this`**：C 里 `this` 就是方法形参 `self`，而闭包函数是独立函数，
     * 没有 `self` 形参 → `'self' undeclared`（实测 `fn make() { return fn() { return this.x } }`）。
     * 把 `self` 当成一个捕获字段放进 ctx（类实例是堆对象，值复制即可，不悬空）。
     */
    const usesThis = (node: any): boolean => {
      if (!node || typeof node !== 'object') return false;
      if (node.type === 'ThisExpression' || node.type === 'This'
          || (node.type === 'Identifier' && node.name === 'this')) return true;
      for (const k of Object.keys(node)) {
        if (k === 'type' || k === 'loc' || k === 'range') continue;
        const v = (node as any)[k];
        if (Array.isArray(v)) { if (v.some(usesThis)) return true; }
        else if (v && typeof v === 'object' && usesThis(v)) return true;
      }
      return false;
    };
    const captureThis = !!thisClass && body.some(usesThis);
    /**
     * **对象字面量方法闭包**（selfMapMode）：`this` 绑定字面量自身——
     * ctx 字段 `SlMap* self`、init `_ctx.self = ${selfExpr}`（字面量构建期
     * 指针已有效，后续 map_set 填充对闭包可见）。类路径（captureThis）不变。
     */
    const selfMapUsed = selfMapMode && body.some(usesThis);

    /**
     * **闭包体作用域化类型分析**（第二十五/二十九轮）：外层泄漏沙箱化后，
     * 闭包自己的局部量没有类型结论——computeClosureTypes 独立扫闭包体并
     * 产出 varTypes / elemTypes / retType，登记进 funcLocalVarTypes[fnName] /
     * funcLocalArrayElemTypes[fnName]，body codegen 期 `currentFuncName =
     * fnName` 让既有查表机制（"本函数自己的局部类型优先"）自动命中。
     * ctx 字段类型也按本表细化（外层结论是 long long 默认时）。
     */
    const ctInfo = computeClosureTypes(fnNode, paramTypeHints);
    const closureVarTypes = ctInfo.varTypes;
    const closureElemTypes = ctInfo.elemTypes;
    funcLocalVarTypes.set(fnName, closureVarTypes);
    funcLocalArrayElemTypes.set(fnName, new Map(closureElemTypes));

    const ctxStructName = `SlCtx_${fnName}_${cid}`;
    const ctxFields: string[] = [];
    if (captureThis) ctxFields.push(`    Sl${thisClass}* self;`);
    else if (selfMapUsed) ctxFields.push('    SlMap* self;');
    /** local 捕获是否按引用（只有不逃逸的数组回调才允许） */
    const localByRef = (kind: string): boolean => kind === 'top' || captureLocalsByRef;
    for (const [v, kind] of capturedVars) {
      let vt = varType(v);
      if ((vt === 'long long' || !vt) && closureVarTypes.has(v)) vt = closureVarTypes.get(v)!;
      if (localByRef(kind)) {
        ctxFields.push(`    ${vt}* ${v};`);
      } else {
        ctxFields.push(`    ${vt} ${v};`);
      }
    }

    if (ctxFields.length > 0) {
      funcDefs.push(`typedef struct {\n${ctxFields.join('\n')}\n} ${ctxStructName};`);
    }

    const closureFnName = `sl_closure_${fnName}_${cid}`;
    /**
     * `SlClosure.fn` 的固定形状是 `long long (*)(void*, long long)`，`SlClosure2.fn2`
     * 是 `long long (*)(void*, long long, long long)` —— 调用统经 `sl_closure_call0/1/2`。
     * 所以**零参数闭包也必须留一个 `long long` 形参**占位，否则
     *   static long long sl_closure__cl_1_1(void* _ctx) { … }
     * 赋给 `.fn` 时 gcc 报 incompatible pointer type（实测 makeCounter 形态）。
     */
    const closureParams = ['void* _ctx'];
    if (params.length === 0) closureParams.push('long long _unused_arg');
    const closureParamTypes: string[] = [];
    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      const pidx = params.indexOf(p);
      const pt = (pidx < paramTypeHints.length && paramTypeHints[pidx])
        ? paramTypeHints[pidx]
        : (closureParamHints.get(fnNode.name)?.[pidx] || closureVarTypes.get(pname) || varType(pname));
      closureParamTypes.push(pt);
      if (pt !== 'long long') {
        closureParams.push(`long long sl_${pname}_arg`);
      } else {
        closureParams.push(`long long sl_${pname}`);
      }
    }

    const savedFuncInitExprs2 = currentFuncInitExprs;
    const savedVarInited2 = new Set(varInitedInDecl);
    const savedClsName2: string | null = currentClassName;
    currentClassName = null;
    varInitedInDecl.clear();

    const savedStringVars = new Set(stringVars);
    const savedArrayVars = new Set(arrayVars);
    const savedObjectVars = new Set(objectVars);
    const savedFloatVars = new Set(floatVars);
    const savedIntegerVars = new Set(integerVars);
    const savedFuncName = currentFuncName;
    const savedFuncParams = currentFuncParams ? [...currentFuncParams] : [];
    const savedObjectFields = new Map(objectFields);
    const savedForInIterVars = new Set(forInIterVars);
    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      forInIterVars.delete(pname);
      noPreExtractVars.add(pname);
    }
    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      const pidx = params.indexOf(p);
      const pt = (pidx < paramTypeHints.length && paramTypeHints[pidx]) ? paramTypeHints[pidx] : varType(pname);
      if (pt === 'char*') { stringVars.add(pname); integerVars.delete(pname); }
      else if (pt === 'SlArray*') { arrayVars.add(pname); integerVars.delete(pname); }
      else if (pt === 'SlMap*') {
        objectVars.add(pname); integerVars.delete(pname);
        if (sourceArrayName && objectFields.has(sourceArrayName)) {
          objectFields.set(pname, objectFields.get(sourceArrayName)!);
        }
      }
      else if (pt === 'double') { floatVars.add(pname); integerVars.delete(pname); }
    }
    for (const [v, _kind] of capturedVars) {
      const vt = varType(v);
      if (vt === 'char*') { stringVars.add(v); integerVars.delete(v); }
      else if (vt === 'SlArray*') { arrayVars.add(v); integerVars.delete(v); }
      else if (vt === 'SlMap*') { objectVars.add(v); integerVars.delete(v); }
      else if (vt === 'double') { floatVars.add(v); integerVars.delete(v); }
    }
    /**
     * body codegen 期 `currentFuncName = fnName`：varType / exprType /
     * arrayElemTypeOf 经"本函数自己的局部类型优先"查到闭包自己的表
     * （closureVarTypes / closureElemTypes，见上面的作用域化分析）。
     * 捕获变量不在表里 → 落全局集合（与外层一致）。
     */
    currentFuncName = fnName;
    currentFuncParams = [];
    const savedClosureCaptured = currentClosureCaptured;
    const savedClosureOuterFn = currentClosureOuterFn;
    currentClosureCaptured = new Set([...capturedVars.keys()]);
    currentClosureOuterFn = savedFuncName;
    const savedClosureSelfMap = currentClosureSelfMap;
    currentClosureSelfMap = selfMapUsed;

    const bodyCode = withoutPendingFinally(() => body.map((s: any) => {
      return cStmt(s, 1);
    }).join('\n'));

    /**
     * **闭包体自己的局部变量必须声明。**
     *
     * `compileClosure` 只把 `bodyCode` 拼进去，**从来没有声明过局部变量** ——
     * 普通 `fn` 那条路（`case 'FunctionDef'`）有 `localVarDecls`，闭包这条路漏了。
     * 被闭包捕获的变量会被改写成 `_c->x`（见下面的 replace），但**没被捕获的**局部
     * （只在闭包体里赋值的那种）就成了"用了但没声明"。
     *
     * 实测（TS CLC 编 `tests/seed/scenarios/*.seed`）：这是语料最大的单一错误类 ——
     * 215 个文件里 56 个报 `'X' undeclared (first use in this function)`、
     * 45 个报同一类（带 "did you mean"），合计约一半文件卡在这里，例如
     *   `sl_BloomFilter_hash1(…) { sl_hash = 0; sl_chars = sl_str_split(…); … }`
     *   `sl_left = 0; sl_right = sl_arr_len(_c->nums) - 1;`（`_c` = 闭包上下文）
     *
     * 必须在**恢复外层类型集合之前**算（下面第 585 行起会 restore），
     * 否则 `varType` 拿到的是外层的结论。
     */
    const closureDecls: string[] = [];
    for (const v of bodyLocalVars) {
      if (paramNames.has(v)) continue;
      if (capturedVars.has(v)) continue;   // 会被改写成 `_c->v`
      const vt = varType(v);
      if (isClosureType(vt)) {
        closureDecls.push(`    ${vt} sl_${v};`);
      } else {
        closureDecls.push(`    ${vt} sl_${v} = 0;`);
      }
    }

    let returnType = ctInfo.retType;

    stringVars.clear(); for (const v of savedStringVars) stringVars.add(v);
    arrayVars.clear(); for (const v of savedArrayVars) arrayVars.add(v);
    objectVars.clear(); for (const v of savedObjectVars) objectVars.add(v);
    floatVars.clear(); for (const v of savedFloatVars) floatVars.add(v);
    integerVars.clear(); for (const v of savedIntegerVars) integerVars.add(v);
    objectFields.clear(); for (const [k, v] of savedObjectFields) objectFields.set(k, v);
    forInIterVars.clear(); for (const v of savedForInIterVars) forInIterVars.add(v);
    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      noPreExtractVars.delete(pname);
    }
    currentFuncName = savedFuncName;
    currentFuncParams = savedFuncParams;
    currentClosureCaptured = savedClosureCaptured;
    currentClosureOuterFn = savedClosureOuterFn;
    currentClosureSelfMap = savedClosureSelfMap;

    const hasReturn = body.some((s: any) => s.type === 'Return' || s.type === 'ReturnStatement');
    const footer = hasReturn ? '' : '\n    return 0;';

    varInitedInDecl.clear();
    for (const v of savedVarInited2) varInitedInDecl.add(v);
    currentFuncInitExprs = savedFuncInitExprs2;
    currentClassName = savedClsName2;

    let bodyWithCtx = bodyCode;

    const paramCastLines: string[] = [];
    for (let i = 0; i < params.length; i++) {
      const pname = typeof params[i] === 'string' ? params[i] : params[i].name;
      const pt = closureParamTypes[i] || 'long long';
      if (pt !== 'long long') {
        /**
         * 闭包形参统一是 `long long`（`SlClosure.fn` 的固定形状），这里按提示类型还原。
         *
         * 指针（`char*` / `SlArray*` / `SlMap*` / `Sl<Class>*`）是位级还原，正确；
         * **浮点是数值转换 —— 小数会被截断**（`1.5` 传进来已是 `1`）。
         *
         * 试过改成位级传真（`sl_dbl_bits` + 运行时 `sl_arr_arg_bits`），但对齐不了
         * 全部调用点：`reduce` / `map` 是内联展开、直接把 C 表达式塞进 `.fn(...)`，
         * 不走统一转型，于是 `_acc` 这类真实 double 被位解释成天文数字 ——
         * 实测把原本"截断但仍能算"的 30 变成 0。宁可保留截断，也不要引入错值。
         * 要彻底修需要把闭包 ABI 改成逐形参签名，属独立课题。
         */
        paramCastLines.push(`    ${pt} sl_${pname} = (${pt})sl_${pname}_arg;`);
      }
    }
    if (paramCastLines.length > 0) {
      bodyWithCtx = paramCastLines.join('\n') + '\n' + bodyWithCtx;
    }
    if (closureDecls.length > 0) {
      bodyWithCtx = closureDecls.join('\n') + '\n' + bodyWithCtx;
    }

    if (ctxFields.length > 0) {
      bodyWithCtx = `    ${ctxStructName}* _c = (${ctxStructName}*)_ctx;\n` + bodyWithCtx;
      if (captureThis) bodyWithCtx = bodyWithCtx.replace(/\bself\b/g, '_c->self');
      for (const [v, kind] of capturedVars) {
        const access = localByRef(kind) ? `(*_c->${v})` : `_c->${v}`;
        bodyWithCtx = bodyWithCtx.replace(new RegExp(`(long long |char\\* |double |SlArray\\* |SlMap\\* )sl_${v} = `, 'g'), `${access} = `);
        bodyWithCtx = bodyWithCtx.replace(new RegExp(`(long long |char\\* |double |SlArray\\* |SlMap\\* )sl_${v};`, 'g'), `/* captured: ${v} */;`);
        bodyWithCtx = bodyWithCtx.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), access);
      }
    }

    if (returnType !== 'long long') {
      bodyWithCtx = bodyWithCtx.replace(/return ([^;]+);/g, (match: string, expr: string) => {
        if (expr.trim().startsWith('(long long)')) return match;
        return `return (long long)(${expr});`;
      });
    }

    if (fnNode.name && returnType !== 'long long') {
      closureReturnTypes.set(fnNode.name, returnType);
    }

    funcDefs.push(`static long long ${closureFnName}(${closureParams.join(', ')}) {\n${bodyWithCtx}${footer}\n}`);

    const useClosure2 = isReduce || params.length >= 2;
    if (useClosure2) {
      /**
       * ABI 分层（第二十五轮）：结构体类型与 fn 字段按**参数数**选型——
       * 此前一律 SlClosure2，3/4 参闭包的 fn 签名不匹配
       * （initialization of 'long long (*)(void*, ll, ll)' from incompatible
       * 'long long (*)(void*, ll, ll, ll)'，实测 backtracking 的 isSafe）。 */
      const abiType = isReduce ? 'SlClosure2' : closureTypeForParams(params.length);
      const fnField = abiType === 'SlClosure' ? 'fn'
        : abiType === 'SlClosure2' ? 'fn2'
        : abiType === 'SlClosure3' ? 'fn3' : 'fn4';
      if (ctxFields.length > 0) {
        const initFields: string[] = [];
        if (captureThis) initFields.push('    _ctx.self = self;');
      else if (selfMapUsed) initFields.push('    _ctx.self = ' + selfExpr + ';');
        else if (selfMapUsed) initFields.push('    _ctx.self = ' + selfExpr + ';');
        for (const [v, kind] of capturedVars) {
          if (localByRef(kind)) {
            initFields.push(`    _ctx.${v} = &sl_${v};`);
          } else {
            initFields.push(`    _ctx.${v} = sl_${v};`);
          }
        }
        return `({ ${ctxStructName} _ctx = {0}; \n${initFields.join('\n')}\n    ${ctxStructName}* _hp = (${ctxStructName}*)malloc(sizeof(${ctxStructName})); memcpy(_hp, &_ctx, sizeof(${ctxStructName})); (${abiType}){ .${fnField} = ${closureFnName}, .ctx = _hp }; })`;
      }
      return `(${abiType}){ .${fnField} = ${closureFnName}, .ctx = NULL }`;
    }

    if (ctxFields.length > 0) {
      const initFields: string[] = [];
      if (captureThis) initFields.push('    _ctx.self = self;');
      else if (selfMapUsed) initFields.push('    _ctx.self = ' + selfExpr + ';');
      for (const [v, kind] of capturedVars) {
        if (localByRef(kind)) {
          initFields.push(`    _ctx.${v} = &sl_${v};`);
        } else {
          initFields.push(`    _ctx.${v} = sl_${v};`);
        }
      }
      return `({ ${ctxStructName} _ctx = {0}; \n${initFields.join('\n')}\n    ${ctxStructName}* _hp = (${ctxStructName}*)malloc(sizeof(${ctxStructName})); memcpy(_hp, &_ctx, sizeof(${ctxStructName})); (SlClosure){ .fn = ${closureFnName}, .ctx = _hp }; })`;
    }

    return `(SlClosure){ .fn = ${closureFnName}, .ctx = NULL }`;
  }

  /**
   * 模式**条件**的 C 代码。`matchType` 是 `matchVar` 的 C 类型：
   * `long long` / `double` / `char*` / `SlArray*` / `SlMap*`。
   *
   * 修复（2026-11-16）：
   *   1. `rest` 模式（`[a, ...rest]`）的长度条件必须是 `>=`，原来写死 `==`，
   *      于是 `[a, ...rest]` 永远匹配不上（静默落到 `_` 分支）。
   *   2. 嵌套模式（`[[p, q]]`、`{q: {x}}`）原来**完全不生成内层条件**，绑定阶段
   *      拿到的是野指针（`sl_arr_get` 的第一参数被塞了整数）—— 生成非法 C。
   *      现在先判运行时 type tag，再递归判内层。
   */
  function compileMatchPattern(pattern: any, matchVar: string, matchType: string): string {
    if (!pattern) return '1';
    switch (pattern.kind) {
      case 'wildcard':
        return '1';
      case 'literal':
        if (matchType === 'char*') return `strcmp(${matchVar}, ${JSON.stringify(pattern.value)}) == 0`;
        return `${matchVar} == ${pattern.value}`;
      case 'identifier':
        return '1';
      case 'range':
        return `${matchVar} >= ${pattern.start} && ${matchVar} <= ${pattern.end}`;
      case 'or':
        return (pattern.patterns || []).map((p: any) => `(${compileMatchPattern(p, matchVar, matchType)})`).join(' || ');
      case 'type': {
        /**
         * 修复（2026-11-16）：原来只认 `string`/`str` 与 `number`/`num` 四个名字，
         * `n is int` 里的 `int` 落到最后的 `return '1'` —— **条件恒真**，于是
         * `n is int` 会抢走它前面/后面的所有分支。实测：
         *   v = "hi"; match v { n is int => "int"  s is string => "str" }
         * 两个分支的条件都编成 `if (1)`，永远命中第一个。
         * 现在按别名集合判定；未知类型名仍返回 '1'（与解释器的宽松一致）。
         */
        const tn = String(pattern.typeName || '').toLowerCase();
        const numeric = ['int', 'integer', 'number', 'num', 'long', 'float', 'double', 'i32', 'i64', 'f64', 'bool', 'boolean'];
        const stringy = ['string', 'str', 'text', 'char'];
        if (stringy.includes(tn)) return matchType === 'char*' ? '1' : '0';
        if (numeric.includes(tn)) return (matchType === 'long long' || matchType === 'double' || matchType === 'bool') ? '1' : '0';
        if (tn === 'array' || tn === 'list') return matchType === 'SlArray*' ? '1' : '0';
        if (tn === 'object' || tn === 'map' || tn === 'dict') return matchType === 'SlMap*' ? '1' : '0';
        return '1';
      }
      case 'array': {
        const elems = pattern.elements || [];
        // rest 模式只要长度不短于固定元素个数即可；没有 rest 时必须精确相等。
        const conds: string[] = [`${matchVar}->len ${pattern.rest ? '>=' : '=='} ${elems.length}`];
        for (let i = 0; i < elems.length; i++) {
          const elemPattern = elems[i];
          if (elemPattern.kind === 'literal') {
            conds.push(`sl_arr_get(${matchVar}, ${i}) == ${elemPattern.value}`);
          } else if (elemPattern.kind === 'range') {
            conds.push(`sl_arr_get(${matchVar}, ${i}) >= ${elemPattern.start} && sl_arr_get(${matchVar}, ${i}) <= ${elemPattern.end}`);
          } else if (elemPattern.kind === 'array' || elemPattern.kind === 'object') {
            const asValue = `sl_arr_getval(${matchVar}, ${i})`;
            const isArr = elemPattern.kind === 'array';
            conds.push(`${asValue}.type == ${isArr ? 'SL_ARR' : 'SL_MAP'}`);
            conds.push(compileMatchPattern(elemPattern, `${asValue}.${isArr ? 'aval' : 'mval'}`, isArr ? 'SlArray*' : 'SlMap*'));
          }
        }
        return conds.join(' && ');
      }
      case 'object': {
        const props = pattern.properties || [];
        const conds: string[] = [];
        for (const p of props) {
          const key = p.key;
          const asValue = `sl_map_get(${matchVar}, "${key}", sl_int(0))`;
          if (p.pattern?.kind === 'literal') {
            conds.push(`sl_map_has(${matchVar}, "${key}") && sl_to_int(${asValue}) == ${p.pattern.value}`);
          } else {
            conds.push(`sl_map_has(${matchVar}, "${key}")`);
            // 嵌套子容器：先判 type tag 再递归，否则绑定阶段拿野指针。
            if (p.pattern?.kind === 'array' || p.pattern?.kind === 'object') {
              const isArr = p.pattern.kind === 'array';
              conds.push(`${asValue}.type == ${isArr ? 'SL_ARR' : 'SL_MAP'}`);
              conds.push(compileMatchPattern(p.pattern, `${asValue}.${isArr ? 'aval' : 'mval'}`, isArr ? 'SlArray*' : 'SlMap*'));
            }
          }
        }
        return conds.length > 0 ? conds.join(' && ') : '1';
      }
      default:
        return '1';
    }
  }

  /**
   * 模式**绑定**的 C 代码。
   *
   * 修复（2026-11-16）：`matchType` 这个参数以前**在函数体里一次都没用到** ——
   * 所有绑定都写死成 `long long`，于是：
   *   - `s is string` 把 `char*` 塞进 `long long`，后续 `strlen` 直接拿到错值；
   *   - 嵌套解构 `[[p, q]]` 把 `SlArray*` 当整数传给 `sl_arr_get`，gcc 报
   *     "passing argument 1 makes pointer from integer"。
   * 现在按 `matchType` 声明绑定变量，子容器用 `sl_arr_getval(...).aval` /
   * `sl_map_get(...).mval` 取出，与 `compileMatchPattern` 的类型检查配套。
   */
  function generateMatchBindingCode(pattern: any, matchVar: string, matchType: string): string {
    if (!pattern) return '';
    const parts: string[] = [];
    const cTypeOf = (t: string) => (t === 'char*' ? 'char*'
      : t === 'SlArray*' ? 'SlArray*'
        : t === 'SlMap*' ? 'SlMap*'
          : t === 'double' ? 'double'
            : 'long long');
    switch (pattern.kind) {
      case 'identifier':
        parts.push(`${cTypeOf(matchType)} sl_${pattern.name} = ${matchVar};`);
        break;
      case 'or':
        for (const p of (pattern.patterns || [])) {
          parts.push(generateMatchBindingCode(p, matchVar, matchType));
        }
        break;
      case 'type': {
        const tn = String(pattern.typeName || '').toLowerCase();
        const sub = ['string', 'str', 'text', 'char'].includes(tn) ? 'char*'
          : ['array', 'list'].includes(tn) ? 'SlArray*'
            : ['object', 'map', 'dict'].includes(tn) ? 'SlMap*'
              : ['int', 'integer', 'number', 'num', 'long', 'float', 'double', 'i32', 'i64', 'f64', 'bool', 'boolean'].includes(tn) ? 'long long'
                : matchType;
        /**
         * 条件侧已经按编译期类型判定了这个分支是否可能命中。**类型不符的分支
         * 永远不执行**，此时如果照旧生成绑定，会把 `const char*` 赋给
         * `long long`（或反过来），gcc 直接拒绝整份 C：
         *   `n is int`（被匹配值是 char*）→ `long long sl_n = _match_1;`
         *   → error: initialization of 'long long int' from 'const char *'
         * 所以恒假分支干脆不生成绑定。
         */
        if (compileMatchPattern(pattern, matchVar, matchType) === '0') break;
        parts.push(generateMatchBindingCode(pattern.pattern, matchVar, sub));
        break;
      }
      case 'array': {
        const elems = pattern.elements || [];
        for (let i = 0; i < elems.length; i++) {
          const elemPattern = elems[i];
          const asValue = `sl_arr_getval(${matchVar}, ${i})`;
          if (elemPattern.kind === 'identifier') {
            parts.push(`long long sl_${elemPattern.name} = sl_to_int(${asValue});`);
          } else if (elemPattern.kind === 'literal' || elemPattern.kind === 'range' || elemPattern.kind === 'wildcard') {
            // 条件已在 compileMatchPattern 里判定，这里无需绑定
          } else if (elemPattern.kind === 'array') {
            parts.push(generateMatchBindingCode(elemPattern, `${asValue}.aval`, 'SlArray*'));
          } else if (elemPattern.kind === 'object') {
            parts.push(generateMatchBindingCode(elemPattern, `${asValue}.mval`, 'SlMap*'));
          } else {
            parts.push(generateMatchBindingCode(elemPattern, `sl_to_int(${asValue})`, 'long long'));
          }
        }
        if (pattern.rest) {
          parts.push(`SlArray* sl_${pattern.rest} = sl_arr_slice(${matchVar}, ${elems.length}, ${matchVar}->len);`);
        }
        break;
      }
      case 'object': {
        const props = pattern.properties || [];
        for (const p of props) {
          const key = p.key;
          const asValue = `sl_map_get(${matchVar}, "${key}", sl_int(0))`;
          if (p.pattern?.kind === 'identifier') {
            parts.push(`long long sl_${p.pattern.name} = sl_to_int(${asValue});`);
          } else if (p.pattern?.kind === 'literal' || p.pattern?.kind === 'wildcard') {
            // no binding needed
          } else if (p.pattern?.kind === 'array') {
            parts.push(generateMatchBindingCode(p.pattern, `${asValue}.aval`, 'SlArray*'));
          } else if (p.pattern?.kind === 'object') {
            parts.push(generateMatchBindingCode(p.pattern, `${asValue}.mval`, 'SlMap*'));
          } else {
            parts.push(generateMatchBindingCode(p.pattern, `sl_to_int(${asValue})`, 'long long'));
          }
        }
        break;
      }
    }
    return parts.join(' ');
  }

  function generateSuperInitCall(superCall: any, className: string): string {
    const cls = classDefs.get(className);
    if (!cls?.superClass) return '';
    const parentClassName = cls.superClass;
    const parentCls = classDefs.get(parentClassName);
    if (!parentCls) return '';
    const args = (superCall.args || []).map((a: any) => cExpr(a));
    const parentInitParams = parentCls.methods.get('init')?.params || [];
    const argList = parentInitParams.length > 0 ? args.join(', ') : '';
    return `    sl_${parentClassName}_new_into(&self->_super${argList ? ', ' + argList : ''});`;
  }

  function boxFnForType(t: string): string {
    if (t === 'char*') return 'sl_str';
    if (t === 'SlArray*') return 'sl_box_arr';
    if (t === 'SlMap*') return 'sl_map';
    if (t === 'double') return 'sl_dbl';
    return 'sl_int';
  }

  /**
   * **字段读取时的映射对象表达式**：对象静态类型常被推错
   * （自举产物里 `isIntExpr(expr)` 的 `expr` 是 `char*`、实际却是映射），
   * 各条生成路径必须统一补 `SlMap*` 强转，否则同一变量在比较路径能用、
   * 在赋值路径又编不过（实测 clc.seed 剩余 27 条 `sl_map_get` pointer-from-integer）。
   *
   * 有正向字段提示（`x.type == "字面量"` / `includes(x.value, "…")` 等）时才补，
   * 没有证据时原样返回，避免把真正的字符串对象误当映射。
   */
  function mapObjectForField(objNode: any, propName: string): string {
    const raw = cExpr(objNode);
    const ot = exprType(objNode);
    if (ot === 'SlMap*') return raw;
    const objName = objNode?.type === 'Identifier' ? objNode.name : '';
    const hint = objName && propName ? fieldTypeHints.get(`${objName}_${propName}`) : undefined;
    // for-in 的迭代对象字段：字段本身是数组，说明它一定来自某个对象（=映射）的字段
    const isArrayField = !!propName && fieldArrayNameHints.has(propName);
    /**
     * 同一个对象变量上**任何**字段有正向提示，就说明它是映射 —— 布尔字段
     * （`expr.computed`）没有自己的类型提示，但 `expr.type` / `expr.value` 有，
     * 取值路径必须和那些字段一致地补强转，否则同一变量一半能编过一半编不过。
     */
    const hasAnyFieldHint = objName && [...fieldTypeHints.keys()].some(k => k.startsWith(`${objName}_`));
        if ((hint && hint !== 'long long') || isArrayField || ot === 'long long'
        || (ot === 'char*' && hasAnyFieldHint)) return `(SlMap*)${raw}`;
    return raw;
  }

  function getContainerRawExpr(argExpr: any): string | null {
    if (argExpr?.type === 'Call' && argExpr.callee?.type === 'Member') {
      const mp = typeof argExpr.callee.property === 'string' ? argExpr.callee.property : (argExpr.callee.property?.name || '');
      if (mp === 'get' && exprType(argExpr.callee.object) === 'SlMap*') {
        const objE = cExpr(argExpr.callee.object);
        const gArgs = (argExpr.arguments || argExpr.args || []).map((a: any) => cExpr(a));
        return `sl_map_get(${objE}, ${gArgs[0] || '""'}, sl_int(0))`;
      }
    }
    if (argExpr?.type === 'Member' && argExpr.computed && exprType(argExpr.object) === 'SlArray*') {
      const obj = cExpr(argExpr.object);
      const prop = cExpr(argExpr.property);
      return `sl_arr_getval(${obj}, ${prop})`;
    }
    return null;
  }

  function inferClosureReturnType(fnNode: any, paramType: string = 'long long', srcArrayName: string = ''): string {
    if (!fnNode) return 'long long';
    const params = fnNode.params || [];
    const body = fnNode.body;
    if (!body) return 'long long';
    const isExprBody = !Array.isArray(body) && body.type !== 'Return' && body.type !== 'ReturnStatement' && body.type !== 'VarDecl' && body.type !== 'LetDecl' && body.type !== 'IfStatement' && body.type !== 'WhileStatement' && body.type !== 'ForIn' && body.type !== 'Block' && body.type !== 'BlockStatement';
    if (isExprBody) {
      const savedStringVars = new Set(stringVars);
      const savedObjectVars = new Set(objectVars);
      const savedArrayVars = new Set(arrayVars);
      const savedFloatVars = new Set(floatVars);
      const savedIntegerVars = new Set(integerVars);
      const savedObjectFields = new Map(objectFields);
      for (const p of params) {
        const pname = typeof p === 'string' ? p : p.name;
        if (paramType === 'char*') { stringVars.add(pname); integerVars.delete(pname); }
        else if (paramType === 'SlMap*') {
          objectVars.add(pname); integerVars.delete(pname);
          if (srcArrayName && objectFields.has(srcArrayName)) {
            objectFields.set(pname, new Map(objectFields.get(srcArrayName)!));
          }
        }
        else if (paramType === 'SlArray*') { arrayVars.add(pname); integerVars.delete(pname); }
        else if (paramType === 'double') { floatVars.add(pname); integerVars.delete(pname); }
      }
      const ret = exprType(body);
      stringVars.clear(); for (const s of savedStringVars) stringVars.add(s);
      objectVars.clear(); for (const s of savedObjectVars) objectVars.add(s);
      arrayVars.clear(); for (const s of savedArrayVars) arrayVars.add(s);
      floatVars.clear(); for (const s of savedFloatVars) floatVars.add(s);
      integerVars.clear(); for (const s of savedIntegerVars) integerVars.add(s);
      objectFields.clear(); for (const [k, v] of savedObjectFields) objectFields.set(k, v);
      return ret;
    }
    if (Array.isArray(body)) {
      for (const s of body) {
        if ((s.type === 'Return' || s.type === 'ReturnStatement') && s.value) {
          return exprType(s.value);
        }
      }
    } else if (body.type === 'Return' || body.type === 'ReturnStatement') {
      return exprType(body.value);
    }
    return 'long long';
  }

  /**
   * **成员链的规范键**：`chainKey(s.expr)` = `'s_expr'`，`chainKey(s.expr.callee)` = `'s_expr_callee'`。
   *
   * `fieldTypeHints` 的键一直是 `${对象名}_${字段名}`，而"对象名"只认 **Identifier**
   * （`expr.object?.name`）。于是链式访问 `s.expr.callee.type` 里中间那一环
   * `s.expr.callee` 取不到键、落成 `long long`，代码生成随即写出
   *   `sl_map_get(sl_to_int(sl_map_get(sl_expr,"callee",sl_int(0))), "type", sl_int(0))`
   * —— `sl_to_int(<SL_MAP>)` 恒为 **0**，`sl_map_get(NULL, …)` 在 `m->len` 上
   * **0xC0000005**（`sl_map_get` 没有 NULL 保护，见 `tools/clc/sl_runtime.h`）。
   *
   * 实测：给 `sl_map_get` 临时加 NULL 保护后，TS 产物编 `while` 程序不再崩在这一点，
   * 但打出 **15 次** `[NULLMAPGET] key=type`，随后仍在别处崩溃 —— 说明要修的是
   * **代码生成**，不是运行时兜底。
   *
   * 计算性成员（`a[i]`）不参与链键：它的类型走数组元素类型那条路。
   */
  function memberChainKey(n: any): string {
    if (!n || typeof n !== 'object' || n.type !== 'Member' || n.computed) return '';
    const prop = typeof n.property === 'string' ? n.property : (n.property?.name || '');
    if (!prop) return '';
    const obj = n.object;
    if (obj?.type === 'Identifier') return obj.name ? `${obj.name}_${prop}` : '';
    const outer = memberChainKey(obj);
    return outer ? `${outer}_${prop}` : '';
  }

  /** 链键的**基名**（最内层标识符），用于"是不是顶层名字"的护栏判断。 */
  function memberChainBase(n: any): string {
    let cur = n;
    while (cur && typeof cur === 'object' && cur.type === 'Member' && !cur.computed) cur = cur.object;
    return cur?.type === 'Identifier' ? (cur.name || '') : '';
  }

  function exprType(expr: any): string {
    if (!expr) return 'long long';
    switch (expr.type) {
      case 'NumberLiteral':
      case 'Number':
        if (!Number.isInteger(expr.value)) return 'double';
        if (expr.raw && typeof expr.raw === 'string' && expr.raw.includes('.')) return 'double';
        return 'long long';
      case 'StringLiteral':
      case 'TextLiteral':
        return 'char*';
      case 'BooleanLiteral':
      case 'Boolean':
        return 'bool';
      case 'NullLiteral':
      case 'Null':
        return 'long long';
      case 'Identifier': {
        // for-in 循环变量：只在其循环体生成期间存在，优先级最高（见 forInElemTypes 的说明）
        if (forInElemTypes.has(expr.name)) return forInElemTypes.get(expr.name)!;
        /**
         * **本函数自己的局部类型优先于全局的按名字集合**（与 `varType` 同一原则，见那里的长注释）。
         *
         * 必须放在**全局集合之前**。实测教训：一开始只把它放在 `boolVars` 之前，
         * 生成代码**逐字节未变** —— 因为 `stringVars` / `arrayVars` 在更前面就返回了。
         */
        if (currentFuncName) {
          const fvtOwnE = funcLocalVarTypes.get(currentFuncName);
          if (fvtOwnE && fvtOwnE.has(expr.name)) return fvtOwnE.get(expr.name)!;
        }
        if (stringVars.has(expr.name)) return 'char*';
        if (arrayVars.has(expr.name)) return 'SlArray*';
        if (objectVars.has(expr.name)) return 'SlMap*';
        /**
         * **集合变量也要表态**（与 `varType` 的 setVars 检查对称，varType 一直有、
         * exprType 漏了）。缺口实测形态：保存/恢复对
         *   saved = gDeclaredVars   // gDeclaredVars 是顶层 `= set()` 的集合
         *   ... gDeclaredVars = saved
         * 赋值登记走 `localExprType` → 顶层名委托 exprType（2472 行）→ 无 setVars
         * 检查 → long long → 两个方向各自报 int-conversion（实测 clc.seed
         * `savedDeclared`/`gDeclaredVars` + clc_cli_full 的 savedParamVars/
         * savedDeclared 共 7 条）。
         */
        if (setVars.has(expr.name)) return 'SlSet*';
        if (instanceVars.has(expr.name)) return `Sl${instanceVars.get(expr.name)}*`;
        if (topLocalClassPtrTypes.has(expr.name)) return topLocalClassPtrTypes.get(expr.name)!;
        if (closureTypeVars.has(expr.name)) {
          const pc = closureParamCounts.get(expr.name) || 1;
          return closureTypeForParams(pc);
        }
        if (boolVars.has(expr.name)) return 'bool';
        if (floatVars.has(expr.name)) return 'double';
        if (classDefs.has(expr.name)) return 'long long';
        if (currentFuncName) {
          const fpt = funcParamTypes.get(currentFuncName);
          const fpp = currentFuncParams;
          if (fpt && fpp) {
            const idx = fpp.indexOf(expr.name);
            if (idx >= 0 && idx < fpt.length) return fpt[idx];
          }
        }
        noteTypeHole('unknown-identifier', expr.name || '?');
        return 'long long';
      }
      case 'ArrayLiteral':
        return 'SlArray*';
      case 'ObjectLiteral':
      case 'Object':
        return 'SlMap*';
      case 'Member': {
        if (expr.computed) {
          const oname = expr.object?.name || '';
          if (expr.object?.type === 'Identifier' && arrayVars.has(oname) && arrayElementTypes.has(oname)) {
            return arrayElementTypes.get(oname)!;
          }
          if (expr.object?.type === 'Member' && expr.object.computed) {
            const outerArrId = expr.object.object?.type === 'Identifier' ? expr.object.object.name : '';
            const outerElemT = outerArrId && arrayElementTypes.has(outerArrId) ? arrayElementTypes.get(outerArrId)! : '';
            if (outerElemT === 'SlArray*') {
              const outerInit = topInitExprs.get(outerArrId);
              if (outerInit && outerInit.type === 'ArrayLiteral') {
                const outerElements = outerInit.elements || [];
                if (outerElements.length > 0 && outerElements[0].type === 'Identifier') {
                  const innerArrName = outerElements[0].name;
                  const innerElemT = arrayElementTypes.has(innerArrName) ? arrayElementTypes.get(innerArrName)! : '';
                  if (innerElemT) return innerElemT;
                }
                /**
                 * 内层是**字面量**而非具名数组：`m = [[1.5 2.5] [3.5 4.5]]`。
                 *
                 * 上面只处理 `outerElements[0].type === 'Identifier'`，字面量内层会一路
                 * 落到 `long long`，于是 `m[0][0]` 生成整数读取器 `sl_arr_get()`，
                 * 1.5 在乘法之前就被截成 1（实测 `[[1.5 2.5] [3.5 4.5]]` → 1.0 / 4.0）。
                 * 元素类型直接看内层字面量首元素即可，与上面同一假设（同构数组）。
                 */
                if (outerElements.length > 0 && outerElements[0].type === 'ArrayLiteral') {
                  const innerElements = outerElements[0].elements || [];
                  if (innerElements.length > 0) {
                    const innerElemT = exprType(innerElements[0]);
                    if (innerElemT) return innerElemT;
                  }
                }
              }
            }
          }
          /**
           * 映射索引读取 `m[k]` —— 返回登记的值类型。
           *
           * 没有这条时一律落到下面的 `long long`，于是读取路径生成
           * `sl_to_int(sl_map_get(...))`，把**字符串/数组/映射值全当整数**。
           * 实测 `cache[key].timestamp` 生成 `sl_map_get(sl_to_int(sl_map_get(...)), …)`。
           */
          if (expr.object?.type === 'Identifier' && mapValueTypes.has(expr.object.name)) {
            return mapValueTypes.get(expr.object.name)!;
          }
          return 'long long';
        }
        const objName = expr.object?.name
          || (expr.object?.type === 'Member' ? memberChainKey(expr.object) : '')
          || '';
        const propName = typeof expr.property === 'string' ? expr.property : (expr.property?.name || '');
        /**
         * **本函数的成员字段类型**，优先于全局的 `objectFields`。
         *
         * 字段类型由 `analyzeFunctionTypes` 登记进 `localObjectFields`，
         * 并以 `${objName}_${fname}` 的形式存进 `funcLocalVarTypes`（见那里的代码）。
         * 这里把它接上：否则 `t.type`（`t` 是 `SlMap*`）会一路落到 `long long`，
         * 生成 `sl_to_int(sl_map_get(sl_t, "type", …)) == "NUMBER"` 这种
         * **整数比指针**、恒为 false 的 C。
         */
        if (currentFuncName && objName && propName) {
          const fvtMem = funcLocalVarTypes.get(currentFuncName);
          const memKey = `${objName}_${propName}`;
          if (fvtMem && fvtMem.has(memKey)) return fvtMem.get(memKey)!;
        }
        // 跨函数字段提示（只含正向证据，见 fieldTypeHints 的说明）
        if (objName && propName && fieldTypeHints.has(`${objName}_${propName}`)) {
          return fieldTypeHints.get(`${objName}_${propName}`)!;
        }
        /**
         * **直接调用结果的字段**：`pPeek().type`。
         *
         * 原先只在"变量初始化自某个调用"（`objectVars` + `topInitExprs`）那条路上查
         * `funcReturnFields`，对象是**调用表达式**时完全没有查 —— 于是
         * `while pPeek().type != "EOF"` 里的字段落成 `long long`，生成整数比较。
         */
        if (expr.object?.type === 'Call' || expr.object?.type === 'FunctionCall') {
          const calleeName = expr.object.callee?.name
            || (typeof expr.object.callee === 'string' ? expr.object.callee : '');
          const rf = calleeName ? returnFieldsOf(calleeName) : undefined;
          if (rf && propName && rf.has(propName)) return rf.get(propName)!;
        }
        if (expr.object?.type === 'Identifier' && expr.object.name === 'this' && currentClassName) {
          const cls = classDefs.get(currentClassName);
          if (cls && cls.properties.has(propName)) return cls.properties.get(propName)!;
          if (cls && parentHasProperty(cls.superClass, propName)) {
            let ancestorName: string | undefined = cls.superClass;
            while (ancestorName) {
              const ancestorCls = classDefs.get(ancestorName);
              if (ancestorCls && ancestorCls.properties.has(propName)) return ancestorCls.properties.get(propName)!;
              ancestorName = ancestorCls?.superClass;
            }
          }
        }
        const fields = objectFields.get(objName);
        if (fields && fields.has(propName)) return fields.get(propName)!;

        if (objectVars.has(objName)) {
          const init = topInitExprs.get(objName);
          if (init && (init.type === 'Call' || init.type === 'FunctionCall')) {
            const calleeName = init.callee?.name || '';
            if (calleeName && funcReturnFields.has(calleeName)) {
              const retFields = funcReturnFields.get(calleeName)!;
              if (retFields.has(propName)) return retFields.get(propName)!;
            }
          }
        }
        if (instanceVars.has(objName)) {
          const cls = classDefs.get(instanceVars.get(objName)!);
          if (cls && cls.properties.has(propName)) return cls.properties.get(propName)!;
          if (cls && cls.methods.has(propName)) return 'long long';
        }
        /* 按字段名的证据（见 fieldNameHints 的说明）：放在对象级查询之后、兜底之前。
           字面量初始化证据（数值/数组，见 ensureFieldLiteralTypesScanned）同属
           字段名级，必须在这几条查询前就绪。 */
        ensureFieldLiteralTypesScanned();
        if (propName && fieldNameHints.has(propName)) return 'char*';
        /* 数组证据：该字段名出现在 for-in 的迭代对象里（见 fieldArrayNameHints）。 */
        if (propName && fieldArrayNameHints.has(propName)) return 'SlArray*';
        if (expr.object?.type === 'Identifier') {
          const otn = varType(objName);
          if (otn.startsWith('Sl') && otn.endsWith('*') && otn !== 'SlArray*' && otn !== 'SlMap*') {
            const clsName2 = otn.substring(2, otn.length - 1);
            const cls2 = classDefs.get(clsName2);
            if (cls2 && cls2.properties.has(propName)) return cls2.properties.get(propName)!;
            if (cls2 && cls2.methods.has(propName)) return 'long long';
          }
        }
        /**
         * **无类型证据的映射字段按字符串取，不要按整数取。**
         *
         * 映射值在 SeedLang 里大多是字符串；`sl_to_int(sl_map_get(...))` 对字符串
         * 恒得 0（C 侧把指针当整数读），而 `sl_result` 之类变量还会被声明成 long long
         * —— 顶层 `result = jsonParse(s).user.name` 于是打印 0 而不是 "Ada"。
         * 有数值证据（该字段参与过算术/比较，或 map 字面量里初始化为数字，见
         * `ensureFieldLiteralTypesScanned`）的名字不在此列，保持 long long；
         * 初始化为浮点字面量的按 double 读（.dval，与 cExpr 的 Member 兜底配套）。
         */
        const objT0 = expr.object ? exprType(expr.object) : '';
        if (propName && (objT0 === 'SlMap*' || varType(objName) === 'SlMap*')) {
          if (fieldDoubleAnywhere.has(propName) && !fieldNumericAnywhere.has(propName)) return 'double';
          if (!fieldNumericAnywhere.has(propName)) return 'char*';
        }
        noteTypeHole('unknown-member', `${objName}.${propName}`);
        return 'long long';
      }
      case 'BinaryExpr':
      case 'Binary':
      case 'BinaryOp': {
        if (expr.operator === '+' && (isStringyExpr(expr.left) || isStringyExpr(expr.right))) return 'char*';
        if (expr.operator === '+' && (exprType(expr.left) === 'SlArray*' || exprType(expr.right) === 'SlArray*')) return 'SlArray*';
        const cmpOps = new Set(['==', '!=', '<', '>', '<=', '>=']);
        if (cmpOps.has(expr.operator)) return 'bool';
        const bitOps = new Set(['&', '|', '^', '<<', '>>', '>>>', '&=', '|=', '^=']);
        if (bitOps.has(expr.operator)) return 'long long';
        const lt = exprType(expr.left);
        const rt = exprType(expr.right);
        if (lt === 'double' || rt === 'double') return 'double';
        return 'long long';
      }
      case 'Call':
      case 'FunctionCall': {
        const calleeObj = expr.callee;
        const name = calleeObj?.name || (typeof calleeObj === 'string' ? calleeObj : 'unknown');
        if (calleeObj?.type === 'Member') {
          const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          /**
           * **类方法必须先于内置表判。**
           *
           * 原先 `mapMethods` / `stringMethods` / `arrayMethods` 三张表排在类方法查找之前，
           * 于是用户类里同名方法一律"抢不过内置"：
           *   class Observable { get() { … }  map(mapper) { … } }
           *   counter.get()       → mapMethods.get  → long long
           *   doubled = counter.map(f) → arrayMethods.map → SlArray*
           * 接着 `doubled` 被登记成数组，`doubled.get()` 生成
           *   sl_to_int(sl_map_get(sl_doubled, undefined, sl_int(0)))   // 'undefined' undeclared
           * （实测 scn_observable_pattern）。
           *
           * 只在接收者**确定是用户类实例**时提前返回；数组、映射、字符串等内置容器
           * 不会命中，三张表的行为完全不变。
           */
          {
            const recvName = calleeObj.object?.type === 'Identifier' ? calleeObj.object.name : '';
            const objType = exprType(calleeObj.object);
            const isBuiltinContainer = objType === 'SlArray*' || objType === 'SlMap*'
              || objType === 'SlSet*' || objType === 'SlClosure*' || objType === 'SlClosure2*';
            const clsName = (recvName && instanceVars.has(recvName))
              ? instanceVars.get(recvName)!
              : (objType.startsWith('Sl') && !isBuiltinContainer
                  ? objType.replace(/^Sl/, '').replace(/\*$/, '') : '');
            const cls = clsName ? classDefs.get(clsName) : undefined;
            if (cls && cls.methods.has(methodProp)) {
              const rt = cls.methods.get(methodProp)!.returnType || 'long long';
              if (rt !== 'long long') return rt;
            }
          }
          const stringMethods: Record<string, string> = {
            upper: 'char*', lower: 'char*', trim: 'char*', replace: 'char*',
            substring: 'char*', split: 'SlArray*', charAt: 'char*',
            startsWith: 'long long', endsWith: 'long long', repeat: 'char*',
            indexOf: 'long long', includes: 'long long', lastIndexOf: 'long long',
            padStart: 'char*', padEnd: 'char*', trimStart: 'char*', trimEnd: 'char*',
            len: 'long long', length: 'long long',
            replaceAll: 'char*', toLower: 'char*', toUpper: 'char*',
            toString: 'char*',
          };
          const arrayMethods: Record<string, string> = {
            push: 'long long', pop: 'long long', shift: 'long long', unshift: 'long long',
            map: 'SlArray*', filter: 'SlArray*', reduce: 'long long',
            sort: 'SlArray*', reverse: 'SlArray*', slice: 'SlArray*',
            concat: 'SlArray*', join: 'char*', indexOf: 'long long',
            includes: 'long long', find: 'long long', findIndex: 'long long',
            every: 'long long', some: 'long long', flat: 'SlArray*',
            fill: 'SlArray*', sum: 'long long', avg: 'double',
            len: 'long long', length: 'long long', lastIndexOf: 'long long',
            entries: 'SlArray*', forEach: 'long long',
            toString: 'char*',
          };
          /**
           * 映射方法要**先**判。stringMethods / arrayMethods 里都有 `toString`，
           * 而 `getStr` 只在 mapMethods 里；之前 mapMethods 排在最后，于是
           *   v = data.getStr(key)          // data 来自 jsonParse，接收者类型未知
           * 拿到的是兜底返回值 long long，生成的 C 是
           *   sl_v = sl_map_get(sl_data, sl_key, sl_str("")).sval;
           * gcc 报 `assignment to 'long long' from 'char *'`。
           * mapMethods 与另两张表没有同名项（已逐个核对：get/getStr/getDbl/getMap/
           * getArr/set/has/keys/values/entries 均不在 stringMethods、arrayMethods 中），
           * 所以提前判定不会抢走字符串或数组方法。
           */
          const mapMethods: Record<string, string> = {
            get: 'long long', getStr: 'char*', getDbl: 'double', getMap: 'SlMap*', getArr: 'SlArray*',
            set: 'long long', has: 'long long', keys: 'SlArray*', values: 'SlArray*',
            entries: 'SlArray*',
          };
          if (Object.prototype.hasOwnProperty.call(mapMethods, methodProp)) return mapMethods[methodProp];
          if (Object.prototype.hasOwnProperty.call(stringMethods, methodProp)) return stringMethods[methodProp];
          if (Object.prototype.hasOwnProperty.call(arrayMethods, methodProp)) return arrayMethods[methodProp];
          /**
           * `win32.*` 内建的返回类型。
           *
           * ⚠️ 必须登记在**这里**：本分支对任何未列出的方法都会在下面
           * `return 'long long'`，因此后面那个 `methodReturnTypes` 表
           * （约 1310 行）对 Member 调用**根本不可达**，登记在那儿不生效。
           *
           * 注册表 / 进程启动这几个内建在**控制台**模式下也可用，若这里不登记，
           * `k = win32.regSubKeyAt(...)` 会把 `char*` 存进 `long long` 变量，
           * gcc 报 `assignment to 'long long int' from 'char *' makes integer
           * from pointer without a cast`。
           */
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'win32') {
            if (methodProp === 'regGetString' || methodProp === 'regSubKeyAt') return 'char*';
            if (methodProp === 'regSubKeyCount' || methodProp === 'regDeleteKey' ||
                methodProp === 'regDeleteValue' || methodProp === 'shellExec') return 'long long';
          }
          const objType = exprType(calleeObj.object);
          if (objType.startsWith('Sl')) {
            const clsName = objType.replace(/^Sl/, '').replace(/\*$/, '');
            const cls = classDefs.get(clsName);
            if (cls && cls.methods.has(methodProp)) {
              return cls.methods.get(methodProp)!.returnType || 'long long';
            }
          }
          noteTypeHole('unknown-member-call', `${objType}::${methodProp}`);
          return 'long long';
        }
        /**
         * **闭包变量遮蔽内置**（与 cExpr Call 分支最前的判定同一语义）：
         * `find = fn(x){... return char*}` 的调用类型按闭包返回类型，
         * 不落内置 find 的 long long。
         */
        if (calleeObj?.type === 'Identifier' && isClosureVarName(name)) {
          return closureReturnTypes.get(name) || 'long long';
        }
        if (name === 'len') return 'long long';
        /**
         * `map()` 有两种含义：`arr.map(fn)` 是数组映射，`map()` 是"新建空映射"。
         * 前者是方法调用（callee 为 Member），会走上面的 Member 分支；能走到这里
         * 的裸 `map()` / `map(n)` 是零参或单数字参数的建图调用 —— 即 SlMap*。
         * 同理 `set()` 是新建集合。
         * `gKeywordsMap = map()` 之前被推成 SlArray*，导致 `mapSet(gKeywordsMap ...)`
         * 生成 `sl_map_set(<SlArray*>, ...)`，一次性产生上千条类型冲突。
         */
        if (name === 'map' && !classDefs.has('Map')) {
          const margs = expr.arguments || expr.args || [];
          if (margs.length <= 1) return 'SlMap*';
          return 'SlArray*';
        }
        if (name === 'set' && !classDefs.has(name) && !classDefs.has('Set')) {
          /**
           * 内置 `set()`（新建集合）—— 但用户可能**自己定义了一个叫 `Set` 的类**
           * （`tests/seed/scenarios/scn_tuple_set.seed` 就是），
           * 那么 `Set()` 是构造类实例，不是内置集合。
           *
           * 解析器把裸标识符 callee 统一小写，所以类 `Set` 的构造调用在这里表现为
           * `name === 'set'`。不区分的话 `sl_Set_new()`（返回 SlSet*）会被当成内置，
           * 生成 `char* _old = sl_result; sl_result = sl_Set_new();`
           * 这种用字符串指针接集合指针的代码。
           */
          const sargs = expr.arguments || expr.args || [];
          if (sargs.length === 0) return 'SlSet*';
          return 'long long';
        }
        if (name === 'filter') return 'SlArray*';
        if (name === 'reduce') return 'long long';
        if (name === 'abs') {
          const absArgs = expr.arguments || expr.args || [];
          if (absArgs.length > 0 && exprType(absArgs[0]) === 'double') return 'double';
          return 'long long';
        }
        if (name === 'sqrt') return 'double';
        if (name === 'floor') return 'long long';
        if (name === 'ceil') return 'long long';
        if (name === 'round') return 'long long';
        if (name === 'pow') {
          const powArgs = expr.arguments || expr.args || [];
          if (powArgs.length > 0 && exprType(powArgs[0]) === 'double') return 'double';
          return 'long long';
        }
        if (name === 'min') {
          const minArgs = expr.arguments || expr.args || [];
          if (minArgs.length > 0 && exprType(minArgs[0]) === 'double') return 'double';
          return 'long long';
        }
        if (name === 'max') {
          const maxArgs = expr.arguments || expr.args || [];
          if (maxArgs.length > 0 && exprType(maxArgs[0]) === 'double') return 'double';
          return 'long long';
        }
        if (name === 'clamp') return 'long long';
        if (name === 'sin' || name === 'cos' || name === 'tan') return 'double';
        if (name === 'log' || name === 'exp') return 'double';
        if (name === 'asin' || name === 'acos' || name === 'atan' || name === 'atan2') return 'double';
        if (name === 'log2' || name === 'log10') return 'double';
        if (name === 'random') {
          const ra = expr.arguments || expr.args || [];
          /* Lowering: 0-arg → double in [0,1); 1-arg → rand()%n; 2-arg → integer range. Must match or array ops pick sl_arr_set_dbl and break int coordinates. */
          if (ra.length >= 1) return 'long long';
          return 'double';
        }
        if (name === 'PI' || name === 'E') return 'double';
        if (name === 'range' || name === 'rangeRev') return 'SlArray*';
        if (name === 'withCapacity') return 'SlArray*';
        /**
         * 矩阵内置的返回类型。
         *
         * 漏登记的后果不是报错而是**静默错类型**：`c = matmul(a b)` 会把 `c` 声明成
         * `long long`，而运行时返回 `SlArray*`，于是 gcc 报
         * `assignment to 'long long int' from 'SlArray *'`。
         * 注意 `matDet` 返回的是**标量**，不能跟着一起写成 `SlArray*`。
         */
        if (name === 'matmul' || name === 'matAdd' || name === 'matSub' ||
            name === 'matScale' || name === 'matTranspose' ||
            name === 'matZeros' || name === 'matIdentity') return 'SlArray*';
        if (name === 'matDet') return 'double';
        if (name === 'pop') return 'long long';
        if (name === 'shift') return 'long long';
        if (name === 'reverse') return 'SlArray*';
        if (name === 'sort') return 'SlArray*';
        if (name === 'indexOf') return 'long long';
        if (name === 'includes') return 'long long';
        if (name === 'join') return 'char*';
        if (name === 'slice') return 'SlArray*';
        if (name === 'concat') return 'SlArray*';
        if (name === 'unique') return 'SlArray*';
        if (name === 'find') return 'long long';
        if (name === 'findIndex') return 'long long';
        if (name === 'every') return 'long long';
        if (name === 'some') return 'long long';
        if (name === 'forEach') return 'long long';
        if (name === 'flat') return 'SlArray*';
        if (name === 'fill') return 'SlArray*';
        if (name === 'sum') return 'long long';
        if (name === 'avg') return 'double';
        if (name === 'gpuScale' || name === 'gpuAdd' || name === 'gpuMultiply') return 'SlArray*';
        if (name === 'gpuDot') return 'long long';
        if (name === 'gpuMatmul' || name === 'gpuMatmulTiled') return 'SlArray*';
        if (name === 'gpuAvailable') return 'long long';
        if (name === 'cudaAvailable') return 'long long';
        if (name === 'cudaSum') return 'long long';
        if (name === 'cudaMatmul') return 'SlArray*';
        if (name === 'upper') return 'char*';
        if (name === 'lower') return 'char*';
        if (name === 'trim') return 'char*';
        if (name === 'replace') return 'char*';
        if (name === 'substring') return 'char*';
        if (name === 'split') return 'SlArray*';
        if (name === 'charAt') return 'char*';
        if (name === 'startsWith') return 'long long';
        if (name === 'endsWith') return 'long long';
        if (name === 'repeat') return 'char*';
        if (name === 'strIndexOf') return 'long long';
        if (name === 'strIncludes') return 'long long';
        if (name === 'strLen') return 'long long';
        if (name === 'strLastIndexOf') return 'long long';
        if (name === 'padStart' || name === 'padEnd') return 'char*';
        if (name === 'toString' || name === 'str') return 'char*';
        if (name === 'num') return 'long long';
        if (name === 'int') return 'long long';
        if (name === 'float' || name === 'toFloat') return 'double';
        if (name === 'parseInt') return 'long long';
        if (name === 'parseFloat') return 'double';
        if (name === 'toBool' || name === 'bool') return 'long long';
        if (name === 'lastIndexOf') return 'long long';
        if (name === 'unshift') return 'long long';
        if (name === 'entries') return 'SlArray*';
        if (name === 'sleep') return 'long long';
        if (name === 'readFile') return 'char*';
        if (name === 'writeFile') return 'long long';
        if (name === 'fileExists' || name === 'exists') return 'long long';
        if (name === 'mkdir') return 'long long';
        if (name === 'remove' || name === 'rm') return 'long long';
        if (name === 'listDir') return 'SlArray*';
        if (name === 'dateFormat' || name === 'date') return 'char*';
        if (name === 'trimStart') return 'char*';
        if (name === 'trimEnd') return 'char*';
        if (name === 'jsonParse') return 'SlMap*';
        if (name === 'jsonStringify') return 'char*';
        if (name === 'type' || name === 'typeof') return 'char*';
        if (name === 'keys') return 'SlArray*';
        if (name === 'values') return 'SlArray*';
        if (name === 'has') return 'long long';
        if (name === 'time') return 'long long';
        if (name === 'isString' || name === 'isNumber' || name === 'isMap' || name === 'isArray') return 'long long';
        if (name === 'format') return 'char*';
        if (name === 'getEnv') return 'char*';
        if (name === 'setEnv') return 'long long';
        if (name === 'args') return 'SlArray*';
        if (name === 'replaceAll') return 'char*';
        if (name === 'toLower') return 'char*';
        if (name === 'toUpper') return 'char*';
        if (name === 'strEq' || name === 'strNe' || name === 'strLt' || name === 'strGt' || name === 'strLe' || name === 'strGe') return 'long long';
        if (classDefs.has(name)) return `Sl${name}*`;
        if (calleeObj?.type === 'Member') {
          const objName = calleeObj.object?.name || '';
          const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          if (instanceVars.has(objName)) {
            const cls = classDefs.get(instanceVars.get(objName)!);
            if (cls && cls.methods.has(methodProp)) {
              return cls.methods.get(methodProp)!.returnType;
            }
          }
          const methodReturnTypes: Record<string, string> = {
            map: 'SlArray*', filter: 'SlArray*', reverse: 'SlArray*', sort: 'SlArray*',
            slice: 'SlArray*', concat: 'SlArray*', unique: 'SlArray*', flat: 'SlArray*',
            fill: 'SlArray*', split: 'SlArray*', keys: 'SlArray*', values: 'SlArray*',
            entries: 'SlArray*', getArr: 'SlArray*',
            pop: 'long long', shift: 'long long', indexOf: 'long long', includes: 'long long',
            find: 'long long', findIndex: 'long long', every: 'long long', some: 'long long',
            forEach: 'long long', sum: 'long long', join: 'char*', push: 'long long',
            unshift: 'long long', lastIndexOf: 'long long',
            get: 'long long', set: 'long long', has: 'long long',
            getMap: 'SlMap*', getStr: 'char*',
            avg: 'double', upper: 'char*', lower: 'char*', trim: 'char*', replace: 'char*',
            substring: 'char*', charAt: 'char*', startsWith: 'long long', endsWith: 'long long',
            repeat: 'char*', toString: 'char*', length: 'long long', len: 'long long',
            padStart: 'char*', padEnd: 'char*',
            reduce: 'long long',
            replaceAll: 'char*', toLower: 'char*', toUpper: 'char*',
            regGetString: 'char*', regSubKeyAt: 'char*',
            regSubKeyCount: 'long long', regDeleteKey: 'long long',
            regDeleteValue: 'long long', shellExec: 'long long',
          };
          if (Object.prototype.hasOwnProperty.call(methodReturnTypes, methodProp)) return methodReturnTypes[methodProp];
        }
        const ret = funcReturnTypes.get(name);
        if (ret) return ret;
        /**
         * 函数内的闭包变量（脱糖后的嵌套 fn）也算——只查全局 closureTypeVars
         * 会漏掉函数内 `inc = fn(){...}` 的调用点。
         */
        const closureRetLocal = currentFuncName
          ? funcLocalVarTypes.get(currentFuncName)?.get(name)
          : undefined;
        /**
         * 闭包体内的调用（含**自递归**）：currentFuncName 在 compileClosure 里
         * 为 null，改查"本闭包捕获的名字 + 外层函数类型表"。
         */
        const closureSelfRetT = (currentClosureCaptured?.has(name) && currentClosureOuterFn)
          ? funcLocalVarTypes.get(currentClosureOuterFn)?.get(name)
          : undefined;
        if (closureTypeVars.has(name) || isClosureType(closureRetLocal) || isClosureType(closureSelfRetT)) {
          const crt = closureReturnTypes.get(name);
          return crt || 'long long';
        }
        return 'long long';
      }
      case 'UnaryExpr':
      case 'Unary':
        if (expr.operator === 'not' || expr.operator === '!') return 'bool';
        if (expr.operator === '~') return 'long long';
        return exprType(expr.operand);
      case 'Logical':
      case 'LogicalExpr':
      case 'And':
      case 'Or':
        return 'bool';
      case 'ConditionalExpr':
      case 'Conditional':
      case 'TernaryExpr': {
        const ct = exprType(expr.consequent || expr.then);
        const at2 = exprType(expr.alternate || expr.else);
        if (ct === 'char*' || at2 === 'char*') return 'char*';
        if (ct === 'double' || at2 === 'double') return 'double';
        if (ct === 'bool' && at2 === 'bool') return 'bool';
        return ct !== 'long long' ? ct : at2;
      }
      case 'ArrowFunction':
      case 'Arrow':
      case 'Function':
        return 'SlClosure';
      case 'NewExpression': {
        const className = expr.className || expr.callee?.name || '';
        if (classDefs.has(className)) return `Sl${className}*`;
        return 'long long';
      }
      case 'SuperCallExpression': {
        const method = expr.method || '';
        const cls = currentClassName ? classDefs.get(currentClassName) : null;
        if (cls?.superClass) {
          const parentCls = classDefs.get(cls.superClass);
          if (parentCls) {
            const _mInfo = parentCls.methods.get(method);
            return _mInfo?.returnType || 'long long';
          }
        }
        return 'long long';
      }
      case 'Match': {
        for (const c of (expr.cases || [])) {
          const body = c.body || [];
          const lastAction = body.length > 0 && body[body.length - 1]?.type === 'Action' ? body[body.length - 1] : null;
          if (lastAction) {
            const rt = exprType(lastAction.target || lastAction.action);
            if (rt !== 'long long') return rt;
          }
        }
        return 'long long';
      }
      case 'MacroCall':
        return 'long long';
      case 'UpdateExpr':
      case 'UpdateExpression':
        return exprType(expr.argument || expr.operand);
      default:
        return 'long long';
    }
  }

  /**
   * **实参类型证据分级**（第三十一轮，§37.2 前置）：exprType 的结论无法区分
   * 「字面量证据 / 用法证据 / 没推出来的默认值」，而 hints 类消费者必须区分
   * ——三次失败的实测见 §37.1（任何"优先采用分析期结论"的路线都会放大误判：
   * 名字级 char\* 默认把真数组的形参带歪）。
   *
   * 轻量镜像 exprType 的**关键判定点**（不是完整镜像）：
   * - strong：字面量；全局按名集合（字面量赋值/内置实参表登记）；
   *   用法级字段证据（fieldTypeHints / fieldNameHints / objectFields /
   *   fieldArrayNameHints）；builtin 返回表 / funcReturnTypes；
   * - weak：funcLocalVarTypes / funcParamTypes（顺序式推断结论）；
   *   「映射字段默认 char\*」猜猜看兜底；
   * - unknown：字面 long long 默认洞 / 无法判定的形态。
   * 消费方（脱糖闭包的调用点 hints）只收 strong。与 exprType 漂移的风险由
   * type-trace 分级统计兜底（后续把 noteTypeHole 扩成分级）。
   * ⚠️ function 声明（提升）：分析定点循环即调用。
   */
  function argTypeConf(e: any): { t: string; conf: 'strong' | 'weak' | 'unknown' } {
    if (!e) return { t: 'long long', conf: 'unknown' };
    switch (e.type) {
      case 'StringLiteral':
      case 'TextLiteral':
        return { t: 'char*', conf: 'strong' };
      case 'NumberLiteral':
      case 'Number':
        return {
          t: (typeof e.value === 'number' && !Number.isInteger(e.value)) || (typeof e.raw === 'string' && e.raw.includes('.')) ? 'double' : 'long long',
          conf: 'strong',
        };
      case 'ArrayLiteral':
        return { t: 'SlArray*', conf: 'strong' };
      case 'ObjectLiteral':
      case 'Object':
        return { t: 'SlMap*', conf: 'strong' };
      case 'BooleanLiteral':
      case 'Boolean':
        return { t: 'long long', conf: 'strong' };
      case 'Identifier': {
        const n = e.name;
        if (stringVars.has(n) || arrayVars.has(n) || objectVars.has(n) || setVars.has(n)
            || floatVars.has(n) || instanceVars.has(n) || closureTypeVars.has(n)) {
          return { t: varType(n), conf: 'strong' };
        }
        if (currentFuncName) {
          const fvt = funcLocalVarTypes.get(currentFuncName);
          if (fvt && fvt.has(n)) return { t: fvt.get(n)!, conf: 'weak' };
          const fpt = funcParamTypes.get(currentFuncName);
          const fpp = currentFuncParams;
          if (fpt && fpp) {
            const idx = fpp.indexOf(n);
            if (idx >= 0 && idx < fpt.length) return { t: fpt[idx], conf: 'weak' };
          }
        }
        return { t: 'long long', conf: 'unknown' };
      }
      case 'Member': {
        if (e.computed) {
          const on = e.object?.name || '';
          if (on && arrayElementTypes.has(on)) return { t: arrayElementTypes.get(on)!, conf: 'strong' };
          if (on && mapValueTypes.has(on)) return { t: mapValueTypes.get(on)!, conf: 'strong' };
          return { t: 'long long', conf: 'unknown' };
        }
        const propName = typeof e.property === 'string' ? e.property : (e.property?.name || '');
        const objName = e.object?.name
          || (e.object?.type === 'Member' ? memberChainKey(e.object) : '')
          || '';
        if (objName && propName) {
          if (fieldTypeHints.has(`${objName}_${propName}`)) {
            return { t: fieldTypeHints.get(`${objName}_${propName}`)!, conf: 'strong' };
          }
          const fields = objectFields.get(objName);
          if (fields && fields.has(propName)) return { t: fields.get(propName)!, conf: 'strong' };
        }
        if (propName && fieldArrayNameHints.has(propName)) return { t: 'SlArray*', conf: 'strong' };
        if (propName && fieldNameHints.has(propName)) return { t: 'char*', conf: 'strong' };
        /**
         * 「映射字段默认 char\*」是猜猜看兜底（objT0 是映射 + 无数值证据）——
         * 与 exprType 1594 行同一判据，但 conf 标 weak：hints 消费方不收。
         */
        const objT = e.object ? exprType(e.object) : '';
        if (propName && (objT === 'SlMap*' || varType(objName) === 'SlMap*')) {
          /**
           * 数值字面量初始化证据（fieldNumericAnywhere，第二十九轮 argTypeConf
           * 补强）：有它 → long long 标 **strong**——`parsed.age == "30"` 的
           * 宽松相等强制（第三十三轮）依赖这一级。
           */
          if (fieldNumericAnywhere.has(propName)) return { t: 'long long', conf: 'strong' };
          return { t: 'char*', conf: 'weak' };
        }
        return { t: 'long long', conf: 'unknown' };
      }
      case 'Call':
      case 'FunctionCall': {
        const cn = e.callee?.name || (typeof e.callee === 'string' ? e.callee : '');
        if (cn && BUILTIN_RETURN_TYPES[cn]) return { t: BUILTIN_RETURN_TYPES[cn], conf: 'strong' };
        const rt = cn ? funcReturnTypes.get(cn) : undefined;
        if (rt) return { t: rt, conf: 'strong' };
        return { t: 'long long', conf: 'unknown' };
      }
      default:
        return { t: 'long long', conf: 'unknown' };
    }
  }

  /**
   * 形如 `this.<field> = <param>` 中的参数名集合（全局预扫描得到）。
   *
   * 用途：这类参数被存进对象字段，字段类型无法静态得知。此前它们一律被推成
   * `long long`，导致 `class Animal { init(name) { this.name = name } }` 的构造器
   * 签名是 `sl_Animal_new(long long)`，而调用处 `new Animal("rex")` 传的是字符串，
   * gcc 报 `makes integer from pointer without a cast`。
   * 这类参数默认按字符串处理（对象字段最常见的用途就是存字符串/引用）。
   */
  const memberAssignedParams = new Set<string>();
  let memberAssignedParamsScanned = false;
  /**
   * 顶层 `name = <字面量>` 推出的类型（`char*` / `long long` / `SlArray*` / `SlMap*`）。
   *
   * 为什么需要：`exprType(name)` 对**顶层变量**在类的调用点推断那一刻还给不出答案
   * —— 顶层变量的类型要晚得多才登记（`stringVars` 的填充点在本函数之后很远）。
   * 于是 `a = A(s)`（`s = "dog"`）拿不到"这是字符串"的证据，形参会退回 `long long`
   * 而调用处给的是 `char*`。这里自己扫一遍字面量赋值当证据
   * —— 与 `registerArrayLiteralElemTypes` 同一手法。
   */
  const topLevelLiteralTypes = new Map<string, string>();
  /** 全程序范围内 `this.<字段>` 是否出现过算术/逻辑用法（一次扫描，全局复用）。 */
  const fieldNumericAnywhere = new Set<string>();
  /**
   * 全程序范围内 map 字面量初始化为**浮点字面量**的字段名（正面证据，一次扫描）。
   * 整数初始化直接进 `fieldNumericAnywhere`；两者同时命中时整数优先 —— sl_to_int
   * 读 SL_DBL 只会截断，而 .dval 读 SL_INT 是把整数位当 double 解引用。
   */
  const fieldDoubleAnywhere = new Set<string>();
  let fieldNumericAnywhereScanned = false;

  /** 递归收集 this.<field> = <identifier> 形态里的 identifier 名 */
  function collectMemberAssignedParams(node: any): void {
    if (!node || typeof node !== 'object') return;
    // 本 AST 用 target/value（不是 left/right），两者都兼容。
    const lhs = node.target || node.left;
    const rhs = node.value || node.right;
    if ((node.type === 'Assignment' || node.type === 'Assign')
        && lhs && lhs.type === 'Member'
        && rhs && rhs.type === 'Identifier' && typeof rhs.name === 'string') {
      memberAssignedParams.add(rhs.name);
    }
    // Assignment 里 target/value 是普通字段，会自然被下面的递归覆盖。
    for (const k of Object.keys(node)) {
      if (k === 'type') continue;
      const v = (node as any)[k];
      if (Array.isArray(v)) v.forEach(collectMemberAssignedParams);
      else if (v && typeof v === 'object') collectMemberAssignedParams(v);
    }
  }

  /** 首次使用时对整棵 AST 做一次预扫描（结果全局复用，不改变语义）。 */
  function ensureMemberAssignedParamsScanned(): void {
    if (memberAssignedParamsScanned) return;
    memberAssignedParamsScanned = true;
    collectMemberAssignedParams(program);
  }

  /**
   * 顶层 `name = <字面量>` 的类型表（`char*` / `SlArray*` / `SlMap*` / `long long` / `double`）。
   *
   * 为什么需要：`exprType(name)` 对**顶层变量**在类型推断早期**给不出答案** ——
   * 顶层变量的类型要晚得多才登记（`stringVars` 的填充点在本函数之后很远）。
   * 于是"实参是顶层变量"的调用点拿不到任何证据，形参会退回默认 `long long`。
   *
   * ⚠️ 类与函数**两条**调用点推断都要用它（`inferClassParamTypesFromExpr` 与
   * `inferFunctionParamTypesFromCalls` 的 `argType`），所以它必须能被**提前**扫描
   * —— 不能挂在某一条路的入口上（那条路可能比另一条晚得多才跑）。
   */
  let topLevelLiteralTypesScanned = false;
  function ensureTopLevelLiteralTypesScanned(): void {
    if (topLevelLiteralTypesScanned) return;
    topLevelLiteralTypesScanned = true;
    for (const s0 of (((program && program.statements) || []) as any[])) {
      const st: any = s0 && s0.type === 'Action' ? s0.target : s0;
      if (!st || (st.type !== 'Assignment' && st.type !== 'Assign')) continue;
      const t: any = st.target || st.left;
      const v: any = st.value || st.right;
      if (!t || t.type !== 'Identifier' || typeof t.name !== 'string' || !v) continue;
      if (topLevelLiteralTypes.has(t.name)) continue;
      if (v.type === 'StringLiteral' || v.type === 'TextLiteral') topLevelLiteralTypes.set(t.name, 'char*');
      else if (v.type === 'ArrayLiteral') topLevelLiteralTypes.set(t.name, 'SlArray*');
      else if (v.type === 'ObjectLiteral' || v.type === 'Object') topLevelLiteralTypes.set(t.name, 'SlMap*');
      else if (v.type === 'NumberLiteral' || v.type === 'Number') {
        topLevelLiteralTypes.set(t.name, String(v.value == null ? '' : v.value).includes('.') ? 'double' : 'long long');
      }
    }
  }

  /** 通用 AST 深度遍历（只看对象/数组字段，跳过 type 字段避免误入字符串）。 */
  function walkAst(n: any, visit: (x: any) => void): void {
    if (!n || typeof n !== 'object') return;
    visit(n);
    for (const k of Object.keys(n)) {
      if (k === 'type') continue;
      const v = (n as any)[k];
      if (Array.isArray(v)) v.forEach((e) => walkAst(e, visit));
      else if (v && typeof v === 'object') walkAst(v, visit);
    }
  }

  /**
   * **映射字面量初始化的数值证据**（按字段名、全程序扫一次）。
   *
   * `{ a: 42 }` 里 a 就是整数、`{ v: 1.5 }` 里 v 就是浮点 —— 字面量初始化是字段
   * 类型最直接的正面证据，与 `fieldNameHints`（字符串**用法**证据）对称的另一半，
   * 同样按字段名登记、与对象叫什么名字无关。
   *
   * 必要性：字面量与读取点的关联经函数中转会断——`r = identity({ a: 42 })` 后读
   * `r.a`，identity 返回的是 Identifier 而非字面量，`funcReturnFields` 没有记录
   * （那里只登记返回字面量的函数），`objectFields` 也对不上 `r`。于是落进
   * "映射字段默认按 char*"兜底，生成 `sl_map_get(...).sval` + `%s` —— SL_INT 的
   * union 位被当指针解引用（第十一轮遗留的最小案例，实测 0xC0000005）。
   *
   * 只认**本身是数字**的初始化值（数字字面量 / 一元 ± 号套数字字面量）；
   * `{ a: someVar }` 这类类型未知的值不算证据——那正是 long long 默认值的
   * "没推出来"形态，当作数值证据会把真字符串字段读成 atoll 得 0。
   *
   * ⚠️ 必须独立于 `inferParamTypesFromUsage` 的懒扫描：那个守卫只在程序里**有
   * 函数/类**时才会触发，而本证据对纯顶层程序同样生效（且 exprType 在分析期
   * 与 codegen 期都会来查）。挂自己的 once-guard，在 exprType / cExpr 的
   * Member 兜底处按需触发，与 `ensureTopLevelLiteralTypesScanned` 同一手法。
   */
  let fieldLiteralTypesScanned = false;
  function ensureFieldLiteralTypesScanned(): void {
    if (fieldLiteralTypesScanned) return;
    fieldLiteralTypesScanned = true;
    walkAst(program, (n: any) => {
      if (n.type !== 'ObjectLiteral' && n.type !== 'Object') return;
      const entries: any[] = n.entries || n.properties || [];
      for (const e of entries) {
        if (!e || e.kind === 'spread') continue;
        const key = typeof e.key === 'string' ? e.key : (e.key?.name || '');
        const v = e.value;
        if (!key || !v) continue;
        const isNumLit = v.type === 'NumberLiteral' || v.type === 'Number';
        const isSignedNum = v.type === 'Unary' && (v.operator === '-' || v.operator === '+')
          && (v.operand?.type === 'NumberLiteral' || v.operand?.type === 'Number');
        if (!isNumLit && !isSignedNum) {
          /**
           * **数组字面量初始化 → 按字段名的数组证据**：`{ parts: [] }` 里 parts
           * 就是数组，空数组也算（`strBuilder` 的 `return { parts: [] }` 全家都是
           * 死代码，从未被调用，push/join 的 Member 接收者证据没人收集——字段读取
           * 落进"映射字段默认按 char*"兜底，`sl_arr_push(char*, …)` 不兼容指针，
           * 实测 clc_cli_full 3 条）。进 `fieldArrayNameHints`，与 for-in 证据同一张表。
           */
          if (v.type === 'ArrayLiteral') fieldArrayNameHints.add(key);
          continue;
        }
        const isFrac = isNumLit
          && ((typeof v.value === 'number' && !Number.isInteger(v.value))
              || (typeof v.raw === 'string' && v.raw.includes('.')));
        if (isFrac) fieldDoubleAnywhere.add(key);
        else fieldNumericAnywhere.add(key);
      }
    });
  }

  /**
   * 按参数在函数体里的**用法**推断参数类型，供函数与方法/构造器共用。
   *
   * 必要性：参数默认被当作 `long long`，但像
   *   class Animal { init(name) { this.name = name } }
   * 这种写法里 `name` 明显是字符串，却被推成整数 —— 于是
   * `sl_Animal_new(long long sl_name)` 的签名被传入字符串字面量，gcc 报
   * `passing argument 1 ... makes integer from pointer without a cast`，
   * 且属性字段 `this.name` 也被当成整数读。
   *
   * 可可靠判定的用法：
   *   1. 参数被赋值为字符串字面量                            -> char*
   *   2. 参数被赋给 this.<字段>，且函数体内从未把它当数值用    -> char*
   *
   * `isInt(name)` / `setType(name, t)` 由调用方（函数分析或方法分析）提供，
   * 因此本函数不直接依赖某一套局部类型集合。
   */
  function inferParamTypesFromUsage(
    body: any,
    paramNameSet: Set<string>,
    isInt: (n: string) => boolean,
    setType: (n: string, t: string) => void,
    isKnownString: (n: string) => boolean,
    superParamTypes?: string[],
  ): void {
    if (!body || paramNameSet.size === 0) return;
    ensureMemberAssignedParamsScanned();
    const stmts = Array.isArray(body) ? body : [body];
    const isStrLit = (n: any) => n && (n.type === 'StringLiteral' || n.type === 'TextLiteral');
    const isParam = (n: any) => n && n.type === 'Identifier' && paramNameSet.has(n.name);

    /**
     * 本函数体内被当成数值使用的参数名，以及被当成数值使用的 this.<字段> 名。
     *
     * 只有"完全找不到数值用法"的参数才敢推成 char*；一旦有算术/位运算，推错
     * 方向（char* 而实际是整数）比原来的 long long 更糟，所以这里从严：
     * 宁可不修，也不要把整数参数改成 char*。
     *
     * 字段也要看：`this.x = x` 里的 x 类型跟 this.x 的用法绑定，
     *   class Point { init(x y) { this.x = x  this.y = y }
     *                sumSquare() { return this.x * this.x + this.y * this.y } }
     * 里 this.x / this.y 是数值，x / y 就必须留 long long，
     * 否则 sumSquare 会把 char* 当整数相乘。
     *
     * 注意 `+` 在 SeedLang 里是重载的字符串拼接，所以配合 `+` 使用时必须
     * 排除"另一边是字符串"的情况，否则 `"score: " + n` 会把 n 误判成数值。
     * SeedLang 没有 `++`（解析器直接报错），自增写作 `n += 1`，那种写法会被
     * 解析成 `Assignment{operator:'+='}` + 内层 `BinaryOp{'n' + 1}`，下面两条
     * 规则都能覆盖。
     */
    const numericUse = new Set<string>();
    const NUMERIC_OPS = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>',
      '<', '>', '<=', '>=']);
    const COMPOUND_NUMERIC_OPS = new Set(['-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
    const isStrLike = (n: any) => {
      if (!n) return false;
      if (n.type === 'StringLiteral' || n.type === 'TextLiteral') return true;
      if (n.type === 'Identifier') return isKnownString(n.name);
      return false;
    };
    /** 记录 this.<字段> 的数值用法（写入外层的全局集合） */
    const markMemberNumeric = (n: any) => {
      if (n && n.type === 'Member' && n.computed !== true && typeof n.property === 'string') {
        fieldNumericAnywhere.add(n.property);
      }
    };
    for (const s of stmts) {
      walkAst(s, (n: any) => {
        const op = String(n.operator ?? n.op ?? '');
        if (n.type === 'BinaryOp' && (NUMERIC_OPS.has(op) || op === '+')) {
          for (const side of ['left', 'right'] as const) {
            const operand = n[side];
            const other = side === 'left' ? n.right : n.left;
            const stringConcat = op === '+' && isStrLike(other);
            if (isParam(operand) && !stringConcat) numericUse.add(operand.name);
          }
        }
        if (n.type === 'Logical') {
          if (isParam(n.left)) numericUse.add(n.left.name);
          if (isParam(n.right)) numericUse.add(n.right.name);
        }
        if (n.type === 'Unary' && n.operator !== '!' && isParam(n.operand)) numericUse.add(n.operand.name);
        if ((n.type === 'Assignment' || n.type === 'Assign') && COMPOUND_NUMERIC_OPS.has(String(n.operator ?? ''))) {
          const t = n.target || n.left;
          if (isParam(t)) numericUse.add(t.name);
        }
      });
    }
    /**
     * `this.<field> = <param>` 里字段是否被数值使用。
     *
     * 只看当前函数体不够：字段可能只在别的方法里参与算术，
     *   class Point { init(x y) { this.x = x  this.y = y }
     *                sumSquare() { return this.x * this.x + this.y * this.y } }
     * 所以再对全程序扫一次（只扫一次，结果全局复用）。
     */
    if (!fieldNumericAnywhereScanned) {
      fieldNumericAnywhereScanned = true;
      walkAst(program, (n: any) => {
        const op = String(n.operator ?? n.op ?? '');
        if (n.type === 'BinaryOp' && (NUMERIC_OPS.has(op) || op === '+')) {
          for (const side of ['left', 'right'] as const) {
            const operand = n[side];
            const other = side === 'left' ? n.right : n.left;
            if (op === '+' && isStrLike(other)) continue;
            markMemberNumeric(operand);
          }
        }
        if (n.type === 'Logical' || n.type === 'Unary') {
          markMemberNumeric(n.left);
          markMemberNumeric(n.right);
          markMemberNumeric(n.operand);
        }
        if ((n.type === 'Assignment' || n.type === 'Assign') && COMPOUND_NUMERIC_OPS.has(String(n.operator ?? ''))) {
          markMemberNumeric(n.target || n.left);
        }
      });
    }

    /**
     * 参数以 `super(<param>)` 形式传给父类构造器时，它的类型等于父类同位置参数的类型。
     * 父类是纯静态信息（classDefs 已按源码顺序分析过），可以安全查表。
     * 典型：
     *   class Animal { init(name) { this.name = name } }      // name -> char*
     *   class Dog extends Animal { init(name breed) { super(name) ... } }
     * 此前 Dog 的 name 被推成 long long，于是 `sl_Animal_new_into(&self->_super, sl_name)`
     * 把一个整数传给了声明为 char* 的形参。
     */
    const superCallParams: Array<{ name: string; index: number }> = [];
    if (superParamTypes && superParamTypes.length > 0) {
      for (const s of stmts) {
        walkAst(s, (n: any) => {
          // 只处理构造器转发：`super(a b)` 解析为 SuperCallExpression，
          // 且 method 字段为 'init'。`super.method(...)` 的类型对应父类同名方法，
          // 这里不参与推断（留给被调方法自身的签名去约束）。
          if (n.type !== 'SuperCallExpression') return;
          if (n.method && n.method !== 'init') return;
          const argList = n.args || n.arguments || [];
          argList.forEach((a: any, i: number) => {
            if (isParam(a)) superCallParams.push({ name: a.name, index: i });
          });
        });
      }
    }

    // 情形 0：super(name) —— 参数类型取父类同位置参数的类型。
    for (const sp of superCallParams) {
      const pt = superParamTypes![sp.index];
      if (pt && isInt(sp.name)) setType(sp.name, pt);
    }

    for (const s of stmts) {
      walkAst(s, (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const lhs = n.target || n.left;
        const rhs = n.value || n.right;
        if (!lhs || !rhs) return;
        // 情形 1：name = "lit"
        if (isParam(lhs) && isStrLit(rhs) && isInt(lhs.name)) {
          setType(lhs.name, 'char*');
          return;
        }
        /**
         * 情形 2（**已移除**）：`this.<field> = name` —— 曾经在这里把参数推成 `char*`
         * （"字段最常见的用途就是存字符串"）。
         *
         * 为什么要移除：**它会让形参与字段的类型打架**。字段类型来自 `exprType`
         * （对未知名默认 `long long`），而这条规则只改形参 —— 于是
         *   class C { init(v) { this.v = v } }
         * 生成 `typedef struct { long long v; } SlC;` 配 `SlC* sl_C_new(char* sl_v)`，
         * `self->v = sl_v;` 直接编不过（gcc: assignment to 'long long int' from 'char *'）。
         * 原来的"数值用法"护栏只认**算术**，认不出 `print(c.v)` 这种
         * "非字符串也非数值"的用法，所以这个形状一直没被挡住。
         *
         * 现在**构造/调用点成为唯一权威**：`inferClassParamTypesFromExpr` /
         * `inferFunctionParamTypesFromCalls` 在拿到**确实的类型**时会**同时**写回
         * 字段与形参。真正"字段存字符串"的写法（`A("cat")`、`A(strVar)`）由那条路
         * 覆盖（`exprType` 对它们给的是 `char*`，属于"确实拿到了类型"）；
         * 剩下真正**无从判断**的情形，字段与形参一起保持 `long long` —— 至少**一致**，
         * 生成的 C 能编过，而不是一边 `long long` 一边 `char*` 直接编译失败。
         *
         * 复现与根因见 docs/CLC_CLASS_STATUS.md §8。
         */
      });
    }

    /**
     * 规则 3（**尝试过，已回退**）："参数被当作对象访问时判为映射"。
     *
     * 动机是 `gCExpr(expr)` 的 `expr.type`：`expr` 因为有字符串字面量赋值与 `+` 拼接
     * 被推成 `char*`，于是 `expr.type` 走字符串路径，与字符串字面量比较时报
     * `incompatible pointer type`（bootstrap 上 `sl_expr` 一个变量出现 167 次）。
     *
     * 实测两种判据都不划算：
     *   - 只看 `param.field` 就改判：改动 20 个语料文件，错误数 1538 → **1599**（更差）；
     *   - 再加"无字符串来源证据"的从严条件：改动 9 个文件，错误数 1538 → **1539**（持平）。
     *
     * 原因是这类错误是**级联**的：把 `expr` 从 `char*` 改成 `SlMap*` 只是把错误
     * 从"类型不兼容"挪成"整数字面量当字符串用"，总数不变。
     * 真正的修法在 **codegen** 一侧（比较/拼接要按操作数实际类型分派），
     * 而不是在类型推断里继续加规则。
     */
  }

  function analyzeFunctionTypes(stmt: any) {
    if (stmt.type !== 'FunctionDef') return;
    const name = stmt.name;
    const params = stmt.params || [];
    const localInts = new Set<string>();
    const localFloats = new Set<string>();
    const localStrings = new Set<string>();
    const localArrays = new Set<string>();
    const localObjects = new Set<string>();
    const localClosures = new Set<string>();
    const localObjectFields = new Map<string, Map<string, string>>();
    const localArrayElementTypes = new Map<string, string>();
    /** Locals that hold class instance pointers (e.g. `mob = mobs[i]`). */
    const localInstancePtrTypes = new Map<string, string>();

    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      localInts.add(pname);
    }
    const paramNameSet = new Set<string>(params.map((p: any) => (typeof p === 'string' ? p : p.name)));
    // 用结构预扫描的初步类型打底（跨函数信息，本函数体内看不到）
    params.forEach((p: any, i: number) => {
      const pn = typeof p === 'string' ? p : p.name;
      const seed = provisionalParamTypes.get(`${name}#${i}`);
      if (seed) setType(pn, seed);
    });
    /**
     * 本函数**自己拥有**的局部名（即使与顶层变量同名）。
     *
     * 为什么必须有这个判断：`collectLocalVars` 是**整程序**扫描，所以
     *   t = null                      // 顶层
     *   fn pExpect(tp) { ... t = pPeek() ... }
     * 里局部的 `t` 也被登记进 topLocals，于是"它是不是顶层变量"这个判断
     * 会把局部的 t 误判成全局，后续所有 `localInts.add('t')` 全被跳过 ——
     * t 保持 long long，生成 `sl_map_get(sl_t, ...)`。实测这一类占了
     * 上千条类型冲突中的绝大多数。
     *
     * 判据：本函数体内出现过对它的赋值，就说明这个函数用的是自己的局部变量。
     */
    const ownsLocal = (aname: string): boolean => {
      const owned = funcOwnedLocals.get(name);
      return !!owned && owned.has(aname);
    };
    /** Top-level implicit names used inside this function but not parameters (e.g. global `mobs`). */
    function isTopLevelCapturedName(aname: string): boolean {
      if (paramNameSet.has(aname)) return false;
      if (ownsLocal(aname)) return false;
      return topLocals.has(aname);
    }

    /**
     * 先按用法修正参数类型，再继续原有的局部变量分析。
     *
     * 必须放在 setType 定义之后、下面 paramTypes 计算之前：
     * setType 是函数声明（会提升），但 inferParamTypesFromUsage 是外层
     * compileToC 作用域里的函数声明，这里按普通调用使用即可。
     */
    function setType(tName: string, et: string) {
      if (!tName) return;
      if (et === 'char*') { localStrings.add(tName); localInts.delete(tName); localFloats.delete(tName); localArrays.delete(tName); localClosures.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (et === 'SlArray*') { localArrays.add(tName); localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localClosures.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (et === 'SlMap*') { localObjects.add(tName); localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localArrays.delete(tName); localClosures.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (et === 'SlClosure' || et === 'SlClosure2') { localClosures.add(tName); localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localArrays.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (et === 'double') { localFloats.add(tName); localInts.delete(tName); localStrings.delete(tName); localArrays.delete(tName); localClosures.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (et.startsWith('Sl') && et.endsWith('*') && et !== 'SlArray*' && et !== 'SlMap*') {
        localInstancePtrTypes.set(tName, et);
        localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localArrays.delete(tName); localClosures.delete(tName); localObjects.delete(tName);
      }
      else { localInts.add(tName); localFloats.delete(tName); localStrings.delete(tName); localArrays.delete(tName); localClosures.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
    }

    /**
     * 按参数在函数体里的用法推断参数类型（实现在 compileToC 作用域，函数与方法共用）。
     *
     * 必须在下面 paramTypes 计算之前执行；不覆盖已有更具体的结论
     * （只修正仍停留在默认 long long 的参数）。
     */
    inferParamTypesFromUsage(
      stmt.body,
      paramNameSet,
      (n) => localInts.has(n),
      setType,
      (n) => localStrings.has(n),
    );

    let localVarTypes = new Map<string, string>();

    /**
     * `isStringyExpr` 的函数内版本。`localExprType` 是函数作用域视角，
     * 不能拿 `exprType` 顶替，所以需要单独一份。
     */
    function isStringyLocal(expr: any): boolean {
      if (!expr) return false;
      if (isUserClassCtorCall(expr)) return false;
      return localExprType(expr) === 'char*';
    }

    function localExprType(expr: any): string {
      if (!expr) return 'long long';
      if (expr.type === 'Identifier') {
        const n = expr.name;
        /**
         * **形参不在 `localXxx` 集合里**（`analyzeFunctionTypes` 末尾会把它们删掉），
         * 于是 `fn f(x) { return x }` 的返回类型永远是 long long，即使 x 是
         * `SlMap*` / `char*` —— 函数体 `return x` 生成整数返回，gcc 报
         * `returning 'SlMap*' from a function with return type 'long long'`。
         * 先从本函数已推断好的形参类型表查，再走局部/全局集合。
         */
        if (paramNameSet.has(n) && name) {
          const pts = funcParamTypes.get(name);
          const pidx = params.findIndex((p0: any) => (typeof p0 === 'string' ? p0 : p0.name) === n);
          if (pts && pidx >= 0 && pts[pidx] && pts[pidx] !== 'long long') return pts[pidx];
        }
        if (localStrings.has(n)) return 'char*';
        if (localArrays.has(n)) return 'SlArray*';
        if (localObjects.has(n)) return 'SlMap*';
        if (localClosures.has(n)) return 'SlClosure';
        if (localFloats.has(n)) return 'double';
        if (localInstancePtrTypes.has(n)) return localInstancePtrTypes.get(n)!;
        /**
         * 本函数内没有结论时，交给全局的 exprType —— 顶层变量（含它们的元素类型、
         * 对象字段、函数返回类型）只有 exprType 看得到。
         * 典型：`t = pTokens[pPos]`，pTokens 是顶层 `[{...}]`（元素 SlMap*），
         * 只看 localStrings/localArrays/... 会得出 long long，
         * 于是 t 被推成整数，`sl_map_get(sl_t, "type", ...)` 满天飞。
         */
        if (isTopLevelCapturedName(n)) return exprType(expr);
        return 'long long';
      }
      if (expr.type === 'NumberLiteral' || expr.type === 'Number') {
        if (!Number.isInteger(expr.value)) return 'double';
        if (expr.raw && typeof expr.raw === 'string' && expr.raw.includes('.')) return 'double';
        return 'long long';
      }
      if (expr.type === 'StringLiteral' || expr.type === 'TextLiteral') return 'char*';
      if (expr.type === 'ArrayLiteral') return 'SlArray*';
      if (expr.type === 'ObjectLiteral' || expr.type === 'Object') return 'SlMap*';
      if (expr.type === 'Member') {
        if (expr.computed) {
          const oname = expr.object?.name || '';
          if (expr.object?.type === 'Identifier' && localArrays.has(oname) && localArrayElementTypes.has(oname)) {
            return localArrayElementTypes.get(oname)!;
          }
          if (expr.object?.type === 'Identifier' && arrayVars.has(oname) && arrayElementTypes.has(oname)) {
            return arrayElementTypes.get(oname)!;
          }
          // 顶层容器的元素类型只有全局 exprType 看得到（见上面 Identifier 分支的说明）
          if (expr.object?.type === 'Identifier' && isTopLevelCapturedName(oname)) {
            return exprType(expr);
          }
          return 'long long';
        }
        const objName = expr.object?.name
          || (expr.object?.type === 'Member' ? memberChainKey(expr.object) : '')
          || '';
        const propName = typeof expr.property === 'string' ? expr.property : (expr.property?.name || '');
        const fields = localObjectFields.get(objName);
        if (fields && fields.has(propName)) return fields.get(propName)!;
        if (localInstancePtrTypes.has(objName)) {
          const clsName = localInstancePtrTypes.get(objName)!.replace(/^Sl/, '').replace(/\*$/, '');
          const cls = classDefs.get(clsName);
          if (cls && cls.properties.has(propName)) return cls.properties.get(propName)!;
        }
        /**
         * **按字段名的证据**，与全局 `exprType` 的同一分支对齐（那里在对象级查询之后、
         * 兜底之前有 `fieldNameHints` 回退，这里原先没有）。
         *
         * 两个 `exprType` 对同一个表达式给出**不同答案**本身就是缺陷源：`localExprType`
         * 多用于**函数体内**的推断，缺了这条回退就会把 `s.object.name` 判成整数。
         *
         * 实测（TS CLC 编 `clc_cli_full.seed`）：`collectIntArraysInStmts` 里
         *   `push(found s.object.name)`
         * 的 `localExprType(s.object.name)` 返回 `long long` → `localArrayElementTypes`
         * 不登记 `found` → `funcReturnArrayElemTypes` 不登记该函数 → 调用点
         * `sub = collectIntArraysInStmts(...)` 的元素类型未知 → `for n in sub` 的
         * 循环变量被推成整数（见 §43）。
         */
        if (propName && fieldNameHints.has(propName)) return 'char*';
        /* 数组证据：该字段名出现在 for-in 的迭代对象里（见 fieldArrayNameHints）。 */
        if (propName && fieldArrayNameHints.has(propName)) return 'SlArray*';
        return 'long long';
      }
      if (expr.type === 'BinaryExpr' || expr.type === 'Binary' || expr.type === 'BinaryOp') {
        const op0 = String(expr.operator ?? '');
        if (op0 === '+' && (isStringyLocal(expr.left) || isStringyLocal(expr.right))) return 'char*';
        /**
         * `+` 数组分支与 exprType（1613 行）对齐：数组拼接 → SlArray*。
         */
        if (op0 === '+' && (localExprType(expr.left) === 'SlArray*' || localExprType(expr.right) === 'SlArray*')) return 'SlArray*';
        /**
         * 比较与位运算和 exprType（1620-1623 行）对齐：比较 → bool。
         * 此前 local 落 long long——`return a == b` 的函数返回类型推不出 bool。
         */
        if (op0 === '==' || op0 === '!=' || op0 === '<' || op0 === '>' || op0 === '<=' || op0 === '>=') return 'bool';
        if (op0 === '&' || op0 === '|' || op0 === '^' || op0 === '<<' || op0 === '>>' || op0 === '>>>') return 'long long';
        if (localExprType(expr.left) === 'double' || localExprType(expr.right) === 'double') return 'double';
        return 'long long';
      }
      /**
       * Logical 与 exprType（1942 行）对齐：and/or → bool。local 原先整支缺失
       * （落 long long）——`return a and b` 的函数同理推不出。
       */
      if (expr.type === 'Logical' || expr.type === 'LogicalExpr' || expr.type === 'And' || expr.type === 'Or') {
        return 'bool';
      }
      if (expr.type === 'Call' || expr.type === 'FunctionCall') {
        const calleeObj = expr.callee;
        const cname = calleeObj?.name || (typeof calleeObj === 'string' ? calleeObj : '');
        /**
         * `win32.<method>(...)` 的返回类型。
         *
         * 注册表 / 进程启动这几个内建在**控制台**模式下也可用，但类型必须在这里
         * 同样被认得 —— 否则 `k = win32.regSubKeyAt(...)` 会把 `char*` 塞进
         * `long long` 变量，gcc 直接报
         * `assignment to 'long long int' from 'char *' makes integer from pointer`。
         * （`exprType` 走的是 methodReturnTypes 表，这里是另一套推断，两处都要登记。）
         */
        if (calleeObj?.type === 'Member' && calleeObj.object?.name === 'win32') {
          const wProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          if (wProp === 'regGetString' || wProp === 'regSubKeyAt') return 'char*';
          if (wProp === 'regSubKeyCount' || wProp === 'regDeleteKey' || wProp === 'regDeleteValue' || wProp === 'shellExec') return 'long long';
        }
        if (cname === 'len') return 'long long';
        if (cname === 'charAt' || cname === 'substring' || cname === 'upper' || cname === 'lower' || cname === 'trim' || cname === 'replace' || cname === 'repeat' || cname === 'str' || cname === 'toString' || cname === 'strIndexOf' || cname === 'strIncludes' || cname === 'strLen') return 'char*';
        if (cname === 'split' || cname === 'filter' || cname === 'flat' || cname === 'fill' || cname === 'range' || cname === 'rangeRev' || cname === 'withCapacity') return 'SlArray*';
        /**
         * `map()` / `set()` 与 exprType 的同名分支**对齐**（1743 / 1748 行）：
         * 0 参 `map()` 是建图 → SlMap*、0 参 `set()` 是建集 → SlSet*。
         * 此前 localExprType 把 `map` 一律当数组映射 → SlArray*、`set` 整个
         * 不认识 → long long——函数内 `gFuncReturns = map()` 被登记成数组、
         * `savedDeclared = set()` 落 long long（实测 clc.seed 最后 1 条 +
         * clc_cli_full 的 save/restore 错型，§22.3/§23.3）。
         */
        if (cname === 'map' && !classDefs.has('Map')) {
          const margs = expr.arguments || expr.args || [];
          if (margs.length <= 1) return 'SlMap*';
          return 'SlArray*';
        }
        if (cname === 'set' && !classDefs.has('set') && !classDefs.has('Set')) {
          const sargs = expr.arguments || expr.args || [];
          if (sargs.length === 0) return 'SlSet*';
          return 'long long';
        }
        // 矩阵内置（与 exprType 的同名分支保持一致；matDet 是标量，不在此列）。
        if (cname === 'matmul' || cname === 'matAdd' || cname === 'matSub' || cname === 'matScale' ||
            cname === 'matTranspose' || cname === 'matZeros' || cname === 'matIdentity') return 'SlArray*';
        if (cname === 'matDet') return 'double';
        if (cname === 'reduce' || cname === 'sum') return 'long long';
        if (cname === 'avg') return 'double';
        if (cname === 'includes' || cname === 'startsWith' || cname === 'endsWith' || cname === 'indexOf' || cname === 'find' || cname === 'findIndex' || cname === 'every' || cname === 'some' || cname === 'has' || cname === 'mapHas' || cname === 'setHas') return 'long long';
        if (cname === 'codePointAt') return 'long long';
        if (cname === 'mapSet' || cname === 'mapGet' || cname === 'mapDelete' || cname === 'mapKeys' || cname === 'mapValues' || cname === 'mapEntries' || cname === 'mapSize' || cname === 'mapClear') {
          if (cname === 'mapGet') return 'long long';
          if (cname === 'mapKeys' || cname === 'mapValues' || cname === 'mapEntries') return 'SlArray*';
          if (cname === 'mapSize' || cname === 'mapDelete') return 'long long';
          if (cname === 'mapSet' || cname === 'mapClear') return 'long long';
        }
        if (cname === 'setAdd' || cname === 'setHas' || cname === 'setDelete' || cname === 'setSize' || cname === 'setToArray' || cname === 'setClear') {
          if (cname === 'setToArray') return 'SlArray*';
          return 'long long';
        }
        if (cname === 'gpuRange' || cname === 'gpuScale' || cname === 'gpuAdd' || cname === 'gpuMultiply' || cname === 'gpuMatmul' || cname === 'gpuMatmulTiled' || cname === 'cudaMatmul') return 'SlArray*';
        if (cname === 'gpuDot' || cname === 'gpuAvailable' || cname === 'cudaAvailable' || cname === 'cudaSum') return 'long long';
        if (cname === 'sqrt' || cname === 'sin' || cname === 'cos' || cname === 'tan'
            || cname === 'log' || cname === 'exp'
            || cname === 'asin' || cname === 'acos' || cname === 'atan' || cname === 'atan2'
            || cname === 'log2' || cname === 'log10') {
          /**
           * 无条件 double 组——与 exprType（1774-1790 行）逐项对齐。此前 local
           * 缺 asin 系/log2/log10（落 long long）、且把 sqrt 系错放实参传染组
           * （整型实参也被传染，与 exprType 不一致）。
           */
          return 'double';
        }
        if (cname === 'abs' || cname === 'pow' || cname === 'min' || cname === 'max') {
          /**
           * 实参传染组：首实参 double → double，否则 long long（exprType 同款）。
           * 此前 local 缺 pow/min/max → 函数内 `x = max(a 1.5)` 的 double 被截断登记。
           */
          const callArgs = expr.arguments || expr.args || [];
          if (callArgs.length > 0 && localExprType(callArgs[0]) === 'double') return 'double';
        }
        if (cname === 'random') {
          /* Lowering 与 exprType 同一分支（1795 行）：0 参 → [0,1) double；1+ 参 → 整数。 */
          const ra = expr.arguments || expr.args || [];
          if (ra.length >= 1) return 'long long';
          return 'double';
        }
        /**
         * **返回容器/字符串的内置**——此前 local 整组缺失，落 long long：
         * 函数内 `sorted = arr_sort(a)` / `j = join(a "")` / `env = getEnv(k)`
         * 的赋值目标全部被登记成 long long（§25.1 清单的 Call 行）。
         * 只补**与 long long 默认有分歧**的项；pop/shift/indexOf/time 等本来就
         * 是 long long，不重复登记。
         */
        if (cname === 'reverse' || cname === 'sort' || cname === 'slice' || cname === 'concat'
            || cname === 'args' || cname === 'values') return 'SlArray*';
        if (cname === 'join' || cname === 'format' || cname === 'getEnv' || cname === 'replaceAll'
            || cname === 'toLower' || cname === 'toUpper') return 'char*';
        const ret = funcReturnTypes.get(cname);
        return ret || 'long long';
      }
      if (expr.type === 'ArrowFunction' || expr.type === 'Arrow' || expr.type === 'Function') {
        /**
         * 按**参数数**区分 SlClosure/SlClosure2——compileClosure 生成结构体时
         * 按 arity 选型（2 参 → SlClosure2），声明/赋值若一律 SlClosure 就是
         * `incompatible types: SlClosure ← SlClosure2`（实测 island_problems 的
         * 自递归闭包 dfs(2 参) 2 条）。exprType 的 Identifier 路径（1445 行）
         * 早已按 closureParamCounts 区分，这里对齐的是**表达式**路径。
         */
        const cpc = (expr.params || []).length;
        return closureTypeForParams(cpc);
      }
      if (expr.type === 'UnaryExpr' || expr.type === 'Unary') {
        if (expr.operator === '-' || expr.operator === '+') return localExprType(expr.operand);
        return 'long long';
      }
      if (expr.type === 'ConditionalExpr' || expr.type === 'Conditional' || expr.type === 'TernaryExpr') {
        const thenType = localExprType(expr.consequent || expr.then);
        const elseType = localExprType(expr.alternate || expr.else);
        if (thenType === 'double' || elseType === 'double') return 'double';
        if (thenType !== 'long long') return thenType;
        return elseType;
      }
      return 'long long';
    }

    function analyzeNode(node: any) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(analyzeNode); return; }

      /**
       * **脱糖后的嵌套 fn（`name = fn(...){...}` 赋值，见 compileToC 的
       * desugarNestedFns）**：函数内赋值形态的闭包也需要 paramCounts /
       * returnTypes 登记——调用路径（closureTypeVars / funcLocalVarTypes 判定）
       * 与 C 侧闭包调用都查这两张表。顶层 VarDecl 路径有自己的登记（4794 行
       * 一带），这里补赋值形态。
       */
      if ((node.type === 'Assignment' || node.type === 'Assign' || node.type === 'VarDecl' || node.type === 'LetDecl')
          && node.value && (node.value.type === 'Function' || node.value.type === 'ArrowFunction' || node.value.type === 'Arrow')) {
        const aName = (node.target || node.left)?.name || node.name;
        if (aName) {
          closureParamCounts.set(aName, (node.value.params || []).length);
          /**
           * **闭包返回类型在分析期即计算**（第二十九轮）：computeClosureTypes
           * 用闭包自有作用域类型（临时表键）求 retType——此前用外层上下文的
           * localExprType，`return node`（闭包内 `node = {...}`）推不出 →
           * `t = makeTree(d)` 的 decl 落 long long、调用结果带 (SlMap*) 强转。
           * 顺带把闭包自有 varTypes 落到 funcLocalVarTypes[aName]——
           * codegen 期 compileClosure 会以同内容重设（幂等）。
           */
          const ctInfoA = computeClosureTypes(node.value, closureParamHints.get(aName) || []);
          if (ctInfoA.retType !== 'long long') closureReturnTypes.set(aName, ctInfoA.retType);
          funcLocalVarTypes.set(aName, ctInfoA.varTypes);
        }
      }
      if (node.type === 'FunctionDef') {
        const nestedName = node.name;
        if (nestedName) {
          localClosures.add(nestedName);
          localInts.delete(nestedName);
          localFloats.delete(nestedName);
          localStrings.delete(nestedName);
          localArrays.delete(nestedName);
          closureParamCounts.set(nestedName, (node.params || []).length);
        }
        if (node.body) {
          const bodyArr = Array.isArray(node.body) ? node.body : [node.body];
          /**
           * **闭包体分析沙箱**：嵌套函数体内的 setType（for-in 循环变量、赋值
           * 目标……）不得外泄到外层函数的类型集合。泄漏实测后果：闭包自己的
           * for-in 变量 `r` 进入外层 funcLocalVarTypes → scanBodyLocals 的
           * isFreeName 把它当外层作用域名（parentScopeVars 命中）→ 不进
           * bodyLocalVars → scanCaptured 把它当 func 级捕获进 ctx → 字段
           * long long → `_c->r->len` invalid-type（backtracking/dfs 系的
           * invalid-type-arg 主族）。nestedRetType 计算在沙箱内完成。
           */
          const snap = {
            ints: new Set(localInts), floats: new Set(localFloats), strings: new Set(localStrings),
            arrays: new Set(localArrays), objects: new Set(localObjects), closures: new Set(localClosures),
            objFields: new Map(localObjectFields), arrElems: new Map(localArrayElementTypes),
            instPtrs: new Map(localInstancePtrTypes),
          };
          bodyArr.forEach(analyzeNode);
          if (nestedName) {
            let nestedRetType = 'long long';
            for (const s of bodyArr) {
              if ((s.type === 'Return' || s.type === 'ReturnStatement') && s.value) {
                const et = localExprType(s.value);
                if (et !== 'long long') { nestedRetType = et; break; }
              }
            }
            if (nestedRetType !== 'long long') {
              closureReturnTypes.set(nestedName, nestedRetType);
            }
          }
          localInts.clear(); snap.ints.forEach((x) => localInts.add(x));
          localFloats.clear(); snap.floats.forEach((x) => localFloats.add(x));
          localStrings.clear(); snap.strings.forEach((x) => localStrings.add(x));
          localArrays.clear(); snap.arrays.forEach((x) => localArrays.add(x));
          localObjects.clear(); snap.objects.forEach((x) => localObjects.add(x));
          localClosures.clear(); snap.closures.forEach((x) => localClosures.add(x));
          localObjectFields.clear(); snap.objFields.forEach((v2, k2) => localObjectFields.set(k2, v2));
          localArrayElementTypes.clear(); snap.arrElems.forEach((v2, k2) => localArrayElementTypes.set(k2, v2));
          localInstancePtrTypes.clear(); snap.instPtrs.forEach((v2, k2) => localInstancePtrTypes.set(k2, v2));
        }
        return;
      }

      if (node.type === 'Member' && !node.computed) {
        const objName = node.object?.name || '';
        const propName = typeof node.property === 'string' ? node.property : (node.property?.name || '');
        if (objName && propName && node.object?.type === 'Identifier') {
          for (const [clsName, cls] of classDefs) {
            if (cls.properties.has(propName) && !localStrings.has(objName) && !localArrays.has(objName) && !localObjects.has(objName) && !localFloats.has(objName)) {
              if (!localInts.has(objName) || params.some((p: any) => (typeof p === 'string' ? p : p.name) === objName)) {
                localVarTypes.set(objName, `Sl${clsName}*`);
                localInts.delete(objName);
              }
            }
          }
        }
      }
      if (node.type === 'ForIn') {
        const iterExpr = node.iterable;
        const keyVar = node.variable || node.keyVar || node.name || 'item';
        if (iterExpr) {
          const it = localExprType(iterExpr);
          if (it === 'SlArray*') {
            if (iterExpr.type === 'Identifier' && !isTopLevelCapturedName(iterExpr.name)) {
              setType(iterExpr.name, 'SlArray*');
            }
            let elemType = 'long long';
            if (iterExpr.type === 'Identifier' && localArrayElementTypes.has(iterExpr.name)) {
              elemType = localArrayElementTypes.get(iterExpr.name)!;
            } else if (iterExpr.type === 'ArrayLiteral') {
              const elements = iterExpr.elements || [];
              if (elements.length > 0) elemType = localExprType(elements[0]);
            } else if (iterExpr.type === 'Call' || iterExpr.type === 'FunctionCall') {
              const calleeObj = iterExpr.callee;
              const calleeName = calleeObj?.name || '';
              if (calleeName === 'split') elemType = 'char*';
              if (calleeObj?.type === 'Member') {
                const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
                const srcName = calleeObj.object?.name || '';
                if (methodProp === 'filter' && srcName && localArrayElementTypes.has(srcName)) {
                  elemType = localArrayElementTypes.get(srcName)!;
                } else if (methodProp === 'map' && srcName && localArrayElementTypes.has(srcName)) {
                  const fnArg = (iterExpr.arguments || iterExpr.args || [])[0];
                  if (fnArg) {
                    elemType = inferClosureReturnType(fnArg, localArrayElementTypes.get(srcName) || 'long long', srcName);
                  }
                } else if (['slice', 'reverse', 'sort'].includes(methodProp) && srcName && localArrayElementTypes.has(srcName)) {
                  elemType = localArrayElementTypes.get(srcName)!;
                }
              }
            }
            if (keyVar) setType(keyVar, elemType);
          } else if (it === 'SlMap*') {
            if (iterExpr.type === 'Identifier' && !isTopLevelCapturedName(iterExpr.name)) setType(iterExpr.name, 'SlMap*');
            if (keyVar) setType(keyVar, 'char*');
          } else if (it === 'char*') {
            if (keyVar) setType(keyVar, 'char*');
          }
        }
      }
      if (node.type === 'Member' && node.computed) {
        const obj = node.object;
        /**
         * `p[i][j]` —— **双重下标是「p 的元素是数组」的正面证据**。
         *
         * 二维数组参数（`fn f(grid)` + `grid[i][j]`）此前推不出元素类型，
         * `grid[0]` 就落到整数访问器 `sl_arr_get`，于是 `len(grid[0])` 生成
         * `sl_arr_len(<long long>)` → `makes pointer from integer`。
         * 实测 7 个文件卡在这一条（`scn_bfs_problems` / `scn_peak_finding` / …）。
         *
         * 用「用法证据」而不是「从调用点传播」：调用点传播要建全程序的调用图，
         * 而 `p[i][j]` 是函数体内**自足**的证据，成本低得多。
         */
        if (obj && obj.type === 'Member' && obj.computed) {
          const root = obj.object;
          if (root?.type === 'Identifier' && !isTopLevelCapturedName(root.name)) {
            const cur = arrayElementTypes.get(root.name);
            if (cur === undefined || cur === 'long long') arrayElementTypes.set(root.name, 'SlArray*');
            if (!arrayVars.has(root.name)) setType(root.name, 'SlArray*');
          }
        }
        if (obj && obj.type === 'Identifier' && !isTopLevelCapturedName(obj.name)) {
          /**
           * 计算成员访问 `obj[k]` 把 obj 当数组 —— 但**不能覆盖已知的映射**。
           *
           * `cache = {}` 已经在 Assignment 分支里被登记为 `SlMap*`
           * （`localObjects.add`），这里若无条件 `setType('SlArray*')`，
           * 就会把「用 `{}` 初始化出来的映射变量」声明成数组：
           *   `SlArray* sl_cache = 0;`
           *   `sl_cache = ({ SlMap* _obj_1 = sl_map_new(4); … });`
           * → gcc `assignment to 'SlArray *' from incompatible pointer type 'SlMap *'`。
           *
           * 实测这是「指针类型不匹配」类里 19 个文件的唯一原因
           * （`tests/seed/scenarios/scn_advanced_memoization.seed` 的 `cache[key]`）。
           */
          if (!localObjects.has(obj.name)) setType(obj.name, 'SlArray*');
        }
      }
      /**
       * `param.field` → 参数是映射（试验开关）。
       *
       * 用 `SEED_CLC_MEMBER_MAP=1` 打开，避免影响默认路径；配合
       * `SEED_CLC_SOLVER=...` 用于评估"成员访问证据"这条规则是否划算。
       */
      if (process.env.SEED_CLC_MEMBER_MAP && node.type === 'Member' && !node.computed) {
        const obj = node.object;
        const prop = typeof node.property === 'string' ? node.property : (node.property?.name || '');
        if (obj && obj.type === 'Identifier' && !isTopLevelCapturedName(obj.name) && localInts.has(obj.name)
            && prop && prop !== 'length' && prop !== 'len') {
          setType(obj.name, 'SlMap*');
        }
      }
      if ((node.type === 'BinaryExpr' || node.type === 'Binary' || node.type === 'BinaryOp') && node.operator === '+') {
        const lt = localExprType(node.left);
        const rt = localExprType(node.right);
        /**
         * **只有本函数自己的局部变量才允许被这条规则改判。**
         *
         * 这条规则的意图是：`x + "lit"` 里 `x` 大概是字符串。但 SeedLang 的 `+`
         * 对**整数/浮点做了重载**（`"pos " + pPos` 是合法的，会把数字转成字符串），
         * 所以"另一边是字符串 ⇒ 这一边也是字符串"是**不成立**的。
         *
         * 实测（TS CLC 编 `clc_cli_full.seed`）：`pExpect` 里的
         *   `print("Parse error at pos " + pPos + ": expected " + tp + ...)`
         * 把**全局整数** `pPos` 标成 `char*`，于是同函数里 `while j < pPos + 3`
         * 被降成 `sl_strcat_fr(sl_pPos, sl_itoa(3))` —— **整数加法变成字符串拼接**，
         * TS 产物因此连自己都解析不了（`Parse error: unexpected token 0 (0)`）。
         *
         * 顶层名字的类型必须由**顶层分析**决定，不能被某个函数的用法改判 ——
         * 本函数里其它每一条分类规则都带 `isTopLevelCapturedName` 防护，只有这条漏了。
         *
         * **"已经有数值证据的局部也不能被改判"**（本轮补上）—— 同一条不成立推理
         * 在**函数局部**上照样会出事。实测种子里的 `gCStmt`：
         *
         * ```
         * cap = len(stmt.value.elements)        // cap 是整数
         * if cap < 4 { cap = 4 }
         * code = pad + stmt.name + " = sl_v_arr_new_i64(" + cap + ");\n"
         * ```
         *
         * `"…（字符串）…" + cap` 让 `cap` 被改判成 `char*`，于是生成
         *   `char* sl_cap = 0; … sl_cap = sl_arr_len(…); … sl_release_str(sl_cap);`
         * —— 把一个**整数当指针释放**。`a = [4,5,6]` 这类含数组字面量的程序
         * 全都因此崩在 `gCStmt` 里（跟踪版分配器给出
         * `sl_release_str -> sl_dbg_free -> 0xC0000005`，未插桩时是堆损坏 0xC0000374）。
         *
         * 拼接本身就允许整数操作数（`str(int) + "x"`），所以"已登记为整数/浮点"
         * 的局部不需要被这条规则兜住。
         */
        /**
         * **"已经有真正的数值证据"**：赋值/推导出来的整数或浮点局部。
         *
         * ⚠️ 不能只看 `localInts` —— **形参会在一开始被无条件塞进 `localInts`**
         * （见上面的 `for (const p of params) localInts.add(pname)`），那只是默认值。
         * 实测：把形参也算作"数值证据"，`pExpect(tp)` 里的 `tp` 就不再被
         * `"expected " + tp` 改判成字符串 → 报错信息变成
         * `Parse error at pos 4: expected 140701633049082 got RPAREN`（指针被当整数打印），
         * TS 产物连 `print(7)` 都解析不了。
         */
        const numericLocal = (n: any): boolean => !!n && n.type === 'Identifier'
          && !paramNameSet.has(n.name)
          && (localInts.has(n.name) || localFloats.has(n.name));
        if (lt === 'char*' && node.right && node.right.type === 'Identifier'
            && !isTopLevelCapturedName(node.right.name) && !numericLocal(node.right)) {
          setType(node.right.name, 'char*');
        }
        if (rt === 'char*' && node.left && node.left.type === 'Identifier'
            && !isTopLevelCapturedName(node.left.name) && !numericLocal(node.left)) {
          setType(node.left.name, 'char*');
        }
      }
      /**
       * 字符串**比较**也要能回推类型。
       *
       * 此前只处理 `+`（字符串拼接），于是 `fn isAlpha(c) { return c >= "a" && c <= "z" }`
       * 里的 `c` 推不出 `char*`，保持默认整数；而调用处传的是
       * `charAt(source i)`（返回 `char*`），于是
       *   `static inline long long sl_isAlpha(long long sl_c)`
       * 收下一个 `char*` 实参 —— gcc 报 `makes integer from pointer without a cast`。
       *
       * 判据：比较运算符的**任一侧是字符串字面量**时，另一侧的标识符按字符串处理。
       * 这是种子代码里字符判定的标准写法（`c >= "a"`），语义上明确。
       */
      if ((node.type === 'BinaryExpr' || node.type === 'Binary' || node.type === 'BinaryOp')
          && ['==', '!=', '<', '>', '<=', '>='].includes(String(node.operator ?? ''))) {
        const pairs: Array<[any, any]> = [[node.left, node.right], [node.right, node.left]];
        for (const [a, b] of pairs) {
          if (a?.type === 'Identifier' && b
              && (b.type === 'StringLiteral' || b.type === 'TextLiteral')
              && !isTopLevelCapturedName(a.name)) {
            setType(a.name, 'char*');
          }
          /**
           * `mapVar.field == "literal"` → 该字段是**字符串**。
           *
           * 实测（TS CLC 编 `clc_cli_full.seed`）：`parsePrimary` 里的
           *   `if t.type == "NUMBER" { ... }`
           * 中 `t.type` 被当成 `long long`，于是生成
           *   `if (sl_to_int(sl_map_get(sl_t, "type", sl_int(0))) == "NUMBER") {`
           * —— **整数与指针比较，恒为 false**。TS 产物因此在**第一个 token**
           * 就判定失败，报 `Parse error: unexpected token 0 (0)`（`sl_to_int` 把
           * 字符串转成了 0）。
           *
           * 字段类型登记进 `localObjectFields` 后，会以 `${objName}_${fname}`
           * 的形式进入 `funcLocalVarTypes`，供 `exprType` 的 Member 分支查询。
           */
          if (a?.type === 'Member' && !a.computed && a.object?.type === 'Identifier'
              && b && (b.type === 'StringLiteral' || b.type === 'TextLiteral')) {
            const fo = a.object.name;
            const fp = typeof a.property === 'string' ? a.property : (a.property?.name || '');
            /**
             * 判据不能只看 `localObjects`：**形参**被有意从按函数的局部类型表里删掉了
             * （`analyzeFunctionTypes` 末尾 `localVarTypes.delete(pname)`）。
             *
             * 动机（实测的真问题）：TS 产物编译 `x = 1` 时生成 `/* unknown stmt: 0 *\/`
             * —— `gCStmt(stmt: any indent)` 里 `stmt.type` 读成了整数 0，
             * 于是整个 Assignment 分支都没命中。
             *
             * **但加上 `localExprType(a.object) === 'SlMap*'` 这一条实测无效**：
             * 种子生成 C 逐字节未变（412831 字节不变），`unknown stmt: 0` 依旧。
             * 说明 `stmt` 在那个位置既不在 `localObjects` 里、`localExprType` 也没判成 `SlMap*`。
             * 本轮保留这条判据（对语料是 no-op，仅作护栏），真正的根因仍待定位。
             */
            const objIsMap = localObjects.has(fo) || localExprType(a.object) === 'SlMap*';
            if (fo && fp && objIsMap) {
              let fm = localObjectFields.get(fo);
              if (!fm) { fm = new Map<string, string>(); localObjectFields.set(fo, fm); }
              fm.set(fp, 'char*');
              // 同时登记为**跨函数**提示：别的函数里同名字段也按字符串处理
              fieldTypeHints.set(`${fo}_${fp}`, 'char*');
            }
          }
        }
      }
      if (node.type === 'Call' || node.type === 'FunctionCall') {
        const calleeObj = node.callee;
        const cname = calleeObj?.name || (typeof calleeObj === 'string' ? calleeObj : '');
        const args = node.arguments || node.args || [];
        // 统一按内置实参表登记（字符串 / 数组 / 映射 / 集合都在表里）
        applyBuiltinArgType(cname, args, (an, at) => {
          if (!isTopLevelCapturedName(an)) setType(an, at);
        });
        /**
         * **用户函数：形参带 `[T]` 标注时，把调用处的实参标识符登记为数组。**
         *
         * `funcParamAnnotElemTypes` 目前只影响 for-in 的访问器选择与元素类型，
         * 也就是标注只帮到了**被调用者体内**；**调用者**这边的局部变量类型完全没被影响。
         *
         * 实测（TS CLC 编 `clc_cli_full.seed`）：`gCompileFunc` 里
         *   `body = funcNode.body`          → `funcNode` 是 `any`，成员访问推成 `long long`
         *   `gCollectVars(body localVars)`  → 首参标注 `[any]`，这里当数组用
         * 于是生成 `long long sl_body = ...`，却又写 `sl_body->encoding` / `sl_arr_get(sl_body …)`
         * —— 8 条 `invalid type argument of '->' (have 'long long int')`。
         *
         * 这是"联合修复"缺的另一半：形参标注必须同时约束**调用点**，
         * 调用者的声明才能和使用方式一致。
         */
        if (calleeObj?.type === 'Identifier') {
          const annotArrIdx = funcAnnotArrayParamIdx.get(cname);
          if (annotArrIdx) {
            for (const ai of annotArrIdx) {
              const a0 = args[ai];
              if (a0 && a0.type === 'Identifier' && !isTopLevelCapturedName(a0.name)) {
                setType(a0.name, 'SlArray*');
              }
            }
          }
          /**
           * 实参是**成员访问**时，按**被调用者形参的声明类型**登记字段提示。
           *
           * `funcParamTypes` 是**被调用者真正会按什么类型解引用**的权威来源
           * （含 `: any` 这类标注推出来的 `SlMap*`）。调用点若不跟着改，
           * 生成的就是"传整数、被当指针解引用"。
           *
           * 实测：`isIntArrayInit(expr: any)` 里 `sl_isIntArrayInit(SlMap* sl_expr)`，
           * 而调用点生成 `sl_isIntArrayInit(sl_to_int(sl_map_get(sl_stmt, "value", …)))`
           * —— 传进去一个整数，函数内 `sl_map_get(sl_expr, "type", …)` 立刻访问违例，
           * 这就是 TS 产物启动即 0xC0000005 的最后一环。
           *
           * 只登记**指针类**形参，且不覆盖已有结论。
           */
          const declaredParams = funcParamTypes.get(cname);
          if (declaredParams) {
            args.forEach((a0: any, ai: number) => {
              if (!a0 || a0.type !== 'Member' || a0.computed) return;
              if (a0.object?.type !== 'Identifier') return;
              const want = declaredParams[ai];
              if (!want || !want.endsWith('*')) return;
              const pn0 = typeof a0.property === 'string' ? a0.property : (a0.property?.name || '');
              const hk0 = pn0 ? `${a0.object.name}_${pn0}` : '';
              if (hk0 && !fieldTypeHints.has(hk0)) fieldTypeHints.set(hk0, want);
            });
          }
        }
        // `len` 的表项故意留空：字符串和数组都可能，这里保持原有兼容行为
        // （只在不可能是字符串时才当数组）。
        if (cname === 'len' && args.length > 0 && args[0].type === 'Identifier') {
          if (!isTopLevelCapturedName(args[0].name) && !localStrings.has(args[0].name)) setType(args[0].name, 'SlArray*');
        }
        if (cname === 'push' && args.length >= 2 && args[0].type === 'Identifier') {
          if (!localArrayElementTypes.has(args[0].name)) {
            const elemType = localExprType(args[1]);
            if (elemType && elemType !== 'long long') {
              localArrayElementTypes.set(args[0].name, elemType);
            }
          }
        }
        if ((cname === 'map' || cname === 'filter') && args.length > 0 && args[0].type === 'Identifier') {
          if (!isTopLevelCapturedName(args[0].name)) setType(args[0].name, 'SlArray*');
        }
        if (calleeObj?.type === 'Identifier' && localInts.has(cname)) {
          setType(cname, 'SlClosure');
        }
        /**
         * **尝试过、已回退**：把实参的期望类型回推给成员表达式
         * （`gCollectVars(s.body vars)` → 认为 `s` 是映射）。
         *
         * 动机：`gCollectVars` / `hasSideEffectStmt` / `inferIntArraysFromStmts`
         * 的首参是 `[any]`，调用处传的全是 `s.then` / `s.body` 这类映射字段，
         * 而 `s` 被推成整数，于是 `sl_map_get(...)` 被降成 `sl_to_int(...)`。
         *
         * 实测：规则**确实触发了 12 次**（已用临时探针确认），但
         * bootstrap 错误数**完全不变**（1309 → 1309），只让 2 个 seed 变体的
         * 生成代码发生等价改写。说明 CLC 的类型集合**并不控制成员访问的降级方式** ——
         * 把 `s` 登记成映射，并不会让 `s.body` 变成 `sl_map_get(...).mval`。
         * 既然没有可观测收益，就不保留这段复杂度。
         */
      }
      /**
       * `let s = "hi"`（VarDecl/LetDecl）与 `s = "hi"`（Assignment）走同一条
       * 初始化登记路径。此前只收 Assignment——函数内 let 的**字面量初始化**
       * 没人登记：变量不进 `funcLocalVarTypes` → 声明缺失（`sl_s = "hi";` 没有
       * `long long sl_s` 那行）、`return s` 落 long long 孔（实测
       * `fn t() { let s = "hi"  return s }` → `static inline long long sl_t()`，
       * 新旧编译器逐字节同错）。语料里大量 let 靠**后续用法**（len/push/比较/
       * 内置实参表）补救，只有"初始化是唯一证据"的形态会踩中——同
       * `ensureFieldLiteralTypesScanned`（§19.1 字段证据）的函数内变量同构缺口。
       */
      if (node.type === 'Assignment' || node.type === 'Assign'
          || node.type === 'VarDecl' || node.type === 'LetDecl') {
        const t = node.target || node.left
          || (node.name ? { type: 'Identifier', name: node.name } : null);
        const v = node.value || node.right || node.init;
        /**
         * `m[k] = v` → 登记映射的**值类型**（对应数组侧的 `arrayElementTypes`）。
         * 只登记 Identifier 形态的目标；闭包字段（`_c->m`）等形态暂不覆盖。
         */
        if (t?.type === 'Member' && t.computed && t.object?.type === 'Identifier') {
          const vt = localExprType(v);
          const cur = mapValueTypes.get(t.object.name);
          if (cur === undefined || (cur === 'long long' && vt !== 'long long')) {
            mapValueTypes.set(t.object.name, vt);
          }
        }
        if (t?.type === 'ArrayLiteral') {
          const elements = t.elements || [];
          const valType = localExprType(v);
          for (let i = 0; i < elements.length; i++) {
            const el = elements[i];
            if (el.type === 'Identifier') {
              if (valType === 'SlArray*') {
                setType(el.name, 'long long');
              } else {
                setType(el.name, 'long long');
              }
            } else if (el.type === 'SpreadElement' || el.operator === '...') {
              const restName = el.argument?.name || el.name;
              if (restName) setType(restName, 'SlArray*');
            }
          }
        }
        const tName = t?.name || (typeof t === 'string' ? t : null);
        if (tName && v) {
          let et = localExprType(v);
          /**
           * **函数局部分析无结论时回退全局 exprType。**
           *
           * `collectFuncOwnedLocals` 的 ownsLocal 启发式（"函数内赋值过 → 是自己的
           * 局部"）会把函数内修改的**顶层全局**也当私有局部（本仓库种子大量用
           * `gXxx = ...` 全局可变状态），于是 `localExprType` 在 Identifier 分支
           * 提前返回 long long、拒绝查全局。实测形态：保存/恢复对
           *   saved = gDeclaredVars   // 顶层 `= set()` 的集合，函数内清空/恢复
           *   ... gDeclaredVars = saved
           * 目标 `savedDeclared` 被声明成 long long，两个方向各报一条
           * int-conversion（clc.seed 2 条 + clc_cli_full 5 条）。
           *
           * 只在局部结论是"没推出来"默认值时回退：任何已有局部结论（localXxx
           * 集合）都不会走到这里，不会推翻影子变量等既有判定。
           */
          if ((et === 'long long' || !et)
              && (v.type === 'Identifier' || v.type === 'Call' || v.type === 'FunctionCall')) {
            /**
             * Call 源也回退：`savedDeclared = set()` 的源是 0 参内置，localExprType
             * 原先不认识 `set`（→ long long），只有 Identifier 源能走全局回退——
             * 顶层 `= set()`（exprType 路径）能对、函数内同样的写法不对。
             */
            const etG = exprType(v);
            if (etG && etG !== 'long long') et = etG;
          }
          if (et === 'SlMap*' && (v.type === 'ObjectLiteral' || v.type === 'Object')) {
            localObjects.add(tName);
            localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localArrays.delete(tName);
            const entries = v.entries || [];
            const fields = new Map<string, string>();
            for (const entry of entries) {
              if (entry.kind === 'property') {
                const ft = localExprType(entry.value);
                fields.set(entry.key, ft);
              }
            }
            localObjectFields.set(tName, fields);
          } else {
            setType(tName, et);
            if (et === 'SlArray*' && v.type === 'ArrayLiteral') {
              const elements = v.elements || [];
              if (elements.length > 0) {
                const elemEt = localExprType(elements[0]);
                localArrayElementTypes.set(tName, elemEt);
                if (elemEt === 'SlMap*' && (elements[0].type === 'ObjectLiteral' || elements[0].type === 'Object')) {
                  const entries = elements[0].entries || [];
                  const fields = new Map<string, string>();
                  for (const entry of entries) {
                    if (entry.kind === 'property') {
                      fields.set(entry.key, localExprType(entry.value));
                    }
                  }
                  localObjectFields.set(tName, fields);
                }
              }
            } else if (et === 'SlArray*' && (v.type === 'Call' || v.type === 'FunctionCall')) {
              const calleeObj = v.callee;
              if (calleeObj?.type === 'Identifier') {
                const calleeName = calleeObj.name;
                const funcRetElemType = funcReturnArrayElemTypes.get(calleeName)
                  || BUILTIN_ARRAY_ELEM_TYPES[calleeName];
                if (funcRetElemType) {
                  localArrayElementTypes.set(tName, funcRetElemType);
                } else if (['sort', 'reverse', 'slice', 'filter', 'unique', 'flat'].includes(calleeName)) {
                  /**
                   * 传播：这些内置返回的数组与第一个实参的元素类型相同。
                   * 缺这条，`sorted = sort(lines)` 的元素类型退成 long long，
                   * 下标读取走 sl_arr_get（i64 访问器）→ 字符串数组生成非法 C。
                   * 实测：AI模型测试实验 清洗管道 probe_clean.seed（NOTES.md 坑 1.7）。
                   */
                  const firstArg = (v.arguments || v.args || [])[0];
                  if (firstArg && firstArg.type === 'Identifier') {
                    const srcElem = localArrayElementTypes.get(firstArg.name)
                      ?? arrayElementTypes.get(firstArg.name);
                    if (srcElem) localArrayElementTypes.set(tName, srcElem);
                  }
                }
              }
              if (calleeObj?.type === 'Member') {
                const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
                const srcName = calleeObj.object?.name || '';
                if (methodProp === 'filter' && srcName && localArrayElementTypes.has(srcName)) {
                  const srcElemType = localArrayElementTypes.get(srcName)!;
                  localArrayElementTypes.set(tName, srcElemType);
                  if (srcElemType === 'SlMap*' && localObjectFields.has(srcName)) {
                    localObjectFields.set(tName, new Map(localObjectFields.get(srcName)!));
                  }
                } else if (methodProp === 'map' && srcName && localArrayElementTypes.has(srcName)) {
                  const fnArg = (v.arguments || v.args || [])[0];
                  if (fnArg) {
                    const fnRetType = inferClosureReturnType(fnArg, localArrayElementTypes.get(srcName) || 'long long', srcName);
                    localArrayElementTypes.set(tName, fnRetType);
                    if (fnRetType === 'SlMap*' && localObjectFields.has(srcName)) {
                      localObjectFields.set(tName, new Map(localObjectFields.get(srcName)!));
                    }
                  }
                } else if (methodProp === 'slice' && srcName && localArrayElementTypes.has(srcName)) {
                  localArrayElementTypes.set(tName, localArrayElementTypes.get(srcName)!);
                } else if (methodProp === 'reverse' && srcName && localArrayElementTypes.has(srcName)) {
                  localArrayElementTypes.set(tName, localArrayElementTypes.get(srcName)!);
                } else if (methodProp === 'sort' && srcName && localArrayElementTypes.has(srcName)) {
                  localArrayElementTypes.set(tName, localArrayElementTypes.get(srcName)!);
                }
              }
            } else if (et === 'SlArray*' && v.type === 'Identifier') {
              const srcName = v.name;
              if (srcName && localArrayElementTypes.has(srcName)) {
                localArrayElementTypes.set(tName, localArrayElementTypes.get(srcName)!);
              }
              if (srcName && arrayElementTypes.has(srcName)) {
                localArrayElementTypes.set(tName, arrayElementTypes.get(srcName)!);
              }
            } else if ((v.type === 'Member' || v.type === 'Index') && et !== 'long long') {
              /**
               * `t = pTokens[pPos]` / `x = obj.field` —— 类型 = 元素/字段类型。
               * 上面的 `setType(tName, et)` 已经写入，这里保留分支以说明意图：
               *   fn pAdvance() { t = pTokens[pPos] ... return t }
               *   fn pExpect(tp) { t = pAdvance() ... }
               * 否则 t 一路是 long long，生成 `sl_map_get(sl_t, "type", ...)`。
               */
            }
          }
        }
      }
      if (node.type === 'Identifier' && node.name) {
        const n = node.name;
        if (topLocals.has(n) || stringVars.has(n) || arrayVars.has(n) || objectVars.has(n)) {
          funcReferencedTopVars.add(n);
        }
      }
      for (const val of Object.values(node)) {
        /**
         * **不进闭包体**（Function/ArrowFunction/Arrow 表达式）：闭包自己的
         * 局部量不得经泛型递归外泄到外层函数的类型集合——泄漏让
         * scanBodyLocals 的 isFreeName 把闭包自己的 for-in 变量当外层
         * 作用域名（parentScopeVars 命中）→ 不进 bodyLocalVars → 被
         * scanCaptured 捕获进 ctx → 字段 long long（backtracking/dfs 的
         * invalid-type-arg 主族）。FunctionDef 节点已在上面的分支里沙箱化。
         */
        if (val && typeof val === 'object'
            && ((val as any).type === 'Function' || (val as any).type === 'ArrowFunction' || (val as any).type === 'Arrow')) {
          continue;
        }
        if (typeof val === 'object' && val !== null) analyzeNode(val);
      }
    }

    /**
     * **脱糖闭包的调用点形参提示**（第三十一轮，§37.2 规格）：形参类型从
     * 本函数体内的调用点实参推，**只收 strong 级证据**（argTypeConf）——
     * 第三十轮的三次失败证明无分级的 hints 会被 char* 默认值污染。
     * 两遍扫描：先收集名 → fn 节点，再收集调用点实参（冲突位作废），
     * 最后 computeClosureTypes(hints) + 登记（varTypes 提前落地，
     * codegen 期 compileClosure 以同内容幂等重设）。
     */
    {
      const closureFns = new Map<string, any>();
      walkAst(stmt.body, (n: any) => {
        if ((n.type === 'Assignment' || n.type === 'Assign' || n.type === 'VarDecl' || n.type === 'LetDecl')
            && n.value && (n.value.type === 'Function' || n.value.type === 'ArrowFunction' || n.value.type === 'Arrow')) {
          const nm = (n.target || n.left)?.name || n.name;
          if (nm && !closureFns.has(nm)) closureFns.set(nm, n.value);
        }
      });
      if (closureFns.size > 0) {
        const hintsByName = new Map<string, string[]>();
        walkAst(stmt.body, (n: any) => {
          if ((n.type === 'Call' || n.type === 'FunctionCall') && n.callee?.type === 'Identifier') {
            const fnNode = closureFns.get(n.callee.name);
            if (!fnNode) return;
            const hints = hintsByName.get(n.callee.name) || [];
            const args = n.arguments || n.args || [];
            const nparams = (fnNode.params || []).length;
            for (let i = 0; i < args.length && i < nparams; i++) {
              const ac = argTypeConf(args[i]);
              if (ac.conf !== 'strong') continue;
              if (hints[i] && hints[i] !== ac.t) hints[i] = 'long long';
              else if (!hints[i]) hints[i] = ac.t;
            }
            hintsByName.set(n.callee.name, hints);
          }
        });
        for (const [nm, fnNode] of closureFns) {
          const hints = hintsByName.get(nm) || [];
          closureParamHints.set(nm, hints);
          closureParamCounts.set(nm, (fnNode.params || []).length);
          const ctInfo = computeClosureTypes(fnNode, hints);
          if (ctInfo.retType !== 'long long') closureReturnTypes.set(nm, ctInfo.retType);
          funcLocalVarTypes.set(nm, ctInfo.varTypes);
        }
      }
    }

    stmt.body.forEach(analyzeNode);

    /**
     * 形参类型。
     *
     * **显式标注优先（默认开启）**：`fn g(expr: any)` 里的 `: any` 是作者给出的
     * 确定信息，优先级必须高于任何推断 —— 推断只能从用法猜，标注是声明。
     * 未标注的位置回落到既有的推断链。
     *
     * 为什么现在默认开启：`selfhost/clc/clc_cli_full.seed` 已带 16 处 `any` 标注
     * （由 `tools/annotate-ast-params.js` 生成），实测把 bootstrap 的 gcc 错误数
     * 从 1538 压到 **1309（−15%）**。既然标注已经进了仓库，默认忽略它们没有意义。
     *
     * 之前默认关闭是因为签入的 `clc_cli.exe`（路径 A）解析不了标注；
     * 那个问题已由 `tools/strip-type-annotations.js` 桥接解决 ——
     * 凡是要喂给路径 A 的场合先擦标注，且擦除后与原始无标注版本逐字节等价。
     * `tests/bootstrap/test-clc-bootstrap.js` 里的 `seedSourceForExe()` 已接入。
     *
     * 关闭方式：`SEED_CLC_USE_DECLARED_TYPES=0`（或 `options.useDeclaredTypes = false`）。
     */
    const useDeclaredParamTypes = process.env.SEED_CLC_USE_DECLARED_TYPES === '0'
      ? false
      : (options.useDeclaredTypes !== false);
    const declaredParamTypes: any[] = useDeclaredParamTypes ? (stmt.paramTypes || []) : [];
    // 同时记录"数组形参的元素类型"，供 for-in 选访问器
    if (declaredParamTypes.length > 0 && name) {
      const elemMap = new Map<string, string>();
      params.forEach((p: any, i: number) => {
        const pn = typeof p === 'string' ? p : p.name;
        const tn = declaredParamTypes[i];
        if (tn && tn.kind === 'array') {
          const el = cTypeFromTypeNode(tn.elementType);
          if (el) elemMap.set(pn, el);
        }
      });
      if (elemMap.size > 0) funcParamAnnotElemTypes.set(name, elemMap);
    }
    const paramTypes: string[] = params.map((p: any, i: number) => {
      const declaredNode = declaredParamTypes[i];
      const declared = cTypeFromTypeNode(declaredNode);
      const pname0 = typeof p === 'string' ? p : p.name;
      /**
       * **`: any` 只是"类型未知"的占位，不是真约束**——`cTypeFromTypeNode` 把它
       * 无条件承载成 SlMap*。形参在函数体内若有**数组用法**证据（for-in / len /
       * push / 下标，对应 `localArrays`），按数组落地，否则维持原行为。
       *
       * 实测 `methodFirst(… mArgs: any)`：体内 `for a in mArgs` + `len(mArgs)`，
       * 却被标成 `SlMap* sl_mArgs`，调用点 `push(mArgs gCExpr(a))` 传 SlArray*，
       * 函数内 `sl_arr_getval(sl_mArgs, …)` 不兼容指针（§15 点名的
       * "数组形参的上下文串味"）。
       *
       * 只对 `any` 放开：`string` / `int` 等真标注仍是作者写死的约束，
       * 不被用法推翻。
       */
      if (declared === 'SlMap*'
          && String(declaredNode?.name || '').toLowerCase() === 'any'
          && pname0 && localArrays.has(pname0)) {
        return 'SlArray*';
      }
      if (declared) return declared;
      const pname = typeof p === 'string' ? p : p.name;
      if (localStrings.has(pname)) return 'char*';
      if (localArrays.has(pname)) return 'SlArray*';
      if (localClosures.has(pname)) return 'SlClosure';
      if (localFloats.has(pname)) return 'double';
      return 'long long';
    });
    funcParamTypes.set(name, paramTypes);
    /**
     * **形参是映射时**，函数体里 `param.field == "字面量"` 的字段按字符串登记。
     *
     * 为什么必须放在这里：上面那条通用的"比较字面量 ⇒ 字段是字符串"规则跑在**符号分析阶段**，
     * 实测那时 `currentFuncName` 是 `null`、`paramTypes` 还没初始化（直接引用会
     * `Cannot access 'paramTypes' before initialization`），所以它拿不到形参类型，
     * 对 `gCStmt(stmt: any indent)` 的 `stmt.type == "Assignment"` 完全没辙。
     *
     * 后果（实测）：TS 产物编译 `x = 1` 时 `stmt.type` 读成整数 0，
     * 整条 Assignment 分支都不命中，产出 `/* unknown stmt: 0 *\/`。
     */
    params.forEach((p: any, i: number) => {
      const pn = typeof p === 'string' ? p : p.name;
      if (!pn || paramTypes[i] !== 'SlMap*') return;
      const scan = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
        if ((n.type === 'BinaryExpr' || n.type === 'Binary' || n.type === 'BinaryOp')
            && (['==', '!=', '<', '>', '<=', '>='].includes(String(n.operator ?? ''))
                || String(n.operator ?? '') === '+')) {
          const prs: Array<[any, any]> = [[n.left, n.right], [n.right, n.left]];
          for (const [a0, b0] of prs) {
            if (a0?.type !== 'Member' || a0.computed) continue;
            if (a0.object?.type !== 'Identifier' || a0.object.name !== pn) continue;
            if (!b0 || (b0.type !== 'StringLiteral' && b0.type !== 'TextLiteral')) continue;
            const pr = typeof a0.property === 'string' ? a0.property : (a0.property?.name || '');
            if (pr) fieldTypeHints.set(`${pn}_${pr}`, 'char*');
          }
        }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = n[k];
          if (Array.isArray(ch)) ch.forEach(scan);
          else if (ch && typeof ch === 'object') scan(ch);
        }
      };
      scan(stmt.body);
    });
    /**
     * **更通用的证据**：函数体里 `x.field` 出现在**字符串上下文**（与字面量比较或拼接）时，
     * 只要 `x` 不是顶层名字，就把该字段登记为字符串。
     *
     * 为什么不能要求"`x` 是映射"：`pExpect` 里的 `t.value`（`t = pAdvance()`）既不在
     * `localObjects`、也不是形参 —— 它的类型来自"赋值自返回映射的调用"这条来源，
     * 目前没有统一入口，于是 `sl_to_int(sl_map_get(sl_t,"value",…))` 把**字符串字段读成整数**，
     * 下游 `gCExpr` 再取 `.sval` 就变成 `strdup((char*)1)` → 访问违例。
     *
     * 为什么仍要排除顶层名字：第 15 轮实测过 `"pos " + pPos` 会把**全局整数** `pPos`
     * 误判成字符串（`pPos + 3` 变成字符串拼接）。字段只对非顶层对象登记，避免同类误伤。
     */
    const scanAnyMember = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
      /**
       * **嵌套成员链**：`X.a.b` 说明 `X.a` 是个映射（否则 `.b` 无从谈起）。
       *
       * 实测 `gCCall` 里 `expr.callee.name`：内层 `expr.callee` 落成整数，
       * 于是生成 `sl_map_get(sl_to_int(sl_map_get(sl_expr,"callee",sl_int(0))), "type", …)`，
       * 外层再 `strdup(<整数>)` → **0xC0000005**。
       *
       * **本轮推广到任意深度**：原先只认"两层、基名是 Identifier"（`X.a.b` 登记 `X_a`），
       * 更长的链（`s.expr.callee.type`）中间环 `s.expr.callee` 仍然没有键 →
       * `sl_to_int(...)` → `sl_map_get(NULL,…)` → 0xC0000005。
       * 现在对**任一**可用 `memberChainKey` 表示的链统一登记，键就是"对象那一环"的链键。
       */
      if (n.type === 'Member' && !n.computed && n.object?.type === 'Member' && !n.object.computed) {
        const key = memberChainKey(n.object);
        const base = memberChainBase(n.object);
        if (key && base && !topLocals.has(base) && !fieldTypeHints.has(key)) fieldTypeHints.set(key, 'SlMap*');
      }
      if (n.type === 'BinaryExpr' || n.type === 'Binary' || n.type === 'BinaryOp') {
        const op = String(n.operator ?? '');
        if (['==', '!=', '<', '>', '<=', '>='].includes(op)) {
          const prs: Array<[any, any]> = [[n.left, n.right], [n.right, n.left]];
          for (const [a0, b0] of prs) {
            if (a0?.type !== 'Member' || a0.computed) continue;
            if (!b0 || (b0.type !== 'StringLiteral' && b0.type !== 'TextLiteral')) continue;
            const pr = typeof a0.property === 'string' ? a0.property : (a0.property?.name || '');
            if (!pr) continue;
            /* 按字段名登记：对象是不是标识符都成立（`s.init.type == "LetDecl"` 这种也要） */
            fieldNameHints.add(pr);
            if (a0.object?.type !== 'Identifier') continue;
            const on = a0.object.name;
            if (!on || topLocals.has(on)) continue;
            fieldTypeHints.set(`${on}_${pr}`, 'char*');
          }
        }
        if (op === '+') {
          /* 展平整条 `+` 链：链里只要出现字符串字面量，整条链就是字符串拼接，
             链中每个 `x.field` 都会被转成字符串 —— 因此按字符串登记。
             必要性：`"… " + t.value + ") next: "` 里 `t.value` 处在链**中间**，
             与字面量并不相邻，逐对判断永远看不到它。 */
          const flat: any[] = [];
          const flatten = (e: any): void => {
            if (e && (e.type === 'BinaryExpr' || e.type === 'Binary' || e.type === 'BinaryOp')
                && String(e.operator ?? '') === '+') {
              flatten(e.left); flatten(e.right);
            } else if (e) flat.push(e);
          };
          flatten(n);
          if (flat.some((e) => e && (e.type === 'StringLiteral' || e.type === 'TextLiteral'))) {
            for (const e of flat) {
              if (e?.type !== 'Member' || e.computed) continue;
              const pr = typeof e.property === 'string' ? e.property : (e.property?.name || '');
              if (!pr) continue;
              /**
               * **按字段名登记**，与 `== 字面量` 那条规则同理：字段出现在字符串拼接里
               * 就说明它是字符串，**与对象叫什么名字无关**。
               *
               * 实测缺口（TS 产物编 `for v in a { … }`）：种子里同一个 AST 字段
               * 在两个函数里用**不同的局部对象名**访问 ——
               *   `gCStmt`    : `arr = stmt.variable + "_iter_arr"`  → 只登记了 `stmt_variable`
               *   `gCollectVars`: `setAdd(vars s.variable)`          → 查 `s_variable`，查不到
               * 于是 `s.variable` 落成整数，`setAdd` 往集合里塞了 **SL_INT 0**；
               * `for k in setToArray(mainLocalVars)` 取 `.sval` 得到 **NULL**，
               * `sl_str(NULL)` → `strdup(NULL)` → 下游 `sl_strcat_fl(NULL,…)` → **0xC0000005**。
               */
              fieldNameHints.add(pr);
              if (e.object?.type !== 'Identifier') continue;
              const on = e.object.name;
              if (!on || topLocals.has(on)) continue;
              fieldTypeHints.set(`${on}_${pr}`, 'char*');
            }
          }
        }
      }
      /**
       * **按字段名的数组证据**：只有数组才能被 `for … in` 迭代。
       *
       * 与 `fieldNameHints`（字符串证据）同形，补上缺的另一半。种子里
       *   `thenArr = stmt.then`  配  `for s in thenArr { … sl_gCStmt(sl_s …) }`
       * 把"成员迭代对象"隔了一次赋值，类型推断看不到 `stmt.then` 的元素类型，
       * 于是 `thenArr` 落成 `long long`，`for s in thenArr` 掉进"按整数迭代"兜底：
       *   `long long sl_thenArr = sl_to_int(sl_map_get(sl_stmt,"then",sl_int(0)));`
       *   `for (long long _i = 0; _i < sl_thenArr; _i++) { long long sl_s = _i;`
       *   `  sl_gCStmt(sl_s, …)`            ← 把**下标**当地图指针
       * 实测（TS 产物编 `while` 程序）0xC0000005，ENTER 探针停在 `sl_gCStmt` 内。
       */
      if ((n.type === 'ForIn' || n.type === 'ForOf' || n.type === 'ForEach')
          && n.iterable?.type === 'Member' && !n.iterable.computed) {
        const pr = typeof n.iterable.property === 'string' ? n.iterable.property : (n.iterable.property?.name || '');
        if (pr) fieldArrayNameHints.add(pr);
      }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const ch = n[k];
        if (Array.isArray(ch)) ch.forEach(scanAnyMember);
        else if (ch && typeof ch === 'object') scanAnyMember(ch);
      }
    };
    /**
     * **"由成员访问初始化、又被 for-in 迭代"的局部变量 ⇒ 该字段是数组。**
     *
     * 上面那条规则只覆盖"迭代对象本身就是成员表达式"（`for s in stmt.then`）。
     * 种子里写的是**先赋给局部再迭代**：
     *   `thenArr = stmt.then` … `for s in thenArr { … sl_gCStmt(sl_s …) }`
     * 于是字段名拿不到数组证据，`thenArr` 被推成 `long long`，
     * `for s in thenArr` 掉进"按整数迭代"兜底，循环变量变成**下标**，
     * 又被当作 `SlMap*` 传给 `sl_gCStmt` → 0xC0000005。
     *
     * 证据链完全等价（能迭代 ⇒ 是数组），只是隔了一次赋值，所以这里先扫一遍
     * "局部 ← 成员访问"的对应关系，再看哪些局部被迭代。
     */
    {
      const localFromMember = new Map<string, string>();
      const collectInit = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
        if ((n.type === 'Assignment' || n.type === 'Assign')
            && (n.target || n.left)?.type === 'Identifier'
            && (n.value || n.right)?.type === 'Member' && !(n.value || n.right).computed) {
          const mv: any = n.value || n.right;
          const pr = typeof mv.property === 'string' ? mv.property : (mv.property?.name || '');
          if (pr && !localFromMember.has((n.target || n.left).name)) localFromMember.set((n.target || n.left).name, pr);
        }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = n[k];
          if (Array.isArray(ch)) ch.forEach(collectInit);
          else if (ch && typeof ch === 'object') collectInit(ch);
        }
      };
      collectInit(stmt.body);
      if (localFromMember.size > 0) {
        const collectIter = (n: any): void => {
          if (!n || typeof n !== 'object') return;
          if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
          if ((n.type === 'ForIn' || n.type === 'ForOf' || n.type === 'ForEach')
              && n.iterable?.type === 'Identifier') {
            const pr = localFromMember.get(n.iterable.name);
            if (pr) fieldArrayNameHints.add(pr);
          }
          for (const k of Object.keys(n)) {
            if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
            const ch = n[k];
            if (Array.isArray(ch)) ch.forEach(collectIter);
            else if (ch && typeof ch === 'object') collectIter(ch);
          }
        };
        collectIter(stmt.body);
      }
    }
    scanAnyMember(stmt.body);

    /**
     * **`mapGet(...)` 的结果就是字符串**（在它被当作字符串字段使用时）。
     *
     * 实测：种子里 `t = mapGet(gKeywordsMap word)` 之后写 `push(tokens { type: t … })`，
     * 而 `t` 自身被推成 `long long`，生成
     *   `sl_t = sl_to_int(sl_map_get(sl_gKeywordsMap, sl_word, sl_int(0)))`
     * —— 关键字表的**字符串值按整数读**，任何关键字都匹配不上，`if`/`while`/`fn` 全退化成 IDENT
     * （实测 `PEEK pos=3 type=[IDENT]`，本该是 IF）。
     *
     * 范围**只限"赋值自 `mapGet(...)` 的标识符"**：全局地按"属性值 + 字段名有字符串证据"
     * 来判定会误伤多态字段（`value` 既可能是字符串也可能是映射），
     * 实测那样会把 `value: val`（AST 节点）标成 `char*`，`x = 1` / `n = 2 + 3` 直接退化成 `null`。
     */
    {
      const mapGetVars = new Set<string>();
      const collectMapGet = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
        if (n.type === 'Assignment' || n.type === 'Assign') {
          const tg = n.target || n.left;
          const vl = n.value || n.right;
          const cn = vl && (vl.type === 'Call' || vl.type === 'FunctionCall')
            ? (vl.callee?.name || (typeof vl.callee === 'string' ? vl.callee : '')) : '';
          if (tg?.type === 'Identifier' && cn === 'mapGet') mapGetVars.add(tg.name);
        }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = n[k];
          if (Array.isArray(ch)) ch.forEach(collectMapGet);
          else if (ch && typeof ch === 'object') collectMapGet(ch);
        }
      };
      collectMapGet(stmt.body);
      if (mapGetVars.size > 0) {
        const scanProp = (n: any): void => {
          if (!n || typeof n !== 'object') return;
          if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
          if (n.type === 'ObjectLiteral' || n.type === 'Object') {
            for (const e of (n.entries || [])) {
              if (e && e.kind === 'property' && e.key && e.value && e.value.type === 'Identifier'
                  && mapGetVars.has(e.value.name)) {
                setType(e.value.name, 'char*');
              }
            }
          }
          for (const k of Object.keys(n)) {
            if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
            const ch = n[k];
            if (Array.isArray(ch)) ch.forEach(scanProp);
            else if (ch && typeof ch === 'object') scanProp(ch);
          }
        };
        scanProp(stmt.body);
      }
    }



    funcLocalVars.set(name, localInts);
    localVarTypes.clear();
    for (const v of localInts) localVarTypes.set(v, 'long long');
    for (const v of localFloats) localVarTypes.set(v, 'double');
    for (const v of localStrings) localVarTypes.set(v, 'char*');
    for (const v of localArrays) localVarTypes.set(v, 'SlArray*');
    for (const v of localObjects) localVarTypes.set(v, 'SlMap*');
    // 按 arity 区分 SlClosure/SlClosure2（与 compileClosure 的结构体选型一致）
    for (const v of localClosures) localVarTypes.set(v, closureTypeForParams(closureParamCounts.get(v) || 1));
    for (const [vn, vt] of localInstancePtrTypes) localVarTypes.set(vn, vt);
    for (const [objName, fields] of localObjectFields) {
      for (const [fname, ftype] of fields) {
        localVarTypes.set(`${objName}_${fname}`, ftype);
      }
    }
    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      localVarTypes.delete(pname);
    }
    funcLocalVarTypes.set(name, localVarTypes);
    funcLocalArrayElemTypes.set(name, new Map(localArrayElementTypes));

    let returnType = 'long long';
    for (const s of stmt.body) {
      if ((s.type === 'Return' || s.type === 'ReturnStatement') && s.value) {
        const et = localExprType(s.value);
        if (et !== 'long long') { returnType = et; break; }
      }
    }
    /**
     * **顶层扫描看不到的 `return` —— 递归兜底。**
     *
     * 上面只扫**函数体顶层**的 `return`。种子里的 `gCIntExpr` / `gCExpr` 这类
     * 分派函数，**所有** `return` 都嵌在 `if` 里，于是顶层一个也扫不到，
     * 返回类型留在默认值 `long long`：
     *
     * ```c
     * long long sl_gCIntExpr(SlMap* sl_expr) {   // 函数体却一路 return char*
     *     … return sl_map_get(sl_expr,"name",sl_str("")).sval; …
     * ```
     *
     * 调用方 `char* sl_lInt = sl_gCIntExpr(…)` 靠 x64 位模式"侥幸能跑"，
     * 但**借用的 `.sval` 与自有的 `sl_strcat*` 混在同一个返回类型下**，
     * 调用方一律 `sl_release_str` → **双重释放 → 0xC0000374**（见 Return 分支的说明）。
     *
     * 只为**顶层扫描失败**的情况兜底（不动已有结论），以免打乱
     * "顶层 `return` 与嵌套 `return` 类型不同"这类函数的既有推断。
     */
    if (returnType === 'long long') {
      const nestedReturns: any[] = [];
      const collectRet = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction'
            || n.type === 'Arrow' || n.type === 'ClassDef' || n.type === 'Class') return;
        if ((n.type === 'Return' || n.type === 'ReturnStatement') && n.value) { nestedReturns.push(n.value); return; }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = n[k];
          if (Array.isArray(ch)) ch.forEach(collectRet);
          else if (ch && typeof ch === 'object') collectRet(ch);
        }
      };
      collectRet(stmt.body);
      for (const rv of nestedReturns) {
        const et = localExprType(rv);
        if (et !== 'long long') { returnType = et; break; }
      }
    }
    /**
     * **显式返回类型标注优先。**
     * 解析器把 `fn f(xs): [any]` 的返回类型放在 `stmt.returnType`
     * （`parseFunctionDef` L405–L408），但 CLC 从来没读过它 ——
     * 与"形参标注被忽略"是同一类遗漏（见 docs/CLC_TYPE_ANNOTATIONS.md）。
     *
     * 这恰恰是当前最大的缺口：`inferIntArraysFromStmts` 里 `return set()` 被判成
     * `SlSet*`，而调用方按数组用，于是参数标注解决了"入口"、返回类型却仍在猜。
     */
    if (useDeclaredParamTypes && stmt.returnType) {
      const declaredRet = cTypeFromTypeNode(stmt.returnType);
      if (declaredRet) {
        returnType = declaredRet;
        if (stmt.returnType.kind === 'array') {
          const el = cTypeFromTypeNode(stmt.returnType.elementType);
          if (el) funcReturnArrayElemTypes.set(name, el);
        }
      }
    }
    funcReturnTypes.set(name, returnType);
    if (returnType === 'SlArray*') {
      for (const s of stmt.body) {
        if ((s.type === 'Return' || s.type === 'ReturnStatement') && s.value) {
          const retExpr = s.value;
          if (retExpr.type === 'Identifier' && localArrayElementTypes.has(retExpr.name)) {
            funcReturnArrayElemTypes.set(name, localArrayElementTypes.get(retExpr.name)!);
          } else if (retExpr.type === 'ArrayLiteral') {
            const elements = retExpr.elements || [];
            if (elements.length > 0) {
              funcReturnArrayElemTypes.set(name, localExprType(elements[0]));
            }
          }
          break;
        }
      }
    }
    if (returnType === 'SlMap*') {
      /**
       * 收集本函数所有 `return` 表达式的**字段表**，必须**递归**。
       *
       * 实测（TS CLC 编 `clc_cli_full.seed`）：`pPeek` 的字段来自
       *   `if pPos >= len(pTokens) { return { type: "EOF" value: "" } }`
       * —— 这个 `return` 嵌在 `if` 里。原先只扫函数体**顶层**语句，看到的是
       * 另一句 `return pTokens[pPos]`（计算成员访问），于是什么字段都推不出来。
       * 结果 `pPeek().type` 落成 `long long`，`while pPeek().type != "EOF"`
       * 生成**整数比字符串**、恒为真 —— TS 产物把输入解析完仍不退出，
       * 在文件尾报 `unexpected token EOF`。
       */
      const collect = (node: any, out: Map<string, string>): void => {
        if (!node || typeof node !== 'object') return;
        // 不递归进嵌套函数/类：它们的 return 不属于本函数
        if (node.type === 'FunctionDef' || node.type === 'Function' || node.type === 'ArrowFunction'
            || node.type === 'Arrow' || node.type === 'ClassDef' || node.type === 'Class') return;
        if ((node.type === 'Return' || node.type === 'ReturnStatement') && node.value) {
          const re = node.value;
          if (re.type === 'Identifier' && localObjectFields.has(re.name)) {
            for (const [k, v] of localObjectFields.get(re.name)!) if (!out.has(k)) out.set(k, v);
          } else if (re.type === 'ObjectLiteral' || re.type === 'Object') {
            const entries = re.entries || [];
            for (const entry of entries) {
              if (entry && entry.kind === 'property' && entry.key && !out.has(entry.key)) {
                out.set(entry.key, localExprType(entry.value));
              }
            }
          } else if (re.type === 'Member' && re.computed) {
            /**
             * `return arr[i]` → 沿用**该数组元素的字段表**。
             *
             * `objectFields` 已经为"用对象字面量初始化的顶层数组"记好了字段
             * （见 `预登记顶层数组字面量的元素类型` 那段：`pTokens = [{ type: "EOF" value: "" }]`
             * → `objectFields['pTokens'] = {type: char*, value: char*}`）。
             * 这里把它接到 `funcReturnFields`，`pPeek().type` 才有类型。
             */
            const arrName = re.object?.type === 'Identifier' ? re.object.name : '';
            if (arrName && objectFields.has(arrName)) {
              for (const [k, v] of objectFields.get(arrName)!) if (!out.has(k)) out.set(k, v);
            }
          }
          return;
        }
        for (const key of Object.keys(node)) {
          if (key === 'type' || key === 'loc' || key === 'range' || key === 'line') continue;
          const child = node[key];
          if (Array.isArray(child)) child.forEach((c: any) => collect(c, out));
          else if (child && typeof child === 'object') collect(child, out);
        }
      };
      const fields = new Map<string, string>();
      for (const s of stmt.body) collect(s, fields);
      if (fields.size > 0) funcReturnFields.set(name, fields);
    }
    if (isClosureType(returnType)) {
      for (const s of stmt.body) {
        if ((s.type === 'Return' || s.type === 'ReturnStatement') && s.value) {
          const retExpr = s.value;
          if (retExpr.type === 'Identifier' && localClosures.has(retExpr.name)) {
            const nestedReturnType = closureReturnTypes.get(retExpr.name);
            if (nestedReturnType && nestedReturnType !== 'long long') {
              closureReturnTypes.set(`__func_${name}`, nestedReturnType);
            }
          }
          break;
        }
      }
    }
  }

  /**
   * 全程序「按调用点推参数类型 + 推返回类型」的定点迭代。
   *
   * 为什么需要它：`analyzeFunctionTypes` 只看函数**自身**的函数体，认不出
   *   fn isDigit(c) { ... }              // c 的用途取决于调用方给的实参
   *   isDigit(charAt(source i))          // 实参是 char*，c 就该是 char*
   * 这类跨函数的类型信息；而 `isAlphaNum` / `isHexDigit` 又是**间接**调用
   * `isDigit(c)` 的，所以需要沿调用链传播（定点迭代）。
   *
   * 数据来源只有三种，都可靠：
   *   1. 实参是字符串字面量                    -> char*
   *   2. 实参的类型表达式算出 char* / SlArray* / SlMap* / double
   *   3. 该实参在函数内被赋成已知类型（localVarTypes 里有记录）
   * 参数类型同时只允许一个"确定值"；一旦出现互相冲突的确定值就放弃该参数
   * （保持原推断），避免猜错方向。
   */
  /**
   * 结构预扫描：在所有函数体分析**之前**，用纯结构证据（不依赖任何表达式类型）
   * 先给函数形参登记一个初步类型。
   *
   * 为什么必须在前面：`analyzeFunctionTypes` 按源码顺序逐个函数分析，第 5 行定义的
   * `fn isDigit(c)` 在被分析时，第 42 行的调用点 `isDigit(c)` 还没被看到 —— 而
   * `c` 的类型恰恰只能从调用方得知。所以先用只看语法结构的规则铺一层：
   *
   *   - 形参被赋成字符串字面量                     -> char*
   *   - 形参作为字符串内置函数的第 1 实参           -> char*
   *   - 形参作为 len/push/map/filter 的第 1 实参   -> SlArray*
   *   - 形参被赋成数组字面量 / 对象字面量           -> SlArray* / SlMap*
   *   - `形参 = 另一形参`                          -> 跟随后者（沿链传播）
   *
   * 这只是初值；正式的按调用点推断在 `inferFunctionParamTypesFromCalls` 里做。
   */
  function seedFunctionParamTypesFromStructure(stmts: any[]) {
    const STRING_BUILTINS = new Set(['charAt', 'substring', 'split', 'includes', 'startsWith', 'endsWith',
      'indexOf', 'upper', 'lower', 'trim', 'replace', 'repeat', 'strIndexOf', 'strIncludes', 'strLen', 'codePointAt']);
    const ARRAY_BUILTINS = new Set(['len', 'push', 'map', 'filter']);

    for (const s of stmts) {
      if (s.type !== 'FunctionDef' || !s.name) continue;
      const pnames = (s.params || []).map((p: any) => (typeof p === 'string' ? p : p.name));
      if (pnames.length === 0) continue;
      const pset = new Set(pnames);
      const assign = new Map<string, string>();   // 形参 -> char*/SlArray*/SlMap*
      const alias = new Map<string, string>();    // 形参 -> 另一形参（类型跟随）

      walkAst(s.body, (n: any) => {
        if (n.type === 'Assignment' || n.type === 'Assign') {
          const t = n.target || n.left;
          const v = n.value || n.right;
          if (t?.type === 'Identifier' && pset.has(t.name) && v) {
            if (v.type === 'StringLiteral' || v.type === 'TextLiteral') assign.set(t.name, 'char*');
            else if (v.type === 'ArrayLiteral') assign.set(t.name, 'SlArray*');
            else if (v.type === 'ObjectLiteral' || v.type === 'Object') assign.set(t.name, 'SlMap*');
            else if (v.type === 'Identifier' && pset.has(v.name)) alias.set(t.name, v.name);
          }
        }
        if (n.type === 'BinaryOp' && n.operator === '+') {
          // `形参 + "字面量"` / `"字面量" + 形参` -> 字符串拼接
          if (n.left?.type === 'Identifier' && pset.has(n.left.name)
              && (n.right?.type === 'StringLiteral' || n.right?.type === 'TextLiteral')) assign.set(n.left.name, 'char*');
          if (n.right?.type === 'Identifier' && pset.has(n.right.name)
              && (n.left?.type === 'StringLiteral' || n.left?.type === 'TextLiteral')) assign.set(n.right.name, 'char*');
        }
        if (n.type === 'Call' || n.type === 'FunctionCall') {
          const callee = n.callee;
          const name = callee?.type === 'Identifier'
            ? callee.name
            : (callee?.type === 'Member' ? String(callee.property ?? '') : '');
          const args = n.args || n.arguments || [];
          const first = args[0];
          /**
           * **字符串内置的首参是 `对象.字段` 时，把该字段登记成字符串。**
           *
           * 上面那条规则只认首参是 `Identifier`；字段访问（`includes(expr.value, ".")`）
           * 完全漏掉，于是 `expr.value` 落成 `long long`，生成
           *   sl_arr_includes(sl_to_int(sl_map_get(sl_expr,"value",…)), ".")  ← 两处类型错
           * 自举产物 selfhost/clc/clc.seed 里 isIntExpr(expr) 一次就复现几十条。
           *
           * 只对"确定是字符串"的内建登记；includes / indexOf 需要第二实参是字符串
           * 字面量才登记（否则可能是字符串数组）。已有更具体结论时不覆盖。
           */
          {
            const STRICT_STR = new Set(['upper', 'lower', 'trim', 'split', 'charAt',
              'startsWith', 'endsWith', 'repeat', 'strIndexOf', 'strIncludes', 'strLen',
              'substring', 'replace']);
            const LIT_STR = new Set(['includes', 'indexOf']);
            const isLit = (x: any) => !!x && (x.type === 'StringLiteral' || x.type === 'TextLiteral');
            const takesString = STRICT_STR.has(name) || (LIT_STR.has(name) && isLit(args[1]));
            if (takesString && first?.type === 'Member' && !first.computed
                && first.object?.type === 'Identifier') {
              const on = first.object.name;
              const pr = typeof first.property === 'string' ? first.property : (first.property?.name || '');
              const key = on && pr ? `${on}_${pr}` : '';
              if (key && !topLocals.has(on) && !fieldTypeHints.has(key)) fieldTypeHints.set(key, 'char*');
            }
          }
          if (first?.type === 'Identifier' && pset.has(first.name)) {
            if (STRING_BUILTINS.has(name)) assign.set(first.name, 'char*');
            else if (ARRAY_BUILTINS.has(name)) assign.set(first.name, 'SlArray*');
          }
          // `isHexDigit(形参)` 这类用户函数调用：类型跟随被调函数同位置形参
          if (callee?.type === 'Identifier' && name !== '') {
            const target = stmts.find((x: any) => x.type === 'FunctionDef' && x.name === name);
            if (target) {
              const tParams = (target.params || []).map((p: any) => (typeof p === 'string' ? p : p.name));
              args.forEach((a: any, i: number) => {
                if (a?.type === 'Identifier' && pset.has(a.name) && i < tParams.length) {
                  alias.set(a.name, `\u0000${name}\u0000${i}`);
                }
              });
            }
          }
        }
      });

      if (assign.size === 0 && alias.size === 0) continue;
      const ts = new Array<string>('long long').fill('long long', 0, pnames.length);
      const set = (name: string, t: string) => {
        const i = pnames.indexOf(name);
        if (i >= 0 && ts[i] === 'long long') ts[i] = t;
      };
      for (const [p, t] of assign) set(p, t);
      // 跟随别名解析（最多几轮，足够处理链式转发）
      for (let r = 0; r < 4; r++) {
        for (const [p, src] of alias) {
          const i = pnames.indexOf(p);
          if (i < 0 || ts[i] !== 'long long') continue;
          if (src.startsWith('\u0000')) {
            const [, fn, idxStr] = src.split('\u0000');
            const cur = provisionalParamTypes.get(`${fn}#${idxStr}`);
            if (cur && cur !== 'long long') ts[i] = cur;
          } else {
            const j = pnames.indexOf(src);
            if (j >= 0 && ts[j] !== 'long long') ts[i] = ts[j];
          }
        }
      }
      pnames.forEach((_p: string, i: number) => {
        if (ts[i] !== 'long long') provisionalParamTypes.set(`${s.name}#${i}`, ts[i]);
      });
    }
  }

  /**
   * 返回类型细化（收尾）：只把默认的 `long long` 升级为更具体的类型。
   *
   * 为什么需要：`analyzeFunctionTypes` 在定点循环里跑，那时形参类型可能还是默认
   * `long long`；而形参的最终结论要到循环之后那次 `inferFunctionParamTypesFromCalls`
   * 才落地。于是
   *     fn fmin(a b) { if a < b { return a } return b }
   * 的参数最终是 double（C 签名 `double sl_a`），返回类型却停在 `long long`
   * —— `return sl_a` 把 1.5 截成 1。这里用**最终形参类型**重看一遍 return，
   * 只在当前结论仍是默认值时升级，不推翻任何已有推断。
   *
   * 刻意不调用 `exprType`：那个函数依赖 currentFuncName 等全局状态，在收尾阶段
   * 调用容易串味。只认「形参标识符 / 数字字面量 / 二元运算」，推不出就保持原样。
   */
  function refineReturnTypesFromFinalParams(stmts: any[]) {
    const typeOf = (e: any, pnames: string[], pts: string[]): string => {
      if (!e) return 'long long';
      if (e.type === 'Identifier') {
        const i = pnames.indexOf(e.name);
        if (i >= 0 && pts[i]) return pts[i];
        return 'long long';
      }
      if (e.type === 'NumberLiteral' || e.type === 'Number') {
        if (!Number.isInteger(e.value)) return 'double';
        if (e.raw && String(e.raw).includes('.')) return 'double';
        return 'long long';
      }
      if (e.type === 'BinaryOp' || e.type === 'Binary') {
        const l = typeOf(e.left, pnames, pts);
        const r = typeOf(e.right, pnames, pts);
        if (l === 'double' || r === 'double') return 'double';
        return 'long long';
      }
      if (e.type === 'UnaryExpr' || e.type === 'Unary' || e.type === 'UnaryOp') {
        return typeOf(e.operand || e.argument || e.value, pnames, pts);
      }
      return 'long long';
    };
    const collectReturns = (n: any, out: any[]): void => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow') return;
      if ((n.type === 'Return' || n.type === 'ReturnStatement') && n.value) { out.push(n.value); return; }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const ch = n[k];
        if (Array.isArray(ch)) ch.forEach((c) => collectReturns(c, out));
        else if (ch && typeof ch === 'object') collectReturns(ch, out);
      }
    };
    for (const stmt of stmts) {
      if (stmt.type !== 'FunctionDef' || !stmt.name) continue;
      if ((funcReturnTypes.get(stmt.name) || 'long long') !== 'long long') continue;
      const pts: string[] = funcParamTypes.get(stmt.name) || [];
      if (!pts.some((t) => t && t !== 'long long')) continue;
      const pnames: string[] = (stmt.params || []).map((p: any) => (typeof p === 'string' ? p : p.name));
      const rets: any[] = [];
      collectReturns(stmt.body, rets);
      if (rets.length === 0) continue;
      /**
       * **只有「所有 return 都是浮点」才升级。**
       *
       * 只按第一条 return 升级会把大量混合返回（`return n` 与 `return -1`）的函数
       * 一并改成 double，生成差异会扩散到几乎全部语料（实测 331/333 个文件），
       * 评审成本远高于收益。这里从严：要么全是浮点（min/max/clamp 这类纯浮点
       * 辅助函数），要么保持原样。
       */
      const retTypes = rets.map((rv) => typeOf(rv, pnames, pts));
      const allDouble = retTypes.length > 0 && retTypes.every((t) => t === 'double');
      if (allDouble) {
        funcReturnTypes.set(stmt.name, 'double');
      } else {
        const first = retTypes[0];
        if (first !== 'long long' && retTypes.every((t) => t === first)) {
          funcReturnTypes.set(stmt.name, first);
        }
      }
    }
  }

  function inferFunctionParamTypesFromCalls(stmts: any[]) {
    /** 被调用函数名 -> 形参名数组 */
    const fnParams = new Map<string, string[]>();
    for (const s of stmts) {
      if (s.type === 'FunctionDef' && s.name) {
        fnParams.set(s.name, (s.params || []).map((p: any) => (typeof p === 'string' ? p : p.name)));
      }
    }
    if (fnParams.size === 0) return;

    /** fn -> param -> 已确定的类型（undefined 表示尚未确定） */
    const known = new Map<string, Array<string | null>>();
    /** fn -> param -> 是否见过冲突的类型 */
    const conflicted = new Map<string, Set<number>>();
    for (const [fn, ps] of fnParams) {
      known.set(fn, new Array(ps.length).fill(null));
      conflicted.set(fn, new Set<number>());
    }

    /** 实参表达式的"确定类型"，判不出来返回 null */
    function argType(expr: any, fn: string, params: string[]): string | null {
      if (!expr) return null;
      if (expr.type === 'StringLiteral' || expr.type === 'TextLiteral') return 'char*';
      if (expr.type === 'ArrayLiteral') return 'SlArray*';
      if (expr.type === 'ObjectLiteral' || expr.type === 'Object') return 'SlMap*';
      if (expr.type === 'Identifier') {
        const idx = params.indexOf(expr.name);
        if (idx >= 0) {
          // 形参：用这一轮已知的结论
          return known.get(fn)?.[idx] ?? null;
        }
        const lvt = funcLocalVarTypes.get(fn);
        if (lvt && lvt.has(expr.name)) return lvt.get(expr.name)!;
        /**
         * **顶层变量**：`funcLocalVarTypes` 只含某个函数**自己的**局部量，
         * 顶层变量不在任何函数里 → 上面必然落空；而 `exprType` 在这一刻也还不知道
         * （顶层类型登记得晚得多）。于是"传顶层容器变量"完全拿不到证据：
         *   arr = [1 2 3]
         *   fn f(nums) { for n in nums { ... } }
         *   f(arr)          // 形参落成 long long，调用处给 SlArray* → gcc 报错
         * 回落到顶层字面量赋值表（与类侧 `inferClassParamTypesFromExpr` 同一份数据）。
         */
        ensureTopLevelLiteralTypesScanned();
        const topLit = topLevelLiteralTypes.get(expr.name);
        if (topLit) return topLit;
        return null;
      }
      // `charAt(...)` / `substring(...)` 之类本身返回 char*
      const t = exprType(expr);
      return t && t !== 'long long' ? t : null;
    }

    let calls: Array<{ fn: string; params: string[]; args: any[]; caller: string }> = [];

    function collect(node: any, caller: string) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((n: any) => collect(n, caller)); return; }
      let inner = caller;
      if (node.type === 'FunctionDef' && node.name) inner = node.name;
      if ((node.type === 'Call' || node.type === 'FunctionCall') && node.callee?.type === 'Identifier') {
        const fn = node.callee.name;
        if (fnParams.has(fn)) {
          calls.push({ fn, params: fnParams.get(fn)!, args: node.arguments || node.args || [], caller: inner });
        }
      }
      for (const k of Object.keys(node)) {
        if (k === 'type') continue;
        const v = (node as any)[k];
        if (Array.isArray(v)) v.forEach((e: any) => collect(e, inner));
        else if (v && typeof v === 'object') collect(v, inner);
      }
    }
    collect(stmts, '');

    const MAX_ROUNDS = 8;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      let changed = false;
      for (const c of calls) {
        for (let i = 0; i < c.args.length && i < c.params.length; i++) {
          if (conflicted.get(c.fn)!.has(i)) continue;
          const t = argType(c.args[i], c.caller, fnParams.get(c.caller) || []);
          if (!t || t === 'long long') continue;
          const cur = known.get(c.fn)![i];
          if (cur === null) { known.get(c.fn)![i] = t; changed = true; }
          else if (cur !== t) { conflicted.get(c.fn)!.add(i); known.get(c.fn)![i] = null; changed = true; }
        }
      }
      if (!changed) break;
    }

    /**
     * 只覆盖"确实能确定"的参数类型，且只在该函数现有推断仍停留在默认 long long
     * 或与结论一致时写入 —— 不推翻 `analyzeFunctionTypes` 已有的更具体结论。
     */
    for (const [fn, ps] of fnParams) {
      const ts = funcParamTypes.get(fn);
      if (!ts) continue;
      const k = known.get(fn)!;
      for (let i = 0; i < ps.length && i < ts.length; i++) {
        const t = k[i];
        if (!t || conflicted.get(fn)!.has(i)) continue;
        /**
         * **`: any` 占位也接受调用点的数组证据**：实参是 ArrayLiteral 时实参类型
         * 无歧义（`argType` 直接给 SlArray*），但形参被 `any` 承载成 SlMap*，
         * 原先的 `ts[i] === 'long long'` 闸门挡住了它。实测
         * `fn sumAll(items: any)` + `sumAll([1 2 3])`：形参停在 SlMap*，调用点把
         * 数组强转成 (SlMap*) 传进去，函数体内 `for it in items` 生成
         * `sl_map_keys(数组指针)` → 0xC0000005。
         *
         * 只放开 SlArray* 一种：容器-vs-容器（占位 SlMap* → 数组）；实参是
         * 字符串/映射等其余结论不覆盖，保持保守。多个调用点彼此矛盾时
         * `conflicted` 已把结论清空，不会走到这里。
         */
        if (ts[i] === 'long long'
            || (funcAnyParams.get(fn)?.has(i) && t === 'SlArray*' && ts[i] === 'SlMap*')) {
          ts[i] = t;
        }
      }
    }

    /**
     * **数组形参的元素类型**也从调用点拿。
     *
     * 只推断"容器类型"（`SlArray*`）是不够的 —— 元素类型决定循环变量 /
     * 回调形参怎么声明。`joinAll(["a","b"])` 的元素是 `char*`，`sumAll([1,2,3])`
     * 的是 `long long`，两者 C 代码完全不同。取不到证据就保持默认，不猜。
     *
     * **整数元素也要记**（第十三轮）：原先 `et === 'long long'` 一律跳过，于是
     * `sumAll([1 2 3])` 的元素类型拿不到，for-in 循环变量退回 char* 默认读
     * `.sval`，`s + it` 变字符串拼接、返回类型被 refine 升成 char*，`printf("%s")`
     * 打数字 → 0xC0000005。但只认**数字字面量**首元素（与
     * `ensureFieldLiteralTypesScanned` 同一保守口径）：`[x y]` 这种类型未知的
     * 标识符元素仍不算证据——那是 long long 的"没推出来"形态，记下来会把真
     * 字符串数组逼成整数访问器。同一形参见到**互相冲突**的元素证据时整体作废。
     */
    const elemSeen = new Map<string, Set<string>>();
    for (const c of calls) {
      for (let i = 0; i < c.args.length && i < c.params.length; i++) {
        const a = c.args[i];
        if (!a) continue;
        let et: string | null = null;
        if (a.type === 'ArrayLiteral') {
          const els = a.elements || [];
          if (els.length > 0) {
            const e0 = els[0];
            if (e0 && (e0.type === 'NumberLiteral' || e0.type === 'Number')) {
              et = (typeof e0.value === 'number' && !Number.isInteger(e0.value))
                || (typeof e0.raw === 'string' && e0.raw.includes('.'))
                ? 'double' : 'long long';
            } else {
              et = exprType(e0);
            }
          }
        } else if (a.type === 'Identifier') {
          et = arrayElementTypes.get(a.name)
            || funcParamElemTypes.get(c.caller)?.get(a.name)
            || null;
        }
        /**
         * **嵌套数组的 SlArray\* 元素也要记**（第三十四轮）：原先一律跳过，
         * `findRedundantConnection([[1 2] [2 3]])` 的 edges 元素（行数组）拿不到
         * → `for edge in edges` 的 edge 落 long long → `edge[0]`/`union(edge[0] ...)`
         * 全线 ptr-from-int（22 条）。ArrayLiteral 首元素是数组字面量 = 真嵌套
         * 证据；`[x y]` 未知名仍跳过（long long 的"没推出来"形态）。
         * 消费端（for-in 访问器 5873-5880、计算读 5823）本就处理 SlArray* 元素。
         */
        if (!et || et === 'long long') continue;
        const ekey = `${c.fn}#${i}`;
        let seen = elemSeen.get(ekey);
        if (!seen) { seen = new Set<string>(); elemSeen.set(ekey, seen); }
        seen.add(et);
        if (seen.size > 1) continue;   // 冲突：两个调用点给的元素类型不同，作废
        let m = funcParamElemTypes.get(c.fn);
        if (!m) { m = new Map<string, string>(); funcParamElemTypes.set(c.fn, m); }
        const pname = c.params[i];
        if (pname) m.set(pname, et);
      }
    }
    // 冲突清理：见过多种证据的形参，把已写入的条目删掉
    for (const [ekey, seen] of elemSeen) {
      if (seen.size <= 1) continue;
      const [fn, idxStr] = ekey.split('#');
      const pname = fnParams.get(fn)?.[Number(idxStr)];
      const m = funcParamElemTypes.get(fn);
      if (pname && m) m.delete(pname);
    }
  }

  function inferArrayElemTypesFromPush(stmts: any[]) {
    /**
     * 登记/细化元素类型。
     *
     * 允许把"无信息的默认值 `long long`"细化为具体类型：本函数会被**调用两次**
     * （见调用点），第二次在顶层元素类型登记之后，用来纠正第一次因信息不全
     * 而写下的 `long long`。不这样做的话，先写下的错误值会一直被 `!has` 挡住。
     *
     * 实测：`filteredArgs` 的元素类型第一次被写成 `long long`
     * （那时 `argsList` 还没有元素类型），于是读 `filteredArgs[i]` 用整数访问器
     * `sl_arr_get`，而写用装箱 `sl_arr_push` —— 表示不一致，TS 产物直接段错误。
     */
    const refine = (arrName: string, valType: string | undefined) => {
      if (!arrName || !valType) return;
      const cur = arrayElementTypes.get(arrName);
      if (cur === undefined || (cur === 'long long' && valType !== 'long long')) {
        arrayElementTypes.set(arrName, valType);
      }
    };
    /**
     * 取 push 实参的类型；`exprType` 认不出时回退到**当前函数的局部变量表**。
     *
     * `exprType` 只看得见顶层变量（`stringVars` 等），函数体内的局部变量一律返回
     * `long long`。于是
     *   fn load() { nm = <返回 char* 的调用>   push(names, nm) }   // names 是全局数组
     * 会把 `names` 的元素类型写成 `long long` → `names = []` 走 i32 快路径
     * `sl_arr_new_i32`，而 push 是装箱的 —— 建 i32 / 写装箱 / 读 `.sval`
     * 三者表示不一致，**静默**给出垃圾值（实测 `print(names[0])` 得到指针低位整数）。
     *
     * `funcLocalVarTypes` 由 `analyzeFunctionTypes` 填充，早于本 pass，可安全查询。
     */
    const pushedType = (valExpr: any, currentFn?: string): string => {
      const t = exprType(valExpr);
      if (t !== 'long long') return t;
      if (currentFn && valExpr?.type === 'Identifier') {
        const localT = funcLocalVarTypes.get(currentFn)?.get(valExpr.name);
        if (localT) return localT;
      }
      return t;
    };
    function visit(node: any, currentFn?: string) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const x of node) visit(x, currentFn);
        return;
      }
      if (node.type === 'Action' && node.target) {
        visit(node.target, currentFn);
        return;
      }
      /** 进入函数体时记下函数名，供 pushedType 查该函数的局部变量表。 */
      if (node.type === 'FunctionDef' && node.body) {
        visit(node.body, node.name || currentFn);
        return;
      }
      if (node.type === 'Call' || node.type === 'FunctionCall') {
        const calleeObj = node.callee;
        const cname = calleeObj?.name || (typeof calleeObj === 'string' ? calleeObj : '');
        const args = node.arguments || node.args || [];
        if (cname === 'push' && args.length >= 2 && args[0].type === 'Identifier') {
          const arrName = args[0].name;
          refine(arrName, pushedType(args[1], currentFn));
        }
        if (calleeObj?.type === 'Member' && calleeObj.computed === false) {
          const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          if (methodProp === 'push' && args.length >= 1 && calleeObj.object?.type === 'Identifier') {
            refine(calleeObj.object.name, pushedType(args[0], currentFn));
          }
        }
      }
      if (node.type === 'Assignment' || node.type === 'Assign') {
        const t = node.target || node.left;
        const v = node.value || node.right;
        if (t?.type === 'Member' && t.computed && t.object?.type === 'Identifier') {
          const arrName = t.object.name;
          if (v) refine(arrName, exprType(v));
        }
        if (t?.type === 'Identifier' && v) {
          const targetName = t.name;
          const srcName = v.name;
          if (srcName && arrayElementTypes.has(srcName) && !arrayElementTypes.has(targetName)) {
            arrayElementTypes.set(targetName, arrayElementTypes.get(srcName)!);
          }
          if (v.type === 'Call' || v.type === 'FunctionCall') {
            const calleeName = v.callee?.name || '';
            // 内置返回数组的元素类型：表查询 + 透传传播（sort 等与首实参一致）。
            // 缺这条，while/for 循环体内的 `sorted = sort(lines)` 元素类型丢失，
            // 下标读取与 for-in 迭代都退回 long long → 非法 C（NOTES.md 坑 1.7）。
            const beInner = BUILTIN_ARRAY_ELEM_TYPES[calleeName];
            if (beInner) {
              refine(targetName, beInner);
            } else if (['sort', 'reverse', 'slice', 'filter', 'unique', 'flat'].includes(calleeName)) {
              const a0 = (v.arguments || v.args || [])[0];
              if (a0 && a0.type === 'Identifier') refine(targetName, arrayElementTypes.get(a0.name));
            }
            if (funcReturnTypes.get(calleeName) === 'SlArray*') {
              const funcRetElemType = funcReturnArrayElemTypes.get(calleeName);
              if (funcRetElemType && !arrayElementTypes.has(targetName)) {
                arrayElementTypes.set(targetName, funcRetElemType);
              }
            }
          }
        }
      }
      for (const k of ['body', 'thenBranch', 'then', 'elseBranch', 'else', 'alternate', 'consequent', 'arguments', 'args']) {
        const ch = (node as any)[k];
        if (Array.isArray(ch)) visit(ch, currentFn);
        else if (ch && typeof ch === 'object') visit(ch, currentFn);
      }
    }
    for (const st of stmts) visit(st);
  }

  function analyzeClassDef(classDef: any) {
    const name = classDef.name;
    const superClassName = classDef.superClass;
    const props = new Map<string, string>();
    const methods = new Map<string, { params: string[]; returnType: string; fieldForParam?: Map<string, string> }>();

    if (superClassName && classDefs.has(superClassName)) {
      const parent = classDefs.get(superClassName)!;
      for (const [k, v] of parent.properties) props.set(k, v);
      for (const [k, v] of parent.methods) methods.set(k, v);
    }

    for (const prop of (classDef.properties || [])) {
      const ptype = prop.value ? exprType(prop.value) : 'long long';
      props.set(prop.name, ptype);
    }

    classDefs.set(name, { properties: props, methods, superClass: superClassName });

    for (const method of (classDef.methods || [])) {
      const mParams = (method.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
      const methodFuncName = `${name}_${method.name}`;

      const localClassPtrs = new Map<string, string>();
      const localInts2 = new Set<string>();
      const localFloats2 = new Set<string>();
      const localStrings2 = new Set<string>();
      const localArrays2 = new Set<string>();
      const localClosures2 = new Set<string>();
      for (const p of mParams) localInts2.add(p);

      function mSetType(tName: string, et: string) {
        localClassPtrs.delete(tName);
        localInts2.delete(tName); localFloats2.delete(tName); localStrings2.delete(tName); localArrays2.delete(tName); localClosures2.delete(tName);
        if (et === 'char*') localStrings2.add(tName);
        else if (et === 'SlArray*') localArrays2.add(tName);
        else if (isClosureType(et)) localClosures2.add(tName);
        else if (et === 'double') localFloats2.add(tName);
        else if (et.startsWith('Sl') && et.endsWith('*')) localClassPtrs.set(tName, et);
        else localInts2.add(tName);
      }

      function mGetType(n: string): string {
        if (localClassPtrs.has(n)) return localClassPtrs.get(n)!;
        if (localStrings2.has(n)) return 'char*';
        if (localArrays2.has(n)) return 'SlArray*';
        if (localClosures2.has(n)) return 'SlClosure';
        if (localFloats2.has(n)) return 'double';
        return 'long long';
      }

      function analyzeMethodNode(node: any) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(analyzeMethodNode); return; }
        /**
         * **赋值目标要登记成本方法的局部变量。**
         *
         * 原先这里只认 `Member` 与 `Call` 两种节点，**完全没处理赋值** ——
         * 于是方法体里 `hash = 0` 这样的局部变量从来没进过 `methodLocalVarTypes`，
         * 方法声明也就没有它们（`sl_hash = 0;` 用在没有任何声明的作用域里）。
         *
         * 实测（TS CLC 编 `tests/seed/scenarios/scn_bloom_filter.seed`）：
         *   `long long sl_BloomFilter_hash1(SlBloomFilter* self, long long sl_str) {
         *      sl_hash = 0;            // ← undeclared
         *      sl_chars = sl_str_split(sl_str, "");`
         */
        if (node.type === 'Assignment' || node.type === 'Assign') {
          const t = node.target || node.left;
          const v = node.value || node.right;
          const tName = t?.name || (typeof t === 'string' ? t : null);
          if (tName && v && !mParams.includes(tName) && !localClassPtrs.has(tName)) {
            /**
             * ⚠️ **性能**：`exprType` 很贵，而这段代码对方法体里**每个赋值**都要跑一次。
             * 第一版直接调 `exprType(v)`，把 `CLC compileToC Test` 从 ~90s 拖到 121s，
             * 越过 120s 超时（表现成整批 136 项失败 —— 其实是**超时**，不是断言失败）。
             * 这里先用**字面量的廉价快速路径**，只有推不出时才退回 `exprType`。
             */
            let et = '';
            const vt = v.type;
            if (vt === 'StringLiteral' || vt === 'TextLiteral') et = 'char*';
            else if (vt === 'ArrayLiteral') et = 'SlArray*';
            else if (vt === 'ObjectLiteral' || vt === 'Object') et = 'SlMap*';
            else if (vt === 'NumberLiteral' || vt === 'Number') {
              et = String(v.value ?? '').includes('.') ? 'double' : 'long long';
            } else if (vt === 'Identifier' && v.name && mGetType(v.name) !== 'long long') {
              et = mGetType(v.name);
            } else if (vt === 'Identifier' || vt === 'BooleanLiteral' || vt === 'Boolean'
                       || vt === 'NullLiteral' || vt === 'Null' || vt === 'ThisExpr') {
              et = 'long long';
            } else {
              et = exprType(v);
            }
            mSetType(tName, et);
          }
        }
        if (node.type === 'Member' && !node.computed && node.object?.type === 'Identifier') {
          const objName = node.object.name;
          const pName = typeof node.property === 'string' ? node.property : (node.property?.name || '');
          if (objName !== 'this') {
            for (const [cn, cs] of classDefs) {
              if (cs.properties.has(pName)) {
                mSetType(objName, `Sl${cn}*`);
              }
            }
          }
        }
        if (node.type === 'Call' || node.type === 'FunctionCall') {
          const calleeObj = node.callee;
          const cname = calleeObj?.name || (typeof calleeObj === 'string' ? calleeObj : '');
          const args = node.arguments || node.args || [];
          if (cname === 'len' && args.length > 0 && args[0].type === 'Identifier') mSetType(args[0].name, 'SlArray*');
          if (cname === 'push' && args.length > 0 && args[0].type === 'Identifier') mSetType(args[0].name, 'SlArray*');
          /**
           * **被调用 ⇒ 它是闭包（函数值）**，不是整数。
           *
           * `fn` 那条路早就有这条规则（见 2629 行 `localInts.has(cname) → SlClosure`），
           * 但**类方法**这条路（`analyzeMethodNode`）没有 —— 方法形参默认全进 `localInts2`，
           * 于是
           *   class TreeNode { find(pred) { return pred(this.value) } }
           * 生成
           *   long long sl_TreeNode_find(SlTreeNode* self, long long sl_pred) {
           *       return sl_pred(self->value);      // error: called object is not a function
           *   }
           * 调用点 `root.find(fn(v) { … })` 传的是 `SlClosure` →
           *   error: incompatible type for argument 2 of 'sl_TreeNode_find'
           * （实测 2026-11-16；scn_tree_traversal / scn_observable_pattern 一直栽在这里）。
           *
           * 判据与 `fn` 那条路一致：当前仍被当作整数（`localInts2`）且被当函数调用。
           * 已经推成 char* / SlArray* / 类指针的名字不会被误改。
           */
          if (calleeObj?.type === 'Identifier' && localInts2.has(cname) && !localClassPtrs.has(cname)) {
            mSetType(cname, 'SlClosure');
          }
        }
        for (const val of Object.values(node)) {
          if (typeof val === 'object' && val !== null) analyzeMethodNode(val);
        }
      }
      for (const s of (method.body || [])) analyzeMethodNode(s);

      /**
       * 构造器/方法参数同样默认被当作 long long，需要按用法修正。
       * 典型：`class Animal { init(name) { this.name = name } }`，
       * name 存进字段就是字符串，否则 sl_Animal_new 会取 long long 而调用处给字符串。
       */
      inferParamTypesFromUsage(
        method.body,
        new Set<string>(mParams),
        (n) => localInts2.has(n),
        mSetType,
        (n) => localStrings2.has(n),
        superClassName ? funcParamTypes.get(`${superClassName}_init`) : undefined,
      );

      const methodLocalVarTypes = new Map<string, string>();
      for (const [v, t] of localClassPtrs) methodLocalVarTypes.set(v, t);
      for (const v of localInts2) methodLocalVarTypes.set(v, 'long long');
      for (const v of localFloats2) methodLocalVarTypes.set(v, 'double');
      for (const v of localStrings2) methodLocalVarTypes.set(v, 'char*');
      for (const v of localArrays2) methodLocalVarTypes.set(v, 'SlArray*');
      for (const v of localClosures2) methodLocalVarTypes.set(v, closureTypeForParams(closureParamCounts.get(v) || 1));
      for (const p of mParams) methodLocalVarTypes.delete(p);

      const paramTypes: string[] = mParams.map((p: string) => mGetType(p));

      funcParamTypes.set(methodFuncName, paramTypes);
      funcLocalVarTypes.set(methodFuncName, methodLocalVarTypes);

      /**
       * **方法返回类型要用方法自己的符号表来判**。
       *
       * 原先一律走全局 `exprType`，而 `analyzeClassDef` 阶段 `currentFuncName` 是 null，
       * 方法局部量（如 `obs = Observable(...)`）与 `this.<字段>` 全都看不见 →
       * 一律 `long long`。后果是连锁的：
       *   class Observable { map(mapper) { obs = Observable(...)  return obs } }
       * 生成 `long long sl_Observable_map(...)`，调用点 `doubled = counter.map(...)` 把
       * `doubled` 推成数组，于是 `doubled.get()` 落到内置的 `sl_map_get(sl_doubled, undefined, …)`
       * —— `'undefined' undeclared`（实测 scn_observable_pattern）。
       *
       * 同理 `TreeNode.find()` 里 `return this.value` 是 char*，签名却是 long long。
       */
      const methodReturnExprType = (v: any): string => {
        if (!v) return 'long long';
        if (v.type === 'Identifier') {
          if (mParams.includes(v.name)) return mGetType(v.name);
          const lt = methodLocalVarTypes.get(v.name);
          if (lt) return lt;
        }
        if (v.type === 'Member' && !v.computed
            && v.object?.type === 'Identifier' && v.object.name === 'this') {
          const pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
          if (pn && props.has(pn)) return props.get(pn)!;
        }
        if ((v.type === 'Call' || v.type === 'FunctionCall') && v.callee?.type === 'Identifier') {
          const cn = v.callee.name;
          if (classDefs.has(cn)) return `Sl${cn}*`;
        }
        return exprType(v);
      };
      let mReturnType = 'long long';
      for (const s of (method.body || [])) {
        const unwrapped = s.type === 'Action' ? s.target : s;
        if (unwrapped && (unwrapped.type === 'Return' || unwrapped.type === 'ReturnStatement') && unwrapped.value) {
          const rt = methodReturnExprType(unwrapped.value);
          // 只有拿到比默认更具体的结论才升级，别用一个"看不出来"推翻前面的结论
          if (rt !== 'long long') { mReturnType = rt; break; }
        }
      }
      /**
       * `init(a, b) { this.first = a  this.second = b }` —— 形参名与字段名**不一定同名**。
       *
       * 构造调用点（`Pair(7, "x")`）推断出的类型只按「形参序号」落地，
       * 原先直接拿 `initInfo.params[i]` 当字段名去查 `props`：不同名时查不到，
       * 字段就保持默认 `long long`，而形参被改成 `char*` —— 生成
       *   typedef struct { long long first; long long second; } SlPair;
       *   sl_Pair_init(SlPair* self, long long sl_a, char* sl_b) { self->second = sl_b; }
       * gcc: assignment to 'long long int' from 'char *'（实测 2026-11-16）。
       *
       * 这张表把「形参 → 它被写进的字段」记下来，供调用点那条路使用。
       */
      const fieldForParam = new Map<string, string>();
      for (const s of (method.body || [])) {
        const unwrapped = s.type === 'Action' ? s.target : s;
        if (unwrapped && (unwrapped.type === 'Assignment' || unwrapped.type === 'Assign') && unwrapped.target) {
          const t = unwrapped.target;
          if (t.type === 'Member' && t.object?.type === 'Identifier' && t.object.name === 'this') {
            const propName = typeof t.property === 'string' ? t.property : (t.property?.name || '');
            const v = unwrapped.value || unwrapped.right;
            if (propName && v && v.type === 'Identifier' && mParams.includes(v.name) && !fieldForParam.has(v.name)) {
              fieldForParam.set(v.name, propName);
            }
            if (propName && !props.has(propName)) {
              props.set(propName, v ? exprType(v) : 'long long');
            }
          }
        }
      }

      methods.set(method.name, { params: mParams, returnType: mReturnType, fieldForParam });
    }

  }

  for (const stmt of program.statements) {
    if (stmt.type === 'ClassDef') analyzeClassDef(stmt);
  }

  function inferClassParamTypesFromCalls(stmts: any[]) {
    // 顶层字面量赋值表由 ensureTopLevelLiteralTypesScanned() 统一建（函数那条路也要用）。
    ensureTopLevelLiteralTypesScanned();
    for (const stmt of stmts) {
      const unwrapped = stmt.type === 'Action' ? stmt.target : stmt;
      if (!unwrapped) continue;
      if (unwrapped.type === 'ExprStatement' || unwrapped.type === 'ExpressionStatement') {
        inferClassParamTypesFromExpr(unwrapped.expression || unwrapped.expr);
      }
      if (unwrapped.type === 'Assignment' || unwrapped.type === 'Assign') {
        inferClassParamTypesFromExpr(unwrapped.value || unwrapped.right);
      }
      if (unwrapped.type === 'VarDecl' || unwrapped.type === 'LetDecl') {
        inferClassParamTypesFromExpr(unwrapped.init || unwrapped.value);
      }
      if (unwrapped.type === 'Return' || unwrapped.type === 'ReturnStatement') {
        inferClassParamTypesFromExpr(unwrapped.value);
      }
      if (unwrapped.type === 'If' || unwrapped.type === 'IfStatement') {
        inferClassParamTypesFromExpr(unwrapped.condition);
        if (unwrapped.then) inferClassParamTypesFromCalls(Array.isArray(unwrapped.then) ? unwrapped.then : [unwrapped.then]);
        if (unwrapped.else) inferClassParamTypesFromCalls(Array.isArray(unwrapped.else) ? unwrapped.else : [unwrapped.else]);
        if (unwrapped.alternate) inferClassParamTypesFromCalls(Array.isArray(unwrapped.alternate) ? unwrapped.alternate : [unwrapped.alternate]);
      }
      if (unwrapped.type === 'While' || unwrapped.type === 'WhileStatement') {
        inferClassParamTypesFromExpr(unwrapped.condition);
        if (unwrapped.body) inferClassParamTypesFromCalls(Array.isArray(unwrapped.body) ? unwrapped.body : [unwrapped.body]);
      }
    }
  }

  function inferClassParamTypesFromExpr(expr: any) {
    if (!expr) return;
    if ((expr.type === 'Call' || expr.type === 'FunctionCall') && expr.callee) {
      const calleeName = expr.callee?.name || (typeof expr.callee === 'string' ? expr.callee : '');
      if (classDefs.has(calleeName)) {
        const cls = classDefs.get(calleeName)!;
        const initInfo = cls.methods.get('init');
        if (initInfo) {
          const args = expr.arguments || expr.args || [];
          for (let i = 0; i < args.length && i < initInfo.params.length; i++) {
            const argType = exprType(args[i]);
            /**
             * **构造函数的调用点是字段/形参类型的唯一可靠来源** ——
             * 字段本身没有声明类型（`class C { init(v) { this.v = v } }` 里 `v` 的
             * 类型只能从"谁来构造它"得知）。
             *
             * ⚠️ 判据必须用"**确实拿到了类型**"：非默认值，或**数字字面量**。
             * 不能把 `exprType` 的默认值 `long long` 当证据 —— 它对未知名字也返回它。
             *
             * ⚠️ 必须**同时**写回字段与 `init` 形参。只写一边就会造出
             * `typedef struct { long long v; }` 配 `sl_C_new(char* sl_v)` 这种
             * **编不过**的组合（复现与根因见 docs/CLC_CLASS_STATUS.md §8）。
             */
            const a = args[i];
            const numericLiteral = !!a && (a.type === 'NumberLiteral' || a.type === 'Number');
            /**
             * `exprType` 对**顶层变量**此时还给不出答案，所以再查"顶层字面量赋值"表
             * （`a = A(s)` 里 `s = "dog"` → `char*`）。两条证据都拿不到才放弃 ——
             * 放弃时字段与形参**一起**保持默认 `long long`：至少**一致**、生成的 C 能编过，
             * 而不是一边 `long long` 一边 `char*` 直接编译失败。
             */
            const litType = (a && a.type === 'Identifier' && typeof a.name === 'string')
              ? topLevelLiteralTypes.get(a.name)
              : undefined;
            if (argType === 'long long' && !numericLiteral && !litType) continue;
            const effType = (argType === 'long long' && litType) ? litType : argType;
            const paramName = initInfo.params[i];
            /**
             * 形参名 ≠ 字段名时（`init(a, b) { this.first = a }`）要落到真正的字段上，
             * 否则这里改的是一个不存在的属性，字段依旧是 `long long` → 与形参打架。
             */
            const fieldForParam = (initInfo as any).fieldForParam as Map<string, string> | undefined;
            const mappedField = fieldForParam ? fieldForParam.get(paramName) : undefined;
            const propName = mappedField || (cls.properties.has(paramName) ? paramName : undefined);
            const propType = propName ? cls.properties.get(propName) : undefined;
            if (propName && propType === 'long long') {
              cls.properties.set(propName, effType);
            }
            const pts = funcParamTypes.get(`${calleeName}_init`);
            if (pts && i < pts.length && pts[i] !== effType) pts[i] = effType;
            if (cls.superClass) {
              let ancestorName: string | undefined = cls.superClass;
              while (ancestorName) {
                const ancestorCls = classDefs.get(ancestorName);
                if (ancestorCls && ancestorCls.properties.get(paramName) === 'long long') {
                  ancestorCls.properties.set(paramName, effType);
                }
                // 父类的 init 形参同样要跟着改 —— 子类不写 init 时会转发给父类。
                const apts = funcParamTypes.get(`${ancestorName}_init`);
                if (apts && i < apts.length && apts[i] !== effType) apts[i] = effType;
                ancestorName = ancestorCls?.superClass;
              }
            }
          }
        }
      }
      const args = expr.arguments || expr.args || [];
      for (const a of args) inferClassParamTypesFromExpr(a);
    }
    if (expr.type === 'BinaryExpr' || expr.type === 'Binary' || expr.type === 'BinaryOp') {
      inferClassParamTypesFromExpr(expr.left);
      inferClassParamTypesFromExpr(expr.right);
    }
    if (expr.type === 'Member') {
      inferClassParamTypesFromExpr(expr.object);
    }
  }

  inferClassParamTypesFromCalls(program.statements);

  for (const [clsName, cls] of classDefs) {
    const savedClsName: string | null = currentClassName;
    currentClassName = clsName;
    for (const [mName, mInfo] of cls.methods) {
      const method = (program.statements.find((s: any) => s.type === 'ClassDef' && s.name === clsName) as any)?.methods?.find((m: any) => m.name === mName);
      if (method) {
        for (const s of (method.body || [])) {
          const unwrapped = s.type === 'Action' ? s.target : s;
          if (unwrapped && (unwrapped.type === 'Return' || unwrapped.type === 'ReturnStatement') && unwrapped.value) {
            const rt = exprType(unwrapped.value);
            if (rt !== 'long long') mInfo.returnType = rt;
            break;
          }
        }
      }
    }
    currentClassName = savedClsName;
  }

  /**
   * 内置函数"第 N 个实参必须是什么类型"的声明表。
   *
   * 之前的做法是把 `stringFuncs1stArg` 之类的清单塞在 `analyzeFunctionTypes`
   * 内部，只覆盖字符串/数组，且只在函数体内生效 —— 顶层的
   *   gKeywordsMap = map()
   *   mapSet(gKeywordsMap "fn" "FN")
   * 里 `gKeywordsMap` 就没人管，于是生成 `sl_map_set(<SlArray*>, ...)`。
   * 这里统一成一张表，函数内与顶层共用。
   */
  const BUILTIN_ARG_TYPES: Record<string, Array<string | null>> = {
    // 容器作为第 1 实参
    mapGet: ['SlMap*', null], mapSet: ['SlMap*', null, null], mapHas: ['SlMap*', null],
    mapDelete: ['SlMap*', null], mapKeys: ['SlMap*'], mapValues: ['SlMap*'],
    mapEntries: ['SlMap*'], mapSize: ['SlMap*'], mapClear: ['SlMap*'], mapForEach: ['SlMap*'],
    setAdd: ['SlSet*', null], setHas: ['SlSet*', null], setDelete: ['SlSet*', null],
    setSize: ['SlSet*'], setToArray: ['SlSet*'], setClear: ['SlSet*'], setForEach: ['SlSet*'],
    push: ['SlArray*', null], pop: ['SlArray*'], shift: ['SlArray*'],
    reverse: ['SlArray*'], sort: ['SlArray*'], join: ['SlArray*'], sum: ['SlArray*'],
    avg: ['SlArray*'], slice: ['SlArray*'], unique: ['SlArray*'],
    flat: ['SlArray*'], find: ['SlArray*', null], findIndex: ['SlArray*', null],
    // `len` 单独处理：字符串和数组都可能（见调用点的兼容逻辑），表里不表态
    // 字符串作为第 1 实参
    charAt: ['char*', null], substring: ['char*', null, null], split: ['char*', null],
    startsWith: ['char*', null], endsWith: ['char*', null], repeat: ['char*', null],
    strIndexOf: ['char*', null], strIncludes: ['char*', null], strLen: ['char*'],
    strLastIndexOf: ['char*', null], padStart: ['char*', null], padEnd: ['char*', null],
    codePointAt: ['char*', null], trim: ['char*'], upper: ['char*'], lower: ['char*'],
    replace: ['char*', null, null], replaceAll: ['char*', null, null],
    // 注意：`indexOf` / `includes` / `concat` / `toString` / `str` 既可能作用于字符串
    // 也可能作用于数组，这里不表态，避免猜错方向。
  };

  /**
   * 内置函数的**返回类型**表（只收"与实参类型无关、一定成立"的那些）。
   *
   * 约束求解器需要它：`c = charAt(source i)` 里如果 `charAt(...)` 节点没有类型，
   * `c` 就永远是 unknown。这里与 `exprType` 里的判断保持一致，但抽成数据表，
   * 便于求解器直接消费（而不是把那段 if 链复制一份）。
   *
   * 刻意**不收**的：`map`（既可能是数组映射也可能是建映射）、`includes` / `indexOf`
   * / `concat` / `toString`（字符串与数组都可能）、`abs` / `sqrt` 等（返回类型取决于
   * 实参是否为浮点）—— 这些交给别的约束推，不在这里猜。
   */
  const BUILTIN_RETURN_TYPES: Record<string, string> = {
    charAt: 'char*', substring: 'char*', upper: 'char*', lower: 'char*',
    trim: 'char*', replace: 'char*', repeat: 'char*', replaceAll: 'char*',
    padStart: 'char*', padEnd: 'char*', trimStart: 'char*', trimEnd: 'char*',
    toLower: 'char*', toUpper: 'char*', str: 'char*',
    split: 'SlArray*', filter: 'SlArray*', flat: 'SlArray*', fill: 'SlArray*',
    range: 'SlArray*', rangeRev: 'SlArray*', withCapacity: 'SlArray*',
    mapKeys: 'SlArray*', mapValues: 'SlArray*', mapEntries: 'SlArray*',
    setToArray: 'SlArray*',
    len: 'long long', reduce: 'long long', sum: 'long long', codePointAt: 'long long',
    mapGet: 'long long', mapSize: 'long long', mapDelete: 'long long',
    mapSet: 'long long', mapClear: 'long long',
    setAdd: 'long long', setHas: 'long long', setDelete: 'long long',
    setSize: 'long long', setClear: 'long long',
    avg: 'double',
  };

  /**
   * 按内置表 + 函数自身已有结论，给一个"变量名"登记类型。
   *
   * 只写"确实能确定"的：内置表里为 null 的位置不表态；已被判成更具体类型的
   * 变量不覆盖（见调用方的 guard）。
   */
  function applyBuiltinArgType(cname: string, args: any[], declare: (name: string, t: string) => void) {
    const spec = BUILTIN_ARG_TYPES[cname];
    if (!spec) return;
    for (let i = 0; i < args.length && i < spec.length; i++) {
      const want = spec[i];
      if (!want) continue;
      const a = args[i];
      if (a && a.type === 'Identifier' && typeof a.name === 'string') declare(a.name, want);
    }
  }

  /** 结构预扫描得到的形参初步类型，键为 `${函数名}#${参数序号}`。 */
  const provisionalParamTypes = new Map<string, string>();

  /**
   * 每个函数**自己拥有**的局部名集合（函数名 -> 名字集合）。
   *
   * 名字来源：形参，以及函数体内被赋值的标识符。用来把"同名但属于本函数的
   * 局部变量"和"真正的顶层全局"区分开（见 isTopLevelCapturedName 的注释）。
   * 赋值目标为 `arr[i]` / `obj.f` 形态时，其对象名也算本函数拥有。
   */
  const funcOwnedLocals = new Map<string, Set<string>>();

  function collectFuncOwnedLocals(stmts: any[]) {
    for (const s of stmts) {
      if (s.type !== 'FunctionDef' || !s.name) continue;
      const owned = new Set<string>();
      for (const p of (s.params || [])) owned.add(typeof p === 'string' ? p : p.name);
      walkAst(s.body, (n: any) => {
        if (n.type === 'FunctionDef') return;
        if (n.type !== 'Assignment' && n.type !== 'Assign' && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
        const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
        if (!t) return;
        if (t.type === 'Identifier' && typeof t.name === 'string') owned.add(t.name);
        else if (t.type === 'Member' && t.object?.type === 'Identifier') owned.add(t.object.name);
        else if (t.type === 'Member' && t.computed && t.object?.type === 'Identifier') owned.add(t.object.name);
      });
      funcOwnedLocals.set(s.name, owned);
    }
  }
  collectFuncOwnedLocals(program.statements);

  seedFunctionParamTypesFromStructure(program.statements);

  /**
   * 符号分析的定点迭代。
   *
   * `analyzeFunctionTypes` 按源码顺序逐函数分析，但函数之间会互相影响：
   *   fn pAdvance() { t = pTokens[pPos] ... return t }   // 返回 SlMap*，但要先知道这条
   *   fn pExpect(tp) { t = pAdvance() ... }              // 才知道 t 是 SlMap*
   * 后者的结论取决于前者的**返回类型**，而前者可能定义在后面。跑单趟必然漏。
   * 这里跑若干轮直到 `funcReturnTypes` 不再变化（符号集合很小，2–3 轮即收敛）。
   */
  inferArrayElemTypesFromPush(program.statements);

  /**
   * 约束求解器：一次性算出全程序的类型（形参 / 返回 / 变量 / 数组元素）。
   *
   * 与上面那套"顺序敏感的 pass"并行存在，由 `SEED_CLC_SOLVER` 控制是否**采纳**
   * 它的结论：
   *   - 未设置（默认）：只求解、不采纳，生成代码与重构前完全一致；
   *   - `params`        ：采纳形参类型
   *   - `params,returns`：再采纳返回类型
   *   - `all`           ：全部采纳
   *
   * 这样做是为了能**分阶段灰度**：每一步都能用
   * `tools/clc-codegen-snapshot.js`（333 个语料文件，无需 C 编译器）和
   * `tests/unit/test-compile-to-c.js`（112 个真编译用例）确认没有退化。
   */
  const solverAdopt = new Set((process.env.SEED_CLC_SOLVER || '').split(',').map(s => s.trim()).filter(Boolean));
  if (solverAdopt.has('all')) { solverAdopt.add('params'); solverAdopt.add('returns'); solverAdopt.add('vars'); }
  const solverResult = solverAdopt.size > 0
    ? solveTypes({ program, builtinArgTypes: BUILTIN_ARG_TYPES, builtinReturnTypes: BUILTIN_RETURN_TYPES })
    : null;

  /**
   * 必须在符号分析**之前**把顶层数组字面量的元素类型登记好。
   *
   * `exprType('tokens[i]')` 的判定顺序是：先看 `arrayVars.has('tokens')`，
   * 成立才去查 `arrayElementTypes`。而这两张表原本是在符号分析**之后**的
   * topLocals 循环里才填的 —— 于是在函数体分析期间 `tokens[i]` 永远返回
   * long long，`t = tokens[i]` 跟着变整数，函数返回类型也变整数，
   * 于是生成 `sl_map_get(sl_t, "type", ...)`。
   */
  function registerArrayLiteralElemTypes(stmts: any[]) {
    for (const s of stmts) {
      if (s.type !== 'VarDecl' && s.type !== 'LetDecl' && s.type !== 'Assignment' && s.type !== 'Assign') continue;
      const t = s.target || s.left || (s.name ? { type: 'Identifier', name: s.name } : null);
      const v = s.value || s.right || s.init;
      if (t?.type !== 'Identifier' || !v || v.type !== 'ArrayLiteral') continue;
      const els = v.elements || [];
      if (els.length === 0) continue;
      if (!arrayVars.has(t.name)) arrayVars.add(t.name);
      if (!arrayElementTypes.has(t.name)) arrayElementTypes.set(t.name, exprType(els[0]));
    }
  }
  // 顶层语句可能被 Action 包裹
  registerArrayLiteralElemTypes(program.statements.map((s: any) =>
    (s.type === 'Action' && s.target ? s.target : s)));  /**
   * 符号分析的定点迭代。
   *
   * `analyzeFunctionTypes` 按源码顺序逐函数分析，但函数之间会互相影响：
   *   fn pAdvance() { t = pTokens[pPos] ... return t }   // 返回 SlMap*，但要先知道这条
   *   fn pExpect(tp) { t = pAdvance() ... }              // 才知道 t 是 SlMap*
   * 后者的结论取决于前者的**返回类型**，而前者可能定义在后面。跑单趟必然漏。
   * 这里跑若干轮直到 `funcReturnTypes` 不再变化（符号集合很小，2–3 轮即收敛）。
   */
  /**
   * 全程序：**形参带 `[T]` 数组标注**的函数 → 数组形参的下标表。
   *
   * 供 `analyzeFunctionTypes` 的**调用点**使用：把"被调用者要求数组"这件事
   * 回推给**调用者**的实参标识符（见调用点处的说明）。
   * 必须在下面的定点迭代之前建好，以免依赖函数定义顺序。
   */
  const funcAnnotArrayParamIdx = new Map<string, number[]>();
  /**
   * 形参里的 **`: any` 占位**（`fn -> idx 集合`）。`cTypeFromTypeNode` 把 `any`
   * 承载成 SlMap*，但那只是"类型未知"的占位，不是真约束——调用点若有确凿的
   * 数组实参证据（ArrayLiteral），允许把它细化成 SlArray*（见
   * `inferFunctionParamTypesFromCalls` 的回写）。
   */
  const funcAnyParams = new Map<string, Set<number>>();
  for (const s0 of program.statements as any[]) {
    if (s0.type !== 'FunctionDef' || !s0.name) continue;
    const pts: any[] = s0.paramTypes || [];
    const idxs: number[] = [];
    const anyIdxs = new Set<number>();
    pts.forEach((tn: any, i: number) => {
      if (tn && tn.kind === 'array') idxs.push(i);
      if (tn && tn.kind !== 'array' && tn.kind !== 'object'
          && String(tn.name || '').toLowerCase() === 'any') anyIdxs.add(i);
    });
    if (idxs.length > 0) funcAnnotArrayParamIdx.set(s0.name, idxs);
    if (anyIdxs.size > 0) funcAnyParams.set(s0.name, anyIdxs);
  }

  const typeSignatures = new Map<string, string>();
  /**
   * **顶层容器类型预登记（加法）——必须先于函数分析定点循环。**
   *
   * 全量登记（元素类型 / 对象字段 / 内置实参传播，4880 行起）在定点循环**之后**
   * 才跑；而 `analyzeFunctionTypes` 在循环里，函数体内的 exprType 完全看不到
   * 顶层容器类型。缺口实测形态：保存/恢复对
   *   saved = gDeclaredVars   // 顶层 `gDeclaredVars = set()`
   *   ... gDeclaredVars = saved
   * 分析期 `exprType(gDeclaredVars)` = long long → `savedDeclared` 被声明成
   * long long，两个方向各报一条 int-conversion（§22.3）。
   *
   * 只做**加法**：名字已有任何具体结论就跳过（与 `declareTop` 同一守卫口径）；
   * **不碰** `arrayElementTypes` / `objectFields` / 形参表——那些的精细推断仍归
   * 后面的全量登记，避免"先写下的粗糙值被 `!has` 冻住"（见 4902 行区预登记注释
   * 的教训）。
   *
   * ⚠️ 只认**本身可靠**的初始化形态：字面量 + 0 参内置（`set()` / `map()`）。
   * 首版用 `exprType(init)` 通吃，实测两处回归（scn_observable_pattern 的
   * `doubled = counter.map(f)` 在定点前 `funcReturnTypes` 还空着，exprType 误落
   * arrayMethods 兜底成 SlArray*；scn_complex_json_pipeline 的
   * `result = decoded.sum + decoded.count` 经级联把 char* 推错）——方法调用/
   * 二元表达式的类型要等后续分析轮次才可靠，一律留给全量登记。
   */
  for (const v of topLocals) {
    if (stringVars.has(v) || arrayVars.has(v) || objectVars.has(v) || setVars.has(v)
        || floatVars.has(v) || instanceVars.has(v) || closureTypeVars.has(v)) continue;
    const init0 = topInitExprs.get(v);
    if (!init0) continue;
    const isLit = init0.type === 'StringLiteral' || init0.type === 'TextLiteral'
      || init0.type === 'ArrayLiteral' || init0.type === 'ObjectLiteral' || init0.type === 'Object';
    const isZeroArgBuiltin = (init0.type === 'Call' || init0.type === 'FunctionCall')
      && (init0.arguments || init0.args || []).length === 0;
    if (!isLit && !isZeroArgBuiltin) continue;
    const et0 = exprType(init0);
    if (et0 === 'char*') stringVars.add(v);
    else if (et0 === 'SlArray*') arrayVars.add(v);
    else if (et0 === 'SlMap*') objectVars.add(v);
    else if (et0 === 'SlSet*') setVars.add(v);
    else if (et0 === 'double') floatVars.add(v);
  }

  const MAX_ANALYZE_ROUNDS = 4;
  for (let round = 0; round < MAX_ANALYZE_ROUNDS; round++) {
    inferFunctionParamTypesFromCalls(program.statements);
    for (const stmt of program.statements) {
      if (stmt.type === 'FunctionDef') analyzeFunctionTypes(stmt);
    }
    let changed = false;
    for (const [fn, rt] of funcReturnTypes) {
      if (typeSignatures.get(fn) !== rt) { typeSignatures.set(fn, rt); changed = true; }
    }
    if (!changed && round > 0) break;
  }

  /**
   * **再跑一次**函数的调用点形参推断 —— 与下面类那次同理。
   *
   * 定点循环里的顺序是 `inferFunctionParamTypesFromCalls` → `analyzeFunctionTypes`，
   * 后者会把前者刚写下的结论**覆盖掉**（回到按"用法"推断的结果）。于是
   *   fn f(nums) { for n in nums { ... } }
   *   f([1 2 3])
   * 里 `nums` 明明有"调用处给的是数组"这条证据，却仍落成 `long long`
   * （`len(nums)` / `nums[0]` 能work，正是因为它们有**用法**证据）。
   * 循环结束后再跑一次，让**调用点证据最后落地** —— 回写只在仍是默认
   * `long long` 时生效，所以只会细化"无信息的默认值"，不会推翻更具体的结论。
   */
  inferFunctionParamTypesFromCalls(program.statements);

  // 形参类型最终落地后再看一遍返回类型（只升级默认的 long long）
  refineReturnTypesFromFinalParams(program.statements);

  /**
   * **再跑一次**类的构造调用点推断。
   *
   * 上面那次（`inferClassParamTypesFromCalls`）跑得**太早**：那时顶层全局的类型
   * （`s = "dog"` 之类）还没被登记，`exprType(s)` 会给默认的 `long long`，
   * 于是"用字符串变量构造"的情形拿不到证据、形参退回 `long long`，与调用处不匹配。
   * 定点迭代之后类型信息才齐，所以这里补跑一次。
   */
  inferClassParamTypesFromCalls(program.statements);

  /**
   * 阶段一：采纳求解器的**形参类型**结论。
   *
   * 直接写回 `funcParamTypes`，这样函数签名、调用点、函数体内的 exprType 都会
   * 自动看到它，不必在每个读取点插桩。
   *
   * 只在求解器"有明确表态"（不是默认 long long）时才覆盖 —— 未表态表示证据不足，
   * 保留既有结论更安全。
   */
  if (solverResult && solverAdopt.has('params')) {
    for (const [key, t] of solverResult.paramTypes) {
      const hash = key.lastIndexOf('#');
      if (hash < 0) continue;
      const fn = key.slice(0, hash);
      const idx = Number(key.slice(hash + 1));
      const types = funcParamTypes.get(fn);
      if (!types || !Number.isInteger(idx) || idx < 0 || idx >= types.length) continue;
      if (t && t !== 'long long') types[idx] = t;
    }
  }

  /**
   * 阶段二：采纳求解器的**函数返回类型**结论。
   * 同样只在有明确表态时覆盖。
   */
  if (solverResult && solverAdopt.has('returns')) {
    for (const [fn, t] of solverResult.returnTypes) {
      if (t && t !== 'long long') funcReturnTypes.set(fn, t);
    }
  }

  /**
   * 阶段三：采纳求解器的**变量类型**结论（关键补充，而非覆盖）。
   *
   * 只做**加法**：仅当既有的顺序式推断对该变量"没有任何结论"时，才把求解器的结论
   * 写进对应的集合。这样不会推翻旧逻辑已经推对的东西，只补上它漏掉的。
   *
   * 动机（实测）：bootstrap 上剩下的 1180 条 `sl_map_get` 报错，几乎全是"局部变量
   * 被当成 long long、实际是映射"。形参/返回类型接上之后这些变量仍是整数，因为
   * 旧逻辑对函数局部变量的容器类型覆盖不足，而求解器已经能给出 243 个变量结论。
   *
   * 变量名在求解器里带作用域前缀（`函数名::变量名`），而 CLC 的这套集合是**按名字**
   * 存的（不区分作用域），所以这里取末段名字。这会有跨作用域同名互相影响的可能，
   * 但这套集合本来就是这么用的，属于既有设计的既有约束。
   */
  if (solverResult && solverAdopt.has('vars')) {
    const solverClassNames = new Set<string>();
    for (const st of program.statements as any[]) {
      if (st.type === 'ClassDef' && st.name) solverClassNames.add(st.name);
    }
    for (const [key, t] of solverResult.varTypes) {
      const sep = key.indexOf('::');
      const name = sep >= 0 ? key.slice(sep + 2) : key;
      if (!name || t === 'long long') continue;
      // 已有任何具体结论 → 不动（加法语义）
      if (stringVars.has(name) || arrayVars.has(name) || objectVars.has(name)
          || setVars.has(name) || floatVars.has(name) || closureTypeVars.has(name)) continue;
      integerVars.delete(name);
      if (t === 'char*') stringVars.add(name);
      else if (t === 'SlArray*') arrayVars.add(name);
      else if (t === 'SlMap*') objectVars.add(name);
      else if (t === 'SlSet*') setVars.add(name);
      else if (t === 'double') floatVars.add(name);
      else if (isClosureType(t)) closureTypeVars.add(name);
      else {
        const m = /^Sl(\w+)\*$/.exec(t);
        if (m && solverClassNames.has(m[1])) instanceVars.set(name, m[1]);
        else integerVars.add(name);
      }
    }
  }

  /**
   * 顶层变量：按内置函数实参位置登记容器类型。
   *
   * `collectLocalVars` 只看赋值右值，所以 `gKeywordsMap = map()` + 后面的
   * `mapSet(gKeywordsMap ...)` 里，类型只能从"它被当作 map 用"这一点反推。
   * 只在这类变量还没有更具体结论时写入。
   */
  {
    const declareTop = (name: string, t: string) => {
      if (stringVars.has(name) || arrayVars.has(name) || objectVars.has(name)
          || floatVars.has(name) || instanceVars.has(name) || closureTypeVars.has(name)) return;
      integerVars.delete(name);
      if (t === 'char*') stringVars.add(name);
      else if (t === 'SlArray*') arrayVars.add(name);
      else if (t === 'SlMap*') objectVars.add(name);
      else if (t === 'double') floatVars.add(name);
      else if (t === 'SlSet*') setVars.add(name);
    };
    for (const s of program.statements) {
      walkAst(s, (n: any) => {
        if (n.type === 'FunctionDef') return;
        if (n.type !== 'Call' && n.type !== 'FunctionCall') return;
        const callee = n.callee;
        if (callee?.type !== 'Identifier') return;
        applyBuiltinArgType(callee.name, n.args || n.arguments || [], declareTop);
      });
    }
  }

  /**
   * 预登记顶层数组字面量的元素类型。
   *
   * 必须先于下面的 topLocals 循环：`exprType('pTokens[pPos]')` 需要
   * `arrayVars.has('pTokens')` 成立才会去查 `arrayElementTypes`，而 arrayVars 是在
   * 那个循环里才被填的 —— 于是"算元素类型"和"登记数组变量"互为前提，谁先都拿不到，
   * `pTokens[pPos]` 永远返回 long long。先把数组变量标记出来，元素类型留给主循环。
   */
  for (const v of topLocals) {
    const init = topInitExprs.get(v);
    if (init && init.type === 'ArrayLiteral') arrayVars.add(v);
  }

  /**
   * 预登记：顶层变量 `v = <返回数组的内置函数>(...)` → 元素类型。
   *
   * 必须**早于**下面按 `exprType(init)` 登记类型的循环：否则
   * `push(filteredArgs argsList[i])` 里 `argsList` 还没有元素类型，
   * 只能把 `filteredArgs` 推成 `long long`，而该值会被 `!has` 冻住不再更新。
   * 实测后果是 TS 产物 0xC0000005（写装箱 / 读整数 / 建 i32 三者不一致）。
   */
  for (const v of topLocals) {
    const init = topInitExprs.get(v);
    if (!init || (init.type !== 'Call' && init.type !== 'FunctionCall')) continue;
    const cn = init.callee?.name || (typeof init.callee === 'string' ? init.callee : '');
    const be = cn ? BUILTIN_ARRAY_ELEM_TYPES[cn] : undefined;
    if (be) arrayElementTypes.set(v, be);
    // 传播：sort/reverse/slice/filter/unique/flat 返回数组与第一个实参元素类型相同
    // （与函数内路径同因，见 2568 行附近注释；NOTES.md 坑 1.7）
    if (!be && cn
        && ['sort', 'reverse', 'slice', 'filter', 'unique', 'flat'].includes(cn)) {
      const firstArg = (init as any).arguments?.[0] ?? (init as any).args?.[0];
      if (firstArg && firstArg.type === 'Identifier') {
        const srcElem = arrayElementTypes.get(firstArg.name);
        if (srcElem) arrayElementTypes.set(v, srcElem);
      }
    }
  }
  inferArrayElemTypesFromPush(program.statements);

  for (const v of topLocals) {
    const init = topInitExprs.get(v);
    if (init) {
      const et = exprType(init);
      if (et === 'char*') stringVars.add(v);
      else if (et === 'SlArray*') {
        arrayVars.add(v);
        if (init.type === 'ArrayLiteral') {
          const elements = init.elements || [];
          if (elements.length > 0) {
            const elemType = exprType(elements[0]);
            arrayElementTypes.set(v, elemType);
            if (elemType === 'SlMap*' && (elements[0].type === 'ObjectLiteral' || elements[0].type === 'Object')) {
              const entries = elements[0].entries || [];
              const fields = new Map<string, string>();
              for (const entry of entries) {
                if (entry.kind === 'property') {
                  fields.set(entry.key, exprType(entry.value));
                }
              }
              objectFields.set(v, fields);
            }
          }
        } else if (init.type === 'Call' || init.type === 'FunctionCall') {
          const calleeObj = init.callee;
          if (calleeObj?.type === 'Member') {
            const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
            const srcName = calleeObj.object?.name || '';
            if (methodProp === 'filter' && srcName && arrayElementTypes.has(srcName)) {
              const srcElemType = arrayElementTypes.get(srcName)!;
              arrayElementTypes.set(v, srcElemType);
              if (srcElemType === 'SlMap*' && objectFields.has(srcName)) {
                objectFields.set(v, new Map(objectFields.get(srcName)!));
              }
            } else if (methodProp === 'map' && srcName && arrayElementTypes.has(srcName)) {
              const fnArg = (init.arguments || init.args || [])[0];
              if (fnArg) {
                const fnRetType = inferClosureReturnType(fnArg, arrayElementTypes.get(srcName) || 'long long', srcName);
                arrayElementTypes.set(v, fnRetType);
                if (fnRetType === 'SlMap*') {
                  const srcFields = objectFields.get(srcName);
                  if (srcFields) objectFields.set(v, new Map(srcFields));
                }
              }
            } else if (methodProp === 'slice' && srcName && arrayElementTypes.has(srcName)) {
              arrayElementTypes.set(v, arrayElementTypes.get(srcName)!);
              if (arrayElementTypes.get(srcName) === 'SlMap*' && objectFields.has(srcName)) {
                objectFields.set(v, new Map(objectFields.get(srcName)!));
              }
            } else if (methodProp === 'concat') {
              const otherElemType = srcName && arrayElementTypes.has(srcName) ? arrayElementTypes.get(srcName)! : 'long long';
              arrayElementTypes.set(v, otherElemType);
            } else if (methodProp === 'reverse' && srcName && arrayElementTypes.has(srcName)) {
              arrayElementTypes.set(v, arrayElementTypes.get(srcName)!);
            } else if (methodProp === 'sort' && srcName && arrayElementTypes.has(srcName)) {
              arrayElementTypes.set(v, arrayElementTypes.get(srcName)!);
            }
          }
        }
      }
      else if (et === 'SlMap*') {
        objectVars.add(v);
      }
      else if (et === 'SlClosure') {
        closureTypeVars.add(v);
        const fnInit = init;
        if (fnInit && (fnInit.type === 'ArrowFunction' || fnInit.type === 'Arrow' || fnInit.type === 'Function' || fnInit.type === 'FunctionDef')) {
          closureParamCounts.set(v, (fnInit.params || []).length);
        }
        if (fnInit && (fnInit.type === 'Call' || fnInit.type === 'FunctionCall')) {
          const calleeName = fnInit.callee?.name || '';
          const nestedRT = closureReturnTypes.get(`__func_${calleeName}`);
          if (nestedRT) closureReturnTypes.set(v, nestedRT);
        }
      }
      else if (et === 'double') floatVars.add(v);
      else if (et === 'bool') boolVars.add(v);
      else if (et.startsWith('Sl') && et.endsWith('*')) {
        const className = et.slice(2, -1);
        instanceVars.set(v, className);
      }
      else integerVars.add(v);
      /**
       * `v = someFn()` 且 someFn 返回数组 → 把**元素类型**也登记到 v 上。
       *
       * 上面的 `SlArray*` 分支只在"初始化是数组字面量/Call 且带数组方法"时登记元素类型；
       * 普通函数调用（`rows = makeRows()`）会漏掉。漏掉的后果是 for-in 取不到元素类型、
       * 回落 `long long`，进而走"按编码直读"的快路径把装箱指针当整数读。
       */
      if (et === 'SlArray*' && !arrayElementTypes.has(v)
          && (init.type === 'Call' || init.type === 'FunctionCall')) {
        const calleeName = init.callee?.name || (typeof init.callee === 'string' ? init.callee : '');
        const retElem = calleeName
          ? (funcReturnArrayElemTypes.get(calleeName) || BUILTIN_ARRAY_ELEM_TYPES[calleeName])
          : undefined;
        if (retElem) arrayElementTypes.set(v, retElem);
      }
      if (et === 'SlMap*' && (init.type === 'ObjectLiteral' || init.type === 'Object')) {
        const entries = init.entries || [];
        const fields = new Map<string, string>();
        for (const entry of entries) {
          if (entry.kind === 'property') {
            const ft = exprType(entry.value);
            fields.set(entry.key, ft);
          }
        }
        objectFields.set(v, fields);
      }
      if (init.type === 'Call' || init.type === 'FunctionCall') {
        const calleeName = init.callee?.name || (typeof init.callee === 'string' ? init.callee : '');
        if (classDefs.has(calleeName)) {
          instanceVars.set(v, calleeName);
        }
      }
    } else {
      integerVars.add(v);
    }
  }

  /**
   * **第二次**跑元素类型推断。
   *
   * 第一次在符号分析之前（见上面调用点），那时顶层变量（如 `argsList = args(...)`）
   * 的元素类型还没登记，`push(filteredArgs argsList[i])` 只能推出 `long long`，
   * 而这个错误值会被 `!has` 挡住不再更新 —— 于是"写装箱、读整数"，段错误。
   * 这里在顶层登记完成后重跑一次，只做**细化**（`long long` → 具体类型）。
   */
  inferArrayElemTypesFromPush(program.statements);

  /**
   * 兜底：只为**首次赋值发生在分支内**的局部变量推断类型。
   *
   * `collectLocalVars` 对 "在 if / while / for 里第一次赋值" 的变量不记录 init
   * （避免把分支内的值当成保证初始化的值），于是 topInitExprs 里没有它，上面
   * 那个循环只能按默认整数处理。典型：
   *   for key in data {
   *     if key == "name" {
   *       v = data.getStr(key)      // v 的类型被推成 long long
   *       print(v)
   *     }
   *   }
   * 生成的 C 是 `long long sl_v = 0;` 配 `sl_v = sl_map_get(...).sval;`，
   * gcc 报 `assignment to 'long long' from 'char *'`。
   *
   * 这里按分支内的**首个赋值右值**取类型，仅在该变量还没有任何更具体结论时生效
   * （integerVars 的默认登记不算结论，会被覆盖；已判成 string/array/map/float/
   * instance 的变量不动）。
   *
   * 注意范围：for-in 体内首次赋值的变量会被 collectLocalVars 归到
   * forInScopedVars（不是 locals），它们同样没有 initExpr，所以这里用
   * topLocals ∪ topForInScoped 判定。
   */
  function inferBranchAssignedLocalTypes(stmts: any[], seen: Set<string> = new Set()): void {
    for (const stmt of stmts) {
      if (!stmt || typeof stmt !== 'object') continue;
      if (stmt.type === 'FunctionDef' || stmt.type === 'ClassDef') continue;
      // SeedLang 用 Action 包裹语句（`v = ...` 就是 Action{target: Assignment}），
      // 先剥掉这层包装再判断语句种类，否则认不出赋值语句。
      const s = (stmt.type === 'Action' && stmt.target && typeof stmt.target === 'object') ? stmt.target : stmt;
      if (s.type === 'Assignment' || s.type === 'Assign') {
        const t = s.target || s.left;
        const v = s.value || s.right;
        if (t && t.type === 'Identifier' && v && !seen.has(t.name)
            && (topLocals.has(t.name) || topForInScoped.has(t.name))
            && !topInitExprs.has(t.name)) {
          seen.add(t.name);
          if (stringVars.has(t.name) || arrayVars.has(t.name) || objectVars.has(t.name)
              || floatVars.has(t.name) || instanceVars.has(t.name)
              || closureTypeVars.has(t.name)) {
            continue;
          }
          const et = exprType(v);
          integerVars.delete(t.name);
          if (et === 'char*') stringVars.add(t.name);
          else if (et === 'SlArray*') arrayVars.add(t.name);
          else if (et === 'SlMap*') objectVars.add(t.name);
          else if (et === 'SlSet*') setVars.add(t.name);
          else if (et === 'double') floatVars.add(t.name);
          else if (isClosureType(et)) closureTypeVars.add(t.name);
          else if (et.startsWith('Sl') && et.endsWith('*')) instanceVars.set(t.name, et.slice(2, -1));
          else integerVars.add(t.name);
        }
      }
      for (const k of ['body', 'thenBranch', 'then', 'elseBranch', 'else', 'alternate', 'consequent', 'block', 'statements']) {
        const ch = (s as any)[k];
        if (Array.isArray(ch)) inferBranchAssignedLocalTypes(ch, seen);
        else if (ch && typeof ch === 'object') inferBranchAssignedLocalTypes([ch], seen);
      }
    }
  }

  function inferForInVarTypes(stmts: any[]) {
    for (const stmt of stmts) {
      if (!stmt) continue;
      if (stmt.type === 'ForIn') {
        const keyVar = stmt.variable || stmt.keyVar || stmt.name || 'item';
        forInIterVars.add(keyVar);
        const iterExpr = stmt.iterable;
        if (iterExpr) {
          const iterType = exprType(iterExpr);
          if (iterType === 'SlMap*') {
            stringVars.add(keyVar);
            integerVars.delete(keyVar);
          } else if (iterType === 'char*') {
            stringVars.add(keyVar);
            integerVars.delete(keyVar);
          } else if (iterType === 'SlArray*') {
            let elemType = 'long long';
            if (iterExpr.type === 'Identifier' && arrayElementTypes.has(iterExpr.name)) {
              elemType = arrayElementTypes.get(iterExpr.name)!;
            } else if (iterExpr.type === 'ArrayLiteral') {
              const elements = iterExpr.elements || [];
              if (elements.length > 0) elemType = exprType(elements[0]);
            } else if (iterExpr.type === 'Call' || iterExpr.type === 'FunctionCall') {
              const calleeObj = iterExpr.callee;
              const calleeName = calleeObj?.name || '';
              if (calleeName === 'split') elemType = 'char*';
              if (calleeObj?.type === 'Member') {
                const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
                const srcName = calleeObj.object?.name || '';
                if (methodProp === 'filter' && srcName && arrayElementTypes.has(srcName)) {
                  elemType = arrayElementTypes.get(srcName)!;
                } else if (methodProp === 'map' && srcName && arrayElementTypes.has(srcName)) {
                  const fnArg = (iterExpr.arguments || iterExpr.args || [])[0];
                  if (fnArg) {
                    elemType = inferClosureReturnType(fnArg, arrayElementTypes.get(srcName) || 'long long', srcName);
                  }
                } else if (['slice', 'reverse', 'sort'].includes(methodProp) && srcName && arrayElementTypes.has(srcName)) {
                  elemType = arrayElementTypes.get(srcName)!;
                }
              }
            }
            if (elemType === 'SlMap*') {
              objectVars.add(keyVar); integerVars.delete(keyVar); stringVars.delete(keyVar); arrayVars.delete(keyVar); floatVars.delete(keyVar);
              let firstElem: any = null;
              if (iterExpr.type === 'Identifier') {
                const arrInit = topInitExprs.get(iterExpr.name);
                if (arrInit && arrInit.type === 'ArrayLiteral') {
                  const elems = arrInit.elements || [];
                  if (elems.length > 0) firstElem = elems[0];
                }
                if (objectFields.has(iterExpr.name)) {
                  objectFields.set(keyVar, new Map(objectFields.get(iterExpr.name)!));
                  firstElem = null;
                }
              } else if (iterExpr.type === 'ArrayLiteral') {
                const elems = iterExpr.elements || [];
                if (elems.length > 0) firstElem = elems[0];
              } else if (iterExpr.type === 'Call' || iterExpr.type === 'FunctionCall') {
                const calleeObj = iterExpr.callee;
                if (calleeObj?.type === 'Member') {
                  const srcName = calleeObj.object?.name || '';
                  if (srcName && objectFields.has(srcName)) {
                    objectFields.set(keyVar, new Map(objectFields.get(srcName)!));
                    firstElem = null;
                  }
                }
              }
              if (firstElem && (firstElem.type === 'ObjectLiteral' || firstElem.type === 'Object')) {
                const entries = firstElem.entries || [];
                const fields = new Map<string, string>();
                for (const entry of entries) {
                  if (entry.kind === 'property') {
                    fields.set(entry.key, exprType(entry.value));
                  }
                }
                objectFields.set(keyVar, fields);
              }
            } else if (elemType === 'char*') {
              stringVars.add(keyVar); integerVars.delete(keyVar); arrayVars.delete(keyVar); floatVars.delete(keyVar);
            } else if (elemType === 'SlArray*') {
              arrayVars.add(keyVar); integerVars.delete(keyVar); stringVars.delete(keyVar); floatVars.delete(keyVar);
            } else if (elemType === 'double') {
              floatVars.add(keyVar); integerVars.delete(keyVar); stringVars.delete(keyVar); arrayVars.delete(keyVar);
            } else {
              integerVars.add(keyVar);
            }
          }
        }
        if (stmt.body) inferForInVarTypes(stmt.body);
      } else if (stmt.type === 'For' || stmt.type === 'ForStmt') {
        if (stmt.body) inferForInVarTypes(stmt.body);
      } else if (stmt.type === 'While' || stmt.type === 'WhileStmt') {
        if (stmt.body) inferForInVarTypes(stmt.body);
      } else if (stmt.type === 'If' || stmt.type === 'IfStmt') {
        if (stmt.thenBranch) inferForInVarTypes(Array.isArray(stmt.thenBranch) ? stmt.thenBranch : [stmt.thenBranch]);
        if (stmt.elseBranch) inferForInVarTypes(Array.isArray(stmt.elseBranch) ? stmt.elseBranch : [stmt.elseBranch]);
      } else if (stmt.type === 'Action' && stmt.target) {
        if (stmt.target.type === 'ForIn') inferForInVarTypes([stmt.target]);
      }
    }
  }
  inferForInVarTypes(program.statements);

  /**
   * 必须放在 inferForInVarTypes 之后：那个 pass 会把 for-in 里用到的非迭代变量
   * 也登记进 topLocals，本函数依赖这个集合来认定"属于本程序的局部变量"。
   */
  inferBranchAssignedLocalTypes(program.statements);

  /**
   * **重跑 push 的元素类型推断**（必须排在 inferBranchAssignedLocalTypes 之后）。
   *
   * 上面三次 `inferArrayElemTypesFromPush` 都跑在 `inferBranchAssignedLocalTypes` 之前，
   * 而"首次赋值发生在 while / if 体内"的变量正是后者才登记的。于是
   *   arr = []
   *   while i < 2 { s = "hello"  push(arr, s) }
   * 里 `exprType(s)` 还是 `long long`，`arr` 的元素类型被写成 `long long`。
   * 后果不是报错而是**静默写坏**：`arr = []` 走 i32 快路径建 `sl_arr_new_i32(64)`，
   * 而 `push` 是装箱的 `sl_arr_push`，读又是 `sl_arr_getval(...).sval` ——
   * 三者表示不一致，实测 `print(arr[0])` 得到垃圾指针值（如 1765026525376）。
   *
   * `refine` 本身支持把 `long long` 细化为具体类型，所以这里只需补一次调用。
   */
  inferArrayElemTypesFromPush(program.statements);

  function inferTopLocalClassPtrTypes(stmts: any[]) {
    function visit(node: any) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const x of node) visit(x);
        return;
      }
      if (node.type === 'Action' && node.target) {
        visit(node.target);
        return;
      }
      if (node.type === 'Assignment' || node.type === 'Assign') {
        const t = node.target || node.left;
        const v = node.value || node.right;
        if (
          t?.type === 'Identifier' &&
          topLocals.has(t.name) &&
          v?.type === 'Member' &&
          v.computed &&
          v.object?.type === 'Identifier'
        ) {
          const arrName = v.object.name;
          if (arrayVars.has(arrName) && arrayElementTypes.has(arrName)) {
            const et = arrayElementTypes.get(arrName)!;
            if (et.startsWith('Sl') && et.endsWith('*') && et !== 'SlArray*' && et !== 'SlMap*') {
              topLocalClassPtrTypes.set(t.name, et);
            }
          }
        }
      }
      for (const k of ['body', 'thenBranch', 'then', 'elseBranch', 'else', 'alternate', 'consequent']) {
        const ch = (node as any)[k];
        if (Array.isArray(ch)) visit(ch);
        else if (ch && typeof ch === 'object') visit(ch);
      }
    }
    for (const st of stmts) visit(st);
  }
  inferTopLocalClassPtrTypes(program.statements);

  /**
   * 判断一个返回 `char*` 的调用表达式给出的是**借用**指针还是**自有**指针。
   *
   * CLC 约定：`char*` 局部变量持有自有字符串，作用域结束统一 `sl_release_str`。
   * 但并非所有返回 `char*` 的调用都交出所有权：
   *   - `s.getStr(k)` / `s.getArr(k)[i]` / `m.name` / `arr[i]` -> 指向容器内部的**借用**指针
   *   - `s.charAt(i)` / `s.trim()` / `str(n)` / 用户函数返回 -> **自有**新分配串
   * 把借用指针存进自有变量并释放，就是双重释放：
   *   实测 `t = m.getStr("n")` 触发 STATUS_HEAP_CORRUPTION (0xC0000374)。
   * 因此借用来源在赋值处统一补一次 strdup。
   *
   * 数组元素/映射取值都走 `sl_arr_getval(...).sval` / `sl_map_get(...).sval`，
   * 返回值本身是容器持有的那条串，故一并算借用。
   */
  function callReturnsBorrowedString(expr: any): boolean {
    if (!expr) return false;
    const code = cExpr(expr);
    if (/\.sval\b/.test(code)) return true;
    const callee = expr.callee;
    const method = callee && callee.type === 'Member' ? String(callee.property ?? '') : '';
    if (method === 'getStr') return true;
    return false;
  }

  /**
   * 这个调用表达式是不是"用户自定义类的构造调用"？
   *
   * 必须区分，因为解析器把裸标识符 callee **统一小写**，于是用户类 `Set` 的构造
   * 在 AST 里表现为 `name === 'set'`，与内置 `set()`（新建集合）撞名。
   * 内置集合的返回类型是 `SlSet*`，而用户类是 `SlSet*`（类指针，同名但语义不同），
   * 混起来会生成"用 char* 或 SlArray* 去接 SlSet*"这类代码。
   *
   * 判据：`classDefs` 里同时查原样名字与其首字母大写形式。
   */
  function isUserClassCtorCall(expr: any): boolean {
    if (!expr || (expr.type !== 'Call' && expr.type !== 'FunctionCall')) return false;
    const c = expr.callee;
    if (!c || c.type !== 'Identifier') return false;
    const n = typeof c.name === 'string' ? c.name : '';
    if (!n) return false;
    const cap = n.charAt(0).toUpperCase() + n.slice(1);
    return classDefs.has(n) || classDefs.has(cap) ||
      (instanceVars.has(n)) || (instanceVars.has(cap));
  }

  /**
   * 把一个表达式当作"字符串上下文"是否安全。
   *
   * `exprType(x) === 'char*'` 单独用是不安全的：构造类实例的调用可能被误判成
   * 字符串，从而生成 `sl_strcat(<类指针>, ...)` 或把类指针塞进 `char*` 变量。
   * 所以统一走这个包装，先排除"用户类构造调用"。
   */
  function isStringyExpr(expr: any): boolean {
    if (!expr) return false;
    if (isUserClassCtorCall(expr)) return false;
    return exprType(expr) === 'char*';
  }

  /**
   * `isStringyExpr` 的函数内版本：`localExprType` 只有 `analyzeFunctionTypes`
   * 作用域里才有，所以这一份定义在那里（见 `isStringyLocal` 的注释）。
   */

  // 类名与运行时 C 类型冲突的事实记录见 docs/CLC_ADJUDICATION.md（尚未修复）。

  /**
   * 类名 → C 符号前缀，**统一出口**。
   *
   * 用户类的 C 符号族是 `Sl<类名>` / `Sl<类名>_new` / `Sl<类名>_<方法>`，
   * 而运行时已经有 `SlSet`（`typedef struct SlSet_s {...} SlSet;`）。
   * 于是 `class Set` 会生成第二份 `typedef ... SlSet;`，
   * gcc 报 `conflicting types for 'SlSet'`。
   * 实测整个 333 文件语料只有 `class Set` 一处会撞。
   *
   * 注意：只改"类型名映射"是不够的（第 3 轮试过一次，改动十几个文件仍没修好），
   * 必须让**所有**生成 `Sl<类名>` 的地方都走这个函数 —— 类型、构造器、方法前缀。
   * SeedLang 内部的方法键（`funcParamTypes` 等用 `${类名}_${方法}`）不在此列，保持不变。
   */

  /**
   * 把显式类型标注（解析器的 `TypeNode`）翻译成 CLC 的 C 类型。
   *
   * 返回 `null` 表示"这个标注我给不出确定类型"，调用方应回落到推断
   * （而不是猜一个）。这样即使遇到不认识的标注名也不会改坏既有行为。
   *
   * 支持的标注形态（来自 `parser.parseTypeExpression`）：
   *   `{kind:'primitive', name}`   —— int / float / string / bool / any / void …
   *   `{kind:'array', elementType}` —— `[T]`
   *   `{kind:'object', properties}` —— `{a: int}`，按映射处理
   *   `{kind:'named', name}`        —— 用户类名
   */
  function cTypeFromTypeNode(node: any): string | null {
    if (!node || typeof node !== 'object') return null;
    if (node.kind === 'array') {
      // 数组的元素类型单独记录（`arrayElementTypes`），这里只给出数组本身
      return 'SlArray*';
    }
    if (node.kind === 'object') return 'SlMap*';
    const nm = String(node.name || '').toLowerCase();
    if (!nm) return null;
    switch (nm) {
      // `any` 在 seed 语境里就是"任意值/对象结构"，CLC 用映射承载它
      case 'any': case 'object': case 'map': case 'dict': case 'node':
        return 'SlMap*';
      case 'int': case 'integer': case 'long': case 'number':
        return 'long long';
      case 'float': case 'double': case 'num':
        return 'double';
      case 'string': case 'str': case 'text':
        return 'char*';
      case 'bool': case 'boolean':
        return 'long long';   // CLC 用整数表示布尔
      case 'array': case 'list':
        return 'SlArray*';
      case 'set':
        return 'SlSet*';
      case 'void': case 'null': case 'undefined':
        return null;          // 不表态
      default:
        // 用户类名：`Sl<类名>*`
        if (classDefs.has(node.name)) return `Sl${node.name}*`;
        return null;
    }
  }

  /**
   * 数组**元素类型**的统一查询。
   *
   * 两处来源：
   *   1. `arrayElementTypes` / `funcLocalVarTypes`：由既有的元素类型推断得到；
   *   2. 形参的**显式标注** `[T]`：作者写死的元素类型（最高优先级）。
   *
   * 必要性（实测）：`fn scan(stmts: [any])` 里 `stmts` 被标成 `SlArray*`，
   * 但 for-in 只认"在 `arrayVars` 里的顶层数组"，于参数数组走了
   * `sl_arr_get(...)`（返回 long long）而不是 `sl_arr_getval(...).mval`，
   * 于是循环变量被当整数，紧跟的 `sl_map_get(sl_s, ...)` 直接编译报错。
   */
  function arrayElemTypeOf(name: string): string {
    if (currentFuncName) {
      const arr = funcParamAnnotElemTypes.get(currentFuncName);
      if (arr && arr.has(name)) return arr.get(name)!;
      // 调用点推断出来的元素类型（没有标注时的主力）
      const fromCalls = funcParamElemTypes.get(currentFuncName);
      if (fromCalls && fromCalls.has(name)) return fromCalls.get(name)!;
      /**
       * **本函数的数组元素类型**优先。
       *
       * `funcLocalVarTypes` 存的是**变量类型**，把 `'SlArray*'` 当元素类型返回
       * 是类型范畴混淆（见 `funcLocalArrayElemTypes` 的说明）。真正的元素类型
       * 由 `analyzeFunctionTypes` 的 `localArrayElementTypes` 给出，这里按函数取回。
       */
      const lat = funcLocalArrayElemTypes.get(currentFuncName);
      if (lat && lat.has(name)) return lat.get(name)!;
      const fvt = funcLocalVarTypes.get(currentFuncName);
      if (fvt && fvt.has(name)) {
        const vt = fvt.get(name)!;
        // 变量类型是「数组」时不可能是元素类型 —— 继续往下找，别返回 'SlArray*'
        if (vt !== 'SlArray*') return vt;
      }
    }
    return arrayElementTypes.get(name) || 'long long';
  }

  /**
   * 递归收集函数体里所有 `return` 表达式的字段表。
   *
   * 只用**顶层**已登记的信息：对象字面量（`return { type: "EOF" ... }`）与
   * 数组元素（`return pTokens[pPos]`，字段表取自 `objectFields[pTokens]`）。
   * 必须在顶层 `objectFields` 填好**之后**才调用 —— 见 `returnFieldsOf`。
   */
  function collectReturnFieldsFromAst(stmts: any[], out: Map<string, string>): void {
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'FunctionDef' || node.type === 'Function' || node.type === 'ArrowFunction'
          || node.type === 'Arrow' || node.type === 'ClassDef' || node.type === 'Class') return;
      if ((node.type === 'Return' || node.type === 'ReturnStatement') && node.value) {
        const re = node.value;
        if (re.type === 'ObjectLiteral' || re.type === 'Object') {
          for (const entry of (re.entries || [])) {
            if (entry && entry.kind === 'property' && entry.key && !out.has(entry.key)) {
              out.set(entry.key, exprType(entry.value));
            }
          }
        } else if (re.type === 'Member' && re.computed && re.object?.type === 'Identifier') {
          const arrName = re.object.name;
          if (objectFields.has(arrName)) {
            for (const [k, v] of objectFields.get(arrName)!) if (!out.has(k)) out.set(k, v);
          }
        }
        return;
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'loc' || key === 'range' || key === 'line') continue;
        const child = node[key];
        if (Array.isArray(child)) child.forEach(walk);
        else if (child && typeof child === 'object') walk(child);
      }
    };
    for (const s of stmts) walk(s);
  }

  /**
   * 某函数"返回的映射"有哪些字段、各自什么类型。
   *
   * `analyzeFunctionTypes` 里那次计算发生在**顶层 `objectFields` 填好之前**，
   * 所以对 `pPeek`（`return pTokens[pPos]`）拿不到字段。这里在 codegen 阶段
   * **按需重算并缓存**，此时顶层信息已就绪。
   */
  function returnFieldsOf(fnName: string): Map<string, string> | undefined {
    if (!fnName) return undefined;
    const direct = funcReturnFields.get(fnName);
    if (direct && direct.size > 0) return direct;
    if (returnedFieldsCache.has(fnName)) return returnedFieldsCache.get(fnName);
    const node = functionDefNodes.get(fnName);
    let out: Map<string, string> | undefined;
    if (node) {
      const m = new Map<string, string>();
      collectReturnFieldsFromAst(node.body || [], m);
      if (m.size > 0) out = m;
    }
    returnedFieldsCache.set(fnName, out);
    return out;
  }

  /**
   * 该**字段名**在程序别处是否有"字符串"证据。
   *
   * 数据源是 `fieldTypeHints`（键为 `${对象名}_${字段名}`）。
   * 懒构建：只在 codegen 阶段第一次需要时扫一遍，那时分析已全部完成。
   */
  let hintFieldNames: Set<string> | null = null;
  function fieldNameHasStringEvidence(key: string): boolean {
    if (!key) return false;
    if (!hintFieldNames) {
      hintFieldNames = new Set<string>();
      for (const [k, v] of fieldTypeHints) {
        if (v !== 'char*') continue;
        const i = k.lastIndexOf('_');
        if (i >= 0 && i + 1 < k.length) hintFieldNames.add(k.slice(i + 1));
      }
    }
    return hintFieldNames.has(key);
  }

  /**
   * C 转义文本的**解码后长度**（`\\` / `\"` / `\n` 都算 1 个字符）。
   *
   * 字符串缓冲优化里原先用的是 `str.length`（**转义文本**的字面长度），
   * 对含反斜杠的字面量就会多算，`sl_sb_append` 便把 NUL 写进缓冲中间 ——
   * 实测 `escapeCStr` 生成的 `sl_sb_append(&_sb_r, "\\n", 3)`（应为 2）
   * 导致 `"World"` 变成 `"Wo\r"`、`"a\\b"` 变成 `"a\\"`。
   */
  function cEscapeDecodedLen(s: string): number {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) i++;
      n++;
    }
    return n;
  }
  function varType(name: string): string {
    // for-in 循环变量：只在其循环体生成期间存在，优先级最高
    if (forInElemTypes.has(name)) return forInElemTypes.get(name)!;
    /**
     * **本函数自己的局部类型，优先于全局的按名字集合。**
     *
     * 这些类型集合（`stringVars` / `arrayVars` / `objectVars` …）都是**按名字**登记、
     * 且**不区分函数**的；而 `varType` 原先在查 `funcLocalVarTypes` 之前先查全局集合，
     * 于是"同名、不同函数、不同用途"会互相污染，同一份代码里出现互不相容的判断。
     *
     * 实测（TS CLC 编 `clc_cli_full.seed`）**两处硬错误都源于此**：
     *   - `params`：`compileToC` 里是字符串累加器，另 3 个函数里是数组形参列表 →
     *     全局 `arrayVars` 命中，`params = params + ", "` 被降成 `sl_params += ", ";`
     *     —— 对 `char*` 是**非法 C**（4 条 `invalid operands to binary +`）。
     *   - `body`：`gCompileFunc` 里被推成 `long long`，其余 5 个函数里是数组。
     *
     * 本函数自己的局部类型来自**本函数体内**的赋值与用法，比全局同名集合更可信。
     * 注意必须放在**全局集合之前**：`varType` 里全局集合在最前面，
     * 只把它放到 `boolVars` 之前是**无效**的（实测生成代码逐字节未变）。
     */
    if (currentFuncName) {
      const fvtOwn = funcLocalVarTypes.get(currentFuncName);
      if (fvtOwn && fvtOwn.has(name)) return fvtOwn.get(name)!;
    }
    if (stringVars.has(name)) return 'char*';
    if (arrayVars.has(name)) return 'SlArray*';
    if (objectVars.has(name)) return 'SlMap*';
    if (setVars.has(name)) return 'SlSet*';
    if (instanceVars.has(name)) return `Sl${instanceVars.get(name)}*`;
    if (topLocalClassPtrTypes.has(name)) return topLocalClassPtrTypes.get(name)!;
    if (closureTypeVars.has(name)) {
      const pc = closureParamCounts.get(name) || 1;
      return closureTypeForParams(pc);
    }
    if (boolVars.has(name)) return 'long long';
    if (floatVars.has(name)) return 'double';
    if (currentFuncName) {
      const fpt = funcParamTypes.get(currentFuncName);
      const fpp = currentFuncParams;
      if (fpt && fpp) {
        const idx = fpp.indexOf(name);
        // 参数名被同函数内的局部赋值遮蔽（如 `for stmt in ...`）→ 不按参数类型算
        if (idx >= 0 && idx < fpt.length && !isLocalNotParam(currentFuncName, name)) return fpt[idx];
      }
    }
    return 'long long';
  }

  /**
   * 名字在本函数里到底"先是参数还是先是局部"。
   *
   * 背景（实测）：种子代码里有大量**同名遮蔽** —— 例如 `compileToC` 有形参
   * `stmt: any`（映射），而同一个函数里又写着 `for stmt in ...` 把 `stmt` 当
   * **循环索引**用，生成 `long long sl_stmt = _i;`。
   *
   * `varType` 会先查 `funcLocalVarTypes`，但**形参名字被有意从那里删掉了**
   * （`analyzeFunctionTypes` 末尾 `localVarTypes.delete(pname)`），
   * 于是查不到 → 回落到形参类型 `SlMap*` → 生成
   * `sl_map_get(sl_stmt, ...)`，而 `sl_stmt` 其实是 `long long`。
   * 这一类在 bootstrap 里占 58 条。
   *
   * 判据：函数体里只要出现过对它的**赋值**，就说明这个函数用的是自己的局部变量，
   * 参数类型不再适用于它。与 `funcOwnedLocals` 的判定一致。
   */
  function isLocalNotParam(fnName: string | null, name: string): boolean {
    if (!fnName) return false;
    const fpp = funcParamTypes.get(fnName);
    if (!fpp || fpp.indexOf(name) < 0) return false;      // 不是参数名，无需判断
    // 该函数体内出现过对它的赋值 → 这个函数用的是自己的局部变量
    const owned = funcLocalVars.get(fnName);
    return !!owned && owned.has(name);
  }

  function cFuncName(name: string): string {
    if (userFuncRenames.has(name)) return userFuncRenames.get(name)!;
    if (runtimeFuncNames.has(name)) {
      const renamed = `${name}_user`;
      userFuncRenames.set(name, renamed);
      return renamed;
    }
    return name;
  }

  function funcType(name: string): string {
    /**
     * `bool` 落地为 long long：CLC 用整数表示布尔（cTypeFromTypeNode 5483 行
     * 同一口径），且生成 C 的前导没有 stdbool——直接透传 `bool` 会生成
     * 编译器不认的签名（tcc 实测 `'bool' undeclared`）。
     */
    const t = funcReturnTypes.get(name) || 'long long';
    return t === 'bool' ? 'long long' : t;
  }

  const funcDefs: string[] = [];
  const classStructDefs: string[] = [];
  const topStmts: string[] = [];
  const varDecls: string[] = [];
  const varInitedInDecl = new Set<string>();
  let currentMemoFn: string | null = null;
  let currentMemoParam: string | null = null;
  let currentForcedEnc: 'i32' | 'i64' | null = null;
  let _tempIdCounter = 0;

  function slParallelThreshold(bodyCode: string): number {
    let cost = 1;
    const arrAccesses = (bodyCode.match(/sl_arr_get|->i32\[|->i64\[|->f64\[|->u8\[|->u16\[/g) || []).length;
    cost += arrAccesses * 3;
    const arithOps = (bodyCode.match(/[+\-*\/%]/g) || []).length;
    cost += arithOps;
    const funcCalls = (bodyCode.match(/sl_\w+\(/g) || []).length;
    cost += funcCalls * 5;
    const comparisons = (bodyCode.match(/[<>]=?|==|!=|&&|\|\|/g) || []).length;
    cost += comparisons * 2;
    return Math.max(500, Math.floor(50000 / cost));
  }

  /** Scalar OpenMP reduction target for loop-carried accumulators; null => do not emit parallel for this loop. */
  function slDetectReductionVar(bodyCode: string): string | null {
    const plusAssignMatch = bodyCode.match(/(sl_\w+)\s*\+=/);
    if (plusAssignMatch) return plusAssignMatch[1];
    const selfAddMatch = bodyCode.match(/(sl_\w+)\s*=\s*\1\s*\+/);
    if (selfAddMatch) return selfAddMatch[1];
    const addCallMatch = bodyCode.match(/(sl_\w+)\s*=\s*sl_\w+\(\s*\1\s*,/);
    if (addCallMatch) return addCallMatch[1];
    const postInc = bodyCode.match(/(sl_\w+)\+\+/);
    if (postInc) return postInc[1];
    const preInc = bodyCode.match(/\+\+(sl_\w+)/);
    if (preInc) return preInc[1];
    const postDec = bodyCode.match(/(sl_\w+)--/);
    const preDec = bodyCode.match(/--(sl_\w+)/);
    if (postDec) return postDec[1];
    if (preDec) return preDec[1];
    return null;
  }

  const ACAE_BAD_OMP = /sl_arr_push|sl_arr_set|sl_map_set|printf|fprintf|fopen|fwrite|sl_str_append|sl_release_arr|sl_arr_from/;

  function acaeNote(msg: string): void {
    if (options.acaeDiagnostics) acaeDiag.push(msg);
  }

  function acaeBodyFusionSafe(b0: any[], b1: any[], loopVar: string): boolean {
    const ex = new Set([loopVar]);
    const badStmt = (u: any): boolean => {
      if (!u) return true;
      const t = u.type;
      return ['ForIn', 'While', 'For', 'ForStatement', 'Break', 'Continue', 'Return', 'If', 'IfStatement', 'Switch', 'Try', 'TryStmt', 'FunctionDef', 'CoroutineDef'].includes(t);
    };
    const unwrap = (st: any) => (st?.type === 'Action' && st.target ? st.target : st);
    for (const st of b0) if (badStmt(unwrap(st))) return false;
    for (const st of b1) if (badStmt(unwrap(st))) return false;
    if (b0.length > 32 || b1.length > 32) return false;
    const writes = (body: any[]): Set<string> => {
      const w = new Set<string>();
      for (const st of body) {
        const u = unwrap(st);
        if (u?.type === 'Assignment' || u?.type === 'Assign') {
          const tgt = u.target;
          if (tgt?.type === 'Identifier') w.add(tgt.name);
          else return new Set(['__complex__']);
        } else if (u?.type === 'VarDecl' || u?.type === 'LetDecl') return new Set(['__complex__']);
      }
      return w;
    };
    const reads = (body: any[]): Set<string> => {
      const r = new Set<string>();
      const walk = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'Assignment' || n.type === 'Assign') {
          const op = n.operator || '=';
          if (op !== '=' && op !== ':=') walk(n.target);
          walk(n.value);
          return;
        }
        if (n.type === 'Identifier' && n.name && !ex.has(n.name)) r.add(n.name);
        for (const key of Object.keys(n)) {
          if (key === 'type' || key === 'loc' || key === 'range') continue;
          if ((n.type === 'Assignment' || n.type === 'Assign') && key === 'target' && (n.operator || '=') === '=') continue;
          const c = (n as any)[key];
          if (Array.isArray(c)) c.forEach(walk);
          else if (c && typeof c === 'object') walk(c);
        }
      };
      for (const st of body) walk(unwrap(st));
      return r;
    };
    const w0 = writes(b0);
    const w1 = writes(b1);
    if (w0.has('__complex__') || w1.has('__complex__')) return false;
    for (const x of w0) if (w1.has(x)) return false;
    const r0 = reads(b0);
    const r1 = reads(b1);
    for (const x of w0) if (r1.has(x)) return false;
    for (const x of w1) if (r0.has(x)) return false;
    return true;
  }

  function jsonAstNoLine(node: any): string {
    return JSON.stringify(node, (key, val) => (key === 'line' || key === 'loc' ? undefined : val));
  }

  function fuseConsecutiveForInRangeLoops(stmts: any[]): any[] {
    if (!options.acaeFuseRangeLoops) return stmts;
    const out: any[] = [];
    let k = 0;
    while (k < stmts.length) {
      const s0 = stmts[k];
      const s1 = stmts[k + 1];
      if (!s1 || s0.type !== 'ForIn' || s1.type !== 'ForIn') {
        out.push(s0);
        k++;
        continue;
      }
      const v0 = s0.variable || s0.keyVar || s0.name;
      const v1 = s1.variable || s1.keyVar || s1.name;
      const it0 = s0.iterable;
      const it1 = s1.iterable;
      if (v0 !== v1 || !it0 || !it1 || it0.type !== 'Call' || it1.type !== 'Call') {
        out.push(s0);
        k++;
        continue;
      }
      if (it0.callee?.name !== 'range' || it1.callee?.name !== 'range') {
        out.push(s0);
        k++;
        continue;
      }
      if (jsonAstNoLine(it0) !== jsonAstNoLine(it1)) {
        out.push(s0);
        k++;
        continue;
      }
      const b0 = Array.isArray(s0.body) ? s0.body : [];
      const b1 = Array.isArray(s1.body) ? s1.body : [];
      if (!acaeBodyFusionSafe(b0, b1, String(v0))) {
        out.push(s0);
        k++;
        continue;
      }
      acaeNote(`Fused consecutive for-in range(...) (lines ${s0.line ?? '?'} + ${s1.line ?? '?'})`);
      out.push({
        ...s0,
        body: [...b0, ...b1],
        line: s0.line
      });
      k += 2;
    }
    return out;
  }

  for (const v of topLocals) {
    const vt = varType(v);
    const init = topInitExprs.get(v);
    if (objectVars.has(v) && objectFields.has(v)) {
      varDecls.push(`${vt} sl_${v} = 0;`);
    } else if (init) {
      const isSimple = init.type === 'NumberLiteral' || init.type === 'Number' ||
                       init.type === 'BooleanLiteral' || init.type === 'Boolean' ||
                       init.type === 'NullLiteral' || init.type === 'Null' ||
                       init.type === 'StringLiteral' || init.type === 'TextLiteral';
      if (isSimple) {
        if (vt === 'char*' && (init.type === 'StringLiteral' || init.type === 'TextLiteral')) {
          varDecls.push(`${vt} sl_${v} = strdup(${cExpr(init)});`);
        } else {
          varDecls.push(`${vt} sl_${v} = ${cExpr(init)};`);
        }
        varInitedInDecl.add(v);
      } else if (isClosureType(vt)) {
        varDecls.push(`${vt} sl_${v};`);
      } else {
        varDecls.push(`${vt} sl_${v} = 0;`);
      }
    } else {
      varDecls.push(`${vt} sl_${v} = 0;`);
    }
  }

  function cStrEscape(s: string): string {
    let r = '"';
    const utf8 = new TextEncoder().encode(s);
    for (let i = 0; i < utf8.length; i++) {
      const b = utf8[i];
      if (b === 34) r += '\\"';
      else if (b === 92) r += '\\\\';
      else if (b === 10) r += '\\n';
      else if (b === 13) r += '\\r';
      else if (b === 9) r += '\\t';
      else if (b === 0) r += '\\0';
      else if (b < 32 || b > 126) r += '\\x' + b.toString(16).padStart(2, '0');
      else r += String.fromCharCode(b);
    }
    r += '"';
    return r;
  }

  /**
   * **闭包变量调用判定 + 生成**（脱糖后的嵌套 fn / 顶层闭包赋值）。
   * 判定顺序 = JS 遮蔽语义：局部（funcLocalVarTypes）/ 捕获（闭包上下文）/
   * 全局（closureTypeVars）变量都**先于内置表**——否则 `find = fn(x){...}`
   * 的 `find(x)` 会被内置 find 抢走（实测 union_find：
   * `sl_arr_find(sl_x, undefined)`，'undefined' undeclared）。
   * ⚠️ 必须是 **function 声明**（完全提升）：exprType 在 compileToC 的
   * 定点循环就被调用，const 箭头（文件更靠后处才初始化）会 TDZ——实测
   * "Cannot access 'isClosureVarName' before initialization"。
   */
  function isClosureVarName(name: string): boolean {
    if (closureTypeVars.has(name)) return true;
    const localT = currentFuncName ? funcLocalVarTypes.get(currentFuncName)?.get(name) : undefined;
    if (isClosureType(localT)) return true;
    const selfT = (currentClosureCaptured?.has(name) && currentClosureOuterFn)
      ? funcLocalVarTypes.get(currentClosureOuterFn)?.get(name)
      : undefined;
    return isClosureType(selfT);
  }
  function genClosureCall(name: string, expr: any, args: string[]): string {
    const paramCount = closureParamCounts.get(name) || 1;
    const crt = closureReturnTypes.get(name) || 'long long';
    const castArgs = args.map((a: string, i: number) => {
      const argExpr = (expr.arguments || expr.args || [])[i];
      const at = argExpr ? exprType(argExpr) : 'long long';
      return at === 'char*' || at === 'SlArray*' || at === 'SlMap*' ? `(long long)(${a})` : a;
    });
    let call: string;
    if (paramCount >= 2) {
      /**
       * ABI 分层（第二十五轮）：call2/3/4 配 SlClosure2/3/4——此前一律 call2，
       * 3/4 参闭包的调用点报 too many arguments（isSafe(board row col)、
       * dfs(r c visited prevHeight)）。
       */
      const abiN = paramCount >= 4 ? 4 : paramCount;
      const abiT = abiN === 2 ? 'SlClosure2' : abiN === 3 ? 'SlClosure3' : 'SlClosure4';
      call = `sl_closure_call${abiN}(*(${abiT}*)&sl_${name}, ${castArgs.slice(0, abiN).join(', ')})`;
    } else if (castArgs.length === 0) call = `sl_closure_call0(sl_${name})`;
    else call = `sl_closure_call1(sl_${name}, ${castArgs[0]})`;
    if (crt === 'char*') return `(char*)(${call})`;
    if (crt === 'SlArray*') return `(SlArray*)(${call})`;
    if (crt === 'SlMap*') return `(SlMap*)(${call})`;
    return call;
  }

  function cExpr(expr: any): string {
    if (!expr) return '0';
    switch (expr.type) {
      case 'NumberLiteral':
      case 'Number': {
        const nv = expr.value;
        const ns = String(nv);
        if (typeof nv === 'number' && Number.isInteger(nv) && (expr.raw && typeof expr.raw === 'string' && expr.raw.includes('.'))) {
          return ns + '.0';
        }
        if (typeof nv === 'number' && !Number.isInteger(nv) && !ns.includes('.') && !ns.includes('e') && !ns.includes('E')) {
          return ns + '.0';
        }
        return ns;
      }
      case 'StringLiteral':
      case 'TextLiteral':
        return cStrEscape(expr.value);
      case 'BooleanLiteral':
      case 'Boolean':
        return expr.value ? '1' : '0';
      case 'NullLiteral':
      case 'Null':
        return '0';
      case 'Identifier': {
        const n = expr.name;
        /**
         * **类方法里的 `this` 就是 C 里的 `self`。**
         *
         * 这里原先一律 `sl_${n}`，于是 `this` 被降成 `sl_this` ——
         * 一个从没声明过的 C 标识符。`this.field` 那条读路径（Member 分支）早就
         * 特判过 `self`，但 `this` 出现在**其它位置**时（计算成员、实参、以及
         * 本文件里各种 `this.x` 未命中字段表的兜底）就漏过去了。
         *
         * 实测（TS CLC 编 `tests/seed/scenarios/*.seed`）：
         * `sl_this` 是语料里出现次数最多的未声明标识符（25 个文件）。
         */
        if (n === 'this' && currentClosureSelfMap) return '_c->self';
        if (n === 'this' && currentClassName) return 'self';
        const et = exprType(expr);
        if (et === 'SlClosure' || et === 'SlClosure2') {
          return `sl_${n}`;
        }
        return `sl_${n}`;
      }
      case 'ArrayLiteral': {
        const elements = expr.elements || [];
        const hasSpread = elements.some((e: any) => e?.type === 'SpreadElement' || e?.operator === '...');
        if (hasSpread) {
          const parts: string[] = [];
          for (const e of elements) {
            if (e?.type === 'SpreadElement' || e?.operator === '...') {
              const spreadExpr = e.argument || e.expr;
              parts.push(cExpr(spreadExpr));
            } else {
              const et = exprType(e);
              if (et === 'double') parts.push(`sl_arr_from_doubles(1, (double[]){${cExpr(e)}})`);
              else if (et === 'char*') parts.push(`sl_arr_from_strs(1, (char*[]){${cExpr(e)}})`);
              else parts.push(`sl_arr_from_ints(1, (long long[]){${cExpr(e)}})`);
            }
          }
          if (parts.length === 1) return parts[0];
          return parts.reduce((a: string, b: string) => `sl_arr_concat(${a}, ${b})`);
        }
        const allInt = elements.every((e: any) => {
          const et = exprType(e);
          return et === 'long long' || et === 'int';
        });
        if (elements.length === 0) return `sl_arr_new_i32(64)`;
        if (allInt) {
          const intElems = elements.map((e: any) => cExpr(e));
          return `sl_arr_from_ints((long long[]){${intElems.join(', ')}}, ${intElems.length})`;
        }
        const elems = elements.map((e: any) => {
          const c = cExpr(e);
          const et = exprType(e);
          if (et === 'char*') return `sl_str(${c})`;
          if (et === 'SlArray*') return `sl_box_arr(${c})`;
          if (et === 'SlMap*') return `sl_map(${c})`;
          if (et === 'double') return `sl_dbl(${c})`;
          if (et.startsWith('Sl') && et.endsWith('*') && et !== 'SlArray*' && et !== 'SlMap*') return `sl_ptr((void*)(${c}))`;
          return `sl_int(${c})`;
        });
        return `sl_arr_from((SlValue[]){${elems.join(', ')}}, ${elems.length})`;
      }
      case 'Member': {
        const obj = cExpr(expr.object);
        const propName = typeof expr.property === 'string' ? expr.property : (expr.property?.name || '');
        const prop = expr.computed ? cExpr(expr.property) : propName;
        if (expr.computed) {
          const objType = exprType(expr.object);
          if (objType === 'SlArray*') {
            const arrId = expr.object?.type === 'Identifier' ? expr.object.name : '';
            let elemT = arrId && arrayElementTypes.has(arrId) ? arrayElementTypes.get(arrId)! : '';
            if (!elemT && expr.object?.type === 'Member' && expr.object.computed) {
              const outerArrId = expr.object.object?.type === 'Identifier' ? expr.object.object.name : '';
              const outerElemT = outerArrId && arrayElementTypes.has(outerArrId) ? arrayElementTypes.get(outerArrId)! : '';
              if (outerElemT === 'SlArray*') {
                const outerInit = topInitExprs.get(outerArrId);
                if (outerInit && outerInit.type === 'ArrayLiteral') {
                  const outerElements = outerInit.elements || [];
                  if (outerElements.length > 0 && outerElements[0].type === 'Identifier') {
                    const innerArrName = outerElements[0].name;
                    const innerElemT = arrayElementTypes.has(innerArrName) ? arrayElementTypes.get(innerArrName)! : '';
                    if (innerElemT === 'double') elemT = 'double';
                    else if (innerElemT === 'SlArray*') elemT = 'SlArray*';
                    else if (innerElemT === 'SlMap*') elemT = 'SlMap*';
                  }
                  /**
                   * 内层是**字面量**：`m = [[1.5 2.5] [3.5 4.5]]`。
                   * 上面只认具名内层数组，字面量会落到整数读取器 `sl_arr_get()`，
                   * 1.5 在乘法前被截成 1（实测 → 1.0 / 4.0）。与 exprType 的同名分支对齐。
                   */
                  if (outerElements.length > 0 && outerElements[0].type === 'ArrayLiteral') {
                    const innerEls = outerElements[0].elements || [];
                    if (innerEls.length > 0) {
                      const t = exprType(innerEls[0]);
                      if (t === 'double' || t === 'SlArray*' || t === 'SlMap*' || t === 'char*') elemT = t;
                    }
                  }
                }
              }
            }
            if (
              elemT &&
              elemT.startsWith('Sl') &&
              elemT.endsWith('*') &&
              elemT !== 'SlArray*' &&
              elemT !== 'SlMap*'
            ) {
              return `((${elemT})(void*)(uintptr_t)sl_arr_get(${obj}, (int)(${prop})))`;
            }
            if (elemT === 'SlArray*') return `sl_arr_retain(sl_arr_getval(${obj}, ${prop}).aval)`;
            if (elemT === 'SlMap*') return `sl_map_retain(sl_arr_getval(${obj}, ${prop}).mval)`;
            if (elemT === 'double') return `sl_arr_get_dbl(${obj}, ${prop})`;
            /**
             * 字符串元素必须走 `sl_arr_getval(...).sval`。若落到下面的 `sl_arr_get()`，
             * 那是**整数**访问器（返回 long long），会产生
             * `assignment to 'char *' from 'long long'` 的编译错误 —— 即
             * `s = arr[0]`（字符串数组）此前无法编译的原因。
             */
            if (elemT === 'char*') return `sl_arr_getval(${obj}, (int)(${prop})).sval`;
            return `sl_arr_get(${obj}, ${prop})`;
          }
          const objT = exprType(expr.object);
          if (objT === 'SlMap*') {
            /**
             * key 要不要转换，取决于 key 的类型 —— `sl_map_get` 的 key 形参是 `const char*`，
             * 所以**字符串 key 必须原样传**。
             *
             * ⚠️ 原来无条件套 `sl_str_from_int(...)`，于是 `cache["k"]` 生成
             * `sl_str_from_int("k")` —— 把一个 `char*` 传给要 `long long` 的函数，
             * gcc 报 `passing argument 1 of 'sl_str_from_int' makes integer from pointer`。
             * 只有**整数 key**（`m[0]`）才需要 `sl_str_from_int` 转成字符串。
             */
            const keyT = exprType(expr.property);
            const keyExpr = keyT === 'char*' ? prop : `sl_str_from_int(${prop})`;
            /**
             * 按**值类型**解箱，而不是无条件 `sl_to_int(...)`。
             *
             * 原实现写死 `sl_to_int(sl_map_get(...))`，于是映射里存的是字符串/数组/映射时，
             * 整条读取都被当整数。实测 `cache[key].timestamp`（值是映射）生成
             * `sl_map_get(sl_to_int(sl_map_get(...)), "timestamp", …)`。
             * 值类型来自 `mapValueTypes`（见 `exprType` 的 computed Member 分支）。
             */
            const mvT = exprType(expr);
            const getExpr = `sl_map_get(${obj}, ${keyExpr}, sl_null())`;
            if (mvT === 'char*') return `(${getExpr}).sval`;
            if (mvT === 'SlArray*') return `(${getExpr}).aval`;
            if (mvT === 'SlMap*') return `(${getExpr}).mval`;
            if (mvT === 'double') return `(${getExpr}).dval`;
            return `sl_to_int(${getExpr})`;
          }
          return `sl_arr_get((SlArray*)${obj}, ${prop})`;
        }
        if (propName === 'length' || propName === 'len') return `sl_arr_len(${obj})`;
        if (expr.object?.type === 'Identifier' && expr.object.name === 'win32' && typeof propName === 'string' && propName.startsWith('VK_')) {
          return `SL_VK_${propName.substring(3)}`;
        }
        const objName = expr.object?.name || '';
        if (expr.object?.type === 'Identifier' && expr.object.name === 'this') {
          /**
           * 对象字面量方法闭包（第三十二轮）：`this.X` 是**map 字段读**——
           * 位保持读取（sl_to_int 保留指针位，写侧 sl_map_set 装箱），
           * null 检查（`this.root == null`）在 .ival=0 ⇔ NULL 的 union 语义下成立。
           */
          if (currentClosureSelfMap) {
            return `sl_to_int(sl_map_get(_c->self, "${propName}", sl_int(0)))`;
          }
          const currentClsName = currentClassName;
          if (currentClsName && parentHasProperty(classDefs.get(currentClsName)?.superClass, propName)) {
            return `self->_super.${propName}`;
          }
          return `self->${propName}`;
        }
        const fields = objectFields.get(objName);
        if (
          fields &&
          fields.has(propName) &&
          !objectVars.has(objName) &&
          !forInIterVars.has(objName) &&
          !noPreExtractVars.has(objName)
        ) {
          return `sl_${objName}_${propName}`;
        }
        if (instanceVars.has(objName)) {
          const clsName = instanceVars.get(objName)!;
          const cls = classDefs.get(clsName);
          if (cls && cls.properties.has(propName)) {
            if (parentHasProperty(cls.superClass, propName)) return `${obj}->_super.${propName}`;
            return `${obj}->${propName}`;
          }
        }
        if (expr.object?.type === 'Identifier' && objectVars.has(objName)) {
          const propType = exprType(expr);
          if (propType === 'char*') return `sl_map_get(${obj}, "${propName}", sl_str("")).sval`;
          if (propType === 'SlArray*') return `sl_arr_retain(sl_map_get(${obj}, "${propName}", sl_null()).aval)`;
          if (propType === 'SlMap*') return `sl_map_retain(sl_map_get(${obj}, "${propName}", sl_null()).mval)`;
          if (propType === 'double') return `sl_map_get(${obj}, "${propName}", sl_dbl(0)).dval`;
          return `sl_to_int(sl_map_get(${obj}, "${propName}", sl_int(0)))`;
        }
        const objType = exprType(expr.object);
        if (objType === 'SlMap*') {
          const propType = exprType(expr);
          if (propType === 'char*') return `sl_map_get(${obj}, "${propName}", sl_str("")).sval`;
          if (propType === 'SlArray*') return `sl_arr_retain(sl_map_get(${obj}, "${propName}", sl_null()).aval)`;
          if (propType === 'SlMap*') return `sl_map_retain(sl_map_get(${obj}, "${propName}", sl_null()).mval)`;
          if (propType === 'double') return `sl_map_get(${obj}, "${propName}", sl_dbl(0)).dval`;
          return `sl_to_int(sl_map_get(${obj}, "${propName}", sl_int(0)))`;
        }
        if (objType.startsWith('Sl') && objType.endsWith('*') && objType !== 'SlArray*') {
          const clsName = objType.substring(2, objType.length - 1);
          const cls = classDefs.get(clsName);
          if (cls && cls.properties.has(propName)) {
            if (parentHasProperty(cls.superClass, propName)) return `${obj}->_super.${propName}`;
            return `${obj}->${propName}`;
          }
        }
        if (objType === 'SlArray*') {
          /**
           * 按**元素类型**选择访问器。此前这里对所有元素一律用 `sl_arr_get()`，
           * 但该函数返回 `long long`（整数表示）—— 对字符串数组会产生
           * `assignment to 'char *' from 'long long'` 的编译错误。
           * 字符串元素应读作 `sl_arr_getval(arr, i).sval`（与 for-in 等路径一致）。
           */
          const arrElemType = exprType(expr);
          if (arrElemType === 'char*') return `sl_arr_getval(${obj}, (int)(${prop})).sval`;
          if (arrElemType === 'SlArray*') return `sl_arr_getval(${obj}, (int)(${prop})).aval`;
          if (arrElemType === 'SlMap*') return `sl_arr_getval(${obj}, (int)(${prop})).mval`;
          if (arrElemType && arrElemType.startsWith('Sl') && arrElemType.endsWith('*')) {
            return `((${arrElemType})(void*)(uintptr_t)sl_arr_get(${obj}, (long long)${prop}))`;
          }
          if (arrElemType === 'double') return `sl_arr_get_dbl(${obj}, (int)(${prop}))`;
          return `sl_arr_get(${obj}, (long long)${prop})`;
        }
        /**
         * **兜底也要按字段类型分派**（不只是"对象是 SlMap*"那条路）。
         *
         * 对象的静态类型常被推错（自举产物里 `isIntExpr(expr)` 的 `expr` 是 char*，
         * 实际却是映射），这时上面所有按对象类型的分支都不命中，落到这一行：
         *   sl_to_int(sl_map_get(sl_expr, "type", sl_int(0))) == "NumberLiteral"
         * —— 映射取值被 `sl_to_int` 成 0，与字符串指针比较恒 false，
         * 并级联出成百上千条 int/pointer 类型错（bootstrap 上单文件 312 条）。
         *
         * 字段提示（`x.type == "字面量"` / `includes(x.value, "…")`）是正向证据：
         * 有它就按字段类型取 `.sval` / `.mval` / `.aval` / `.dval`；
         * 对象静态类型不是 SlMap* 时补一次强转。没有证据时保持原兜底行为。
         */
        const fallbackFieldT = (objName && propName && fieldTypeHints.get(`${objName}_${propName}`))
          || '';
        /**
         * 对象级提示缺席时，退到**字段名级证据**：数组字面量初始化（`heap: [...]`）
         * 与字面量数值/浮点证据都会体现在 `exprType(expr)` 上。不接上的话
         * （实测 scn_min_heap）：exprType 已判 SlArray*，读取却仍生成
         * `sl_to_int(sl_map_get(...))`，外层下标路径随之丢掉 `(SlArray*)` 强转，
         * 变成 `sl_arr_get(long long, …)`。
         *
         * 只接受 SlArray* / SlMap* / double 三个名字级结论；char*（fieldNameHints
         * 的字符串用法证据、或"映射默认字符串"兜底）不在此放行——对象类型未知时
         * `mapObjectForField` 拿不到强转依据，会把原本能编过的 `sl_to_int` 读法
         * 换成 int-conversion 错误。
         */
        const propT0 = (!fallbackFieldT && expr.object && propName) ? exprType(expr) : '';
        const effT = (fallbackFieldT && fallbackFieldT !== 'long long')
          ? fallbackFieldT
          : (propT0 === 'SlArray*' || propT0 === 'SlMap*' || propT0 === 'double') ? propT0
          : '';
        if (effT) {
          const mapObj = mapObjectForField(expr.object, propName);
          if (effT === 'char*') return `sl_map_get(${mapObj}, "${propName}", sl_str("")).sval`;
          if (effT === 'SlArray*') return `sl_arr_retain(sl_map_get(${mapObj}, "${propName}", sl_null()).aval)`;
          if (effT === 'SlMap*') return `sl_map_retain(sl_map_get(${mapObj}, "${propName}", sl_null()).mval)`;
          if (effT === 'double') return `sl_map_get(${mapObj}, "${propName}", sl_dbl(0)).dval`;
          if (effT.startsWith('Sl') && effT.endsWith('*')) {
            return `(SlMap*)${mapObj}`;
          }
        }
        /**
         * **char* 的名字级证据也要接上——前提是有强转依据。**
         *
         * 第十二轮刻意没放 char*（怕对象无强转依据时把能编过的 sl_to_int 换成
         * int-conversion），但它反过来制造了 exprType / cExpr 的**不一致**：
         * `exprType(Member)` 经 `fieldNameHints`（"字段出现在字符串拼接/比较里
         * → char*"）返回 char*，而这条兜底仍生成 `sl_to_int(...)` —— 于是
         * `gCIntExpr(stmt.value)` 的实参按 char* 形参判断"无需转型"，实际生成的
         * C 却是整数（实测 clc.seed `makes integer from pointer` 2 条、
         * `sl_str(sl_to_int(...))` 1 条：sl_str 的外层包装按 exprType 的 char*
         * 选型，内层读取却走整数）。
         *
         * 闸门：`mapObjectForField` 实际产出 `(SlMap*)` 前缀（对象有字段提示/
         * 同对象任一字段有提示等强转依据）才放行；没有依据时保持原 sl_to_int
         * 兜底，与第十二轮的保守口径一致。
         */
        if (propT0 === 'char*' && expr.object && propName) {
          const mapObj = mapObjectForField(expr.object, propName);
          if (mapObj.startsWith('(SlMap*)')) {
            return `sl_map_get(${mapObj}, "${propName}", sl_str("")).sval`;
          }
        }
        // 即使字段本身没有类型提示（布尔字段如 `expr.computed`），只要同一对象上
        // 别的字段有正向提示，就说明它是映射，最后这条兜底也必须带强转。
        /**
         * 字面量浮点证据（见 `ensureFieldLiteralTypesScanned` / fieldDoubleAnywhere）：
         * 字段按 `.dval` 读，与 exprType 对应的 'double' 返回配套——否则下面的
         * sl_to_int 兜底会把 1.5 截成 1（解释器基准是 1.5）。整数证据命中时仍走
         * sl_to_int：sl_to_int 读 SL_DBL 只截断，而 .dval 读 SL_INT 是把整数位
         * 当 double 解引用，所以两者同时命中时整数优先。
         */
        ensureFieldLiteralTypesScanned();
        if (propName && fieldDoubleAnywhere.has(propName)
            && !fieldNumericAnywhere.has(propName)) {
          return `sl_map_get(${mapObjectForField(expr.object, propName)}, "${propName}", sl_dbl(0)).dval`;
        }
        return `sl_to_int(sl_map_get(${mapObjectForField(expr.object, propName)}, "${propName}", sl_int(0)))`;
      }
      case 'LogicalExpr':
      case 'Logical': {
        const op = (expr.operator === 'and' || expr.operator === '&&') ? '&&' : '||';
        const leftRaw = cExpr(expr.left);
        const rightRaw = cExpr(expr.right);
        const leftNeedParens = (expr.left?.type === 'LogicalExpr' || expr.left?.type === 'Logical') && (expr.left?.operator === 'or' || expr.left?.operator === '||') && op === '&&';
        const rightNeedParens = (expr.right?.type === 'LogicalExpr' || expr.right?.type === 'Logical') && (expr.right?.operator === 'or' || expr.right?.operator === '||') && op === '&&';
        const left = leftNeedParens ? `(${leftRaw})` : leftRaw;
        const right = rightNeedParens ? `(${rightRaw})` : rightRaw;
        return `${left} ${op} ${right}`;
      }
      case 'ConditionalExpr':
      case 'Conditional':
      case 'TernaryExpr':
        return `(${cExpr(expr.condition || expr.test)} ? ${cExpr(expr.consequent || expr.then)} : ${cExpr(expr.alternate || expr.else)})`;
      case 'ObjectLiteral':
      case 'Object': {
        const entries = expr.entries || expr.properties || [];
        const objId = `_obj_${++_tempIdCounter}`;
        const lines: string[] = [];
        lines.push(`({ SlMap* ${objId} = sl_map_new(${entries.length > 0 ? entries.length : 4});`);
        for (const entry of entries) {
          if (entry.kind === 'spread' && entry.value) {
            const spreadObj = cExpr(entry.value);
            lines.push(`   sl_map_merge(${objId}, ${spreadObj});`);
          } else if (entry.kind === 'property' || entry.key !== undefined) {
            const key = typeof entry.key === 'string' ? entry.key : (entry.key?.name || '');
            /**
             * **对象字面量方法闭包**（第三十二轮）：Function/Arrow 值以
             * selfMapMode 编译——闭包的 `this` 经 ctx.self 绑定到本字面量
             * （`_ctx.self = ${objId}`，构建期指针已有效，后续填充对闭包可见）。
             */
            let val = entry.value && (entry.value.type === 'Function' || entry.value.type === 'ArrowFunction' || entry.value.type === 'Arrow')
              ? compileClosure(entry.value, false, [], '', false, true, objId)
              : (entry.value ? cExpr(entry.value) : '0');
            const valExpr = entry.value;
            let vt = valExpr ? exprType(valExpr) : 'long long';
            /**
             * 对象字面量的**属性值**是最后一个没有类型证据入口的位置。
             *
             * 实测：`{ type: "Assignment" name: nE.name value: … op: opTok.value }` 里
             * `nE.name` 自身类型推不出来（默认 `long long`），于是被 `sl_int(...)` 存成整数；
             * 而读它的 `gCStmt`（`pad + stmt.name + " " + stmt.op + " "`）按字符串取 `.sval`，
             * 拿到空串 —— TS 产物因此产出 `sl_int(1);` 而不是 `x = 1;`。
             *
             * 判据：该**字段名**在程序别处有字符串证据（`fieldTypeHints` 里存在某个
             * `X_<字段> = char*`），且这里的值**自身类型未知**。只在"未知"时生效，
             * 所以 `value: { …表达式节点… }`（映射，类型已知）不受影响。
             *
             * 注意还要**连取值方式一起换**：证据是按字段名来的，而 `cExpr(Member)`
             * 是按"对象名_字段"取类型的，`nE_name` 并没有证据，所以它仍然生成
             * `sl_to_int(sl_map_get(sl_nE,"name",…))`。只把外层包成 `sl_str(...)`
             * 会得到 `sl_str(<整数>)`（实测就是空串）。因此这里直接按字符串取成员。
             */
            if (vt === 'long long' && valExpr && fieldNameHasStringEvidence(key)) {
              if (valExpr.type === 'Member' && !valExpr.computed && valExpr.object?.type === 'Identifier') {
                const propNm = typeof valExpr.property === 'string' ? valExpr.property : (valExpr.property?.name || '');
                if (propNm) {
                  val = `sl_map_get(${cExpr(valExpr.object)}, "${propNm}", sl_str("")).sval`;
                  vt = 'char*';
                }
              } else if (valExpr.type === 'Identifier') {
                vt = 'char*';
              }
            }
            lines.push(`   sl_map_set(${objId}, "${key}", ${boxFnForType(vt)}(${vt === 'long long' ? '(long long)' : ''}${val}));`);
          }
        }
        lines.push(`   ${objId}; })`);
        return lines.join('\n');
      }
      case 'BinaryExpr':
      case 'Binary':
      case 'BinaryOp': {
        const op = expr.operator === '==' ? '==' : expr.operator === '!=' ? '!=' : expr.operator;
        const cPrec: Record<string, number> = { '*': 5, '/': 5, '%': 5, '+': 4, '-': 4, '<<': 3, '>>': 3, '&': 2, '^': 2, '|': 1, '==': 0, '!=': 0, '<': 0, '>': 0, '<=': 0, '>=': 0, '&&': -1, '||': -2 };
        const parentPrec = cPrec[op] ?? 0;
        const needParens = (child: any, isRight: boolean) => {
          if (!child || (child.type !== 'Binary' && child.type !== 'BinaryOp' && child.type !== 'BinaryExpr')) return false;
          const childOp = child.operator;
          const childPrec = cPrec[childOp] ?? 0;
          if (childPrec < parentPrec) return true;
          if (childPrec === parentPrec && isRight && (op === '-' || op === '/' || op === '%')) return true;
          return false;
        };
        const leftRaw = cExpr(expr.left);
        const rightRaw = cExpr(expr.right);
        const left = needParens(expr.left, false) ? `(${leftRaw})` : leftRaw;
        const right = needParens(expr.right, true) ? `(${rightRaw})` : rightRaw;
        const lt = exprType(expr.left);
        const rt = exprType(expr.right);
        if (op === '&&') return `${left} && ${right}`;
        if (op === '||') return `${left} || ${right}`;
        if (op === '%') {
          if (lt === 'double' || rt === 'double') return `fmod(${left}, ${right})`;
          return `${left} % ${right}`;
        }
        if (op === '>>>') return `((unsigned long long)(${left}) >> (${right}))`;
        if (op === '+' && lt === 'char*') {
          if (rt === 'char*') {
            const leftIsConcat = expr.type === 'BinaryExpr' || expr.type === 'Binary' || expr.type === 'BinaryOp';
            if (leftIsConcat && (expr.left as any).operator === '+') return `sl_strcat_fl(${left}, ${right})`;
            return `sl_strcat(${left}, ${right})`;
          }
          if (rt === 'double') return `sl_strcat_fr(${left}, sl_dtoa(${right}))`;
          return `sl_strcat_fr(${left}, sl_itoa(${right}))`;
        }
        if (op === '+' && rt === 'char*') {
          if (lt === 'double') return `sl_strcat_fl(sl_dtoa(${left}), ${right})`;
          return `sl_strcat_fl(sl_itoa(${left}), ${right})`;
        }
        if (op === '+' && (lt === 'SlArray*' || rt === 'SlArray*')) {
          if (lt === 'SlArray*' && rt === 'SlArray*') return `sl_arr_concat(${left}, ${right})`;
          if (lt === 'SlArray*' && rt === 'long long') return `sl_arr_concat(${left}, sl_arr_from_ints(1, (long long)${right}))`;
          if (lt === 'SlArray*' && rt === 'double') return `sl_arr_concat(${left}, sl_arr_from_doubles(1, (double)${right}))`;
          if (rt === 'SlArray*' && lt === 'long long') return `sl_arr_concat(sl_arr_from_ints(1, (long long)${left}), ${right})`;
          if (rt === 'SlArray*' && lt === 'double') return `sl_arr_concat(sl_arr_from_doubles(1, (double)${left}), ${right})`;
          return `sl_arr_concat(${left}, ${right})`;
        }
        if (lt === 'char*' && rt === 'char*') {
          if (op === '==') return `sl_str_eq(${left}, ${right})`;
          if (op === '!=') return `sl_str_ne(${left}, ${right})`;
          if (op === '<') return `sl_str_lt(${left}, ${right})`;
          if (op === '>') return `sl_str_gt(${left}, ${right})`;
          if (op === '<=') return `sl_str_le(${left}, ${right})`;
          if (op === '>=') return `sl_str_ge(${left}, ${right})`;
        }
        /**
         * 一侧字符串、一侧数值的比较：**尝试过修，已回退**。
         *
         * 兜底会生成 `sl_to_int(...) == "NumberLiteral"`（整数比字符串字面量），
         * gcc 报 incompatible pointer type。改成按字符串比较后，41 个语料文件的输出
         * 变了、生成代码也确实更合法（`x == "5"` → `sl_str_eq(sl_itoa(sl_x), sl_s)`），
         * 112 例与全量 2498 例都通过。
         *
         * 但对 bootstrap **没有好处**：错误总数仍是 1538（错误类别分布完全不变），
         * 而且 `SEED_CLC_SOLVER=params` 下的 incompatible pointer 反而从 119 涨到 130。
         * 原因是它治的是**症状**：根因是 `sl_expr` 这类变量的类型本身就是错的
         * （该是映射却被推成字符串），比较算子只是把错误暴露出来。
         * 在类型错的前提下"把比较改合法"，只是把错误挪到下游。
         * 因此回退，等类型问题解决后再考虑。
         *
         * **第三十三轮解禁（带分级门控）**：早期实验无分级全量强制；现在
         * argTypeConf（第三十一轮）能区分证据级——数值侧**仅收 strong**
         * （字面量初始化证据，fieldNumericAnywhere）且字符串侧任意 char*：
         *   30 == "30" → sl_str_eq(sl_str_from_int(30), "30")  ✓ JS 宽松相等
         * 误判-map 的场景（numeric 侧 weak/unknown，"该是映射却被推错"）
         * 不触发强制，保持原样继续暴露——旧回退的理由在分级下不再成立。
         */
        if (op === '==' || op === '!=') {
          const eqFn = op === '==' ? 'sl_str_eq' : 'sl_str_ne';
          const lc = argTypeConf(expr.left);
          const rc = argTypeConf(expr.right);
          if (lc.conf === 'strong' && lc.t === 'long long' && rt === 'char*') {
            return `${eqFn}(sl_str_from_int(${left}), ${right})`;
          }
          if (rc.conf === 'strong' && rc.t === 'long long' && lt === 'char*') {
            return `${eqFn}(sl_str_from_int(${right}), ${left})`;
          }
          if (lc.conf === 'strong' && lc.t === 'double' && rt === 'char*') {
            return `${eqFn}(sl_dtoa(${left}), ${right})`;
          }
          if (rc.conf === 'strong' && rc.t === 'double' && lt === 'char*') {
            return `${eqFn}(sl_dtoa(${right}), ${left})`;
          }
        }
        return `${left} ${op} ${right}`;
      }
      case 'UnaryExpr':
      case 'Unary':
        if (expr.operator === 'not' || expr.operator === '!') return `!(${cExpr(expr.operand)})`;
        if (expr.operator === '~') {
          const opType = exprType(expr.operand);
          if (opType === 'double' || opType === 'char*' || stringVars.has(expr.operand?.name)) {
            return `(long long)(~(long long)sl_to_int(${cExpr(expr.operand)}))`;
          }
          return `~(${cExpr(expr.operand)})`;
        }
        if (expr.operator === '-' && expr.operand?.type === 'UnaryExpr' && (expr.operand?.operator === '-' || expr.operand?.operator === 'not' || expr.operand?.operator === '!')) return `-(${cExpr(expr.operand)})`;
        if (expr.operand?.type === 'BinaryExpr' || expr.operand?.type === 'Binary' || expr.operand?.type === 'BinaryOp' || expr.operand?.type === 'LogicalExpr' || expr.operand?.type === 'Logical') return `${expr.operator}(${cExpr(expr.operand)})`;
        return `${expr.operator}${cExpr(expr.operand)}`;
      case 'UpdateExpr':
      case 'UpdateExpression': {
        const arg = expr.argument || expr.operand;
        const argName = arg?.name || '';
        const op = expr.operator === '++' ? '++' : '--';
        const prefix = expr.prefix;
        if (argName && !arrayVars.has(argName)) {
          if (prefix) return `${op}sl_${argName}`;
          return `sl_${argName}${op}`;
        }
        return `(sl_${argName} = sl_${argName} ${op === '++' ? '+ 1' : '- 1'})`;
      }
      case 'Call':
      case 'FunctionCall': {
        const calleeObj = expr.callee;
        const calleeName = calleeObj?.name || calleeObj || '';
        /**
         * 这里曾经对「闭包实参 + 方法名在 map/filter/…/sort 里」的情况返回占位符
         * `__CLOSURE_ARG__`。它**从来没有消费方**，而且判据只看方法名、不看接收者类型 ——
         * 用户类里同名方法（`Observable.map(f)` / `TreeNode.find(f)`）会把占位符原样写进 C：
         *   sl_Observable_map(sl_counter, __CLOSURE_ARG__);   // error: undeclared
         * 实测 2 个语料文件踩中（scn_observable_pattern / scn_tree_traversal）。
         * 数组那批方法各自从 `expr.arguments` 直接取闭包，本来就不需要这个占位符。
         */
        const args = (expr.arguments || expr.args || []).map((a: any) => cExpr(a));
        const name = typeof calleeName === 'string' ? calleeName : (calleeName.name || 'unknown');
        /**
         * **闭包变量调用优先于内置表**（JS 遮蔽语义）——必须在任何内置 if 链
         * 之前判定，否则同名内置抢走调用（union_find 实测：`find = fn(x){...}`
         * 的 `find(x)` 落到 `sl_arr_find(sl_i, undefined)`）。
         */
        if (calleeObj?.type === 'Identifier' && isClosureVarName(name)) {
          return genClosureCall(name, expr, args);
        }
        if (calleeObj?.type === 'Member') {
          const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          const objExpr = cExpr(calleeObj.object);
          const objName = calleeObj.object?.name || '';
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'win32') {
            /**
             * 注册表 / 进程启动：桌面管理类工具（枚举已安装程序、启动卸载、清理残留）。
             * 注册表刻意做成 `count` + `at(i)` 的**下标式** API 而不是返回数组 ——
             * 数组返回值要额外登记元素类型（见 BUILTIN_ARRAY_ELEM_TYPES 的注释），
             * 漏登记就会退化成按整数读取、静默给出垃圾值。
             *
             * ⚠️ 这两种能力**不要求 GUI 子系统** —— 控制台工具（如"列出已安装程序"）
             * 同样需要它们，所以放在下面的 subsystem 检查**之前**。
             */
            if (methodProp === 'regSubKeyCount') {
              if (args.length < 2) {
                clcWarnings.push('win32.regSubKeyCount(root, path) expects 2 arguments (root: "HKLM"/"HKCU", path: registry path)');
                return '0';
              }
              return `sl_win32_reg_subkey_count(${args[0]}, ${args[1]})`;
            }
            if (methodProp === 'regSubKeyAt') {
              if (args.length < 3) {
                clcWarnings.push('win32.regSubKeyAt(root, path, index) expects 3 arguments');
                return '0';
              }
              return `sl_win32_reg_subkey_at(${args[0]}, ${args[1]}, (long long)(${args[2]}))`;
            }
            if (methodProp === 'regGetString') {
              if (args.length < 3) {
                clcWarnings.push('win32.regGetString(root, path, valueName) expects 3 arguments');
                return '0';
              }
              return `sl_win32_reg_get_string(${args[0]}, ${args[1]}, ${args[2]})`;
            }
            if (methodProp === 'regDeleteKey') {
              if (args.length < 2) {
                clcWarnings.push('win32.regDeleteKey(root, path) expects 2 arguments');
                return '0';
              }
              return `sl_win32_reg_delete_key(${args[0]}, ${args[1]})`;
            }
            if (methodProp === 'regDeleteValue') {
              if (args.length < 3) {
                clcWarnings.push('win32.regDeleteValue(root, path, valueName) expects 3 arguments');
                return '0';
              }
              return `sl_win32_reg_delete_value(${args[0]}, ${args[1]}, ${args[2]})`;
            }
            if (methodProp === 'shellExec') {
              if (args.length < 1) {
                clcWarnings.push('win32.shellExec(file[, params]) expects at least 1 argument');
                return '0';
              }
              const shellParams = args.length > 1 ? args[1] : 'NULL';
              return `sl_win32_shell_exec(${args[0]}, ${shellParams})`;
            }
            if (options.clcSubsystem !== 'windows') {
              clcWarnings.push(`win32.${methodProp}() requires Win32 GUI mode (use --subsystem windows when compiling)`);
              return '0';
            }
            if (methodProp === 'present') {
              return '(sl_win32_present(), 0)';
            }
            if (methodProp === 'pollEvents') {
              return '(long long)sl_win32_poll_events()';
            }
            if (methodProp === 'perfMillis') {
              return '(long long)sl_win32_perf_millis()';
            }
            if (methodProp === 'envInt') {
              if (args.length < 2) {
                clcWarnings.push('win32.envInt(key, defaultVal) expects 2 arguments (key string, default int)');
                return '0';
              }
              return `(long long)sl_win32_env_int(${args[0]}, (long long)(${args[1]}))`;
            }
            if (methodProp === 'setWindowTitleStats') {
              if (args.length < 5) {
                clcWarnings.push(
                  'win32.setWindowTitleStats(n, fps, collisions, diag, frame) expects 5 integer arguments'
                );
                return '0';
              }
              return `(sl_win32_set_window_title_stats((long long)(${args[0]}), (long long)(${args[1]}), (long long)(${args[2]}), (long long)(${args[3]}), (long long)(${args[4]})), 0LL)`;
            }
            if (methodProp === 'setWindowTitle') {
              if (args.length < 1) {
                clcWarnings.push('win32.setWindowTitle(text) expects 1 argument (UTF-8 string literal)');
                return '0';
              }
              return `(sl_win32_set_window_title_utf8(${args[0]}), 0LL)`;
            }
            if (methodProp === 'setWindowTitleFmt') {
              if (args.length < 6) {
                clcWarnings.push(
                  'win32.setWindowTitleFmt(fmt, a, b, c, d, e) expects 6 arguments (UTF-8 format string with five %lld, then five integers)'
                );
                return '0';
              }
              return `(sl_win32_set_window_title_fmt(${args[0]}, (long long)(${args[1]}), (long long)(${args[2]}), (long long)(${args[3]}), (long long)(${args[4]}), (long long)(${args[5]})), 0LL)`;
            }
            if (methodProp === 'width') {
              return '(long long)sl_win32_fb_w';
            }
            if (methodProp === 'height') {
              return '(long long)sl_win32_fb_h';
            }
            if (methodProp === 'setPixel') {
              if (args.length < 3) {
                clcWarnings.push('win32.setPixel(x, y, color) expects 3 arguments');
                return '0';
              }
              const ax = args[0];
              const ay = args[1];
              const ac = args[2];
              return `({ long long sl__px = (long long)(${ax}); long long sl__py = (long long)(${ay}); uint32_t sl__pc = (uint32_t)(unsigned long long)(${ac}); if (sl_win32_fb_pixels && sl__px >= 0 && sl__py >= 0 && sl__px < sl_win32_fb_w && sl__py < sl_win32_fb_h) sl_win32_fb_pixels[sl__py * (long long)sl_win32_fb_w + sl__px] = sl__pc; 0LL; })`;
            }
            if (methodProp === 'setPixelUnsafe') {
              if (args.length < 3) {
                clcWarnings.push('win32.setPixelUnsafe(x, y, color) expects 3 arguments');
                return '0';
              }
              const ax = args[0];
              const ay = args[1];
              const ac = args[2];
              return `(sl_win32_set_pixel_unsafe((int)(${ax}), (int)(${ay}), (uint32_t)(unsigned long long)(${ac})), 0LL)`;
            }
            if (methodProp === 'stepBalls') {
              if (args.length < 8) {
                clcWarnings.push('win32.stepBalls(bx,by,br,bvx,bvy,n,W,H) expects 8 arguments');
                return '0';
              }
              return `sl_win32_step_balls(${args[0]}->i32, ${args[1]}->i32, ${args[2]}->i32, ${args[3]}->i32, ${args[4]}->i32, (int)(${args[5]}), (int)(${args[6]}), (int)(${args[7]}))`;
            }
            if (methodProp === 'collideBalls') {
              if (args.length < 6) {
                clcWarnings.push('win32.collideBalls(bx,by,br,bvx,bvy,n) expects 6 arguments');
                return '0';
              }
              return `sl_win32_collide_balls(${args[0]}->i32, ${args[1]}->i32, ${args[2]}->i32, ${args[3]}->i32, ${args[4]}->i32, (int)(${args[5]}))`;
            }
            if (methodProp === 'clear') {
              if (args.length < 1) {
                clcWarnings.push('win32.clear(color) expects 1 argument');
                return '0';
              }
              return `(sl_win32_clear((uint32_t)(unsigned long long)(${args[0]})), 0LL)`;
            }
            if (methodProp === 'fillSpan') {
              if (args.length < 4) {
                clcWarnings.push('win32.fillSpan(x, y, w, color) expects 4 arguments');
                return '0';
              }
              return `(sl_win32_fill_span((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (uint32_t)(unsigned long long)(${args[3]})), 0LL)`;
            }
            if (methodProp === 'fillRect') {
              if (args.length < 5) {
                clcWarnings.push('win32.fillRect(x, y, w, h, color) expects 5 arguments');
                return '0';
              }
              return `(sl_win32_fill_rect((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (int)(${args[3]}), (uint32_t)(unsigned long long)(${args[4]})), 0LL)`;
            }
            if (methodProp === 'fillCircle') {
              if (args.length < 4) {
                clcWarnings.push('win32.fillCircle(cx, cy, r, color) expects 4 arguments');
                return '0';
              }
              return `(sl_win32_fill_circle((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (uint32_t)(unsigned long long)(${args[3]})), 0LL)`;
            }
            if (methodProp === 'drawText') {
              if (args.length < 4) {
                clcWarnings.push('win32.drawText(x, y, color, text) expects 4 arguments (text: ASCII string)');
                return '0';
              }
              return `(sl_win32_draw_text((int)(${args[0]}), (int)(${args[1]}), (uint32_t)(unsigned long long)(${args[2]}), ${args[3]}), 0LL)`;
            }
            if (methodProp === 'drawInt') {
              if (args.length < 4) {
                clcWarnings.push('win32.drawInt(x, y, color, value) expects 4 arguments');
                return '0';
              }
              return `(sl_win32_draw_int((int)(${args[0]}), (int)(${args[1]}), (uint32_t)(unsigned long long)(${args[2]}), (long long)(${args[3]})), 0LL)`;
            }
            if (methodProp === 'clusterBegin') {
              return '(sl_cluster_begin(), 0LL)';
            }
            if (methodProp === 'clusterBeginDirect') {
              return '(sl_cluster_begin_direct(), 0LL)';
            }
            if (methodProp === 'clusterAddSpan') {
              if (args.length < 4) {
                clcWarnings.push('win32.clusterAddSpan(y, x1, x2, color) expects 4 arguments');
                return '0';
              }
              return `(sl_cluster_add_span((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (uint32_t)(unsigned long long)(${args[3]})), 0LL)`;
            }
            if (methodProp === 'clusterAddRect') {
              if (args.length < 5) {
                clcWarnings.push('win32.clusterAddRect(x, y, w, h, color) expects 5 arguments');
                return '0';
              }
              return `(sl_cluster_add_rect((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (int)(${args[3]}), (uint32_t)(unsigned long long)(${args[4]})), 0LL)`;
            }
            if (methodProp === 'clusterAddCircle') {
              if (args.length < 4) {
                clcWarnings.push('win32.clusterAddCircle(cx, cy, r, color) expects 4 arguments');
                return '0';
              }
              return `(sl_cluster_add_circle((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (uint32_t)(unsigned long long)(${args[3]})), 0LL)`;
            }
            if (methodProp === 'clusterFlush') {
              return '(sl_cluster_flush(), 0LL)';
            }
            if (methodProp === 'dirtyBegin') {
              return '(sl_dirty_begin(), 0LL)';
            }
            if (methodProp === 'dirtyEnd') {
              return '(sl_dirty_end(), 0LL)';
            }
            if (methodProp === 'clearDirty') {
              if (args.length < 1) {
                clcWarnings.push('win32.clearDirty(color) expects 1 argument');
                return '0';
              }
              return `(sl_win32_clear_dirty((uint32_t)(unsigned long long)(${args[0]})), 0LL)`;
            }
            if (methodProp === 'fiberConvert') {
              return '(long long)(intptr_t)ConvertThreadToFiber(NULL)';
            }
            if (methodProp === 'fiberRevert') {
              return '(ConvertFiberToThread(), 0LL)';
            }
            if (methodProp === 'fiberCreate') {
              if (args.length < 1) {
                clcWarnings.push('win32.fiberCreate(fn) expects 1 closure argument');
                return '0';
              }
              const fnArg = args[0];
              return `(long long)(intptr_t)sl_win32_fiber_create(${fnArg})`;
            }
            if (methodProp === 'fiberSwitch') {
              if (args.length < 1) {
                clcWarnings.push('win32.fiberSwitch(handle) expects 1 argument');
                return '0';
              }
              return `(SwitchToFiber((LPVOID)(intptr_t)(${args[0]})), 0LL)`;
            }
            if (methodProp === 'fiberDelete') {
              if (args.length < 1) {
                clcWarnings.push('win32.fiberDelete(handle) expects 1 argument');
                return '0';
              }
              return `(DeleteFiber((LPVOID)(intptr_t)(${args[0]})), 0LL)`;
            }
            if (methodProp === 'isKeyDown') {
              if (args.length < 1) {
                clcWarnings.push('win32.isKeyDown(keyCode) expects 1 argument');
                return '0';
              }
              return `(long long)sl_win32_is_key_down((int)(${args[0]}))`;
            }
            if (methodProp === 'mouseX') {
              return '(long long)sl_win32_mouse_x()';
            }
            if (methodProp === 'mouseY') {
              return '(long long)sl_win32_mouse_y()';
            }
            if (methodProp === 'isMouseDown') {
              if (args.length < 1) {
                clcWarnings.push('win32.isMouseDown(button) expects 1 argument (0=left, 1=right, 2=middle)');
                return '0';
              }
              return `(long long)sl_win32_is_mouse_down((int)(${args[0]}))`;
            }
            if (methodProp === 'mouseWheel') {
              return '(long long)sl_win32_mouse_wheel()';
            }
            clcWarnings.push(`unsupported win32.${methodProp}() for CLC Win32`);
            return '0';
          }
          if (instanceVars.has(objName)) {
            const cls = classDefs.get(instanceVars.get(objName)!);
            if (cls && cls.methods.has(methodProp)) {
              return `sl_${instanceVars.get(objName)}_${methodProp}(${objExpr}${args.length > 0 ? ', ' + args.join(', ') : ''})`;
            }
          }
          /**
           * **`this.method(...)` —— 类方法内部调用同类方法。**
           *
           * 前面两条从 `instanceVars` / `exprType(...)` 找类的路都不覆盖接收者是 `this` 的情况：
           * `this` 既不在 `instanceVars` 里（C 里它是 `self`），`exprType(this)` 也不是 `Sl<Class>*`。
           * 于是整个 Member-callee 分支落空，调用被当成**内置方法**或未知函数处理。
           *
           * 实测（TS CLC 编 `tests/seed/scenarios/scn_bloom_filter.seed`）：
           *   `hash1(str) { … }  add(str) { h1 = this.hash1(str) … }`
           * 生成 `sl_h1 = sl_unknown(sl_str);` —— 接收者与调用都丢了。
           * 另一个更隐蔽的形态（`scn_*.seed` 里 `get` 与内置映射存取同名）：
           *   `this.get()` → `sl_to_int(sl_map_get(sl_this, undefined, sl_int(0)))`
           * 因为落到了内置 `get` 分支、且 `args[0]` 为空 → 拼出字面量 `undefined`。
           *
           * 必须放在内置方法分支**之前**，否则同名的类方法永远抢不过内置。
           */
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'this' && currentClassName) {
            let cn = currentClassName;
            while (cn) {
              const cls = classDefs.get(cn);
              if (!cls) break;
              if (cls.methods.has(methodProp)) {
                return `sl_${cn}_${methodProp}(self${args.length > 0 ? ', ' + args.join(', ') : ''})`;
              }
              cn = cls.superClass || '';
            }
          }
          {
            const objTypeStr = exprType(calleeObj.object);
            if (objTypeStr.startsWith('Sl') && objTypeStr.endsWith('*') && objTypeStr !== 'SlArray*' && objTypeStr !== 'SlMap*' && objTypeStr !== 'SlClosure*' && objTypeStr !== 'SlClosure2*') {
              const clsNameFromType = objTypeStr.substring(2, objTypeStr.length - 1);
              const clsFromType = classDefs.get(clsNameFromType);
              if (clsFromType && clsFromType.methods.has(methodProp)) {
                return `sl_${clsNameFromType}_${methodProp}(${objExpr}${args.length > 0 ? ', ' + args.join(', ') : ''})`;
              }
            }
          }
          /**
           * **数组回调的形参类型必须跟着元素类型走。**
           *
           * `SlClosure.fn` 的形参固定是 `long long`，元素若是字符串 / 浮点 / 映射，
           * 就靠这个提示在闭包体内还原成 `(char*)sl_x_arg` 之类。提示缺失时形参被推成
           * `long long`，于是
           *   words.forEach(fn(w) { out = out + w })
           * 生成 `sl_strcat(out, sl_itoa(w))` —— 字符串被当整数打印（实测输出一串 18 位数字）。
           *
           * 同理 `find / findIndex / every / some / 函数式 map/filter/reduce` 此前都是
           * 空提示（`[]`），只有方法式 map/filter/reduce 传了 elemType。
           */
          const callbackElemType = (): string => {
            // 接收者的 AST 字段不一定是 `object`（方法式调用有 `objName` 兜底），
            // 只读 `expr.object` 时 forEach 常常拿到 undefined → 白推成 long long。
            const nm = expr.object?.name || objName;
            // 走 `arrayElemTypeOf`：它会查本函数的形参元素类型（调用点推断来的），
            // 只查全局表的话，`fn joinAll(words)` 里的 `words` 会退回 long long。
            return nm ? arrayElemTypeOf(nm) : 'long long';
          };

          if (methodProp === 'map') {
            const fnArg = (expr.arguments || expr.args || [])[0];
            const arrName = expr.object?.name || objName;
            // 走 arrayElemTypeOf：函数内的数组形参（fn joinAll(words)）元素类型
            // 只能从调用点推断出来，全局表里没有。
            const elemType = arrayElemTypeOf(arrName);
            if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
              const closureCode = compileClosure(fnArg, false, [elemType], arrName, true);
              const retType = inferClosureReturnType(fnArg, elemType, arrName);
              let pushExpr: string;
              if (retType === 'char*') pushExpr = `sl_arr_push(_mr, sl_str((char*)${closureCode}.fn(${closureCode}.ctx, sl_arr_get(${objExpr}, _mi))))`;
              else if (retType === 'SlMap*') pushExpr = `sl_arr_push(_mr, sl_map((SlMap*)${closureCode}.fn(${closureCode}.ctx, sl_arr_get(${objExpr}, _mi))))`;
              else if (retType === 'SlArray*') pushExpr = `sl_arr_push(_mr, sl_box_arr((SlArray*)${closureCode}.fn(${closureCode}.ctx, sl_arr_get(${objExpr}, _mi))))`;
              else if (retType === 'double') pushExpr = `sl_arr_push_dbl(_mr, (double)${closureCode}.fn(${closureCode}.ctx, sl_arr_get(${objExpr}, _mi)))`;
              else pushExpr = `sl_arr_push_int(_mr, ${closureCode}.fn(${closureCode}.ctx, sl_arr_get(${objExpr}, _mi)))`;
              return `({SlArray* _mr = sl_arr_new(${objExpr}->len > 0 ? ${objExpr}->len : 16); for (int _mi = 0; _mi < ${objExpr}->len; _mi++) ${pushExpr}; _mr;})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `sl_arr_map_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`;
            }
            return `sl_arr_map(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'filter') {
            const fnArg = (expr.arguments || expr.args || [])[0];
            const arrName = expr.object?.name || objName;
            // 走 arrayElemTypeOf：函数内的数组形参（fn joinAll(words)）元素类型
            // 只能从调用点推断出来，全局表里没有。
            const elemType = arrayElemTypeOf(arrName);
            if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
              const closureCode = compileClosure(fnArg, false, [elemType], arrName, true);
              return `({SlArray* _fr = sl_arr_new(${objExpr}->len > 0 ? ${objExpr}->len : 16); for (int _fi = 0; _fi < ${objExpr}->len; _fi++) if (${closureCode}.fn(${closureCode}.ctx, sl_arr_get(${objExpr}, _fi))) sl_arr_push(_fr, sl_value_retain(sl_arr_getval(${objExpr}, _fi))); _fr;})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `sl_arr_filter_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`;
            }
            return `sl_arr_filter(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'reduce') {
            const rawArgs = (expr.arguments || expr.args || []);
            const arrName = expr.object?.name || objName;
            // 走 arrayElemTypeOf：函数内的数组形参（fn joinAll(words)）元素类型
            // 只能从调用点推断出来，全局表里没有。
            const elemType = arrayElemTypeOf(arrName);
            /**
             * `arr.reduce(fn)` —— **不带初始值**的常见写法。
             *
             * 原先这里只认 `arguments[1]` 是闭包，单实参形态直接落到最后的
             * `sl_arr_reduce(obj, args[0], 0)`；而 `args[0]` 是闭包占位符
             * （`__CLOSURE_ARG__`，见上面 args 的构造）—— 生成的 C 里就出现
             * 未声明的标识符，gcc 报 `'__CLOSURE_ARG__' undeclared`（实测）。
             *
             * 语义按 JS：累加器取第一个元素，从下标 1 开始。
             */
            const isClosureNode = (n: any) => !!n && (n.type === 'FunctionDef' || n.type === 'Function'
              || n.type === 'ArrowFunction' || n.type === 'Arrow');
            /**
             * 两种实参顺序都要支持：
             *   方法式 `arr.reduce(fn)` / `arr.reduce(fn, init)`  ← 第一个实参是闭包
             *   函数式 `reduce(arr, init, fn)`（历史写法）        ← 第二个实参是闭包
             * 判据只看"闭包在第几个位置"，不猜。
             */
            const methodStyle = isClosureNode(rawArgs[0]);
            const fnArg = methodStyle ? rawArgs[0] : rawArgs[1];
            const initNode = methodStyle ? rawArgs[1] : rawArgs[0];
            if (fnArg && isClosureNode(fnArg)) {
              const closureCode = compileClosure(fnArg, true, [elemType, elemType], arrName, true);
              const getExpr = elemType === 'double' ? `sl_arr_get_dbl(${objExpr}, _ri)` : `sl_arr_get(${objExpr}, _ri)`;
              if (!initNode) {
                // 无初始值：累加器取首元素，从下标 1 开始（JS 语义）
                const elemExpr = elemType === 'double' ? `sl_arr_get_dbl(${objExpr}, 0)` : `sl_arr_get(${objExpr}, 0)`;
                return `({${elemType} _acc = ${objExpr}->len > 0 ? ${elemExpr} : 0; for (int _ri = 1; _ri < ${objExpr}->len; _ri++) _acc = ${closureCode}.fn2(${closureCode}.ctx, _acc, ${getExpr}); _acc;})`;
              }
              const initCode = cExpr(initNode);
              const accType = (exprType(initNode) === 'double'
                || initCode.includes('sl_dbl') || initCode.includes('.') || initCode.includes('sl_to_dbl')) ? 'double' : 'long long';
              const accInit = accType === 'double' ? `(double)(${initCode})` : initCode;
              const accCast = accType === 'double' ? '(double)' : '';
              return `({${accType} _acc = ${accInit}; for (int _ri = 0; _ri < ${objExpr}->len; _ri++) _acc = ${accCast}${closureCode}.fn2(${closureCode}.ctx, _acc, ${getExpr}); _acc;})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 2);
              const seed = initNode ? cExpr(initNode) : '0';
              return `sl_arr_reduce_closure(${objExpr}, ${seed}, (SlClosure2){ .fn2 = ${wn}, .ctx = NULL })`;
            }
            return `sl_arr_reduce(${objExpr}, ${initNode ? cExpr(initNode) : '0'}, ${fnArg ? cExpr(fnArg) : '0'})`;
          }
          if (methodProp === 'push') {
            const pushValExpr = (expr.arguments || expr.args || [])[0];
            const pushValType = pushValExpr ? exprType(pushValExpr) : 'long long';
            if (pushValType === 'double') return `(sl_arr_push_dbl(${objExpr}, ${args[0]}), 0)`;
            if (pushValType === 'long long') return `(sl_arr_push_int(${objExpr}, ${args[0]}), 0)`;
            return `(sl_arr_push(${objExpr}, ${boxFnForType(pushValType)}(${args[0]})), 0)`;
          }
          if (methodProp === 'pop') return `sl_arr_pop(${objExpr})`;
          if (methodProp === 'shift') return `sl_arr_shift(${objExpr})`;
          if (methodProp === 'reverse') return `sl_arr_reverse(${objExpr})`;
          if (methodProp === 'sort') return `sl_arr_sort(${objExpr})`;
          if (methodProp === 'indexOf') {
            if (exprType(calleeObj.object) === 'char*') return `sl_str_indexOf(${objExpr}, ${args[0]})`;
            return `sl_arr_indexOf(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'includes') {
            if (exprType(calleeObj.object) === 'char*') return `sl_str_includes(${objExpr}, ${args[0]})`;
            return `sl_arr_includes(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'join') return `sl_arr_join(${objExpr}, ${args.length > 0 ? args[0] : '" "'})`;
          if (methodProp === 'slice') return `sl_arr_slice(${objExpr}, ${args[0]}, ${args.length > 1 ? args[1] : '0'})`;
          if (methodProp === 'concat') return `sl_arr_concat(${objExpr}, ${args[0]})`;
          if (methodProp === 'unique') return `sl_arr_unique(${objExpr})`;
          if (methodProp === 'find') {
            const fnArg = (expr.arguments || expr.args || [])[0];
            /**
             * **`sl_arr_find_closure` 返回的是"单元素数组"，不是元素本身。**
             *
             * 运行时里它是 `static SlArray* sl_arr_find_closure(SlArray*, SlClosure)`
             * —— 因为元素的静态类型可能是 char* / SlMap* / double，C 的函数返回类型
             * 没法多态，作者用"装进一个长度 1 的数组"来传递。
             * 但代码生成端直接把返回值当元素用：
             *   sl_f = sl_arr_find_closure(sl_nums, (SlClosure){…});
             * gcc: assignment to 'long long int' from 'SlArray *'（实测 2026-11-16）。
             *
             * 这里按元素类型拆箱；空数组（没找到）返回类型零值，与解释器的 null
             * 在数值/字符串上下文中表现一致。
             */
            const findArrName = expr.object?.name || objName;
            const findElemType = arrayElementTypes.get(findArrName) || 'long long';
            const unboxFind = (call: string): string => {
              const tmp = `_fa_${++_tempIdCounter}`;
              if (findElemType === 'char*') {
                return `({SlArray* ${tmp} = ${call}; ${tmp}->len > 0 ? sl_arr_getval(${tmp}, 0).sval : "";})`;
              }
              if (findElemType === 'double') {
                return `({SlArray* ${tmp} = ${call}; ${tmp}->len > 0 ? sl_arr_getval(${tmp}, 0).dval : 0.0;})`;
              }
              if (findElemType === 'SlMap*') {
                return `({SlArray* ${tmp} = ${call}; ${tmp}->len > 0 ? sl_arr_getval(${tmp}, 0).mval : 0;})`;
              }
              return `({SlArray* ${tmp} = ${call}; ${tmp}->len > 0 ? sl_arr_get(${tmp}, 0) : 0;})`;
            };
            if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
              return unboxFind(`sl_arr_find_closure(${objExpr}, ${compileClosure(fnArg, false, [callbackElemType()], '', true)})`);
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return unboxFind(`sl_arr_find_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`);
            }
            return `sl_arr_find(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'findIndex') {
            const fnArg = (expr.arguments || expr.args || [])[0];
            if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
              return `sl_arr_findIndex_closure(${objExpr}, ${compileClosure(fnArg, false, [callbackElemType()], '', true)})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `sl_arr_findIndex_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`;
            }
            return `sl_arr_findIndex(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'every') {
            const fnArg = (expr.arguments || expr.args || [])[0];
            if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
              return `sl_arr_every_closure(${objExpr}, ${compileClosure(fnArg, false, [callbackElemType()], '', true)})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `sl_arr_every_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`;
            }
            return `sl_arr_every(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'some') {
            const fnArg = (expr.arguments || expr.args || [])[0];
            if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
              return `sl_arr_some_closure(${objExpr}, ${compileClosure(fnArg, false, [callbackElemType()], '', true)})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `sl_arr_some_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`;
            }
            return `sl_arr_some(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'forEach') {
            const fnArg = (expr.arguments || expr.args || [])[0];
            if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
              return `(sl_arr_forEach_closure(${objExpr}, ${compileClosure(fnArg, false, [callbackElemType()], '', true)}), 0)`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `(sl_arr_forEach_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL }), 0)`;
            }
            return `(sl_arr_forEach(${objExpr}, ${args[0]}), 0)`;
          }
          if (methodProp === 'flat') return `sl_arr_flat(${objExpr})`;
          if (methodProp === 'fill') {
            const fillValExpr = (expr.arguments || expr.args || [])[0];
            const fillValType = fillValExpr ? exprType(fillValExpr) : 'long long';
            return `sl_arr_fill(${objExpr}, ${boxFnForType(fillValType)}(${args[0]}), ${args.length > 1 ? args[1] : '0'}, ${args.length > 2 ? args[2] : '0'})`;
          }
          if (methodProp === 'sum') return (options.cuda ? `sl_cuda_arr_sum(${objExpr})` : options.gpu ? `sl_gpu_arr_sum(${objExpr})` : `sl_arr_sum(${objExpr})`);
          if (methodProp === 'avg') return `sl_arr_avg(${objExpr})`;
          if (methodProp === 'unshift') {
            const unshiftValExpr = (expr.arguments || expr.args || [])[0];
            const unshiftValType = unshiftValExpr ? exprType(unshiftValExpr) : 'long long';
            return `(sl_arr_unshift(${objExpr}, ${boxFnForType(unshiftValType)}(${args[0]})), 0)`;
          }
          if (methodProp === 'lastIndexOf') {
            if (exprType(calleeObj.object) === 'char*') return `sl_str_lastIndexOf(${objExpr}, ${args[0]})`;
            return `sl_arr_lastIndexOf(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'length' || methodProp === 'len') return `sl_arr_len(${objExpr})`;
          if (methodProp === 'upper') return `sl_str_upper(${objExpr})`;
          if (methodProp === 'lower') return `sl_str_lower(${objExpr})`;
          if (methodProp === 'trim') return `sl_str_trim(${objExpr})`;
          if (methodProp === 'replace') return `sl_str_replace(${objExpr}, ${args[0]}, ${args[1]})`;
          if (methodProp === 'substring') return `sl_str_substring(${objExpr}, ${args[0]}, ${args.length > 1 ? args[1] : '-1'})`;
          if (methodProp === 'split') return `sl_str_split(${objExpr}, ${args[0]})`;
          if (methodProp === 'charAt') return `sl_str_charAt(${objExpr}, ${args[0]})`;
          if (methodProp === 'startsWith') return `sl_str_startsWith(${objExpr}, ${args[0]})`;
          if (methodProp === 'endsWith') return `sl_str_endsWith(${objExpr}, ${args[0]})`;
          if (methodProp === 'repeat') return `sl_str_repeat(${objExpr}, ${args[0]})`;
          if (methodProp === 'indexOf' && exprType(calleeObj.object) === 'char*') return `sl_str_indexOf(${objExpr}, ${args[0]})`;
          if (methodProp === 'includes' && exprType(calleeObj.object) === 'char*') return `sl_str_includes(${objExpr}, ${args[0]})`;
          if (methodProp === 'padStart') return `sl_str_padStart(${objExpr}, ${args[0]}, ${args.length > 1 ? args[1] : '" "'})`;
          if (methodProp === 'padEnd') return `sl_str_padEnd(${objExpr}, ${args[0]}, ${args.length > 1 ? args[1] : '" "'})`;
          if (methodProp === 'trimStart') return `sl_str_trimStart(${objExpr})`;
          if (methodProp === 'trimEnd') return `sl_str_trimEnd(${objExpr})`;
          if (methodProp === 'lastIndexOf' && exprType(calleeObj.object) === 'char*') return `sl_str_lastIndexOf(${objExpr}, ${args[0]})`;
          if (methodProp === 'entries') return `sl_map_entries(${objExpr})`;
          if (methodProp === 'get') return `sl_to_int(sl_map_get(${objExpr}, ${args[0]}, sl_int(0)))`;
          if (methodProp === 'getStr') return `sl_map_get(${objExpr}, ${args[0]}, sl_str("")).sval`;
          if (methodProp === 'getDbl') return `sl_map_get(${objExpr}, ${args[0]}, sl_dbl(0.0)).dval`;
          if (methodProp === 'getMap') return `sl_map_retain(sl_map_get(${objExpr}, ${args[0]}, sl_null()).mval)`;
          if (methodProp === 'getArr') return `sl_arr_retain(sl_map_get(${objExpr}, ${args[0]}, sl_null()).aval)`;
          if (methodProp === 'set') {
            const valExpr = (expr.arguments || expr.args || [])[1];
            const valType = valExpr ? exprType(valExpr) : 'long long';
            return `(sl_map_set(${objExpr}, ${args[0]}, ${boxFnForType(valType)}(${args.length > 1 ? args[1] : '0'})), 0)`;
          }
          if (methodProp === 'has') return `sl_map_has(${objExpr}, ${args[0]})`;
          if (methodProp === 'keys') return `sl_map_keys(${objExpr})`;
          if (methodProp === 'values') return `sl_map_values(${objExpr})`;
          if (methodProp === 'toString') return `sl_toString(${objExpr})`;
          if (methodProp === 'replaceAll') return `sl_str_replaceAll(${objExpr}, ${args[0]}, ${args[1]})`;
          if (methodProp === 'toLower') return `sl_str_lower(${objExpr})`;
          if (methodProp === 'toUpper') return `sl_str_upper(${objExpr})`;
        }
        if (classDefs.has(name)) {
          return `sl_${name}_new(${args.join(', ')})`;
        }
        if (name === 'gpuAvailable') return options.gpu ? `sl_gpu_available()` : `0`;
        if (name === 'gpuSum') return options.gpu ? `sl_gpu_arr_sum(${args[0]})` : `sl_arr_sum(${args[0]})`;
        if (name === 'gpuRange' && options.gpu) return `sl_gpu_arr_range(${args[0] || '0'}, ${args[1] || '0'}, ${args[2] || '1'})`;
        if (name === 'gpuScale' && options.gpu) return `sl_gpu_arr_scale(${args[0]}, ${args[1]})`;
        if (name === 'gpuAdd' && options.gpu) return `sl_gpu_arr_add(${args[0]}, ${args[1]})`;
        if (name === 'gpuMultiply' && options.gpu) return `sl_gpu_arr_multiply(${args[0]}, ${args[1]})`;
        if (name === 'gpuDot' && options.gpu) return `sl_gpu_arr_dot(${args[0]}, ${args[1]})`;
        if (name === 'gpuMatmul' && options.gpu) return `sl_gpu_matmul(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'})`;
        if (name === 'gpuMatmulTiled' && options.gpu) return `sl_gpu_matmul_tiled(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'})`;
        if (name === 'cudaAvailable' && options.cuda) return `sl_cuda_available()`;
        if (name === 'cudaSum' && options.cuda) return `sl_cuda_arr_sum(${args[0]})`;
        if (name === 'cudaMatmul' && options.cuda) return `sl_cuda_matmul(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'})`;
        if (name === 'print') {
          /**
           * **表达式"是不是布尔"**，不能只看 `exprType`。
           *
           * `exprType` 对比较运算返回 `'bool'`，但对**返回布尔的内置调用**一律给
           * `long long`（`some/every/includes/startsWith/endsWith/has/…`）——
           * 于是 `print(nums.some(f))` 打 `0` 而解释器打 `false`（实测）。
           *
           * 这里补一层"看调用名"的判断，只影响打印格式，不动类型系统：
           * 把这些值当 `long long` 用的地方（算术、下标）行为完全不变。
           */
          const BOOL_CALLS = new Set(['some', 'every', 'includes', 'startsWith', 'endsWith',
            'has', 'isString', 'isNumber', 'isMap', 'isArray', 'setHas', 'mapHas', 'strEq',
            'strNe', 'strLt', 'strGt', 'strLe', 'strGe']);
          const isBoolish = (n: any): boolean => {
            const t = exprType(n);
            if (t === 'bool') return true;
            if (n && (n.type === 'Call' || n.type === 'FunctionCall')) {
              const c = n.callee;
              const nm = c?.name || (typeof c === 'string' ? c : '')
                || (typeof c?.property === 'string' ? c.property : '');
              if (nm && BOOL_CALLS.has(nm)) return true;
            }
            return false;
          };
          if (args.length === 1) {
            const argExpr = (expr.arguments || expr.args || [])[0];
            const at = exprType(argExpr);
            if (at === 'char*') return `printf("%s\\n", ${args[0]})`;
            if (at === 'double') return `printf("%.10g\\n", (double)(${args[0]}))`;
            if (isBoolish(argExpr)) return `printf("%s\\n", (${args[0]}) ? "true" : "false")`;
            if (at === 'SlArray*') return `printf("%s\\n", sl_json_stringify_arr(${args[0]}))`;
            if (at === 'SlMap*') return `printf("%s\\n", sl_json_stringify(${args[0]}))`;
            return `printf("%lld\\n", (long long)(${args[0]}))`;
          }
          const argExprs = expr.arguments || expr.args || [];
          const parts: string[] = [];
          for (let i = 0; i < argExprs.length; i++) {
            const at = exprType(argExprs[i]);
            if (at === 'char*') parts.push(`printf("%s", ${args[i]})`);
            else if (at === 'double') parts.push(`printf("%.10g", (double)(${args[i]}))`);
            else if (isBoolish(argExprs[i])) parts.push(`printf("%s", (${args[i]}) ? "true" : "false")`);
            else if (at === 'SlArray*') parts.push(`printf("%s", sl_json_stringify_arr(${args[i]}))`);
            else if (at === 'SlMap*') parts.push(`printf("%s", sl_json_stringify(${args[i]}))`);
            else parts.push(`printf("%lld", (long long)(${args[i]}))`);
            if (i < argExprs.length - 1) parts.push(`printf(" ")`);
          }
          parts.push(`printf("\\n")`);
          return `(${parts.join(', ')})`;
        }
        if (name === 'len') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const at = argExpr ? exprType(argExpr) : 'long long';
          if (at === 'char*') return `(long long)strlen(${args[0]})`;
          return `sl_arr_len(${args[0]})`;
        }
        if (name === 'push') {
          const pushArgExpr = (expr.arguments || expr.args || [])[1];
          const pushArgType = pushArgExpr ? exprType(pushArgExpr) : 'long long';
          if (pushArgType === 'double') return `(sl_arr_push_dbl(${args[0]}, ${args[1]}), 0)`;
          if (pushArgType === 'long long') return `(sl_arr_push_int(${args[0]}, ${args[1]}), 0)`;
          return `(sl_arr_push(${args[0]}, ${boxFnForType(pushArgType)}(${args[1]})), 0)`;
        }
        if (name === 'reserve' && args.length >= 2) {
          return `(sl_arr_reserve(${args[0]}, (int)((long long)(${args[1]}))), 0)`;
        }
        if (name === 'withCapacity' && args.length >= 1) {
          return `sl_arr_new_i32((int)(((long long)(${args[0]})) > 4LL ? ((long long)(${args[0]})) : 4LL))`;
        }
        if (name === 'map') {
          if (args.length === 0) return `sl_map_new(8)`;
          if (args.length === 1) {
            const firstArg = (expr.arguments || expr.args || [])[0];
            const firstType = firstArg ? exprType(firstArg) : '';
            if (firstType !== 'SlArray*' && firstType !== 'long long' && firstType !== 'double') return `sl_map_new(8)`;
            if (firstType === 'SlArray*') return `sl_map_from_entries(${args[0]})`;
            return `sl_arr_map(${args[0]}, ${args[1]})`;
          }
          const fnArg = (expr.arguments || expr.args || [])[1];
          if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
            return `sl_arr_map_closure(${args[0]}, ${compileClosure(fnArg, false, [elemTypeOfArrayNode((expr.arguments || expr.args || [])[0])], '', true)})`;
          }
          if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
            const fnName = cFuncName(fnArg.name);
            const wn = ensureClosureWrapper(fnName, 1);
            return `sl_arr_map_closure(${args[0]}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`;
          }
          return `sl_arr_map(${args[0]}, ${args[1]})`;
        }
        if (name === 'set') {
          if (args.length === 0) return `sl_set_new()`;
          return `sl_set_from_array(${args[0]})`;
        }
        if (name === 'filter') {
          const fnArg = (expr.arguments || expr.args || [])[1];
          if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
            return `sl_arr_filter_closure(${args[0]}, ${compileClosure(fnArg, false, [elemTypeOfArrayNode((expr.arguments || expr.args || [])[0])], '', true)})`;
          }
          if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
            const fnName = cFuncName(fnArg.name);
            const wn = ensureClosureWrapper(fnName, 1);
            return `sl_arr_filter_closure(${args[0]}, (SlClosure){ .fn = ${wn}, .ctx = NULL })`;
          }
          return `sl_arr_filter(${args[0]}, ${args[1]})`;
        }
        if (name === 'reduce') {
          const fnArg = (expr.arguments || expr.args || [])[2];
          if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function' || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
            return `sl_arr_reduce_closure(${args[0]}, ${args[1]}, ${compileClosure(fnArg, true, [elemTypeOfArrayNode((expr.arguments || expr.args || [])[0]), elemTypeOfArrayNode((expr.arguments || expr.args || [])[0])], '', true)})`;
          }
          if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
            const fnName = cFuncName(fnArg.name);
            const wn = ensureClosureWrapper(fnName, 2);
            return `sl_arr_reduce_closure(${args[0]}, ${args[1]}, (SlClosure2){ .fn2 = ${wn}, .ctx = NULL })`;
          }
          return `sl_arr_reduce(${args[0]}, ${args[2]}, ${args[1]})`;
        }
        if (name === 'abs') {
          const absArgExpr = (expr.arguments || expr.args || [])[0];
          const absArgType = absArgExpr ? exprType(absArgExpr) : 'long long';
          if (absArgType === 'double') return `fabs(${args.join(', ')})`;
          return `llabs(${args.join(', ')})`;
        }
        if (name === 'sqrt') return `sqrt(${args.join(', ')})`;
        if (name === 'floor') return `(long long)floor(${args.join(', ')})`;
        if (name === 'ceil') return `(long long)ceil(${args.join(', ')})`;
        if (name === 'round') return `(long long)round(${args.join(', ')})`;
        if (name === 'pow') return `(long long)pow(${args.join(', ')})`;
        if (name === 'min') {
          const minArgExpr = (expr.arguments || expr.args || [])[0];
          if (minArgExpr && exprType(minArgExpr) === 'double') return `fmin(${args.join(', ')})`;
          return `sl_min(${args.join(', ')})`;
        }
        if (name === 'max') {
          const maxArgExpr = (expr.arguments || expr.args || [])[0];
          if (maxArgExpr && exprType(maxArgExpr) === 'double') return `fmax(${args.join(', ')})`;
          return `sl_max(${args.join(', ')})`;
        }
        if (name === 'sin') return `sin(${args.join(', ')})`;
        if (name === 'cos') return `cos(${args.join(', ')})`;
        if (name === 'tan') return `tan(${args.join(', ')})`;
        if (name === 'log') return `log(${args.join(', ')})`;
        if (name === 'exp') return `exp(${args.join(', ')})`;
        if (name === 'atan') return `atan(${args.join(', ')})`;
        if (name === 'atan2') return `atan2(${args.join(', ')})`;
        if (name === 'asin') return `asin(${args.join(', ')})`;
        if (name === 'acos') return `acos(${args.join(', ')})`;
        if (name === 'log2') return `log2(${args.join(', ')})`;
        if (name === 'log10') return `log10(${args.join(', ')})`;
        if (name === 'random') {
          if (args.length >= 2) {
            const lo = args[0];
            const hi = args[1];
            return `((${lo}) + (long long)(rand() % (int)sl_max(1LL, (${hi}) - (${lo}) + 1LL)))`;
          }
          if (args.length === 1) return `(long long)(rand() % (${args[0]}))`;
          return `((double)rand() / RAND_MAX)`;
        }
        if (name === 'PI') return `3.14159265358979323846`;
        if (name === 'E') return `2.71828182845904523536`;
        if (name === 'clamp') return `sl_clamp(${args[0]}, ${args[1]}, ${args[2]})`;
        if (name === 'sum') return (options.cuda ? `sl_cuda_arr_sum(${args[0]})` : options.gpu ? `sl_gpu_arr_sum(${args[0]})` : `sl_arr_sum(${args[0]})`);
        if (name === 'avg') return `sl_arr_avg(${args[0]})`;
        if (name === 'reverse') return `sl_arr_reverse(${args[0]})`;
        if (name === 'sort') return `sl_arr_sort(${args[0]})`;
        /**
         * `indexOf` / `includes` 的**普通调用形式**要按第一个实参的类型分流。
         *
         * 原先一律降成数组版 `sl_arr_indexOf` / `sl_arr_includes` —— 字符串实参
         * 会被当成 `SlArray*` 解引用，属未定义行为：有时恰好返回非零，看起来"能用"
         * （实测 `includes(s, q)` 对字符串返回了 HIT，纯属巧合），换个字符串就翻车。
         * 这类"偶发正确"比稳定报错更危险，所以按类型显式分流。
         */
        if (name === 'indexOf') {
          const a0 = (expr.arguments || expr.args || [])[0];
          if (a0 && exprType(a0) === 'char*') return `sl_str_indexOf(${args[0]}, ${args[1]})`;
          return `sl_arr_indexOf(${args[0]}, ${args[1]})`;
        }
        if (name === 'includes') {
          const a0 = (expr.arguments || expr.args || [])[0];
          if (a0 && exprType(a0) === 'char*') return `sl_str_includes(${args[0]}, ${args[1]})`;
          /**
           * `sl_arr_includes` 的第二参是**装箱后的 `long long`（SlValue 位模式）**。
           * 此前直接把 `args[1]` 传进去，字符串元素就是裸 `char*` →
           * `passing argument 2 of 'sl_arr_includes' makes integer from pointer`
           * （实测 clc_cli_full 9 条）。按实参类型装箱。
           */
          const arg1 = (expr.arguments || expr.args || [])[1];
          const t1 = arg1 ? exprType(arg1) : 'long long';
          return `sl_arr_includes_val(${args[0]}, ${boxFnForType(t1)}(${args[1]}))`;
        }
        if (name === 'join') return `sl_arr_join(${args[0]}, ${args.length > 1 ? args[1] : '" "'})`;
        if (name === 'range') {
          if (options.gpu) {
            if (args.length === 1) return `sl_gpu_arr_range(0, ${args[0]}, 1)`;
            if (args.length === 2) return `sl_gpu_arr_range(${args[0]}, ${args[1]}, 1)`;
            return `sl_gpu_arr_range(${args.join(', ')})`;
          }
          if (args.length === 1) return `sl_arr_range(0, ${args[0]}, 1)`;
          if (args.length === 2) return `sl_arr_range(${args[0]}, ${args[1]}, 1)`;
          return `sl_arr_range(${args.join(', ')})`;
        }
        if (name === 'rangeRev') {
          if (args.length === 1) return `sl_arr_range((${args[0]}) - 1, -1, -1)`;
          if (args.length === 2) return `sl_arr_range((${args[0]}) - 1, (${args[1]}) - 1, -1)`;
          return `sl_arr_range(${args.join(', ')})`;
        }
        if (name === 'pop') return `sl_arr_pop(${args[0]})`;
        if (name === 'shift') return `sl_arr_shift(${args[0]})`;
        if (name === 'slice') return `sl_arr_slice(${args[0]}, ${args[1]}, ${args.length > 2 ? args[2] : '0'})`;
        if (name === 'concat') return `sl_arr_concat(${args[0]}, ${args[1]})`;
        if (name === 'unique') return `sl_arr_unique(${args[0]})`;
        if (name === 'find') return `sl_arr_find(${args[0]}, ${args[1]})`;
        if (name === 'findIndex') return `sl_arr_findIndex(${args[0]}, ${args[1]})`;
        if (name === 'every') return `sl_arr_every(${args[0]}, ${args[1]})`;
        if (name === 'some') return `sl_arr_some(${args[0]}, ${args[1]})`;
        if (name === 'forEach') return `(sl_arr_forEach(${args[0]}, ${args[1]}), 0)`;
        if (name === 'flat') return `sl_arr_flat(${args[0]})`;
        if (name === 'fill') {
          const fillArgExpr = (expr.arguments || expr.args || [])[1];
          const fillArgType = fillArgExpr ? exprType(fillArgExpr) : 'long long';
          return `sl_arr_fill(${args[0]}, ${boxFnForType(fillArgType)}(${args[1]}), ${args.length > 2 ? args[2] : '0'}, ${args.length > 3 ? args[3] : '0'})`;
        }
        if (name === 'upper') return `sl_str_upper(${args[0]})`;
        if (name === 'lower') return `sl_str_lower(${args[0]})`;
        if (name === 'trim') return `sl_str_trim(${args[0]})`;
        if (name === 'replace') return `sl_str_replace(${args[0]}, ${args[1]}, ${args[2]})`;
        if (name === 'substring') return `sl_str_substring(${args[0]}, ${args[1]}, ${args.length > 2 ? args[2] : '-1'})`;
        if (name === 'split') return `sl_str_split(${args[0]}, ${args[1]})`;
        if (name === 'charAt') return `sl_str_charAt(${args[0]}, ${args[1]})`;
        if (name === 'startsWith') return `sl_str_startsWith(${args[0]}, ${args[1]})`;
        if (name === 'endsWith') return `sl_str_endsWith(${args[0]}, ${args[1]})`;
        if (name === 'repeat') return `sl_str_repeat(${args[0]}, ${args[1]})`;
        if (name === 'strIndexOf') return `sl_str_indexOf(${args[0]}, ${args[1]})`;
        if (name === 'strIncludes') return `sl_str_includes(${args[0]}, ${args[1]})`;
        if (name === 'strLen') return `(long long)strlen(${args[0]})`;
        if (name === 'strLastIndexOf') return `sl_str_lastIndexOf(${args[0]}, ${args[1]})`;
        if (name === 'padStart') return `sl_str_padStart(${args[0]}, ${args[1]}, ${args.length > 2 ? args[2] : '" "'})`;
        if (name === 'padEnd') return `sl_str_padEnd(${args[0]}, ${args[1]}, ${args.length > 2 ? args[2] : '" "'})`;
        if (name === 'toBool' || name === 'bool') return `sl_toBool(${args[0]})`;
        if (name === 'lastIndexOf') return `sl_arr_lastIndexOf(${args[0]}, ${args[1]})`;
        if (name === 'unshift') {
          const unshiftArgExpr = (expr.arguments || expr.args || [])[1];
          const unshiftArgType = unshiftArgExpr ? exprType(unshiftArgExpr) : 'long long';
          return `(sl_arr_unshift(${args[0]}, ${boxFnForType(unshiftArgType)}(${args[1]})), 0)`;
        }
        if (name === 'entries') return `sl_map_entries(${args[0]})`;
        if (name === 'sleep') return `(sl_sleep(${args[0]}), 0)`;
        if (name === 'readFile') return `sl_readFile(${args[0]})`;
        if (name === 'writeFile') return `sl_writeFile(${args[0]}, ${args[1]})`;
        if (name === 'fileExists' || name === 'exists') return `sl_fileExists(${args[0]})`;
        if (name === 'mkdir') return `sl_mkdir(${args[0]})`;
        if (name === 'remove' || name === 'rm') return `sl_remove(${args[0]})`;
        if (name === 'listDir') return `sl_listDir(${args[0]})`;
        if (name === 'dateFormat' || name === 'date') return `sl_dateFormat(${args[0]}, ${args[1]})`;
        if (name === 'trimStart') return `sl_str_trimStart(${args[0]})`;
        if (name === 'trimEnd') return `sl_str_trimEnd(${args[0]})`;
        if (name === 'jsonParse') return `sl_json_parse(${args[0]})`;
        if (name === 'jsonStringify') {
          if (args.length > 0 && exprType(expr.arguments?.[0] || expr.args?.[0]) === 'SlArray*') return `sl_json_stringify_arr(${args[0]})`;
          return `sl_json_stringify(${args[0]})`;
        }
        if (name === 'toString') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const at = argExpr ? exprType(argExpr) : 'long long';
          if (at === 'char*') return `sl_toString_str(${args[0]})`;
          if (at === 'double') return `sl_toString_d(${args[0]})`;
          return `sl_toString(${args[0]})`;
        }
        if (name === 'str') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const at = argExpr ? exprType(argExpr) : 'long long';
          if (at === 'char*') return `sl_toString_str(${args[0]})`;
          if (at === 'double') return `sl_toString_d(${args[0]})`;
          return `sl_toString(${args[0]})`;
        }
        if (name === 'num') return `sl_toNumber(${args[0]})`;
        if (name === 'int') return `(long long)(${args[0]})`;
        if (name === 'float' || name === 'toFloat') return `(double)(${args[0]})`;
        if (name === 'parseInt') return `atoll(${args[0]})`;
        if (name === 'parseFloat') return `atof(${args[0]})`;
        if (name === 'type' || name === 'typeof') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const argType = argExpr ? exprType(argExpr) : 'long long';
          const raw = getContainerRawExpr(argExpr);
          if (raw) return `sl_type(${raw})`;
          return `sl_type(${boxFnForType(argType)}(${args[0]}))`;
        }
        if (name === 'keys') return `sl_map_keys(${args[0]})`;
        if (name === 'values') return `sl_map_values(${args[0]})`;
        if (name === 'has') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const argName = argExpr?.name || '';
          if (objectFields.has(argName)) {
            const propName = args[1].replace(/"/g, '');
            const fields = objectFields.get(argName)!;
            return fields.has(propName) ? '1' : '0';
          }
          return `sl_map_has(${args[0]}, ${args[1]})`;
        }
        if (name === 'time') return `sl_time()`;
        if (name === 'mapSet') return `(sl_map_set(${args[0]}, ${args[1]}, ${boxFnForType(exprType((expr.arguments || expr.args || [])[2]))}(${args[2]})), ${args[0]})`;
        if (name === 'mapGet') return `sl_to_int(sl_map_get(${args[0]}, ${args[1]}, sl_int(0)))`;
        if (name === 'mapHas') return `sl_map_has(${args[0]}, ${args[1]})`;
        if (name === 'mapDelete') return `sl_map_delete(${args[0]}, ${args[1]})`;
        if (name === 'mapKeys') return `sl_map_keys(${args[0]})`;
        if (name === 'mapValues') return `sl_map_values(${args[0]})`;
        if (name === 'mapEntries') return `sl_map_entries(${args[0]})`;
        if (name === 'mapSize') return `sl_map_size(${args[0]})`;
        if (name === 'mapClear') return `(sl_map_clear(${args[0]}), ${args[0]})`;
        if (name === 'mapForEach') return `(sl_map_forEach(${args[0]}, ${args[1]}), 0)`;
        if (name === 'setAdd') return `(sl_set_add(${args[0]}, ${boxFnForType(exprType((expr.arguments || expr.args || [])[1]))}(${args[1]})), ${args[0]})`;
        if (name === 'setHas') return `sl_set_has(${args[0]}, ${boxFnForType(exprType((expr.arguments || expr.args || [])[1]))}(${args[1]}))`;
        if (name === 'setDelete') return `sl_set_delete(${args[0]}, ${boxFnForType(exprType((expr.arguments || expr.args || [])[1]))}(${args[1]}))`;
        if (name === 'setSize') return `sl_set_size(${args[0]})`;
        if (name === 'setToArray') return `sl_set_toArray(${args[0]})`;
        if (name === 'setClear') return `(sl_set_clear(${args[0]}), ${args[0]})`;
        if (name === 'setForEach') return `(sl_set_forEach(${args[0]}, ${args[1]}), 0)`;
        if (name === 'isString' || name === 'isNumber' || name === 'isMap' || name === 'isArray') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const argType = argExpr ? exprType(argExpr) : 'long long';
          const raw = getContainerRawExpr(argExpr);
          if (raw) return `sl_${name}(${raw})`;
          return `sl_${name}(${boxFnForType(argType)}(${args[0]}))`;
        }
        if (name === 'format') return `sl_format(${args[0]}, ${args[1]})`;
        if (name === 'getEnv') return `sl_getEnv(${args[0]})`;
        if (name === 'setEnv') return `sl_setEnv(${args[0]}, ${args[1]})`;
        if (name === 'args') return `sl_args(argc, argv)`;
        if (name === 'replaceAll') return `sl_str_replaceAll(${args[0]}, ${args[1]}, ${args[2]})`;
        if (name === 'toLower') return `sl_str_lower(${args[0]})`;
        if (name === 'toUpper') return `sl_str_upper(${args[0]})`;
        if (name === 'strEq') return `sl_str_eq(${args[0]}, ${args[1]})`;
        if (name === 'strNe') return `sl_str_ne(${args[0]}, ${args[1]})`;
        if (name === 'strLt') return `sl_str_lt(${args[0]}, ${args[1]})`;
        if (name === 'strGt') return `sl_str_gt(${args[0]}, ${args[1]})`;
        if (name === 'strLe') return `sl_str_le(${args[0]}, ${args[1]})`;
        if (name === 'strGe') return `sl_str_ge(${args[0]}, ${args[1]})`;
        /**
         * 闭包变量调用兜底（**遮蔽判定已在 Call 分支最前做过**）：嵌套 fn 脱糖 /
         * 函数内赋值 / 自递归三种形态统一走 isClosureVarName。
         */
        if (isClosureVarName(name)) {
          return genClosureCall(name, expr, args);
        }
        /**
         * `SlClosure.fn` 的第二个形参是 `long long`，而闭包实参可能是
         * `char*` / `SlArray*` / `SlMap*` / `SlTreeNode*` —— 必须显式转成 `long long`，
         * 否则 gcc 报 `passing argument 2 of 'sl_closure_call1' makes integer from pointer`
         * （实测：`root.depthFirst((v) => { … })` 传字符串实参）。
         *
         * `closureTypeVars` 那条路一直是对的（见上面 castArgs），这里三处漏了。
         */
        const castClosureArgs = (): string[] => args.map((a: string, i: number) => {
          const argExpr = (expr.arguments || expr.args || [])[i];
          const at = argExpr ? exprType(argExpr) : 'long long';
          if (at === 'char*' || at === 'SlArray*' || at === 'SlMap*'
              || (at.endsWith('*') && at.startsWith('Sl'))) {
            return `(long long)(${a})`;
          }
          return a;
        });
        const calleeType = exprType(calleeObj);
        if (calleeType === 'SlClosure') {
          const cargs = castClosureArgs();
          if (cargs.length === 0) return `sl_closure_call0(sl_${name})`;
          if (cargs.length >= 2) return `sl_closure_call2(*(SlClosure2*)&sl_${name}, ${cargs.join(', ')})`;
          return `sl_closure_call1(sl_${name}, ${cargs[0]})`;
        }
        if (calleeType === 'SlClosure2') {
          return `sl_closure_call2(*(SlClosure2*)&sl_${name}, ${castClosureArgs().join(', ')})`;
        }
        if (currentFuncName) {
          const ptypes = funcParamTypes.get(currentFuncName);
          if (ptypes) {
            const pidx = currentFuncParams.indexOf(name);
            if (pidx >= 0 && ptypes[pidx] === 'SlClosure') {
              const cargs = castClosureArgs();
              if (cargs.length >= 2) return `sl_closure_call2(*(SlClosure2*)&sl_${name}, ${cargs.join(', ')})`;
              if (cargs.length === 0) return `sl_closure_call0(sl_${name})`;
              return `sl_closure_call1(sl_${name}, ${cargs[0]})`;
            }
          }
        }
        const calleeFuncName = cFuncName(name);
        const calleePTypes = funcParamTypes.get(calleeFuncName);
        if (calleePTypes) {
          const rawArgs = expr.arguments || expr.args || [];
          const wrappedArgs = args.map((a: string, i: number) => {
            const ptype = calleePTypes[i];
            if (ptype === 'SlClosure' || ptype === 'SlClosure2') {
              const rawArg = rawArgs[i];
              if (rawArg && rawArg.type === 'Identifier' && userFuncNames.has(rawArg.name)) {
                const fnName = cFuncName(rawArg.name);
                const wn = ensureClosureWrapper(fnName, ptype === 'SlClosure2' ? 2 : 1);
                if (ptype === 'SlClosure2') {
                  return `(SlClosure2){ .fn2 = ${wn}, .ctx = NULL }`;
                }
                return `(SlClosure){ .fn = ${wn}, .ctx = NULL }`;
              }
            }
            /**
             * **被调形参是 `long long`、实参却是指针时补位级转型。**
             *
             * 函数形参类型推断拿不到证据时会停在 long long，但函数体里其实把它
             * 当映射用（`gCExpr(expr)` → `sl_map_get((SlMap*)sl_expr, …)`）；调用点
             * 传的是 `expr.left` 这类字符串/映射字段。C 侧 `char*` → `long long` 是
             * 隐式截断，gcc 报 `makes integer from pointer without a cast`。
             *
             * 显式 `(long long)` 保留指针位模式，被调函数再强转回来即可正确工作
             * （与闭包调用 `castClosureArgs()` 同一约定）。
             */
            const at = rawArgs[i] ? exprType(rawArgs[i]) : '';
            const isPtr = at === 'char*' || at === 'SlArray*' || at === 'SlMap*'
              || at === 'SlClosure' || at === 'SlClosure2'
              || (at.startsWith('Sl') && at.endsWith('*'));
            if (ptype === 'long long' && isPtr) return `(long long)(${a})`;
            // 反向：形参推成了 char*，实际传的是映射/数组/类指针。函数体往往
            // 自己再强转回 SlMap*（如 gCCall），补一次位级转型即可；不补则
            // gcc 报 incompatible pointer type。
            const pIsPtr = ptype === 'char*' || ptype === 'SlArray*' || ptype === 'SlMap*'
              || (ptype.startsWith('Sl') && ptype.endsWith('*'));
            if (pIsPtr && isPtr && ptype !== at) return `(${ptype})(${a})`;
            // `long long` 在 CLC 里常是"没推出来"的默认，实参位模式其实是指针
            // （同一变量在函数体里被 `(SlMap*)sl_x` 用）。按被调形参转型。
            if (pIsPtr && at === 'long long') return `(${ptype})(${a})`;
            return a;
          });
          return `sl_${calleeFuncName}(${wrappedArgs.join(', ')})`;
        }
        return `sl_${calleeFuncName}(${args.join(', ')})`;
      }
      case 'ArrowFunction':
      case 'Arrow':
      case 'Function':
        return compileClosure(expr);
      case 'NewExpression': {
        const className = expr.className || expr.callee?.name || '';
        const newArgs = (expr.args || expr.arguments || []).map((a: any) => cExpr(a));
        if (classDefs.has(className)) {
          return `sl_${className}_new(${newArgs.join(', ')})`;
        }
        clcWarnings.push(`NewExpression: unknown class '${className}'`);
        return `0`;
      }
      case 'SuperCallExpression': {
        const method = expr.method || 'init';
        if (!method) return '0';
        const args = (expr.args || []).map((a: any) => cExpr(a));
        const cls = currentClassName ? classDefs.get(currentClassName) : null;
        if (cls?.superClass) {
          const parentCls = classDefs.get(cls.superClass);
          if (parentCls) {
            if (method === 'init') {
              const parentCallParams = [`&self->_super`, ...args];
              return `sl_${cls.superClass}_new_into(${parentCallParams.join(', ')})`;
            }
            const parentCallParams = [`&self->_super`, ...args];
            return `sl_${cls.superClass}_${method}(${parentCallParams.join(', ')})`;
          }
        }
        return `0`;
      }
      case 'Match': {
        const matchVar = `_match_${++_tempIdCounter}`;
        const matchExpr = cExpr(expr.expression);
        const matchType = exprType(expr.expression);
        const lines: string[] = [];
        const varDecl = matchType === 'char*' ? 'const char*' : matchType === 'SlArray*' ? 'SlArray*' : matchType === 'SlMap*' ? 'SlMap*' : matchType === 'double' ? 'double' : 'long long';
        lines.push(`({ ${varDecl} ${matchVar} = ${matchExpr};`);
        const resultVar = `_mr_${_tempIdCounter}`;
        const firstCase = (expr.cases || [])[0];
        const firstBody = firstCase?.body || [];
        let firstResultExpr = firstBody.length > 0 ? firstBody[firstBody.length - 1] : null;
        if (firstResultExpr?.type === 'Action') firstResultExpr = firstResultExpr.target || firstResultExpr.action;
        const resultType = firstResultExpr ? exprType(firstResultExpr) : 'long long';
        const resultDecl = resultType === 'char*' ? 'char*' : resultType === 'SlArray*' ? 'SlArray*' : resultType === 'SlMap*' ? 'SlMap*' : resultType === 'double' ? 'double' : 'long long';
        lines.push(`${resultDecl} ${resultVar} = 0;`);
        for (const c of (expr.cases || [])) {
          const cond = compileMatchPattern(c.pattern, matchVar, matchType);
          const bindingCode = generateMatchBindingCode(c.pattern, matchVar, matchType);
          const guardCode = c.guard ? cExpr(c.guard) : '';
          const body = (c.body || []);
          const isExprBody = body.length === 1 && body[0].type !== 'Return' && body[0].type !== 'ReturnStatement' && body[0].type !== 'Action' && body[0].type !== 'Assignment' && body[0].type !== 'Assign' && body[0].type !== 'If' && body[0].type !== 'IfStatement' && body[0].type !== 'VarDecl' && body[0].type !== 'LetDecl' && body[0].type !== 'ForIn' && body[0].type !== 'While' && body[0].type !== 'WhileStatement' && body[0].type !== 'Print' && body[0].type !== 'ClassDef';
          const bodyCode = isExprBody ? '' : body.map((s: any) => cStmt(s, 1)).join('\n');
          const hasReturn = body.some((s: any) => s.type === 'Return' || s.type === 'ReturnStatement');
          if (hasReturn) {
            if (guardCode) {
              lines.push(`    if (${cond}) { ${bindingCode} if (${guardCode}) {`);
              lines.push(bodyCode);
              lines.push(`    } } else`);
            } else {
              lines.push(`    if (${cond}) { ${bindingCode}`);
              lines.push(bodyCode);
              lines.push(`    } else`);
            }
          } else {
            const lastItem = body.length > 0 ? body[body.length - 1] : null;
            const lastAction = lastItem?.type === 'Action' ? lastItem : null;
            let resultExpr: string;
            if (lastAction) {
              resultExpr = cExpr(lastAction.target || lastAction.action);
            } else if (lastItem && lastItem.type !== 'Return' && lastItem.type !== 'ReturnStatement') {
              resultExpr = cExpr(lastItem);
            } else {
              resultExpr = '0';
            }
            if (resultDecl === 'char*' && resultExpr.startsWith('"')) {
              resultExpr = `strdup(${resultExpr})`;
            }
            if (guardCode) {
              lines.push(`    if (${cond}) { ${bindingCode} if (${guardCode}) { ${resultVar} = ${resultExpr}; } } else`);
            } else {
              lines.push(`    if (${cond}) { ${bindingCode} ${resultVar} = ${resultExpr}; } else`);
            }
          }
        }
        lines.push(`    { ${resultVar} = 0; }`);
        lines.push(`    ${resultVar}; })`);
        return lines.join('\n');
      }
      case 'Assignment': {
        const aTarget = expr.target || expr.left;
        if (aTarget?.type === 'ArrayLiteral') {
          const elements = aTarget.elements || [];
          const tmpVar = `_destr_e${destrCounter++}`;
          const valExpr = cExpr(expr.value || expr.right);
          const lines: string[] = [];
          lines.push(`({SlArray* ${tmpVar} = (SlArray*)(${valExpr});`);
          for (let i = 0; i < elements.length; i++) {
            const el = elements[i];
            if (el.type === 'Identifier') {
              lines.push(`sl_${el.name} = sl_arr_get(${tmpVar}, ${i});`);
            }
          }
          lines.push(`0;})`);
          return lines.join(' ');
        }
        return `${cExpr(aTarget)} = ${cExpr(expr.value || expr.right)}`;
      }
      case 'Action':
        return cExpr(expr.target);
      case 'MacroCall': {
        const mName = expr.name || '';
        const mArgs = (expr.args || []).map((a: any) => cExpr(a));
        if (macroDefs.has(mName)) {
          const mDef = macroDefs.get(mName)!;
          if (mDef.hasReturn) {
            return `sl_macro_${mName}(${mArgs.join(', ')})`;
          }
          return `(sl_macro_${mName}(${mArgs.join(', ')}), 0)`;
        }
        clcWarnings.push(`MacroCall: unknown macro '${mName}'`);
        return `0`;
      }
      default: {
        const line = expr.line || '?';
        const hint = CLC_EXPR_UNSUPPORTED_HINTS[expr.type] || 'this feature is not yet implemented in the C backend';
        clcWarnings.push(`cExpr: unsupported expression type '${expr.type}' at line ${line}: ${hint}`);
        return '0';
      }
    }
  }

  function translateThisInExpr(expr: any, selfVar: string, className?: string): string {
    if (!expr) return '0';
    if (expr.type === 'Member' && expr.object?.type === 'Identifier' && expr.object.name === 'this') {
      const propName = typeof expr.property === 'string' ? expr.property : (expr.property?.name || '');
      if (className && parentHasProperty(classDefs.get(className)?.superClass, propName)) {
        return `${selfVar}->_super.${propName}`;
      }
      return `${selfVar}->${propName}`;
    }
    if (expr.type === 'BinaryExpr' || expr.type === 'Binary' || expr.type === 'BinaryOp') {
      const left = translateThisInExpr(expr.left, selfVar, className);
      const right = translateThisInExpr(expr.right, selfVar, className);
      const op = expr.operator === '==' ? '==' : expr.operator === '!=' ? '!=' : expr.operator;
      if (op === '+' && isStringyExpr(expr.left)) {
        const rt = exprType(expr.right);
        if (rt === 'char*') return `sl_strcat(${left}, ${right})`;
        if (rt === 'double') return `sl_strcat_fr(${left}, sl_dtoa(${right}))`;
        return `sl_strcat_fr(${left}, sl_itoa(${right}))`;
      }
      return `${left} ${op} ${right}`;
    }
    return cExpr(expr);
  }

  /**
   * 本函数里"**所有权已经转移给顶层变量**"的局部名。
   *
   * 实测：种子 `compileToC` 里
   *     tokens = tokenize(source)
   *     pTokens = tokens          // 全局现在指向**同一个**数组
   * 函数返回清理释放了 `sl_tokens`，`main` 末尾又释放 `sl_pTokens`
   * —— 同一块内存释放两次，**堆损坏 0xC0000374**。
   *
   * 判据：`顶层变量 = 本函数局部标识符` 视为**所有权转移**，该局部不再由本作用域释放。
   */
  const escapedLocalsCache = new Map<string, Set<string>>();
  function escapedLocalsOf(fnName: string | null): Set<string> {
    const key = fnName || '';
    const hit = escapedLocalsCache.get(key);
    if (hit) return hit;
    const out = new Set<string>();
    escapedLocalsCache.set(key, out);
    const node = fnName ? functionDefNodes.get(fnName) : null;
    if (!node) return out;
    const walk = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'FunctionDef' || n.type === 'ClassDef' || n.type === 'Class') return;
      if (n.type === 'Assignment' || n.type === 'Assign') {
        const t = n.target || n.left;
        const v = n.value || n.right;
        if (t?.type === 'Identifier' && topLocals.has(t.name)
            && v?.type === 'Identifier' && !topLocals.has(v.name)) {
          out.add(v.name);
        }
      }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const ch = n[k];
        if (Array.isArray(ch)) ch.forEach(walk);
        else if (ch && typeof ch === 'object') walk(ch);
      }
    };
    for (const s of (node.body || [])) walk(s);
    return out;
  }

  function genCleanup(
    varTypes: Map<string, string>,
    exclude: Set<string> = new Set(),
    /** When true (nested function/method return), do not release names that are program-level globals. */
    fromNestedScope: boolean = false
  ): string {
    const lines: string[] = [];
    for (const [vname, vtype] of varTypes) {
      if (exclude.has(vname)) continue;
      /**
       * **顶层变量绝不由嵌套作用域的清理释放** —— 它们的归属在主程序末尾
       * （见 `genCleanup(topVarTypes)`），**无条件跳过**。
       *
       * 原先这个跳过条件额外要求"局部判定的类型与全局登记的集合一致"
       * （`vtype === 'SlArray*' && arrayVars.has(vname)` 等），一旦类型判错就失效：
       * 种子 `compileToC` 里有 `gFuncReturns = map()`（**全局**被重新赋值），
       * 而它在 `compileToC` 的局部表里被记成 `SlArray*`，于是生成
       *     sl_release_arr(sl_gFuncReturns);      // compileToC 返回前
       * `main` 末尾又有
       *     sl_release_map(sl_gFuncReturns);      // 同一个全局，第二次释放
       * —— **堆损坏 0xC0000374**。
       *
       * 也不要再叠加"本函数是否拥有同名局部"的判断：`funcOwnedLocals` 的判据是
       * "函数体里给它赋过值"，而**给全局赋值**同样满足 —— 实测加了那层判断后
       * 完全没生效（生成的 C 逐字节等价）。SeedLang 里给顶层名字赋值就是改全局，
       * 这里只有"顶层名字"这一个可靠判据。
       *
       * 代价：真同名遮蔽的**局部**不再被释放（只是泄漏），远比堆损坏可接受。
       */
      if (fromNestedScope && topLocals.has(vname)) continue;
      /** 所有权已转移给顶层变量的局部：不能在本作用域释放（见 `escapedLocalsOf`）。 */
      if (fromNestedScope && escapedLocalsOf(currentFuncName).has(vname)) continue;
      if (vtype === 'SlArray*') lines.push(`    sl_release_arr(sl_${vname});`);
      else if (vtype === 'SlMap*') lines.push(`    sl_release_map(sl_${vname});`);
      else if (vtype === 'char*') lines.push(`    sl_release_str(sl_${vname});`);
    }
    return lines.join('\n');
  }

  /**
   * 生成"return 之前必须执行的 finally 链"：由内向外，逐块展开。
   *
   * 生成某一块时要把它自己从栈里摘掉 —— 否则该 finally 体内的 `return`
   * 会再展开一遍自己（自引用递归）；而它的**外层** finally 仍然应该被展开，
   * 所以只摘掉 `slice(0, i)` 之后的部分。
   */
  function emitPendingFinally(indent: number): string {
    const saved = activeFinallys;
    const blocks: string[] = [];
    for (let i = saved.length - 1; i >= 0; i--) {
      const block = saved[i];
      if (!block || block.length === 0) continue;
      activeFinallys = saved.slice(0, i);
      blocks.push(block.map((s: any) => cStmt(s, indent)).join('\n'));
    }
    activeFinallys = saved;
    return blocks.join('\n');
  }

  /**
   * 函数/闭包/方法体在**自己的作用域**里生成：词法上包着它的 try/finally 与它的
   * `return` 无关（`try { fn f() { return 1 } } finally { print("x") }` 里
   * 调用 f 绝不该打印 x）。所有"进入函数体"的生成点都要清空这张栈。
   */
  function withoutPendingFinally<T>(fn: () => T): T {
    const saved = activeFinallys;
    activeFinallys = [];
    try { return fn(); } finally { activeFinallys = saved; }
  }

  function genReleaseBeforeAssign(name: string): string {
    if (
      currentFuncName &&
      topLocals.has(name) &&
      ((arrayVars.has(name) && varType(name) === 'SlArray*') ||
        (objectVars.has(name) && varType(name) === 'SlMap*') ||
        (stringVars.has(name) && varType(name) === 'char*'))
    ) {
      return '';
    }
    const vt = varType(name);
    if (vt === 'SlArray*') return `sl_release_arr(sl_${name}); `;
    if (vt === 'SlMap*') return `sl_release_map(sl_${name}); `;
    if (vt === 'char*') return `sl_release_str(sl_${name}); `;
    return '';
  }

  /** Inner `#pragma omp parallel*` is illegal inside an OpenMP simd loop body; suppress while emitting those bodies. */
  let ompParallelSuppress = 0;
  const allowLoopOmpParallel = () => options.parallel && ompParallelSuppress === 0;

  function cStmt(stmt: any, indent: number = 1): string {
    const pad = '    '.repeat(indent);
    switch (stmt.type) {
      case 'ClassDef': {
        const className = stmt.name;
        const cls = classDefs.get(className);
        if (!cls) return '';
        const structName = `Sl${className}`;
        const superClassName = cls.superClass;
        const parentStructName = superClassName ? `Sl${superClassName}` : null;

        const ownPropEntries = Array.from(cls.properties.entries());
        const allPropEntries: [string, string][] = [];
        if (superClassName && classDefs.has(superClassName)) {
          const visited = new Set<string>();
          let ancestor: string | undefined = superClassName;
          while (ancestor && classDefs.has(ancestor)) {
            const anc: { properties: Map<string, string>; methods: Map<string, { params: string[]; returnType: string }>; superClass?: string } = classDefs.get(ancestor)!;
            for (const [k, v] of anc.properties) {
              if (!visited.has(k)) { visited.add(k); allPropEntries.push([k, v]); }
            }
            ancestor = anc.superClass;
          }
        }
        for (const [k, v] of ownPropEntries) allPropEntries.push([k, v]);
        const stringProps = allPropEntries.filter(([, t]) => t === 'char*').map(([n]) => n);
        let childOnlyProps: [string, string][];
        if (superClassName && classDefs.has(superClassName)) {
          const parentProps = classDefs.get(superClassName)!.properties;
          childOnlyProps = ownPropEntries.filter(([k]) => !parentProps.has(k));
        } else {
          childOnlyProps = ownPropEntries;
        }
        const ownStringProps = childOnlyProps.filter(([, t]) => t === 'char*').map(([n]) => n);
        const inheritedStringProps = stringProps.filter(n => !ownStringProps.includes(n));
        const stringPropInit = [
          ...ownStringProps.map(n => `    self->${n} = "";`),
          ...inheritedStringProps.map(n => `    self->_super.${n} = "";`)
        ].join('\n');
        let structFields: string;
        if (parentStructName && superClassName && classDefs.has(superClassName)) {
          const parentProps = classDefs.get(superClassName)!.properties;
          const childOnlyProps = ownPropEntries.filter(([k]) => !parentProps.has(k));
          structFields = `    ${parentStructName} _super;\n` + childOnlyProps.map(([pname, ptype]) => `    ${ptype} ${pname};`).join('\n');
        } else {
          structFields = ownPropEntries.map(([pname, ptype]) => `    ${ptype} ${pname};`).join('\n');
        }
        classStructDefs.push(`typedef struct {\n${structFields}\n} ${structName};`);

        const initMethod = stmt.methods?.find((m: any) => m.name === 'init' || m.name === '__init__' || m.name === 'constructor');
        if (initMethod) {
          const initParamTypes = funcParamTypes.get(`${className}_init`);
          const initLocalTypes = funcLocalVarTypes.get(`${className}_init`);
          const initParams = (initMethod.params || []).map((p: any, pi: number) => {
            const pname = typeof p === 'string' ? p : p.name;
            let ptype = cls.properties.get(pname) || 'long long';
            if (initParamTypes && pi < initParamTypes.length) {
              ptype = initParamTypes[pi];
            } else if (initLocalTypes && initLocalTypes.has(pname)) {
              ptype = initLocalTypes.get(pname)!;
            }
            return `${ptype} sl_${pname}`;
          });
          const initBody = (initMethod.body || []).map((s: any) => {
            const unwrapped = s.type === 'Action' ? s.target : s;
            if (unwrapped && (unwrapped.type === 'Assignment' || unwrapped.type === 'Assign') && unwrapped.target?.type === 'Member') {
              const t = unwrapped.target;
              if (t.object?.type === 'Identifier' && t.object.name === 'this') {
                const propName = typeof t.property === 'string' ? t.property : (t.property?.name || '');
                const val = cExpr(unwrapped.value || unwrapped.right);
                if (parentStructName && parentHasProperty(superClassName, propName)) {
                  return `    self->_super.${propName} = ${val};`;
                }
                return `    self->${propName} = ${val};`;
              }
            }
            if (unwrapped && unwrapped.type === 'SuperCallExpression') {
              return generateSuperInitCall(unwrapped, className);
            }
            return '';
          }).filter((s: string) => s).join('\n');
          funcDefs.push(`${structName}* sl_${className}_new(${initParams.join(', ')}) {\n    ${structName}* self = (${structName}*)malloc(sizeof(${structName}));\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n${initBody}\n    return self;\n}`);
          const newIntoParams = initParams.length > 0 ? `${structName}* self, ${initParams.join(', ')}` : `${structName}* self`;
          funcDefs.push(`void sl_${className}_new_into(${newIntoParams}) {\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n${initBody}\n}`);
        } else {
          funcDefs.push(`${structName}* sl_${className}_new() {\n    ${structName}* self = (${structName}*)malloc(sizeof(${structName}));\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n    return self;\n}`);
          funcDefs.push(`void sl_${className}_new_into(${structName}* self) {\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n}`);
        }

        if (parentStructName && superClassName && classDefs.has(superClassName)) {
          const parentCls = classDefs.get(superClassName)!;
          const childMethodNames = new Set((stmt.methods || []).map((m: any) => m.name));
          for (const [mName, mInfo] of parentCls.methods) {
            if (mName === 'init' || mName === '__init__' || mName === 'constructor') continue;
            if (childMethodNames.has(mName)) continue;
            const mParams = [`${structName}* self`, ...mInfo.params.map((p: string) => {
              const ptype = parentCls.properties.get(p) || 'long long';
              return `${ptype} sl_${p}`;
            })];
            const parentCallParams = [`&self->_super`, ...mInfo.params.map((p: string) => `sl_${p}`)];
            funcDefs.push(`${mInfo.returnType} sl_${className}_${mName}(${mParams.join(', ')}) {\n    return sl_${superClassName}_${mName}(${parentCallParams.join(', ')});\n}`);
          }
        }

        for (const method of (stmt.methods || [])) {
          if (method.name === 'init' || method.name === '__init__' || method.name === 'constructor') continue;
          const mInfo = cls.methods.get(method.name);
          const methodLocalTypes = funcLocalVarTypes.get(`${className}_${method.name}`);
          const methodParamTypes = funcParamTypes.get(`${className}_${method.name}`);
          const mParams = [`${structName}* self`, ...(method.params || []).map((p: any, pi: number) => {
            const pname = typeof p === 'string' ? p : p.name;
            let ptype = cls.properties.get(pname) || 'long long';
            if (methodParamTypes && pi < methodParamTypes.length) {
              ptype = methodParamTypes[pi];
            } else if (methodLocalTypes && methodLocalTypes.has(pname)) {
              ptype = methodLocalTypes.get(pname)!;
            }
            return `${ptype} sl_${pname}`;
          })];
          const savedInstanceVars = new Map(instanceVars);
          const savedClassName = currentClassName;
          const savedFuncName = currentFuncName;
          const savedFuncParams = currentFuncParams;
          currentClassName = className;
          currentFuncName = `${className}_${method.name}`;
          currentFuncParams = (method.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
          const body = method.body || [];
          const retType = mInfo?.returnType || 'long long';
          const methodBody: string[] = [];
          /**
           * **类方法体自己的局部变量也必须声明。**
           *
           * 与闭包那条路同一个缺陷：这里只把语句拼成 `methodBody`，
           * **从来没有声明过局部变量** —— 只有 `genCleanup` 在出口释放它们。
           * `funcLocalVarTypes` 里明明有这张表（`methodLocalTypes`），但只被用来
           * 推参数类型与做清理，没被用来发声明。
           *
           * 实测（TS CLC 编 `tests/seed/scenarios/scn_bloom_filter.seed`）：
           *   `long long sl_BloomFilter_hash1(SlBloomFilter* self, long long sl_str) {
           *      sl_hash = 0;            // ← 从未声明
           *      sl_chars = sl_str_split(sl_str, "");`
           */
          const methodParamNames = new Set((method.params || []).map((p: any) => (typeof p === 'string' ? p : p.name)));
          const methodVarDecls: string[] = [];
          if (methodLocalTypes) {
            for (const [vname, vtype] of methodLocalTypes) {
              if (methodParamNames.has(vname)) continue;
              if (topLocals.has(vname)) continue;   // 顶层/全局变量由全局声明负责
              if (vtype === 'SlClosure' || vtype === 'SlClosure2') {
                methodVarDecls.push(`    ${vtype} sl_${vname};`);
              } else {
                methodVarDecls.push(`    ${vtype} sl_${vname} = 0;`);
              }
            }
          }
          const methodVarDeclCode = methodVarDecls.length > 0 ? methodVarDecls.join('\n') + '\n' : '';
          for (const s of body) {
            const unwrapped = s.type === 'Action' ? s.target : s;
            if (!unwrapped) continue;
            if ((unwrapped.type === 'Assignment' || unwrapped.type === 'Assign') && unwrapped.target?.type === 'Member') {
              const t = unwrapped.target;
              if (t.object?.type === 'Identifier' && t.object.name === 'this') {
                const propName = typeof t.property === 'string' ? t.property : (t.property?.name || '');
                const val = cExpr(unwrapped.value || unwrapped.right);
                const isParentProp = parentStructName && parentHasProperty(superClassName, propName);
                const access = isParentProp ? `self->_super.${propName}` : `self->${propName}`;
                const propType = cls.properties.get(propName) || 'long long';
                if (propType === 'char*') {
                  methodBody.push(`    { char* _old = ${access}; ${access} = ${val}; sl_release_str(_old); }`);
                } else {
                  methodBody.push(`    ${access} = ${val};`);
                }
                continue;
              }
            }
            if ((unwrapped.type === 'Return' || unwrapped.type === 'ReturnStatement') && unwrapped.value) {
              const val = cExpr(unwrapped.value);
              const methodLocalCleanup = genCleanup(funcLocalVarTypes.get(`${className}_${method.name}`) || new Map(), new Set(currentFuncParams), true);
              let returnExpr: string;
              if (unwrapped.value?.type === 'Member' && unwrapped.value.object?.type === 'Identifier' && unwrapped.value.object.name === 'this') {
                const propName = typeof unwrapped.value.property === 'string' ? unwrapped.value.property : (unwrapped.value.property?.name || '');
                const isParentProp = parentStructName && parentHasProperty(superClassName, propName);
                returnExpr = isParentProp ? `self->_super.${propName}` : `self->${propName}`;
              } else if (unwrapped.value?.type === 'BinaryExpr' || unwrapped.value?.type === 'Binary' || unwrapped.value?.type === 'BinaryOp') {
                returnExpr = translateThisInExpr(unwrapped.value, 'self', className);
              } else {
                returnExpr = val;
              }
              if (methodLocalCleanup) {
                methodBody.push(`    { ${retType} _r = ${returnExpr};\n${methodLocalCleanup}\n    return _r; }`);
              } else {
                methodBody.push(`    return ${returnExpr};`);
              }
              continue;
            }
            methodBody.push(withoutPendingFinally(() => cStmt(s, 1)));
          }
          const hasReturn = body.some((s: any) => s.type === 'Return' || s.type === 'ReturnStatement');
          const methodCleanup = genCleanup(
            funcLocalVarTypes.get(`${className}_${method.name}`) || new Map(),
            new Set((method.params || []).map((p: any) => (typeof p === 'string' ? p : p.name))),
            true
          );
          const footer = hasReturn ? '' : (methodCleanup ? `\n${methodCleanup}\n    return 0;` : '\n    return 0;');
          funcDefs.push(`${retType} sl_${className}_${method.name}(${mParams.join(', ')}) {\n${methodVarDeclCode}${methodBody.join('\n')}${footer}\n}`);
          instanceVars.clear();
          for (const [k, v] of savedInstanceVars) instanceVars.set(k, v);
          currentClassName = savedClassName;
          currentFuncName = savedFuncName;
          currentFuncParams = savedFuncParams;
        }

        return '';
      }
      case 'FunctionDef': {
        const params = (stmt.params || []);
        const isNested = currentFuncName !== null;
        if (isNested) {
          const closureVal = compileClosure(stmt, (stmt.params || []).length >= 2);
          const pc = (stmt.params || []).length;
          const closureType = closureTypeForParams(pc);
          closureTypeVars.add(stmt.name);
          closureParamCounts.set(stmt.name, pc);
          return `${pad}${closureType} sl_${stmt.name} = ${closureVal};`;
        }
        const retType = funcType(stmt.name);
        const paramDecls = params.map((p: any, i: number) => {
          const pname = typeof p === 'string' ? p : p.name;
          const ptypes = funcParamTypes.get(stmt.name);
          const pt = ptypes ? ptypes[i] : 'long long';
          return `${pt} sl_${pname}`;
        });
        const body = (stmt.body || []);
        const localVarTypesMap = funcLocalVarTypes.get(stmt.name);
        const { initExprs: funcInitExprs } = collectLocalVars(body, params.map((p: any) => typeof p === 'string' ? p : p.name), new Set());
        const nestedFuncNames = new Set<string>();
        for (const s of body) {
          if (s.type === 'FunctionDef' && s.name) nestedFuncNames.add(s.name);
        }
        const localVarDecls: string[] = [];
        const funcVarInited = new Set<string>();
        if (localVarTypesMap) {
          for (const [vname, vtype] of localVarTypesMap) {
            if (topLocals.has(vname)) continue;
            if (nestedFuncNames.has(vname)) continue;
            const init = funcInitExprs.get(vname);
            const isSimple = init && (init.type === 'NumberLiteral' || init.type === 'Number' ||
                             init.type === 'BooleanLiteral' || init.type === 'Boolean' ||
                             init.type === 'NullLiteral' || init.type === 'Null' ||
                             init.type === 'StringLiteral' || init.type === 'TextLiteral');
            if (isSimple) {
              if (vtype === 'char*' && (init.type === 'StringLiteral' || init.type === 'TextLiteral')) {
                localVarDecls.push(`    ${vtype} sl_${vname} = strdup(${cExpr(init)});`);
              } else {
                localVarDecls.push(`    ${vtype} sl_${vname} = ${cExpr(init)};`);
              }
              funcVarInited.add(vname);
            } else if (vtype === 'SlClosure' || vtype === 'SlClosure2') {
              localVarDecls.push(`    ${vtype} sl_${vname};`);
            } else {
              localVarDecls.push(`    ${vtype} sl_${vname} = 0;`);
            }
          }
        }
        const varDeclCode = localVarDecls.length > 0 ? localVarDecls.join('\n') + '\n' : '';
        const savedVarInitedInDecl = new Set(varInitedInDecl);
        const savedFuncInitExprs = currentFuncInitExprs;
        const savedFuncName = currentFuncName;
        const savedFuncParams = currentFuncParams;
        currentFuncName = stmt.name;
        currentFuncParams = params.map((p: any) => typeof p === 'string' ? p : p.name);
        for (const v of funcVarInited) varInitedInDecl.add(v);
        currentFuncInitExprs = funcInitExprs;

        if (memoizable.has(stmt.name) && params.length === 1) {
          const pname = typeof params[0] === 'string' ? params[0] : params[0].name;
          const memoRetType = retType;
          /**
           * 记忆化要求**参数是整数**。
           *
           * 生成代码是 `static T _memo[256]; if (p >= 0 && p < 256) _memo[p] = ...`，
           * 这只有在 `p` 是整数时才成立。此前只检查了返回类型，没检查参数类型 ——
           * 一旦参数被推断成 `char*` / `SlMap*` / `SlArray*`（类型推断改进后很常见），
           * 就会生成 `_memo[sl_expr]` 这种"用指针当数组下标"的代码，
           * gcc 报 `array subscript is not an integer`。
           * 这是类型推断之外的**独立缺陷**：默认模式下参数恰好都是 long long，
           * 所以它一直没暴露。
           */
          const memoParamType = (funcParamTypes.get(stmt.name) || [])[0] || 'long long';
          const memoParamIsInt = memoParamType === 'long long';
          const canMemo = (memoRetType === 'long long' || memoRetType === 'double') && memoParamIsInt;
          if (canMemo) {
            const prevMemoFn = currentMemoFn;
            const prevMemoParam = currentMemoParam;
            currentMemoFn = stmt.name;
            currentMemoParam = pname;
            const bodyCode = withoutPendingFinally(() => body.map((s: any) => cStmt(s, 1)).join('\n'));
            currentMemoFn = prevMemoFn;
            currentMemoParam = prevMemoParam;
            const hasReturn = body.some((s: any) => s.type === 'Return' || s.type === 'ReturnStatement');
            const footer = hasReturn ? '' : '\n    return 0;';
            varInitedInDecl.clear();
            for (const v of savedVarInitedInDecl) varInitedInDecl.add(v);
            currentFuncInitExprs = savedFuncInitExprs;
            currentFuncName = savedFuncName;
            currentFuncParams = savedFuncParams;
            const memoArrType = memoRetType === 'double' ? 'double' : 'long long';
            funcDefs.push(`${retType} sl_${cFuncName(stmt.name)}(${paramDecls.join(', ')}) {\n    static ${memoArrType} _memo[256] = {0};\n    static char _memo_set[256] = {0};\n    if (sl_${pname} >= 0 && sl_${pname} < 256) {\n        if (_memo_set[sl_${pname}]) return _memo[sl_${pname}];\n    }\n${varDeclCode}${bodyCode}${footer}\n}`);
            return '';
          }
        }

        const bodyCode = withoutPendingFinally(() => body.map((s: any) => cStmt(s, 1)).join('\n'));
        const hasReturn = body.some((s: any) => s.type === 'Return' || s.type === 'ReturnStatement');
        const funcCleanup = genCleanup(
          funcLocalVarTypes.get(stmt.name) || new Map(),
          new Set(params.map((p: any) => (typeof p === 'string' ? p : p.name))),
          true
        );
        const footer = hasReturn ? '' : (funcCleanup ? `\n${funcCleanup}\n    return 0;` : '\n    return 0;');
        const isSimple = body.length === 1 && (body[0].type === 'Return' || body[0].type === 'ReturnStatement');
        const isSmallPure = body.length <= 10 && body.every((s: any) => s.type === 'Assignment' || s.type === 'Assign' || s.type === 'Return' || s.type === 'ReturnStatement' || s.type === 'VarDecl' || s.type === 'LetDecl' || s.type === 'ExpressionStatement' || s.type === 'ExprStatement' || s.type === 'Action');
        const inlineAttr = (isSimple || isSmallPure) ? 'static inline ' : '';
        const useIntParams = false;
        varInitedInDecl.clear();
        for (const v of savedVarInitedInDecl) varInitedInDecl.add(v);
        currentFuncInitExprs = savedFuncInitExprs;
        currentFuncName = savedFuncName;
        currentFuncParams = savedFuncParams;
        const finalRetType = retType;
        const finalParamDecls = useIntParams ? paramDecls.map((p: string) => p.replace(/long long/g, 'int')) : paramDecls;
        const finalVarDeclCode = useIntParams ? varDeclCode.replace(/long long/g, 'int') : varDeclCode;
        funcDefs.push(`${inlineAttr}${finalRetType} sl_${cFuncName(stmt.name)}(${finalParamDecls.join(', ')}) {\n${finalVarDeclCode}${bodyCode}${footer}\n}`);
        return '';
      }
      case 'Return':
      case 'ReturnStatement': {
        const val = stmt.value || stmt.argument;
        let expr = cExpr(val);
        /**
         * **`char*` 返回值必须是"自有"内存 —— 借用来的字符串要在返回处复制一份。**
         *
         * 调用方把被调函数的返回值当**自有**资源：`{ char* _old = sl_x; sl_x = sl_f(…); sl_release_str(_old); }`
         * 加上函数出口的 `genCleanup` 会 `sl_release_str(sl_x)`。
         * 但 `return expr.name` / `return expr.value` 这类**成员读取**在 C 里是
         * `sl_map_get(…, "name", sl_str("")).sval` —— 指向**映射自己拥有的内存**。
         * 调用方一释放，映射随后再释放同一块 → **双重释放**。
         *
         * 实测（TS 产物编 `fn f(n) { return n + 1 }`，跟踪版分配器 + addr2line）：
         *   `[DOUBLE-FREE] ptr=… size=2 tag=strdup freecaller=sl_gCExpr @ C.c:5701`
         *   `size=2` 正是 `gCIntExpr` 里 `return expr.name` 借出去的 `"n"`。
         * 堆损坏（0xC0000374）就是这样来的；把这次重复释放忽略掉，编译器立刻恢复正常
         * （递归 `fib` 也能编出正确的 C）。
         *
         * 语义上这条是**补齐契约**：既然调用方按"自有"处理返回值，
         * 被调函数就必须交出自有内存。借用 → 复制，代价是一次 `strdup`。
         */
        const fnRetT = currentFuncName ? funcReturnTypes.get(currentFuncName) : undefined;
        /**
         * **字符串字面量同样必须 strdup**（同一条"返回值是自有内存"契约）。
         *
         * 赋值那边一直是对的（`r = "R"` 生成 `sl_r = strdup("R")`），只有 return 漏了。
         * 后果是调用方按自有指针保存、程序结束时 `sl_release_str` 去 `free` 一个
         * **只读段里的字面量** —— 实测崩溃：
         *   fn f() { return "R" }   v = f()   print(v)
         *   → exit 3221226356 (0xC0000374, 堆损坏)，stdout 全空
         * 与 try/finally 无关，是独立缺陷（t1 与 t2 的对照实验暴露出来）。
         */
        const isStringLiteralVal = !!val && (val.type === 'TextLiteral' || val.type === 'StringLiteral');
        if (fnRetT === 'char*' && val
            && (isStringLiteralVal
                || ((val.type === 'Member' || val.type === 'MemberExpression') && exprType(val) === 'char*'))) {
          expr = `strdup(${expr})`;
        }
        /**
         * **容器返回值的所有权契约**：函数出口会 `genCleanup` 释放自己的局部容器，
         * 调用方也会 `release` 返回值。若返回的是**借来的标识符**（形参 / 外层局部），
         * 两边会释放同一个对象 → 双重释放（实测 `fn identity(x) { return x }` 退出 0xC0000374）。
         * 返回前 retain 一次，让引用计数配平；Member 读取在 cExpr 里已 retain，不重复。
         */
        if (val && val.type === 'Identifier'
            && (fnRetT === 'SlMap*' || fnRetT === 'SlArray*' || fnRetT === 'SlSet*')) {
          const retainFn = fnRetT === 'SlMap*' ? 'sl_map_retain'
            : fnRetT === 'SlArray*' ? 'sl_arr_retain' : 'sl_set_retain';
          expr = `${retainFn}(${expr})`;
        }
        /**
         * **`return` 必须先跑完挂起的 finally**（JS 语义）。
         * 求值顺序：先把返回值算进 `_ret_N`，再跑 finally（由内向外），最后 return ——
         * 这样 finally 里对变量的修改不会污染已算出的返回值。
         */
        const finallyChain = activeFinallys.length > 0 ? emitPendingFinally(indent + 1) : '';
        if (finallyChain) {
          const retVar = `_ret_${++_tempIdCounter}`;
          /**
           * 'bool' 落地为 long long（与 funcType 5716 行同一口径）：生成 C 的
           * 前导没有 stdbool，`bool` 只在 gcc 的 C23 默认下碰巧可用，tcc 报
           * `'bool' undeclared`（实测 tmp 产物 6415 行）。
           */
          const valT0raw = exprType(val);
          const valT0 = valT0raw === 'bool' ? 'long long' : valT0raw;
          // 函数声明返回 char* 但该分支返回的是数字（常见 `return 0` 表示假）：
          // 统一按 char* 声明临时量并转型，否则生成 `long long _r = 0; return _r;`
          // 在 char* 函数里 gcc 报 makes pointer from integer。
          const retType = fnRetT === 'char*' && valT0 !== 'char*' ? 'char*' : valT0;
          const retExpr0 = fnRetT === 'char*' && valT0 !== 'char*' ? `(char*)(${expr})` : expr;
          const retExclude = new Set<string>(currentFuncParams || []);
          if (val?.type === 'Identifier' && val.name) retExclude.add(val.name);
          const cleanup = currentFuncName
            ? genCleanup(funcLocalVarTypes.get(currentFuncName) || new Map(), retExclude, true)
            : '';
          return `${pad}{ ${retType} ${retVar} = ${retExpr0};\n${finallyChain}\n${cleanup ? cleanup + '\n' : ''}${pad}  return ${retVar}; }`;
        }
        if (currentMemoFn && currentMemoParam) {
          const rtype = funcType(currentMemoFn);
          return `${pad}${rtype} _r = ${expr};\n${pad}if (sl_${currentMemoParam} >= 0 && sl_${currentMemoParam} < 256) { _memo_set[sl_${currentMemoParam}] = 1; _memo[sl_${currentMemoParam}] = _r; }\n${pad}return _r;`;
        }
        const retExclude = new Set<string>(currentFuncParams || []);
        if (val?.type === 'Identifier' && val.name) retExclude.add(val.name);
        const cleanup = currentFuncName
          ? genCleanup(funcLocalVarTypes.get(currentFuncName) || new Map(), retExclude, true)
          : '';
        if (cleanup) {
          const valT1raw = exprType(val);
          const valT1 = valT1raw === 'bool' ? 'long long' : valT1raw;
          const retType = fnRetT === 'char*' && valT1 !== 'char*' ? 'char*' : valT1;
          const retExpr1 = fnRetT === 'char*' && valT1 !== 'char*' ? `(char*)(${expr})` : expr;
          return `${pad}${retType} _r = ${retExpr1};\n${cleanup}\n${pad}return _r;`;
        }
        return `${pad}return ${expr};`;
      }
      case 'Assignment': {
        const t = stmt.target || stmt.left;
        const v = stmt.value || stmt.right;
        if (t?.type === 'ArrayLiteral') {
          const elements = t.elements || [];
          const tmpVar = `_destr_${destrCounter++}`;
          const lines: string[] = [];
          const valExpr = cExpr(v);
          const valType = exprType(v);
          if (valType === 'SlArray*') {
            lines.push(`${pad}SlArray* ${tmpVar} = ${valExpr};`);
          } else {
            lines.push(`${pad}SlArray* ${tmpVar} = (SlArray*)(${valExpr});`);
          }
          for (let i = 0; i < elements.length; i++) {
            const el = elements[i];
            if (el.type === 'Identifier') {
              const elName = el.name;
              const elType = varType(elName);
              if (elType === 'double') {
                lines.push(`${pad}sl_${elName} = sl_arr_getval(${tmpVar}, ${i}).dval;`);
              } else if (elType === 'char*') {
                lines.push(`${pad}sl_${elName} = sl_arr_getval(${tmpVar}, ${i}).sval;`);
              } else if (elType === 'SlArray*') {
                lines.push(`${pad}sl_${elName} = sl_arr_getval(${tmpVar}, ${i}).aval;`);
              } else if (elType === 'SlMap*') {
                lines.push(`${pad}sl_${elName} = sl_arr_getval(${tmpVar}, ${i}).mval;`);
              } else {
                lines.push(`${pad}sl_${elName} = sl_arr_get(${tmpVar}, ${i});`);
              }
            } else if (el.type === 'SpreadElement' || el.operator === '...') {
              const restName = el.argument?.name || el.name || '';
              if (restName) {
                lines.push(`${pad}sl_${restName} = sl_arr_slice(${tmpVar}, ${i}, ${tmpVar}->len);`);
              }
            }
          }
          return lines.join('\n');
        }
        if (t?.type === 'Member') {
          const obj = cExpr(t.object);
          const propName = typeof t.property === 'string' ? t.property : (t.property?.name || '');
          const prop = t.computed ? cExpr(t.property) : propName;
          const val = cExpr(v);
          if (!t.computed) {
            const objName = t.object?.name || '';
            if (t.object?.type === 'Identifier' && t.object.name === 'this') {
              /**
               * 对象字面量方法闭包（第三十二轮）：`this.X = v` 是**map 字段写**
               * （_ctx.self 指向字面量自身）——值按自身类型装箱。
               */
              if (currentClosureSelfMap) {
                const valType2 = v ? exprType(v) : 'long long';
                return `${pad}sl_map_set(_c->self, "${propName}", ${boxFnForType(valType2)}(${valType2 === 'long long' ? '(long long)' : ''}${val}));`;
              }
              if (currentClassName && parentHasProperty(classDefs.get(currentClassName)?.superClass, propName)) {
                return `${pad}self->_super.${propName} = ${val};`;
              }
              return `${pad}self->${propName} = ${val};`;
            }
            const fields = objectFields.get(objName);
            if (fields && fields.has(propName) && !objectVars.has(objName)) return `${pad}sl_${objName}_${propName} = ${val};`;
            if (instanceVars.has(objName)) {
              const cls = classDefs.get(instanceVars.get(objName)!);
              if (cls && cls.properties.has(propName)) {
                if (parentHasProperty(cls.superClass, propName)) return `${pad}${obj}->_super.${propName} = ${val};`;
                return `${pad}${obj}->${propName} = ${val};`;
              }
            }
            {
              const otn = exprType(t.object);
              if (otn.startsWith('Sl') && otn.endsWith('*') && otn !== 'SlArray*' && otn !== 'SlMap*') {
                const clsNameAs = otn.substring(2, otn.length - 1);
                const clsAs = classDefs.get(clsNameAs);
                if (clsAs && clsAs.properties.has(propName)) {
                  if (parentHasProperty(clsAs.superClass, propName)) return `${pad}${obj}->_super.${propName} = ${val};`;
                  return `${pad}${obj}->${propName} = ${val};`;
                }
              }
            }
            if (t.object?.type === 'Identifier' && objectVars.has(objName)) {
              const valType = v ? exprType(v) : 'long long';
              return `${pad}sl_map_set(${obj}, "${propName}", ${boxFnForType(valType)}(${valType === 'long long' ? '(long long)' : ''}${val}));`;
            }
            const objType = exprType(t.object);
            if (objType === 'SlMap*') {
              const valType = v ? exprType(v) : 'long long';
              return `${pad}sl_map_set(${obj}, "${propName}", ${boxFnForType(valType)}(${valType === 'long long' ? '(long long)' : ''}${val}));`;
            }
          }
          /**
           * 计算属性（`cache["k"] = v`）的 map 分支。
           *
           * ⚠️ 上面那两个 map 判断都在 `if (!t.computed)` **里面** —— 于是
           * **方括号写法永远落到下面的数组路径**，对 `SlMap*` 变量生成
           * `sl_arr_ensure(<SlMap*>, ...)`，gcc 报
           * `passing argument 1 of 'sl_arr_ensure' from incompatible pointer type`。
           * 实测：`cache = {}` 之后 `cache["k"] = 1`
           * （`tests/seed/scenarios/scn_advanced_memoization.seed`）。
           * 点号写法 `cache.k = 1` 本来就是对的，所以这个 bug 只在方括号下暴露。
           */
          {
            const cObjName = t.object?.type === 'Identifier' ? t.object.name : '';
            const cIsMap = exprType(t.object) === 'SlMap*' || (!!cObjName && objectVars.has(cObjName));
            if (cIsMap) {
              const valType = v ? exprType(v) : 'long long';
              /** `sl_map_set` 的 key 是 `const char*`，非字符串 key 要先装箱再转字符串。 */
              const keyType = exprType(t.property);
              const keyExpr = keyType === 'char*'
                ? prop
                : `sl_to_str(${boxFnForType(keyType)}(${keyType === 'long long' ? '(long long)' : ''}${prop}))`;
              return `${pad}sl_map_set(${obj}, ${keyExpr}, ${boxFnForType(valType)}(${valType === 'long long' ? '(long long)' : ''}${val}));`;
            }
          }
          {
            const arrValType = v ? exprType(v) : 'long long';
            const arrId = t.object?.type === 'Identifier' ? t.object.name : '';
            const arrElemT = arrId && arrayElementTypes.has(arrId) ? arrayElementTypes.get(arrId)! : '';
            /**
             * **写路径与读路径同权补位级强转**：对象静态类型停在 long long
             * （"没推出来"默认）时，读路径（5864 行一带）生成
             * `sl_arr_get((SlArray*)sl_bi, 1)` 位往返，写路径却裸传 `sl_bi`
             * → ptr-from-int（实测 bench_industry 的 `bi[4] = bi[4] - ...`，
             * bodies 元素类型未知 → bi long long，200 条）。
             * 只对 long long 默认补转；char*（字符串下标写）与已知容器保持原样。
             */
            const objT2 = t.object ? exprType(t.object) : 'long long';
            const objSafe = objT2 === 'long long' ? `(SlArray*)${obj}` : obj;
            if (arrElemT === 'double' || arrValType === 'double') return `${pad}{ sl_arr_ensure(${objSafe}, (${prop})+1); sl_arr_set_dbl(${objSafe}, ${prop}, (double)(${val})); }`;
            if (arrValType === 'long long') return `${pad}{ sl_arr_ensure(${objSafe}, (${prop})+1); sl_arr_set_int(${objSafe}, ${prop}, ${val}); }`;
            return `${pad}{ sl_arr_ensure(${objSafe}, (${prop})+1); sl_arr_set(${objSafe}, ${prop}, ${boxFnForType(arrValType)}(${val})); }`;
          }
        }
        const name = t?.name || (typeof t === 'string' ? t : 'v');
        if (v && (v.type === 'ObjectLiteral' || v.type === 'Object') && objectFields.has(name)) {
          return `${pad}sl_${name} = ${cExpr(v)};`;
        }
        if (varInitedInDecl.has(name)) {
          varInitedInDecl.delete(name);
          const initExpr = currentFuncInitExprs?.get(name) || topInitExprs.get(name);
          if (initExpr) {
            const initCode = cExpr(initExpr);
            const assignCode = cExpr(v);
            if (initCode === assignCode) {
              return '';
            }
          }
        }
        if (v && (v.type === 'BinaryExpr' || v.type === 'Binary' || v.type === 'BinaryOp')) {
          const op = v.operator;
          const vLeft = v.left;
          const vRight = v.right;
          if (vLeft?.type === 'Identifier' && vLeft.name === name) {
            if (op === '+' && vRight?.type === 'NumberLiteral' && vRight.value === 1) {
              return `${pad}sl_${name}++;`;
            }
            if (op === '-' && vRight?.type === 'NumberLiteral' && vRight.value === 1) {
              return `${pad}sl_${name}--;`;
            }
            if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
              let nameType = varType(name);
              const localVarTypesMap = currentFuncName ? funcLocalVarTypes.get(currentFuncName) : null;
              if (nameType === 'long long' && localVarTypesMap && localVarTypesMap.has(name)) {
                nameType = localVarTypesMap.get(name)!;
              }
              if (op === '+' && nameType === 'char*') {
                const rightType = exprType(vRight);
                if (rightType === 'char*') return `${pad}sl_${name} = sl_strcat_inplace(sl_${name}, ${cExpr(vRight)});`;
                if (rightType === 'double') return `${pad}sl_${name} = sl_strcat_inplace_fr(sl_${name}, sl_dtoa(${cExpr(vRight)}));`;
                return `${pad}sl_${name} = sl_strcat_inplace_fr(sl_${name}, sl_itoa(${cExpr(vRight)}));`;
              }
              if ((op === '%' || op === '&' || op === '|' || op === '^' || op === '<<' || op === '>>') && nameType === 'double') {
                return `${pad}sl_${name} = (double)((long long)sl_${name} ${op} (long long)${cExpr(vRight)});`;
              }
              return `${pad}sl_${name} ${op}= ${cExpr(vRight)};`;
            }
          }
        }
        const release = genReleaseBeforeAssign(name);
        /**
         * 空数组字面量 `x = []` 的**表示**必须与元素的读写方式一致。
         *
         * `cExpr` 对空字面量一律生成 `sl_arr_new_i32(64)`（i32 快路径）。
         * 但如果这个数组之后 `push` 的是**非数值**，就会"建 i32、写装箱
         * `sl_arr_push`、读 `sl_arr_getval(...).sval`"三者不一致 ——
         * 实测 `filteredArgs` 正是如此，TS 产物直接 0xC0000005。
         *
         * 判据：该变量已登记的元素类型**非数值**时，改用装箱空数组 `sl_arr_new(64)`。
         */
        let rhs = cExpr(v);
        if (v && v.type === 'ArrayLiteral' && (v.elements || []).length === 0) {
          const ee = arrayElementTypes.get(name)
            || (currentFuncName ? funcLocalVarTypes.get(currentFuncName)?.get(name) : undefined);
          if (ee && ee !== 'long long' && ee !== 'int' && ee !== 'double') {
            rhs = 'sl_arr_new(64)';
          }
        }
        /**
         * 包装类型必须跟**被赋值变量的实际声明**一致。varType 会先查
         * `funcLocalVarTypes`（本函数局部分析），而走到保存/恢复包装的赋值
         * 写的是**文件作用域的全局**（topLocals）——同名跨作用域时两者会错位：
         * 顶层 `reversed = reverseWords(...)` 是 char*、reverseWords 函数内的
         * 局部 `reversed = reverse(chars)` 推成 SlArray*，包装若按局部类型生成
         * 就是 `{ SlArray* _old = sl_reversed; ... }` 对 char* 全局（实测
         * scn_cipher_algorithms 两条 incompatible pointer）。
         * topLocals 命中时用"屏蔽 currentFuncName 的 varType"拿全局类型。
         */
        let vt = varType(name);
        if (topLocals.has(name) && currentFuncName) {
          const savedCfnVt = currentFuncName;
          currentFuncName = null;
          vt = varType(name);
          currentFuncName = savedCfnVt;
        }
        if (vt === 'char*') {
          if (v && (v.type === 'StringLiteral' || v.type === 'TextLiteral')) {
            return `${pad}{ char* _old = sl_${name}; sl_${name} = strdup(${rhs}); sl_release_str(_old); }`;
          }
          /**
           * **`char*` 目标 + 成员访问右值**（`name = expr.callee.name`）：按**目标类型**取字符串成员。
           *
           * 不这样做的话成员访问会落成整数读取 `sl_to_int(sl_map_get(...))`，
           * 随后 `strdup(<整数>)` 直接把整数值当地址解引用 —— 实测 `gCCall` 因此 0xC0000005。
           */
          /**
           * `char*` 目标 + **`mapGet(...)` 调用**右值：按字符串取。
           *
           * `mapGet` 的返回类型推不出来（默认整数），于是生成
           *   `sl_t = sl_to_int(sl_map_get(sl_gKeywordsMap, sl_word, sl_int(0)))`
           * —— **关键字表的字符串值被按整数读**，任何关键字都匹配不上，
           * `if`/`while`/`fn` 全退化成 IDENT（实测 `PEEK pos=3 type=[IDENT]`，本该是 IF）。
           */
          if (v && (v.type === 'Call' || v.type === 'FunctionCall')) {
            const __cn = v.callee?.name || (typeof v.callee === 'string' ? v.callee : '');
            if (__cn === 'mapGet') {
              const __a = v.arguments || v.args || [];
              if (__a.length >= 2) {
                const __key = __a[1]?.type === 'StringLiteral' || __a[1]?.type === 'TextLiteral'
                ? String(__a[1].value ?? '') : '';
              const __src = `sl_map_get(${mapObjectForField(__a[0], __key)}, ${cExpr(__a[1])}, sl_null()).sval`;
                return `${pad}{ char* _old = sl_${name}; char* _src = ${__src}; sl_${name} = _src ? strdup(_src) : NULL; sl_release_str(_old); }`;
              }
            }
          }
          if (v && v.type === 'Member' && !v.computed) {
            const __pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
            if (__pn) {
              const __src = `sl_map_get(${mapObjectForField(v.object, __pn)}, "${__pn}", sl_str("")).sval`;
              return `${pad}{ char* _old = sl_${name}; char* _src = ${__src}; sl_${name} = _src ? strdup(_src) : NULL; sl_release_str(_old); }`;
            }
          }
          /**
           * `char*` 变量持有**自有**字符串（末尾统一 sl_release_str 释放），但 rhs 未必是自有所有权：
           *   - 字面量        -> 上面分支已 strdup，自有 ✅
           *   - 函数调用返回   -> 多数情况返回新分配串，自有 ✅
           *   - 字符串拼接     -> 同上，自有 ✅
           *   - 标识符 / 成员访问 -> **借用**别的变量或对象字段里的指针 ❌
           *   - 容器取值（getStr / arr[i]）-> **借用**容器内部指针 ❌
           * 对借用的 rhs 直接赋值会造成别名：随后释放旧值、或宿主对象被释放，都会提前释放
           * 仍在使用的内存。实测 `s = p.name` 触发 STATUS_HEAP_CORRUPTION (0xC0000374)，
           * `b = a` 则是双重释放，`t = m.getStr("n")` 同样是堆损坏。
           * 因此对借用来源补一次 strdup，得到真正自有的副本。
           *
           * 注意：**索引访问（arr[i] / m[k]）在此按具体元素类型生成**。字符串数组元素读作
           * `sl_arr_getval(arr, i).sval`，而 `sl_arr_get()` 返回的是整数 —— 对索引表达式
           * 统一套 `char*` 会直接产生编译错误。所以能不能走 strdup 分支由
           * callReturnsBorrowedString 看实际生成的 C 里有没有 `.sval` 来决定。
           */
          const borrowedRhs = v && (v.type === 'Identifier' || v.type === 'Member' || callReturnsBorrowedString(v));
          if (borrowedRhs) {
            return `${pad}{ char* _old = sl_${name}; char* _src = (${rhs}); sl_${name} = _src ? strdup(_src) : NULL; sl_release_str(_old); }`;
          }
          return `${pad}{ char* _old = sl_${name}; sl_${name} = ${rhs}; sl_release_str(_old); }`;
        }
        if (vt === 'SlArray*') {
          return `${pad}{ SlArray* _old = sl_${name}; sl_${name} = ${rhs}; sl_release_arr(_old); }`;
        }
        if (vt === 'SlMap*') {
          return `${pad}{ SlMap* _old = sl_${name}; sl_${name} = ${rhs}; sl_release_map(_old); }`;
        }
        return `${pad}${release}sl_${name} = ${rhs};`;
      }
      case 'VarDecl':
      case 'LetDecl': {
        const name = stmt.name || (stmt.target?.name) || 'v';
        const initVal = stmt.value || stmt.init;
        if (initVal && topInitExprs.has(name) && topInitExprs.get(name) === initVal && varInitedInDecl.has(name)) {
          return '';
        }
        const value = cExpr(initVal);
        const vt = varType(name);
        if (vt === 'char*' && initVal && (initVal.type === 'StringLiteral' || initVal.type === 'TextLiteral')) {
          return `${pad}sl_${name} = strdup(${value});`;
        }
        return `${pad}sl_${name} = ${value};`;
      }
      case 'If':
      case 'IfStatement': {
        const cond = cExpr(stmt.condition || stmt.test);
        const thenBody = stmt.thenBranch || stmt.then || stmt.consequent || [];
        const thenCode = thenBody.map((s: any) => cStmt(s, indent + 1)).join('\n');
        let code = `${pad}if (${cond}) {\n${thenCode}\n${pad}}`;
        const elseBody = stmt.elseBranch || stmt.else || stmt.alternate;
        if (elseBody) {
          if (Array.isArray(elseBody)) {
            const elseCode = elseBody.map((s: any) => cStmt(s, indent + 1)).join('\n');
            code += ` else {\n${elseCode}\n${pad}}`;
          } else if (elseBody.type === 'If' || elseBody.type === 'IfStatement') {
            code += ` else ${cStmt(elseBody, indent)}`;
          } else {
            const elseCode = cStmt(elseBody, indent + 1);
            code += ` else {\n${elseCode}\n${pad}}`;
          }
        }
        return code;
      }
      case 'While':
      case 'WhileStatement': {
        const cond = cExpr(stmt.condition || stmt.test);
        const body = (stmt.body || []);
        if (currentForcedEnc) {
          const bodyCode = body.map((s: any) => cStmt(s, indent + 1)).join('\n');
          const whileGetMatches = bodyCode.match(/sl_arr_get\(sl_(\w+),/g);
          const whileHasPush = /sl_arr_push/.test(bodyCode);
          const whileUnsafeArrSet = /sl_arr_set\(/.test(bodyCode) || /sl_arr_set_dbl\(/.test(bodyCode) || /sl_arr_set_int\(/.test(bodyCode);
          if (whileGetMatches && !whileHasPush && !whileUnsafeArrSet && whileGetMatches.length > 0) {
            const uniqueArrs = [...new Set(whileGetMatches.map((m: string) => m.match(/sl_arr_get\(sl_(\w+),/)![1]))] as string[];
            if (uniqueArrs.length >= 1 && uniqueArrs.length <= 8) {
              const directBody = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, currentForcedEnc);
              if (currentForcedEnc === 'i32') {
                const condHasPC = /\bsl_particleCount\b/.test(cond);
                const i32Cond = condHasPC ? cond.replace(/\bsl_particleCount\b/g, '_n') : cond;
                return `${pad}while (${i32Cond}) {\n${pad}  ${directBody}\n${pad}}`;
              } else {
                return `${pad}while (${cond}) {\n${pad}  ${directBody}\n${pad}}`;
              }
            }
          }
          return `${pad}while (${cond}) {\n${bodyCode}\n${pad}}`;
        }
        const bodyCode = body.map((s: any) => cStmt(s, indent + 1)).join('\n');
        const whileGetMatches = bodyCode.match(/sl_arr_get\(sl_(\w+),/g);
        const whileHasPush = /sl_arr_push/.test(bodyCode);
        const whileUnsafeArrSet = /sl_arr_set\(/.test(bodyCode) || /sl_arr_set_dbl\(/.test(bodyCode) || /sl_arr_set_int\(/.test(bodyCode);
        const whileHasNestedEncDispatch = /SL_ENC_I32|SL_ENC_I64/.test(bodyCode);
        if (whileGetMatches && !whileHasPush && !whileUnsafeArrSet && whileGetMatches.length > 0) {
          const uniqueArrs = [...new Set(whileGetMatches.map((m: string) => m.match(/sl_arr_get\(sl_(\w+),/)![1]))] as string[];
          if (uniqueArrs.length >= 1 && uniqueArrs.length <= 8) {
            const shareEnc = acaeArraysShareEncodingExpr(uniqueArrs);
            let i32Body: string, i64Body: string, fallbackBody: string;
            if (whileHasNestedEncDispatch) {
              const savedEnc = currentForcedEnc;
              currentForcedEnc = 'i32';
              i32Body = acaeBodyWithDirectGetsSets(body.map((s: any) => cStmt(s, indent + 2)).join('\n'), uniqueArrs, 'i32');
              currentForcedEnc = 'i64';
              i64Body = acaeBodyWithDirectGetsSets(body.map((s: any) => cStmt(s, indent + 2)).join('\n'), uniqueArrs, 'i64');
              currentForcedEnc = null;
              fallbackBody = bodyCode;
              currentForcedEnc = savedEnc;
            } else {
              i32Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i32');
              i64Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i64');
              fallbackBody = bodyCode;
            }
            const i32Decls = acaeI32RestrictDecls(uniqueArrs);
            const i32Shadow = acaeI32ShadowVars(i32Body, arrayVars);
            const condHasParticleCount = /\bsl_particleCount\b/.test(cond);
            let i32Cond = condHasParticleCount ? cond.replace(/\bsl_particleCount\b/g, '_n') : cond;
            const i32Prefix = condHasParticleCount ? `const int _n = (int)sl_particleCount; ` : '';
            const i32GlobalScalars = new Set<string>();
            const i32GlobalRe = /\bsl_(W|H|BGSTEP|MAXF|FIXED_PARTICLE_N|STOP_AT_FRAMES|PIXEL_HUD)\b/g;
            let i32gm: RegExpExecArray | null;
            while ((i32gm = i32GlobalRe.exec(i32Body + ' ' + i32Cond)) !== null) {
              i32GlobalScalars.add(i32gm[1]);
            }
            let i32GlobalDecls = '';
            let i32BodyFinal = i32Body;
            for (const v of i32GlobalScalars) {
              i32GlobalDecls += `const int _i_${v} = (int)sl_${v}; `;
              const declRe = new RegExp(`(_i_${v}\\s*=\\s*\\(int\\))sl_${v}`, 'g');
              i32BodyFinal = i32BodyFinal.replace(declRe, `$1__SENT_${v}__`);
              i32BodyFinal = i32BodyFinal.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_i_${v}`);
              i32BodyFinal = i32BodyFinal.replace(new RegExp(`__SENT_${v}__`, 'g'), `sl_${v}`);
              i32Cond = i32Cond.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_i_${v}`);
            }
            const shadowVars = i32Shadow.trim();
            const shadowWritebacks: string[] = [];
            if (shadowVars) {
              const shadowDecls = shadowVars.split(';').map((s: string) => s.trim()).filter((s: string) => s.length > 0);
              for (const sd of shadowDecls) {
                const nm = sd.match(/int\s+(_si_\w+)/);
                if (nm) {
                  const vn = nm[1];
                  const origName = vn.replace(/^_si_/, 'sl_');
                  shadowWritebacks.push(`${origName} = (long long)${vn};`);
                  const bareName = origName.replace(/^sl_/, '');
                  if (!i32GlobalScalars.has(bareName)) {
                    i32BodyFinal = i32BodyFinal.replace(new RegExp(`\\b${origName}\\b`, 'g'), vn);
                    i32Cond = i32Cond.replace(new RegExp(`\\b${origName}\\b`, 'g'), vn);
                  }
                }
              }
            }
            const i32Writeback = shadowWritebacks.length > 0 ? `\n${pad}    ${shadowWritebacks.join(' ')}` : '';
            acaeNote(`while loop line ${stmt.line ?? '?'}: multi-array encoding-dispatch on [${uniqueArrs.map((a: string) => 'sl_' + a).join(', ')}] (+ sl_arr_set_int peel)${whileHasNestedEncDispatch ? ' [HOISTED]' : ''}`);
            return `${pad}{ int _enc = sl_${uniqueArrs[0]}->encoding;\n${pad}  if (${shareEnc}) {\n${pad}  if (SL_LIKELY(_enc == SL_ENC_I32)) {\n${pad}    ${i32Decls}${i32Shadow} ${i32GlobalDecls}\n${pad}    ${i32Prefix}while (${i32Cond}) {\n${pad}      ${i32BodyFinal}\n${pad}    }${i32Writeback}\n${pad}  }\n${pad}  else if (_enc == SL_ENC_I64) {\n${pad}    while (${cond}) {\n${pad}      ${i64Body}\n${pad}    }\n${pad}  }\n${pad}  else {\n${pad}    while (${cond}) {\n${fallbackBody}\n${pad}    }\n${pad}  }\n${pad}} else {\n${pad}    while (${cond}) {\n${fallbackBody}\n${pad}    }\n${pad}}\n${pad}}`;
          }
        }
        const scalarIntVars = new Set<string>();
        const scalarRe = /\bsl_(W|H|BGSTEP|MAXF|FIXED_PARTICLE_N|STOP_AT_FRAMES|PIXEL_HUD)\b/g;
        let svMatch: RegExpExecArray | null;
        while ((svMatch = scalarRe.exec(cond + ' ' + bodyCode)) !== null) {
          scalarIntVars.add(svMatch[1]);
        }
        const strBufVars = new Set<string>();
        const strBufRe = /\bsl_(\w+)\s*=\s*sl_strcat_inplace\b/g;
        let sbMatch: RegExpExecArray | null;
        while ((sbMatch = strBufRe.exec(bodyCode)) !== null) {
          const name = sbMatch[1];
          if (varType(name) === 'char*') strBufVars.add(name);
        }
        const loopVarShadow = new Set<string>();
        const loopAssignRe = /\bsl_(\w+)\s*(\+\+|--|\+=|-=)\s*(\d+)?/g;
        let lvMatch: RegExpExecArray | null;
        while ((lvMatch = loopAssignRe.exec(bodyCode)) !== null) {
          const name = lvMatch[1];
          if (/^(frame|collisions|particleCount)$/.test(name)) continue;
          const vt = varType(name);
          if (vt === 'double' || vt === 'char*' || vt === 'SlArray*' || vt === 'SlMap*' || vt.startsWith('Sl')) continue;
          loopVarShadow.add(name);
        }
        const loopSimpleAssignRe = /\bsl_(\w+)\s*=\s*\d+\b/g;
        while ((lvMatch = loopSimpleAssignRe.exec(bodyCode)) !== null) {
          const name = lvMatch[1];
          if (/^(frame|collisions|particleCount)$/.test(name)) continue;
          const vt = varType(name);
          if (vt === 'double' || vt === 'char*' || vt === 'SlArray*' || vt === 'SlMap*' || vt.startsWith('Sl')) continue;
          loopVarShadow.add(name);
        }
        // 循环体里有用户函数调用时放弃提升：函数会读到写回前的旧全局（见 clcBodyCallsUserFunction）
        if (loopVarShadow.size > 0 && clcBodyCallsUserFunction(body, (n) => funcReturnTypes.has(n))) {
          loopVarShadow.clear();
        }
        if (strBufVars.size > 0 && !currentForcedEnc) {
          if (clcWhileBodyContainsNestedLoop(body)) {
            return `${pad}while (${cond}) {\n${bodyCode}\n${pad}}`;
          }
          /**
           * 循环体里若把被跟踪的字符串变量**整体重新赋值**（`v = <非 append 表达式>`，
           * 例如 `seg = ""`），StringBuilder 路径会把它改写成 `_sb_v.data = ...`，
           * 但 `.len` 仍停留在旧值 —— 之后 `sl_sb_append` 从**错误的偏移**写入：
           * 轻则结果静默错误，重则堆越界。
           *
           * 实测：`fn f(s){ seg=""; while(i<n){ c=charAt(s i); if(c=="/"){seg=""} else {seg=seg+c} } return seg }`
           * 里 `f("ab/cd")` 返回空串（应为 "cd"）。该缺陷使 CLC 的编译期 import 内联
           * （种子里的 `importNormalize` 正是这种写法）在 TS CLC 产物下**永远返回空路径**，
           * 表现为 "Import error: module not found: "。
           *
           * 这类循环直接放弃该优化、回退到朴素 `sl_strcat_inplace` 代码生成（语义正确）。
           */
          const sbVarReassigned = [...strBufVars].some((v: string) =>
            new RegExp(`\\bsl_${v}\\s*=\\s*(?!sl_strcat_inplace)`).test(bodyCode));
          if (sbVarReassigned) {
            return `${pad}while (${cond}) {\n${bodyCode}\n${pad}}`;
          }
          const loopBoundMatch = cond.match(/_wl_(\w+)\s*<\s*(\d+)/) || cond.match(/sl_(\w+)\s*<\s*(\d+)/);
          const loopIterCount = loopBoundMatch ? parseInt(loopBoundMatch[2]) : 0;
          const canPrealloc = loopIterCount > 0 && loopIterCount <= 10000000;
          const sbInits: string[] = [];
          for (const v of strBufVars) {
            if (canPrealloc) {
              sbInits.push(`SlStrBuf _sb_${v} = sl_sb_new(sl_${v}); sl_sb_ensure(&_sb_${v}, ${loopIterCount} + _sb_${v}.len + 1);`);
            } else {
              sbInits.push(`SlStrBuf _sb_${v} = sl_sb_new(sl_${v});`);
            }
          }
          for (const v of loopVarShadow) {
            sbInits.push(`long long _wl_${v} = sl_${v};`);
          }
          let sbBody = bodyCode;
          let hasSingleCharAppend = false;
          /**
           * 匹配"可含嵌套括号的实参"的正则片段。
           *
           * 原实现用 `([^)]+)` 捕获 `sl_strcat_inplace` 的第二个实参 —— 只要实参
           * **本身带括号**（例如 `sl_str_substring(m, i, i + 1)`），捕获就会在第一个
           * `)` 处提前截断，把右括号吃掉：
           *   sl_q = sl_strcat_inplace(sl_q, sl_str_substring(m, i, i + 1));
           * 被改写成
           *   sl_sb_append(&_sb_q, sl_str_substring(m, i, i + 1,
           *                (int)strlen(sl_str_substring(m, i, i + 1)))   // 少一个 ')'
           * 生成的 C 直接编不过，而编译器回退链会把错误吞掉 —— 表现为
           * "编译不出原生二进制"却零诊断。
           *
           * 这里按层数展开嵌套括号（JS 正则不支持递归，故显式展开）。
           */
          const parenGroup = (depth: number): string => {
            let inner = '[^()]*';
            for (let i = 0; i < depth; i++) inner = `(?:[^()]|\\(${inner}\\))*`;
            return `(${inner})`;
          };
          const ARG_GROUP = parenGroup(6);
          for (const v of strBufVars) {
            sbBody = sbBody.replace(
              new RegExp(`sl_${v}\\s*=\\s*sl_strcat_inplace\\(sl_${v}\\s*,\\s*"([^"])"\\)`, 'g'),
              (_m: any, ch: any) => {
                hasSingleCharAppend = true;
                if (canPrealloc) {
                  return `_sb_${v}.data[_sb_${v}.len++] = '${ch}';`;
                }
                return `{ if (_sb_${v}.len + 2 >= _sb_${v}.cap) { _sb_${v}.cap = _sb_${v}.cap * 2 + 32; _sb_${v}.data = (char*)realloc(_sb_${v}.data, _sb_${v}.cap); } _sb_${v}.data[_sb_${v}.len++] = '${ch}'; }`;
              }
            );
            sbBody = sbBody.replace(
              new RegExp(`sl_${v}\\s*=\\s*sl_strcat_inplace\\(sl_${v}\\s*,\\s*"([^"]+)"\\)`, 'g'),
              (_m: any, str: any) => {
                const slen = cEscapeDecodedLen(str);
                return `sl_sb_append(&_sb_${v}, "${str}", ${slen})`;
              }
            );
            sbBody = sbBody.replace(
              new RegExp(`sl_${v}\\s*=\\s*sl_strcat_inplace\\(sl_${v}\\s*,\\s*${ARG_GROUP}\\)`, 'g'),
              (_: any, rhs: any) => `sl_sb_append(&_sb_${v}, ${rhs}, (int)strlen(${rhs}))`
            );
            sbBody = sbBody.replace(
              new RegExp(`sl_${v}\\s*=\\s*sl_strcat_inplace_fr\\(sl_${v}\\s*,\\s*${ARG_GROUP}\\)`, 'g'),
              (_: any, rhs: any) => `{ char* _tmp_${v} = ${rhs}; sl_sb_append(&_sb_${v}, _tmp_${v}, (int)strlen(_tmp_${v})); free(_tmp_${v}); }`
            );
            sbBody = sbBody.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_sb_${v}.data`);
          }
          let sbCond = cond;
          for (const v of loopVarShadow) {
            sbBody = sbBody.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_wl_${v}`);
            sbCond = sbCond.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_wl_${v}`);
          }
          const nullTerm = hasSingleCharAppend ? [...strBufVars].map(v => `_sb_${v}.data[_sb_${v}.len] = '\\0';`).join(' ') : '';
          const sbWritebacks = [...strBufVars].map(v => `sl_${v} = sl_sb_to_str(&_sb_${v});`).join('\n' + pad + '  ');
          const wlWritebacks = [...loopVarShadow].map(v => `sl_${v} = _wl_${v};`).join(' ');
          const allWritebacks = [nullTerm, sbWritebacks, wlWritebacks].filter(Boolean).join('\n' + pad + '  ');
          return `${pad}{ ${sbInits.join(' ')}\n${pad}  while (${sbCond}) {\n${sbBody}\n${pad}  }\n${pad}  ${allWritebacks}\n${pad}}`;
        }
        if (!currentForcedEnc && (scalarIntVars.size > 0 || loopVarShadow.size > 0)) {
          if (clcWhileBodyContainsNestedLoop(body)) {
            return `${pad}while (${cond}) {\n${bodyCode}\n${pad}}`;
          }
          const parts: string[] = [];
          for (const v of scalarIntVars) {
            parts.push(`const int _i_${v} = (int)sl_${v};`);
          }
          for (const v of loopVarShadow) {
            parts.push(`long long _wl_${v} = sl_${v};`);
          }
          const intCaches = parts.join(' ');
          let intCond = cond;
          let intBody = bodyCode;
          for (const v of loopVarShadow) {
            const wl = `_wl_${v}`;
            intCond = intCond.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), wl);
            intBody = intBody.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), wl);
          }
          for (const v of scalarIntVars) {
            const declRe2 = new RegExp(`(_i_${v}\\s*=\\s*\\(int\\))sl_${v}`, 'g');
            intCond = intCond.replace(declRe2, `$1__SENT_${v}__`);
            intCond = intCond.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_i_${v}`);
            intCond = intCond.replace(new RegExp(`__SENT_${v}__`, 'g'), `sl_${v}`);
            intBody = intBody.replace(declRe2, `$1__SENT_${v}__`);
            intBody = intBody.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_i_${v}`);
            intBody = intBody.replace(new RegExp(`__SENT_${v}__`, 'g'), `sl_${v}`);
          }
          const writebacks = [...loopVarShadow].map(v => `sl_${v} = _wl_${v};`).join(' ');
          const writebackStr = writebacks ? `\n${pad}  ${writebacks}` : '';
          return `${pad}{ ${intCaches}\n${pad}  while (${intCond}) {\n${intBody}\n${pad}  }${writebackStr}\n${pad}}`;
        }
        return `${pad}while (${cond}) {\n${bodyCode}\n${pad}}`;
      }
      case 'ForIn': {
        const keyVar = stmt.variable || stmt.keyVar || stmt.name || 'item';
        const iterExpr = stmt.iterable;

        const body = (stmt.body || []);
        /**
         * 生成循环体之前登记"循环变量 → 元素类型"，让 `exprType` 能查到。
         *
         * 不这样做的话 `s.body` / `stmt.body` 里的 `s` / `stmt` 会被 `exprType`
         * 判成 `long long`，于是"映射字段里的数组"在下一层 for-in 里又被当整数迭代。
         * 实测 bootstrap 中 38 个 Member 迭代对象（`ast.body` 等）全部受此影响。
         */
        const _elemForBody0 = iterExpr?.type === 'Identifier'
          && (arrayVars.has(iterExpr.name)
              || varType(iterExpr.name) === 'SlArray*')
          ? arrayElemTypeOf(iterExpr.name) : '';
        /**
         * 迭代对象是**成员访问**（`ast.body` / `s.then` / `m.body`）时，元素类型基本推不出来
         * （字段类型没有模型），此时**保守按映射**处理。
         *
         * 种子里这类数组装的都是映射（AST 节点、token、语句表），
         * 按映射处理才能生成 `sl_arr_getval(...).mval`；按整数处理会让循环变量
         * 变成"指向映射的下标"，紧随其后的 `sl_map_get(sl_x, ...)` 直接把下标当地图
         * 指针解引用 —— 实测 `inferIntTypes` 里 `for stmt in ast.body` 直接 0xC0000005。
         */
        const iterIsMember = iterExpr?.type === 'Member' || iterExpr?.type === 'MemberExpression';
        /**
         * 迭代对象是**集合**（`for v in someSet`）。
         *
         * 种子里的集合装的都是**字符串**（变量名、关键字、函数名），
         * 因此默认元素类型按 `char*`；`forInElemTypes` 可覆盖。
         */
        /**
         * 另一个可靠信号：该变量的**初始化表达式是被调函数返回集合**。
         *
         * `varType('vars')` 查不到 `SlSet*`（集合没有被登记进按函数的局部类型表），
         * 但声明处能生成 `SlSet* sl_vars`，靠的正是这条：`vars = inferIntVarsFromStmts(...)`
         * 而该函数的返回类型是 `SlSet*`。这里用同一个信号，保证与声明处一致。
         */
        const initOfIter = (currentFuncName && currentFuncInitExprs
          ? currentFuncInitExprs.get(iterExpr?.name || '') : undefined)
          || topInitExprs.get(iterExpr?.name || '');
        const initSaysSet = !!(initOfIter
          && (initOfIter.type === 'Call' || initOfIter.type === 'FunctionCall')
          && funcReturnTypes.get(initOfIter.callee?.name || '') === 'SlSet*');
        const iterLocalT = iterExpr?.type === 'Identifier' ? varType(iterExpr.name) : undefined;
        /**
         * **本函数自己的"非集合容器"结论不得被全局同名集合推翻。**
         *
         * `setVars` 是**全程序、按名字**的集合，不区分函数。种子里的 `sub`
         * 在 `inferIntVarsFromStmts` 里是集合（`sub = inferIntVarsFromStmts(...)`），
         * 在 `collectIntArraysInStmts` 里是数组（`sub = collectIntArraysInStmts(...)`）。
         * 于是后者也命中 `setVars`，`for n in sub` 被降成
         *   `SlArray* _setit_n = sl_set_toArray(sl_sub);` + `sl_arr_getval(...,_i).sval`
         * —— 把**数组**当集合传给 `sl_set_toArray`，随即 0xC0000005
         * （实测崩溃点就在该函数第 0 条语句的处理中）。
         *
         * 判决处实测：`fvt=SlArray* varType=SlArray* exprType=SlArray* setVars=true`
         * ——**所有按函数/按表达式的信号都说数组**，只有全局同名集合说集合。
         */
        const iterLocalSaysOtherContainer = iterLocalT === 'SlArray*' || iterLocalT === 'SlMap*';
        const iterIsSet = !iterLocalSaysOtherContainer
          && ((iterExpr?.type === 'Identifier' && iterLocalT === 'SlSet*')
              || exprType(iterExpr) === 'SlSet*' || setVars.has(iterExpr?.name || '')
              || initSaysSet);
        const iterCallCallee = (iterExpr?.type === 'Call' || iterExpr?.type === 'FunctionCall')
          ? (iterExpr.callee?.name || (typeof iterExpr.callee === 'string' ? iterExpr.callee : '')) : '';
        const callElemT = iterCallCallee
          ? (BUILTIN_ARRAY_ELEM_TYPES[iterCallCallee] || funcReturnArrayElemTypes.get(iterCallCallee) || '')
          : '';
        /**
         * 迭代对象是**返回数组的调用**（`for v in setToArray(vars)`）。
         *
         * 种子里集合遍历的标准写法就是 `for v in setToArray(s)`，迭代对象是 Call，
         * 于是既不是标识符也不是成员访问 —— 原先只能掉进"按整数迭代"的兜底。
         *
         * ⚠️ 必须排除 `range` / `rangeRev` / `withCapacity`：它们在后面有**专门的
         * ACAE 快路径**（`for i in range(lo hi step)` 直接降成 C 的 for），
         * 不能被这里的通用物化路径抢走 —— 实测抢走会让 4 个 range/rangeRev 用例失败。
         */
        const CALL_ARRAY_SKIP = new Set(['range', 'rangeRev', 'withCapacity']);
        const iterIsCallArray = !!iterCallCallee && !CALL_ARRAY_SKIP.has(iterCallCallee)
          && (BUILTIN_ARRAY_ELEM_TYPES[iterCallCallee] !== undefined
              || exprType(iterExpr) === 'SlArray*'
              || funcReturnTypes.get(iterCallCallee) === 'SlArray*');
        const _elemForBody = (_elemForBody0 && _elemForBody0 !== 'long long')
          ? _elemForBody0
          : (iterIsMember ? 'SlMap*'
              : (iterIsSet ? 'char*'
                  : (iterIsCallArray ? (callElemT || 'char*') : _elemForBody0)));
        const _prevElem = forInElemTypes.get(keyVar);
        if (_elemForBody && _elemForBody !== 'long long') forInElemTypes.set(keyVar, _elemForBody);
        const genLoopBody = () => body.map((s: any) => cStmt(s, indent + 1)).join('\n');
        const bodyCode = genLoopBody();
        if (_elemForBody && _elemForBody !== 'long long') {
          if (_prevElem === undefined) forInElemTypes.delete(keyVar); else forInElemTypes.set(keyVar, _prevElem);
        }
        /**
         * 数组迭代。
         *
         * 判据除了"这名字在 arrayVars 里"，还要认**被标注成数组的形参**
         * （`fn scan(stmts: [any])`）：此前只认前者，参数数组会走
         * `sl_arr_get(...)`（long long），把映射元素当整数用，
         * 紧跟的 `sl_map_get(sl_s, ...)` 必然编译报错。
         */
        const iterIsArrayParam = iterExpr?.type === 'Identifier'
          && varType(iterExpr.name) === 'SlArray*'
          && (arrayVars.has(iterExpr.name) || funcParamAnnotElemTypes.get(currentFuncName || '')?.has(iterExpr.name));
        /**
         * **本函数内的局部数组**：类型表说它是 `SlArray*`，但它既不在全局
         * `arrayVars` 里、也不是带标注的形参（`sub = collectIntArraysInStmts(...)`）。
         * 原先这种迭代对象会掉到下面的通用兜底，只有 `varType(循环变量)` 一条线索。
         */
        const iterIsLocalArray = iterExpr?.type === 'Identifier' && iterLocalT === 'SlArray*';
        /**
         * **成员访问作为迭代对象**：把迭代对象物化成 `SlArray*` 临时量，再按下标取元素。
         *
         * 原实现只认**标识符**迭代对象，Member 迭代对象会掉进"按整数迭代"的兜底：
         * 循环变量成了下标，而循环体里又把它当映射用（`stmt.type`），
         * 生成 `long long sl_stmt = _i;` 配 `sl_map_get(sl_stmt, ...)` —— 解引用下标，崩溃。
         *
         * 实测：TS 产物一启动就 0xC0000005，调用链
         * `compileToC -> inferIntTypes -> for stmt in ast.body` 断在这里。
         */
        if (iterIsMember) {
          const objExpr = iterExpr.object;
          const propNm = typeof iterExpr.property === 'string' ? iterExpr.property : (iterExpr.property?.name || '');
          const objT = objExpr ? exprType(objExpr) : 'long long';
          /**
           * **对象静态类型不可信时，看字段提示决定是否按映射字段迭代。**
           *
           * `for el in expr.elements` 里 `expr` 常被推成 char*，于是 objT 不是 SlMap*，
           * materialize 落到 `cExpr(iterExpr)` → Member 兜底生成
           *   `sl_to_int(sl_map_get(sl_expr, "elements", sl_int(0)))`
           * 把整个数组读成整数再当 SlArray* 用（实测 clc.seed 25 条同类错误）。
           */
          const iterHint = objExpr?.type === 'Identifier' && propNm
            ? fieldTypeHints.get(`${objExpr.name}_${propNm}`) : undefined;
          const iterIsMapField = objT === 'SlMap*'
            || (!!iterHint && iterHint !== 'long long')
            || (!!propNm && fieldArrayNameHints.has(propNm));
          const materialized = iterIsMapField && propNm
            ? `sl_map_get(${mapObjectForField(objExpr, propNm)}, "${propNm}", sl_null()).aval`
            : cExpr(iterExpr);
          const elemT = _elemForBody && _elemForBody !== 'long long' ? _elemForBody : 'SlMap*';
          const itName = `_fit_${keyVar}`;
          let decl: string;
          let access: string;
          if (elemT === 'SlMap*') { decl = 'SlMap*'; access = `sl_arr_getval(${itName}, _i).mval`; }
          else if (elemT === 'char*') { decl = 'char*'; access = `sl_arr_getval(${itName}, _i).sval`; }
          else if (elemT === 'SlArray*') { decl = 'SlArray*'; access = `sl_arr_getval(${itName}, _i).aval`; }
          else if (elemT === 'double') { decl = 'double'; access = `sl_arr_getval(${itName}, _i).dval`; }
          else { decl = 'long long'; access = `sl_arr_get(${itName}, _i)`; }
          return `${pad}{ SlArray* ${itName} = ${materialized};\n`
            + `${pad}  for (int _i = 0; _i < sl_arr_len(${itName}); _i++) {\n`
            + `${pad}    ${decl} sl_${keyVar} = ${access};\n`
            + `${bodyCode}\n${pad}  }\n${pad}}`;
        }
        /**
         * **集合迭代**：`for v in someSet { ... }`。
         *
         * 原先没有这条路径，集合会掉进"按整数迭代"的兜底，生成
         *   `for (long long _i = 0; _i < (long long)sl_set_toArray(sl_vars); _i++)`
         * —— 上界是**指针被当成整数**（天文数字），循环变量还是下标。
         * 实测 `inferIntTypes` 里 `for v in vars` 因此疯狂往集合里塞下标，
         * 最终 0xC0000005。
         *
         * `sl_set_toArray` 返回**装箱**元素的 `SlArray*`，所以按下标取 `SlValue` 再取成员。
         */
        if (iterIsSet) {
          const elemT = _elemForBody && _elemForBody !== 'long long' ? _elemForBody : 'char*';
          const itName = `_setit_${keyVar}`;
          let decl: string;
          let access: string;
          if (elemT === 'char*') { decl = 'char*'; access = `sl_arr_getval(${itName}, _i).sval`; }
          else if (elemT === 'SlMap*') { decl = 'SlMap*'; access = `sl_arr_getval(${itName}, _i).mval`; }
          else if (elemT === 'SlArray*') { decl = 'SlArray*'; access = `sl_arr_getval(${itName}, _i).aval`; }
          else if (elemT === 'double') { decl = 'double'; access = `sl_arr_getval(${itName}, _i).dval`; }
          else { decl = 'long long'; access = `sl_to_int(sl_arr_getval(${itName}, _i))`; }
          return `${pad}{ SlArray* ${itName} = sl_set_toArray(${cExpr(iterExpr)});\n`
            + `${pad}  for (int _i = 0; _i < sl_arr_len(${itName}); _i++) {\n`
            + `${pad}    ${decl} sl_${keyVar} = ${access};\n`
            + `${bodyCode}\n${pad}  }\n${pad}}`;
        }
        /**
         * **返回数组的调用**作为迭代对象：`for v in setToArray(vars)`。
         *
         * 物化成 `SlArray*` 再按下标取元素；元素类型取自内置表/用户函数返回元素类型。
         */
        if (iterIsCallArray) {
          const elemT = _elemForBody && _elemForBody !== 'long long' ? _elemForBody : 'char*';
          const itName = `_cait_${keyVar}`;
          let decl: string;
          let access: string;
          if (elemT === 'char*') { decl = 'char*'; access = `sl_arr_getval(${itName}, _i).sval`; }
          else if (elemT === 'SlMap*') { decl = 'SlMap*'; access = `sl_arr_getval(${itName}, _i).mval`; }
          else if (elemT === 'SlArray*') { decl = 'SlArray*'; access = `sl_arr_getval(${itName}, _i).aval`; }
          else if (elemT === 'double') { decl = 'double'; access = `sl_arr_getval(${itName}, _i).dval`; }
          else { decl = 'long long'; access = `sl_arr_get(${itName}, _i)`; }
          return `${pad}{ SlArray* ${itName} = ${cExpr(iterExpr)};\n`
            + `${pad}  for (int _i = 0; _i < sl_arr_len(${itName}); _i++) {\n`
            + `${pad}    ${decl} sl_${keyVar} = ${access};\n`
            + `${bodyCode}\n${pad}  }\n${pad}}`;
        }
        if (iterExpr?.type === 'Identifier' && (arrayVars.has(iterExpr.name) || iterIsArrayParam || iterIsLocalArray)) {
          const elemType = arrayElemTypeOf(iterExpr.name);
          /**
           * **只有数值元素才能走"快编码"路径。**
           *
           * 下面的 encoding-dispatch 分支会按 `_enc == SL_ENC_I32/I64` 直接读
           * `sl_<arr>->i32[_i]` / `->i64[_i]`，这**只在元素是整数/浮点时成立**。
           * 元素是映射/字符串/数组时，数组里存的是**装箱的 SlValue**，
           * 直接按整数读会把指针位当成整数取出来 —— 于是循环变量变成整数，
           * 紧随其后的 `sl_map_get(sl_r, ...)` 必然编译报错。
           *
           * 实测：`rows = makeRows()`（返回 `[{id:1}]`）配 `for r in rows { r.id }`
           * 会生成 `long long sl_r = (long long)sl_rows->i32[_i];`，
           * 3 条 `sl_map_get` 报错。加上这个闸门后走通用循环，
           * 生成 `SlMap* sl_r = sl_arr_getval(sl_rows, _i).mval;`。
           */
          const elemIsNumeric = elemType === 'long long' || elemType === 'double' || elemType === 'int';
          let elemDecl: string;
          let elemAccess: string;
          if (elemType === 'SlMap*') {
            elemDecl = 'SlMap*'; elemAccess = `sl_arr_getval(sl_${iterExpr.name}, _i).mval`;
          } else if (elemType === 'char*') {
            elemDecl = 'char*'; elemAccess = `sl_arr_getval(sl_${iterExpr.name}, _i).sval`;
          } else if (elemType === 'SlArray*') {
            elemDecl = 'SlArray*'; elemAccess = `sl_arr_getval(sl_${iterExpr.name}, _i).aval`;
          } else if (elemType === 'double') {
            elemDecl = 'double'; elemAccess = `sl_arr_getval(sl_${iterExpr.name}, _i).dval`;
          } else {
            elemDecl = 'long long';
            elemAccess = `sl_arr_get(sl_${iterExpr.name}, _i)`;
            const an = iterExpr.name;
            const fiGetMatches = bodyCode.match(/sl_arr_get\(sl_(\w+),/g);
            const fiHasPush = /sl_arr_push/.test(bodyCode);
            const fiUnsafeArrSet = /sl_arr_set\(/.test(bodyCode) || /sl_arr_set_dbl\(/.test(bodyCode) || /sl_arr_set_int\(/.test(bodyCode);
            const fiNestedEnc = /SL_ENC_I32|SL_ENC_I64/.test(bodyCode);
            // 非数值元素不得走按编码直读的分支（见上面 elemIsNumeric 的说明）
            if (elemIsNumeric && !fiHasPush && !fiUnsafeArrSet && !fiNestedEnc) {
              const fromBody = fiGetMatches
                ? ([...new Set(fiGetMatches.map((m: string) => m.match(/sl_arr_get\(sl_(\w+),/)![1]))] as string[])
                : [];
              const uniqueArrs = [...new Set([an, ...fromBody])];
              if (uniqueArrs.length >= 1 && uniqueArrs.length <= 8) {
                const shareEnc = acaeArraysShareEncodingExpr(uniqueArrs);
                const i32Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i32');
                const i64Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i64');
                const i32Decls = acaeI32RestrictDecls(uniqueArrs);
                const slowBind = `${elemDecl} sl_${keyVar} = ${elemAccess};`;
                const simdOnly = `${pad}{ int _enc = sl_${uniqueArrs[0]}->encoding;\n${pad}  if (${shareEnc}) {\n${pad}  if (SL_LIKELY(_enc == SL_ENC_I32)) {\n${pad}    ${i32Decls}\n${pad}  #pragma omp simd\n${pad}    for (int _i = 0; _i < sl_${an}->len; _i++) {\n${pad}      long long sl_${keyVar} = (long long)sl_${an}->i32[_i];\n${pad}      ${i32Body}\n${pad}    }\n${pad}  }\n${pad}  else if (_enc == SL_ENC_I64) {\n${pad}  #pragma omp simd\n${pad}    for (int _i = 0; _i < sl_${an}->len; _i++) {\n${pad}      long long sl_${keyVar} = sl_${an}->i64[_i];\n${pad}      ${i64Body}\n${pad}    }\n${pad}  }\n${pad}  else {\n${pad}    for (int _i = 0; _i < sl_${an}->len; _i++) {\n${pad}      ${slowBind}\n${bodyCode}\n${pad}    }\n${pad}  }\n${pad}} else {\n${pad}    for (int _i = 0; _i < sl_${an}->len; _i++) {\n${pad}      ${slowBind}\n${bodyCode}\n${pad}    }\n${pad}}\n${pad}}`;
                // Parallel+simd reduction: same safety as range ACAE — only when the iter array alone is peeled
                // (multi-array shareEnc would need a guarded parallel region; keep simd-only).
                if (
                  uniqueArrs.length === 1 &&
                  allowLoopOmpParallel() &&
                  !ACAE_BAD_OMP.test(bodyCode)
                ) {
                  ompParallelSuppress++;
                  const bodySimd = genLoopBody();
                  ompParallelSuppress--;
                  const i32Simd = acaeBodyWithDirectGetsSets(bodySimd, uniqueArrs, 'i32');
                  const i64Simd = acaeBodyWithDirectGetsSets(bodySimd, uniqueArrs, 'i64');
                  const pt = slParallelThreshold(
                    `long long sl_${keyVar} = (long long)sl_${an}->i32[_i]; ${i32Simd}`
                  );
                  const redVar = slDetectReductionVar(bodySimd);
                  if (redVar) {
                    const encBody = `if (SL_LIKELY(_enc == SL_ENC_I32)) { ${i32Decls} long long sl_${keyVar} = (long long)sl_${an}->i32[_i]; ${i32Simd}; } else if (_enc == SL_ENC_I64) { long long sl_${keyVar} = sl_${an}->i64[_i]; ${i64Simd}; } else { ${slowBind} ${bodySimd} }`;
                    acaeNote(
                      `for-in array line ${stmt.line ?? '?'}: ENC+OpenMP parallel+simd on iter sl_${an} (reduction ${redVar})`
                    );
                    return `${pad}#pragma omp parallel reduction(+:${redVar}) if(sl_n > ${pt})\n${pad}{\n${pad}    int _enc = sl_${an}->encoding;\n${pad}    #pragma omp for simd schedule(static)\n${pad}    for (int _i = 0; _i < sl_${an}->len; _i++) {\n${pad}        ${encBody}\n${pad}    }\n${pad}}`;
                  }
                }
                acaeNote(
                  `for-in array line ${stmt.line ?? '?'}: encoding-dispatch SIMD on iter sl_${an} (arrays ${uniqueArrs.map((a: string) => 'sl_' + a).join(', ')})`
                );
                return simdOnly;
              }
            }
          }
          return `${pad}for (int _i = 0; _i < sl_${iterExpr.name}->len; _i++) {\n${pad}    ${elemDecl} sl_${keyVar} = ${elemAccess};\n${bodyCode}\n${pad}}`;
        }
        if (iterExpr?.type === 'Identifier' && objectVars.has(iterExpr.name)) {
          return `${pad}{ SlArray* _keys = sl_map_keys(sl_${iterExpr.name}); for (int _i = 0; _i < _keys->len; _i++) {\n${pad}    char* sl_${keyVar} = sl_arr_getval(_keys, _i).sval;\n${bodyCode}\n${pad}} sl_release_arr(_keys); }`;
        }
        if (iterExpr?.type === 'Identifier' && stringVars.has(iterExpr.name)) {
          return `${pad}{ int _len = (int)strlen(sl_${iterExpr.name}); for (int _i = 0; _i < _len; _i++) {\n${pad}    char* sl_${keyVar} = sl_str_charAt(sl_${iterExpr.name}, (long long)_i);\n${bodyCode}\n${pad}} }`;
        }
        if (iterExpr?.type === 'Call') {
          const callName = iterExpr.callee?.name || '';
          if (callName === 'range') {
            const rawRangeArgs = iterExpr.arguments || iterExpr.args || [];
            let rangeArgs = rawRangeArgs.map((a: any) => cExpr(a));
            if (rawRangeArgs.length === 3) {
              const st = rawRangeArgs[2];
              const stepVal = st && (st.type === 'NumberLiteral' || st.type === 'Number') ? Number(st.value) : NaN;
              if (stepVal === 1) {
                rangeArgs = [cExpr(rawRangeArgs[0]), cExpr(rawRangeArgs[1])];
                acaeNote(`range() 3-arg with step 1 at line ${stmt.line ?? '?'}: treated as 2-arg for ACAE fast path`);
              }
            }
            if (rangeArgs.length <= 2) {
              const startExpr = rangeArgs.length === 1 ? '0' : rangeArgs[0];
              const endExpr = rangeArgs.length === 1 ? rangeArgs[0] : rangeArgs[1];
              const rangePushMatches = bodyCode.match(/sl_arr_push_(int|dbl)\(sl_(\w+),/g);
              if (rangePushMatches && rangePushMatches.length > 0) {
                const loopCount = endExpr;
                const arrNames = [...new Set(rangePushMatches.map((m: string) => m.match(/sl_arr_push_(?:int|dbl)\(sl_(\w+),/)![1]))];
                const hasIntPush = /sl_arr_push_int\(sl_/.test(bodyCode);
                const hasDblPush = /sl_arr_push_dbl\(sl_/.test(bodyCode);
                const ensureLines = arrNames.map(n => {
                  if (hasIntPush && !hasDblPush) return `${pad}sl_arr_ensure_enc(sl_${n}, (int)(${loopCount}), sl_val_fits((${loopCount}) - 1));`;
                  return `${pad}sl_arr_ensure(sl_${n}, (int)(${loopCount}));`;
                }).join('\n');
                const optimizedBody = bodyCode
                  .replace(/sl_arr_push_int\(sl_/g, (hasIntPush && !hasDblPush) ? 'sl_arr_push_int_fast(sl_' : 'sl_arr_push_int_nogrow(sl_')
                  .replace(/sl_arr_push_dbl\(sl_/g, 'sl_arr_push_dbl_nogrow(sl_');
                return `${ensureLines}\n${pad}for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${optimizedBody}\n${pad}}`;
              }
              const rangeGetMatches = bodyCode.match(/sl_arr_get\(sl_(\w+),/g);
              const rangeHasPush = /sl_arr_push/.test(bodyCode);
              const rangeUnsafeSet = /sl_arr_set\(/.test(bodyCode) || /sl_arr_set_dbl\(/.test(bodyCode);
              if (rangeGetMatches && !rangeHasPush && !rangeUnsafeSet && rangeGetMatches.length > 0) {
                const arrName = rangeGetMatches[0].match(/sl_arr_get\(sl_(\w+),/)![1];
                const allSameArr = rangeGetMatches.every((m: string) => m.includes(`sl_arr_get(sl_${arrName},`));
                if (allSameArr) {
                  const i32Body = acaeBodyWithDirectGetsSets(bodyCode, [arrName], 'i32');
                  const i64Body = acaeBodyWithDirectGetsSets(bodyCode, [arrName], 'i64');
                  const i32Decls = acaeI32RestrictDecls([arrName]);
                  if (allowLoopOmpParallel()) {
                    ompParallelSuppress++;
                    const bodySimd = genLoopBody();
                    ompParallelSuppress--;
                    const i32Simd = acaeBodyWithDirectGetsSets(bodySimd, [arrName], 'i32');
                    const i64Simd = acaeBodyWithDirectGetsSets(bodySimd, [arrName], 'i64');
                    const pt = slParallelThreshold(i32Simd);
                    const redVar = slDetectReductionVar(bodySimd);
                    if (redVar) {
                      const encBody = `if (SL_LIKELY(_enc == SL_ENC_I32)) { ${i32Decls} ${i32Simd}; } else if (_enc == SL_ENC_I64) { ${i64Simd}; } else { ${bodySimd}; }`;
                      acaeNote(`for-in range line ${stmt.line ?? '?'}: ENC+OpenMP parallel+simd on sl_${arrName} (reduction ${redVar})`);
                      return `${pad}#pragma omp parallel reduction(+:${redVar}) if(sl_n > ${pt})\n${pad}{\n${pad}    int _enc = sl_${arrName}->encoding;\n${pad}    #pragma omp for simd schedule(static)\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${pad}        ${encBody}\n${pad}    }\n${pad}}`;
                    }
                  }
                  acaeNote(`for-in range line ${stmt.line ?? '?'}: encoding-dispatch SIMD on sl_${arrName} (no parallel region: ${!allowLoopOmpParallel() ? 'parallel off' : 'no reduction var'})`);
                  return `${pad}{ int _enc = sl_${arrName}->encoding;\n${pad}  if (SL_LIKELY(_enc == SL_ENC_I32)) {\n${pad}    ${i32Decls}\n${pad}  #pragma omp simd\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${pad}      ${i32Body}\n${pad}    }\n${pad}  }\n${pad}  else if (_enc == SL_ENC_I64) {\n${pad}  #pragma omp simd\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${pad}      ${i64Body}\n${pad}    }\n${pad}  }\n${pad}  else {\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${bodyCode}\n${pad}    }\n${pad}  }\n${pad}}`;
                }
              }
              if (allowLoopOmpParallel() && !rangeHasPush &&
                  !ACAE_BAD_OMP.test(bodyCode)) {
                ompParallelSuppress++;
                const bodySimd = genLoopBody();
                ompParallelSuppress--;
                const pt = slParallelThreshold(bodySimd);
                const redVar = slDetectReductionVar(bodySimd);
                if (redVar) {
                  const redClause = ` reduction(+:${redVar})`;
                  acaeNote(`for-in range line ${stmt.line ?? '?'}: OpenMP parallel-for-simd (no encoding dispatch) reduction ${redVar}`);
                  return `${pad}#pragma omp parallel for simd schedule(static)${redClause} if(sl_n > ${pt})\n${pad}for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${bodySimd}\n${pad}}`;
                }
              }
              const reasons: string[] = [];
              let multiArrGet = false;
              if (rangeGetMatches && !rangeHasPush && rangeGetMatches.length > 0) {
                const an0 = rangeGetMatches[0].match(/sl_arr_get\(sl_(\w+),/)![1];
                multiArrGet = !rangeGetMatches.every((m: string) => m.includes(`sl_arr_get(sl_${an0},`));
              }
              if (multiArrGet && !rangeHasPush && !rangeUnsafeSet && !/SL_ENC_I32|SL_ENC_I64/.test(bodyCode)) {
                const uniqueArrs = [...new Set(rangeGetMatches!.map((m: string) => m.match(/sl_arr_get\(sl_(\w+),/)![1]))] as string[];
                if (uniqueArrs.length >= 1 && uniqueArrs.length <= 8) {
                  const shareEnc = acaeArraysShareEncodingExpr(uniqueArrs);
                  const i32Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i32');
                  const i64Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i64');
                  const i32Decls = acaeI32RestrictDecls(uniqueArrs);
                  acaeNote(`for-in range line ${stmt.line ?? '?'}: multi-array encoding-dispatch SIMD on [${uniqueArrs.map((a: string) => 'sl_' + a).join(', ')}] (+ set_int peel)`);
                  return `${pad}{ int _enc = sl_${uniqueArrs[0]}->encoding;\n${pad}  if (${shareEnc}) {\n${pad}  if (SL_LIKELY(_enc == SL_ENC_I32)) {\n${pad}    ${i32Decls}\n${pad}  #pragma omp simd\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${pad}      ${i32Body}\n${pad}    }\n${pad}  }\n${pad}  else if (_enc == SL_ENC_I64) {\n${pad}  #pragma omp simd\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${pad}      ${i64Body}\n${pad}    }\n${pad}  }\n${pad}  else {\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${bodyCode}\n${pad}    }\n${pad}  }\n${pad}} else {\n${pad}    for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${bodyCode}\n${pad}    }\n${pad}}\n${pad}}`;
                }
              }
              if (rangeHasPush) reasons.push('body uses sl_arr_push');
              else if (!rangeGetMatches || rangeGetMatches.length === 0) reasons.push('no sl_arr_get(sl_*, idx) pattern');
              else if (multiArrGet) reasons.push('sl_arr_get targets too many arrays (>8)');
              else if (ACAE_BAD_OMP.test(bodyCode)) reasons.push('body has I/O or mutating calls blocked for OpenMP');
              else if (!slDetectReductionVar(genLoopBody())) reasons.push('no scalar reduction detected for parallel-for');
              else if (!allowLoopOmpParallel()) reasons.push('parallel disabled or suppressed');
              else reasons.push('generic scalar loop');
              acaeNote(`for-in range line ${stmt.line ?? '?'}: ${reasons.join('; ')}`);
              return `${pad}for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++) {\n${bodyCode}\n${pad}}`;
            }
            const rangeCode = `sl_arr_range(${rangeArgs.join(', ')})`;
            return `${pad}{ SlArray* _range = ${rangeCode}; for (int _i = 0; _i < _range->len; _i++) {\n${pad}    long long sl_${keyVar} = sl_arr_get(_range, _i);\n${bodyCode}\n${pad}} }`;
          }
          if (callName === 'rangeRev') {
            const rrArgs = (iterExpr.arguments || iterExpr.args || []).map((a: any) => cExpr(a));
            if (rrArgs.length === 1) {
              const n = rrArgs[0];
              return `${pad}for (long long sl_${keyVar} = (${n}) - 1; sl_${keyVar} >= 0; sl_${keyVar}--) {\n${bodyCode}\n${pad}}`;
            }
            if (rrArgs.length === 2) {
              const hi = rrArgs[0];
              const lo = rrArgs[1];
              return `${pad}for (long long sl_${keyVar} = (${hi}) - 1; sl_${keyVar} >= (${lo}); sl_${keyVar}--) {\n${bodyCode}\n${pad}}`;
            }
            if (rrArgs.length === 0) {
              return `${pad}{/* empty rangeRev */ }`;
            }
            const rrStep = rrArgs.length >= 3 ? rrArgs[2] : '1';
            const rrCode = rrArgs.length === 1
              ? `sl_arr_range((${rrArgs[0]}) - 1, -1, -(${rrStep}))`
              : `sl_arr_range((${rrArgs[0]}) - 1, (${rrArgs[1]}) - 1, -(${rrStep}))`;
            return `${pad}{ SlArray* _range = ${rrCode}; for (int _i = 0; _i < _range->len; _i++) {\n${pad}    long long sl_${keyVar} = sl_arr_get(_range, _i);\n${bodyCode}\n${pad}} }`;
          }
        }
        const iterCode = cExpr(iterExpr);
        const iterType = exprType(iterExpr);
        if (iterType === 'SlArray*') {
          const keyVarType = varType(keyVar);
          let elemDecl: string;
          let elemAccess: string;
          if (keyVarType === 'SlMap*') {
            elemDecl = 'SlMap*'; elemAccess = `sl_arr_getval(${iterCode}, _i).mval`;
          } else if (keyVarType === 'char*') {
            elemDecl = 'char*'; elemAccess = `sl_arr_getval(${iterCode}, _i).sval`;
          } else if (keyVarType === 'SlArray*') {
            elemDecl = 'SlArray*'; elemAccess = `sl_arr_getval(${iterCode}, _i).aval`;
          } else if (keyVarType === 'double') {
            elemDecl = 'double'; elemAccess = `sl_arr_getval(${iterCode}, _i).dval`;
          } else {
            elemDecl = 'long long'; elemAccess = `sl_arr_get(${iterCode}, _i)`;
          }
          return `${pad}for (int _i = 0; _i < ${iterCode}->len; _i++) {\n${pad}    ${elemDecl} sl_${keyVar} = ${elemAccess};\n${bodyCode}\n${pad}}`;
        }
        if (iterType === 'SlMap*') {
          return `${pad}{ SlArray* _keys = sl_map_keys(${iterCode}); for (int _i = 0; _i < _keys->len; _i++) {\n${pad}    char* sl_${keyVar} = sl_arr_getval(_keys, _i).sval;\n${bodyCode}\n${pad}} sl_release_arr(_keys); }`;
        }
        if (iterType === 'char*') {
          return `${pad}for (int _i = 0; _i < (int)strlen(${iterCode}); _i++) {\n${pad}    char* sl_${keyVar} = sl_str_charAt(${iterCode}, (long long)_i);\n${bodyCode}\n${pad}}`;
        }
        // 兜底不得把数组当数值迭代。
        //
        // 此前非标识符、非 range() 的可迭代对象（例如 ast.body / s.then / s.body，
        // 都是映射字段里的数组）会落到最后那行数值循环，把数组当整数迭代：
        //   for (long long _i = 0; _i < sl_to_int(...); _i++) long long x = _i;
        // 循环变量于是成了索引而不是元素。
        //
        // 实测 bootstrap 里 60/90 个 for-in 走了这条错误路径；语法树处理函数的
        // 典型写法就是 for stmt in ast.body，所以它几乎影响所有 AST 遍历。
        //
        // 修法：iterType 为 SlArray* 时，先把可迭代表达式物化成一个
        // SlArray* 局部量，再按既有元素访问器迭代（与标识符数组一致）。
        if (iterType === 'SlArray*') {
          const kt = varType(keyVar);
          let d: string, acc: string;

          if (kt === 'SlMap*') { d = 'SlMap*'; acc = `sl_arr_getval(_it, _i).mval`; }
          else if (kt === 'char*') { d = 'char*'; acc = `sl_arr_getval(_it, _i).sval`; }
          else if (kt === 'SlArray*') { d = 'SlArray*'; acc = `sl_arr_getval(_it, _i).aval`; }
          else if (kt === 'double') { d = 'double'; acc = `sl_arr_getval(_it, _i).dval`; }
          else { d = 'long long'; acc = `sl_arr_get(_it, _i)`; }
          return `${pad}{ SlArray* _it = ${iterCode}; for (int _i = 0; _i < _it->len; _i++) {\n${pad}    ${d} sl_${keyVar} = ${acc};\n${bodyCode}\n${pad}} }`;
        }
        return `${pad}for (long long _i = 0; _i < (long long)${iterCode}; _i++) {\n${pad}    long long sl_${keyVar} = _i;\n${bodyCode}\n${pad}}`;
      }
      case 'For':
      case 'ForStmt':
      case 'ForStatement': {
        const forExpr = (node: any): string => {
          if (!node) return '';
          if (node.type === 'Action') return forExpr(node.target);
          if (node.type === 'ExpressionStatement' || node.type === 'ExprStatement') return cExpr(node.expression || node.expr);
          if (node.type === 'Assignment') return cExpr(node);
          const s = cStmt(node, 0).trim().replace(/;$/, '');
          return s;
        };
        const initCode = forExpr(stmt.init);
        const condCode = stmt.condition ? cExpr(stmt.condition) : '1';
        const updateCode = forExpr(stmt.update);
        const body = (stmt.body || []);
        const genForBody = () => body.map((s: any) => cStmt(s, indent + 1)).join('\n');
        const bodyCode = genForBody();
        const pushMatches = bodyCode.match(/sl_arr_push_(int|dbl)\(sl_(\w+),/g);
        if (pushMatches && pushMatches.length > 0) {
          const cond = stmt.condition;
          let loopCount: string | null = null;
          if (cond && (cond.type === 'BinaryOp' || cond.type === 'BinaryExpression' || cond.type === 'Binary')) {
            if (cond.operator === '<') loopCount = cExpr(cond.right);
            else if (cond.operator === '<=') loopCount = `(${cExpr(cond.right)}) + 1`;
          }
          if (loopCount) {
            const arrNames = [...new Set(pushMatches.map((m: string) => m.match(/sl_arr_push_(?:int|dbl)\(sl_(\w+),/)![1]))];
            const hasIntPush = /sl_arr_push_int\(sl_/.test(bodyCode);
            const hasDblPush = /sl_arr_push_dbl\(sl_/.test(bodyCode);
            const ensureLines = arrNames.map(n => {
              if (hasIntPush && !hasDblPush) return `${pad}sl_arr_ensure_enc(sl_${n}, (int)(${loopCount}), sl_val_fits((${loopCount}) - 1));`;
              return `${pad}sl_arr_ensure(sl_${n}, (int)(${loopCount}));`;
            }).join('\n');
            const optimizedBody = bodyCode
              .replace(/sl_arr_push_int\(sl_/g, (hasIntPush && !hasDblPush) ? 'sl_arr_push_int_fast(sl_' : 'sl_arr_push_int_nogrow(sl_')
              .replace(/sl_arr_push_dbl\(sl_/g, 'sl_arr_push_dbl_nogrow(sl_');
            return `${ensureLines}\n${pad}for (${initCode}; ${condCode}; ${updateCode}) {\n${optimizedBody}\n${pad}}`;
          }
        }
        const getMatches = bodyCode.match(/sl_arr_get\(sl_(\w+),/g);
        const hasPushInBody = /sl_arr_push/.test(bodyCode);
        const forUnsafeArrSet = /sl_arr_set\(/.test(bodyCode) || /sl_arr_set_dbl\(/.test(bodyCode) || /sl_arr_set_int\(/.test(bodyCode);
        if (getMatches && !hasPushInBody && !forUnsafeArrSet && getMatches.length > 0) {
          const arrName = getMatches[0].match(/sl_arr_get\(sl_(\w+),/)![1];
          const allSameArr = getMatches.every((m: string) => m.includes(`sl_arr_get(sl_${arrName},`));
          if (allSameArr) {
            const i32Body = acaeBodyWithDirectGetsSets(bodyCode, [arrName], 'i32');
            const i64Body = acaeBodyWithDirectGetsSets(bodyCode, [arrName], 'i64');
            const i32Decls = acaeI32RestrictDecls([arrName]);
            if (allowLoopOmpParallel()) {
              ompParallelSuppress++;
              const bodySimd = genForBody();
              ompParallelSuppress--;
              const i32Simd = acaeBodyWithDirectGetsSets(bodySimd, [arrName], 'i32');
              const i64Simd = acaeBodyWithDirectGetsSets(bodySimd, [arrName], 'i64');
              const pt = slParallelThreshold(i32Simd);
              const redVar = slDetectReductionVar(bodySimd);
              if (redVar) {
                const encBody = `if (SL_LIKELY(_enc == SL_ENC_I32)) { ${i32Decls} ${i32Simd}; } else if (_enc == SL_ENC_I64) { ${i64Simd}; } else { ${bodySimd}; }`;
                return `${pad}#pragma omp parallel reduction(+:${redVar}) if(sl_n > ${pt})\n${pad}{\n${pad}    int _enc = sl_${arrName}->encoding;\n${pad}    #pragma omp for simd schedule(static)\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${pad}        ${encBody}\n${pad}    }\n${pad}}`;
              }
            }
            return `${pad}{ int _enc = sl_${arrName}->encoding;\n${pad}  if (SL_LIKELY(_enc == SL_ENC_I32)) {\n${pad}    ${i32Decls}\n${pad}  #pragma omp simd\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${pad}      ${i32Body}\n${pad}    }\n${pad}  }\n${pad}  else if (_enc == SL_ENC_I64) {\n${pad}  #pragma omp simd\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${pad}      ${i64Body}\n${pad}    }\n${pad}  }\n${pad}  else {\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${bodyCode}\n${pad}    }\n${pad}  }\n${pad}}`;
          }
          const uniqueArrs = [...new Set(getMatches.map((m: string) => m.match(/sl_arr_get\(sl_(\w+),/)![1]))] as string[];
          if (uniqueArrs.length >= 1 && uniqueArrs.length <= 8 && !/SL_ENC_I32|SL_ENC_I64/.test(bodyCode)) {
            const shareEnc = acaeArraysShareEncodingExpr(uniqueArrs);
            const i32Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i32');
            const i64Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i64');
            const i32Decls = acaeI32RestrictDecls(uniqueArrs);
            acaeNote(`for loop line ${stmt.line ?? '?'}: multi-array encoding-dispatch SIMD on [${uniqueArrs.map((a: string) => 'sl_' + a).join(', ')}] (+ set_int peel)`);
            return `${pad}{ int _enc = sl_${uniqueArrs[0]}->encoding;\n${pad}  if (${shareEnc}) {\n${pad}  if (SL_LIKELY(_enc == SL_ENC_I32)) {\n${pad}    ${i32Decls}\n${pad}  #pragma omp simd\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${pad}      ${i32Body}\n${pad}    }\n${pad}  }\n${pad}  else if (_enc == SL_ENC_I64) {\n${pad}  #pragma omp simd\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${pad}      ${i64Body}\n${pad}    }\n${pad}  }\n${pad}  else {\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${bodyCode}\n${pad}    }\n${pad}  }\n${pad}} else {\n${pad}    for (${initCode}; ${condCode}; ${updateCode}) {\n${bodyCode}\n${pad}    }\n${pad}}\n${pad}}`;
          }
        }
        if (allowLoopOmpParallel() && !hasPushInBody &&
            !ACAE_BAD_OMP.test(bodyCode)) {
          ompParallelSuppress++;
          const bodySimd = genForBody();
          ompParallelSuppress--;
          const pt = slParallelThreshold(bodySimd);
          const redVar = slDetectReductionVar(bodySimd);
          if (redVar) {
            const redClause = ` reduction(+:${redVar})`;
            const ompLoop = `#pragma omp parallel for simd schedule(static)${redClause} if(sl_n > ${pt})\n${pad}for (${initCode}; ${condCode}; ${updateCode}) {\n${bodySimd}\n${pad}}`;
            return ompLoop;
          }
        }
        return `${pad}for (${initCode}; ${condCode}; ${updateCode}) {\n${bodyCode}\n${pad}}`;
      }
      case 'ExprStatement':
      case 'ExpressionStatement': {
        const expr = stmt.expression || stmt.expr;
        return `${pad}${cExpr(expr)};`;
      }
      case 'BinaryOp':
      case 'BinaryExpr': {
        return `${pad}${cExpr(stmt)};`;
      }
      case 'Call':
      case 'FunctionCall': {
        return `${pad}${cExpr(stmt)};`;
      }
      case 'Action': {
        if (stmt.target) {
          const t = stmt.target;
          if (t.type === 'Call' || t.type === 'FunctionCall') {
            return `${pad}${cExpr(t)};`;
          }
          const exprTypes = new Set(['NumberLiteral', 'Number', 'StringLiteral', 'TextLiteral', 'BooleanLiteral', 'Boolean', 'NullLiteral', 'Null', 'Identifier', 'BinaryExpr', 'Binary', 'BinaryOp', 'Member', 'ArrayLiteral', 'ObjectLiteral', 'Object', 'Match', 'LogicalExpr', 'Logical', 'UnaryExpr', 'Unary', 'TernaryExpr', 'NewExpression', 'SuperCallExpression']);
          if (exprTypes.has(t.type)) {
            return `${pad}${cExpr(t)};`;
          }
          return cStmt(t, indent);
        }
        return `${pad}${cExpr(stmt.action)};`;
      }
      case 'Break':
        return `${pad}break;`;
      case 'Continue':
        return `${pad}continue;`;
      case 'Try':
      case 'TryStmt': {
        const catchClause = stmt.catchClause;
        const finallyBlock = stmt.finallyBlock;
        /**
         * try / catch 体内出现的 `return`，出口必须补跑 finally。
         * 压栈只覆盖**生成这两段体**的时间窗 —— finally 自己的代码在出栈后再生成，
         * 所以 finally 里的 return 只会展开外层的 finally（语义正确）。
         */
        const hasFinally = Array.isArray(finallyBlock) && finallyBlock.length > 0;
        if (hasFinally) activeFinallys.push(finallyBlock);
        const tryBody = (stmt.body || []).map((s: any) => cStmt(s, indent + 1)).join('\n');
        const _tryId = ++_tempIdCounter;
        const depthVar = `_saved_depth_${_tryId}`;
        const hadVar = `_had_exc_${_tryId}`;
        const excVar = `_pending_exc_${_tryId}`;
        /**
         * 修复（2026-11-16）：`try/finally`（**没有 catch**）以前会吞掉异常 ——
         * longjmp 落到本层 else 分支，那里什么都不做，执行完 finally 就继续往下走，
         * 外层 catch 永远收不到。实测：
         *   try { try { throw "inner" } finally { print("fin") } } catch(e) { print("outer: " + e) }
         * 解释器输出 `fin` + `outer: inner`，CLC 只输出 `fin`。
         * 现在用 _had_exc 记下本层未处理的异常，finally 之后重新抛给外层。
         */
        let code = `${pad}{\n${pad}    int ${depthVar} = sl_catch_depth++;\n${pad}    int ${hadVar} = 0;\n${pad}    char* ${excVar} = 0;\n${pad}    if (setjmp(sl_catch_buf[${depthVar}]) == 0) {\n${tryBody}\n${pad}    } else {\n`;
        if (catchClause) {
          const catchParam = catchClause.param || 'e';
          /**
           * catch 绑定的是**抛出值的字符串形式**（见运行时 sl_exception_val）。
           * 必须同时做两件事：
           *   ① 声明成 `char*`（以前是 `long long`，与 sl_exception_val 的 char* 冲突）；
           *   ② **把名字登记进 stringVars** —— 只改声明不改登记的话，
           *      `exprType(e)` 仍返回 `long long`，块内对 `e` 的字符串操作会生成整数访问。
           * 实测这是全语料 build-fail 的最大单一来源（约 54%）。
           */
          stringVars.add(catchParam);
          integerVars.delete(catchParam);
          const catchBody = (catchClause.body || []).map((s: any) => cStmt(s, indent + 2)).join('\n');
          code += `${pad}        char* sl_${catchParam} = sl_exception_val;\n${catchBody}\n`;
        } else {
          // 没有 catch：先把异常存起来，finally 执行完再决定抛给谁。
          code += `${pad}        ${hadVar} = 1; ${excVar} = sl_exception_val;\n`;
        }
        code += `${pad}    }\n${pad}    sl_catch_depth = ${depthVar};\n`;
        if (hasFinally) activeFinallys.pop();
        if (finallyBlock && finallyBlock.length > 0) {
          const finallyCode = finallyBlock.map((s: any) => cStmt(s, indent + 1)).join('\n');
          code += `${finallyCode}\n`;
        }
        if (!catchClause) {
          code += `${pad}    if (${hadVar}) { if (${depthVar} <= 0) { fprintf(stderr, "Runtime Error: %s\\n", ${excVar} ? ${excVar} : ""); exit(1); } sl_exception_val = ${excVar}; longjmp(sl_catch_buf[${depthVar} - 1], 1); }\n`;
        }
        code += `${pad}}`;
        return code;
      }
      case 'Throw':
      case 'ThrowStmt': {
        const val = cExpr(stmt.value);
        /**
         * 异常值在运行时存的是**字符串形式**（`char* sl_exception_val`），
         * 所以这里要按抛出值的实际类型装箱再转字符串。
         * 以前直接 `sl_exception_val = ${val};` —— 抛字符串时就是
         * `char*` 赋给 `long long`，gcc 报 `makes integer from pointer`。
         */
        const vt = exprType(stmt.value);
        const boxed =
          vt === 'char*' ? `sl_str(${val})` :
          vt === 'SlArray*' ? `sl_box_arr(${val})` :
          vt === 'SlMap*' ? `sl_map(${val})` :
          vt === 'double' ? `sl_dbl(${val})` :
          (vt.startsWith('Sl') && vt.endsWith('*')) ? `sl_ptr((void*)(${val}))` :
          `sl_int(${val})`;
        /**
         * 修复（2026-11-16）：`sl_catch_depth == 0` 时原来照样
         * `longjmp(sl_catch_buf[-1], 1)` —— 越界访问 jmp_buf 数组，实测**段错误**
         * （exit 139，stderr 只有 shell 的 "Segmentation fault"）。
         * ROADMAP 里写的"未捕获时写 stderr + exit(1)"其实一直没实现。
         * 现在按解释器同样的文案 `Runtime Error: <值>` 退出。
         */
        const _throwId = ++_tempIdCounter;
        const excLocal = `_ex_${_throwId}`;
        return `${pad}{ char* ${excLocal} = strdup(sl_to_str(${boxed}));
${pad}  if (sl_catch_depth <= 0) { fprintf(stderr, "Runtime Error: %s\\n", ${excLocal}); exit(1); }
${pad}  sl_exception_val = ${excLocal}; longjmp(sl_catch_buf[sl_catch_depth - 1], 1); }`;
      }
      case 'Switch':
      case 'SwitchStmt': {
        const switchExpr = stmt.expression || stmt.discriminant;
        const switchType = exprType(switchExpr);
        const expr = cExpr(switchExpr);
        const cases = stmt.cases || [];
        if (switchType === 'char*' || switchType === 'double' || switchType === 'SlArray*' || switchType === 'SlMap*') {
          let code = '';
          const matchVar = `_sw_${++_tempIdCounter}`;
          code += `${pad}{ ${switchType} ${matchVar} = ${expr};\n`;
          for (const c of cases) {
            const caseVal = cExpr(c.value);
            const caseBody = (c.body || []).map((s: any) => cStmt(s, indent + 1)).join('\n');
            if (switchType === 'char*') {
              code += `${pad}    if (sl_str_eq(${matchVar}, ${caseVal})) {\n${caseBody}\n${pad}    }\n`;
            } else if (switchType === 'double') {
              code += `${pad}    if (${matchVar} == ${caseVal}) {\n${caseBody}\n${pad}    }\n`;
            } else {
              code += `${pad}    if (${matchVar} == ${caseVal}) {\n${caseBody}\n${pad}    }\n`;
            }
          }
          const defaultCase = stmt.defaultCase;
          if (defaultCase && (Array.isArray(defaultCase) ? defaultCase.length > 0 : defaultCase?.body)) {
            const defaultBody = (Array.isArray(defaultCase) ? defaultCase : defaultCase.body || []).map((s: any) => cStmt(s, indent + 1)).join('\n');
            code += `${pad}    else {\n${defaultBody}\n${pad}    }\n`;
          }
          code += `${pad}}`;
          return code;
        }
        let code = `${pad}switch (${expr}) {\n`;
        for (const c of cases) {
          const caseVal = cExpr(c.value);
          const caseBody = (c.body || []).map((s: any) => cStmt(s, indent + 1)).join('\n');
          code += `${pad}    case ${caseVal}:\n${caseBody}\n${pad}        break;\n`;
        }
        const defaultCase = stmt.defaultCase;
        if (defaultCase && (Array.isArray(defaultCase) ? defaultCase.length > 0 : defaultCase?.body)) {
          const defaultBody = (Array.isArray(defaultCase) ? defaultCase : defaultCase.body || []).map((s: any) => cStmt(s, indent + 1)).join('\n');
          code += `${pad}    default:\n${defaultBody}\n${pad}        break;\n`;
        }
        code += `${pad}}`;
        return code;
      }
      case 'MacroDef': {
        const mName = stmt.name || 'macro';
        const mParams = stmt.params || [];
        const mBody = stmt.body || [];
        const mParamDecls = mParams.map((p: string) => `long long sl_${p}`);
        const { locals: mLocals, initExprs: mInitExprs } = collectLocalVars(mBody, mParams, new Set());
        const mLocalVarDecls: string[] = [];
        for (const vname of mLocals) {
          if (mParams.includes(vname)) continue;
          const init = mInitExprs.get(vname);
          const et = init ? exprType(init) : 'long long';
          const vt: string = et === 'char*' ? 'char*' : et === 'SlArray*' ? 'SlArray*' : et === 'SlMap*' ? 'SlMap*' : et === 'SlClosure' ? 'SlClosure' : et === 'SlClosure2' ? 'SlClosure2' : et === 'double' ? 'double' : 'long long';
          const isSimple = init && (init.type === 'NumberLiteral' || init.type === 'Number' ||
                           init.type === 'BooleanLiteral' || init.type === 'Boolean' ||
                           init.type === 'NullLiteral' || init.type === 'Null');
          if (isSimple) {
            mLocalVarDecls.push(`    ${vt} sl_${vname} = ${cExpr(init)};`);
          } else if (vt === 'SlClosure' || vt === 'SlClosure2') {
            mLocalVarDecls.push(`    ${vt} sl_${vname};`);
          } else {
            mLocalVarDecls.push(`    ${vt} sl_${vname} = 0;`);
          }
        }
        const mVarDeclCode = mLocalVarDecls.length > 0 ? mLocalVarDecls.join('\n') + '\n' : '';
        const savedFuncName = currentFuncName;
        const savedFuncParams = currentFuncParams;
        currentFuncName = `macro_${mName}`;
        currentFuncParams = mParams;
        const mBodyCode = mBody.map((s: any) => cStmt(s, 1)).join('\n');
        currentFuncName = savedFuncName;
        currentFuncParams = savedFuncParams;
        const mHasReturn = mBody.some((s: any) => s.type === 'Return' || s.type === 'ReturnStatement');
        if (mHasReturn) {
          funcDefs.push(`static long long sl_macro_${mName}(${mParamDecls.join(', ')}) {\n${mVarDeclCode}${mBodyCode}\n    return 0;\n}`);
        } else {
          funcDefs.push(`static void sl_macro_${mName}(${mParamDecls.join(', ')}) {\n${mVarDeclCode}${mBodyCode}\n}`);
        }
        macroDefs.set(mName, { params: mParams, hasReturn: mHasReturn });
        return '';
      }
      case 'ProcMacroDef':
        clcWarnings.push(`ProcMacroDef '${stmt.name}' not supported in CLC; procedural macros require AST-level code execution`);
        return '';
      default: {
        const line = stmt.line || '?';
        const hint = CLC_STMT_UNSUPPORTED_HINTS[stmt.type] || 'this feature is not yet implemented in the C backend';
        clcWarnings.push(`cStmt: unsupported statement type '${stmt.type}' at line ${line}: ${hint}`);
        return '';
      }
    }
  }

  const clcTopStatements = fuseConsecutiveForInRangeLoops(program.statements.slice());
  for (const stmt of clcTopStatements) {
    const code = cStmt(stmt, 1);
    if (code) topStmts.push(code);
  }

  // Gather effectively-const globals from varDecls (simple number-literals).
  const topConstPending = new Map<string, string>();
  {
    const seen = new Map<string, number>();
    for (const vd of varDecls) {
      // Match: "long long sl_W = 640;" or "int sl_H = 480;"
      const m = vd.match(/^(long long|int|double|char\*?) sl_(\w+) = (-?\d+);$/);
      if (m) {
        seen.set(m[2], (seen.get(m[2]) || 0) + 1);
        topConstPending.set(m[2], m[3]);
      }
    }
    const knownMutable = new Set(['frame','collisions','instFps','smoothFps',
      'lastPerfMs','nowMs','dtm','inst','diag','fpsMin','fpsMax','fpsSum',
      'fpsSamples','benchRngState','ep','sh','result',
      'i','j','k','r','x','y','cx','cy','cr','dx','dy','d2','md','sx','sy',
      'xx','yy','px','py','bb','gg','rr','gstep','idx','fn','n','val']);
    for (const name of new Set(topConstPending.keys())) {
      if (knownMutable.has(name) || (seen.get(name) || 0) > 1 || !topLocals.has(name)) {
        topConstPending.delete(name);
      }
    }
    clcWarnings.push(`CONST: pending=${topConstPending.size} vdCount=${varDecls.length}`);
  }

  if (options.parallel && topStmts.length > 1) {
    const isParallelEntry = (s: string) =>
      s.includes('#pragma omp parallel for') ||
      (s.match(/^\s*#pragma omp parallel\b/) && !s.includes('#pragma omp parallel for'));
    const extractParallelInfo = (s: string) => {
      const reductions: string[] = [];
      let ifClause = '';
      const pragmaLine = s.split('\n').find((l: string) => l.includes('#pragma omp parallel'));
      if (pragmaLine) {
        const redMatch = pragmaLine.match(/reduction\(([^)]+)\)/);
        if (redMatch) {
          for (const r of redMatch[1].split(',')) {
            const trimmed = r.trim();
            if (!reductions.includes(trimmed)) reductions.push(trimmed);
          }
        }
        const ifMatch = pragmaLine.match(/if\(([^)]+)\)/);
        if (ifMatch) ifClause = ifMatch[1];
      }
      let innerContent: string;
      if (s.includes('#pragma omp parallel for')) {
        innerContent = s
          .replace(/#pragma omp parallel for\s*/, '')
          .replace(/reduction\([^)]+\)\s*/g, '')
          .replace(/if\([^)]+\)\s*/g, '')
          .trim();
        return { type: 'parallel-for' as const, reductions, ifClause, innerContent };
      }
      const lines = s.split('\n');
      let braceCount = 0;
      let startIdx = -1;
      let endIdx = -1;
      for (let li = 0; li < lines.length; li++) {
        for (const ch of lines[li]) {
          if (ch === '{') { braceCount++; if (startIdx === -1) startIdx = li; }
          if (ch === '}') { braceCount--; if (braceCount === 0) { endIdx = li; break; } }
        }
        if (endIdx !== -1) break;
      }
      if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx + 1) {
        const innerLines = lines.slice(startIdx + 1, endIdx);
        innerContent = innerLines.join('\n').replace(/^    /gm, '');
        return { type: 'parallel-region' as const, reductions, ifClause, innerContent };
      }
      return null;
    };
    const merged: string[] = [];
    let i = 0;
    while (i < topStmts.length) {
      const stmt = topStmts[i];
      if (isParallelEntry(stmt)) {
        const group: string[] = [stmt];
        let j = i + 1;
        while (j < topStmts.length && isParallelEntry(topStmts[j])) {
          group.push(topStmts[j]);
          j++;
        }
        if (group.length >= 2) {
          const allInfo = group.map(extractParallelInfo).filter((x): x is NonNullable<typeof x> => x !== null);
          if (allInfo.length === group.length) {
            const reductions: string[] = [];
            let ifClause = '';
            for (const info of allInfo) {
              for (const r of info.reductions) {
                if (!reductions.includes(r)) reductions.push(r);
              }
              if (!ifClause && info.ifClause) ifClause = info.ifClause;
            }
            const mergedPragma = '#pragma omp parallel' +
              (reductions.length > 0 ? ` reduction(${reductions.join(',')})` : '') +
              (ifClause ? ` if(${ifClause})` : '');
            merged.push(mergedPragma);
            merged.push('    {');
            for (let g = 0; g < allInfo.length; g++) {
              const info = allInfo[g];
              const isLast = g === allInfo.length - 1;
              const encSuffix = allInfo.length > 1 ? `_enc${g}` : '_enc';
              if (info.type === 'parallel-for') {
                const ompFor = isLast ? '        #pragma omp for' : '        #pragma omp for nowait';
                const indentedLoop = info.innerContent.split('\n').map((l: string) => '        ' + l).join('\n');
                merged.push(ompFor);
                merged.push(indentedLoop);
              } else {
                const innerLines = info.innerContent.split('\n');
                for (let li = 0; li < innerLines.length; li++) {
                  let line = innerLines[li];
                  if (allInfo.length > 1) {
                    line = line.replace(/\b_enc\b/g, encSuffix);
                  }
                  if (line.trim() === '#pragma omp for' || line.trim() === `#pragma omp for`) {
                    if (!isLast && !line.includes('nowait')) {
                      line = line.replace('#pragma omp for', '#pragma omp for nowait');
                    }
                  }
                  merged.push('        ' + line);
                }
              }
            }
            merged.push('    }');
            i = j;
            continue;
          }
        }
      }
      merged.push(stmt);
      i++;
    }
    topStmts.length = 0;
    topStmts.push(...merged);
  }

  const hasPrint = program.statements.some((s: any) => {
    if (s.type === 'Action' && s.target?.type === 'Call') {
      const callee = s.target.callee;
      return callee?.name === 'print' || callee === 'print';
    }
    return false;
  });
  const hasResult = topLocals.has('result') && !hasPrint;
  const needsRuntime = arrayVars.size > 0 || stringVars.size > 0 ||
    program.statements.some((s: any) => {
      const src = JSON.stringify(s);
      if (src.includes('"ArrayLiteral"') || src.includes('"Member"') || src.includes('"TextLiteral"') || src.includes('"StringLiteral"')) return true;
      const builtinNames = ['len','push','pop','shift','map','filter','reduce','range','rangeRev','reverse','sort','indexOf','includes','join','slice','concat','unique','find','findIndex','every','some','forEach','flat','fill','sum','avg','upper','lower','trim','replace','substring','split','charAt','startsWith','endsWith','repeat','strIndexOf','strIncludes','strLen','toString','str','num','type','typeof','keys','values','has','min','max','clamp'];
      for (const bn of builtinNames) { if (src.includes(`"${bn}"`)) return true; }
      return false;
    });

  const globalVarDecls: string[] = [];
  const globalVarInits: string[] = [];
  const localVarInMain: string[] = [];
  const needsGlobal = new Set<string>();
  for (const n of funcReferencedTopVars) needsGlobal.add(n);
  for (const n of capturedTopVars) needsGlobal.add(n);
  for (const vd of varDecls) {
    const trimmed = vd.trim();
    const isFuncCall = /^(sl_map_set|sl_arr_push|sl_arr_set|printf|sl_str_append)\b/.test(trimmed);
    if (isFuncCall) {
      globalVarInits.push('    ' + trimmed);
      continue;
    }
    const eqIdx = vd.indexOf('=');
    if (eqIdx >= 0) {
      const declPart = vd.substring(0, eqIdx).trim();
      const initPart = vd.substring(eqIdx + 1).trim();
      const typeEnd = declPart.indexOf(' sl_');
      const varName = typeEnd >= 0 ? declPart.substring(typeEnd + 1) : '';
      const isSimpleType = /^(long long|double|int|char|Sl\w+\*)\b/.test(declPart);
      if (varName && isSimpleType && !needsGlobal.has(varName.replace(/^sl_/, ''))) {
        localVarInMain.push('    ' + vd + ';');
      } else if (typeEnd >= 0) {
        globalVarDecls.push(declPart + ';');
        globalVarInits.push('    ' + varName + ' = ' + initPart + ';');
      } else {
        globalVarDecls.push(vd + ';');
      }
    } else {
      globalVarDecls.push(vd + ';');
    }
  }

  // Apply const promotion: rewrite globalVarDecls and remove assignments from topStmts
  if (topConstPending.size > 0) {
    /**
     * 判断某全局在给定代码里是否被**再次写入**。
     *
     * ⚠️ 原实现只看 `sl_x = …`，**漏了自增/自减与复合赋值** ——
     * 于是「初始化一次、之后只 `counter++`」的全局被误提升为 `const`，
     * 生成 `const long long sl_counter = 0;` 紧跟 `sl_counter++;`，
     * gcc 报 `increment of read-only variable 'sl_counter'`。
     * 实测 `tests/seed/basic/retry_pattern.seed`（此前一直误判为可编译）。
     */
    const isReassigned = (code: string, name: string, initVal: string): boolean => {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\bsl_${esc}\\s*=\\s*(?!${initVal};).`).test(code)) return true;
      // 自增/自减/复合赋值：一定是写入，且没有"初始化"歧义。
      if (new RegExp(`\\bsl_${esc}\\s*(?:\\+\\+|--|[-+*/%&|^]=|<<=|>>=)`).test(code)) return true;
      return false;
    };
    // Second pass: remove any variable that gets reassigned in topStmts
    for (const stmt of topStmts) {
      for (const name of new Set(topConstPending.keys())) {
        if (isReassigned(stmt, name, topConstPending.get(name)!)) topConstPending.delete(name);
      }
    }
    // Also check function bodies for reassignment
    const allFuncCode = funcDefs.join('\n');
    for (const name of new Set(topConstPending.keys())) {
      if (isReassigned(allFuncCode, name, topConstPending.get(name)!)) topConstPending.delete(name);
    }
    /**
     * **被闭包按引用捕获的顶层变量绝不能提成 const。**
     *
     * 闭包捕获顶层的写法是在 ctx 里存指针（`.s = &sl_s`），闭包体里写入被改写成
     * `(*_c->s) += …` —— 上面的文本扫描只看 `sl_s = …` / `sl_s++`，看不见这种写。
     * 于是 `s = 0` 被误判成"初始化一次后不再变"，生成
     *   const long long sl_s = 0;              // 写保护
     *   SlCtx _ctx; _ctx.s = &sl_s;            // 取到 const 指针
     * 运行时闭包一写就崩（实测 clo1：exit != 0，stdout 全空）。
     */
    for (const name of capturedTopVars) topConstPending.delete(name);
    clcWarnings.push(`CONST: promoted ${topConstPending.size} globals to const`);
    for (const [name, val] of topConstPending) {
      const ctype = varType(name);
      for (let i = 0; i < globalVarDecls.length; i++) {
        const vd = globalVarDecls[i];
        if (vd.match(new RegExp(`^(const )?${ctype.replace(/\*/g, '\\*')} sl_${name};`))) {
          globalVarDecls[i] = `const ${ctype} sl_${name} = ${val};`;
          break;
        }
      }
      for (let i = globalVarInits.length - 1; i >= 0; i--) {
        if (globalVarInits[i].match(new RegExp(`sl_${name} =`))) {
          globalVarInits.splice(i, 1);
        }
      }
    }
    // Remove promoted assignments from topStmts (handles merged lines from parallel opt)
    for (let i = topStmts.length - 1; i >= 0; i--) {
      let line = topStmts[i];
      for (const [name] of topConstPending) {
        line = line.replace(new RegExp(`sl_${name}\\s*=\\s*-?\\d+;;`, 'g'), '').replace(/[ \t]{2,}/g, ' ').trim();
      }
      if (line.length === 0) {
        topStmts.splice(i, 1);
      } else {
        topStmts[i] = '    ' + line;
      }
    }
  }

  const topVarTypes = new Map<string, string>();
  for (const v of topLocals) {
    topVarTypes.set(v, varType(v));
  }

  const clcWinGui = options.clcSubsystem === 'windows';
  const mainEntryOpen = clcWinGui
    ? 'int sl_user_main(int argc, char* argv[]) {'
    : 'int main(int argc, char* argv[]) {';

  const cCode = [
    clcWarnings.length > 0 ? `/* CLC WARNINGS:\n${clcWarnings.map(w => ` *   ${w}`).join('\n')}\n */` : '',
    acaeDiag.length > 0 ? `/* ACAE diagnostics (compile-time):\n${acaeDiag.map(d => ` *   ${d}`).join('\n')}\n */` : '',
    clcWinGui
      ? '/* CLC Win32 GUI: sl_win32_rt.c; win32.pollEvents/perfMillis/envInt/setWindowTitle/setWindowTitleFmt/setWindowTitleStats/present/setPixel/width/height/clear/fillSpan/fillRect/fillCircle/drawText/drawInt/clusterBegin/clusterAddSpan/clusterAddRect/clusterAddCircle/clusterFlush/isKeyDown/mouseX/mouseY/isMouseDown/mouseWheel/regSubKeyCount/regSubKeyAt/regGetString/regDeleteKey/regDeleteValue/shellExec/VK_* */'
      : '',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    needsRuntime ? '#include <stdint.h>' : '',
    '#include <math.h>',
    '#include <time.h>',
    '#include <sys/stat.h>',
    options.parallel ? '#include <omp.h>' : '',
    options.gpu ? '#define SL_GPU' : '',
    options.cuda ? '#define SL_CUDA' : '',
    '#ifdef _WIN32',
    '#include <direct.h>',
    clcWinGui ? '#include <stdint.h>' : '',
    clcWinGui ? 'void sl_win32_present(void);' : '',
    clcWinGui ? 'uint32_t *sl_win32_pixel_buffer(int *out_w, int *out_h);' : '',
    clcWinGui ? 'int sl_win32_poll_events(void);' : '',
    clcWinGui ? 'long long sl_win32_perf_millis(void);' : '',
    clcWinGui ? 'long long sl_win32_env_int(const char *key, long long default_val);' : '',
    clcWinGui
      ? 'void sl_win32_set_window_title_stats(long long n, long long fps, long long coll, long long diag, long long fr);'
      : '',
    /**
     * `win32.setWindowTitle` / `setWindowTitleFmt` 的声明曾漏在这张表里。
     * 后果：生成的 C 调用未声明函数，gcc 14+ 默认把
     * `implicit declaration of function` 当**错误**，于是整个编译失败 ——
     * 而 CLC 的 `cl → gcc → clang → tcc` 回退链会把该错误**静默吞掉**
     * （见 cli_clc_native.ts），表现为"编译不出原生二进制"却没有任何诊断。
     */
    clcWinGui ? 'void sl_win32_set_window_title_utf8(const char *utf8);' : '',
    clcWinGui
      ? 'void sl_win32_set_window_title_fmt(const char *fmt, long long a, long long b, long long c, long long d, long long e);'
      : '',
    clcWinGui ? 'void sl_win32_clear(uint32_t color);' : '',
    clcWinGui ? 'void sl_win32_fill_span(int x, int y, int w, uint32_t color);' : '',
    clcWinGui ? 'void sl_win32_fill_rect(int x, int y, int w, int h, uint32_t color);' : '',
    clcWinGui ? 'void sl_win32_fill_circle(int cx, int cy, int r, uint32_t color);' : '',
    clcWinGui ? 'void sl_win32_draw_text(int x, int y, uint32_t color, const char *text);' : '',
    clcWinGui ? 'void sl_win32_draw_int(int x, int y, uint32_t color, long long value);' : '',
    clcWinGui ? 'extern uint32_t *sl_win32_fb_pixels;' : '',
    clcWinGui ? 'extern int sl_win32_fb_w;' : '',
    clcWinGui ? 'extern int sl_win32_fb_h;' : '',
    clcWinGui ? 'static inline void sl_win32_set_pixel_unsafe(int x, int y, uint32_t c) { sl_win32_fb_pixels[y * (unsigned)sl_win32_fb_w + x] = c; }' : '',
    clcWinGui ? 'void sl_cluster_begin(void);' : '',
    clcWinGui ? 'void sl_cluster_begin_direct(void);' : '',
    clcWinGui ? 'void sl_cluster_add_span(int y, int x_start, int x_end, uint32_t color);' : '',
    clcWinGui ? 'void sl_cluster_add_rect(int x, int y, int w, int h, uint32_t color);' : '',
    clcWinGui ? 'void sl_cluster_add_circle(int cx, int cy, int r, uint32_t color);' : '',
    clcWinGui ? 'void sl_cluster_flush(void);' : '',
    clcWinGui ? 'void sl_dirty_begin(void);' : '',
    clcWinGui ? 'void sl_dirty_end(void);' : '',
    clcWinGui ? 'void sl_win32_clear_dirty(uint32_t color);' : '',
    clcWinGui ? 'int sl_win32_is_key_down(int vk);' : '',
    clcWinGui ? 'int sl_win32_mouse_x(void);' : '',
    clcWinGui ? 'int sl_win32_mouse_y(void);' : '',
    clcWinGui ? 'int sl_win32_is_mouse_down(int button);' : '',
    clcWinGui ? 'int sl_win32_mouse_wheel(void);' : '',
    clcWinGui ? '#define SL_VK_LEFT    0x25' : '',
    clcWinGui ? '#define SL_VK_UP      0x26' : '',
    clcWinGui ? '#define SL_VK_RIGHT   0x27' : '',
    clcWinGui ? '#define SL_VK_DOWN    0x28' : '',
    clcWinGui ? '#define SL_VK_SPACE   0x20' : '',
    clcWinGui ? '#define SL_VK_RETURN  0x0D' : '',
    clcWinGui ? '#define SL_VK_ESCAPE  0x1B' : '',
    clcWinGui ? '#define SL_VK_TAB     0x09' : '',
    clcWinGui ? '#define SL_VK_SHIFT   0x10' : '',
    clcWinGui ? '#define SL_VK_CONTROL 0x11' : '',
    clcWinGui ? '#define SL_VK_MENU    0x12' : '',
    clcWinGui ? '#define SL_VK_BACK    0x08' : '',
    clcWinGui ? '#define SL_VK_DELETE  0x2E' : '',
    clcWinGui ? '#define SL_VK_A       0x41' : '',
    clcWinGui ? '#define SL_VK_B       0x42' : '',
    clcWinGui ? '#define SL_VK_C       0x43' : '',
    clcWinGui ? '#define SL_VK_D       0x44' : '',
    clcWinGui ? '#define SL_VK_E       0x45' : '',
    clcWinGui ? '#define SL_VK_F       0x46' : '',
    clcWinGui ? '#define SL_VK_G       0x47' : '',
    clcWinGui ? '#define SL_VK_H       0x48' : '',
    clcWinGui ? '#define SL_VK_I       0x49' : '',
    clcWinGui ? '#define SL_VK_J       0x4A' : '',
    clcWinGui ? '#define SL_VK_K       0x4B' : '',
    clcWinGui ? '#define SL_VK_L       0x4C' : '',
    clcWinGui ? '#define SL_VK_M       0x4D' : '',
    clcWinGui ? '#define SL_VK_N       0x4E' : '',
    clcWinGui ? '#define SL_VK_O       0x4F' : '',
    clcWinGui ? '#define SL_VK_P       0x50' : '',
    clcWinGui ? '#define SL_VK_Q       0x51' : '',
    clcWinGui ? '#define SL_VK_R       0x52' : '',
    clcWinGui ? '#define SL_VK_S       0x53' : '',
    clcWinGui ? '#define SL_VK_T       0x54' : '',
    clcWinGui ? '#define SL_VK_U       0x55' : '',
    clcWinGui ? '#define SL_VK_V       0x56' : '',
    clcWinGui ? '#define SL_VK_W       0x57' : '',
    clcWinGui ? '#define SL_VK_X       0x58' : '',
    clcWinGui ? '#define SL_VK_Y       0x59' : '',
    clcWinGui ? '#define SL_VK_Z       0x5A' : '',
    clcWinGui ? '#define SL_VK_0       0x30' : '',
    clcWinGui ? '#define SL_VK_1       0x31' : '',
    clcWinGui ? '#define SL_VK_2       0x32' : '',
    clcWinGui ? '#define SL_VK_3       0x33' : '',
    clcWinGui ? '#define SL_VK_4       0x34' : '',
    clcWinGui ? '#define SL_VK_5       0x35' : '',
    clcWinGui ? '#define SL_VK_6       0x36' : '',
    clcWinGui ? '#define SL_VK_7       0x37' : '',
    clcWinGui ? '#define SL_VK_8       0x38' : '',
    clcWinGui ? '#define SL_VK_9       0x39' : '',
    '#endif',
    needsRuntime ? SL_RUNTIME : '',
    '',
    ...classStructDefs,
    '',
    ...globalVarDecls.map(v => v),
    '',
    ...funcDefs.map((fd: string) => {
      const m = fd.match(/^(static\s+inline\s+)?((?:const\s+)?(?:unsigned\s+)?(?:long\s+long|long long|SlMap\*|SlArray\*|SlSet\*|SlClosure2?|char\*|double|void|int|long|float|bool|_Bool)\s+)sl_(\w+)\s*\(([^)]*)\)\s*\{/);
      if (m) {
        const prefix = m[1] || '';
        const retType = m[2].trim();
        const fname = m[3];
        const params = m[4];
        return `${prefix}${retType} sl_${fname}(${params});`;
      }
      return '';
    }).filter(Boolean),
    '',
    ...funcDefs,
    '',
    mainEntryOpen,
    ...localVarInMain,
    ...globalVarInits,
    ...topStmts,
    hasResult ? (() => {
      /**
       * 自动打印 `result`（`tests/seed` 的 `// EXPECT:` 约定，见 hasResult 的说明）。
       *
       * ⚠️ 格式必须**按 result 的实际类型**选 —— 原来硬编码 `%lld`，
       * 于是字符串 result 被当整数打印，输出一个垃圾地址值
       * （实测 `tests/seed/basic/error_finally.seed` 打出 `2268109333280`）。
       * 规则与 `print()` 的格式化保持一致。
       */
      const rt = varType('result');
      if (rt === 'char*') return '    printf("%s\\n", sl_result);';
      if (rt === 'double') return '    printf("%.10g\\n", (double)(sl_result));';
      if (rt === 'SlArray*') return '    printf("%s\\n", sl_json_stringify_arr(sl_result));';
      if (rt === 'SlMap*') return '    printf("%s\\n", sl_json_stringify(sl_result));';
      return '    printf("%lld\\n", (long long)sl_result);';
    })() : '',
    genCleanup(topVarTypes),
    '    return 0;',
    '}'
  ].filter(Boolean).join('\n');

  /**
   * 诊断出口：把当前这版推断的结论导出成 JSON。
   *
   * 用途：`tools/clc-solver-compare.js` 拿它跟新的约束求解器逐项对比，
   * 在**不改动生成代码**的前提下先量化"新解算器跟旧逻辑差多少、差在哪"。
   * 只在设置环境变量时写文件，正常编译零开销。
   */
  if (process.env.SEED_CLC_DUMP_TYPES) {
    try {
      const path = require('path');
      const fsDump = require('fs');
      const dir = process.env.SEED_CLC_DUMP_TYPES;
      fsDump.mkdirSync(dir, { recursive: true });
      const paramTypesObj: Record<string, string[]> = {};
      for (const [k, v] of funcParamTypes) paramTypesObj[k] = v;

      /**
       * 同时跑一次新的约束求解器，把它的结论放进同一个 JSON。
       *
       * 这样对比工具一次就能拿到"旧逻辑结论"和"新解算器结论"两侧，
       * 便于在**不改动生成代码**的前提下量化差异。
       */
      let solver: any = null;
      try {
        const r = solveTypes({ program, builtinArgTypes: BUILTIN_ARG_TYPES, builtinReturnTypes: BUILTIN_RETURN_TYPES });
        solver = {
          paramTypes: Object.fromEntries(r.paramTypes),
          returnTypes: Object.fromEntries(r.returnTypes),
          varTypes: Object.fromEntries(r.varTypes),
          arrayElemTypes: Object.fromEntries(r.arrayElemTypes),
          stats: r.stats,
        };
      } catch (e) {
        solver = { error: String((e as Error)?.message || e) };
      }

      const dump = {
        source: path.basename(options.sourcePath || 'unknown'),
        paramTypes: paramTypesObj,
        returnTypes: Object.fromEntries(funcReturnTypes),
        stringVars: [...stringVars],
        arrayVars: [...arrayVars],
        objectVars: [...objectVars],
        setVars: [...setVars],
        floatVars: [...floatVars],
        instanceVars: Object.fromEntries(instanceVars),
        arrayElementTypes: Object.fromEntries(arrayElementTypes),
        solver,
      };
      fsDump.writeFileSync(path.join(dir, (options.dumpKey || 'anon') + '.json'), JSON.stringify(dump, null, 1));
    } catch { /* 诊断出口，失败不影响编译 */ }
  }

  const clcStrict = Boolean(options.clcStrict) || process.env.SEED_CLC_STRICT === '1';
  if (clcStrict && clcWarnings.length > 0) {
    for (const w of clcWarnings) {
      process.stderr.write(`[CLC WARNING] ${w}\n`);
    }
    throw new ClcCompileError([...clcWarnings]);
  }
  if (clcWarnings.length > 0) {
    for (const w of clcWarnings) {
      process.stderr.write(`[CLC WARNING] ${w}\n`);
    }
  }
  /**
   * 类型推断落点报告（`SEED_CLC_TYPE_TRACE=1`）。
   *
   * 按命中次数降序 —— 次数最多的那几类就是"改一处能修一大片"的着力点。
   * 这份清单是**修类型推断的输入**，不是错误：很多落点是良性的
   * （比如本来就没有更具体信息的参数），要靠人工甄别。
   */
  if (process.env.SEED_CLC_TYPE_TRACE && typeHoles.size > 0) {
    const rows = [...typeHoles.entries()]
      .map(([k, n]) => {
        const [kind, detail] = k.split('\t');
        return { kind, detail, n };
      })
      .sort((a, b) => b.n - a.n);
    const total = rows.reduce((s, r) => s + r.n, 0);
    process.stderr.write(`\n[CLC TYPE-TRACE] 类型推断未命中 ${total} 次，${rows.length} 种：\n`);
    for (const r of rows.slice(0, 40)) {
      process.stderr.write(`  ${String(r.n).padStart(5)}  ${r.kind.padEnd(22)} ${r.detail}\n`);
    }
    if (rows.length > 40) process.stderr.write(`  … 另有 ${rows.length - 40} 种\n`);
  }
  if (acaeDiag.length > 0) {
    for (const d of acaeDiag) {
      process.stderr.write(`[ACAE] ${d}\n`);
    }
  }

  return cCode;
}

/** Host V8 JIT: unset or SEED_HOST_JIT=1 keeps TurboFan tiers; SEED_HOST_JIT=0 re-execs with --jitless.
 *  Legacy: SEED_ALLOW_JIT_OUTSIDE_VM=1 forces host JIT even if SEED_HOST_JIT=0.
 *  Own interpreter JIT: SEED_INTERP_JIT (default on; SEED_INTERP_JIT=0 off).
 */
function applyHostJitProfile(): void {
  const argv = process.argv.slice(2);
  if (argv.includes('--vm')) return;
  if (process.execArgv.includes('--jitless')) return;

  const hostJitOff = process.env.SEED_HOST_JIT === '0';
  const legacyHostJitOn = process.env.SEED_ALLOW_JIT_OUTSIDE_VM === '1';
  if (!hostJitOff || legacyHostJitOn) return;

  const childExecArgv = [...process.execArgv];
  if (!childExecArgv.includes('--jitless')) childExecArgv.push('--jitless');
  const spawnArgs = childExecArgv.concat(process.argv.slice(1));
  const r = spawnSync(process.execPath, spawnArgs, { stdio: 'inherit', env: process.env });
  process.exit(typeof r.status === 'number' ? r.status : 1);
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.startRepl) {
    void startRepl();
    return;
  }
  if (parsed.startDebugger) {
    const { createDebugREPL } = require('./core/debugger');
    createDebugREPL();
    return;
  }

  const { mode, filePath, evalCode, options } = parsed;

  if (options.watch && filePath) {
    watchFile(filePath, mode, options);
    return;
  }

  if (evalCode) {
    await runEval(evalCode, options);
    return;
  }

  if (!filePath) {
    printUsage();
    return;
  }

  const seedPath = filePath;

  const readSourceOrExit = (): string => {
    if (!fs.existsSync(seedPath)) {
      console.error(`Error: File not found: ${seedPath}`);
      process.exit(1);
    }
    return fs.readFileSync(seedPath, 'utf-8');
  };

  const outPath = (fallback: string): string =>
    typeof options.output === 'string' && options.output.length > 0 ? options.output : fallback;

  if (options.compile) {
    const source = readSourceOrExit();
    const compileOpts: Record<string, unknown> = { ...options };
    if (compileOpts.sourceMap && compileOpts.minify) {
      console.warn(
        '[seedlang] --source-map disables --minify so emitted JS lines align with the source map.'
      );
      compileOpts.minify = false;
    }
    const jsCode = compileToJS(source, compileOpts);
    const outputPath = outPath(seedPath.replace(/\.seed$/, '.js'));
    const outDir = path.dirname(outputPath);
    if (outDir && outDir !== '.') {
      fs.mkdirSync(outDir, { recursive: true });
    }
    const jsBasename = path.basename(outputPath);
    const seedBasename = path.basename(seedPath);
    let outJs = jsCode;
    if (compileOpts.sourceMap) {
      const mapBasename = `${jsBasename}.map`;
      const mapJson = buildSeedCompileSourceMap({
        generatedJs: jsCode,
        seedSource: source,
        seedFileBasename: seedBasename,
        outJsBasename: jsBasename,
      });
      fs.writeFileSync(`${outputPath}.map`, mapJson, 'utf-8');
      outJs = appendSourceMappingUrl(jsCode, mapBasename);
    }
    fs.writeFileSync(outputPath, outJs, 'utf-8');
    console.log(`\nCompiled: ${seedPath} -> ${outputPath}`);
    console.log(`   Size: ${(outJs.length / 1024).toFixed(1)}KB`);
    if (compileOpts.sourceMap) {
      console.log(`   Source map: ${outputPath}.map`);
    }
    return;
  }

  if (options.compileC) {
    const source = readSourceOrExit();
    let cCode: string;
    try {
      cCode = compileToC(source, { ...options, sourcePath: seedPath });
    } catch (e: any) {
      const clcErr =
        e instanceof ClcCompileError
          ? e
          : e && e.name === 'ClcCompileError' && typeof e.exitCode === 'number'
            ? (e as ClcCompileError)
            : null;
      if (clcErr) {
        console.error(String(clcErr.message || clcErr));
        process.exit(clcErr.exitCode);
      }
      console.error(`CLC: ${e?.message || e}`);
      process.exit(1);
    }
    const outputPath = outPath(seedPath.replace(/\.seed$/, '.c'));
    fs.writeFileSync(outputPath, cCode);
    console.log(`\nCompiled: ${seedPath} -> ${outputPath}`);
    console.log(`   Size: ${(cCode.length / 1024).toFixed(1)}KB`);
    const warnMatch = cCode.match(/CLC WARNINGS:\n([\s\S]*?)\*\//);
    if (warnMatch) {
      const warnings = warnMatch[1].replace(/ \*   /g, '  ').trim().split('\n');
      console.log(`   Warnings (${warnings.length}):`);
      for (const w of warnings) console.log(`     ${w.trim()}`);
    }
    const acaeMatch = cCode.match(/ACAE diagnostics \(compile-time\):\n([\s\S]*?)\*\//);
    if (acaeMatch) {
      const lines = acaeMatch[1].replace(/ \*   /g, '  ').trim().split('\n');
      console.log(`   ACAE (${lines.length}):`);
      for (const ln of lines) console.log(`     ${ln.trim()}`);
    }
    const exePath = outputPath.replace(/\.c$/, '.exe');
    runClcNativeCompile(outputPath, exePath, options);
    return;
  }

  if (options.format) {
    const source = readSourceOrExit();
    const formatted = formatCode(source);
    const outputPath = outPath(seedPath);
    fs.writeFileSync(outputPath, formatted);
    console.log(`\nFormatted: ${outputPath}`);
    return;
  }

  if (options.lint) {
    const source = readSourceOrExit();
    const result = lintCode(source);

    console.log('\nLint Results\n');

    if (result.errors.length > 0) {
      console.log('  Errors:');
      result.errors.forEach((e: any) => {
        console.log(`     Line ${e.line}: ${e.message}`);
      });
    }

    if (result.warnings.length > 0) {
      console.log(`  Warnings (${result.warnings.length}):`);
      result.warnings.forEach((w: any) => {
        console.log(`     Line ${w.line}: ${w.message}`);
      });
    }

    if (result.errors.length === 0 && result.warnings.length === 0) {
      console.log('  No issues found!');
    }

    console.log(`\nStatistics:`);
    console.log(`   Lines: ${result.stats.lines}`);
    console.log(`   Statements: ${result.stats.statements}`);
    console.log(`   Functions: ${result.stats.functions}`);
    return;
  }

  if (options.stats) {
    const source = readSourceOrExit();
    showStats(source);
    return;
  }

  if (options.time) {
    const start = Date.now();
    await runFile(filePath, mode, options);
    const elapsed = Date.now() - start;
    console.log(`\nExecution time: ${elapsed}ms`);
    return;
  }

  await runFile(filePath, mode, options);
}

if (require.main === module) {
  applyHostJitProfile();
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
