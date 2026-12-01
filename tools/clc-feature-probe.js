#!/usr/bin/env node
/**
 * CLC **语言特性探针**：验证「重建出的编译器」对某个语言特性的支持，且语义与解释器一致。
 *
 * 为什么单独一个工具：`tools/clc-bootstrap-acceptance.js`（路径 A）的判据是
 * 「重建编译器 ≈ 签入编译器」，所以**签入编译器还不支持的新特性**不能放进去
 * （会出现 `stage1 单独失败`/反向差异而被判 FAIL）。新特性需要独立验证。
 *
 * 流程：
 *   1) 签入编译器 + 擦掉类型标注的种子 -> C -> gcc -> stage1（重建出的编译器）
 *   2) stage1 编译探针程序 -> C -> gcc -> 运行
 *   3) 解释器（node dist/cli.js）跑同一探针，作为**语义基准**
 *   4) 两边 stdout 归一化后逐字节比对（`expectError` 的探针改为比对退出码与 stderr）
 *
 * 探针的三种「不通过」：
 *   - 普通失败          -> FAIL，计入退出码
 *   - `knownDivergence` -> 已知分歧（通常是解释器自身的缺陷），只报告不计 FAIL
 *   - `knownGap`        -> 已知缺口（编译器侧尚未实现），只报告不计 FAIL；
 *                          一旦它开始与解释器一致，会打印 FIXED? 并让工具 FAIL，
 *                          提醒把该标记摘掉、恢复成真正的断言
 *
 * 用法：
 *   node tools/clc-feature-probe.js              # 全部探针
 *   node tools/clc-feature-probe.js match        # 只跑某一组
 *   node tools/clc-feature-probe.js --keep       # 保留工作目录
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findDefaultMingwGcc, envWithCompilerOnPath } = require('./resolve-gcc');

const ROOT = path.resolve(__dirname, '..');
const STAGE0 = path.join(ROOT, 'selfhost', 'clc', 'clc_cli.exe');
const SEED = path.join(ROOT, 'selfhost', 'clc', 'clc_cli_full.seed');
const STRIPPER = path.join(ROOT, 'tools', 'strip-type-annotations.js');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const INC = ['-I', path.join(ROOT, 'tools', 'clc'), '-I', ROOT];

const GCC = findDefaultMingwGcc() || 'gcc';
const ENV = envWithCompilerOnPath(GCC);

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ONLY = argv.find((a) => !a.startsWith('--'));

function run(exe, args, { timeout = 300000, cwd } = {}) {
  return execFileSync(exe, args, {
    encoding: 'utf8', timeout, cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const attempt = (fn) => {
  try { return { ok: true, v: fn() }; }
  catch (e) {
    return {
      ok: false,
      e: String((e && e.message) || e).slice(0, 200),
      status: e && e.status,
      stdout: (e && e.stdout) || '',
      stderr: (e && e.stderr) || '',
    };
  }
};

/** 归一化：CRLF -> LF、去掉解释器的 [General Mode] 横幅行、去首尾空白。 */
function norm(s) {
  return String(s)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\[General Mode\] Running:/.test(l))
    .join('\n')
    .trim();
}

// ---------------------------------------------------------------- 探针程序
const PROBES = {
  match: [
    {
      name: 'match-literal-int',
      src: 'x = 2\nr = match x {\n  1 => "one"\n  2 => "two"\n  _ => "other"\n}\nprint(r)',
    },
    {
      name: 'match-in-fn',
      src: 'fn label(n) {\n  return match n {\n    0 => "zero"\n    _ => "nonzero"\n  }\n}\nprint(label(0))\nprint(label(5))',
    },
    {
      name: 'match-stmt-level',
      src: 'x = 2\nmatch x {\n  1 => print("one")\n  _ => print("other")\n}',
    },
    {
      name: 'match-nested',
      src: 'x = 1\ny = 2\nr = match x {\n  1 => match y {\n    2 => "inner-two"\n    _ => "inner-other"\n  }\n  _ => "outer-other"\n}\nprint(r)',
    },
    {
      name: 'match-string',
      src: 's = "b"\nr = match s {\n  "a" => "is-a"\n  "b" => "is-b"\n  _ => "other"\n}\nprint(r)',
    },
    {
      name: 'match-bool',
      src: 'b = true\nr = match b {\n  true => "yes"\n  false => "no"\n}\nprint(r)',
    },
    {
      name: 'match-in-loop',
      src: 'fn classify(n) {\n  return match n {\n    0 => "zero"\n    1 => "one"\n    _ => "many"\n  }\n}\ni = 0\nwhile i < 3 {\n  print(classify(i))\n  i = i + 1\n}',
    },
    {
      name: 'match-no-match-error',
      expectError: 'No matching pattern found',
      src: 'x = 9\nr = match x {\n  1 => "one"\n}\nprint(r)',
    },
    // ---- 切片 2：范围模式 / 或模式 / 守卫（2026-10-15 补齐）----
    {
      name: 'match-range',
      src: 'x = 5\nr = match x {\n  1..3 => "low"\n  4..6 => "mid"\n  _ => "high"\n}\nprint(r)',
    },
    {
      // 范围**含两端**（解释器 `inclusive: true`）：1 和 3 都要落进 `1..3`。
      name: 'match-range-inclusive',
      src: 'a = 1\nb = 3\nc = 4\nprint(match a {\n  1..3 => "in"\n  _ => "out"\n})\nprint(match b {\n  1..3 => "in"\n  _ => "out"\n})\nprint(match c {\n  1..3 => "in"\n  _ => "out"\n})',
    },
    {
      name: 'match-or',
      src: 'y = 3\ns = match y {\n  1 | 3 | 5 => "odd"\n  _ => "even"\n}\nprint(s)',
    },
    {
      // 或模式里嵌范围（`gMatchCond` 递归生成）。
      name: 'match-or-range',
      src: 'n = 10\ns = match n {\n  0 => "zero"\n  1..5 | 9..12 => "in-set"\n  _ => "out"\n}\nprint(s)',
    },
    {
      name: 'match-guard-wildcard',
      src: 'z = 7\nt = match z {\n  1..5 => "small"\n  _ if z > 5 => "big"\n}\nprint(t)',
    },
    {
      // 守卫不成立时要**继续看后面的 case**（解释器是 `continue`），不能直接兜底。
      name: 'match-guard-fallthrough',
      src: 'w = 2\nu = match w {\n  1..9 if w > 5 => "big-range"\n  1..9 => "small-range"\n  _ => "other"\n}\nprint(u)',
    },
    {
      // 类型门槛：范围模式只对 number 生效（解释器 `value.type === 'number'`）。
      // 字符串 `"5"` 不该落进 `1..10` —— 若直接拼 sl_v_ge/sl_v_le 会退化成数值转换而误匹配。
      name: 'match-range-type-gate',
      src: 'sv = "5"\nr = match sv {\n  1..10 => "num-in-range"\n  _ => "not-num"\n}\nprint(r)',
    },
  ],
  try: [
    {
      name: 'try-catch-basic',
      src: 'try {\n  throw "boom"\n} catch(e) {\n  print("caught: " + e)\n}\nprint("after")',
    },
    {
      name: 'try-no-throw',
      src: 'try {\n  print("no throw")\n} catch(e) {\n  print("never")\n}\nprint("done")',
    },
    {
      name: 'try-in-fn-return',
      // 曾在解释器侧失败（try 块内的 return 被 catch 吞掉），已在 src/core/interpreter.ts
      // 的 executeTry 修复（放行 ReturnSignal / BreakException / ContinueException / YieldSignal）。
      // 回归：tests/unit/test-try-catch-control-flow.js
      src: 'fn f(x) {\n  try {\n    if x > 0 {\n      throw "positive"\n    }\n    return "ok"\n  } catch(e) {\n    return "caught:" + e\n  }\n}\nprint(f(1))\nprint(f(-1))',
    },
    {
      name: 'try-propagate',
      src: 'fn risky(n) {\n  if n > 0 {\n    throw "bad-" + n\n  }\n  return "fine"\n}\ntry {\n  print(risky(0))\n  print(risky(3))\n} catch(e) {\n  print("caught: " + e)\n}\nprint("end")',
    },
    {
      name: 'try-throw-number',
      src: 'try {\n  throw 42\n} catch(e) {\n  print(e)\n}',
    },
    {
      name: 'try-nested',
      src: 'try {\n  try {\n    throw "inner"\n  } catch(e) {\n    print("inner-caught: " + e)\n    throw "outer"\n  }\n} catch(e) {\n  print("outer-caught: " + e)\n}',
    },
    {
      name: 'try-in-loop',
      src: 'i = 0\nwhile i < 3 {\n  try {\n    if i == 1 {\n      throw "skip"\n    }\n    print("ok " + i)\n  } catch(e) {\n    print("caught " + i)\n  }\n  i = i + 1\n}',
    },
    {
      name: 'throw-uncaught-error',
      expectError: 'Runtime Error: unhandled-boom',
      src: 'throw "unhandled-boom"',
    },
  ],
  // class：种子里 gCompileClass 早已存在但从未进过验收（状态未知）。
  // 这组探针的作用就是「摸清」：把支持度切成 构造/字段/方法/继承/super 几档，
  // 跑一遍就知道是「能用」还是「半成品」。
  class: [
    {
      name: 'class-ctor-field',
      src: 'class Box {\n  init(v) {\n    this.v = v\n  }\n}\nb = Box(7)\nprint(b.v)',
    },
    // ---- class 现已完整：构造 / 字段 / 方法分派 / 继承 / super（详见 docs/CLC_CLASS_STATUS.md）。
    //      这些条目曾经标着 knownGap —— 缺口被填上时探针会打印 FIXED? 并让整个工具 FAIL，
    //      提醒摘掉标记；现在已全部转正为普通断言。
    {
      name: 'class-method-call',
      src: 'class Point {\n  init(x y) {\n    this.x = x\n    this.y = y\n  }\n  sumSquare() {\n    return this.x * this.x + this.y * this.y\n  }\n}\np = Point(3 4)\nprint(p.sumSquare())',
    },
    {
      name: 'class-multi-instance',
      src: 'class Counter {\n  init(v) { this.v = v }\n  inc() { this.v = this.v + 1 return this.v }\n}\na = Counter(0)\nb = Counter(10)\na.inc()\na.inc()\nb.inc()\nprint(a.v * 100 + b.v)',
    },
    {
      name: 'class-method-args',
      src: 'class Adder {\n  init(base) { this.base = base }\n  add(n) { return this.base + n }\n}\na = Adder(10)\nprint(a.add(5))',
    },
    {
      name: 'class-method-calls-method',
      src: 'class Acc {\n  init() { this.v = 1 }\n  one() { return this.v }\n  two() { return this.one() + this.one() }\n}\na = Acc()\nprint(a.two())',
    },
    {
      name: 'class-extends-inherit',
      src: 'class Animal {\n  init(n) { this.n = n }\n  speak() { return this.n + " sound" }\n}\nclass Dog extends Animal {\n  init(n) { this.n = n }\n}\nd = Dog("Rex")\nprint(d.speak())',
    },
    {
      name: 'class-extends-super',
      src: 'class Animal {\n  init(n) { this.n = n }\n  name() { return this.n }\n}\nclass Dog extends Animal {\n  init(n) { super(n) }\n}\nd = Dog("Rex")\nprint(d.name())',
    },
    {
      name: 'class-super-method',
      src: 'class Animal {\n  init(n) { this.n = n }\n  speak() { return "animal " + this.n }\n}\nclass Dog extends Animal {\n  init(n) { this.n = n }\n  speak() { return super.speak() + " woof" }\n}\nd = Dog("Rex")\nprint(d.speak())',
    },
    // 子类不写 init：应继承父类 init（形参表也一并沿用）。
    {
      name: 'class-inherit-init',
      src: 'class Animal {\n  init(n) { this.n = n }\n  name() { return this.n }\n}\nclass Dog extends Animal {\n  bark() { return "woof " + this.n }\n}\nd = Dog("Rex")\nprint(d.name())\nprint(d.bark())',
    },
    // 三层继承：C 直接拿到 A 的方法，中间层 B 只加自己的方法。
    {
      name: 'class-deep-inherit',
      src: 'class A {\n  init(v) { this.v = v }\n  base() { return this.v }\n}\nclass B extends A {\n  mid() { return this.base() * 2 }\n}\nclass C extends B {\n  top() { return this.mid() + 1 }\n}\nc = C(5)\nprint(c.base())\nprint(c.mid())\nprint(c.top())',
    },
    // 三层 super：C.speak 调 B.speak，B.speak 调 A.speak。
    // 曾经是已知分歧（解释器按「实例的 superClass」解析 super → 无限递归栈溢出），
    // 现已修：解释器改为按「方法所属的类」解析（见 evaluateSuperCall 与 __class__ 绑定）。
    {
      name: 'class-deep-super',
      src: 'class A {\n  init() { this.s = "A" }\n  speak() { return this.s }\n}\nclass B extends A {\n  init() { super() this.s = this.s + "B" }\n  speak() { return super.speak() + "B" }\n}\nclass C extends B {\n  init() { super() this.s = this.s + "C" }\n  speak() { return super.speak() + "C" }\n}\nc = C()\nprint(c.s)\nprint(c.speak())',
    },
    // 覆盖 + 父类字段：子类同名方法覆盖父类，super 仍能取到父类那一份。
    {
      name: 'class-override-super',
      src: 'class Base {\n  init() { this.n = 1 }\n  val() { return this.n }\n}\nclass Derived extends Base {\n  init() { super() this.n = 10 }\n  val() { return super.val() + 100 }\n}\nd = Derived()\nprint(d.val())',
    },
  ],
  // 数组/映射的索引赋值。
  // 背景：运行时 `sl_v_set_index` 曾**只有 SL_MAP 分支**，对数组的 `arr[i] = v` 被静默丢弃，
  // 导致 examples/clc/clc_reliability_dungeon.seed 的末尾校验和恒为 0（现已修复）。
  // 这组探针给该修复上回归保护，并如实记录尚未修的边界情形。
  array: [
    {
      name: 'array-index-write',
      src: 'a = [1 2 3]\na[0] = 10\na[2] = 30\nprint(a[0])\nprint(a[1])\nprint(a[2])\nprint(len(a))',
    },
    {
      name: 'array-index-write-in-loop',
      src: 'visit = [0 0 0 0]\ni = 0\nwhile i < 4 {\n  vi = i\n  visit[vi] = visit[vi] + 1\n  i = i + 1\n}\nk = 0\nj = 0\nwhile j < 4 {\n  k = k * 31 + visit[j]\n  j = j + 1\n}\nprint(k)',
    },
    {
      name: 'array-index-mixed-type',
      src: 'a = [1 2 3]\na[1] = "x"\nprint(a[1])\nprint(a[0] + a[2])',
    },
    {
      name: 'map-member-write',
      src: 'm = {}\nm.k = 7\nm.j = 3\nprint(m.k + m.j)',
    },
    {
      // 曾是一个静默错值缺陷：`m["k"] = v` 这种**计算索引**赋值会让编译器把 map 变量
      // 误判成 int 数组（旧规则只看「值是整数」，不检查 x 是不是数组），生成
      // `m.aval->i64[sl_to_int(sl_str("k"))] = ...` —— 对 map 做裸数组访问。
      // 单键时读写恰好落在同一个错槽位（侥幸"对"），多键必然串到一起给错值（得 6 而非 10）。
      name: 'map-index-write-two-keys',
      src: 'm = {}\nm["k"] = 7\nm["j"] = 3\nprint(m["k"] + m["j"])',
    },
    {
      // 曾不一致：解释器对 `len(map)` 抛运行时错误，CLC 静默返回 0。现在两边都报错。
      name: 'len-on-map-error',
      expectError: 'len\\(\\) requires array or string',
      src: 'm = {}\nm["k"] = 1\nprint(len(m))',
    },
    {
      name: 'array-index-write-then-read-fn',
      src: 'fn bump(arr i) {\n  arr[i] = arr[i] + 5\n  return arr[i]\n}\na = [1 2 3]\nprint(bump(a 1))\nprint(a[1])',
    },
    {
      // 曾是一个静默的**堆越界访问**：int 数组快速路径生成裸的 `a.aval->i64[i] = v`。
      // 解释器对越界是「写入忽略（长度不变）/ 读出 null」；现在 CLC 走带边界检查的
      // `sl_arr_set_i64_checked` / `sl_arr_get_i64_checked`，与解释器一致。
      name: 'array-index-oob-write',
      src: 'a = [1 2 3]\na[5] = 9\nprint(len(a))\nprint(a[5])\nprint(a[3])',
    },
    {
      // 同一缺陷的"活的"触发路径：`push(a, 1)` 会把 `a` 登记进整数数组，
      // 之后任何一次越界下标都会变成堆越界访问（原先实测读到 9 与垃圾值）。
      name: 'array-index-oob-after-push',
      src: 'a = []\npush(a 1)\npush(a 2)\npush(a 3)\na[5] = 9\nprint(len(a))\nprint(a[5])\nprint(a[3])',
    },
  ],
  // 逻辑运算符 `&&` / `||`：**短路求值**。
  //
  // 背景：种子 CLC 曾把 `&&` / `||` 降成 `sl_v_and(l, r)` / `sl_v_or(l, r)` —— 那是函数调用，
  // C 语义下两个实参都会被求值，右侧的副作用和运行时错误一概逃不掉：
  //   `if x != null && len(x.args) > 0 { ... }`
  // 在 `x == null` 时仍会执行 `len(null)`。`sl_v_len` 时代它静默返回 0（侥幸不炸），
  // 换成与解释器一致的严格 `sl_rt_len` 之后，**编译器编译自己**就会中断
  // （自举链 gen3 报 `Runtime Error: len() requires array or string`）。
  // 现已改用 C 自带的 `&&` / `||` 承载短路语义（解释器 `evaluateLogical` 与 TS CLC 本就短路）。
  logic: [
    {
      name: 'logic-shortcircuit-and',
      src: 'x = null\nok = x != null && len(x) > 0\nprint(ok)',
    },
    {
      name: 'logic-shortcircuit-or',
      src: 'fn boom() {\n  return len({})\n}\nok = true || boom()\nprint(ok)',
    },
    {
      // 逻辑表达式的**值**（不只是真值）也要与解释器一致：`0 && 5` 应得 `0`（JS 语义）。
      // 种子 CLC 曾返回布尔 `false` —— 现已用 GNU 语句表达式做到
      // 「短路 + 左侧单次求值 + 返回操作数本身」三者兼得（见 clc_cli_full.seed 的 gCExpr）。
      name: 'logic-value-is-operand',
      src: 'x = 0 && 5\nprint(x)',
    },
    {
      // `||` 同理：返回操作数本身，`5 || 0` 得 5。
      name: 'logic-value-or-operand',
      src: 'x = 5 || 0\nprint(x)',
    },
    {
      // 左侧只能求值一次：`h()` 必须只打印一次 h。
      // （三元式 `sl_to_bool(l) ? r : l` 会让 l 求值两次，这条能抓住那种退化。）
      name: 'logic-lhs-evaluated-once',
      src: 'fn h() {\n  print("h")\n  return 0\n}\nx = h() && 5\nprint(x)',
    },
    {
      // 右侧短路：`0 && g()` 时 g 不该被调用（不该打印 g）。
      name: 'logic-rhs-shortcircuit',
      src: 'fn g() {\n  print("g")\n  return 2\n}\nx = 0 && g()\nprint(x)',
    },
  ],
  // 编译期模块内联（`import` / `export`）—— CLC 的模块系统。
  //
  // 语义对齐 VM 的**文件模块**：模块顶层定义全部并入当前编译单元，`export` 只是透明
  // 标记（VM 的 resolveFileModule 导出的就是模块顶层新增的全部全局名）。CLC 只生成
  // 单个 .c，所以 import 在编译期解析。
  //
  // ⚠️ 这组**不用解释器当基准**：解释器的文件 import 是半成品 —— `export` 只
  // `console.log`、`alias` 解析后从不使用、路径按 cwd 而非源文件目录解析 —— 拿它对比
  // 只会得到假分歧。改用 `files`（自带依赖文件）+ `expected`（直接断言输出）。
  import: [
    {
      name: 'import-basic',
      src: 'import "./lib.seed"\nprint(twice(21))\nprint(value)',
      files: { 'lib.seed': 'export fn twice(x) { return x * 2 }\nexport value = 7\n' },
      expected: '42\n7',
    },
    {
      // export 是透明标记：不加 export 的顶层定义同样被内联（与 VM 一致）。
      name: 'import-export-transparent',
      src: 'import "./lib.seed"\nprint(inc(41))',
      files: { 'lib.seed': 'fn inc(x) { return x + 1 }\n' },
      expected: '42',
    },
    {
      // 递归 import：main -> a -> b。
      name: 'import-nested',
      src: 'import "./a.seed"\nprint(a1(5))',
      files: {
        'a.seed': 'import "./b.seed"\nexport fn a1(x) { return b1(x) * 10 }\n',
        'b.seed': 'export fn b1(x) { return x + 1 }\n',
      },
      expected: '60',
    },
    {
      // 循环 import：d1 <-> d2。seen 去重必须让它收敛（否则路径里 ./ 越堆越长直到栈溢出）。
      name: 'import-cycle-dedup',
      src: 'import "./d1.seed"\nprint(d1(1))\nprint(d2(1))',
      files: {
        'd1.seed': 'import "./d2.seed"\nexport fn d1(x) { return x + 100 }\n',
        'd2.seed': 'import "./d1.seed"\nexport fn d2(x) { return x + 200 }\n',
      },
      expected: '101\n201',
    },
    {
      // 省略 .seed 后缀。
      name: 'import-no-ext',
      src: 'import "./lib"\nprint(twice(21))',
      files: { 'lib.seed': 'fn twice(x) { return x * 2 }\n' },
      expected: '42',
    },
    {
      // 子目录 + `..`：路径按源文件目录解析并规范化。
      name: 'import-parent-dir',
      src: 'import "../shared/util.seed"\nprint(triple(5))',
      files: { '../shared/util.seed': 'fn triple(x) { return x * 3 }\n' },
      expected: '15',
    },
  ],
  // c_native：C 原生互操作（extern / struct / union / enum / 指针 / 定长数组 /
  //            sizeof / offsetof / COM vtable / 函数指针）。
  // 这组**不用解释器当基准**：这些构造在解释器/VM 里会明确报「仅 CLC 支持」，
  // 因此用 `expected` 直接断言「重建出的编译器」产物的运行结果。
  c_native: [
    {
      name: 'cn-struct-layout',
      src: `struct Inner {
  a: u32
  b: u16
}
struct Outer {
  id: i32
  inner: Inner
  buf: [u8; 4]
}
union Value {
  i: u32
  b: u8
}
enum Kind {
  A = 3
  B
  C = 9
}
fn probe(): i32 {
  print(sizeof(Outer))
  print(offsetof(Outer inner))
  print(offsetof(Outer buf))
  let o: Outer = Outer { id: 7 inner: Inner { a: 1 b: 2 } buf: [4 5 6 7] }
  print(o.id)
  print(o.inner.a)
  print(o.inner.b)
  print(o.buf[2])
  let v: Value = Value { i: 0x01020304 }
  print(v.b)
  print(Kind.B)
  print(Kind.C)
  return 0
}
print(probe())`,
      expected: '16\n4\n12\n7\n1\n2\n6\n4\n4\n9\n0',
    },
    {
      name: 'cn-extern-callback',
      src: `c_import "cn_helper.h"

extern "C" {
  fn cn_add(a: i32 b: i32): i32
  fn cn_call_cb(cb: (i32) -> i32 x: i32): i32
}

fn triple(v: i32): i32 {
  return v * 3
}

fn probe(): i32 {
  print(cn_add(20 22))
  print(cn_call_cb(triple 10))
  let f: (i32) -> i32 = triple
  print(f(7))
  return 0
}

print(probe())`,
      files: {
        'cn_helper.h': '#ifndef CN_HELPER_H\n#define CN_HELPER_H\nint cn_add(int a, int b);\nint cn_call_cb(int (*cb)(int), int x);\n#endif\n',
        'cn_helper.c': '#include "cn_helper.h"\nint cn_add(int a, int b) { return a + b; }\nint cn_call_cb(int (*cb)(int), int x) { return cb(x) + 1; }\n',
      },
      cSources: ['cn_helper.c'],
      expected: '42\n31\n21\n0',
    },
    {
      // COM 风格接口：直接走 vtable，含父接口方法（base 路径）与直接方法。
      name: 'cn-com-vtable',
      src: `c_import "cn_com.h"

extern interface IUnknown {
  fn QueryInterface(): i32
}

extern interface IFoo : IUnknown {
  fn Value(): i32
  fn Add(x: i32): i32
}

extern "C" {
  fn cn_make_foo(v: i32): *void
}

fn probe(): i32 {
  let p: *IFoo = cn_make_foo(40) as *IFoo
  print(p.Value())
  print(p.Add(2))
  print(p.QueryInterface())
  return 0
}

print(probe())`,
      files: {
        'cn_com.h': '#ifndef CN_COM_H\n#define CN_COM_H\ntypedef struct CnIUnknownVtbl CnIUnknownVtbl;\ntypedef struct CnIUnknown { CnIUnknownVtbl* lpVtbl; } CnIUnknown;\nstruct CnIUnknownVtbl { int (*QueryInterface)(CnIUnknown* self); };\ntypedef struct CnIFooVtbl CnIFooVtbl;\ntypedef struct CnIFoo { CnIFooVtbl* lpVtbl; } CnIFoo;\nstruct CnIFooVtbl { CnIUnknownVtbl base; int (*Value)(CnIFoo* self); int (*Add)(CnIFoo* self, int x); };\nvoid* cn_make_foo(int v);\n#endif\n',
        'cn_com.c': '#include "cn_com.h"\ntypedef struct { CnIFooVtbl* lpVtbl; int v; } CnFooImpl;\nstatic int cn_qi(CnIUnknown* self) { return 7; }\nstatic int cn_value(CnIFoo* self) { return ((CnFooImpl*)self)->v; }\nstatic int cn_add_m(CnIFoo* self, int x) { return ((CnFooImpl*)self)->v + x; }\nstatic CnIFooVtbl g_vtbl = { { cn_qi }, cn_value, cn_add_m };\nstatic CnFooImpl g_foo = { &g_vtbl, 0 };\nvoid* cn_make_foo(int v) { g_foo.v = v; return (void*)&g_foo; }\n',
      },
      cSources: ['cn_com.c'],
      expected: '40\n42\n7\n0',
    },
    {
      // c_alloc / c_free + 指针下标读写。
      name: 'cn-pointer-alloc',
      src: `fn probe(): i32 {
  let p: *i32 = c_alloc(16) as *i32
  p[0] = 11
  p[1] = 22
  print(p[0] + p[1])
  c_free(p)
  return 0
}

print(probe())`,
      expected: '33\n0',
    },
  ],
};

function fail(msg) { console.error(`[FATAL] ${msg}`); process.exit(2); }

function gccBuild(cFile, exeFile, work, extra = []) {
  const r = attempt(() => run(GCC, ['-O0', '-w', ...INC, cFile, ...extra, '-o', exeFile, '-lm'], { cwd: work }));
  return { ok: r.ok && fs.existsSync(exeFile), err: r.ok ? '' : (r.stderr || r.e || '') };
}

function main() {
  for (const f of [STAGE0, SEED, CLI]) if (!fs.existsSync(f)) fail(`缺少 ${f}`);
  if (!attempt(() => run(GCC, ['--version'], { timeout: 15000 })).ok) fail(`不可用的 C 编译器: ${GCC}`);

  const work = KEEP
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'clc-feature-'))
    : path.join(os.tmpdir(), 'clc-feature-probe');
  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 首次运行 */ } }
  fs.mkdirSync(work, { recursive: true });

  console.log('=== CLC 特性探针 ===\n');
  console.log(`stage0 : ${path.relative(ROOT, STAGE0)}`);
  console.log(`seed   : ${path.relative(ROOT, SEED)}`);
  console.log(`gcc    : ${GCC}`);
  console.log(`work   : ${work}\n`);

  // ---- 1) 重建编译器：签入编译器 + 擦掉类型标注的种子 -> C -> gcc -> stage1
  const stripped = path.join(work, '_seed_stripped.seed');
  const sr = attempt(() => run(process.execPath, [STRIPPER, SEED, stripped], { cwd: ROOT, timeout: 60000 }));
  if (!sr.ok) fail(`擦除类型标注失败: ${sr.e}`);

  const stage1C = path.join(work, 'stage1.c');
  const stage1Exe = path.join(work, 'stage1.exe');
  const cr = attempt(() => run(STAGE0, [stripped, stage1C]));
  if (!cr.ok) fail(`签入编译器无法编译种子: ${cr.e}`);
  const sb = gccBuild(stage1C, stage1Exe, work);
  if (!sb.ok) fail(`重建出的编译器构建失败（这本身就是一个自举缺陷）: ${sb.err.split('\n').slice(0, 3).join(' / ')}`);
  console.log(`stage1 : 构建成功  C=${fs.statSync(stage1C).size} bytes  exe=${fs.statSync(stage1Exe).size} bytes\n`);

  // ---- 2) 逐组跑探针
  let total = 0, pass = 0, diverged = 0, gapCount = 0;
  const failures = [];
  const divergences = [];
  const gaps = [];
  const staleGaps = [];

  for (const [group, probes] of Object.entries(PROBES)) {
    if (ONLY && ONLY !== group) continue;
    console.log(`=== 特性组：${group} ===\n`);
    const pad = (s, n) => String(s).padEnd(n);
    console.log(pad('probe', 24) + pad('compiled', 12) + pad('interp', 12) + 'verdict');

    let n = 0;
    for (const p of probes) {
      total++;
      const tag = `${group}${n++}`;
      const caseDir = path.join(work, tag);
      fs.mkdirSync(caseDir, { recursive: true });
      const sf = path.join(caseDir, 'main.seed');
      const cFile = path.join(caseDir, 'main.c');
      const exe = path.join(caseDir, 'main.exe');
      fs.writeFileSync(sf, p.src + '\n', 'utf8');
      if (p.files) {
        for (const [fname, content] of Object.entries(p.files)) {
          const fp = path.join(caseDir, fname);
          fs.mkdirSync(path.dirname(fp), { recursive: true });
          fs.writeFileSync(fp, content, 'utf8');
        }
      }

      // (a) 编译并运行（用重建出的编译器）
      const cc = attempt(() => run(stage1Exe, [sf, cFile]));
      let cRes = { fail: 'compile' };
      if (cc.ok && fs.existsSync(cFile)) {
        // `cSources`：探针自带的 C 辅助源文件（回调 / COM vtable 等）。
        const extras = [];
        if (p.cSources) for (const cs of p.cSources) extras.push(path.join(caseDir, cs));
        const b = gccBuild(cFile, exe, work, extras);
        if (b.ok) {
          const r = attempt(() => run(exe, [], { timeout: 20000, cwd: work }));
          cRes = r.ok
            ? { fail: null, out: norm(r.v), code: 0 }
            : { fail: null, out: norm(r.stdout), code: r.status, errOut: norm(r.stderr) };
        } else { cRes = { fail: 'gcc', err: b.err.split('\n')[0] }; }
      }

      // (b) 语义基准：普通探针用解释器；带 `expected` 的多文件探针（import）直接断言 ——
      //     解释器的文件 import 是半成品，不能当基准（见 import 组的说明）。
      let iRes;
      if (p.expected !== undefined) {
        iRes = { fail: null, out: norm(p.expected), code: 0 };
      } else {
        const runCwd = p.files ? caseDir : ROOT;
        const ir = attempt(() => run(process.execPath, [CLI, sf], { cwd: runCwd, timeout: 60000 }));
        iRes = ir.ok
          ? { fail: null, out: norm(ir.v), code: 0 }
          : { fail: null, out: norm(ir.stdout), code: ir.status, errOut: norm(ir.stderr) };
      }

      // (c) 判定
      let verdict = 'NO';
      let ok = false;
      if (p.knownDivergence) {
        // 已知分歧：只报告两边输出，不计入 PASS/FAIL（通常是解释器自身的缺陷）
        diverged++;
        console.log(pad(p.name, 24)
          + pad(cRes.fail ? `FAIL(${cRes.fail})` : 'ok', 12)
          + pad(iRes.fail ? `FAIL(${iRes.fail})` : 'ok', 12)
          + 'DIVERGE');
        divergences.push({ name: p.name, why: p.knownDivergence, c: cRes, i: iRes });
        continue;
      }
      if (p.knownGap) {
        // 已知缺口（编译器侧尚未实现）：不计 FAIL，只如实记录。
        // 但若它**开始与解释器一致**，说明缺口已被填上 —— 打印 FIXED? 并让整个工具 FAIL，
        // 以提醒把这条探针的 knownGap 标记摘掉，恢复成真正的断言。
        const matched = cRes.fail === null && iRes.fail === null && cRes.out === iRes.out;
        if (matched) {
          staleGaps.push({ name: p.name, why: p.knownGap });
          console.log(pad(p.name, 24) + pad('ok', 12) + pad('ok', 12) + 'FIXED?');
        } else {
          gapCount++;
          gaps.push({ name: p.name, why: p.knownGap, c: cRes, i: iRes });
          console.log(pad(p.name, 24)
            + pad(cRes.fail ? `FAIL(${cRes.fail})` : 'ok', 12)
            + pad(iRes.fail ? `FAIL(${iRes.fail})` : 'ok', 12)
            + 'GAP');
        }
        continue;
      }
      if (p.expectError) {
        const pat = p.expectError === true ? /No matching pattern found/ : new RegExp(p.expectError);
        const cErr = cRes.fail === null && cRes.code !== 0 && pat.test(cRes.errOut || '');
        const iErr = iRes.fail === null && iRes.code !== 0 && pat.test(iRes.errOut || '');
        ok = cErr && iErr;
        verdict = ok ? 'YES' : 'NO';
      } else if (cRes.fail === null && iRes.fail === null) {
        ok = cRes.out === iRes.out;
        verdict = ok ? 'YES' : 'NO';
      }
      if (ok) pass++; else failures.push({ name: p.name, c: cRes, i: iRes, expectError: !!p.expectError });

      console.log(pad(p.name, 24)
        + pad(cRes.fail ? `FAIL(${cRes.fail})` : (p.expectError ? `err${cRes.code}` : 'ok'), 12)
        + pad(iRes.fail ? `FAIL(${iRes.fail})` : (p.expectError ? `err${iRes.code}` : 'ok'), 12)
        + verdict);
    }
    console.log('');
  }

  for (const f of failures) {
    console.log(`  [DIFF] ${f.name}`);
    console.log(`      compiled : ${JSON.stringify(String(f.c.errOut || f.c.out || f.c.err || '').slice(0, 200))}`);
    console.log(`      interp   : ${JSON.stringify(String(f.i.errOut || f.i.out || '').slice(0, 200))}`);
  }
  for (const d of divergences) {
    console.log(`  [DIVERGE] ${d.name} —— ${d.why}`);
    console.log(`      compiled : ${JSON.stringify(String(d.c.errOut || d.c.out || '').slice(0, 200))}`);
    console.log(`      interp   : ${JSON.stringify(String(d.i.errOut || d.i.out || '').slice(0, 200))}`);
  }
  if (gaps.length > 0) {
    console.log(`  --- 已知缺口（编译器未实现，不计 FAIL）---`);
    for (const g of gaps) {
      console.log(`  [GAP] ${g.name} —— ${g.why}`);
    }
  }
  if (staleGaps.length > 0) {
    console.log(`  --- 已填上的缺口（标记过时，请移除探针里的 knownGap）---`);
    for (const s of staleGaps) {
      console.log(`  [FIXED?] ${s.name} —— 原本标记为缺口：${s.why}`);
    }
  }

  if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } }

  const ok = total > 0 && pass + diverged + gapCount === total && staleGaps.length === 0;
  console.log(`\n[${ok ? 'PASS' : 'FAIL'}] 探针 ${pass}/${total} 与解释器语义一致`
    + (diverged > 0 ? `（另有 ${diverged} 条已知分歧，见上）` : '')
    + (gapCount > 0 ? `（另有 ${gapCount} 条已知缺口，见上）` : '')
    + (staleGaps.length > 0 ? `（有 ${staleGaps.length} 条缺口已被填上，需更新探针标记）` : ''));
  process.exit(ok ? 0 : 1);
}

main();
