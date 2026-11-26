#!/usr/bin/env node

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { parse } from './core/parser';
import { validateProgram } from './core/validator';
import { expandMacrosInProgram } from './core/macro_expand';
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
import { scanClcBoundary } from './cli/clc_boundary';
import { desugarTopLevel } from './cli/clc_desugar';
import { emitCuda, ClcCudaError } from './clc_cuda';
export { getClcUnsupportedBoundary };
import { compileToJS, findMemoizableFunctions } from './cli/js_compiler';
import { appendSourceMappingUrl, buildSeedCompileSourceMap } from './cli/seed_source_map';

/**
 * **数字字面量在 CLC 里必须按 `double` 处理吗**（2026-11-24）。
 *
 * 判据三条，缺一不可：
 *  1. 值本身不是整数（`1.5`）—— 原判据；
 *  2. 源码写了小数点（`2.0`）—— 原判据，保留"显式浮点"意图；
 *  3. **值超出 `Number.MAX_SAFE_INTEGER`**（`1e20`、`123456789012345678`）——
 *     新增。JS 里它们本来就是 double（`String(1e20)` 是 21 位定点），
 *     按 `long long` 生成会写成一个 21 位的 C 整型常量再强转：
 *     `(long long)(100000000000000000000)` 是未定义行为，实测打印出垃圾。
 *
 * 三条都查的另一个原因：`exprType` 有好几份拷贝（表达式 / 字段证据 / 数组
 * 元素类型），任何一份漏了新判据都会两边推成不同类型 → 生成的 C 编不过。
 */
function numberLiteralIsDouble(e: any): boolean {
  if (!e || typeof e.value !== 'number') return false;
  if (!Number.isInteger(e.value)) return true;
  if (typeof e.raw === 'string' && e.raw.includes('.')) return true;
  return !Number.isSafeInteger(e.value);
}

/**
 * `null` / `undefined` 字面量。
 *
 * 它们的 `exprType` 是 `long long`（为了参与数值运算时不必特判），于是
 * `print(null)` 会被写成 `printf("%lld", 0)` —— 解释器打的是 `null`。
 * 打印与容器装箱两处必须先认出字面量本身，不能只看静态类型。
 */
function isNullLiteralExpr(e: any): boolean {
  return !!e && (e.type === 'NullLiteral' || e.type === 'Null');
}

/**
 * **含 try（setjmp/longjmp）的函数降到 -O0。**
 *
 * GCC 在 -O2/-O3 下对本项目生成的“巨型 main + setjmp/longjmp”会偶发产出
 * 错误代码：`tests/features/extended-features.seed` 在 -O3 下约一半运行次数
 * 于 ntdll 的上下文恢复/展开代码里 0xC0000005（-O0 稳定通过，-O1/-O2/-O3
 * 均复现）。这是编译器层面的问题，与生成语义无关；把**真正包含 setjmp 的
 * 函数**单独降级即可稳定规避，其余函数仍保持 -O3（及 ACAE 优化）。
 *
 * 判据直接看函数体是否出现 `setjmp(` —— 该串只可能由 Try 代码生成产生。
 */
function clcNoOptAttr(code: string): string {
  return code.includes('setjmp(') ? '__attribute__((optimize("O0"))) ' : '';
}

/**
 * 把**字符串字面量之外**的连续空格/制表符合并成一个空格。
 *
 * 之前这里直接用 `/[ \t]{2,}/g` 折叠整行 —— 会把字符串字面量里的前导空白
 * 一并压掉：`print("       SeedLang…")` 生成 C 时变成 1 个空格，CLC 输出
 * 与解释器不一致（extended-features 标题行）。折叠只用于整理删掉常量赋值后
 * 的残留空白，必须跳过 `"…"` / `'…'`。
 */
function collapseSpacesOutsideStrings(line: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < line.length) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < line.length) { out += line[i + 1]; i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; i++; continue; }
    if (ch === ' ' || ch === '\t') {
      let j = i;
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
      out += (j - i) >= 2 ? ' ' : line.slice(i, j);
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** ACAE: pairwise `a==b && b==c` — never emit C's wrong `encoding==encoding==…`. */
function acaeArraysShareEncodingExpr(uniqueArrs: string[]): string {
  if (uniqueArrs.length <= 1) return '1';
  const a0 = `sl_${uniqueArrs[0]}->encoding`;
  return uniqueArrs.slice(1).map(a => `${a0} == sl_${a}->encoding`).join(' && ');
}

/** Replace `sl_arr_set_int(sl_arr, idx, val)` for one array; val may contain nested `()`. */
function acaeRewriteSlArrSetIntForArray(code: string, arr: string, enc: 'i32' | 'i64', cachedLen = false): string {
  const prefix = `sl_arr_set_int(sl_${arr},`;
  const field = enc === 'i32' ? 'i32' : 'i64';
  const cast = enc === 'i32' ? '' : '(long long)';
  const access = enc === 'i32' ? `_sl_r_${arr}` : `sl_${arr}->${field}`;
  const useCachedLen = enc === 'i32' && cachedLen;
  const lenExpr = useCachedLen ? `_sl_n_${arr}` : `sl_${arr}->len`;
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
    /**
     * **越界写要扩 len**（2026-11-23）：解释器 / VM 对非负整数下标的稀疏写是
     * 「扩长度、空洞补 null」，裸写成 `_sl_r_x[i] = v` 只在 `i < len` 时成立。
     * 循环里第一次落到 `i == len`（空数组上边写边长）时若不扩，len 永远不动、
     * 后续 `len(a)` 全错。
     *
     * 索引先落到临时量：它会在守卫与两条分支里各用一次，原表达式可能带副作用
     * （`a[f()] = 1`）。i32 分支的冷路径**不做编码升级**——升级会让缓存的
     * `_sl_r_x` 指向已释放的缓冲区（见 `sl_arr_extend_i32` 的注释）。
     */
    const idxTmp = `_oi_${arr}`;
    const inRange = `(unsigned long long)${idxTmp} < (unsigned long long)${lenExpr}`;
    const store = `${access}[${idxTmp}] = ${cast}(${valExpr});`;
    /** 扩 len 之后必须同步刷新缓存的 `_sl_n_*`（否则后续读守卫按旧长度判界）。 */
    const lenRefresh = useCachedLen ? ` _sl_n_${arr} = sl_${arr}->len;` : '';
    const cold = enc === 'i32'
      ? `sl_arr_extend_i32(sl_${arr}, ${idxTmp}); _sl_r_${arr} = sl_${arr}->i32;${lenRefresh} if (${inRange}) ${store}`
      : `sl_arr_set_i64_at(sl_${arr}, ${idxTmp}, ${cast}(${valExpr}));`;
    out += `{ long long ${idxTmp} = (long long)(${indexExpr}); if (${inRange}) ${store} else { ${cold} } }`;
    p = valueEnd + 1;
    while (p < code.length && /\s/.test(code[p])) p++;
    if (p < code.length && code[p] === ';') p++;
    i = p;
  }
  return out;
}

/**
 * Rewrite `sl_arr_get(sl_${arr}, <index>)` to a **guarded** direct read.
 *
 * 早先是裸读 `_sl_r_a[i]`（连越界检查都没有）：实测 `while i < 3 { v = a[i-1] }`
 * 在 `i == 0` 时读 `_sl_r_a[-1]`（堆外），解释器 80 / CLC 30。
 * 现在走 `sl_arr_get_i32_at(_sl_r_a, sl_a->len, i)` —— 热路径仍只有一次
 * unsigned 比较（比 `sl_arr_get` 少读 `encoding`），越界/负索引落冷路径。
 *
 * Index may contain nested `()` (e.g. casts); a naive `[^)]+` regex truncates those and leaves boxed gets.
 */
function acaeRewriteSlArrGetForArray(code: string, arr: string, enc: 'i32' | 'i64', cachedLen = false): string {
  const field = enc === 'i32' ? 'i32' : 'i64';
  const helper = enc === 'i32' ? 'sl_arr_get_i32_at' : 'sl_arr_get_i64_at';
  const ptrArg = enc === 'i32' ? `_sl_r_${arr}` : `sl_${arr}->${field}`;
  const lenArg = (enc === 'i32' && cachedLen) ? `_sl_n_${arr}` : `sl_${arr}->len`;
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
    /**
     * **纯循环变量下标保持裸读，含算术的下标走守卫**（2026-11-24 取舍）。
     *
     * 守卫是 `sl_arr_get_i32_at(_sl_r_a, _sl_n_a, i)` —— 热路径多一次 unsigned 比较。
     * O(n²) 内层循环里每对元素 7 次读、4.5M 对 = 3100 万次比较，实测把粒子碰撞
     * 从 4.2ms 推回 9.7ms（**2.3x**），寄存器压力也翻倍（5 数组 × ptr+len = 10 个活跃值）。
     *
     * 因此：`a[i]` / `a[_si_j]` 这类**纯循环变量**下标维持裸读（越界=循环条件本身写错，
     * 属程序逻辑 bug，不是这里的语义缺口）；`a[i-1]` / `a[i+1]` / `a[f(i)]` 这类
     * **含算术/函数的下标**才是容易无意越界的那类（实测 `while i < 3 { v = a[i-1] }`
     * 在 i==0 读堆外），一律走守卫。`SEED_CLC_ACAE_GUARD=all` 可强制全守卫（排查用）。
     */
    const pureLoopIdx = /^(?:sl_|_si_|_)\w+$/.test(indexExpr);
    if (process.env.SEED_CLC_ACAE_GUARD === '0' || (pureLoopIdx && process.env.SEED_CLC_ACAE_GUARD !== 'all')) {
      out += (enc === 'i32' ? `_sl_r_${arr}` : `sl_${arr}->${field}`) + `[${indexExpr}]`;
    } else {
      out += `${helper}(${ptrArg}, ${lenArg}, (long long)(${indexExpr}))`;
    }
    p = indexEnd + 1;
    i = p;
  }
  return out;
}

function acaeBodyWithDirectGetsSets(bodyCode: string, uniqueArrs: string[], enc: 'i32' | 'i64', cachedLen = false): string {
  let c = bodyCode;
  for (const arr of uniqueArrs) {
    c = acaeRewriteSlArrGetForArray(c, arr, enc, cachedLen);
  }
  for (const arr of uniqueArrs) {
    c = acaeRewriteSlArrSetIntForArray(c, arr, enc, cachedLen);
  }
  if (enc === 'i32') {
    c = c.replace(/\bsl_(\w+) \* sl_(\w+)\b/g, 'sl_$1 * sl_$2');
  }
  return c;
}

function acaeI32RestrictDecls(uniqueArrs: string[], withLen = false): string {
  return uniqueArrs.map(a => `int * __restrict__ _sl_r_${a} = sl_${a}->i32;`
    + (withLen ? ` int _sl_n_${a} = sl_${a}->len;` : '')).join(' ');
}

/**
 * **i32 快路径缓存了 `int*`，所以每个 `sl_arr_ensure` 之后必须刷新一次。**
 *
 * 循环体的 `x[i] = v` 生成成 `{ sl_arr_ensure(sl_x, i+1); sl_arr_set_int(sl_x, i, v); }`。
 * `sl_arr_ensure` 在 `cap < need` 时 `realloc`——缓冲区可能搬走，循环外取的
 * `_sl_r_x` 立刻变成悬垂指针，之后每一次直读直写都是堆越界（静默错值或 0xC0000375）。
 *
 * ensure 之后补一句 `_sl_r_x = sl_x->i32;`：一次已缓存行的 load，且 realloc 分支
 * 本身极冷（只在首次越过 cap 时走）。
 *
 * i64 分支不缓存指针（每次 `sl_x->i64[...]`），无需此步。
 */
function acaeRefreshI32AfterEnsure(code: string, arr: string): string {
  const prefix = `sl_arr_ensure(sl_${arr},`;
  const refresh = ` _sl_r_${arr} = sl_${arr}->i32;`;
  let out = '';
  let i = 0;
  while (i < code.length) {
    const at = code.indexOf(prefix, i);
    if (at === -1) {
      out += code.slice(i);
      break;
    }
    let p = at + prefix.length;
    let depth = 0;
    let close = -1;
    for (; p < code.length; p++) {
      const ch = code[p];
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (depth === 0) {
          close = p;
          break;
        }
        depth--;
      }
    }
    if (close < 0) {
      out += code.slice(i);
      break;
    }
    p = close + 1;
    while (p < code.length && (code[p] === ' ' || code[p] === '\t')) p++;
    if (code[p] === ';') {
      out += code.slice(i, p + 1) + refresh;
      i = p + 1;
    } else {
      /* 不是语句形态（理论上不该出现）：原样保留，宁可慢也不能插错位置 */
      out += code.slice(i, close + 1);
      i = close + 1;
    }
  }
  return out;
}

/**
 * **ACAE 只对"循环期间指针不变"的数组做编码共享与直连读写。**
 *
 * 循环体内被重新赋值的数组（`em = moveToward(...)` 后读 `em[0]`）不满足前提：
 *   - 编码共享表达式 `sl_mobs->encoding == sl_em->encoding` 在第一次迭代时
 *     读的是**尚未赋值**的全局 `sl_em`（NULL）→ 0xC0000005；
 *   - 即使非空，重新赋值后编码也可能变化（`sl_arr_from_ints` 给 I64），
 *     早先取的 `_sl_r_em = sl_em->i32` 就会按错误编码解读数据。
 * 实测 clc_reliability_dungeon 的 mobs 追击循环。
 */
function acaeStableArrays(uniqueArrs: string[], bodyCode: string): string[] {
  return uniqueArrs.filter((a) => {
    const re = new RegExp(`\\bsl_${a}\\s*=(?!=)`);
    const reInc = new RegExp(`\\bsl_${a}\\s*(\\+\\+|--|\\+=|-=)`);
    return !re.test(bodyCode) && !reInc.test(bodyCode);
  });
}

/**
 * **极端值闸门**：`a[i] = <超出 int32 的字面量>` 的循环不做 set 剥离。
 *
 * i32 快路径把存储写成 `_sl_r_a[i] = v`（int 槽位）；而 `sl_arr_set_int` 的真语义是
 * 「存不下就升级编码到 I64」。于是 `dist[i] = 1000000000000` 在快路径里会被截断成
 * 垃圾值，而老代码里数组会整体升级、值保持不变 —— 静默错值，必须拦住。
 *
 * 只认字面量（含 `(long long)` 强转 / 外层括号）。由表达式算出来的超范围值仍可能漏网，
 * 这一点写在文档里：i32 快路径的隐含前提是「循环内写入保持 int32 范围」，
 * 与 `acaeI32ShadowVars` 的 int 影子是同一个前提。
 */
function acaeHasWideIntStoreLiteral(bodyCode: string): boolean {
  const needle = 'sl_arr_set_int(';
  let i = 0;
  while ((i = bodyCode.indexOf(needle, i)) !== -1) {
    let p = i + needle.length;
    let depth = 0;
    const args: string[] = [];
    let argStart = p;
    let closed = -1;
    for (; p < bodyCode.length; p++) {
      const ch = bodyCode[p];
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (depth === 0) {
          args.push(bodyCode.slice(argStart, p));
          closed = p;
          break;
        }
        depth--;
      } else if (ch === ',' && depth === 0) {
        args.push(bodyCode.slice(argStart, p));
        argStart = p + 1;
      }
    }
    i = closed >= 0 ? closed + 1 : p + 1;
    if (args.length !== 3) continue;
    let value = args[2].trim();
    let prev = '';
    while (prev !== value) {
      prev = value;
      value = value.replace(/^\(\s*long long\s*\)\s*/, '');
      if (/^\([^()]*\)$/.test(value)) value = value.slice(1, -1).trim();
    }
    if (!/^-?\d+$/.test(value)) continue;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n > 2147483647 || n < -2147483648) return true;
  }
  return false;
}

/**
 * **嵌套函数互相引用（互递归）时的前向引用回填。**
 *
 * Seed 里嵌套 `fn` 是声明提升的：
 *
 *     fn parseExpression(tokens) {
 *         fn parseTerm() { … parseFactor() … }   // 引用后面才定义的 parseFactor
 *         fn parseFactor() { … }
 *     }
 *
 * CLC 把嵌套 `fn` 编成"按源码顺序赋值闭包变量"。构造 `parseTerm` 时读到的
 * `sl_parseFactor` 还是未初始化值，ctx 字段拷进去就是垃圾指针，一调用即
 * 0xC0000005。互递归成环，任何拓扑序都排不出来。
 *
 * 这里的修补：把"构造时尚未赋值的兄弟闭包捕获"记为 pending，等兄弟变量
 * 真正赋值后立刻回填对应 ctx 字段（按值拷贝，无悬垂/逃逸问题）。
 */
interface ClosureCtxFixup { trigger: string; code: string; }
const closureBodyFrames: Array<{ declared: Set<string>; assigned: Set<string>; pending: ClosureCtxFixup[]; byRefScalars: Set<string> }> = [];

/**
 * **闭包形参的动态影子**（名 → 栈上 `SlValue` 变量名）。
 *
 * `type(x)` / `len(x)` 这类内置必须看**运行时 tag**，不能被静态推断
 * （`len(x)` ⇒ SlArray*）误导：`minLength(3)` 返回的闭包既可能收到字符串
 * 也可能收到数字。`compileClosure` 会为每个形参额外绑定
 * `SlValue _pv_<name> = *(SlValue*)slot;`，这两个内置在形参上改用它。
 */
const closureSlotFrames: Array<Map<string, string>> = [];

/**
 * **按值语义捕获的"外层局部变量"名集合**（当前正在生成 body 的那个闭包）。
 *
 * 这类捕获在 CLC 里是"每个闭包一份 ctx 拷贝"，对它的**重新绑定**不会传播到
 * 兄弟闭包（`order = newOrder` / `heap = slice(...)`）。语言语义（VM / 解释器）
 * 是共享 cell：赋值后所有闭包都看到新内容。生成 `x = <数组表达式>` 时在这里
 * 取到名字，就改成"就地替换内容"（`sl_arr_copy_into`），保持同一个数组对象。
 */
let currentValueCapturedLocals: Set<string> | null = null;

function beginClosureFrame(declared: Set<string>, byRefScalars: Set<string> = new Set<string>()): void {
  closureBodyFrames.push({ declared, assigned: new Set(), pending: [], byRefScalars });
}

function endClosureFrame(): void {
  closureBodyFrames.pop();
}

/** 当前（最内层）函数体作用域里，`v` 是已声明但尚未赋值的嵌套闭包吗？ */
/** 当前（最内层）函数体作用域里，`v` 是否按引用捕获（见 `computeByRefCapturedScalars`）。 */
function currentFrameByRefScalar(v: string): boolean {
  const f = closureBodyFrames[closureBodyFrames.length - 1];
  return !!f && f.byRefScalars.has(v);
}

function isForwardLocalClosureName(v: string): boolean {
  const f = closureBodyFrames[closureBodyFrames.length - 1];
  return !!f && f.declared.has(v) && !f.assigned.has(v);
}

/**
 * **返回表达式里是否含指定名字的调用**（含嵌套在运算里的形态，如 `q(…) + q(…)`）。
 *
 * 闭包返回类型分析期还查不到自递归调用的结论，递归分支会给出 `SlValue`，
 * 把整个闭包染成混合返回（调用点按堆指针取数 → 垃圾值）。自调用不作为
 * 动态证据（hell_suite_4 的 segTree.query）。
 */
function mentionsSelfCall(node: any, name: string): boolean {
  if (!node || typeof node !== 'object' || !name) return false;
  if (Array.isArray(node)) return node.some((x) => mentionsSelfCall(x, name));
  /* 嵌套函数体是**另一个作用域**（稍后才执行），里面的同名调用不算本次返回的自递归。 */
  if (node.type === 'Function' || node.type === 'Arrow' || node.type === 'ArrowFunction'
      || node.type === 'FunctionDef') return false;
  if ((node.type === 'Call' || node.type === 'FunctionCall')
      && (node.callee?.name === name || (typeof node.callee === 'string' && node.callee === name))) return true;
  for (const k of Object.keys(node)) {
    if (k === 'type') continue;
    const v = (node as any)[k];
    if (v && typeof v === 'object' && mentionsSelfCall(v, name)) return true;
  }
  return false;
}

function registerClosureCtxFixup(trigger: string, code: string): void {
  const f = closureBodyFrames[closureBodyFrames.length - 1];
  if (f) f.pending.push({ trigger, code });
}

/** 标记 `trigger` 已赋值，并返回需要紧跟在赋值语句后的回填代码。 */
function flushClosureCtxFixups(trigger: string): string {
  const f = closureBodyFrames[closureBodyFrames.length - 1];
  if (!f) return '';
  f.assigned.add(trigger);
  const hit = f.pending.filter((fx) => fx.trigger === trigger);
  if (hit.length === 0) return '';
  f.pending = f.pending.filter((fx) => fx.trigger !== trigger);
  return '\n' + hit.map((fx) => fx.code).join('\n');
}

function acaeI32ShadowVars(bodyCode: string, arrayVarNames?: Set<string>, isNonScalar?: (n: string) => boolean): string {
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
    if (isNonScalar && isNonScalar(name)) continue;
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
  /**
   * ACAE 直读已经是 `sl_arr_get_i32_at(_sl_r_a, sl_a->len, (long long)(sl_i))` 的函数形态
   * （2026-11-24 起带越界守卫，不再是 `_sl_r_a[sl_i]` 的裸下标），
   * 下标里的循环变量仍要做 int 影子。
   */
  const idxRe = /sl_arr_get_i(?:32|64)_at\(\s*[^,]+,\s*[^,]+,\s*\(long long\)\(sl_(\w+)\)\s*\)/g;
  let im: RegExpExecArray | null;
  while ((im = idxRe.exec(bodyCode)) !== null) {
    const name = im[1];
    if (/^_(px|py|pc)$/.test(name)) continue;
    if (/^(frame|W|H|BGSTEP|MAXF|FIXED_PARTICLE_N|STOP_AT_FRAMES|PIXEL_HUD|diag|smoothFps|lastPerfMs|nowMs|dtm|inst)$/.test(name)) continue;
    if (arrayVarNames && arrayVarNames.has(name)) continue;
    if (isNonScalar && isNonScalar(name)) continue;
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

export function expandImports(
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

/**
 * **`import "x" as m` 的别名收集（CLC 用）**。
 *
 * 解释器把别名绑成一个命名空间对象（`executeImport`），VM 的 `IMPORT` 也给模块对象；
 * 而 CLC 是**编译期内联**，模块顶层名字直接进全局，没有命名空间这一层。
 * 于是 `m.f()` 生成 `sl_unknown(...)`、`m.NAME` 生成未声明的 `sl_m`（两份报错都来自这里）。
 * 由于 CLC 的模块导出本来就是**平铺**的，别名等价于"去掉前缀"：把 `m.x` 重写成 `x`。
 */
function collectImportAliases(node: any, into: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) collectImportAliases(n, into);
    return;
  }
  if (node.type === 'Import' && typeof node.alias === 'string' && node.alias) {
    into.add(node.alias);
  }
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
    const v = (node as any)[k];
    if (v && typeof v === 'object') collectImportAliases(v, into);
  }
}

function rewriteImportAliases(node: any, aliases: Set<string>): any {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = rewriteImportAliases(node[i], aliases);
    return node;
  }
  if (!node || typeof node !== 'object') return node;
  if (node.type === 'Member' && !node.computed
      && node.object?.type === 'Identifier' && aliases.has(node.object.name)) {
    const prop = typeof node.property === 'string' ? node.property : (node.property?.name || '');
    if (prop) return { type: 'Identifier', name: prop, line: node.line } as any;
  }
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
    const v = (node as any)[k];
    if (v && typeof v === 'object') (node as any)[k] = rewriteImportAliases(v, aliases);
  }
  return node;
}

/**
 * **async/await 的 CLC 降级（保留 Promise 语义）。**
 *
 *   async fn f(...) {...}  →  fn f(...) {...}   （名称记入 `asyncFns`）
 *   await <expr>           →  sl_await(<expr>)  （取值；拒绝走 sl_throw）
 *
 * 调用一个 `asyncFns` 里的函数时，调用点把返回值包成
 * `sl_promise_resolve(<返回值>)`，因此 `await f()` / `Promise.all([...])`
 * 都能拿到 Promise 值。CLC 的 Promise 目前是**立即结算**模型；pending +
 * 调度器仍未实现（见 notes/clc-gap-audit.md §57）。
 */
function lowerAsyncAwait(node: any, asyncFns: Set<string>): any {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = lowerAsyncAwait(node[i], asyncFns);
    return node;
  }
  if (!node || typeof node !== 'object') return node;
  if (node.type === 'AsyncFunctionDef') {
    node.type = 'FunctionDef';
    if (node.name) asyncFns.add(node.name);
    node.body = lowerAsyncAwait(node.body, asyncFns);
    return node;
  }
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
    const v = node[k];
    if (v && typeof v === 'object') node[k] = lowerAsyncAwait(v, asyncFns);
  }
  return node;
}

export function compileToC(source: string, options: any = {}): string {
  const program = parse(source, options.sourcePath);
  /**
   * **`import ... as m` 的别名**要在 `expandImports` 之前收集 —— 它会把 `Import`
   * 节点整个消掉，之后再也看不到别名。
   */
  const importAliases = new Set<string>();
  collectImportAliases(program, importAliases);
  // Resolve `import` statements by inlining the referenced files' top-level definitions.
  expandImports(program, options.sourcePath);
  if (importAliases.size > 0) rewriteImportAliases(program, importAliases);
  /**
   * **宏展开**（与解释器 / VM 共用 `core/macro_expand`）。
   *
   * 不展开时 CLC 的 codegen 只能给 `MacroCall` 生成占位函数
   * `(sl_macro_x(args), 0)` —— 宏调用**恒得 0** 的静默错值。
   * 放在 `expandImports` 之后：被 import 进来的宏也要能展开。
   */
  program.statements = expandMacrosInProgram(program).statements;
  /**
   * 与解释器 / VM 共享的上下文校验。`yield` 交给 CLC 自己的能力边界扫描
   * （它需要给出 `SL_NEED_CORO` 与协程写法提示），这里只拦 return / break / continue。
   */
  const ctxIssues = validateProgram(program).filter(i => i.kind !== 'yield-outside-function');
  if (ctxIssues.length > 0) {
    throw new ClcCompileError(ctxIssues.slice(0, 8).map(i => i.message));
  }
  /**
   * **async/await 降级**（必须在 `desugarTopLevel` 之前：嵌套 `async fn` 也要走）。
   * `asyncFns` 记录异步函数名，供调用点包 Promise、`await` 生成 `sl_await`。
   */
  const asyncFns = new Set<string>();
  program.statements = program.statements.map((s: any) => lowerAsyncAwait(s, asyncFns));
  /**
   * **协程（`coro`）**：把 `coro f(...) {...}` 归一成普通函数（保留 `coro` 名单），
   * 由运行时用 Windows Fiber 实现真正的挂起/恢复：
   *
   *   coro f(a) { yield 1 }   →   SlValue f(a) { sl_coro_yield(1); }
   *   c = f(1)                →   c = sl_coro_make(__coro_wrap_f, (SlValue[]){…}, n)
   *   coroutine.resume(c)     →   sl_coro_resume(c)
   *
   * `yield` 之所以能"停在这里再继续"，靠的是 fiber 自己的栈；C 代码本身
   * 只是一条普通语句。见 tools/clc/sl_runtime.h 的 `SL_NEED_CORO` 段。
   */
  const coroFns = new Set<string>();
  const lowerCoroutines = (node: any): any => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) node[i] = lowerCoroutines(node[i]);
      return node;
    }
    if (!node || typeof node !== 'object') return node;
    if (node.type === 'CoroutineDef') {
      coroFns.add(node.name);
      node.type = 'FunctionDef';
      node.body = lowerCoroutines(node.body);
      return node;
    }
    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
      const v = node[k];
      if (v && typeof v === 'object') node[k] = lowerCoroutines(v);
    }
    return node;
  };
  program.statements = program.statements.map((s: any) => lowerCoroutines(s));
  /**
   * **自动协程（规范 §7.6）**：普通具名函数体里出现 `yield` 时，与 `coro`
   * 同样处理（VM 的 Fiber 行为；解释器同规则）。只扫顶层函数声明 ——
   * 闭包 / 方法 / 嵌套函数里的 `yield` 不参与自动检测（CLC 本就不支持嵌套函数）。
   */
  const bodyHasYield = (body: any): boolean => {
    let found = false;
    const walk = (n: any): void => {
      if (found || !n || typeof n !== 'object') return;
      if (Array.isArray(n)) { for (const item of n) walk(item); return; }
      const t = n.type;
      if (t === 'Yield' || t === 'YieldExpression' || t === 'YieldStmt') { found = true; return; }
      if (t === 'FunctionDef' || t === 'CoroutineDef' || t === 'AsyncFunctionDef'
          || t === 'FunctionExpression' || t === 'ArrowFunction' || t === 'Closure'
          || t === 'ClassDef' || t === 'MethodDef') return;
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const v = n[k];
        if (v && typeof v === 'object') walk(v);
      }
    };
    walk(body);
    return found;
  };
  for (const s0 of (program.statements as any[])) {
    const s: any = s0 && s0.type === 'Action' ? s0.target : s0;
    if (s && s.type === 'FunctionDef' && s.name && bodyHasYield(s.body)) coroFns.add(s.name);
  }
  /**
   * **嵌套 `fn name(...) {...}` 脱糖为闭包变量赋值 `name = fn(...) {...}`。**
   *
   * 实现与语义说明见 `src/cli/clc_desugar.ts`。LSP 诊断复用同一个函数扫同一份
   * 脱糖后的 AST，否则会在编辑器里误报「CLC 不支持嵌套函数定义」。
   */
  program.statements = desugarTopLevel(program.statements);
  /**
   * **用户标识符与运行时 C 符号同名时改名**。
   *
   * `dbl = (x) => x * 2` 会生成 `SlClosure sl_dbl;`，与运行时的
   * `static inline SlValue sl_dbl(double)` 冲突（gcc：'sl_dbl' redeclared
   * as different kind of symbol，extended-features.seed）。
   *
   * 只处理**不是内置调用**的保留后缀（`int`/`str`/`map`/`set` 等仍是内置，
   * 变量同名时语义是遮蔽内置，不能改名）。改名在脱糖之后进行：
   * 嵌套 `fn` 已变成 `name = fn(...)`，名字作为赋值目标会一并覆盖。
   * 对象字面量键与成员属性名是数据，保持不变。
   */
  const CLC_RUNTIME_COLLIDING_NAMES = new Set([
    'dbl', 'ptr', 'fn', 'arr', 'box_arr', 'box_map', 'closure_ptr',
    'to_int', 'to_dbl', 'to_str', 'to_bool', 'arg_int', 'arg_ptr',
  ]);
  const renameRuntimeCollidingIdentifiers = (node: any): void => {
    if (Array.isArray(node)) {
      for (const item of node) renameRuntimeCollidingIdentifiers(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const rename = (name: any): any =>
      (typeof name === 'string' && CLC_RUNTIME_COLLIDING_NAMES.has(name)) ? `${name}_v` : name;
    if (node.type === 'Identifier') {
      node.name = rename(node.name);
    }
    if (Array.isArray(node.params)) {
      node.params = node.params.map((p: any) => (typeof p === 'string' ? rename(p) : p));
    }
    if (typeof node.variable === 'string') node.variable = rename(node.variable);
    if (node.type === 'VarDecl' && typeof node.name === 'string') node.name = rename(node.name);
    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'name' || k === 'params' || k === 'variable'
          || k === 'line' || k === 'loc' || k === 'range') continue;
      const v = (node as any)[k];
      if (v && typeof v === 'object') renameRuntimeCollidingIdentifiers(v);
    }
  };
  renameRuntimeCollidingIdentifiers(program.statements);
  // 类名与运行时 C 类型冲突的记录见 docs/CLC_ADJUDICATION.md。
  //
  // 运行时已有 `SlSet` / `SlMap` / `SlArray` / `SlValue` / `SlClosure*` 这些 typedef，
  // 用户写 `class Set` 会生成第二份 `typedef ... SlSet;`，gcc 报
  // `conflicting types for 'SlSet'`。所有生成类型名的出口都必须走 clsCName。
  // 声明必须早于 analyzeClassDef 调用（TDZ），所以放在函数入口。
  const CLC_RESERVED_CLASS_STRUCT_NAMES = new Set([
    'Array', 'Closure', 'Closure2', 'Closure3', 'Closure4', 'Closure5', 'Closure6', 'Closure7', 'Closure8',
    'Map', 'Set', 'Value', 'Promise',
  ]);
  function clsCName(className: string): string {
    return CLC_RESERVED_CLASS_STRUCT_NAMES.has(className) ? `SlCls${className}` : `Sl${className}`;
  }
  /**
   * `clsCName` 的逆映射：从生成的 C 结构体名（`SlClsSet`）找回用户类名（`Set`）。
   * 不能简单 `slice(2, -1)` —— 保留名类会带 `Cls` 前缀，反查得到 `ClsSet` 这种
   * 不存在的类名（实测 scn_tuple_set：`Set.union` 里的 `other.items` 因此退化成
   * `sl_map_get(sl_other, "items", …)`）。
   */
  function clsFromCName(cName: string): string | undefined {
    if (classDefs.has(cName) && clsCName(cName) === `Sl${cName}`) return cName;
    for (const cn of classDefs.keys()) {
      if (clsCName(cn) === cName) return cn;
    }
    if (!cName.startsWith('Sl') || !cName.endsWith('*')) return undefined;
    const bare = cName.slice(2, -1);
    if (bare.startsWith('Cls')) {
      const real = bare.slice(3);
      return CLC_RESERVED_CLASS_STRUCT_NAMES.has(real) ? real : bare;
    }
    return bare;
  }
  if (options.verbose) options.acaeDiagnostics = true;
  const clcWarnings: string[] = [];
  /**
   * **作用域冲突提示**（函数里裸赋值同名顶层变量 → 写穿全局）。
   *
   * 三端语义一致（解释器 / VM / CLC 都把"已存在的顶层变量"当全局写），
   * 所以这不是生成错误，但作者很可能以为自己写的是局部变量 —— 实测踩坑：
   * 顶层帧计数器 `f` 与函数内临时量 `f` 同名，函数把全局计数写成了 0.4，
   * `while f < 60` 永不结束；自举编译器的 `tokenize` 也是同一类（`i`）。
   *
   * 只打到 stderr，**不进生成物**（不污染代码生成快照）；`let x = …` 可显式遮蔽。
   */
  const clcScopeNotes = new Set<string>();
  const clcScopeNotesEnabled = process.env.SEED_CLC_SCOPE !== '0';
  /**
   * [2026-11-26] 严格作用域模式：`SEED_CLC_SCOPE_STRICT=1` 或 `options.clcScopeStrict`。
   *
   * 函数里裸赋值同名顶层变量本来就是写穿全局（三端一致），所以此前只提示不报错；
   * 但一旦作者本意是局部临时量，全局被改写会静默毁掉整个程序（实测布料演示里
   * `bi` 与顶层循环同名 → 自碰撞状态被洗掉、布和地面整片消失）。
   * 严格模式下这类冲突直接编译失败；确实要共享全局的赋值，在该行（或上一行）
   * 写 `// clc:global-ok` 显式确认。
   */
  const clcScopeStrict = options.clcScopeStrict === undefined
    ? process.env.SEED_CLC_SCOPE_STRICT !== '0'
    : Boolean(options.clcScopeStrict);
  const srcLines = source.split(/\r?\n/);
  const scopeAcked = (line?: number): boolean => {
    if (typeof line !== 'number') return false;
    return [srcLines[line - 1] || '', srcLines[line - 2] || '']
      .some((l) => l.includes('clc:global-ok'));
  };
  /**
   * **同一个类在不同构造点拿到不同类型**的证据表（2026-11-24）。
   *
   * 字段的 C 类型只能选一个，调用点却可能各说各话：
   *
   *     class P { init(a) { this.a = a } }
   *     P(1)        // 数字
   *     P("x")      // 字符串
   *
   * 这时 gcc 直接拒绝（`sl_P_new` 把 `int` 塞给 `char*` 形参），CLI 的编译器
   * 回退链又会"降级到 tcc 编出一个运行期崩溃的二进制"。静态类型下没法两边
   * 都满足，但**不能让用户对着 gcc 的百行报错猜** —— 这里记证据，编译结束
   * 时给一条指名道姓的 warning。
   */
  const classFieldTypeEvidence = new Map<string, Set<string>>();
  /**
   * **已降级为动态值的类字段**（`类名.字段名`）。
   *
   * 声明提前到 `exprType` 之前：读路径必须先查这张表，否则按字段名/实例记下的
   * 弱证据（`fieldTypeHints` / `objectFields` / `fieldArrayNameHints`）仍是降级前的
   * 类型，会生成 `sl_display_map(SlValue)` 这类类型错配 —— gcc 拒绝后回退 tcc
   * 甚至能编出**静默错值**的二进制（实测：数组字段收映射实参）。
   * 写入发生在两轮构造点推断之后的冲突降级块。
   */
  const upgradedDynamicFields = new Set<string>();
  /**
   * **CLC 后端明确不支持的语法节点**（能力边界）。
   *
   * 这些节点落到 `cExpr` / `cStmt` 的默认分支时，旧行为是"记一条 warning 并
   * 生成 `0` / 空串"——产物能编过，但语义已经错了（静默给错值）。这里单独收集，
   * 编译结束时**统一抛 `ClcCompileError`**，让"不支持"在编译期显式暴露，
   * 而不是等到运行期输出错误结果。与之无关的其它 warning 仍走 `--clc-strict`。
   */
  const clcUnsupported: Array<{ kind: 'expression' | 'statement'; type: string; line: number | string; hint: string }> = [];
  /**
   * **`yield` 只能写在 `coro` 函数体内。**
   *
   * 提前在这里拦截，而不是等到 gcc：普通 `fn` 里的 `yield` 会生成
   * `sl_coro_yield(...)`，而 `SL_NEED_CORO` 只在出现 `coro` 时开启，
   * 产物于是引用一个未定义函数（`implicit declaration of 'sl_coro_yield'`），
   * 用户完全看不出"少写了一个 coro"。
   *
   * 判据是 `coroFns`（`lowerCoroutines` 已把 `CoroutineDef` 归一成 `FunctionDef`，
   * 但名字保留在集合里）。嵌套函数/闭包不继承外层的 coro 身份。
   */
  const strayYields: number[] = [];
  (function scanStrayYields(node: any, inCoro: boolean): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) scanStrayYields(item, inCoro);
      return;
    }
    const n: any = node.type === 'Action' && node.target ? node.target : node;
    if (n.type === 'Yield' || n.type === 'YieldExpression' || n.type === 'YieldStmt') {
      if (!inCoro) strayYields.push(typeof n.line === 'number' ? n.line : -1);
      return;
    }
    if (n.type === 'FunctionDef' || n.type === 'CoroutineDef' || n.type === 'AsyncFunctionDef') {
      scanStrayYields(n.body, coroFns.has(n.name));
      return;
    }
    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
      const v = node[k];
      if (v && typeof v === 'object') scanStrayYields(v, inCoro);
    }
  })(program, false);
  if (strayYields.length > 0) {
    const lines = [...new Set(strayYields.map(l => (l > 0 ? `第 ${l} 行` : '行号未知')))];
    throw new ClcCompileError([
      `CLC 里 yield 只能写在具名函数体内：${lines.slice(0, 8).join(', ')}` +
        `${lines.length > 8 ? ` …共 ${lines.length} 处` : ''}。` +
        '顶层 yield、匿名函数/闭包里的 yield 不会生成协程（SL_NEED_CORO 不开启），产物会引用未定义的 sl_coro_yield。' +
        '请把 yield 放进具名 fn（或 coro f(...) { ... }），并用 coroutine.resume(c) 驱动。',
    ]);
  }
  /**
   * 协程运行时是 Windows Fiber 实现（见 tools/clc/sl_runtime.h 的 `SL_NEED_CORO` 段）。
   * 目标平台在编译期不可知（可能交叉编译），所以只提示，不硬失败。
   */
  if (coroFns.size > 0 && process.platform !== 'win32') {
    clcWarnings.push('CORO: 协程运行时依赖 Windows Fiber；目标平台非 Windows 时，首次创建协程会报错并 exit(1)');
  }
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
  /**
   * **顶层动态变量**：顶层赋值的右值静态类型是 `SlValue`（例如
   * `r1 = validator.validate(...)`，方法返回 bool/字符串混合）。
   * 声明与读点都必须是 `SlValue`，否则结构体与整数互相赋值。
   * 在类/函数类型分析之后统一扫一遍（见 `inferMethodParamTypesFromCalls` 之后）。
   */
  const topDynamicVars = new Set<string>();
  /**
   * **真正的程序顶层变量名**（第四十八轮）：只认**顶层语句**里的赋值目标。
   *
   * `topLocals` / `arrayVars` 等都是**整程序按名字**的集合，函数局部量也在里面
   * （见 `analyzeFunctionTypes` 里 `ownsLocal` 的说明）。闭包捕获判据若直接用它们，
   * 会把「别的函数的同名局部」误当成顶层变量：
   *   fn findCircleNum() { parent = [] }            // 数组
   *   fn createMinHeap() { fn bubbleUp(idx) { parent = floor(...) } }  // 整数
   * 后者被编成「写穿顶层 parent」→ ctx 字段 `SlArray** parent`，
   * `heap[parent]` 生成 `sl_arr_get(heap, parent)`（9 条）。
   */
  const trueTopVars = new Set<string>();
  for (const s0 of ((program.statements || []) as any[])) {
    const st: any = s0 && s0.type === 'Action' ? s0.target : s0;
    if (!st || (st.type !== 'Assignment' && st.type !== 'Assign' && st.type !== 'VarDecl' && st.type !== 'LetDecl')) continue;
    const t0: any = st.target || st.left || (st.name ? { type: 'Identifier', name: st.name } : null);
    if (t0?.type === 'Identifier' && typeof t0.name === 'string') trueTopVars.add(t0.name);
  }
  /**
   * **类名上的"静态字段"按全局变量处理**（第七十九轮）。
   *
   * `Singleton.instance = null` / `if Singleton.instance != null` 是解释器支持的写法；
   * CLC 没有静态字段模型，旧实现把接收者当映射，生成
   * `sl_map_set((SlMap*)(sl_Singleton), …)` —— `sl_Singleton` 未声明
   * （实测 scn_factory_pattern）。这里把 `Class.field` 降成顶层全局 `sl_Class_field`。
   * 收集只扫**顶层赋值**（字段的初次赋值必在顶层，方法内的赋值沿用同一全局）。
   */
  const staticFieldClasses = new Set<string>();
  /** 静态字段降级后的全局变量类型（`Singleton.instance = this` ⇒ `SlSingleton*`）。 */
  const staticFieldTypes = new Map<string, string>();
  /** >0 时丢弃 `return`（用于构造器降级体，见 `new`/`new_into` 的生成处）。 */
  let suppressReturnsInInit = 0;
  {
    const classNames0 = new Set<string>();
    for (const s0 of ((program.statements || []) as any[])) {
      if (s0?.type === 'ClassDef' && s0.name) classNames0.add(s0.name);
    }
    for (const s0 of ((program.statements || []) as any[])) {
      const st: any = s0 && s0.type === 'Action' ? s0.target : s0;
      if (!st || (st.type !== 'Assignment' && st.type !== 'Assign')) continue;
      const t0: any = st.target || st.left;
      if (t0?.type !== 'Member' || t0.computed || t0.object?.type !== 'Identifier') continue;
      if (!classNames0.has(t0.object.name)) continue;
      const pn = typeof t0.property === 'string' ? t0.property : (t0.property?.name || '');
      if (!pn) continue;
      const gname = `${t0.object.name}_${pn}`;
      staticFieldClasses.add(t0.object.name);
      topLocals.add(gname);
      if (st.value || st.right) topInitExprs.set(gname, st.value || st.right);
    }
  }
  const memoizable = options.noMemo ? new Set<string>() : findMemoizableFunctions(program);
  /**
   * **记忆化只对纯函数成立**。`findMemoizableFunctions` 只排除了 print/push 这类
   * 显式副作用调用，不排除"写全局容器"：并查集的 `ufFind(x)` 会路径压缩
   * `ufParent[x] = …`，缓存后结果立即过期（`ufFind(3)` 在 union 之后仍返回旧根，
   * scn_hell_suite_2 的 `ufFind1 == ufFind2`）。这里把写顶层变量/容器的
   * 递归函数从 memoizable 里剔除。
   */
  if (!options.noMemo) {
    const mutatesTop = (fnBody: any): boolean => {
      let bad = false;
      walkAst(fnBody, (n: any) => {
        if (bad) return;
        if (n.type === 'Assignment' || n.type === 'Assign') {
          const t = n.target || n.left;
          if (t?.type === 'Identifier' && t.name && topLocals.has(t.name)) bad = true;
          if (t?.type === 'Member' && t.object?.type === 'Identifier'
              && t.object.name && topLocals.has(t.object.name)) bad = true;
        }
        if (n.type === 'Call' || n.type === 'FunctionCall') {
          const cn = n.callee?.name || '';
          const a0 = (n.arguments || n.args || [])[0];
          if (['push', 'mapSet', 'setAdd', 'pop', 'shift', 'sort', 'reverse'].includes(cn)
              && a0?.type === 'Identifier' && topLocals.has(a0.name)) bad = true;
        }
      });
      return bad;
    };
    for (const s0 of ((program.statements || []) as any[])) {
      if (s0?.type === 'FunctionDef' && s0.name && memoizable.has(s0.name) && mutatesTop(s0.body)) {
        memoizable.delete(s0.name);
      }
    }
  }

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
  const clcBoundary = scanClcBoundary(program);
  /** 1 基行号 → 原文里的 `第 N 行` 片段（AST 没带行号时用 `?`）。 */
  const lineLabel = (line: number | null): string => `第 ${line ?? '?'} 行`;
  const nestedFnNames = [
    ...new Set(clcBoundary.filter(issue => issue.kind === 'nested-fn').map(issue => issue.name))
  ];
  /** `cap(...)` 能力调用：CLC 没有能力注册表，必须显式报错而不是生成未定义符号。 */
  const capCallLines = [
    ...new Set(clcBoundary.filter(issue => issue.kind === 'cap').map(issue => lineLabel(issue.line)))
  ];
  /** 只在解释器 / VM 的 Agent 运行时存在的内置（同名用户函数已在扫描里过滤）。 */
  const agentCallSites = clcBoundary
    .filter(issue => issue.kind === 'agent-builtin' && !issue.declared)
    .map(issue => ({ name: issue.name, line: lineLabel(issue.line) }));
  if (nestedFnNames.length > 0) {
    const uniq = [...new Set(nestedFnNames)];
    throw new ClcCompileError([
      `CLC 不支持嵌套函数定义（fn 写在函数体内）：${uniq.slice(0, 8).join(', ')}` +
        `${uniq.length > 8 ? ` …共 ${uniq.length} 个` : ''}。` +
        '请把 fn 提到顶层 —— 否则调用点会生成未定义的符号，或与内置（如 find）撞名而静默变成数组操作。',
    ]);
  }
  if (capCallLines.length > 0) {
    const uniq = [...new Set(capCallLines)];
    throw new ClcCompileError([
      `CLC 不支持运行时能力调用 cap(...)：${uniq.slice(0, 6).join(', ')}` +
        `${uniq.length > 6 ? ` …共 ${uniq.length} 处` : ''}。` +
        '能力注册目前只在解释器与 VM 可用；CLC 需要静态分发，请改用显式函数参数或普通函数调用。',
    ]);
  }
  const agentOnly = agentCallSites;
  if (agentOnly.length > 0) {
    const byName = new Map<string, string[]>();
    for (const site of agentOnly) {
      const lines = byName.get(site.name);
      if (lines) lines.push(site.line);
      else byName.set(site.name, [site.line]);
    }
    const summary = [...byName.entries()]
      .slice(0, 6)
      .map(([name, lines]) => `${name}(${[...new Set(lines)].slice(0, 3).join('、')})`)
      .join('；');
    throw new ClcCompileError([
      `CLC 不支持 Agent 运行时内置调用：${summary}` +
        `${byName.size > 6 ? ` …共 ${byName.size} 种` : ''}。` +
        '这些入口只在解释器 / VM 的 Agent 运行时可用；请在宿主侧调用，或改成普通函数。',
    ]);
  }


  // 当前正在生成的 for-in 循环变量 -> 元素类型（见 forInElemTypes 的说明）。
  const forInElemTypes = new Map<string, string>();
  /**
   * **C 风格 for 的数字归纳变量**（`for (k = 1; k <= 5; k = k + 1)`）。
   *
   * 变量名是全局按名登记的：`k` 在别处当过字符串（`k = "key"`）时，
   * 循环初始化/更新会被降成字符串拼接（`sl_k = sl_strcat_fr(sl_k, …)`，
   * extended-features.seed）。归纳变量的初始化是数字字面量、更新是
   * `k = k ± n`，因此在这条 for 的生成期间强制按 `long long` 处理。
   */
  let numericLoopVars: Set<string> | null = null;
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
   * **类字段容器的元素/值类型**（第六十四轮）：字段名 → 元素类型。
   *
   * 只在**有强证据**时登记（`push(this.<f> v)` 的 `v` 已定类型、
   * `this.<f>[k] = v` 的 `v` 已定类型）。用途：
   *   - `this.buckets[idx]` 的元素是数组（HashMap 的桶）；
   *   - `this.adjacencyList[k]` 的值是数组（Graph 的邻接表）。
   * 与 `fieldArrayNameHints` 同一粒度（按字段名），冲突时后写覆盖。
   */
  const classFieldElemTypes = new Map<string, string>();
  /**
   * "字段是数组，且数组的元素也是数组时，内层数组的元素类型"。
   * 例：`buckets: SlArray*` 的元素是桶数组，桶里装的是对象字面量（SlMap*）。
   * `bucket = this.buckets[i]` 靠它继承 `SlMap*`，桶内 for-in 才按映射读。
   */
  const classFieldElemElemTypes = new Map<string, string>();
  /**
   * `push(this.<f> <局部>)` 里的局部名（按字段名收集）。方法分析的顺序会让
   * `init` 里的 `push(this.buckets bucket)` 在 `set` 给 `bucket` 登记元素类型之前
   * 执行，所以内层元素类型只能在读取侧**惰性汇总**（见 `resolveFieldInnerElem`）。
   */
  const classFieldPushLocalNames = new Map<string, Set<string>>();
  function resolveFieldInnerElem(fld: string): string | undefined {
    const cached = classFieldElemElemTypes.get(fld);
    if (cached) return cached;
    const names = classFieldPushLocalNames.get(fld);
    if (!names || names.size === 0) return undefined;
    const found = new Set<string>();
    for (const key of funcLocalArrayElemTypes.keys()) {
      const m = funcLocalArrayElemTypes.get(key)!;
      for (const n of names) {
        const t = m.get(n);
        if (t && t !== 'long long' && t !== 'SlArray*') found.add(t);
      }
    }
    if (found.size === 1) {
      const t = [...found][0];
      classFieldElemElemTypes.set(fld, t);
      return t;
    }
    return undefined;
  }
  /**
   * 出现过 `push(this.<f> v)` 的字段名。元素类型登记表只在"能推出具体类型"时写，
   * `long long` 会被跳过 —— 但 for-in 迭代成员时缺证据会默认 `SlMap*` 并生成
   * `sl_arr_getval(...).mval`（实测 scn_tuple_set 的 `for existing in this.items`，
   * 元素被当映射，`sl_Set_add(sl_result, sl_item)` 指针传给整数形参）。
   * 命中这张表而元素表没有结论 ⇒ 元素是 `long long`。
   */
  const classFieldPushSeen = new Set<string>();
  const classFieldMapValueTypes = new Map<string, string>();
  /**
   * **映射字段的值类型**（第七十九轮）：字段名 → 值类型。
   *
   * 只从 `<映射>.<字段> = <方法调用/容器表达式>` 这类**写点**登记。
   * `node.left = this._insert(...)`（scn_interval_tree）里 `left` 既无数值证据、
   * 也无字符串证据，落进"映射字段默认按字符串取"的兜底 —— 读点生成 `.sval`，
   * 再当 `SlMap*` 传给 `sl_map_get`，gcc 报 incompatible pointer type。
   */
  const mapFieldValueTypes = new Map<string, string>();
  /**
   * **映射字段的数值证据（来自构造字面量）**（第七十九轮）。
   *
   * `node = { value: value }` 里 `value` 是 long long 形参，但字面量证据扫描
   * （`ensureFieldLiteralTypesScanned`）只认数字字面量，于是读点 `current.value`
   * 落进"映射字段默认按字符串取"，`get()` 返回 10 号地址当 char* 交给 strcmp
   * （scn_linked_list 运行期访问违例）。
   *
   * 只登记**肯定数值**的构造值（数字字面量 / 已定为 long long 的形参或局部），
   * 且该字段名没有字符串/浮点/数值用法证据时才生效。
   */
  const mapFieldNumericHints = new Set<string>();
  /** `this.<字段>` → 字段名（其它形态返回空串）。 */
  const thisFieldNameOf = (obj: any): string => {
    if (obj?.type === 'Member' && !obj.computed
        && obj.object?.type === 'Identifier' && obj.object.name === 'this') {
      return typeof obj.property === 'string' ? obj.property : (obj.property?.name || '');
    }
    return '';
  };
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
    /* 矩阵返回值的元素类型：matmul/matmulFast 是行数组；GPU 平铺版是标量 double。 */
    matmul: 'SlArray*',
    matmulFast: 'SlArray*',
    gpuMatmulF32: 'double',
    gpuMatmulF32Tiled: 'double',
    /* 设备常驻张量回读：内容恒为 float32，必须按 double 读，
       否则 `arr[i]` 会按整数取（0.045 读成 0）。 */
    gpuTensorTo: 'double',
  };
  const funcParamTypes = new Map<string, string[]>();
  const funcReturnTypes = new Map<string, string>();
  /**
   * **混合返回值被统一成 `char*` 的函数**（第七十九轮）。
   *
   * `fn safeDivide(a b) { if b == 0 { return "ERR" } return a / b }`：
   * 返回类型定为 `char*` 后，数值分支要转成字符串（`sl_itoa`/`sl_dtoa`）。
   * 只对**这条规则改判过的函数**生效 —— 普通 `char*` 函数里的 `return 0`
   * 仍然按 NULL 语义（大量语料靠它表示"空"）。
   */
  const mixedStringReturnFns = new Set<string>();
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
  /**
   * **二维数组形参的内层元素类型**：`findItinerary(tickets)` 的 `tickets`
   * 元素是数组（`SlArray*`），内层是字符串；`for ticket in tickets` 的
   * `ticket[0]` 必须按 `char*` 读（scn_eulerian_path / scn_backtracking）。
   */
  const funcParamInnerElemTypes = new Map<string, Map<string, string>>();
  /**
   * 函数局部数组的**显式数值元素**结论（`push(arr 0)` 这类数字 push）。
   *
   * `funcLocalArrayElemTypes` 里的 `long long` 长期被当成"没推出来"的默认值，
   * 遇到全局同名数组的具体元素类型就让位；但有显式数字 push 时它就是证据，
   * 不能再借全局（`cost_dp` 的二维 `dp` 污染一维 `dp` 的 `+` 运算）。
   */
  const funcLocalExplicitNumElems = new Map<string, Set<string>>();
  /**
   * **形参的数值数组证据**（调用点实参是全数值字面量数组）。
   *
   * `arrayElementTypes` 按名字全程序共享：`multiDimArray` 的局部 `arr`（二维）
   * 会把同名形参 `arr`（`slidingWindowMax` 的一维数值数组）的元素类型污染成
   * `SlArray*`，读点生成 `sl_arr_getval(...).aval`（数值数组的 union 位当指针）
   * → 0xC0000005。调用点明确给出数值数组时，形参不再借用全局结论。
   */
  const funcParamNumericElemSuppress = new Map<string, Set<string>>();
  const classDefs = new Map<string, { properties: Map<string, string>; methods: Map<string, { params: string[]; returnType: string; isStatic?: boolean }>; superClass?: string }>();
  const instanceVars = new Map<string, string>();
  const macroDefs = new Map<string, { params: string[]; hasReturn: boolean }>();
  const runtimeFuncNames = new Set(['abs','sqrt','floor','ceil','round','pow','min','max','sin','cos','tan','log','exp','clamp','asin','acos','atan','atan2','log2','log10','random','sort','reverse','indexOf','includes','join','sum','avg','upper','lower','trim','replace','substring','split','charAt','startsWith','endsWith','repeat','toString','str','num','int','float','toFloat','parseInt','parseFloat','type','typeof','keys','values','has','time','PI','E','range','rangeRev','find','findIndex','every','some','forEach','flat','fill','strIndexOf','strIncludes','strLen','concat','unique','slice','pop','shift','push','reserve','withCapacity','len','map','filter','reduce','print','printf','mapSet','mapGet','mapHas','mapDelete','mapKeys','mapValues','mapEntries','mapSize','mapClear','mapForEach','setAdd','setHas','setDelete','setSize','setToArray','setClear','setForEach','isString','isNumber','isMap','isArray']);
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
  /**
   * computeClosureTypes 扫描期间：闭包**形参**名集合。
   *
   * `exprType` 的数组元素查询会回落**全局** `arrayElementTypes`（按名字），
   * 闭包形参 `a` 会被别的函数里同名二维数组 `a[i][k]` 的证据污染成 `SlArray*`
   * —— `tmp = a[root]` 于是把 tmp 推成数组、ctx 字段 `SlArray*` 与外层
   * `long long` 实参错配（bench_industry_clc 的 siftDown）。
   * 扫描期间对形参屏蔽全局按名字的元素证据，元素类型只信本闭包的用法。
   */
  let closureParamElemSuppress: Set<string> | null = null;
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
  /**
   * 闭包**二维形参**名（第六十一轮）：`grid[i][j]` 或 `v = p[i]` 后 `v[j]`。
   * 这些形参的元素类型必须是 `SlArray*`，不能被"形参元素证据屏蔽"误伤。
   */
  function closureTwoDParamNames(params: any[], body: any[]): Set<string> {
    const paramNames = new Set<string>(params.map((p: any) => (typeof p === 'string' ? p : p.name)));
    const out = new Set<string>();
    const indexed = new Set<string>();
    const assignFromIndex: Array<[string, string]> = [];
    const scan = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { for (const e of n) scan(e); return; }
      if (n.type === 'Member' && n.computed && n.object?.type === 'Identifier') indexed.add(n.object.name);
      if (n.type === 'Member' && n.computed && n.object?.type === 'Member' && n.object.computed
          && n.object.object?.type === 'Identifier' && paramNames.has(n.object.object.name)) {
        out.add(n.object.object.name);
      }
      if (n.type === 'Assignment' || n.type === 'Assign' || n.type === 'VarDecl' || n.type === 'LetDecl') {
        const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
        const v = n.value || n.right || n.init;
        if (t?.type === 'Identifier' && v?.type === 'Member' && v.computed && v.object?.type === 'Identifier') {
          assignFromIndex.push([t.name, v.object.name]);
        }
      }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const ch = (n as any)[k];
        if (Array.isArray(ch)) ch.forEach(scan);
        else if (ch && typeof ch === 'object') scan(ch);
      }
    };
    body.forEach(scan);
    for (const [tName, srcName] of assignFromIndex) {
      if (tName === srcName) continue;
      if (indexed.has(tName) && paramNames.has(srcName)) out.add(srcName);
    }
    return out;
  }
  function closureTypeForParams(pc: number): string {
    if (pc >= 8) return 'SlClosure8';
    if (pc === 7) return 'SlClosure7';
    if (pc === 6) return 'SlClosure6';
    if (pc === 5) return 'SlClosure5';
    if (pc === 4) return 'SlClosure4';
    if (pc === 3) return 'SlClosure3';
    if (pc === 2) return 'SlClosure2';
    return 'SlClosure';
  }
  function isClosureType(t: string | undefined): boolean {
    return !!t && t.startsWith('SlClosure');
  }
  /**
   * 闭包表达式在生成 C 里的**结构体类型**：字面量按形参个数选 ABI
   * （与 `compileClosure` 同口径），变量按静态类型。`exprType` 对多参字面量
   * 可能只给 `SlClosure`，直接拿来声明临时量会类型不匹配
   * （`SlClosure _t = (SlClosure2){…}` → invalid initializer）。
   */
  function closureValueCType(node: any): string {
    if (!node) return 'SlClosure';
    if (node.type === 'ArrowFunction' || node.type === 'Arrow' || node.type === 'Function') {
      return closureTypeForParams((node.params || []).length);
    }
    const t = exprType(node);
    return isClosureType(t) ? t : 'SlClosure';
  }
  /**
   * 闭包**结构体类型** → 可确定的参数个数。
   *
   * `SlClosure` 同时覆盖 0 参和 1 参（ABI 都是 `fn(void*, long long)`），所以返回 0
   * 表示"下界"——调用点再用实参个数抬高（见对象字面量方法分发处的 `effArity`）。
   */
  function closureArityOfType(t: string): number {
    if (t === 'SlClosure8') return 8;
    if (t === 'SlClosure7') return 7;
    if (t === 'SlClosure6') return 6;
    if (t === 'SlClosure5') return 5;
    if (t === 'SlClosure4') return 4;
    if (t === 'SlClosure3') return 3;
    if (t === 'SlClosure2') return 2;
    return 0;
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
  /** 包装器名 → 闭包 `rtag`（被包装函数的静态返回类型），见 `closureRetTag`。 */
  const wrapperRetTags = new Map<string, string>();
  const capturedTopVars = new Set<string>();
  const arrayElementTypes = new Map<string, string>();
  /**
   * **二维数组的"内层元素类型"**（第六十一轮）：`board[i][j] == "."` 说明
   * `board` 的元素（内层数组）装的是字符串。按名字登记根数组即可。
   */
  const twoDInnerElemTypes = new Map<string, string>();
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
  /** `cache[k] = { value timestamp }`：映射值的字段类型（读 `cache[k].value` 用）。 */
  const mapValueFieldTypes = new Map<string, Map<string, string>>();
  /**
   * **顶层映射字面量**：值是"同型数组"时，元素的类型（见 `ensureTopLevelLiteralTypesScanned`）。
   * `graph = { "A": ["B" "C"] }` → `graph: char*`。
   */
  const topMapArrayElemTypes = new Map<string, string>();
  /**
   * **按函数作用域的映射值类型**（第四十七轮）。
   *
   * `mapValueTypes` 是按名字的**全局**表；`scn_hell_suite_3` 里 `nested` 在一个
   * 函数是 `[[1]]`（数组）、在另一个函数是 `{ a: { b: 1 } }`（映射），
   * 全局表会把后者的结论泄漏给前者的 `nested[0][0]`（数组下标变成映射读）。
   * 与 `funcLocalVarTypes` 同构：codegen 期 `currentFuncName` 命中时优先查本表。
   */
  const funcLocalMapValueTypes = new Map<string, Map<string, string>>();
  /** 映射的值是数组时，数组元素的类型（见 `analyzeFunctionTypes` 里的 `push(m[k] v)` 登记）。 */
  const funcLocalMapArrayElemTypes = new Map<string, Map<string, string>>();
  /** Top-level locals assigned from `arr[i]` where elements are class pointers (e.g. `mob = mobs[mi]`). */
  const topLocalClassPtrTypes = new Map<string, string>();
  const forInIterVars = new Set<string>();
  const noPreExtractVars = new Set<string>();
  const closureReturnTypes = new Map<string, string>();
  /**
   * **确定返回整数（long long）的闭包**（2026-11-21）。
   *
   * `closureReturnTypes` 只用非 long long 的具体类型作为「已知」证据，因为
   * long long 同时兼作「尚未分析出」的哨兵（定点第一轮、无 return 的闭包都
   * 落它）。但这样一来 `fn checkTree(n) { if … return 1; return 1 + checkTree(…)
   * + … }` 这类**证据充分、确实返回整数**的闭包也查不到 → 调用点按「未知」
   * 套 `sl_closure_val(...)` 把裸整数解成 `SlValue`，于是 `long long + SlValue`
   * 编不过（bench/industry 第二层）。
   *
   * 本集合单独登记「排除自递归后仍有 return 且一致判为 long long」的闭包，
   * 与「分析不出」区分开。查询统一走 `knownClosureReturn`，使 `exprType` 与
   * `genClosureCall` 口径一致（只改代码生成点会留下 exprType 仍判 SlValue 的
   * 半吊子状态 —— 2026-11-20 的回退就是这个原因）。
   */
  const closureKnownIntReturns = new Set<string>();
  /** 闭包的已知返回类型；long long 表示「确定是整数」，null 表示「未知」。 */
  function knownClosureReturn(name: string): string | null {
    const t = closureReturnTypes.get(name);
    if (t) return t;
    return closureKnownIntReturns.has(name) ? 'long long' : null;
  }
  const funcReferencedTopVars = new Set<string>();
  const userFuncParamCounts = new Map<string, number>();
  for (const stmt of program.statements) {
    if (stmt.type === 'FunctionDef') {
      userFuncNames.add((stmt as any).name);
      userFuncParamCounts.set((stmt as any).name, ((stmt as any).params || []).length);
    }
  }
  let _closureId = 0;
  /** 被当作**函数调用**过的标识符（用于识别柯里化链的中间闭包，见顶层登记处）。 */
  const calledIdentNames = new Set<string>();
  walkAst(program, (n: any) => {
    if ((n.type === 'Call' || n.type === 'FunctionCall')
        && n.callee?.type === 'Identifier' && n.callee.name) {
      calledIdentNames.add(n.callee.name);
    }
  });
  /** computeClosureTypes 的临时表键计数（见该函数注释） */
  let _clTypesCounter = 0;
  /** 脱糖闭包的调用点形参提示（名 → 逐位类型；只收 strong 级证据，冲突位 = long long） */
  const closureParamHints = new Map<string, string[]>();
  /** 嵌套闭包形参的最终静态类型（来自 `computeClosureTypes`），调用点按它装箱。 */
  const closureDeclParamTypes = new Map<string, string[]>();
  /** 闭包/嵌套 fn 的形参名表（名 → 形参名），供 for-in 元素证据回查（第七十九轮后续）。 */
  const closureParamNames = new Map<string, string[]>();
  let destrCounter = 0;

  function ensureClosureWrapper(fnName: string, paramCount: number): string {
    const suffix = paramCount <= 1 ? '' : String(paramCount);
    const wrapperName = `_cl_wrap${suffix}_${fnName}`;
    if (generatedWrappers.has(wrapperName)) return wrapperName;
    generatedWrappers.add(wrapperName);
    /** 返回类型不是 long long 时要显式转型（指针走位级），否则 -Wint-conversion 报错。 */
    const rt = funcReturnTypes.get(fnName) || 'long long';
    const retCast = (rt === 'char*' || (rt.startsWith('Sl') && rt.endsWith('*'))) ? '(long long)(void*)'
      : isClosureType(rt) ? '' : '(long long)';
    /**
     * 包装器形参一律 `long long`（闭包 ABI），但被包装函数的形参可能是
     * `SlArray*` / `char*` / `double` —— 直接透传会报 int-conversion
     * （`sl_sumArr(_a0)` 实参是长整型形参、声明是 SlArray*）。
     */
    const wrapPts = funcParamTypes.get(fnName) || [];
    const wrapArg = (i: number): string => {
      const t = wrapPts[i];
      const slot = `(SlValue*)(intptr_t)_a${i}`;
      if (!t || t === 'long long') return `sl_arg_int(${slot})`;
      if (t === 'SlValue') return `sl_arg_val(_a${i})`;
      if (t === 'char*') return `(char*)sl_arg_str(${slot})`;
      if (t === 'double') return `sl_arg_dbl(${slot})`;
      if (t === 'SlArray*') return `sl_arg_arr(${slot})`;
      if (t === 'SlMap*') return `sl_arg_map(${slot})`;
      if (isClosureType(t)) {
        const n = Math.max(1, closureArityOfType(t));
        return `sl_closure_unbox${n}((long long)(intptr_t)sl_arg_ptr(${slot}))`;
      }
      if (t.startsWith('Sl') && t.endsWith('*')) return `(${t})sl_arg_ptr(${slot})`;
      return `sl_arg_int(${slot})`;
    };
    /**
     * **包装器形参个数 ≠ 被包装函数的实参个数**：闭包 ABI 至少一个 `long long`
     * 占位，而 `fn tryOp() { … }` 是零参。原先无条件把 `_a0` 传进去，生成
     * `sl_tryOp(_a0)`（too many arguments，retry_pattern）。
     */
    const declaredArgc = (funcParamTypes.get(fnName) || []).length
      || userFuncParamCounts.get(fnName) || 0;
    const callN = Math.min(paramCount, declaredArgc);
    /**
     * 形参多于闭包 ABI 槽位时（`fn(args)` 的 trampoline 形态），**兜底分支**
     * 也要补齐全部实参：VM 在收到单个非数组实参时把第一个值重复给缺位形参
     * （`two(9)` → `a=9,b=9`）。否则生成 `sl_sumToTrampoline(_a0)`
     * （too few arguments）。数组实参走下面的摊开分支。
     */
    const callArgs = declaredArgc > paramCount
      ? Array.from({ length: declaredArgc }, (_, i) => wrapArg(Math.min(i, paramCount - 1))).join(', ')
      : Array.from({ length: callN }, (_, i) => wrapArg(i)).join(', ');
    const wrapperParams = Array.from({ length: paramCount }, (_, i) => `long long _a${i}`).join(', ');
    const callExpr = `sl_${cFuncName(fnName)}(${callArgs})`;
    /**
     * **被包装函数形参多于闭包 ABI 槽位时，单数组实参要摊开**（第八十三轮）：
     * `fn(args)`（trampoline 场景）在 VM / 解释器里是"把数组元素依次作为各形参"。
     * 包装器只有 1 个槽位（闭包 ABI），不放宽就会生成
     * `sl_sumToTrampoline(_a0)`（too few arguments）。
     * 运行时按 tag 判断：槽位里是数组就逐元素取，否则维持旧的单参调用。
     */
    const spreadArity = declaredArgc > paramCount ? declaredArgc : 0;
    const spreadArg = (i: number): string => {
      const t = wrapPts[i] || 'long long';
      const v = `((${i}) < _sa->len ? sl_arr_getval(_sa, ${i}) : sl_null())`;
      if (t === 'SlValue') return v;
      if (t === 'char*') return `(${v}).sval`;
      if (t === 'double') return `(${v}).dval`;
      if (t === 'SlArray*') return `(${v}).aval`;
      if (t === 'SlMap*') return `(${v}).mval`;
      if (isClosureType(t)) {
        const cn = Math.max(1, closureArityOfType(t));
        return `sl_closure_unbox${cn}((long long)(intptr_t)(${v}).pval)`;
      }
      if (t.startsWith('Sl') && t.endsWith('*')) return `(${t})(void*)(${v}).pval`;
      return `sl_to_int(${v})`;
    };
    const mkRet = (call: string): string => rt === 'SlValue' ? `sl_boxv_heap(${call})`
      : retCast ? `${retCast}${call}` : call;
    /**
     * 被包装函数返回 `SlValue`（动态返回）时，闭包 ABI 仍只能返回
     * `long long`：装进 `sl_boxv_heap`，`rtag = SL_RET_BOX` 让未知调用点解码。
     */
    const retExpr = mkRet(callExpr);
    let wrapperBody = `{ return ${retExpr}; }`;
    if (spreadArity > 0) {
      const spreadArgs = Array.from({ length: spreadArity }, (_, i) => spreadArg(i)).join(', ');
      const spreadRet = mkRet(`sl_${cFuncName(fnName)}(${spreadArgs})`);
      wrapperBody = `{ SlValue _sp = sl_arg_val(_a0); if (_sp.type == SL_ARR && _sp.aval) { SlArray* _sa = _sp.aval; return ${spreadRet}; } return ${retExpr}; }`;
    }
    funcDefs.push(`static long long ${wrapperName}(void* _ctx, ${wrapperParams}) ${wrapperBody}`);
    wrapperRetTags.set(wrapperName, closureRetTag(rt));
    return wrapperName;
  }

  /** 包装器闭包字面量里的 `rtag` 值（未登记时按整数语义）。 */
  function wrapperRetTag(wn: string): string {
    return wrapperRetTags.get(wn) || 'SL_RET_INT';
  }

  /**
   * **闭包实参装箱**：`SlClosure.fn` 的形参槽位是 `long long`，里面放
   * "栈上 `SlValue` 的地址"（见 `sl_runtime.h` 的 `SL_ARGV` / `sl_arg_*`）。
   *
   * 复合字面量 `(SlValue[]){ ... }` 的生命周期到所在块结束，被调方在调用
   * 期间使用完全安全，且**零堆分配**（不像 `sl_closure_boxN` 那样泄漏）。
   */
  function closureArgBox(code: string, type: string): string {
    const lit = (fields: string): string => `SL_ARGV((SlValue){ ${fields} })`;
    if (type === 'SlValue') return `SL_ARGV((SlValue)(${code}))`;
    if (isClosureType(type)) {
      const n = Math.max(1, closureArityOfType(type));
      return lit(`.type = SL_CLOSURE, .pval = (void*)(intptr_t)sl_closure_box${n}(${code})`);
    }
    if (type === 'char*') return lit(`.type = SL_STR, .sval = (char*)(${code})`);
    if (type === 'SlArray*') return lit(`.type = SL_ARR, .aval = (SlArray*)(void*)(${code})`);
    if (type === 'SlMap*') return lit(`.type = SL_MAP, .mval = (SlMap*)(void*)(${code})`);
    if (type === 'double') return lit(`.type = SL_DBL, .dval = (double)(${code})`);
    if (type === 'bool') return lit(`.type = SL_BOOL, .ival = (${code}) ? 1 : 0`);
    if (type.startsWith('Sl') && type.endsWith('*')) return lit(`.type = SL_PTR, .pval = (void*)(${code})`);
    return lit(`.type = SL_INT, .ival = (long long)(${code})`);
  }

  /**
   * 调用点装箱用的类型：**只在"实参静态类型未知（默认 char*）而闭包形参已定稿
   * 为容器"时**采用形参类型。其余情况仍以实参自己的推断为准，避免把已有
   * 一致行为的调用点改乱（实测放开后 scn_backtracking / redundant_connection
   * 直接 0xC0000005）。
   */
  function declParamSafe(declared: string | undefined, argExpr: any): string {
    const at = argExpr ? exprType(argExpr) : 'long long';
    if (!declared) return at;
    if (at === 'char*' && (declared === 'SlMap*' || declared === 'SlArray*')) return declared;
    return at;
  }

  /** **闭包形参解箱**：按静态类型从 SlValue 槽位还原同名局部量。 */  function closureParamBind(pt: string, pname: string): string {
    const slot = `(SlValue*)(intptr_t)sl_${pname}_arg`;
    if (pt === 'SlValue') return `    SlValue sl_${pname} = sl_arg_val(sl_${pname}_arg);`;
    if (pt === 'char*') return `    char* sl_${pname} = (char*)sl_arg_str(${slot});`;
    if (pt === 'double') return `    double sl_${pname} = sl_arg_dbl(${slot});`;
    if (pt === 'SlArray*') return `    SlArray* sl_${pname} = sl_arg_arr(${slot});`;
    if (pt === 'SlMap*') return `    SlMap* sl_${pname} = sl_arg_map(${slot});`;
    if (isClosureType(pt)) {
      const n = Math.max(1, closureArityOfType(pt));
      return `    ${pt} sl_${pname} = sl_closure_unbox${n}((long long)(intptr_t)sl_arg_ptr(${slot}));`;
    }
    if (pt.startsWith('Sl') && pt.endsWith('*')) return `    ${pt} sl_${pname} = (${pt})sl_arg_ptr(${slot});`;
    return `    long long sl_${pname} = sl_arg_int(${slot});`;
  }

  /** 静态返回类型 → 闭包 `rtag`（见 `sl_runtime.h` 的 `SL_RET_*`）。 */
  function closureRetTag(t: string): string {
    if (t === 'SlValue') return 'SL_RET_BOX';
    if (t === 'char*') return 'SL_RET_STR';
    if (t === 'double') return 'SL_RET_DBL';
    if (t === 'SlArray*') return 'SL_RET_ARR';
    if (t === 'SlMap*') return 'SL_RET_MAP';
    if (isClosureType(t) || (t.startsWith('Sl') && t.endsWith('*'))) return 'SL_RET_PTR';
    return 'SL_RET_INT';
  }

  /** `SlValue` 表达式 → 静态形参类型（`SlValue` 形参的调用点解箱）。 */
  function unboxFromSlValue(code: string, pt: string): string {
    if (pt === 'char*') return `(char*)sl_to_str(${code})`;
    if (pt === 'double') return `sl_to_dbl(${code})`;
    if (pt === 'SlMap*') return `(${code}).mval`;
    if (pt === 'SlArray*') return `(${code}).aval`;
    if (isClosureType(pt)) {
      const n = Math.max(1, closureArityOfType(pt));
      return `sl_closure_unbox${n}((long long)(intptr_t)(${code}).pval)`;
    }
    if (pt.startsWith('Sl') && pt.endsWith('*')) return `(${pt})((void*)(${code}).pval)`;
    return `sl_to_int(${code})`;
  }

  /** 形参的动态影子表达式；不是（未被捕获的）闭包形参时返回 null。 */
  function closureSlotExpr(name: string): string | null {
    if (!name || currentClosureCaptured?.has(name)) return null;
    for (let i = closureSlotFrames.length - 1; i >= 0; i--) {
      const v = closureSlotFrames[i].get(name);
      if (v) return v;
    }
    return null;
  }

  /**
   * 值的"本作用域静态类型"：局部/形参表优先于按名字的全局集合。
   *
   * `boxToSlValue` 若直接用 `exprType`，同名全局（`result` 是 char*）会把
   * 方法形参（`result` 是 `SlMap*`）的类型掩盖掉 → `SL_BOX_STR(SlMap*)`。
   */
  function valueStaticType(node: any): string {
    if (node && node.type === 'Identifier' && currentFuncName) {
      const lvt = funcLocalVarTypes.get(currentFuncName)?.get(node.name);
      if (lvt) return lvt;
      const idx = currentFuncParams ? currentFuncParams.indexOf(node.name) : -1;
      if (idx >= 0) {
        const pt = funcParamTypes.get(currentFuncName)?.[idx];
        if (pt) return pt;
      }
    }
    return exprType(node);
  }

  /** 静态类型的表达式 → `SlValue`（`SlValue` 形参的调用点装箱）。 */
  function boxToSlValue(code: string, at: string): string {
    if (at === 'SlValue') return code;
    if (at === 'char*') return `SL_BOX_STR(${code})`;
    if (at === 'SlMap*') return `SL_BOX_MAP(${code})`;
    if (at === 'SlArray*') return `SL_BOX_ARR(${code})`;
    if (at === 'double') return `SL_BOX_DBL(${code})`;
    if (at === 'bool') return `SL_BOX_BOOL(${code})`;
    if (isClosureType(at)) {
      /* 闭包是结构体，装 `SlValue` 前先装堆（`SL_CLOSURE`，`type()` 报 function）。 */
      const n = Math.max(1, closureArityOfType(at));
      return `sl_closure_ptr(sl_closure_box${n}(${code}))`;
    }
    return `SL_BOX_INT((long long)(${code}))`;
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
  function computeClosureTypes(fnNode: any, paramTypeHints: string[] = []): { varTypes: Map<string, string>; elemTypes: Map<string, string>; retType: string; retEvidence?: boolean } {
    const params = fnNode.params || [];
    let rawBody = fnNode.body || [];
    if (rawBody.type === 'Block' || rawBody.type === 'BlockStatement') rawBody = rawBody.statements || [];
    let cbody: any[] = Array.isArray(rawBody) ? rawBody : (rawBody ? [rawBody] : []);
    /**
     * **表达式体箭头函数要包成 `return`**（第六十七轮）。
     *
     * `(user) => user.name` 的 body 是表达式本身；扫描时按表达式处理没问题，
     * 但下面的返回类型推断只认 `Return` 节点 —— 于是 `user` 明明已推成
     * `SlMap*`、读字段生成 `.sval`（`char*`），闭包返回类型仍停在 `long long`
     * （`returning 'char *' from a function with return type 'long long'`）。
     * `compileClosure` 早已做同样的包装，这里与之对齐。
     */
    const _stmtLike = new Set(['Return', 'ReturnStatement', 'VarDecl', 'LetDecl', 'IfStatement', 'If',
      'WhileStatement', 'While', 'ForIn', 'For', 'ForStmt', 'ForStatement', 'Switch', 'SwitchStmt',
      'Try', 'TryStmt', 'Throw', 'ThrowStmt', 'Break', 'Continue', 'Assignment', 'Assign', 'ClassDef', 'FunctionDef']);
    if (cbody.length === 1 && cbody[0] && !_stmtLike.has(cbody[0].type)) {
      cbody = [{ type: 'Return', value: cbody[0] }];
    }
    const varTypes = new Map<string, string>();
    const elemTypes = new Map<string, string>();
    const cSetType = (n: string, t: string) => {
      if (!n) return;
      /* `bool` 在 C 侧落地为 long long（本文件 funcType 同一口径）。 */
      varTypes.set(n, !varTypes.has(n) ? (t === 'bool' ? 'long long' : t) : varTypes.get(n)!);
    };
    params.forEach((p: any, pi: number) => {
      const pn = typeof p === 'string' ? p : p.name;
      const hint = pi < paramTypeHints.length ? paramTypeHints[pi] : undefined;
      if (hint) cSetType(pn, hint);
    });
    const paramNamesSet = new Set<string>(params.map((p: any) => (typeof p === 'string' ? p : p.name)));
    /**
     * **闭包体内被重新赋值的形参**：`fn findRoot(uf x limit) { … x = uf[x] … }`
     * 的 `x` 从映射值取新值，它的类型应跟随映射值（未知时按 long long），
     * 不能因为 `uf[x]` 的键用法就钉成 `char*` —— 否则调用点传入的数字
     * 被当地址解引用（scn_redundant_connection 0xC0000005）。
     */
    const reassignedParamNames = new Set<string>();
    walkAst(cbody, (x: any) => {
      if (x.type !== 'Assignment' && x.type !== 'Assign' && x.type !== 'VarDecl' && x.type !== 'LetDecl') return;
      const t = x.target || x.left || (x.name ? { type: 'Identifier', name: x.name } : null);
      if (t?.type === 'Identifier' && t.name && paramNamesSet.has(t.name)) reassignedParamNames.add(t.name);
    });
    if (fnNode.name) closureParamNames.set(fnNode.name, [...paramNamesSet]);
    /**
     * **临时表键**（第五十九轮）：主扫描结束后把它登记进 `funcLocalVarTypes`，
     * 供返回类型求值使用；扫描完成后即删。扫描期间**不**切换到该键
     * （试过：闭包里的捕获名会因此丢掉外层/全局结论，三个语料文件回归）。
     */
    const tmpKey = `_cltypes_${fnNode.name || 'anon'}_${_clTypesCounter++}`;
    const savedCfn = currentFuncName;
    const savedClCap = currentClosureCaptured;
    const savedClOuter = currentClosureOuterFn;
    /**
     * **形参的数值用法要早于主扫描**（第五十九轮）。
     *
     * 主扫描按源码顺序用 `exprType(v)` 推右值类型，而 `exprType` 在扫描期
     * 看不到 `varTypes`（临时表键要到扫描后才登记），于是形参标识符会回落
     * **全局按名字集合**：
     *   `smallest = idx` 里 idx 是整数形参，却因别处同名数组被推成
     *   `SlArray* sl_smallest` → `sl_arr_retain(sl_idx)` / `sl_arr_get(heap, smallest)`
     *   （scn_hell_suite_4 的 bubbleDown，8 条）。
     * 先扫一遍"算术/比较、数组下标"的用法，把这类形参定型为 long long，
     * 主扫描再遇到未定型形参标识符时直接按 long long（不查全局同名集合）。
     */
    {
      /** 形参作为字符串内置首参（延迟生效，压在 `len(x)` 的数组结论之上）。 */
      const stringParamNames = new Set<string>();
      const seedParamUsage = (n: any, shadowed: Set<string> = new Set()): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow'
            || n.type === 'FunctionDef') {
          /**
           * **嵌套函数体里的用法也是外层形参的证据**（第七十九轮后续）：
           * `fn exist(word) { fn dfs(…) { charAt(word i) } }` 的 `word` 只在内层
           * 出现。进入前收集内层**遮蔽**（形参 / 本地重新赋值）的名字，规则跳过它们。
           */
          const sh = new Set<string>(shadowed);
          for (const p of (n.params || [])) sh.add(typeof p === 'string' ? p : p.name);
          walkAst(n.body || [], (x: any) => {
            if (x.type === 'Assignment' || x.type === 'Assign' || x.type === 'VarDecl' || x.type === 'LetDecl') {
              const tt = x.target || x.left || (x.name ? { type: 'Identifier', name: x.name } : null);
              if (tt?.type === 'Identifier' && tt.name) sh.add(tt.name);
            }
          });
          seedParamUsage(n.body || [], sh);
          return;
        }
        if ((n.type === 'BinaryExpr' || n.type === 'Binary' || n.type === 'BinaryOp')
            && ['-', '*', '/', '%', '&', '|', '^', '<<', '>>', '<', '>', '<=', '>='].includes(String(n.operator ?? ''))) {
          for (const side of [n.left, n.right]) {
            if (side?.type === 'Identifier' && paramNamesSet.has(side.name) && !shadowed.has(side.name)) cSetType(side.name, 'long long');
          }
        }
        if (n.type === 'Member' && n.computed && n.property?.type === 'Identifier'
            && paramNamesSet.has(n.property.name) && !shadowed.has(n.property.name)) {
          const objT = n.object ? exprType(n.object) : '';
          /* 映射的键可以是字符串（graph[airport]），只有数组下标才是数字证据。 */
          if (objT !== 'SlMap*' && objT !== 'char*') cSetType(n.property.name, 'long long');
          /**
           * **映射下标用的形参是字符串键**（第七十九轮）：运行时 `sl_map_get` 的
           * key 是 `const char*`；`temp[node]` / `visited[node]`（node 来自
           * `keys(...)`）若按 long long，会把键转成数字串，后续 push 也把字符串
           * 当整数存进数组（实测 scn_topological_sort 输出全是指针位）。
           */
          if (objT === 'SlMap*' && !reassignedParamNames.has(n.property.name)) cSetType(n.property.name, 'char*');
        }
        /**
         * **形参与字符串字面量做 `+` ⇒ 形参是字符串**（第七十九轮）。
         *
         * `for cb in callbacks { cb(data) }` 的回调体 `"1:" + d` 里 `d` 原先是
         * `long long`，生成 `sl_itoa(<指针>)`（scn_observer_pattern 输出乱码）。
         * 放在数值用法之前：一旦按字符串定型，后面的算术规则不会再覆盖。
         */
        if ((n.type === 'BinaryExpr' || n.type === 'Binary' || n.type === 'BinaryOp')
            && String(n.operator ?? n.op ?? '') === '+') {
          for (const [side, other] of [[n.left, n.right], [n.right, n.left]] as any[]) {
            if (side?.type === 'Identifier' && paramNamesSet.has(side.name) && !shadowed.has(side.name)
                && other && (other.type === 'StringLiteral' || other.type === 'TextLiteral')) {
              cSetType(side.name, 'char*');
            }
          }
        }
        /**
         * **闭包形参用在 `len(x)` 里 ⇒ 数组**（第六十一轮）。
         *
         * `fn robLinear(arr) { if len(arr) == 0 … }` 的形参没有任何标注，
         * 调用点实参是 `slice(...)` 的返回值 —— 此前闭包形参恒 long long，
         * 生成 `sl_arr_len(sl_arr)`（house_robber / dfs_problems 共 5 条）。
         * 与 `analyzeFunctionTypes` 对 `len(标识符)` 的既有判据一致。
         */
        if ((n.type === 'Call' || n.type === 'FunctionCall')
            && (n.callee?.name === 'len' || n.callee === 'len')) {
          const a0 = (n.arguments || n.args || [])[0];
          if (a0?.type === 'Identifier' && paramNamesSet.has(a0.name) && !shadowed.has(a0.name)) cSetType(a0.name, 'SlArray*');
        }
        /**
         * **闭包形参被 for-in 迭代 ⇒ 数组**（第七十九轮）：
         * `(arr) => { for x in arr { … } }` 的形参此前停在 long long，
         * 循环降成"按整数迭代"（`_i < (long long)sl_arr`）且调用点把数组指针
         * 传给 `long long` 形参（scn_strategy_pattern）。
         */
        if ((n.type === 'ForIn' || n.type === 'ForOf' || n.type === 'ForEach')
            && n.iterable?.type === 'Identifier' && paramNamesSet.has(n.iterable.name)
            && !shadowed.has(n.iterable.name)) {
          cSetType(n.iterable.name, 'SlArray*');
        }
        /**
         * **形参是字符串内置的首参 ⇒ 字符串**（第七十九轮后续，延迟到扫描后生效）。
         * `fn exist(word) { len(word) … charAt(word i) }`：`len` 规则先把它判成
         * 数组，必须让更硬的字符串证据压过去（backtracking_advanced）。
         */
        if ((n.type === 'Call' || n.type === 'FunctionCall')) {
          const a0s = (n.arguments || n.args || [])[0];
          const cnS = n.callee?.name || (typeof n.callee === 'string' ? n.callee : '');
          if (a0s?.type === 'Identifier' && paramNamesSet.has(a0s.name) && !shadowed.has(a0s.name)
              && ['charAt', 'split', 'trim', 'upper', 'lower', 'substring', 'startsWith',
                'endsWith', 'strLen', 'strIndexOf', 'strIncludes', 'replace'].includes(cnS)) {
            stringParamNames.add(a0s.name);
          }
        }
        /**
         * **形参被当函数调用 ⇒ 它是闭包**（第六十七轮）。
         *
         * `mw.use((ctx next) => { … next() … })` 的 `next` 此前停在 `long long`，
         * 生成 `sl_next()`（called object is not a function）。
         * ABI 按**本次调用实参个数**选（与 genClosureCall 同一口径）。
         */
        if ((n.type === 'Call' || n.type === 'FunctionCall')
            && n.callee?.type === 'Identifier' && paramNamesSet.has(n.callee.name)
            && !shadowed.has(n.callee.name)) {
          cSetType(n.callee.name, closureTypeForParams((n.arguments || n.args || []).length));
        }
        /**
         * **形参被当映射读字段 ⇒ 它是映射**（第六十七轮）：
         * `ctx.value` / `ctx.value = …` 的 `ctx`。
         */
        if (n.type === 'Member' && !n.computed
            && n.object?.type === 'Identifier' && paramNamesSet.has(n.object.name)
            && !shadowed.has(n.object.name)) {
          cSetType(n.object.name, 'SlMap*');
        }
        for (const k of Object.keys(n)) {
          if (k === 'type') continue;
          const ch = (n as any)[k];
          if (Array.isArray(ch)) ch.forEach((e: any) => seedParamUsage(e, shadowed));
          else if (ch && typeof ch === 'object') seedParamUsage(ch, shadowed);
        }
      };
      cbody.forEach((s: any) => seedParamUsage(s));
      for (const nm of stringParamNames) {
        varTypes.set(nm, 'char*');
      }
    }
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
          /**
           * **函数字面量按 arity 表态**（第四十轮）：`exprType(Function)` 恒为
           * `SlClosure`，于是闭包体内的 `dfs = fn(r c i) {…}` 把 `dfs` 记成
           * 1 参 ABI，而 codegen 按 3 参生成 `SlClosure3` —— 声明/回填/调用
           * 三处错配（实测 scn_backtracking_advanced）。
           */
          const vIsTypedParam = v.type === 'Identifier' && paramNamesSet.has(v.name)
            && varTypes.get(v.name) === 'long long';
          const et = (v.type === 'Function' || v.type === 'ArrowFunction' || v.type === 'Arrow')
            ? closureTypeForParams((v.params || []).length)
            : (vIsTypedParam ? 'long long' : exprType(v));
          if (et && et !== 'long long') cSetType(tn, et);
          /**
           * **内置返回数组的元素类型**（`chars = split(word "")`）：闭包自己的
           * `elemTypes` 不登记的话，`for c in chars` 会把 c 当整数，后续
           * `node[c]` 用指针值当 key（scn_hell_suite_4 的 trie.search）。
           */
          if (et === 'SlArray*' && (v.type === 'Call' || v.type === 'FunctionCall')) {
            const bcn = v.callee?.name || '';
            const be = BUILTIN_ARRAY_ELEM_TYPES[bcn];
            if (be && !elemTypes.has(tn)) elemTypes.set(tn, be);
          }
          else if (et === 'long long' && !varTypes.has(tn)) {
            /**
             * **数值 RHS 也登记 `long long`**（第七十九轮后续）：原先只有
             * "已知数值标识符/形参" 才记，`result = -1` 完全不表态，于是
             * `result` 被当作全局 `char*` 捕获（`char**`），闭包把 -1 按指针
             * 写穿，随后字符串赋值的 `free(-1)` 直接 0xC0000005
             * （scn_binary_search_range 等）。登记后与全局 `char*` 冲突，
             * 走既有的"冲突 ⇒ 闭包局部"路径。
             */
            const isNumLit = v.type === 'NumberLiteral' || v.type === 'Number'
              || v.type === 'BooleanLiteral' || v.type === 'Boolean';
            const isSignedNum = v.type === 'Unary' && (v.operator === '-' || v.operator === '+')
              && (v.operand?.type === 'NumberLiteral' || v.operand?.type === 'Number');
            /**
             * **顶层同名变量被闭包用下标读取赋值 ⇒ 闭包内是数值局部。**
             *
             * `pop: fn() { … result = heap[0] … return result }` 里的 `result`
             * 与顶层 `result`（`"OK:" + …`，char*）同名。捕获分类会把它当成
             * "按引用捕获的全局字符串"，赋值生成
             * `strdup((char*)(long long)sl_arr_get(…))` —— 数字 1 被当地址解引用
             * （scn_hell_suite_4 的 minHeap，0xC0000005）。
             */
            const isIndexedRead = v.type === 'Member' && v.computed && topLocals.has(tn);
            if (isNumLit || isSignedNum || isIndexedRead
                || (v.type === 'Identifier' && (paramNamesSet.has(v.name) || varTypes.get(v.name) === 'long long'))) {
              cSetType(tn, 'long long');
            }
          }
          else if (v.type === 'ArrayLiteral' && (v.elements || []).length > 0) {
            const el = exprType(v.elements[0]);
            if (el !== 'long long' && !elemTypes.has(tn)) elemTypes.set(tn, el);
          }
        }
        /**
         * **闭包体里的映射值类型登记**（第七十九轮后续）：`cache[key] = { … }`
         * 写在返回的闭包里，而 `analyzeNode` 不进入闭包体 → `mapValueTypes`
         * 缺 `cache`，读取点 `cache[key].timestamp` 生成
         * `sl_map_get((SlMap*)sl_to_int(…), …)`（advanced_memoization 0xC0000005）。
         */
        if (t?.type === 'Member' && t.computed && t.object?.type === 'Identifier' && v) {
          const mvt = exprType(v);
          if (mvt && mvt !== 'long long' && !mapValueTypes.has(t.object.name)) {
            mapValueTypes.set(t.object.name, mvt);
          }
          /**
           * 值对象字面量的**字段类型**：`cache[k] = { value: value timestamp: now }`
           * 之后 `cache[k].value` / `.timestamp` 必须按数字读；否则字段名级没有
           * 证据，默认按 `char*` 取 `.sval`（union 位当指针）→ 0xC0000005。
           */
          if (mvt === 'SlMap*' && (v.type === 'ObjectLiteral' || v.type === 'Object')) {
            const fm = new Map<string, string>();
            for (const e of (v.entries || v.properties || [])) {
              if (!e || e.kind === 'spread') continue;
              const k2 = typeof e.key === 'string' ? e.key : (e.key?.name || '');
              if (!k2 || !e.value) continue;
              const ft = exprType(e.value);
              fm.set(k2, ft || 'long long');
            }
            if (fm.size > 0) mapValueFieldTypes.set(t.object.name, fm);
          }
        }
        /**
         * **点号写路径的字段类型登记**：`current.left = node`（node 是映射）
         * 之后 `node.left` / `current.left` 必须按映射读 `.mval`；否则默认按
         * `char*` 取 `.sval`，闭包实参装箱成 `SL_BOX_STR`（strdup 映射指针）
         * —— 递归遍历直接拿到垃圾指针（scn_hell_suite_4 的 BST.inorder）。
         */
        if (t?.type === 'Member' && !t.computed && t.object?.type === 'Identifier' && v) {
          const dpn = typeof t.property === 'string' ? t.property : (t.property?.name || '');
          /**
           * 扫描期 `exprType` 还没接上本闭包的 `varTypes`（要等扫描结束才
           * `funcLocalVarTypes.set`），所以先用 `varTypes` 自己查：`node = {…}`
           * 在同一趟里已登记成 `SlMap*`。
           */
          const dvt = (v.type === 'Identifier' && varTypes.get(v.name)) || exprType(v);
          if (dpn && (dvt === 'SlMap*' || dvt === 'SlArray*' || isClosureType(dvt))) {
            const dkey = `${t.object.name}_${dpn}`;
            if (!fieldTypeHints.has(dkey)) fieldTypeHints.set(dkey, dvt);
          }
        }
      }
      if (n.type === 'ForIn' && n.variable && n.iterable) {
        const itT = exprType(n.iterable);
        if (itT === 'SlArray*') {
          if (n.iterable.type === 'Identifier') cSetType(n.iterable.name, 'SlArray*');
          /**
           * **循环变量是「元素」不是「数组」**（第五十七轮）。
           *
           * 原来无条件 `cSetType(n.variable, 'SlArray*')`，于是
           *   `for k in keys(m1) { … }`
           * 把 k 声明成 `SlArray* sl_k`，而循环体里 k 是字符串键 ——
           * 且 return 处 cleanup 生成 `sl_release_arr(sl_k)`（此时 sl_k 还被
           * 循环体的 `char* sl_k` 遮蔽）→ incompatible pointer type。
           * 元素类型从字面量 / 具名数组 / 内置返回函数的元素表取。
           */
          let el = 'long long';
          if (n.iterable.type === 'ArrayLiteral' && (n.iterable.elements || []).length > 0) el = exprType(n.iterable.elements[0]);
          else if (n.iterable.type === 'Identifier') {
            el = elemTypes.get(n.iterable.name) || arrayElementTypes.get(n.iterable.name) || 'long long';
          } else if (n.iterable.type === 'Call' || n.iterable.type === 'FunctionCall') {
            const icn = n.iterable.callee?.name || '';
            el = BUILTIN_ARRAY_ELEM_TYPES[icn] || 'long long';
          }
          cSetType(n.variable, el);
          if (el !== 'long long' && !elemTypes.has(n.variable)) {
            /**
             * 循环变量自身的元素类型：二维数组（元素是数组）取内层类型，
             * `for r in board { for c in r }` 的 c 才是 `char*`
             * （scn_backtracking）。
             */
            const innerEl = (el === 'SlArray*' && n.iterable.type === 'Identifier')
              ? (twoDInnerElemTypes.get(n.iterable.name) || '') : '';
            elemTypes.set(n.variable, innerEl || el);
          }
        }
        else if (itT === 'SlMap*') {
          /** map 迭代产出键（字符串）——mapKeys 的既有序列 */
          if (n.iterable.type === 'Identifier') cSetType(n.iterable.name, 'SlMap*');
          cSetType(n.variable, 'char*');
        }
      }
      if ((n.type === 'BinaryExpr' || n.type === 'Binary' || n.type === 'BinaryOp')
          && ['-', '*', '/', '%', '&', '|', '^', '<<', '>>', '<', '>', '<=', '>='].includes(String(n.operator ?? ''))) {
        for (const side of [n.left, n.right]) {
          if (side?.type === 'Identifier'
              && params.some((p0: any) => (typeof p0 === 'string' ? p0 : p0.name) === side.name)) {
            cSetType(side.name, 'long long');
          }
        }
      }
      if (n.type === 'Member' && n.computed && n.property?.type === 'Identifier') {
        const pn2 = n.property.name;
        /**
         * 只有**数组**下标才是"该形参是数字"的证据；映射的键可以是字符串
         * （`graph[airport]` 里 airport 是 char*）。对象已知是映射时跳过。
         */
        const objT = n.object ? exprType(n.object) : '';
        if (objT !== 'SlMap*' && params.some((p0: any) => (typeof p0 === 'string' ? p0 : p0.name) === pn2)) {
          cSetType(pn2, 'long long');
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
        /**
         * **闭包形参的映射证据**（第五十七轮）：`keys(m)` / `values(m)` 的
         * 首实参若是形参，它就是映射。缺这条时 `fn(m1 m2) { for k in keys(m1) … }`
         * 的形参停在 `long long`，生成 `sl_map_keys(<long long>)` 与
         * `(SlArray*)sl_m1` 的混合形态（`scn_window_advanced` 8 条）。
         */
        if (cn === 'keys' || cn === 'values' || cn === 'mapKeys' || cn === 'mapValues' || cn === 'has') {
          const isParam = params.some((p: any) => (typeof p === 'string' ? p : p.name) === recv);
          if (isParam) cSetType(recv, 'SlMap*');
        }
      }
      for (const k of Object.keys(n)) {
        if (k === 'type') continue;
        const ch = n[k];
        if (Array.isArray(ch)) ch.forEach(scan);
        else if (ch && typeof ch === 'object') scan(ch);
      }
    };
    const savedParamElemSuppress = closureParamElemSuppress;
    {
      const twoD = closureTwoDParamNames(params, cbody);
      closureParamElemSuppress = new Set([...paramNamesSet].filter((p) => !twoD.has(p)));
    }
    cbody.forEach((s: any) => scan(s));
    /**
     * **返回类型求值切到闭包自己的表**（原有行为）：此时 `varTypes` 已完备，
     * `exprType(return 表达式)` 能看到本闭包的局部结论。
     */
    funcLocalVarTypes.set(tmpKey, varTypes);
    currentFuncName = tmpKey;
    currentClosureCaptured = null;
    /**
     * **保留外层函数名供元数据类型回查**：`return tokens[pos]` 的元素类型
     * （`funcParamElemTypes['parseExpression']['tokens']`）登记在外层，
     * 置 null 会让混合数组元素退化成 long long（scn_hell_suite_2 的 parseExpression）。
     */
    currentClosureOuterFn = savedCfn;
    let retType = 'long long';
    /** 排除自递归后仍有 return 证据 ⇒ retType=long long 是「确定整数」而非「未知」。 */
    let retEvidence = false;
    /**
     * **任何分支返回动态值 ⇒ 闭包按 `SlValue` 返回**。原来的返回类型只看
     * **顶层** Return，`fn peek() { if … { return tokens[pos] } return null }`
     * 只看到 `return null`（long long），元素明明是异构数组也不装箱
     * （scn_hell_suite_2 的 parseExpression）。这里递归收集所有 Return
     * （跳过更深层闭包），SlValue 优先级最高。
     */
    const selfName = (fnNode && fnNode.name) || '';
    {
      const retVals: any[] = [];
      const collectRets = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { n.forEach(collectRets); return; }
        if (n.type === 'Function' || n.type === 'Arrow' || n.type === 'ArrowFunction' || n.type === 'FunctionDef') return;
        if ((n.type === 'Return' || n.type === 'ReturnStatement') && n.value) { retVals.push(n.value); return; }
        for (const k of Object.keys(n)) {
          if (k === 'type') continue;
          const v = (n as any)[k];
          if (v && typeof v === 'object') collectRets(v);
        }
      };
      cbody.forEach(collectRets);
      /**
       * **自递归调用的返回值不算动态证据**：`query(n …) { … return query(…) + query(…) }`
       * 的分析期还查不到自己的闭包返回类型（定点第一轮），递归分支会给出
       * `SlValue`，把整个闭包染成混合返回（调用点按堆指针取数 → 垃圾值，
       * hell_suite_4 的 segTree.query）。跳过自调用后其余分支（数字）就能定稿。
       */
      const effRets = selfName ? retVals.filter((rv) => !mentionsSelfCall(rv, selfName)) : retVals;
      retEvidence = effRets.length > 0;
      for (const rv of effRets) {
        if (exprType(rv) === 'SlValue') { retType = 'SlValue'; break; }
      }
      /**
       * **字符串 + 非字符串混合返回 ⇒ `SlValue`**：`(x) => { if ok { return true }
       * return "TOO_SHORT" }` 这类规则闭包，静态选 `char*` 会把 `true`
       * 变成字符串、选 `bool` 会把 `"TOO_SHORT"` 截成指针。动态类型才是解释器
       * 的语义（scn_validator_pattern）。
       */
      if (retType === 'long long') {
        const rtSet = new Set<string>();
        for (const rv of effRets) rtSet.add(exprType(rv));
        const hasStr = rtSet.has('char*');
        const hasNonStr = [...rtSet].some((t) => t !== 'char*' && t !== 'long long');
        if (hasStr && hasNonStr) retType = 'SlValue';
        /**
         * **闭包 + 非闭包混合返回 ⇒ `SlValue`**：柯里化
         * `(x) => { … if len == arity { return applyFunc(...) } return curried(...) }`
         * 一个分支返回数字、另一个返回闭包。静态选闭包类型会把数字位模式当
         * 指针解引用（hell_suite_2 的 curry，0xC0000005）。动态值是解释器语义。
         */
        const hasClosure = [...rtSet].some((t) => isClosureType(t));
        const hasPlain = [...rtSet].some((t) => !isClosureType(t));
        if (hasClosure && hasPlain) retType = 'SlValue';
        /**
         * **自递归闭包返回容器 → 采纳非递归分支的具体类型**（2026-11-20）。
         * `rtSet` 上面只用来判 SlValue / 字符串混合 / 闭包混合，没用来定稿：
         * retType 一直停在 'long long'，随后顶层兜底又跳过唯一的自递归 return，
         * 于是 `fn makeTree(d) { if d==0 { return {left:null right:null} }
         *   return {left:makeTree(d-1) right:makeTree(d-1)} }` 被推成整数 ——
         * 生成 `static long long sl_closure_makeTree(...)` 里 return map 指针，
         * gcc 报 -Wint-conversion（bench/industry 与 _clc 两例）。
         * effRets 已排除自递归证据，若它们一致给出某个非 long long 的具体类型，
         * 就是可信的类型，直接采纳（数组/对象/字符串等）。
         */
        if (retType === 'long long') {
          const concrete = [...new Set([...rtSet].filter((t) => t !== 'long long'))];
          if (concrete.length === 1) retType = concrete[0];
        }
      }
    }
    if (retType === 'long long') {
      for (const s of cbody) {
        if ((s.type === 'Return' || s.type === 'ReturnStatement') && s.value) {
          if (mentionsSelfCall(s.value, selfName)) continue;
          const et = exprType(s.value);
          if (et !== 'long long') { retType = et; break; }
        }
      }
    }
    currentFuncName = savedCfn;
    currentClosureCaptured = savedClCap;
    currentClosureOuterFn = savedClOuter;
    closureParamElemSuppress = savedParamElemSuppress;
    funcLocalVarTypes.delete(tmpKey);
    return { varTypes, elemTypes, retType, retEvidence: retType === 'long long' && retEvidence };
  }

  /**
   * 把 `return <expr>;` 改写成 `return (long long)(<expr>);`——
   * 只在**顶层**分号处收尾，跳过字符串与括号内部（见调用点的说明）。
   */
  function rewriteReturnCasts(code: string): string {
    const isIdent = (ch: string): boolean => !!ch && /[A-Za-z0-9_$]/.test(ch);
    let out = '';
    let i = 0;
    while (i < code.length) {
      const idx = code.indexOf('return', i);
      if (idx < 0) { out += code.slice(i); break; }
      if (isIdent(code[idx - 1]) || isIdent(code[idx + 6])) {
        out += code.slice(i, idx + 6); i = idx + 6; continue;
      }
      out += code.slice(i, idx);
      let j = idx + 6;
      let depth = 0;
      let inStr: string | null = null;
      let ended = false;
      for (; j < code.length; j++) {
        const ch = code[j];
        if (inStr) {
          if (ch === '\\') { j++; continue; }
          if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === '"' || ch === "'") { inStr = ch; continue; }
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) break; depth--; }
        else if (ch === ';' && depth === 0) { ended = true; break; }
      }
      const expr = code.slice(idx + 6, j).trim();
      if (!ended || !expr || expr.startsWith('(long long)')) {
        out += code.slice(idx, Math.min(j + 1, code.length));
      } else {
        out += `return (long long)(${expr});`;
      }
      i = j + 1;
    }
    return out;
  }

  /**
   * 全部函数（含嵌套闭包）各自拥有过的局部名之并集 —— 见 `isProgramTopVar` 的说明。
   * 延迟构建：`funcOwnedLocals` 在符号分析阶段才填满。
   */
  let cachedFuncLocalUnion: Set<string> | null = null;
  function funcLocalNameUnion(): Set<string> {
    if (!cachedFuncLocalUnion && funcOwnedLocals.size > 0) {
      const s = new Set<string>();
      for (const owned of funcOwnedLocals.values()) for (const v of owned) s.add(v);
      cachedFuncLocalUnion = s;
    }
    return cachedFuncLocalUnion || new Set<string>();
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
    /** 嵌套闭包自己的局部名（不是本闭包的捕获），见下方 scanCaptured 的用法。 */
    const nestedClosureLocals = new Set<string>();

    const scanCaptured = (node: any, localScope: Set<string>) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Identifier' && node.name) {
        const n = node.name;
        const topLevel = topLocals.has(n) || stringVars.has(n) || arrayVars.has(n) || objectVars.has(n) || instanceVars.has(n) || objectFields.has(n);
        /**
         * **类方法体没有 `currentFuncInitExprs`**（那是普通 `fn` 那条路设的），
         * 方法局部量只记在 `funcLocalVarTypes` 里。此前闭包里引用方法局部量
         * （`fn make() { y = 7  return fn() { return y } }`）一律看不见 →
         * 生成 `sl_y` 未声明（实测 mcl1.seed）。
         */
        const methodLocals = currentFuncName ? funcLocalVarTypes.get(currentFuncName) : undefined;
        const funcLevel = (currentFuncInitExprs && currentFuncInitExprs.has(n))
          || (methodLocals && methodLocals.has(n))
          /**
           * **捕获的捕获**（第四十二轮）：内层闭包引用"外层闭包已经捕获"的变量
           * （`curry(func arity) { fn curried(args) { return fn(x){ … arity … func … } } }`）
           * 时，上面两条都不命中（它们只查当前函数/方法作用域）→ 生成裸
           * `sl_arity`（undeclared）。`currentClosureCaptured` 正是外层闭包的捕获集，
           * 命中即按 local 继续向上转发。
           */
          || (currentClosureCaptured != null && currentClosureCaptured.has(n));
        const paramLevel = currentFuncParams && currentFuncParams.includes(n);
        /**
         * **用户绑定优先于内置名排除**（第三十五轮）：闭包变量 `find`
         * （`fn find(x) {...}` 脱糖形态）与内置 `find` 同名时，这里按内置名单
         * 直接跳过 → 闭包体内自递归 `find(...)` 不进 capturedVars → 调用
         * 落回 `sl_arr_find`（`undefined` 实参 + ptr-from-int）。
         * 作用域内存在用户绑定时，一律按用户名字处理。
         */
        const userBound = topLevel || funcLevel || paramLevel;
        /**
         * **外层的局部绑定优先于同名全局**（第五十九轮）。
         *
         * `inorder` 闭包里 `result = []` 是它自己的局部，内层 `traverse` 捕获的
         * 是这份局部；但全局也有 `result`（字符串），`topLevel` 先命中就把捕获
         * 记成 `top`（`char**`），初始化 `&sl_result` 与 ctx 字段 `SlArray**`
         * 错配（scn_hell_suite_4）。`methodLocals` / 外层闭包捕获集 / 形参都是
         * **确定的外层绑定**，必须压过按名字的全局集合；
         * `currentFuncInitExprs` 可能把嵌套闭包的局部也算进来（见 newArgs），
         * 仍排在 topLevel 之后。
         */
        const strictLocal = (methodLocals && methodLocals.has(n))
          || (currentClosureCaptured != null && currentClosureCaptured.has(n))
          || !!paramLevel;
        const initBinding = !!(currentFuncInitExprs && currentFuncInitExprs.has(n));
        /** 全局按名字的类型（不看外层局部，用于"同名全局 vs 闭包自己的结论"冲突判定）。 */
        const globalNameType = (gn: string): string => {
          if (stringVars.has(gn)) return 'char*';
          if (arrayVars.has(gn)) return 'SlArray*';
          if (objectVars.has(gn)) return 'SlMap*';
          if (setVars.has(gn)) return 'SlSet*';
          if (floatVars.has(gn)) return 'double';
          if (instanceVars.has(gn)) return `${clsCName(instanceVars.get(gn)!)}*`;
          /**
           * **动态值全局（`SlValue`）的捕获类型**：`saved = await …` /
           * `saved = Promise.resolve(…)` 这类顶层动态量不在上面任何集合里，
           * 原先一律按 `long long` 捕获 → ctx 字段 `long long*` 与全局 `SlValue`
           * 错配（`_ctx.saved = &sl_saved` 编译失败）。闭包捕获按实际全局类型。
           */
          if (varType(gn) === 'SlValue') return 'SlValue';
          return 'long long';
        };
        if (!localScope.has(n) && !nestedClosureLocals.has(n) && (userBound || !['print','len','push','reserve','withCapacity','pop','shift','map','filter','reduce','abs','sqrt','floor','ceil','round','pow','min','max','sin','cos','tan','log','exp','range','rangeRev','sort','reverse','indexOf','includes','join','sum','avg','upper','lower','trim','replace','substring','split','charAt','startsWith','endsWith','repeat','toString','str','num','int','float','toFloat','parseInt','parseFloat','type','typeof','keys','values','has','time','random','PI','E','clamp','slice','concat','unique','find','findIndex','every','some','forEach','flat','fill','strIndexOf','strIncludes','strLen','asin','acos','atan','atan2','log2','log10'].includes(n))) {
          if (strictLocal) {
            /**
             * **局部捕获的类型与外层变量冲突 ⇒ 按闭包局部**（第六十一轮）。
             *
             * `siftDown` 形参 `a` 是数组，闭包体 `tmp = a[root]` 的元素被别处
             * 同名映射值证据推成 `SlArray*`，而外层 `tmp` 是 `long long` ——
             * ctx 字段声明成 `SlArray*`，构造处 `_ctx.tmp = sl_tmp` 直接
             * int/pointer 错配。与同名全局冲突同一口径：闭包自己的结论不同时，
             * 按值捕获成闭包局部，不写穿外层。
             */
            const ltCap = closureVarTypes.get(n);
            const outerT = varType(n);
            const normT = (t: string) => (t === 'bool' ? 'long long' : t);
            /**
             * 外层是**动态值（`SlValue`）**时不按"冲突 ⇒ 闭包局部"处理：
             * 动态槽能装任意值，闭包里的推断差异只是"把闭包/容器塞进去"，
             * 按值捕获会丢掉写穿语义（`saved = resolve` 后 `saved(...)` 失效）。
             */
            if (ltCap && outerT && normT(ltCap) !== normT(outerT) && normT(outerT) !== 'SlValue') {
              bodyLocalVars.add(n);
            } else {
              capturedVars.set(n, 'local');
            }
          }
          else if (topLevel) {
            /**
             * **同名全局的类型与闭包自己的结论冲突 ⇒ 按闭包局部捕获**（第五十九轮）。
             *
             * `inorder` 里 `result = []` 与顶层 `result = "OK:" + …` 同名：
             * 按全局 `char*` 捕获会生成 `_ctx.result = &sl_result;`，与闭包实际的
             * `SlArray*` 用法错配（`SlArray** ← char**`）。与函数内的 shadow 同口径：
             * 闭包体有自己的类型证据时，按值捕获成闭包局部，不再写穿全局。
             */
            const ltCap = closureVarTypes.get(n);
            const gtCap = globalNameType(n);
            /** 顶层是动态值（`SlValue`）时同样按"写穿全局"处理，见上面的 strictLocal 分支。 */
            if (ltCap && gtCap && ltCap !== gtCap && gtCap !== 'SlValue') {
              bodyLocalVars.add(n);
            } else {
              capturedVars.set(n, 'top');
              capturedTopVars.add(n);
            }
          }
          else if (initBinding) capturedVars.set(n, 'local');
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
    const isProgramTopVar = (n: string): boolean => {
      if (trueTopVars.has(n)) return true;
      /**
       * **别的函数的同名局部不是顶层变量**（第四十八轮）：`funcOwnedLocals`
       * 给出"每个函数自己的局部名"（含嵌套闭包体里的赋值），取并集即可判断
       * 这个名字是否只属于某些函数。命中则不再按全局名字集合当成顶层。
       */
      if (funcLocalNameUnion().has(n)) return false;
      return topLocals.has(n) || stringVars.has(n) || arrayVars.has(n)
        || objectVars.has(n) || instanceVars.has(n) || objectFields.has(n);
    };
    const isFreeName = (tname: string): boolean =>
      !parentScopeVars.has(tname) && !paramNames.has(tname) && !isProgramTopVar(tname);
    const scanBodyLocals = (node: any) => {
      if (!node || typeof node !== 'object') return;
      /**
       * **Action 包装要拆开**（第五十九轮）：解析器把赋值语句包成
       * `Action{ target: Assignment }`，此前只认 `Assignment.target.name`，
       * 闭包体内的 `result = []` 一律看不见 → 局部没声明、被当成顶层变量捕获
       * （`_ctx.result` 初值是 `&sl_result`，与外层 `SlArray*` 字段错配）。
       */
      if (node.type === 'Action' && node.target && typeof node.target === 'object') {
        scanBodyLocals(node.target);
        return;
      }
      if ((node.type === 'Assignment' || node.type === 'VarDecl' || node.type === 'LetDecl') && node.target?.name) {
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
    body.forEach((s: any) => scanBodyLocals(s));    /**
     * **嵌套闭包自己的局部量不要被外层当成捕获**（第五十八轮）。
     *
     * `curried` 的体是 `return (x) => { newArgs = [] … }`；`newArgs` 属于
     * **箭头**。此前 scanCaptured 会走进嵌套箭头，而 `newArgs` 又被全局
     * `arrayVars` 按名字登记过（`push(newArgs …)`）→ 被当成顶层捕获，
     * ctx 里生成 `SlArray** newArgs`，初始化却是 `_ctx.newArgs = &sl_newArgs;`
     * —— `sl_newArgs` 在外层不存在（'sl_newArgs' undeclared）。
     *
     * 判据与「闭包自己的局部」一致：嵌套闭包里**新出现且不是外层绑定**的
     * 赋值目标，归属嵌套闭包本身。
     */
    {
      const scanNested = (node: any): void => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'Function' || node.type === 'ArrowFunction' || node.type === 'Arrow') {
          const inner = (n: any): void => {
            if (!n || typeof n !== 'object') return;
            if ((n.type === 'Assignment' || n.type === 'VarDecl' || n.type === 'LetDecl')
                && n.target?.type === 'Identifier' && n.target.name) {
              const tn = n.target.name;
              if (isFreeName(tn)) nestedClosureLocals.add(tn);
            }
            if ((n.type === 'ForIn') && typeof n.variable === 'string' && isFreeName(n.variable)) {
              nestedClosureLocals.add(n.variable);
            }
            for (const k of Object.keys(n)) {
              if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
              const ch = (n as any)[k];
              if (Array.isArray(ch)) ch.forEach(inner);
              else if (ch && typeof ch === 'object') inner(ch);
            }
          };
          inner(node);
          return;
        }
        for (const k of Object.keys(node)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = (node as any)[k];
          if (Array.isArray(ch)) ch.forEach(scanNested);
          else if (ch && typeof ch === 'object') scanNested(ch);
        }
      };
      body.forEach(scanNested);
    }
    /**
     * **闭包自有类型结论要在捕获分类之前算出来**（第五十九轮）：捕获分类要用
     * `closureVarTypes` 判断"同名全局类型 vs 闭包自己的类型"是否冲突。
     * 与分析期的沙箱化结论同源（computeClosureTypes 只读 AST，无副作用）。
     */
    const ctInfo = computeClosureTypes(
      fnNode,
      paramTypeHints.length > 0 ? paramTypeHints : (closureParamHints.get(fnNode.name) || []),
    );
    const closureVarTypes = ctInfo.varTypes;
    const closureElemTypes = ctInfo.elemTypes;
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
    /**
     * **闭包自有局部量一律给出显式结论**（第五十一轮）：声明处用的是
     * `closureVarTypes.get(v) || 'long long'`，但 `varType` 查不到时会回落到
     * 全局按名字集合 —— 两处不一致就会生成
     * `{ SlArray* _old = sl_parent; … sl_release_arr(_old); }` 对
     * `long long sl_parent`（hell_suite_4 的 bubbleUp）。这里把缺失项补成
     * `long long`，让"本函数局部类型优先"在整条链路上成立。
     */
    for (const v of bodyLocalVars) {
      if (paramNames.has(v) || capturedVars.has(v)) continue;
      if (!closureVarTypes.has(v)) closureVarTypes.set(v, 'long long');
    }
    /**
     * **闭包形参数组的内层元素类型**：形参是 `SlArray*`、同名数组的全局
     * 元素类型已知时登记给闭包（`fn solve(board row)` 的 board 元素是
     * 行数组），否则 `for r in board` 按整数迭代（scn_backtracking）。
     */
    for (const pn of paramNames) {
      const ptP = closureVarTypes.get(pn) || varType(pn);
      if (ptP !== 'SlArray*' || closureElemTypes.has(pn)) continue;
      const ge = arrayElementTypes.get(pn);
      if (ge) closureElemTypes.set(pn, ge);
    }
    funcLocalVarTypes.set(fnName, closureVarTypes);
    funcLocalArrayElemTypes.set(fnName, new Map(closureElemTypes));

    const ctxStructName = `SlCtx_${fnName}_${cid}`;
    const ctxFields: string[] = [];
    if (captureThis) ctxFields.push(`    ${clsCName(thisClass)}* self;`);
    else if (selfMapUsed) ctxFields.push('    SlMap* self;');
    /** local 捕获是否按引用（只有不逃逸的数组回调才允许） */
    const localByRef = (kind: string): boolean => kind === 'top' || captureLocalsByRef;
    /** 本闭包捕获 `v` 是否按引用：顶层/回调按引用，或"不逃逸闭包共享外层标量"。 */
    const capByRef = (v: string, kind: string): boolean =>
      localByRef(kind) || (kind === 'local' && currentFrameByRefScalar(v));
    /**
     * 按值捕获的外层局部（ctx 里是一份拷贝）——它们被重新绑定时改成
     * 就地替换内容，见赋值路径的 `sl_arr_copy_into` 分支。
     */
    const valueCapturedLocals = new Set<string>();
    for (const [v, k] of capturedVars) {
      if (k === 'local' && !capByRef(v, k)) valueCapturedLocals.add(v);
    }
    const savedValueCapturedLocals = currentValueCapturedLocals;
    currentValueCapturedLocals = valueCapturedLocals;
    if (process.env.SEED_DBG_CAP && /findFirst|findLast/.test(fnName)) {
      console.error('[cap]', fnName, [...capturedVars.entries()], 'ct=', closureVarTypes.get('result'),
        'varType=', varType('result'), 'bodyLocal=', [...bodyLocalVars]);
    }
    /** ctx 里**闭包类型**的捕获字段（自递归闭包）——构造后需回填真实值，见下方构造模板。 */
    const closureCtxFields = new Set<string>();
    for (const [v, kind] of capturedVars) {
      let vt = varType(v);
      /**
       * **闭包自己的结论优先于按名字的全局结论**（第四十七轮）。
       *
       * `arrayVars` / `objectVars` 等集合是**全程序按名字**的，不区分函数：
       * `scn_hell_suite_4` 里 `parent = []`（并查集，数组）与 minHeap 闭包内的
       * `parent = floor((idx - 1) / 2)`（整数下标）同名。ctx 字段取全局 `varType`
       * 会把后者编成 `SlArray** parent`，于是
       *   `heap[parent]` → `sl_arr_get(*(heap), *(parent))`（下标是数组指针），
       *   `parent = <整数>` → `assignment to 'SlArray*' from 'long long'`
       * 共 9 条。`computeClosureTypes` 只看闭包体，是这个名字在此处的正确结论。
       */
      if (closureVarTypes.has(v) && varType(v) !== 'SlValue') vt = closureVarTypes.get(v)!;
      if (!vt) vt = 'long long';
      /**
       * 只回填**闭包自己**（自递归）。捕获的**外部闭包**（`union` 捕获 `find`）
       * 在构造时已由外层正确赋值，再按本闭包 ABI 回填会类型错配
       * （`assigning to SlClosure from SlClosure2`）。
       * 字段类型与局部声明都取自 `varType`（同源），因此回填不会错配；
       * 表格本身的 ABI 缺口在 `analyzeNode` 的 FunctionDef 分支修复。
       */
      if (isClosureType(vt) && v === fnName) closureCtxFields.add(v);
      if (capByRef(v, kind)) {
        ctxFields.push(`    ${vt}* ${v};`);
      } else {
        ctxFields.push(`    ${vt} ${v};`);
      }
      /**
       * **捕获变量的类型进入本闭包的类型表**（第五十八轮）。
       *
       * 内层闭包引用外层闭包的捕获（`curry` 的 `func` → `curried` → 箭头）时，
       * `varType` 只查本闭包自有局部与全局名字集合，拿不到 ctx 字段的真实类型：
       * 箭头里 `applyFunc(func …)` 的 `func` 会退成 long long
       * （`incompatible type for argument 1 of 'sl_applyFunc'`）。
       * 这里把 ctx 字段用的同一个结论记进 `closureVarTypes`，供内层与本体查询。
       */
      /**
       * **捕获变量也必须有显式结论**（第七十九轮）：ctx 字段类型（`vt`）就是闭包体内
       * 该名字的真实类型，缺失时 `varType` 会回落到全局同名集合。
       * 实测 `Decorator.addLogging` 的闭包捕获 `result`（ctx 字段 `long long`），
       * 但全局 `result` 是 `char*` → 赋值包装生成 `char* _old = _c->result;`，
       * 与 `long long` 字段冲突（scn_decorator_pattern 5 条）。
       * 这里连 `long long` 一起登记（此前跳过），与上面 bodyLocalVars 的口径一致。
       */
      if (!closureVarTypes.has(v)) closureVarTypes.set(v, vt);
    }

    /**
     * **前向引用的兄弟闭包**（互递归）：构造本闭包时兄弟变量尚未赋值。
     * 按值捕获会拷进垃圾/未初始化值，调用即崩溃；登记回填，待兄弟赋值语句
     * 之后立即把真实闭包写回 ctx 字段（见 `flushClosureCtxFixups`）。
     * 自递归（`v === fnName`）由 `closureCtxFields` 的回填覆盖，不重复处理。
     */
    const forwardClosureCaps: string[] = [];
    for (const [v, kind] of capturedVars) {
      if (v === fnName || localByRef(kind)) continue;
      const vt = closureVarTypes.get(v) || varType(v);
      if (!isClosureType(vt)) continue;
      if (isForwardLocalClosureName(v)) forwardClosureCaps.push(v);
    }
    const needsCtxPtr = forwardClosureCaps.length > 0;
    /** 构造后把 ctx 堆指针存进静态槽，供后续兄弟赋值时回填。 */
    const ctxPtrAssign = needsCtxPtr ? ` _curr_ctx_${cid} = _hp;` : '';
    if (needsCtxPtr) {
      funcDefs.push(`static void* _curr_ctx_${cid} = 0;`);
      for (const v of forwardClosureCaps) {
        registerClosureCtxFixup(v, `    (( ${ctxStructName}*)_curr_ctx_${cid})->${v} = sl_${v};`);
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
      /**
       * 形参槽位**一律**是 `long long`，里面放"栈上 `SlValue` 的地址"
       * （见 `closureArgBox` / `closureParamBind`）。不再有"直接声明成
       * `long long sl_x`"的旁路 —— 否则动态类型的实参在这一路上完全丢失。
       */
      closureParams.push(`long long sl_${pname}_arg`);
    }
    /**
     * **闭包形参进入闭包自己的类型表**（第五十八轮）。
     *
     * 下面把 `funcLocalVarTypes[fnName]` 设为 `closureVarTypes`，而后者此前
     * 只含"有 hint 的形参"。于是 `exprType(row)` 在闭包体内落回**全局按名字集合**
     * ——`row` 在别的函数里是数组（`solveNQueens` 的 `row = []`）→
     * `solve(row + 1)` 被编成 `sl_arr_concat(sl_row, …)`。
     * 形参是闭包自己的绑定，必须优先于任何同名全局结论。
     */
    params.forEach((p: any, pi: number) => {
      const pn = typeof p === 'string' ? p : p.name;
      if (!pn || closureVarTypes.has(pn)) return;
      const pt = closureParamTypes[pi] || 'long long';
      if (pt !== 'long long') closureVarTypes.set(pn, pt);
    });

    const savedFuncInitExprs2 = currentFuncInitExprs;
    const savedVarInited2 = new Set(varInitedInDecl);
    const savedClsName2: string | null = currentClassName;
    /**
     * 捕获 `this` 的闭包要保留类名（第七十九轮）：`inside init` 的
     * `(v) => this._resolve(v)` 生成方法调用 `sl_Promise__resolve(self, …)`，
     * 随后 `self` 被文本替换成 `_c->self`。此前一律置 null，`this._resolve(...)`
     * 落进未知分派，生成 `sl_unknown(sl_v)`（实测 scn_promise_like）。
     */
    currentClassName = captureThis ? thisClass : null;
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
      /**
       * **与上面 `closureParamTypes` 用同一套三级来源**（第三十九轮）：
       * 这里只查 `hint || varType`，漏了 `closureParamHints` / `closureVarTypes`，
       * 于是闭包形参的类型没进全局集合 —— `exprType(airport)` 在闭包体内
       * 落 `long long`，`graph[airport]` 的键生成 `sl_str_from_int(sl_airport)`
       * （实测 scn_eulerian_path 的 dfs 闭包 10 条）。
       */
      const pt = (pidx < paramTypeHints.length && paramTypeHints[pidx])
        ? paramTypeHints[pidx]
        : (closureParamHints.get(fnNode.name)?.[pidx] || closureVarTypes.get(pname) || varType(pname));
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
    /**
     * **闭包体生成期屏蔽形参的全局元素证据**（第六十一轮）。
     *
     * 分析期（computeClosureTypes）只在"对象是形参"时屏蔽；生成期同样要做，
     * 否则 `tmp = a[root]` 仍按别的函数里同名二维数组读成 `.aval`（SlArray*），
     * 与已判定为 long long 的 tmp / ctx 字段错配。
     * 二维用法（`grid[i][j]`）的形参不屏蔽：那正是它需要 SlArray* 元素证据的场景。
     */
    const twoDParams = closureTwoDParamNames(params, body);
    const savedBodyElemSuppress = closureParamElemSuppress;
    closureParamElemSuppress = new Set([...paramNames].filter((p) => !twoDParams.has(p)));
    currentFuncName = fnName;
    /**
     * **闭包形参也是形参**（第四十九轮）：此前这里把 `currentFuncParams` 清空，
     * 于是 `genCleanup` 的 `retExclude` 不含形参 → 出口释放**调用方拥有的**容器
     * 实参（`path` 在 base case 被 release，调用者随后再 release 一次 →
     * STATUS_HEAP_CORRUPTION 0xC0000374，scn_palindrome_problems）。
     * 普通 `fn` 那条路（9080 行）本来就设了形参名，这里与之对齐。
     */
    currentFuncParams = params.map((p: any) => (typeof p === 'string' ? p : p.name));
    const savedClosureCaptured = currentClosureCaptured;
    const savedClosureOuterFn = currentClosureOuterFn;
    currentClosureCaptured = new Set([...capturedVars.keys()]);
    currentClosureOuterFn = savedFuncName;
    const savedClosureSelfMap = currentClosureSelfMap;
    currentClosureSelfMap = selfMapUsed;

    /**
     * 形参的动态影子（见 `closureSlotFrames` 的说明）。**被捕获的形参不算**：
     * 内层闭包里它已被改写成 `_c->x`，那个 C 函数看不到外层的 `_pv_x`。
     */
    const slotFrame = new Map<string, string>();
    for (const p of params) {
      const pn = typeof p === 'string' ? p : p.name;
      if (!pn || capturedVars.has(pn)) continue;
      slotFrame.set(pn, `_pv_${pn}`);
    }
    closureSlotFrames.push(slotFrame);

    /**
     * 闭包体内的嵌套 `fn` 声明集合：用于识别"前向引用兄弟闭包"
     * （见 `isForwardLocalClosureName` / 互递归回填）。
     */
    const nestedClosureDecls = new Set<string>();
    for (const s of body) {
      if (s.type === 'FunctionDef' && s.name) {
        nestedClosureDecls.add(s.name);
      } else if (s.type === 'Assignment' || s.type === 'Assign') {
        const tt = s.target || s.left;
        const vv = s.value || s.right;
        if (tt?.type === 'Identifier' && tt.name && vv
            && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
          nestedClosureDecls.add(tt.name);
        }
      }
    }
    precomputeNestedClosureReturnTypes(body, fnName, [...paramNames]);
    beginClosureFrame(nestedClosureDecls, computeByRefCapturedScalars(
      body,
      closureVarTypes,
      params.map((p: any) => (typeof p === 'string' ? p : p.name))
    ));
    const savedClosureRetT = currentClosureReturnType;
    currentClosureReturnType = ctInfo.retType;
    const bodyCode = withoutPendingFinally(() => body.map((s: any) => {
      const code = cStmt(s, 1);
      /**
       * **前向引用的兄弟闭包赋值后立即回填 ctx**：`fn b()` 脱糖成
       * `b = fn(){…}`，赋值完成后其他闭包 ctx 里的旧（未初始化）值才能修正。
       */
      if (s.type === 'Assignment' || s.type === 'Assign') {
        const tt = s.target || s.left;
        const vv = s.value || s.right;
        if (tt?.type === 'Identifier' && tt.name && vv
            && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
          return code + flushClosureCtxFixups(tt.name);
        }
      }
      return code;
    }).join('\n'));
    currentClosureReturnType = savedClosureRetT;
    currentValueCapturedLocals = savedValueCapturedLocals;
    endClosureFrame();
    closureSlotFrames.pop();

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
      /**
       * **闭包自有局部量只信闭包体分析**（第四十八轮）：`varType` 会回落到
       * 全局按名字集合，而 `parent`（minHeap 闭包里的整数下标）在另一个函数里
       * 是数组 → 声明成 `SlArray* sl_parent`，`heap[parent]` 的整数运算全错
       * （hell_suite_4 4 条）。`computeClosureTypes` 只看闭包体，缺失时按
       * `long long` 兜底，不再借用别的作用域的同名结论。
       */
      const vt = closureVarTypes.get(v) || 'long long';
      if (isClosureType(vt)) {
        closureDecls.push(`    ${vt} sl_${v};`);
      } else if (vt === 'SlValue') {
        closureDecls.push(`    SlValue sl_${v} = sl_null();`);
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
    closureParamElemSuppress = savedBodyElemSuppress;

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
      /**
       * 闭包形参槽位里是"栈上 `SlValue` 的地址"（见 `closureArgBox`），
       * 这里按推断出的静态类型解箱。浮点也因此**不再被截断**。
       * 前面另存一份未解箱的影子值，供 `type()` / `len()` 按运行时 tag 处理。
       */
      if (slotFrame.has(pname)) paramCastLines.push(`    SlValue _pv_${pname} = sl_arg_val(sl_${pname}_arg);`);
      paramCastLines.push(closureParamBind(pt, pname));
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
        const access = capByRef(v, kind) ? `(*_c->${v})` : `_c->${v}`;
        bodyWithCtx = bodyWithCtx.replace(new RegExp(`(long long |char\\* |double |SlArray\\* |SlMap\\* )sl_${v} = `, 'g'), `${access} = `);
        bodyWithCtx = bodyWithCtx.replace(new RegExp(`(long long |char\\* |double |SlArray\\* |SlMap\\* )sl_${v};`, 'g'), `/* captured: ${v} */;`);
        bodyWithCtx = bodyWithCtx.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), access);
      }
    }

    /**
     * **闭包返回捕获的指针字段时补位级转型**（第五十七轮）。
     *
     * 闭包 ABI 固定 `long long (*)(void*, …)`，而链式 API 常写 `return self`
     * 让方法返回自身；返回类型仍是默认 `long long` 时生成 `return _c->self;`
     * —— `returning 'SlMap *' from a function with return type 'long long'`
     * （hell_suite_4 4 条、hell_suite_2 5 条）。这里把 `return _c-><字段>;`
     * 补成 `(long long)(…)`：按位转换不丢指针信息，调用方强转回来即可。
     */
    if (returnType === 'long long') {
      bodyWithCtx = bodyWithCtx.replace(/return (_c->\w+(?:\[\w+\])?|\(\*_c->\w+\));/g, 'return (long long)($1);');
    }

    if (returnType !== 'long long' && returnType !== 'SlValue') {
      /**
       * **return 表达式按顶层分号切分**（第四十一轮）。
       *
       * 原实现 `replace(/return ([^;]+);/g, …)` 会在**复合语句字面量内部**
       * 的第一个 `;` 处截断：
       *   `return ({ SlMap* _obj = sl_map_new(2); sl_map_set(…); _obj; })`
       * 被改写成 `return (long long)(({ SlMap* _obj = sl_map_new(2)); …`
       * —— gcc `expected ',' or ';' before ')'`（实测 syntax 族 13 条，
       * 集中在返回映射/闭包的对象字面量）。
       * 这里按括号深度扫描（跳过字符串），只在**顶层**分号处收尾。
       */
      bodyWithCtx = rewriteReturnCasts(bodyWithCtx);
    }

    if (fnNode.name && returnType !== 'long long') {
      closureReturnTypes.set(fnNode.name, returnType);
    }

    funcDefs.push(`${clcNoOptAttr(bodyWithCtx + footer)}static long long ${closureFnName}(${closureParams.join(', ')}) {\n${bodyWithCtx}${footer}\n}`);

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
        : abiType === 'SlClosure3' ? 'fn3' : abiType === 'SlClosure4' ? 'fn4'
        : abiType === 'SlClosure5' ? 'fn5' : abiType === 'SlClosure6' ? 'fn6'
        : abiType === 'SlClosure7' ? 'fn7' : 'fn8';
      if (ctxFields.length > 0) {
        const initFields: string[] = [];
        if (captureThis) initFields.push('    _ctx.self = self;');
      else if (selfMapUsed) initFields.push('    _ctx.self = ' + selfExpr + ';');
        for (const [v, kind] of capturedVars) {
          if (capByRef(v, kind)) {
            initFields.push(`    _ctx.${v} = &sl_${v};`);
          } else {
            /**
             * **按值捕获的容器/字符串要保留一份引用**（第七十九轮后续）：
             * `memoizeWithTTL` 的 `cache` 被闭包 ctx 按值拿走，外层函数
             * 返回前又 `sl_release_map(cache)` —— ctx 里留下已释放的映射
             * （advanced_memoization 0xC0000005）。容器 retain、字符串 strdup。
             */
            const capT = varType(v);
            const capVal = capT === 'SlMap*' ? `sl_map_retain(sl_${v})`
              : capT === 'SlArray*' ? `sl_arr_retain(sl_${v})`
              : capT === 'char*' ? `(sl_${v} ? strdup(sl_${v}) : NULL)`
              : `sl_${v}`;
            initFields.push(`    _ctx.${v} = ${capVal};`);
          }
        }
        /**
         * **自递归闭包：构造后回填自身字段**（第四十轮）。
         *
         * `fn explore(pos) { … explore(…) … }` 的构造是
         *   `sl_explore = ({ … _ctx.explore = sl_explore; … });`
         * —— 右侧读的是**尚未赋值**的 `sl_explore`（栈上未初始化），
         * 于是 `_c->explore` 是垃圾/空闭包：实测 scn_pathfinding 的
         * `explore` 无限递归 → 栈溢出 0xC00000FD（gcc 0 错误）。
         * 先把闭包构造到临时量，再回填 ctx 字段。
         */
        const rtg = closureRetTag(returnType);
        const bf = closureCtxFields.size > 0
          ? `\n    ${abiType} _cv${cid} = (${abiType}){ .${fnField} = ${closureFnName}, .ctx = _hp, .rtag = ${rtg} };\n`
            + [...closureCtxFields].map((v) => `    _hp->${v} = _cv${cid};`).join('\n')
            + `\n    _cv${cid};`
          : '';
        if (bf) {
          return `({ ${ctxStructName} _ctx = {0}; \n${initFields.join('\n')}\n    ${ctxStructName}* _hp = (${ctxStructName}*)malloc(sizeof(${ctxStructName}));${ctxPtrAssign} memcpy(_hp, &_ctx, sizeof(${ctxStructName}));${bf} })`;
        }
        return `({ ${ctxStructName} _ctx = {0}; \n${initFields.join('\n')}\n    ${ctxStructName}* _hp = (${ctxStructName}*)malloc(sizeof(${ctxStructName}));${ctxPtrAssign} memcpy(_hp, &_ctx, sizeof(${ctxStructName})); (${abiType}){ .${fnField} = ${closureFnName}, .ctx = _hp, .rtag = ${rtg} }; })`;
      }
      return `(${abiType}){ .${fnField} = ${closureFnName}, .ctx = NULL, .rtag = ${closureRetTag(returnType)} }`;
    }

    if (ctxFields.length > 0) {
      const initFields: string[] = [];
      if (captureThis) initFields.push('    _ctx.self = self;');
      else if (selfMapUsed) initFields.push('    _ctx.self = ' + selfExpr + ';');
      for (const [v, kind] of capturedVars) {
        if (capByRef(v, kind)) {
          initFields.push(`    _ctx.${v} = &sl_${v};`);
        } else {
          /** 按值捕获的容器/字符串保留一份引用（见上文 useClosure2 分支）。 */
          const capT = varType(v);
          const capVal = capT === 'SlMap*' ? `sl_map_retain(sl_${v})`
            : capT === 'SlArray*' ? `sl_arr_retain(sl_${v})`
            : capT === 'char*' ? `(sl_${v} ? strdup(sl_${v}) : NULL)`
            : `sl_${v}`;
          initFields.push(`    _ctx.${v} = ${capVal};`);
        }
      }
      const bf1 = closureCtxFields.size > 0
        ? `\n    SlClosure _cv${cid} = (SlClosure){ .fn = ${closureFnName}, .ctx = _hp, .rtag = ${closureRetTag(returnType)} };\n`
          + [...closureCtxFields].map((v) => `    _hp->${v} = _cv${cid};`).join('\n')
          + `\n    _cv${cid};`
        : '';
      if (bf1) {
        return `({ ${ctxStructName} _ctx = {0}; \n${initFields.join('\n')}\n    ${ctxStructName}* _hp = (${ctxStructName}*)malloc(sizeof(${ctxStructName}));${ctxPtrAssign} memcpy(_hp, &_ctx, sizeof(${ctxStructName}));${bf1} })`;
      }
      return `({ ${ctxStructName} _ctx = {0}; \n${initFields.join('\n')}\n    ${ctxStructName}* _hp = (${ctxStructName}*)malloc(sizeof(${ctxStructName}));${ctxPtrAssign} memcpy(_hp, &_ctx, sizeof(${ctxStructName})); (SlClosure){ .fn = ${closureFnName}, .ctx = _hp, .rtag = ${closureRetTag(returnType)} }; })`;
    }

    return `(SlClosure){ .fn = ${closureFnName}, .ctx = NULL, .rtag = ${closureRetTag(returnType)} }`;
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
    if (t === 'char*') return 'SL_BOX_STR';
    if (t === 'SlArray*') return 'SL_BOX_ARR';
    if (t === 'SlMap*') return 'SL_BOX_MAP';
    if (t === 'double') return 'SL_BOX_DBL';
    if (t === 'bool') return 'SL_BOX_BOOL';
    return 'SL_BOX_INT';
  }

  /** 值表达式 → `SlValue`（`SlValue` 本身就是动态值，原样使用）。 */
  function boxValExpr(t: string, expr: string): string {
    if (t === 'SlValue') return expr;
    return `${boxFnForType(t)}(${t === 'long long' ? '(long long)' : ''}${expr})`;
  }

  /**
   * 实参是否已是动态值（`SlValue`）。
   *
   * 集合内置（`setAdd/setHas/setDelete` 等）走 `boxFnForType(exprType(arg))`，
   * 但 `exprType` 有副作用（会补字段证据），在同一个实参上可能与 `cExpr`
   * 的结论不一致：`cExpr` 已生成裸 `sl_map_get(...)`（SlValue），装箱处
   * 却按 `long long` 套了 `SL_BOX_INT(...)` → gcc `aggregate value used where
   * an integer was expected`（自举 `collectCharVarsFromStmts` 的 `v.name`）。
   * 这里用**结构性判断**（局部量是否为 `SlValue`）兜住，避免再受副作用影响。
   */
  function isDynamicArg(argExpr: any): boolean {
    if (!argExpr) return false;
    if (argExpr.type === 'Identifier') return varType(argExpr.name) === 'SlValue';
    if (argExpr.type === 'Member' && !argExpr.computed && argExpr.object?.type === 'Identifier') {
      const on = argExpr.object.name;
      const p = typeof argExpr.property === 'string' ? argExpr.property : (argExpr.property?.name || '');
      const fb = (on && p) ? (fieldTypeHints.get(`${on}_${p}`) || '') : '';
      // 与 cExpr 的 `objIsSlValue` 同一闸门：有对象级强字段提示时按提示类型取。
      return varType(on) === 'SlValue' && !fb && !fieldArrayNameHints.has(p);
    }
    return exprType(argExpr) === 'SlValue';
  }

  /**
   * 集合内置的元素实参装箱：优先按**已生成的 C 形态**判断，避免 exprType
   * 的副作用导致"生成 `.sval` 却按 long long 装箱"之类的错配。
   */
  function boxSetElemArg(argExpr: any, code: string): string {
    if (isDynamicArg(argExpr)) return code;
    const s = code.trim();
    if (s.endsWith('.sval')) return `SL_BOX_STR(${code})`;
    if (s.endsWith('.mval')) return `SL_BOX_MAP(${code})`;
    if (s.endsWith('.aval')) return `SL_BOX_ARR(${code})`;
    if (s.endsWith('.dval')) return `SL_BOX_DBL(${code})`;
    return boxValExpr(exprType(argExpr), code);
  }

  /** map key 表达式：`sl_map_get/set` 的 key 形参是 `const char*`。 */
  function mapKeyExpr(keyNode: any, keyCode: string): string {
    const t = exprType(keyNode);
    if (t === 'char*') return keyCode;
    if (t === 'SlValue') return `sl_to_str(${keyCode})`;
    return `sl_str_from_int(${keyCode})`;
  }

  /**
   * **借用字符串放进容器前必须复制**（第七十九轮后续）。
   *
   * 数组/映射释放时会 `free(SL_STR.sval)`（容器**拥有**字符串），而
   * `push(stack currentStr)` 传的是变量持有的指针：变量稍后重新赋值会
   * `sl_release_str` 释放同一块 → 容器里留下悬垂指针 → 0xC0000005 / 堆损坏
   * （scn_decode_string）。字面量（只读段）、标识符、成员/下标读取都是借用，
   * 统一 `strdup`；函数调用返回的字符串是自有，不再复制。
   */
  function dupBorrowedStr(t: string, exprNode: any, code: string): string {
    if (t !== 'char*' || !exprNode) return code;
    const borrowed = exprNode.type === 'StringLiteral' || exprNode.type === 'TextLiteral'
      || exprNode.type === 'Identifier' || exprNode.type === 'Member'
      || exprNode.type === 'MemberExpression';
    return borrowed ? `strdup(${code})` : code;
  }

  /**
   * **对象字面量方法（闭包）的 arity 登记**（第三十七轮）：字段名 → 参数个数。
   *
   * `{ add: fn(x) { … } }` 的方法值此前走 `boxFnForType` 的 `sl_int(<SlClosure>)`
   * （gcc: cannot cast struct to long long），调用点则生成
   * `sl_closure_call1(sl_unknown, …)`（名字丢失）。现在：
   *   - 装箱：`sl_ptr(<heap SlClosure*>)`；
   *   - 调用：`sl_closure_callN(*(SlClosureN*)sl_map_get(obj,"m",…).pval, …)`。
   * 按字段名（非"接收者_字段"）登记，与仓库既有的按名集合同一粒度。
   */
  const mapClosureMethodArity = new Map<string, number>();
  /** 对象字面量方法闭包的返回标签（按字段名），调用点据此决定是否 `sl_closure_val` 解码。 */
  const mapClosureMethodRetTag = new Map<string, string>();
  const isFnLiteral = (v: any): boolean =>
    !!v && (v.type === 'Function' || v.type === 'ArrowFunction' || v.type === 'Arrow');
  /** 把闭包复合字面量装箱成堆上的 `SlValue`（SL_PTR）——map 持有期间函数指针有效。 */
  const boxClosurePtr = (closureCode: string, closureType: string): string => {
    const id = ++_tempIdCounter;
    return `sl_ptr(({ ${closureType}* _cp${id} = (${closureType}*)malloc(sizeof(${closureType})); *_cp${id} = ${closureCode}; (void*)_cp${id}; }))`;
  };
  /**
   * **闭包元素的安全解箱**：数组里可能存 `null`（`arr[i] = null` 解绑回调），
   * 直接 `*(SlClosure*)pval` 会解引用 NULL。空值按零初始化结构体（`.fn == NULL`，
   * 与 `cb != null` 的判空一致）。实测 scn_observer_pattern 的 unsubscribe。
   */
  const closureElemAccess = (closureType: string, valExpr: string): string => {
    const id = ++_tempIdCounter;
    return `({ SlValue _ev${id} = ${valExpr}; _ev${id}.pval ? *((${closureType}*)_ev${id}.pval) : (${closureType}){0}; })`;
  };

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
    /* 动态值（`SlValue`）的字段读取：取映射成员。 */
    if (ot === 'SlValue') return `(${raw}).mval`;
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
      /**
       * **与 `computeClosureTypes` 同口径**：字符串 + 非字符串混合返回的
       * 回调用 `SlValue`（内联 map/filter/reduce 的输出分支按它选型）。
       */
      const rtSet = new Set<string>();
      const selfN = (fnNode && fnNode.name) || '';
      const collect = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { n.forEach(collect); return; }
        if (n.type === 'Function' || n.type === 'Arrow' || n.type === 'ArrowFunction' || n.type === 'FunctionDef') return;
        if ((n.type === 'Return' || n.type === 'ReturnStatement') && n.value) {
          /* 自递归调用（含嵌套在运算里）的返回类型此时不可知，不作为动态证据。 */
          if (selfN && mentionsSelfCall(n.value, selfN)) return;
          rtSet.add(exprType(n.value));
          return;
        }
        for (const k of Object.keys(n)) {
          if (k === 'type') continue;
          const v = (n as any)[k];
          if (v && typeof v === 'object') collect(v);
        }
      };
      collect(body);
      if (rtSet.has('SlValue')) return 'SlValue';
      if (rtSet.has('char*') && [...rtSet].some((t) => t !== 'char*' && t !== 'long long')) return 'SlValue';
      /* 闭包 + 非闭包混合返回（柯里化链）同样按动态值处理。 */
      if ([...rtSet].some((t) => isClosureType(t)) && [...rtSet].some((t) => !isClosureType(t))) return 'SlValue';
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
        if (numberLiteralIsDouble(expr)) return 'double';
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
      case 'Await':
        return 'SlValue';
      case 'Identifier': {
        // `this` 在 AST 里也是 Identifier（`{type:'Identifier', name:'this'}`）。
        if (expr.name === 'this') {
          return currentClassName ? `${clsCName(currentClassName)}*` : 'long long';
        }
        // for-in 循环变量：只在其循环体生成期间存在，优先级最高（见 forInElemTypes 的说明）
        if (forInElemTypes.has(expr.name)) return forInElemTypes.get(expr.name)!;
        if (numericLoopVars?.has(expr.name)) return 'long long';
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
        /**
         * 形参类型优先于全局按名集合（与 `varType` 同口径）：顶层同名数组
         * 会把 `fn add(a b)` 的 `a` 误判成 `SlArray*`（extended-features.seed）。
         */
        if (currentFuncName) {
          const fpt = funcParamTypes.get(currentFuncName);
          const fpp = currentFuncParams;
          if (fpt && fpp) {
            const idx = fpp.indexOf(expr.name);
            if (idx >= 0 && idx < fpt.length && !isLocalNotParam(currentFuncName, expr.name)) return fpt[idx];
          }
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
        if (instanceVars.has(expr.name)) return `${clsCName(instanceVars.get(expr.name)!)}*`;
        if (topLocalClassPtrTypes.has(expr.name)) return topLocalClassPtrTypes.get(expr.name)!;
        if (closureTypeVars.has(expr.name)) {
          const pc = closureParamCounts.get(expr.name) || 1;
          return closureTypeForParams(pc);
        }
        if (boolVars.has(expr.name)) return 'bool';
        if (floatVars.has(expr.name)) return 'double';
        /* 顶层动态变量（初值静态类型是 `SlValue`）。 */
        if (topDynamicVars.has(expr.name)) return 'SlValue';
        if (classDefs.has(expr.name)) return 'long long';
        noteTypeHole('unknown-identifier', expr.name || '?');
        return 'long long';
      }
      case 'ArrayLiteral':
        return 'SlArray*';
      case 'ThisExpression':
      case 'This':
      case 'ThisExpr':
        return currentClassName ? `${clsCName(currentClassName)}*` : 'long long';
      case 'ObjectLiteral':
      case 'Object':
        return 'SlMap*';
      case 'Member': {
        if (expr.computed) {
          const oname = expr.object?.name || '';
          /**
           * 闭包形参：一律不看外层/全局的元素证据（第六十一轮）。
           * 必须最优先——`computeClosureTypes` 扫描期 `currentFuncName` 仍指向
           * 外层函数，`bodies[ai]` 会命中外层 `localArrayElementTypes['bodies']`
           * 而把形参当二维数组（bench_industry 的 advance）。
           */
          if (expr.object?.type === 'Identifier' && closureParamElemSuppress && closureParamElemSuppress.has(oname)) {
            return 'long long';
          }
          /**
           * **本函数自己登记的元素类型优先于按名字的全局表**（第六十一轮）。
           *
           * `queue = ["0"]` 是 graphBfsTest 的局部数组（元素 char*），但同名量
           * 在别的函数里是数字数组，全局 `arrayElementTypes['queue']` 是 long long。
           * 原先先查全局，`queue[qi+1]` 被读成整数、`node = queue[0]` 也按整数读
           * （`sl_arr_get`），字符串被当 long long 传递。
           * 与 `varType` / Identifier 分支同一原则：本函数局部结论优先。
           */
          if (expr.object?.type === 'Identifier' && currentFuncName) {
            /**
             * **形参数组的显式元素标注**（`fn f(a: [double])`）：`a[0]` 必须是 double。
             *
             * 缺这一步时，`fn vcross(a: [double] b: [double]) { return [a[1]*b[2]-...] }`
             * 的数组字面量被判成"全整数"，生成 `sl_arr_from_ints((long long[]){...})`
             * —— 叉积被截断成 0，路径追踪的法线全废。显式标注是作者写死的约束，
             * 优先级高于按用法推断。
             */
            const annE = funcParamAnnotElemTypes.get(currentFuncName)?.get(oname)
              || (currentClosureOuterFn ? funcParamAnnotElemTypes.get(currentClosureOuterFn)?.get(oname) : undefined);
            if (annE) return annE;
            // 调用点元素证据（`f(["a" "b"])` ⇒ char*）优先于按用法推的结论。
            // 闭包体里形参的元素类型登记在外层函数名下，需回查 currentClosureOuterFn。
            const callE = funcParamElemTypes.get(currentFuncName)?.get(oname)
              || (currentClosureOuterFn ? funcParamElemTypes.get(currentClosureOuterFn)?.get(oname) : undefined);
            if (callE && callE !== 'long long') return callE;
            const lat = funcLocalArrayElemTypes.get(currentFuncName);
            if (lat && lat.has(oname)) {
              const et = lat.get(oname)!;
              /**
               * 本函数的 `long long` 是"没推出来"的默认值，不是具体证据：
               * 全局按名表有具体元素类型时采用全局（与 cExpr 的同一口径，
               * 见 cExpr Member computed 的 `localE !== 'long long'` 判断）。
               * 不一致时 `push(newRunning running[i])` 会按整数装箱，而读取侧
               * 生成 `sl_map_retain(...mval)`（hell_suite_2）。
               */
              if (et && et !== 'long long') return et;
              if (funcLocalExplicitNumElems.get(currentFuncName)?.has(oname)) return 'long long';
              const g = arrayVars.has(oname) ? arrayElementTypes.get(oname) : undefined;
              if (g && g !== 'long long') return g;
              if (et) return et;
            }
          }
          /**
           * **本函数的局部数组不要回退全局同名元素结论**（与 cExpr 同口径）。
           * `cost_dp` 的 `paintHouse` 把二维 `dp` 的元素登记成 `SlArray*`，
           * 另一个函数的一维数值 `dp` 因此生成 `sl_arr_concat`。
           */
          if (expr.object?.type === 'Identifier'
              && currentFuncName
              && (funcLocalExplicitNumElems.get(currentFuncName)?.has(oname)
                  || ((currentFuncParams || []).includes(oname)
                      && funcParamNumericElemSuppress.get(currentFuncName)?.has(oname)))) {
            return 'long long';
          }
          if (expr.object?.type === 'Identifier' && arrayVars.has(oname) && arrayElementTypes.has(oname)
              && !(closureParamElemSuppress && closureParamElemSuppress.has(oname))) {
            return arrayElementTypes.get(oname)!;
          }
          if (expr.object?.type === 'Member' && expr.object.computed) {
            /**
             * **`m[k][i]`：m 的值是数组**（`push(graph[from] to)` 登记过
             * `funcMapArrayElemTypes['graph'] = char*`）。缺这条，`graph[airport][0]`
             * 按整数读，字符串指针被 atoll 成 0 后当机场名再查映射
             * （scn_eulerian_path 0xC0000005）。
             */
            const mvArrName = expr.object.object?.type === 'Identifier' ? expr.object.object.name : '';
            const mvArrT = mvArrName ? (
              funcLocalMapArrayElemTypes.get(currentFuncName || '')?.get(mvArrName)
              || (currentClosureOuterFn ? funcLocalMapArrayElemTypes.get(currentClosureOuterFn)?.get(mvArrName) : undefined)
              || topMapArrayElemTypes.get(mvArrName)
            ) : undefined;
            if (mvArrT && mvArrT !== 'long long') return mvArrT;
            const outerArrId0 = expr.object.object?.type === 'Identifier' ? expr.object.object.name : '';
            /* 二维数组内层元素类型（`board[i][j] == "."` 的证据）。 */
            if (outerArrId0 && twoDInnerElemTypes.has(outerArrId0)) return twoDInnerElemTypes.get(outerArrId0)!;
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
          if (expr.object?.type === 'Identifier') {
            const on0 = expr.object.name;
            /**
             * 闭包形参同理屏蔽全局映射值证据（第六十一轮）：`a[root]` 的 `a`
             * 是数组形参时，别的函数里 `a[k] = <数组>` 会把 `mapValueTypes['a']`
             * 登记成 `SlArray*` —— tmp 被捕成数组指针（siftDown）。
             */
            if (!(closureParamElemSuppress && closureParamElemSuppress.has(on0))) {
              const perFn0 = currentFuncName ? funcLocalMapValueTypes.get(currentFuncName) : undefined;
              if (perFn0?.has(on0)) return perFn0.get(on0)!;
              if (mapValueTypes.has(on0)) return mapValueTypes.get(on0)!;
            }
          }
          /**
           * **嵌套映射链**（第五十八轮）：`states[current][event]` —— 内层已知是
           * 映射时，外层按映射字段的默认值（字符串）读取，与普通成员访问的
           * 兜底一致（见下面 2104-2108）。
           */
          if (expr.object?.type === 'Member' && expr.object.computed
              && exprType(expr.object) === 'SlMap*') return 'char*';
          /**
           * `this.<f>[k]`：类字段容器的元素/值类型（第六十四轮）。
           */
          if (expr.object?.type === 'Member' && !expr.object.computed) {
            const f = thisFieldNameOf(expr.object);
            const ce = f ? classFieldElemTypes.get(f) : undefined;
            const cv = f ? classFieldMapValueTypes.get(f) : undefined;
            if (ce) return ce;
            if (cv) return cv;
          }
          // 字符串下标：`s[i]` 的元素是单字符字符串（与 cExpr 的 charAt 生成对齐）。
          if (exprType(expr.object) === 'char*') return 'char*';
          /**
           * **动态键访问映射**（`user[prop]`）：键在编译期未知，没有值类型证据时
           * 诚实结论是动态 `SlValue`（解释器同样按运行时值处理）。
           * 原先默认 `long long`，`print(user[prop])` 用 `%lld` 打印 0。
           */
          if (exprType(expr.object) === 'SlMap*') return 'SlValue';
          return 'long long';
        }
        const objName = expr.object?.name
          || (expr.object?.type === 'Member' ? memberChainKey(expr.object) : '')
          || '';
        const propName = typeof expr.property === 'string' ? expr.property : (expr.property?.name || '');
        /**
         * **静态字段**（`Singleton.instance`）：降级成的全局变量类型由
         * `staticFieldTypes` 给出（`= this` 的赋值 ⇒ 类指针）。
         * 缺这条时表达式落 `long long`，`Singleton(...)` 的返回值/比较按整数生成。
         */
        if (expr.object?.type === 'Identifier' && staticFieldClasses.has(expr.object.name) && propName) {
          const g = `${expr.object.name}_${propName}`;
          if (staticFieldTypes.has(g)) return staticFieldTypes.get(g)!;
        }
        /**
         * **冲突降级字段的权威判定**：必须在所有字段名级弱证据之前。
         * 字段一旦降级成 `SlValue`，旧的类型提示（`fieldTypeHints` 按实例记的
         * `q_a`、`objectFields` 等）不能覆盖它，否则成员读取生成按旧类型解箱。
         */
        if (objName && propName) {
          const ownerCls = (objName === 'this' || expr.object?.type === 'ThisExpression')
            ? currentClassName
            : (instanceVars.get(objName) || clsFromCName(varType(objName)) || '');
          if (ownerCls && upgradedDynamicFields.has(`${ownerCls}.${propName}`)) return 'SlValue';
        }
        /**
         * **映射值对象的字段**：`cache[k].value` —— `cache` 的值是映射，字段类型
         * 来自写入处的对象字面量（`mapValueFieldTypes`，见 computeClosureTypes）。
         */
        if (expr.object?.type === 'Member' && expr.object.computed
            && expr.object.object?.type === 'Identifier' && propName) {
          const mvft = mapValueFieldTypes.get(expr.object.object.name);
          if (mvft && mvft.has(propName)) return mvft.get(propName)!;
        }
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
        /**
         * **字段名级动态证据**（见 `fieldDynamicAnywhere` 的定义）：字段曾被
         * 动态形参初始化（`{ value: value }` 里 `value: any` 的容器字段），
         * 读/写一律按 `SlValue`。必须排在 `fieldNameHints` 的字符串启发式之前，
         * 否则 `value` 在别处的字符串用法会把它钉成 `char*`。
         */
        if (propName && fieldDynamicAnywhere.has(propName)) return 'SlValue';
        /**
         * **动态对象（`SlValue`）的成员访问是动态值**：放在对象级强证据之后、
         * 字段名级弱启发式（`fieldNameHints` 等）之前。否则同一个 `e.property`
         * 在生成侧按整数/字符串读、在装箱侧按另一类型装 → `SL_BOX_STR(sl_to_int(…))`，
         * 自举路径 C 的 `scanExprAssignNames` 崩溃于 `sl_map_get`。
         */
        if (expr.object && exprType(expr.object) === 'SlValue'
            && !fieldArrayNameHints.has(propName)
            && !(expr.object.type === 'Identifier' && expr.object.name === 'this')
            && expr.object.type !== 'ThisExpression') {
          return 'SlValue';
        }
        /* 按字段名的证据（见 fieldNameHints 的说明）：放在对象级查询之后、兜底之前。
           字面量初始化证据（数值/数组，见 ensureFieldLiteralTypesScanned）同属
           字段名级，必须在这几条查询前就绪。 */
        ensureFieldLiteralTypesScanned();
        /**
         * **数值字面量证据优先于「字段名=字符串」的用法证据**（第五十五轮）。
         *
         * `fieldNameHints` 是"字段出现在字符串拼接/与字符串字面量比较里"的**名字级**
         * 启发式；同名冲突时会把真正的数值字段判成字符串：
         *   `key = node.val + "," + …`  → val 进 fieldNameHints
         *   `if p.val != q.val`         → 生成 `sl_str_ne(<int>.sval, …)` → strcmp 野指针
         * 实测 `scn_tree_serialization` 0xC0000005。
         * 拼接处的整数本来就会由 `+` 分支 `sl_itoa` 转换，不需要把字段整体判成字符串。
         */
        if (propName && fieldNameHints.has(propName) && !fieldNumericAnywhere.has(propName)) return 'char*';
        /* 数组证据：该字段名出现在 for-in 的迭代对象里（见 fieldArrayNameHints）。 */
        if (propName && fieldArrayNameHints.has(propName)) return 'SlArray*';
        if (expr.object?.type === 'Identifier') {
          const otn = varType(objName);
          if (otn.startsWith('Sl') && otn.endsWith('*') && otn !== 'SlArray*' && otn !== 'SlMap*') {
            const cls2 = classDefs.get(clsFromCName(otn) || '');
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
        /**
         * **映射字段名与某个类的属性同名且该属性是容器/类指针** ⇒ 按该类型读。
         * `this.head.next` 里 `next` 是 Node 的属性（`SlMap*`），默认按字符串取会
         * 生成 `.sval` 并赋给 `SlMap*` 字段（scn_linked_list）。
         */
        if (propName) {
          for (const [, cs] of classDefs) {
            const pt = cs.properties.get(propName);
            if (pt && pt !== 'long long'
                && (pt === 'SlMap*' || pt === 'SlArray*' || (pt.startsWith('Sl') && pt.endsWith('*')))) {
              return pt;
            }
          }
        }
        /* 映射字段写点登记的容器值类型（见 `mapFieldValueTypes`）：优先于"默认按字符串取"。 */
        if (propName && !fieldNumericAnywhere.has(propName)) {
          const mvt = mapFieldValueTypes.get(propName);
          if (mvt) return mvt;
        }
        /* 构造字面量里的数值证据（见 `mapFieldNumericHints`）。 */
        if (propName && mapFieldNumericHints.has(propName)) return 'long long';
        if (propName && (objT0 === 'SlMap*' || varType(objName) === 'SlMap*')) {
          if (fieldDoubleAnywhere.has(propName) && !fieldNumericAnywhere.has(propName)) return 'double';
          if (!fieldNumericAnywhere.has(propName)) return 'char*';
        }
        /**
         * **对象本身是动态 `SlValue`**：`e.left` / `node.value` 这类成员访问，
         * cExpr 会生成动态映射读取 `sl_map_get(<obj>.mval, …)`（返回 `SlValue`）。
         * 类型必须与生成形态一致，否则调用点会把它 `sl_to_int` 后重新装箱成
         * 整数，映射指针被截断成 long long，再当映射用就是野指针。
         * 实测自举路径 C 的 `scanExprAssignNames(e.left)`（clc_cli_full）崩溃于
         * `sl_map_get`。只有"没有任何其它证据"时才走到这里，风险最小。
         */
        if (objT0 === 'SlValue') return 'SlValue';
        noteTypeHole('unknown-member', `${objName}.${propName}`);
        return 'long long';
      }
      case 'BinaryExpr':
      case 'Binary':
      case 'BinaryOp': {
        /**
         * **左右子表达式各只求一次类型**。
         *
         * 原先 `+` 分支先调 `isStringyExpr(left/right)`（内部又调 `exprType`），
         * 随后又为数组、动态值、最终类型各调一次 `exprType(left/right)` ——
         * 每个二元节点约 4 次递归，长表达式（`a+b+c+…`，左结合链）因此
         * 呈 4^n 爆炸：12 项字面量链要 4.2s，16 项 > 10min
         * （scn_math_operations 的 15s 超时）。
         * 把 `isStringyExpr` 内联成"已算出的静态类型 + 排除类构造调用"后，
         * 每个节点固定 2 次递归，整体恢复线性。
         */
        const lt = exprType(expr.left);
        const rt = exprType(expr.right);
        /**
         * **动态值优先于字符串/数组判断**（与 `cExpr` 的生成顺序一致）。
         *
         * `cExpr` 里任一侧是 `SlValue` 时，`+`/算术一律生成 `sl_v_*`（返回
         * `SlValue`）；但这里原先先判 `char*` 拼接、再判 `SlValue`，于是
         * `"r=" + coroutine.resume(c)` 的静态类型是 `char*`、实际表达式却是
         * `SlValue` —— `print` 走 `printf("%s", <SlValue>)`，输出空行。
         * 比较/逻辑运算仍产出 C 标量。
         */
        if (lt === 'SlValue' || rt === 'SlValue') {
          const scalarOps = new Set(['==', '!=', '===', '!==', '<', '>', '<=', '>=', '&&', '||']);
          return scalarOps.has(expr.operator) ? 'bool' : 'SlValue';
        }
        const leftStr = !!expr.left && !isUserClassCtorCall(expr.left) && lt === 'char*';
        const rightStr = !!expr.right && !isUserClassCtorCall(expr.right) && rt === 'char*';
        if (expr.operator === '+' && (leftStr || rightStr)) return 'char*';
        if (expr.operator === '+' && (lt === 'SlArray*' || rt === 'SlArray*')) return 'SlArray*';
        const cmpOps = new Set(['==', '!=', '<', '>', '<=', '>=']);
        if (cmpOps.has(expr.operator)) return 'bool';
        const bitOps = new Set(['&', '|', '^', '<<', '>>', '>>>', '&=', '|=', '^=']);
        if (bitOps.has(expr.operator)) return 'long long';
        /**
         * **`/` 恒为浮点除法**（第五十六轮，与 VM 对齐）。
         *
         * 解释器里 `5 / 2` 是 `2.5`、`4 / 2` 打印 `2`；CLC 对两个整数用 C 整除
         * 得到 `2`，于是 `i / 2 == floor(i / 2)` 这类奇偶判定**恒真**
         * （实测 `tests/seed/basic/sum_even.seed`：30 → 55）。
         */
        if (expr.operator === '/') return 'double';
        if (lt === 'double' || rt === 'double') return 'double';
        return 'long long';
      }
      case 'Call':
      case 'FunctionCall': {
        const calleeObj = expr.callee;
        const name = calleeObj?.name || (typeof calleeObj === 'string' ? calleeObj : 'unknown');
        /* 协程工厂调用返回**协程句柄**（运行时 SlValue）。 */
        if (coroFns.has(name)) return 'SlValue';
        /* 异步函数调用返回 Promise（运行时 SlValue）。 */
        if (asyncFns.has(name)) return 'SlValue';
        if (calleeObj?.type === 'Member') {
          const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          /* `Promise.*` 内建返回 Promise 值（SlValue）；用户自定义 `class Promise` 优先。 */
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'Promise'
              && !classDefs.has('Promise')) {
            return 'SlValue';
          }
          /* `coroutine.*` 内建返回类型。 */
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'coroutine') {
            /* done/running 返回 SlValue 布尔：`d = done(c)` 再 `print(d)` 显示 true/false。 */
            if (methodProp === 'status') return 'char*';
            return 'SlValue';
          }
          /**
           * **静态方法必须先于内置表判**：接收者是**类名**时，`exprType(类名)`
           * 走 identifier 分支给 `long long`（类名当值没有意义），于是下面那套
           * "从接收者类型找类"完全失效，`Result.map(...)` 落到数组内置
           * `arrayMethods.map` → `SlArray*`（实测 r4 被声明成 SlArray*）。
           */
          if (calleeObj.object?.type === 'Identifier' && classDefs.has(calleeObj.object.name)) {
            const sm = classDefs.get(calleeObj.object.name)!.methods.get(methodProp);
            if (sm) return sm.returnType;
          }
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
          /**
           * **对象字面量方法闭包的动态返回**：返回标签 `SL_RET_BOX` 时调用点
           * 生成 `sl_closure_val(...)`，类型必须同口径给 `SlValue`，否则消费方
           * 按整数处理（hell_suite_4 的 segTree.query）。
           */
          if (!calleeObj.computed && mapClosureMethodRetTag.get(methodProp) === 'SL_RET_BOX') return 'SlValue';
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
            if (methodProp === 'regGetString' || methodProp === 'regSubKeyAt' ||
                methodProp === 'openFileDialog' || methodProp === 'saveFileDialog') return 'char*';
            if (methodProp === 'regSubKeyCount' || methodProp === 'regDeleteKey' ||
                methodProp === 'regDeleteValue' || methodProp === 'shellExec' ||
                methodProp === 'messageBox' || methodProp === 'resize' ||
                methodProp === 'setFont' || methodProp === 'beep') return 'long long';
          }
          const objType = exprType(calleeObj.object);
          /* `p.then(...)` / `p.catch(...)`（p 是动态值 / promise）返回子 promise。 */
          if (objType === 'SlValue' && (methodProp === 'then' || methodProp === 'catch')) return 'SlValue';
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
          /* 返回类型未知 ⇒ 与 `genClosureCall` 同口径：动态 `SlValue`。 */
          return knownClosureReturn(name) || 'SlValue';
        }
        /**
         * **用户函数优先于同名内置**（与 cExpr Call 分支的 `emitDirectCall` 配套）：
         * `fn parseInt(str)` 的返回类型必须按用户函数算，否则
         * `Result.andThen(parseInt(a) …)` 的实参被当成 `long long`
         * 而不是 `SlMap*`（scn_result_type 运行期 0xC0000005）。
         */
        if (calleeObj?.type === 'Identifier' && userFuncNames.has(name)) {
          const urt = funcReturnTypes.get(name) || funcReturnTypes.get(cFuncName(name));
          return urt || 'long long';
        }
        /**
         * 小写 Promise 别名（与解释器/VM 一致）：`promise(executor)`、
         * `resolve/reject/all/race(...)`。用户函数 / 闭包变量同名时已在上面让位。
         */
        if (!userFuncNames.has(name) && !isClosureVarName(name)) {
          if (name === 'promise') return 'SlValue';
          if (name === 'resolve' || name === 'reject' || name === 'all' || name === 'race') return 'SlValue';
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
            name === 'matZeros' || name === 'matIdentity' ||
            name === 'matmulFast' ||
            name === 'gpuMatmulF32' || name === 'gpuMatmulF32Tiled' ||
            name === 'gpuDownload') return 'SlArray*';
        if (name === 'gpuUpload' || name === 'gpuMatmulR' || name === 'gpuFree') return 'long long';
        /* 设备常驻张量（OpenCL 训练闭环）：handle 是小整数，CE 返回标量 loss。 */
        if (name === 'gpuTensorTo') return 'SlArray*';
        if (name === 'gpuTensorCE') return 'double';
        if (name === 'gpuTensorReady' || name === 'gpuTensorError' || name === 'gpuTensorFrom' || name === 'gpuTensorFree' ||
            name === 'gpuTensorCEOff' || name === 'gpuTensorGather' ||
            name === 'gpuTensorIm2Col' || name === 'gpuTensorCol2Im' ||
            name === 'gpuTensorMaxpool' || name === 'gpuTensorMaxpoolBwd' ||
            name === 'gpuTensorAvgpool' || name === 'gpuTensorAvgpoolBwd' ||
            name === 'gpuTensorDwConv' || name === 'gpuTensorDwConvBwdX' || name === 'gpuTensorDwConvBwdW' ||
            name === 'gpuTensorBlockTo' || name === 'gpuTensorBlockFrom' ||
            name === 'gpuTensorConvGroup' || name === 'gpuTensorConvGroupBwdW' || name === 'gpuTensorConvGroupBwdX' ||
            name === 'gpuTensorPermute' ||
            name === 'gpuTensorMatmul' || name === 'gpuTensorMatmulTN' || name === 'gpuTensorMatmulNT' ||
            name === 'gpuTensorAddBias' || name === 'gpuTensorRelu' || name === 'gpuTensorReluBwd' ||
            name === 'gpuTensorSumRows' || name === 'gpuTensorAdamW') return 'long long';
        if (name === 'matDet') return 'double';
        if (name === 'pop') return 'long long';
        if (name === 'shift') return 'long long';
        if (name === 'reverse') return 'SlArray*';
        if (name === 'sort') return 'SlArray*';
        if (name === 'indexOf') return 'long long';
        if (name === 'includes' || name === 'contains') return 'long long';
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
        if (name === 'gpuBackend') return 'long long';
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
        if (name === 'toInt') return 'long long';
        if (name === 'toBinary' || name === 'toOctal' || name === 'toHex') return 'char*';
        if (name === 'parseBase') return 'long long';
        if (name === 'lastIndexOf') return 'long long';
        if (name === 'unshift') return 'long long';
        if (name === 'entries') return 'SlArray*';
        /**
         * 内置 `merge(a b)` 返回**新建映射**（第六十轮）。
         * 没有这条时 `merged = merge(a b)` 落 `long long`，
         * `keys(merged)` 生成 `sl_map_keys(pointer from integer)`（hell_suite_3）。
         */
        if (name === 'merge' && !userFuncNames.has('merge')) return 'SlMap*';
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
        if (classDefs.has(name)) return `${clsCName(name)}*`;
        if (calleeObj?.type === 'Member') {
          const objName = calleeObj.object?.name || '';
          const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          // 静态方法：接收者是类名，返回类型直接查类的方法表。
          if (objName && classDefs.has(objName)) {
            const m = classDefs.get(objName)!.methods.get(methodProp);
            if (m) return m.returnType;
          }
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
        /* 动态值（`SlValue`）里存的闭包：调用结果同样按动态值处理。 */
        if (calleeObj?.type === 'Identifier' && exprType(calleeObj) === 'SlValue') return 'SlValue';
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
        if (closureTypeVars.has(name) || isClosureType(closureRetLocal) || isClosureType(closureSelfRetT)
            || isClosureType(forInElemTypes.get(name))) {
          const crt = knownClosureReturn(name);
          /* 返回类型未知 ⇒ 与 `genClosureCall` 同口径：动态 `SlValue`。 */
          return crt || 'SlValue';
        }
        /**
         * **形参闭包**（`applyFunc(func …)` 的 `func`）：同样按动态返回处理。
         */
        if (currentFuncName && currentFuncParams) {
          const pidx = currentFuncParams.indexOf(name);
          if (pidx >= 0) {
            const fpt = funcParamTypes.get(currentFuncName);
            if (fpt && isClosureType(fpt[pidx])) return knownClosureReturn(name) || 'SlValue';
          }
        }
        return 'long long';
      }
      case 'UnaryExpr':
      case 'Unary':
        if (expr.operator === 'not' || expr.operator === '!') return 'bool';
        if (expr.operator === '~') return 'long long';
        if (expr.operator === '-') {
          const ot = exprType(expr.operand);
          /* 非数值（字符串/容器/类指针）取负在解释器里是 NaN，落地成 double。 */
          if (ot === 'char*' || ot === 'SlArray*' || ot === 'SlMap*'
              || (ot.startsWith('Sl') && ot.endsWith('*') && !isClosureType(ot))) return 'double';
          return ot;
        }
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
        if (classDefs.has(className)) return `${clsCName(className)}*`;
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
          t: numberLiteralIsDouble(e) ? 'double' : 'long long',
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
          const perFnM = currentFuncName ? funcLocalMapValueTypes.get(currentFuncName) : undefined;
          if (on && perFnM?.has(on)) return { t: perFnM.get(on)!, conf: 'strong' };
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
  /**
   * **字段名级动态证据**：某个对象字面量把动态值（`SlValue` 形参，如
   * `static Some(value) { return { hasValue: true value: value } }`）直接存进
   * 该字段。此时字段的读/写都必须按 `SlValue`（不能按 `.sval` 猜字符串）——
   * 否则 `Option.map` 里 `opt.value` 读映射对象会被当字符串指针，
   * 闭包参数解箱得到 NULL，运行期 0xC0000005（scn_option_monad / result_type）。
   */
  const fieldDynamicAnywhere = new Set<string>();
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
      else if (v.type === 'ObjectLiteral' || v.type === 'Object') {
        topLevelLiteralTypes.set(t.name, 'SlMap*');
        /**
         * **顶层映射字面量的"值是字符串数组"**（第五十轮）：`graph = { "A": ["B" "C"] }`
         * 的每个值都是同型数组。`for neighbor in graph[node]` 的元素类型因此可确定
         * 为 `char*`，否则默认按 `SlMap*` 取 `.mval`，随后 `visited[neighbor]`
         * 生成 `sl_str_from_int(<映射指针>)`（graph_algorithms 4 条）。
         * 只在**所有值都是数组且首元素同型**时登记；混型不猜。
         */
        const entries0: any[] = v.entries || v.properties || [];
        let elemT0 = '';
        let allArrays = entries0.length > 0;
        for (const e0 of entries0) {
          if (!e0 || e0.kind === 'spread') continue;
          if (e0.value?.type !== 'ArrayLiteral') { allArrays = false; break; }
          const els0: any[] = e0.value.elements || [];
          if (els0.length === 0) continue;
          const x0 = els0[0];
          const xt0 = (x0.type === 'StringLiteral' || x0.type === 'TextLiteral') ? 'char*'
            : (x0.type === 'NumberLiteral' || x0.type === 'Number') ? 'long long'
            : (x0.type === 'ObjectLiteral' || x0.type === 'Object') ? 'SlMap*'
            : (x0.type === 'ArrayLiteral') ? 'SlArray*' : '';
          if (!xt0) { allArrays = false; break; }
          if (!elemT0) elemT0 = xt0;
          else if (elemT0 !== xt0) { allArrays = false; break; }
        }
        if (allArrays && elemT0) topMapArrayElemTypes.set(t.name, elemT0);
      }
      else if (v.type === 'NumberLiteral' || v.type === 'Number') {
        topLevelLiteralTypes.set(t.name, String(v.value == null ? '' : v.value).includes('.') ? 'double' : 'long long');
      }
    }
  }

  /**
   * **调用点字面量实参的类型**（第七十九轮）：`fn#idx` → `char*` / `SlMap*` / `SlArray*`。
   *
   * `fn safeProp(obj key) { obj[key] }` 里 key 是形参，函数体内的"字符串下标"判据
   * （`memberKeyIsString`）只能看 `localStrings`，看不到调用点 `safeProp(obj "x")`
   * 的字符串字面量，于是 obj 被误判成数组（`sl_map_get(<SlArray*>)`）。
   * 这里做一次全程序惰性扫描，只登记**字面量实参**（不含标识符），证据最硬。
   */
  const callArgLiteralTypes = new Map<string, string>();
  let callArgLiteralTypesScanned = false;
  function ensureCallArgLiteralTypesScanned(): void {
    if (callArgLiteralTypesScanned) return;
    callArgLiteralTypesScanned = true;
    walkAst(program, (n: any) => {
      if (n.type !== 'Call' && n.type !== 'FunctionCall') return;
      const cn = n.callee?.type === 'Identifier' ? n.callee.name : (typeof n.callee === 'string' ? n.callee : '');
      if (!cn) return;
      const args = n.arguments || n.args || [];
      args.forEach((a: any, i: number) => {
        if (!a) return;
        const key = `${cn}#${i}`;
        if (callArgLiteralTypes.has(key)) return;
        if (a.type === 'StringLiteral' || a.type === 'TextLiteral') callArgLiteralTypes.set(key, 'char*');
        else if (a.type === 'ObjectLiteral' || a.type === 'Object') callArgLiteralTypes.set(key, 'SlMap*');
        else if (a.type === 'ArrayLiteral') callArgLiteralTypes.set(key, 'SlArray*');
      });
    });
  }

  /**
   * **只被赋过 `null` 的变量名**（第六十轮，按作用域）。
   *
   * `a = null` 之后 `type(a)` 在 CLC 里会按 `long long` 装箱成 `sl_int(0)`，
   * 返回 "number"；解释器返回 "null"（`scn_hell_suite_3` 的 nullBoundary）。
   * 仅按名字全局判断会被同名变量污染（其它函数里 `a = 0`），所以按函数作用域
   * 分别登记：某名字只要在**同一作用域**出现过非 null 赋值就排除。
   */
  const nullOnlyByScope = new Map<string, Set<string>>();
  let nullOnlyVarsScanned = false;
  function ensureNullOnlyVarsScanned(): void {
    if (nullOnlyVarsScanned) return;
    nullOnlyVarsScanned = true;
    const nullSets = new Map<string, Set<string>>();
    const nonNullSets = new Map<string, Set<string>>();
    const setOf = (m: Map<string, Set<string>>, k: string) => {
      let s = m.get(k);
      if (!s) { s = new Set<string>(); m.set(k, s); }
      return s;
    };
    const visit = (n: any, scope: string): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { for (const e of n) visit(e, scope); return; }
      let inner = scope;
      if (n.type === 'FunctionDef' && typeof n.name === 'string') inner = n.name;
      if (n.type === 'Assignment' || n.type === 'Assign') {
        const t: any = n.target || n.left;
        const v: any = n.value || n.right;
        if (t && t.type === 'Identifier' && typeof t.name === 'string' && v) {
          if (v.type === 'NullLiteral' || v.type === 'Null') {
            if (!setOf(nonNullSets, inner).has(t.name)) setOf(nullSets, inner).add(t.name);
          } else {
            setOf(nonNullSets, inner).add(t.name);
            setOf(nullSets, inner).delete(t.name);
          }
        }
      }
      for (const k of Object.keys(n)) {
        if (k === 'type') continue;
        const v = (n as any)[k];
        if (v && typeof v === 'object') visit(v, inner);
      }
    };
    visit(program, '');
    for (const [scope, set] of nullSets) nullOnlyByScope.set(scope, set);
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
   * **预计算嵌套闭包的返回类型**（互递归必需）。
   *
   * `fn parseTerm() { … parseFactor() … }` 在源码里写在 `parseFactor` 前面；
   * 边生成边推断的话，parseTerm 看到的是 parseFactor 的默认 `long long`，
   * 动态值链就在这里断掉。这里先对同层嵌套闭包做几轮定点：每轮用最新的
   * `closureReturnTypes` 重算，直到不再变化（最多 4 轮）。
   */
  function precomputeNestedClosureReturnTypes(body: any[], ownerFn: string | null, ownerParams: string[] = []): void {
    const defs: Array<[string, any]> = [];
    for (const s of body) {
      if (!s) continue;
      if (s.type === 'FunctionDef' && s.name) {
        defs.push([s.name, s]);
      } else if (s.type === 'Assignment' || s.type === 'Assign') {
        const tt = s.target || s.left;
        const vv = s.value || s.right;
        if (tt?.type === 'Identifier' && tt.name && vv
            && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
          defs.push([tt.name, vv]);
        }
      }
    }
    const savedCfnPre = currentFuncName;
    const savedCfpPre = currentFuncParams;
    currentFuncName = ownerFn;
    currentFuncParams = ownerParams;
    for (let round = 0; round < 4 && defs.length > 0; round++) {
      let changed = false;
      for (const [name, node] of defs) {
        closureTypeVars.add(name);
        closureParamCounts.set(name, (node.params || []).length);
        const ct = computeClosureTypes(node, closureParamHints.get(name) || []);
        /**
         * 形参的最终静态类型：`traverse(node)` 里 node 被当映射用 ⇒ SlMap*。
         * 调用点据此装箱；否则 `node.left`（无证据字段，默认 char*）会被
         * `SL_BOX_STR` strdup 一次，递归拿到的是字符串而不是映射。
         */
        closureDeclParamTypes.set(name, (node.params || []).map((p: any) => {
          const pn = typeof p === 'string' ? p : p.name;
          return ct.varTypes.get(pn) || 'long long';
        }));
        if (ct.retType !== 'long long' && closureReturnTypes.get(name) !== ct.retType) {
          closureReturnTypes.set(name, ct.retType);
          changed = true;
        }
        /** 证据充分且确为整数：登记到独立集合，供调用点区分「已知整数」与「未知」。 */
        if (ct.retEvidence && !closureKnownIntReturns.has(name)) {
          closureKnownIntReturns.add(name);
          changed = true;
        }
      }
      if (!changed) break;
    }
    currentFuncName = savedCfnPre;
    currentFuncParams = savedCfpPre;
  }

  /**
   * **不逃逸闭包对"外层标量"的按引用捕获。**
   *
   * Seed 闭包共享外层变量（cell 语义）：`fn solve(row) { … solutions = solutions + 1 … }`
   * 里 `solutions` 的自增必须写回 `solveNQueens` 的局部。CLC 默认按值捕获
   * （ctx 字段是一份拷贝），结果外层永远是 0（scn_hell_suite_2 的 queens4）。
   *
   * 按引用只在**安全**时启用：该标量被若干嵌套闭包引用/赋值，且这些闭包都
   * 没有逃逸（未被返回、未作为实参传递、未存入容器/全局）。逃逸闭包
   * （`makeCounter` 返回的箭头）必须保持按值，否则 ctx 指向已销毁的栈帧。
   *
   * 判定口径：闭包名在任何**值位置**（非 callee）出现即视为逃逸——保守。
   */
  function computeByRefCapturedScalars(
    body: any[],
    localTypes: Map<string, string> | undefined,
    params: string[]
  ): Set<string> {
    const out = new Set<string>();
    if (!localTypes || !Array.isArray(body)) return out;
    const defs = new Map<string, any>();
    for (const s of body) {
      if (!s) continue;
      if (s.type === 'FunctionDef' && s.name) {
        defs.set(s.name, s);
      } else if (s.type === 'Assignment' || s.type === 'Assign') {
        const tt = s.target || s.left;
        const vv = s.value || s.right;
        if (tt?.type === 'Identifier' && tt.name && vv
            && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
          defs.set(tt.name, vv);
        }
      }
    }
    if (defs.size === 0) return out;
    const escaping = new Set<string>();
    const scanEscape = (node: any, isCallee: boolean): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((x) => scanEscape(x, false)); return; }
      if (node.type === 'Identifier' && defs.has(node.name) && !isCallee) escaping.add(node.name);
      for (const k of Object.keys(node)) {
        if (k === 'type') continue;
        const v = (node as any)[k];
        if (k === 'callee' && v && v.type === 'Identifier') continue;
        scanEscape(v, false);
      }
    };
    for (const s of body) {
      if (!s) continue;
      /* 闭包定义本身：扫描其函数体（内部把兄弟闭包当值用同样算逃逸传递）。 */
      if (s.type === 'FunctionDef' && defs.has(s.name)) {
        scanEscape(s.body || [], false);
        continue;
      }
      if (s.type === 'Assignment' || s.type === 'Assign') {
        const tt = s.target || s.left;
        const vv = s.value || s.right;
        if (tt?.type === 'Identifier' && vv && defs.has(tt.name)
            && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
          scanEscape(vv.body || [], false);
          continue;
        }
      }
      scanEscape(s, false);
    }
    const isScalar = (t: string | undefined): boolean => t === 'long long' || t === 'double' || t === 'bool';
    for (const [name, fnNode] of defs) {
      if (escaping.has(name)) continue;
      walkAst(fnNode.body || [], (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign' && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
        const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
        if (t?.type !== 'Identifier' || !t.name) return;
        if (params.includes(t.name)) return;
        if (!isScalar(localTypes.get(t.name))) return;
        out.add(t.name);
      });
    }
    return out;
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
        /**
         * **布尔字面量初始化也是数值证据**（第六十轮）：
         * `{ type: "Member", computed: true }` 的 computed 此前没有任何证据，
         * exprType(Member) 落进"映射字段默认 char*"，`if expr.computed` 生成
         * `sl_map_get(...).sval` —— 读的是 SL_INT 的 union 位（野指针），
         * 包上字符串真值判断后直接 0xC0000005。
         */
        if (v.type === 'BooleanLiteral' || v.type === 'Boolean') {
          fieldNumericAnywhere.add(key);
          continue;
        }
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
        const isFrac = isNumLit && numberLiteralIsDouble(v);
        if (isFrac) fieldDoubleAnywhere.add(key);
        else fieldNumericAnywhere.add(key);
      }
    });
    /**
     * **对象字面量之外的数值字段证据**（第五十四轮）：
     * `obj = { x: 10 y: 20 }` 之后 `obj.z = 3` —— z 只在赋值里出现，
     * 没留下"字面量 init"的证据，于是 `exprType(obj.z)` 落进
     * "映射字段默认 char*" 兜底，`print(obj.z)` 生成
     * `printf("%s", sl_map_get(...).sval)`：把整数 3 当指针传给 printf，
     * 0xC0000005（实测 tests/seed/core/core_object_update.seed）。
     * 语义上"赋过数字字面量的字段"与"字面量 init 为数字"是同一类证据。
     */
    walkAst(program, (m: any) => {
      if (m.type !== 'Assignment' && m.type !== 'Assign') return;
      const t = m.target || m.left;
      const val = m.value || m.right;
      if (!t || t.type !== 'Member' || t.computed) return;
      const prop = typeof t.property === 'string' ? t.property : (t.property?.name || '');
      if (!prop || !val) return;
      const lit = val.type === 'NumberLiteral' || val.type === 'Number';
      const signed = val.type === 'Unary' && (val.operator === '-' || val.operator === '+')
        && (val.operand?.type === 'NumberLiteral' || val.operand?.type === 'Number');
      if (!lit && !signed) return;
      if (lit && numberLiteralIsDouble(val)) {
        fieldDoubleAnywhere.add(prop);
      } else {
        fieldNumericAnywhere.add(prop);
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
      const propNameOf = (m: any): string =>
        typeof m?.property === 'string' ? m.property : (m?.property?.name || '');
      /**
       * **出现在"含字符串字面量的 `+` 链"里的成员名**。
       *
       * 只看相邻操作数不够：`ctx + t.type + "(" + t.value + ")"` 里
       * 内层 `ctx + t.type` 的另一边是 `ctx`（标识符、不是可识别的字符串），
       * 于是 `t.type` 被记成"数值用法"进 `fieldNumericAnywhere`，
       * 反过来污染**所有** `.type` 读取 —— `expr.callee.type == "Identifier"`
       * 被推成整数比较（`sl_to_int(...) == "Identifier"`），路径 C 的
       * `gCCall` Identifier 分支整段失效（`print(...)` 编成 `sl_null()`）。
       *
       * 先整体收集一次，标记阶段再跳过这些成员名（同名跨对象，与
       * `fieldNameHints` 的粒度一致）。
       */
      const strConcatMemberProps = new Set<string>();
      walkAst(program, (n: any) => {
        const o = String(n.operator ?? n.op ?? '');
        if (n.type !== 'BinaryOp' && n.type !== 'BinaryExpr' && n.type !== 'Binary') return;
        if (o !== '+') return;
        const flat: any[] = [];
        const flattenAdd = (x: any): void => {
          const xo = String(x?.operator ?? x?.op ?? '');
          if (x && (x.type === 'BinaryOp' || x.type === 'BinaryExpr' || x.type === 'Binary') && xo === '+') {
            flattenAdd(x.left);
            flattenAdd(x.right);
          } else if (x) {
            flat.push(x);
          }
        };
        flattenAdd(n);
        if (!flat.some((x) => x.type === 'StringLiteral' || x.type === 'TextLiteral')) return;
        for (const x of flat) {
          if (x.type !== 'Member' || x.computed) continue;
          const pr = propNameOf(x);
          if (pr) strConcatMemberProps.add(pr);
        }
      });
      walkAst(program, (n: any) => {
        const op = String(n.operator ?? n.op ?? '');
        if (n.type === 'BinaryOp' && (NUMERIC_OPS.has(op) || op === '+')) {
          for (const side of ['left', 'right'] as const) {
            const operand = n[side];
            const other = side === 'left' ? n.right : n.left;
            if (op === '+' && isStrLike(other)) continue;
            /* 字符串拼接链上的成员按字符串参与，不做数值登记。 */
            if (op === '+' && operand?.type === 'Member' && !operand.computed
                && strConcatMemberProps.has(propNameOf(operand))) continue;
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
    /**
     * **动态值局部变量**（`SlValue`）：被赋过"映射里的动态成员值"、且在函数体里
     * 又被当作映射使用（`v.type` / `v.kind`）的局部量。
     *
     * 典型自举形态（`clc_cli_full.seed` 的 `collectCharVarsFromStmts`）：
     *     v = null
     *     if s.type == "Assignment" { v = s.value }   // s 是 SlMap*，value 是 AST 节点
     *     if v.type == "Identifier" { ... }           // 又按映射读 v
     * 只按赋值源推会把 `v` 定成 `char*`，赋值时把映射转成空串，之后
     * `(SlMap*)v` 就是拿字符串当地图 → 0xC0000005（堆布局相关，约 20% 概率）。
     */
    const localDynamics = new Set<string>();
    /**
     * 在本函数里被当作"AST 判别字段"访问过（`x.type` / `x.kind`）的局部名。
     *
     * 字符串变量不会用 `.type`（SeedLang 没有该字符串成员），所以这是
     * "这个值其实是映射"的高置信信号，用于把上面的 `localDynamics` 限定在
     * 真正需要动态类型的地方，避免把所有 `x = obj.field` 都改成 `SlValue`。
     */
    const mapDiscriminantBases = new Set<string>();
    /** for-in 元素按"成员访问 ⇒ 映射"推断出来的循环变量（见 ForIn 分支）。 */
    const forInMemberMapVars = new Set<string>();
    const localClosures = new Set<string>();
    /** 本函数里被当闭包调用的名字 → 调用点 arity 对应的 ABI 类型（第五十八轮）。 */
    const localClosureArity = new Map<string, string>();
    const localObjectFields = new Map<string, Map<string, string>>();
    const localArrayElementTypes = new Map<string, string>();
    /** for-in 循环变量的元素类型（即使同名变量被判定"重新赋值"也记录，供 push 元素修正用）。 */
    const localForInElemTypes = new Map<string, string>();
    /**
     * **键被数字写过的映射**：`inDegree[n] = 0`（n 是数字）⇒ `keys(inDegree)`
     * 的元素应回到数字（C 侧键统一是字符串，但语义上原来是数字）。
     * `scn_topological_order` 的 `sequenceReconstruction` 需要它。
     */
    const localNumericKeyMaps = new Set<string>();
    /** Locals that hold class instance pointers (e.g. `mob = mobs[i]`). */
    const localInstancePtrTypes = new Map<string, string>();

    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      localInts.add(pname);
    }
    const paramNameSet = new Set<string>(params.map((p: any) => (typeof p === 'string' ? p : p.name)));
    /**
     * 本函数内被**显式赋值**过的名字（第四十六轮）。
     *
     * 用于 for-in 循环变量的元素类型：名字被复用（`root = find(i)` 之后又有
     * `for root in keys(merged)`）时，**函数级声明**必须按外层赋值走，
     * 否则外层 `root = <long long>` 写进 `char* sl_root`（union_find 回归）。
     * 循环体内仍由 codegen 的块级声明 `${decl} sl_<var>` 遮蔽成元素类型。
     */
    const reassignedNames = new Set<string>();
    walkAst(stmt.body, (n: any) => {
      if (n.type !== 'Assignment' && n.type !== 'Assign' && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
      const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
      if (t?.type === 'Identifier' && t.name) reassignedNames.add(t.name);
    });
    /**
     * 本函数自己登记的映射值类型（`funcLocalMapValueTypes` 的当前函数槽位）。
     *
     * 为什么不能直接写全局 `mapValueTypes`：那张表按名字、不区分函数，
     * `scn_hell_suite_3` 的 `nested`/`deep` 在此函数是数组、在彼函数是映射，
     * 全局表会让后者的结论污染前者的下标访问（13 → 15 回归，§54.3）。
     */
    const funcMapValueTypes = (() => {
      let m = funcLocalMapValueTypes.get(name);
      if (!m) { m = new Map<string, string>(); funcLocalMapValueTypes.set(name, m); }
      return m;
    })();
    /**
     * 本函数里「映射的值是数组」时，**数组元素的类型**（第五十一轮）。
     *
     * `push(graph[u] v)` 是函数内建图的标准写法；它给出 `graph` 的值是数组、
     * 元素类型同 `v`。没有这条时 for-in 成员迭代默认按 `SlMap*` 取 `.mval`，
     * `graph[leaf]` 的整数元素被当成映射指针（scn_tree_problems 3 条）。
     */
    const funcMapArrayElemTypes = (() => {
      let m = funcLocalMapArrayElemTypes.get(name);
      if (!m) { m = new Map<string, string>(); funcLocalMapArrayElemTypes.set(name, m); }
      return m;
    })();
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
      if (et !== 'SlValue') localDynamics.delete(tName);
      if (et === 'SlValue') {
        localDynamics.add(tName);
        localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName);
        localArrays.delete(tName); localClosures.delete(tName); localObjects.delete(tName);
        localInstancePtrTypes.delete(tName);
      }
      else if (et === 'char*') { localStrings.add(tName); localInts.delete(tName); localFloats.delete(tName); localArrays.delete(tName); localClosures.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (et === 'SlArray*') { localArrays.add(tName); localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localClosures.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (et === 'SlMap*') { localObjects.add(tName); localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localArrays.delete(tName); localClosures.delete(tName); localInstancePtrTypes.delete(tName); }
      else if (isClosureType(et)) { localClosures.add(tName); localInts.delete(tName); localFloats.delete(tName); localStrings.delete(tName); localArrays.delete(tName); localObjects.delete(tName); localInstancePtrTypes.delete(tName); }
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
    /**
     * 预扫 AST 判别字段访问（`x.type` / `x.kind`）的基名 `x`。
     * 字符串没有这些成员，能这样用的值实际是映射 —— 用于把下面的
     * 动态赋值规则限定在真正需要 `SlValue` 的局部量上。
     */
    walkAst(stmt.body, (n: any) => {
      if (n.type !== 'Member' || n.computed) return;
      const p = typeof n.property === 'string' ? n.property : (n.property?.name || '');
      if (p !== 'type' && p !== 'kind') return;
      if (n.object?.type === 'Identifier' && n.object.name) mapDiscriminantBases.add(n.object.name);
    });
    /**
     * **形参被当函数调用 ⇒ 闭包**（与类方法 `analyzeMethodNode` 的同一规则）。
     * `fn partial(handler presetArgs) { return (args) => handler(args) }`
     * 里 handler 原先停在 long long，生成 `_c->handler(sl_allArgs)` ——
     * called object is not a function（scn_function_composition）。
     */
    walkAst(stmt.body, (n: any) => {
      if ((n.type !== 'Call' && n.type !== 'FunctionCall') || n.callee?.type !== 'Identifier') return;
      const cn = n.callee.name;
      if (!paramNameSet.has(cn) || !localInts.has(cn)) return;
      const ar = Math.max(1, (n.args || n.arguments || []).length);
      localInts.delete(cn); localFloats.delete(cn); localStrings.delete(cn);
      localArrays.delete(cn); localObjects.delete(cn); localInstancePtrTypes.delete(cn);
      localClosures.add(cn);
      localClosureArity.set(cn, closureTypeForParams(ar));
    });
    /**
     * **被 for-in 迭代的形参是数组**：`fn sumArr(arr) { for x in arr { … } }`
     * 原先 arr 停在 long long，for-in 走"按整数迭代"（上界是指针位）——
     * 生成 `for (long long _i = 0; _i < (long long)sl_arr; _i++)`，运行即挂死
     * （scn_function_composition）。
     */
    walkAst(stmt.body, (n: any) => {
      if (n.type !== 'ForIn' || n.iterable?.type !== 'Identifier') return;
      const nm = n.iterable.name;
      if (!paramNameSet.has(nm) || !localInts.has(nm)) return;
      localInts.delete(nm); localFloats.delete(nm); localStrings.delete(nm);
      localObjects.delete(nm); localClosures.delete(nm); localInstancePtrTypes.delete(nm);
      localArrays.add(nm);
    });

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
        if (expr.name === 'this' && currentClassName) return `${clsCName(currentClassName)}*`;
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
        return numberLiteralIsDouble(expr) ? 'double' : 'long long';
      }
      if (expr.type === 'StringLiteral' || expr.type === 'TextLiteral') return 'char*';
      if (expr.type === 'ArrayLiteral') return 'SlArray*';
      if (expr.type === 'ObjectLiteral' || expr.type === 'Object') return 'SlMap*';
      if (expr.type === 'Member') {
        if (expr.computed) {
          const oname = expr.object?.name || '';
          /**
           * 闭包形参：一律不看外层/全局的元素证据（第六十一轮）。
           * 必须最优先——`computeClosureTypes` 扫描期 `currentFuncName` 仍指向
           * 外层函数，`bodies[ai]` 会命中外层 `localArrayElementTypes['bodies']`
           * 而把形参当二维数组（bench_industry 的 advance）。
           */
          if (expr.object?.type === 'Identifier' && closureParamElemSuppress && closureParamElemSuppress.has(oname)) {
            return 'long long';
          }
          if (expr.object?.type === 'Identifier' && localArrays.has(oname) && localArrayElementTypes.has(oname)) {
            return localArrayElementTypes.get(oname)!;
          }
          /**
           * **形参数组的元素类型标注**：`fn dot(a: [double] b: [double]) { return a[0]*b[0]+... }`
           * 的返回类型必须是 double。形参不在 `localArrays` 里，旧代码只能靠
           * "恰好存在同名顶层数组变量"碰巧推对（`exprType` 分支），否则 a[0]
           * 落 default long long → `sl_vdot` 返回 long long、点积被截断成整数。
           * 这里按当前函数名 + 形参名查显式标注与调用点推断两张表。
           */
          if (expr.object?.type === 'Identifier' && name && paramNameSet.has(oname)) {
            const pidx = params.findIndex((p0: any) => (typeof p0 === 'string' ? p0 : p0.name) === oname);
            if (pidx >= 0) {
              const annotated = funcParamAnnotElemTypes.get(name)?.get(oname)
                || funcParamElemTypes.get(name)?.get(oname);
              if (annotated) return annotated;
            }
          }
          if (expr.object?.type === 'Identifier' && arrayVars.has(oname) && arrayElementTypes.has(oname)) {
            return arrayElementTypes.get(oname)!;
          }
          /**
           * **本函数登记的映射值类型**（第四十七轮）：`states[current]` 的值是
           * 映射（见 `funcLocalMapValueTypes`），下一层下标才是映射读。
           */
          if (expr.object?.type === 'Identifier') {
            const fmv = funcLocalMapValueTypes.get(name);
            if (fmv?.has(oname)) return fmv.get(oname)!;
          }
          /**
           * `this.<f>[k]`：字段本身是数组/映射，元素/值类型来自类字段登记
           * （第六十四轮，见 `classFieldElemTypes` / `classFieldMapValueTypes`）。
           */
          if (expr.object?.type === 'Member' && !expr.object.computed) {
            const f = thisFieldNameOf(expr.object);
            const ce = f ? classFieldElemTypes.get(f) : undefined;
            const cv = f ? classFieldMapValueTypes.get(f) : undefined;
            if (ce) return ce;
            if (cv) return cv;
          }
          // 顶层容器的元素类型只有全局 exprType 看得到（见上面 Identifier 分支的说明）
          if (expr.object?.type === 'Identifier' && isTopLevelCapturedName(oname)) {
            return exprType(expr);
          }
          /**
           * **嵌套映射链的默认值**（第五十八轮）：`states[current][event]`。
           * 内层已经由 `funcLocalMapValueTypes` 判成 `SlMap*`，外层的值类型
           * 没有 key 级证据 —— 与 exprType 的映射字段兜底（字符串）对齐，
           * 否则 `next = states[current][event]` 把 next 推成整数，
           * 随后 `current = next` 又把已经是 char* 的 current 改判成整数。
           */
          if (expr.object?.type === 'Member' && expr.object.computed
              && localExprType(expr.object) === 'SlMap*') return 'char*';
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
        /**
         * **未知值类型的映射字段按字符串读**（第五十八轮，与 exprType 的
         * 2104-2108 兜底对齐）。
         *
         * `for item in data { category = item.category }` 里 `item` 是映射，
         * `localExprType` 缺这条会给出 `long long`，而 codegen 阶段 for-in 已把
         * `item` 判成 `SlMap*`、成员读取按 `.sval` 生成 ——
         * `sl_category = sl_map_get(...).sval;`（int-from-pointer）。
         */
        if (propName && forInMemberMapVars.has(objName)) {
          if (fieldDoubleAnywhere.has(propName) && !fieldNumericAnywhere.has(propName)) return 'double';
          if (!fieldNumericAnywhere.has(propName)) return 'char*';
        }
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
        /** `/` 恒浮点（与 VM 对齐，见 exprType 的同名分支，第五十六轮）。 */
        if (op0 === '/') return 'double';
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
          if (wProp === 'regGetString' || wProp === 'regSubKeyAt' ||
              wProp === 'openFileDialog' || wProp === 'saveFileDialog') return 'char*';
          if (wProp === 'regSubKeyCount' || wProp === 'regDeleteKey' || wProp === 'regDeleteValue' || wProp === 'shellExec' ||
              wProp === 'messageBox' || wProp === 'resize' || wProp === 'setFont' || wProp === 'beep') return 'long long';
        }
        if (calleeObj?.type === 'Member' && calleeObj.object?.type === 'Identifier'
            && classDefs.has(calleeObj.object.name)) {
          const sProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          const sm = classDefs.get(calleeObj.object.name)!.methods.get(sProp);
          if (sm) return sm.returnType;
        }
        if (cname === 'len') return 'long long';
        if (cname === 'charAt' || cname === 'substring' || cname === 'upper' || cname === 'lower' || cname === 'trim' || cname === 'replace' || cname === 'repeat' || cname === 'str' || cname === 'toString' || cname === 'strIndexOf' || cname === 'strIncludes' || cname === 'strLen') return 'char*';
        if (cname === 'split' || cname === 'filter' || cname === 'flat' || cname === 'fill' || cname === 'range' || cname === 'rangeRev' || cname === 'withCapacity') return 'SlArray*';
        /**
         * **`keys` / `values` 返回数组**（第四十六轮，与 exprType 的 2347 行对齐）。
         *
         * 缺了这条，`localExprType(keys(m))` 落 `long long`，于是 for-in 分析
         * 走不进 `it === 'SlArray*'` 分支、循环变量拿不到 `char*`；
         * 紧接着 `m[key]` 又被"计算成员 ⇒ 数组"规则把映射形参改判成数组
         * （`deepMerge(a b)`：`result[key] = a[key]`）。
         */
        if (cname === 'keys' || cname === 'values' || cname === 'listDir' || cname === 'args') return 'SlArray*';
        /* 内置 `merge(a b)` 返回新建映射（与 exprType 的 merge 分支对齐，第六十轮）。 */
        if (cname === 'merge' && !userFuncNames.has('merge')) return 'SlMap*';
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
            cname === 'matTranspose' || cname === 'matZeros' || cname === 'matIdentity' ||
            cname === 'matmulFast' || cname === 'gpuMatmulF32' || cname === 'gpuMatmulF32Tiled' || cname === 'gpuDownload') return 'SlArray*';
        if (cname === 'gpuUpload' || cname === 'gpuMatmulR' || cname === 'gpuFree') return 'long long';
        if (cname === 'gpuTensorTo') return 'SlArray*';
        if (cname === 'gpuTensorCE') return 'double';
        if (cname === 'gpuTensorReady' || cname === 'gpuTensorError' || cname === 'gpuTensorFrom' || cname === 'gpuTensorFree' ||
            cname === 'gpuTensorCEOff' || cname === 'gpuTensorGather' ||
            cname === 'gpuTensorIm2Col' || cname === 'gpuTensorCol2Im' ||
            cname === 'gpuTensorMaxpool' || cname === 'gpuTensorMaxpoolBwd' ||
            cname === 'gpuTensorAvgpool' || cname === 'gpuTensorAvgpoolBwd' ||
            cname === 'gpuTensorDwConv' || cname === 'gpuTensorDwConvBwdX' || cname === 'gpuTensorDwConvBwdW' ||
            cname === 'gpuTensorBlockTo' || cname === 'gpuTensorBlockFrom' ||
            cname === 'gpuTensorConvGroup' || cname === 'gpuTensorConvGroupBwdW' || cname === 'gpuTensorConvGroupBwdX' ||
            cname === 'gpuTensorPermute' ||
            cname === 'gpuTensorMatmul' || cname === 'gpuTensorMatmulTN' || cname === 'gpuTensorMatmulNT' ||
            cname === 'gpuTensorAddBias' || cname === 'gpuTensorRelu' || cname === 'gpuTensorReluBwd' ||
            cname === 'gpuTensorSumRows' || cname === 'gpuTensorAdamW') return 'long long';
        if (cname === 'matDet') return 'double';
        if (cname === 'reduce' || cname === 'sum') return 'long long';
        if (cname === 'avg') return 'double';
        if (cname === 'includes' || cname === 'contains' || cname === 'startsWith' || cname === 'endsWith' || cname === 'indexOf' || cname === 'find' || cname === 'findIndex' || cname === 'every' || cname === 'some' || cname === 'has' || cname === 'mapHas' || cname === 'setHas') return 'long long';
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
        if (cname === 'gpuDot' || cname === 'gpuAvailable' || cname === 'gpuBackend' || cname === 'cudaAvailable' || cname === 'cudaSum') return 'long long';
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
        /**
         * **函数内闭包的返回类型**（第五十八轮）：`curry` 的
         * `return curried([])` —— `curried` 是本函数的闭包（脱糖嵌套 fn），
         * 其返回类型在分析期已登记进 `closureReturnTypes`。缺这条时 curry 的
         * 返回类型停在 long long，`curriedAdd = curry(add3 3)` 就成了整数，
         * 后续 `curriedAdd(1)` 报 "called object is not a function"。
         */
        if (!ret && localClosures.has(cname)) return closureReturnTypes.get(cname) || 'long long';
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
          /**
           * **闭包名本身也要在外层作用域表态**（第三十五轮）。
           * 只登记 paramCounts / 自身 varTypes 不够：`scanCaptured` 判"函数级变量"
           * 查的是外层 `funcLocalVarTypes`，脱糖闭包名不在其中 → 闭包体内的
           * 自递归 `find(...)` 不被捕获进 ctx → 调用落回内置 `sl_arr_find`。
           * 实测 scn_consecutive_sequence 的 `find(parent[x])` 5 条。
           */
          setType(aName, closureTypeForParams((node.value.params || []).length));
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
          /**
           * **嵌套 fn 声明的名字也要按 arity 表态**（第四十轮）：
           * 此前只有脱糖赋值形态登记（§35），FunctionDef 形态只登记 paramCounts，
           * 局部声明于是恒为 `SlClosure` —— 而 codegen 按参数数生成
           * `SlClosure3`，自递归回填/赋值全线错配（实测 scn_backtracking_advanced
           * 的 `dfs` 3 参：`incompatible types SlClosure3 ← SlClosure`）。
           */
          setType(nestedName, closureTypeForParams((node.params || []).length));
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
            /**
             * **嵌套 fn 的形参类型表要落库**（第七十九轮后续）：外层 for-in
             * 把循环变量传进嵌套闭包时（`for word in words { exist(word) }`），
             * 要靠接收方形参的结论判断元素类型。与分析期 assignment 形态同源。
             */
            const nct = computeClosureTypes(node, closureParamHints.get(nestedName) || []);
            funcLocalVarTypes.set(nestedName, nct.varTypes);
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
        /**
         * **`param.field` ⇒ 形参是映射**（第五十九轮）。
         *
         * `fn cloneGraph(node visited) { node.id … node.neighbors … }` 里
         * `node` 没有任何调用点证据，停在 long long，成员读取靠
         * `(SlMap*)sl_node` 强转能编过，但函数返回类型/递归实参全线错型。
         * 形参没有字符串/数组/浮点/类实例结论时，成员访问是"它是映射"的
         * 正面证据（数组/字符串没有 `.field` 语义）。
         */
        if (objName && propName && node.object?.type === 'Identifier'
            && paramNameSet.has(objName)
            && !localStrings.has(objName) && !localArrays.has(objName)
            && !localObjects.has(objName) && !localFloats.has(objName)
            && !localInstancePtrTypes.has(objName)) {
          setType(objName, 'SlMap*');
        }
        if (objName && propName && node.object?.type === 'Identifier') {
          for (const [clsName, cls] of classDefs) {
            if (cls.properties.has(propName) && !localStrings.has(objName) && !localArrays.has(objName) && !localObjects.has(objName) && !localFloats.has(objName)) {
              if (!localInts.has(objName) || params.some((p: any) => (typeof p === 'string' ? p : p.name) === objName)) {
                localVarTypes.set(objName, `${clsCName(clsName)}*`);
                localInts.delete(objName);
              }
            }
          }
        }
      }
      if (node.type === 'ForIn') {
        const iterExpr = node.iterable;
        const keyVarRaw = node.variable || node.keyVar || node.name || 'item';
        const keyVar = typeof keyVarRaw === 'string' ? keyVarRaw : (keyVarRaw.name || 'item');
        if (iterExpr) {
          const it = localExprType(iterExpr);
          if (it === 'SlArray*') {
            if (iterExpr.type === 'Identifier' && !isTopLevelCapturedName(iterExpr.name)) {
              setType(iterExpr.name, 'SlArray*');
            }
            let elemType = 'long long';
            if (iterExpr.type === 'Identifier' && localArrayElementTypes.has(iterExpr.name)) {
              elemType = localArrayElementTypes.get(iterExpr.name)!;
              /**
               * **本函数结论是默认值时回落全局元素表**（第五十九轮）：
               * `for node in nodes`（nodes 是顶层字符串数组）在函数内没有
               * 局部元素结论，会落 long long → 后续 `graph[current]` 的
               * current 变整数，graph 被改判成数组（scn_graph_algorithms）。
               */
              if (elemType === 'long long' && !funcLocalExplicitNumElems.get(name)?.has(iterExpr.name)
                  && arrayElementTypes.has(iterExpr.name)) {
                elemType = arrayElementTypes.get(iterExpr.name)!;
              }
            } else if (iterExpr.type === 'Identifier' && arrayElementTypes.has(iterExpr.name)) {
              elemType = arrayElementTypes.get(iterExpr.name)!;
            } else if (iterExpr.type === 'ArrayLiteral') {
              const elements = iterExpr.elements || [];
              if (elements.length > 0) elemType = localExprType(elements[0]);
            } else if (iterExpr.type === 'Call' || iterExpr.type === 'FunctionCall') {
              const calleeObj = iterExpr.callee;
              const calleeName = calleeObj?.name || '';
              if (calleeName === 'split') elemType = 'char*';
              else if (calleeName === 'keys') {
                /**
                 * **`keys()` 的元素类型跟随键的语义**：映射的键统一以字符串存储，
                 * 但如果该映射的键是**数字写进来的**（`inDegree[n] = 0`，n 为
                 * long long），解释器里 keys() 返回的就是数字，回读必须按数字
                 * （scn_topological_order 的 sequenceReconstruction：否则 result
                 * 变成字符串数组，与 org 的数字逐项比较恒 false）。
                 */
                const karg = (iterExpr.arguments || iterExpr.args || [])[0];
                elemType = (karg?.type === 'Identifier' && localNumericKeyMaps.has(karg.name))
                  ? 'long long' : 'char*';
              }
              /**
               * **内置「返回数组」函数的元素类型**（第四十六轮）：`for key in keys(m)`
               * 的元素是字符串（`BUILTIN_ARRAY_ELEM_TYPES.keys = 'char*'`），
               * 但这里原先只认 `split`，循环变量落成 `long long`，紧接着
               * `m[key]` 的 key 走 `sl_str_from_int`，`m` 也被误判成数组。
               * 与 codegen 侧（`iterIsCallArray` 查同一张表）对齐。
               */
              else if (calleeName && BUILTIN_ARRAY_ELEM_TYPES[calleeName]) {
                /**
                 * 名字被复用（另处显式赋值）时不改函数级类型：循环体的块级声明
                 * 仍按元素类型生成，二者互不污染（见 `reassignedNames`）。
                 */
                if (!reassignedNames.has(keyVar)) elemType = BUILTIN_ARRAY_ELEM_TYPES[calleeName];
              }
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
            /**
             * **成员访问 ⇒ 元素是映射**（第五十八轮）。
             *
             * `for item in data { item.category … }` 的 `data` 常是数组形参，
             * 元素类型没有静态证据 → 循环变量按默认 `long long`，随后
             * `category = item.category` 把 category 推成整数（codegen 却按
             * `.sval` 取成员）→ `assignment to 'long long' from 'char *'`。
             * 只看本循环体（跳过嵌套闭包）：出现 `item.<field>` 即认定元素是映射。
             */
            if (elemType === 'long long' && keyVar) {
              let memberUse = false;
              let indexedUse = false;
              let stringUse = false;
              const scanElemMember = (n: any): void => {
                if (!n || typeof n !== 'object' || (memberUse && indexedUse && stringUse)) return;
                if (n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow'
                    || n.type === 'FunctionDef') {
                  /**
                   * **嵌套闭包要看，但"遮蔽"的不看**：循环变量被内层闭包捕获时，
                   * 闭包体里的用法同样是元素类型的证据（backtracking_advanced 的
                   * `for word in words { exist(word) }`，`word` 在 `exist`/`dfs`
                   * 里走了 `charAt(word i)`）。形参或闭包内重新赋值的同名变量
                   * 会遮蔽外层循环变量，必须跳过。
                   */
                  const ps = (n.params || []).map((p: any) => (typeof p === 'string' ? p : p.name));
                  if (ps.includes(keyVar)) return;
                  let shadowed = false;
                  walkAst(n.body || [], (x: any) => {
                    if (shadowed) return;
                    if (x.type === 'Assignment' || x.type === 'Assign' || x.type === 'VarDecl' || x.type === 'LetDecl') {
                      const tt = x.target || x.left || (x.name ? { type: 'Identifier', name: x.name } : null);
                      if (tt?.type === 'Identifier' && tt.name === keyVar) shadowed = true;
                    }
                  });
                  if (shadowed) return;
                }
                if (n.type === 'Member' && !n.computed && n.object?.type === 'Identifier'
                    && n.object.name === keyVar) { memberUse = true; return; }
                /**
                 * **循环变量被下标/取长 ⇒ 元素是数组**（第七十九轮后续）：
                 * `for account in accounts { account[0] … len(account) }`
                 * （scn_union_find 的 accountsMerge 无调用点，只能靠用法证据）。
                 */
                if (n.type === 'Member' && n.computed && n.object?.type === 'Identifier'
                    && n.object.name === keyVar) { indexedUse = true; return; }
                if (n.type === 'Call' || n.type === 'FunctionCall') {
                  const a0 = (n.arguments || n.args || [])[0];
                  const cn0 = n.callee?.name || '';
                  if (a0?.type === 'Identifier' && a0.name === keyVar) {
                    if (cn0 === 'len') { indexedUse = true; return; }
                    /* 字符串内置的首参 ⇒ 元素是字符串（优先于 len/下标）。 */
                    if (['charAt', 'split', 'trim', 'upper', 'lower', 'substring', 'startsWith',
                      'endsWith', 'strLen', 'strIndexOf', 'strIncludes', 'replace'].includes(cn0)) {
                      stringUse = true; return;
                    }
                  }
                  /**
                   * **循环变量传进用户函数/嵌套闭包**：看接收方同位置形参的
                   * 结论。`for word in words { exist(word) }`，`exist` 的 `word`
                   * 已定为 char* ⇒ 元素是字符串（backtracking_advanced）。
                   */
                  const ai = (n.arguments || n.args || []).findIndex(
                    (x: any) => x?.type === 'Identifier' && x.name === keyVar);
                  if (ai >= 0 && cn0) {
                    const pns = closureParamNames.get(cn0);
                    const pn2 = pns?.[ai];
                    const vt2 = pn2 ? funcLocalVarTypes.get(cn0)?.get(pn2) : undefined;
                    if (vt2 === 'char*') { stringUse = true; return; }
                  }
                }
                for (const k of Object.keys(n)) {
                  if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
                  const ch = (n as any)[k];
                  if (Array.isArray(ch)) ch.forEach(scanElemMember);
                  else if (ch && typeof ch === 'object') scanElemMember(ch);
                }
              };
              const fbody = node.body;
              if (Array.isArray(fbody)) fbody.forEach(scanElemMember);
              else if (fbody) scanElemMember(fbody);
              if (stringUse) elemType = 'char*';
              else if (indexedUse) elemType = 'SlArray*';
              else if (memberUse) { elemType = 'SlMap*'; forInMemberMapVars.add(keyVar); }
              /**
               * 把元素类型登记回**被迭代数组**：codegen 的 for-in 走
               * `arrayElemTypeOf(iterName)`，只写循环变量不够（union_find 的
               * `for account in accounts { account[0] }` 仍生成 `long long sl_account`）。
               */
              if (iterExpr.type === 'Identifier' && elemType !== 'long long'
                  && !localArrayElementTypes.has(iterExpr.name)) {
                localArrayElementTypes.set(iterExpr.name, elemType);
              }
            }
            if (keyVar && elemType !== 'long long') localForInElemTypes.set(keyVar, elemType);
            if (keyVar) setType(keyVar, elemType);
            /**
             * **二维数组：循环变量是内层数组时，它的元素类型来自调用点/根数组**
             * （`for ticket in tickets { ticket[0] }`）。缺这条，字符串被当整数读
             * （scn_eulerian_path / scn_backtracking）。
             */
            if (keyVar && elemType === 'SlArray*') {
              const srcName = iterExpr.type === 'Identifier' ? iterExpr.name : '';
              const inner = (srcName && funcParamInnerElemTypes.get(name)?.get(srcName))
                || (srcName ? twoDInnerElemTypes.get(srcName) : undefined);
              if (inner) localArrayElementTypes.set(keyVar, inner);
            }
          } else if (it === 'SlMap*') {            if (iterExpr.type === 'Identifier' && !isTopLevelCapturedName(iterExpr.name)) setType(iterExpr.name, 'SlMap*');
            if (keyVar) setType(keyVar, 'char*');
          } else if (it === 'char*') {
            if (keyVar) setType(keyVar, 'char*');
          }
        }
      }
      if (node.type === 'Member' && node.computed) {
        const obj = node.object;
        /**
         * 下标是**字符串**（字面量或已知 `char*` 变量）⇒ 宿主是**映射**。
         *
         * 数组下标只能是整数；`a["k"]` / `m[key]`（key 来自 `keys()`）都只能解释成
         * 映射字段访问。两个分支（本层直接下标 / 双层下标）共用这一判据。
         */
        const memberKeyIsString = (m: any): boolean => {
          const ke = m?.property;
          if (!ke) return false;
          if (ke.type === 'StringLiteral' || ke.type === 'TextLiteral') return true;
          if (ke.type !== 'Identifier') return false;
          if (localStrings.has(ke.name)) return true;
          /* 形参键：调用点传的是字符串字面量（`safeProp(obj "x")`）也算字符串证据。 */
          const pidx = params.findIndex((p0: any) => (typeof p0 === 'string' ? p0 : p0.name) === ke.name);
          if (pidx >= 0) {
            const seed = provisionalParamTypes.get(`${name}#${pidx}`);
            const prior = funcParamTypes.get(name)?.[pidx];
            if (seed === 'char*' || prior === 'char*') return true;
            ensureCallArgLiteralTypesScanned();
            if (callArgLiteralTypes.get(`${name}#${pidx}`) === 'char*') return true;
          }
          return false;
        };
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
            /**
             * **字符串外层下标 ⇒ 元素是映射**（第四十七轮）：
             * `states[current][event]` 里 `event` 是字符串，所以 `states` 的值是
             * 映射而不是数组。此前这里无条件记 `SlArray*`，内层读生成
             * `sl_arr_get(sl_arr_getval(sl_states, sl_current).aval, sl_event)`
             * —— 下标是指针（hell_suite_2 状态机）。
             */
            if (memberKeyIsString(node)) {
              if (!funcMapValueTypes.has(root.name)) funcMapValueTypes.set(root.name, 'SlMap*');
            } else if (!localObjects.has(root.name)) {
              /**
               * **已知映射不得被改判成数组**（与下面单层下标的闸门同源）：
               * `states = { S0: {…} }` 已在 Assignment 分支登记为 `SlMap*`，
               * 这里若还记 `SlArray*`（`arrayVars` 会赢过 `mapValueTypes`），
               * `states[current]` 就按 `.aval` 解箱。
               */
              const cur = arrayElementTypes.get(root.name);
              if (cur === undefined || cur === 'long long') arrayElementTypes.set(root.name, 'SlArray*');
              /* 同时登记到**本函数**的元素表（exprType 的局部结论优先）。 */
              if (!localArrayElementTypes.has(root.name)) localArrayElementTypes.set(root.name, 'SlArray*');
              if (!arrayVars.has(root.name)) setType(root.name, 'SlArray*');
            }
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
          /**
           * **字符串下标不是数组证据**（第四十六轮）：`a["k"]` / `a[key]`（key 已知是
           * 字符串）只可能是**映射**。此前无条件判数组，于是
           *   fn deepMerge(a b) { for key in keys(a) { result[key] = a[key] } }
           * 把映射形参 `a` 推成 `SlArray*`（调用点传的明明是 SlMap*），函数体
           * `a[key]` 生成 `sl_arr_get(sl_a, sl_key)` —— 下标是指针，13 条
           * `argument 2 of 'sl_arr_get' makes integer from pointer`（hell_suite_4）。
           *
           * 判据只看**字符串**：数字下标的映射（`visited[node.id]`）仍按数组处理，
           * 与既有行为一致；真正的映射字面量由上面的 `localObjects` 闸门兜住。
           */
          const keyIsString = memberKeyIsString(node);
          if (keyIsString) {
            /**
             * **字符串下标是"映射"的正面证据**（第五十轮）：`node[c]`（c 是 char*）
             * 只可能是映射字段访问。原先只是"不判数组"，于是 `trieInsert` 里的
             * `node = trieRoot` 停在 `long long`，`node[c]` 生成
             * `sl_arr_get((SlArray*)sl_node, sl_c)`（下标是指针，6 条）。
             * 已知是数组的名字（同一函数里另有 `x[i]` 数字下标用法）不覆盖。
             */
            if (!localObjects.has(obj.name) && !localArrays.has(obj.name)) setType(obj.name, 'SlMap*');
          } else if (!localObjects.has(obj.name)
              && !funcMapValueTypes.has(obj.name) && !mapValueTypes.has(obj.name)) {
            /**
             * **已有"映射值"证据时不判数组**（第五十九轮）：`visited[node.id] = clone`
             * 在赋值分支里把 `visited` 登记成值类型 `SlMap*`（mapValueTypes），
             * 这里若仍按"数字下标 ⇒ 数组"改判成 `SlArray*`，
             * `visited[node.id]` 会生成 `sl_arr_get`，返回类型/成员访问全错。
             */
            const oidx = params.findIndex((p0: any) => (typeof p0 === 'string' ? p0 : p0.name) === obj.name);
            const oseed = oidx >= 0 ? provisionalParamTypes.get(`${name}#${oidx}`) : undefined;
            const oprior = oidx >= 0 ? funcParamTypes.get(name)?.[oidx] : undefined;
            if (oseed === 'char*' || oprior === 'char*' || localStrings.has(obj.name)) {
              // 调用点/用法明确是字符串：`s[i]` 走 charAt，不是数组下标。
              setType(obj.name, 'char*');
            } else {
              setType(obj.name, 'SlArray*');
            }
          }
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
        /**
         * **用户闭包 / 用户函数遮蔽内置实参表**（第三十五轮）：
         * `fn find(x) {...}` 之后 `root = find(n)` 的 `find` 是**闭包变量**，
         * 但这里照样按 `BUILTIN_ARG_TYPES['find']` 把首参登记成 `SlArray*`
         * —— `n`（for-in 数字元素）被写进 `arrayVars` / funcLocalVarTypes，
         * 随后 `parent[n] = n` 生成 `sl_box_arr(sl_n)`（ptr-from-int 族）。
         * 与 §31 的调用分派遮蔽同源，只是漏在了「实参表登记」这条路径上。
         */
        const isUserCallee = closureParamCounts.has(cname) || closureTypeVars.has(cname)
          || localClosures.has(cname) || funcParamTypes.has(cname);
        // 统一按内置实参表登记（字符串 / 数组 / 映射 / 集合都在表里）
        if (!isUserCallee) applyBuiltinArgType(cname, args, (an, at) => {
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
          const lname = args[0].name;
          const pidx0 = params.findIndex((p0: any) => (typeof p0 === 'string' ? p0 : p0.name) === lname);
          const seed0 = pidx0 >= 0 ? provisionalParamTypes.get(`${name}#${pidx0}`) : undefined;
          const prior0 = pidx0 >= 0 ? funcParamTypes.get(name)?.[pidx0] : undefined;
          if ((seed0 === 'char*' || prior0 === 'char*') && !localArrays.has(lname)) {
            // 调用点已明确给字符串（`kmpSearch("hello world" "world")`）：`len(s)` 是 strlen。
            setType(lname, 'char*');
          } else if (!isTopLevelCapturedName(lname) && !localStrings.has(lname)) {
            setType(lname, 'SlArray*');
          }
        }
        /**
         * **`len(x[k])` ⇒ x 的元素是数组**（第六十一轮）。
         *
         * 二维形参即使没有 `x[i][j]` 用法，`len(x[0])` 也已经说明 x 的元素
         * 是数组。缺这条时 `x[0]` 按整数读取，`sl_arr_len(<long long>)`
         * （dfs_problems 的 pacificAtlantic / longestIncreasingPath）。
         */
        if (cname === 'len' && args.length > 0 && args[0]?.type === 'Member' && args[0].computed
            && args[0].object?.type === 'Identifier' && !isTopLevelCapturedName(args[0].object.name)) {
          const rootName = args[0].object.name;
          if (!localArrayElementTypes.has(rootName)) localArrayElementTypes.set(rootName, 'SlArray*');
          if (!arrayElementTypes.has(rootName)) arrayElementTypes.set(rootName, 'SlArray*');
        }
        if (cname === 'push' && args.length >= 2 && args[0].type === 'Identifier') {
          /**
           * 数值元素也登记成 `long long`（占位，可被后续具体类型覆盖）：
           * 有显式 push 数值即"元素是数字"的证据，for-in 据此不再借用循环变量
           * 名的全局结论（scn_dynamic_programming 的 `for x in dp`）。
           */
          const curPE = localArrayElementTypes.get(args[0].name);
          if (curPE === undefined || curPE === 'long long') {
            const elemType = localExprType(args[1]);
            if (elemType && (elemType !== 'long long' || curPE === undefined)) {
              localArrayElementTypes.set(args[0].name, elemType);
              /**
               * **二维数组的内层元素类型**：`push(board row)` 且 `row` 的元素是
               * 字符串 ⇒ `board[i][j]` / `for r in board { for c in r }` 的内层
               * 是 `char*`（scn_backtracking）。
               */
              if (elemType === 'SlArray*' && args[1]?.type === 'Identifier') {
                const innerT = localArrayElementTypes.get(args[1].name) || arrayElementTypes.get(args[1].name);
                if (innerT && innerT !== 'long long') twoDInnerElemTypes.set(args[0].name, innerT);
              }
              if (elemType === 'long long') {
                let eset = funcLocalExplicitNumElems.get(name);
                if (!eset) { eset = new Set<string>(); funcLocalExplicitNumElems.set(name, eset); }
                eset.add(args[0].name);
              }
            }
          }
        }
        /**
         * `push(m[k] v)`：`m` 的值是数组，元素类型同 `v`（含 `long long`）。
         * 见 `funcMapArrayElemTypes` 的说明。
         */
        if (cname === 'push' && args.length >= 2 && args[0]?.type === 'Member'
            && args[0].computed && args[0].object?.type === 'Identifier') {
          const mn = args[0].object.name;
          const et = localExprType(args[1]) || 'long long';
          const cur = funcMapArrayElemTypes.get(mn);
          if (cur === undefined || (cur === 'long long' && et !== 'long long')) {
            funcMapArrayElemTypes.set(mn, et);
          }
        }
        if ((cname === 'map' || cname === 'filter') && args.length > 0 && args[0].type === 'Identifier') {
          if (!isTopLevelCapturedName(args[0].name)) setType(args[0].name, 'SlArray*');
        }
        if (calleeObj?.type === 'Identifier'
            && (localClosures.has(cname)
                || (localInts.has(cname) && !runtimeFuncNames.has(cname) && !userFuncNames.has(cname)))) {
          /**
           * **按调用点实参个数表态**（第五十八轮）：`func(a b)` 是 2 参 ABI。
           * 原来固定写 `SlClosure`（1 参 ABI），而 codegen 对 2/3 实参调用生成
           * `sl_closure_call2/3(*(SlClosure2/3*)&…)` —— `applyFunc` 的 `func`
           * 参数与调用点的 SlClosure 语义不一致（`sl_closure_call2` 实参超限）。
           * 同一名字有多次不同 arity 的调用时以最后一次为准。
           */
          setType(cname, closureTypeForParams(args.length));
          localClosureArity.set(cname, closureTypeForParams(args.length));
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
         *
         * ⚠️ 这一条仍写**全局**表（第四十八轮实测）：映射常在**一个函数里填、
         * 另一个函数里读**（`distances[k] = []` → `len(distances[k])`），
         * 只写本函数作用域会让读取方丢失证据（eulerian_path 1→6、
         * tree_problems 3→5）。而同名不同型的冲突（hell_suite_3 的
         * `nested`）来源是**字面量初始化**那条，已在 `funcMapValueTypes` 里隔离。
         */
        if (t?.type === 'Member' && t.computed && t.object?.type === 'Identifier') {
          const vt = localExprType(v);
          /* 键是数字 ⇒ `keys()` 的元素也应按数字回读（见 localNumericKeyMaps）。 */
          if (t.property && localExprType(t.property) !== 'char*') localNumericKeyMaps.add(t.object.name);
          const cur = mapValueTypes.get(t.object.name);
          if (cur === undefined || (cur === 'long long' && vt !== 'long long')) {
            mapValueTypes.set(t.object.name, vt);
          }
          /**
           * **键是字段表达式 ⇒ 宿主是映射**（第五十九轮）：`visited[node.id] = clone`
           * 里键不是普通数字下标，数组用字段值做下标的场景极少；而读取
           * `visited[node.id]` 可能先于赋值出现，会先把 visited 判成数组。
           * 这里把结论改写回映射，读路径才会生成 `.mval` 而不是 `sl_arr_get`。
           */
          if (t.property?.type === 'Member' && !t.property.computed) {
            if (!localObjects.has(t.object.name)) setType(t.object.name, 'SlMap*');
          }
        }
        /**
         * **对象字面量的值类型**（第四十七轮）：`states = { S0: { … } S1: { … } }`
         * 的值类型是映射。此前只从 `m[k] = v` 收集，字面量初始化的映射读出来
         * 一律 `sl_to_int(...)`，`states[current][event]` 的第二层下标就成了
         * `sl_arr_get(<整数>, sl_event)`。
         * 只在**所有非数字值同型**时登记；混合类型（如 `{ a: 1 b: {…} }`）不猜。
         */
        if (t?.type === 'Identifier' && (v?.type === 'ObjectLiteral' || v?.type === 'Object')) {
          const entries: any[] = v.entries || v.properties || [];
          let vt = '';
          for (const e of entries) {
            if (!e || e.kind === 'spread') continue;
            const et = localExprType(e.value);
            if (et === 'long long') continue;
            if (!vt) vt = et;
            else if (vt !== et) { vt = ''; break; }
          }
          if (vt && !funcMapValueTypes.has(t.name)) funcMapValueTypes.set(t.name, vt);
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
              && (v.type === 'Identifier' || v.type === 'Call' || v.type === 'FunctionCall' || v.type === 'Member')) {
            /**
             * Call 源也回退：`savedDeclared = set()` 的源是 0 参内置，localExprType
             * 原先不认识 `set`（→ long long），只有 Identifier 源能走全局回退——
             * 顶层 `= set()`（exprType 路径）能对、函数内同样的写法不对。
             */
            const etG = exprType(v);
            if (etG && etG !== 'long long') et = etG;
          }
          /**
           * **动态映射成员赋给"会被当映射用"的局部量 ⇒ `SlValue`。**
           *
           * `v = s.value`（`s` 是映射/for-in 映射元素）里 `value` 是动态值；
           * 若 `v` 之后又出现 `v.type` / `v.kind`（见 `mapDiscriminantBases`），
           * 说明 `v` 实际要装映射。此时按 `char*` 会把映射转成空串，后续
           * `(SlMap*)v` 就是拿字符串当地图（自举 `collectCharVarsFromStmts`）。
           * 只在该局部量确有判别字段用法时生效，避免把普通的 `x = obj.name`
           * 全部改成动态类型。
           */
          const dynMemberSrc = v.type === 'Member' && !v.computed
            && v.object?.type === 'Identifier'
            && mapDiscriminantBases.has(tName)
            && (localObjects.has(v.object.name) || forInMemberMapVars.has(v.object.name));
          if (dynMemberSrc && et !== 'SlMap*' && et !== 'SlArray*') {
            setType(tName, 'SlValue');
          } else if (et === 'SlMap*' && (v.type === 'ObjectLiteral' || v.type === 'Object')) {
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
          } else if (et === 'long long' && localFloats.has(tName)
                     && v.type !== 'Identifier' && v.type !== 'Call' && v.type !== 'FunctionCall'
                     && v.type !== 'Member') {
            /**
             * **浮点变量被整数字面量钳位不应翻转成整数**（2026-11-21）。
             * `diff = nx*lx + … + 0.0` 已把它登记成 double，但随后的
             * `if diff < 0 { diff = 0 }` 用整数字面量 0 调 setType('long long')
             * 会把 localFloats 删掉、localInts 加上 → 生成 C 里声明成
             * `long long sl_diff`，浮点漫反射值被截断成 0（光追 demo 光照全丢，
             * 解释器 0.905 vs 原生 0）。这是 clamp 惯用法，0 在此处语义是浮点。
             * 只对「右值是字面量/表达式、且左值已有 double 证据」豁免；
             * Identifier/Call/Member 源保持原样（那些是真实的整数证据）。
             */
          } else {
            setType(tName, et);
            if (et === 'SlArray*' && v.type === 'ArrayLiteral') {
              const elements = v.elements || [];
              if (elements.length > 0) {
                const el0 = elements[0];
                const elemEt = (el0?.type === 'Identifier' && userFuncNames.has(el0.name))
                  ? 'SlClosure'
                  : ((el0?.type === 'Function' || el0?.type === 'ArrowFunction' || el0?.type === 'Arrow' || el0?.type === 'FunctionDef')
                      ? closureTypeForParams(Math.max(1, (el0.params || []).length))
                      : localExprType(el0));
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
            } else if (et === 'SlMap*' && v.type === 'Identifier') {
              /**
               * **`cur = head` 继承映射字段表**（第六十一轮）。
               *
               * `head = { val: i next: head }` 的字段类型登记在 `head` 名下；
               * `cur = head` 只 `setType(cur,'SlMap*')`，字段表没跟过去，于是
               * `cur = cur.next` 的 `cur.next` 推成 long long，cur 被改声明成
               * `long long`（gcc：assignment to 'long long' from 'SlMap *'，
               * bench_industry_clc 的 linkedListOpsTest）。
               */
              const srcName = v.name;
              if (srcName && localObjectFields.has(srcName)) {
                localObjectFields.set(tName, new Map(localObjectFields.get(srcName)!));
              }
            } else if (et === 'SlArray*' && v.type === 'Identifier') {
              const srcName = v.name;
              /**
               * **本函数已有结论优先，且不让"未知"覆盖"已知"**（第六十一轮）。
               *
               * `queue = newQueue` 里 newQueue 的本地元素类型是 `char*`，但全局
               * `arrayElementTypes['newQueue']`（别的函数同名量的遗留）是 `long long`。
               * 原先先后无条件写两次，后者把 char* 覆盖成 long long ——
               * 前面的 `node = queue[0]` 于是生成 `sl_arr_get(...)`（整数读），
               * 字符串被当指针传（bench_industry_clc 的 graphBfsTest）。
               */
              if (srcName && localArrayElementTypes.has(srcName)) {
                const se = localArrayElementTypes.get(srcName)!;
                if (se !== 'long long' || !localArrayElementTypes.has(tName)) localArrayElementTypes.set(tName, se);
              } else if (srcName && arrayElementTypes.has(srcName)) {
                const se = arrayElementTypes.get(srcName)!;
                if (se !== 'long long' || !localArrayElementTypes.has(tName)) localArrayElementTypes.set(tName, se);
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

    /**
     * **二维数组证据要早于顺序分析**（第六十一轮）。
     *
     * `findCenter(edges) { edge1 = edges[0] … edge1[0] }`：`edges[0]` 出现在
     * `edge1[0]` 之前，主扫描先把它当整数（`edge1` 声明成 long long），
     * 后面再看到双下标已来不及回改（graph_problems 2 条）。
     * 先全量扫一遍「双下标 / `len(x[k])`」，把根名字登记成数组（元素是数组）。
     */
    {
      const indexed = new Set<string>();
      const lenArgs = new Set<string>();
      const objAssigned = new Set<string>();
      const assignFromIndex: Array<[string, string]> = [];
      /** `val = board[i][j]`：目标名 ← 二维根名，配合字符串比较证据。 */
      const assignFromNested: Array<[string, string]> = [];
      const strCompared = new Set<string>();
      const collect2d = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        /* 闭包体不进外层函数的证据表（否则闭包局部名污染外层 lat）。 */
        if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow') return;
        if (n.type === 'Member' && n.computed && n.object?.type === 'Identifier') indexed.add(n.object.name);
        if ((n.type === 'Call' || n.type === 'FunctionCall')
            && (n.callee?.name === 'len' || n.callee === 'len')) {
          const a0 = (n.arguments || n.args || [])[0];
          if (a0?.type === 'Identifier') lenArgs.add(a0.name);
          if (a0?.type === 'Member' && a0.computed && a0.object?.type === 'Identifier') lenArgs.add(a0.object.name);
        }
        if ((n.type === 'BinaryOp' || n.type === 'Binary' || n.type === 'BinaryExpr')
            && (n.operator === '==' || n.operator === '!=')) {
          const pair: Array<[any, any]> = [[n.left, n.right], [n.right, n.left]];
          for (const [a, b] of pair) {
            if ((b?.type === 'StringLiteral' || b?.type === 'TextLiteral')
                && a?.type === 'Member' && a.computed && a.object?.type === 'Member' && a.object.computed
                && a.object.object?.type === 'Identifier') {
              twoDInnerElemTypes.set(a.object.object.name, 'char*');
            }
            if ((b?.type === 'StringLiteral' || b?.type === 'TextLiteral') && a?.type === 'Identifier') {
              strCompared.add(a.name);
            }
          }
        }
        if ((n.type === 'Assignment' || n.type === 'Assign' || n.type === 'VarDecl' || n.type === 'LetDecl')) {
          const t: any = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
          const v: any = n.value || n.right || n.init;
          /**
           * **`board[r][c] = "#"` ⇒ 二维数组内层元素是字符串**（第六十一轮）。
           * 保存/恢复写法：`temp = board[r][c] … board[r][c] = "#"`。
           */
          if (t?.type === 'Member' && t.computed && t.object?.type === 'Member' && t.object.computed
              && t.object.object?.type === 'Identifier'
              && (v?.type === 'StringLiteral' || v?.type === 'TextLiteral')) {
            twoDInnerElemTypes.set(t.object.object.name, 'char*');
          }
          if (t?.type === 'Identifier' && v && (v.type === 'ObjectLiteral' || v.type === 'Object')) {
            /* 映射变量（`rows = {}`）的 `m[k1][k2]` 不是二维数组。 */
            objAssigned.add(t.name);
          }
          if (t?.type === 'Identifier' && v?.type === 'Member' && v.computed && v.object?.type === 'Identifier') {
            assignFromIndex.push([t.name, v.object.name]);
          }
          if (t?.type === 'Identifier' && v?.type === 'Member' && v.computed
              && v.object?.type === 'Member' && v.object.computed && v.object.object?.type === 'Identifier') {
            assignFromNested.push([t.name, v.object.object.name]);
          }
        }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = (n as any)[k];
          if (Array.isArray(ch)) ch.forEach(collect2d);
          else if (ch && typeof ch === 'object') collect2d(ch);
        }
      };
      stmt.body.forEach(collect2d);
      /**
       * **`edge1 = edges[0]` 后 `edge1[0]`**：索引链反向传播——`edges` 的元素是数组。
       * 顺序分析时 `edge1` 的数组结论来得太晚，这里先按"被下标/取长的复制目标"
       * 反推源数组元素类型（graph_problems 的 findCenter）。
       */
      for (const [tName, srcName] of assignFromIndex) {
        if (tName === srcName) continue;
        if (isTopLevelCapturedName(srcName) || objAssigned.has(srcName)) continue;
        if (indexed.has(tName) || lenArgs.has(tName)) {
          setType(srcName, 'SlArray*');
          if (!localArrayElementTypes.has(srcName)) localArrayElementTypes.set(srcName, 'SlArray*');
        }
      }
      /**
       * `val = board[i][j]` 且 `val` 与字符串字面量比较 ⇒ board 内层是字符串。
       * 保存/恢复式写法（`temp = board[r][c]`）走的是同一证据链。
       */
      for (const [tName, rootName] of assignFromNested) {
        if (strCompared.has(tName)) twoDInnerElemTypes.set(rootName, 'char*');
      }
      const seed2d = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow') return;
        if (n.type === 'Member' && n.computed) {
          const inner = n.object;
          if (inner?.type === 'Member' && inner.computed && inner.object?.type === 'Identifier'
              && !isTopLevelCapturedName(inner.object.name) && !objAssigned.has(inner.object.name)) {
            const rn = inner.object.name;
            setType(rn, 'SlArray*');
            if (!localArrayElementTypes.has(rn)) localArrayElementTypes.set(rn, 'SlArray*');
          }
        }
        if ((n.type === 'Call' || n.type === 'FunctionCall')
            && (n.callee?.name === 'len' || n.callee === 'len')) {
          const a0 = (n.arguments || n.args || [])[0];
          if (a0?.type === 'Member' && a0.computed && a0.object?.type === 'Identifier'
              && !isTopLevelCapturedName(a0.object.name) && !objAssigned.has(a0.object.name)) {
            const rn = a0.object.name;
            setType(rn, 'SlArray*');
            if (!localArrayElementTypes.has(rn)) localArrayElementTypes.set(rn, 'SlArray*');
          }
        }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = (n as any)[k];
          if (Array.isArray(ch)) ch.forEach(seed2d);
          else if (ch && typeof ch === 'object') seed2d(ch);
        }
      };
      stmt.body.forEach(seed2d);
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
      if (localClosures.has(pname)) return localClosureArity.get(pname) || 'SlClosure';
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



    /**
     * **`funcLocalVars` 只记"被当作局部用过"的形参**（第五十八轮）。
     *
     * 原来直接存 `localInts`，而 `localInts` 一开始就把**所有形参**塞了进去，
     * 于是 `isLocalNotParam` 对任何形参恒为 true → `varType(形参)` 永远拿不到
     * `funcParamTypes` 的结论（闭包 ctx 字段、局部声明都退成 long long，
     * `func` / `arity` 这类闭包形参即因此错型）。判据改为"函数体内被显式赋值
     * 或作为 for-in 变量复用"。
     */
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
    /** 动态值局部量最后落定，确保覆盖前面按其它用法登记的类型。 */
    for (const v of localDynamics) localVarTypes.set(v, 'SlValue');
    for (const [objName, fields] of localObjectFields) {
      for (const [fname, ftype] of fields) {
        /**
         * 字段名可能是任意字符串键（`{ "(": ")" }`），拼出来的
         * `${objName}_${fname}` 不是合法 C 标识符 → 生成
         * `char* sl_pairs_( = 0;` 直接语法错误（scn_string_algorithms）。
         */
        if (!/^[A-Za-z_]\w*$/.test(fname)) continue;
        localVarTypes.set(`${objName}_${fname}`, ftype);
      }
    }
    for (const p of params) {
      const pname = typeof p === 'string' ? p : p.name;
      localVarTypes.delete(pname);
    }
    /**
     * **push 元素类型的后置修正**：`push(queue node)` 若在分析遍历中先于
     * `for node in keys(...)` 被访问，node 还是 long long，会把数组元素钉成
     * 数值占位。这里用**最终的** localExprType 再扫一遍 `push(arr ident)`，
     * 把仍是占位的 long long 升级为具体类型（`queue` 实际装字符串，
     * scn_hell_suite_4 的 topologicalSort 因此把字符串读成 0 并解引用 NULL）。
     */
    {
      const fixPush = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { n.forEach(fixPush); return; }
        if (n.type === 'Function' || n.type === 'Arrow' || n.type === 'ArrowFunction' || n.type === 'FunctionDef') return;
        if (n.type === 'Call' || n.type === 'FunctionCall') {
          const cn = n.callee?.name || '';
          const args = n.arguments || n.args || [];
          if (cn === 'push' && args[0]?.type === 'Identifier' && args[1]?.type === 'Identifier') {
            const arrN = args[0].name;
            const cur = localArrayElementTypes.get(arrN);
            const t = localForInElemTypes.get(args[1].name) || localExprType(args[1]);
            if ((cur === 'long long' || cur === undefined) && t !== 'long long') {
              localArrayElementTypes.set(arrN, t);
            }
          }
        }
        for (const k of Object.keys(n)) {
          if (k === 'type') continue;
          const v = (n as any)[k];
          if (v && typeof v === 'object') fixPush(v);
        }
      };
      stmt.body.forEach(fixPush);
    }
    /**
     * **元素读取的变量类型后置修正**：`current = queue[0]` 在源序上早于
     * `push(queue node)` 的证据收集，分析时 queue 的元素还是默认值 →
     * current 被钉成 long long，之后 `graph[current]` 生成
     * `sl_str_from_int(指针)` 并解引用（scn_hell_suite_4 的 topologicalSort）。
     * 用修正后的元素表再扫一遍 `ident = arr[i]`，把变量类型同步过去。
     */
    {
      const fixElemAssign = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { n.forEach(fixElemAssign); return; }
        if (n.type === 'Function' || n.type === 'Arrow' || n.type === 'ArrowFunction' || n.type === 'FunctionDef') return;
        if (n.type === 'Assignment' || n.type === 'Assign') {
          const t = n.target || n.left;
          const v = n.value || n.right;
          if (t?.type === 'Identifier' && t.name && v?.type === 'Member' && v.computed
              && v.object?.type === 'Identifier') {
            const et = localArrayElementTypes.get(v.object.name);
            const curT = localVarTypes.get(t.name);
            /** 只升级**尚未定型**的默认 long long，不推翻其它规则的具体结论。 */
            if (et && et !== 'long long' && (curT === undefined || curT === 'long long')) {
              setType(t.name, et);
              /** `localVarTypes` 在 6374-6382 已经根据集合定稿，这里同步覆盖。 */
              localVarTypes.set(t.name, et);
            }
          }
        }
        for (const k of Object.keys(n)) {
          if (k === 'type') continue;
          const v = (n as any)[k];
          if (v && typeof v === 'object') fixElemAssign(v);
        }
      };
      stmt.body.forEach(fixElemAssign);
    }
    /**
     * **`await` 的赋值目标是动态值**：`a = await f()` / `arr = await Promise.all(...)`
     * 的结果是 Promise 解出的任意 SeedLang 值，静态推断默认落到 `long long`
     * 会把数组/对象截成整数（实测 `Promise.all` 打成 0）。这里把
     * `name = await ...` 的目标直接定为 `SlValue`。
     */
    {
      const markAwaitAssign = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { n.forEach(markAwaitAssign); return; }
        if (n.type === 'Function' || n.type === 'Arrow' || n.type === 'ArrowFunction' || n.type === 'FunctionDef') return;
        if (n.type === 'Assignment' || n.type === 'Assign') {
          const t = n.target || n.left;
          const v = n.value || n.right;
          if (t?.type === 'Identifier' && t.name && v?.type === 'Await') {
            setType(t.name, 'SlValue');
            localVarTypes.set(t.name, 'SlValue');
          }
        }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const v = (n as any)[k];
          if (v && typeof v === 'object') markAwaitAssign(v);
        }
      };
      stmt.body.forEach(markAwaitAssign);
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
     * **混合返回：字符串 + 数值 ⇒ 统一按 `char*` 落地**（第七十九轮）。
     *
     * `fn safeDivide(a b) { if b == 0 { return "ERR" } return a / b }`：
     * 顶层只看到 `a / b`（double），嵌套的 `"ERR"` 被忽略，于是签名是
     * `double` 却 `return "ERR"`（scn_safe_operations）。解释器是动态类型，
     * 两种分支都能返回；C 只能选一种，选"字符串"并把数值分支转成字符串
     * （`"5"` 与调用点 `sl_str_eq(sl_str_from_int(5) …)` 口径一致）。
     * 只有**所有 return 都是字符串或数值**时才改判，容器/闭包等混合保持原样。
     */
    {
      const allReturns: any[] = [];
      const collectAllRet = (n: any): void => {
        if (!n || typeof n !== 'object') return;
        if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction'
            || n.type === 'Arrow' || n.type === 'ClassDef' || n.type === 'Class') return;
        if ((n.type === 'Return' || n.type === 'ReturnStatement') && n.value) { allReturns.push(n.value); return; }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const ch = n[k];
          if (Array.isArray(ch)) ch.forEach(collectAllRet);
          else if (ch && typeof ch === 'object') collectAllRet(ch);
        }
      };
      collectAllRet(stmt.body);
      let hasStrRet = false;
      let allNumericOrStr = true;
      let hasClosureRet = false;
      let hasPlainRet = false;
      for (const rv of allReturns) {
        const et = localExprType(rv);
        if (isClosureType(et)) hasClosureRet = true;
        else hasPlainRet = true;
        if (et === 'char*') hasStrRet = true;
        else if (et !== 'long long' && et !== 'double' && et !== 'bool') { allNumericOrStr = false; }
      }
      /**
       * **闭包 + 非闭包混合返回 ⇒ `SlValue`**（trampoline 模式）：
       * `fn sumToTrampoline(n acc) { if n <= 0 { return acc } return () => … }`
       * 静态选 `SlClosure` 会把 `return acc` 的数字位模式当结构体返回
       * （gcc: incompatible types when returning 'long long'）。
       */
      if (hasClosureRet && hasPlainRet) returnType = 'SlValue';
      if (hasStrRet && allNumericOrStr && returnType !== 'SlValue') {
        /**
         * **作为值（回调）使用的函数**：字符串 + 数值混合返回直接走动态
         * `SlValue`（闭包 ABI 的返回值本来就要带 tag）。否则会被统一成
         * `char*`，`return true` 变成字符串 `"1"`，`result == true` 永远假
         * （scn_validator_pattern 的 isString）。
         */
        if (ensureFuncValueRefs().has(name)) {
          returnType = 'SlValue';
        } else {
          returnType = 'char*';
          mixedStringReturnFns.add(name);
        }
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
          } else if (retExpr.type === 'Call' || retExpr.type === 'FunctionCall') {
            /**
             * **返回另一个用户函数调用的数组**（`return vmul(a, s)`）：
             * 元素类型沿调用链传播。缺这条时 `vunit` 没有元素类型结论，
             * 调用点 `nn = vunit(...)` 的 `nn[0]` 落回 long long，
             * `hx = nn[0]` 把法线截断成整数（路径追踪全黑/错色）。
             */
            const callee = retExpr.callee?.type === 'Identifier' ? retExpr.callee.name : '';
            const el = callee ? funcReturnArrayElemTypes.get(callee) : undefined;
            if (el) funcReturnArrayElemTypes.set(name, el);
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
        return numberLiteralIsDouble(e) ? 'double' : 'long long';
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
        /**
         * **闭包 / 类实例等顶层名字交给 exprType**（第五十八轮）。
         *
         * 原来这里直接 `return null`，于是 `curry(add3 3)` 里 `add3` 是
         * 「顶层闭包字面量」这条唯一的证据被丢掉 —— `curry` 的 func 形参
         * 永远停在 `long long`，`applyFunc(func …)` 与 `_c->func(…)` 全线
         * "called object is not a function"。
         * exprType 对 `closureTypeVars` 已按 arity 表态（SlClosure3 …）。
         */
        const tId = exprType(expr);
        return tId && tId !== 'long long' ? tId : null;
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
    /** fn -> param -> 见过的所有类型证据（含数字字面量的 long long）。 */
    const evidence = new Map<string, Array<Set<string>>>();
    for (const [fn, ps] of fnParams) {
      evidence.set(fn, Array.from({ length: ps.length }, () => new Set<string>()));
    }
    /**
     * **单数组实参摊开的元素类型**（第八十四轮）：`add2([3 4])` 在 VM / 解释器里
     * 等价于 `add2(3, 4)`，所以这个调用点给每个形参的证据是**元素**类型，
     * 而不是 `SlArray*`。否则 `a` 被推成数组，函数体 `a + b` 生成
     * `sl_arr_concat`，摊开调用点也无从解箱。
     */
    const spreadElemType = (expr: any, fn: string): string | null => {
      if (!expr) return null;
      if (expr.type === 'ArrayLiteral') {
        const els = expr.elements || [];
        if (els.length === 0) return null;
        const t = exprType(els[0]);
        return t && t !== 'long long' ? t : null;
      }
      if (expr.type === 'Identifier') {
        const perFn = funcLocalArrayElemTypes.get(fn);
        const t = (perFn && perFn.get(expr.name)) || arrayElementTypes.get(expr.name) || '';
        return t && t !== 'long long' ? t : null;
      }
      return null;
    };
    for (let round = 0; round < MAX_ROUNDS; round++) {
      let changed = false;
      for (const c of calls) {
        const spread = c.args.length === 1 && c.params.length > 1;
        const n = spread ? c.params.length : Math.min(c.args.length, c.params.length);
        for (let i = 0; i < n; i++) {
          if (conflicted.get(c.fn)!.has(i)) continue;
          let t = spread
            ? spreadElemType(c.args[0], c.caller)
            : argType(c.args[i], c.caller, fnParams.get(c.caller) || []);
          /**
           * 数字 / 布尔字面量本身是**确定证据**，只是 `argType` 为避免把
           * "推不出来"（也返回 long long）当成证据而过滤掉了它。冲突检测需要
           * 真正的字面量证据：`test("x" 1 1)` 与 `test("y" "a" "a")` 混用时，
           * 形参必须升级成动态 `SlValue`（见下方 conflicted 处理）。
           */
          if (!t) {
            const lit = spread ? c.args[0] : c.args[i];
            if (lit && (lit.type === 'NumberLiteral' || lit.type === 'Number'
                || lit.type === 'BooleanLiteral' || lit.type === 'Boolean'
                || lit.type === 'NullLiteral' || lit.type === 'Null')) t = 'long long';
          }
          if (!t) continue;
          evidence.get(c.fn)![i]?.add(t);
          if (t === 'long long') continue;
          const cur = known.get(c.fn)![i];
          if (cur === null) { known.get(c.fn)![i] = t; changed = true; }
          else if (cur !== t) { conflicted.get(c.fn)!.add(i); known.get(c.fn)![i] = null; changed = true; }
        }
      }
      if (!changed) break;
    }

    /**
     * **二维数组实参的内层元素类型**：`findItinerary(tickets1)` 里
     * `tickets1 = [["MUC" "LHR"] …]` ⇒ 形参 `tickets` 的元素（内层数组）
     * 元素是字符串。缺这条，函数里 `for ticket in tickets { ticket[0] }`
     * 会把字符串读成整数（scn_eulerian_path / scn_backtracking）。
     */
    const innerElemOfArg = (expr: any, caller: string): string | null => {
      if (!expr) return null;
      const innerOfLiteral = (lit: any): any => {
        if (!lit || lit.type !== 'ArrayLiteral') return null;
        const els = lit.elements || [];
        if (els.length === 0 || els[0]?.type !== 'ArrayLiteral') return null;
        const innerEls = els[0].elements || [];
        if (innerEls.length === 0) return null;
        return exprType(innerEls[0]);
      };
      if (expr.type === 'Identifier') {
        if (caller) {
          const pInner = funcParamInnerElemTypes.get(caller)?.get(expr.name);
          if (pInner) return pInner;
        }
        ensureTopLevelLiteralTypesScanned();
        const lit = topInitExprs.get(expr.name);
        const t = innerOfLiteral(lit);
        return t === 'char*' || t === 'SlMap*' || t === 'SlArray*' ? t : null;
      }
      if (expr.type === 'ArrayLiteral') {
        const t = innerOfLiteral(expr);
        return t === 'char*' || t === 'SlMap*' || t === 'SlArray*' ? t : null;
      }
      return null;
    };
    for (const c of calls) {
      for (let i = 0; i < c.args.length && i < c.params.length; i++) {
        if (conflicted.get(c.fn)!.has(i)) continue;
        if (known.get(c.fn)![i] !== 'SlArray*') continue;
        const inner = innerElemOfArg(c.args[i], c.caller);
        if (!inner) continue;
        let im = funcParamInnerElemTypes.get(c.fn);
        if (!im) { im = new Map<string, string>(); funcParamInnerElemTypes.set(c.fn, im); }
        im.set(c.params[i], inner);
      }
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
        /**
         * **冲突形参升级为动态 `SlValue`**：同一个形参既有字符串调用点
         * （`test("upper" upper("abc") "ABC")`）又有数值调用点
         * （`test("add" add(3 4) 7)`）时，静态类型无法二选一 —— 原先保持
         * `long long`，字符串实参在调用点被强转成指针位模式，函数里的
         * `==` 永远不成立（extended-features 22 个 [FAIL]）。
         * 只有"字符串 + 其它类型"这种真正动态的冲突才升级；
         * long long / double 之类仍走原有静态路径。
         */
        if (conflicted.get(fn)!.has(i)) {
          const ev = evidence.get(fn)![i];
          if (ev.has('char*') && ev.size > 1) ts[i] = 'SlValue';
          continue;
        }
        if (!t) continue;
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
            || (funcAnyParams.get(fn)?.has(i) && t === 'SlArray*' && ts[i] === 'SlMap*')
            /**
             * **字符串实参推翻 `SlArray*`**：`kmpSearch("hello world" "world")`
             * 里的形参被 `len(x)`/`x[i]` 先推成数组，但调用点明确给的是字符串。
             * 字符串在 SeedLang 里可下标，按 `char*` 处理才对（charAt / strlen）。
             */
            || (t === 'char*' && ts[i] === 'SlArray*')) {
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
              et = numberLiteralIsDouble(e0) ? 'double' : 'long long';
            } else {
              et = exprType(e0);
            }
            /**
             * **异构字面量数组 ⇒ 元素是动态值 `SlValue`**：`[2 "+" 3 "*" 4]`
             * 既有数字又有字符串，任何单一静态类型都是错的（数字按 `.sval` 读
             * 是 union 位当指针；字符串按 `sl_arr_get` 读是 atoll=0）。
             * 记录后形参下标读走 `sl_arr_getval`，闭包返回/比较走动态值机制
             * （scn_hell_suite_2 的 parseExpression）。
             */
            const isStrEl = (e: any) => !!e && (e.type === 'StringLiteral' || e.type === 'TextLiteral'
              || exprType(e) === 'char*');
            const isNumEl = (e: any) => !!e && (e.type === 'NumberLiteral' || e.type === 'Number'
              || exprType(e) === 'long long' || exprType(e) === 'double');
            if (els.some(isStrEl) && els.some(isNumEl)) et = 'SlValue';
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
        /**
         * **调用点明确是数值数组 ⇒ 形参不要借用全局同名数组的元素结论**
         * （见 `funcParamNumericElemSuppress` 的说明）。
         */
        if (a.type === 'ArrayLiteral' && et && et !== 'char*' && et !== 'SlArray*' && et !== 'SlMap*') {
          const els = a.elements || [];
          const allNum = els.length > 0 && els.every((e: any) => {
            if (!e) return false;
            if (e.type === 'NumberLiteral' || e.type === 'Number') return true;
            const t = exprType(e);
            return t === 'long long' || t === 'double';
          });
          const pn = c.params[i];
          if (allNum && pn) {
            let setN = funcParamNumericElemSuppress.get(c.fn);
            if (!setN) { setN = new Set<string>(); funcParamNumericElemSuppress.set(c.fn, setN); }
            setN.add(pn);
          }
        }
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
      /**
       * **本函数局部结论优先于全局 `exprType`**：`calculate` 里的局部 `result`
       * 是数字，但顶层同名 `result` 是字符串 —— 先查 exprType 会把数组元素类型
       * 记成 `char*`，读侧生成 `.sval`（实测 scn_calculator 的 `stack[...]`）。
       */
      if (currentFn && valExpr?.type === 'Identifier') {
        const localT = funcLocalVarTypes.get(currentFn)?.get(valExpr.name);
        if (localT) return localT;
      }
      return exprType(valExpr);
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
    const methods = new Map<string, { params: string[]; returnType: string; fieldForParam?: Map<string, string>; isStatic?: boolean }>();

    if (superClassName && classDefs.has(superClassName)) {
      const parent = classDefs.get(superClassName)!;
      for (const [k, v] of parent.properties) props.set(k, v);
      for (const [k, v] of parent.methods) methods.set(k, v);
    }

    for (const prop of (classDef.properties || [])) {
      /**
       * **修饰符不是字段**（第七十轮）：解析器把 `static Some(v) {…}` 的
       * `static` 也塞进 properties（`{ name: 'static' }` 无 value），
       * 生成 `long long static;`（expected identifier，scn_result_type）。
       */
      if (!prop.value && ['static', 'public', 'private', 'protected', 'readonly'].includes(prop.name)) continue;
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
      const localClosures2 = new Map<string, string>();
      /** 方法里的动态值（`SlValue`）：形参被直接喂给闭包值调用时启用。 */
      const localDynamic2 = new Set<string>();
      /** 方法内局部数组的元素类型（供 for-in / 下标读使用）。 */
      const methodLocalElemTypes = new Map<string, string>();
      for (const p of mParams) localInts2.add(p);

      function mSetType(tName: string, et: string) {
        localClassPtrs.delete(tName);
        localInts2.delete(tName); localFloats2.delete(tName); localStrings2.delete(tName); localArrays2.delete(tName); localClosures2.delete(tName);
        localDynamic2.delete(tName);
        if (et === 'char*') localStrings2.add(tName);
        else if (et === 'SlArray*') localArrays2.add(tName);
        else if (et === 'SlValue') localDynamic2.add(tName);
        else if (isClosureType(et)) localClosures2.set(tName, et);
        else if (et === 'double') localFloats2.add(tName);
        else if (et.startsWith('Sl') && et.endsWith('*')) localClassPtrs.set(tName, et);
        else localInts2.add(tName);
      }

      function mGetType(n: string): string {
        if (localClassPtrs.has(n)) return localClassPtrs.get(n)!;
        if (localStrings2.has(n)) return 'char*';
        if (localArrays2.has(n)) return 'SlArray*';
        if (localDynamic2.has(n)) return 'SlValue';
        if (localClosures2.has(n)) return localClosures2.get(n)!;
        if (localFloats2.has(n)) return 'double';
        return 'long long';
      }

      /** 方法体内表达式的"已定类型"（只认廉价形态，避免 exprType 的性能开销）。 */
      function mValType(v: any): string {
        if (!v) return 'long long';
        const vt = v.type;
        if (vt === 'StringLiteral' || vt === 'TextLiteral') return 'char*';
        if (vt === 'ArrayLiteral') return 'SlArray*';
        if (vt === 'ObjectLiteral' || vt === 'Object') return 'SlMap*';
        if (vt === 'NumberLiteral' || vt === 'Number') {
          return String(v.value ?? '').includes('.') ? 'double' : 'long long';
        }
        if (vt === 'Identifier' && v.name) return mGetType(v.name);
        if (vt === 'BooleanLiteral' || vt === 'Boolean'
            || vt === 'NullLiteral' || vt === 'Null' || vt === 'ThisExpr') return 'long long';
        return exprType(v);
      }

      /**
       * **本方法里被当函数调用的非内置名**（闭包候选）。要在注册赋值类型
       * 之前拿到：`result = rule(value)` 的 `result` 是否为 `SlValue`
       * 取决于 `rule` 是否是闭包，而 `rule` 的类型在遍历到调用节点时才登记。
       */
      /**
       * **本方法里被当函数调用的局部闭包**：`for rule in this.rules { rule(v) }`
       * 的循环变量、以及 `fn f(){}` / `x = fn(){}` 定义的闭包。
       * 只收这些名字，避免把 `timestamp()` 之类内置误当闭包（会把 `now`
       * 推成 `SlValue`）。
       */
      const methodClosureCallees = new Set<string>();
      {
        const addLoopVarIfCalled = (loopNode: any): void => {
          const lv = typeof loopNode.variable === 'string'
            ? loopNode.variable : (loopNode.variable?.name || '');
          if (!lv) return;
          let called = false;
          walkAst(loopNode.body || [], (m: any) => {
            if ((m.type === 'Call' || m.type === 'FunctionCall')
                && m.callee?.type === 'Identifier' && m.callee.name === lv) called = true;
          });
          if (called) methodClosureCallees.add(lv);
        };
        walkAst(method.body || [], (n: any) => {
          if (n.type === 'ForIn' || n.type === 'ForOf' || n.type === 'For') addLoopVarIfCalled(n);
          if (n.type === 'FunctionDef' && n.name) methodClosureCallees.add(n.name);
          if (n.type === 'Assignment' || n.type === 'Assign') {
            const tt = n.target || n.left;
            const vv = n.value || n.right;
            if (tt?.type === 'Identifier' && tt.name && vv
                && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
              methodClosureCallees.add(tt.name);
            }
          }
        });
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
            } else if ((vt === 'Call' || vt === 'FunctionCall')
                && v.callee?.type === 'Identifier' && methodClosureCallees.has(v.callee.name)) {
              /**
               * **闭包调用的结果**：`result = rule(value)`。返回类型未知时
               * 按动态值落地（与 `genClosureCall` / `exprType` 同口径）。
               */
              et = knownClosureReturn(v.callee.name) || 'SlValue';
            } else if (vt === 'Identifier' || vt === 'BooleanLiteral' || vt === 'Boolean'
                       || vt === 'NullLiteral' || vt === 'Null' || vt === 'ThisExpr') {
              et = 'long long';
            } else {
              et = exprType(v);
            }
            mSetType(tName, et);
            /**
             * `x = this.<f>[i]`：继承该字段数组的**内层元素类型**
             * （`buckets` 的元素是桶数组，桶内是对象字面量 ⇒ `x` 的元素是 SlMap*）。
             * 没有这条时 `bucket` 的元素落默认整数，`entry.key == key` 生成
             * 整数比字符串（scn_hash_map）。
             */
            if (v.type === 'Member' && v.computed) {
              const f2 = thisFieldNameOf(v.object);
              const inner = f2 ? resolveFieldInnerElem(f2) : undefined;
              if (inner) {
                mSetType(tName, 'SlArray*');
                methodLocalElemTypes.set(tName, inner);
              }
            }
            /**
             * `queue = [this]`：方法局部数组的元素类型（类实例）登记到全局按名表，
             * 供后续 `queue[0]` 的读法（`.pval`）与 `push(queue x)` 的装箱选择使用。
             */
            if (vt === 'ArrayLiteral') {
              const els0 = v.elements || [];
              if (els0.length > 0) {
                const el0 = els0[0]?.name === 'this' && (els0[0]?.type === 'Identifier')
                  ? `${clsCName(name)}*`
                  : mValType(els0[0]);
                if (el0 && el0 !== 'long long') arrayElementTypes.set(tName, el0);
              }
            }
          }
          /**
           * **`this.<f> = <局部数组>` 继承元素类型**（第七十九轮后续）：
           * `this.items = newItems` 之后，`entry = this.items[0]` 才知道元素是
           * 映射；否则 entry 落 long long，`entry.item` 被按整数读
           * （scn_priority_queue 的 peek/dequeue）。
           */
          if (t?.type === 'Member' && !t.computed && t.object?.name === 'this' && v?.type === 'Identifier') {
            const fld = thisFieldNameOf(t);
            const elemT = methodLocalElemTypes.get(v.name) || arrayElementTypes.get(v.name);
            if (fld && elemT) classFieldElemTypes.set(fld, elemT);
          }
          /**
           * `this.<f>[k] = v` ⇒ 该字段是映射，值是 `v` 的类型。
           * 例：`this.adjacencyList[v] = []`（Graph 的邻接表，值是数组）。
           */
          if (t?.type === 'Member' && t.computed) {            const f = thisFieldNameOf(t.object);
            if (f && v) {
              const valT = mValType(v);
              if (valT !== 'long long') classFieldMapValueTypes.set(f, valT);
            }
          }
          /**
           * **字段赋具体值 ⇒ 升级字段类型**（第七十一轮）：
           * `node.left = Node(value)` 里 `left` 在 init 里是 `null`（long long），
           * 类指针赋进去会报 integer from pointer（scn_binary_tree）。
           * 只从默认 `long long` 升级，已有的具体结论不动。
           */
          if (t?.type === 'Member' && !t.computed && v) {
            const f = typeof t.property === 'string' ? t.property : (t.property?.name || '');
            const valT = f ? mValType(v) : 'long long';
            if (f && valT !== 'long long') {
              for (const [, cs] of classDefs) {
                if (cs.properties.get(f) === 'long long') cs.properties.set(f, valT);
              }
            }
          }
        }
        if (node.type === 'Member' && !node.computed && node.object?.type === 'Identifier') {
          const objName = node.object.name;
          const pName = typeof node.property === 'string' ? node.property : (node.property?.name || '');
          if (objName !== 'this') {
            let matched = false;
            for (const [cn, cs] of classDefs) {
              if (cs.properties.has(pName)) {
                mSetType(objName, `${clsCName(cn)}*`);
                matched = true;
              }
            }
            /**
             * 静态方法里的形参按"映射"处理：`static map(result mapper) { result.ok }`。
             * 静态工具方法（Option/Result/Either 的 map/unwrap/…）的接收值就是对象字面量，
             * 没有任何类拥有这些字段，所以落到这里 ⇒ `SlMap*`。
             * 只对静态方法生效，避免影响实例方法的既有推断。
             */
            if (!matched && method.isStatic && mParams.includes(objName)) {
              mSetType(objName, 'SlMap*');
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
           * `len(this.<f>)` / `this.<f>[i]` ⇒ 字段是数组。
           *
           * `class Tuple { init(elements) { this.elements = elements } size() { return len(this.elements) } }`
           * 没有构造调用点，`this.elements = elements` 的右值推不出类型，字段
           * 停在 `long long`，于是 `sl_arr_len(self->elements)` 编译失败
           * （实测 scn_tuple_set）。用字段自身的用法做兜底证据。
           */
          const thisArrField = cname === 'len' && args.length > 0 ? thisFieldNameOf(args[0]) : '';
          if (thisArrField && (!props.has(thisArrField) || props.get(thisArrField) === 'long long')) {
            props.set(thisArrField, 'SlArray*');
          }
          /**
           * 方法形参作为**同类实例**的接收者：`equals(other) { other.size() }`。
           *
           * `other` 没有其它证据（不是构造调用点传入的），但 `size` / `get` 是当前类
           * 的方法 ⇒ `other` 就是本类实例指针。否则调用点生成 `sl_unknown()` /
           * `sl_map_get(sl_other, …)`（实测 scn_tuple_set）。
           */
          if (calleeObj?.type === 'Member') {
            const recv = calleeObj.object;
            const mProp = typeof calleeObj.property === 'string'
              ? calleeObj.property : (calleeObj.property?.name || '');
            if (recv?.type === 'Identifier' && recv.name !== 'this' && mParams.includes(recv.name) && mProp) {
              const ownHasMethod = (classDef.methods || []).some((mm: any) => mm.name === mProp);
              if (ownHasMethod) mSetType(recv.name, `${clsCName(name)}*`);
            }
          }
          /**
           * `push(this.<f> v)` ⇒ 该字段是数组，元素是 `v` 的类型。
           * 例：`push(this.buckets bucket)`（HashMap 的桶是数组）。
           */
          if (cname === 'push' && args.length >= 2) {
            const f = thisFieldNameOf(args[0]);
            /**
             * `push(局部数组 v)`：登记该局部数组的元素类型（方法体没有
             * `inferArrayElemTypesFromPush` 那条全局通道）。`this.items = newItems`
             * 继承它，`items[0].item` 才按字符串读（scn_priority_queue）。
             */
            if (args[0]?.type === 'Identifier') {
              const pe = mValType(args[1]);
              if (pe && (!methodLocalElemTypes.has(args[0].name) || methodLocalElemTypes.get(args[0].name) === 'long long')) {
                methodLocalElemTypes.set(args[0].name, pe);
              }
            }
            /**
             * `push(this.<f>[k] v)`：字段的**值是数组**，元素是 `v`。
             * `this.requests[key]` 这种"映射→数组"结构（scn_rate_limiter）靠它
             * 让 `for ts in this.requests[key]` 的元素按数值而不是映射落地。
             */
            const fComputed = !f && args[0]?.type === 'Member' && args[0].computed
              ? thisFieldNameOf(args[0].object) : '';
            const fld = f || fComputed;
            if (fld) {
              const valT = mValType(args[1]);
              classFieldPushSeen.add(fld);
              if (valT !== 'long long') classFieldElemTypes.set(fld, valT);
              /**
               * `push(this.<f> <局部数组>)` 且该局部数组的元素类型已知
               * （`push(bucket {…})` 登记的 `bucket → SlMap*`）⇒ 记下
               * "字段里的数组，其元素类型"。读取侧
               * `bucket = this.<f>[i]` 才能把 `bucket` 的元素类型一起继承，
               * for-in 才不会把桶元素当整数（scn_hash_map 的 `entry.key`）。
               */
              if (args[1]?.type === 'Identifier' && methodLocalElemTypes.has(args[1].name)) {
                classFieldElemElemTypes.set(fld, methodLocalElemTypes.get(args[1].name)!);
              }
              /**
               * 同一字段可能在别的（后分析的）方法里才给局部数组登记元素类型
               * （`init` 的 push 在 `set` 之前分析）——记下局部名，读取侧再汇总。
               */
              if (args[1]?.type === 'Identifier') {
                const set0 = classFieldPushLocalNames.get(fld) || new Set<string>();
                set0.add(args[1].name);
                classFieldPushLocalNames.set(fld, set0);
              }
            }
          }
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
            mSetType(cname, closureTypeForParams(args.length));
          }
        }
        /**
         * **for-in 的循环变量在循环体里被当函数调用 ⇒ 被迭代数组的元素是闭包。**
         *
         * `emit(event data) { callbacks = this.events[event]  for cb in callbacks { cb(data) } }`
         * 里 `callbacks` 没有元素类型证据（值来自映射字段），循环变量默认 `long long`，
         * 生成 `sl_cb(sl_data);` —— called object is not a function
         * （实测 scn_event_emitter 4 条、scn_observer_pattern 同类形态）。
         */
        if ((node.type === 'ForIn' || node.type === 'ForOf' || node.type === 'For')
            && node.variable && node.iterable?.type === 'Identifier') {
          const loopVarName = typeof node.variable === 'string'
            ? node.variable : (node.variable.name || '');
          const arrName = node.iterable.name;
          if (loopVarName && arrName && !methodLocalElemTypes.has(arrName)) {
            let arity = -1;
            walkAst(node.body, (nn: any) => {
              if ((nn.type === 'Call' || nn.type === 'FunctionCall')
                  && nn.callee?.type === 'Identifier' && nn.callee.name === loopVarName) {
                arity = Math.max(arity, (nn.arguments || nn.args || []).length);
              }
            });
            if (arity >= 0) methodLocalElemTypes.set(arrName, closureTypeForParams(arity));
          }
        }
        for (const val of Object.values(node)) {
          if (typeof val === 'object' && val !== null) analyzeMethodNode(val);
        }
      }
      for (const s of (method.body || [])) analyzeMethodNode(s);
      funcLocalArrayElemTypes.set(methodFuncName, methodLocalElemTypes);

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

      /**
       * **执行器模式：形参只被喂给闭包值调用 ⇒ 动态（`SlValue`）。**
       *
       * `validate(value) { for rule in this.rules { result = rule(value) } }`
       * 的 `value` 在 CLC 里被调用点证据定成 `char*`，于是 `validate(123)`
       * 生成 `(char*)(123)`，规则闭包拿到 `SL_STR`、`type(x)` 误判成 "string"
       * （scn_validator_pattern 期望 OK:4）。
       *
       * 判据从严：形参的**全部**出现都必须是某些调用的实参，且至少有一次是
       * 传给「非内置、非用户顶层函数」的被调方（即闭包值）。只要它还被用于
       * 成员访问 / 下标 / 算术 / 赋值目标，就保持原推断。
       */
      {
        const pnames = mParams;
        const calleeArity = new Map<string, number>();
        walkAst(method.body, (n: any) => {
          if ((n.type === 'Call' || n.type === 'FunctionCall') && n.callee?.type === 'Identifier') {
            const cn = n.callee.name;
            if (!cn || userFuncNames.has(cn) || runtimeFuncNames.has(cn) || classDefs.has(cn)) return;
            calleeArity.set(cn, Math.max(calleeArity.get(cn) || 0, (n.arguments || n.args || []).length));
          }
        });
        if (calleeArity.size > 0) {
          for (const p of pnames) {
            if (!p) continue;
            let total = 0;
            let asClosureArg = 0;
            const scan = (node: any): void => {
              if (!node || typeof node !== 'object') return;
              if (Array.isArray(node)) { node.forEach(scan); return; }
              if (node.type === 'Function' || node.type === 'Arrow' || node.type === 'ArrowFunction' || node.type === 'FunctionDef') return;
              if (node.type === 'Identifier') {
                if (node.name === p) total++;
                return;
              }
              if (node.type === 'Call' || node.type === 'FunctionCall') {
                const cn = node.callee?.type === 'Identifier' ? node.callee.name : '';
                const isClosureCallee = !!cn && calleeArity.has(cn);
                for (const a of (node.arguments || node.args || [])) {
                  if (isClosureCallee && a?.type === 'Identifier' && a.name === p) asClosureArg++;
                  scan(a);
                }
                scan(node.callee);
                return;
              }
              for (const k of Object.keys(node)) {
                if (k === 'type') continue;
                const v = (node as any)[k];
                if (v && typeof v === 'object') scan(v);
              }
            };
            scan(method.body);
            if (total > 0 && asClosureArg > 0 && total === asClosureArg && localInts2.has(p)) {
              mSetType(p, 'SlValue');
            }
          }
        }
      }

      const methodLocalVarTypes = new Map<string, string>();
      for (const [v, t] of localClassPtrs) methodLocalVarTypes.set(v, t);
      for (const v of localInts2) methodLocalVarTypes.set(v, 'long long');
      for (const v of localDynamic2) methodLocalVarTypes.set(v, 'SlValue');
      for (const v of localFloats2) methodLocalVarTypes.set(v, 'double');
      for (const v of localStrings2) methodLocalVarTypes.set(v, 'char*');
      for (const v of localArrays2) methodLocalVarTypes.set(v, 'SlArray*');
      for (const [v, ct] of localClosures2) methodLocalVarTypes.set(v, ct);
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
        if (v.type === 'Member' && !v.computed) {
          const pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
          /**
           * **方法局部映射 / 映射数组元素的字段**：`return entry.item` /
           * `return this.items[0].item`。全局 `exprType` 在分析期看不到方法局部
           * 符号表，会默认 long long，方法签名于是把字符串返回值截成整数
           * （scn_priority_queue 的 peek/dequeue 断言全错）。
           */
          const objIsMap = v.object?.type === 'Identifier'
            ? mGetType(v.object.name) === 'SlMap*'
            : (v.object?.type === 'Member' && v.object.computed && mValType(v.object) === 'SlMap*');
          if (pn && objIsMap) {
            ensureFieldLiteralTypesScanned();
            if (fieldNumericAnywhere.has(pn)) return 'long long';
            if (fieldArrayNameHints.has(pn)) return 'SlArray*';
            return 'char*';
          }
        }
        if (v.type === 'Member' && !v.computed
            && v.object?.type === 'Identifier' && v.object.name === 'this') {
          const pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
          if (pn && props.has(pn)) return props.get(pn)!;
        }
        if ((v.type === 'Call' || v.type === 'FunctionCall') && v.callee?.type === 'Identifier') {
          const cn = v.callee.name;
          if (classDefs.has(cn)) return `${clsCName(cn)}*`;
        }
        // 静态方法调用作为返回值：`return Result.Ok(x)` ⇒ Ok 的返回类型。
        if ((v.type === 'Call' || v.type === 'FunctionCall') && v.callee?.type === 'Member') {
          const recv = v.callee.object;
          const prop = typeof v.callee.property === 'string' ? v.callee.property : (v.callee.property?.name || '');
          if (recv?.type === 'Identifier' && classDefs.has(recv.name)) {
            const m = classDefs.get(recv.name)!.methods.get(prop);
            if (m) return m.returnType;
          }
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
       * 顶层 `return` 常常只是 `return node`（形参，分析到这里时类型未知 ⇒ long long），
       * 真正带类型的是嵌在 `if` 里的 `return { … }`（`_insert` 建节点，scn_interval_tree）。
       * 这里递归找第一个具体结论兜底；**跳过嵌套函数/闭包**，它们的 return 属于别人。
       */
      if (mReturnType === 'long long') {
        const nestedReturnType = (n: any): string => {
          if (!n || typeof n !== 'object') return 'long long';
          if (Array.isArray(n)) {
            for (const e of n) {
              const r = nestedReturnType(e);
              if (r !== 'long long') return r;
            }
            return 'long long';
          }
          const ty = n.type;
          if (ty === 'Function' || ty === 'FunctionExpression' || ty === 'FunctionDecl'
              || ty === 'Closure' || ty === 'Lambda' || ty === 'ClassDef') return 'long long';
          if ((ty === 'Return' || ty === 'ReturnStatement') && n.value) {
            const rt = methodReturnExprType(n.value);
            if (rt !== 'long long') return rt;
          }
          for (const k of Object.keys(n)) {
            if (k === 'type') continue;
            const r = nestedReturnType((n as any)[k]);
            if (r !== 'long long') return r;
          }
          return 'long long';
        };
        const rt = nestedReturnType(method.body || []);
        if (rt !== 'long long') mReturnType = rt;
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

      /**
       * 静态字段被赋成 `this` ⇒ 该字段降级后的全局变量是**类指针**。
       * `class Singleton { init() { … Singleton.instance = this } }`
       * 生成 `sl_Singleton_instance = self;`，若全局声明成 `long long`
       * 会报 int-conversion（scn_factory_pattern）。
       */
      walkAst(method.body || [], (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const t = n.target || n.left;
        const v = n.value || n.right;
        if (t?.type !== 'Member' || t.computed || t.object?.type !== 'Identifier' || t.object.name !== name) return;
        const pn = typeof t.property === 'string' ? t.property : (t.property?.name || '');
        if (!pn) return;
        if (v?.type === 'ThisExpr' || (v?.type === 'Identifier' && v.name === 'this')) {
          staticFieldTypes.set(`${name}_${pn}`, `${clsCName(name)}*`);
        }
      });
      /**
       * `init(y) { super(y) }` —— 子类形参经 super() 流进父类字段。
       * 只按 `this.<字段> = y` 建映射时会漏掉这条路：构造点 `B("s")` 拿不到
       * 字段证据，父类 init 形参却被改成 `char*`，生成
       * `sl_A_new(1)` / `sl_A_new_into(..., sl_y)` 两边类型不一致。
       * 这里按 super 实参序号补一条「子类形参 → 父类字段」的映射。
       */
      if ((method.name === 'init' || method.name === '__init__' || method.name === 'constructor')
          && superClassName && classDefs.has(superClassName)) {
        const parentInit = classDefs.get(superClassName)!.methods.get('init');
        const parentMap = (parentInit as any)?.fieldForParam as Map<string, string> | undefined;
        if (parentInit && parentMap) {
          walkAst(method.body || [], (n: any) => {
            if (!n || n.type !== 'SuperCallExpression' || n.method !== 'init') return;
            const sargs = n.args || [];
            for (let j = 0; j < sargs.length && j < parentInit.params.length; j++) {
              const sa = sargs[j];
              if (!sa || sa.type !== 'Identifier') continue;
              const parentField = parentMap.get(parentInit.params[j]);
              if (parentField && !fieldForParam.has(sa.name)) fieldForParam.set(sa.name, parentField);
            }
          });
        }
      }
      methods.set(method.name, { params: mParams, returnType: mReturnType, fieldForParam, isStatic: !!method.isStatic });
    }

    /**
     * **字段类型已具体 ⇒ 写进它的形参跟着走**（在所有方法分析完之后）。
     *
     * 只在字段已经有具体结论时生效（`SlArray*` / `SlMap*` / 类指针 / `char*`）：
     *   class Tuple { init(elements) { this.elements = elements }
     *                 size() { return len(this.elements) } }
     * `size` 的用法把 `elements` 字段升级成 `SlArray*`，但 `init` 的形参仍停在
     * `long long`，生成 `self->elements = sl_elements;` 编译失败（scn_tuple_set）。
     * 顺序上 `init` 先于 `size` 分析，单方法内看不到结论，所以放到类末尾统一回填。
     * 与旧规则（已移除的"字段存字符串 ⇒ 形参 char*"）不同：这里字段**已经是具体类型**，
     * 不会出现形参与字段各执一词。
     */
    for (const method of (classDef.methods || [])) {
      const mfParams = (method.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
      const mfName2 = `${name}_${method.name}`;
      const pt2 = funcParamTypes.get(mfName2);
      if (!pt2) continue;
      walkAst(method.body, (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const t = n.target || n.left;
        const v = n.value || n.right;
        if (t?.type !== 'Member' || t.computed || t.object?.type !== 'Identifier' || t.object.name !== 'this') return;
        if (v?.type !== 'Identifier') return;
        const ptName = typeof t.property === 'string' ? t.property : (t.property?.name || '');
        const idx = mfParams.indexOf(v.name);
        if (!ptName) return;
        const fT = props.get(ptName);
        if (!fT || fT === 'long long') return;
        /**
         * 同名**方法局部**也跟着字段走：`dispatch(event) { nextState = … this.state = nextState }`
         * 里 `state` 字段是 `char*`（构造调用点给出），`nextState` 却停在 `long long`，
         * 生成 `{ char* _old = self->state; self->state = sl_nextState; … }`
         * （实测 scn_fsm_advanced）。
         */
        const mfLocals = funcLocalVarTypes.get(mfName2);
        if (mfLocals && mfLocals.get(v.name) === 'long long') mfLocals.set(v.name, fT);
        if (idx < 0) return;
        if (pt2[idx] === 'long long') pt2[idx] = fT;
      });
    }

    /**
     * **`this.<f> = this.<m>(…)` ⇒ 字段类型取方法返回类型**（第七十九轮）。
     *
     * `insert(start end) { this.root = this._insert(this.root start end) }`
     * 里 `_insert` 定义在后面，分析 `insert` 时还查不到它的返回类型，
     * `root` 停在 `long long`，生成 `self->root = SlMap*`（scn_interval_tree）。
     */
    for (const method of (classDef.methods || [])) {
      walkAst(method.body, (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const t = n.target || n.left;
        const v = n.value || n.right;
        const isThisNode = (x: any) => x?.type === 'Identifier' && x.name === 'this'
          || x?.type === 'ThisExpr' || x?.type === 'This' || x?.type === 'ThisExpression';
        if (t?.type !== 'Member' || t.computed || !isThisNode(t.object)) return;
        if (v?.type !== 'Call' && v?.type !== 'FunctionCall') return;
        const callee = v.callee;
        if (callee?.type !== 'Member' || !isThisNode(callee.object)) return;
        const prop = typeof t.property === 'string' ? t.property : (t.property?.name || '');
        const mProp = typeof callee.property === 'string' ? callee.property : (callee.property?.name || '');
        const mi = mProp ? methods.get(mProp) : undefined;
        if (!prop || !mi) return;
        const rt = mi.returnType;
        if (rt && rt !== 'long long' && (!props.has(prop) || props.get(prop) === 'long long')) {
          props.set(prop, rt);
        }
      });
    }

    /**
     * **映射字段写点登记值类型**（第七十九轮，见 `mapFieldValueTypes`）。
     *
     * `node.left = this._insert(...)` / `node.right = …`：对象不是 `this`，
     * 但值是确定返回容器的方法调用，字段名级的结论对读点（`node.left.max`、
     * `_overlaps(node.left …)`）同样成立。
     */
    for (const method of (classDef.methods || [])) {
      const isThisNode = (x: any) => x?.type === 'Identifier' && x.name === 'this'
        || x?.type === 'ThisExpr' || x?.type === 'This' || x?.type === 'ThisExpression';
      /** 结构化的值类型：不依赖 currentFuncName（类分析期它为 null），见下方注释。 */
      const localTypes = new Map<string, string>();
      const resolveValT = (v: any): string => {
        if (!v) return '';
        if (v.type === 'ObjectLiteral' || v.type === 'Object') return 'SlMap*';
        if (v.type === 'ArrayLiteral') return 'SlArray*';
        if (v.type === 'Identifier') return localTypes.get(v.name) || '';
        if (v.type === 'Member') {
          const pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
          if (!pn) return '';
          if (isThisNode(v.object)) return props.get(pn) || '';
          if (mapFieldValueTypes.has(pn)) return mapFieldValueTypes.get(pn)!;
          if (v.object?.type === 'Identifier' && localTypes.get(v.object.name) === 'SlMap*') return 'SlMap*';
          return '';
        }
        if (v.type === 'Call' || v.type === 'FunctionCall') {
          const callee = v.callee;
          if (callee?.type === 'Member' && isThisNode(callee.object)) {
            const mProp = typeof callee.property === 'string' ? callee.property : (callee.property?.name || '');
            const mi = mProp ? methods.get(mProp) : undefined;
            if (mi?.returnType) return mi.returnType;
          }
          if (callee?.type === 'Identifier' && classDefs.has(callee.name)) {
            return `${clsCName(callee.name)}*`;
          }
        }
        return '';
      };
      // 两遍固定点：先登记局部变量（`node = { … }` / `current = this.head`），再登记字段。
      for (let pass2 = 0; pass2 < 2; pass2++) {
        walkAst(method.body, (n: any) => {
          if (n.type !== 'Assignment' && n.type !== 'Assign') return;
          const t = n.target || n.left;
          const v = n.value || n.right;
          if (t?.type !== 'Identifier' || !t.name || !v) return;
          const vt0 = resolveValT(v);
          if (vt0 && vt0 !== 'long long') localTypes.set(t.name, vt0);
        });
      }
      walkAst(method.body, (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const t = n.target || n.left;
        const v = n.value || n.right;
        if (t?.type !== 'Member' || t.computed || isThisNode(t.object)) return;
        const prop = typeof t.property === 'string' ? t.property : (t.property?.name || '');
        if (!prop || !v) return;
        let vt = resolveValT(v);
        if (!vt) vt = exprType(v);
        if (vt && vt !== 'long long' && vt !== 'char*' && vt !== 'double'
            && (vt === 'SlMap*' || vt === 'SlArray*' || (vt.startsWith('Sl') && vt.endsWith('*')))) {
          mapFieldValueTypes.set(prop, vt);
        }
      });
      /**
       * **构造字面量里的数值证据**（见 `mapFieldNumericHints`）：
       * `{ value: value }` 的 `value` 是已定为 `long long` 的形参 ⇒ 字段名是数值。
       */
      const numericNames = new Set<string>();
      /**
       * **只有"真的参与数值运算"的形参才算数值证据**：形参默认类型是
       * `long long`，直接拿默认值当证据会把字符串形参也算进去
       * （`enqueue(item priority)` 里 `item` 被当成数值 ⇒ 对象字段 `item`
       * 进入 `mapFieldNumericHints`，`entry.item` 被按整数读）。
       */
      const numericUse = new Set<string>();
      walkAst(method.body, (n: any) => {
        if (n.type !== 'BinaryOp' && n.type !== 'Binary' && n.type !== 'BinaryExpr') return;
        const op = String(n.operator ?? '');
        if (!['-', '*', '/', '%', '<', '>', '<=', '>=', '&', '|', '^', '<<', '>>', '+=' , '-='].includes(op)) return;
        for (const side of [n.left, n.right]) {
          if (side?.type === 'Identifier' && side.name) numericUse.add(side.name);
        }
      });
      const mParamTypes0 = funcParamTypes.get(`${name}_${method.name}`) || [];
      (method.params || []).forEach((p: any, i: number) => {
        const pn = typeof p === 'string' ? p : p?.name;
        if (pn && mParamTypes0[i] === 'long long' && numericUse.has(pn)) numericNames.add(pn);
      });
      for (let pass3 = 0; pass3 < 2; pass3++) {
        walkAst(method.body, (n: any) => {
          if (n.type !== 'Assignment' && n.type !== 'Assign') return;
          const t = n.target || n.left;
          const v = n.value || n.right;
          if (t?.type !== 'Identifier' || !t.name || !v) return;
          if (v.type === 'NumberLiteral' || v.type === 'Number'
              || v.type === 'BooleanLiteral' || v.type === 'Boolean') numericNames.add(t.name);
          else if (v.type === 'Identifier' && numericNames.has(v.name)) numericNames.add(t.name);
        });
      }
      walkAst(method.body, (n: any) => {
        if (n.type !== 'ObjectLiteral' && n.type !== 'Object') return;
        const entries: any[] = n.entries || n.properties || [];
        for (const e of entries) {
          if (!e || e.kind === 'spread') continue;
          const key = typeof e.key === 'string' ? e.key : (e.key?.name || '');
          const v = e.value;
          if (!key || !v) continue;
          if (fieldNameHints.has(key) || fieldDoubleAnywhere.has(key) || fieldNumericAnywhere.has(key)) continue;
          if (v.type === 'NumberLiteral' || v.type === 'Number'
              || v.type === 'BooleanLiteral' || v.type === 'Boolean'
              || (v.type === 'Identifier' && numericNames.has(v.name))) {
            mapFieldNumericHints.add(key);
          }
        }
      });
      /**
       * **方法内映射的值类型**（第七十九轮，与函数级的 `funcMapValueTypes` 对称）。
       *
       * `node[char] = {}` 之后 `node = node[char]`：读点此前没有任何值类型证据，
       * 生成 `sl_to_int(sl_map_get(…))`（映射被当整数 ⇒ 得到 0），
       * 再赋给 `SlMap*` 局部就是 int→pointer。登记后读点生成 `.mval` 并 retain。
       */
      {
        const methodFnName = `${name}_${method.name}`;
        let mvtMap = funcLocalMapValueTypes.get(methodFnName);
        if (!mvtMap) { mvtMap = new Map<string, string>(); funcLocalMapValueTypes.set(methodFnName, mvtMap); }
        walkAst(method.body, (n: any) => {
          if (n.type !== 'Assignment' && n.type !== 'Assign') return;
          const t = n.target || n.left;
          const v = n.value || n.right;
          if (t?.type !== 'Member' || !t.computed || !v) return;
          let vt = resolveValT(v);
          if (!vt) vt = exprType(v);
          if (!vt || vt === 'long long' || vt === 'char*' || vt === 'double') return;
          if (!(vt === 'SlMap*' || vt === 'SlArray*' || vt === 'SlSet*' || (vt.startsWith('Sl') && vt.endsWith('*')))) return;
          if (t.object?.type === 'Identifier') {
            const cur = mvtMap.get(t.object.name);
            if (!cur || cur === 'long long') mvtMap.set(t.object.name, vt);
          } else if (t.object?.type === 'Member' && !t.object.computed) {
            /* `this.<f>[k] = <容器>`：映射字段的值类型（`this.requests[key] = []`）。 */
            const f = thisFieldNameOf(t.object);
            if (f) {
              const cur = classFieldMapValueTypes.get(f);
              if (!cur || cur === 'long long') classFieldMapValueTypes.set(f, vt);
            }
          }
        });
      }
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
      /**
       * 顶层语句常常直接是 `Call`（`m.add(Entity("A"))`）：此前只处理
       * `ExprStatement`，构造函数调用点（以及其中嵌套的实参）全部漏掉，
       * `Entity_init` 形参停在 long long（实测 scn_multi_class_collab）。
       */
      if (unwrapped.type === 'Call' || unwrapped.type === 'FunctionCall') {
        inferClassParamTypesFromExpr(unwrapped);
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
    if (!expr || typeof expr !== 'object') return;
    if (Array.isArray(expr)) {
      for (const e of expr) inferClassParamTypesFromExpr(e);
      return;
    }
    if ((expr.type === 'Call' || expr.type === 'FunctionCall') && expr.callee) {
      const calleeName = expr.callee?.name || (typeof expr.callee === 'string' ? expr.callee : '');
      if (classDefs.has(calleeName)) {
        const cls = classDefs.get(calleeName)!;
        const initInfo = cls.methods.get('init');
        if (initInfo) {
          const args = expr.arguments || expr.args || [];
          for (let i = 0; i < args.length && i < initInfo.params.length; i++) {
            const a = args[i];
            /**
             * 函数字面量按**自己的形参个数**选 ABI（同 `inferMethodParamTypesFromCalls`）：
             * `exprType` 对闭包一律返回 `SlClosure`，会把分析期从
             * `executor((v) => … (e) => …)` 得到的 `SlClosure2` 覆盖回去，
             * 造成 `sl_Promise_new(SlClosure2)` 对 `SlClosure` 形参（scn_promise_like）。
             */
            let argType = exprType(a);
            if (a && (a.type === 'Function' || a.type === 'ArrowFunction'
                || a.type === 'Arrow' || a.type === 'FunctionDef')) {
              argType = closureTypeForParams((a.params || []).length);
            }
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
            /* `null` 的静态类型是 `long long`，但它能赋给任何字段，不算证据。 */
            if (propName && !isNullLiteralExpr(a)) {
              const addEvidence = (k: string): void => {
                let evSet = classFieldTypeEvidence.get(k);
                if (!evSet) { evSet = new Set<string>(); classFieldTypeEvidence.set(k, evSet); }
                evSet.add(effType);
              };
              addEvidence(`${calleeName}.${propName}`);
              /**
               * `B("s")` 的实参经 `super(y)` 落进父类字段 `A.x`：证据同时记到
               * 真正持有字段的祖先上，否则 `A.x` 只有数字证据、`B.x` 只有
               * 字符串证据，两边各自自洽，冲突检测不到。
               */
              let ownerName = cls.superClass;
              while (ownerName) {
                const ancestor = classDefs.get(ownerName);
                if (!ancestor) break;
                if (ancestor.properties.has(propName)) addEvidence(`${ownerName}.${propName}`);
                ownerName = ancestor.superClass;
              }
            }
            if (propName && propType === 'long long') {
              cls.properties.set(propName, effType);
            }
            const pts = funcParamTypes.get(`${calleeName}_init`);
            /**
             * 闭包类型不要用较粗的结论覆盖较细的：`SlClosure2` 不能被 `SlClosure` 抹平。
             */
            if (pts && i < pts.length && pts[i] !== effType) {
              if (isClosureType(pts[i]) && isClosureType(effType)
                  && closureArityOfType(pts[i]) >= closureArityOfType(effType)) {
                /* 保留更精确的 arity */
              } else {
                pts[i] = effType;
              }
            }
            if (cls.superClass) {
              let ancestorName: string | undefined = cls.superClass;
              while (ancestorName) {
                const ancestorCls = classDefs.get(ancestorName);
                /**
                 * 用**字段名**而不是形参名回填祖先：`B("s")` → `init(y) { super(y) }`
                 * → 父类字段是 `x`，形参叫 `y`，按名字查会落空，只改了父类形参，
                 * 父类字段仍停在旧类型 → 生成 `sl_A_new` 编不过。
                 */
                if (ancestorCls && propName && ancestorCls.properties.get(propName) === 'long long') {
                  ancestorCls.properties.set(propName, effType);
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
      /**
       * **链式调用里的构造调用**（2026-11-24）：`P(1, "x").dump()` 的外层 Call
       * callee 是 `Member(.dump)`，calleeName 为空 —— 内层 `P(1, "x")` 此前
       * 完全没被扫到，`P_init` 形参停在 `long long`，生成的
       * `sl_P_new(1, "x")` 报 `makes integer from pointer without a cast`。
       * 递归 callee 即可（Member 分支会继续递归它的 object）。
       */
      if (expr.callee) inferClassParamTypesFromExpr(expr.callee);
    }
    if (expr.type === 'BinaryExpr' || expr.type === 'Binary' || expr.type === 'BinaryOp') {
      inferClassParamTypesFromExpr(expr.left);
      inferClassParamTypesFromExpr(expr.right);
    }
    if (expr.type === 'Member') {
      inferClassParamTypesFromExpr(expr.object);
    }
  }

  /**
   * **类方法形参类型从调用点推断**（第六十三轮）。
   *
   * 方法形参此前只按方法体内部用法推断；`class Graph { addEdge(v1 v2) { … } }`
   * 里 `v1`/`v2` 只被转发给 `this.addVertex`、当映射键用，于是停在默认
   * `long long`，而调用点 `g.addEdge("A" "B")` 传的是 `char*` ——
   * 全语料最大错误族 `passing argument N … makes integer/pointer without a cast`。
   *
   * 判据与 `inferFunctionParamTypesFromCalls` 一致：只接受**强证据**
   * （字符串/数组/对象字面量、已知局部量、顶层字面量、`exprType` 的具体结论），
   * 调用点互相矛盾时放弃（保持 `long long`），不猜。
   * `this.method(...)` 的实参若是当前方法的形参，则用当前方法已推出的类型，
   * 多轮定点以便沿转发链传播（addEdge → addVertex）。
   */
  function inferMethodParamTypesFromCalls(stmts: any[]) {
    ensureTopLevelLiteralTypesScanned();
    const methodParams = new Map<string, string[]>();
    const methodMeta = new Map<string, { cls: string; method: any }>();
    for (const st of stmts as any[]) {
      if (st.type !== 'ClassDef' || !st.name) continue;
      for (const m of (st.methods || [])) {
        if (!m?.name) continue;
        const key = `${st.name}_${m.name}`;
        methodParams.set(key,
          (m.params || []).map((p: any) => (typeof p === 'string' ? p : p.name)));
        methodMeta.set(key, { cls: st.name, method: m });
      }
    }
    if (methodParams.size === 0) return;

    const known = new Map<string, Array<string | null>>();
    const conflicted = new Map<string, Set<number>>();
    /**
     * **动态实参证据**：调用点实参是「闭包调用的返回值」等静态类型为 `SlValue`
     * 的表达式时，记录到这个集合（不参与 `known` 的冲突判定）。
     *
     * 典型形态（scn_option_monad / scn_result_type）：
     *   class Option { static Some(value) { return { hasValue: true value: value } }
     *                  static map(opt mapper) { return Option.Some(mapper(opt.value)) } }
     *   Option.Some({ name: "Alice" })      // 调用点 A：SlMap*
     *   Option.Some(mapper(opt.value))      // 调用点 B：SlValue（闭包返回值）
     * 只按 A 把形参定成 `SlMap*`，B 的实参会在调用点被 `.mval` 解箱成 NULL，
     * 于是对象里存进空映射、运行期 0xC0000005。
     *
     * 同一个形参同时有静态证据与动态证据时，必须按 `SlValue` 落地（方法形参
     * 支持 `SlValue`，调用点已有 `boxToSlValue` / 动态读路径）。
     */
    const dynamicSites = new Map<string, Set<number>>();
    /**
     * **每个形参观察到的静态类型集合**（含冲突后继续收集）。
     * 冲突（`char*` vs `long long` 等）目前只是让 `known` 作废、形参停在默认值，
     * 于是 `HashMap.set(key value)` 的 `value` 被定成 `char*`，调用点
     * `set("age" 30)` 生成 `(char*)(30)`，函数体 `SL_BOX_STR(sl_value)` 对
     * 地址 0x1E 做 strdup → 0xC0000005（scn_hash_map）。
     * 真正"同一形参接收异构类型"的场景必须按动态值 `SlValue` 落地。
     */
    const observed = new Map<string, Array<Set<string>>>();
    for (const [k, ps] of methodParams) {
      known.set(k, new Array(ps.length).fill(null));
      conflicted.set(k, new Set());
      dynamicSites.set(k, new Set());
      observed.set(k, ps.map(() => new Set<string>()));
    }

    const argType = (e: any, callerKey: string, callerParams: string[]): string | null => {
      if (!e) return null;
      if (e.type === 'StringLiteral' || e.type === 'TextLiteral') return 'char*';
      if (e.type === 'ArrayLiteral') return 'SlArray*';
      if (e.type === 'ObjectLiteral' || e.type === 'Object') return 'SlMap*';
      /**
       * 函数字面量实参按**自己的形参个数**选 ABI（第六十五轮）：
       * `subscribe((a b) => …)` 是 `SlClosure2`，不能一律 `SlClosure`。
       */
      if (e.type === 'Function' || e.type === 'ArrowFunction' || e.type === 'Arrow' || e.type === 'FunctionDef') {
        return closureTypeForParams((e.params || []).length);
      }
      if (e.type === 'Identifier') {
        const pi = callerParams.indexOf(e.name);
        if (pi >= 0) {
          const kk = known.get(callerKey)?.[pi];
          if (kk) return kk;
          /**
           * 调用者自己的形参类型（构造函数调用点推出来的，见
           * `inferClassParamTypesFromCalls`）：`init(arr) { this.build(arr …) }`
           * 里 `init` 的 `arr` 已是 `SlArray*`，但本函数的定点表 `known` 没有
           * 构造调用点这个来源，`build` 的形参就停在 long long
           * （实测 scn_segment_tree）。
           */
          const cts = callerKey ? funcParamTypes.get(callerKey) : undefined;
          const ct = cts ? cts[pi] : undefined;
          return ct && ct !== 'long long' ? ct : null;
        }
        /**
         * **类实例实参**：`child1.addChild(grandchild1)` 里 `grandchild1`
         * 由 `grandchild1 = TreeNode(...)` 构造，`exprType` 此刻还看不到
         * （instanceVars 更晚才填）。用本函数自己扫出来的 `varClass`。
         */
        if (varClass.has(e.name)) return `${clsCName(varClass.get(e.name)!)}*`;
        const lvt = callerKey ? funcLocalVarTypes.get(callerKey) : undefined;
        if (lvt && lvt.has(e.name)) {
          const t = lvt.get(e.name)!;
          return t !== 'long long' ? t : null;
        }
        const topLit = topLevelLiteralTypes.get(e.name);
        if (topLit) return topLit;
        const t = exprType(e);
        return t && t !== 'long long' ? t : null;
      }
      /**
       * **调用「调用者自己的形参」的结果**：形参可能是闭包（`map(opt mapper)` 的
       * `mapper(opt.value)`），返回类型此刻未知 → 按动态值 `SlValue` 论。
       * 这是上面那段注释里「调用点 B」的唯一可靠来源（`exprType` 在
       * `currentFuncName` 为 null 的分析期拿不到闭包返回类型）。
       */
      if ((e.type === 'Call' || e.type === 'FunctionCall')
          && e.callee?.type === 'Identifier' && callerParams.includes(e.callee.name)) {
        return 'SlValue';
      }
      const t = exprType(e);
      return t && t !== 'long long' ? t : null;
    };

    type Site = { key: string; args: any[]; callerKey: string; callerParams: string[] };
    const sites: Site[] = [];

    /**
     * 实例变量 → 类名（`g = Graph()` / 方法内 `obs = Observable()`）。
     * 不能只靠 `instanceVars`：它要到更晚的阶段才被填好，而这里必须马上拿到。
     */
    const varClass = new Map<string, string>();
    const scanVarClass = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(scanVarClass); return; }
      if (n.type === 'Assignment' || n.type === 'Assign' || n.type === 'VarDecl' || n.type === 'LetDecl') {
        const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
        const v = n.value || n.right || n.init;
        const cn = v && (v.type === 'Call' || v.type === 'FunctionCall')
          && v.callee?.type === 'Identifier' ? v.callee.name : '';
        if (t?.type === 'Identifier' && t.name && cn && classDefs.has(cn)) varClass.set(t.name, cn);
      }
      for (const k of Object.keys(n)) {
        if (k === 'type') continue;
        const v = (n as any)[k];
        if (Array.isArray(v)) v.forEach(scanVarClass);
        else if (v && typeof v === 'object') scanVarClass(v);
      }
    };
    scanVarClass(stmts);

    /**
     * `push(this.<f> <形参>)` 的登记点（第六十六轮）：方法形参类型在本函数里才落定，
     * 而 `analyzeMethodNode` 早已跑完（那时形参还是 default long long），
     * 所以类字段的闭包数组元素类型只能在这里补登记。
     */
    const fieldPushSites: Array<{ field: string; callerKey: string; argIndex: number }> = [];

    const scanNode = (node: any, callerKey: string, callerCls: string | null): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((n: any) => scanNode(n, callerKey, callerCls)); return; }
      if (node.type === 'ClassDef') {
        for (const m of (node.methods || [])) {
          scanNode(m.body, `${node.name}_${m.name}`, node.name);
        }
        return;
      }
      if ((node.type === 'Call' || node.type === 'FunctionCall') && node.callee?.type === 'Identifier'
          && node.callee.name === 'push' && callerKey) {
        const args = node.arguments || node.args || [];
        const fld = thisFieldNameOf(args[0]);
        if (fld && args[1]?.type === 'Identifier') {
          const pi = (methodParams.get(callerKey) || []).indexOf(args[1].name);
          if (pi >= 0) fieldPushSites.push({ field: fld, callerKey, argIndex: pi });
        }
      }
      if ((node.type === 'Call' || node.type === 'FunctionCall') && node.callee?.type === 'Member') {
        const prop = typeof node.callee.property === 'string'
          ? node.callee.property : (node.callee.property?.name || '');
        const obj = node.callee.object;
        let clsName: string | null = null;
        if (obj?.type === 'Identifier' && obj.name === 'this') clsName = callerCls;
        else if (obj?.type === 'Identifier' && classDefs.has(obj.name)) clsName = obj.name;
        else if (obj?.type === 'Identifier' && varClass.has(obj.name)) clsName = varClass.get(obj.name)!;
        else {
          const ot = exprType(obj);
          if (ot && ot.startsWith('Sl') && ot.endsWith('*')
              && ot !== 'SlArray*' && ot !== 'SlMap*' && ot !== 'SlSet*') {
            clsName = clsFromCName(ot) || null;
          }
        }
        if (clsName && prop) {
          const key = `${clsName}_${prop}`;
          if (methodParams.has(key)) {
            sites.push({ key, args: node.arguments || node.args || [], callerKey, callerParams: methodParams.get(callerKey) || [] });
          }
        }
      }
      for (const k of Object.keys(node)) {
        if (k === 'type') continue;
        const v = (node as any)[k];
        if (Array.isArray(v)) v.forEach((c: any) => scanNode(c, callerKey, callerCls));
        else if (v && typeof v === 'object') scanNode(v, callerKey, callerCls);
      }
    };
    scanNode(stmts, '', null);

    for (let round = 0; round < 8; round++) {
      let changed = false;
      for (const s of sites) {
        const ps = methodParams.get(s.key)!;
        for (let i = 0; i < s.args.length && i < ps.length; i++) {
          if (conflicted.get(s.key)!.has(i)) continue;
          /**
           * **裸用户函数名作为实参**（第六十九轮）：`addRule(isString)` 传的是
           * 函数符号，C 侧需要闭包包装器，当前还不支持；此时不要把这个形参推成
           * 闭包（否则 `passing argument 2 … makes integer from pointer`，
           * scn_validator_pattern 8 → 9）。保持旧行为，等函数值包装方案。
           */
          const a0 = s.args[i];
          if (a0?.type === 'Identifier' && userFuncNames.has(a0.name)) {
            const t = closureTypeForParams(userFuncParamCounts.get(a0.name) || 1);
            const cur = known.get(s.key)![i];
            if (cur === null) { known.get(s.key)![i] = t; changed = true; }
            else if (cur !== t) { conflicted.get(s.key)!.add(i); known.get(s.key)![i] = null; changed = true; }
            continue;
          }
          const t = argType(s.args[i], s.callerKey, s.callerParams);
          if (t === 'SlValue') {
            dynamicSites.get(s.key)!.add(i);
            continue;
          }
          /**
           * `argType` 刻意把数字/布尔当作"默认值"返回 null（历史口径：不当证据去
           * 升级形参）。但**冲突检测**需要它们：`set("age" 30)` 与
           * `set("name" "Alice")` 才构成"数值 vs 指针"的异构证据。
           */
          const aNode = s.args[i];
          const obsT = t || ((aNode?.type === 'NumberLiteral' || aNode?.type === 'Number')
            ? (String(aNode.value ?? '').includes('.') ? 'double' : 'long long')
            : (aNode?.type === 'BooleanLiteral' || aNode?.type === 'Boolean') ? 'bool' : null);
          if (obsT) observed.get(s.key)![i].add(obsT);
          if (!t || t === 'long long') continue;
          const cur = known.get(s.key)![i];
          if (cur === null) { known.get(s.key)![i] = t; changed = true; }
          else if (cur !== t) { conflicted.get(s.key)!.add(i); known.get(s.key)![i] = null; changed = true; }
        }
      }
      if (!changed) break;
    }

    /**
     * **直接 `return <形参>` 的形参不推断**（第六十三轮）。
     *
     * `Interpreter.eval(expr)` 里 `expr` 既可能是数字/字符串，也可能是映射；
     * 调用点只给了映射证据，一推断成 `SlMap*` 就与 `return expr`（返回类型
     * `long long`）和 `this.env[expr]`（映射键）全线冲突（8 条）。
     * 这类"值在函数内是多态"的形参保持默认，交给后续动态装箱方案。
     *
     * **例外**（第六十八轮）：若方法的所有 return 都是**同一个形参**
     * （`execute(context) { … return context }`），可以安全地把形参与返回类型
     * 一起升级 —— 否则调用点传对象字面量仍按整数传。
     */
    const returnsParam = new Map<string, Set<number>>();
    const soleReturnParam = new Map<string, number>();
    const collectReturns = (n: any, out: any[]): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach((c: any) => collectReturns(c, out)); return; }
      if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow') return;
      if (n.type === 'Return' || n.type === 'ReturnStatement') {
        if (n.value) out.push(n.value);
        return;
      }
      for (const k of Object.keys(n)) {
        if (k === 'type') continue;
        const v = (n as any)[k];
        if (Array.isArray(v)) v.forEach((c: any) => collectReturns(c, out));
        else if (v && typeof v === 'object') collectReturns(v, out);
      }
    };
    for (const [key, ps] of methodParams) {
      const out = new Set<number>();
      const rets: any[] = [];
      collectReturns(methodMeta.get(key)!.method.body, rets);
      for (const r of rets) {
        if (r?.type === 'Identifier') {
          const i = ps.indexOf(r.name);
          if (i >= 0) out.add(i);
        }
      }
      returnsParam.set(key, out);
      const allSameParam = rets.length > 0 && rets.every((r) =>
        r?.type === 'Identifier' && ps.indexOf(r.name) >= 0
        && r.name === rets[0].name);
      if (allSameParam) soleReturnParam.set(key, ps.indexOf(rets[0].name));
    }

    const upgradeReturn = new Map<string, string>();
    /**
     * **所有 return 都是 `this` ⇒ 返回类型是类指针**（第六十九轮）。
     *
     * Builder 的 `withA(v) { … return this }` 方法此前签名是 `long long`，
     * 生成 `returning 'SlBuilder *' from a function with return type 'long long'`
     * （scn_builder_pattern 14 条）。
     * 只认**纯 `return this`**，不碰 `return <局部/形参>` —— 后者在第六十三轮
     * 实测会改写真条链式推断。
     */
    for (const [key] of methodParams) {
      const meta = methodMeta.get(key)!;
      const info = classDefs.get(meta.cls)?.methods.get(meta.method.name);
      if (!info || (info.returnType || 'long long') !== 'long long') continue;
      const rets: any[] = [];
      collectReturns(meta.method.body, rets);
      if (rets.length === 0) continue;
      const allThis = rets.every((r) => r?.type === 'ThisExpr'
        || (r?.type === 'Identifier' && r.name === 'this'));
      if (!allThis) continue;
      const t = `${clsCName(meta.cls)}*`;
      info.returnType = t;
      funcReturnTypes.set(key, t);
    }
    for (const [key, ps] of methodParams) {
      const ts = funcParamTypes.get(key);
      if (!ts) continue;
      const k = known.get(key)!;
      const retSet = returnsParam.get(key)!;
      const sole = soleReturnParam.get(key);
      const dyn = dynamicSites.get(key)!;
      for (let i = 0; i < ps.length && i < ts.length; i++) {
        const t = k[i];
        if (!t || conflicted.get(key)!.has(i)) continue;
        if (retSet.has(i) && sole !== i) continue;
        if (ts[i] === 'long long') {
          ts[i] = t;
          if (sole === i) upgradeReturn.set(key, t);
        }
      }
      /**
       * 动态证据覆盖静态结论：同一个形参既有 `SlMap*`（对象字面量调用点）
       * 又有 `SlValue`（闭包返回值调用点）时，只能按动态值落地 —— 否则
       * 调用点解箱出 NULL（见 `dynamicSites` 的注释）。
       */
      for (let i = 0; i < ps.length && i < ts.length; i++) {
        if (!dyn.has(i)) continue;
        if (ts[i] !== 'SlValue') ts[i] = 'SlValue';
      }
      /**
       * **异构静态证据 ⇒ 动态形参**（`observed` 的注释）：
       * 同一形参在不同调用点拿到"数值 vs 指针"或"两种不同容器"的证据时，
       * 静态类型无论选谁都会在另一半调用点错读（`(char*)(30)` / `.mval` 取空）。
       * 只有 `SlValue` 能同时承载。`long long` 与 `double` 同属数值，不算异构。
       */
      const obsKey = observed.get(key)!;
      const numeric = (t: string) => t === 'long long' || t === 'double' || t === 'bool';
      for (let i = 0; i < ps.length && i < ts.length; i++) {
        const set = obsKey[i];
        if (!set || set.size < 2) continue;
        const hasNum = [...set].some(numeric);
        const hasNonNum = [...set].some((x) => !numeric(x));
        const distinctNonNum = new Set([...set].filter((x) => !numeric(x))).size;
        if ((hasNum && hasNonNum) || distinctNonNum >= 2) {
          if (ts[i] !== 'SlValue') ts[i] = 'SlValue';
        }
      }
    }
    for (const [key, t] of upgradeReturn) {
      const meta = methodMeta.get(key)!;
      const info = classDefs.get(meta.cls)?.methods.get(meta.method.name);
      if (info && (info.returnType || 'long long') === 'long long') info.returnType = t;
      funcReturnTypes.set(key, t);
    }

    /**
     * `push(this.<f> <形参>)` ⇒ 字段元素类型 = 该形参的最终类型（只登记具体结论）。
     * 闭包数组（middleware/pipeline/observable）依赖这条：读取 `this.<f>[i]`
     * 与 for-in 迭代都要知道元素是 `SlClosureN`。
     */
    for (const s of fieldPushSites) {
      const t = funcParamTypes.get(s.callerKey)?.[s.argIndex];
      /**
       * **只补登记闭包**：这是第六十六轮的目标缺口（middleware/pipeline 的回调数组）。
       * 其他类型（如 `this.order` 存字符串）由 `analyzeMethodNode` 在**源码顺序**里
       * 登记；在这里补登记会"倒灌"到同一方法更早的读取点，使局部声明类型与读取
       * 方式错配（实测 scn_lru_cache `oldest = this.order[0]`）。 
       */
      if (t && (isClosureType(t) || (t.startsWith('Sl') && t.endsWith('*')
          && t !== 'SlArray*' && t !== 'SlMap*' && t !== 'SlSet*'))) {
        classFieldElemTypes.set(s.field, t);
      }
    }

    /**
     * 方法返回类型**刻意不动**：`pipe(fn) { … return this }` 这类链式 API 一旦把
     * 返回类型从 `long long` 升级成 `SlPipeline*`，调用点链式表达式的既有推断
     * （`result1 = pipeline.pipe(...).pipe(...)`）会整片改写，实测 scn_pipeline_pattern
     * 12 → 19 条。返回类型留给后续"链式调用"专项，这里只做形参。
     */
  }

  inferClassParamTypesFromCalls(program.statements);

  for (const [clsName, cls] of classDefs) {
    const savedClsName: string | null = currentClassName;
    const savedFuncParamsOrig = currentFuncParams;
    currentClassName = clsName;
    for (const [mName, mInfo] of cls.methods) {
      const savedFnName: string | null = currentFuncName;
      currentFuncName = `${clsName}_${mName}`;
      currentFuncParams = mInfo.params;
      const method = (program.statements.find((s: any) => s.type === 'ClassDef' && s.name === clsName) as any)?.methods?.find((m: any) => m.name === mName);
      if (method) {
        /**
         * **方法返回类型要看嵌套 return**：`if opt.hasValue { return opt.value }`
         * 的 return 在 if 里，原先只扫方法体顶层语句 → 永远 long long，
         * 生成 `long long sl_Option_getOrElse(...) { return sl_map_get(...).sval; }`
         * （实测 scn_option_monad）。
         * 跳过嵌套闭包/函数的 return（那是它们自己的）。
         */
        const rets: any[] = [];
        const collectMRet = (n: any): void => {
          if (!n || typeof n !== 'object') return;
          if (Array.isArray(n)) { n.forEach(collectMRet); return; }
          if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction'
              || n.type === 'Arrow' || n.type === 'ClassDef' || n.type === 'Class') return;
          if (n.type === 'Return' || n.type === 'ReturnStatement') {
            if (n.value) rets.push(n.value);
            return;
          }
          for (const k of Object.keys(n)) {
            if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
            const v = (n as any)[k];
            if (v && typeof v === 'object') collectMRet(v);
          }
        };
        collectMRet(method.body);
        for (const rv of rets) {
          const rt = exprType(rv);
          if (rt !== 'long long') { mInfo.returnType = rt; break; }
        }
        /**
         * 形参被**直接 return** 且方法返回类型是具体类型时，形参跟着升级。
         * `getOrElse(opt defaultValue) { … return defaultValue }` 里
         * defaultValue 停在 long long，会在 `return defaultValue;` 处
         * 报 "returning long long from char*"（scn_option_monad）。
         */
        if (mInfo.returnType === 'char*' || (mInfo.returnType.startsWith('Sl') && mInfo.returnType.endsWith('*'))) {
          const pts = funcParamTypes.get(`${clsName}_${mName}`);
          for (const rv of rets) {
            if (rv?.type === 'Identifier') {
              const pi = mInfo.params.indexOf(rv.name);
              if (pi >= 0 && pts && pi < pts.length) pts[pi] = mInfo.returnType;
            }
          }
        }
      }
      currentFuncName = savedFnName;
      currentFuncParams = savedFuncParamsOrig;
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
    toInt: 'long long', toBool: 'long long', parseBase: 'long long',
    toBinary: 'char*', toOctal: 'char*', toHex: 'char*',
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
      if (!arrayElementTypes.has(t.name)) {
        const el00 = els[0];
        arrayElementTypes.set(t.name, (el00?.type === 'Identifier' && userFuncNames.has(el00.name))
          ? 'SlClosure'
          : ((el00?.type === 'Function' || el00?.type === 'ArrowFunction' || el00?.type === 'Arrow' || el00?.type === 'FunctionDef')
              ? closureTypeForParams(Math.max(1, (el00.params || []).length))
              : exprType(el00)));
      }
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
      || init0.type === 'ArrayLiteral' || init0.type === 'ObjectLiteral' || init0.type === 'Object'
      /**
       * **数字字面量也要预登记**：`gA = 0.0` 是顶层 double，函数体内
       * `x = gA` 必须在 `analyzeFunctionTypes` 期间就知道它是 double。
       * 缺这条时 `floatVars` 要到函数分析**之后**才登记 gA，于是
       * `x = gA` 推成 long long（1.5 → 1），跨函数读写全局浮点全被截断。
       */
      || init0.type === 'NumberLiteral' || init0.type === 'Number';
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
  /* 同一时点：实例变量类型（instanceVars）已由 registerArrayLiteralElemTypes 备齐。 */
  inferMethodParamTypesFromCalls(program.statements);

  /**
   * **同一字段在不同构造点拿到不兼容类型 ⇒ 降级为动态值 `SlValue`**（2026-11-24）。
   *
   * `P(1)` 与 `P("x")` 时，字段的 C 类型只有一个，原先先到先得：结构体的 `a`
   * 停在 `long long`，构造函数形参却按第二次调用改成 `char*`，生成
   * `sl_P_new` 里 `makes pointer from integer without a cast`。字段与形参是
   * **一对**，所以这里一起降级：字段变 `SlValue`，写进它的 init 形参也变
   * `SlValue`；构造调用点已有的 `boxToSlValue` / 方法里的装箱路径随即生效。
   *
   * 放在两轮构造点推断之后 —— 证据表到这里才完整。
   *
   * 判据是「出现多种**不兼容**类型」：除了 `long long` / `double` / `int`
   * 之间的隐式互转，以及同为闭包类型（arity 差异已有专门逻辑保留）之外，
   * 都算冲突。尤其是指针之间（`SlArray*` vs `SlMap*`）——此前只认
   * 「数字 vs 指针」，漏掉这一类：字段停在先到的 `SlArray*`、形参却按
   * 后到的 `SlMap*` 落地，gcc 拒绝后回退 tcc 能编出二进制，但打印走
   * `sl_display_arr(SlMap*)` 读错内存，**静默错值比编译失败更危险**。
   */
  /* `upgradedDynamicFields` 在文件前部声明，读路径（exprType）也要查它。 */
  {
    const isNumericT = (t: string) => t === 'long long' || t === 'double' || t === 'int';
    for (const [key, types] of classFieldTypeEvidence) {
      const list = [...types].filter(t => t !== 'SlValue');
      if (list.length < 2) continue;
      /* 数值之间能隐式互转；闭包之间按 arity 已在推断处处理，都不降级。 */
      if (list.every(isNumericT) || list.every(isClosureType)) continue;
      const dot = key.indexOf('.');
      if (dot < 0) continue;
      const clsName = key.slice(0, dot);
      const field = key.slice(dot + 1);
      /* 字段可能定义在父类，顺着继承链找真正持有它的那个类。 */
      let ownerName: string | undefined = clsName;
      while (ownerName) {
        const c = classDefs.get(ownerName);
        if (!c) { ownerName = undefined; break; }
        if (c.properties.has(field)) break;
        ownerName = c.superClass;
      }
      if (!ownerName) continue;
      const owner = classDefs.get(ownerName)!;
      const alreadyDynamic = owner.properties.get(field) === 'SlValue';
      /* 凡是把实参写进这个字段的类（含经 super 转交的子类），init 形参一起降级。 */
      const relatedClasses = new Set<string>([clsName, ownerName]);
      for (const k of classFieldTypeEvidence.keys()) {
        if (k.endsWith(`.${field}`)) relatedClasses.add(k.slice(0, k.length - field.length - 1));
      }
      /**
       * 子类的 `properties` 是父类字段表的**副本**；只改父类那份的话，子类的
       * 字符串字段初值仍会生成 `self->_super.x = strdup("")` → 给 `SlValue`
       * 赋 `char*`。每张表都要同步。
       */
      for (const cn of relatedClasses) {
        const c = classDefs.get(cn);
        if (c?.properties.has(field)) c.properties.set(field, 'SlValue');
      }
      owner.properties.set(field, 'SlValue');
      for (const cn of relatedClasses) {
        const c = classDefs.get(cn);
        const init = c?.methods.get('init');
        const pts = funcParamTypes.get(`${cn}_init`);
        if (!init || !pts) continue;
        for (let i = 0; i < init.params.length; i++) {
          const pn = init.params[i];
          const mapped = (init as any).fieldForParam?.get(pn) || pn;
          if (mapped === field) pts[i] = 'SlValue';
        }
      }
      /* 所有相关类（含经 super 转交的子类）都要登记，读路径按类名查这张表。 */
      for (const cn of relatedClasses) upgradedDynamicFields.add(`${cn}.${field}`);
      upgradedDynamicFields.add(key);
      if (!alreadyDynamic) {
        clcWarnings.push(
          `类 ${clsName} 的字段 ${field} 在不同构造点拿到不同类型（${list.join(' / ')}），`
          + '已降级为动态值（SlValue）；读取与赋值按运行时类型处理。'
        );
      }
    }
  }

  /**
   * **对象字面量字段直接存动态形参 ⇒ 该字段名进入动态证据表**。
   *
   * `static Some(value) { return { hasValue: true value: value } }`：`value`
   * 形参已按 `SlValue` 落地（见 `inferMethodParamTypesFromCalls` 的
   * `dynamicSites`），字段 `value` 从此是"任意值"，读路径必须按 `SlValue`。
   * 这里在所有形参类型定稿之后扫一遍（早于方法体代码生成，供 `exprType` 查询）。
   */
  {
    const markDynFields = (body: any, pnames: string[], pts: string[] | undefined): void => {
      if (!pts || pts.length === 0) return;
      walkAst(body, (n: any) => {
        if (n.type !== 'ObjectLiteral' && n.type !== 'Object') return;
        for (const e of (n.entries || n.properties || [])) {
          if (!e || e.kind === 'spread') continue;
          const key = typeof e.key === 'string' ? e.key : (e.key?.name || '');
          const v = e.value;
          if (!key || !v || v.type !== 'Identifier') continue;
          const pi = pnames.indexOf(v.name);
          if (pi >= 0 && pts[pi] === 'SlValue') fieldDynamicAnywhere.add(key);
        }
      });
    };
    for (const st of (program.statements as any[])) {
      const u = st?.type === 'Action' ? st.target : st;
      if (!u) continue;
      if (u.type === 'ClassDef') {
        for (const m of (u.methods || [])) {
          const pnames = (m.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
          markDynFields(m.body, pnames, funcParamTypes.get(`${u.name}_${m.name}`));
        }
      } else if (u.type === 'FunctionDef') {
        const pnames = (u.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
        markDynFields(u.body, pnames, funcParamTypes.get(u.name));
      }
    }
    /**
     * **方法返回动态字段 ⇒ 返回类型升级为 `SlValue`**。
     *
     * `get(key) { … return entry.value }`：返回类型的推断（上方的类循环）跑在
     * `fieldDynamicAnywhere` 建立**之前**，那时 `value` 还是 `long long`，
     * 签名被钉死成 `long long`，字符串值被 `sl_to_int` 成 0（scn_hash_map
     * 只剩 OK:1）。这里按最终字段证据回填一次。
     */
    const upgradeMethodReturn = (mBody: any, key: string): void => {
      const meta = (() => {
        const i = key.indexOf('_');
        return i > 0 ? { cls: key.slice(0, i), m: key.slice(i + 1) } : null;
      })();
      if (!meta) return;
      const info = classDefs.get(meta.cls)?.methods.get(meta.m);
      if (!info || (info.returnType || 'long long') !== 'long long') return;
      let hit = false;
      const scan = (n: any): void => {
        if (!n || typeof n !== 'object' || hit) return;
        if (Array.isArray(n)) { n.forEach(scan); return; }
        if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction'
            || n.type === 'Arrow' || n.type === 'ClassDef' || n.type === 'Class') return;
        if (n.type === 'Return' || n.type === 'ReturnStatement') {
          const v = n.value;
          if (v?.type === 'Member' && !v.computed) {
            const pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
            if (pn && fieldDynamicAnywhere.has(pn)) hit = true;
          }
          return;
        }
        for (const k of Object.keys(n)) {
          if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
          const v = (n as any)[k];
          if (v && typeof v === 'object') scan(v);
        }
      };
      scan(mBody);
      if (hit) {
        info.returnType = 'SlValue';
        funcReturnTypes.set(key, 'SlValue');
      }
    };
    for (const st of (program.statements as any[])) {
      const u = st?.type === 'Action' ? st.target : st;
      if (u?.type !== 'ClassDef') continue;
      for (const m of (u.methods || [])) upgradeMethodReturn(m.body, `${u.name}_${m.name}`);
    }
  }

  /**
   * **被多次赋值的名字**（2026-11-24）：只在「唯一一次赋值就是 null 初值」
   * 时才把变量登记成 `SlValue`。否则 `lazyValue = null; lazyValue = 42*2`
   * 这类写法会被改成动态槽，随后 `return lazyValue`（函数声明返回 long long）
   * 或 `(SlArray*)sl_candidate2` 就编不过 —— 实测语料里有 4 处这种回归。
   * 判据故意保守：宁可 `print(x)` 仍打 0，也不改已有变量的 C 类型。
   */
  const multiAssignedNames = new Set<string>();
  {
    const counts = new Map<string, number>();
    walkAst(program, (n: any) => {
      if (n.type !== 'Assignment' && n.type !== 'Assign'
          && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
      const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
      if (t?.type !== 'Identifier' || !t.name) return;
      counts.set(t.name, (counts.get(t.name) || 0) + 1);
    });
    for (const [name, n] of counts) if (n > 1) multiAssignedNames.add(name);
  }

  /**
   * **顶层动态变量登记**：所有类/函数返回类型已定稿，再看顶层赋值的右值。
   *
   * `curriedAdd = curry(add3 3)` 这类"顶层闭包变量"要等 `closureTypeVars`
   * 登记完（`inferBranchAssignedLocalTypes` 之后）才能判出调用返回 `SlValue`，
   * 所以本函数在两步之后各调一次（幂等）。
   */
  function registerTopDynamicVars(): void {
  for (const s of (program.statements as any[])) {
    const u = s?.type === 'Action' ? s.target : s;
    if (!u || (u.type !== 'Assignment' && u.type !== 'Assign'
        && u.type !== 'VarDecl' && u.type !== 'LetDecl')) continue;
    const t = u.target || u.left
      || (u.name ? { type: 'Identifier', name: u.name } : null);
    const v = u.value || u.right || u.init;
    if (!t?.type || t.type !== 'Identifier' || !t.name || !v) continue;
    /**
     * `x = null` / `let x = null` 的静态类型是 `long long`（为了参与算术/比较
     * 不必特判），但解释器打的是 `null`。把这种变量登记成动态值，`print(x)`
     * 就会走 `sl_display_str` 按运行时 tag 打 `null`，而不是 `%lld` 的 0。
     * 只认**字面量初值**：`x = f()` 返回 null 的情形由下面的 `SlValue` 分支处理。
     */
    if (isNullLiteralExpr(v) && !multiAssignedNames.has(t.name)) {
      topDynamicVars.add(t.name);
      continue;
    }
    /**
     * 方法调用的接收者此时可能还没进 `instanceVars`，直接按 `exprType(接收者)`
     * 反查类的方法表（`validator.validate(...)` → `SlValidator*`）。
     */
    let dynT = 'long long';
    if ((v.type === 'Call' || v.type === 'FunctionCall') && v.callee?.type === 'Member') {
      const recv = v.callee.object;
      const prop = typeof v.callee.property === 'string' ? v.callee.property : (v.callee.property?.name || '');
      const recvT = recv ? exprType(recv) : '';
      let clsName = (recv?.type === 'Identifier' && classDefs.has(recv.name)) ? recv.name : '';
      if (!clsName && recv?.type === 'Identifier') {
        /* 顶层 `v = Cls()`：此时 `instanceVars` 还没填，回查初始化表达式。 */
        const init = topInitExprs.get(recv.name);
        const cn = init && (init.type === 'Call' || init.type === 'FunctionCall')
          && init.callee?.type === 'Identifier' ? init.callee.name : '';
        if (cn && classDefs.has(cn)) clsName = cn;
        else if (instanceVars.has(recv.name)) clsName = instanceVars.get(recv.name)!;
      }
      if (!clsName) clsName = clsFromCName(recvT) || '';
      const cls = clsName ? classDefs.get(clsName) : undefined;
      const mInfo = cls ? cls.methods.get(prop) : undefined;
      dynT = mInfo ? (mInfo.returnType || 'long long') : exprType(v);
    } else {
      dynT = exprType(v);
    }
    if (dynT === 'SlValue') topDynamicVars.add(t.name);
  }
  }
  registerTopDynamicVars();

  /**
   * **构造/调用点定下字段类型之后，回填"写进字段的局部量与形参"**（第七十九轮）。
   *
   * `analyzeClassDef` 末尾那次回填只看类内结论：`FSM.init` 的 `initialState` 推不出
   * 类型，`state` 字段停在 `long long`；真正把它定成 `char*` 的是构造调用点
   * `FSM("idle")`（`inferClassParamTypesFromCalls`，晚于类分析）。
   * 于是 `dispatch` 里的 `nextState` 仍是 `long long`，生成
   * `{ char* _old = self->state; self->state = sl_nextState; … }`
   * （实测 scn_fsm_advanced）。这里用最终字段类型再对齐一次。
   */
  for (const stmt of program.statements) {
    const cd = stmt as any;
    if (cd.type !== 'ClassDef') continue;
    const cdef = classDefs.get(cd.name);
    if (!cdef) continue;
    for (const method of (cd.methods || [])) {
      const mfName = `${cd.name}_${method.name}`;
      const mfParams = (method.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
      const mfLocals = funcLocalVarTypes.get(mfName);
      const pt = funcParamTypes.get(mfName);
      walkAst(method.body, (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const t = n.target || n.left;
        const v = n.value || n.right;
        if (t?.type !== 'Member' || t.computed || t.object?.type !== 'Identifier' || t.object.name !== 'this') return;
        if (v?.type !== 'Identifier') return;
        const pn = typeof t.property === 'string' ? t.property : (t.property?.name || '');
        if (!pn) return;
        const fT = cdef.properties.get(pn);
        const idx = mfParams.indexOf(v.name);
        /**
         * **字段从形参升级**：`then(onFulfilled) { this.onFulfilled = onFulfilled }`
         * 里字段初始化是 `null`（long long），形参在方法体内被当函数调用后
         * 已是 `SlClosure`。把字段升级成形参的最终类型，否则赋值与
         * `this.onFulfilled(value)` 都会失败（实测 scn_promise_like 5 条）。
         */
        if (idx >= 0 && pt && pt[idx] && pt[idx] !== 'long long' && (!fT || fT === 'long long')) {
          cdef.properties.set(pn, pt[idx]);
        }
        if (!fT || fT === 'long long') return;
        if (mfLocals && mfLocals.get(v.name) === 'long long') mfLocals.set(v.name, fT);
        if (pt && idx >= 0 && pt[idx] === 'long long') pt[idx] = fT;
      });
    }
  }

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
      if (t && t !== 'long long') {
        /**
         * 闭包类型按**更精确的 arity** 取：求解器只知道"是闭包"（一律 `SlClosure`），
         * 若把它写回会抹掉分析期按调用实参个数得到的 `SlClosure2`，导致
         * `sl_Promise_new(SlClosure2)` 与形参 `SlClosure` 不匹配
         * （实测 scn_promise_like）。只允许更具体的结论覆盖。
         */
        if (isClosureType(types[idx]) && isClosureType(t)) {
          if (closureArityOfType(t) > closureArityOfType(types[idx])) types[idx] = t;
          continue;
        }
        types[idx] = t;
      }
    }
  }

  /**
   * 阶段二：采纳求解器的**函数返回类型**结论。
   * 同样只在有明确表态时覆盖。
   */  if (solverResult && solverAdopt.has('returns')) {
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
        /**
         * 同 §analyzeNode 的 Call 分支：**用户闭包 / 用户函数遮蔽内置实参表**。
         * 这里漏判的实测后果：`fn find(x) { ... }` 之后 `find(x)` 走
         * `BUILTIN_ARG_TYPES['find']` → 把闭包形参 `x` 登记成顶层数组
         * （`arrayVars.add('x')`）→ 闭包编译期 `varType(x)` 取到 SlArray*，
         * `parent[x] = x` 生成 `sl_box_arr(sl_x)`。
         * 本块在 analyzeFunctionTypes 之后执行，名字集合此时已就绪。
         */
        if (closureParamCounts.has(callee.name) || closureTypeVars.has(callee.name)
            || funcParamTypes.has(callee.name)) return;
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
      let et = exprType(init);
      /**
       * **调用结果又被当闭包用**（第五十八轮）：柯里化链
       *   curriedAdd = curry(add3 3)   // SlClosure
       *   step1 = curriedAdd(1)        // 返回值动态：可能是下一个闭包，也可能是数值
       *   step2 = step1(2)
       * 中间结果的静态类型推不出来，但 `step1`/`step2` 后面**被调用**，
       * 必须声明成闭包，否则 `sl_step1(2)` 报 "called object is not a function"。
       * 只对"确实被调用"的目标生效 —— `curryResult = step2(3)` 不被调用，
       * 保持数值类型（该调用的 C 返回值本来就是 long long）。
       */
      if (et === 'long long' && (init.type === 'Call' || init.type === 'FunctionCall')
          && calledIdentNames.has(v)) {
        /**
         * 链式调用 `addPartial = curriedAdd(1)(2)` 的 `init.callee` 本身是 Call：
         * 往下剥到最内层标识符（curriedAdd），否则拿不到"返回值是闭包"的证据。
         */
        let innerCallee: any = init.callee;
        while (innerCallee && (innerCallee.type === 'Call' || innerCallee.type === 'FunctionCall')) {
          innerCallee = innerCallee.callee;
        }
        const cn2 = innerCallee?.name || '';
        if (cn2 && (closureTypeVars.has(cn2) || isClosureType(funcReturnTypes.get(cn2) || ''))) {
          et = 'SlClosure';
        }
      }
      if (et === 'char*') stringVars.add(v);
      else if (et === 'SlArray*') {
        arrayVars.add(v);
        if (init.type === 'ArrayLiteral') {
          const elements = init.elements || [];
          if (elements.length > 0) {
            const el = elements[0];
            const elemType = (el?.type === 'Identifier' && userFuncNames.has(el.name))
              ? 'SlClosure'
              : ((el?.type === 'Function' || el?.type === 'ArrowFunction' || el?.type === 'Arrow' || el?.type === 'FunctionDef')
                  ? closureTypeForParams(Math.max(1, (el.params || []).length))
                  : exprType(el));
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
        const className = clsFromCName(et);
        instanceVars.set(v, className!);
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
  /** 该变量是否已经有更具体的类型结论（有则不再覆盖）。 */
  function typesAlreadyKnown(name: string): boolean {
    return stringVars.has(name) || arrayVars.has(name) || objectVars.has(name)
      || floatVars.has(name) || instanceVars.has(name) || closureTypeVars.has(name);
  }

  /** 按初始化/赋值表达式的静态类型登记变量类别。 */
  function registerTypeFromExpr(name: string, v: any): void {
    const et = exprType(v);
    integerVars.delete(name);
    if (et === 'char*') stringVars.add(name);
    else if (et === 'SlArray*') {
      arrayVars.add(name);
      /**
       * 只登记"这是数组"不够：`a[1]` 还要知道元素类型，否则按整数读
       * （`[1.5 2.5 3.5]` 的 `a[1]` 读成 2）。字面量首元素即代表同构元素类型。
       */
      if (v && v.type === 'ArrayLiteral') {
        const els = v.elements || [];
        if (els.length > 0) {
          const el0 = exprType(els[0]);
          if (el0) arrayElementTypes.set(name, el0);
        }
      }
    }
    else if (et === 'SlMap*') objectVars.add(name);
    else if (et === 'SlSet*') setVars.add(name);
    else if (et === 'double') floatVars.add(name);
    else if (isClosureType(et)) closureTypeVars.add(name);
    else if (et.startsWith('Sl') && et.endsWith('*')) instanceVars.set(name, clsFromCName(et)!);
    else integerVars.add(name);
  }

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
          if (typesAlreadyKnown(t.name)) continue;
          registerTypeFromExpr(t.name, v);
        }
      } else if (s.type === 'VarDecl' && s.name && s.value && !seen.has(s.name)
          && (topLocals.has(s.name) || topForInScoped.has(s.name))
          && !topInitExprs.has(s.name)) {
        /**
         * **顶层块内的 `let` 也要按初始化表达式定类型**（2026-11-26）。
         *
         * `collectLocalVars` 对分支内的声明不记录 initExpr（那是为裸赋值准备的
         * "值不一定被初始化"判据），本函数原先又只看裸赋值 —— 于是
         * `if ... { let a = 0.5 }` 没有任何类型证据，落到默认 `long long`，
         * 0.5 被截成 0（解释器正常）。`let` 自带初始化表达式，类型是确定的，
         * 这里补上同一套登记。
         */
        seen.add(s.name);
        if (typesAlreadyKnown(s.name)) continue;
        registerTypeFromExpr(s.name, s.value);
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

  /* 闭包变量/元素类型已全部登记，再跑一次顶层动态变量判定（见 registerTopDynamicVars）。 */
  registerTopDynamicVars();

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
   * 判据已内联进 `exprType` 的二元分支（只求一次子类型，避免 4^n 递归），
   * 不再单独提供包装函数。
   */

  /**
   * **没有静态证据的映射字段读取**，返回 `sl_display_str(sl_map_get(...))` 形式的
   * 动态取值；不是这种形态时返回 `null`（第五十五轮）。
   *
   * 「映射字段默认 char*」的兜底会让**动态字典**（`counts[c] = counts[c] + 1`
   * 这类字段名不在静态视图里的）被当成字符串：`print(counts.a)` / `counts.a == 2`
   * 都按 `.sval` 取指针，strcmp/printf 直接 0xC0000005
   * （实测 `scn_string_advanced`）。
   * 有字符串/数值/浮点证据的字段不在此列，仍走类型化路径。
   *
   * 用 `sl_display_str` 而不是 `sl_to_str`：后者对容器走 JSON 序列化
   * （`[1.500000]`、字符串带引号），`print(m.arr)` 会与解释器不一致。
   * 标量/字符串两种实现的输出相同，比较路径不受影响。
   */
  const unknownMapFieldStr = (n: any): string | null => {
    if (!n || n.type !== 'Member' || n.computed) return null;
    const prop = typeof n.property === 'string' ? n.property : (n.property?.name || '');
    if (!prop || !n.object) return null;
    if (exprType(n.object) !== 'SlMap*') return null;
    ensureFieldLiteralTypesScanned();
    if (fieldNumericAnywhere.has(prop) || fieldDoubleAnywhere.has(prop) || fieldNameHints.has(prop)) return null;
    return `sl_display_str(sl_map_get(${cExpr(n.object)}, "${prop}", sl_null()))`;
  };

  /**
   * `m[k]` 的**原始 SlValue**（不做数值解箱）—— 用于 `type(m[k])` 和被调形参
   * 明确要求容器/字符串的实参。见 `mapLookupValue` 的调用点注释（第五十五轮）。
   */
  const mapLookupValue = (n: any): string | null => {
    if (!n || n.type !== 'Member' || !n.computed) return null;
    /**
     * 对象可以是**成员链**（`this.registry[type]`）：只认 Identifier 时，
     * `if this.registry[type] == null` 落到 `sl_to_int(...) == 0`，
     * 而闭包值（SL_PTR）的 `sl_to_int` 恒 0 → 永远判成 null
     * （实测 scn_factory_pattern：create 永远返回 0，随后 len(0) 崩溃）。
     */
    if (n.object?.type !== 'Identifier' && n.object?.type !== 'Member') return null;
    if (exprType(n.object) !== 'SlMap*') return null;
    const keyExpr = mapKeyExpr(n.property, cExpr(n.property));
    return `sl_map_get(${cExpr(n.object)}, ${keyExpr}, sl_null())`;
  };

  /**
   * 映射取值的 **SlValue 形式**（点号与方括号都支持），用于 `x == null` / `x != null`。
   *
   * SeedLang 的 `null` 判定与"值为 0"不是一回事：动态字典里常见
   *   `if need[c] == null { need[c] = 0 }   need[c] = need[c] - 1`
   * 键存在但值为 0 时，`!= null` 必须为真。生成 `sl_to_int(...) != 0` 会让
   * `while missing == 0` 里的递减失效 → **死循环**（实测 `scn_window_advanced`
   * 编译通过后超时）。这里改成判断取回值的 `type`，与解释器一致。
   */
  const mapValueGet = (n: any): string | null => {
    if (!n || n.type !== 'Member' || !n.object) return null;
    if (exprType(n.object) !== 'SlMap*') return null;
    if (n.computed) return mapLookupValue(n);
    const prop = typeof n.property === 'string' ? n.property : (n.property?.name || '');
    if (!prop) return null;
    return `sl_map_get(${cExpr(n.object)}, "${prop}", sl_null())`;
  };

  /**
   * `isStringyExpr` 的函数内版本：`localExprType` 只有 `analyzeFunctionTypes`
   * 作用域里才有，所以这一份定义在那里（见 `isStringyLocal` 的注释）。
   */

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
    /**
     * **`: double` / `: float` 必须落成 `double`**。
     *
     * 解析器（`parseBaseType`）把所有 C 风格类型词都归一到 SeedLang 的
     * `number`，只留下 `isFloat` 这一位来区分浮点与整数。少了这一条，
     * `: double` 会走进下面的 `case 'number'` 被当成 `long long` ——
     * 于是形参被截断成整数，而且**不会有任何报错**。
     *
     * 实测（`scratch/scenes/_core.seed` 的路径追踪）：`fn trace(ox: double …)`
     * 生成 `long long sl_ox`，弹射后 `ox = px+dx*0.0035` 里的 `px` 被截断，
     * 光线起点被拉到 x=0 —— 球面只有正中一条 25px 宽的竖带还是对的
     * （那里 px≈0，截断恰好无害），两侧整片纯黑。这就是"硬边竖亮带"的真身。
     *
     * 只加这一条，其余 `number`（来自 `: int` / `: long long`）维持整数。
     */
    if (node.isFloat === true) return 'double';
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
        if (classDefs.has(node.name)) return `${clsCName(node.name)}*`;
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
        /**
         * 本函数的局部数组：只有**显式数字 push** 才拒绝全局同名结论；
         * 否则保持旧行为（可能借到全局的具体元素类型，如 `queue` 的类指针）。
         */
        if (vt === 'SlArray*') {
          if (funcLocalExplicitNumElems.get(currentFuncName)?.has(name)) return 'long long';
        } else {
          return vt;
        }
      }
    }
    /* 闭包形参：全局按名字的元素证据不可信（见 closureParamElemSuppress）。 */
    if (closureParamElemSuppress && closureParamElemSuppress.has(name)) return 'long long';
    /**
     * **形参不要借用全局同名元素结论**：`lengthOfLIS(arr)` 的 `arr` 是一维数字数组，
     * 同文件另一个函数把 `arr` 当二维用 → 全局 `arrayElementTypes['arr']` 是
     * `SlArray*`，for-in 生成 `.aval`（scn_dynamic_programming）。形参元素类型只信
     * 调用点证据（`funcParamElemTypes`）与本函数自己的表。
     */
    if (currentFuncName && (currentFuncParams || []).includes(name)) return 'long long';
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
    if (numericLoopVars?.has(name)) return 'long long';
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
    /**
     * **形参类型必须早于全局按名集合**（与 `exprType` 同口径）。
     * 顶层存在同名数组/字符串变量时（`a = [...]`），形参 `a` 会被全局集合
     * 误判成容器 —— 实测 `fn add(a b) { return a + b }` 生成
     * `sl_arr_concat(sl_a, …)`（extended-features.seed）。
     */
    if (currentFuncName) {
      const fpt = funcParamTypes.get(currentFuncName);
      const fpp = currentFuncParams;
      if (fpt && fpp) {
        const idx = fpp.indexOf(name);
        if (idx >= 0 && idx < fpt.length && !isLocalNotParam(currentFuncName, name)) return fpt[idx];
      }
    }
    if (stringVars.has(name)) return 'char*';
    if (arrayVars.has(name)) return 'SlArray*';
    if (objectVars.has(name)) return 'SlMap*';
    if (setVars.has(name)) return 'SlSet*';
    if (instanceVars.has(name)) return `${clsCName(instanceVars.get(name)!)}*`;
    if (topLocalClassPtrTypes.has(name)) return topLocalClassPtrTypes.get(name)!;
    if (staticFieldTypes.has(name)) return staticFieldTypes.get(name)!;
    if (closureTypeVars.has(name)) {
      const pc = closureParamCounts.get(name) || 1;
      return closureTypeForParams(pc);
    }
    if (boolVars.has(name)) return 'long long';
    if (floatVars.has(name)) return 'double';
    /* 顶层动态变量（初值表达式静态类型是 `SlValue`），见 `topDynamicVars`。 */
    if (topDynamicVars.has(name)) return 'SlValue';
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

  /**
   * **闭包形参的兜底类型**（第五十八轮）。
   *
   * `compileClosure` 原来在 hint / 闭包自有表都没有结论时回落 `varType(pname)` ——
   * 而 `varType` 会查**当前外层函数**的局部表。形参名与外层局部同名时这是错的：
   *   fn solveNQueens(n) { … row = [] …  fn isSafe(row col) { row - 1 … } }
   * 里 `isSafe` 的 `row` 是数字，却被外层 `row = []` 判成 `SlArray*`
   * （`_c->i = sl_row - 1` → assignment to long long from SlArray*）。
   * 形参总是遮蔽外层同名变量，外层类型不能当证据。
   */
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

  /** 协程体函数的返回类型固定 `SlValue`（yield 之后由运行时恢复，完成值走同一通道）。 */
  for (const c of coroFns) funcReturnTypes.set(c, 'SlValue');
  const funcDefs: string[] = [];
  const classStructDefs: string[] = [];
  const topStmts: string[] = [];
  const varDecls: string[] = [];
  const varInitedInDecl = new Set<string>();
  let currentMemoFn: string | null = null;
  let currentMemoParam: string | null = null;
  /** 正在生成体的闭包的返回类型（`SlValue` 时 return 需装箱成堆指针）。 */
  let currentClosureReturnType: string | null = null;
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
    // endLine/endColumn 也属于位置：结构相同、位置不同的循环必须判等，否则 ACAE 融合失效
    return JSON.stringify(node, (key, val) =>
      key === 'line' || key === 'endLine' || key === 'endColumn' || key === 'loc' ? undefined : val
    );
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

  /**
   * **被函数体写过的顶层变量**：`i` / `j` 在 `nQueens` 里被修改，顶层
   * `i = 0` 的初始化**不能挪到 main 开头** —— 必须留在原位置重新执行，
   * 否则后面的 `sudokuValid` 从残留值开始（scn_backtracking 0xC0000005）。
   */
  const topVarsWrittenInFuncs = new Set<string>();
  /**
   * **被其它函数引用过的顶层变量**（跨函数共享状态）。
   *
   * 见 `shadowTopLocal` 开头的说明：这类名字在函数内不能声明成同名局部，
   * 否则别的函数读全局、本函数写局部，两边看到不同的值
   * （编译器自身的 `pTokens` / `pPos` 就是这样被拆开的）。
   */
  const topGlobalsSharedAcrossFuncs = new Set<string>();
  /**
   * **顶层循环里被赋值的名字**（循环计数器 / 累加器）。
   *
   * 这是作用域冲突真正会出事的那一类：顶层 `while f < N { … f = f + 1 }`
   * 与函数内同名的临时量互相改写，循环就无法收敛（实测：帧计数器被写成 0.4，
   * `while f < 60` 永不结束；自举编译器的 `tokenize` 里的 `i` 同理）。
   * 只给这一集合里的名字报「作用域冲突」，避免把"函数专门用来初始化全局"
   * （如 `pwGeometry()` 设置几何常量）这种有意写法也报出来。
   */
  const topLoopAssigned = new Set<string>();
  for (const s0 of (program.statements as any[])) {
    const st: any = s0 && s0.type === 'Action' ? s0.target : s0;
    if (!st) continue;
    const sty = String(st.type || '');
    if (!(sty.startsWith('While') || sty.startsWith('For'))) continue;
    walkAst([st], (x: any) => {
      if (x.type !== 'Assignment' && x.type !== 'Assign') return;
      const t = x.target || x.left;
      if (t?.type === 'Identifier' && typeof t.name === 'string') topLoopAssigned.add(t.name);
    });
  }
  for (const s0 of (program.statements as any[])) {
    const s: any = s0 && s0.type === 'Action' ? s0.target : s0;
    if (!s) continue;
    /**
     * **类方法体也要算**：之前只扫顶层 `fn`，而 `Singleton.instance` 是在
     * `init` 方法里读写的（降成全局 `sl_Singleton_instance` 之后，方法里的
     * 引用必须让该全局**提升为真全局**，否则它只在 main 里声明，
     * 类函数在前、main 在后 → `'sl_Singleton_instance' undeclared`）。
     */
    const bodies: Array<{ label: string; body: any[] }> = [];
    if (s.type === 'FunctionDef' && Array.isArray(s.body)) bodies.push({ label: `${s.name}()`, body: s.body });
    if (s.type === 'ClassDef') for (const m of (s.methods || [])) if (Array.isArray(m.body)) bodies.push({ label: `${s.name}.${m.name}()`, body: m.body });
    for (const bd of bodies) {
      const body = bd.body;
      /**
       * **作用域冲突诊断**（只提示，不改变生成物）。
       *
       * 函数里对同名顶层变量做**裸赋值**（没有 `let`）时，写的是全局。
       * 这里把「函数 + 变量 + 行号」记下来，编译结束时统一打到 stderr。
       */
      if (clcScopeNotesEnabled) {
        const { explicitDecls } = collectLocalVars(
          body,
          (Array.isArray(s.params) ? s.params : []).map((p: any) => (typeof p === 'string' ? p : p.name)),
          new Set()
        );
        const noted = new Set<string>();
        walkAst(body, (n: any) => {
          if (n.type !== 'Assignment' && n.type !== 'Assign') return;
          const t = n.target || n.left;
          const nm = t?.type === 'Identifier' ? t.name : '';
          if (nm && topLocals.has(nm) && !explicitDecls.has(nm) && topLoopAssigned.has(nm)
              && !scopeAcked(n.line) && !noted.has(nm)) {
            noted.add(nm);
            const scopeMsg =
              `${bd.label} 第 ${n.line ?? '?'} 行给 \`${nm}\` 赋值：它同时是顶层循环里的计数变量，` +
              `这里写的是全局（三端同语义）。确认本想共享就忽略；若本意是局部请写 \`let ${nm} = …\``;
            clcScopeNotes.add(scopeMsg);
            if (typeof options.onScopeNote === 'function') options.onScopeNote(scopeMsg);
          }
        });
      }
      walkAst(body, (n: any) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const t = n.target || n.left;
        if (t?.type === 'Identifier' && t.name && topLocals.has(t.name)) topVarsWrittenInFuncs.add(t.name);
        /**
         * `Class.field = …`（静态字段降级成的全局）同样算"被函数写过"。
         */
        if (t?.type === 'Member' && !t.computed && t.object?.type === 'Identifier'
            && staticFieldClasses.has(t.object.name)) {
          const pn = typeof t.property === 'string' ? t.property : (t.property?.name || '');
          const g = pn ? `${t.object.name}_${pn}` : '';
          if (g && topLocals.has(g)) topVarsWrittenInFuncs.add(g);
        }
      });
      const ownNames = new Set<string>((s.params || []).map((p: any) => (typeof p === 'string' ? p : p.name)));
      walkAst(body, (n: any) => {
        if (n.type === 'Identifier' && typeof n.name === 'string'
            && topLocals.has(n.name) && !ownNames.has(n.name)) {
          topGlobalsSharedAcrossFuncs.add(n.name);
        }
        if (n.type === 'Member' && !n.computed && n.object?.type === 'Identifier'
            && staticFieldClasses.has(n.object.name)) {
          const pn = typeof n.property === 'string' ? n.property : (n.property?.name || '');
          const g = pn ? `${n.object.name}_${pn}` : '';
          if (g && topLocals.has(g)) topGlobalsSharedAcrossFuncs.add(g);
        }
      });
    }
  }
  for (const v of topLocals) {
    const vt = varType(v);
    const init = topInitExprs.get(v);
    const hoistInit = !topVarsWrittenInFuncs.has(v);
    if (objectVars.has(v) && objectFields.has(v)) {
      varDecls.push(`${vt} sl_${v} = 0;`);
    } else if (init) {
      const isSimple = init.type === 'NumberLiteral' || init.type === 'Number' ||
                       init.type === 'BooleanLiteral' || init.type === 'Boolean' ||
                       init.type === 'NullLiteral' || init.type === 'Null' ||
                       init.type === 'StringLiteral' || init.type === 'TextLiteral';
      if (isSimple) {
        if (!hoistInit) {
          /** 原地初始化：声明不带初值，顶层赋值语句按源码位置生成。 */
          varDecls.push(`${vt} sl_${v};`);
        } else if (vt === 'char*' && (init.type === 'StringLiteral' || init.type === 'TextLiteral')) {
          varDecls.push(`${vt} sl_${v} = strdup(${cExpr(init)});`);
        } else if (vt === 'SlValue' && isNullLiteralExpr(init)) {
          /* `x = null` 登记成动态值后，初值必须是 `SlValue` 而不是标量 0
             （`sl_x = 0` 是 int→struct 非法赋值；`SL_NULL` 恰好是 0 但 tag 要显式）。 */
          varDecls.push(`${vt} sl_${v} = sl_null();`);
        } else {
          varDecls.push(`${vt} sl_${v} = ${cExpr(init)};`);
        }
        if (hoistInit) varInitedInDecl.add(v);
      } else if (isClosureType(vt)) {
        varDecls.push(`${vt} sl_${v};`);
      } else if (vt === 'SlValue') {
        varDecls.push(`SlValue sl_${v} = sl_null();`);
      } else {
        varDecls.push(`${vt} sl_${v} = 0;`);
      }
    } else {
      varDecls.push(vt === 'SlValue' ? `SlValue sl_${v} = sl_null();` : `${vt} sl_${v} = 0;`);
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
    /* for-in 循环变量（元素是闭包）：只在该循环体生成期间有效（见 forInElemTypes）。 */
    if (isClosureType(forInElemTypes.get(name))) return true;
    const localT = currentFuncName ? funcLocalVarTypes.get(currentFuncName)?.get(name) : undefined;
    if (isClosureType(localT)) return true;
    /**
     * **本函数形参是闭包**（第五十八轮）：`applyFunc(func args)` 里
     * `func(a b)` —— 形参名不在闭包自有表里，但 `funcParamTypes` 已按调用点
     * 推断成 `SlClosure2/3`。缺这条会生成裸调用 `sl_func(...)`
     * （called object is not a function）。
     */
    if (currentFuncName && currentFuncParams) {
      const idx = currentFuncParams.indexOf(name);
      if (idx >= 0) {
        const fpt = funcParamTypes.get(currentFuncName);
        if (fpt && isClosureType(fpt[idx])) return true;
      }
    }
    const selfT = (currentClosureCaptured?.has(name) && currentClosureOuterFn)
      ? funcLocalVarTypes.get(currentClosureOuterFn)?.get(name)
      : undefined;
    return isClosureType(selfT);
  }
  function genClosureCall(name: string, expr: any, args: string[]): string {
    let paramCount = closureParamCounts.get(name) || 1;
    /**
     * **容器里的闭包元素**（`for sub in this.subscribers`）：元素 ABI 是
     * `SlClosure2/3…`，调用实参个数才是可靠依据（`sub(a b)` 必须走 call2）。
     */
    if (isClosureType(forInElemTypes.get(name))) {
      paramCount = Math.max(paramCount, Math.min(Math.max(args.length, 1), 8));
    }
    /**
     * **本作用域对这个名字的结论优先于全局 arity 表**（第五十八轮）。
     * `closureParamCounts` 按名字全局登记，不同函数里的同名嵌套 fn（`dfs(r c)` 与
     * `dfs(r c i)`）互相覆盖；ctx 字段/局部量却是按本闭包作用域判的
     * （`SlClosure2 dfs`），调用点若用全局的 3 参 ABI 就报
     * "too few arguments to sl_closure_call3"。
     */
    if (currentFuncName) {
      const lt = funcLocalVarTypes.get(currentFuncName)?.get(name);
      if (isClosureType(lt)) {
        paramCount = lt === 'SlClosure8' ? 8 : lt === 'SlClosure7' ? 7 : lt === 'SlClosure6' ? 6
          : lt === 'SlClosure5' ? 5 : lt === 'SlClosure4' ? 4 : lt === 'SlClosure3' ? 3 : lt === 'SlClosure2' ? 2 : 1;
      }
    }
    /**
     * 形参闭包（`applyFunc(func …)`）按**本次调用实参个数**选 ABI：
     * 同一个形参可能在不同分支按不同 arity 调用（2 参与 3 参走不同 len 分支）。
     */
    let isParamClosure = false;
    if (currentFuncName && currentFuncParams) {
      const pidx = currentFuncParams.indexOf(name);
      if (pidx >= 0) {
        const fpt = funcParamTypes.get(currentFuncName);
        if (fpt && isClosureType(fpt[pidx])) {
          isParamClosure = true;
          paramCount = fpt[pidx] === 'SlClosure8' ? 8 : fpt[pidx] === 'SlClosure7' ? 7 : fpt[pidx] === 'SlClosure6' ? 6
            : fpt[pidx] === 'SlClosure5' ? 5 : fpt[pidx] === 'SlClosure4' ? 4 : fpt[pidx] === 'SlClosure3' ? 3 : fpt[pidx] === 'SlClosure2' ? 2 : 1;
        }
      }
    }
    const crtKnown = knownClosureReturn(name);
    const crt = crtKnown || 'long long';
    const castArgs = args.map((a: string, i: number) => {
      const argExpr = (expr.arguments || expr.args || [])[i];
      /**
       * **闭包形参作为实参时保留运行时 tag**（第八十三轮）：
       * `fn(args)` 里 `args` 的静态类型常停在 `long long`（没有任何类型用法），
       * 按 long long 装箱会把数组指针装成 `SL_INT`，被调方（wrapper 的摊开分支）
       * 看不到 `SL_ARR`。形参槽位的动态影子（`_pv_args`）保存了调用方传进来的
       * 原始 `SlValue`，这里直接转交，tag 不丢。
       */
      if (argExpr && argExpr.type === 'Identifier') {
        const declared0 = closureDeclParamTypes.get(name)?.[i];
        const at0 = declParamSafe(declared0, argExpr);
        if (at0 === 'long long') {
          const slotDyn = closureSlotExpr(argExpr.name);
          if (slotDyn) return `SL_ARGV(${slotDyn})`;
        }
      }
      const declared = closureDeclParamTypes.get(name)?.[i];
      const at = declParamSafe(declared, argExpr);
      return closureArgBox(a, at);
    });
    let call: string;
    const abiN = isParamClosure ? Math.min(args.length, 8) : (paramCount >= 8 ? 8 : paramCount);
    if (abiN >= 2) {
      /**
       * ABI 分层（第二十五轮）：call2/3/4 配 SlClosure2/3/4——此前一律 call2，
       * 3/4 参闭包的调用点报 too many arguments（isSafe(board row col)、
       * dfs(r c visited prevHeight)）。6-8 参见第六十一轮。
       */
      const abiT = abiN === 2 ? 'SlClosure2' : abiN === 3 ? 'SlClosure3' : abiN === 4 ? 'SlClosure4'
        : abiN === 5 ? 'SlClosure5' : abiN === 6 ? 'SlClosure6' : abiN === 7 ? 'SlClosure7' : 'SlClosure8';
      /**
       * **实参不足时补 0**（第六十轮）：`fn withDefault(a b)` 被
       * `withDefault(5)` 调用（默认参数写法：缺省值在函数体里补），
       * 原先 `castArgs.slice(0, abiN)` 只传 1 个 → `too few arguments to
       * sl_closure_call2`。缺位补 0（C 侧 long long 默认值，被调方按
       * `b == null` 判定为缺省）。
       */
      const fullArgs: string[] = [];
      for (let ai = 0; ai < abiN; ai++) fullArgs.push(castArgs[ai] ?? '0');
      call = `sl_closure_call${abiN}(*(${abiT}*)&sl_${name}, ${fullArgs.join(', ')})`;
    } else if (castArgs.length === 0) call = `sl_closure_call0(sl_${name})`;
    else call = `sl_closure_call1(sl_${name}, ${castArgs[0]})`;
    /**
     * **返回类型未知**（闭包来自容器 / 形参）：按闭包自己的 `rtag` 还原成
     * `SlValue`。调用点与 `exprType` 对"未知"给出的都是 `SlValue`。
     */
    if (!crtKnown) return `sl_closure_val(${call}, sl_${name}.rtag)`;
    if (crt === 'char*') return `(char*)(${call})`;
    if (crt === 'SlValue') return `(*((SlValue*)(uintptr_t)(${call})))`;
    if (crt === 'SlArray*') return `(SlArray*)(${call})`;
    if (crt === 'SlMap*') return `(SlMap*)(${call})`;
    return call;
  }

  /**
   * 条件表达式：静态类型是 `char*` 时按解释器真值语义判断。
   *
   * C 里字符串字面量/指针恒非空，`if ""` 会被当成真；解释器把 `""` 当假。
   * `sl_str_truthy` 同时兜住 NULL 与空串（`scn_hell_suite_3` 的 conditionBoundary）。
   */
  /**
   * `print(<整个数组>)` 的打印口径。
   *
   * 走 `sl_display_arr`（解释器形态：字符串去引号、浮点最短往返、空洞 `null`），
   * 而不是 `sl_json_stringify_arr`（真 JSON，`jsonStringify()` 内置依赖它）。
   * 布尔数组在 C 侧只是 U8/I32，没有 tag，需要静态元素类型才能打回 `true/false`。
   */
  /**
   * 数组字面量/变量的**静态元素类型是 bool** 时返回 1。
   *
   * C 侧布尔只是 U8/I32，没有 tag：`print` 和 `jsonStringify` 这类"按值输出"的
   * 内置必须靠这个标志才能打回 `true`/`false`（否则是 `1`/`0`）。
   */
  function arrayBoolElems(node: any): number {
    if (!node) return 0;
    const et = elemTypeOfArrayNode(node);
    if (et === 'bool') return 1;
    if (node.type === 'ArrayLiteral') {
      const items = node.elements || node.items || [];
      if (items.length > 0 && items.every((it: any) => exprType(it) === 'bool')) return 1;
    }
    return 0;
  }

  function printArrayExpr(node: any, code: string): string {
    return `sl_display_arr(${code}, ${arrayBoolElems(node)})`;
  }

  /**
   * `print(a[i])` 的打印口径：按运行时 tag 取值。
   *
   * 数组元素的静态类型固定是 `long long`，没有 null 位型：直接 `%lld` 会把
   * 空洞打成 `0`，MIXED 数组里的字符串还会打成地址。这里改走
   * `sl_arr_getval` + `sl_display_str`，与解释器一致（`null` / `x` / `1.5`）。
   *
   * 布尔元素不在此列：`exprType` 已经能给 `bool`，继续走 `%s` + true/false。
   */
  function printIndexValueExpr(node: any): string | null {
    if (!node || node.type !== 'Member' || !node.computed) return null;
    const ot = exprType(node.object);
    /* 动态值字段（冲突降级后的数组字段）也要按运行时 tag 打印元素。 */
    if (ot !== 'SlArray*' && ot !== 'SlValue') return null;
    if (exprType(node) === 'bool') return null;
    const objCode = ot === 'SlValue' ? `(${cExpr(node.object)}).aval` : cExpr(node.object);
    return `sl_display_str(sl_arr_getval(${objCode}, ${cExpr(node.property)}))`;
  }

  function condExpr(node: any): string {
    const code = cExpr(node);
    const ct = exprType(node);
    if (ct === 'char*') return `sl_str_truthy(${code})`;
    /* 动态值条件（闭包返回 bool/字符串混合）：按 tag 求真值。 */
    if (ct === 'SlValue') return `sl_to_bool(${code})`;
    return code;
  }

  function cExpr(expr: any): string {
    if (!expr) return '0';
    switch (expr.type) {
      case 'NumberLiteral':
      case 'Number': {
        const nv = expr.value;
        const ns = String(nv);
        if (typeof nv === 'number' && numberLiteralIsDouble(expr)) {
          /**
           * `1.0e21` 的 `String(1e21)` 是 `"1e+21"` —— 它**已经是** C 的浮点字面量，
           * 再补 `.0` 会生成 `1e+21.0`（gcc: invalid suffix '.0' on floating constant）。
           */
          if (ns.includes('.') || ns.includes('e') || ns.includes('E')) return ns;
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
        /**
         * **裸用户函数名作为数组元素** ⇒ 闭包（堆上 boxed `SlClosure*`）。
         * `steps = [fn1 fn2 fn3]` 原先生成 `sl_arr_from_ints((long long[]){sl_fn1,…})`
         * 与 `long long sl_step = …; sl_closure_call1(sl_step, …)` ——
         * 函数指针整型化（scn_function_pipeline）。
         */
        const bareFnClosure = (e: any): string | null => {
          if (e?.type !== 'Identifier' || !userFuncNames.has(e.name)) return null;
          const n = Math.max(1, userFuncParamCounts.get(e.name) || 1);
          const ct = closureTypeForParams(n);
          const wn = ensureClosureWrapper(e.name, n);
          const fld = n === 1 ? 'fn' : `fn${n}`;
          return boxClosurePtr(`(${ct}){ .${fld} = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} }`, ct);
        };
        /** 函数字面量作为数组元素：编译成闭包并 box 成堆指针。 */
        const fnLitClosure = (e: any): string | null => {
          if (!e || (e.type !== 'Function' && e.type !== 'ArrowFunction'
              && e.type !== 'Arrow' && e.type !== 'FunctionDef')) return null;
          const n = Math.max(1, (e.params || []).length);
          const ct = closureTypeForParams(n);
          const code = compileClosure(e, false, new Array(n).fill('long long'), '', true);
          return boxClosurePtr(code, ct);
        };
        const hasSpread = elements.some((e: any) => e?.type === 'SpreadElement' || e?.operator === '...');
        if (hasSpread) {
          const parts: string[] = [];
          for (const e of elements) {
            if (e?.type === 'SpreadElement' || e?.operator === '...') {
              const spreadExpr = e.argument || e.expr;
              parts.push(cExpr(spreadExpr));
            } else {
              const bfc = bareFnClosure(e);
              if (bfc) { parts.push(`sl_arr_from((SlValue[]){${bfc}}, 1)`); continue; }
              if (isNullLiteralExpr(e)) { parts.push('sl_arr_from((SlValue[]){sl_null()}, 1)'); continue; }
              const et = exprType(e);
              /* 单元素数组构造：`sl_arr_from_*` 的第一个形参是**数据指针**，第二个是元素个数。 */
              if (et === 'SlValue') parts.push(`sl_arr_from((SlValue[]){${cExpr(e)}}, 1)`);
              else if (et === 'double') parts.push(`sl_arr_from((SlValue[]){sl_dbl(${cExpr(e)})}, 1)`);
              else if (et === 'char*') parts.push(`sl_arr_from((SlValue[]){SL_BOX_STR(${cExpr(e)})}, 1)`);
              else if (et.startsWith('Sl') && et.endsWith('*')
                  && et !== 'SlArray*' && et !== 'SlMap*' && et !== 'SlSet*') {
                parts.push(`sl_arr_from((SlValue[]){sl_ptr((void*)(${cExpr(e)}))}, 1)`);
              }
              else parts.push(`sl_arr_from_ints((long long[]){${cExpr(e)}}, 1)`);
            }
          }
          if (parts.length === 1) return parts[0];
          return parts.reduce((a: string, b: string) => `sl_arr_concat(${a}, ${b})`);
        }
        const allInt = elements.every((e: any) => {
          if (bareFnClosure(e)) return false;
          if (fnLitClosure(e)) return false;
          /**
           * `null` 的静态类型是 `long long`，但它必须留成 `SL_NULL` tag：
           * 走 `sl_arr_from_ints` 会写成 0，`print([1 null 2])` 打成 `[1, 0, 2]`
           * （解释器是 `[1, null, 2]`）。
           */
          if (isNullLiteralExpr(e)) return false;
          const et = exprType(e);
          return et === 'long long' || et === 'int';
        });
        if (elements.length === 0) return `sl_arr_new_i32(64)`;
        if (allInt) {
          const intElems = elements.map((e: any) => cExpr(e));
          return `sl_arr_from_ints((long long[]){${intElems.join(', ')}}, ${intElems.length})`;
        }
        const elems = elements.map((e: any) => {
          const bfc = bareFnClosure(e);
          if (bfc) return bfc;
          const flc = fnLitClosure(e);
          if (flc) return flc;
          if (isNullLiteralExpr(e)) return 'sl_null()';
          const c = cExpr(e);
          const et = exprType(e);
          /* 动态值（闭包未知返回）本身就是 `SlValue`，禁止再包一层 `SL_BOX_INT`。 */
          if (et === 'SlValue') return c;
          if (et === 'char*') return `SL_BOX_STR(${c})`;
          if (et === 'SlArray*') return `SL_BOX_ARR(${c})`;
          if (et === 'SlMap*') return `SL_BOX_MAP(${c})`;
          if (et === 'double') return `SL_BOX_DBL(${c})`;
          /**
           * **布尔要装箱成 `SL_BOOL`**（2026-11-24）：原先落到 `SL_BOX_INT(1)`，
           * 于是 `[1.5 "x" true]` 里那个 `true` 在运行时没有 bool tag ——
           * `print` 打 `1`、`jsonStringify` 打 `1`，解释器都是 `true`。
           * 纯 bool 数组本来就已走 MIXED（`allInt` 不收 bool），所以编码不变。
           */
          if (et === 'bool') return `SL_BOX_BOOL(${c})`;
          if (et.startsWith('Sl') && et.endsWith('*') && et !== 'SlArray*' && et !== 'SlMap*') return `sl_ptr((void*)(${c}))`;
          return `SL_BOX_INT(${c})`;
        });
        return `sl_arr_from((SlValue[]){${elems.join(', ')}}, ${elems.length})`;
      }
      case 'Member': {
        const obj = cExpr(expr.object);
        const propName = typeof expr.property === 'string' ? expr.property : (expr.property?.name || '');
        const prop = expr.computed ? cExpr(expr.property) : propName;
        if (expr.computed) {
          /**
           * **函数内局部数组的下标读也走数组路径**（第五十四轮）。
           *
           * `exprType` 已按本函数登记补上"局部数组的元素类型"（见 exprType 的
           * computed Member 分支），这里必须同源：否则 `char = chars[i]` 的
           * 声明按 `char*`、读取却仍生成整数访问器 `sl_arr_get`，gcc 报
           * `initialization of 'char *' from 'long long int'`（bench_industry 回归）。
           */
          let objType = exprType(expr.object);
          /**
           * `this.<f>[k]`：闭包体内 `exprType(this.<f>)` 拿不到类字段类型
           * （`this` 在闭包里是 `_c->self`，`currentClassName` 为空）。
           * 字段元素类型已登记时直接按数组读取（第六十六轮）。
           */
          if (objType !== 'SlArray*') {
            const fld0 = thisFieldNameOf(expr.object);
            if (fld0 && classFieldElemTypes.has(fld0)) objType = 'SlArray*';
          }
          const latTbl = currentFuncName ? funcLocalArrayElemTypes.get(currentFuncName) : undefined;
          const arrId0 = expr.object?.type === 'Identifier' ? expr.object.name : '';
          const localArrId = !!(arrId0 && latTbl && latTbl.has(arrId0));
          if (objType !== 'SlArray*' && localArrId) objType = 'SlArray*';
          /**
           * **映射值是数组**：`graph[airport]` 的静态类型可能停在 long long，
           * 但 `push(graph[from] to)` 已登记值是数组 ⇒ 按数组读。
           */
          if (objType !== 'SlArray*' && expr.object?.type === 'Member' && expr.object.computed
              && expr.object.object?.type === 'Identifier') {
            const mvN0 = expr.object.object.name;
            const mvE0 = funcLocalMapArrayElemTypes.get(currentFuncName || '')?.get(mvN0)
              || (currentClosureOuterFn ? funcLocalMapArrayElemTypes.get(currentClosureOuterFn)?.get(mvN0) : undefined)
              || topMapArrayElemTypes.get(mvN0);
            if (mvE0) objType = 'SlArray*';
          }
          if (objType === 'SlArray*') {
            const arrId = arrId0;
            /**
             * 优先用**本函数**的元素类型；没有结论（空 / 默认 long long）时
             * 回退全局表 —— 只信本函数会让 `running[i]`（元素是映射）丢掉
             * 全局已经登记好的 `SlMap*`，退化成整数读取器
             * （hell_suite_2 24→28 的 4 条就是这么来的）。
             */
            const localE = localArrId && arrId ? (latTbl!.get(arrId) || '') : '';
            /**
             * **本函数自己的数组不要借用全局同名元素结论**：`arrayElementTypes`
             * 按名字全程序共享，`cost_dp` 里 `paintHouse` 的二维 `dp[i][j]`
             * 会把元素登记成 `SlArray*`，同一文件另一个函数里一维数值 `dp`
             * 于是被读成数组并生成 `sl_arr_concat`（scn_cost_dp / scn_dynamic_programming）。
             * `funcLocalVarTypes` 里能查到该名字 ⇒ 它是本函数的局部数组。
             */
            const ownParamNum = !!(currentFuncName && arrId && currentFuncParams
              && currentFuncParams.includes(arrId)
              && funcParamNumericElemSuppress.get(currentFuncName)?.has(arrId));
            const ownLocalArr = !!(currentFuncName && arrId
              && funcLocalExplicitNumElems.get(currentFuncName)?.has(arrId)) || ownParamNum;
            let elemT = (localE && localE !== 'long long')
              ? localE
              : (arrId && !ownLocalArr && arrayElementTypes.has(arrId) ? arrayElementTypes.get(arrId)! : '');
            if (elemT === 'long long') elemT = '';
            /**
             * 形参数组的下标读：元素类型常常只登记在**调用点证据**里
             * （`funcParamElemTypes`，由 `longestCommonPrefix(["flower" …])`
             * 这类调用推出 `char*`），`arrayElementTypes` 里没有。
             */
            if (!elemT && arrId && !ownLocalArr) {
              const callE = arrayElemTypeOf(arrId);
              if (callE && callE !== 'long long') elemT = callE;
            }
            /**
             * **`m[k][i]`：映射值是数组**（`push(graph[from] to)`）。
             * `graph[airport][0]` 的元素类型来自 `funcLocalMapArrayElemTypes`
             * （外层函数 / 闭包捕获 / 顶层字面量三处），否则按整数读。
             */
            if (!elemT && expr.object?.type === 'Member' && expr.object.computed
                && expr.object.object?.type === 'Identifier') {
              const mvName = expr.object.object.name;
              elemT = funcLocalMapArrayElemTypes.get(currentFuncName || '')?.get(mvName)
                || (currentClosureOuterFn ? funcLocalMapArrayElemTypes.get(currentClosureOuterFn)?.get(mvName) : '')
                || topMapArrayElemTypes.get(mvName) || '';
            }
            /**
             * **调用点元素证据优先于本函数内的（可能错误的）按用法结论**：
             * `longestCommonPrefix(["flower" …])` 明确给出 `char*` 元素，
             * 但函数体里 `strs[i]` 的下标用法把元素误登记成 `SlArray*`，
             * 于是读成 `.aval`（scn_string_algorithms）。
             */
            if (arrId && currentFuncName) {
              const callE = funcParamElemTypes.get(currentFuncName)?.get(arrId)
                || (currentClosureOuterFn ? funcParamElemTypes.get(currentClosureOuterFn)?.get(arrId) : undefined);
              if (callE && callE !== 'long long') elemT = callE;
            }
            /**
             * **闭包里继承外层函数的数组元素结论**（第六十一轮）：
             * `fn advance(bodies …)` 的 `bodies[ai]`，元素类型登记在外层
             * `nbodyTest` 的 `localArrayElementTypes` 里（`bodies = [b0 …]`）。
             */
            if (!elemT && arrId && currentClosureOuterFn) {
              elemT = funcLocalArrayElemTypes.get(currentClosureOuterFn)?.get(arrId) || '';
            }
            /**
             * **闭包形参：全局按名字的元素证据不可信**（第六十一轮）。
             * `a[root]` 的 `a` 是数组形参时，别的函数里同名二维数组会把
             * `arrayElementTypes['a']` 登记成 `SlArray*`，生成本文件里的
             * `sl_arr_getval(sl_a, i).aval` —— 与已判定的 long long 目标错配
             * （bench_industry_clc 的 siftDown）。
             */
            if (arrId && closureParamElemSuppress && closureParamElemSuppress.has(arrId)) elemT = '';
            /**
             * `this.<f>[k]`：字段数组的元素类型（第六十四轮，`classFieldElemTypes`）。
             */
            if (!elemT) {
              const fld = thisFieldNameOf(expr.object);
              if (fld) elemT = classFieldElemTypes.get(fld) || '';
            }
            if (!elemT && expr.object?.type === 'Member' && expr.object.computed) {
              const outerArrId = expr.object.object?.type === 'Identifier' ? expr.object.object.name : '';
              /* 二维数组内层元素类型（`board[i][j] == "."` 的证据）。 */
              if (outerArrId && twoDInnerElemTypes.has(outerArrId)) elemT = twoDInnerElemTypes.get(outerArrId)!;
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
            /**
             * **闭包元素**（第六十五轮）：数组里存的是 `sl_ptr(堆上的 SlClosure*)`，
             * 读回必须解引用 pval —— 返回 `SlClosureN` 结构体值（与局部闭包变量同型）。
             */
            if (elemT && isClosureType(elemT)) {
              return closureElemAccess(elemT, `sl_arr_getval(${obj}, (int)(${prop}))`);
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
            /** 异构数组：元素是完整 `SlValue`（tag + payload），按原值读出。 */
            if (elemT === 'SlValue') return `sl_arr_getval(${obj}, (int)(${prop}))`;
            return `sl_arr_get(${obj}, ${prop})`;
          }
          let objT = exprType(expr.object);
          /**
           * **对象本身类型未知、但"值类型"证据说它是映射**（第五十九轮）：
           * `visited[node.id]` 里 visited 是函数形参（exprType 退化 long long），
           * 但 `visited[k] = clone` 已把 visited 登记进 `mapValueTypes`。
           * 此时按映射读取并给对象补一次 `(SlMap*)` 转换。
           */
          if (objT !== 'SlMap*' && expr.object?.type === 'Identifier') {
            const onm = expr.object.name;
            const fnv = currentFuncName ? funcLocalMapValueTypes.get(currentFuncName) : undefined;
            if (mapValueTypes.has(onm) || (fnv && fnv.has(onm))) objT = 'SlMap*';
          }
          if (objT === 'SlMap*') {
            const objCast = exprType(expr.object) === 'SlMap*' ? obj : `(SlMap*)(${obj})`;
            /**
             * key 要不要转换，取决于 key 的类型 —— `sl_map_get` 的 key 形参是 `const char*`，
             * 所以**字符串 key 必须原样传**。
             *
             * ⚠️ 原来无条件套 `sl_str_from_int(...)`，于是 `cache["k"]` 生成
             * `sl_str_from_int("k")` —— 把一个 `char*` 传给要 `long long` 的函数，
             * gcc 报 `passing argument 1 of 'sl_str_from_int' makes integer from pointer`。
             * 只有**整数 key**（`m[0]`）才需要 `sl_str_from_int` 转成字符串。
             */
            const keyExpr = mapKeyExpr(expr.property, prop);
            /**
             * 按**值类型**解箱，而不是无条件 `sl_to_int(...)`。
             *
             * 原实现写死 `sl_to_int(sl_map_get(...))`，于是映射里存的是字符串/数组/映射时，
             * 整条读取都被当整数。实测 `cache[key].timestamp`（值是映射）生成
             * `sl_map_get(sl_to_int(sl_map_get(...)), "timestamp", …)`。
             * 值类型来自 `mapValueTypes`（见 `exprType` 的 computed Member 分支）。
             */
            const mvT = exprType(expr);
            const getExpr = `sl_map_get(${objCast}, ${keyExpr}, sl_null())`;
            if (mvT === 'SlValue') return getExpr;
            if (mvT === 'char*') return `(${getExpr}).sval`;
            /**
             * **容器值读取要 retain**（第五十九轮）：映射里存的是共享指针，
             * 直接返回 `.mval` / `.aval` 是**借用**；函数返回这类值时调用方按
             * "自有"释放，宿主映射随后再释放同一对象 → 双重释放
             * （scn_graph_algorithms 的 `return visited[node.id]`，0xC0000374）。
             * 与普通成员读取（`sl_map_retain(sl_map_get(…).mval)`）同口径。
             */
            if (mvT === 'SlArray*') return `sl_arr_retain((${getExpr}).aval)`;
            if (mvT === 'SlMap*') return `sl_map_retain((${getExpr}).mval)`;
            if (mvT === 'double') return `(${getExpr}).dval`;
            return `sl_to_int(${getExpr})`;
          }
          // 字符串下标：`pattern[j]`（参数被调用点推成 char*）→ charAt。
          if (exprType(expr.object) === 'char*') {
            return `sl_str_charAt(${obj}, ${prop})`;
          }
          /* 冲突降级字段：对象静态类型是 SlValue，实际数组在 .aval 里。 */
          if (exprType(expr.object) === 'SlValue') {
            return `sl_to_int(sl_arr_getval((${obj}).aval, ${prop}))`;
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
           * 对象字面量方法闭包（第三十二轮）：`this.X` 是**map 字段读**。
           *
           * 按**静态字段类型**解箱（`this_root = node` 之后 `current = this.root`
           * 必须拿到映射指针）；没有证据时保持位读（`sl_to_int` 保留指针位，
           * `this.root == null` 在 .ival=0 ⇔ NULL 的 union 语义下成立）。
           */
          if (currentClosureSelfMap) {
            const stf = exprType(expr);
            if (stf === 'SlMap*') return `sl_map_retain(sl_map_get(_c->self, "${propName}", sl_null()).mval)`;
            if (stf === 'SlArray*') return `sl_arr_retain(sl_map_get(_c->self, "${propName}", sl_null()).aval)`;
            if (stf === 'char*') return `sl_map_get(_c->self, "${propName}", SL_BOX_STR("")).sval`;
            if (stf === 'double') return `sl_map_get(_c->self, "${propName}", sl_dbl(0)).dval`;
            return `sl_to_int(sl_map_get(_c->self, "${propName}", sl_int(0)))`;
          }
          const currentClsName = currentClassName;
          if (currentClsName && parentHasProperty(classDefs.get(currentClsName)?.superClass, propName)) {
            return `self->_super.${propName}`;
          }
          return `self->${propName}`;
        }
        /**
         * **类名上的静态字段读取**（`Singleton.instance`）→ 全局 `sl_Class_field`
         * （与写路径一致，见 cStmt 的 Assignment 分支）。
         */
        if (expr.object?.type === 'Identifier' && staticFieldClasses.has(expr.object.name)) {
          return `sl_${expr.object.name}_${propName}`;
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
          if (propType === 'SlValue') return `sl_map_get(${obj}, "${propName}", sl_null())`;
          if (propType === 'char*') return `sl_map_get(${obj}, "${propName}", SL_BOX_STR("")).sval`;
          if (propType === 'SlArray*') return `sl_arr_retain(sl_map_get(${obj}, "${propName}", sl_null()).aval)`;
          if (propType === 'SlMap*') return `sl_map_retain(sl_map_get(${obj}, "${propName}", sl_null()).mval)`;
          if (propType === 'double') return `sl_map_get(${obj}, "${propName}", sl_dbl(0)).dval`;
          return `sl_to_int(sl_map_get(${obj}, "${propName}", sl_int(0)))`;
        }
        const objType = exprType(expr.object);
        if (objType === 'SlMap*') {
          const propType = exprType(expr);
          if (propType === 'SlValue') return `sl_map_get(${obj}, "${propName}", sl_null())`;
          if (propType === 'char*') return `sl_map_get(${obj}, "${propName}", SL_BOX_STR("")).sval`;
          if (propType === 'SlArray*') return `sl_arr_retain(sl_map_get(${obj}, "${propName}", sl_null()).aval)`;
          if (propType === 'SlMap*') return `sl_map_retain(sl_map_get(${obj}, "${propName}", sl_null()).mval)`;
          if (propType === 'double') return `sl_map_get(${obj}, "${propName}", sl_dbl(0)).dval`;
          return `sl_to_int(sl_map_get(${obj}, "${propName}", sl_int(0)))`;
        }
        if (objType.startsWith('Sl') && objType.endsWith('*') && objType !== 'SlArray*') {
          const clsName = clsFromCName(objType);
          const cls = classDefs.get(clsName || '');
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
          const arrElemType0 = exprType(expr);
          /* 闭包形参的全局元素证据在生成期同样不可信（见闭包体生成处的说明）。 */
          const arrElemType = (closureParamElemSuppress && expr.object?.type === 'Identifier'
            && closureParamElemSuppress.has(expr.object.name)) ? 'long long' : arrElemType0;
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
        const objIsSlValue = !!(expr.object && !fallbackFieldT && !fieldArrayNameHints.has(propName)
          && exprType(expr.object) === 'SlValue'
          && !(expr.object.type === 'Identifier' && expr.object.name === 'this')
          && expr.object.type !== 'ThisExpression');
        const propT0 = (!fallbackFieldT && expr.object && propName) ? exprType(expr) : '';
        const effT = objIsSlValue
          ? 'SlValue'
          : ((fallbackFieldT && fallbackFieldT !== 'long long')
            ? fallbackFieldT
            : (propT0 === 'SlArray*' || propT0 === 'SlMap*' || propT0 === 'double' || propT0 === 'SlValue') ? propT0
            : '');
        if (effT) {
          const mapObj = mapObjectForField(expr.object, propName);
          if (effT === 'SlValue') return `sl_map_get(${mapObj}, "${propName}", sl_null())`;
          if (effT === 'char*') return `sl_map_get(${mapObj}, "${propName}", SL_BOX_STR("")).sval`;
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
            return `sl_map_get(${mapObj}, "${propName}", SL_BOX_STR("")).sval`;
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
        /* 动态值（闭包混合返回）按运行时 tag 求真值。 */
        const lDyn = exprType(expr.left) === 'SlValue';
        const rDyn = exprType(expr.right) === 'SlValue';
        if (lDyn || rDyn) {
          return `${lDyn ? `sl_to_bool(${leftRaw})` : left} ${op} ${rDyn ? `sl_to_bool(${rightRaw})` : right}`;
        }
        return `${left} ${op} ${right}`;
      }
      case 'ConditionalExpr':
      case 'Conditional':
      case 'TernaryExpr':
        return `(${condExpr(expr.condition || expr.test)} ? ${cExpr(expr.consequent || expr.then)} : ${cExpr(expr.alternate || expr.else)})`;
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
            const computedEntry = entry.kind === 'computed';
            const key = typeof entry.key === 'string' ? entry.key : (entry.key?.name || '');
            /**
             * **计算键 `{[k]: "val"}`**：`entry.key` 是表达式，不能把标识符名
             * 当成字面量键（原先生成 `sl_map_set(obj, "k", …)`，取值恒为 null）。
             * 数字键经 `mapKeyExpr` 转字符串，`sl_map_set` 会自行 strdup。
             */
            const keyCode = computedEntry ? mapKeyExpr(entry.key, cExpr(entry.key)) : `"${key}"`;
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
                  val = `sl_map_get(${cExpr(valExpr.object)}, "${propNm}", SL_BOX_STR("")).sval`;
                  vt = 'char*';
                }
              } else if (valExpr.type === 'Identifier') {
                vt = 'char*';
              }
            }
            /**
             * **方法值装箱**（第三十七轮）：闭包存 map 的表示 = `sl_ptr(heap SlClosure*)`。
             * 同时按字段名登记 arity，供调用点取回并按 ABI 调用。
             */
            if (isFnLiteral(valExpr)) {
              const pc = (valExpr.params || []).length;
              if (!mapClosureMethodArity.has(key)) mapClosureMethodArity.set(key, pc);
              /* 返回标签：调用点据此判断要不要 `sl_closure_val` 解码动态返回。 */
              if (!mapClosureMethodRetTag.has(key)) {
                mapClosureMethodRetTag.set(key, closureRetTag(computeClosureTypes(valExpr).retType));
              }
              lines.push(`   sl_map_set(${objId}, ${keyCode}, ${boxClosurePtr(val, closureTypeForParams(pc))});`);
            } else if (isClosureType(vt)) {
              /**
               * **字段值是已有闭包**（第六十二轮）：`{next: next}` / `{c: counter()}`。
               * 值已经是 `SlClosure*` 结构体（局部闭包变量或函数返回的闭包），
               * 必须和函数字面量一样装箱成堆上的 `SlClosure*`（`sl_ptr`）；
               * 否则会生成 `sl_int(<SlClosure>)`（gcc: cannot cast struct to long long），
               * 调用点取回 `.pval` 也就无从谈起。
               * arity 只能从类型拿到下界（`SlClosure` = 0 或 1），调用点再按实参抬高。
               */
              if (!mapClosureMethodArity.has(key)) mapClosureMethodArity.set(key, closureArityOfType(vt));
              lines.push(`   sl_map_set(${objId}, ${keyCode}, ${boxClosurePtr(val, vt)});`);
            } else if (valExpr && (valExpr.type === 'NullLiteral' || valExpr.type === 'Null')) {
              /**
               * **`null` 字段必须存成 `SL_NULL`**（第七十九轮）：存成 `SL_BOX_INT(0)`
               * 时，`while node.next != null` 走的是 `(sl_map_get(…)).type != SL_NULL`
               * —— `SL_INT` 不等于 `SL_NULL`，于是把“空”当成节点继续取 `.mval`，
               * 得到 NULL 再传给 `sl_map_get`（scn_linked_list 0xC0000005）。
               */
              lines.push(`   sl_map_set(${objId}, ${keyCode}, sl_null());`);
            } else {
              lines.push(`   sl_map_set(${objId}, ${keyCode}, ${boxValExpr(vt, val)});`);
            }
          }
        }
        lines.push(`   ${objId}; })`);
        return lines.join('\n');
      }
      case 'BinaryExpr':
      case 'Binary':
      case 'BinaryOp': {
        const op = expr.operator === '==' ? '==' : expr.operator === '!=' ? '!=' : expr.operator;
        const dynCmp = dynamicCompareExpr(expr, op);
        if (dynCmp) return dynCmp;
        /**
         * **C 运算符优先级（高→低）**，必须与 C 一致，否则括号会漏：
         * `(n & (1 << i)) != 0` 曾生成 `sl_n & 1 << i != 0` —— C 里 `!=` 比 `&`
         * 先结合，语义变成 `n & ((1<<i) != 0)`（scn_hell_suite_2 的 bitCount 32）。
         */
        const cPrec: Record<string, number> = {
          '*': 12, '/': 12, '%': 12,
          '+': 11, '-': 11,
          '<<': 10, '>>': 10, '>>>': 10,
          '<': 9, '>': 9, '<=': 9, '>=': 9,
          '==': 8, '!=': 8, '===': 8, '!==': 8,
          '&': 7, '^': 6, '|': 5,
          '&&': 4, '||': 3,
        };
        const parentPrec = cPrec[op] ?? 0;
        const needParens = (child: any, isRight: boolean) => {
          if (!child || (child.type !== 'Binary' && child.type !== 'BinaryOp' && child.type !== 'BinaryExpr')) return false;
          const childOp = child.operator;
          const childPrec = cPrec[childOp] ?? 0;
          if (childPrec < parentPrec) return true;
          if (childPrec === parentPrec && isRight && ['-', '/', '%', '<<', '>>', '>>>'].includes(op)) return true;
          return false;
        };
        const leftRaw = cExpr(expr.left);
        const rightRaw = cExpr(expr.right);
        const left = needParens(expr.left, false) ? `(${leftRaw})` : leftRaw;
        const right = needParens(expr.right, true) ? `(${rightRaw})` : rightRaw;
        const lt = exprType(expr.left);
        const rt = exprType(expr.right);
        /* 动态值的逻辑组合：按运行时 tag 求真值（`SlValue || SlValue` 不是 C 标量）。 */
        if ((lt === 'SlValue' || rt === 'SlValue') && (op === '&&' || op === '||')) {
          const b = (t: string, code: string) => t === 'SlValue' ? `sl_to_bool(${code})` : code;
          return `${b(lt, left)} ${op} ${b(rt, right)}`;
        }
        /**
         * **动态值算术**：任一侧是 `SlValue`（异构数组元素 / 混合返回闭包）时，
         * 交给运行时的 `sl_v_*`（保持字符串/数字的动态语义）。
         */
        if ((lt === 'SlValue' || rt === 'SlValue') && op !== '&&' && op !== '||') {
          const convDyn = (t: string, code: string): string => {
            if (t === 'SlValue') return code;
            if (t === 'char*') return `SL_BOX_STR(${code})`;
            if (t === 'SlMap*') return `SL_BOX_MAP(${code})`;
            if (t === 'SlArray*') return `SL_BOX_ARR(${code})`;
            if (t === 'double') return `SL_BOX_DBL(${code})`;
            if (t === 'bool') return `SL_BOX_BOOL(${code})`;
            return `SL_BOX_INT((long long)(${code}))`;
          };
          const dl = convDyn(lt, leftRaw);
          const dr = convDyn(rt, rightRaw);
          const vmap: Record<string, string> = {
            '+': 'sl_v_add', '-': 'sl_v_sub', '*': 'sl_v_mul', '/': 'sl_v_div', '%': 'sl_v_mod',
            '&': 'sl_v_bitAnd', '|': 'sl_v_bitOr', '^': 'sl_v_bitXor',
            '<<': 'sl_v_shl', '>>': 'sl_v_shr', '>>>': 'sl_v_ushr',
          };
          if (vmap[op]) return `${vmap[op]}(${dl}, ${dr})`;
          const cmpmap: Record<string, string> = { '<': 'sl_v_lt', '>': 'sl_v_gt', '<=': 'sl_v_le', '>=': 'sl_v_ge' };
          if (cmpmap[op]) return `sl_to_bool(${cmpmap[op]}(${dl}, ${dr}))`;
          /* 动态值相等：`k == pivotIndex`（Closure 混合返回/异构数组元素）。 */
          if (op === '==' || op === '===' || op === '!=' || op === '!==') {
            const neg = op === '!=' || op === '!==' ? ' == 0' : '';
            return `sl_value_eq(${dl}, ${dr})${neg}`;
          }
        }
        if (op === '&&') return `${left} && ${right}`;
        if (op === '||') return `${left} || ${right}`;
        /**
         * **非 `+` 运算里的字符串按数值参与**（第六十一轮）。
         *
         * 解释器：`charAt(s i) - 48` 是 1-48；C 里 `char* - 48` 是指针算术，
         * 生成代码编译报错或得垃圾值（scn_decode_string 3 条）。
         * `+` 有专门的拼接分支，`==`/`!=` 有宽松相等分支，这里只兜其余运算符。
         */
        let leftN = left;
        let rightN = right;
        if ((lt === 'char*' || rt === 'char*') && op !== '+' && op !== '==' && op !== '!=') {
          /**
           * `charAt` 返回**单字符字符串**，解释器算术时取字符码
           * （`"3" - 48 == 3`）；其它 `char*` 仍按数字串 atoll。
           * 之前一律 atoll，`charAt(...) - 48` 得到 `-45`（scn_decode_string）。
           */
          if (lt === 'char*') leftN = isCharOperand(expr.left) ? `sl_char_code(${left})` : `sl_toNumber(${left})`;
          if (rt === 'char*') rightN = isCharOperand(expr.right) ? `sl_char_code(${right})` : `sl_toNumber(${right})`;
        }
        if (op === '%') {
          /* 零除数必须抛 Division by zero（解释器 / VM 同口径），不能交给 C 的 UB。 */
          if (lt === 'double' || rt === 'double') return `sl_mod_dbl(${leftN}, ${rightN})`;
          return `sl_mod_i64(${leftN}, ${rightN})`;
        }
        /**
         * **`/` 走浮点除法**（第五十六轮，与 VM 的 `sl_to_dbl(a) / sl_to_dbl(b)` 一致）：
         * 两个整数也生成 `(double)(…) / (double)(…)`，经 `sl_div_dbl` 检查零除数。
         * 字符串操作数不在此列（VM 会得 NaN，这里保持原样交给后续诊断）。
         */
        if (op === '/' && lt !== 'char*' && rt !== 'char*') {
          return `sl_div_dbl((double)(${left}), (double)(${right}))`;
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
          /**
           * 单元素数组的构造参数顺序（第六十二轮）：`sl_arr_from_ints` 的签名是
           * `(long long* vals, int count)`，原先写成 `(1, (long long)v)` 把计数当
           * 指针、把值当计数，gcc 报 `makes pointer from integer`（scn_union_find
           * 的 `[x] + emails`）。`sl_arr_from_doubles/strs` 在运行时里根本不存在，
           * 一并改成 `sl_arr_from` 的装箱版本。
           */
          if (lt === 'SlArray*' && rt === 'long long') return `sl_arr_concat(${left}, sl_arr_from_ints((long long[]){${right}}, 1))`;
          if (lt === 'SlArray*' && rt === 'double') return `sl_arr_concat(${left}, sl_arr_from((SlValue[]){sl_dbl(${right})}, 1))`;
          if (rt === 'SlArray*' && lt === 'long long') return `sl_arr_concat(sl_arr_from_ints((long long[]){${left}}, 1), ${right})`;
          if (rt === 'SlArray*' && lt === 'double') return `sl_arr_concat(sl_arr_from((SlValue[]){sl_dbl(${left})}, 1), ${right})`;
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
          /**
           * `x == null` / `x != null`：映射取值按**值的类型**判空，而不是"数值是否为 0"。
           * 见 `mapValueGet` 的说明（`scn_window_advanced` 的死循环）。
           */
          const isNullLit = (e: any) => !!e && (e.type === 'NullLiteral' || e.type === 'Null'
            || (e.type === 'Literal' && e.value === null));
          if (isNullLit(expr.left) !== isNullLit(expr.right)) {
            const other = isNullLit(expr.left) ? expr.right : expr.left;
            const g = mapValueGet(other);
            if (g) return `((${g}).type ${op} SL_NULL)`;
            /**
             * **闭包与 null 比较**：闭包是结构体（`SlClosure{fn ctx}`），不能直接跟
             * 整数/指针比（`invalid operands to binary !=`）。判空看 `.fn`。
             * 实测 `for cb in callbacks { if cb != null { cb(data) } }`
             * （scn_observer_pattern）。
             */
            const otherT = exprType(other);
            if (isClosureType(otherT)) {
              const n = closureArityOfType(otherT);
              const fnField = n <= 1 ? 'fn' : `fn${n}`;
              return `((${cExpr(other)}).${fnField} ${op} NULL)`;
            }
          }
          /**
           * **闭包与闭包比较**（第七十九轮）：两者都是结构体，C 不允许直接 `!=`。
           * `if s != callback`（scn_observable_pattern 退订）按**函数指针 + ctx**
           * 的同一性比较 —— 解释器里闭包是引用值，同址即相等。
           */
          {
            const lT = exprType(expr.left);
            const rT = exprType(expr.right);
            if (isClosureType(lT) && isClosureType(rT)) {
              const n = Math.max(closureArityOfType(lT), closureArityOfType(rT));
              const fnField = n <= 1 ? 'fn' : `fn${n}`;
              const eq = `((${left}).${fnField} ${op === '==' ? '==' : '!='} (${right}).${fnField})`;
              return op === '!=' ? `(${eq} || (${left}).ctx != (${right}).ctx)` : `(!${eq} && (${left}).ctx == (${right}).ctx)`;
            }
          }
          /**
           * **与布尔字面量比较**：`node.end == true` 里 `node.end` 是无证据的
           * 映射字段（默认按 `char*`），会生成 `sl_str_eq("1", sl_to_str(...))`
           * —— 存成 `SL_BOOL` 时是 `"true"`，恒假；存成 INT 时恰好为真。
           * 统一按运行时真值比较（scn_hell_suite_4 的 trie.search）。
           */
          {
            const isBoolLit = (x: any) => !!x && (x.type === 'BooleanLiteral' || x.type === 'Boolean');
            if (isBoolLit(expr.left) !== isBoolLit(expr.right)) {
              const lit = isBoolLit(expr.left) ? expr.left : expr.right;
              const other = isBoolLit(expr.left) ? expr.right : expr.left;
              /* 只处理**映射字段读**（无静态证据的那一类）；数组元素等仍走原路径。 */
              const dyn = mapValueGet(other);
              if (dyn) {
                const want = lit.value ? '1' : '0';
                return `(sl_to_bool(${dyn}) ${op === '==' ? '==' : '!='} ${want})`;
              }
            }
          }
          const lc = argTypeConf(expr.left);
          const rc = argTypeConf(expr.right);
          /**
           * **数组元素与字符串字面量比较**：`notifications[0] == "1:A"`。
           * 元素类型未登记时左值落到 `sl_arr_get(...)`（整数），与字符串比较
           * 恒假（scn_observer_pattern 的断言全部失败）。按字符串元素读取。
           */
          {
            const isStrLit = (x: any) => !!x && (x.type === 'StringLiteral' || x.type === 'TextLiteral');
            const elemStrOf = (e: any): string | null => {
              if (e?.type === 'Member' && e.computed && e.object && exprType(e.object) === 'SlArray*') {
                return `sl_arr_getval(${cExpr(e.object)}, (int)(${cExpr(e.property)})).sval`;
              }
              return null;
            };
            if (isStrLit(expr.right)) {
              const le = elemStrOf(expr.left);
              if (le) return `${eqFn}(${le}, ${right})`;
            }
            if (isStrLit(expr.left)) {
              const re = elemStrOf(expr.right);
              if (re) return `${eqFn}(${left}, ${re})`;
            }
          }
          /**
           * 另一侧是**无证据的映射字段**时，取它的动态字符串形式（见
           * `unknownMapFieldStr`）。否则会拿整数当指针去 strcmp ——
           * 实测 `counts.a == 2`（`scn_string_advanced`）0xC0000005。
           */
          const dL = unknownMapFieldStr(expr.left);
          const dR = unknownMapFieldStr(expr.right);
          if (lc.conf === 'strong' && lc.t === 'long long' && rt === 'char*') {
            return `${eqFn}(sl_str_from_int(${left}), ${dR || right})`;
          }
          if (rc.conf === 'strong' && rc.t === 'long long' && lt === 'char*') {
            return `${eqFn}(sl_str_from_int(${right}), ${dL || left})`;
          }
          if (lc.conf === 'strong' && lc.t === 'double' && rt === 'char*') {
            return `${eqFn}(sl_dtoa(${left}), ${dR || right})`;
          }
          if (rc.conf === 'strong' && rc.t === 'double' && lt === 'char*') {
            return `${eqFn}(sl_dtoa(${right}), ${dL || left})`;
          }
          if (dL && dR) return `${eqFn}(${dL}, ${dR})`;
        }
        /**
         * **位运算的操作数必须先转成整数**（JS 语义：`&`/`|`/`^`/`<<`/`>>` 走 ToInt32）。
         *
         * `life * 255 / maxLife` 是浮点 —— CLC 的 `/` 一律生成 `sl_div_dbl`（见上），
         * 结果直接参与 `|` 时 gcc 报
         * `invalid operands to binary | (have 'long long' and 'double')`。
         * 实测 raiden_win32.seed 现场重编必死在这条（签入的 exe 是旧编译器产物，
         * 所以"签入能跑、重编不能"）。
         */
        if ((op === '&' || op === '|' || op === '^' || op === '<<' || op === '>>')
            && (lt === 'double' || rt === 'double')) {
          return `((long long)(${leftN}) ${op} (long long)(${rightN}))`;
        }
        return `${leftN} ${op} ${rightN}`;
      }
      case 'UnaryExpr':
      case 'Unary':
        if (expr.operator === 'not' || expr.operator === '!') return `!(${cExpr(expr.operand)})`;
        /* 动态值（冲突降级字段 / 动态局部量）不能做 C 的一元负号：用运行时按 tag 取负。 */
        if (expr.operator === '-' && exprType(expr.operand) === 'SlValue') {
          return `sl_v_neg(${cExpr(expr.operand)})`;
        }
        /* 静态非数值取负：解释器给 NaN（`-"x"`），C 对指针取负编不过。 */
        if (expr.operator === '-') {
          const ot = exprType(expr.operand);
          if (ot === 'char*' || ot === 'SlArray*' || ot === 'SlMap*'
              || (ot.startsWith('Sl') && ot.endsWith('*') && !isClosureType(ot))) {
            return 'NAN';
          }
        }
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
      case 'Yield':
      case 'YieldExpression': {
        const yv = expr.value;
        const yCode = yv ? boxToSlValue(cExpr(yv), exprType(yv)) : 'sl_null()';
        return `(sl_coro_yield(${yCode}), sl_null())`;
      }
      case 'Await': {
        const inner = expr.expression;
        return `sl_await(${boxToSlValue(cExpr(inner), exprType(inner))})`;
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
        /**
         * **`promise(executor)` 的 executor 形参是回调**：必须在通用实参编译之前处理，
         * 否则 executor 里"只保存、不调用"的 `resolve/reject` 会被推成 `long long`，
         * 后续 `saved = resolve` / `saved(42)` 生成非法 C（且通用编译还会多产一份闭包）。
         * 这里按 `SlClosure` 提示编译一次 executor。
         */
        if (calleeObj?.type === 'Identifier' && calleeObj.name === 'promise'
            && !userFuncNames.has('promise') && !isClosureVarName('promise')) {
          const n0 = (expr.arguments || expr.args || [])[0];
          const isLit = !!n0 && (n0.type === 'ArrowFunction' || n0.type === 'Arrow' || n0.type === 'Function');
          if (isLit && (n0.params || []).length >= 1) {
            const ct = closureTypeForParams((n0.params || []).length);
            const tmp = `_pcb${++_tempIdCounter}`;
            const code = compileClosure(n0, false, ['SlClosure', 'SlClosure']);
            return `({ ${ct} ${tmp} = ${code}; sl_promise_create_cb((const void*)&${tmp}); })`;
          }
        }
        const args = (expr.arguments || expr.args || []).map((a: any) => cExpr(a));
        const name = typeof calleeName === 'string' ? calleeName : (calleeName.name || 'unknown');
        /**
         * **协程工厂调用**：`c = counter()` → `sl_coro_make(__coro_wrap_counter, …)`。
         * 包装器是统一 ABI `SlValue(SlValue, SlValue*, int)`，由运行时在 fiber 里调用。
         */
        if (calleeObj?.type === 'Identifier' && coroFns.has(name)) {
          /* 实参按各自静态类型装箱成 SlValue（`greet("World")` 不能塞裸 char*）。 */
          const rawNodes = (expr.arguments || expr.args || []);
          const boxedArgs = args.map((a: string, i: number) => {
            const n = rawNodes[i];
            return boxToSlValue(a, n ? exprType(n) : 'long long');
          });
          const list = boxedArgs.length > 0
            ? `(SlValue[]){ ${boxedArgs.join(', ')} }`
            : `(SlValue[]){ sl_null() }`;
          return `sl_coro_make(__coro_wrap_${cFuncName(name)}, ${list}, ${boxedArgs.length})`;
        }
        /**
         * **映射/数组里存的闭包值直接调用**：`this.registry[type]()`。
         *
         * 下标成员没有被调方法名，旧逻辑落到 `sl_unknown(...)`（未定义符号）。
         * 值以 `sl_ptr(<堆上的 SlClosureN>)` 装箱，这里解箱后按**实参个数**分派。
         */
        if (calleeObj?.type === 'Member' && calleeObj.computed) {
          const objCode = cExpr(calleeObj.object);
          const keyCode = cExpr(calleeObj.property);
          const oT = exprType(calleeObj.object);
          const valCode = oT === 'SlArray*'
            ? `sl_arr_getval(${objCode}, (int)(${keyCode}))`
            : `sl_map_get(${objCode}, ${keyCode}, sl_null())`;
          const id = ++_tempIdCounter;
          const n = args.length;
          const clT = n >= 8 ? 'SlClosure8' : (n <= 1 ? 'SlClosure' : `SlClosure${n}`);
          const clExpr = `(*(${clT}*)({ SlValue _fv${id} = ${valCode}; _fv${id}.pval; }))`;
          /** 闭包 ABI 的形参统一是 `long long`：指针实参要显式转型（第七十九轮）。 */
          const rawArgNodes = expr.arguments || expr.args || [];
          const castArgA = (x: string, i: number): string => {
            const node = rawArgNodes[i];
            const at = node ? exprType(node) : 'long long';
            return closureArgBox(x, at);
          };
          const cargsA = args.map(castArgA);
          if (n === 0) return `sl_closure_call0(${clExpr})`;
          const nArgs = Math.min(n, 8);
          return `sl_closure_call${nArgs}(${clExpr}${cargsA.slice(0, 8).map((x: string) => `, ${x}`).join('')})`;
        }
        /**
         * **链式间接调用 `f(x)(y)`**（柯里化 / 高阶调用）。
         *
         * 此前 `clc_boundary` 直接拒绝这类写法（声称会生成 `sl_unknown`）。
         * 内层调用的结果是一个闭包值，这里用 GNU 语句表达式落临时变量后
         * 走 `sl_closure_callN`。按内层表达式的静态形态分三种：
         *   - 闭包结构体（普通函数 `return fn(b){…}`）→ 直接按值调用；
         *   - `SlValue`（闭包变量的调用，`rtag` 已解码）→ `.pval` 解箱；
         *   - 其余 `long long`（闭包 ABI 返回的 boxed 指针）→ 按指针解箱。
         */
        if (calleeObj?.type === 'Call' || calleeObj?.type === 'FunctionCall') {
          const innerCode = cExpr(calleeObj);
          const innerT = exprType(calleeObj);
          const rawArgNodes = expr.arguments || expr.args || [];
          const cargs = args.map((a: string, i: number) => {
            const argNode = rawArgNodes[i];
            return closureArgBox(a, argNode ? exprType(argNode) : 'long long');
          });
          const nArgs = Math.min(cargs.length, 8);
          const structT = isClosureType(innerT)
            ? innerT
            : (nArgs >= 2 ? `SlClosure${nArgs}` : 'SlClosure');
          const id = ++_tempIdCounter;
          const invoke = (clv: string): string => {
            const callArgs = cargs.slice(0, 8).map((x: string) => `, ${x}`).join('');
            if (nArgs === 0) return `sl_closure_call0(${clv})`;
            return `sl_closure_call${nArgs}(${clv}${callArgs})`;
          };
          if (isClosureType(innerT)) {
            return `({ ${structT} _fc${id} = ${innerCode}; ${invoke(`_fc${id}`)}; })`;
          }
          if (innerT === 'SlValue') {
            return `({ SlValue _fv${id} = ${innerCode}; ${structT}* _fp${id} = (${structT}*)(uintptr_t)_fv${id}.pval; ${invoke(`(*_fp${id})`)}; })`;
          }
          return `({ long long _fr${id} = ${innerCode}; ${structT} _fc${id} = _fr${id} ? *(${structT}*)(intptr_t)_fr${id} : (${structT}){0}; ${invoke(`_fc${id}`)}; })`;
        }
        /**
         * **闭包变量调用优先于内置表**（JS 遮蔽语义）——必须在任何内置 if 链
         * 之前判定，否则同名内置抢走调用（union_find 实测：`find = fn(x){...}`
         * 的 `find(x)` 落到 `sl_arr_find(sl_i, undefined)`）。
         */
        if (calleeObj?.type === 'Identifier' && isClosureVarName(name)) {
          return genClosureCall(name, expr, args);
        }
        /**
         * **动态值里存的闭包直接调用**（`step1 = curriedAdd(1)` 之后 `step1(2)`）：
         * `step1` 的静态类型是 `SlValue`（闭包未知返回），按运行时 tag 解箱后
         * 走 `sl_closure_callN`，否则生成 `sl_step1(2)`（called object is not a function）。
         */
        if (calleeObj?.type === 'Identifier' && exprType(calleeObj) === 'SlValue') {
          const rawArgNodes = expr.arguments || expr.args || [];
          const cargs = args.map((a: string, i: number) => {
            const node = rawArgNodes[i];
            return closureArgBox(a, node ? exprType(node) : 'long long');
          });
          const id = ++_tempIdCounter;
          const n = Math.min(cargs.length, 8);
          const clT = n >= 2 ? `SlClosure${n}` : 'SlClosure';
          const clExpr = `(*(${clT}*)(uintptr_t)({ SlValue _fv${id} = sl_${name}; _fv${id}.pval; }))`;
          const call = n === 0
            ? `sl_closure_call0(${clExpr})`
            : `sl_closure_call${n}(${clExpr}${cargs.slice(0, 8).map((x: string) => `, ${x}`).join('')})`;
          return `sl_closure_val(${call}, ${clExpr}.rtag)`;
        }
        /**
         * **用户函数优先于同名内置**：`fn parseInt(str)` 定义后，`parseInt(x)`
         * 必须调用用户实现而不是降级成 `atoll(x)`（scn_result_type：冒充
         * SlMap* 的整数指针进 `sl_map_get` → 0xC0000005）。闭包变量遮蔽
         * 已在上面处理，这里只认真正登记过的用户函数名。
         */
        if (calleeObj?.type === 'Identifier' && userFuncNames.has(name)) {
          /**
           * **异步函数调用 → Fiber 任务**：调用点生成
           * `sl_async_spawn(__async_wrap_f, (SlValue[]){…}, n)`；任务立即执行到
           * 第一个真正 pending 的 `await`，然后返回 promise（与解释器一致）。
           */
          if (asyncFns.has(name)) {
            const rawNodes = (expr.arguments || expr.args || []) as any[];
            const boxedArgs = args.map((a: string, i: number) =>
              boxToSlValue(a, rawNodes[i] ? exprType(rawNodes[i]) : 'long long'));
            const list = boxedArgs.length > 0
              ? `(SlValue[]){ ${boxedArgs.join(', ')} }`
              : `(SlValue[]){ sl_null() }`;
            return `sl_async_spawn(__async_wrap_${cFuncName(name)}, ${list}, ${boxedArgs.length})`;
          }
          return emitDirectCall(name, expr, args);
        }
        if (calleeObj?.type === 'Member') {
          const methodProp = typeof calleeObj.property === 'string' ? calleeObj.property : (calleeObj.property?.name || '');
          /* `coroutine.resume/done/status/running(c)` → 运行时协程接口。 */
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'coroutine') {
            const a0 = args[0] || 'sl_null()';
            if (methodProp === 'resume') return `sl_coro_resume(${a0})`;
            if (methodProp === 'done') return `sl_coro_done(${a0})`;
            if (methodProp === 'status') return `sl_coro_status(${a0})`;
            if (methodProp === 'running') return `sl_coro_running(${a0})`;
          }
          /* `Promise.resolve/reject/all/race(...)` → 运行时 Promise 接口；用户自定义 `class Promise` 优先。 */
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'Promise'
              && !classDefs.has('Promise')) {
            const rawNodes = expr.arguments || expr.args || [];
            const boxed = (i: number) => {
              const n = rawNodes[i];
              const code = args[i] ?? 'sl_null()';
              return boxToSlValue(code, n ? exprType(n) : 'long long');
            };
            if (methodProp === 'resolve') return `sl_promise_resolve(${boxed(0)})`;
            if (methodProp === 'reject') return `sl_promise_reject(${boxed(0)})`;
            if (methodProp === 'all' || methodProp === 'race') {
              const n0 = rawNodes[0];
              if (n0 && (n0.type === 'ArrayLiteral' || n0.type === 'Array')) {
                const elems = (n0.elements || n0.items || []);
                const vals = elems.map((e: any) => boxToSlValue(cExpr(e), exprType(e)));
                const list = vals.length > 0 ? `(SlValue[]){ ${vals.join(', ')} }` : `(SlValue[]){ sl_null() }`;
                return methodProp === 'all'
                  ? `sl_promise_all_vals(${list}, ${vals.length})`
                  : `sl_promise_race_vals(${list}, ${vals.length})`;
              }
              return methodProp === 'all'
                ? `sl_promise_all_arr(${cExpr(n0)})`
                : `sl_promise_race_arr(${cExpr(n0)})`;
            }
          }
          /**
           * **`.then` / `.catch`（Promise 方法）**：接收者静态类型是 `SlValue`
           * （`await f()` / `Promise.resolve(...)` / 动态值）时生成运行时 Promise
           * 接口。用户类 / 对象字面量的同名方法（静态 `SlXxx*` / `SlMap*`）不走这里。
           */
          if ((methodProp === 'then' || methodProp === 'catch') && exprType(calleeObj.object) === 'SlValue') {
            const recvCode = cExpr(calleeObj.object);
            const rawNodes = (expr.arguments || expr.args || []);
            const isNullish = (n: any) => !!n && (n.type === 'NullLiteral' || n.type === 'Null');
            const isClosArg = (n: any) => !!n && !isNullish(n)
              && ((n.type === 'ArrowFunction' || n.type === 'Arrow' || n.type === 'Function')
                  || isClosureType(exprType(n)));
            /**
             * 闭包临时量必须与**调用在同一个语句表达式**里：只把 `&_pcb` 当实参，
             * 临时量在实参求值结束时已离开作用域，-O3 下会读到被复用的栈槽
             * （实测 0xC0000005）。
             */
            const cbDecls: string[] = [];
            const cbPtr = (i: number): string => {
              const n = rawNodes[i];
              if (!isClosArg(n)) return '(const void*)0';
              const ct = closureValueCType(n);
              const tmp = `_pcb${++_tempIdCounter}`;
              cbDecls.push(`${ct} ${tmp} = ${args[i]};`);
              return `(const void*)&${tmp}`;
            };
            const cbVal = (i: number): string => {
              const n = rawNodes[i];
              return boxToSlValue(args[i] || 'sl_null()', n ? exprType(n) : 'long long');
            };
            let call: string;
            if (methodProp === 'catch') {
              const n0 = rawNodes[0];
              if (!n0 || isNullish(n0)) {
                call = `sl_promise_catch_cb(${recvCode}, (const void*)0)`;
              } else if (isClosArg(n0)) {
                call = `sl_promise_catch_cb(${recvCode}, ${cbPtr(0)})`;
              } else {
                call = `sl_promise_catch_val(${recvCode}, ${cbVal(0)})`;
              }
            } else {
              const n0 = rawNodes[0];
              const n1 = rawNodes[1];
              const fClos = isClosArg(n0);
              const rClos = isClosArg(n1);
              const hasRej = !!n1 && !isNullish(n1);
              if ((!n0 || isNullish(n0) || fClos) && (!n1 || isNullish(n1) || rClos)) {
                call = `sl_promise_then_cb(${recvCode}, ${(!n0 || isNullish(n0)) ? '(const void*)0' : cbPtr(0)}, ${hasRej ? 1 : 0}, ${hasRej && rClos ? cbPtr(1) : '(const void*)0'})`;
              } else {
                call = `sl_promise_then_val(${recvCode}, ${(!n0 || isNullish(n0)) ? 'sl_null()' : cbVal(0)}, ${(!n1 || isNullish(n1)) ? 'sl_null()' : cbVal(1)})`;
              }
            }
            return cbDecls.length ? `({ ${cbDecls.join(' ')} ${call}; })` : call;
          }
          let objExpr = cExpr(calleeObj.object);
          /**
           * **链式调用返回值按映射接收**（第五十九轮）：`obj.add(10).sub(2)` ——
           * 方法闭包返回 `this`，C 里闭包调用的返回值是 `long long`（位模式），
           * 直接当 `sl_map_get` 的接收者会报 `makes pointer from integer`。
           * 只对"接收者是另一个对象字面量方法闭包调用"补 `(SlMap*)` 转型
           * （这些方法的返回值就是 self）。
           */
          {
            const inner = calleeObj.object;
            if ((inner?.type === 'Call' || inner?.type === 'FunctionCall')
                && inner.callee?.type === 'Member') {
              const ip = typeof inner.callee.property === 'string'
                ? inner.callee.property : (inner.callee.property?.name || '');
              if (ip && mapClosureMethodArity.has(ip) && exprType(inner) !== 'SlMap*') {
                objExpr = `(SlMap*)(${objExpr})`;
              }
            }
          }
          const objName = calleeObj.object?.name || '';
          /**
           * **对象字面量方法调用**（第三十七轮）：`obj.add(5)` 的 `add` 是
           * 对象字面量里的闭包字段（arity 已在生成字面量时登记）。取回：
           * `sl_map_get(obj, "add", …).pval` 是堆上的 `SlClosure*`，
           * 解引用后按 arity 走 `sl_closure_callN`（`this` 已由 selfMapMode 绑定）。
           * 须在内置方法分派之前：`get`/`add` 等与内置重名。
           */
          {
            const mArity = mapClosureMethodArity.get(methodProp);
            /**
             * **成员值本身就是闭包**（第六十二轮）：字段可能是 `{next: next}` /
             * `{c: counter()}` 这种"已有闭包"（不是函数字面量，因此没被
             * `mapClosureMethodArity` 登记）。`exprType(成员)` 已能给出
             * `SlClosure…`，据此直接按 map 里的 `SlClosure*` 调用。
             */
            const memClosureT0 = exprType(calleeObj);
            const objT0 = exprType(calleeObj.object);
            const cls0 = (typeof objT0 === 'string' && objT0.startsWith('Sl') && objT0.endsWith('*'))
              ? classDefs.get(clsFromCName(objT0) || '') : undefined;
            const fieldT0 = cls0 ? cls0.properties.get(methodProp) : undefined;
            const memClosureT = fieldT0 || memClosureT0;
            const fromClosureType = mArity === undefined && isClosureType(memClosureT);
            if (mArity !== undefined || fromClosureType) {
              const declArity = mArity !== undefined ? mArity : closureArityOfType(memClosureT);
              /** `SlClosure` 同时覆盖 0/1 参，按实参个数抬高调用个数；≥2 参结构体是精确的。 */
              const callArity = declArity <= 1
                ? Math.min(Math.max(declArity, args.length), 8)
                : Math.min(declArity, 8);
              const cAbi = declArity <= 1 ? 'SlClosure' : closureTypeForParams(declArity);
              const pv = (cls0 && fieldT0)
                ? `(&(${objExpr}->${methodProp}))`
                : `(sl_map_get(${objExpr}, "${methodProp}", sl_null()).pval)`;
              const deref = `*(${cAbi}*)${pv}`;
              const castArg = (a: string, i: number): string => {
                const argExpr = (expr.arguments || expr.args || [])[i];
                const at = argExpr ? exprType(argExpr) : 'long long';
                return closureArgBox(a, at);
              };
              const ca = args.map(castArg);
              let callExpr: string;
              if (callArity === 0) callExpr = `sl_closure_call0(${deref})`;
              else if (callArity === 1) callExpr = `sl_closure_call1(${deref}, ${ca[0] || '0'})`;
              else if (callArity === 2) callExpr = `sl_closure_call2(${deref}, ${ca[0] || '0'}, ${ca[1] || '0'})`;
              else if (callArity === 3) callExpr = `sl_closure_call3(${deref}, ${ca[0] || '0'}, ${ca[1] || '0'}, ${ca[2] || '0'})`;
              else if (callArity === 4) callExpr = `sl_closure_call4(${deref}, ${ca[0] || '0'}, ${ca[1] || '0'}, ${ca[2] || '0'}, ${ca[3] || '0'})`;
              else if (callArity === 5) callExpr = `sl_closure_call5(${deref}, ${ca[0] || '0'}, ${ca[1] || '0'}, ${ca[2] || '0'}, ${ca[3] || '0'}, ${ca[4] || '0'})`;
              else if (callArity === 6) callExpr = `sl_closure_call6(${deref}, ${ca.slice(0, 6).join(', ')})`;
              else if (callArity === 7) callExpr = `sl_closure_call7(${deref}, ${ca.slice(0, 7).join(', ')})`;
              else callExpr = `sl_closure_call8(${deref}, ${ca.slice(0, 8).join(', ')})`;
              /**
               * **方法闭包动态返回**：返回标签是 `SL_RET_BOX`（混合返回）时，
               * 原始位模式是堆上 `SlValue*`，必须经 `sl_closure_val` 还原，
               * 否则调用方按整数取到堆地址（hell_suite_4 的 segTree.query）。
               */
              if (mapClosureMethodRetTag.get(methodProp) === 'SL_RET_BOX') {
                return `sl_closure_val(${callExpr}, (${deref}).rtag)`;
              }
              return callExpr;
            }
          }
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'gpu') {
            /**
             * GPU（D3D12）后端：顶点由 Seed 侧按世界坐标组装成 i32 定点数组，
             * 一次 `gpu.mesh(vb, n)` 提交（每 3 顶点一个三角形）。
             * 顶点布局见 tools/clc/sl_gpu_rt.c 顶部注释（12 × int32）。
             */
            if (methodProp === 'init') {
              return 'sl_gpu_init()';
            }
            if (methodProp === 'ok') {
              return 'sl_gpu_ok()';
            }
            if (methodProp === 'res') {
              if (args.length < 2) {
                clcWarnings.push('gpu.res(w, h) expects 2 arguments');
                return '0';
              }
              return `(sl_gpu_res((int)(${args[0]}), (int)(${args[1]})), 0LL)`;
            }
            if (methodProp === 'begin') {
              if (args.length < 3) {
                clcWarnings.push('gpu.begin(r, g, b) expects 3 float components in 0..1');
                return '0';
              }
              return `(sl_gpu_begin((float)(${args[0]}), (float)(${args[1]}), (float)(${args[2]})), 0LL)`;
            }
            if (methodProp === 'camera') {
              if (args.length < 9) {
                clcWarnings.push('gpu.camera(ex, ey, ez, ax, ay, az, fovDeg, nearZ, farZ) expects 9 arguments');
                return '0';
              }
              const f = args.map((a: string) => `(float)(${a})`);
              return `(sl_gpu_camera(${f.slice(0, 9).join(', ')}), 0LL)`;
            }
            if (methodProp === 'light') {
              if (args.length < 6) {
                clcWarnings.push('gpu.light(dx, dy, dz, ambR, ambG, ambB) expects 6 arguments');
                return '0';
              }
              const f = args.map((a: string) => `(float)(${a})`);
              return `(sl_gpu_light(${f.slice(0, 6).join(', ')}), 0LL)`;
            }
            if (methodProp === 'fog') {
              if (args.length < 5) {
                clcWarnings.push('gpu.fog(r, g, b, nearZ, farZ) expects 5 arguments');
                return '0';
              }
              const f = args.map((a: string) => `(float)(${a})`);
              return `(sl_gpu_fog(${f.slice(0, 5).join(', ')}), 0LL)`;
            }
            /**
             * `gpu.godray(sigmaS, sigmaT[, winR[, steps]])`：体积雾丁达尔（世界空间单次散射）。
             * sigmaS = 散射系数(1/米)，sigmaT = 消光系数(1/米)，必须 sigmaT >= sigmaS。
             * winR = 单个发光体的作用半径(米)，0 = 不截断。steps = march 步数，0 = 用默认。
             * 空参 = 关闭。发光体不需要显式声明：渲染器按顶点 emis 自动聚类，
             * 每个发光体渲 6 面立方体阴影做遮挡，所以柱状物会切出硬边光柱。
             */
            if (methodProp === 'godray') {
              if (args.length === 0) {
                return `(sl_gpu_godray(0.0, 0.0, 0.0, 0.0), 0LL)`;
              }
              if (args.length < 2) {
                clcWarnings.push('gpu.godray(sigmaS, sigmaT[, winR[, steps]]) expects 2..4 arguments');
                return '0';
              }
              const f = args.map((a: string) => `(float)(${a})`);
              const win = args.length >= 3 ? f[2] : '0.0';
              const steps = args.length >= 4 ? f[3] : '0.0';
              return `(sl_gpu_godray(${f[0]}, ${f[1]}, ${win}, ${steps}), 0LL)`;
            }
            /**
             * `gpu.godNoise(scale[, amount])`：给体积雾密度加 3D 噪声。
             * 均匀介质只能散射出均匀辉光；噪声把密度切成浓淡，光柱才有「一条一条」的结构。
             * scale = 噪声频率(1/米)，amount = 调制强度 0..1（0 或省略 = 均匀雾）。
             */
            if (methodProp === 'godNoise') {
              if (args.length < 1) {
                clcWarnings.push('gpu.godNoise(scale[, amount]) expects 1 or 2 arguments');
                return '0';
              }
              const nf = args.map((a: string) => `(float)(${a})`);
              const amt = args.length >= 2 ? nf[1] : '1.0';
              return `(sl_gpu_god_noise(${nf[0]}, ${amt}), 0LL)`;
            }
            /**
             * `gpu.godFog(height)`：体积雾的高度衰减系数(1/米)。
             * `dens = exp(-height * max(y, 0))`。默认 0.12 太松 —— 6 米高房间的
             * 天花板处还剩 49% 密度，相机朝天看时整层雾把上方糊成灰。
             * 0.5~0.6 让雾贴地，上方干净。
             */
            if (methodProp === 'godFog') {
              if (args.length < 1) {
                clcWarnings.push('gpu.godFog(height) expects 1 argument');
                return '0';
              }
              return `(sl_gpu_god_fog((float)(${args[0]})), 0LL)`;
            }
            /**
             * `gpu.godSun(amount)`：太阳对体积雾的散射强度。
             * 封闭室内给 0（雾只被发光材质照亮）；开孔/花格窗场景给 0.1~0.5。
             */
            if (methodProp === 'godSun') {
              if (args.length < 1) {
                clcWarnings.push('gpu.godSun(amount) expects 1 argument');
                return '0';
              }
              return `(sl_gpu_god_sun((float)(${args[0]})), 0LL)`;
            }
            if (methodProp === 'tex') {
              if (args.length < 2) {
                clcWarnings.push('gpu.tex(slot, path) expects 2 arguments (path ":0"..":3" = procedural)');
                return '0';
              }
              return `(sl_gpu_tex((int)(${args[0]}), ${args[1]}), 0LL)`;
            }
            if (methodProp === 'bind') {
              if (args.length < 1) {
                clcWarnings.push('gpu.bind(slot) expects 1 argument');
                return '0';
              }
              return `(sl_gpu_bind((int)(${args[0]})), 0LL)`;
            }
            if (methodProp === 'blend') {
              if (args.length < 1) {
                clcWarnings.push('gpu.blend(on) expects 1 argument');
                return '0';
              }
              return `(sl_gpu_blend((int)(${args[0]})), 0LL)`;
            }
            /**
             * `gpu.heat(x, y, r, s)`：高温空气的屏幕空间折射扰动（热浪）。
             * x,y = 热源屏幕 uv(0..1，左上为原点)，r = 影响半径(uv)，s = 强度(0 关闭)。
             * 只影响合成 pass，每帧调用一次。
             */
            if (methodProp === 'heat') {
              if (args.length < 4) {
                clcWarnings.push('gpu.heat(x, y, r, s) expects 4 arguments');
                return '0';
              }
              const f = args.map((a: string) => `(float)(${a})`);
              return `(sl_gpu_heat(${f.slice(0, 4).join(', ')}), 0LL)`;
            }
            /**
             * `gpu.pointLight(x, y, z, power, r, g, b)`：动态点光源，照亮世界几何（地面/墙）。
             * power=0 关闭。火焰等自发光物体用它把光投到周围，而不是画一张假贴图。
             */
            if (methodProp === 'pointLight') {
              if (args.length < 7) {
                clcWarnings.push('gpu.pointLight(x,y,z,power,r,g,b) expects 7 arguments');
                return '0';
              }
              const f = args.map((a: string) => `(float)(${a})`);
              return `(sl_gpu_point_light(${f.slice(0, 7).join(', ')}), 0LL)`;
            }
            /**
             * `gpu.grade(exposure, bloom, grain)`：只影响合成 pass。
             * 传 -1 表示「这一项保持原值」，方便只调其中一个。
             */
            if (methodProp === 'grade') {
              if (args.length < 3) {
                clcWarnings.push('gpu.grade(exposure, bloom, grain) expects 3 arguments (-1 = keep)');
                return '0';
              }
              const f = args.map((a: string) => `(float)(${a})`);
              return `(sl_gpu_grade(${f.slice(0, 3).join(', ')}), 0LL)`;
            }
            if (methodProp === 'mesh') {
              if (args.length < 2) {
                clcWarnings.push('gpu.mesh(verts, count) expects 2 arguments (i32 array, vertex count)');
                return '0';
              }
              return `(sl_gpu_mesh(${args[0]}->i32, (int)(${args[1]})), 0LL)`;
            }
            if (methodProp === 'end') {
              return '(sl_gpu_end(), 0LL)';
            }
            if (methodProp === 'stat') {
              if (args.length < 1) {
                clcWarnings.push('gpu.stat(which) expects 1 argument (0=verts, 1=tris, 2=width, 3=height)');
                return '0';
              }
              return `sl_gpu_stat((int)(${args[0]}))`;
            }
            if (methodProp === 'hudName') {
              if (args.length < 3) {
                clcWarnings.push('gpu.hudName(x, y, color) expects 3 arguments');
                return '0';
              }
              return `(sl_gpu_hud_name((int)(${args[0]}), (int)(${args[1]}), (unsigned int)(${args[2]})), 0LL)`;
            }
            clcWarnings.push(`unknown gpu method: ${methodProp}`);
            return '0';
          }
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
            if (methodProp === 'r3dBegin') {
              return '(sl_r3d_frame_begin(), 0LL)';
            }
            if (methodProp === 'r3dTri') {
              if (args.length < 12) {
                clcWarnings.push(
                  'win32.r3dTri(x0, y0, z0, c0, x1, y1, z1, c1, x2, y2, z2, c2) expects 12 arguments (fixed-point screen coords)'
                );
                return '0';
              }
              return `(sl_r3d_tri((long long)(${args[0]}), (long long)(${args[1]}), (long long)(${args[2]}), (long long)(${args[3]}), (long long)(${args[4]}), (long long)(${args[5]}), (long long)(${args[6]}), (long long)(${args[7]}), (long long)(${args[8]}), (long long)(${args[9]}), (long long)(${args[10]}), (long long)(${args[11]})), 0LL)`;
            }
            if (methodProp === 'r3dLine') {
              if (args.length < 7) {
                clcWarnings.push('win32.r3dLine(x0, y0, z0, x1, y1, z1, color) expects 7 arguments');
                return '0';
              }
              return `(sl_r3d_line((long long)(${args[0]}), (long long)(${args[1]}), (long long)(${args[2]}), (long long)(${args[3]}), (long long)(${args[4]}), (long long)(${args[5]}), (long long)(${args[6]})), 0LL)`;
            }
            if (methodProp === 'r3dStat') {
              if (args.length < 1) {
                clcWarnings.push('win32.r3dStat(which) expects 1 argument (0=tris, 1=pixels, 2=rejected)');
                return '0';
              }
              return `sl_r3d_stat((int)(${args[0]}))`;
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
            if (methodProp === 'messageBox') {
              if (args.length < 2) {
                clcWarnings.push('win32.messageBox(text, caption[, flags]) expects at least 2 arguments');
                return '0';
              }
              const mbFlags = args.length > 2 ? args[2] : '0';
              return `(long long)sl_win32_message_box(${args[0]}, ${args[1]}, (int)(${mbFlags}))`;
            }
            if (methodProp === 'openFileDialog' || methodProp === 'saveFileDialog') {
              if (args.length < 2) {
                clcWarnings.push(`win32.${methodProp}(filter, title) expects 2 arguments`);
                return '0';
              }
              const dlg = methodProp === 'openFileDialog' ? 'sl_win32_open_file_dialog' : 'sl_win32_save_file_dialog';
              return `${dlg}(${args[0]}, ${args[1]})`;
            }
            if (methodProp === 'setFont') {
              if (args.length < 2) {
                clcWarnings.push('win32.setFont(name, sizePx) expects 2 arguments');
                return '0';
              }
              return `(sl_win32_set_font(${args[0]}, (int)(${args[1]})), 0LL)`;
            }
            if (methodProp === 'resize') {
              if (args.length < 2) {
                clcWarnings.push('win32.resize(width, height) expects 2 arguments');
                return '0';
              }
              return `(long long)sl_win32_resize((int)(${args[0]}), (int)(${args[1]}))`;
            }
            if (methodProp === 'beep') {
              if (args.length < 2) {
                clcWarnings.push('win32.beep(freqHz, ms) expects 2 arguments');
                return '0';
              }
              return `(sl_win32_beep((int)(${args[0]}), (int)(${args[1]})), 0LL)`;
            }
            if (methodProp === 'button' || methodProp === 'menu') {
              if (args.length < 5) {
                clcWarnings.push(`win32.${methodProp}(x, y, w, h, label) expects 5 arguments`);
                return '0';
              }
              const fn = methodProp === 'button' ? 'sl_win32_ui_button' : 'sl_win32_ui_menu';
              return `(long long)${fn}((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (int)(${args[3]}), ${args[4]})`;
            }
            if (methodProp === 'listBox') {
              if (args.length < 6) {
                clcWarnings.push('win32.listBox(x, y, w, h, items, selected) expects 6 arguments');
                return '-1';
              }
              return `(long long)sl_win32_ui_listbox((int)(${args[0]}), (int)(${args[1]}), (int)(${args[2]}), (int)(${args[3]}), ${args[4]}, (int)(${args[5]}))`;
            }
            if (methodProp === 'playSound') {
              if (args.length < 2) {
                clcWarnings.push('win32.playSound(path, flags) expects 2 arguments');
                return '1';
              }
              return `(long long)sl_win32_play_sound(${args[0]}, (int)(${args[1]}))`;
            }
            if (methodProp === 'stopSound') {
              return '(long long)sl_win32_stop_sound()';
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
              const cn0 = instanceVars.get(objName)!;
              const pts0 = funcParamTypes.get(`${cn0}_${methodProp}`);
              const argNodes0 = expr.arguments || expr.args || [];
              const cargs0 = args.map((a: string, i: number) => {
                const pt = pts0?.[i];
                if (!pt) return a;
                const ae = argNodes0[i];
                /**
                 * **函数名实参 ⇒ 闭包结构体**（第七十九轮）：`addRule(isString)`
                 * 里 `isString` 是普通函数的 C 符号，不能直接当 `SlClosure` 传
                 * （scn_validator_pattern）。包一层 `_cl_wrap*` 适配 ABI。
                 */
                if (isClosureType(pt) && ae?.type === 'Identifier' && userFuncNames.has(ae.name)) {
                  const n2 = Math.max(1, closureArityOfType(pt));
                  const wn = ensureClosureWrapper(ae.name, n2);
                  const fld = n2 === 1 ? 'fn' : `fn${n2}`;
                  return `(${pt}){ .${fld} = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} }`;
                }
                const at = ae ? exprType(ae) : '';
                if (pt === 'SlValue' && ae) return boxToSlValue(a, at);
                if (pt && ae && pt !== 'SlValue' && at === 'SlValue') return unboxFromSlValue(a, pt);
                const isPtrA = at === 'char*' || at === 'SlArray*' || at === 'SlMap*'
                  || (at.startsWith('Sl') && at.endsWith('*'));
                if (pt === 'long long' && isPtrA) return `(long long)(${a})`;
                if (pt.endsWith('*') && !isClosureType(pt) && (at === 'long long' || (isPtrA && at !== pt))) {
                  return `(${pt})(${a})`;
                }
                return a;
              });
              return `sl_${cn0}_${methodProp}(${objExpr}${cargs0.length > 0 ? ', ' + cargs0.join(', ') : ''})`;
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
          /**
           * **方法实参的闭包包装**（第六十九轮）：形参是 `SlClosureN` 而实参是
           * 裸用户函数名（`addRule(isString)`）时，用 `ensureClosureWrapper`
           * 生成 {fn=N, ctx=NULL} 复合字面量；否则函数符号退化成指针，
           * gcc 报 pointer→integer。
           */
          const coerceMethodArgs = (key: string): string[] => {
            const pts = funcParamTypes.get(key);
            if (!pts || pts.length === 0) return args;
            const argNodes = expr.arguments || expr.args || [];
            return args.map((a: string, i: number) => {
              const pt = pts[i];
              const ae = argNodes[i];
              if (pt === 'SlValue' && ae) return boxToSlValue(a, exprType(ae));
              if (pt && ae && pt !== 'SlValue' && exprType(ae) === 'SlValue') {
                return unboxFromSlValue(a, pt);
              }
              if (!pt || !isClosureType(pt) || !ae) {
                /**
                 * 指针形参收到 `long long` 表达式（典型：闭包调用结果）时显式转型。
                 * x64 上两者同宽，转型只消噪；不转则 `-Wint-conversion` 直接报错。
                 */
                if (pt && pt.length > 1 && pt.endsWith('*') && ae && !isClosureType(pt)) {
                  const at2 = exprType(ae);
                  if (at2 === 'long long' || (at2.endsWith('*') && at2 !== pt) || at2 === 'SlClosure') {
                    return `(${pt})(${a})`;
                  }
                }
                /**
                 * 反向：形参停在 `long long`（多态参数，如 `Interpreter.eval(expr)`），
                 * 实参却是指针 → 补位级转型（x64 同宽）。否则 gcc 报
                 * `makes integer from pointer without a cast`（scn_interpreter_pattern）。
                 */
                if (pt === 'long long' && ae) {
                  const at3 = exprType(ae);
                  if (at3 === 'char*' || at3 === 'SlArray*' || at3 === 'SlMap*'
                      || (at3.startsWith('Sl') && at3.endsWith('*'))) {
                    return `(long long)(${a})`;
                  }
                }
                return a;
              }
              if (ae.type === 'Identifier' && userFuncNames.has(ae.name)) {
                const n = Math.max(1, closureArityOfType(pt));
                const wn = ensureClosureWrapper(ae.name, n);
                const fld = n === 1 ? 'fn' : `fn${n}`;
                return `(${pt}){ .${fld} = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} }`;
              }
              return a;
            });
          };
          /**
           * **静态方法调用 `Result.Ok(x)`**（第七十一轮之后）。
           *
           * 接收者是**类名**（不是实例变量），静态方法没有 `self`。
           * 必须放在内置方法分支（`map` / `filter` / `get` …）**之前**，
           * 否则 `Result.map(...)` 会被当成数组方法 `sl_arr_map`。
           */
          if (calleeObj.object?.type === 'Identifier' && classDefs.has(calleeObj.object.name)) {
            const cn = calleeObj.object.name;
            const mi = classDefs.get(cn)!.methods.get(methodProp);
            if (mi && mi.isStatic) {
              const cargs = coerceMethodArgs(`${cn}_${methodProp}`);
              return `sl_${cn}_${methodProp}(${cargs.join(', ')})`;
            }
          }
          if (calleeObj.object?.type === 'Identifier' && calleeObj.object.name === 'this' && currentClassName) {
            let cn = currentClassName;
            while (cn) {
              const cls = classDefs.get(cn);
              if (!cls) break;
              if (cls.methods.has(methodProp)) {
                const cargs = coerceMethodArgs(`${cn}_${methodProp}`);
                return `sl_${cn}_${methodProp}(self${cargs.length > 0 ? ', ' + cargs.join(', ') : ''})`;
              }
              cn = cls.superClass || '';
            }
          }
          {
            const objTypeStr = exprType(calleeObj.object);
            if (objTypeStr.startsWith('Sl') && objTypeStr.endsWith('*') && objTypeStr !== 'SlArray*' && objTypeStr !== 'SlMap*' && objTypeStr !== 'SlClosure*' && objTypeStr !== 'SlClosure2*') {
              const clsNameFromType = clsFromCName(objTypeStr);
              const clsFromType = classDefs.get(clsNameFromType || '');
              if (clsFromType && clsNameFromType && clsFromType.methods.has(methodProp)) {
                const cargs = coerceMethodArgs(`${clsNameFromType}_${methodProp}`);
                return `sl_${clsNameFromType}_${methodProp}(${objExpr}${cargs.length > 0 ? ', ' + cargs.join(', ') : ''})`;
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
              const av = `SL_ARGV(sl_arr_getval(${objExpr}, _mi))`;
              let pushExpr: string;
              if (retType === 'SlValue') pushExpr = `sl_arr_push(_mr, *((SlValue*)(uintptr_t)(${closureCode}.fn(${closureCode}.ctx, ${av}))))`;
              else if (retType === 'char*') pushExpr = `sl_arr_push(_mr, SL_BOX_STR((char*)${closureCode}.fn(${closureCode}.ctx, ${av})))`;
              else if (retType === 'SlMap*') pushExpr = `sl_arr_push(_mr, sl_box_map((SlMap*)${closureCode}.fn(${closureCode}.ctx, ${av})))`;
              else if (retType === 'SlArray*') pushExpr = `sl_arr_push(_mr, sl_box_arr((SlArray*)${closureCode}.fn(${closureCode}.ctx, ${av})))`;
              else if (retType === 'double') pushExpr = `sl_arr_push_dbl(_mr, (double)${closureCode}.fn(${closureCode}.ctx, ${av}))`;
              else pushExpr = `sl_arr_push_int(_mr, ${closureCode}.fn(${closureCode}.ctx, ${av}))`;
              return `({SlArray* _mr = sl_arr_new(${objExpr}->len > 0 ? ${objExpr}->len : 16); for (int _mi = 0; _mi < ${objExpr}->len; _mi++) ${pushExpr}; _mr;})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `sl_arr_map_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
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
              const frt = inferClosureReturnType(fnArg, elemType, arrName);
              const pred = frt === 'SlValue'
                ? `sl_to_bool(*((SlValue*)(uintptr_t)(${closureCode}.fn(${closureCode}.ctx, SL_ARGV(sl_arr_getval(${objExpr}, _fi))))))`
                : `${closureCode}.fn(${closureCode}.ctx, SL_ARGV(sl_arr_getval(${objExpr}, _fi)))`;
              return `({SlArray* _fr = sl_arr_new(${objExpr}->len > 0 ? ${objExpr}->len : 16); for (int _fi = 0; _fi < ${objExpr}->len; _fi++) if (${pred}) sl_arr_push(_fr, sl_value_retain(sl_arr_getval(${objExpr}, _fi))); _fr;})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 1);
              return `sl_arr_filter_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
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
              const getExpr = `SL_ARGV(sl_arr_getval(${objExpr}, _ri))`;
              const boxAcc = (t: string): string => t === 'double' ? 'SL_ARGV(SL_BOX_DBL(_acc))'
                : t === 'char*' ? 'SL_ARGV((SlValue){ .type = SL_STR, .sval = (char*)_acc })'
                : 'SL_ARGV(SL_BOX_INT(_acc))';
              if (!initNode) {
                // 无初始值：累加器取首元素，从下标 1 开始（JS 语义）
                const elemExpr = elemType === 'double' ? `sl_arr_get_dbl(${objExpr}, 0)` : `sl_arr_get(${objExpr}, 0)`;
                return `({${elemType} _acc = ${objExpr}->len > 0 ? ${elemExpr} : 0; for (int _ri = 1; _ri < ${objExpr}->len; _ri++) _acc = ${closureCode}.fn2(${closureCode}.ctx, ${boxAcc(elemType)}, ${getExpr}); _acc;})`;
              }
              const initCode = cExpr(initNode);
              const accType = (exprType(initNode) === 'double'
                || initCode.includes('sl_dbl') || initCode.includes('.') || initCode.includes('sl_to_dbl')) ? 'double' : 'long long';
              const accInit = accType === 'double' ? `(double)(${initCode})` : initCode;
              const accCast = accType === 'double' ? '(double)' : '';
              return `({${accType} _acc = ${accInit}; for (int _ri = 0; _ri < ${objExpr}->len; _ri++) _acc = ${accCast}${closureCode}.fn2(${closureCode}.ctx, ${boxAcc(accType)}, ${getExpr}); _acc;})`;
            }
            if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
              const fnName = cFuncName(fnArg.name);
              const wn = ensureClosureWrapper(fnName, 2);
              const seed = initNode ? cExpr(initNode) : '0';
              return `sl_arr_reduce_closure(${objExpr}, ${seed}, (SlClosure2){ .fn2 = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
            }
            return `sl_arr_reduce(${objExpr}, ${initNode ? cExpr(initNode) : '0'}, ${fnArg ? cExpr(fnArg) : '0'})`;
          }
          if (methodProp === 'push') {
            const pushValExpr = (expr.arguments || expr.args || [])[0];
            const pushValType = pushValExpr ? exprType(pushValExpr) : 'long long';
            if (pushValType === 'double') return `(sl_arr_push_dbl(${objExpr}, ${args[0]}), 0)`;
            if (pushValType === 'long long') return `(sl_arr_push_int(${objExpr}, ${args[0]}), 0)`;
            /**
             * **闭包进数组**（第六十五轮）：`arr.push(fn)` 必须装箱成堆上的
             * `SlClosure*`（`sl_ptr`），否则 `sl_int(<struct>)` 编不过；
             * 读回见 cExpr 的闭包元素分支（`*pval`）。
             */
            if (isClosureType(pushValType)) return `(sl_arr_push(${objExpr}, ${boxClosurePtr(args[0], pushValType)}), 0)`;
            return `(sl_arr_push(${objExpr}, ${boxValExpr(pushValType, dupBorrowedStr(pushValType, pushValExpr, args[0]))}), 0)`;
          }
          if (methodProp === 'pop') return `sl_arr_pop(${objExpr})`;
          if (methodProp === 'shift') return `sl_arr_shift(${objExpr})`;
          if (methodProp === 'reverse') return `sl_arr_reverse(${objExpr})`;
          if (methodProp === 'sort') return `sl_arr_sort(${objExpr})`;
          if (methodProp === 'indexOf') {
            if (exprType(calleeObj.object) === 'char*') return `sl_str_indexOf(${objExpr}, ${args[0]})`;
            {
              const a1m = (expr.arguments || expr.args || [])[0];
              const t1m = a1m ? exprType(a1m) : 'long long';
              if (t1m !== 'long long' && t1m !== 'double') {
                return `sl_arr_indexOf_val(${objExpr}, ${boxValExpr(t1m, args[0])})`;
              }
            }
            return `sl_arr_indexOf(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'includes' || methodProp === 'contains') {
            if (exprType(calleeObj.object) === 'char*') return `sl_str_includes(${objExpr}, ${args[0]})`;
            return `sl_arr_includes(${objExpr}, ${args[0]})`;
          }
          if (methodProp === 'join') return `sl_arr_join(${objExpr}, ${args.length > 0 ? args[0] : '" "'})`;
          if (methodProp === 'slice') return `sl_arr_slice(${objExpr}, ${args[0]}, ${args.length > 1 ? args[1] : 'SL_ARG_OMIT'})`;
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
              return unboxFind(`sl_arr_find_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`);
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
              return `sl_arr_findIndex_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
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
              return `sl_arr_every_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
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
              return `sl_arr_some_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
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
              return `(sl_arr_forEach_closure(${objExpr}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} }), 0)`;
            }
            return `(sl_arr_forEach(${objExpr}, ${args[0]}), 0)`;
          }
          if (methodProp === 'flat') return `sl_arr_flat(${objExpr})`;
          if (methodProp === 'fill') {
            const fillValExpr = (expr.arguments || expr.args || [])[0];
            const fillValType = fillValExpr ? exprType(fillValExpr) : 'long long';
            return `sl_arr_fill(${objExpr}, ${boxValExpr(fillValType, args[0])}, ${args.length > 1 ? args[1] : '0'}, ${args.length > 2 ? args[2] : 'SL_ARG_OMIT'})`;
          }
          if (methodProp === 'sum') return (options.cuda ? `sl_cuda_arr_sum(${objExpr})` : options.gpu ? `sl_gpu_arr_sum(${objExpr})` : `sl_arr_sum(${objExpr})`);
          if (methodProp === 'avg') return `sl_arr_avg(${objExpr})`;
          if (methodProp === 'unshift') {
            const unshiftValExpr = (expr.arguments || expr.args || [])[0];
            const unshiftValType = unshiftValExpr ? exprType(unshiftValExpr) : 'long long';
            return `(sl_arr_unshift(${objExpr}, ${boxValExpr(unshiftValType, args[0])}), 0)`;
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
          if ((methodProp === 'includes' || methodProp === 'contains') && exprType(calleeObj.object) === 'char*') return `sl_str_includes(${objExpr}, ${args[0]})`;
          if (methodProp === 'padStart') return `sl_str_padStart(${objExpr}, ${args[0]}, ${args.length > 1 ? args[1] : '" "'})`;
          if (methodProp === 'padEnd') return `sl_str_padEnd(${objExpr}, ${args[0]}, ${args.length > 1 ? args[1] : '" "'})`;
          if (methodProp === 'trimStart') return `sl_str_trimStart(${objExpr})`;
          if (methodProp === 'trimEnd') return `sl_str_trimEnd(${objExpr})`;
          if (methodProp === 'lastIndexOf' && exprType(calleeObj.object) === 'char*') return `sl_str_lastIndexOf(${objExpr}, ${args[0]})`;
          if (methodProp === 'entries') return `sl_map_entries(${objExpr})`;
          if (methodProp === 'get') return `sl_to_int(sl_map_get(${objExpr}, ${args[0]}, sl_int(0)))`;
          if (methodProp === 'getStr') return `sl_map_get(${objExpr}, ${args[0]}, SL_BOX_STR("")).sval`;
          if (methodProp === 'getDbl') return `sl_map_get(${objExpr}, ${args[0]}, sl_dbl(0.0)).dval`;
          if (methodProp === 'getMap') return `sl_map_retain(sl_map_get(${objExpr}, ${args[0]}, sl_null()).mval)`;
          if (methodProp === 'getArr') return `sl_arr_retain(sl_map_get(${objExpr}, ${args[0]}, sl_null()).aval)`;
          if (methodProp === 'set') {
            const valExpr = (expr.arguments || expr.args || [])[1];
            const valType = valExpr ? exprType(valExpr) : 'long long';
            return `(sl_map_set(${objExpr}, ${args[0]}, ${boxValExpr(valType, args.length > 1 ? args[1] : '0')}), 0)`;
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
          const ipts = funcParamTypes.get(`${name}_init`) || [];
          const inodes = expr.arguments || expr.args || [];
          const cargs = args.map((a: string, i: number) => {
            const pt = ipts[i];
            const node = inodes[i];
            if (!pt || !node) return a;
            if (pt === 'SlValue') return boxToSlValue(a, exprType(node));
            if (exprType(node) === 'SlValue') return unboxFromSlValue(a, pt);
            return a;
          });
          return `sl_${name}_new(${cargs.join(', ')})`;
        }
        if (name === 'gpuAvailable') return options.gpu ? `sl_gpu_available()` : `0`;
        if (name === 'gpuBackend') return options.gpu ? `sl_gpu_backend()` : `0`;
        if (name === 'gpuUpload' && options.gpu) return `sl_gpu_upload(${args[0]})`;
        if (name === 'gpuDownload' && options.gpu) return `sl_gpu_download(${args[0]}, ${args[1]})`;
        if (name === 'gpuMatmulR' && options.gpu) return `sl_gpu_matmul_r(${args[0]}, ${args[1]}, ${args[2]}, ${args[3]}, ${args[4]})`;
        if (name === 'gpuFree' && options.gpu) return `sl_gpu_free(${args[0]})`;
        /* 设备常驻张量（OpenCL）：整条训练链留在显存，handle 为注册表下标。 */
        if (name === 'gpuTensorReady' && options.gpu) return `sl_gpu_tensor_ready()`;
        if (name === 'gpuTensorError' && options.gpu) return `sl_gpu_tensor_error()`;
        if (name === 'gpuTensorFrom' && options.gpu) return `sl_gpu_tensor_from(${args[0]})`;
        if (name === 'gpuTensorTo' && options.gpu) return `sl_gpu_tensor_to(${args[0]}, ${args[1] || '0'})`;
        if (name === 'gpuTensorFree' && options.gpu) return `sl_gpu_tensor_free(${args[0]})`;
        if (name === 'gpuTensorGather' && options.gpu) return `sl_gpu_tensor_gather(${args[0]}, ${args[1] || '0'}, ${args[2] || '0'})`;
        if (name === 'gpuTensorIm2Col' && options.gpu) return `sl_gpu_tensor_im2col(${args[0]}, ${args[1] || '0'}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '1'}, ${args[9] || '1'})`;
        if (name === 'gpuTensorCol2Im' && options.gpu) return `sl_gpu_tensor_col2im(${args[0]}, ${args[1] || '0'}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '1'}, ${args[9] || '1'})`;
        if (name === 'gpuTensorMaxpool' && options.gpu) return `sl_gpu_tensor_maxpool(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'})`;
        if (name === 'gpuTensorMaxpoolBwd' && options.gpu) return `sl_gpu_tensor_maxpool_bwd(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'})`;
        if (name === 'gpuTensorAvgpool' && options.gpu) return `sl_gpu_tensor_avgpool(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'})`;
        if (name === 'gpuTensorAvgpoolBwd' && options.gpu) return `sl_gpu_tensor_avgpool_bwd(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'})`;
        if (name === 'gpuTensorDwConv' && options.gpu) return `sl_gpu_tensor_dwconv(${args[0]}, ${args[1]}, ${args[2]}, ${args[3]}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'}, ${args[9] || '0'}, ${args[10] || '0'}, ${args[11] || '1'}, ${args[12] || '1'})`;
        if (name === 'gpuTensorDwConvBwdX' && options.gpu) return `sl_gpu_tensor_dwconv_bwd_x(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'}, ${args[9] || '0'}, ${args[10] || '1'}, ${args[11] || '1'})`;
        if (name === 'gpuTensorDwConvBwdW' && options.gpu) return `sl_gpu_tensor_dwconv_bwd_w(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'}, ${args[9] || '0'}, ${args[10] || '1'}, ${args[11] || '1'})`;
        if (name === 'gpuTensorBlockTo' && options.gpu) return `sl_gpu_tensor_block_to(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'})`;
        if (name === 'gpuTensorBlockFrom' && options.gpu) return `sl_gpu_tensor_block_from(${args[0]}, ${args[1] || '0'}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'})`;
        if (name === 'gpuTensorConvGroup' && options.gpu) return `sl_gpu_tensor_conv_group(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'}, ${args[9] || '0'}, ${args[10] || '0'}, ${args[11] || '1'}, ${args[12] || '1'}, ${args[13] || '1'})`;
        if (name === 'gpuTensorConvGroupBwdW' && options.gpu) return `sl_gpu_tensor_conv_group_bwd_w(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'}, ${args[9] || '0'}, ${args[10] || '0'}, ${args[11] || '1'}, ${args[12] || '1'}, ${args[13] || '1'})`;
        if (name === 'gpuTensorConvGroupBwdX' && options.gpu) return `sl_gpu_tensor_conv_group_bwd_x(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0'}, ${args[6] || '0'}, ${args[7] || '0'}, ${args[8] || '0'}, ${args[9] || '0'}, ${args[10] || '0'}, ${args[11] || '1'}, ${args[12] || '1'}, ${args[13] || '1'})`;
        if (name === 'gpuTensorPermute' && options.gpu) return `sl_gpu_tensor_permute(${args[0]}, ${args[1] || '0'}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'})`;
        if (name === 'gpuTensorMatmul' && options.gpu) return `sl_gpu_tensor_matmul(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, 0)`;
        if (name === 'gpuTensorMatmulTN' && options.gpu) return `sl_gpu_tensor_matmul(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, 1)`;
        if (name === 'gpuTensorMatmulNT' && options.gpu) return `sl_gpu_tensor_matmul(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'}, 2)`;
        if (name === 'gpuTensorAddBias' && options.gpu) return `sl_gpu_tensor_add_bias(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'})`;
        if (name === 'gpuTensorRelu' && options.gpu) return `sl_gpu_tensor_relu(${args[0]}, ${args[1] || '0'})`;
        if (name === 'gpuTensorReluBwd' && options.gpu) return `sl_gpu_tensor_relu_bwd(${args[0]}, ${args[1]}, ${args[2] || '0'})`;
        if (name === 'gpuTensorSumRows' && options.gpu) return `sl_gpu_tensor_sum_rows(${args[0]}, ${args[1] || '0'}, ${args[2] || '0'})`;
        if (name === 'gpuTensorCE' && options.gpu) return `sl_gpu_tensor_ce(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0.0'})`;
        if (name === 'gpuTensorCEOff' && options.gpu) return `sl_gpu_tensor_ce_off(${args[0]}, ${args[1]}, ${args[2]}, ${args[3] || '0'}, ${args[4] || '0'}, ${args[5] || '0.0'}, ${args[6] || '0'})`;
        if (name === 'gpuTensorAdamW' && options.gpu) return `sl_gpu_tensor_adamw(${args[0]}, ${args[1]}, ${args[2]}, ${args[3]}, ${args[4] || '0'}, ${args[5] || '0.001'}, ${args[6] || '0.9'}, ${args[7] || '0.999'}, ${args[8] || '1e-8'}, ${args[9] || '0.0'}, ${args[10] || '1.0'}, ${args[11] || '1.0'})`;
        if (name === 'gpuSum') return options.gpu ? `sl_gpu_arr_sum(${args[0]})` : `sl_arr_sum(${args[0]})`;
        if (name === 'gpuRange' && options.gpu) return `sl_gpu_arr_range(${args[0] || '0'}, ${args[1] || '0'}, ${args[2] || '1'})`;
        if (name === 'gpuScale' && options.gpu) return `sl_gpu_arr_scale(${args[0]}, ${args[1]})`;
        if (name === 'gpuAdd' && options.gpu) return `sl_gpu_arr_add(${args[0]}, ${args[1]})`;
        if (name === 'gpuMultiply' && options.gpu) return `sl_gpu_arr_multiply(${args[0]}, ${args[1]})`;
        if (name === 'gpuDot' && options.gpu) return `sl_gpu_arr_dot(${args[0]}, ${args[1]})`;
        if (name === 'matmulFast') return `sl_matmul_fast(${args[0]}, ${args[1]})`;
        if (name === 'gpuMatmulF32' && options.gpu) return `sl_gpu_matmul_f32(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'})`;
        if (name === 'gpuMatmulF32Tiled' && options.gpu) return `sl_gpu_matmul_f32_tiled(${args[0]}, ${args[1]}, ${args[2] || '0'}, ${args[3] || '0'}, ${args[4] || '0'})`;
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
            if (isNullLiteralExpr(argExpr)) return `printf("null\\n")`;
            /**
             * **没有静态证据的映射字段：打印走动态格式化**（第五十五轮）。
             *
             * 兜底规则把"无证据的映射字段"判成 `char*`（为了让 `jsonParse(s).name`
             * 这类字符串字段可读）。但动态字典（`counts[c] = counts[c] + 1`）的
             * 字段名根本不在静态视图里，`print(counts.a)` 会把整数当指针传给
             * `%s` —— 实测 `scn_string_advanced` 0xC0000005。
             * 这里改走 `sl_to_str(sl_map_get(...))`，与解释器按运行时类型打印一致；
             * 有字符串/数值/浮点证据的字段仍走原来的类型化路径。
             */
            ensureFieldLiteralTypesScanned();
            const dyn1 = unknownMapFieldStr(argExpr);
            if (dyn1) return `printf("%s\\n", ${dyn1})`;
            /* 数组元素：按运行时 tag 打印（空洞 null / MIXED 字符串不丢类型）。 */
            const idxVal1 = printIndexValueExpr(argExpr);
            if (idxVal1) return `printf("%s\\n", ${idxVal1})`;
            if (at === 'char*') return `printf("%s\\n", ${args[0]})`;
            if (at === 'double') return `printf("%s\\n", sl_display_number((double)(${args[0]})))`;
            if (isBoolish(argExpr)) return `printf("%s\\n", (${args[0]}) ? "true" : "false")`;
            if (at === 'SlArray*') return `printf("%s\\n", ${printArrayExpr(argExpr, args[0])})`;
            if (at === 'SlMap*') return `printf("%s\\n", sl_display_map(${args[0]}))`;
            /* 动态值（闭包未知返回）：按运行时 tag 打印，禁止 `(long long)` 强转聚合体。 */
            if (at === 'SlValue') {
              /**
               * **字符串拼接的动态结果走 `sl_to_str`**（§48.9）。
               * `print("r=" + coroutine.resume(g()))` 生成 `sl_v_add(...)`，其结果
               * 可能是容器（`"a=" + [1 2]`）。`sl_display_str` 对容器给打印口径
               * `[1, 2]`；而 `sl_to_str` 是「值→字符串」的转换语义（JS String(x)），
               * 测试契约要求 concat 场景经 `sl_to_str`。标量两者输出一致。
               */
              const isDynConcat =
                argExpr &&
                (argExpr.type === 'BinaryOp' ||
                  argExpr.type === 'Binary' ||
                  argExpr.type === 'BinaryExpr') &&
                argExpr.operator === '+';
              return isDynConcat
                ? `printf("%s\\n", sl_to_str(${args[0]}))`
                : `printf("%s\\n", sl_display_str(${args[0]}))`;
            }
            return `printf("%lld\\n", (long long)(${args[0]}))`;
          }
          const argExprs = expr.arguments || expr.args || [];
          const parts: string[] = [];
          for (let i = 0; i < argExprs.length; i++) {
            const dynI = unknownMapFieldStr(argExprs[i]);
            if (dynI) { parts.push(`printf("%s", ${dynI})`); if (i < argExprs.length - 1) parts.push(`printf(" ")`); continue; }
            const idxValI = printIndexValueExpr(argExprs[i]);
            if (idxValI) { parts.push(`printf("%s", ${idxValI})`); if (i < argExprs.length - 1) parts.push(`printf(" ")`); continue; }
            const at = exprType(argExprs[i]);
            if (isNullLiteralExpr(argExprs[i])) parts.push(`printf("null")`);
            else if (at === 'char*') parts.push(`printf("%s", ${args[i]})`);
            else if (at === 'double') parts.push(`printf("%s", sl_display_number((double)(${args[i]})))`);
            else if (isBoolish(argExprs[i])) parts.push(`printf("%s", (${args[i]}) ? "true" : "false")`);
            else if (at === 'SlArray*') parts.push(`printf("%s", ${printArrayExpr(argExprs[i], args[i])})`);
            else if (at === 'SlMap*') parts.push(`printf("%s", sl_display_map(${args[i]}))`);
            else if (at === 'SlValue') parts.push(`printf("%s", sl_display_str(${args[i]}))`);
            else parts.push(`printf("%lld", (long long)(${args[i]}))`);
            if (i < argExprs.length - 1) parts.push(`printf(" ")`);
          }
          parts.push(`printf("\\n")`);
          return `(${parts.join(', ')})`;
        }
        if (name === 'len') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          /**
           * **闭包形参按运行时 tag 取长度**：静态推断常因 `len(x)` 本身把 x 定成
           * `SlArray*`，而实参其实是字符串（`minLength(3)` 的规则闭包）。
           */
          if (argExpr && argExpr.type === 'Identifier') {
            const slotDyn = closureSlotExpr(argExpr.name);
            if (slotDyn) return `sl_to_int(sl_rt_len(${slotDyn}))`;
          }
          const at = argExpr ? exprType(argExpr) : 'long long';
          /* 动态值（`SlValue`）按运行时 tag 取长度。 */
          if (at === 'SlValue') return `sl_to_int(sl_rt_len(${args[0]}))`;
          if (at === 'char*') return `(long long)strlen(${args[0]})`;
          /**
           * **未知类型但来自调用的值按数组指针处理**：`a = factory.create("array")`
           * 的静态类型是默认 long long，实际位模式是 `SlArray*`（动态返回值）。
           * 只在"该变量的初始化/赋值是一个调用"时补位级强转，避免把真正的整数
           * 传给 `sl_arr_len`（实测 scn_factory_pattern）。
           */
          if (at === 'long long' && argExpr?.type === 'Identifier') {
            const init = (currentFuncName && currentFuncInitExprs?.get(argExpr.name))
              || topInitExprs.get(argExpr.name);
            if (init && (init.type === 'Call' || init.type === 'FunctionCall')) {
              return `sl_arr_len((SlArray*)(void*)(${args[0]}))`;
            }
          }
          return `sl_arr_len(${args[0]})`;
        }
        if (name === 'push') {
          if (args.length < 2) return '(0)';
          const pushArgExpr = (expr.arguments || expr.args || [])[1];
          const pushArgType = pushArgExpr ? exprType(pushArgExpr) : 'long long';
          /**
           * **同名变量既作容器又作标量**（第六十二轮）：`row = []` 之后又被赋成数字，
           * 分析期把 `row` 定为 long long，`push(row false)` 的接收者就是整数
           * （gcc: passing argument 1 of 'sl_arr_push' makes pointer from integer）。
           * 分析期登记过该名字是数组容器时，按指针位强转回 `SlArray*`。
           */
          let arrCode = args[0];
          const arrExpr = (expr.arguments || expr.args || [])[0];
          if (arrExpr?.type === 'Identifier' && exprType(arrExpr) === 'long long') {
            const lat = currentFuncName ? funcLocalArrayElemTypes.get(currentFuncName) : undefined;
            if ((lat && lat.has(arrExpr.name)) || arrayElementTypes.has(arrExpr.name)) {
              arrCode = `(SlArray*)(void*)(${arrCode})`;
            }
          }
          if (pushArgType === 'double') return `(sl_arr_push_dbl(${arrCode}, ${args[1]}), 0)`;
          if (pushArgType === 'long long') return `(sl_arr_push_int(${arrCode}, ${args[1]}), 0)`;
          /* 用户类实例进数组：以 `sl_ptr` 装箱，读取端按 `.pval` 解箱。 */
          if (pushArgType.startsWith('Sl') && pushArgType.endsWith('*')
              && pushArgType !== 'SlArray*' && pushArgType !== 'SlMap*' && pushArgType !== 'SlSet*') {
            return `(sl_arr_push(${arrCode}, sl_ptr((void*)(${args[1]}))), 0)`;
          }
          /* 闭包进数组：装箱成堆上的 SlClosure*（第六十五轮）。 */
          if (isClosureType(pushArgType)) return `(sl_arr_push(${arrCode}, ${boxClosurePtr(args[1], pushArgType)}), 0)`;
          return `(sl_arr_push(${arrCode}, ${boxValExpr(pushArgType, dupBorrowedStr(pushArgType, pushArgExpr, args[1]))}), 0)`;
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
            return `sl_arr_map_closure(${args[0]}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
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
            return `sl_arr_filter_closure(${args[0]}, (SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
          }
          return `sl_arr_filter(${args[0]}, ${args[1]})`;
        }
        if (name === 'reduce') {
          /**
           * 函数式 reduce 的两种实参顺序都要认（与 VM 一致）：
           *   reduce(arr fn init)  ← game-logic.seed
           *   reduce(arr init fn)
           * 原先只看 args[2] 是不是闭包，前者会把闭包当 init、把 init 当函数指针
           * 传给 `sl_arr_reduce(arr, fn, init)` → gcc "makes pointer from integer"。
           */
          const rawArgNodes = (expr.arguments || expr.args || []);
          const isFnNode = (n: any) => !!n && (n.type === 'FunctionDef' || n.type === 'Function'
            || n.type === 'ArrowFunction' || n.type === 'Arrow');
          const isUserFnNode = (n: any) => !!n && n.type === 'Identifier' && userFuncNames.has(n.name);
          const fnIdx = (isFnNode(rawArgNodes[1]) || isUserFnNode(rawArgNodes[1]))
            ? 1
            : ((isFnNode(rawArgNodes[2]) || isUserFnNode(rawArgNodes[2])) ? 2 : -1);
          const initIdx = fnIdx === 1 ? 2 : 1;
          const fnArg = fnIdx >= 0 ? rawArgNodes[fnIdx] : rawArgNodes[2];
          const initCode = args[initIdx] ?? '0';
          if (fnArg && isFnNode(fnArg)) {
            const elem = elemTypeOfArrayNode(rawArgNodes[0]);
            return `sl_arr_reduce_closure(${args[0]}, ${initCode}, ${compileClosure(fnArg, true, [elem, elem], '', true)})`;
          }
          if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
            const fnName = cFuncName(fnArg.name);
            const wn = ensureClosureWrapper(fnName, 2);
            return `sl_arr_reduce_closure(${args[0]}, ${initCode}, (SlClosure2){ .fn2 = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} })`;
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
        if (name === 'pow') {
          /**
           * `pow` 必须跟 `abs` 一样按首实参类型决定是否强转。
           *
           * 之前无条件生成 `(long long)pow(a, b)`：类型推断（exprType 3900 /
           * localExprType 5387 都是"首实参 double ⇒ double"）判定结果是
           * double，变量也按 double 声明，但**表达式本身已经被截断成整数**，
           * 于是 `pow(0.1, 3.0)` 得 0、`pow(nh, 48.0)` 得 0 —— 幂运算静默失效。
           * 路径追踪的塑料高光、色调映射的 gamma 都踩过这个坑。
           */
          const powArgExpr = (expr.arguments || expr.args || [])[0];
          const powArgType = powArgExpr ? exprType(powArgExpr) : 'long long';
          if (powArgType === 'double') return `pow(${args.join(', ')})`;
          return `(long long)pow(${args.join(', ')})`;
        }
        if (name === 'min') {
          const minArgExpr = (expr.arguments || expr.args || [])[0];
          const isDbl = !!minArgExpr && exprType(minArgExpr) === 'double';
          /* 动态值（异构数组元素 / 混合返回闭包）按运行时 tag 取数。 */
          const cargs = args.map((a: string, i: number) => {
            const n = (expr.arguments || expr.args || [])[i];
            if (n && exprType(n) === 'SlValue') return isDbl ? `sl_to_dbl(${a})` : `sl_to_int(${a})`;
            return a;
          });
          if (isDbl) return `fmin(${cargs.join(', ')})`;
          return `sl_min(${cargs.join(', ')})`;
        }
        if (name === 'max') {
          const maxArgExpr = (expr.arguments || expr.args || [])[0];
          const isDbl = !!maxArgExpr && exprType(maxArgExpr) === 'double';
          const cargs = args.map((a: string, i: number) => {
            const n = (expr.arguments || expr.args || [])[i];
            if (n && exprType(n) === 'SlValue') return isDbl ? `sl_to_dbl(${a})` : `sl_to_int(${a})`;
            return a;
          });
          if (isDbl) return `fmax(${cargs.join(', ')})`;
          return `sl_max(${cargs.join(', ')})`;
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
          /**
           * 第二参是指针（字符串/容器）时要按 SlValue 比较：`sl_arr_indexOf` 比较的是
           * 裸位模式，字面量与数组里 strdup 的副本指针不同 → 恒 -1
           * （实测 scn_topological_sort）。
           */
          const a1 = (expr.arguments || expr.args || [])[1];
          const t1 = a1 ? exprType(a1) : 'long long';
          if (t1 !== 'long long' && t1 !== 'double') {
            return `sl_arr_indexOf_val(${args[0]}, ${boxValExpr(t1, args[1])})`;
          }
          return `sl_arr_indexOf(${args[0]}, ${args[1]})`;
        }
        if (name === 'includes' || name === 'contains') {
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
          return `sl_arr_includes_val(${args[0]}, ${boxValExpr(t1, args[1])})`;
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
        if (name === 'slice') return `sl_arr_slice(${args[0]}, ${args[1]}, ${args.length > 2 ? args[2] : 'SL_ARG_OMIT'})`;
        if (name === 'concat') {
          // 闭包/函数形参在 C 侧一律 long long（闭包 ABI），传给数组内置时补位强转。
          const cArgs = (expr.arguments || expr.args || []);
          const c0 = cArgs[0] && exprType(cArgs[0]) === 'long long' ? `(SlArray*)(void*)(${args[0]})` : args[0];
          const c1 = cArgs[1] && exprType(cArgs[1]) === 'long long' ? `(SlArray*)(void*)(${args[1]})` : args[1];
          return `sl_arr_concat(${c0}, ${c1})`;
        }
        if (name === 'unique') return `sl_arr_unique(${args[0]})`;
        if (name === 'find') return `sl_arr_find(${args[0]}, ${args[1]})`;
        if (name === 'findIndex') return `sl_arr_findIndex(${args[0]}, ${args[1]})`;
        /**
         * 普通调用形式的 `every` / `some`：第二参是闭包时走 `_closure` 变体。
         * 否则 `sl_arr_every(arr, <SlClosure>)` 与 `long long (*fn)(long long)`
         * 形参不兼容（scn_array_utilities）。
         */
        if (name === 'every' || name === 'some') {
          const fnArg = (expr.arguments || expr.args || [])[1];
          const fnC = name === 'every' ? 'sl_arr_every_closure' : 'sl_arr_some_closure';
          const wrapFn = (argName: string): string => {
            const fnName = cFuncName(argName);
            const wn = ensureClosureWrapper(fnName, 1);
            return `(SlClosure){ .fn = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} }`;
          };
          if (fnArg && (fnArg.type === 'FunctionDef' || fnArg.type === 'Function'
              || fnArg.type === 'ArrowFunction' || fnArg.type === 'Arrow')) {
            const arrArg = (expr.arguments || expr.args || [])[0];
            const elemHint = arrArg?.type === 'Identifier' ? arrayElemTypeOf(arrArg.name) : 'long long';
            return `${fnC}(${args[0]}, ${compileClosure(fnArg, false, [elemHint], arrArg?.name || '', true)})`;
          }
          if (fnArg && fnArg.type === 'Identifier' && userFuncNames.has(fnArg.name)) {
            return `${fnC}(${args[0]}, ${wrapFn(fnArg.name)})`;
          }
          return `sl_arr_${name}(${args[0]}, ${args[1]})`;
        }
        if (name === 'forEach') return `(sl_arr_forEach(${args[0]}, ${args[1]}), 0)`;
        if (name === 'flat') return `sl_arr_flat(${args[0]})`;
        if (name === 'fill') {
          const fillArgExpr = (expr.arguments || expr.args || [])[1];
          const fillArgType = fillArgExpr ? exprType(fillArgExpr) : 'long long';
          return `sl_arr_fill(${args[0]}, ${boxFnForType(fillArgType)}(${args[1]}), ${args.length > 2 ? args[2] : '0'}, ${args.length > 3 ? args[3] : 'SL_ARG_OMIT'})`;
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
        if (name === 'toBool' || name === 'bool') {
          const at = exprType((expr.arguments || expr.args || [])[0]);
          if (at === 'char*') return `(strlen(${args[0]}) > 0)`;
          if (at === 'SlArray*' || at === 'SlMap*' || at === 'SlSet*'
              || (at.startsWith('Sl') && at.endsWith('*'))) return `((${args[0]}) != NULL)`;
          return `sl_toBool(${args[0]})`;
        }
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
          const a0 = expr.arguments?.[0] || expr.args?.[0];
          const at0 = a0 ? exprType(a0) : 'long long';
          if (args.length > 0 && at0 === 'SlArray*') {
            const be = arrayBoolElems(a0);
            return be ? `sl_json_stringify_arr_b(${args[0]}, 1)` : `sl_json_stringify_arr(${args[0]})`;
          }
          if (args.length > 0 && at0 === 'SlMap*') return `sl_json_stringify(${args[0]})`;
          /**
           * **标量也要能序列化**（2026-11-24）：原来非数组一律落到
           * `sl_json_stringify`（签名 `SlMap*`），`jsonStringify(1e20)` 生成
           * `sl_json_stringify(100000000000000000000)` —— 一份编不过的 C
           * （`makes pointer from integer without a cast`）。
           * 按静态类型装箱，交给运行时按 tag 出 `"x"` / `1` / `true` / `null`。
           */
          if (args.length === 0) return `sl_json_stringify_scalar(sl_null())`;
          if (a0 && (a0.type === 'NullLiteral' || a0.type === 'Null')) {
            return `sl_json_stringify_scalar(sl_null())`;
          }
          if (at0 === 'char*') return `sl_json_stringify_scalar(sl_str_view(${args[0]}))`;
          if (at0 === 'double') return `sl_json_stringify_scalar(SL_BOX_DBL(${args[0]}))`;
          if (at0 === 'SlValue') return `sl_json_stringify_scalar(${args[0]})`;
          if (at0 === 'bool') return `sl_json_stringify_scalar(SL_BOX_BOOL(${args[0]}))`;
          return `sl_json_stringify_scalar(SL_BOX_INT(${args[0]}))`;
        }
        if (name === 'toString') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const at = argExpr ? exprType(argExpr) : 'long long';
          if (at === 'char*') return `sl_toString_str(${args[0]})`;
          if (at === 'double') return `sl_toString_d(${args[0]})`;
          /* 动态值按运行时 tag 格式化（`sl_to_str` 返回 borrowed 字符串，复制一份）。 */
          if (at === 'SlValue') return `strdup(sl_to_str(${args[0]}))`;
          return `sl_toString(${args[0]})`;
        }
        if (name === 'str') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          const at = argExpr ? exprType(argExpr) : 'long long';
          if (at === 'char*') return `sl_toString_str(${args[0]})`;
          if (at === 'double') return `sl_toString_d(${args[0]})`;
          if (at === 'SlValue') return `strdup(sl_to_str(${args[0]}))`;
          return `sl_toString(${args[0]})`;
        }
        if (name === 'num') {
          /**
           * `num(3.5)` 曾经无条件走 `sl_toNumber(...)`——那是 `const char*` 形参，
           * 传数字会生成非法 C；字符串才需要 `atoll`。
           */
          const at = exprType((expr.arguments || expr.args || [])[0]);
          return at === 'char*' ? `sl_toNumber(${args[0]})` : `(long long)(${args[0]})`;
        }
        if (name === 'int') {
          /**
           * `int("500")` 曾生成 `(long long)("500")` —— 把**字符串指针**直接强转成整数，
           * 得到的是地址而非 500（三后端不一致：解释器/VM 解析数字，CLC 给指针值）。
           * 字符串实参必须走 `atoll`，与解释器 `parseInt(...,10) || 0` 同口径
           * （`int("3.9")` → 3，`int("abc")` → 0）。
           */
          const at = exprType((expr.arguments || expr.args || [])[0]);
          return at === 'char*' ? `atoll(${args[0]})` : `(long long)(${args[0]})`;
        }
        if (name === 'float' || name === 'toFloat') {
          /**
           * `toFloat("1.5")` 必须走 `atof`（第六十轮）：直接 `(double)(char*)`
           * 生成 "pointer value used where a floating-point was expected"。
           */
          const at = exprType((expr.arguments || expr.args || [])[0]);
          return at === 'char*' ? `atof(${args[0]})` : `(double)(${args[0]})`;
        }
        if (name === 'parseInt') return `atoll(${args[0]})`;
        if (name === 'parseFloat') return `atof(${args[0]})`;
        /**
         * 类型转换 / 进制转换内置：解释器已有，CLC 之前落到未定义符号
         * （`sl_toInt` / `sl_toBinary`，extended-features.seed）。
         * `toInt` / `toBool` 按实参静态类型装箱后复用运行时解箱；
         * 进制转换与解释器同口径（32 位无符号 + `0b/0o/0x` 前缀）。
         */
        if (name === 'toInt') {
          const a0 = (expr.arguments || expr.args || [])[0];
          const t0 = a0 ? exprType(a0) : 'long long';
          return `sl_to_int(${boxValExpr(t0, args[0])})`;
        }
        if (name === 'toBool') {
          const a0 = (expr.arguments || expr.args || [])[0];
          const t0 = a0 ? exprType(a0) : 'long long';
          return `sl_to_bool(${boxValExpr(t0, args[0])})`;
        }
        if (name === 'toBinary') return `sl_toBinary((long long)(${args[0]}))`;
        if (name === 'toOctal') return `sl_toOctal((long long)(${args[0]}))`;
        if (name === 'toHex') return `sl_toHex((long long)(${args[0]}))`;
        if (name === 'parseBase') return `sl_parseBase(${args[0]}, ${args[1]})`;
        if (name === 'type' || name === 'typeof') {
          const argExpr = (expr.arguments || expr.args || [])[0];
          /**
           * `type(null)` 必须给真正的 NULL 值：`null` 字面量的静态类型是
           * `long long`，装箱会变成 `sl_int(0)`，`type` 于是返回 "number"
           * （解释器是 "null"，`scn_hell_suite_3` 的 nullBoundary）。
           */
          if (argExpr && (argExpr.type === 'NullLiteral' || argExpr.type === 'Null')) {
            return 'sl_type(sl_null())';
          }
          /* 只被赋过 null 的变量同样按 NULL 值取类型（nullBoundary 的 `type(a)`）。 */
          if (argExpr && argExpr.type === 'Identifier' && typeof argExpr.name === 'string') {
            ensureNullOnlyVarsScanned();
            const scopeSet = nullOnlyByScope.get(currentFuncName || '');
            if (scopeSet && scopeSet.has(argExpr.name)) return 'sl_type(sl_null())';
          }
          /* **形参按运行时 tag 取类型**（闭包形参的静态推断可能只是 `len(x)` 的副作用）。 */
          if (argExpr && argExpr.type === 'Identifier') {
            const slotDyn = closureSlotExpr(argExpr.name);
            if (slotDyn) return `sl_type(${slotDyn})`;
          }
          const argType = argExpr ? exprType(argExpr) : 'long long';
          if (argType === 'SlValue') return `sl_type(${args[0]})`;
          if (argExpr && argExpr.type === 'Identifier' && isDynamicValueName(argExpr.name)) {
            return `sl_type(sl_${argExpr.name})`;
          }
          const raw = getContainerRawExpr(argExpr);
          if (raw) return `sl_type(${raw})`;
          /**
           * `type(m[k])`：值类型未知时**按原始 SlValue** 取，别先 `sl_to_int`
           * （映射/数组值会被解箱成 0，`type` 永远得到 "number"）。
           * 实测 `scn_deep_merge` 的 `type(b[k]) == "object"` 恒假，递归合并走不到。
           */
          const rawMap = mapLookupValue(argExpr);
          if (rawMap) return `sl_type(${rawMap})`;
          return `sl_type(${boxFnForType(argType)}(${args[0]}))`;
        }
        if (name === 'keys') {
          const a0 = (expr.arguments || expr.args || [])[0];
          if (a0?.type === 'Identifier' && isDynamicValueName(a0.name)) return `sl_map_keys(sl_${a0.name}.mval)`;
          return `sl_map_keys(${args[0]})`;
        }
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
        /**
         * **内置 `merge(a b)`**（第六十轮）：解释器把两个映射合并成新映射
         * （b 覆盖 a）。CLC 侧没有对应用户函数时生成运行时辅助；
         * 有 `fn merge` 的用户程序保持走用户函数（见 `userFuncNames`）。
         */
        if (name === 'merge' && !userFuncNames.has('merge')) {
          return `sl_map_merge_new((SlMap*)(${args[0]}), (SlMap*)(${args[1]}))`;
        }
        if (name === 'mapSet') return `(sl_map_set(${args[0]}, ${args[1]}, ${boxValExpr(exprType((expr.arguments || expr.args || [])[2]), args[2])}), ${args[0]})`;
        if (name === 'mapGet') return `sl_to_int(sl_map_get(${args[0]}, ${args[1]}, sl_int(0)))`;
        if (name === 'mapHas') return `sl_map_has(${args[0]}, ${args[1]})`;
        if (name === 'mapDelete') return `sl_map_delete(${args[0]}, ${args[1]})`;
        if (name === 'mapKeys') return `sl_map_keys(${args[0]})`;
        if (name === 'mapValues') return `sl_map_values(${args[0]})`;
        if (name === 'mapEntries') return `sl_map_entries(${args[0]})`;
        if (name === 'mapSize') return `sl_map_size(${args[0]})`;
        if (name === 'mapClear') return `(sl_map_clear(${args[0]}), ${args[0]})`;
        if (name === 'mapForEach') return `(sl_map_forEach(${args[0]}, ${args[1]}), 0)`;
        if (name === 'setAdd') { const a1 = (expr.arguments || expr.args || [])[1]; return `(sl_set_add(${args[0]}, ${boxSetElemArg(a1, args[1])}), ${args[0]})`; }
        if (name === 'setHas') { const a1 = (expr.arguments || expr.args || [])[1]; return `sl_set_has(${args[0]}, ${boxSetElemArg(a1, args[1])})`; }
        if (name === 'setDelete') { const a1 = (expr.arguments || expr.args || [])[1]; return `sl_set_delete(${args[0]}, ${boxSetElemArg(a1, args[1])})`; }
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
        if (name === 'format') {
          const fExprs = expr.arguments || expr.args || [];
          const restExprs = fExprs.slice(1);
          /**
           * **`format` 是变参**（interpreter.ts：`format("{}", x)` 与
           * `format("{}", [x])` 等价）。CLC 的 `sl_format` 只收数组，原来把
           * 第二个实参直接当 `SlArray*` 传 —— `format("v={}", 1/3)` 生成
           * `sl_format("v={}", 0.3333…)`，gcc 报 `incompatible type for
           * argument 2`（tcc：`cannot cast 'double' to 'struct SlArray_s *'`）。
           */
          if (args.length <= 1) return `sl_format(${args[0]}, sl_arr_new_i32(4))`;
          if (restExprs.length === 1 && exprType(restExprs[0]) === 'SlArray*') {
            return `sl_format(${args[0]}, ${args[1]})`;
          }
          const fboxes = restExprs.map((e: any, i: number) => boxValExpr(exprType(e), args[i + 1]));
          return `sl_format(${args[0]}, sl_arr_from((SlValue[]){${fboxes.join(', ')}}, ${fboxes.length}))`;
        }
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
          return closureArgBox(a, at);
        });
        const calleeType = exprType(calleeObj);
        if (calleeType === 'SlClosure') {
          const cargs = castClosureArgs();
          if (cargs.length === 0) return `sl_closure_call0(sl_${name})`;
          if (cargs.length === 2) return `sl_closure_call2(*(SlClosure2*)&sl_${name}, ${cargs.join(', ')})`;
          if (cargs.length === 3) return `sl_closure_call3(*(SlClosure3*)&sl_${name}, ${cargs.join(', ')})`;
          if (cargs.length === 4) return `sl_closure_call4(*(SlClosure4*)&sl_${name}, ${cargs.join(', ')})`;
          if (cargs.length === 6) return `sl_closure_call6(*(SlClosure6*)&sl_${name}, ${cargs.join(', ')})`;
          if (cargs.length === 7) return `sl_closure_call7(*(SlClosure7*)&sl_${name}, ${cargs.join(', ')})`;
          if (cargs.length >= 8) return `sl_closure_call8(*(SlClosure8*)&sl_${name}, ${cargs.slice(0, 8).join(', ')})`;
          if (cargs.length >= 5) return `sl_closure_call5(*(SlClosure5*)&sl_${name}, ${cargs.join(', ')})`;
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
              if (cargs.length === 0) return `sl_closure_call0(sl_${name})`;
              if (cargs.length === 2) return `sl_closure_call2(*(SlClosure2*)&sl_${name}, ${cargs.join(', ')})`;
              if (cargs.length === 3) return `sl_closure_call3(*(SlClosure3*)&sl_${name}, ${cargs.join(', ')})`;
              if (cargs.length === 4) return `sl_closure_call4(*(SlClosure4*)&sl_${name}, ${cargs.join(', ')})`;
              if (cargs.length === 6) return `sl_closure_call6(*(SlClosure6*)&sl_${name}, ${cargs.join(', ')})`;
              if (cargs.length === 7) return `sl_closure_call7(*(SlClosure7*)&sl_${name}, ${cargs.join(', ')})`;
              if (cargs.length >= 8) return `sl_closure_call8(*(SlClosure8*)&sl_${name}, ${cargs.slice(0, 8).join(', ')})`;
              if (cargs.length >= 5) return `sl_closure_call5(*(SlClosure5*)&sl_${name}, ${cargs.join(', ')})`;
              return `sl_closure_call1(sl_${name}, ${cargs[0]})`;
            }
          }
        }
        /**
         * 小写 Promise 别名（与解释器 / VM 一致）：
         *   promise(executor) → 新建 pending 并调用 executor(resolve reject)
         *   resolve(v) / reject(e) → 已结算 promise
         *   all(arr) / race(arr) → 与 Promise.all / Promise.race 相同
         * 用户函数、闭包变量、闭包形参同名时已在上面让位。
         */
        if (!userFuncNames.has(name)) {
          if (name === 'promise') {
            const n0 = (expr.arguments || expr.args || [])[0];
            if (!n0) return `sl_promise_create_cb((const void*)0)`;
            const isClosExec = (n0.type === 'ArrowFunction' || n0.type === 'Arrow' || n0.type === 'Function')
              || isClosureType(exprType(n0));
            if (isClosExec) {
              const ct = closureValueCType(n0);
              const tmp = `_pcb${++_tempIdCounter}`;
              return `({ ${ct} ${tmp} = ${args[0]}; sl_promise_create_cb((const void*)&${tmp}); })`;
            }
            return `sl_promise_create_val(${boxToSlValue(args[0], exprType(n0))})`;
          }
          if (name === 'resolve' || name === 'reject') {
            const n0 = (expr.arguments || expr.args || [])[0];
            const t0 = n0 ? exprType(n0) : 'long long';
            const boxed = n0 ? boxToSlValue(args[0], t0) : 'sl_null()';
            return name === 'resolve' ? `sl_promise_resolve(${boxed})` : `sl_promise_reject(${boxed})`;
          }
          if (name === 'all' || name === 'race') {
            const n0 = (expr.arguments || expr.args || [])[0];
            if (n0 && (n0.type === 'ArrayLiteral' || n0.type === 'Array')) {
              const elems = (n0.elements || n0.items || []);
              const vals = elems.map((e: any) => boxToSlValue(cExpr(e), exprType(e)));
              const list = vals.length > 0 ? `(SlValue[]){ ${vals.join(', ')} }` : `(SlValue[]){ sl_null() }`;
              return name === 'all'
                ? `sl_promise_all_vals(${list}, ${vals.length})`
                : `sl_promise_race_vals(${list}, ${vals.length})`;
            }
            return name === 'all'
              ? `sl_promise_all_arr(${args[0] || '0'})`
              : `sl_promise_race_arr(${args[0] || '0'})`;
          }
        }
        /**
         * **用户函数调用（含与内置同名的）** —— 抽成函数是为了能被提前调用：
         * 内置分派链必须让位给用户函数（`fn parseInt(str)` 定义后
         * `parseInt(x)` 此前被降成 `atoll(x)`，scn_result_type 运行期
         * 0xC0000005）。函数声明会提升，所以这里定义、上面调用都安全。
         */
        function emitDirectCall(name: string, expr: any, args: string[]): string {
        const calleeFuncName = cFuncName(name);
        const calleePTypes = funcParamTypes.get(calleeFuncName);
        if (calleePTypes) {
          const rawArgs = expr.arguments || expr.args || [];
          /**
           * **直接调用也支持"单数组实参摊开"**（第八十四轮，与 VM/解释器对齐）：
           * `add2([3 4])` 里被调函数有多个形参、实参只有一个数组 → 逐元素取。
           * 形参类型推断侧同步把这类调用点按**元素**类型作证据（见
           * `spreadElemType`），否则形参会被推成 `SlArray*`。
           * 用 GNU 语句表达式先落一次临时变量，避免重复求值实参。
           */
          if (calleePTypes.length > 1 && rawArgs.length === 1
              && exprType(rawArgs[0]) === 'SlArray*') {
            const tmp = `_sp_${++_tempIdCounter}`;
            const convElem = (i: number): string => {
              const pt = calleePTypes[i] || 'long long';
              const v = `((${i}) < ${tmp}->len ? sl_arr_getval(${tmp}, ${i}) : sl_null())`;
              if (pt === 'SlValue') return v;
              if (pt === 'char*') return `(${v}).sval`;
              if (pt === 'double') return `(${v}).dval`;
              if (pt === 'SlArray*') return `(${v}).aval`;
              if (pt === 'SlMap*') return `(${v}).mval`;
              if (isClosureType(pt)) {
                const cn = Math.max(1, closureArityOfType(pt));
                return `sl_closure_unbox${cn}((long long)(intptr_t)(${v}).pval)`;
              }
              if (pt.startsWith('Sl') && pt.endsWith('*')) return `(${pt})(void*)(${v}).pval`;
              return `sl_to_int(${v})`;
            };
            const spreadArgs = Array.from({ length: calleePTypes.length }, (_, i) => convElem(i)).join(', ');
            return `({ SlArray* ${tmp} = ${args[0]}; sl_${calleeFuncName}(${spreadArgs}); })`;
          }
          /**
           * **实参多于形参时丢弃多余实参**（与解释器一致：多传的实参被忽略）。
           * 否则 `ptype` 为 undefined，下面的 `ptype.startsWith` 直接崩溃
           * （game-logic.seed 第 830 行：`test(… true || … true)` 被拆成 4 个实参，
           * 而 `test` 只声明 3 个形参）；即便不崩，C 函数也不接受多余实参。
           */
          const wrappedArgs = args.slice(0, calleePTypes.length).map((a: string, i: number) => {
            const ptype = calleePTypes[i];
            const rawArg = rawArgs[i];
            const dynArg = rawArg?.type === 'Identifier' && isDynamicValueName(rawArg.name)
              ? rawArg.name : '';
            if (dynArg) {
              if (ptype === 'SlValue') return `sl_${dynArg}`;
              if (ptype === 'SlMap*') return `sl_${dynArg}.mval`;
              if (ptype === 'SlArray*') return `sl_${dynArg}.aval`;
              if (ptype === 'char*') return `sl_${dynArg}.sval`;
              if (ptype === 'double') return `sl_to_dbl(sl_${dynArg})`;
              return `sl_to_int(sl_${dynArg})`;
            }
            const dynRead = dynamicMapReadExpr(rawArg);
            if (dynRead) return dynRead;
            if (ptype === 'SlValue') {
              const atD = rawArg ? exprType(rawArg) : 'long long';
              return boxToSlValue(a, atD);
            }
            if (isClosureType(ptype)) {
              const rawArg = rawArgs[i];
              if (rawArg && rawArg.type === 'Identifier' && userFuncNames.has(rawArg.name)) {
                const fnName = cFuncName(rawArg.name);
                /**
                 * 闭包形参按 **ABI 分层**包装：此前只认 SlClosure / SlClosure2，
                 * `curry3(add3)`（形参推成 SlClosure3）直接传裸函数名
                 * `sl_add3` → gcc `incompatible type for argument 1`。
                 */
                const arity = Math.max(1, closureArityOfType(ptype));
                const wn = ensureClosureWrapper(fnName, arity);
                const ct = closureTypeForParams(arity);
                const fld = arity === 1 ? 'fn' : `fn${arity}`;
                return `(${ct}){ .${fld} = ${wn}, .ctx = NULL, .rtag = ${wrapperRetTag(wn)} }`;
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
            /**
             * **动态实参 → 静态形参**：闭包/方法返回的 `SlValue` 传给普通参数，
             * 按被调形参类型解箱（`sl_Result_Ok(x)` 这类）。
             */
            if (at === 'SlValue' && ptype && ptype !== 'SlValue') {
              return unboxFromSlValue(a, ptype);
            }
            /**
             * **`char*` 形参收到数值实参**：转成字符串，而不是把数值强转成指针。
             * 混合调用点（`test("add" 7 7)` 与 `test("upper" upper("ab") "AB")`）
             * 里形参只能停在 `char*`；数字实参若生成 `(char*)(7)`，函数里的
             * `strcmp`/`strlen` 会解引用地址 7 → 0xC0000005。
             * 与解释器"数字按字符串显示"的语义一致。
             */
            if (ptype === 'char*' && (at === 'long long' || at === 'double' || at === 'bool')) {
              return at === 'double' ? `sl_dtoa(${a})` : `sl_itoa(${a})`;
            }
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
            if (pIsPtr && at === 'long long') {
              /**
               * **未知类型的映射取值**（第五十五轮）：`deepMerge(result[k] b[k])`
               * 里 `b[k]` 的静态类型是默认 `long long`，若直接
               * `(SlMap*)(sl_to_int(...))`，映射值被解箱成 0 → 被调函数拿到 NULL。
               * 形参已明确是 `SlMap*` / `SlArray*` 时按原始 SlValue 取对应成员。
               */
              const ml = mapLookupValue(rawArgs[i]);
              if (ml) {
                if (ptype === 'SlMap*') return `(${ml}).mval`;
                if (ptype === 'SlArray*') return `(${ml}).aval`;
              }
              return `(${ptype})(${a})`;
            }
            return a;
          });
          return `sl_${calleeFuncName}(${wrappedArgs.join(', ')})`;
        }
        return `sl_${calleeFuncName}(${args.join(', ')})`;
        }
        return emitDirectCall(name, expr, args);
      }
      case 'ArrowFunction':
      case 'Arrow':
      case 'Function':
        return compileClosure(expr);
      case 'NewExpression': {
        const className = expr.className || expr.callee?.name || '';
        const rawNewArgs2 = expr.args || expr.arguments || [];
        const newArgs = rawNewArgs2.map((a: any) => cExpr(a));
        if (classDefs.has(className)) {
          const ipts2 = funcParamTypes.get(`${className}_init`) || [];
          const cargs2 = newArgs.map((a: string, i: number) => {
            const pt = ipts2[i];
            const node = rawNewArgs2[i];
            if (!pt || !node) return a;
            if (pt === 'SlValue') return boxToSlValue(a, exprType(node));
            if (exprType(node) === 'SlValue') return unboxFromSlValue(a, pt);
            return a;
          });
          return `sl_${className}_new(${cargs2.join(', ')})`;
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
        clcUnsupported.push({ kind: 'expression', type: `MacroCall(${mName})`, line: expr.line || '?', hint: 'unknown macro' });
        return `0`;
      }
      default: {
        const line = expr.line || '?';
        const hint = CLC_EXPR_UNSUPPORTED_HINTS[expr.type] || 'this feature is not yet implemented in the C backend';
        clcWarnings.push(`cExpr: unsupported expression type '${expr.type}' at line ${line}: ${hint}`);
        clcUnsupported.push({ kind: 'expression', type: String(expr.type), line, hint });
        return '0';
      }
    }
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

  /**
   * **借用型容器局部**（for-in 元素，第四十轮）。
   *
   * `for dir in directions { … }` 的元素生成 `sl_arr_getval(directions, _i).aval`
   * —— 指向宿主数组内部的**借用指针**。而 genCleanup 按普通局部生成
   * `sl_release_arr(sl_dir)`，释放的其实是宿主的引用计数 → 之后再释放
   * `directions` 就是双重释放：堆损坏 0xC0000374（实测 scn_pathfinding，
   * 该文件 gcc 错误数为 0，属**静默运行时缺陷**）。
   *
   * 按「函数名 → 变量名」登记，cleanup 时跳过。名字级粒度与仓库既有集合一致；
   * 同名自有容器会退化为泄漏（可接受，绝不堆损坏）。
   */
  const borrowedContainerLocals = new Map<string, Set<string>>();
  function markBorrowedContainer(name: string): void {
    const key = currentFuncName || '';
    let s = borrowedContainerLocals.get(key);
    if (!s) { s = new Set(); borrowedContainerLocals.set(key, s); }
    s.add(name);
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
      /** for-in 元素是宿主数组内部的借用指针，释放会破坏宿主引用计数（见 `markBorrowedContainer`）。 */
      if (borrowedContainerLocals.get(currentFuncName || '')?.has(vname)) continue;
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

  /**
   * 字段赋值时按字段的静态类型对齐右值。
   *
   * 冲突字段降级成 `SlValue` 之后，`p.a = 42` / `p.a = "x"` 这类**类外赋值**
   * 原先在 cStmt 里直接生成 `self->a = 42`（`incompatible types when assigning
   * to type 'SlValue' from type 'int'`）。方法体顶层的字段赋值已有装箱逻辑，
   * 这里补上同一条规则；反向（静态字段 ← 动态值）也一并解箱。
   */
  function fieldRhsForType(fieldType: string, valCode: string, node: any): string {
    if (!fieldType) return valCode;
    const rhsT = node ? valueStaticType(node) : 'long long';
    if (fieldType === 'SlValue' && rhsT !== 'SlValue') return boxToSlValue(valCode, rhsT);
    if (fieldType !== 'SlValue' && rhsT === 'SlValue') return unboxFromSlValue(valCode, fieldType);
    return valCode;
  }

  /** 类属性类型（含父类链）；找不到返回空串。 */
  function propTypeInCls(clsName: string | null | undefined, prop: string): string {
    let cur = clsName;
    while (cur) {
      const c = classDefs.get(cur);
      if (!c) break;
      const t = c.properties.get(prop);
      if (t) return t;
      cur = c.superClass;
    }
    return '';
  }

  /**
   * **同名变量既被写字符串又被写数值**（第七十九轮后续）。
   *
   * 解释器是动态类型：`result = -1`（在闭包里写穿全局）之后再
   * `result = "OK:" + …` 完全合法。C 只有一个 `char*` 静态类型：
   * 数值被按位写进指针变量，随后字符串赋值的 `sl_release_str(_old)`
   * 去 `free(-1)` → 0xC0000005（scn_binary_search_range 等 14 个运行失败）。
   * 这类变量放弃"释放旧值"（只泄漏、不崩溃）。
   */
  /** 作为**值**（回调/闭包实参）使用的顶层函数名（缓存；`var` 以便提升）。 */
  var funcValueRefsCache: Set<string> | null = null;
  function ensureFuncValueRefs(): Set<string> {
    if (funcValueRefsCache) return funcValueRefsCache;
    const out = new Set<string>();
    const walk = (n: any, isCallee: boolean): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach((e) => walk(e, false)); return; }
      if (n.type === 'Identifier' && !isCallee && userFuncNames.has(n.name)) out.add(n.name);
      for (const k of Object.keys(n)) {
        if (k === 'type') continue;
        const v = (n as any)[k];
        if (k === 'callee' && v && v.type === 'Identifier') continue;
        walk(v, false);
      }
    };
    walk(program.statements, false);
    funcValueRefsCache = out;
    return out;
  }

  let mixedScalarNames: Set<string> | null = null;
  function ensureMixedScalarNames(): Set<string> {
    if (mixedScalarNames) return mixedScalarNames;
    mixedScalarNames = new Set<string>();
    walkAst(program, (n: any) => {
      if (n.type !== 'Assignment' && n.type !== 'Assign' && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
      const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
      const v = n.value || n.right || n.init;
      if (t?.type !== 'Identifier' || !t.name || !v) return;
      const et = exprType(v);
      if (et === 'long long' || et === 'double' || et === 'bool') mixedScalarNames!.add(t.name);
    });
    return mixedScalarNames;
  }
  /**
   * **静态类型是容器、但直通末尾实际持有字符串的顶层变量**（第七十九轮后续）。
   *
   * 解释器动态类型：`result = mw.execute({ value: 5 })` 之后
   * `result = "OK:" + toString(passed)` 完全合法。C 只有一个静态类型
   * （`SlMap*`），字符串被按位存进指针变量；如果自动打印仍按
   * `sl_json_stringify(sl_result)`、清理仍按 `sl_release_map(sl_result)`
   * 解引用，就直接把字符串内容当地图结构读 → 0xC0000005
   * （scn_middleware_pattern）。
   *
   * 判据：**顶层直通语句里最后一次对该名字的赋值是 `char*`** —— 这时程序
   * 结束时它确实指向字符串，按字符串打印/释放才是安全的。只统计顶层
   * `Assignment`（不进入 if/while 分支），保证"最后一次"是无条件覆盖，
   * 避免某条分支仍留下容器值却被当地图/字符串误读。
   */
  let topExitStringNames: Set<string> | null = null;
  function ensureTopExitStringNames(): Set<string> {
    if (topExitStringNames) return topExitStringNames;
    topExitStringNames = new Set<string>();
    const lastRhs = new Map<string, any>();
    for (const s0 of ((program.statements || []) as any[])) {
      const s = s0 && (s0.type === 'Action' || s0.type === 'ExpressionStatement') ? s0.target : s0;
      if (!s || (s.type !== 'Assignment' && s.type !== 'Assign')) continue;
      const t = s.target || s.left;
      if (t?.type !== 'Identifier' || !t.name) continue;
      lastRhs.set(t.name, s.value || s.right);
    }
    for (const [nm, rhs] of lastRhs) {
      const vt = varType(nm);
      if ((vt === 'SlMap*' || vt === 'SlArray*' || vt === 'SlSet*') && rhs && exprType(rhs) === 'char*') {
        topExitStringNames.add(nm);
      }
    }
    return topExitStringNames;
  }
  /**
   * **`charAt` 结果的变量名**：这些名字在算术里应按字符码取值
   * （对齐解释器 `normalizeNumericOperand`），与普通数字串（atoll）区分。
   */
  let charResultVars: Set<string> | null = null;
  function ensureCharResultVars(): Set<string> {
    if (charResultVars) return charResultVars;
    charResultVars = new Set<string>();
    walkAst(program, (n: any) => {
      if (n.type !== 'Assignment' && n.type !== 'Assign' && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
      const t = n.target || n.left || (n.name ? { type: 'Identifier', name: n.name } : null);
      const v = n.value || n.right || n.init;
      if (t?.type !== 'Identifier' || !t.name || !v) return;
      if (v.type === 'Call' || v.type === 'FunctionCall') {
        const cn = v.callee?.type === 'Identifier' ? v.callee.name : '';
        if (cn === 'charAt' || cn === 'charCodeAt') charResultVars!.add(t.name);
      }
    });
    return charResultVars;
  }
  function isCharOperand(n: any): boolean {
    if (!n) return false;
    if ((n.type === 'Call' || n.type === 'FunctionCall') && n.callee?.type === 'Identifier'
        && (n.callee.name === 'charAt' || n.callee.name === 'charCodeAt')) return true;
    if (n.type === 'Identifier') return ensureCharResultVars().has(n.name);
    return false;
  }
  /**
   * **动态值局部变量**（第七十九轮后续）。
   *
   * 解释器是动态类型，`v = obj[k]` 读出的可能是数字/字符串/映射；C 侧若按
   * `long long` 生成，映射值会被 `sl_to_int` 解箱成 0，随后 `deepClone(v)`
   * 或 `clone[k] = v` 就把嵌套对象写丢，再读 `obj2.b.c` 时 NULL 解引用
   * （scn_object_utilities 0xC0000005）。
   *
   * 这里只对那些**用途足够窄**的名字启用：读点仅限 `type(v)`、作为实参传给
   * 用户函数、以及原样写回容器。命中后把局部类型改成 `SlValue`，读到的值
   * 保持完整（借用、不接管所有权），写回容器时补一次复制/引用计数。
   */
  let dynamicValueLocalsScanned = false;
  const dynamicValueNames = new Map<string, Set<string>>();
  const dynamicParamNames = new Map<string, Set<string>>();

  function isDynamicValueName(name: string): boolean {
    /* 顶层动态变量（`r1 = compute(...)`，返回 bool/字符串混合）。 */
    if (!currentFuncName) return topDynamicVars.has(name);
    if (dynamicValueNames.get(currentFuncName)?.has(name)) return true;
    return !!dynamicParamNames.get(currentFuncName)?.has(name);
  }
  function isDynamicValueLocalName(name: string): boolean {
    if (!currentFuncName) return false;
    const s = dynamicValueNames.get(currentFuncName);
    return !!s && s.has(name);
  }

  /** `a == b` / `a == null`（任一侧是动态值）→ 按运行时 tag 比较。 */
  function dynamicCompareExpr(n: any, op: string): string | null {
    const norm = op === '===' ? '==' : op === '!==' ? '!=' : op;
    if (norm !== '==' && norm !== '!=') return null;
    const isDyn = (x: any): boolean => !!x && x.type === 'Identifier' && isDynamicValueName(x.name);
    const isNullLit = (x: any): boolean => !!x && (x.type === 'NullLiteral' || x.type === 'Null');
    const l = n.left;
    const r = n.right;
    if (isDyn(l) && isNullLit(r)) return `sl_${l.name}.type ${norm} SL_NULL`;
    if (isDyn(r) && isNullLit(l)) return `sl_${r.name}.type ${norm} SL_NULL`;
    if (isDyn(l) && isDyn(r)) return `sl_value_eq(sl_${l.name}, sl_${r.name})${norm === '!=' ? ' == 0' : ''}`;
    const dl = dynamicMapReadExpr(l);
    const dr = dynamicMapReadExpr(r);
    if (dl && isNullLit(r)) return `(${dl}).type ${norm} SL_NULL`;
    if (dr && isNullLit(l)) return `(${dr}).type ${norm} SL_NULL`;
    if (dl && dr) return `sl_value_eq(${dl}, ${dr})${norm === '!=' ? ' == 0' : ''}`;
    if (dl && isDyn(r)) return `sl_value_eq(${dl}, sl_${r.name})${norm === '!=' ? ' == 0' : ''}`;
    if (dr && isDyn(l)) return `sl_value_eq(sl_${l.name}, ${dr})${norm === '!=' ? ' == 0' : ''}`;
    /**
     * **动态值与字面量/任意动态表达式比较**（异构数组 token 的 `token == "("`、
     * `peek() == "*"`）。任一侧静态类型是 `SlValue` 时按运行时 tag 比较。
     */
    const isDynExpr = (x: any): boolean => !!x && exprType(x) === 'SlValue';
    const litBox = (x: any): string | null => {
      if (!x) return null;
      if (x.type === 'StringLiteral' || x.type === 'TextLiteral') return `SL_BOX_STR(${cExpr(x)})`;
      if (x.type === 'NumberLiteral' || x.type === 'Number') return `SL_BOX_INT((long long)(${cExpr(x)}))`;
      if (x.type === 'BooleanLiteral' || x.type === 'Boolean') return `SL_BOX_BOOL(${cExpr(x)})`;
      if (x.type === 'NullLiteral' || x.type === 'Null') return 'sl_null()';
      return null;
    };
    if (isDynExpr(l) || isDynExpr(r)) {
      const lb = isDynExpr(l) ? cExpr(l) : litBox(l);
      const rb = isDynExpr(r) ? cExpr(r) : litBox(r);
      if (lb && rb) return `sl_value_eq(${lb}, ${rb})${norm === '!=' ? ' == 0' : ''}`;
    }
    return null;
  }

  /** `a[k]`（a 是动态值局部/形参）→ 原始 `SlValue` 读取表达式。 */
  function dynamicMapReadExpr(n: any): string | null {
    if (!n || n.type !== 'Member' || !n.computed) return null;
    const on = n.object?.type === 'Identifier' ? n.object.name : '';
    if (!on || !isDynamicValueName(on)) return null;
    const keyExpr = mapKeyExpr(n.property, cExpr(n.property));
    return `sl_map_get(sl_${on}.mval, ${keyExpr}, sl_null())`;
  }

  /** `SlValue` 局部变量的赋值：保持完整值（借用），不做所有权转移。 */
  function dynamicValueAssign(name: string, v: any, pad: string): string {
    if (!v || v.type === 'NullLiteral' || v.type === 'Null') {
      return `${pad}sl_${name} = sl_null();`;
    }
    const rawDyn = mapLookupValue(v);
    if (rawDyn) return `${pad}sl_${name} = ${rawDyn};`;
    if (v.type === 'Identifier' && isDynamicValueLocalName(v.name)) {
      return `${pad}sl_${name} = sl_${v.name};`;
    }
    const rtDyn = valueStaticType(v);
    const valDyn = cExpr(v);
    if (rtDyn === 'SlValue') return `${pad}sl_${name} = ${valDyn};`;
    if (rtDyn === 'char*') return `${pad}sl_${name} = SL_BOX_STR(${valDyn});`;
    if (rtDyn === 'SlMap*') return `${pad}sl_${name} = SL_BOX_MAP(${valDyn});`;
    if (rtDyn === 'SlArray*') return `${pad}sl_${name} = SL_BOX_ARR(${valDyn});`;
    if (rtDyn === 'double') return `${pad}sl_${name} = SL_BOX_DBL(${valDyn});`;
    /**
     * **闭包值存进动态槽**（`saved = resolve`）：闭包是结构体，按堆指针
     * 装成 `SL_CLOSURE`（`sl_closure_boxN`），与 `boxToSlValue` 同口径；
     * 否则落到下面的 `SL_BOX_INT(<结构体>)`（aggregate value 编译错误）。
     */
    if (isClosureType(rtDyn)) {
      const cn = Math.max(1, closureArityOfType(rtDyn));
      return `${pad}sl_${name} = sl_closure_ptr(sl_closure_box${cn}(${valDyn}));`;
    }
    return `${pad}sl_${name} = SL_BOX_INT((long long)(${valDyn}));`;
  }

  function ensureDynamicValueLocalsScanned(): void {
    if (dynamicValueLocalsScanned) return;
    dynamicValueLocalsScanned = true;
    const isFnNode = (n: any): boolean => !!n && (n.type === 'FunctionDef' || n.type === 'FunctionDeclaration'
      || n.type === 'Function' || n.type === 'ArrowFunction' || n.type === 'Arrow');
    const walkNoNested = (node: any, cb: (n: any) => void): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const e of node) walkNoNested(e, cb); return; }
      if (isFnNode(node)) return;
      cb(node);
      for (const k of Object.keys(node)) {
        if (k === 'type') continue;
        const v = node[k];
        if (v && typeof v === 'object') walkNoNested(v, cb);
      }
    };
    /**
     * 作为**值**（回调/闭包实参）使用的用户函数：**现在同样允许**动态形参。
     * 闭包 ABI 已改成"形参槽位放栈上 `SlValue` 的地址"，`_cl_wrap_x` 会把
     * 值原样传给 `SlValue` 形参，不再有"擦成 long long"的限制
     * （scn_validator_pattern 的 isString）。
     */
    for (const s0 of ((program.statements || []) as any[])) {
      if (!s0 || s0.type !== 'FunctionDef' || typeof s0.name !== 'string' || !Array.isArray(s0.body)) continue;
      const fnName = s0.name;
      /** 扫描期间切到该函数的作用域，`exprType` 才能按形参类型判断映射读取。 */
      const savedCfn = currentFuncName;
      const savedCfp = currentFuncParams;
      currentFuncName = fnName;
      currentFuncParams = (s0.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
      /**
       * **`let z = null` 的局部量**：null 字面量本身不提供类型证据，若后面出现
       * `z = "hi"` 就会被推成 `char*`，第一条 `print(z)` 于是拿 NULL 当字符串打空。
       * 登记成动态值：`sl_z` 声明为 `SlValue`，初值 `sl_null()`，打印按 tag 给 null。
       */
      walkNoNested(s0.body, (n) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign'
            && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
        const t = n.target || n.left
          || (n.name ? { type: 'Identifier', name: n.name } : null);
        const v = n.value || n.right || n.init;
        if (t?.type !== 'Identifier' || !t.name || !isNullLiteralExpr(v)
            || multiAssignedNames.has(t.name)) return;
        let set = dynamicValueNames.get(fnName);
        if (!set) { set = new Set<string>(); dynamicValueNames.set(fnName, set); }
        set.add(t.name);
        const lvt = funcLocalVarTypes.get(fnName);
        if (lvt) lvt.set(t.name, 'SlValue');
        else funcLocalVarTypes.set(fnName, new Map([[t.name, 'SlValue']]));
      });
      const cand = new Set<string>();
      walkNoNested(s0.body, (n) => {
        if (n.type !== 'Assignment' && n.type !== 'Assign') return;
        const t = n.target || n.left;
        const v = n.value || n.right;
        if (t?.type === 'Identifier' && t.name
            && v && v.type === 'Member' && v.computed && exprType(v.object) === 'SlMap*') {
          cand.add(t.name);
        }
      });
      for (const nm of cand) {
        const check = (node: any, allowed: boolean): boolean => {
          if (!node || typeof node !== 'object') return true;
          if (Array.isArray(node)) return node.every((e) => check(e, false));
          if (isFnNode(node)) return true;
          if (node.type === 'Identifier') return allowed || node.name !== nm;
          if (node.type === 'Action') return check(node.target, allowed);
          if (node.type === 'Assignment' || node.type === 'Assign') {
            const t = node.target || node.left;
            const v = node.value || node.right;
            if (t?.type === 'Identifier' && t.name === nm) return true;
            if (!check(t, false)) return false;
            if (v?.type === 'Identifier' && v.name === nm) return true;
            return check(v, false);
          }
          if (node.type === 'Call' || node.type === 'FunctionCall') {
            const callee = node.callee;
            const cname = callee?.type === 'Identifier' ? callee.name : '';
            const args = node.arguments || node.args || [];
            if (cname === 'type' || cname === 'typeof') {
              return args.every((a: any, i: number) => check(a, i === 0));
            }
            const userCall = !!cname && userFuncNames.has(cname);
            if (!userCall && callee && !check(callee, false)) return false;
            return args.every((a: any) => check(a, userCall));
          }
          for (const k of Object.keys(node)) {
            if (k === 'type') continue;
            const v = node[k];
            if (v && typeof v === 'object' && !check(v, false)) return false;
          }
          return true;
        };
        if (!check(s0.body, false)) continue;
        let set = dynamicValueNames.get(fnName);
        if (!set) { set = new Set<string>(); dynamicValueNames.set(fnName, set); }
        set.add(nm);
        const lvt = funcLocalVarTypes.get(fnName);
        if (lvt) lvt.set(nm, 'SlValue');
        else funcLocalVarTypes.set(fnName, new Map([[nm, 'SlValue']]));
      }
      /**
       * **动态值形参**：与局部同理，`fn isEqual(a b)` 的 `a`/`b` 既可能是
       * 映射也可能是标量（递归比较 `a[k]`）。只有当形参的用途足够窄时才启用：
       * `type(p)` / `keys(p)` / `p == null` / `p == q` / `p[k]` / 传给用户函数。
       */
      const params: string[] = (s0.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
      for (const p of params) {
        if (!p) continue;
        let hasTypeUse = false;
        walkNoNested(s0.body, (n) => {
          if ((n.type === 'Call' || n.type === 'FunctionCall')
              && n.callee?.type === 'Identifier' && (n.callee.name === 'type' || n.callee.name === 'typeof')) {
            const a0 = (n.arguments || n.args || [])[0];
            if (a0?.type === 'Identifier' && a0.name === p) hasTypeUse = true;
          }
        });
        if (!hasTypeUse) continue;
        const containsP = (x: any): boolean => {
          let found = false;
          walkNoNested(x, (n) => { if (n.type === 'Identifier' && n.name === p) found = true; });
          return found;
        };
        const checkP = (node: any, allowed: boolean): boolean => {
          if (!node || typeof node !== 'object') return true;
          if (Array.isArray(node)) return node.every((e) => checkP(e, false));
          if (isFnNode(node)) return true;
          if (node.type === 'Identifier') return allowed || node.name !== p;
          if (node.type === 'Action') return checkP(node.target, allowed);
          if (node.type === 'Assignment' || node.type === 'Assign') {
            const t = node.target || node.left;
            if (t?.type === 'Identifier' && t.name === p) return false;
            return checkP(t, false) && checkP(node.value || node.right, false);
          }
          if (node.type === 'BinaryOp' || node.type === 'Binary' || node.type === 'BinaryExpr') {
            const op = String(node.operator || '');
            const lhsP = node.left?.type === 'Identifier' && node.left.name === p;
            const rhsP = node.right?.type === 'Identifier' && node.right.name === p;
            if (lhsP || rhsP) {
              if (op !== '==' && op !== '!=' && op !== '===' && op !== '!==') return false;
              const other = lhsP ? node.right : node.left;
              const otherOk = !other
                || ['NullLiteral', 'Null', 'NumberLiteral', 'Number', 'StringLiteral', 'TextLiteral', 'BooleanLiteral', 'Boolean'].includes(other.type)
                || (other.type === 'Identifier' && params.includes(other.name));
              return otherOk;
            }
            return checkP(node.left, false) && checkP(node.right, false);
          }
          if (node.type === 'Call' || node.type === 'FunctionCall') {
            const callee = node.callee;
            const cname = callee?.type === 'Identifier' ? callee.name : '';
            const args = node.arguments || node.args || [];
            if (cname === 'type' || cname === 'typeof' || cname === 'keys') {
              return args.every((a: any, i: number) => checkP(a, i === 0));
            }
            const userCall = !!cname && userFuncNames.has(cname);
            if (!userCall) return !containsP(node);
            return args.every((a: any) => checkP(a, true));
          }
          if (node.type === 'Member' && node.computed) {
            if (node.object?.type === 'Identifier' && node.object.name === p) {
              return allowed && checkP(node.property, false);
            }
            return checkP(node.object, false) && checkP(node.property, false);
          }
          for (const k of Object.keys(node)) {
            if (k === 'type') continue;
            const v = node[k];
            if (v && typeof v === 'object' && !checkP(v, false)) return false;
          }
          return true;
        };
        if (!checkP(s0.body, false)) continue;
        let ps = dynamicParamNames.get(fnName);
        if (!ps) { ps = new Set<string>(); dynamicParamNames.set(fnName, ps); }
        ps.add(p);
        const idx = params.indexOf(p);
        const fpt = funcParamTypes.get(fnName);
        if (fpt && idx >= 0) {
          while (fpt.length <= idx) fpt.push('long long');
          fpt[idx] = 'SlValue';
        } else if (!fpt) {
          funcParamTypes.set(fnName, params.map((_x, i) => i === idx ? 'SlValue' : 'long long'));
        }
      }
      currentFuncName = savedCfn;
      currentFuncParams = savedCfp;
    }
    /**
     * **类方法里 `let t = this.a` 且 `a` 已降级为动态值**：局部量也必须动态。
     * 此前扫描只覆盖普通函数（`FunctionDef`），方法里的 `t` 仍声明成
     * `long long sl_t`，赋值生成 `sl_to_int(self->a)` —— 字符串字段变 0
     * （实测 `t = this.a; return t + 1` 给 1 而非 `t1`）。
     */
    for (const st of (program.statements || []) as any[]) {
      if (!st || st.type !== 'ClassDef' || !st.name || !classDefs.has(st.name)) continue;
      const clsName = st.name;
      for (const method of (st.methods || [])) {
        const mName = method.name;
        if (!mName) continue;
        const key = `${clsName}_${mName}`;
        const body: any = method.body || [];
        if (!Array.isArray(body)) continue;
        const savedCfn = currentFuncName;
        const savedCn = currentClassName;
        const savedCfp = currentFuncParams;
        currentFuncName = key;
        currentClassName = clsName;
        currentFuncParams = (method.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
        const assignCount = new Map<string, number>();
        walkNoNested(body, (n) => {
          if (n.type !== 'Assignment' && n.type !== 'Assign') return;
          const t = n.target || n.left;
          if (t?.type === 'Identifier' && t.name) assignCount.set(t.name, (assignCount.get(t.name) || 0) + 1);
        });
        walkNoNested(body, (n) => {
          if (n.type !== 'Assignment' && n.type !== 'Assign'
              && n.type !== 'VarDecl' && n.type !== 'LetDecl') return;
          const t = n.target || n.left
            || (n.name ? { type: 'Identifier', name: n.name } : null);
          const v = n.value || n.right || n.init;
          if (t?.type !== 'Identifier' || !t.name || (assignCount.get(t.name) || 0) > 1) return;
          /* 只读出动态字段（含 `this.a` / `p.a`），不把普通值误升级。 */
          if (!v || v.type !== 'Member' || v.computed || exprType(v) !== 'SlValue') return;
          let set = dynamicValueNames.get(key);
          if (!set) { set = new Set<string>(); dynamicValueNames.set(key, set); }
          set.add(t.name);
          const lvt = funcLocalVarTypes.get(key);
          if (lvt) lvt.set(t.name, 'SlValue');
          else funcLocalVarTypes.set(key, new Map([[t.name, 'SlValue']]));
        });
        currentFuncName = savedCfn;
        currentClassName = savedCn;
        currentFuncParams = savedCfp;
      }
    }
  }
  const strOldRelease = (nm: string): string =>
    /**
     * **形参是借用的**：`fn isNumber(s) { s = trim(s) … }` 里旧值属于调用方
     * （常常是字符串字面量/静态区），`sl_release_str(_old)` 会 free 非堆内存
     * → 0xC0000374（scn_validation）。函数出口的 cleanup 也刻意跳过形参，
     * 所以这里同样不释放；新值（trim 的 malloc）因此不回收，属可接受的短暂泄漏。
     */
    (ensureMixedScalarNames().has(nm) || (currentFuncParams && currentFuncParams.includes(nm)))
      ? '' : 'sl_release_str(_old);';
  /**
   * 字符串右值 → 自有副本：
   * `.sval` 结尾的表达式来自容器读取（可能是混合数组/映射），按运行时 tag
   * 分派（`sl_val_to_str_owned`）；其它形态按原逻辑 strdup。
   */
  const strSrcAssign = (src: string): string =>
    src.trim().endsWith('.sval')
      /**
       * 用**可空**版本：`t = mapGet(m k)` 必须保持 null 语义（`if t != null`），
       * 否则 SL_NULL 被转成非 NULL 的空串，判空恒真（路径 C 词法器全崩）。
       */
      ? `char* _src = sl_val_to_str_owned_or_null(${src.trim().slice(0, -5)});`
      : `char* _src = ${src} ? strdup(${src}) : NULL;`;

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

  /**
   * 字符串累加循环的 StringBuilder 生成（while / for-in range 两种循环共用）。
   *
   * 返回 null 表示不适用，调用方回退到朴素循环生成。三条守卫与原 while 内联版一致：
   * ①嵌套循环；②强制 i32/i64 编码；③被跟踪变量在循环体内整体重赋值
   * （`seg = ""` 会让 `_sb_.len` 与实际内容失同步，见下方正则注释）。
   */
  function genStringBuilderLoop(opts: {
    header: string;
    bodyCode: string;
    bodyAst: any[];
    pad: string;
    loopIterCount?: number;
    loopVarShadow?: Set<string>;
    forcePlain?: boolean;
  }): string | null {
    const { header, bodyCode, bodyAst, pad } = opts;
    if (opts.forcePlain || clcWhileBodyContainsNestedLoop(bodyAst)) return null;

    const strBufVars = new Set<string>();
    const strBufRe = /\bsl_(\w+)\s*=\s*sl_strcat_inplace\b/g;
    let sbMatch: RegExpExecArray | null;
    while ((sbMatch = strBufRe.exec(bodyCode)) !== null) {
      const name = sbMatch[1];
      if (varType(name) === 'char*') strBufVars.add(name);
    }
    if (strBufVars.size === 0) return null;

    /**
     * 否定前瞻里必须一起吃掉 `=` 后的空格：旧写法
     * `\\bsl_${v}\\s*=\\s*(?!sl_strcat_inplace)` 中前置 `\\s*` 可回溯到 0 个空格，
     * 于是 `sl_s = sl_strcat_inplace(...)` 在 `=` 之后、空格之前的位置上否定前瞻误判通过，
     * 任何 `s = s + "x"` 循环都被当成"整体重赋值"而放弃优化（338 个快照文件 0 命中）。
     * 修法见 notes/seedlang-string-optimization.md；保护本身必须保留。
     */
    const sbVarReassigned = [...strBufVars].some((v: string) =>
      new RegExp(`\\bsl_${v}\\s*=(?!\\s*sl_strcat_inplace)`).test(bodyCode));
    if (sbVarReassigned) return null;

    const loopVarShadow = opts.loopVarShadow || new Set<string>();
    const loopIterCount = opts.loopIterCount ?? 0;
    const canPrealloc = loopIterCount > 0 && loopIterCount <= 10000000;
    const sbInits: string[] = [];
    for (const v of strBufVars) {
      if (canPrealloc) {
        sbInits.push(`SlStrBuf _sb_${v} = sl_sb_new(sl_${v}); sl_sb_ensure(&_sb_${v}, ${loopIterCount} + _sb_${v}.len + 1);`);
      } else {
        sbInits.push(`SlStrBuf _sb_${v} = sl_sb_new(sl_${v});`);
      }
    }
    for (const v of loopVarShadow) sbInits.push(`long long _wl_${v} = sl_${v};`);

    let sbBody = bodyCode;
    let hasSingleCharAppend = false;
    /** JS 正则无递归，显式展开嵌套括号，避免 `([^)]+)` 在实参带括号时提前截断。 */
    const parenGroup = (depth: number): string => {
      let inner = '[^()]*';
      for (let i = 0; i < depth; i++) inner = `(?:[^()]|\\(${inner}\\))*`;
      return `(${inner})`;
    };
    const ARG_GROUP = parenGroup(6);
    let sbArgSeq = 0;
    for (const v of strBufVars) {
      sbBody = sbBody.replace(
        new RegExp(`sl_${v}\\s*=\\s*sl_strcat_inplace\\(sl_${v}\\s*,\\s*"([^"])"\\)`, 'g'),
        (_m: any, ch: any) => {
          hasSingleCharAppend = true;
          if (canPrealloc) return `_sb_${v}.data[_sb_${v}.len++] = '${ch}';`;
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
        (_: any, rhs: any) => {
          // 不能把 rhs 直接写两遍：函数调用型实参会被求值两次（副作用翻倍）。
          const tmp = `_sb_arg_${v}_${++sbArgSeq}`;
          return `{ char* ${tmp} = ${rhs}; sl_sb_append(&_sb_${v}, ${tmp}, (int)strlen(${tmp})); }`;
        }
      );
      sbBody = sbBody.replace(
        new RegExp(`sl_${v}\\s*=\\s*sl_strcat_inplace_fr\\(sl_${v}\\s*,\\s*${ARG_GROUP}\\)`, 'g'),
        (_: any, rhs: any) => `{ char* _tmp_${v} = ${rhs}; sl_sb_append(&_sb_${v}, _tmp_${v}, (int)strlen(_tmp_${v})); free(_tmp_${v}); }`
      );
      sbBody = sbBody.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_sb_${v}.data`);
    }
    let sbHeader = header;
    for (const v of loopVarShadow) {
      sbBody = sbBody.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_wl_${v}`);
      sbHeader = sbHeader.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_wl_${v}`);
    }
    const nullTerm = hasSingleCharAppend ? [...strBufVars].map(v => `_sb_${v}.data[_sb_${v}.len] = '\\0';`).join(' ') : '';
    const sbWritebacks = [...strBufVars].map(v => `sl_${v} = sl_sb_to_str(&_sb_${v});`).join('\n' + pad + '  ');
    const wlWritebacks = [...loopVarShadow].map(v => `sl_${v} = _wl_${v};`).join(' ');
    const allWritebacks = [nullTerm, sbWritebacks, wlWritebacks].filter(Boolean).join('\n' + pad + '  ');
    return `${pad}{ ${sbInits.join(' ')}\n${pad}  ${sbHeader} {\n${sbBody}\n${pad}  }\n${pad}  ${allWritebacks}\n${pad}}`;
  }

  function cStmt(stmt: any, indent: number = 1): string {
    const pad = '    '.repeat(indent);
    switch (stmt.type) {
      case 'ClassDef': {
        const className = stmt.name;
        const cls = classDefs.get(className);
        if (!cls) return '';
        const structName = clsCName(className);
        const superClassName = cls.superClass;
        const parentStructName = superClassName ? clsCName(superClassName) : null;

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
          /**
           * 字符串字段的初值是**自有副本**：随后任何赋值都会 `sl_release_str(_old)`
           * （直接 `free`），把字符串字面量释放掉就是堆损坏（0xC0000374）。
           */
          ...ownStringProps.map(n => `    self->${n} = strdup("");`),
          ...inheritedStringProps.map(n => `    self->_super.${n} = strdup("");`)
        ].join('\n');
        let structFields: string;
        if (parentStructName && superClassName && classDefs.has(superClassName)) {
          const parentProps = classDefs.get(superClassName)!.properties;
          const childOnlyProps = ownPropEntries.filter(([k]) => !parentProps.has(k));
          structFields = `    ${parentStructName} _super;\n` + childOnlyProps.map(([pname, ptype]) => `    ${ptype} ${pname};`).join('\n');
        } else {
          structFields = ownPropEntries.map(([pname, ptype]) => `    ${ptype} ${pname};`).join('\n');
        }
        classStructDefs.push(`typedef struct ${structName} {\n${structFields}\n} ${structName};`);

        const ownInitMethod = stmt.methods?.find((m: any) => m.name === 'init' || m.name === '__init__' || m.name === 'constructor');
        /**
         * **子类省略 `init` 时要继承父类构造签名**（否则 `Cat("Rin")` 生成零参 ctor）。
         *
         * 判据来自 `analyzeClassDef`：它把父类方法表整张复制进子类，调用点按
         * `methods.get('init')` 拿到 1 个形参、于是生成 `sl_Cat_new("Rin")`；
         * 而构造器生成本身只看 `stmt.methods`，找不到 init 就出零参
         * `sl_Cat_new()` → gcc `too many arguments to function`，
         * 降级 tcc 之后静默丢字段（`" meows"` 而不是 `"Rin meows"`）。
         * 这里合成一个「只做 super 转发」的构造器，签名与父类一致。
         */
        const inheritedInit = (!ownInitMethod && superClassName && classDefs.has(superClassName))
          ? classDefs.get(superClassName)!.methods.get('init')
          : undefined;
        const initMethod = ownInitMethod || (inheritedInit ? {
          name: 'init',
          params: inheritedInit.params,
          body: [{
            type: 'SuperCallExpression',
            args: inheritedInit.params.map((p: string) => ({ type: 'Identifier', name: p })),
            line: stmt.line,
          }],
        } : undefined);
        /** 构造器形参/局部的类型证据：继承来的签名要到父类的表里查。 */
        const initTypeOwner = ownInitMethod ? className : superClassName;
        if (initMethod) {
          const initParamTypes = initTypeOwner ? funcParamTypes.get(`${initTypeOwner}_init`) : undefined;
          const initLocalTypes = initTypeOwner ? funcLocalVarTypes.get(`${initTypeOwner}_init`) : undefined;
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
          /**
           * 构造器体里可能有**调用语句**（`executor((v) => … (e) => …)`）：
           * 原先只处理赋值与 super()，其他语句直接丢弃 —— 生成出来的 `new`
           * 从不执行 executor，Promise 永远停在 pending（实测 scn_promise_like）。
           * 同时补上类/函数上下文，闭包才能正确捕获 `this`。
           */
          const savedInitClsName = currentClassName;
          const savedInitFnName = currentFuncName;
          const savedInitFnParams = currentFuncParams;
          currentClassName = className;
          currentFuncName = `${className}_init`;
          currentFuncParams = (initMethod.params || []).map((p: any) => typeof p === 'string' ? p : p.name);
          /**
           * **构造器里的局部变量必须先声明**：原先 `initBody` 只保留
           * `this.x = …` / super() / 调用语句，循环与局部变量声明被**整段丢弃**。
           * `class HashMap { init(size) { this.buckets = [] … while i < size {…} } }`
           * 生成出来的 `new()` 里没有循环，`buckets` 恒为空数组，
           * `buckets[idx]` 越界读 → 0xC0000005（scn_hash_map）。
           */
          const initVarDecls: string[] = [];
          if (initLocalTypes) {
            const iparamSet = new Set(currentFuncParams);
            for (const [v, vt] of initLocalTypes) {
              if (iparamSet.has(v)) continue;
              if (vt === 'SlValue') initVarDecls.push(`    SlValue sl_${v} = sl_null();`);
              else if (vt === 'SlArray*') initVarDecls.push(`    SlArray* sl_${v} = 0;`);
              else if (vt === 'SlMap*') initVarDecls.push(`    SlMap* sl_${v} = 0;`);
              else if (vt === 'char*') initVarDecls.push(`    char* sl_${v} = 0;`);
              else if (vt === 'double') initVarDecls.push(`    double sl_${v} = 0;`);
              else if (isClosureType(vt)) initVarDecls.push(`    ${vt} sl_${v} = (${vt}){0};`);
              else if (vt.startsWith('Sl') && vt.endsWith('*')) initVarDecls.push(`    ${vt} sl_${v} = 0;`);
              else initVarDecls.push(`    long long sl_${v} = 0;`);
            }
          }
          suppressReturnsInInit++;
          const initBody = (initMethod.body || []).map((s: any) => {
            const unwrapped = s.type === 'Action' ? s.target : s;
            if (unwrapped && (unwrapped.type === 'Assignment' || unwrapped.type === 'Assign') && unwrapped.target?.type === 'Member') {
              const t = unwrapped.target;
              if (t.object?.type === 'Identifier' && t.object.name === 'this') {
                const propName = typeof t.property === 'string' ? t.property : (t.property?.name || '');
                const propT = cls.properties.get(propName) || 'long long';
                const rhsNode = unwrapped.value || unwrapped.right;
                let val = cExpr(rhsNode);
                /* 闭包字段初始化成零值结构体，`= 0` 对 `SlClosure` 是类型错误。 */
                if (isClosureType(propT) && val === '0') val = `(${propT}){0}`;
                /**
                 * **字符串字段初值要自有**：字段后续赋值会 `free` 旧值，
                 * 直接写字符串字面量（`self->state = "pending"`）会在下一次赋值时
                 * 释放字面量 → 0xC0000374（实测 scn_fsm_advanced / scn_promise_like）。
                 */
                if (propT === 'char*' && rhsNode
                    && (rhsNode.type === 'StringLiteral' || rhsNode.type === 'TextLiteral'
                        || rhsNode.type === 'Identifier' || rhsNode.type === 'Member'
                        || callReturnsBorrowedString(rhsNode))) {
                  val = `((${val}) ? strdup(${val}) : NULL)`;
                }
                /**
                 * 字段是动态值（`SlValue`，异构容器字段）而右值是静态类型时，
                 * 必须装箱；反向（字段静态、右值动态）则解箱。否则生成
                 * `self->value = sl_initialValue;`（SlValue ← long long）
                 * → gcc `incompatible types`（scn_observable_pattern）。
                 */
                const rhsT = rhsNode ? exprType(rhsNode) : 'long long';
                if (propT === 'SlValue' && rhsT !== 'SlValue') {
                  val = boxToSlValue(val, rhsT);
                } else if (propT !== 'SlValue' && rhsT === 'SlValue') {
                  val = unboxFromSlValue(val, propT);
                }
                if (parentStructName && parentHasProperty(superClassName, propName)) {
                  return `    self->_super.${propName} = ${val};`;
                }
                return `    self->${propName} = ${val};`;
              }
            }
            if (unwrapped && (unwrapped.type === 'Return' || unwrapped.type === 'ReturnStatement')) {
              /**
               * 构造器里的 `return <实例>`（懒单例 `Singleton.instance`）在 CLC 的
               * `init` 降级里没有对应位置：`new()` 固定返回 self，`new_into` 返回 void。
               * 生成出来会是 `return <long long>` / `void` 函数返回值 —— 编译失败。
               * 保持旧行为：忽略该 return（构造始终返回新建实例）。
               */
              return '';
            }
            if (unwrapped && unwrapped.type === 'SuperCallExpression') {
              return generateSuperInitCall(unwrapped, className);
            }
            if (unwrapped && (unwrapped.type === 'Call' || unwrapped.type === 'FunctionCall'
                || unwrapped.type === 'ExpressionStatement' || unwrapped.type === 'ExprStatement')) {
              return `    ${cExpr(unwrapped.type === 'ExpressionStatement' || unwrapped.type === 'ExprStatement'
                ? (unwrapped.expression || unwrapped.expr) : unwrapped)};`;
            }
            /**
             * **其余语句（while / if / for-in / 局部声明 …）照常生成**：
             * 构造函数同样有控制流，这里原先返回空串把它们整段丢掉。
             */
            return cStmt(s, 1);
          }).filter((s: string) => s).join('\n');
          suppressReturnsInInit--;
          currentClassName = savedInitClsName;
          currentFuncName = savedInitFnName;
          currentFuncParams = savedInitFnParams;
          funcDefs.push(`${structName}* sl_${className}_new(${initParams.join(', ')}) {\n    ${structName}* self = (${structName}*)malloc(sizeof(${structName}));\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n${initVarDecls.join('\n')}\n${initBody}\n    return self;\n}`);
          const newIntoParams = initParams.length > 0 ? `${structName}* self, ${initParams.join(', ')}` : `${structName}* self`;
          funcDefs.push(`void sl_${className}_new_into(${newIntoParams}) {\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n${initVarDecls.join('\n')}\n${initBody}\n}`);
        } else {
          funcDefs.push(`${structName}* sl_${className}_new() {\n    ${structName}* self = (${structName}*)malloc(sizeof(${structName}));\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n    return self;\n}`);
          funcDefs.push(`void sl_${className}_new_into(${structName}* self) {\n    memset(self, 0, sizeof(${structName}));\n${stringPropInit}\n}`);
        }

        if (parentStructName && superClassName && classDefs.has(superClassName)) {
          const parentCls = classDefs.get(superClassName)!;
          const childMethodNames = new Set((stmt.methods || []).map((m: any) => m.name));
          for (const [mName, mInfo] of parentCls.methods) {
            if (mName === 'init' || mName === '__init__' || mName === 'constructor') continue;
            if ((mInfo as any).isStatic) continue;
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
          const mParams = [...(method.isStatic ? [] : [`${structName}* self`]), ...(method.params || []).map((p: any, pi: number) => {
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
          // 方法返回类型登记进全局表：`cStmt` 的 Return 分支靠它决定是否需要转型/复制。
          funcReturnTypes.set(currentFuncName, retType);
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
          // [2026-11-23] 方法体内显式 let/var/const 声明 = 强制局部，与函数那条路同构。
          const methodExplicitDecls = collectLocalVars(method.body || [], [...(method.params || []).map((p: any) => typeof p === 'string' ? p : p.name)], new Set()).explicitDecls;
          const methodVarDecls: string[] = [];
          /**
           * **第三十六轮 shadow 规则的类方法副本**：方法体内与顶层同名的容器
           * （`topologicalSort` 里 `result = []`，顶层 `result` 是 `char*`）
           * 已在赋值包装处按局部类型生成，但这里仍然 `continue`（不声明局部）
           * → `SlArray* _old = sl_result;` 对上全局 `char*`（新增 1 条）。
           */
          const shadowTopInMethod = (vname: string, vtype: string): boolean => {
            // 显式声明优先：用户写了 let/var/const 就是要局部，即使顶层同名。
            if (methodExplicitDecls.has(vname)) return true;
            const savedCfn = currentFuncName;
            currentFuncName = null;
            const topT = varType(vname);
            currentFuncName = savedCfn;
            if (!topT || topT === vtype) return false;
            if (vtype === 'SlArray*' || vtype === 'SlMap*' || vtype === 'SlSet*' || isClosureType(vtype)) return true;
            /**
             * 标量/字符串同名也要遮蔽：`execute(cmd) { result = cmd.execute() … }`
             * 里方法局部 `result`（long long）与顶层 `result`（char*）类型不同，
             * 原先不声明局部 → `sl_result = …` 直接 undeclared（scn_command_pattern）。
             */
            return true;
          };
          if (methodLocalTypes) {
            for (const [vname, vtype] of methodLocalTypes) {
              if (methodParamNames.has(vname)) continue;
              if (topLocals.has(vname) && !shadowTopInMethod(vname, vtype)) continue;   // 顶层/全局变量由全局声明负责
              if (isClosureType(vtype)) {
                methodVarDecls.push(`    ${vtype} sl_${vname};`);
              } else if (vtype === 'SlValue') {
                methodVarDecls.push(`    SlValue sl_${vname} = sl_null();`);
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
                const rhsNode = unwrapped.value || unwrapped.right;
                let val = cExpr(rhsNode);
                const isParentProp = parentStructName && parentHasProperty(superClassName, propName);
                const access = isParentProp ? `self->_super.${propName}` : `self->${propName}`;
                const propType = cls.properties.get(propName) || 'long long';
                /**
                 * **类字段持有容器时按引用计数接管**（第七十九轮后续）：
                 * `this.items = newItems` 之后方法出口会 `sl_release_arr(newItems)`，
                 * 裸赋值让字段指向已释放数组（scn_priority_queue 0xC0000005）。
                 * 标识符/成员读取是借用 ⇒ 先 retain；旧字段值释放自己那一份。
                 */
                if (propType === 'SlMap*' || propType === 'SlArray*') {
                  const rel = propType === 'SlMap*' ? 'sl_map_release' : 'sl_arr_release';
                  const ret = propType === 'SlMap*' ? 'sl_map_retain' : 'sl_arr_retain';
                  if (rhsNode && (rhsNode.type === 'Identifier' || rhsNode.type === 'Member')
                      && !val.includes(`${ret}(`)) {
                    methodBody.push(`    { ${propType} _old = ${access}; ${access} = ${ret}(${val}); ${rel}(_old); }`);
                  } else {
                    methodBody.push(`    { ${propType} _old = ${access}; ${access} = ${val}; ${rel}(_old); }`);
                  }
                  continue;
                }
                if (propType === 'char*') {
                  /**
                   * 字段持有**自有**字符串（旧值直接 `free`）。右值是字面量/局部量/
                   * 成员读取（借用）时必须复制，否则同宿主的另一个所有者会二次释放
                   * （实测 `this.state = nextState`：dispatch 出口释放了 nextState，
                   * 字段仍指向已释放内存 → 0xC0000374）。
                   */
                  if (rhsNode && (rhsNode.type === 'StringLiteral' || rhsNode.type === 'TextLiteral'
                      || rhsNode.type === 'Identifier' || rhsNode.type === 'Member'
                      || callReturnsBorrowedString(rhsNode))) {
                    methodBody.push(`    { char* _old = ${access}; char* _src = (${val}); ${access} = _src ? strdup(_src) : NULL; sl_release_str(_old); }`);
                  } else {
                    methodBody.push(`    { char* _old = ${access}; ${access} = ${val}; sl_release_str(_old); }`);
                  }
                } else {
                  /**
                   * 动态字段（`SlValue`）与静态右值/字段之间要装箱/解箱，
                   * 与 init 的同一条规则一致（scn_observable_pattern）。
                   */
                  const rhsT = rhsNode ? exprType(rhsNode) : 'long long';
                  let v2 = val;
                  if (propType === 'SlValue' && rhsT !== 'SlValue') v2 = boxToSlValue(val, rhsT);
                  else if (propType !== 'SlValue' && rhsT === 'SlValue') v2 = unboxFromSlValue(val, propType);
                  methodBody.push(`    ${access} = ${v2};`);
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
              } else {
                /**
                 * **二元表达式也必须走 `cExpr`**（原先是 `translateThisInExpr` 的
                 * 纯文本替换，绕过了动态比较/字符串拼接分支）：
                 * `has(key) { return this.get(key) != null }` 里 `get` 返回
                 * `SlValue`，文本替换生成 `sl_HashMap_get(...) != 0`
                 * —— 对结构体做 `!=`，gcc 直接报
                 * `invalid operands to binary != (have 'SlValue' and 'int')`
                 * （scn_hash_map）。`cExpr` 本身已处理 `this` 与动态算子。
                 */
                returnExpr = val;
              }
              /**
               * **方法动态返回**（`SlValue`）：`validate(value)` 这类方法的
               * 返回值可能是 bool 也可能是字符串，调用方按 tag 判断。
               */
              if (retType === 'SlValue') {
                /**
                 * `return null` 必须是**真正的 NULL 值**：装箱成 `SL_BOX_INT(0)`
                 * 后 `x == null` 判据失败（HashMap.get 未命中 → 场景断言
                 * `get("city") == null` 得 false，scn_hash_map OK:3）。
                 */
                const vnode = unwrapped.value;
                if (!vnode || vnode.type === 'NullLiteral' || vnode.type === 'Null') {
                  returnExpr = 'sl_null()';
                } else {
                  returnExpr = boxToSlValue(returnExpr, valueStaticType(vnode));
                }
              } else if (unwrapped.value && exprType(unwrapped.value) === 'SlValue') {
                /* 动态返回值 → 方法静态返回类型。 */
                returnExpr = unboxFromSlValue(returnExpr, retType);
              }
              /**
               * 方法返回容器指针，而表达式静态类型是 `long long`（典型：返回闭包调用的
               * 结果 —— `andThen(result mapper) { return mapper(result.value) }`，
               * 闭包 ABI 的返回值一律 long long）。x64 上指针与 long long 同宽，
               * 显式转型只消噪，不改变运行语义。
               */
              if (retType.startsWith('Sl') && retType.endsWith('*')
                  && exprType(unwrapped.value) === 'long long') {
                returnExpr = `(${retType})(${returnExpr})`;
              }
              /**
               * **方法返回映射里的字符串时复制一份**（第七十九轮后续）：
               * `return entry.item` 生成 `.sval`（借用映射内部指针），而方法返回前
               * 会释放 `entry` 的引用 → 调用方拿到悬垂指针（scn_priority_queue
               * 的第二次 dequeue 输出乱码）。自有副本与函数的字符串返回同口径。
               */
              if (retType === 'char*' && returnExpr.trim().endsWith('.sval')) {
                /**
                 * 混合容器里的值可能是 INT/Double：按运行时 tag 转成自有字符串，
                 * 直接 `strdup` 会把整数当指针（scn_linked_list 的 get）。
                 */
                returnExpr = `sl_val_to_str_owned_or_null(${returnExpr.trim().slice(0, -5)})`;
              }
              /**
               * **方法返回值同样遵循"自有引用"契约**（普通函数在 cStmt 的
               * Return 分支已处理，方法走的是这条独立路径）。
               *
               * `_insert(node …) { … return node }` 返回的是**借用**的形参，
               * 调用方 `this.root = _insert(this.root …)` 随后释放旧 root ——
               * 引用计数归零、self->root 悬垂（scn_interval_tree 堆损坏）。
               * 容器标识符 / `this.<字段>` 一律 retain；`this.<字段>` 字符串
               * 复制一份（调用方按自有内存释放）。
               */
              if (retType === 'SlMap*' || retType === 'SlArray*' || retType === 'SlSet*') {
                const retainFn = retType === 'SlMap*' ? 'sl_map_retain'
                  : retType === 'SlArray*' ? 'sl_arr_retain' : 'sl_set_retain';
                const isId = unwrapped.value?.type === 'Identifier';
                const isThisField = unwrapped.value?.type === 'Member'
                  && unwrapped.value.object?.type === 'Identifier' && unwrapped.value.object.name === 'this';
                if ((isId || isThisField) && !returnExpr.includes('retain(')) {
                  returnExpr = `${retainFn}(${returnExpr})`;
                }
              } else if (retType === 'char*' && unwrapped.value?.type === 'Member'
                  && unwrapped.value.object?.type === 'Identifier' && unwrapped.value.object.name === 'this'
                  && !returnExpr.includes('strdup(')) {
                returnExpr = `strdup(${returnExpr})`;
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
          funcDefs.push(`${clcNoOptAttr(methodVarDeclCode + methodBody.join('\n') + footer)}${retType} sl_${className}_${method.name}(${mParams.join(', ')}) {\n${methodVarDeclCode}${methodBody.join('\n')}${footer}\n}`);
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
          const pc = (stmt.params || []).length;
          /**
           * **先登记闭包名再编译体**（第五十八轮）：`curry` 里
           * `fn curried(args) { return (x) => … curried … }` —— 内层箭头在
           * `compileClosure(curried)` 期间编译，此时若 `closureTypeVars` 还没有
           * `curried`，捕获字段会被推成 `long long`，随后 `_c->curried(...)`
           * 生成"called object is not a function"。
           */
          closureTypeVars.add(stmt.name);
          closureParamCounts.set(stmt.name, pc);
          const closureVal = compileClosure(stmt, pc >= 2);
          const closureType = closureTypeForParams(pc);
          const fixups = flushClosureCtxFixups(stmt.name);
          return `${pad}${closureType} sl_${stmt.name} = ${closureVal};${fixups}`;
        }
        const isCoro = coroFns.has(stmt.name);
        const retType = isCoro ? 'SlValue' : funcType(stmt.name);
        const paramDecls = params.map((p: any, i: number) => {
          const pname = typeof p === 'string' ? p : p.name;
          const ptypes = funcParamTypes.get(stmt.name);
          const pt = ptypes ? ptypes[i] : 'long long';
          return `${pt} sl_${pname}`;
        });
        const body = (stmt.body || []);
        const localVarTypesMap = funcLocalVarTypes.get(stmt.name);
        const { initExprs: funcInitExprs, explicitDecls: funcExplicitDecls } = collectLocalVars(body, params.map((p: any) => typeof p === 'string' ? p : p.name), new Set());
        const nestedFuncNames = new Set<string>();
        for (const s of body) {
          if (s.type === 'FunctionDef' && s.name) nestedFuncNames.add(s.name);
        }
        /**
         * 前向引用检测用**脱糖后**的嵌套闭包集合（`fn name(){}` 在
         * desugarNestedFns 之后是 `name = fn(){}` 赋值）。注意不能把赋值形态
         * 加进 `nestedFuncNames`：那个集合还负责让 `localVarDecls` 跳过声明，
         * 而赋值形态恰恰依赖 `localVarDecls` 里的 `SlClosure sl_name;`。
         */
        const nestedClosureDecls = new Set<string>(nestedFuncNames);
        for (const s of body) {
          if (s.type !== 'Assignment' && s.type !== 'Assign') continue;
          const tt = s.target || s.left;
          const vv = s.value || s.right;
          if (tt?.type === 'Identifier' && tt.name && vv
              && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
            nestedClosureDecls.add(tt.name);
          }
        }
        precomputeNestedClosureReturnTypes(body, stmt.name, params.map((p: any) => (typeof p === 'string' ? p : p.name)));
        beginClosureFrame(nestedClosureDecls, computeByRefCapturedScalars(
          body,
          funcLocalVarTypes.get(stmt.name),
          params.map((p: any) => (typeof p === 'string' ? p : p.name))
        ));
        const localVarDecls: string[] = [];
        const funcVarInited = new Set<string>();
        /**
         * **同名跨类型复用：函数内局部优先**（第三十六轮）。
         *
         * 顶层 `result = "OK:" + …` 把 `result` 登记成全局 `char*`；同一文件里
         * 每个函数都用 `result = []` 当局部数组。此前这里一律 `continue`
         * （函数内不声明局部），于是数组操作全落在 `char* sl_result` 上
         * —— `sl_arr_push_int(sl_result, …)` / `sl_arr_retain(sl_result)`
         * 等 incompatible-ptr 族（hell_suite_4 单文件数十条）。
         *
         * 口径（最小）：**局部类型是容器、且与顶层类型不同**时，函数内声明
         * 同名局部变量（C 的 shadow 语义）。标量↔标量仍按原样写穿全局，
         * 避免改变 `count = count + 1` 这类累加器的既有语义。
         */
        const isContainerType = (t: string | undefined): boolean =>
          !!t && (t === 'SlArray*' || t === 'SlMap*' || t === 'SlSet*' || isClosureType(t));
        const shadowTopLocal = (vname: string, vtype: string): boolean => {
          /**
           * [2026-11-23] 显式 `let/var/const` 声明 = 用户要求函数内局部，即使顶层有同名全局。
           * 裸赋值对顶层同名变量仍写穿全局（解释器/VM 既有语义），不受此规则影响。
           * 此前不区分两者：`let x = 5` 在顶层已有 x 时生成 `sl_x = 5`，写穿全局，
           * 与解释器（局部）分歧。实测 tmp/let_scope_probe.seed。
           */
          if (funcExplicitDecls.has(vname)) return true;
          /**
           * **跨函数共享的容器全局不 shadow**。
           *
           * `compileToC` 里 `pTokens = tokenize(...)` 的首次出现就是写，按下面的
           * "首次即写"规则会被声明成**同名局部**；而 `pPeek` / `pAdvance`
           * 等函数读的是**全局** `pTokens` —— 于是解析器永远看到初始的
           * `[{EOE}]`，词法/语法分析全部空转（TS CLC 自举出的编译器对任何
           * 程序都只产出空 main，路径 C 验收 0/18）。
           *
           * 判据：名字是顶层变量、**被其它函数引用过**、且两边都是同一种容器
           * 类型 —— 这就是"共享可变状态"，必须写穿全局。
           * `hitScene` 的 `cc = [...]`（顶层同名但不被其它函数引用）仍按
           * "首次即写 ⇒ shadow" 处理，不受影响。
           */
          {
            const sharedT = varType(vname);
            if (topGlobalsSharedAcrossFuncs.has(vname) && sharedT === vtype) {
              return false;
            }
          }
          /**
           * ⚠️ 这里**不能**按"首次出现即写 ⇒ shadow"处理。
           *
           * 实测解释器语义：函数内对**已存在的顶层变量**赋值就是改全局
           * （`ar = 0.0` 在 `f()` 里会把顶层 `ar` 清零，`final=1`），
           * 与 `count = count + 1` 一致。若按"首次即写"shadow，CLC 会得到
           * `final=30` —— 两端语义分歧。
           *
           * 同类型同名写穿全局带来的"函数收尾误释放"已由 `genCleanup` 的
           * `fromNestedScope && topLocals.has(vname)` 跳过解决，
           * 不再需要靠 shadow 规避。
           */
          const topT = varType(vname);
          if (!topT || topT === vtype) return false;
          if (isContainerType(vtype)) return true;
          /**
           * **全局是字符串、函数内按数值使用**（第五十八轮）。
           *
           * `deepTryCatch` / `bitManipulation` 的局部 `result` 与顶层
           * `result = "OK:" + …` 同名：C 侧不能把数字写进 `char*` 全局，
           * 而这两个函数里的用法是**自足的数字累加器**（先赋初值再读写），
           * 按局部 shadow 生成既不改变函数自身的可观测结果，也消除
           * `assignment to 'char *' from 'int'` / `returning 'char *' …`。
           */
          if (topT === 'char*' && (vtype === 'long long' || vtype === 'double')) return true;
          /**
           * **全局是容器、函数内是标量**（同步函数内 / 类方法内的同名规则）。
           * 顶层 `i = insertionSort(input)` 把 `i` 登记成 `SlArray*`，而排序函数里
           * `i` 是计数器 —— 不 shadow 就生成 `{ SlArray* _old = sl_i; sl_i = 1; … }`
           * 与 `_wl_i < sl_n - sl_i` 上 SlArray* 参与算术（scn_sorting_algorithms）。
           */
          if ((isContainerType(topT)) && (vtype === 'long long' || vtype === 'double')) return true;
          return false;
        };
        /**
         * **setjmp/longjmp 对 volatile 的要求**。
         *
         * 在 `setjmp` 与 `longjmp` 之间被修改的自动变量，C 标准规定 longjmp 后
         * 取值未定义（glibc 文档要求这类变量声明为 volatile）。`-O0` 恰好"能跑"，
         * `-O2` 下寄存器缓存被回滚：`deepTryCatch` 结果 31 → 16
         * （scn_hell_suite_2）。这里只把"在 try/catch 体内被赋值"的局部量
         * 加 `volatile`，不影响其它函数的优化。
         */
        const tryAssigned = new Set<string>();
        {
          const scanTry = (n: any): void => {
            if (!n || typeof n !== 'object') return;
            if (Array.isArray(n)) { n.forEach(scanTry); return; }
            if (n.type === 'Function' || n.type === 'Arrow' || n.type === 'ArrowFunction' || n.type === 'FunctionDef') return;
            if (n.type === 'Try' || n.type === 'TryStmt') {
              walkAst(n, (x: any) => {
                if (x.type === 'Assignment' || x.type === 'Assign') {
                  const t = x.target || x.left;
                  if (t?.type === 'Identifier' && t.name) tryAssigned.add(t.name);
                }
              });
              return;
            }
            for (const k of Object.keys(n)) {
              if (k === 'type') continue;
              const v = (n as any)[k];
              if (v && typeof v === 'object') scanTry(v);
            }
          };
          body.forEach(scanTry);
        }
        const declKw = (vname: string): string => (tryAssigned.has(vname) ? 'volatile ' : '');
        if (localVarTypesMap) {
          for (const [vname, vtype] of localVarTypesMap) {
            if (topLocals.has(vname) && !shadowTopLocal(vname, vtype)) continue;
            if (nestedFuncNames.has(vname)) continue;
            const init = funcInitExprs.get(vname);
            const isSimple = init && (init.type === 'NumberLiteral' || init.type === 'Number' ||
                             init.type === 'BooleanLiteral' || init.type === 'Boolean' ||
                             init.type === 'NullLiteral' || init.type === 'Null' ||
                             init.type === 'StringLiteral' || init.type === 'TextLiteral');
            const kw = declKw(vname);
            if (vtype === 'SlValue') {
              localVarDecls.push(`    ${kw}SlValue sl_${vname} = sl_null();`);
            } else if (isSimple) {
              if (vtype === 'char*' && (init.type === 'StringLiteral' || init.type === 'TextLiteral')) {
                localVarDecls.push(`    ${kw}${vtype} sl_${vname} = strdup(${cExpr(init)});`);
              } else {
                localVarDecls.push(`    ${kw}${vtype} sl_${vname} = ${cExpr(init)};`);
              }
              funcVarInited.add(vname);
            } else if (isClosureType(vtype)) {
              localVarDecls.push(`    ${kw}${vtype} sl_${vname};`);
            } else {
              localVarDecls.push(`    ${kw}${vtype} sl_${vname} = 0;`);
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
            endClosureFrame();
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

        const bodyCode = withoutPendingFinally(() => body.map((s: any) => {
          const code = cStmt(s, 1);
          /** 脱糖后的嵌套 fn 赋值完成后，回填其他闭包 ctx 里的前向引用。 */
          if (s.type === 'Assignment' || s.type === 'Assign') {
            const tt = s.target || s.left;
            const vv = s.value || s.right;
            if (tt?.type === 'Identifier' && tt.name && vv
                && (vv.type === 'Function' || vv.type === 'Arrow' || vv.type === 'ArrowFunction')) {
              return code + flushClosureCtxFixups(tt.name);
            }
          }
          return code;
        }).join('\n'));
        endClosureFrame();
        const hasReturn = body.some((s: any) => s.type === 'Return' || s.type === 'ReturnStatement');
        const funcCleanup = genCleanup(
          funcLocalVarTypes.get(stmt.name) || new Map(),
          new Set(params.map((p: any) => (typeof p === 'string' ? p : p.name))),
          true
        );
        const footer = hasReturn
          ? ''
          : (funcCleanup
              ? `\n${funcCleanup}\n    return ${isCoro ? 'sl_null()' : '0'};`
              : `\n    return ${isCoro ? 'sl_null()' : '0'};`);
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
        funcDefs.push(`${clcNoOptAttr(finalVarDeclCode + bodyCode + footer)}${inlineAttr}${finalRetType} sl_${cFuncName(stmt.name)}(${finalParamDecls.join(', ')}) {\n${finalVarDeclCode}${bodyCode}${footer}\n}`);
        if (isCoro) {
          /**
           * 统一 ABI 包装器：运行时在 fiber 入口按
           * `SlValue (*)(SlValue, SlValue*, int)` 调用它。
           */
          const cname = cFuncName(stmt.name);
          const argc = params.length;
          const pTypes = funcParamTypes.get(stmt.name) || [];
          /* 包装器把 SlValue 实参按**形参静态类型**解箱后再调用协程体。 */
          const argExprs = argc === 0
            ? ''
            : Array.from({ length: argc }, (_x, i) =>
                unboxFromSlValue(`(_argc > ${i} ? _args[${i}] : sl_null())`, pTypes[i] || 'long long')
              ).join(', ');
          funcDefs.push(`static inline SlValue __coro_wrap_${cname}(SlValue __self, SlValue* _args, int _argc) { (void)__self; return sl_${cname}(${argExprs}); }`);
        }
        if (asyncFns.has(stmt.name)) {
          /**
           * 异步任务的统一 ABI 包装器：运行时 fiber 入口按
           * `SlValue (*)(SlValue, SlValue*, int)` 调用；实参按形参静态类型解箱，
           * 返回值装箱成 `SlValue`（任务 promise 的结算值）。
           */
          const cname = cFuncName(stmt.name);
          const argc = params.length;
          const pTypes = funcParamTypes.get(stmt.name) || [];
          const argExprs = argc === 0
            ? ''
            : Array.from({ length: argc }, (_x, i) =>
                unboxFromSlValue(`(_argc > ${i} ? _args[${i}] : sl_null())`, pTypes[i] || 'long long')
              ).join(', ');
          const retT = funcReturnTypes.get(stmt.name) || 'long long';
          funcDefs.push(`static inline SlValue __async_wrap_${cname}(SlValue __self, SlValue* _args, int _argc) { (void)__self; return ${boxToSlValue(`sl_${cname}(${argExprs})`, retT)}; }`);
        }
        return '';
      }
      case 'Yield':
      case 'YieldExpression': {
        const yv = stmt.value !== undefined ? stmt.value : stmt.argument;
        /* yield 的值统一装箱成 SlValue（`yield 1` 不能生成裸整数）。 */
        const yCode = yv ? boxToSlValue(cExpr(yv), exprType(yv)) : 'sl_null()';
        return `${pad}sl_coro_yield(${yCode});`;
      }
      case 'Await': {
        const innerAwait = stmt.expression || stmt.value;
        if (!innerAwait) return `${pad}(void)sl_null();`;
        return `${pad}sl_await(${boxToSlValue(cExpr(innerAwait), exprType(innerAwait))});`;
      }
      case 'Return':
      case 'ReturnStatement': {
        /**
         * 构造器降级体（`new` / `new_into`）里的 `return <实例>` 没有对应位置：
         * 生成出来会是 void 函数带返回值 / 指针函数返回整数（scn_factory_pattern）。
         * 构造器内的 return 一律丢弃，保持旧行为。
         */
        if (suppressReturnsInInit > 0) return '';
        const val = stmt.value || stmt.argument;
        let expr = cExpr(val);
        /** `expr` 被解箱后的实际类型（`SlValue` 返回值转换后，cleanup 包装要用）。 */
        let convertedValType = '';
        /**
         * **混合返回闭包（`SlValue`）**：C 的闭包 ABI 返回 `long long`，
         * 把动态值装箱到堆上按指针位返回，调用点解引用。见 `sl_boxv_heap`。
         */
        if (currentClosureReturnType === 'SlValue') {
          const vt = val ? exprType(val) : '';
          let boxed: string;
          if (!val || val.type === 'NullLiteral' || val.type === 'Null') boxed = 'sl_null()';
          else if (vt === 'SlValue') boxed = expr;
          else if (vt === 'char*') boxed = `SL_BOX_STR(${expr})`;
          else if (vt === 'SlMap*') boxed = `SL_BOX_MAP(${expr})`;
          else if (vt === 'SlArray*') boxed = `SL_BOX_ARR(${expr})`;
          else if (vt === 'double') boxed = `SL_BOX_DBL(${expr})`;
          else if (vt === 'bool') boxed = `SL_BOX_BOOL(${expr})`;
          else boxed = `SL_BOX_INT((long long)(${expr}))`;
          return `${pad}return (long long)(intptr_t)sl_boxv_heap(${boxed});`;
        }
        /**
         * **普通函数/方法动态返回 `SlValue`**：直接返回带 tag 的值（不装箱）。
         */
        if ((!currentClosureReturnType || currentClosureReturnType === 'long long')
            && currentFuncName && funcReturnTypes.get(currentFuncName) === 'SlValue') {
          const vt = val ? valueStaticType(val) : '';
          if (!val || val.type === 'NullLiteral' || val.type === 'Null') return `${pad}return sl_null();`;
          if (vt === 'SlValue') return `${pad}return ${expr};`;
          return `${pad}return ${boxToSlValue(expr, vt)};`;
        }
        /**
         * **普通函数收到动态值**（`return parseExpr()`）：函数签名是静态类型，
         * 按目标类型解箱。`SlValue` 直接返回给 `long long` 调用方时取整数语义。
         */
        if (val && exprType(val) === 'SlValue') {
          const fnRetT0 = currentFuncName ? funcReturnTypes.get(currentFuncName) : undefined;
          /**
           * 闭包返回 ABI 是 `long long`：除 `SlValue` 混合返回（上面已装箱）外，
           * 剩余情况一律解箱到闭包自己的静态返回类型。
           */
          const target0 = currentClosureReturnType && currentClosureReturnType !== 'SlValue'
            ? currentClosureReturnType : fnRetT0;
          if (target0 && target0 !== 'SlValue') {
            /**
             * `SlValue → char*` 的返回值必须是**自有**内存：`sl_to_str` 对
             * 整数/浮点返回的是**静态环形缓冲**，调用方按契约 `free` 它就会
             * 堆损坏（scn_safe_operations 的 `safeProp`：`obj[key]` 是动态
             * 映射读取，返回后被 `sl_release_str` 释放 → 0xC0000374）。
             */
            expr = target0 === 'char*'
              ? `sl_to_str_owned(${expr})`
              : unboxFromSlValue(expr, target0);
            convertedValType = target0 === 'bool' ? 'long long' : target0;
          } else if (!fnRetT0 || fnRetT0 === 'long long' || fnRetT0 === 'double') {
            expr = fnRetT0 === 'double' ? `sl_to_dbl(${expr})` : `sl_to_int(${expr})`;
            convertedValType = fnRetT0 === 'double' ? 'double' : 'long long';
          }
        }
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
         * **闭包值作为返回值 / 普通函数返回闭包值**（第五十八轮）。
         *
         * C 的闭包 ABI 返回值固定是 `long long`，而闭包本身是 `{fn, ctx}` 结构体：
         *   - 闭包函数（C 返回 long long）里 `return (x) => …` / `return 闭包变量`
         *     → 装箱成堆指针（`sl_closure_box1`）；
         *   - 普通函数（C 返回 SlClosure 结构体）里 `return 闭包调用(…)`
         *     → 调用结果本来就是 boxed 指针，解箱（`sl_closure_unbox1`）。
         * 只覆盖 1 参 ABI（柯里化链）。闭包调用本身返回 long long，不再重复装箱。
         */
        const valTClos = val ? exprType(val) : '';
        const isClosLiteralVal = !!val && (val.type === 'Function' || val.type === 'ArrowFunction' || val.type === 'Arrow');
        /** 值是"闭包变量的调用结果"——C 里是 boxed 指针（long long），不是结构体。 */
        const isClosCallVal = !!val && (val.type === 'Call' || val.type === 'FunctionCall')
          && val.callee?.type === 'Identifier' && isClosureVarName(val.callee.name)
          && isClosureType(valTClos);
        let retBoxed = false;
        if ((!fnRetT || fnRetT === 'long long') && valTClos === 'SlClosure') {
          if (isClosLiteralVal || val.type === 'Identifier') {
            expr = `sl_closure_box1(${expr})`;
            retBoxed = true;
          }
        } else if (fnRetT === 'SlClosure' && val
            && (val.type === 'Call' || val.type === 'FunctionCall') && valTClos === 'SlClosure') {
          expr = `sl_closure_unbox1(${expr})`;
        }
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
        if (fnRetT === 'char*' && val) {
          const e = expr.trim();
          const memRead = val.type === 'Member' || val.type === 'MemberExpression';
          /**
           * `.sval` 来源可能是**混合容器**（值实际是 INT）：直接 `strdup` 会把
           * 整数当指针（scn_linked_list 的 `get` 返回节点 value 时 0xC0000005）。
           * 与赋值路径同一口径，按运行时 tag 转成自有字符串。
           * 注意按**生成文本**判断：字段提示可能让 cExpr 产出 `.sval`，而
           * `exprType` 仍停在 long long。
           */
          if (e.endsWith('.sval')) {
            expr = `sl_val_to_str_owned_or_null(${e.slice(0, -5)})`;
          } else if (isStringLiteralVal || (memRead && exprType(val) === 'char*')) {
            expr = `strdup(${expr})`;
          }
        }
        /**
         * **混合返回函数的数值分支转字符串**（第七十九轮，见 `mixedStringReturnFns`）。
         * 只对"字符串 + 数值"被统一改判成 `char*` 的函数生效；普通 `char*` 函数里
         * `return 0` 仍是 NULL 语义，不能盲转。
         *
         * 另外按**生成出来的 C 形态**兜底：`return arr[i]` / `return m[k]` 在读点
         * 已退化成 `sl_arr_get(...)` / `sl_to_int(sl_map_get(...))` 时，char* 返回
         * 若直接位转就是野指针（scn_safe_operations 的 safeGet/safeProp）。
         */
        if (fnRetT === 'char*' && val && val.type !== 'NullLiteral' && val.type !== 'Null'
            && !isStringLiteralVal) {
          const vtMix = exprType(val);
          const numRead = /^\s*sl_to_int\(/.test(expr) || /^\s*sl_arr_get\(/.test(expr)
            || /^\s*sl_arr_get_i64_raw\(/.test(expr);
          const dblRead = /^\s*sl_to_dbl\(/.test(expr) || /\.dval\b/.test(expr);
          const mixed = !!currentFuncName && mixedStringReturnFns.has(currentFuncName);
          if (dblRead || (mixed && vtMix === 'double')) {
            expr = `sl_dtoa(${expr})`;
          } else if (numRead || (mixed && (vtMix === 'long long' || vtMix === 'bool'))) {
            expr = `sl_itoa(${expr})`;
          }
        }
        /**
         * **返回顶层（全局）字符串变量也必须复制**（第五十四轮）。
         *
         * `fn encode(s) { result = "" ... return result }` 里 `result` 是全局；
         * 函数把全局的指针直接交出去，调用方随后再次调用同族函数（`decode`）
         * 会在 `sl_result = strdup("")` 的赋值包装里 `sl_release_str(_old)`
         * —— 释放的正是上一次返回值仍在用的那块内存。之后 `strcmp`/释放就是
         * 悬垂指针/双重释放（实测 `scn_run_length_encoding` 0xC0000374）。
         * 局部变量不受影响：它们的所有权本来就随 `return` 转移（genCleanup 已排除）。
         */
        if (fnRetT === 'char*' && val && val.type === 'Identifier'
            && trueTopVars.has(val.name) && exprType(val) === 'char*') {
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
          const valT0raw = convertedValType || exprType(val);
          const valT0 = valT0raw === 'bool' ? 'long long' : valT0raw;
          // 函数声明返回 char* 但该分支返回的是数字（常见 `return 0` 表示假）：
          // 统一按 char* 声明临时量并转型，否则生成 `long long _r = 0; return _r;`
          // 在 char* 函数里 gcc 报 makes pointer from integer。
          const retIsPtr = !!fnRetT && (fnRetT === 'char*' || (fnRetT.startsWith('Sl') && fnRetT.endsWith('*')));
          const retType = (retBoxed || isClosCallVal) ? 'long long'
            : (retIsPtr && valT0 !== fnRetT ? fnRetT : valT0);
          const retExpr0 = retIsPtr && valT0 !== fnRetT ? `(${fnRetT})(${expr})` : expr;
          const retExclude = new Set<string>(currentFuncParams || []);
          if (currentClosureCaptured) for (const cn of currentClosureCaptured) retExclude.add(cn);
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
        if (currentClosureCaptured) for (const cn of currentClosureCaptured) retExclude.add(cn);
        if (val?.type === 'Identifier' && val.name) retExclude.add(val.name);
        const cleanup = currentFuncName
          ? genCleanup(funcLocalVarTypes.get(currentFuncName) || new Map(), retExclude, true)
          : '';
        if (cleanup) {
          const valT1raw = convertedValType || exprType(val);
          const valT1 = valT1raw === 'bool' ? 'long long' : valT1raw;
          const retIsPtr = !!fnRetT && (fnRetT === 'char*' || (fnRetT.startsWith('Sl') && fnRetT.endsWith('*')));
          const retType = (retBoxed || isClosCallVal) ? 'long long'
            : (retIsPtr && valT1 !== fnRetT ? fnRetT : valT1);
          const retExpr1 = retIsPtr && valT1 !== fnRetT ? `(${fnRetT})(${expr})` : expr;
          return `${pad}${retType} _r = ${retExpr1};\n${cleanup}\n${pad}return _r;`;
        }
        /**
         * **指针返回的兜底转型**（第五十九轮）：`return null` / `return 0` 在
         * `SlMap*` 等函数里必须补 `(SlMap*)`，否则 gcc 报 int-conversion
         * （scn_graph_algorithms 的 cloneGraph）。
         */
        if (!!fnRetT && (fnRetT === 'char*' || (fnRetT.startsWith('Sl') && fnRetT.endsWith('*')))
            && exprType(val) !== fnRetT) {
          return `${pad}return (${fnRetT})(${expr});`;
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
            /**
             * **类名上的静态字段**（`Singleton.instance = null`）：没有静态字段模型，
             * 降成全局变量 `sl_Class_field`（声明/初始化见顶层扫描处）。
             */
            if (t.object?.type === 'Identifier' && staticFieldClasses.has(t.object.name)) {
              return `${pad}sl_${t.object.name}_${propName} = ${val};`;
            }
            if (t.object?.type === 'Identifier' && t.object.name === 'this') {
              /**
               * 对象字面量方法闭包（第三十二轮）：`this.X = v` 是**map 字段写**
               * （_ctx.self 指向字面量自身）——值按自身类型装箱。
               */
              if (currentClosureSelfMap) {
                const valType2 = v ? exprType(v) : 'long long';
                /** `this.f = null` 必须存 `SL_NULL`（与字面量对象字段同口径）。 */
                if (v && (v.type === 'NullLiteral' || v.type === 'Null')) {
                  return `${pad}sl_map_set(_c->self, "${propName}", sl_null());`;
                }
                return `${pad}sl_map_set(_c->self, "${propName}", ${boxValExpr(valType2, val)});`;
              }
              const access = (currentClassName && parentHasProperty(classDefs.get(currentClassName)?.superClass, propName))
                ? `self->_super.${propName}` : `self->${propName}`;
              /**
               * **字段赋值要持有自己的一份引用**（第七十九轮）。
               * `this.head = node` 里 `node` 是局部（作用域出口会释放），
               * 直接裸赋值的话字段随即悬空（scn_linked_list 堆损坏）。
               * 只对**借用型**右值（标识符/成员读取）补 retain；字面量与
               * 函数调用返回的是自有临时对象，不能再加（会泄漏且语义重复）。
               */
              const fTy = propTypeInCls(currentClassName, propName);
              if (fTy === 'SlMap*' && v && (v.type === 'Identifier' || v.type === 'Member')
                  && !val.includes('sl_map_retain(')) {
                return `${pad}${access} = sl_map_retain(${val});`;
              }
              if (fTy === 'SlArray*' && v && (v.type === 'Identifier' || v.type === 'Member')
                  && !val.includes('sl_arr_retain(')) {
                return `${pad}${access} = sl_arr_retain(${val});`;
              }
              return `${pad}${access} = ${fieldRhsForType(fTy, val, v)};`;
            }
            const fields = objectFields.get(objName);
            if (fields && fields.has(propName) && !objectVars.has(objName)) return `${pad}sl_${objName}_${propName} = ${val};`;
            if (instanceVars.has(objName)) {
              const cls = classDefs.get(instanceVars.get(objName)!);
              if (cls && cls.properties.has(propName)) {
                const pv = fieldRhsForType(cls.properties.get(propName)!, val, v);
                if (parentHasProperty(cls.superClass, propName)) return `${pad}${obj}->_super.${propName} = ${pv};`;
                return `${pad}${obj}->${propName} = ${pv};`;
              }
            }
            {
              const otn = exprType(t.object);
              if (otn.startsWith('Sl') && otn.endsWith('*') && otn !== 'SlArray*' && otn !== 'SlMap*') {
                const clsNameAs = clsFromCName(otn);
                const clsAs = classDefs.get(clsNameAs || '');
                if (clsAs && clsAs.properties.has(propName)) {
                  const pv = fieldRhsForType(clsAs.properties.get(propName)!, val, v);
                  if (parentHasProperty(clsAs.superClass, propName)) return `${pad}${obj}->_super.${propName} = ${pv};`;
                  return `${pad}${obj}->${propName} = ${pv};`;
                }
              }
            }
            if (t.object?.type === 'Identifier' && objectVars.has(objName)) {
              const valType = v ? exprType(v) : 'long long';
              return `${pad}sl_map_set(${obj}, "${propName}", ${boxValExpr(valType, val)});`;
            }
            const objType = exprType(t.object);
            if (objType === 'SlMap*') {
              const valType = v ? exprType(v) : 'long long';
              return `${pad}sl_map_set(${obj}, "${propName}", ${boxValExpr(valType, val)});`;
            }
            /**
             * **点号写路径的兜底：按映射写**（第四十四轮）。
             *
             * `current.left = node` 里 `current` 是从映射字段读出的值、静态类型
             * 停在 `long long`，上面几条全不命中 → 落到后面的数组兜底：
             * `sl_arr_ensure((SlArray*)sl_current, (left)+1)` —— 字段名被当地址变量，
             * gcc `'left' undeclared`（hell_suite_4 5 条）。
             * 数组没有点号字段，**dot 写只能是映射字段写**，这里直接收口。
             */
            {
              const valType = v ? exprType(v) : 'long long';
              const objMap = objType === 'SlMap*' ? obj : `(SlMap*)(${obj})`;
              return `${pad}sl_map_set(${objMap}, "${propName}", ${boxValExpr(valType, val)});`;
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
                : keyType === 'SlValue'
                  ? `sl_to_str(${prop})`
                  : `sl_to_str(${boxFnForType(keyType)}(${keyType === 'long long' ? '(long long)' : ''}${prop}))`;
              /** 动态值原样写回：字符串要复制、容器要 retain（运行时 helper）。 */
              if (valType === 'SlValue' && v?.type === 'Identifier') {
                return `${pad}sl_map_set_dynamic(${obj}, ${keyExpr}, sl_${v.name});`;
              }
              /**
               * `result[k] = a[k]`（值类型未知）：**整值拷贝**，别解箱。
               * `sl_to_int` 对映射/数组值返回 0，嵌套对象被写成整数 0，
               * 后续 `merged.b.x` 就是 NULL 解引用（`scn_deep_merge` 0xC0000005）。
               * `sl_map_set` 内部经 `sl_map_store_value` 会 retain，所有权正确。
               */
              if (valType === 'long long') {
                const rawVal = mapLookupValue(v);
                if (rawVal) return `${pad}sl_map_set(${obj}, ${keyExpr}, ${rawVal});`;
              }
              /**
               * **`m[k] = null` 必须存 `SL_NULL`**（第八十二轮）：此前按 long long
               * 装箱成 `SL_BOX_INT(0)`，读端的 `m[k] != null` 生成
               * `.type != SL_NULL` —— `SL_INT` 恒真，被"删除"的键仍算命中
               * （LRU 的 `cache[oldKey] = null` 淘汰失效，lruGet3=0）。
               */
              if (v && (v.type === 'NullLiteral' || v.type === 'Null')) {
                return `${pad}sl_map_set(${obj}, ${keyExpr}, sl_null());`;
              }
              /**
               * **闭包值写进映射**：`this.registry[type] = creator`。
               * `boxFnForType('SlClosure')` 会生成 `SL_BOX_INT(<结构体>)`
               * （aggregate value used where an integer was expected）；
               * 闭包按堆指针（SL_PTR）装箱，读回端解箱调用。
               */
              if (isClosureType(valType)) {
                return `${pad}sl_map_set(${obj}, ${keyExpr}, ${boxClosurePtr(val, valType)});`;
              }
              return `${pad}sl_map_set(${obj}, ${keyExpr}, ${boxValExpr(valType, val)});`;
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
            /* 下标本身可能是动态值（`parent[find(x)] = find(y)`）。 */
            const arrIdx = exprType(t.property) === 'SlValue' ? `sl_to_int(${prop})` : prop;
            if (arrValType === 'SlValue') return `${pad}{ sl_arr_ensure(${objSafe}, (${arrIdx})+1); sl_arr_set(${objSafe}, ${arrIdx}, ${val}); }`;
            if (arrElemT === 'double' || arrValType === 'double') return `${pad}{ sl_arr_ensure(${objSafe}, (${arrIdx})+1); sl_arr_set_dbl(${objSafe}, ${arrIdx}, (double)(${val})); }`;
            if (arrValType === 'long long') return `${pad}{ sl_arr_ensure(${objSafe}, (${arrIdx})+1); sl_arr_set_int(${objSafe}, ${arrIdx}, ${val}); }`;
            return `${pad}{ sl_arr_ensure(${objSafe}, (${arrIdx})+1); sl_arr_set(${objSafe}, ${arrIdx}, ${boxValExpr(arrValType, val)}); }`;
          }
        }
        const name = t?.name || (typeof t === 'string' ? t : 'v');
        /**
         * **按值捕获的外层局部数组：重新绑定改成就地替换内容**（第八十二轮）。
         *
         * 闭包捕获在 CLC 里是"每个闭包一份 ctx 拷贝"，`x = newOrder` /
         * `x = slice(x …)` 只重绑本闭包的副本：兄弟闭包仍看旧数组，旧数组还会被
         * `sl_release_arr` 释放（minHeap 的 pop 之后 `size`/`bubbleDown` 读到悬垂
         * 数组，pop2=5、size=4；LRU 的 get/put 各自看到不同的 order）。
         * 改成 `sl_arr_copy_into` 就地替换内容，保持**同一个数组对象**，所有
         * 共享者立即看到一致状态 —— 与 VM / 解释器的共享 cell 语义对齐。
         * 只对"按值捕获的 local"生效（按引用捕获本来就写穿，顶层捕获是指针）。
         */
        if (name && currentValueCapturedLocals?.has(name) && v && exprType(v) === 'SlArray*') {
          const rawRhs = cExpr(v);
          const t2 = rawRhs.trim();
          const ownsRhs = v.type === 'Call' || v.type === 'FunctionCall'
            || v.type === 'ArrayLiteral'
            || t2.startsWith('sl_arr_retain(') || t2.startsWith('sl_map_retain(')
            || t2.startsWith('({');
          const tmpInit = ownsRhs ? rawRhs : `sl_arr_retain(${rawRhs})`;
          return `${pad}{ SlArray* _ns = ${tmpInit}; sl_arr_copy_into(sl_${name}, _ns); sl_release_arr(_ns); }`;
        }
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
        if (v && (v.type === 'BinaryExpr' || v.type === 'Binary' || v.type === 'BinaryOp')
            && varType(name) !== 'SlValue') {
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
        /**
         * **闭包变量赋值：boxed 指针解箱**（第五十八轮）。`step1 = curriedAdd(1)`
         * —— 闭包调用返回的是 `long long`（闭包值被装成堆指针），目标是
         * `SlClosure` 结构体变量，必须解箱后才能继续调用。
         */
        const chainCallRhs = !!v && (v.type === 'Call' || v.type === 'FunctionCall')
          && (v.callee?.type === 'Call' || v.callee?.type === 'FunctionCall');
        if (name && varType(name) === 'SlClosure'
            && v && (v.type === 'Call' || v.type === 'FunctionCall')
            && ((v.callee?.type === 'Identifier' && isClosureVarName(v.callee.name)) || chainCallRhs)) {
          /* 调用点返回动态值（闭包混合返回）时，闭包指针在 `.pval` 里。 */
          rhs = exprType(v) === 'SlValue'
            ? `sl_closure_unbox1((long long)(intptr_t)(${rhs}).pval)`
            : `sl_closure_unbox1(${rhs})`;
        }
        /**
         * **闭包内写通顶层字符串变量**（第五十八轮）：`parseFactor` 里
         * `result = parseExpr()` 写的是顶层 `result`（char*），而值其实是数字。
         * C 侧补位级转型（`(char*)(long long)…`），读回处同样是位级转换
         * （`return (long long)((*_c->result))`），语义与解释器的动态值一致。
         */
        if (name && currentClosureCaptured?.has(name) && varType(name) === 'char*') {
          const rt = exprType(v);
          if (rt === 'long long' || rt === 'double') rhs = `(char*)(long long)(${rhs})`;
        }
        if (v && v.type === 'ArrayLiteral' && (v.elements || []).length === 0) {
          /**
           * 本函数局部的元素类型优先：`queue = []` 之后 `push(queue node)`
           * （node 是 keys 的字符串）把 queue 的元素登记为 `char*`，但这里若只查
           * 全局按名列就会建成 i32 数组，读侧 `sl_arr_get` 把字符串 token 变 0
           * （scn_hell_suite_4 的 topologicalSort 0xC0000005）。
           */
          const ee = (currentFuncName ? funcLocalArrayElemTypes.get(currentFuncName)?.get(name) : undefined)
            || arrayElementTypes.get(name)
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
          const localT = funcLocalVarTypes.get(currentFuncName)?.get(name);
          currentFuncName = null;
          const topT = varType(name);
          currentFuncName = savedCfnVt;
          /**
           * **第三十六轮的 shadow 规则要同步到这里**：函数内同名容器已是局部
           * 声明（`SlArray* sl_result`），不能再按全局 `char*` 生成保存/恢复
           * 包装（`char* _old = sl_result; sl_result = sl_arr_new(…);` —— 实测
           * scn_union_find 的 `result = []`）。只有未 shadow 时才用全局类型。
           */
          const shadowed = !!localT && localT !== topT
            && (localT === 'SlArray*' || localT === 'SlMap*' || localT === 'SlSet*' || isClosureType(localT)
              || localT === 'SlValue'
              /* 用户类指针（`SlClsSet*`）：局部是类实例、全局同名是 char*（实测
               * scn_tuple_set 的 `Set.union` 里 `result`，保存/恢复包装错按 char* 生成）。 */
              || (localT.startsWith('Sl') && localT.endsWith('*'))
              || (topT === 'char*' && (localT === 'long long' || localT === 'double')));
          vt = shadowed ? localT! : topT;
        }
        /**
         * **写穿顶层动态变量**：闭包里 `saved = resolve` 的目标是顶层 `SlValue`，
         * 闭包自身的推断（`SlClosure`）不能当成目标类型 —— 按动态槽赋值（装箱），
         * 否则把结构体直接赋给 `SlValue` 全局。
         */
        if (topLocals.has(name) && vt !== 'SlValue') {
          const savedCfnDyn = currentFuncName;
          currentFuncName = null;
          const topDynT = varType(name);
          currentFuncName = savedCfnDyn;
          if (topDynT === 'SlValue') vt = 'SlValue';
        }
        /**
         * **动态值局部变量**（第七十九轮后续）：`v = obj[k]` 的值类型未知，
         * 但 `v` 之后只被 `type(v)` / 传给用户函数 / 原样写回容器使用。
         * 解释器里它就是一个 `SlValue`（可以是数字、字符串、映射……）；
         * 按 `long long` 生成会把映射值解箱成 0，后续 `obj2.b.c` 就是
         * NULL 解引用（scn_object_utilities 的 deepClone）。
         * 这里保持完整的 `SlValue`，读点不动所有权（借用），写回容器时
         * `sl_map_set_dynamic` 再补一次字符串复制 / 引用计数。
         */
        if (vt === 'SlValue') {
          return dynamicValueAssign(name, v, pad);
        }
        /**
         * **动态右值赋给静态目标**（闭包/方法的 `SlValue` 返回值）：
         * 按目标类型解箱。`retry` 的 `r = operation()`（r 是 long long）就是这种。
         */
        if (v && exprType(v) === 'SlValue') {
          const rhsDyn = cExpr(v);
          if (vt === 'long long' || vt === 'bool') return `${pad}sl_${name} = sl_to_int(${rhsDyn});`;
          if (vt === 'double') return `${pad}sl_${name} = sl_to_dbl(${rhsDyn});`;
          if (vt === 'char*') {
            return `${pad}{ char* _old = sl_${name}; sl_${name} = sl_val_to_str_owned(${rhsDyn}); ${strOldRelease(name)} }`;
          }
          if (vt === 'SlArray*') return `${pad}sl_${name} = sl_arr_retain((${rhsDyn}).aval);`;
          if (vt === 'SlMap*') return `${pad}sl_${name} = sl_map_retain((${rhsDyn}).mval);`;
        }
        if (vt === 'char*') {
          if (v && (v.type === 'StringLiteral' || v.type === 'TextLiteral')) {
            return `${pad}{ char* _old = sl_${name}; sl_${name} = strdup(${rhs}); ${strOldRelease(name)} }`;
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
                return `${pad}{ char* _old = sl_${name}; ${strSrcAssign(__src)} sl_${name} = _src; ${strOldRelease(name)} }`;
              }
            }
          }
          if (v && v.type === 'Member' && !v.computed) {
            const __pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
            /**
             * 接收者是**类实例且类有该字段**时不要走映射读取：`result = sm.s`
             * 应生成 `sl_sm->s`；映射分支会生成 `sl_map_get(sl_sm, …)`
             * （incompatible pointer，scn_agent_state）。落到下面的借用分支。
             */
            const __on = v.object?.type === 'Identifier' ? v.object.name : '';
            const __isClsProp = !!(__on && instanceVars.has(__on)
              && classDefs.get(instanceVars.get(__on)!)?.properties.has(__pn));
            if (__pn && !__isClsProp) {
              const __src = `sl_map_get(${mapObjectForField(v.object, __pn)}, "${__pn}", SL_BOX_STR("")).sval`;
              return `${pad}{ char* _old = sl_${name}; ${strSrcAssign(__src)} sl_${name} = _src; ${strOldRelease(name)} }`;
            }
          }
          /**
           * `char*` 目标 + **映射下标**右值（`nextState = stateTransitions[event]`）：
           * 值与前面非下标分支同理，按字符串取；否则 `sl_to_int(...)` 的整数被赋给
           * `char*`（实测 scn_fsm_advanced）。
           */
          if (v && v.type === 'Member' && v.computed && exprType(v.object) === 'SlMap*') {
            const __src = `sl_map_get(${cExpr(v.object)}, ${cExpr(v.property)}, sl_null()).sval`;
            return `${pad}{ char* _old = sl_${name}; ${strSrcAssign(__src)} sl_${name} = _src; ${strOldRelease(name)} }`;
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
            const __rhs2 = rhs.trim().endsWith('.sval') ? rhs.trim() : `(${rhs})`;
            return `${pad}{ char* _old = sl_${name}; ${strSrcAssign(__rhs2)} sl_${name} = _src; ${strOldRelease(name)} }`;
          }
          return `${pad}{ char* _old = sl_${name}; sl_${name} = ${rhs}; ${strOldRelease(name)} }`;
        }
        if (vt === 'SlArray*' || vt === 'SlMap*' || vt === 'SlSet*') {
          /**
           * **形参是借用的**（第四十九轮）：闭包/函数参数由**调用方**持有引用，
           * 重新赋值只应重绑本地名字，**不能释放旧值** ——
           * `backtrack` 里 `path = slice(path 0 len(path) - 1)` 释放了调用方
           * 仍在使用的数组，随后再释放一次即 STATUS_HEAP_CORRUPTION。
           */
          if ((currentFuncParams || []).includes(name)) {
            return `${pad}sl_${name} = ${rhs};`;
          }
        }
        /**
         * **容器变量之间的赋值是别名，要 retain**（第五十五轮）。
         *
         * `dp = next` 让两个变量指向同一个 SlMap，引用计数仍是 1；出口的
         * genCleanup 对两个变量各释放一次 → 双重释放（实测
         * `scn_subset_dp` 的 `findTargetSumWays` 0xC0000374）。
         * 其余 RHS 形态（字面量 / `slice(...)` 等调用 / 成员读取）都是**自有**的
         * 新对象（成员读取已在 cExpr 里 retain），不能再加。
         */
        /**
         * **容器声明的变量被写入字符串**（解释器动态类型：`result = mw.execute(…)`
         * 之后 `result = "OK:" + …`）。C 只有一个静态类型，按位存入即可：
         * 生成 `sl_result = (SlMap*)(void*)(sl_strcat(…))`，避免 incompatible pointer
         * （scn_middleware_pattern）。
         */
        if ((vt === 'SlMap*' || vt === 'SlArray*' || vt === 'SlSet*') && v
            && exprType(v) === 'char*') {
          return `${pad}sl_${name} = (${vt})(void*)(${rhs});`;
        }
        if (vt === 'SlArray*') {
          const rhsA = v && (v.type === 'Identifier'
            || (v.type === 'Member' && exprType(v) === 'SlArray*' && !rhs.includes('sl_arr_retain(')))
            ? `sl_arr_retain(${rhs})` : rhs;
          return `${pad}{ SlArray* _old = sl_${name}; sl_${name} = ${rhsA}; sl_release_arr(_old); }`;
        }
        if (vt === 'SlMap*') {
          /**
           * **计算成员读的兜底**：`node = node[char]` 里没有值类型证据时，
           * `exprType` 给 `long long`，读点生成 `sl_to_int(sl_map_get(…))`
           * —— 映射被当整数（恒 0）再赋给 `SlMap*` 局部，直接 int→pointer
           * （scn_trie 的 search/startsWith）。目标已是 `SlMap*`，按 `.mval`
           * 读并 retain 才是与"局部持有自己一份引用"一致的唯一解释。
           */
          if (v && v.type === 'Member' && v.computed && exprType(v) === 'long long'
              && v.object?.type === 'Identifier') {
            const keyExpr = mapKeyExpr(v.property, cExpr(v.property));
            const mv = `sl_map_retain((sl_map_get(${cExpr(v.object)}, ${keyExpr}, sl_null())).mval)`;
            return `${pad}{ SlMap* _old = sl_${name}; sl_${name} = ${mv}; sl_release_map(_old); }`;
          }
          /**
           * **非计算成员读的同一兜底**：`node = this.root`（闭包里是
           * `_c->self.root`）没有字段类型证据时，cExpr 给
           * `sl_to_int(sl_map_get(…))`，赋给 `SlMap*` 直接 int→pointer
           * （scn_hell_suite_4 的 trie 闭包 3 条）。按 `.mval` 读并 retain。
           */
          if (v && v.type === 'Member' && !v.computed && exprType(v) === 'long long') {
            const __pn = typeof v.property === 'string' ? v.property : (v.property?.name || '');
            if (__pn) {
              const mv = `sl_map_retain(sl_map_get(${mapObjectForField(v.object, __pn)}, "${__pn}", sl_null()).mval)`;
              return `${pad}{ SlMap* _old = sl_${name}; sl_${name} = ${mv}; sl_release_map(_old); }`;
            }
          }
          /**
           * 成员读取（`current = this.head`）与标识符一样是**借用**：
           * cExpr 对类字段直接生成 `self->head`，不加 retain；局部变量在作用域
           * 出口会释放自己那一份，不 retain 就会把字段还持有/借给别人的对象释放掉
           * （scn_linked_list 堆损坏）。已经带 `sl_map_retain(` 的成员读取
           * （`current.next` 走 `.mval` 分支）不重复加。
           */
          const rhsM = v && (v.type === 'Identifier'
            || (v.type === 'Member' && exprType(v) === 'SlMap*' && !rhs.includes('sl_map_retain(')))
            ? `sl_map_retain(${rhs})` : rhs;
          return `${pad}{ SlMap* _old = sl_${name}; sl_${name} = ${rhsM}; sl_release_map(_old); }`;
        }
        /**
         * **同名变量既作容器又作标量时的位保持赋值**（第六十二轮）。
         *
         * 解释器是动态类型：`row = []`（数组）之后 `row = cell[1]`（数字）都合法。
         * C 只有一个静态类型，分析期以后一次赋值把 `row` 定为 long long，于是
         * `row = []` 生成 `sl_row = sl_arr_new(64);`（gcc: assignment to
         * 'long long' from 'SlArray *'，scn_grid_algorithms）。数组字面量按指针位
         * 存进整数变量，标量运算保持正确；容器用法在读/写处补 `(SlArray*)` 强转。
         */
        if (vt === 'long long' && v) {
          const containerRt = exprType(v);
          if (containerRt === 'SlArray*' || containerRt === 'SlMap*' || containerRt === 'SlSet*'
              || containerRt === 'char*'
              || (containerRt.startsWith('Sl') && containerRt.endsWith('*'))) {
            rhs = `(long long)(void*)(${rhs})`;
          }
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
        if (vt === 'SlValue') {
          return dynamicValueAssign(name, initVal, pad);
        }
        if (vt === 'char*' && initVal && (initVal.type === 'StringLiteral' || initVal.type === 'TextLiteral')) {
          return `${pad}sl_${name} = strdup(${value});`;
        }
        /**
         * `char*` 声明的初始化若来自**借用**（标识符 / 成员 / 容器取值 / 借用返回），
         * 必须在声明处就拿一份自有副本：函数出口的 genCleanup 会 `sl_release_str`，
         * 直接持有借用指针会把容器内部（如 `FONT[digit][row]` 的字模字符串）释放掉。
         * 实测 digit_nn.seed：第一轮 0..9 正常，第二轮访问 FONT 时堆损坏 (0xC0000374)。
         */
        if (vt === 'char*' && initVal
            && (initVal.type === 'Identifier' || initVal.type === 'Member' || callReturnsBorrowedString(initVal))) {
          const owned = value.trim().endsWith('.sval')
            ? `sl_val_to_str_owned_or_null(${value.trim().slice(0, -5)})`
            : `(${value} ? strdup(${value}) : NULL)`;
          return `${pad}sl_${name} = ${owned};`;
        }
        return `${pad}sl_${name} = ${value};`;
      }
      case 'If':
      case 'IfStatement': {
        const cond = condExpr(stmt.condition || stmt.test);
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
        const cond = condExpr(stmt.condition || stmt.test);
        const body = (stmt.body || []);
        if (currentForcedEnc) {
          const bodyCode = body.map((s: any) => cStmt(s, indent + 1)).join('\n');
          const whileGetMatches = bodyCode.match(/sl_arr_get\(sl_(\w+),/g);
          const whileHasPush = /sl_arr_push/.test(bodyCode);
          const whileUnsafeArrSet = /sl_arr_set\(/.test(bodyCode) || /sl_arr_set_dbl\(/.test(bodyCode) || /sl_arr_set_int\(/.test(bodyCode);
          if (whileGetMatches && !whileHasPush && !whileUnsafeArrSet && whileGetMatches.length > 0) {
            const uniqueArrs = acaeStableArrays(
              [...new Set(whileGetMatches.map((m: string) => m.match(/sl_arr_get\(sl_(\w+),/)![1]))] as string[],
              bodyCode
            );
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
        /**
         * **`sl_arr_set_int` 允许被 ACAE 剥掉**（2026-11-23，粒子碰撞循环）。
         *
         * `x[i] = v` 生成 `{ sl_arr_ensure(sl_x, i+1); sl_arr_set_int(sl_x, i, v); }`，
         * `acaeRewriteSlArrSetIntForArray` 能把它改写成 `_sl_r_x[i] = v`。原先这里
         * 一律拦下含 set_int 的循环，于是「边读边写」的循环（碰撞、积分、扫掠）
         * 全部退回每次元素访问都重新做编码分派：实测 3000 颗粒子每对 2.02ns，
         * 分派提到循环外只要 1.05ns。
         *
         * 放开的前提（下面 `intSetsPeelable` 检查）：int 写的目标数组必须都在
         * `uniqueArrs` 里（读的也是同一批变量），这样 `_sl_r_x` 与写目标同源，
         * 且 `sl_arr_ensure` 之后会刷新指针（`acaeRefreshI32AfterEnsure`，realloc 会搬缓冲区）。
         *
         * `sl_arr_set` / `sl_arr_set_dbl` 不能剥：前者可能把编码升到 MIXED（装箱），
         * 后者升到 F64，都会让循环外那次 `_enc` 判定失效。
         */
        const whileHasBoxedArrSet = /sl_arr_set\(/.test(bodyCode) || /sl_arr_set_dbl\(/.test(bodyCode);
        /**
         * **含映射/闭包操作的循环不做标量特化**（第四十四轮）：特化会把循环里
         * 被赋值的变量统一降级成 `int _si_x`（`acaeI32ShadowVars`），
         * 指针（映射节点）被截成 int → `assignment to 'long long' from 'SlMap*'`
         * 与 `sl_box_map((int))` 系列错误（实测 scn_skip_list 3→9）。
         * 数值特化只对纯数值循环成立。
         */
        const whileHasMapOps = /sl_map_set|sl_map_get|sl_closure|sl_map_keys|sl_map\(/.test(bodyCode);
        const whileHasNestedEncDispatch = /SL_ENC_I32|SL_ENC_I64/.test(bodyCode);
        if (whileGetMatches && !whileHasPush && !whileHasBoxedArrSet && !whileHasMapOps && whileGetMatches.length > 0) {
          const uniqueArrs = acaeStableArrays(
            [...new Set(whileGetMatches.map((m: string) => m.match(/sl_arr_get\(sl_(\w+),/)![1]))] as string[],
            bodyCode
          );
          const whileIntSetTargets = [...new Set((bodyCode.match(/sl_arr_set_int\(sl_(\w+),/g) || [])
            .map((m: string) => m.match(/sl_arr_set_int\(sl_(\w+),/)![1]))] as string[];
          /**
           * 每个 int 写目标都必须是本次要提升的读数组，否则保留原样（见上）。
           * `SEED_CLC_ACAE_SET=0` 只关「写循环的剥离」，读循环照旧
           * （否则 A/B 的对照组成不了「改前的形状」，会把读循环的收益也记到这次改动账上）。
           */
          const intSetsPeelable = whileIntSetTargets.length === 0 || (
            process.env.SEED_CLC_ACAE_SET !== '0'
            && !acaeHasWideIntStoreLiteral(bodyCode)
            /**
             * 体内已有嵌套的编码分派块时不剥 set：嵌套块会**重新声明**同名 `_sl_r_x`，
             * 内层 `sl_arr_ensure` 触发的 realloc 只刷新内层指针，外层循环手里那份
             * 就悬垂了。这类循环保持原样（外层本来也拿不到什么收益）。
             */
            && !whileHasNestedEncDispatch
            && whileIntSetTargets.every((t: string) => uniqueArrs.includes(t))
          );
          if (uniqueArrs.length >= 1 && uniqueArrs.length <= 8 && intSetsPeelable) {
            const shareEnc = acaeArraysShareEncodingExpr(uniqueArrs);
            /**
             * **len 缓存**（2026-11-24）：读守卫用 `sl_x->len` 时每轮要两次 load
             * （全局指针 + 字段），粒子碰撞 6.2 → 11.7ms/帧。循环外把 len 也缓存成
             * `int _sl_n_x`，热路径回到「一次比较 + 一次 load」。
             *
             * 前提：循环体不会**间接**改 len。`push` / 盒装写已被闸门拦下，
             * ACAE 自己的写守卫会在 `sl_arr_extend_i32` 后刷新 `_sl_n_x`；
             * 但循环体里调用**用户函数**时函数内部可能 push 同一个数组 ——
             * 那种循环退回每次读 `sl_x->len`（正确性优先，收益本来就有限）。
             */
            const lenCacheSafe = !clcBodyCallsUserFunction(body, (n) => funcReturnTypes.has(n));
            /**
             * `_sl_n_*` 只声明在 i32 分支里；i64 分支沿用 `sl_x->len`。
             * 嵌套编码分派路径（`whileHasNestedEncDispatch`）本身不剥 set，
             * 且 body 由 currentForcedEnc 二次生成，保持旧形态更稳。
             */
            const useLenCache = lenCacheSafe && !whileHasNestedEncDispatch;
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
              i32Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i32', useLenCache);
              i64Body = acaeBodyWithDirectGetsSets(bodyCode, uniqueArrs, 'i64');
              fallbackBody = bodyCode;
            }
            /** 循环里有 int 写 → `_sl_r_x` 可能被 ensure 的 realloc 弄成悬垂（见 acaeRefreshI32AfterEnsure）。 */
            if (whileIntSetTargets.length > 0) {
              for (const a of uniqueArrs) i32Body = acaeRefreshI32AfterEnsure(i32Body, a);
            }
            const i32Decls = acaeI32RestrictDecls(uniqueArrs, useLenCache);
            /**
             * ACAE 的 `int _si_*` 影子只能给标量用（第六十一轮）：
             * `bi = bodies[ai]` 的 bi 是 `SlArray*`，影子成 int 后与
             * `.aval` 赋值互斥（bench_industry 的 advance/energy）。
             */
            let acaeExcl: Set<string> | undefined = arrayVars;
            {
              const fvtA = currentFuncName ? funcLocalVarTypes.get(currentFuncName) : undefined;
              /**
               * 非标量局部都不能做 `int _si_*` 影子：容器、字符串、**类实例指针**
               * （`SlMob* mob` → `int _si_mob = (int)sl_mob` 后 `->` 全错，
               * clc_reliability_dungeon 19 条）以及闭包结构体。
               */
              const nonScalar = (t: string) => t === 'char*' || t === 'SlArray*' || t === 'SlMap*'
                || t === 'double' || t === 'float'
                || (t.startsWith('Sl') && t.endsWith('*')) || isClosureType(t);
              let needs = false;
              if (fvtA) {
                for (const [, tA] of fvtA) {
                  if (nonScalar(tA)) { needs = true; break; }
                }
              }
              if (needs && fvtA) {
                acaeExcl = new Set(arrayVars);
                for (const [kA, tA] of fvtA) {
                  if (nonScalar(tA)) acaeExcl.add(kA);
                }
              }
            }
            const i32Shadow = acaeI32ShadowVars(i32Body, acaeExcl, (n: string) => {
              /**
               * 顶层/函数内的类实例指针、闭包结构体都不做 int 影子（见上）。
               * **浮点也必须排除**：`int _si_gC = (int)sl_gC` 会把 cos/sin 截成 0，
               * 物理渲染的旋转判定随后恒真（physics2d_ascii 的整屏 `=`）。
               */
              const t = varType(n);
              return t === 'char*' || t === 'SlArray*' || t === 'SlMap*'
                || t === 'double' || t === 'float'
                || (t.startsWith('Sl') && t.endsWith('*')) || isClosureType(t);
            });
            const condHasParticleCount = /\bsl_particleCount\b/.test(cond);
            let i32Cond = condHasParticleCount ? cond.replace(/\bsl_particleCount\b/g, '_n') : cond;
            const i32Prefix = condHasParticleCount ? `const int _n = (int)sl_particleCount; ` : '';
            const i32GlobalScalars = new Set<string>();
            /**
             * 这份白名单来自粒子 demo 的全局标量（W/H/…），但 `H`、`W` 是很常见的
             * 用户全局名。若不看类型就做 `const int _i_H = (int)sl_H`，会把**数组指针**
             * 截断成 int（实测 digit_nn.seed 的隐层缓冲 H 触发，生成 C 静默算错）。
             * 因此只有"确实是整数标量"的全局才允许做 int 影子。
             */
            const canIntShadowGlobal = (n: string) => {
              const t = varType(n);
              return t !== 'char*' && t !== 'SlArray*' && t !== 'SlMap*'
                && t !== 'double' && t !== 'float'
                && !(t.startsWith('Sl') && t.endsWith('*'));
            };
            const i32GlobalRe = /\bsl_(W|H|BGSTEP|MAXF|FIXED_PARTICLE_N|STOP_AT_FRAMES|PIXEL_HUD)\b/g;
            let i32gm: RegExpExecArray | null;
            while ((i32gm = i32GlobalRe.exec(i32Body + ' ' + i32Cond)) !== null) {
              if (!canIntShadowGlobal(i32gm[1])) continue;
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
          const svName = svMatch[1];
          // 同名数组/浮点/字符串全局不得做 int 标量优化（见上方 i32GlobalScalars 注释）
          const svT = varType(svName);
          if (svT === 'char*' || svT === 'SlArray*' || svT === 'SlMap*'
            || svT === 'double' || svT === 'float'
            || (svT.startsWith('Sl') && svT.endsWith('*'))) continue;
          scalarIntVars.add(svName);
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
        {
          const loopBoundMatch = cond.match(/_wl_(\w+)\s*<\s*(\d+)/) || cond.match(/sl_(\w+)\s*<\s*(\d+)/);
          const loopIterCount = loopBoundMatch ? parseInt(loopBoundMatch[2]) : 0;
          const sbCode = genStringBuilderLoop({
            header: `while (${cond})`,
            bodyCode, bodyAst: body, pad,
            loopIterCount, loopVarShadow,
            forcePlain: !!currentForcedEnc,
          });
          if (sbCode) return sbCode;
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
              || varType(iterExpr.name) === 'SlArray*'
              /* 形参：调用点已给元素类型，或全局有名级证据（第六十一轮）。 */
              || (currentFuncName && funcParamElemTypes.get(currentFuncName)?.has(iterExpr.name))
              || arrayElementTypes.has(iterExpr.name))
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
        const _fieldElemHint = (() => {
          if (!iterIsMember) return '';
          const objE = iterExpr.object;
          const objT0 = objE ? exprType(objE) : '';
          const objIsCls = (objE?.type === 'Identifier' && objE.name === 'this')
            || (typeof objT0 === 'string' && objT0.startsWith('Sl') && objT0.endsWith('*')
                && objT0 !== 'SlArray*' && objT0 !== 'SlMap*' && objT0 !== 'SlSet*');
          if (!objIsCls) return '';
          const f = typeof iterExpr.property === 'string' ? iterExpr.property : (iterExpr.property?.name || '');
          return f && classFieldElemTypes.has(f)
            ? classFieldElemTypes.get(f)!
            : (f && classFieldPushSeen.has(f) ? 'long long' : '');
        })();
        const _elemForBody = _fieldElemHint ? _fieldElemHint : ((_elemForBody0 && _elemForBody0 !== 'long long')
          ? _elemForBody0
          : (iterIsMember
              ? (() => {
                  /**
                   * 成员迭代的元素类型，证据顺序：
                   * 本函数 `push(m[k] v)`（`funcMapArrayElemTypes`）→
                   * 顶层映射字面量（`topMapArrayElemTypes`）→ 默认 `SlMap*`。
                   */
                  const rn = iterExpr?.object?.type === 'Identifier' ? iterExpr.object.name : '';
                  let fnHint = rn && currentFuncName
                    ? funcLocalMapArrayElemTypes.get(currentFuncName)?.get(rn) : undefined;
                  /**
                   * **闭包继承外层函数的映射值数组元素类型**（第六十一轮）。
                   * `buildGraph` 里 `push(graph[u] v)` 已给出元素类型，闭包 `dfs`
                   * 里 `for neighbor in graph[node]` 却拿不到 → 默认 `SlMap*`，
                   * `visited[neighbor]` 生成 `sl_str_from_int(<SlMap*>)`
                   * （scn_tree_problems 1 条）。
                   */
                  if (!fnHint && rn && currentClosureOuterFn) {
                    fnHint = funcLocalMapArrayElemTypes.get(currentClosureOuterFn)?.get(rn);
                  }
                  /**
                   * **兄弟闭包登记的同一映射名**（第六十一轮）：`graph` 的元素类型
                   * 来自 `buildGraph` 里的 `push(graph[u] v)`，`dfs` 是另一个兄弟闭包。
                   * 只接受非 `SlMap*` 的明确结论，避免把"没证据"的默认值引进来。
                   */
                  if (!fnHint && rn) {
                    for (const mVal of funcLocalMapArrayElemTypes.values()) {
                      const cand = mVal.get(rn);
                      if (cand && cand !== 'SlMap*') { fnHint = cand; break; }
                    }
                  }
                  // `for x in this.<field>`：类字段元素类型（push 登记）。
                  const fldHint = thisFieldNameOf(iterExpr);
                  if (fldHint && classFieldElemTypes.has(fldHint)) return classFieldElemTypes.get(fldHint)!;
                  /**
                   * `for x in this.<f>[k]`：字段是"映射→数组"（`this.requests[key]`）。
                   * 元素类型沿用该字段的 push 登记（scn_rate_limiter 的时间戳是整数）。
                   */
                  if (iterExpr?.computed && iterExpr.object?.type === 'Member') {
                    const f2 = thisFieldNameOf(iterExpr.object);
                    if (f2) {
                      if (classFieldElemTypes.has(f2)) return classFieldElemTypes.get(f2)!;
                      if (classFieldPushSeen.has(f2)) return 'long long';
                    }
                  }
                  return fnHint || (rn && topMapArrayElemTypes.get(rn)) || 'SlMap*';
                })()
              : (iterIsSet ? 'char*'
                  : (iterIsCallArray ? (callElemT || 'char*') : _elemForBody0))));
        const _prevElem = forInElemTypes.get(keyVar);
        /**
         * **循环变量一律遮蔽外层同名变量**（第三十九轮）：原来只在元素类型
         * 非 `long long` 时才登记，于是 `for a in args { push(newArgs a) }`
         * 里 `a` 继续按外层同名局部（`a = []` → SlArray*）取值 →
         * `sl_box_arr(sl_a)` 对上 `long long`（实测 hell_suite_2 柯里化闭包）。
         * 循环体内的名字语义就是元素，必须无条件覆盖。
         */
        if (_elemForBody) forInElemTypes.set(keyVar, _elemForBody);
        /** 元素是容器 ⇒ 取到的是宿主内部指针（借用），cleanup 不得释放。 */
        if (_elemForBody === 'SlArray*' || _elemForBody === 'SlMap*' || _elemForBody === 'char*') markBorrowedContainer(keyVar);
        const genLoopBody = () => body.map((s: any) => cStmt(s, indent + 1)).join('\n');
        const bodyCode = genLoopBody();
        if (_elemForBody) {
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
          && (arrayVars.has(iterExpr.name) || funcParamAnnotElemTypes.get(currentFuncName || '')?.has(iterExpr.name)
              || (currentFuncParams || []).includes(iterExpr.name));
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
          const objIsClassPtr = !!(objT.startsWith('Sl') && objT.endsWith('*')
            && objT !== 'SlArray*' && objT !== 'SlMap*' && objT !== 'SlSet*');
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
          const iterIsMapField = !objIsClassPtr && (objT === 'SlMap*'
            || (!!iterHint && iterHint !== 'long long')
            || (!!propNm && fieldArrayNameHints.has(propNm)));
          /**
           * **计算下标迭代（`for x in m[k]`）必须用真实键表达式**（第五十轮）。
           *
           * 原先不管 computed 与否都拼 `"${propNm}"`，而 computed 的 `property`
           * 是**键表达式本身**（`graph[node]` 里是标识符 `node`）—— 于是生成
           * `sl_map_get(graph, "node", …)`，读的是字面字段 "node"：
           * scn_graph_algorithms 的 dfs 闭包里 `for neighbor in graph[node]`
           * 就是这样（`sl_neighbor` 类型/键全错，4 条）。
           */
          const iterKeyIsString = iterExpr.computed
            ? (iterExpr.property?.type === 'StringLiteral' || iterExpr.property?.type === 'TextLiteral'
                || exprType(iterExpr.property) === 'char*')
            : true;
          const iterKeyExpr = iterExpr.computed
            ? (() => {
                const kc = cExpr(iterExpr.property);
                return iterKeyIsString ? kc : `sl_str_from_int(${kc})`;
              })()
            : `"${propNm}"`;
          const materialized = objIsClassPtr
            ? cExpr(iterExpr)
            : (iterIsMapField && (propNm || iterExpr.computed)
              ? `sl_map_get(${mapObjectForField(objExpr, propNm)}, ${iterKeyExpr}, sl_null()).aval`
              : cExpr(iterExpr));
          const elemT = objIsClassPtr && propNm && classFieldElemTypes.has(propNm)
            ? classFieldElemTypes.get(propNm)!
            : (_elemForBody || 'SlMap*');
          const itName = `_fit_${keyVar}`;
          let decl: string;
          let access: string;
          if (elemT === 'SlMap*') { decl = 'SlMap*'; access = `sl_arr_getval(${itName}, _i).mval`; }
          else if (isClosureType(elemT)) { decl = elemT; access = closureElemAccess(elemT, `sl_arr_getval(${itName}, _i)`); }
          else if (elemT === 'char*') { decl = 'char*'; access = `sl_arr_getval(${itName}, _i).sval`; }
          else if (elemT === 'SlArray*') { decl = 'SlArray*'; access = `sl_arr_getval(${itName}, _i).aval`; }
          else if (elemT.startsWith('Sl') && elemT.endsWith('*') && elemT !== 'SlSet*') {
            decl = elemT; access = `(${elemT})sl_arr_getval(${itName}, _i).pval`;
          }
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
          /** 元素类型未知（默认 long long）时，回退到**循环变量自己的用法结论**。 */
          const keyVarElemT = varType(keyVar);
          /**
           * 形参数组的元素类型**只信调用点证据**：循环变量名是全局共享的，
           * `for x in arr` 的 `x` 会被同文件另一个 `for x in dp`（dp 是二维）
           * 污染成 `SlArray*`，于是 arr 的元素读出 `.aval`
           * （实测 scn_dynamic_programming）。
           */
          const iterNameIsParam = (currentFuncParams || []).includes(iterExpr.name);
          const iterNameHasLocalElem = !!(currentFuncName
            && funcLocalArrayElemTypes.get(currentFuncName)?.has(iterExpr.name));
          const elemType = (() => {
            const t = arrayElemTypeOf(iterExpr.name);
            if (t && t !== 'long long') return t;
            if (iterNameIsParam || iterNameHasLocalElem) return 'long long';
            /**
             * **循环变量是字符串/映射 ⇒ 元素就是该类型**（第六十四轮）。
             *
             * `chars = split(str "")` 的元素类型没有登记到 `chars` 上，`for char in chars`
             * 于是走 i32 快路径 `long long sl_char = sl_chars->i32[_i];`，循环体
             * `charAt(char 0)` 变成把整数传给 `const char*`（scn_hash_map 4 条）。
             * 循环变量被当字符串/映射/数组/浮点用时，元素类型就是它 ——
             * 与"循环变量是容器 ⇒ 迭代对象按数组"同一类用法证据。
             */
            if (keyVarElemT === 'char*' || keyVarElemT === 'SlMap*'
                || keyVarElemT === 'SlArray*' || keyVarElemT === 'double'
                || isClosureType(keyVarElemT)) return keyVarElemT;
            return t;
          })();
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
          } else if (isClosureType(elemType)) {
            elemDecl = elemType; elemAccess = closureElemAccess(elemType, `sl_arr_getval(sl_${iterExpr.name}, _i)`);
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
              // 与 while 共用 StringBuilder 生成：for i in range(n) 里的 s = s + x
              // 原先完全没被优化，10 万次拼接仍是 O(N²)。这里只处理常量上下界，
              // 变量上界照常走无预分配路径（SlStrBuf 自己会 realloc）。
              const rangeLoopIterCount = /^-?\d+$/.test(startExpr) && /^-?\d+$/.test(endExpr)
                ? Math.max(0, Number(endExpr) - Number(startExpr)) : 0;
              const sbRangeCode = genStringBuilderLoop({
                header: `for (long long sl_${keyVar} = ${startExpr}; sl_${keyVar} < ${endExpr}; sl_${keyVar}++)`,
                bodyCode, bodyAst: body, pad,
                loopIterCount: rangeLoopIterCount,
                forcePlain: !!currentForcedEnc,
              });
              if (sbRangeCode) return sbRangeCode;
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
        /**
         * **循环变量是容器 ⇒ 迭代表达式必是数组**（第三十八轮）。
         *
         * 形参从未被调用的函数（`accountsMerge(accounts)` 没有调用点）没有
         * 调用点证据，`exprType(accounts)` 落 `long long`，for-in 于是走数值
         * 兜底：`for (long long _i = 0; _i < (long long)sl_accounts; _i++) {
         * long long sl_account = _i; }` —— 而同函数里 `account[0]` 的用法证据
         * 已把 `account` 登记成 `SlArray*`（局部声明都生成了），两处冲突
         * （`sl_arr_get(sl_account, 0)` / `sl_account->encoding` / `sl_arr_len`）。
         *
         * 判据用**生成期已定的局部类型**（局部声明先于 for-in 生成），
         * 把迭代表达式补 `(SlArray*)` 位保持强转后按数组迭代。
         */
        let keyContainerT = varType(keyVar);
        {
          // `for x in this.<field>`：类字段元素类型（push 登记）优先于按名字的全局表。
          const fld0 = thisFieldNameOf(iterExpr);
          if (fld0 && classFieldElemTypes.has(fld0)) keyContainerT = classFieldElemTypes.get(fld0)!;
        }
        /**
         * **循环变量是字符串 ⇒ 迭代对象按数组处理**（第六十二轮）。
         *
         * `fn findWords(board words)` 没有被调用过，`words` 的类型只能靠用法：
         * 循环体里把 `word` 当字符串用（`len(word)` / `charAt(word i)`），
         * 它被登记成 `char*`，而 `words` 仍是 long long —— 于是落到数值兜底
         * `long long sl_word = _i;`，随后 `push(result word)` 生成
         * `sl_str(sl_word)`（gcc: makes pointer from integer）。
         * 与第三十八轮"循环变量是容器 ⇒ 迭代表达式必是数组"同一判据，
         * 这里补上字符串元素。
         */
        const iterIsArrLike = iterType === 'SlArray*'
          || ((keyContainerT === 'SlArray*' || keyContainerT === 'SlMap*' || keyContainerT === 'char*')
              && iterType === 'long long');
        if (iterIsArrLike) {
          const iterArr = iterType === 'SlArray*' ? iterCode : `((SlArray*)(${iterCode}))`;
          const keyVarType = keyContainerT;
          let elemDecl: string;
          let elemAccess: string;
          if (keyVarType === 'SlMap*') {
            elemDecl = 'SlMap*'; elemAccess = `sl_arr_getval(${iterArr}, _i).mval`;
          } else if (isClosureType(keyVarType)) {
            elemDecl = keyVarType; elemAccess = closureElemAccess(keyVarType, `sl_arr_getval(${iterArr}, _i)`);
          } else if (keyVarType === 'char*') {
            elemDecl = 'char*'; elemAccess = `sl_arr_getval(${iterArr}, _i).sval`;
          } else if (keyVarType === 'SlArray*') {
            elemDecl = 'SlArray*'; elemAccess = `sl_arr_getval(${iterArr}, _i).aval`;
          } else if (keyVarType.startsWith('Sl') && keyVarType.endsWith('*') && keyVarType !== 'SlSet*') {
            elemDecl = keyVarType; elemAccess = `(${keyVarType})sl_arr_getval(${iterArr}, _i).pval`;
          } else if (keyVarType === 'double') {
            elemDecl = 'double'; elemAccess = `sl_arr_getval(${iterArr}, _i).dval`;
          } else {
            elemDecl = 'long long'; elemAccess = `sl_arr_get(${iterArr}, _i)`;
          }
          return `${pad}for (int _i = 0; _i < ${iterArr}->len; _i++) {\n${pad}    ${elemDecl} sl_${keyVar} = ${elemAccess};\n${bodyCode}\n${pad}}`;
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
          /**
           * 元素类型优先取**循环变量的用法结论**；`this.<f>` 另有类字段登记
           * （闭包数组，第六十六轮）。
           */
          let kt = 'long long';
          {
            // `for x in this.<field>`：类字段的元素类型证据更强（push 登记过）。
            const fld = thisFieldNameOf(iterExpr);
            if (fld && classFieldElemTypes.has(fld)) kt = classFieldElemTypes.get(fld)!;
            if (kt === 'long long') kt = varType(keyVar);
          }
          let d: string, acc: string;

          if (isClosureType(kt)) { d = kt; acc = closureElemAccess(kt, `sl_arr_getval(_it, _i)`); }
          else if (kt === 'SlMap*') { d = 'SlMap*'; acc = `sl_arr_getval(_it, _i).mval`; }
          else if (kt === 'char*') { d = 'char*'; acc = `sl_arr_getval(_it, _i).sval`; }
          else if (kt === 'SlArray*') { d = 'SlArray*'; acc = `sl_arr_getval(_it, _i).aval`; }
          else if (kt.startsWith('Sl') && kt.endsWith('*') && kt !== 'SlSet*') {
            // 用户类实例数组：元素以 `sl_ptr` 装箱（见 cExpr 的 push 装箱分支）。
            d = kt; acc = `(${kt})sl_arr_getval(_it, _i).pval`;
          }
          else if (kt === 'double') { d = 'double'; acc = `sl_arr_getval(_it, _i).dval`; }
          else { d = 'long long'; acc = `sl_arr_get(_it, _i)`; }
          return `${pad}{ SlArray* _it = ${iterCode}; for (int _i = 0; _i < _it->len; _i++) {\n${pad}    ${d} sl_${keyVar} = ${acc};\n${bodyCode}\n${pad}} }`;
        }
        return `${pad}for (long long _i = 0; _i < (long long)${iterCode}; _i++) {\n${pad}    long long sl_${keyVar} = _i;\n${bodyCode}\n${pad}}`;
      }
      case 'For':
      case 'ForStmt':
      case 'ForStatement': {
        /**
         * C 风格数字归纳变量：`for (k = 1; k <= 5; k = k + 1)`。
         * 该名字在别处当过字符串时，生成期间强制按数字处理（见 `numericLoopVars`）。
         */
        const inductionVar = (() => {
          const unwrap = (n: any): any => {
            if (!n) return n;
            if (n.type === 'Action') return unwrap(n.target);
            if (n.type === 'ExpressionStatement' || n.type === 'ExprStatement') return unwrap(n.expression || n.expr);
            return n;
          };
          const init: any = unwrap(stmt.init);
          const upd: any = unwrap(stmt.update);
          if (!init || init.type !== 'Assignment') return null;
          const target = init.target || init.left;
          const value = init.value || init.right;
          if (!target || target.type !== 'Identifier') return null;
          if (!value || (value.type !== 'NumberLiteral' && value.type !== 'Number')) return null;
          if (!upd || upd.type !== 'Assignment') return null;
          const updTarget = upd.target || upd.left;
          const updValue = upd.value || upd.right;
          if (!updTarget || updTarget.type !== 'Identifier' || updTarget.name !== target.name) return null;
          if (!updValue || !['BinaryOp', 'BinaryExpr', 'Binary'].includes(updValue.type)) return null;
          if (updValue.left?.type !== 'Identifier' || updValue.left.name !== target.name) return null;
          if (!['+', '-', '*', '/'].includes(updValue.operator)) return null;
          return target.name as string;
        })();
        const withInduction = <T>(fn: () => T): T => {
          if (!inductionVar) return fn();
          const prev = numericLoopVars;
          numericLoopVars = new Set([inductionVar]);
          try { return fn(); } finally { numericLoopVars = prev; }
        };
        const forExpr = (node: any): string => {
          if (!node) return '';
          if (node.type === 'Action') return forExpr(node.target);
          if (node.type === 'ExpressionStatement' || node.type === 'ExprStatement') return cExpr(node.expression || node.expr);
          if (node.type === 'Assignment') return cExpr(node);
          const s = cStmt(node, 0).trim().replace(/;$/, '');
          return s;
        };
        const initCode = withInduction(() => forExpr(stmt.init));
        const condCode = stmt.condition ? withInduction(() => condExpr(stmt.condition)) : '1';
        const updateCode = withInduction(() => forExpr(stmt.update));
        const body = (stmt.body || []);
        const genForBody = () => withInduction(() => body.map((s: any) => cStmt(s, indent + 1)).join('\n'));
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
        /**
         * `_had_exc_*` 必须是 **volatile**：它在 setjmp 之后被改写，而 longjmp
         * 只保证「未声明 volatile 的局部变量」取到不确定值（-O2/-O3 下常回到
         * setjmp 那一刻的 0）。不加这个，catch 内再抛回本层时又会被当成首次进入
         * catch → 无限重入（实测 repro：`try{ throw "x" }catch{ throw "y" }` 超时）。
         */
        let code = `${pad}{\n${pad}    int ${depthVar} = sl_catch_depth++;\n${pad}    volatile int ${hadVar} = 0;\n${pad}    char* ${excVar} = 0;\n${pad}    if (setjmp(sl_catch_buf[${depthVar}]) == 0) {\n${tryBody}\n${pad}    }`;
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
          /**
           * **catch 里再抛必须交给外层**（第五十三轮）。
           *
           * 原结构是 `if (setjmp(...) == 0) { try } else { catch }`，进入 catch 时
           * `sl_catch_depth` 仍含本层，于是 catch 体内的 `throw` 用
           * `sl_catch_buf[depth - 1]` 又跳回**自己的** setjmp：catch 重跑、再抛、
           * 再跳回…… 无限重入直到堆被 strdup 耗尽。
           * 实测 `tests/seed/basic/error_try_catch.seed`
           * （try{throw "inner"}catch{throw "outer"}）0xC0000374。
           *
           * 现在用 `_had_exc_*` 区分「本层异常处理中」：catch 一开始置 1，正常走完置回 0；
           * 若 catch 内再抛，longjmp 回到本层时 `_had_exc_*` 仍是 1 → 走最后的 else
           * 分支只记下待传播的值，finally 之后统一交给外层（与 VM 的 finally 先于外抛一致）。
           */
          code += `${pad} else if (!${hadVar}) {\n`;
          code += `${pad}        ${hadVar} = 1;\n`;
          code += `${pad}        char* sl_${catchParam} = sl_exception_val;\n${catchBody}\n`;
          code += `${pad}        ${hadVar} = 0;\n${pad}    }`;
        }
        /**
         * catch 内再抛时回到本层：`_had_exc_*` 已是 1，走这里只记下待传播的值，
         * finally 之后再交给外层。没有 catch 时它就是唯一的宿主分支。
         */
        code += `${pad} else {\n${pad}        ${hadVar} = 1; ${excVar} = sl_exception_val;\n${pad}    }`;
        code += `\n${pad}    sl_catch_depth = ${depthVar};\n`;
        if (hasFinally) activeFinallys.pop();
        if (finallyBlock && finallyBlock.length > 0) {
          const finallyCode = finallyBlock.map((s: any) => cStmt(s, indent + 1)).join('\n');
          code += `${finallyCode}\n`;
        }
        /**
         * 本层没被处理掉的异常（无 catch 的 try/finally，或 catch 内再抛）在这里
         * 交给外层 —— 排在 finally 之后，与 VM 的「finally 先执行、再向外传播」一致。
         */
        code += `${pad}    if (${hadVar}) { if (${depthVar} <= 0) { fprintf(stderr, "Runtime Error: %s\\n", ${excVar} ? ${excVar} : ""); exit(1); } sl_exception_val = ${excVar}; longjmp(sl_catch_buf[${depthVar} - 1], 1); }\n`;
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
          vt === 'char*' ? `SL_BOX_STR(${val})` :
          vt === 'SlArray*' ? `SL_BOX_ARR(${val})` :
          vt === 'SlMap*' ? `SL_BOX_MAP(${val})` :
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
        if (switchType === 'char*' || switchType === 'double' || switchType === 'SlArray*' || switchType === 'SlMap*' || switchType === 'SlValue') {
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
            } else if (switchType === 'SlValue') {
              /** 动态值按运行时 tag 比较（`val` 先当字符串、后当数字时仍正确）。 */
              const cvT = exprType(c.value);
              code += `${pad}    if (sl_value_eq(${matchVar}, ${boxToSlValue(caseVal, cvT)})) {\n${caseBody}\n${pad}    }\n`;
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
          const vt: string = (et === 'char*' || et === 'SlArray*' || et === 'SlMap*' || et === 'double' || isClosureType(et)) ? et : 'long long';
          const isSimple = init && (init.type === 'NumberLiteral' || init.type === 'Number' ||
                           init.type === 'BooleanLiteral' || init.type === 'Boolean' ||
                           init.type === 'NullLiteral' || init.type === 'Null');
          if (isSimple) {
            mLocalVarDecls.push(`    ${vt} sl_${vname} = ${cExpr(init)};`);
          } else if (isClosureType(vt)) {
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
        clcUnsupported.push({ kind: 'statement', type: 'ProcMacroDef', line: stmt.line || '?', hint: 'procedural macros require AST-level code execution' });
        return '';
      default: {
        const line = stmt.line || '?';
        const hint = CLC_STMT_UNSUPPORTED_HINTS[stmt.type] || 'this feature is not yet implemented in the C backend';
        clcWarnings.push(`cStmt: unsupported statement type '${stmt.type}' at line ${line}: ${hint}`);
        clcUnsupported.push({ kind: 'statement', type: String(stmt.type), line, hint });
        return '';
      }
    }
  }

  /**
   * **最后一次调用点形参推断**（第五十八轮）。
   *
   * 前面两次（5853 定点循环内 / 循环后）跑在**顶层变量类型登记之前**，那时
   * `closureTypeVars` 还没有登记 `add3 = (a b c) => …` 这类顶层闭包字面量，
   * `exprType(add3)` 给 `long long` → `curry(add3 3)` 的 func 形参拿不到
   * `SlClosure3`，`applyFunc` 也不跟着。这里在全部登记完成后补跑一次，
   * 只细化仍是默认 `long long` 的形参。
   */
  inferFunctionParamTypesFromCalls(program.statements);
  ensureDynamicValueLocalsScanned();

  /**
   * **`return` 动态值 ⇒ 函数返回类型升级为 `SlValue`**。
   *
   * `fn id(x) { return x }` 被调用点推成 `id(SlValue)` 后，`funcReturnTypes`
   * 还停在早期局部表算出的 `long long`：`return x` 生成 `sl_to_int(sl_x)`，
   * 字符串实参得到 `0`（解释器给原字符串）。同一机制还影响
   * `let z = null; return z` 的局部动态值。这里在形参/字段类型全部定稿后
   * 补一轮：只要某个 `return` 表达式本身是动态值，就把返回类型升级。
   * 只升级、不降级，且只认明确的动态证据，避免扩大改动面。
   */
  {
    const collectReturns = (n: any, out: any[]): void => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'FunctionDef' || n.type === 'Function' || n.type === 'ArrowFunction'
          || n.type === 'Arrow' || n.type === 'ClassDef' || n.type === 'Class') return;
      if ((n.type === 'Return' || n.type === 'ReturnStatement') && n.value) { out.push(n.value); return; }
      for (const k of Object.keys(n)) {
        if (k === 'type' || k === 'line' || k === 'loc' || k === 'range') continue;
        const ch = (n as any)[k];
        if (Array.isArray(ch)) ch.forEach((x: any) => collectReturns(x, out));
        else if (ch && typeof ch === 'object') collectReturns(ch, out);
      }
    };
    for (const s0 of (program.statements || []) as any[]) {
      if (!s0 || (s0.type !== 'FunctionDef' && s0.type !== 'Function') || !s0.name) continue;
      const fname = s0.name;
      if (funcReturnTypes.get(fname) === 'SlValue') continue;
      const pts = funcParamTypes.get(fname);
      const dynamicParams = new Set<string>();
      if (pts) {
        (s0.params || []).forEach((p: any, i: number) => {
          const pn = typeof p === 'string' ? p : p?.name;
          if (pn && pts[i] === 'SlValue') dynamicParams.add(pn);
        });
      }
      const rets: any[] = [];
      collectReturns(s0.body, rets);
      const hasDynamic = rets.some(rv => {
        if (rv.type === 'Identifier') {
          if (dynamicParams.has(rv.name)) return true;
          /* 直接查表：扫描时 currentFuncName 不在函数上下文，isDynamicValueName 会失准。 */
          if (dynamicValueNames.get(fname)?.has(rv.name)) return true;
          if (funcLocalVarTypes.get(fname)?.get(rv.name) === 'SlValue') return true;
        }
        return exprType(rv) === 'SlValue';
      });
      if (hasDynamic) funcReturnTypes.set(fname, 'SlValue');
    }
    /**
     * 类方法同理：`calc() { t = this.a; return t + 1 }` 里 `t` 是动态局部量，
     * 方法返回类型却停在早期推断的 `long long`，`sl_v_add` 的结果被
     * `sl_to_int` 截成 0（解释器给字符串拼接 `t1`）。
     */
    for (const st of (program.statements || []) as any[]) {
      if (!st || st.type !== 'ClassDef' || !st.name) continue;
      const cls = classDefs.get(st.name);
      if (!cls) continue;
      for (const method of (st.methods || [])) {
        if (!method.name) continue;
        const key = `${st.name}_${method.name}`;
        if (funcReturnTypes.get(key) === 'SlValue') continue;
        const rets: any[] = [];
        collectReturns(method.body || [], rets);
        /** `return t + 1` 本身不是 Identifier，要递归看操作数是否动态。 */
        const containsDyn = (n: any): boolean => {
          if (!n || typeof n !== 'object') return false;
          if (n.type === 'Identifier') {
            if (dynamicValueNames.get(key)?.has(n.name)) return true;
            if (funcLocalVarTypes.get(key)?.get(n.name) === 'SlValue') return true;
          }
          for (const k of Object.keys(n)) {
            if (k === 'type') continue;
            const ch = (n as any)[k];
            if (Array.isArray(ch)) { if (ch.some(containsDyn)) return true; }
            else if (ch && typeof ch === 'object' && containsDyn(ch)) return true;
          }
          return false;
        };
        const hasDynamic = rets.some(rv => containsDyn(rv) || exprType(rv) === 'SlValue');
        if (!hasDynamic) continue;
        funcReturnTypes.set(key, 'SlValue');
        const info = cls.methods.get(method.name);
        if (info) info.returnType = 'SlValue';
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
    /* 曾经的 `clcWarnings.push('CONST: pending=… vdCount=…')` 是编译期调试输出，
       会混进用户可见的警告列表；诊断请使用临时日志，不要写进 clcWarnings。 */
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
    /* 同上：常量提升的内部统计不进用户可见警告。 */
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
        line = line.replace(new RegExp(`sl_${name}\\s*=\\s*-?\\d+;;`, 'g'), ''); line = collapseSpacesOutsideStrings(line).trim();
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
  const mainNoOpt = clcNoOptAttr(topStmts.join('\n'));
  const mainEntryOpen = clcWinGui
    ? `${mainNoOpt}int sl_user_main(int argc, char* argv[]) {`
    : `${mainNoOpt}int main(int argc, char* argv[]) {`;

  const cCode = [
    clcWarnings.length > 0 ? `/* CLC WARNINGS:\n${clcWarnings.map(w => ` *   ${w}`).join('\n')}\n */` : '',
    acaeDiag.length > 0 ? `/* ACAE diagnostics (compile-time):\n${acaeDiag.map(d => ` *   ${d}`).join('\n')}\n */` : '',
    clcWinGui
      ? '/* CLC Win32 GUI: sl_win32_rt.c; win32.pollEvents/perfMillis/envInt/setWindowTitle/setWindowTitleFmt/setWindowTitleStats/present/setPixel/width/height/clear/fillSpan/fillRect/fillCircle/drawText/drawInt/clusterBegin/clusterAddSpan/clusterAddRect/clusterAddCircle/clusterFlush/isKeyDown/mouseX/mouseY/isMouseDown/mouseWheel/regSubKeyCount/regSubKeyAt/regGetString/regDeleteKey/regDeleteValue/shellExec/messageBox/openFileDialog/saveFileDialog/setFont/resize/beep/button/menu/listBox/playSound/stopSound/VK_* */'
      : '',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    needsRuntime ? '#include <stdint.h>' : '',
    '#include <math.h>',
    '#include <time.h>',
    '#include <sys/stat.h>',
    options.parallel ? '#if defined(_OPENMP)\n#include <omp.h>\n#endif' : '',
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
    clcWinGui ? 'int sl_win32_message_box(const char *text, const char *caption, int flags);' : '',
    clcWinGui ? 'char *sl_win32_open_file_dialog(const char *filter, const char *title);' : '',
    clcWinGui ? 'char *sl_win32_save_file_dialog(const char *filter, const char *title);' : '',
    clcWinGui ? 'void sl_win32_set_font(const char *name, int size_px);' : '',
    clcWinGui ? 'int sl_win32_resize(int w, int h);' : '',
    clcWinGui ? 'int sl_win32_ui_button(int x, int y, int w, int h, const char *label);' : '',
    clcWinGui ? 'int sl_win32_ui_menu(int x, int y, int w, int h, const char *label);' : '',
    clcWinGui ? 'int sl_win32_ui_listbox(int x, int y, int w, int h, const char *items, int selected);' : '',
    clcWinGui ? 'int sl_win32_play_sound(const char *path, int flags);' : '',
    clcWinGui ? 'int sl_win32_stop_sound(void);' : '',
    clcWinGui ? 'void sl_win32_beep(int freq, int ms);' : '',
    clcWinGui ? 'extern uint32_t *sl_win32_fb_pixels;' : '',
    clcWinGui ? 'extern int sl_win32_fb_w;' : '',
    clcWinGui ? 'extern int sl_win32_fb_h;' : '',
    clcWinGui ? 'static inline void sl_win32_set_pixel_unsafe(int x, int y, uint32_t c) { sl_win32_fb_pixels[y * (unsigned)sl_win32_fb_w + x] = c; }' : '',
    clcWinGui ? 'void sl_r3d_frame_begin(void);' : '',
    clcWinGui
      ? 'void sl_r3d_tri(long long x0, long long y0, long long z0, long long c0, long long x1, long long y1, long long z1, long long c1, long long x2, long long y2, long long z2, long long c2);'
      : '',
    clcWinGui
      ? 'void sl_r3d_line(long long x0, long long y0, long long z0, long long x1, long long y1, long long z1, long long color);'
      : '',
    clcWinGui ? 'long long sl_r3d_stat(int which);' : '',
    clcWinGui ? 'int sl_gpu_init(void);' : '',
    clcWinGui ? 'int sl_gpu_ok(void);' : '',
    clcWinGui ? 'void sl_gpu_res(int w, int h);' : '',
    clcWinGui ? 'void sl_gpu_begin(float r, float g, float b);' : '',
    clcWinGui
      ? 'void sl_gpu_camera(float ex, float ey, float ez, float ax, float ay, float az, float fovDeg, float zn, float zf);'
      : '',
    clcWinGui ? 'void sl_gpu_light(float dx, float dy, float dz, float ar, float ag, float ab);' : '',
    clcWinGui ? 'void sl_gpu_fog(float r, float g, float b, float nearZ, float farZ);' : '',
    clcWinGui
      ? 'void sl_gpu_godray(float sigmaS, float sigmaT, float winR, float steps); /* volumetric godray: sigmaS=scatter(1/m) sigmaT=extinction(1/m) winR=radius(0=off) steps=0=default */'
      : '',
    clcWinGui
      ? 'void sl_gpu_god_noise(float scale, float amount); /* fog density 3D noise: scale=freq(1/m) amount=0..1 (0=uniform) */'
      : '',
    clcWinGui
      ? 'void sl_gpu_god_fog(float height); /* fog height falloff: dens = exp(-height * max(y,0)) */'
      : '',
    clcWinGui
      ? 'void sl_gpu_god_sun(float amount); /* sun scattering strength for volumetric fog (0=emitters only) */'
      : '',
    clcWinGui ? 'void sl_gpu_tex(int slot, const char *path);' : '',
    clcWinGui ? 'void sl_gpu_bind(int slot);' : '',
    clcWinGui ? 'void sl_gpu_blend(int on);' : '',
    clcWinGui ? 'void sl_gpu_grade(float exposure, float bloom, float grain);' : '',
    clcWinGui ? 'void sl_gpu_heat(float x, float y, float r, float s);' : '',
    clcWinGui ? 'void sl_gpu_point_light(float x, float y, float z, float power, float r, float g, float b);' : '',
    clcWinGui ? 'void sl_gpu_mesh(const int *v, int nVerts);' : '',
    clcWinGui ? 'void sl_gpu_end(void);' : '',
    clcWinGui ? 'long long sl_gpu_stat(int which);' : '',
    clcWinGui ? 'void sl_gpu_hud_name(int x, int y, unsigned int color);' : '',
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
    coroFns.size > 0 ? '#define SL_NEED_CORO 1' : '',
    asyncFns.size > 0 ? '#define SL_NEED_ASYNC 1' : '',
    needsRuntime ? SL_RUNTIME : '',
    '',
    /**
     * 类结构体的**前置 typedef**（第七十一轮）：自引用字段（`left: null` 后被赋
     * `Node`）需要 `struct SlNode` 标签在定义体内可见，否则
     * `typedef struct { SlNode* left; } SlNode;` 里 `SlNode` 尚未声明
     * （unknown type name，scn_binary_tree）。
     */
    ...(classStructDefs.length > 0
      ? [...classDefs.keys()].map((k) => `typedef struct ${clsCName(k)} ${clsCName(k)};`)
      : []),
    ...classStructDefs,
    '',
    ...globalVarDecls.map(v => v),
    '',
    ...funcDefs.map((fd: string) => {
      /**
       * 从定义生成前置声明。**要容忍定义前的 `__attribute__((optimize("O0")))`**
       * （含 setjmp 的函数会被降级，见 `clcNoOptAttr`）—— 否则这些函数
       * 拿不到前置声明，被后置调用时触发 `implicit declaration` 与
       * `conflicting types`（自举路径 C 实测：`sl_gCStmt`）。
       */
      const m = fd.match(/^(?:__attribute__\(\(\s*optimize\s*\(\s*"[^"]*"\s*\)\s*\)\)\s*)?(static\s+inline\s+)?((?:const\s+)?(?:unsigned\s+)?(?:long\s+long|long long|SlMap\*|SlArray\*|SlSet\*|SlClosure2?|SlValue|char\*|double|void|int|long|float|bool|_Bool)\s+)sl_(\w+)\s*\(([^)]*)\)\s*\{/);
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
    asyncFns.size > 0 ? '    sl_scheduler_run();' : '',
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
      if ((rt === 'SlMap*' || rt === 'SlArray*' || rt === 'SlSet*')
          && ensureTopExitStringNames().has('result')) {
        return '    printf("%s\\n", (char*)(void*)sl_result);';
      }
      if (rt === 'char*') return '    printf("%s\\n", sl_result);';
      if (rt === 'double') return '    printf("%s\\n", sl_display_number((double)(sl_result)));';
      if (rt === 'SlArray*') return '    printf("%s\\n", sl_display_arr(sl_result, 0));';
      if (rt === 'SlMap*') return '    printf("%s\\n", sl_display_map(sl_result));';
      /* 动态值（闭包未知返回 / 异构返回）按运行时 tag 打印。 */
      if (rt === 'SlValue') return '    printf("%s\\n", sl_display_str(sl_result));';
      return '    printf("%lld\\n", (long long)sl_result);';
    })() : '',
    genCleanup(topVarTypes, ensureTopExitStringNames()),
    ...[...ensureTopExitStringNames()]
      .filter((n) => topLocals.has(n))
      .map((n) => `    sl_release_str((char*)(void*)sl_${n});`),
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

  /**
   * **能力边界：不支持的语法节点直接编译失败。**
   *
   * 与 `--clc-strict` 无关 —— 这些节点在生成期已经被替换成 `0` / 空串，
   * 继续产出 C 只会得到"能编过、值全错"的二进制。这里聚合成一条可读诊断，
   * 指明节点、行号与原因，并提示改用解释器 / VM。
   */
  /**
   * 类字段的类型冲突：降级逻辑见上方「冲突字段降级为 SlValue」。
   * 到这里还留在证据表里的冲突说明降级没能被应用（例如字段找不到），
   * 才给一条指名道姓的硬提示，而不是让用户对着 gcc 的报错猜。
   */
  {
    const isNumericT = (t: string) => t === 'long long' || t === 'double' || t === 'int';
    const isPointerT = (t: string) => t === 'char*' || t === 'SlArray*' || t === 'SlMap*';
    for (const [key, types] of classFieldTypeEvidence) {
      if (upgradedDynamicFields.has(key)) continue;
      const list = [...types];
      if (!list.some(isPointerT) || !list.some(isNumericT)) continue;
      const dot = key.indexOf('.');
      clcWarnings.push(
        `类 ${key.slice(0, dot)} 的字段 ${key.slice(dot + 1)} 在不同构造点拿到不同类型`
        + `（${list.join(' / ')}）：字段只能有一种 C 类型，生成的 C 会编不过。`
        + '请统一各构造点的实参类型（例如都传字符串或都传数字），或改用解释器 / --vm。'
      );
    }
  }

  if (clcUnsupported.length > 0) {
    const shown = clcUnsupported.slice(0, 12).map(u =>
      `${u.kind === 'expression' ? '表达式' : '语句'} '${u.type}'（第 ${u.line} 行）：${u.hint}`
    );
    const more = clcUnsupported.length > shown.length ? `\n  …共 ${clcUnsupported.length} 处` : '';
    throw new ClcCompileError([
      `CLC 后端不支持该程序用到的语言特性：\n  - ${shown.join('\n  - ')}${more}\n` +
        '如果需要这些语义，请用解释器（node dist/cli.js <file>）或 VM（--vm）；CLC 只覆盖可静态降级的子集。'
    ]);
  }

  const clcStrict = Boolean(options.clcStrict) || process.env.SEED_CLC_STRICT === '1';
  if (clcStrict && clcWarnings.length > 0) {
    for (const w of clcWarnings) {
      process.stderr.write(`[CLC WARNING] ${w}\n`);
    }
    throw new ClcCompileError([...clcWarnings]);
  }
  /**
   * 作用域冲突提示（默认开，`SEED_CLC_SCOPE=0` 关闭）。
   *
   * 与 `clcWarnings` 分开：这些提示**不参与** `--clc-strict` 的失败判定，
   * 也不写进生成物 —— 它们描述的是"作者意图可能和语义不一致"，不是编译缺陷。
   */
  if (clcScopeNotes.size > 0 && typeof options.onScopeNote !== 'function') {
    const scopeShown = [...clcScopeNotes].slice(0, 12);
    for (const w of scopeShown) process.stderr.write(`[CLC SCOPE] ${w}\n`);
    if (clcScopeNotes.size > scopeShown.length) {
      process.stderr.write(`[CLC SCOPE] …共 ${clcScopeNotes.size} 处（其余略；SEED_CLC_SCOPE=0 可关闭该类提示）\n`);
    }
  }
  if (clcScopeStrict && clcScopeNotes.size > 0 && typeof options.onScopeNote !== 'function') {
    throw new ClcCompileError([
      `作用域冲突（严格模式）：函数里的裸赋值写穿了顶层循环变量，共 ${clcScopeNotes.size} 处。\n` +
        '  - 本来就想共享全局：在该赋值行写 `// clc:global-ok`。\n' +
        '  - 本意是局部变量：写 `let name = ...`。\n' +
        '  关闭严格模式：SEED_CLC_SCOPE_STRICT=0'
    ]);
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

  // --ast-db：在正常执行/编译之前把 AST 持久化到 SQLite，用于地址检索与增量分析
  if (typeof options.astDb === 'string') {
    const source = readSourceOrExit();
    const { AstStore } = require('./core/ast_store');
    const store = AstStore.open(path.resolve(options.astDb));
    try {
      const result = store.save(path.resolve(seedPath), source, parse(source));
      const renamed = result.autoRenamedFrom
        ? `, 自动改名自上版 ${path.basename(result.autoRenamedFrom.path)} (相似度 ${result.autoRenamedFrom.score.toFixed(2)})`
        : '';
      console.log(
        `[ast-db] ${path.basename(seedPath)}: ${result.nodeCount} 节点, 复用身份 ${result.stableReused}, 新增身份 ${result.stableCreated} (file #${result.fileId})${renamed}`
      );
    } catch (error: any) {
      console.error(`[ast-db] ${error?.message || error}`);
      process.exit(1);
    } finally {
      store.close();
    }
  }

  if (options.compile) {
    const source = readSourceOrExit();
    const compileOpts: Record<string, unknown> = { ...options };
    if (compileOpts.sourceMap && compileOpts.minify) {
      console.warn(
        '[seedlang] --source-map disables --minify so emitted JS lines align with the source map.'
      );
      compileOpts.minify = false;
    }
    let jsCode: string | null = null;
    let jsCacheStore: any = null;
    let jsCacheKeyValue: string | null = null;
    let jsCacheHit = false;
    let jsSnippetCache: any = null;
    let jsSnippetHits = 0;
    let jsSnippetMisses = 0;
    if (typeof options.jsCache === 'string') {
      const { AstStore } = require('./core/ast_store');
      const { jsCacheKey } = require('./core/compile_cache');
      jsCacheStore = AstStore.open(path.resolve(options.jsCache));
      jsCacheKeyValue = jsCacheKey(source, compileOpts);
      const cached = jsCacheStore.getJsCache(jsCacheKeyValue!);
      if (typeof cached === 'string') {
        jsCode = cached;
        jsCacheHit = true;
      }
      // 整文件未命中时退到「函数子树」缓存：只重新生成改过的函数
      jsSnippetCache = {
        get: (key: string) => {
          const entry = jsCacheStore.getJsStmtCache(key);
          if (entry) jsSnippetHits++;
          return entry;
        },
        put: (key: string, entry: { code: string; helpers: string[] }) => {
          jsSnippetMisses++;
          jsCacheStore.putJsStmtCache(key, seedPath, entry.code, entry.helpers);
        }
      };
    }
    try {
      if (jsCode === null) {
        jsCode = compileToJS(source, compileOpts, jsSnippetCache);
        if (jsCacheStore && jsCacheKeyValue) {
          jsCacheStore.putJsCache(jsCacheKeyValue, seedPath, jsCode);
        }
      }
    } finally {
      if (jsCacheStore) jsCacheStore.close();
    }

    const outputPath = outPath(seedPath.replace(/\.seed$/, '.js'));
    const outDir = path.dirname(outputPath);
    if (outDir && outDir !== '.') {
      fs.mkdirSync(outDir, { recursive: true });
    }
    if (jsCode === null) {
      console.error('compile: no JS output generated');
      process.exit(1);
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
    if (jsCacheKeyValue) {
      console.log(`   Cache: ${jsCacheHit ? 'hit' : 'miss'}`);
    }
    if (!jsCacheHit && (jsSnippetHits > 0 || jsSnippetMisses > 0)) {
      console.log(`   Fn cache: ${jsSnippetHits} hit / ${jsSnippetMisses} miss`);
    }
    if (compileOpts.sourceMap) {
      console.log(`   Source map: ${outputPath}.map`);
    }
    return;
  }

  if (options.compileC || options.compileCu) {
    const source = readSourceOrExit();
    let cCode: string | null = null;
    let cacheStore: any = null;
    let cacheKey: string | null = null;
    let cacheHit = false;

    if (typeof options.clcCache === 'string') {
      const { AstStore } = require('./core/ast_store');
      const { clcCacheKey } = require('./core/compile_cache');
      cacheStore = AstStore.open(path.resolve(options.clcCache));
      try {
        // 缓存键建立在「展开 import 后的 AST + 代码生成选项」上，
        // 这样依赖文件变化会让旧缓存自然失效。
        const keyProgram = parse(source);
        expandImports(keyProgram, seedPath);
        cacheKey = clcCacheKey(keyProgram, { ...options, sourcePath: seedPath });
        const cached = cacheStore.getClcCache(cacheKey!);
        if (typeof cached === 'string') {
          cCode = cached;
          cacheHit = true;
        }
      } catch {
        // 键计算失败不阻断编译，让 compileToC 走原来的报错路径
        cacheKey = null;
      }
    }

    try {
      if (cCode === null) {
        cCode = compileToC(source, { ...options, sourcePath: seedPath });
        if (cacheStore && cacheKey) {
          cacheStore.putClcCache(cacheKey, seedPath, cCode);
        }
      }
    } catch (e: any) {
      if (cacheStore) cacheStore.close();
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
    if (cacheStore) cacheStore.close();
    if (cCode === null) {
      console.error('CLC: no output generated');
      process.exit(1);
    }

    // CUDA 后端：在刚生成的 C 上再走一遍改写，产出 .cu。
    // 不落 .c、不生成 .exe —— 编 .cu 要 nvcc，不在 CLC 的职责范围内。
    if (options.compileCu) {
      const precision = options.cuPrecision === 'double' ? 'double' : 'float';
      const cuPath = outPath(seedPath.replace(/\.seed$/, '.cu'));
      try {
        const result = emitCuda(cCode, {
          precision,
          kernelName: typeof options.cuKernel === 'string' ? options.cuKernel : undefined,
          outChannels: Array.isArray(options.cuOut) && options.cuOut.length === 3
            ? (options.cuOut as [string, string, string])
            : undefined,
          window: options.cuWindow === true,
        });
        fs.writeFileSync(cuPath, result.code);
        const s = result.stats;
        console.log(`\nCompiled (CUDA): ${seedPath} -> ${cuPath}`);
        console.log(`   Size: ${(result.code.length / 1024).toFixed(1)}KB   precision: ${s.precision}`);
        console.log(`   Kernel entry: ${s.kernelEntry}${s.kernelEntry === 'sl_render_kernel' ? ' (auto-detected pixel loop)' : ' (explicit --cu-kernel)'}   channels: ${s.outChannels.join('/')}`);
        console.log(`   Constant arrays: ${s.constantArrays.map(a => `sl_${a.name}[${a.length}]`).join(', ') || '(none)'}`);
        console.log(`   Device functions: ${s.deviceFunctions.map(f => 'sl_' + f).join(', ')}`);
        console.log(`   Per-thread state: ${s.mutableGlobals.length} globals -> SlDevState`);
        if (s.mutableGlobals.length) console.log(`     ${s.mutableGlobals.join(', ')}`);
        console.log(`   Kernel-local: ${s.kernelLocals.length ? s.kernelLocals.join(', ') : '(none)'}`);
        for (const w of s.warnings) console.log(`   WARNING: ${w}`);
        if (s.strippedNonAscii > 0) {
          // 必须清掉：MSVC 按系统代码页读源文件，UTF-8 注释会把下一行吃掉。
          console.log(`   Stripped ${s.strippedNonAscii} non-ASCII chars (MSVC reads source as the system code page)`);
        }
        console.log(`   Next: nvcc -O3 -arch=sm_86 -o ${cuPath.replace(/\.cu$/, '.exe')} ${cuPath}`);
      } catch (e: any) {
        if (e instanceof ClcCudaError) {
          console.error(`\nCLC CUDA: ${e.message}`);
          process.exit(1);
        }
        throw e;
      }
      return;
    }

    const outputPath = outPath(seedPath.replace(/\.seed$/, '.c'));
    fs.writeFileSync(outputPath, cCode);
    console.log(`\nCompiled: ${seedPath} -> ${outputPath}`);
    console.log(`   Size: ${(cCode.length / 1024).toFixed(1)}KB`);
    if (cacheKey) {
      console.log(`   Cache: ${cacheHit ? 'hit' : 'miss'}`);
    }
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
    let formatted: string;
    if (options.ast) {
      // --format --ast：用 AST 打印器做语义等价的规范化输出。
      // 代价是注释不会保留（AST 不存注释）；打印器覆盖不了的节点回退到文本格式化。
      try {
        const { printProgram } = require('./core/ast_printer');
        formatted = printProgram(parse(source));
      } catch (error: any) {
        console.error(`[format] AST 打印失败，回退到文本格式化: ${error?.message || error}`);
        formatted = formatCode(source);
      }
    } else {
      formatted = formatCode(source);
    }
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

