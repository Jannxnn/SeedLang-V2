/**
 * CLC 的 CUDA 后端：把 `compileToC` 生成的 C 改写成可以直接用 nvcc 编的 .cu。
 *
 * 为什么是在 C 产物上做，而不是在 AST 上做：CLC 的代码生成器已经有 3000+ 行、
 * 覆盖了整门语言的细节（类型推断、字符串、闭包、import 内联…）。CUDA 后端需要
 * 的语义差异只有下面四条，全部可以在 C 层面精确表达；在 AST 上重写一遍等于把
 * 代码生成器复制一份，代价和风险都不成比例。
 *
 * 四条改写：
 *   1. 只读的模块级数组 → `__constant__` 数组；`sl_arr_get_dbl(A, i)` → `A[i]`
 *   2. 只读的模块级标量 → `__constant__ SlConst` 结构体，按名替换成 `sl_konst.X`
 *   3. **被 device 函数写入的模块级标量 → 每线程一份的 `SlDevState`，用 st 指针透传**
 *      这是 GPU 与 CPU 语义差别最大的地方：CUDA 的 `__device__` 全局变量是所有
 *      线程共享的，而种子常用"全局变量当返回值"在函数之间传结果（hitScene 写
 *      gT/gNx/gMat，cosDir 写 gWx…），照搬就是数据竞争。
 *   4. main 里的逐像素循环 → `__global__` kernel，一个线程一个像素
 *
 * 改写不了的构造一律**报错**，不静默生成错码：字符串/动态数组/递归/函数指针
 * 在 device 端没有可用语义。
 */

/** CUDA 后端的编译错误。和 ClcCompileError 分开，方便 CLI 用不同退出码。 */
export class ClcCudaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClcCudaError';
  }
}

export interface CudaEmitOptions {
  /** 设备端标量精度。消费级 GeForce 的 FP64 只有 FP32 的 1/64，默认 float。 */
  precision?: 'float' | 'double';
  /**
   * 显式指定 kernel 入口：种子里一个签名为 `fn 名字(x, y)` 的函数。
   *
   * 不指定时后端会去 main 里找「外层按行、内层按列」的像素循环 —— 那套形态约定
   * 只对 pathtrace 那类种子成立，换个写法就认不出来。显式指定把这件事交给写种子
   * 的人：函数就是每像素要跑的那段代码，后端只负责包一层 `__global__`。
   */
  kernelName?: string;
  /** 输出通道对应的三个全局名，默认 ['ri', 'gi', 'bi']。 */
  outChannels?: [string, string, string];
  /**
   * 生成 Win32 窗口模式的 host main：每帧调 kernel 渲染，GDI blit 到窗口，
   * ESC 退出。替换默认的「单次渲染写 PPM」host。仅 Windows 有意义。
   */
  window?: boolean;
}

export interface CudaEmitStats {
  mutableGlobals: string[];
  readonlyGlobals: string[];
  kernelLocals: string[];
  constantArrays: Array<{ name: string; length: number }>;
  /** 被 device 端写入、提升为 __device__ 可写全局的数组名。 */
  writableArrays: string[];
  deviceFunctions: string[];
  constDecls: string[];
  precision: 'float' | 'double';
  strippedNonAscii: number;
  /** kernel 入口符号：显式指定时是 `sl_<名字>`，自动识别时是 `sl_render_kernel`。 */
  kernelEntry: string;
  /** 像素输出通道（全局名）。 */
  outChannels: string[];
  /** 不致命但会让结果不对的情况（CLI 会打印出来）。 */
  warnings: string[];
}

export interface CudaEmitResult {
  code: string;
  stats: CudaEmitStats;
}

/* ------------------------------------------------------------------ 工具 */

/** 从 `name(` 的位置出发，返回匹配的右括号下标（考虑嵌套和字符串）。 */
function matchParen(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 把 `fnName(args)` 的所有调用替换成 `cb(argsText)`，正确处理嵌套括号。 */
function replaceCalls(src: string, fnName: string, cb: (args: string) => string): string {
  const needle = fnName + '(';
  let out = '';
  let i = 0;
  for (;;) {
    const at = src.indexOf(needle, i);
    if (at < 0) {
      out += src.slice(i);
      return out;
    }
    // 前面必须是词边界，避免 `xsl_fn(` 之类误命中
    const prev = at > 0 ? src[at - 1] : ' ';
    if (/[A-Za-z0-9_]/.test(prev)) {
      out += src.slice(i, at + needle.length);
      i = at + needle.length;
      continue;
    }
    const open = at + fnName.length;
    const close = matchParen(src, open);
    if (close < 0) throw new ClcCudaError(`无法匹配 ${fnName}(...) 的括号`);
    out += src.slice(i, at) + cb(src.slice(open + 1, close));
    i = close + 1;
  }
}

/** 该名字在代码里是否出现在赋值左侧（含复合赋值）。 */
function isAssignedIn(code: string, symbol: string): boolean {
  const re = new RegExp(`(^|[^A-Za-z0-9_.])${symbol}\\s*(\\+\\+|--|[-+*/%]?=(?!=))`, 'm');
  return re.test(code);
}

function countOccurrences(code: string, symbol: string): number {
  const re = new RegExp(`(^|[^A-Za-z0-9_])${symbol}(?![A-Za-z0-9_])`, 'g');
  return (code.match(re) || []).length;
}

/* --------------------------------------------------------- 区域切分 */

interface Regions {
  globalsBlock: string;
  deviceBlock: string;
  mainBlock: string;
}

/**
 * 切出三段：模块级全局声明、device 函数（含前置声明）、main。
 *
 * 边界用"第一个模块级全局声明"和"int main(" 来定位 —— 这两处在 CLC 的产物里
 * 形态非常稳定（`double sl_X;` / `int main(int argc, char* argv[]) {`）。
 */
function splitRegions(cSource: string): Regions {
  const lines = cSource.split('\n');
  const iGlobals = lines.findIndex(l => /^(double|long long|SlArray\*)\s+sl_\w+;+$/.test(l));
  if (iGlobals < 0) {
    throw new ClcCudaError('CUDA 后端：在生成的 C 里找不到模块级全局声明段，产物结构与预期不符');
  }
  const iMain = lines.findIndex((l, i) => i > iGlobals && /^int (?:main|sl_user_main)\(int argc, char\* argv\[\]\) \{$/.test(l));
  if (iMain < 0) {
    throw new ClcCudaError('CUDA 后端：找不到 `int main(int argc, char* argv[]) {`（或 sl_user_main），产物结构与预期不符');
  }
  // device 段从第一处函数前置声明开始（`static inline double sl_xxx();` 或 `long long sl_xxx(...);`）
  let iFwd = -1;
  for (let i = iGlobals; i < iMain; i++) {
    if (/^(static inline \w+|long long|double) sl_\w+\(.*\);\s*$/.test(lines[i])) { iFwd = i; break; }
  }
  if (iFwd < 0) {
    throw new ClcCudaError('CUDA 后端：找不到 device 函数段（函数前置声明）');
  }
  return {
    globalsBlock: lines.slice(iGlobals, iFwd).join('\n'),
    deviceBlock: lines.slice(iFwd, iMain).join('\n'),
    mainBlock: lines.slice(iMain).join('\n'),
  };
}

/* ------------------------------------------------------- 全局分类 */

interface GlobalDecl { name: string; type: string; }

function parseGlobalDecls(globalsBlock: string): GlobalDecl[] {
  const out: GlobalDecl[] = [];
  for (const line of globalsBlock.split('\n')) {
    const m = /^(double|long long)\s+sl_(\w+);+$/.exec(line);
    if (m) out.push({ name: m[2], type: m[1] });
  }
  return out;
}

/** 模块级 `const T sl_X = <字面量>;` —— 命名空间作用域的 const 在 device 端就是编译期常量。 */
interface ConstDecl { name: string; type: string; value: string; }

/**
 * 找出 device 端会读到的模块级 const 声明。
 *
 * 不能只看 globalsBlock：CLC 的常量提升（"CONST: promoted N globals to const"）
 * 把这些声明放在**第一处普通全局之前**，也就是落在 globalsBlock 起点之前。
 * 漏掉的后果是 `sl_W` 在 kernel 里未定义 —— nvcc 直接报错（这次是报错，还算好；
 * 要是它恰好和某个运行时同名符号撞上就成了静默错值）。
 *
 * 所以扫全文件，但**只保留 device 端真的引用了的名字**：运行时序言里也有
 * `const ... = ...;` 形态的行，不按引用过滤会把它们一起搬进 .cu。
 */
function parseConstDecls(cSource: string, usedIn: string): ConstDecl[] {
  const out: ConstDecl[] = [];
  const seen = new Set<string>();
  for (const line of cSource.split('\n')) {
    const m = /^const\s+(long long|double|int)\s+sl_(\w+)\s*=\s*([^;]+);$/.exec(line);
    if (!m || seen.has(m[2])) continue;
    if (!new RegExp(`(^|[^A-Za-z0-9_])sl_${m[2]}(?![A-Za-z0-9_])`).test(usedIn)) continue;
    seen.add(m[2]);
    out.push({ type: m[1], name: m[2], value: m[3].trim() });
  }
  return out;
}

function parseConstantArrays(globalsBlock: string): string[] {
  const out: string[] = [];
  for (const line of globalsBlock.split('\n')) {
    const m = /^SlArray\*\s+sl_(\w+);$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/**
 * 从 main 里取某个变量最后一次被赋的字面量值。
 *
 * 两种形态都要认：`x = 1.0;`（顶层赋值）和 `double x = 1.0;;`（局部变量声明）。
 * 只看前者会漏掉 main 里的局部变量 —— 相机位置就是这么漏的，结果静默渲染成
 * 原点视角的空房间。
 */
function lastAssignedLiteral(mainBlock: string, symbol: string): string | null {
  const re = new RegExp(`^[ \\t]*(?:(?:double|long long|char\\*)\\s+)?${symbol}\\s*=\\s*([^;]+);`, 'gm');
  let last: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(mainBlock))) last = m[1].trim();
  return last;
}

/* ------------------------------------------------ 数组字面量提取 */

interface ArrayLiteral { name: string; values: string[]; length: number; }

function extractArrayLiteral(mainBlock: string, name: string): ArrayLiteral {
  const symbol = 'sl_' + name;
  // **必须连赋值目标一起匹配**。原来只搜 `sl_arr_from((SlValue[]){` 的第一次出现，
  // 于是第一个数组（gSph）能认，第二个数组（焦散贴图 gCauGrid）永远认到 gSph 的
  // 字面量上，报"字面量定位失败"。种子里只要有两个数组就必然踩到。
  // 取最后一次赋值：同一个数组可能被多次重写，后端要的是最终值。
  const anchor = `${symbol} = sl_arr_from((SlValue[]){`;
  const start = mainBlock.lastIndexOf(anchor);
  if (start < 0) {
    throw new ClcCudaError(`CUDA 后端：找不到 ${symbol} 的数组字面量（sl_arr_from）`);
  }
  const openBrace = mainBlock.indexOf('{', start + anchor.length - 1);
  const closeBrace = mainBlock.indexOf('}', openBrace);
  if (closeBrace < 0) throw new ClcCudaError(`CUDA 后端：${symbol} 的数组字面量没有闭合`);
  const lenMatch = /^\s*,\s*(\d+)\s*\)/.exec(mainBlock.slice(closeBrace + 1));
  if (!lenMatch) throw new ClcCudaError(`CUDA 后端：${symbol} 的数组长度解析失败`);
  const length = Number(lenMatch[1]);

  const body = mainBlock.slice(openBrace + 1, closeBrace);
  const values: string[] = [];
  for (const raw of body.split(',')) {
    const t = raw.trim();
    if (!t) continue;
    let m = /^SL_BOX_DBL\((.+)\)$/.exec(t);
    if (m) { values.push(m[1]); continue; }
    m = /^SL_BOX_INT\((.+)\)$/.exec(t);
    if (m) { values.push(m[1] + '.0'); continue; }
    throw new ClcCudaError(`CUDA 后端：${symbol} 的数组元素无法静态求值：${t}（只支持数字字面量）`);
  }
  if (values.length !== length) {
    throw new ClcCudaError(`CUDA 后端：${symbol} 元素个数 ${values.length} 与声明的 ${length} 不一致`);
  }
  return { name, values, length };
}

/* ------------------------------------------------ 像素循环体提取 */

interface PixelBody { code: string; }

/**
 * 从 main 里切出逐像素循环的循环体。
 *
 * 约定：main 里存在 `while (sl_fy < ...)` → `while (sl_fx < ...)` 的双层循环，
 * 最内层循环体就是从 `sl_ar = 0.0;` 开始、到拼接输出字符串那一行之前。
 * 这依赖种子的渲染循环形态 —— 所以识别不到时**必须报错**，不能猜。
 */
function extractPixelBody(mainBlock: string): PixelBody {
  const lines = mainBlock.split('\n');
  const iFyLoop = lines.findIndex(l => /^\s*while \(sl_fy < /.test(l));
  if (iFyLoop < 0) {
    throw new ClcCudaError(
      'CUDA 后端：找不到外层像素循环 `while (sl_fy < ...)`。\n' +
      '  CUDA 后端要求种子的渲染循环是「外层按行、内层按列」的双层 while，\n' +
      '  并且内层循环体以 `ar = 0.0` 开头、以把像素写进字符串那一步结尾。'
    );
  }
  const iFxLoop = lines.findIndex((l, i) => i > iFyLoop && /^\s*while \(sl_fx < /.test(l));
  if (iFxLoop < 0) {
    throw new ClcCudaError('CUDA 后端：找不到内层像素循环 `while (sl_fx < ...)`');
  }
  // 循环体起点：第一个 `sl_ar = 0.0;`
  let iStart = -1;
  for (let i = iFxLoop; i < lines.length; i++) {
    if (/^\s*sl_ar = 0\.0;\s*$/.test(lines[i])) { iStart = i; break; }
    if (/^\s*\}\s*$/.test(lines[i])) break;
  }
  if (iStart < 0) {
    throw new ClcCudaError('CUDA 后端：内层像素循环里找不到 `ar = 0.0` 形式的累加器初始化');
  }
  // 循环体终点：把像素写进输出字符串的那一行（含 sl_toString(<红色通道>)）
  let iEnd = -1;
  for (let i = iStart; i < lines.length; i++) {
    if (/sl_toString\w*\(sl_ri\)/.test(lines[i]) && /sl_row\s*=/.test(lines[i])) { iEnd = i; break; }
  }
  if (iEnd < 0) {
    throw new ClcCudaError(
      'CUDA 后端：找不到把像素写进输出字符串的那一行（`sl_row = ... sl_toString(sl_ri) ...`）。\n' +
      '  这一行是像素体的结束标志；kernel 里会被替换成写帧缓冲。'
    );
  }
  return { code: lines.slice(iStart, iEnd).join('\n') };
}

/* ------------------------------------------------------- 合法性检查 */

/** device 函数定义/前置声明的行首形态：`[static inline] <返回类型> sl_name(` */
const DEVICE_FN_DEF = /^(?:static\s+inline\s+)?(?:long\s+long|double|SlReal|int|void)\s+sl_(\w+)\s*\(/;

/** device 端不可用的构造：一旦出现就报错，不静默生成错码。 */
const DEVICE_UNSUPPORTED: Array<{ re: RegExp; why: string }> = [
  { re: /\bsl_strcat/, why: '字符串拼接' },
  { re: /\bsl_toString\b/, why: '数字转字符串' },
  { re: /\bsl_release_str\b/, why: '字符串引用计数' },
  { re: /\bsl_arr_from\b/, why: '运行期构造数组' },
  { re: /\bsl_arr_push/, why: '数组扩容' },
  // sl_arr_set 现在允许了：被写的数组会提升为 __device__ 全局可写数组，
  // 由 rewriteCommon 改写成直接下标赋值。但目标必须是已声明的模块级数组，
  // 否则 rewriteCommon 会报错（防止静默生成错码）。
  { re: /\bsl_writeFile\b/, why: '文件写入' },
  { re: /\bmalloc\s*\(/, why: '堆分配' },
  { re: /\bfree\s*\(/, why: '堆释放' },
  { re: /\bsl_new_class\b/, why: '对象分配' },
];

function assertDeviceSafe(code: string, where: string): void {
  for (const rule of DEVICE_UNSUPPORTED) {
    if (rule.re.test(code)) {
      throw new ClcCudaError(
        `CUDA 后端：${where}里用到了${rule.why}（${rule.re.source}），device 端没有对应语义。\n` +
        '  把这段逻辑移到 host 侧，或者用只读常量表 + 标量运算重写。'
      );
    }
  }
}

/** 该 device 函数定义体的字符区间（含 `{` 与 `}`）；找不到返回 null。 */
function findFnBody(deviceBlock: string, name: string): { start: number; end: number } | null {
  const lines = deviceBlock.split('\n');
  let offset = 0;
  let bodyOpen = -1;
  for (const line of lines) {
    const m = DEVICE_FN_DEF.exec(line);
    if (m && m[1] === name && line.trimEnd().endsWith('{')) {
      bodyOpen = offset + line.indexOf('{');
      break;
    }
    offset += line.length + 1;
  }
  if (bodyOpen < 0) return null;
  let depth = 0;
  for (let i = bodyOpen; i < deviceBlock.length; i++) {
    if (deviceBlock[i] === '{') depth++;
    else if (deviceBlock[i] === '}') {
      depth--;
      if (depth === 0) return { start: bodyOpen, end: i };
    }
  }
  return null;
}

/** 解析 device 函数的形参个数（含前置声明/定义的第一个匹配）。 */
function findFnParamCount(deviceBlock: string, name: string): number | null {
  const re = new RegExp(`^(?:static\\s+inline\\s+)?(?:long\\s+long|double|SlReal|int|void)\\s+sl_${name}\\s*\\(`, 'm');
  const m = re.exec(deviceBlock);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = matchParen(deviceBlock, open);
  if (close < 0) return null;
  const inner = deviceBlock.slice(open + 1, close).trim();
  if (!inner || inner === 'void') return 0;
  return splitTopLevel(inner).filter(p => p.trim().length > 0).length;
}

/** 每个 device 函数不许直接或间接调用自己（CUDA device 函数不支持递归）。 */
function assertNoRecursion(deviceBlock: string, fnNames: string[]): void {
  for (const name of fnNames) {
    const range = findFnBody(deviceBlock, name);
    if (!range) continue;
    const body = deviceBlock.slice(range.start, range.end);
    // 注意用 sl_${name} 而不是 ${name}：产物里符号都带 sl_ 前缀，
    // 只匹配裸名字的话前面那个 `_` 会让词边界判定直接失配（曾漏掉过）。
    if (new RegExp(`(^|[^A-Za-z0-9_])sl_${name}\\s*\\(`, 'm').test(body)) {
      throw new ClcCudaError(
        `CUDA 后端：device 函数 ${name} 递归调用自己，CUDA device 代码不支持递归。\n` +
        '  改成迭代（显式栈或用 while 循环维护状态）。'
      );
    }
  }
}

/* --------------------------------------------------------- 主流程 */

export function emitCuda(cSource: string, opts: CudaEmitOptions = {}): CudaEmitResult {
  const precision = opts.precision === 'double' ? 'double' : 'float';
  const { globalsBlock, deviceBlock, mainBlock } = splitRegions(cSource);

  const scalarGlobals = parseGlobalDecls(globalsBlock);
  const arrayNames = parseConstantArrays(globalsBlock);
  if (arrayNames.length === 0) {
    throw new ClcCudaError('CUDA 后端：没找到任何模块级数组（SlArray*），当前只支持"常量表 + 标量"的程序');
  }
  const arrays = arrayNames.map(n => extractArrayLiteral(mainBlock, n));

  // 显式 kernel 入口：名字可以带或不带 `sl_` 前缀
  const explicitKernel = opts.kernelName ? opts.kernelName.replace(/^sl_/, '') : null;
  const channelNames = opts.outChannels ?? ['ri', 'gi', 'bi'];
  if (channelNames.length !== 3) {
    throw new ClcCudaError('CUDA 后端：outChannels 必须是三个全局名（红、绿、蓝）');
  }
  const body = explicitKernel ? null : extractPixelBody(mainBlock);
  const constDecls = parseConstDecls(cSource, deviceBlock + '\n' + (body ? body.code : ''));

  // device 函数名：deviceBlock 里所有函数定义
  const deviceFunctions: string[] = [];
  for (const line of deviceBlock.split('\n')) {
    const m = DEVICE_FN_DEF.exec(line);
    if (m && !deviceFunctions.includes(m[1])) deviceFunctions.push(m[1]);
  }
  if (deviceFunctions.length === 0) {
    throw new ClcCudaError('CUDA 后端：device 段里没有函数定义');
  }
  assertNoRecursion(deviceBlock, deviceFunctions);
  assertDeviceSafe(deviceBlock, 'device 函数');
  if (body) assertDeviceSafe(body.code, '像素循环体');

  if (explicitKernel) {
    if (!deviceFunctions.includes(explicitKernel)) {
      throw new ClcCudaError(
        `CUDA 后端：--cu-kernel 指定的 ${explicitKernel} 不是一个 device 函数。\n` +
        `  可用的函数：${deviceFunctions.map(f => 'sl_' + f).join(', ')}\n` +
        '  注意只能指定不带字符串/数组/递归的函数。'
      );
    }
    const arity = findFnParamCount(deviceBlock, explicitKernel);
    if (arity !== 2) {
      throw new ClcCudaError(
        `CUDA 后端：kernel 入口 ${explicitKernel} 必须正好接受 2 个参数（像素 x、y），实际 ${arity} 个。\n` +
        `  写成 fn ${explicitKernel}(x, y) { ... }，结果写进 ${channelNames.map(c => c).join(' / ')} 三个全局。`
      );
    }
    const range = findFnBody(deviceBlock, explicitKernel);
    const fnBody = range ? deviceBlock.slice(range.start, range.end) : '';
    for (const ch of channelNames) {
      if (!scalarGlobals.some(g => g.name === ch)) {
        throw new ClcCudaError(
          `CUDA 后端：输出通道 ${ch} 不是模块级全局，kernel 里读不到它。\n` +
          '  显式 kernel 模式下，x/y/ri/gi/bi 这类跨函数传递的值都必须是模块级变量。'
        );
      }
      if (!isAssignedIn(fnBody, 'sl_' + ch)) {
        throw new ClcCudaError(
          `CUDA 后端：kernel 入口 ${explicitKernel} 没有给输出通道 ${ch} 赋值。\n` +
          '  三个通道都必须被赋值，否则该通道会静默输出全 0（黑）。'
        );
      }
    }
  }

  // 分类
  const deviceMutable: GlobalDecl[] = [];
  const kernelLocals: string[] = [];
  const readonly: GlobalDecl[] = [];
  for (const g of scalarGlobals) {
    const symbol = 'sl_' + g.name;
    if (isAssignedIn(deviceBlock, symbol)) {
      deviceMutable.push(g);
      continue;
    }
    // 只在像素体里被写 → kernel 局部变量（比如网格采样计数器 gi/gj）
    if (body && isAssignedIn(body.code, symbol)) {
      kernelLocals.push(g.name);
      continue;
    }
    readonly.push(g);
  }

  // 显式 kernel 模式下 fx/fy 必须是每线程的：它们在不同像素上取值不同，
  // 归到 __constant__ 会让所有线程读到同一个坐标（整幅图退化成一行）。
  if (explicitKernel) {
    for (const n of ['fx', 'fy']) {
      const i = readonly.findIndex(g => g.name === n);
      if (i >= 0) {
        readonly.splice(i, 1);
        kernelLocals.push(n);
      }
    }
  }

  // 常量结构体的名字不能和产物里已有的标识符撞车（occluded 里就有一个 sl_c）
  let constName = 'sl_konst';
  while (countOccurrences(cSource, constName) > 0) constName += '_';

  const warnings: string[] = [];

  /**
   * 图像尺寸（W/H/SPP）的编译期取值。
   *
   * 两个来源都要认：CLC 会把没被改写的 W/H/SPP 提升成模块级 `const`（那就不在
   * main 里了），否则它们是 main 里的字面量赋值。**取不到就报错，不给默认值** ——
   * 之前默认 1600x1200/512，结果一个 320x240 的演示种子静默渲染成 1600x1200。
   */
  const dimValue = (name: string): string | null => {
    const c = constDecls.find(x => x.name === name);
    if (c) return c.value;
    return lastAssignedLiteral(mainBlock, 'sl_' + name);
  };

  /**
   * W/H/SPP 走 `__device__` 变量而不是编译期常量，因为它们是**唯一的运行期参数**：
   * 生成的 exe 接受 `exe out.ppm [W H SPP]` 覆盖尺寸（render-cuda.sh 就靠它做
   * 低 spp 预览）。device 函数（比如显式 kernel 里的 pixel）读的是这些全局，
   * 只有 host 侧能改，所以必须用 `__device__` + cudaMemcpyToSymbol 同步。
   *
   * 其余常量保持编译期固化 —— 常量表本来就是烘进去的，改不了。
   */
  const DIM_NAMES = ['W', 'H', 'SPP'];
  // 窗口动画：种子可声明 FRAME，作为每帧 host 推送的 device 全局（帧号）。
  // PPM 模式的旧种子没有 FRAME，因此不强制要求。
  const hasFrame = opts.window === true &&
    (scalarGlobals.some(g => g.name === 'FRAME') || constDecls.some(c => c.name === 'FRAME'));
  const allDims = hasFrame ? [...DIM_NAMES, 'FRAME'] : DIM_NAMES;
  const dims: Array<{ name: string; type: string; init: string }> = [];
  for (const n of allDims) {
    const init = dimValue(n);
    if (init === null) {
      throw new ClcCudaError(
        `CUDA 后端：找不到 ${n} 的编译期取值（既不是模块级 const，也不是 main 里的字面量赋值）。\n` +
        `  图像尺寸必须能在编译期定下来：在种子里写 ${n} = <数字>。`
      );
    }
    const c = constDecls.find(x => x.name === n);
    const g = scalarGlobals.find(x => x.name === n);
    dims.push({ name: n, type: c ? c.type : (g ? g.type : 'long long'), init });
  }
  const dimOf = (n: string) => dims.find(d => d.name === n)!;
  const wv = dimOf('W').init;
  const hv = dimOf('H').init;
  const sv = dimOf('SPP').init;

  // 尺寸不再参与 __constant__ / const 声明，改由 __device__ 变量承载
  for (const d of dims) {
    const ri = readonly.findIndex(g => g.name === d.name);
    if (ri >= 0) readonly.splice(ri, 1);
    const ci = constDecls.findIndex(c => c.name === d.name);
    if (ci >= 0) constDecls.splice(ci, 1);
  }

  const readonlyNames = readonly.map(g => g.name);
  const mutableNames = deviceMutable.map(g => g.name);

  // 需要 host memcpyToSymbol 初始化的 __device__ 全局数组，两类：
  //   1) 被 device 函数通过 sl_arr_set* 写入的（必须可写）
  //   2) 太大的只读数组：__constant__ 全机只有 64KB，多帧顶点表轻易超，
  //      溢出会让 nvcc 报 "too much constant memory"。走 device 全局内存（GB 级）。
  // 两者在 device 代码里都映射成裸下标，host 侧都要 cudaMemcpyToSymbol 灌初值。
  // __constant__ 全机共享 64KB：若所有数组累计超限，就把大模型数组（>=2000 元素）
  // 全部挪到 device 全局内存（GB 级），小表（材质等）留在 __constant__ 广播读。
  const CONST_BUDGET_BYTES = 48 * 1024;
  const totalArrayBytes = arrays.reduce((s, a) => s + a.length * 4, 0);
  const overflow = totalArrayBytes > CONST_BUDGET_BYTES;
  const writableArrays: string[] = [];
  for (const a of arrays) {
    const sym = 'sl_' + a.name;
    const isWritten = new RegExp(`\\bsl_arr_set(?:_dbl|_int)?\\s*\\(\\s*${sym}\\s*,`).test(deviceBlock + '\n' + (body ? body.code : ''));
    if (isWritten || (overflow && a.length >= 2000)) {
      writableArrays.push(a.name);
    }
  }

  // 相机位置也是 main 里的局部变量。取不到就当原点 —— 但必须让调用方知道，
  // 静默用 (0,0,0) 会渲染出一个空房间，还以为是后端算错了。
  // 显式 kernel 模式下相机由种子自己（全局或形参）负责，不走这条通道。
  const camValue = (name: string): string => {
    const v = lastAssignedLiteral(mainBlock, 'sl_' + name);
    if (v === null) {
      warnings.push(`相机 ${name} 取不到字面量初值，按 0 处理（渲染出来可能是个空场景）`);
      return '0';
    }
    return v;
  };
  const camx = explicitKernel ? null : camValue('camx');
  const camy = explicitKernel ? null : camValue('camy');
  const camz = explicitKernel ? null : camValue('camz');

  /* ---- 改写 device 区 ---- */
  const rewriteCommon = (code: string): string => {
    let s = code;
    // 一次遍历改写**所有**数组读取。原来按数组循环、并要求 args[0] 必须等于当前
    // 这个数组，于是种子里只要有两个数组，第二个的读取就会被第一个数组的迭代
    // 判成非法直接报错（焦散贴图 gCauGrid 就是这么炸的）。
    // 索引表达式也不该限制成单个标识符：`g[i*NZ+j]` 是最普通的二维寻址。
    const arraySymbols = new Set(arrays.map((a) => 'sl_' + a.name));
    s = replaceCalls(s, 'sl_arr_get_dbl', (args) => {
      const parts = splitTopLevel(args);
      const target = parts.length === 2 ? parts[0].trim() : '';
      if (!arraySymbols.has(target)) {
        throw new ClcCudaError(`CUDA 后端：device 端读数组只支持 sl_arr_get_dbl(<已声明的模块级数组>, i)，实际是 sl_arr_get_dbl(${args})`);
      }
      return `${target}[(int)(${parts[1]})]`;
    });
    // 写数组：sl_arr_set_dbl(sl_X, i, v) → sl_X[(i)] = (v)。
    // 只有被判定为 writableArrays 的数组才允许写，其余（__constant__）写了会
    // 被 nvcc 拒绝，不如在后端就报清楚。
    for (const fn of ['sl_arr_set_dbl', 'sl_arr_set_int', 'sl_arr_set']) {
      s = replaceCalls(s, fn, (args) => {
        const parts = splitTopLevel(args);
        if (parts.length !== 3) {
          throw new ClcCudaError(`CUDA 后端：sl_arr_set 需要 3 个参数 (数组, 下标, 值)，实际 ${parts.length} 个：${args}`);
        }
        const target = parts[0].trim();
        if (!arraySymbols.has(target)) {
          throw new ClcCudaError(`CUDA 后端：device 端写数组只支持已声明的模块级数组，实际是 ${fn}(${args})`);
        }
        const bare = target.slice(3); // 去掉 sl_ 前缀
        if (!writableArrays.includes(bare)) {
          throw new ClcCudaError(
            `CUDA 后端：数组 ${bare} 在 device 端被写入，但它没有在 main 里被识别为可写数组。\n` +
            '  可写数组必须用 `X = [...]` 字面量在 main 里初始化（后端要靠它静态确定长度并生成 __device__ 声明）。'
          );
        }
        return `${target}[(int)(${parts[1]})] = ${parts[2]}`;
      });
    }
    // sl_arr_ensure 是 CLC 为动态扩容生成的，__device__ 静态数组不需要，剥掉。
    s = replaceCalls(s, 'sl_arr_ensure', () => '');
    for (const n of readonlyNames) s = s.replace(new RegExp(`\\bsl_${n}\\b`, 'g'), `${constName}.${n}`);
    for (const n of mutableNames) s = s.replace(new RegExp(`\\bsl_${n}\\b`, 'g'), `st->${n}`);
    return s;
  };

  let dev = rewriteCommon(deviceBlock).replace(/\bdouble\b/g, 'SlReal');
  // 无参函数单独处理：`sl_rnd()` 补参数后不能留下 `sl_rnd(st, )`
  // ① 所有调用点和定义处补上 st（无参函数补 `st`，有参函数补 `st, `）
  dev = dev.replace(/\bsl_rnd\(\)/g, 'sl_rnd(st)');
  for (const fn of deviceFunctions) {
    if (fn === 'rnd') continue;
    const symbol = 'sl_' + fn;
    // **零参函数必须先单独处理**：`sl_X()` -> `sl_X(st)`。
    // 否则下面的通用规则会把它插成 `sl_X(st, )`，在定义/前置声明处变成
    // `sl_X(SlDevState* st, )`，nvcc 报 `expected a type specifier`。
    // 原来只特判了 rnd，任何用户写的零参函数都会踩（实测 exposure()）。
    dev = dev.replace(new RegExp(`\\b${symbol}\\(\\)`, 'g'), `${symbol}(st)`);
    // 通用规则要**跳过已经补过 st 的调用**（上一步刚生成的 `sl_X(st)`），
    // 否则会二次插入变成 `sl_X(st, st)` —— 实测过，nvcc 报
    // `parameter "st" is not a type name`。
    dev = dev.replace(new RegExp(`\\b${symbol}\\((?!st[,\\)])`, 'g'), `${symbol}(st, `);
  }
  // ② 定义/前置声明里的 `st` 换成真正的形参声明，并加上 __device__ __forceinline__
  //    这条规则同时覆盖 `long long sl_trace(...)` 和 `static inline long long sl_hit(...)`
  dev = dev.replace(
    /^(?:static\s+inline\s+)?(long\s+long|double|SlReal|int|void)\s+(sl_\w+)\(st(?=[,)])/gm,
    '__device__ __forceinline__ $1 $2(SlDevState* st'
  );

  /* ---- 改写像素体 ---- */
  // 显式 kernel 时像素体只有一行调用；调用里的 st 由下面统一的补参循环加上，
  // 所以这里不要自己写 st（会变成 `sl_pixel(st, st, px, py)`）。
  let pixel = (explicitKernel ? `    sl_${explicitKernel}(px, py);` : rewriteCommon(body!.code))
    .replace(/\bdouble\b/g, 'SlReal');
  for (const fn of deviceFunctions) {
    if (fn === 'rnd') continue;
    pixel = pixel.replace(new RegExp(`\\bsl_${fn}\\(\\)`, 'g'), `sl_${fn}(st)`);
    pixel = pixel.replace(new RegExp(`\\bsl_${fn}\\((?!st[,\\)])`, 'g'), `sl_${fn}(st, `);
  }
  pixel = pixel.replace(/\bsl_rnd\(\)/g, 'sl_rnd(st)');

  /* ---- 拼装 ---- */
  const real = precision;

  // 图像尺寸：__device__ 变量，host 侧可覆盖（见 dims 的注释）
  const dimDeclCode = dims
    .map(d => `__device__ ${d.type === 'double' ? 'SlReal' : d.type} sl_${d.name} = ${d.init};`)
    .join('\n');
  const dimSyncCode = dims
    .map(d => {
      const t = d.type === 'double' ? 'SlReal' : d.type;
      const hostVar = d.name === 'W' ? 'W' : d.name === 'H' ? 'H' : d.name === 'FRAME' ? 'g_frame' : 'SPP';
      return `    { ${t} _v = (${t})${hostVar}; cudaMemcpyToSymbol(sl_${d.name}, &_v, sizeof(_v)); }`;
    })
    .join('\n');
  // 窗口循环每帧只需更新 FRAME（W/H/SPP 在 wWinMain 开头同步一次即可）
  const frameSyncCode = hasFrame
    ? '    { long long _f = (long long)g_frame; cudaMemcpyToSymbol(sl_FRAME, &_f, sizeof(_f)); }'
    : '';
  // 帧数上限：种子里可写 FRAMES = N，供窗口循环回绕；缺省 1（静态）
  const frameCount = hasFrame ? (dimValue('FRAMES') ?? '1') : '1';
  const structFields = deviceMutable.map(g => `    ${g.type === 'double' ? 'SlReal' : g.type} ${g.name};`).join('\n');
  const constFields = readonly.map(g => `    SlReal ${g.name};`).join('\n');
  const constInit = readonly
    .map(g => {
      const v = lastAssignedLiteral(mainBlock, 'sl_' + g.name);
      if (v === null) {
        throw new ClcCudaError(`CUDA 后端：全局 sl_${g.name} 在 main 里没有字面量初值，无法静态初始化成 __constant__`);
      }
      return `    ${v}`;
    })
    .join(',\n');
  const stateInit = deviceMutable
    .map(g => {
      const v = lastAssignedLiteral(mainBlock, 'sl_' + g.name);
      if (v === null) {
        throw new ClcCudaError(`CUDA 后端：全局 sl_${g.name} 在 main 里没有字面量初值，无法初始化每线程状态`);
      }
      return `    st->${g.name} = ${v};`;
    })
    .join('\n');


  /**
   * 输出通道的引用形态，必须和像素体里的改写口径一致：
   * 可写全局 → st->x；kernel 局部 → sl_x；只读全局 → sl_konst.x；
   * 完全不是全局（自动识别模式下 ri/gi/bi 是 main 的局部变量）→ sl_x。
   */
  const channelRef = (name: string): string => {
    const g = scalarGlobals.find(x => x.name === name);
    if (!g) {
      if (explicitKernel) {
        throw new ClcCudaError(
          `CUDA 后端：输出通道 sl_${name} 不是模块级全局，kernel 里读不到它。\n` +
          '  显式 kernel 模式下，x/y/ri/gi/bi 这类跨函数传递的值都必须是模块级变量。'
        );
      }
      return 'sl_' + name;
    }
    if (mutableNames.includes(name)) return `st->${name}`;
    if (kernelLocals.includes(name)) return 'sl_' + name;
    return `${constName}.${name}`;
  };
  const channelRefs = channelNames.map(channelRef);

  // fx/fy 由 kernel 自己从线程号赋初值，不能进 kernelLocals 的默认 0 初始化
  const COORD_LOCALS = new Set(['fx', 'fy']);
  const localDecls = kernelLocals
    .filter(n => !COORD_LOCALS.has(n))
    .map(n => {
      const g = scalarGlobals.find(x => x.name === n)!;
      return `    ${g.type} sl_${n} = 0;`;
    })
    .join('\n');

  // 自动识别模式下像素体的局部变量名是 pathtrace 那套（ar/ag/ab…），得在这里声明；
  // 显式 kernel 模式下这些名字属于 kernel 函数自己，这里一个都不用声明。
  // gi/gj 既是采样计数器又是 ri/gi/bi 通道名：当它们不是 kernelLocals
  // （没在模块级声明）时，必须在这里补声明，否则自动识别的产物里
  // sl_gi/sl_gj 是未定义符号。只在像素体真的引用时补，避免多余声明。
  const sampleCounters = ['gi', 'gj']
    .filter(n => !kernelLocals.includes(n) && new RegExp(`\\bsl_${n}\\b`).test(pixel))
    .map(n => `sl_${n}`);
  const counterDecl = sampleCounters.length ? `, ${sampleCounters.join(', ')}` : '';
  const bodyLocals = explicitKernel
    ? ''
    : `    SlReal sl_ar, sl_ag, sl_ab, sl_jx, sl_jy, sl_uu, sl_vv, sl_dl;
    SlReal sl_ex, sl_xr, sl_xg, sl_xb, sl_mx, sl_sc, sl_rr, sl_gg, sl_bb;
    long long sl_sp, sl_ri, sl_bi${counterDecl};`;

  // 只声明像素体真的用到的量：显式 kernel 模式下像素体只有一行调用，
  // 无条件声明会刷一屏 "declared but never referenced" 警告。
  const dimLocals = /\bsl_(?:W|H|SPP)\b/.test(pixel)
    ? '    long long sl_W = W, sl_H = H, sl_SPP = SPP;'
    : '';
  const coordLocals = /\bsl_(?:fx|fy)\b/.test(pixel)
    ? '    long long sl_fx = px, sl_fy = py;'
    : '';

  // kernel 里的局部声明，按需拼接（空项直接丢掉，别在产物里留一串空行）
  const kernelDecls = [
    explicitKernel ? '' : '    SlReal sl_camx = camx, sl_camy = camy, sl_camz = camz;',
    dimLocals,
    coordLocals,
    localDecls,
    bodyLocals,
  ].filter(s => s.trim().length > 0).join('\n');

  const arrayDecls = arrays
    .map(a => writableArrays.includes(a.name)
      ? `__device__ SlReal sl_${a.name}[${a.length}];`
      : `__constant__ SlReal sl_${a.name}[${a.length}] = { ${a.values.join(', ')} };`)
    .join('\n');

  // host 侧把可写数组的初值拷到 device。__device__ 全局不能用初始化列表静态初始化，
  // 必须 cudaMemcpyToSymbol；每帧 kernel 开始前都拷一次（种子可能改了数组内容重跑）。
  const writableArrayInitCode = writableArrays.length
    ? writableArrays.map((name) => {
        const a = arrays.find(x => x.name === name)!;
        return `    { static const SlReal h_${name}[] = { ${a.values.join(', ')} }; cudaMemcpyToSymbol(sl_${name}, h_${name}, sizeof(h_${name})); }`;
      }).join('\n')
    : '';

  // G / gNS 这类整数常量参与 % 运算，必须保持整数类型，不能塞进 SlReal 结构体。
  const constDeclCode = constDecls
    .map(c => `const ${c.type} sl_${c.name} = ${c.value};`)
    .join('\n');

  // 每像素独立 RNG 流：只有种子真的用 gRng 时才生成（不然 SlDevState 里没有这个
  // 成员，nvcc 直接报 "has no member gRng"）。
  const rngSeedBlock = mutableNames.includes('gRng')
    ? `    // Independent RNG stream per pixel: mix 64 bits before the modulo so that
    // neighbouring pixels do not start from nearby seeds (correlated noise).
    unsigned long long h = (unsigned long long)px * 0x9E3779B97F4A7C15ULL
                         + (unsigned long long)py * 0xC2B2AE3D27D4EB4FULL;
    h ^= h >> 33; h *= 0xFF51AFD7ED558CCDULL; h ^= h >> 33;
    st->gRng = (long long)(h % 2147483646ULL) + 1;
`
    : '';

  // kernel 开头的初始化 + 声明，空项丢掉，产物里不留空行
  const kernelPrologue = [stateInit, rngSeedBlock.trimEnd(), kernelDecls]
    .filter(s => s.trim().length > 0).join('\n');

  // host main：默认单次渲染写 PPM；window 模式下换成 Win32 窗口循环，
  // 每帧调 kernel + GDI blit。两者共用 kernel 与初始化代码。
  // 窗口模式下 kernel 在 sl_blit() 里启动，那里没有 main 的 W/H/SPP 局部变量，
  // 所以尺寸参数从 device 全局读（用 sl_render_kernel 的 W/H 形参传 g_fw/g_fh）。
  const kernelArgs = `${explicitKernel ? '' : `${camx}, ${camy}, ${camz}, `}d_out`;
  const windowKernelArgs = `${explicitKernel ? '' : `${camx}, ${camy}, ${camz}, `}g_dout`;
  const hostMainCode = opts.window
    ? `
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static unsigned char* g_fb = NULL;
static int g_fw = 0, g_fh = 0;
static BITMAPINFO g_bi;
static unsigned char* g_dout = NULL;
static dim3 g_grid, g_block;
static int g_frame = 0;
static int g_dir = 1;
static int g_spp = 1;

static LRESULT CALLBACK sl_wndproc(HWND h, UINT m, WPARAM w, LPARAM l) {
    if (m == WM_DESTROY) { PostQuitMessage(0); return 0; }
    if (m == WM_KEYDOWN && w == VK_ESCAPE) { PostQuitMessage(0); return 0; }
    return DefWindowProc(h, m, w, l);
}

static void sl_blit(HDC hdc) {
${frameSyncCode}
    sl_render_kernel<<<g_grid, g_block>>>(g_fw, g_fh, g_spp, ${windowKernelArgs});
    cudaError_t err = cudaGetLastError();
    if (err != cudaSuccess) { fprintf(stderr, "kernel: %s\\n", cudaGetErrorString(err)); return; }
    cudaMemcpy(g_fb + g_fw * g_fh * 3, g_dout, (size_t)g_fw * g_fh * 3, cudaMemcpyDeviceToHost);
    // RGB (kernel) -> BGR (GDI DIB), bottom-up
    unsigned char* src = g_fb + g_fw * g_fh * 3;
    for (int y = 0; y < g_fh; y++) {
        for (int x = 0; x < g_fw; x++) {
            size_t si = ((size_t)y * g_fw + x) * 3;
            size_t di = ((size_t)(g_fh - 1 - y) * g_fw + x) * 3;
            g_fb[di + 0] = src[si + 2];
            g_fb[di + 1] = src[si + 1];
            g_fb[di + 2] = src[si + 0];
        }
    }
    StretchDIBits(hdc, 0, 0, g_fw, g_fh, 0, 0, g_fw, g_fh,
                  g_fb, &g_bi, DIB_RGB_COLORS, SRCCOPY);
}

int WINAPI wWinMain(HINSTANCE hinst, HINSTANCE, PWSTR, int) {
    int W = ${wv}, H = ${hv}, SPP = ${sv};
${dimSyncCode}
${writableArrayInitCode}

    g_fw = W; g_fh = H; g_spp = SPP;
    size_t bytes = (size_t)W * H * 3;
    g_fb = (unsigned char*)malloc(bytes * 2);
    if (cudaMalloc(&g_dout, bytes) != cudaSuccess) {
        fprintf(stderr, "cudaMalloc failed\\n"); return 1;
    }
    memset(&g_bi, 0, sizeof(g_bi));
    g_bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    g_bi.bmiHeader.biWidth = W;
    g_bi.bmiHeader.biHeight = H;   // bottom-up
    g_bi.bmiHeader.biPlanes = 1;
    g_bi.bmiHeader.biBitCount = 24;
    g_bi.bmiHeader.biCompression = BI_RGB;
    g_block = dim3(16, 16);
    g_grid = dim3((W + 15) / 16, (H + 15) / 16);

    WNDCLASSW wc = {};
    wc.lpfnWndProc = sl_wndproc;
    wc.hInstance = hinst;
    wc.lpszClassName = L"SlCudaWindow";
    RegisterClassW(&wc);
    HWND hw = CreateWindowExW(0, L"SlCudaWindow", L"SeedLang CUDA - ESC to quit",
        WS_OVERLAPPEDWINDOW, 80, 80, W + 16, H + 39, 0, 0, hinst, 0);
    ShowWindow(hw, SW_SHOW);
    UpdateWindow(hw);

    MSG msg;
    ULONGLONG lastTick = GetTickCount64();
    for (;;) {
        while (PeekMessageW(&msg, 0, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) goto done;
            TranslateMessage(&msg); DispatchMessageW(&msg);
        }
        // 30fps 门控：不限制会让 kernel 全速跑满 GPU + host 拷贝吃满一核（"卡死"观感）
        ULONGLONG now = GetTickCount64();
        if (now - lastTick < 33) { Sleep(1); continue; }
        lastTick = now;
        HDC dc = GetDC(hw);
        sl_blit(dc);
        ReleaseDC(hw, dc);
        // 乒乓播放：0->N-1->0，避免第 N-1 帧直接跳回第 0 帧的明显回跳
        g_frame = g_frame + g_dir;
        if (g_frame >= ${frameCount} - 1) { g_frame = ${frameCount} - 1; g_dir = -1; }
        if (g_frame < 0) { g_frame = 0; g_dir = 1; }
    }
done:
    cudaFree(g_dout);
    free(g_fb);
    return 0;
}
`
    : `
int main(int argc, char** argv) {
    int W = ${wv}, H = ${hv}, SPP = ${sv};
    const char* outPath = (argc > 1) ? argv[1] : "pathtrace-cuda.ppm";
    if (argc > 4) { W = atoi(argv[2]); H = atoi(argv[3]); SPP = atoi(argv[4]); }

    // Image size is the one thing a device function cannot see from the kernel
    // arguments, so W/H/SPP live in __device__ globals and are pushed from here.
${dimSyncCode}
${writableArrayInitCode}

    unsigned char* d_out = NULL;
    size_t bytes = (size_t)W * H * 3;
    if (cudaMalloc(&d_out, bytes) != cudaSuccess) {
        fprintf(stderr, "cudaMalloc failed\\n");
        return 1;
    }
    cudaMemset(d_out, 0, bytes);

    dim3 block(16, 16);
    dim3 grid((W + block.x - 1) / block.x, (H + block.y - 1) / block.y);
    cudaEvent_t t0, t1;
    cudaEventCreate(&t0); cudaEventCreate(&t1);
    cudaEventRecord(t0);
    sl_render_kernel<<<grid, block>>>(W, H, SPP, ${kernelArgs});
    cudaError_t err = cudaGetLastError();
    if (err != cudaSuccess) {
        fprintf(stderr, "kernel launch failed: %s\\n", cudaGetErrorString(err));
        return 1;
    }
    cudaEventRecord(t1);
    cudaEventSynchronize(t1);
    float ms = 0;
    cudaEventElapsedTime(&ms, t0, t1);
    fprintf(stderr, "gpu render %.0f ms (%dx%d, %d spp, %s)\\n", ms, W, H, SPP, "${real}");

    std::vector<unsigned char> host(bytes);
    cudaMemcpy(host.data(), d_out, bytes, cudaMemcpyDeviceToHost);
    FILE* f = fopen(outPath, "wb");
    if (!f) { fprintf(stderr, "open %s failed\\n", outPath); return 1; }
    fprintf(f, "P6\\n%d %d\\n255\\n", W, H);
    fwrite(host.data(), 1, bytes, f);
    fclose(f);
    fprintf(stderr, "wrote %s\\n", outPath);
    cudaFree(d_out);
    return 0;
}
`;

  const code = `/*
 * Generated by: clc --compile-cu   --   do not edit.
 *
 * The program is the SeedLang seed given to --compile-cu; only the backend changed.
 * Pipeline: seed -> CLC codegen -> C -> CUDA backend rewrite -> .cu -> nvcc
 *
 * Four rewrites:
 *   read-only arrays   -> __constant__ arrays
 *   read-only scalars  -> __constant__ ${constName}
 *   globals written by device functions -> per-thread SlDevState (passed as st)
 *   the per-pixel loop in main -> __global__ kernel, one thread per pixel
 *
 * Kernel entry: ${explicitKernel
    ? `sl_${explicitKernel}(x, y) -- named on the command line with --cu-kernel,\n * so the seed itself decides what "one pixel" means.`
    : 'auto-detected: the inner while(sl_fx < ...) loop inside main.'}
 *
 * This file MUST stay pure ASCII. MSVC reads source as the system code page
 * (936 in a zh-CN environment), so UTF-8 comments get mis-decoded and can
 * swallow the following line -- with error line numbers that point nowhere.
 */
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>
#include <vector>
#include <cuda_runtime.h>

// Scalar precision for device code. Consumer GeForce parts run FP64 at 1/64 of
// FP32, so an all-double path tracer wastes almost all of the GPU (15.1s vs 3.9s).
typedef ${real} SlReal;

struct SlConst {
${constFields}
};
__constant__ SlConst ${constName} = {
${constInit}
};
${arrayDecls}
${constDeclCode}
${dimDeclCode}

// Per-thread mutable state. The CPU version passes results between functions
// through module-level globals; on the GPU those globals are shared by every
// thread, so they must be thread-private and passed explicitly.
struct SlDevState {
${structFields}
};

// Device-side equivalents of the C runtime's guarded division/modulo helpers.
// Those depend on sl_promise_throw (host-only), so the CUDA backend supplies
// plain arithmetic here. Division by zero in device code follows IEEE (inf/NaN).
static __device__ __forceinline__ SlReal sl_div_dbl(SlReal a, SlReal b) { return a / b; }
static __device__ __forceinline__ long long sl_mod_i64(long long a, long long b) { return b ? (a % b) : 0; }

${dev}

__global__ void sl_render_kernel(int W, int H, int SPP,
${explicitKernel ? '' : '                                 SlReal camx, SlReal camy, SlReal camz,\n'}                                 unsigned char* __restrict out) {
    int px = blockIdx.x * blockDim.x + threadIdx.x;
    int py = blockIdx.y * blockDim.y + threadIdx.y;
    if (px >= W || py >= H) return;

    SlDevState st_local;
    SlDevState* st = &st_local;
    memset(&st_local, 0, sizeof(st_local));
${kernelPrologue}

${pixel}

    size_t o = ((size_t)py * W + px) * 3;
    out[o + 0] = (unsigned char)${channelRefs[0]};
    out[o + 1] = (unsigned char)${channelRefs[1]};
    out[o + 2] = (unsigned char)${channelRefs[2]};
}

${hostMainCode}
`;

  const ascii = stripNonAscii(code);

  return {
    code: ascii.text,
    stats: {
      mutableGlobals: mutableNames,
      readonlyGlobals: readonlyNames,
      kernelLocals,
      constantArrays: arrays.map(a => ({ name: a.name, length: a.length })),
      writableArrays: writableArrays.slice(),
      deviceFunctions,
      constDecls: constDecls.map(c => 'sl_' + c.name),
      precision,
      strippedNonAscii: ascii.stripped,
      kernelEntry: explicitKernel ? `sl_${explicitKernel}` : 'sl_render_kernel',
      outChannels: channelNames.slice(),
      warnings,
    },
  };
}

/**
 * 把生成结果压成纯 ASCII。
 *
 * 为什么必须：MSVC 按系统代码页（zh-CN 环境是 936）读源文件，UTF-8 的多字节
 * 注释会被错误解码，最常见的后果是把下一行吃掉 —— 报错行号还完全对不上，
 * 极难定位。
 *
 * 注释里的非 ASCII 直接丢掉（保留注释结构），**代码里的非 ASCII 一律报错**：
 * 那说明有字符串字面量溜进了 device 端，device 代码不支持。
 */
function stripNonAscii(code: string): { text: string; stripped: number } {
  const out: string[] = [];
  let stripped = 0;
  let inBlock = false;

  for (const line of code.split('\n')) {
    const bad = line.match(/[^\x00-\x7E]/g);

    if (inBlock) {
      // 块注释内部：只有真的含非 ASCII 才替换，否则原样保留（否则会丢掉 `*/`）
      if (bad) { stripped += bad.length; out.push(' *'); }
      else out.push(line);
      if (line.includes('*/')) inBlock = false;
      continue;
    }

    if (!bad) {
      if (line.includes('/*') && !line.includes('*/')) inBlock = true;
      out.push(line);
      continue;
    }

    const lineComment = line.indexOf('//');
    if (lineComment >= 0) {
      stripped += bad.length;
      out.push(line.slice(0, lineComment) + '// (non-ASCII comment omitted)');
      continue;
    }
    const blockComment = line.indexOf('/*');
    if (blockComment >= 0) {
      stripped += bad.length;
      if (line.indexOf('*/', blockComment + 2) < 0) inBlock = true;
      out.push(line.slice(0, blockComment) + '/* (non-ASCII comment omitted) */');
      continue;
    }
    throw new ClcCudaError(
      'CUDA 后端：代码里出现非 ASCII 字符（不在注释里）：\n  ' + line.trim() + '\n' +
      '  device 端不支持非 ASCII 字符串字面量，把它移到 host 侧。'
    );
  }
  return { text: out.join('\n'), stripped };
}

/** 按顶层逗号切分参数列表（不切开括号/字符串里的逗号）。 */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}
