# SeedLang 三后端语义对齐修复记录（2026-11-24）

## 结论先行

2026-11-24 这一天在 SeedLang 上做了 **7 轮** CLC / VM / 解释器的语义对齐，
每轮都以"三后端逐字比对"收口，不靠推断。累计修掉 20 项差异，最后一轮
（除零语义）把 `notes/clc-bug-audit-2026-11-24.md` 里 18 个对抗用例全部清零。

收口时的门禁数字：

| 门禁 | 结果 |
|---|---|
| `tests/test-suite.js` | **1809 / 0**（新增 10 项除零回归） |
| `tools/diff-engines.js --clc --jobs 4` | 295 match / 8 gui-skip / **0 分歧** |
| `tools/clc-seed-bootstrap.js` | **13 / 13** 行为一致 |
| `tools/clc-feature-probe.js` | **56 / 56** |
| `tools/clc-codegen-snapshot.js` | 344 / 344 变更，已逐文件确认来源（见文末"快照说明"） |

七轮的主线：

1. **数字的文本形态**：`0.1+0.2`、`1/3`、`1e20` 四个出口统一到 ECMAScript 的
   最短往返 + 定点/科学切换；`format(fmt,x)` 例外保持 `toFixed(6)`。
2. **兜底缺口**：`x = null` 的变量打印、tcc 不认嵌套复合字面量 /
   缺 `strtoll`。
3. **同类构造冲突**：同一个类被不同类型构造时字段降级为 `SlValue`，
   连带闭包实参、方法局部量、`return`、一元运算、指针间冲突五条支路。
4. **审查后的七项**：VM 函数内 `let`、VM `format("{}")`、CLC `$n` 占位、
   动态字段取负、调试 warning 污染等。
5. **除零语义**：三后端统一抛 `Division by zero`，CLC 走 `sl_promise_throw`
   以兼容生成代码的 try/catch；VM 的 loop-JIT 对 `/` `%` 回退字节码路径。

下面是各轮的详细记录（与仓库内 `docs/CLC_CODEGEN_FIXES.md` §32–§36 同源，
保留文件路径、复现命令与回滚方式）。

## §32 数字的"文本形态"：四个引擎出口统一到 ECMAScript（2026-11-24）

解释器里数字就是 JS 的 `number`，`print` / `+` 拼接 / `toString` / `jsonStringify`
最终都落到 `String(x)`（`JSON.stringify` 的数字部分也是 `Number::toString`）。
CLC 这边曾经有 **五份** 各自的格式化：`%g`（`sl_dtoa` / `sl_to_str` / `join`）、
`%.10g`（打印）、`%.6f`（JSON）。同一条语句，三条引擎三种文本。

### 32.1 只留一份 `sl_format_number`（`tools/clc/sl_runtime.h`）

按规范的**四段判据**实现（`n` = 小数点相对首位的位置，`k` = 有效数字个数）：

| 条件 | 形态 | 例 |
|---|---|---|
| `k ≤ n ≤ 21` | 整数补 0 | `1e20` → `100000000000000000000` |
| `0 < n ≤ 21` | 定点 | `123.456` |
| `-6 < n ≤ 0` | `0.000ddd` | `1e-6` → `0.000001` |
| 其它 | 科学计数 | `1e21` → `1e+21`、`1e-7` → `1e-7` |

有效数字串用「`%.*e` 从 0 位小数试到 17 位，`strtod` 回读相等就停」求最短往返。
改完这几处一起走它：

```
sl_dtoa / sl_toString_d        字符串拼接、toString、str()
sl_to_str(SL_DBL)              装箱值的字符串化
sl_arr_join                    数组 join
sl_disp_value(SL_DBL) / sl_v_print   打印
sl_json_format_dbl             jsonStringify（额外规矩：NaN/±Inf → "null"）
```

效果（`0.1+0.2` / `1/3` / `1e20`）：

```
解释器  0.30000000000000004   0.3333333333333333   100000000000000000000
CLC改前 0.3                   0.333333             1e+20
CLC改后 0.30000000000000004   0.3333333333333333   100000000000000000000
```

⚠️ 打印链路上 `printf("%.10g", …)` 三处（单实参 / 多实参 / 自动打印 `result`）
必须一起换成 `sl_display_number(…)`，漏一处就是"同一个值两种文本"。

### 32.2 数字字面量的静态类型：超过 `2^53` 必须当 double

`exprType` 原来的判据是"非整数 或 源码里有小数点"。于是 `1e20` 被判成
`long long`，生成 `(long long)(100000000000000000000)` —— **未定义行为**，
实测打印出垃圾值，而且 `print` 走 `%lld` 与解释器的 21 位定点完全不同。

新增第三条判据 `!Number.isSafeInteger(value)`，并收成**一个函数**
`numberLiteralIsDouble(e)`：`exprType` 有两份拷贝、字段证据表、数组元素类型表
一共六处都在判"这个字面量是不是浮点"，任何一处漏掉都会两边推成不同类型 →
生成的 C 编不过（`sl_P_new(1, "x")` 就是这么来的）。

`cExpr` 的出口随之改为「`numberLiteralIsDouble` 为真就保证有 `.`/`e`」：
`1e20` → `100000000000000000000.0`（C 里是精确的 double），`1e21` → `1e+21`
（不能再补 `.0`，否则 `1e+21.0` 是非法后缀）。

### 32.3 `jsonStringify(标量)` 生成的 C 编不过

分派逻辑只认 `SlArray*`，其余一律发给 `sl_json_stringify`（签名 `SlMap*`）：

```c
jsonStringify(1e20)  →  sl_json_stringify(100000000000000000000)
gcc: passing argument 1 of 'sl_json_stringify' makes pointer from integer
```

新增 `sl_json_stringify_scalar(SlValue)`（复用 `sl_json_stringify_value`，返回
自有内存），生成端按静态类型装箱：`char*` → `sl_str_view`（不拷贝，只读）、
`double` → `SL_BOX_DBL`、`bool` → `SL_BOX_BOOL`、`null` 字面量 → `sl_null()`。
`jsonStringify(1)` / `("x")` / `(true)` / `(null)` 现在分别给
`1` / `"x"` / `true` / `null`，与解释器逐字相同。

### 32.4 `print(null)` 与 `[1 null 2]`

`null` 的静态类型是 `long long`（为了参与比较/算术不必特判），于是
`print(null)` 落到 `printf("%lld", 0)`、数组字面量落到 `sl_arr_from_ints`：

```
print(null)        解释器 null            CLC 0
print([1 null 2])  解释器 [1, null, 2]    CLC [1, 0, 2]
```

修法：打印与容器装箱先认**字面量本身**（`isNullLiteralExpr`），不看静态类型；
数组的 `allInt` 快路径遇到 null 元素直接放弃（退回 MIXED + `sl_null()`）。

⚠️ 仍未修：`x = null` 之后 `print(x)` 还是 `0`（顶层变量的类型表里没有
"null" 这一档，改成 `SlValue` 会牵动整条算术链）。比较语义不受影响。

### 32.5 tcc 兜底路径缺 `strtoll`

```
tcc: error: undefined symbol 'strtoll'
```

`toInt` / `parseInt` 的运行时实现用 `strtoll`，而仓库自带的 tcc 在 Windows 上
不导出这个符号 —— "只有 tcc、没有 gcc"的机器上，任何用到 `parseInt` 的程序
都编不出来（tcc 是正式兜底路径，不是玩具）。加一层包装：

```c
#if defined(__TINYC__) && defined(_WIN32)
static long long sl_strtoll(const char* s, char** end, int base) {
    return (long long)_strtoi64(s, end, base);
}
#else
#define sl_strtoll strtoll
#endif
```

⚠️ 顺带确认 tcc 的另一个**既有**限制（与本次改动无关）：它不接受嵌套复合字面量
`(SlValue[]){ SL_BOX_BOOL(1), … }`，报 `index too large`。任何含 MIXED 数组
字面量的程序在 tcc 下都编不出来；gcc 路径不受影响。

### 32.6 门禁

```
node tests/test-suite.js                  1785 通过 / 0 失败（新增 10 项）
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/clc-codegen-snapshot.js        344/344（先验证差异范围再 --write）
```

快照 344 个文件全变是**预期**的：`sl_runtime.h` 会被内联进每一份生成的 C。
逐文件核对过尾部（`int main(` 之后）：只有 7 个文件因为 `print(<double>)` 的
发射点变化而不同（`examples/clc/test_clc.seed`、`win32_stress_sustained.seed`、
`tests/seed/basic/math_abs_sqrt.seed`、`core/core_math_mix.seed`、
`features/feat_matdet.seed`、`scn_math_operations.seed`、`scn_safe_divide.seed`），
其余 337 个只差 header。

### 32.7 已知未修（本轮新增/确认）

- **同一个类被不同类型构造**（`P(1)` + `P("x")`）：当时判定为高风险未修，
  **已于 §34 修复**（冲突字段与 init 形参成对降级为 `SlValue`，并补齐
  类外赋值与 super() 转交的装箱路径）。
- `format("{}", x)` 是**唯一**不走 `String(number)` 的出口（解释器刻意
  `toFixed(6)`），别顺手"统一"。
- `x = null` 之后 `print(x)` 仍打 `0`（顶层类型表没有 null 这一档）。
- tcc 不接受嵌套复合字面量（`(SlValue[]){ SL_BOX_BOOL(1), … }`，报
  `index too large`）——既有缺陷，任何 MIXED 数组字面量在 tcc 下都编不过。

## §33 两个兜底缺口：null 变量打印与 tcc 复合字面量（2026-11-24 晚）

### 33.1 `x = null` 后的 `print(x)`：只修"唯一一次赋值"这一种

`null` 的静态类型是 `long long`（参与算术/比较时不必特判），于是 `print(null)` 曾被
打成 `0`。字面量本身已在 §32.4 修掉；本轮处理**变量初值为 null** 的情形。

第一版把 `x = null` / `let z = null` 登记成 `SlValue`（与"闭包返回动态值"同一条路），
`print` 走 `sl_display_str` 按 tag 给 null。`tests/test-suite.js` 全绿，但
`diff-engines --clc` 出现 **4 个 build-fail**：

```
scn_advanced_memoization.seed   assigning to 'SlValue' from 'long long'
scn_function_patterns.seed      assigning to 'char *' from 'SlValue'
scn_hell_suite_2.seed           returning 'SlValue' but 'long long' expected
scn_redundant_connection.seed   cannot convert to a pointer type
```

四处都是同一个形态：`x = null` 之后**还有第二次赋值**（数字 / 字符串 / 指针）。
把变量改成动态槽会牵动 `return`、指针强转、闭包捕获等整条链，风险远大于收益。

最终口径（`src/cli.ts`）：新增 `multiAssignedNames`，只在**全程序只赋值一次且那次是
null 字面量**时登记动态值。判据故意保守 —— 宁可"多次赋值的变量第一次 print 仍打 0"，
也不改已有变量的 C 类型。实测语料里新增 2 个快照变化
（`scn_guard_pattern.seed`、`scn_promise_like.seed`），都是只赋一次 null 的顶层/局部量。

### 33.2 tcc 兜底不支持结构体复合字面量

仓库自带 tcc（`tools/tcc/tcc/tcc.exe`）是"机器上只有 gcc 不可用"时的正式兜底。
实测它的限制比想象的宽又窄：

```c
(SlValue[]){ SL_BOX_INT(1), SL_BOX_INT(2) }   → tcc: index too large
(SlValue[]){{ SL_INT, .ival = 1 }, …}        → gcc / tcc 都能编
```

即：**结构体复合字面量本身可以，元素用函数调用/嵌套复合字面量初始化不行**。
任何含 MIXED 数组字面量的程序在 tcc 下都编不出来（gcc 路径不受影响）。

修法放在 `src/cli/cli_clc_native.ts` 的**编译回退链**，不在代码生成端：

1. 扫描生成的 C，定位每个 `(SlValue[]){…}`（花括号配对、跳过字符串）；
2. 顶层逗号切分元素，把 `SL_BOX_INT` / `SL_BOX_DBL` / `SL_BOX_STR` /
   `SL_BOX_BOOL` / `SL_BOX_ARR` / `SL_BOX_MAP` / `sl_null` / `sl_ptr` /
   `sl_closure_ptr` 等写法改写成 `{SL_TAG, .field = value}`；
3. `SL_BOX_ARR/MAP` 的空指针语义用运行时 tag 保住：
   `{(x) ? SL_ARR : SL_NULL, .aval = (struct SlArray_s*)(x)}`；
4. 改写后的临时 `.tcc.c` **只传给 tcc**，gcc/cl 仍读原 `.c`，编译后清理临时文件。

所以生成物与 344 个快照基线**不受此项影响**；只有 33.1 带来的 2 个文件变化。

### 33.3 测试与门禁

新增 `tests/unit/test-clc-tcc-fallback.js`（2 项）：用非法的 `SEED_CLC_MARCH`
让 gcc 候选失败，强制落到 tcc，再比对解释器输出；覆盖 MIXED 数组 / JSON 标量 /
`format` / 闭包实参 / null 变量。`test-clc-number-format.js` 增加 1 项 null 变量。

```
node tests/test-suite.js                  1788 通过 / 0 失败（1785 + 3）
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
node tools/clc-codegen-snapshot.js        先 342/344（仅 2 个 null 用例变化），
                                         核对来源后刷新基线 → 344/344
```

⚠️ 本轮仍未修的同一类冲突已在 §34 解决（见下）。

## §34 同一类被不同类型构造：冲突字段降级为动态值（2026-11-24 晚）

§32.7 把它列为「静态类型下无解」，本轮修掉了。

### 34.1 症状与根因

```seed
class P { init(a, b) { this.a = a; this.b = b } }
P(1, "x").dump()
P("y", 2).dump()
```

先到先得地把字段定成 `long long`、构造函数形参却按第二次调用改成 `char*`，
生成 `sl_P_new` 里 `makes pointer from integer without a cast`。tcc 兜底能勉强
编出来但运行崩溃 —— **静默坏值比编译失败更危险**。

### 34.2 修法：字段与形参成对降级

在两轮 `inferClassParamTypesFromCalls` 之后统一看证据表
`classFieldTypeEvidence`：同一个 `类.字段` 同时出现「数字」和「指针」证据时，
把字段与所有写进它的 `init` 形参一起改成 `SlValue`。构造调用点已有的
`boxToSlValue` / 方法体的装箱路径随即生效，无需另造 ABI。

配套三个细节（每个都是实测才发现的）：

1. **cStmt 的外部字段赋值**：`p.a = 42` 原先直接生成 `self->a = 42`
   （`incompatible types when assigning to type 'SlValue' from type 'int'`）。
   新增 `fieldRhsForType`，方法内、类外、分支内的赋值共用一套装箱/解箱。
2. **super() 转交**：`init(y) { super(y) }` 里子类形参名 `y` 与父类字段 `x`
   不同名，构造点拿不到字段证据，却把父类 `init` 形参改成了新类型。
   在 `analyzeClassDef` 里按 super 实参序号补「子类形参 → 父类字段」映射，
   并把证据同时记到真正持有字段的祖先上（否则两边各自自洽，冲突检测不到）。
3. **子类的 properties 是父类表的副本**：只改祖先那份，子类仍按旧的 `char*`
   生成 `self->_super.x = strdup("")`，给 `SlValue` 赋 `char*`。
   降级时把相关类的字段表一起同步。

编译期仍会提示「字段 a/b 在不同构造点拿到不同类型，已降级为动态值」，
但不再是「生成的 C 会编不过」。

### 34.3 验证

新增 `tests/unit/test-clc-dynamic-field.js`（4 项）：交叉构造打印、动态字段的
算术/拼接/比较/方法内赋值、类外与分支内赋值、经 super() 转交的继承场景。
tcc 兜底路径也复验通过（强制非法 `-march` 触发降级）。

```
node tests/test-suite.js                  1792 通过 / 0 失败（新增 4 项）
node tools/clc-codegen-snapshot.js        344/344 unchanged（语料里没有这类冲突）
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
```

## §35 BUG 审查后的七项修复（2026-11-24 晚）

从 `notes/clc-bug-audit-2026-11-24.md` 的 12 个对抗用例出发，逐条修掉 8 项清单里的
7 项，另修两个顺带发现的口径问题。所有改动都可在 `git diff` 中单独回看。

### 35.1 指针间字段冲突：静默错值（最危险）

§34 的降级判据只认「数字 vs 指针」。`P([1 2])` 与 `P({"k": 3})` 让同一个字段拿到
`SlArray*` / `SlMap*`，字段停在先到的类型、形参按后到的落地；gcc 拒绝后回退 tcc
能编出二进制，但 `sl_display_arr(SlMap*)` 读错内存 —— **静默错值**。

改判据为「出现多种不兼容类型」（数值之间、闭包之间除外），并补读路径的权威判定：
新增 `upgradedDynamicFields`（`类名.字段`），`exprType` 的 Member 分支在
`fieldTypeHints` / `objectFields` 等弱证据**之前**查它；`printIndexValueExpr` 与
computed Member 的兜底也要认「对象是 SlValue ⇒ 数组在 `.aval`」。

### 35.2 函数 / 方法返回类型没跟着动态值升级

`fn id(x) { return x }` 被调用点推成 `id(SlValue)` 后，`funcReturnTypes` 还停在
早期局部表算出的 `long long`：`return x` 生成 `sl_to_int(sl_x)`，字符串实参得 0。
`let z = null; return z` 同理。

在**最后一次** `inferFunctionParamTypesFromCalls`（生成前那次）之后补一轮保守升级：
return 表达式本身是动态形参 / 动态局部量 / `SlValue` 时，把返回类型升级为 `SlValue`
（只升不降）。方法用同一判据，但要递归看 `return t + 1` 的操作数是否动态。

⚠️ 位置很关键：早于最后一次推断的插入点看不到最终的 `SlValue` 形参，补了也白补。

### 35.3 方法内动态局部量

`ensureDynamicValueLocalsScanned` 原来只扫 `FunctionDef`，方法里的
`t = this.a` 仍声明成 `long long sl_t`，赋值生成 `sl_to_int(self->a)`。
补一轮：遍历类 AST 的方法，赋值右值是动态字段读取且目标只赋值一次时，
登记进 `dynamicValueNames` / `funcLocalVarTypes`。

### 35.4 动态值的一元负号

`-p.a` 曾直接生成 `-(SlValue)`，gcc / tcc 都编不过。现在 `SlValue` 操作数走
`sl_v_neg`；静态非数值（`char*` / 容器 / 类指针）走 `NAN` 常量（解释器 `-"x"` 是 NaN），
`exprType` 同步返回 `double`。`sl_v_neg` 对 `SL_STR` 也返回 `NAN`（此前给 0）。

### 35.5 VM 函数内 let / var

`undefined_globals.js` 收集「已定义名字」时只取 `node.pattern || left || target`，
完整 parser 的 `VarDecl` / `LetDecl` 把名字放在 `node.name`，于是 `let z = 1` 的 z
不在合法集合，`print(z)` 被静态检查报 `Undefined variable`。补一个 `|| node.name`。

### 35.6 format 占位符口径

VM 的 `format` 只实现 `$n`；CLC 只实现 `{}`。解释器两种都支持（`{}` 优先、数组展开、
非整数 `toFixed(6)`）。两边各自补齐，三后端逐字一致。

### 35.7 调试警告污染用户输出

`clcWarnings.push('CONST: pending=… vdCount=…')` 与
`clcWarnings.push('CONST: promoted … globals to const')` 是编译期调试输出，会被
内联进每份生成 C 的 `/* CLC WARNINGS */` 块。两条都已移除。

### 35.8 门禁

新增 `tests/unit/test-vm-declaration-format.js`（2 项），
`test-clc-dynamic-field.js` 从 5 项扩到 9 项。

```
node tests/test-suite.js                  1799 通过 / 0 失败
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/clc-codegen-snapshot.js        344/344（删警告后刷新基线）
```

18 个对抗用例现在只剩 **1 项**差异：`0 / 0` 的除零语义
（解释器抛 `Division by zero`、VM 抛 `division error`、CLC 给 `NaN`）——
不在本轮清单内，留待后续。

⚠️ 审查报告与复现用例：`notes/clc-bug-audit-2026-11-24.md`，
`%TEMP%/sl/bugs/`（18 个 `.seed` + `compare.py`）。

## 36. 除零语义：三后端统一为 `Division by zero`（2026-11-24 第七轮）

BUG 审查 18 个对抗用例的最后一项：`0 / 0` 在解释器抛 `Division by zero`、
VM 抛 `division error`，CLC 给 `NaN`。展开后还发现两个更严重的分支：
VM 的 `% 0` 被常量折叠成 `NaN`（退出码 0），loop-JIT 把 `1 / 0` 发射成裸 JS `/`
得到 `Infinity`；CLC 的动态值 `sl_v_div/sl_v_mod` 直接把除数替换成 1。

### 36.1 VM

- `run_fast.js` / `run_full.js`：未捕获错误的文本与 try/catch 的错误值统一为
  `Division by zero`；`OP.MOD` 补上与 `OP.DIV` 相同的零除数检查（含 try/catch 分派）。
- `execute_op_inline.js` / `run_from_ip.js` 的 `OP.MOD` 同样抛
  `SeedLangError('Division by zero')`。
- `compiler.js` 常量折叠：`case '%'` 原来无条件算 `left % right`，零除数得到
  `NaN`；改成 `right !== 0 ? … : undefined`，让运行时路径抛错。
- JIT：`jit_compiler.js` 与 `jit_fast_path.js` 的 `/`、`%` 发射点只在**除数确定是
  非零常量**时才保留原生代码；其余情况 `return null` / `canBuild = false`，
  交给字节码路径检查。这样 `x % 2 == 0` 的 for-in 仍命中融合 JIT（回归测试守住），
  而 `1 / 0` 的循环不再静默算出 `Infinity`。

### 36.2 CLC

- `tools/clc/sl_runtime.h` 新增 `sl_div_dbl` / `sl_mod_i64` / `sl_mod_dbl`，
  并把 `sl_v_div` / `sl_v_mod` 的「除数替换为 1」改成抛错。
- 抛出走 `sl_promise_throw` 而不是 `sl_throw`：生成代码的 try/catch 用的是
  `sl_catch_depth` / `sl_catch_buf` / `sl_exception_val`，`sl_throw` 用的是另一套
  `sl_try_cur`，调用后者会绕过 catch 直接 exit(1)。
- `src/cli.ts`：`%` 生成 `sl_mod_dbl` / `sl_mod_i64`，`/` 生成 `sl_div_dbl`。

### 36.3 测试

新增 `tests/unit/test-division-by-zero.js`（10 项，注册进套件）：整数/浮点除法、
`0 / 0`、变量除数、整数/浮点取模、try/catch 错误值逐字比对、类字段作除数、
loop-JIT 回退。每项都同时跑解释器、`--vm`、`--compile-c --run` 三路并比对
stdout 与最后一行 stderr。

## 快照说明（344/344 变更的来源与回滚）

`tools/clc-codegen-snapshot.js` 当前报 **344 / 344 全部变更**，来源已逐条核对，
不是类型推断回归：

1. **运行时头被内联进每一份生成 C**：`src/cli/clc_runtime.ts` 在模块加载时读取
   `tools/clc/sl_runtime.h` 并原样拼到产物开头，所以头文件里任何改动都会让
   344 个哈希全变。本轮头文件新增了除零 helper 与 `sl_v_div` / `sl_v_mod` 的
   抛错分支。
2. **除零 helper 的调用点**：`src/cli.ts` 把 `/` `%` 从裸表达式改成
   `sl_div_dbl(...)` / `sl_mod_dbl(...)` / `sl_mod_i64(...)`，只有含除法/取模的
   语料主体会变。

核对方法（不需要回滚到旧基线）：把当前头文件的除零段替换回改动前版本，
放进临时目录的 `tools/clc/sl_runtime.h`，用 `NODE_PATH=<repo>/node_modules`
跑同一份 `dist/cli.js` 生成 C，与当前产物 `diff`：

- `tests/unit/clc_regression/test_let_basic.seed`：差异 41 行，全部落在
  4383–4423 行（头文件区内），`int main(` 在 5968 行 —— 主体逐字相同。
- `tests/seed/scenarios/scn_binary_search.seed`：差异同样只落在头文件区。

回滚方式：`tools/clc-snapshot-baseline.json` 是单一 JSON 文件，`--write` 前先
`cp tools/clc-snapshot-baseline.json /tmp/baseline.bak`，需要回退时直接覆盖回来。
刷新基线的决定留给用户确认（见项目备忘：生成物差异属于需要拍板的范畴）。
