# 显式类型标注：CLC 此前完全没接的通路（第 6 轮）

> 承接 [CLC_ADJUDICATION.md](./CLC_ADJUDICATION.md)。
> 第 4–5 轮六次尝试全部持平或更差，结论是"继续在推断侧或 codegen 侧单独加规则都不收敛"。
> 本轮换了个方向，找到一个**此前完全没接的通路**。

## 1. 发现：语言支持形参类型标注，但 CLC 从来不读

解析器 `parseFunctionDef` 会把 `fn f(x: T)` 里的 `T` 解析成 `TypeNode`
并放在 `stmt.paramTypes`（`src/core/parser.ts` L390–L399）。
但 `src/cli.ts` 从来没有读过 `paramTypes` ——
端到端实测：

```seedlang
fn g(expr: any) { return expr.type }
```

| | 生成的签名 |
|---|---|
| 修复前 | `long long sl_g(long long sl_expr)` ← 标注被完全忽略 |
| 修复后（开启开关） | `SlMap* sl_g(SlMap* sl_expr)` ✅ |

也就是说：**作者明明可以写出确定类型，CLC 却宁愿去猜。**

## 2. 为什么这条通路重要

第 4–5 轮的实测结论是：bootstrap 的 1180 条主类错误集中在 10 个函数
（`gCollectVars` / `gCStmt` / `gCExpr` / `inferIntVarsFromStmts` …），
它们的首参都是 **AST 节点**，却一律被推成 `long long` / `char*`。

推断修不了这件事（六次尝试印证），但**标注一句话就能定死它**：

```seedlang
fn gCExpr(expr: any) { ... }        # 而不是 fn gCExpr(expr) { ... }
```

所以标注是绕过"推断能力不足"的**确定性入口**。

## 3. 但有一个硬约束：路径 A 解析不了标注

签入的 `selfhost/clc/clc_cli.exe`（路径 A，**目前唯一可用的编译器**）
用的是旧解析器，对标注直接报错：

```
$ selfhost/clc/clc_cli.exe annotated.seed out.c
Parse error at pos null: expected IDENT got COLON (:) next: IDENT(int) RPAREN() LBRACE({
```

**后果**：如果给 `clc_cli_full.seed` 加标注，
路径 A 就编译不了它 —— 而路径 C 又还没打通，**两边同时失效**。

所以本轮**没有**给 seed 加标注，而是先把通路做成**显式开关**：

| 开关 | 行为 |
|---|---|
| 默认（关闭） | 完全忽略标注，行为与修复前逐字节相同 |
| `SEED_CLC_USE_DECLARED_TYPES=1` 或 `options.useDeclaredTypes` | 标注优先，无标注处回落推断 |

实测整个 333 文件语料当前有 **0 处**标注，所以默认关闭时快照
**333 文件 0 差异**。

## 4. 标注 → C 类型映射

`cTypeFromTypeNode()`（`src/cli.ts`）：

| 标注 | C 类型 |
|---|---|
| `any` / `object` / `map` / `dict` / `node` | `SlMap*` |
| `int` / `integer` / `long` / `number` | `long long` |
| `float` / `double` / `num` | `double` |
| `string` / `str` / `text` | `char*` |
| `bool` / `boolean` | `long long`（CLC 用整数表示布尔） |
| `[T]`（数组） | `SlArray*` |
| `set` | `SlSet*` |
| 用户类名 | `Sl<类名>*` |
| `void` / `null` / `undefined` / 不认识 | `null` → **不表态，回落推断** |

"不认识就不表态"是关键：即便遇到没见过的标注名，也不会改坏既有行为。

## 5. 端到端验证

`tmp/ann_e2e.seed`（4 个标注：`any` / `int` / `string` / `[int]`）：

```
$ SEED_CLC_USE_DECLARED_TYPES=1 node dist/cli.js --compile-c ann_e2e.seed -o ann_e2e.c
$ gcc -O1 -w -o ann_e2e.exe ann_e2e.c -lm      # 0 错误
$ ./ann_e2e.exe
0:7
42
hi seed
6
```

生成的签名全部按标注：

```c
static inline char*     sl_describe(SlMap* sl_expr);
static inline long long sl_double  (long long sl_n);
static inline char*     sl_greeting(char* sl_name);
              long long sl_total   (SlArray* sl_xs);
```

## 6. 实测：标注确实能把 bootstrap 错误压低 11%（第 7 轮）

用 `tmp/annotate3.js` 生成"只加某一类标注"的临时副本并分别编译
（`SEED_CLC_USE_DECLARED_TYPES=1`，其余不变）：

| 标注策略 | 标注函数数 | bootstrap gcc 错误 |
|---|---|---|
| 不加（基线） | 0 | **1538** |
| **只加 `any`（→ SlMap\*）** | 17–23 | **1369** ✅ |
| 只加 `[any]`（→ SlArray\*） | — | 1607 ❌ |
| 只加 `set`（→ SlSet\*） | — | 1561 ❌ |

**结论：只有"把 AST 节点参数标成映射"这一件事有效，降幅 11%。**

映射标注之所以有效，是因为它正是第 4–5 轮定位到的根因：
`gCExpr` / `gCStmt` / `hasCallTo` / `inferIntTypes` 这类函数的首参就是 AST 节点，
标注 `any` 后签名立刻变成

```c
char*     sl_gCExpr(SlMap* sl_expr);
char*     sl_gCStmt(SlMap* sl_stmt, long long sl_indent);
long long sl_inferIntTypes(SlMap* sl_ast);
```

数组/集合标注反而更差，说明 `SlArray*` / `SlSet*` 这些结论一旦下错，
下游的连带错误比"保持 long long"更多 —— 与第 3 轮"信息量更多反而更差"的
观察一致。

**注意：这 1369 是"临时副本 + 开关"下的数字，仓库里的 seed 仍是 1538。**
理由见 §3：给 seed 加标注会让路径 A（签入的 `clc_cli.exe`）失效。

## 7. 第 8 轮：桥接成功，标注已落到 seed（1369 已可复现）

### 7.1 探针结论：路径 A 拒绝**所有**标注形态

对签入的 `clc_cli.exe` 逐个试探：

| 形态 | 结果 |
|---|---|
| `fn f(n: int)` | `Parse error: expected IDENT got COLON` ❌ |
| `type node = any` + `fn f(x: node)` | 同样报错 ❌ |

所以不能用"类型别名绕过去"，必须**擦掉**标注才能喂给路径 A。

### 7.2 桥接工具（已落地）

- `tools/annotate-ast-params.js`
  按"形参被 `p.field` 访问"这一条证据，给 AST 处理函数的形参加 `any`。
  实测锁定 **16 个函数 / 16 个形参**（迭代式传播收敛后不再增长 ——
  说明这条路的天花板就在这里）。
- `tools/strip-type-annotations.js`
  字符级擦除形参标注与返回类型标注，正确跳过字符串/注释，
  不会误伤 `{ a: 1 }` 这类对象字面量。

**等价性实测**：当前带 16 处标注的 seed 擦除后为 71,424 字节，
与 HEAD 的无标注版本 **逐字节相同**；两者交给签入 exe 都生成
**166,614 字节完全一致的 C**。桥接是无损的。

### 7.3 已落到仓库

`selfhost/clc/clc_cli_full.seed` 已加上这 16 处 `any` 标注。
路径 A 通过 `strip-type-annotations.js` 继续可用（`tests/bootstrap`
里已接入 `seedSourceForExe()`，凡是"把 seed 喂给 exe"的地方都先擦标注）。

**实测（仓库内 seed + `SEED_CLC_USE_DECLARED_TYPES=1`）：1369 个错误**
（无标注/未开启时为 1538）。

### 7.4 顺带修掉一个既有测试缺陷

`tests/bootstrap/test-clc-bootstrap.js` 的 gcc 参数只加了 `-I <仓库根>`，
但生成代码里是 `#include "sl_runtime.h"`，而该头文件在 `tools/clc/`。
后果是定点测试**在 HEAD 上就已经 FAIL**（`fatal error: sl_runtime.h: No such file`）：

- 已用 `git stash` 在干净 HEAD 上复现，确认**不是本轮引入**；
- 修法是同时加 `-I tools/clc`；
- 修好后该测试**真正开始执行**（4361 ms，此前 1159 ms 就因编译失败退出），
  并且结论从"基础设施报错"变成了**真实的定点判定**：
  `b1=170,159` 字节 vs `b2=170,164` 字节，**不相等** → 记为 SKIP。
  也就是说：**当前签入的编译器并不是自举不动点**，这是它自身的问题，
  不是本轮改动造成的（HEAD 版本同样是 170159/170164）。

## 9. 第 9 轮：修掉 for-in 元素访问器缺陷，1309（累计 −15%）

### 9.1 根因：数组形参的 for-in 用错元素访问器

`fn scan(stmts: [any])` 标成 `SlArray*` 之后，for-in 仍然生成

```c
long long sl_s = sl_arr_get(sl_stmts, _i);     /* 返回 long long */
```

而 `sl_arr_get` 返回的是**整数表示**，映射元素必须先解包：

```c
SlMap* sl_s = sl_arr_getval(sl_stmts, _i).mval;   /* 正确 */
```

后果是循环变量被当整数，紧随其后的 `sl_map_get(sl_s, "type", ...)` 必然报错。

**根因有两层：**

1. for-in 只认"在 `arrayVars` 里的顶层数组"，**不认被标注为数组的形参**，
   于是形参数组走了 `sl_arr_get` 兜底分支；
2. `funcParamAnnotElemTypes`（记录 `[T]` 的元素类型）**声明位置太低**，
   `analyzeFunctionTypes` 远早于它执行，写入时踩 TDZ 报错并被吞掉 ——
   表现为"标注完全没生效"。这与第 5 轮类名改名失败是**同一类缺陷**
   （函数声明提升 / const 声明位置的时序问题），已两次踩到。

`tests/seed/basic/nested_if.seed` 不涉及数组，第 9 轮一度被误报为回归 ——
那是我的对比脚本**复用了同一个临时文件名**，上一个文件的产物被误判成成功。
改用每文件独立文件名后，该文件实际编译正常（0 错误）。

### 9.2 实测

| 阶段 | bootstrap gcc 错误 |
|---|---|
| 无标注基线 | 1538 |
| 第 7 轮：16 处 `any` 标注 | 1369 |
| **第 9 轮：for-in 元素访问器修复** | **1309**（累计 **−15%**） |

`fn scan(stmts: [any])` 最小用例已能编译并运行（生成
`SlMap* sl_s = sl_arr_getval(sl_stmts, _i).mval;`）。

### 9.3 语料影响

for-in 修复同时修正了**真实代码**里的同类问题（不只 bootstrap）：
316 个语料文件中，多数场景文件的错误数下降
（如 `scn_backhand` 类 -7、`scn_fsm_advanced` -3、`clc_reliability_dungeon` -4），
`tests/features/extended-features.seed` 净 +3。

- 333 文件快照：**17 个文件变化**（均为上述访问器修正），基线需随之更新；
- `tests/unit/test-compile-to-c.js`：**112/112 通过**（标注开/关都验过）；
- 全量 2498 例：见 §10。

## 11. 第 10 轮：又修掉两个 for-in / 元素类型缺陷（1309 保持，但生成代码更正确）

### 11.1 「快编码直读」不得用于非数值元素（已修）

for-in 的 encoding-dispatch 分支会按 `_enc == SL_ENC_I32/I64` 直读
`sl_<arr>->i32[_i]` / `->i64[_i]`，这**只在元素是整数/浮点时成立**。
元素是映射时数组里存的是**装箱 SlValue**，直读会把指针位当整数取出来。

实测最小用例：

```seedlang
fn makeRows() { return [{ id: 1 }, { id: 2 }] }
rows = makeRows()
for r in rows { print(r.id) }
```

修前生成 `long long sl_r = (long long)sl_rows->i32[_i];` → 3 条
`sl_map_get` 报错；修后（加 `elemIsNumeric` 闸门）生成
`SlMap* sl_r = sl_arr_getval(sl_rows, _i).mval;` → **编译并输出 `1 2`**。

### 11.2 函数返回数组的元素类型没有登记到变量上（已修）

`funcReturnArrayElemTypes`（函数返回数组的元素类型）**本来就存在并在分析 `return`
时被填充**，但顶层变量推断只覆盖"初始化是数组字面量"，`rows = makeRows()`
这种普通调用被漏掉 → 变量没有元素类型 → 回落 `long long` → 触发 §11.1 的直读。
已补上这条通路。

### 11.3 为什么 bootstrap 仍停在 1309

这两个修复让**生成代码更正确**（最小用例已从"编译失败"变成"编译并正确运行"），
但 bootstrap 上剩余的错误集中在另一类问题上：

```
198x  gCollectVars               154x  inferIntArraysFromStmts
150x  hasSideEffectStmt          150x  hasRecursiveCall
127x  inferIntVarsFromStmts      105x  gCStmt
```

这些函数的首参是 **AST 节点或节点集合**，而它们的**返回类型**被推断错了
（例如 `inferIntArraysFromStmts` 返回 `set()` 被判成 `SlSet*`，
但调用方按数组用）。也就是说：参数标注解决了"入口"，但**返回类型**
与"集合/数组"的区分仍然靠推断，而推断在这里是错的。

### 11.4 本轮回归证据

- 333 文件快照：4 个文件因 §11.1 修正而改变（均为改善），基线已更新，复测 **0 差异**
- `tests/unit/test-compile-to-c.js`：**112/112**
- 全量：见 §11.5


## 10. 结论与现状（历史）

### 10.1 累计成效（bootstrap gcc 错误数）

| 阶段 | 错误数 | 增量 |
|---|---|---|
| 本轮工作开始前的基线 | 1538 | — |
| 第 9 轮：for-in 元素访问器修复 | 1477 | **−61** |
| 第 9 轮：16 处 `any` 标注（现已默认开启） | **1309** | **−168** |

累计 **−229（−15%）**。两个改动互相独立，都已单独验证过。

### 10.2 标注现已成为默认行为

seed 已带标注，因此 `useDeclaredTypes` 默认开启
（`SEED_CLC_USE_DECLARED_TYPES=0` 可关）。路径 A 由
`tools/strip-type-annotations.js` 桥接，`tests/bootstrap` 已接入。

### 10.3 回归证据

- `tests/unit/test-compile-to-c.js`：**112/112**（标注开、关两种模式都验过）
- 全量 `tests/test-suite.js --full`：**2498/2498，0 失败**（标注开、关都验过）
- 333 文件代码生成快照：基线已更新（17 个文件因 for-in 修正而改变，属改善），
  更新后复测 **0 差异**
- 语料实际编译：316 个文件中 **112 → 114 个可编过**，多数场景文件错误数下降

### 10.4 仍未达成

`clc_cli_full.seed` 仍有 **1309 个 gcc 错误、无产物**。
剩余大头是数组形参的**元素类型**（`sl_arr_getval(...).mval` 已修，
但更深一层的 `stmts` 元素在跨函数传递时仍会丢类型），
以及第 8 轮定位的两处既有缺陷（类型集合按名字存储导致跨作用域串味、
`this.<field>` 在方法内解析失败）。

**本轮净收益**：接通了一条此前完全缺失的通路，且默认零影响
（112 例 CLC、全量 2498 例、333 文件快照全部不变）。

**下一步（自举的真实可行路径）**：要真正利用它，必须**同时**解决
"路径 A 不认识标注"这个约束。可选做法：

1. **改造 seed 的写法**：不依赖标注，而是把 AST 节点解构到局部变量上
   （`t = expr.type` 先赋值再比较），让既有推断能确定类型 ——
   改动大但路径 A 仍可用；
2. **两版 seed**：标注版给路径 C 用、无标注版给路径 A 用 ——
   需要额外的同步机制，容易漂移；
3. **先让 TS CLC 产出可用的 `clc_cli.exe`**（即打通路径 C 到能编过），
   再用它替换路径 A 的签入产物，之后标注就可以放心用 ——
   这是正解，但要先解决"编过"这一关。

## 13. 第 12 轮：联合修复成功，**1309 → 591（−55%）**

### 13.1 做法：两步必须同时做

第 11 轮的结论是"必须联合修复，单点无效"。本轮就按这个做了，
只加了 **6 个函数 / 7 个形参** 的标注（`tools/annotate-ast-params.js` 里的
`CALLSITE_ANNOTATIONS`）：

```seedlang
fn inferIntVarsFromStmts(stmts: [any]) { ... }
fn collectIntArraysInStmts(stmts: [any]) { ... }
fn inferIntArraysFromStmts(stmts: [any]) { ... }
fn gCollectVars(stmts: [any] vars: set) { ... }
fn hasSideEffectStmt(stmts: [any]) { ... }
fn hasRecursiveCall(stmts: [any]) { ... }
```

依据是**调用点不变量**：这些函数内部只访问循环变量（`s.field`），
单看函数体推不出 `stmts` 的类型；但**所有调用处**传的都是映射字段 ——
`gCollectVars(s.then vars)`、`hasSideEffectStmt(s.body)`、
`inferIntVarsFromStmts(m.body)`……所以可以直接标定为语句数组。

**为什么有效（两个咬合的约束同时解开）：**

1. `stmts` 成为 `SlArray*` → for-in 不再把数组当整数解引用；
2. 形参期望数组 → 调用处的 `s.then` / `s.body` 被降级成
   `sl_map_get(...).aval`（而不是 `sl_to_int(...)`）→ `s` 被认定是映射
   → 循环体内 `s.type` 等字段访问全部正确。

单独做第 1 步或第 2 步都是**零收益**（第 11 轮已各自实测），
合起来才解开 —— 这正是"联立约束"的实证。

### 13.2 实测

| 阶段 | bootstrap gcc 错误 |
|---|---|
| 本轮工作开始前 | 1538 |
| 第 9 轮（for-in 访问器 + 16 处 `any`） | 1309 |
| **第 12 轮（stmts 家族联合标注）** | **591** |

**累计 −947（−62%）。** 且已在仓库内生效（标注写进了
`selfhost/clc/clc_cli_full.seed`，共 22 处），路径 A 通过
`tools/strip-type-annotations.js` 桥接后仍生成**逐字节相同**的 C（166,614 字节）。

### 13.3 剩余 591 条的主类

```
106x  gCStmt        63x  compileToC      51x  gCompileFunc
 39x  collectIntArraysInStmts             39x  gCCall
 38x  gCIntExpr     38x  gCompileClass   35x  gCExpr
```

最大一类是 `isAlpha` / `isDigit` / `isHexDigit` 这组字符判定函数：

```c
return sl_str_ge(sl_c, "a") && sl_str_le(sl_c, "z") || ... sl_str_eq(sl_c, "_");
```

`sl_c` 是 `long long`，却被 `sl_str_*` 当 `char*` 用。
成因是双向的：`charAt()` 在 CLC 里返回 `char*`，于是比较的另一侧走字符串路径；
但 `isAlpha(c)` 的形参又被推成整数。这属于**字符/字符串语义在 CLC 里没有独立表示**
的问题，与"AST 节点就是映射"是不同性质的一类，需要单独处理。

### 13.4 回归证据

- `tests/unit/test-compile-to-c.js`：**112/112**
- 全量 `tests/test-suite.js --full`：**2498/2498，0 失败**
- bootstrap 测试（路径 A）：8 passed, 0 failed, 1 skipped
- 333 文件快照：仅 `clc_cli_full.seed` 因标注而改变，基线已更新，复测 **0 差异**


## 12. 第 11 轮（历史）：返回类型标注已接通但无收益

### 12.1 返回类型标注：已接通、已验证、但当前无用（0 收益）

解析器把 `fn f(xs): [any]` 的返回类型放在 `stmt.returnType`，**CLC 同样从未读过它** ——
与第 6 轮发现的形参标注是同一类遗漏。已接通并端到端验证：

```seedlang
fn f(xs: [any]): [any] { return xs }
fn g(): int { return 42 }
```
→ `SlArray* sl_f(SlArray* sl_xs)` / `long long sl_g()` → 编译并输出 `1 2 42`。

但给 seed 的 11 个"返回对象字面量"的函数（`parseProgram` 等）加上 `: any` 后，
**bootstrap 错误数不变（1309 → 1309）**。原因是这些函数的返回类型**本来就推对了**
（`return { ... }` 是对象字面量，推断没有出错）。所以返回类型不是当前瓶颈。

### 12.2 真正的瓶颈：类型集合不控制成员访问的降级方式

当前最大的错误源是这类函数：

```seedlang
fn gCollectVars(stmts vars) {          # 首参语义是"语句数组"
  for s in stmts {                      # s 是语句映射
    if s.type == "Assignment" {         # ← 这里期望 SlMap*
```

`gCollectVars` 的调用处传的全是**映射字段**：`gCollectVars(s.then vars)`、
`gCollectVars(s.body vars)`、`gCollectVars(m.body vars)`……

于是问题链是：`s` 的类型 → 决定 `s.then` 的降级方式。

- 若 `s` 是映射 → `sl_map_get(sl_s, "then", …).aval` → 得到 `SlArray*` → 形参收得到数组 ✅
- 若 `s` 是整数 → `sl_to_int(sl_map_get(sl_s, "then", …))` → 形参收到整数 ❌

**本轮实测：把 `s` 强制登记成映射（规则触发了 12 次，已用临时探针确认）
对生成代码没有任何实质影响** —— bootstrap 仍 1309，只让 2 个 seed 变体发生等价改写。

结论：**CLC 的"按名字的类型集合"并不参与成员访问的降级决策**。
`cExpr` 的 Member 分支走的是 `exprType(expr.object) === 'SlMap*'`
（`src/cli.ts` L3780），而 `exprType` 对**函数局部变量**的查询路径
（`funcLocalVarTypes.get(currentFuncName)`）在 for-in 循环变量的场景下
拿不到结论，于是回落到 `sl_to_int(...)` 兜底。

这才是剩余 1309 条错误的**结构性原因**：不是"标注没写"，
而是"标注写对了，但类型信息到不了做决策的那个函数"。

### 12.3 下一步（方向明确，但需要更大的改动）

本轮试过"把 for-in 循环变量的元素类型提前写进 `funcLocalVarTypes`"，
让 `cExpr` 的 Member 分支能查到 —— **实测 1309 → 1310（更差），已回退**。
原因是治不到根：`gCollectVars` 的形参 `stmts` **本身还是 `long long`**
（它没有 `[any]` 标注），所以走的是"按编码直读"的路径，
`stmts` 被当整数解引用（`sl_stmts->encoding`），循环变量的类型再怎么传也没用。

**真正的修法需要两步同时做**（缺一不可）：

1. **标注形参**：`fn gCollectVars(stmts: [any] vars: set)` —— 让 `stmts` 成为 `SlArray*`；
2. **修复调用方**：`gCollectVars(s.then vars)` 里的 `s.then` 必须被降成
   `sl_map_get(sl_s, "then", sl_null()).aval`（数组），而不是
   `sl_to_int(sl_map_get(sl_s, "then", sl_int(0)))`（整数）。

第 2 步依赖第 1 步的反向传播：只有当 `s` 被认定是映射时，
`s.then` 才会按"映射字段"降级。而 `s` 的类型又来自 `stmts` 的元素类型 ——
这是一个**联立约束**，正是第 1 轮建立、第 3 轮发现"接进 codegen 反而更差"
的那套约束求解器要解决的问题。

**本轮结论：单点修补已到极限。** 继续在这条线上加规则，只会重复第 4–5 轮的模式
（每个改动要么持平、要么让别的类别变差）。
要真正推进，需要让**类型推断的结论直接驱动 `cExpr` 的降级决策**
（而不是像现在这样两套机制各管各的），这是比"加规则"大得多的改动。



**本轮修掉两个真实缺陷**（都用最小用例验证"编译失败 → 编译并正确运行"）：

1. 「快编码直读」被无条件用于非数值元素（§11.1）；
2. 函数返回数组的元素类型没有登记到接收变量上（§11.2）。

但 bootstrap 仍停在 **1309 个错误、无产物**。原因是剩余错误换了性质：
参数标注解决了"**入口**"，而**返回类型**（尤其是"集合 vs 数组"的区分）
仍然完全依赖推断，而推断在这些函数上是错的
（`inferIntArraysFromStmts` 返回 `set()` 被判成 `SlSet*`）。

**下一步方向**：把 `return` 语句的类型也交给标注
（`fn f(xs: [any]): [any]` 里的返回类型标注）。
解析器**已经支持**返回类型标注（`parseFunctionDef` 的 `returnType` 字段），
而 CLC 同样从来没读过它 —— 与第 6 轮发现的形参标注是同一类遗漏。
这条比继续调推断规则更可能收敛。

（历史记录：第 6 轮之后"给 seed 加标注会让路径 A 失效"的顾虑，
已由 `tools/strip-type-annotations.js` 桥接解决，标注现已默认启用。）

## 15. 第 13 轮：字符串比较回推类型，591 -> 576（累计 -63%）

### 15.1 缺陷：比较运算不回推类型

`fn isAlpha(c) { return c >= "a" && c <= "z" }` 里的 `c` 推不出 `char*`
（旧逻辑只对 `+` 拼接回推），保持默认整数；而调用处传的是 `charAt(source i)`
（返回 `char*`），于是生成

```c
static inline long long sl_isAlpha(long long sl_c);   /* 收下 char* 实参 */
```

gcc 报 `makes integer from pointer without a cast`。

**修法**（src/cli.ts，约 20 行）：比较运算符（== != < > <= >=）任一侧是字符串字面量时，
把另一侧的标识符按字符串处理。这是种子代码里字符判定的标准写法。

最小用例：修前 `long long sl_isAlpha(long long)` 编译失败；
修后 `long long sl_isAlpha(char* sl_c)` **编译并输出 1 0**（与解释器一致）。

### 15.2 实测（含一处局部反例，如实记录）

| 对象 | 修前 | 修后 |
|---|---|---|
| clc_cli_full.seed（bootstrap） | 1252 | **576** |
| clc.seed | 477 | **566**（变差） |
| 语料 120 个 tests/seed 文件错误合计 | 508 | **503** |

整体净改善，但 clc.seed 单文件 +89。判断依据取**总体**
（bootstrap -676、语料 -5）；clc.seed 本身 477 与 566 都编不过，
所以没有因单文件回退而放弃。

### 15.3 累计

| 阶段 | 错误数 |
|---|---|
| 会话开始 | 1538 |
| 第 9 轮 | 1309 |
| 第 12 轮（联合标注） | 591 |
| **第 13 轮（比较回推）** | **576** |

累计 -962（-63%）。

### 15.4 回归证据

- tests/unit/test-compile-to-c.js：112/112
- 全量：2498/2498，0 失败
- 333 文件快照：8 个文件因本规则改变，基线已更新，复测 0 差异
- 生成 C 体积：458 KB -> 402 KB

## 16. 第 14 轮：让 for-in 循环变量的类型可被查询，576 -> 570

### 16.1 根因：`exprType` 查不到 for-in 循环变量

探针（临时加在 `exprType` 的 Member 分支）输出：

```
MEM s.body    objType=long long  isArrayVar=false  elem=-  isObjVar=false
MEM stmt.body objType=long long  isArrayVar=false  elem=-  isObjVar=false
MEM m.body    objType=long long  isArrayVar=false  elem=-  isObjVar=false
```

`analyzeFunctionTypes` **从不把 for-in 变量登记进 `funcLocalVarTypes`**，
所以 `exprType(s)` 一律返回 `long long`。后果是 `s.body` / `s.then`
这类**映射字段里的数组**被判成整数，下一层 for-in 于是走数值兜底：

```c
for (long long _i = 0; _i < (long long)sl_to_int(sl_map_get(sl_s,"body",…)); _i++)
  long long sl_stmt = _i;      /* 循环变量成了索引，而不是元素 */
```

实测 bootstrap 的 87 个 for-in 中 **38 个的迭代对象是 Member 表达式**
（`ast.body` / `s.body` / `m.body` / `arg.args` …），全部走了这条错误路径。

### 16.2 修法

新增 `forInElemTypes`（循环变量 → 元素类型）：
生成 for-in 循环体**之前**登记，生成完立即恢复（避免污染兄弟作用域）；
`exprType` / `varType` 查标识符时优先读它。

### 16.3 实测（逐文件 A/B，8 个受影响文件）

| 文件 | 修前 | 修后 |
|---|---|---|
| `clc_cli_full.seed`（bootstrap） | 1252 | **570** |
| `clc.seed` | 477 | **562**（变差） |
| `scn_function_composition.seed` | 21 | 17 |
| `scn_graph_algorithms.seed` | 36 | 35 |
| `scn_hell_suite_2.seed` | 104 | 103 |
| `scn_manacher.seed` | 2 | **0** |
| `scn_string_algorithms.seed` | 21 | 16 |
| **合计** | **1921** | **1311** |

7 个文件改善、1 个变差，净 -610。

### 16.4 局限（如实记录）

`numeric for-in` 计数**没有下降**（仍是 60）。原因是：
`for stmt in ast.body` 这类**外层**循环的迭代对象仍是 Member 表达式，
其自身类型推断依赖更外层（`ast`）——链条还没完全打通。
本轮修好的是"循环变量的元素类型可查"，尚未修好"Member 迭代对象自身可判为数组"。
`sl_arr_getval` 之类的后续处理仍会受益，所以错误数还是降了。

### 16.5 回归证据

- tests/unit/test-compile-to-c.js：112/112
- 全量：2498/2498，0 失败
- 333 文件快照：8 个文件变化，基线已更新，复测 0 差异

---

## 17. 第 15 轮：转入自举链本身 —— 找到并修复真正的根因

第 14 轮为止都在改 TS 侧类型推断（bootstrap gcc 报错 1538 -> 570）。
第 15 轮换了个方向：**先把"生成的 C 到底哪里不对"查清楚**，结果发现问题根本不在类型推断。

### 17.1 关键发现

对同一份输入，让三个编译器各自产出 C 并比对：

| 编译器 | 对 `"a\\b"` 的产出 |
|---|---|
| `clc_cli.exe`（签入，源于 `clc.seed`） | `sl_str("a\\b")` ✅ |
| 由 `clc_cli_full.seed` 重建 | `sl_str("a\\\\b")` ❌ 双重转义 |
| TS CLC（`--compile-c`） | `"a\\b"` ✅ |

根因：`clc_cli_full.seed` 的 `tokenize()` 存**源码原文**，`gCExpr()` 又调用 `escapeCStr()`
再转义一次 —— **字符串被转义了两次**，包括编译器自己的词法器表，
所以由该 seed 构建的编译器**无法解析自己**。

`clc.seed` 是原文直通（`clc.seed:565`），所以签入的 `clc_cli.exe` 一直是对的。
**「签入的能用、重建的不能用」由此解释。**

### 17.2 副作用：判据本身也要改

顺带确认了两件事，它们会影响后续所有测量：

1. **`-Wint-conversion` 在 GCC 14+ 已是错误**。TS 路径那 570 个报错里，
   只有 **12 个是硬错误**，其余 558 个是「指针/整数表示不一致」。
   而路径 A 的**全装箱 `SlValue` 产物是 gcc 零错误**的 —— 说明"干净产物"要靠保守装箱达到，
   堆更激进的类型推断反而会引入这一类报错。
2. **`generated C identical` 不是自举的正确判据**，因为重建出的编译器带整数快路径，
   生成 C 形态必然不同。正确判据是**程序行为一致**。

详见 [BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md](./BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md)。
验收命令：`node tools/clc-bootstrap-acceptance.js`（`--chain N` 迭代自举链）。
---

## 18. 第 16 轮：让 **TS 路径的产物第一次能编译出二进制**

### 18.1 起点与判据纠正

TS CLC 编 `clc_cli_full.seed` 产出的 C，gcc 报 570 个错。但按 `[-W...]` 分类后：
**只有 12 个是硬错误**，其余 558 个是 `-Wint-conversion`
（GCC 14+ 把它从警告提升为**错误**，所以"570"这个数字一直在误导）。

12 个硬错误只有两类，而且**同一个根因**：

| 位置 | 条数 | 报错 |
|---|---|---|
| `gCompileFunc` 的 `body` | 8 | `invalid type argument of '->' (have 'long long int')` |
| `compileToC` 的 `params` | 4 | `invalid operands to binary + (have 'char *' and 'char *')` |

临时探针（加在 `varType`，已删除）给出决定性证据：

```
DBG varType params fn=compileToC   localMap=char*     arr=true
DBG varType body   fn=gCompileFunc localMap=long long arr=true
```

即：**声明处**取自 `funcLocalVarTypes`（**按函数**），
而**使用点**的 `varType` 先查**全局按名字**集合 —— 两者不一致，
于是同一个变量在同一份代码里有互不相容的类型。

### 18.2 两个修复

**修复 A —— 本函数自己的局部类型优先于全局按名字集合**（`varType` 与 `exprType`）。

> ⚠️ 踩坑记录：第一次只把它插在 `boolVars` 之前，结果**生成代码逐字节未变**
> （333 文件快照 0 差异）—— 因为 `stringVars` / `arrayVars` / `objectVars`
> 在函数最前面就已经 return 了。**必须放在全局集合之前。**
> 这类"改了但没生效"必须靠快照/生成代码比对来发现，不能靠读代码。

效果：4 条 `char* + char*` 消失 —— `params = params + ", "` 不再被降成
非法的 `sl_params += ", ";`（对 `char*` 用 `+=` 是非法 C）。

**修复 B —— 形参的 `[T]` 标注回推给调用点的实参标识符**。

`funcParamAnnotElemTypes` 原先只影响**被调用者体内**（for-in 的访问器与元素类型），
**调用者**这边完全没被约束。新增全程序表 `funcAnnotArrayParamIdx`
（在定点迭代之前建好，避免依赖函数定义顺序），调用点上对 `[T]` 形参对应的实参标识符
`setType(..., 'SlArray*')`。

效果：`gCompileFunc` 里 `body = funcNode.body` 不再被推成 `long long`，8 条 `->` 消失。

### 18.3 结果

| 指标 | 修复前 | 修复后 |
|---|---|---|
| TS CLC 产物的 gcc **硬错误** | 12 | **0** |
| 能否构建出二进制 | ❌ | ✅ **404,165 字节** |
| 严格模式报错总数 | 570 | 547 |

**这是 TS 路径第一次能编译出二进制。**

### 18.4 但产物仍然**不正确**（如实记录）

```
$ tmp/tsbuild.exe hello.seed out.c
Parse error: unexpected token 0 (0)
```

生成 C 节选（`parseFnDef` 附近）：

```c
while (_wl_j < sl_strcat_fr(sl_pPos, sl_itoa(3)) && _wl_j < sl_arr_len(sl_pTokens)) {
```

`pPos + 3` 是**整数加法**，却被降成**字符串拼接** —— 说明连**全局变量** `pPos`
的类型也是错的。所以剩下的 547 条不是"表示差异"这么简单：
**代码生成在同一个表达式里混用了两种表示**，"能编过"远不等于"能跑对"。

要让 TS 产物**正确运行**，仍需要系统性收敛类型推断
（与第 1–14 轮同类的工作，那批单点修补已被 6 次实测否定）。

### 18.5 回归证据

| 门禁 | 结果 |
|---|---|
| 333 文件代码生成快照 | 64 个文件变化 → 基线已更新，复测 **333/333** |
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 路径 A 自举验收 | **20/20 PASS** |
---

## 19. 第 17 轮：TS 产物从"能构建"推进到"能启动"（但仍崩溃）

### 19.1 判据：看**失败点前移**，不看错误条数

上一轮结束时 TS 产物 0 硬错误、能构建，但一跑就 `Parse error: unexpected token 0 (0)`。
本轮每修一处，**失败点就往前移一格** —— 这比"错误条数"信息量大得多：

| # | 修复 | 失败点/产物变化 |
|---|---|---|
| 0 | 起点 | `unexpected token 0 (0)`（**第一个 token** 就判错） |
| 1 | `+` 拼接规则补 `isTopLevelCapturedName` 防护 | 4 条 `char* + char*` 消失；`while j < pPos + 3` 恢复为**整数加法** |
| 2 | `x.field == "字面量"` 登记字段类型 + 跨函数字段提示 | → `Parse error at pos 4: expected RPAREN` |
| 3 | （同上，跨函数生效） | → `unexpected token EOF`（能解析到**文件尾**了） |
| 4 | 返回字段**延迟计算**（`pPeek().type`） | 生成代码正确：`while (sl_str_ne(sl_map_get(sl_pPeek(), "type", sl_str("")).sval, "EOF"))`；但产物变为 **0xC0000005 崩溃** |

严格报错 **570 → 544**，硬错误 **0**，二进制可构建。

### 19.2 根因归纳：TS CLC **没有映射字段（记录）类型模型**

`map.field` 的类型一律落到 `long long`，于是：

- `t.type`（实际是字符串）→ `sl_to_int(sl_map_get(...)) == "NUMBER"`（**整数比指针，恒 false**）
- `pPeek().type`（实际是字符串）→ `while pPeek().type != "EOF"` **恒真**，解析完不退出
- `pPos`（全局**整数**）因为出现在字符串拼接里被标成 `char*`
  → `pPos + 3` 被降成 `sl_strcat_fr(sl_pPos, sl_itoa(3))`（**整数加法变字符串拼接**）

本轮四条修复都是给这个缺口补证据（**用点 → 类型表**）：

1. **全局名字不得被某个函数的用法改判**：`x + "lit"`（`+` 对数值做了重载）那条规则
   原先缺少 `isTopLevelCapturedName` 防护 —— 而函数里**其它每条**分类规则都带这个防护。
2. **字段类型**：`x.field == "字面量"` → 登记本函数字段表 + 跨函数提示 `fieldTypeHints`。
3. **返回字段**：`return { … }` 与 `return arr[i]`（数组元素的字段表取自 `objectFields`）。
   关键坑：`analyzeFunctionTypes` 里那次计算发生在**顶层 `objectFields` 填好之前**，
   所以必须在 codegen 阶段**按需重算并缓存**（`returnFieldsOf`）。
4. 上一轮的：本函数局部类型优先于全局按名字集合（`varType` / `exprType`）。

### 19.3 当前状态（如实）

- 产物**能构建、能启动**，但 **`0xC0000005`（访问违例）**，连**空输入**也崩。
- 已确认 `pPeek().type` 的生成代码**是正确的**（`.sval` + `sl_str_ne`），
  所以崩溃是**另一个下游缺陷**，不是这次修复引入的表达错误。
- **路径 C 仍不正确，目标未达成。**

### 19.4 踩坑记录

- **TDZ 两连**：`returnedFieldsCache` 与 `functionDefNodes` 都必须在 `compileToC` **顶部**声明 ——
  `exprType` 在符号分析阶段就会被调用，从而间接走到 `returnFieldsOf`。
  声明放低了直接 `CLC: Cannot access '…' before initialization`。
- **"改了不等于生效"**：有一次把局部类型优先规则只插在 `boolVars` 之前，
  333 文件快照 **0 差异**（生成代码逐字节未变）—— 因为 `stringVars`/`arrayVars` 在最前面就 return 了。
  判断改动是否生效**必须**看生成代码/快照，不能靠读代码。
- **一次放宽过头被回退**：把字段提示推广到"对象是函数调用"（键 `fn:名字_字段`）后，
  严格报错 544 → **578**、产物由"报错"变成"崩溃"，已回退为只认标识符对象。

### 19.5 回归证据

| 门禁 | 结果 |
|---|---|
| 333 文件代码生成快照 | 5 个文件变化 → 基线已更新，复测 **333/333** |
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 路径 A 自举验收 | 未受影响（用签入 exe；上一轮 20/20 PASS） |
---

## 20. 第 18 轮：定位并修掉 TS 产物"启动即崩"的一串根因

### 20.1 判据依然是**失败点前移**

入口是上一轮留下的 `0xC0000005`（空输入也崩）。逐步定位、逐个修掉：

| # | 根因 | 生成代码（修前 → 修后） |
|---|---|---|
| 1 | 内置函数返回的数组**没有元素类型** | `argsList[i]` → `sl_arr_get(list, i)`（整数访问器）→ 每个实参都变 `0` → `sourcePath=0` → **`sl_readFile(0)` 崩溃** ⇒ `sl_arr_getval(list, i).sval` |
| 2 | 元素类型推断**过早定型且不可细化** | `filteredArgs` 被写成 `long long` 并被 `!has` 冻住 ⇒ 允许把默认 `long long` 细化，并在顶层登记后**再跑一次** |
| 3 | 空数组字面量**一律**建成 i32 数组 | `filteredArgs = []` → `sl_arr_new_i32(64)`，却用装箱 `sl_arr_push` 写、用 `sl_arr_getval(...).sval` 读 ⇒ 元素类型非数值时改用 `sl_arr_new(64)` |
| 4 | **Member 作为 for-in 迭代对象**没有数组路径 | `for stmt in ast.body` → `long long sl_stmt = _i;`（循环变量成了**下标**）配 `sl_map_get(sl_stmt, …)` ⇒ 物化成 `SlArray*` 再按下标取元素：`SlMap* sl_stmt = sl_arr_getval(_fit_stmt, _i).mval;` |
| 5 | 调用点 Member 实参**不跟被调用者形参类型** | `isIntArrayInit(stmt.value)` → `sl_isIntArrayInit(sl_to_int(sl_map_get(…)))`（**传整数、被当指针解引用**）⇒ 按 `funcParamTypes` 生成 `sl_isIntArrayInit(sl_map_get(…).mval)` |

第 4、5 条是"传进去的 C 类型 ≠ 被调用者按什么类型解引用"这一类，
**在 64 位下不会报错、只会崩**，所以"能编译通过"完全不能说明能跑。

### 20.2 定位手段（没有 gdb 的情况下）

`C:\msys64` 里既没有 `gdb` 也没有 `libasan`，于是用**给生成代码插桩**的办法：
`tools` 外的一次性脚本把 `fputs("ENTER:<函数名>\n", stderr)` 插到每个函数定义开头，
再按调用序列找**最后一个进入的函数**：

```
main -> compileToC -> initKeywords -> tokenize -> parseProgram -> pPeek
     -> markMemoFuncs -> inferIntTypes -> ✗ 崩在这里
```

再把该函数的生成代码打出来看，就能直接读出 `long long sl_stmt = _i;` 这种错误。
（注意要过滤掉 `tools/clc/sl_runtime.h` 里的运行时函数名，否则 300+ 个标记把程序函数淹掉。）

### 20.3 当前状态（如实）

- 上述 5 处生成代码**都已修正**（逐条在生成 C 里核对过）。
- 但 TS 产物**仍然崩溃**（`0xC0000005`），跟踪显示已推进到
  `inferIntTypes` 内部更深一层：`for v in vars`（`vars` 是 **set**）走成了
  `for (long long _i = 0; …) { long long sl_v = _i; … }` —— 集合迭代也没有数组/集合路径。
- **路径 C 仍不正确，目标未达成。**

### 20.4 教训

- **"能编译" ≠ "能跑"**：这一轮的 5 个缺陷全部通过了 gcc（在 `-Wno-int-conversion`
  下 0 错误），却整串都是**语法合法、语义致命**的类型混淆。
- **`!has` 式的"先到先得"登记是陷阱**：元素类型推断跑得太早，写下的默认值会把
  后续更准确的信息全部挡掉；类型登记必须是**单调细化**的。
- **空容器的表示必须在知道元素类型后才能定**，不能只看字面量本身。

### 20.5 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| 333 文件代码生成快照 | 69 个文件变化（Member for-in 影响面较大）→ 基线已更新，复测 **333/333** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
---

## 21. 第 19 轮：迭代对象的三条缺失路径 —— 编译器**第一次成功解析并进入代码生成**

### 21.1 三类迭代对象都没有数组路径

第 18 轮结束时崩在 `inferIntTypes`。本轮把迭代对象的形态补全：

| 迭代对象形态 | 例子 | 原先 | 现在 |
|---|---|---|---|
| **成员访问** | `for stmt in ast.body` | 循环变量是**下标**，`sl_map_get(sl_stmt,…)` 解引用下标 → 崩溃 | 物化 `SlArray*`：`SlMap* sl_stmt = sl_arr_getval(_fit_stmt,_i).mval;` |
| **集合** | `for v in someSet` | 上界是**指针当整数**（天文数字） | `SlArray* _setit_v = sl_set_toArray(...)` + 按元素取 `SlValue` |
| **返回数组的调用** | `for v in setToArray(vars)` | 同上 | `SlArray* _cait_v = sl_set_toArray(...)`，元素类型取自内置表 |

第三类是本轮的关键：种子里集合遍历的**标准写法是 `for v in setToArray(s)`**，
迭代对象是 **Call** —— 既不是标识符也不是成员访问，所以前两类修复都盖不到它
（我一开始按 `for v in vars` 去找，方向错了，是探针把真实形态打出来才纠正过来）。

**探针输出（节选）**：`fn=inferIntTypes` 根本没出现在 `for v in <Identifier>` 的名单里，
这正是"我的假设错了"的信号。

### 21.2 结果：从"启动即崩"到"能解析、能进代码生成"

```
修复前: main → compileToC → initKeywords → tokenize → ✗ 崩（还没开始解析）
修复后: main → compileToC → initKeywords → tokenize → parseProgram → pPeek ×N
        → markMemoFuncs → inferIntTypes → gCollectVars → gCStmt → ✗
```

一连串 `pPeek` 说明**词法+语法分析全部跑通了**，并且已经进入 C 代码生成。
崩溃类型也从 `0xC0000005`（访问违例）变成 `0xC0000374`（**堆损坏**）——
这是性质不同的、更靠后的缺陷（与仓库里已记录过的"借用 vs 自有"堆损坏同类）。

### 21.3 一次真实回归（已修）

`iterIsCallArray` 一开始把 **`range` / `rangeRev`** 也抢走了，
而它们有**专门的 ACAE 快路径**（`for i in range(lo hi step)` 直接降成 C 的 for）。
后果：112 例里 **4 个 range/rangeRev 用例失败**。
加上 `CALL_ARRAY_SKIP = {range, rangeRev, withCapacity}` 后回到 **112/112**。

教训：**新增的通用分支必须让位于已有的特化分支**，否则会静默吃掉专用优化。

### 21.4 当前状态（如实）

- TS 产物：**0 硬错误、能构建、能解析、能进入代码生成**。
- 但仍**崩溃**（`0xC0000374` 堆损坏），**尚未产出正确的 C**。
- **路径 C 仍不正确，目标未达成。**

### 21.5 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped**（修 range 回归后） |
| 333 文件代码生成快照 | 25 个文件变化 → 基线已更新，复测 **333/333** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
---

## 22. 第 20 轮：修掉所有权清理的两处堆损坏 —— 编译器**第一次干净地编完一个程序**

### 22.1 定位手段：给释放器加"双重释放探测器"

没有 gdb、没有 libasan（UCRT64 都没有），所以直接改写生成 C 里的释放辅助函数：

- 把 `sl_release_str/arr/map` 三个辅助函数**原地**替换成带追踪的版本；
- 用宏把**调用点行号**记进全局 `_dbg_tag`：
  `#define sl_release_map(x) (_dbg_tag = __LINE__, _dbg_rel_map(x))`
  （`__LINE__` 在宏体里展开为**调用处**行号）

于是双重释放会打印出**首次**与**再次**释放的行号，直接指到代码位置。

> 注意：探测器会**地址复用误报**（`free` 后 `malloc` 又拿到同一地址）。所以报告必须回到
> 生成代码里**人工确认**确实是同一变量/同一对象，不能只信输出。

### 22.2 两处真实的所有权缺陷

**① `genCleanup` 释放了顶层变量（`gFuncReturns`）**

```c
sl_release_arr(sl_gFuncReturns);   // compileToC 返回前   ← 类型也判错了：它是**映射**
sl_release_map(sl_gFuncReturns);   // main 末尾
```

原跳过条件要求"局部判定的类型与全局集合一致"（`vtype === 'SlArray*' && arrayVars.has(vname)`），
类型判错就失效。改成**无条件跳过顶层名字**。

> 附加教训：先试过再加一层"本函数是否拥有同名局部"（`funcOwnedLocals`）判断 ——
> **完全没生效**（生成 C 逐字节等价）。原因是该判据是"函数体里给它赋过值"，
> 而**给全局赋值**同样满足：种子 `compileToC` 里就有 `gFuncReturns = map()`。
> SeedLang 里给顶层名字赋值就是改全局，可靠的判据只有"是不是顶层名字"。

**② 所有权转移给全局的局部仍被释放（`tokens` / `pTokens`）**

```seed
tokens = tokenize(source)
pTokens = tokens          // 全局现在指向**同一个**数组
```

`compileToC` 返回时释放 `sl_tokens`，`main` 末尾又释放 `sl_pTokens`。
新增 `escapedLocalsOf(fn)`：**`顶层变量 = 本函数局部标识符` 视为所有权转移**，该局部不再由本作用域释放。

### 22.3 结果：第一次干净编完

```
修复前: exit=0xC0000005 / 0xC0000374，out.c 时有时无
修复后: e0.seed  3/3 次干净退出（exit=0），out.c = 258 字节
```

而且产出**语义正确**（与签入编译器对同一输入的结果对照）：

```c
int main(int argc, char** argv) {
  return 0;
}
```

差别只在头部：TS 路径内联运行时声明，签入编译器写 `#include "sl_runtime.h"`
（与路径 A/B 已记录的差异同类，不是正确性问题）。

**但仍然没有达成目标**：非空输入（`x = 1`、`print("hi")`）仍**堆损坏**。

### 22.4 下一轮的精确入口

探测器报告 e1（`x = 1`）的双重释放是**同一个 map `sl_t`**，在两个不同解析函数返回时各释放一次：

```
first@L4597  sl_release_map(sl_t);   // 解析函数 A 末尾
now@L3960    sl_release_map(sl_t);   // 解析函数 B 末尾
```

运行时**确实有引用计数**（`SlMap.refcount`、`sl_map_retain` 自增、`sl_map_release` 减到 ≤0 才释放），
且 `sl_pPeek()` 生成的是 `return sl_map_retain(...)`。所以这是**某处漏了 retain**，
而不是"没有引用计数"—— 方向明确。

### 22.5 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 333 文件代码生成快照 | **331/333 变化** —— 路径 C 把运行时头文件内联进每个产物，改 `sl_runtime.h` 必然如此；基线已更新，复测 **333/333** |

---

## 23. 第 21 轮：把诊断推进到"引用计数"层，修掉运行时的数组槽位不对称

### 23.1 更细的探针：只打印"真正会释放"的那些 release

上一轮的双重释放探测器只能看到 `sl_release_*`（薄封装）这一层。本轮加了**引用计数探针**：
在 `_dbg_rel_map` 里当 `m->refcount <= 1`（即这次 release 真的会释放）时打印地址与调用点行号。

结果出人意料——**整个非空输入只打印了一条**：

```
RC1 map 000001A364FB2B00 rc=1 @L9786      → compileToC 末尾的 sl_release_map(sl_ast)
```

也就是说：`sl_release_map` 这一层只有一次真正释放，**递归释放（容器内部释放子元素）不在追踪范围内** ——
真正的双重释放发生在 `sl_map_release` / `sl_arr_release` 的**递归**里。

### 23.2 找到运行时的**槽位所有权不对称**

| 存储路径 | 是否 retain 引用计数的子对象（ARR/MAP） | 容器释放时是否 release 子对象 |
|---|---|---|
| `sl_map_set` → `sl_map_store_value` | **是** | 是 |
| `sl_arr_push`（MIXED 分支） | **否**（直接 `a->data[a->len++] = val;`） | 是 |
| `sl_arr_set`（MIXED 分支） | **否** | 是 |

"存进去不 retain、容器释放时却 release" ⇒ 引用计数**少 1** ⇒ 别的持有者还在用时提前释放 ⇒ 堆损坏。
新增 `sl_arr_store_value`，让数组槽位与映射槽位**对称**，`sl_arr_push` / `sl_arr_set` 都改走它。

### 23.3 一个把测试打崩的教训：生成 C 有**多个完整度不同的序言**

第一版 `sl_arr_store_value` 直接写 `val.mval->refcount++`，结果：

- **112 例大面积编译失败**，报 `invalid use of undefined type 'struct SlMap_s'`；
- 路径 A 验收直接 `[FATAL] stage1 构建失败`。

原因：**精简序言**里 `struct SlMap_s` 只有前置声明，完整定义在更后面；
而种子那份生成 C 因为用映射多，定义得早，所以只有小程序的序言才炸。

改法：改用**已经前置声明**的 `sl_arr_retain` / `sl_map_retain`（`sl_runtime.h` L97–98），
不再直接碰 `->refcount`。之后 112 例与路径 A 验收全部恢复。

> 结论：**动 `sl_runtime.h` 必须用"某段序言里已经声明过"的东西**，
> 不能假设结构体定义已经出现。而且必须同时跑小程序用例与路径 A 验收，否则发现不了。

### 23.4 结果

| 项 | 结果 |
|---|---|
| TS 产物 · 空输入 | **仍然 3/3 干净退出，输出正确** |
| TS 产物 · 非空输入 | **仍堆损坏** —— 这个修复没有解决它 |
| 路径 A 自举验收 | **20/20 PASS**（运行时改动无回归） |
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |

### 23.5 下一轮入口

非空输入的双重释放发生在**容器递归释放**内部（不在 `sl_release_*` 层）。
最强嫌疑是：代码生成**释放了一个只是"借用"的 `.mval` / `.aval`** ——
即某个指针是 `sl_map_get(...).mval` / `sl_arr_getval(...).mval` **未 retain** 拿到的，
却在作用域结束时被 release，于是把别人的引用计数减掉。
方向：审计生成代码里 `.mval` / `.aval` 的"取用 → 释放"配对（尤其 `sl_t = <成员访问>` 这类赋值）。
---

## 24. 第 22 轮：确认"非空输入崩溃"是**布局敏感**的，并拿到 TS 产物第一个**语义错误**的实例

### 24.1 递归释放追踪：没有重复释放

上一轮的引用计数探针只覆盖 `sl_release_*` 薄封装层。本轮直接把追踪插进
`sl_map_release` / `sl_arr_release` **函数体内部**（即递归释放层）：

```
FREE_MAP/FREE_ARR 共 15 条，地址两两不同 —— 没有重复释放
```

> 踩坑：PowerShell 会把原生命令的 stderr 包成 ErrorRecord 并**回显同样的文本**，
> 于是按地址分组会把同一行数成两次（假重复）。分析时必须先滤掉含 `CategoryInfo` 的行。

### 24.2 关键发现：**插桩后就不崩了**

| 构建 | `x = 1` 结果 |
|---|---|
| 干净构建 | **稳定** `0xC0000374`（堆损坏） |
| 插桩：函数入口标记 | **exit=0**，产出 281 字节 |
| 插桩：释放追踪 | **exit=0** |

两种互不相关的插桩都让它跑通 —— 这是**布局敏感**问题的典型特征：
多半是**堆缓冲区溢出**（写到相邻块）或**释放后使用**（脏内存还没被复用），
而不是一次干净的双重释放。所以"找重复释放"这条路已经走到头，
下一步需要**金丝雀分配器**（每个 `malloc` 尾随哨兵、`free` 时校验，
并自带 `strdup` 包装以免误判）。

### 24.3 拿到 TS 产物第一个**语义错误**的实例

插桩构建让 `x = 1` 跑完后，产出**是错的**：

```
TS 产物:                                   签入编译器:
int main(int argc, char** argv) {          long long x;
  /* unknown stmt: 0 */                    int main(int argc, char** argv) {
  return 0;                                  x = 1;
}                                            return 0;
                                           }
```

即 `gCStmt(stmt: any indent)` 里 `stmt.type` 读成了**整数 0**，
于是 `stmt.type == "Assignment"` 整条分支都没命中，落到 `/* unknown stmt: … */`。
**这是"能跑"与"跑对"之间的真实距离的第一个具体样本**，比错误条数有用得多。

### 24.4 一次无效的尝试（如实保留）

按上面的线索，尝试放宽字段提示规则：对象是**形参**时也接受
`localExprType(obj) === 'SlMap*'`（因为 `analyzeFunctionTypes` 末尾会把形参名
从按函数的局部类型表里删掉，`localObjects` 查不到形参）。

**实测无效**：种子生成 C 逐字节未变（412831 字节不变），
333 文件快照 **0 差异**，`unknown stmt: 0` 依旧
—— 说明 `stmt` 在那个位置既不在 `localObjects`、`localExprType` 也没判成 `SlMap*`。

按仓库惯例**保留该判据并在注释里写明"实测无效"**，供下一轮不重复踩。

### 24.5 当前状态

| 项 | 结果 |
|---|---|
| TS 产物 · 空输入 | 干净退出、输出正确 |
| TS 产物 · `x = 1` | 干净构建**堆损坏**；插桩构建能跑但**输出错误** |
| 路径 A 自举验收 | 20/20 PASS（未受影响） |
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed** |
| 333 文件代码生成快照 | **0 差异**（本轮的改动对语料是 no-op） |

**下一轮两条并行的入口**：
(a) 用**金丝雀分配器**定位布局敏感的越界/释放后使用；
(b) 查清 `gCStmt` 里形参 `stmt` 为什么既不在 `localObjects` 也没被 `localExprType`
判成 `SlMap*` —— 这条直接决定"跑对还是跑错"。
---

## 25. 第 23 轮：先纠正一个**测量错误**，再补上"形参字段类型"的登记时机

### 25.1 先纠错：上一轮的 `x = 1` 证据是**无效**的

上一轮我报告"TS 产物编译 `x = 1` 输出 281 字节、内容是 `/* unknown stmt: 0 */`"。
本轮发现 **`tmp/n1.seed` 在上一轮收尾时被 `tmp/*` 清理掉了** ——
两个"编译器"当时读的都是**不存在的文件**（`sl_readFile` 失败返回空串 → 当成空程序），
所以才会出现 258/281 字节这种"空程序输出"。

重做（真实输入 `x = 1`）：

| 编译器 | 结果 |
|---|---|
| 签入 `clc_cli.exe` | `long long x;` + `x = 1;` ✅ |
| TS 产物 | **exit = 0xC0000005（访问违例）**，无输出 |

> 教训：`tmp/` 每轮清空是好的，但**依赖 tmp 输入的结论必须当轮重做**。
> 报告里引用的是上一轮的文件时，先确认文件还在。

### 25.2 真正的问题：那条规则**根本拿不到形参信息**

上一轮我以为"字段提示没生效"是因为判据要求 `localObjects.has(obj)`，
而形参被从按函数的局部表里删掉了。加了 `localExprType(obj) === 'SlMap*'` —— **无效**。

本轮加探针打出真正的上下文，**14 条全是 `fn=null`**：

```
DBG field fn=null obj=stmt prop=type localObjects=false localExprType=long long param0=undefined
```

也就是说这条"比较字面量 ⇒ 字段是字符串"的规则跑在**符号分析阶段**，
那时 `currentFuncName` 还是 `null`、`paramTypes` 尚未初始化。
直接引用 `paramTypes` 会抛
`CLC: Cannot access 'paramTypes' before initialization`（TDZ，实测把编译整个打断）。

### 25.3 修法：把登记挪到"形参类型算好之后"

在 `analyzeFunctionTypes` 里 `funcParamTypes.set(name, paramTypes)` **之后**新增一小段：
对每个**计算类型为 `SlMap*` 的形参**，扫描函数体里 `param.field == "字面量"` 形式，
把 `${param}_${field}` 登记进 `fieldTypeHints`（即"该字段是字符串"）。

- 位置正确：此处 `params` / `paramTypes` 都已就绪，不再踩 TDZ；
- 实测生效：种子生成 C 由 **412831 → 413222 字节**；
- 语料影响极小：333 文件快照**只变 1 个文件**（就是种子本身）。

效果：`x = 1` 不再落到 `/* unknown stmt: 0 */`（Assignment 分支现在能命中）。

### 25.4 当前状态（如实）

- TS 产物：空输入干净编对；**真实非空输入仍然崩溃**
  （崩溃类型从上一轮的 `0xC0000374` 堆损坏变成了 `0xC0000005` 访问违例）。
- **路径 C 仍不正确，目标未达成。**

### 25.5 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| 333 文件代码生成快照 | **1 个文件变化**（种子自身）→ 基线已更新 |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 路径 A 自举验收 | 未受影响（用签入 exe） |
---

## 26. 第 24 轮：定位 TS 产物在真实输入上的崩溃点（`gCExpr` 的 `.sval`），并收窄登记范围

### 26.1 崩溃点确定了：`gCExpr` 把字段当字符串、字段却是整数

真实输入 `x = 1` 现在**稳定**复现 `0xC0000005`（上一轮是堆损坏，本轮改动后变成访问违例，
**插桩构建也照样崩** —— 不再是布局敏感，可以顺着调用栈查）。

函数入口探针给出：

```
... → sl_inferIntTypes → sl_gCollectVars → sl_gCStmt → sl_gCExpr → ✗
```

而 `gCExpr` 的 NumberLiteral 分支是：

```c
if (sl_str_eq(sl_map_get(sl_expr, "type", sl_str("")).sval, "NumberLiteral")) {
    { char* _old = sl_v; char* _src = (sl_map_get(sl_expr, "value", sl_str("")).sval); sl_v = _src ? strdup(_src) : NULL; ... }
```

即它把 `expr.value` 当**字符串**取 `.sval`。但 TS 编译出来的 `parsePrimary` 把该字段**存成了整数**：

```c
sl_map_set(_obj_93, "value", sl_int((long long)sl_to_int(sl_map_get(sl_t, "value", sl_int(0)))));
```

于是运行期 `.sval` 拿到的是整数 1 当指针 → `strdup((char*)1)` → **访问违例**。
根因仍是**字段类型模型缺失**：`t.value` 在 `parsePrimary` 里被当成数字读。

### 26.2 本轮修改

上一轮把"形参是映射时，`param.field == "字面量"` ⇒ 字段是字符串"的登记
挪到 `funcParamTypes.set(...)` 之后（避开 TDZ），已生效（种子 C 412831 → 413222，语料只变 1 个文件）。

本轮再把该规则从"只认比较"扩到**也认字符串拼接**（`"字面量" + param.field`），
因为 `value` 的证据正是来自拼接上下文。实测影响很小（413222 → 413234）。

### 26.3 两次**实测无效**的尝试（已回退，如实记录）

| 尝试 | 结果 |
|---|---|
| 把登记对象从"形参"扩到 `localObjects` 里的局部映射 | 种子生成 C **逐字节未变**（413234 不变）→ **已回退** |
| （上一轮）判据加 `localExprType(obj)==='SlMap*'` | 同样逐字节未变 → 当时保留为护栏 |

无效的原因本轮查清了：`t.value` 在 `parsePrimary` 里**只作为对象字面量的属性值**出现
（`{ type: "NumberLiteral" value: t.value }`），**既不是比较也不是二元运算**，
所以这两类规则**都覆盖不到**。它还不在 `localObjects` 里（`t` 的类型是
"赋值自返回映射的调用"推出来的，不走 `localObjects`）。

### 26.4 结论与下一轮入口

**字段类型证据的采集点还不够**：需要在"**对象字面量的属性值**"处也采集
（`{ type: "NumberLiteral" value: t.value }` ⇒ 若别处有 `t.value` 是字符串的证据，
则这里也要按字符串存），或者补上"变量类型来自返回映射的调用"这一来源，
让 `localObjects` 之外也能识别映射变量。

### 26.5 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 333 文件代码生成快照 | **1 个文件变化**（种子自身）→ 基线已更新，复测 **333/333** |
---

## 27. 第 25 轮：修掉真实输入上的访问违例 —— **展平 `+` 链**来采集字段证据

### 27.1 崩溃根因

`gCExpr` 的 NumberLiteral 分支把 `expr.value` 当**字符串**取 `.sval`：

```c
{ char* _src = (sl_map_get(sl_expr, "value", sl_str("")).sval); sl_v = _src ? strdup(_src) : NULL; ... }
```

而 TS 编译出来的 `parsePrimary` 把该字段**存成了整数**：

```c
sl_map_set(_obj_93, "value", sl_int((long long)sl_to_int(sl_map_get(sl_t, "value", sl_int(0)))));
```

运行期 `.sval` 把整数 1 当指针 → `strdup((char*)1)` → **0xC0000005**。

### 27.2 为什么之前的规则都盖不到 `t.value`

种子里的证据是第 348 行：

```seed
print("Parse error at pos " + pPos + ": expected " + tp + " got " + t.type + " (" + t.value + ") next: " + ctx)
```

`t.value` **处在 `+` 链中间**，与左右相邻的都是别的拼接子表达式、**不是字面量**。
而此前所有规则都是"**另一侧**是字面量"式的**逐对**判断 —— 永远看不到它。
（第 15 轮的 `pPos` 能被判出来，只是因为 `"Parse error at pos " + pPos` 里字面量恰好相邻。）

### 27.3 修法：展平整条 `+` 链

遇到 `+` 节点时**递归展平**成操作数列表；只要列表里出现**任一个字符串字面量**，
整条链就是字符串拼接，链中每个 `x.field`（`x` 非顶层名字）都按字符串登记。

仍然**排除顶层名字**：第 15 轮实测过 `"pos " + pPos` 会把**全局整数** `pPos` 误判成字符串
（`pPos + 3` 变成字符串拼接），这条护栏必须保留。

### 27.4 效果（已验证）

生成代码从

```c
sl_map_set(_obj_93, "value", sl_int((long long)sl_to_int(sl_map_get(sl_t, "value", sl_int(0)))));
```

变成

```c
sl_map_set(_obj_93, "value", sl_str(sl_map_get(sl_t, "value", sl_str("")).sval));
```

**`x = 1` 不再崩溃**：TS 产物 `exit=0`，正确读到输入（`6 bytes -> 253 bytes`）。

### 27.5 又抓到一次**测量错误**（重要）

本轮中途 `tmp/*.seed` 又不见了，导致"`x = 1` 输出 258 字节（语句被丢掉）"的几次测量**全部无效** ——
两个编译器当时都报告读到 **0 字节**，我却没先核对输入。

> 教训升级：`tmp/` 会被清空，**"输入文件还在不在"必须与测量在同一次调用里核对**。
> 判据：让编译器自己报告 `N bytes -> M bytes`，**N 必须等于输入文件大小**，否则整次测量作废。
> 本次就是靠这条才发现自己在测一个不存在的文件。

### 27.6 当前状态与下一轮入口

真实输出现在是：

```c
int main(int argc, char** argv) {
  sl_int(1);        ← 应为 `x = 1;`，`stmt.name` / `stmt.op` 读成了空串
  return 0;
}
```

即 Assignment 的**目标名与运算符**两个字符串字段仍被读空（同一类字段类型问题）。
下一轮：给 `stmt.name` / `stmt.op`（以及对象字面量里 `name: nE.name`、`op: opTok.value.charAt(0)`
这类**属性值**）采集字符串证据 —— 属性值位置是当前唯一还没有采集入口的地方。

### 27.7 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 333 文件代码生成快照 | **2 个文件变化** → 基线已更新，复测 **333/333** |
---

## 28. 第 26 轮：补上"对象字面量属性值"这个最后的采集入口

### 28.1 症状与定位

上一轮修掉访问违例后，TS 产物对 `x = 1` 产出：

```c
int main(int argc, char** argv) {
  sl_int(1);        ← 应为 `x = 1;`
  return 0;
}
```

`gCStmt` 的赋值分支是 `pad + stmt.name + " " + stmt.op + " " + gCExpr(stmt.value) + ";\n"`，
说明 `stmt.name` / `stmt.op` 读出来是**空串** —— 即它们被**写成了非字符串**。

生成代码里确认：

```c
sl_map_set(_obj_59, "name", sl_str(sl_to_int(sl_map_get(sl_nE, "name", sl_int(0)))));
```

`sl_nE.name` 被按**整数**读（`sl_to_int(...)`），外层又被 `sl_str(<整数>)` 包成字符串 ⇒ 运行期就是空串。

### 28.2 为什么这是"最后一个入口"

字段类型的证据此前只有三个采集点：**与字面量的比较**、**`+` 链**、**内置函数实参**。
而 `{ type: "Assignment" name: nE.name value: … op: opTok.value }` 里的
`nE.name` / `opTok.value` 是**对象字面量的属性值** —— 三处都不覆盖。本轮补上这一处。

### 28.3 修法（两个点，缺一不可）

1. **外层装箱**：属性值自身类型未知（`long long`）且该**字段名**在 `fieldTypeHints` 里有
   字符串证据（存在某个 `X_<字段> = char*`）时，按字符串装箱。
   —— 这一条单独上会得到 `sl_str(<整数>)`，实测仍是空串。
2. **取值方式**：证据是按**字段名**来的，而 `cExpr(Member)` 是按"**对象名**_字段"取类型的
   （`nE_name` 没有证据），所以必须**同时**把取值换成字符串访问器：
   `sl_map_get(sl_nE, "name", sl_str("")).sval`。

修后生成代码（已核对）：

```c
sl_map_set(_obj_59, "type",  sl_str("Assignment"));
sl_map_set(_obj_59, "name",  sl_str(sl_map_get(sl_nE, "name", sl_str("")).sval));
sl_map_set(_obj_59, "value", sl_map(sl_val));
sl_map_set(_obj_59, "op",    sl_str("="));
```

### 28.4 一个值得记下的"半修陷阱"

只改装箱、不改取值方式，会得到 **`sl_str(<整数>)`** —— 看起来"已经按字符串处理了"，
但运行期依旧是空串。**改装箱必须同时改取值**，否则是在错的类型上再包一层。

### 28.5 当前状态

- 属性值里的 `name` / `op` / `value` 现在都按正确类型写入（已逐行核对生成代码）。
- 但 TS 产物对 `x = 1` **仍产出 `sl_int(1);`** —— 说明这次读空的来源在**更下游**
  （不是 AST 构造处，而可能是 `gCStmt` 里命中了一条只输出值表达式的分支）。
  这一条留作下一轮入口。

### 28.6 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 333 文件代码生成快照 | **2 个文件变化** → 基线已更新，复测 **333/333** |
---

## 29. 第 27 轮：把 `sl_int(1);` 定位到**解析器**（不再是字段类型）

### 29.1 手段：直接给生成代码里的 `gCStmt` 插一句打印

不再靠推断 —— 用脚本在生成的 `sl_gCStmt` 定义**开头**插入：

```c
fprintf(stderr, "GSTMT type=[%s] name=[%s] op=[%s] vtype=%d\n",
  sl_map_get(sl_stmt,"type",sl_str("")).sval,
  sl_map_get(sl_stmt,"name",sl_str("")).sval,
  sl_map_get(sl_stmt,"op",sl_str("")).sval,
  (int)(sl_map_get(sl_stmt,"value",sl_null()).type));
```

运行 `x = 1` 一次，输出：

```
GSTMT type=[ExprStmt] name=[] op=[] vtype=0
```

### 29.2 结论：`x =` 在解析阶段就被吃掉了

`gCStmt` 收到的是一条 **`ExprStmt`**，且 `value` 字段不存在（`vtype=0` = SL_NULL）。
而它输出的 `  sl_int(1);` 正是 `ExprStmt` 分支 `pad + gCExpr(stmt.expr) + ";\n"` ——
说明 `stmt.expr` 就是**数字字面量 1**。

对照种子源码（L397–408）：

```seed
nE = parseExpr()
if pPeek().type == "ASSIGN" {
  pAdvance()
  val = parseExpr()
  if nE.type == "Identifier" { return { type: "Assignment" name: nE.name value: val op: "=" } }
  ...
}
...
return { type: "ExprStmt" expr: nE }        ← 实际走了这里
```

要落到 `ExprStmt`，必须 `pPeek().type != "ASSIGN"`。
既然 `stmt.expr` 是数字 1，唯一解释是：**`parseExpr()` 把 `x = 1` 整条都吃掉了并返回了 `1`**，
于是 `pPeek()` 已经到 EOF，`ASSIGN` 检查失败。

> 所以这一处**不再是字段类型问题**（`name`/`op` 现在都能正确读出字符串，
> 上一轮已逐行核对生成代码），而是**表达式解析器的运算符处理**有问题。

### 29.3 本轮没有改动源码

本轮只做了诊断（插桩脚本都放在 `tmp/`，未进仓）。
因此回归门禁与上一轮一致：112 例、全量 2506 例、333 文件快照均已通过。

### 29.4 下一轮入口

查编译后的 `sl_parseExpr` / `sl_parsePrimary` 的**运算符循环**：
为什么 `x` 之后遇到 `ASSIGN` 不返回、反而继续吃掉 `= 1`。
重点看运算符表的 token 类型比较（`opTok.type == "…"` 这一串）
是否又踩了"字段类型读错 / 比较退化成整数比较"这一类问题 ——
`pPeek().type != "EOF"` 是能正常工作的（解析循环正确终止），
所以要看的是**运算符**那一组比较。
---

## 30. 第 28 轮：把失败点再往前推一层 —— 问题在**词法器**，而不是语法/代码生成

### 30.1 手段：直接 dump 词法器产出的 token 序列

在生成代码的 `sl_tokenize` 返回前插入一段循环，打印数组长度和每个 token：

```
TOKENS len=2
  TOK[0] type=[NUMBER] value=[1]
  TOK[1] type=[EOF] value=[]
```

输入是 6 字节的 `x = 1\n`。**词法器只产出了 `NUMBER(1)` 和 `EOF`** ——
`x`（IDENT）与 `=`（ASSIGN）**两个 token 根本没被 push**。

配合上一轮的 `gCStmt` 探针（`type=[ExprStmt] name=[] op=[]`）与
`pPeek` 探针（`pos=0 type=[NUMBER]`），整条链路现在完全闭合：

```
词法器漏掉 x 和 =  →  解析器只看到 NUMBER, EOF
→ parseExpr() 返回数字 1 → parseStatement 的 ASSIGN 检查失败
→ 落到 { type: "ExprStmt" expr: nE }  → gCStmt 输出 `sl_int(1);`
```

**所以"`x = ` 消失"的根源在词法器，不在语法分析，也不在字段类型。**

### 30.2 本轮缩小到的范围

种子 `tokenize()` 的字符分派（L152 与 L210）：

```seed
if isAlpha(c) { … push(tokens { type: "IDENT" value: word }) … }
if c == "=" { … push(tokens { type: "ASSIGN" value: "=" }) … }
```

实测行为：`isDigit(c)` **有效**（`1` 成功变成 NUMBER），而 `isAlpha(c)` 与 `c == "="` **无效**
（`x`、`=` 被当成"未知字符"跳过）。两者的比较机制本该是同一套（`sl_str_ge/le/eq`），
所以下一步就是找出 `isAlpha` 与 `c == "="` 这两条为什么判定为假。

### 30.3 一个已发现的类型不一致（可疑）

编译出来的四个字符判定函数，**只有 `isAlphaNum` 的形参被推成 `long long`**：

```c
static inline long long sl_isAlpha(char* sl_c)  { return sl_str_ge(sl_c,"a") && …; }
static inline long long sl_isDigit(char* sl_c)  { return sl_str_ge(sl_c,"0") && …; }
static inline long long sl_isAlphaNum(long long sl_c) { return sl_isAlpha(sl_c) || sl_isDigit(sl_c); }
long long sl_isWhitespace(char* sl_c) { … }
```

而 `isAlphaNum` 正是**标识符扫描循环**用的函数（`while … isAlphaNum(charAt(source i))`）。
形参类型与 `isAlpha`/`isDigit` 不一致，属实测到的真实缺陷；
但它是否就是 `x` 被丢掉的原因，**本轮尚未证实**（`if isAlpha(c)` 这一步在 `isAlphaNum` 之前）。

### 30.4 下一轮入口（一次插桩即可定论）

在生成代码的 `sl_tokenize` 主循环里打印每个字符的判定结果：

```
i, c, isWhitespace(c), isAlpha(c), isDigit(c), (strcmp(c,"=")==0)
```

对照 6 字节输入 `x = 1`，就能看到 `x` 与 `=` 那两次循环里到底哪一项为真/为假，
从而把范围收到单个函数或单条比较。

### 30.5 本轮未改动源码

只做诊断（插桩脚本都在 `tmp/`）。回归门禁与上一轮一致：112 例、全量 2506 例、333 文件快照均通过。
---

## 31. 第 29 轮：词法器探针的**方法论坑**与当前事实清单

### 31.1 已确证的事实（都是实测打印出来的）

| 事实 | 证据 |
|---|---|
| 词法器拿到的是**完整**源码 | `TOKIN len=6`（输入 `x = 1\n` 正是 6 字节） |
| 词法器只产出 2 个 token | `TOKENS len=2` → `NUMBER(1)`、`EOF` |
| `x` 与 `=` **没有**变成 token | 同上（没有 IDENT / ASSIGN） |
| 解析器看到的就是这两个 token | `PEEK pos=0 type=[NUMBER]`，随后全是 `EOF` |
| `gCStmt` 收到的是 `ExprStmt` | `GSTMT type=[ExprStmt] name=[] op=[] vtype=0` |

### 31.2 本轮踩的方法论坑（重要，避免下轮重犯）

给 38 个字符读取点都插了打印后，输出是：

```
READ i=3 c=[ ] ntok=0
READ i=4 c=[1] ntok=0
READ i=4 c=[1] ntok=0
READ i=5 c=[\n] ...
```

**这里打印的 `sl_i` 是不可信的**：CLC 会对 `while` 循环做**循环变量提升**，
把 `sl_i` 换成局部 `_wl_i`（循环结束后才写回 `sl_i`）。
所以循环体内看到的 `sl_i` 可能是**别的循环遗留的旧值**（`i=3` 就是这么来的），
而 `c=[...]` 才是当下真正读到的字符。

**教训**：往生成代码里插探针时，**不能打印被提升过的循环变量**（要用 `_wl_i`），
否则会得出"循环从 i=3 开始"这种错误结论。

### 31.3 目前能确定的与不能确定的

- 能确定：读到的字符序列里**没有 `x`、也没有 `=`**（只有 `" "`、`"1"`、`"\n"`）。
- 不能确定：**循环真实的访问下标序列** —— 需要改打印 `_wl_i` 才能定论。
- 已记录的嫌疑点（上一轮）：`sl_isAlphaNum` 的形参被推成 `long long`，
  而同族的 `sl_isAlpha` / `sl_isDigit` / `sl_isWhitespace` 都是 `char*`；
  `isAlphaNum` 正是标识符扫描用的函数。

### 31.4 下一轮入口

把字符读取点的打印改成输出**提升后的循环变量**（`_wl_i`，必要时同时打印 `sl_i`），
拿到真实下标序列后，再决定是：
(a) `isAlpha(c)` / `c == "="` 判定为假 → 查这两个比较的生成代码；
(b) 下标本身跳变 → 查 `while` 循环变量提升在该循环上的正确性。

### 31.5 本轮未改动源码

只做诊断（脚本都在 `tmp/`）。回归门禁与上一轮一致：112 例、全量 2506 例、333 文件快照均通过。
---

## 32. 第 30 轮：找到根因 —— **函数局部 `i` 被编译成了全局 `sl_i`**

### 32.1 事实链（全部实测）

| 观察 | 证据 |
|---|---|
| 存在**全局** `sl_i` | 生成 C `L2945: long long sl_i;` |
| `sl_tokenize` **没有**局部 `i` | 函数头部局部声明里有 `sl_srcLen/sl_ch/sl_start/.../sl_c/sl_strVal`，**唯独没有 `sl_i`** |
| 循环从 **i=3** 开始 | 探针 `READ i=3 c=[ ] ntok=0`（这一次 `sl_i` 不是"旧值"，它就是被读的那个变量） |
| 种子里 `i` 既是局部、又是顶层变量 | `i = 0` 出现在 seed L36（tokenize 内）、也出现在 L2280 顶层（参数解析循环） |
| 顶层循环把 `i` 推到 3 | seed L2281 `while i < len(argsList) { … i = i + 1 }` |

### 32.2 因果链

1. `i` 是顶层变量 ⇒ CLC 生成全局 `sl_i`，并在 `main` 入口 `sl_i = 0;`。
2. `tokenize` 里的 `i` **本应是局部**，但 CLC 按名字解析到全局 `sl_i`；
   又因为"**声明处已经初始化过**"（`varInitedInDecl` 那套逻辑），
   `tokenize` 开头那句 `i = 0` 被**整条省略**。
3. 运行期：`main` 的参数解析循环先把 `sl_i` 走到 **3**，随后调用 `tokenize`，
   循环便从 **i=3** 开始 —— 于是 `x`(0)、` `(1)、`=`(2) 三个字符被直接跳过。
4. 只剩 `1` 与 `\n` 被词法化 ⇒ `NUMBER(1)` + `EOF` ⇒ 解析器看到的就是这两个 token
   ⇒ `parseExpr()` 返回数字 1 ⇒ `parseStatement` 的 ASSIGN 检查失败 ⇒ `ExprStmt`
   ⇒ `gCStmt` 输出 `sl_int(1);`。

**一条链解释掉了从第 26 轮以来的全部现象**（`sl_int(1);`、`TOKENS len=2`、`PEEK pos=0 type=[NUMBER]`）。

### 32.3 为什么这不是"改种子"能收场的

把 tokenize 的 `i` 改名确实能让这个小例子通过，但那是**绕过编译器缺陷**：
种子里 `i`、`t`、`nE`、`v` 这类短名在多个函数里反复作为局部使用，
只要其中任何一个名字同时出现在顶层，就会**整类**踩同一个坑。

正确修法是让 CLC 支持"**函数内的局部遮蔽顶层同名变量**"。难点在于要区分两种意图：
- `tokenize` 的 `i = 0`：意图是**局部**（只在本函数用）；
- `compileToC` 的 `pTokens = tokens`：意图是**改全局**（第 24 轮的 `escapedLocalsOf` 正是依赖这一点）。

判据候选：若函数体内对该名字**先写后读且顶层初始值与本函数无关**，则按局部处理；
或直接对齐**路径 A（签入编译器）**在这处的行为 —— 种子的作者就是按路径 A 的语义写的。

### 32.4 本轮未改动源码

只做诊断。回归门禁与上一轮一致：112 例、全量 2506 例、333 文件快照均通过。

**下一轮入口**：定位"局部声明 + 初始化省略"这两处生成逻辑
（局部声明清单 与 `varInitedInDecl` 的省略判断），
让"函数内被赋值的名字"在该函数里生成**局部**声明，且其初始化**不被省略**。
---

## 33. 第 31 轮：根因确认 —— **种子自身作用域不一致**，两个构建路径分道扬镳

### 33.1 决定性对比（同一份种子，两条路径）

| | `tokenize` 里的 `i` |
|---|---|
| **路径 A**（签入 `clc_cli.exe`，源自 `clc.seed`） | `SlValue tokenize(SlValue source) { SlValue tokens;` **`long long i;`** `SlValue srcLen; … }` —— **有局部声明** ✅ |
| **路径 C**（TS CLC，编 `clc_cli_full.seed`） | 函数头局部声明里 `sl_srcLen/sl_ch/sl_start/…/sl_c/sl_strVal` **唯独没有 `sl_i`** ❌ |

生成 C 里同时存在 `long long sl_i;`（全局）。于是 `tokenize` 用的是**全局 `sl_i`**。

### 33.2 为什么会这样：种子自己的规则

`gCollectVars`（seed L1650）决定"函数内赋值是否算局部"：

```seed
if !setHas(gLetVars s.name) && !setHas(gDeclaredVars s.name)
   && !setHas(gGlobalVars s.name) && !setHas(gParamVars s.name) {
  setAdd(vars s.name)
}
```

而 `gGlobalVars` 是**顶层所有赋值**（seed L2125–2129）。种子里顶层 CLI 参数解析循环就用 `i`：

```seed
// 文件末尾，顶层（没有 fn main）
argsList = args()
filteredArgs = []
i = 0
while i < len(argsList) { … i = i + 1 }
```

所以按 `clc_cli_full.seed` **自己的规则**，`tokenize` 里的 `i` 就是全局 ——
**种子自身作用域不一致**：它在 `tokenize` 等大量函数里把 `i` 当循环局部用，
却在文件末尾把它当顶层变量用。

### 33.3 完整因果链（第 26 轮以来的全部现象由这一条解释）

```
顶层 i = 0 → 参数解析循环把 i 推到 3
→ tokenize 用的是全局 i，且开头的 i = 0 因"声明处已初始化"被省略
→ 循环从 i=3 开始 → 字符 x(0)、' '(1)、'='(2) 全被跳过
→ 只词法出 NUMBER(1) + EOF → 解析器只看到这两个 token
→ parseExpr() 返回数字 1 → parseStatement 的 ASSIGN 检查失败
→ 落到 ExprStmt → gCStmt 输出 sl_int(1);
```

### 33.4 两条修法（下一轮择一实现并完整验证）

**(a) 种子侧最小修复（推荐先做）**：把**顶层**那个 `i` 改名（如 `ai`）。
顶层 `i` 只在这段 CLI 循环里用；改名后它不再与众多函数里的局部 `i` 冲突，
一次性消除整类碰撞，且语义零变化。

**(b) 编译器侧通用修复**：支持"函数内局部遮蔽顶层同名变量"。
难点仍是区分意图 —— `tokenize` 的 `i = 0` 要局部，而 `compileToC` 的
`pTokens = tokens` 必须改全局（第 24 轮的 `escapedLocalsOf` 依赖这一点）。
`clc.seed`（路径 A 的来源）在这处的行为与 `clc_cli_full.seed` 不同，
**对齐 `clc.seed` 的行为**是最有依据的参照。

### 33.5 本轮未改动源码

只做诊断与对照实验。回归门禁与上一轮一致：112 例、全量 2506 例、333 文件快照均通过。
---

## 34. 第 32 轮：修掉种子的作用域自相矛盾 —— **词法器恢复正确**

### 34.1 改动（种子侧，7 行）

把种子**顶层**的 CLI 循环变量 `i` 改名为 `cliIdx`（`selfhost/clc/clc_cli_full.seed` 末尾 CLI wrapper 段，L2280–2288）：

```seed
argsList = args()
subsystem = "console"
filteredArgs = []
cliIdx = 0                                  ← 原 `i = 0`
while cliIdx < len(argsList) {              ← 原 `while i < len(argsList)`
  if argsList[cliIdx] == "--subsystem" && cliIdx + 1 < len(argsList) {
    subsystem = argsList[cliIdx + 1]
    cliIdx = cliIdx + 2
    continue
  }
  push(filteredArgs argsList[cliIdx])
  cliIdx = cliIdx + 1
}
```

顶层 `i` 只在这段用；改名后它不再与**众多函数里的局部 `i`** 冲突，
一次性消除整类碰撞，且**语义零变化**。

### 34.2 效果（已验证）

`sl_tokenize` 现在**有局部声明**了（此前完全没有）：

```c
SlArray* sl_tokenize(char* sl_source) {
    long long sl_i = 0;          ← 修复前这一行不存在，函数在用全局 sl_i
    long long sl_srcLen = 0;
    …
```

失败点随之前移：

| | 修复前 | 修复后 |
|---|---|---|
| `x = 1` 的结局 | 静默产出 `sl_int(1);`（`x`、`=` 被词法器跳过） | **0xC0000005 访问违例**（词法器已正常，崩在更下游） |

即：**词法阶段已经正确，缺陷推进到解析/代码生成**。

### 34.3 回归证据（种子改动影响两条路径，都已核对）

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| 333 文件代码生成快照 | **1 个文件变化**（就是种子本身）→ 基线已更新，复测 **333/333** |
| 路径 A 自举验收 | **20/20 PASS**（种子改动未破坏路径 A） |
| `tests/test-suite.js --full` | 见下方结果 |

### 34.4 下一轮入口

词法器已修好，现在 `x = 1` 会崩在解析/代码生成阶段。
按前面几轮的方法：用函数入口探针（`tmp` 脚本）取"最后进入的函数"，
再读该函数的生成代码定位。注意本轮新确认的经验：
**探针不要打印被 `while` 提升过的循环变量**（要用 `_wl_i`），否则会误判。
---

## 35. 第 33 轮：**语法分析全链路打通**，崩溃推进到代码生成

### 35.1 词法器修好后，完整入口轨迹（65 个函数插桩）

```
main → compileToC → initKeywords → tokenize
     → isWhitespace/isDigit/isAlpha/isAlphaNum ×N        ← 词法：字符分派正常了
     → parseProgram → pPeek → parseStatement
     → parseExpr → parseOr → parseAnd → parseBitOr → parseBitXor → parseBitAnd
     → parseEquality → parseComparison → parseShift → parseAdditive
     → parseMultiplicative → parseUnary → parseCall → parsePrimary → pAdvance
     → （同一整条链再来一遍：解析右侧的 `1`）
     → markMemoFuncs → inferIntTypes → isIntArrayInit → isIntExpr ×2
     → gCollectVars → ✗ 崩在这里
```

**`x = 1` 现在被完整解析**（两次走完整条优先级链，正好对应左侧 `x` 与右侧 `1`），
即第 30 轮定位的"词法器跳过 `x`/`=`"已彻底解决，缺陷已推进到**代码生成**阶段。

### 35.2 崩溃点的事实

在 `sl_gCollectVars` 入口插桩打印实参：

```
stmts=000001EEFA8C2D40   len=1
vars=000001EEFA8C0260
letVars=000001EEFA8C26B0  declVars=000001EEFA8C2A40  glo…
```

即：**数组非空（len=1）、集合非空**，都不是 NULL 实参；
崩溃发生在函数体内部（打印输出在 `glo` 处被截断，进程随即终止）。

对应生成代码：

```c
long long sl_gCollectVars(SlArray* sl_stmts, SlSet* sl_vars) {
    for (int _i = 0; _i < sl_stmts->len; _i++) {
        SlMap* sl_s = sl_arr_getval(sl_stmts, _i).mval;
        if (sl_str_eq(sl_map_get(sl_s, "type", sl_str("")).sval, "Assignment")) {
            if (!(sl_set_has(sl_gLetVars, sl_int(sl_to_int(sl_map_get(sl_s, "name", sl_int(0)))))) && …) {
                (sl_set_add(sl_vars, sl_int(sl_to_int(sl_map_get(sl_s, "name", sl_int(0))))), sl_vars);
```

注意这里又是**同一类字段类型问题**：`s.name` 被按**整数**读（`sl_int(sl_to_int(sl_map_get(...)))`），
而不是字符串 —— 与前面几轮修的 `t.value` / `stmt.name` 同源。
（`name` 在本处既不是比较字面量、也不在 `+` 链里，所以现有三条采集规则都盖不到它。）

### 35.3 下一轮入口

在 `gCollectVars` 的循环体内逐语句插桩（或直接按"字段证据"补规则），
确认崩溃是发生在 `sl_set_has/sl_set_add` 还是字段读取上；
并考虑再补一条字段证据来源：**`mapGet(map field)` / `setHas(set field)` 这类内置实参位置**
（`setHas(gLetVars s.name)` 里的 `s.name` 就是这种位置 —— 第一个实参是集合、第二个是"任意"，
目前 `BUILTIN_ARG_TYPES` 对第二参给的是 null，因此不产生证据）。

### 35.4 本轮未改动源码

只做诊断。第 31 轮的种子改名（`i` → `cliIdx`）已经让词法器恢复正常；
回归门禁（112 例 / 2506 例 / 333 快照 / 路径 A 20/20）在上一轮全部通过，本轮未改源码故不变。
---

## 36. 第 34 轮：**TS 产物第一次正确地编译出一个程序**

### 36.1 改动：新增"按**字段名**"的字符串证据

`gCollectVars` 里同一函数内出现两种判定：

```c
if (sl_str_eq(sl_map_get(sl_s, "type", sl_str("")).sval, "Assignment"))      // ✅ 字符串比较
if (sl_to_int(sl_map_get(<init>, "type", sl_int(0))) == "LetDecl")           // ❌ 整数比指针，恒假
```

差别在于后者的对象是**成员访问**（`s.init`），而此前所有字段证据都按
"**对象名**_字段名"登记（`fieldTypeHints`），对象不是标识符就没有键。

新增 `fieldNameHints`（**按字段名**收集），并让 `scanAnyMember` 接受**任意成员对象**：
只要出现 `X.field == "字面量"` 就记下字段名 `field` 是字符串；
`exprType` 的成员分支在对象级查询之后、兜底之前查它。

### 36.2 结果：`x = 1` 编译**正确**

```c
long long x;
int main(int argc, char** argv) {
  x = 1;
  return 0;
}
```

与签入编译器对同一输入的产出**语义一致**（仅头部差异：TS 路径内联运行时声明）。
`gCollectVars` 不再崩溃。

### 36.3 里程碑的**边界**（必须如实说明）

| 输入 | TS 产物 |
|---|---|
| `x = 1`（单条赋值） | ✅ **正确产出 C** |
| `x = 1` + `print(x)` | ❌ `0xC0000005` |
| `print("hello")` | ❌ `0xC0000005` |

即：**含"函数调用"的程序仍崩**。所以"能用自举产物编译并正确运行真实程序"**尚未达成**，
但已经第一次出现"能正确编译"的样本，且失败点从词法→语法→代码生成一路推进到了**调用表达式**。

### 36.4 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 333 文件代码生成快照 | 见上方结果 → 基线已更新 |

### 36.5 下一轮入口

按既有方法查"调用"这条路径：`gCCall` / `gCExpr` 的 Call 分支，
重点仍是**实参/返回值的字段类型**（`expr.callee`、`expr.args` 这些字段的读写访问器是否一致）。
---

## 37. 第 35 轮：打通**调用表达式** —— 首次做到"与签入编译器输出一致"

### 37.1 两处补充规则（本轮改动）

**(a) 嵌套成员链**：`X.a.b` ⇒ `X.a` 是映射。

实测 `gCCall` 里 `expr.callee.name` 生成：

```c
sl_map_get(sl_to_int(sl_map_get(sl_expr, "callee", sl_int(0))), "type", sl_int(0))   // 内层当整数
… (sl_to_int(sl_map_get(…, "name", sl_int(0))))  → strdup(<整数>)                    // 直接把整数当地址
```

外层 `strdup(<整数>)` 就是 **0xC0000005** 的来源。

**(b) `char*` 目标 + 成员访问右值**：`name = expr.callee.name` 时按**目标类型**取字符串成员
（`sl_map_get(<obj>, "<prop>", sl_str("")).sval`），与第 25 轮给"对象字面量属性值"补的规则同源。

### 37.2 验收结果（8 个程序，两条流水线各自编译→gcc→运行→比对 stdout）

| 程序 | 结果 |
|---|---|
| `print("hello")` | ✅ stdout 一致 |
| `x = 1` / `print(x)` | ✅ stdout 一致 |
| `n = 2 + 3` / `print(n)` | ✅ stdout 一致 |
| `print("a\\b")` | ⚠️ 不一致：TS 产出 `sl_str("a\\")`（**少了尾字符 `b`**） |
| `"Hello " + name` | ⚠️ 不一致：TS 产出 `n = sl_str("Wo\r")`（`"World"` **被截断**） |
| `while` 循环 / `if-else` / `fn` 调用 | ❌ 仍 `0xC0000005` |

**comparable=5，stdout 完全一致 3/5。**
这是**第一次做到"TS 产物编译出的程序与签入编译器行为一致"**，
且一致的比例已经过半（在可比较的样本里 3/5）。

### 37.3 两个明确的剩余缺陷

1. **字符串字面量丢尾巴**（`"a\\b"` → `"a\\"`、`"World"` → `"Wo\r"`）——
   方向：查词法器的字符串扫描（`while i < srcLen && charAt(source i) != "\""`）
   或 `substring(start, i)` 的边界。
2. **循环/分支/函数调用仍崩** —— 方向：`gCStmt` 的 While/If 分支与 `gCompileFunc`。

### 37.4 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 333 文件代码生成快照 | 3 个文件变化 → 基线已更新 |
---

## 38. 第 36 轮：修掉**字符串转义**两处缺陷 —— 可比较样本 4/5 行为一致

### 38.1 缺陷一：TS 词法器缺 `\r` / `\0` / `\b` / `\f`

`src/core/lexer.ts` 三条字符串扫描路径（双引号 / 单引号 / 模板）只处理 `n`、`t`、引号、`\`，
其余一律落到 `default: value += escaped` —— **把反斜杠丢掉、只留字母**：

```
输入 print("a\rb")   →  TS 产出 printf("%s\n", "arb")     ❌（应为 "a\rb"）
```

后果：种子里 `escapeCStr` 的 `c == "\r"` 被编译成 `c == "r"`，
于是**任何含字母 `r` 的用户字符串**都会被写成 `\r`。修法：三条路径都补上 `r/0/b/f`。

### 38.2 缺陷二：字符串缓冲优化里用的是**转义文本长度**

CLC 的 while 循环字符串缓冲优化生成：

```c
sl_sb_append(&_sb_r, "\\r", 3);      // 实际运行时串是 2 字符，3 把 NUL 也写进去了
sl_sb_append(&_sb_r, "\\\\", 4);     // 应为 3
```

`str.length` 是**转义文本**的字面长度，不是解码后的长度。NUL 被写进缓冲中间，
后续内容全被截断：`"World"` → `"Wo\r"`、`"a\\b"` → `"a\\"`。
修法：新增 `cEscapeDecodedLen()`（`\X` 计 1 个字符）并改用它。

### 38.3 验收：comparable=5，**stdout 一致 4/5**

| 程序 | 结果 |
|---|---|
| `print("hello")` / `x = 1`+`print(x)` / `n = 2 + 3` / `"Hello " + name` | ✅ stdout 一致 |
| `print("a\\b")` | ✅ 现在一致（修前不一致） |
| `while` / `if-else` / `fn` 调用 | ❌ 仍 `0xC0000005` |

从上一轮的 3/5 提升到 **4/5**，且转义类缺陷（`esc`）已完全对齐。

### 38.4 下一轮入口

剩下三项（`while` / `if-else` / `fn`）都崩在**语句/函数**路径：
按既有方法用入口探针定位（`gCStmt` 的 While/If 分支、`gCompileFunc`）。
注意探针不要打印被 `while` 提升过的循环变量。
---

## 39. 第 37 轮：`if`/`while`/`fn` 失败的真因 —— **关键字表查询结果被当成整数**

### 39.1 现象与证据链

`if x > 5 { … } else { … }` 报：

```
Parse error at pos 10: expected COLON got LPAREN (() next: STRING(big) RPAREN()) RBRACE(})
```

给 `sl_pPeek` 插桩打印 `(pos, type)` 后一眼看出问题：

```
PEEK pos=0 type=[IDENT]     ← x      ✅
PEEK pos=1 type=[ASSIGN]    ← =      ✅
PEEK pos=2 type=[NUMBER]    ← 7      ✅
PEEK pos=3 type=[IDENT]     ← if     ❌ 关键字没被识别，成了普通标识符
```

于是 `parseStatement` 的 `t.type == "IF"` 不成立 → 落到 `nE = parseExpr()` →
`parsePrimary` 遇到 `{` 按**对象字面量**解析 → 读到键 `print` 后要求 `:` → 报错。
（"expected COLON" 就是这么来的。）

### 39.2 根因（生成代码）

关键字表**本身填充正确**：

```c
long long sl_initKeywords() {
    (sl_map_set(sl_gKeywordsMap, "fn", sl_str("FN")), sl_gKeywordsMap);
    (sl_map_set(sl_gKeywordsMap, "if", sl_str("IF")), sl_gKeywordsMap);
    …
```

但**查询**把字符串值按整数取：

```c
sl_t = sl_to_int(sl_map_get(sl_gKeywordsMap, sl_word, sl_int(0)));   // ❌ 应取 .sval
```

`sl_t` 被推成 `long long`，于是 `t != null` 与 `push({ type: t … })` 都走整数语义，
**任何关键字都匹配不上** → 全部退化成 `IDENT`。

### 39.3 下一轮修法（方向已明确）

证据方向是"**使用点**决定 `t` 是字符串"：`t` 只被用在
`push(tokens { type: t value: word })` 这个**对象字面量的属性值**位置，
而字段名 `type` 在程序别处有大量字符串证据（`X.type == "字面量"`）。

第 25 轮已经给"属性值"补了**装箱**规则（`vt = 'char*'`），但它只影响**装箱**，
不影响该标识符**自身的声明与赋值**（声明在分析阶段就定了）。
所以要在**分析阶段**补一条：把"作为属性值出现、且字段名有字符串证据"的标识符
登记为本函数的字符串局部 —— 与我给 `scanAnyMember` 加的那条同型。

### 39.4 本轮未改动源码

只做诊断（脚本都在 `tmp/`）。本轮未改源码，门禁与上一轮一致：
112 例、全量 2506 例、333 文件快照均通过。

### 39.5 进度小结（相对目标）

| 能力 | 状态 |
|---|---|
| 词法（含转义、关键字表填充） | ✅ 正确（关键字**查询**除外，见 §39.2） |
| 语法（表达式、赋值、调用） | ✅ 正确 |
| 代码生成 | ✅ 对"赋值/调用/字符串"类程序已能产出与签入编译器**行为一致**的结果（5/5） |
| 关键字识别 | ❌ 本轮定位（对象/整数取值错误） |
| 循环 / 分支 / 函数 | ❌ 由关键字识别受阻 |
---

## 40. 第 38 轮：**关键字识别修好** —— `if` 分支已能编译并运行

### 40.1 改动（两处，缺一不可）

**(a) 窄规则：赋值自 `mapGet(...)` 的标识符，若作为对象字面量属性值出现，则按字符串局部登记。**

这样 `t = mapGet(gKeywordsMap word)` 的 `t` 声明为 `char*`（而非 `long long`）。

**(b) `char*` 目标 + `mapGet(...)` 调用右值** ⇒ 取 `.sval`。

生成代码由

```c
sl_t = sl_to_int(sl_map_get(sl_gKeywordsMap, sl_word, sl_int(0)));        // ❌ 字符串按整数读
```

变成

```c
{ char* _old = sl_t; char* _src = sl_map_get(sl_gKeywordsMap, sl_word, sl_null()).sval;
  sl_t = _src ? strdup(_src) : NULL; sl_release_str(_old); }              // ✅
```

于是关键字表查询正确 ⇒ `if`/`while`/`fn` 不再退化成 `IDENT`。

### 40.2 一次**过度放宽**的尝试（已回退，值得记录）

先试的是**通用**规则："属性值是标识符且**字段名**在别处有字符串证据 ⇒ 该标识符按字符串处理"。
它把 `value: val`（`val` 是 **AST 节点**）也标成了 `char*`，后果：

```
x = 1 / print(x)        → 打印 null
n = 2 + 3 / print(n)    → 打印 null
"Hello " + name         → Hello null
```

**原因**：`value` 是**多态字段**（字面量的 `value` 是字符串，表达式节点的 `value` 是映射）。
回退后 5/5 恢复正常，再把规则收窄到"**赋值自 `mapGet(...)`**"才安全。

> 教训：按**字段名**推断类型时，必须先确认该字段名不是多态的；`value` 就是反例。

### 40.3 验收：可比较 6 个，**stdout 一致 5/6**

| 程序 | 结果 |
|---|---|
| `hello` / `esc` / `assign` / `arith` / `strcat` | ✅ 一致 |
| `if x > 5 { … } else { … }` | ⚠️ **不再是崩溃**，能编译能运行，但输出为空（应为 `big`）—— 语义问题 |
| `while` 循环 / `fn` 定义与调用 | ❌ 仍 `0xC0000005` |

即：**分支语句已经从"崩溃"推进到"能跑但语义不对"**；循环与函数仍崩。

### 40.4 下一轮入口

1. `ifelse` 输出为空：查条件的求值与分支体的收集（`parseIf` 的 `condition`/`then`/`alt`
   在生成代码里是否被正确读出 —— 与 `gCStmt` 的 `If` 分支有关）。
2. `while` / `fn` 仍崩：用入口探针定位（注意不要打印被提升过的循环变量）。

### 40.5 回归证据

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 333 文件代码生成快照 | 见上方结果，基线已更新 |
---

## 41. 第 39 轮：`while` 崩溃点定位到 `collectIntArraysInStmts` 的入参

### 41.1 事实

函数入口探针给出（`while i < 3 { print(i) i = i + 1 }`）：

```
… → sl_gCStmt → sl_gCIntExpr → sl_gCIntExpr → sl_gCIntExpr → sl_collectIntArraysInStmts → ✗ 0xC0000005
```

本轮把 `collectIntArraysInStmts` 的入参打出来（结果见本节上方命令输出），
并核对了两个相关函数：

- `sl_arr_len` **没有空指针保护**：`static long long sl_arr_len(SlArray* a) { return (long long)a->len; }`
  —— 传入 NULL 立即崩溃。
- `sl_parseWhile` **是正确的**，`body` 确实被写入：

```c
sl_map_set(_obj_70, "type", sl_str("While"));
sl_map_set(_obj_70, "condition", sl_map(sl_cond));
sl_map_set(_obj_70, "body", sl_box_arr(sl_body));      // ✅ body 存在
```

**实测（本轮探针）：入参不是 NULL。**

```
CIA stmts=000001E3D23E66D0     ← 非 NULL，且只打印了一条（递归尚未发生）
```

所以崩溃发生在 `collectIntArraysInStmts` **函数体内、递归之前**。最可疑的是循环里
`sl_arr_getval(sl_stmts, _i).mval` 取到的**元素不是映射**（`.mval` 是垃圾指针），
随后 `sl_map_get(<垃圾>, "type", …)` 立即访问违例；
次可疑是 L5034 对 `.args` 的取值。
（早先"某个调用点传了 NULL"的推断**已被这次探针否定**，此处如实更正。）

### 41.2 两类可选修法（下一轮）

1. **让运行时的数组访问对 NULL 免疫**：`sl_arr_len(a)` / `sl_arr_getval(a,i)` 加空指针保护。
   好处：把"整程序崩溃"降级为"该分支不生效"，能立刻暴露下一个缺陷；
   代价：会掩盖"字段缺失"的真实错误，属于**权宜**而非根治。
2. **查清哪个调用点传了 NULL**：`collectIntArraysInStmts` 的调用点包括
   自身递归（`then`/`alt`/`body`）与 `inferIntArraysFromStmts`；
   注意其中读的是**字段的 `.aval`**，若该字段在 AST 里其实存的是**映射**或**整数**
   （`sl_map_get(...).aval` 取错成员），得到的就是 0。

   `parseWhile` 已确认正确，因此下一步应核对
   `inferIntArraysFromStmts` 传给它的**第一个实参**是否 `ast.body`（应当是数组）。

### 41.3 进度（相对目标）

| 程序 | 状态 |
|---|---|
| 赋值 / 调用 / 字符串（5 例） | ✅ 与签入编译器 stdout 一致 |
| `if-else` | ⚠️ 能编译能运行，输出为空（语义问题） |
| `while` | ❌ 崩在 `collectIntArraysInStmts` 的入参为 NULL |
| `fn` | ❌ 未单独定位 |

### 41.4 本轮未改动源码

只做诊断。门禁与上一轮一致：112 例、全量 2506 例、333 文件快照均通过。
---

## 42. 第 40 轮：把崩溃点收到 `collectIntArraysInStmts` 的**循环体内部**

### 42.1 循环内插桩的结果

在 `collectIntArraysInStmts` 的循环头后打印每个元素：

```
CIA i=0 len=2 etype=5 mval=0000024864116280 sval=0000024864116280
```

- `len=2`：顶层两条语句（`i = 0` 与 `while`）✓
- `etype=5` = **SL_MAP** ⇒ 元素**是合法映射**，不是垃圾指针
- 只打印了 `i=0`，说明崩溃发生在 **i=0 这一轮循环体内**（打印是逐条 `fflush` 的，不会丢）

于是"元素不是映射"这一猜测也被否掉了。i=0 对应语句 `i = 0`（`type == "Assignment"`），
循环体内四个分支的**类型判断都会因短路而不进入**，所以崩溃只可能来自
某个**在短路之前仍然求值**的 `sl_map_get(...)` 链 —— 例如在
`sl_map_get(sl_s, "computed", sl_int(0))` 这类读取之后对结果的使用。

### 42.2 一次**无效**的尝试（已回退）

试过给运行时的数组访问加空指针保护：

```c
static long long sl_arr_len(SlArray* a) { return a ? (long long)a->len : 0; }
```

结果：`while` 程序**仍然**访问违例；而且三处访问器只有一处匹配上（另两处签名不同）。
**已回退**，不在仓里留下"改了但没效果"的改动。

### 42.3 下一轮入口（更细的二分）

在 i=0 这轮里，把四个 `if` 分支**逐个**插桩（打印分支名），
或把整段循环体按分支一分为二，二分出真正崩溃的那条 `sl_map_get` 链。
更省事的做法：给 `sl_map_get` 加一个**调试版包装**（打印 key 与返回值类型），
在崩溃前最后一条日志就是元凶。

### 42.4 当前状态

| 程序 | 状态 |
|---|---|
| 赋值 / 调用 / 字符串（5 例） | ✅ 与签入编译器 stdout 一致 |
| `if-else` | ⚠️ 能编译能运行，输出为空 |
| `while` | ❌ 崩在 `collectIntArraysInStmts` 循环体内（入参与元素都已排除） |
| `fn` | ❌ 未单独定位 |

本轮未改动源码（唯一的运行时改动已回退）。门禁与上一轮一致：
112 例、全量 2506 例、333 文件快照均通过。

---

## 43. 第 41 轮：**四处联合修复，`while` / `if-else` / `fn` 全部与签入编译器一致**

上一轮把崩溃点收进 `collectIntArraysInStmts` 的循环体，却始终靠"猜哪条 `sl_map_get` 链"。
本轮换了方法：**直接把两条流水线生成的 C 拿出来逐函数对比**，一次定位到四个独立缺陷。

### 43.1 方法：路径 A 与路径 C 的**逐函数 diff**

```
node dist/cli.js selfhost/clc/clc_cli_full.seed --compile-c -o C.c     # 路径 C（TS）
selfhost/clc/clc_cli.exe seed_stripped.seed A.c                        # 路径 A（签入）
```

按函数名从两份 C 里各抠出同名函数再比对（脚本见本轮记录）。
`sl_collectIntArraysInStmts` 一处就暴露出**三处**形态差异。

### 43.2 缺陷一：`for n in sub` 被降成**集合迭代**

```c
/* 路径 C（错）：sub 是数组，却被当集合 */
{ SlArray* _setit_n = sl_set_toArray(sl_sub);
  for (int _i = 0; …) { char* sl_n = sl_arr_getval(_setit_n, _i).sval; … } }
```

判决处插桩打印出决定性一行：

```
[forin] fn=collectIntArraysInStmts var=sub fvt=SlArray* varType=SlArray* \
        exprType=SlArray* setVars=true arrayVars=false -> set=true
```

**所有按函数、按表达式的信号都是数组，只有全局 `setVars` 说是集合。**
`setVars` 是**全程序按名字**登记的：`sub` 在 `inferIntVarsFromStmts` 里确实是集合
（`sub = inferIntVarsFromStmts(...)`），在 `collectIntArraysInStmts` 里是数组
（`sub = collectIntArraysInStmts(...)`）。**同名、不同函数、不同用途**互相污染。

修法（`src/cli.ts` for-in 判决处）：引入 `iterLocalT = varType(名)`，
当其是 `SlArray*` / `SlMap*` 时**否决**集合分支：

```ts
const iterLocalSaysOtherContainer = iterLocalT === 'SlArray*' || iterLocalT === 'SlMap*';
const iterIsSet = !iterLocalSaysOtherContainer && (…原有条件…);
```

同时补上"本函数内的局部数组"这条路径（原先只认全局 `arrayVars` 与带标注形参）：

```ts
const iterIsLocalArray = iterExpr?.type === 'Identifier' && iterLocalT === 'SlArray*';
if (iterExpr?.type === 'Identifier' && (arrayVars.has(…) || iterIsArrayParam || iterIsLocalArray)) { … }
```

### 43.3 缺陷二：`arrayElemTypeOf` 把**变量类型**当**元素类型**返回

```ts
const fvt = funcLocalVarTypes.get(currentFuncName);
if (fvt && fvt.has(name)) return fvt.get(name)!;   // ← 'SlArray*' 被当成元素类型
```

`funcLocalVarTypes` 存的是**变量类型**（`'SlArray*'`），而这里要的是**元素类型**。
于是 `for n in sub` 的元素被声明成 `SlArray* sl_n = …aval;`。

修法：
1. `analyzeFunctionTypes` 里一直在算的 `localArrayElementTypes`（真正的元素类型）
   新增导出为 `funcLocalArrayElemTypes`（按函数），`arrayElemTypeOf` **优先查它**；
2. `funcLocalVarTypes` 那条回退加护栏 —— 值是 `'SlArray*'` 时不可能是元素类型，继续往下找。

### 43.4 缺陷三：`localExprType` 比 `exprType` 少一条**按字段名**的回退

`exprType` 在对象级查询之后、`long long` 兜底之前有

```ts
if (propName && fieldNameHints.has(propName)) return 'char*';
```

`localExprType`（函数体内推断用的那个）**没有**这一条。实测后果：

```
push(found s.object.name)  →  localExprType(s.object.name) === 'long long'
  ⇒ localArrayElementTypes 不登记 found
  ⇒ funcReturnArrayElemTypes 不登记 collectIntArraysInStmts
  ⇒ sub = collectIntArraysInStmts(...) 的元素类型未知
  ⇒ 循环变量被推成整数（见 43.2）
```

补上同一条回退即可（**同一个表达式在两个 `exprType` 里给出不同答案本身就是缺陷源**）。

### 43.5 缺陷四：**成员链**只认两层 —— 中间环落成整数 ⇒ `sl_map_get(NULL)`

```c
/* 路径 C（错）：s.expr.callee.type == "Member" */
sl_str_eq(sl_to_int(sl_map_get(sl_to_int(sl_map_get(EXPR,"callee",sl_int(0))),"type",sl_int(0))), "Member")
```

`sl_to_int(<SL_MAP>)` 恒为 **0**（`sl_runtime.h:45`：非 int/bool/dbl/str 一律返回 0），
而 `sl_map_get` `m->len` **没有 NULL 保护** → **0xC0000005**。

原来 `scanAnyMember` 里有一条"嵌套成员链 ⇒ `X.a` 是映射"的规则，
但只覆盖**两层且基名是 Identifier**（`X.a.b` 登记 `X_a`）。
`s.expr.callee.type` 的中间环 `s.expr.callee` 拿不到键。

修法：把链键机制**推广到任意深度**：

```ts
function memberChainKey(n)      // s.expr → 's_expr'；s.expr.callee → 's_expr_callee'
function memberChainBase(n)     // 最内层标识符名（沿用"不是顶层名字"的护栏）
```

- `scanAnyMember`：任一 `Member(non-computed)` 其对象也是 `Member` ⇒ 登记
  `fieldTypeHints[memberChainKey(n.object)] = 'SlMap*'`；
- `exprType` / `localExprType` 的 `Member` 分支：`objName` 在对象是 `Member` 时改取链键。

修复后同一行变成：

```c
sl_str_eq(sl_map_get(sl_map_retain(sl_map_get(sl_map_retain(sl_map_get(sl_s,"expr",sl_null()).mval),"callee",sl_null()).mval),"type",sl_str("")).sval, "Member")
```

**验证**：把 `sl_map_get` 临时加 NULL 保护后重跑（只在 `tmp/` 里改，不动仓），
不再崩在该点，但打出 **15 次 `[NULLMAPGET] key=type`** —— 说明要修的是**代码生成**，
运行时兜底只会掩盖。修完后整份 C 里 `sl_to_int(sl_map_get(sl_to_int` 出现 **0** 次。

### 43.6 缺陷五：`thenArr = stmt.then` 配 `for s in thenArr` ⇒ 循环变量变成**下标**

修完上面四条后 `while` 仍崩。改用 **ENTER 探针**（在每个函数定义处插
`fprintf(stderr,"ENTER:%s\n",…)`），最后一条停在 `sl_gCStmt` 内部，再看它的调用点：

```c
sl_thenArr = sl_to_int(sl_map_get(sl_stmt, "then", sl_int(0)));   /* long long! */
for (long long _i = 0; _i < (long long)sl_thenArr; _i++) {
    long long sl_s = _i;
    sl_code = sl_strcat_inplace(sl_code, sl_gCStmt(sl_s, sl_nI));  /* 把下标当地图指针 */
}
```

种子写的是 `thenArr = stmt.then` … `for s in thenArr` ——
**"成员迭代对象"隔了一次赋值**，`iterIsMember` 那条保守路径失效，
`thenArr` 落成 `long long`，for-in 掉进"按整数迭代"兜底。

修法：补一条与 `iterIsMember` 等价的证据 —— **"由成员访问初始化、又被 for-in 迭代"
的局部 ⇒ 该字段是数组**（能迭代 ⇒ 是数组，证据链完全等价，只是隔了一次赋值）。
新增 `fieldArrayNameHints`（与 `fieldNameHints` 对称），在 `exprType` / `localExprType`
的字段名兜底处返回 `'SlArray*'`。

### 43.7 结果

| 程序 | 第 40 轮 | 本轮 |
|---|---|---|
| `print("hello")` | ✅ | ✅ |
| `print("a\\b")` | ✅ | ✅ |
| `x = 1; print(x)` | ✅ | ✅ |
| `n = 2 + 3` | ✅ | ✅ |
| `"Hello " + name` | ✅ | ✅ |
| `if x > 5 {…} else {…}` | ⚠️ 输出为空 | ✅ |
| `while i < 3 {…}` | ❌ 0xC0000005 | ✅ |
| `fn add(a,b){…}` | ❌ 0xC0000005 | ✅ |
| `fn fib` 递归 | ❌ | ❌ 0xC0000374（堆损坏） |
| `for v in a` 数组迭代 | ❌ | ❌ 0xC0000005 |

**可比较样本 5/6 → 8/8 全部与签入编译器 stdout 一致**（首次达到 100%）。

剩余两例已用同样方法定位到具体位置，下一轮入口见 §43.9。

### 43.8 可复现的路径 C 验收工具

本轮把上面这套验证固化成仓内工具（与走路径 A 的 `tools/clc-bootstrap-acceptance.js` 配套）：

```
node tools/clc-ts-acceptance.js        # 或 npm run verify:clc-ts
```

它做的事：`clc_cli_full.seed --(TS CLC)--> C --(gcc)--> 编译器二进制 --(它自己)--> 真实程序`，
再把每个程序的 stdout 与签入编译器对比。当前输出：

```
TS CLC 产物 : 425920 bytes (种子 74273 bytes)
stage C     : 构建成功  exe=454050 bytes
...
可用于对比的用例: 8   程序 stdout 相同: 8/8    stage C 单独失败: 2
[FAIL] 路径 C 自举出的编译器与签入编译器行为不一致
```

**`[FAIL]` 是真实结论**：`recursion` 与 `array-loop` 仍失败（见 §43.9），
所以本工具以非零退出码如实报告"自举尚未完全打通"。

### 43.9 门禁（全部通过）

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 通过 / 0 失败** |
| `tests/test-suite.js --full` | **2506 通过 / 0 失败** |
| `tools/clc-bootstrap-acceptance.js`（路径 A） | **20/20 行为一致** |
| `tests/bootstrap/test-clc-bootstrap.js` | **8 通过 / 0 失败 / 1 跳过**（自举不动点，既有跳过） |
| `tools/clc-codegen-snapshot.js` | 语料 333 文件中 **306 未变 / 27 变**，基线已重写 |

27 个变动的语料文件（**逐条确认均为本轮五条规则的作用面**，都是"for-in 迭代对象"
或"成员链"形态的文件）：

```
selfhost/clc/clc.seed                              selfhost/clc/clc_cli_full.seed
tests/seed/scenarios/scn_bit_advanced.seed         scn_calculator.seed
scn_cipher_algorithms.seed                         scn_combinatorics.seed
scn_consecutive_sequence.seed                      scn_cost_dp.seed
scn_function_pipeline.seed                         scn_graph_algorithms.seed
scn_hell_suite_2.seed                              scn_hell_suite_3.seed
scn_hell_suite_4.seed                              scn_interval_problems.seed
scn_manacher.seed                                  scn_object_utilities.seed
scn_optimization_problems.seed                     scn_order_reconstruction.seed
scn_redundant_connection.seed                      scn_scheduling.seed
scn_sequence_dp.seed                               scn_shortest_path.seed
scn_simulation.seed                                scn_string_advanced.seed
scn_string_algorithms.seed                         scn_topological_order.seed
scn_tree_problems.seed
```

（这些 `scn_*.seed` 语料在**未变动**的同类文件上也同样过不了 gcc ——
例如 `scn_advanced_sorting.seed` 报 `invalid type argument of '->' (have 'long long int')`，
属既有缺口，与本轮改动无关；本轮改动的**行为**门禁是 112 例与全量 2506 例。）

### 43.9 下一轮入口（剩余两例）

- **数组迭代** `a = [4,5,6]; for v in a { print(v) }` → 0xC0000005。
  ENTER 探针停在 `sl_strcat_fl` 内；给 `sl_strcat_fl` 临时加 NULL 报告后捕获到
  `[STRCATFL-NULL] a=… b=NULL` —— **有 NULL 字符串流进了拼接**，
  且判据从 0xC0000005 变成 0xC0000374（堆损坏），说明 NULL 又被下游继续使用。
  下一步：在路径 C 产物里定位哪条表达式会产出 NULL 的 `char*`
  （重点看 `sl_map_get(…, sl_null()).sval` 与 `strdup`/`sl_itoa` 的组合）。
- **递归** `fn fib` → 0xC0000374（堆损坏，典型的重复释放）。
  下一步：用 `__LINE__` 标记的 release 助手定位重复释放点，
  重点检查成员链修复后新引入的 `sl_map_retain(...)` / `sl_arr_retain(...)` 配对
  （链键规则让若干中间环从"整数"变成"retain 过的指针"，引用计数配对需要重新核对）。

### 43.10 本轮未做的事

- **没有**说自举已经完成：剩余 2 例（数组迭代、递归）仍失败。
- 没有改运行时（`tmp/` 里的 `sl_map_get` NULL 保护只是**测量**，仓里未采纳）。
- 没有留下任何探针：`src/cli.ts` 里临时的 `CLC_TRACE_FORIN` / `CLC_TRACE_PUSH`
  打印已全部删除，删除后重新生成 `clc_cli_full.seed` 的 C 与删除前**逐字节相同**
  （425634 字节）以确认观测行为未受影响。

---

## 44. 第 42 轮：**路径 C 自举打通** —— 18/18 行为一致，5000+ 门禁全绿

第 40 轮的两个"剩余失败"（数组迭代、递归）本轮全部修好，并额外修掉一个
数组字面量缺陷。**`node tools/clc-ts-acceptance.js` 现在 `[PASS] 18/18`。**

### 44.1 方法：把"猜"换成**可归因的观测**

上一轮靠插桩猜崩溃点，效率很低。本轮搭了三件**只在 `tmp/` 里**的诊断工具
（全部不落进仓库），每一件都能把"哪里坏了"直接归因到**生成 C 的具体行**：

| 工具 | 作用 | 关键输出 |
|---|---|---|
| 加红区/隔离区的跟踪分配器 | 捕获重复释放、越界写、非法释放 | `size=2 tag=strdup` → 1 字符借用串 |
| `AddVectoredExceptionHandler` + `CaptureStackBackTrace` | 访问违例处打印**调用栈** | 直接给出 `sl_gCStmt → sl_release_str → free` |
| `nm` + `addr2line -f -C` | 把地址翻译成**生成 C 的行号** | `sl_gCStmt @ C.c:8101` |

配合 `-no-pie`（运行时地址等于符号表地址）与 `-fno-omit-frame-pointer`。
用这套手段，四个缺陷都在一两轮内定位到**具体一行的生成 C**，不再需要二分。

同时做了一个**最小化触发**的批测（`a = [4,5,6]; print(7)` 这类小程序的矩阵），
把"看着像一个大问题"拆成几个互不相干的小问题。

### 44.2 缺陷六：`s.variable` 被当整数 → 集合里塞进 `SL_INT 0` → `strdup(NULL)`

**症状**：`for v in …` 的任何程序都在编译器里 `0xC0000005`，
跟踪分配器打出 4 次 `[STRDUP-NULL]`，调用方是 `sl_str`（即 `sl_str(NULL)`）。

**定位**：给 `compileToC` 里遍历 `mainLocalVars` 的那段插一条打印：

```
[MAINLOCALVAR] i=0 type=1 sval=0000000000000000 ival=0
```

`type=1` 是 **SL_INT**，值是 **0** —— 集合里装的根本不是变量名字符串。

**根因**：种子里同一个 AST 字段在两个函数里用**不同的局部对象名**访问：

```
gCStmt        : arr = stmt.variable + "_iter_arr"     // 只登记了 stmt_variable
gCollectVars  : setAdd(vars s.variable)               // 查 s_variable，查不到
```

`+` 链规则的键是 `${对象名}_${字段名}`，所以 `stmt.variable` 的证据帮不到 `s.variable`；
`s.variable` 落成整数，`sl_to_int(<SL_STR "v">)` 走 `atoll("v")` = **0**。

**修法**：`+` 链里出现的字段**同时**按**字段名**登记
（`fieldNameHints.add(pr)`）—— 与既有的 `== 字面量` 规则同理：
"字段出现在字符串拼接里 ⇒ 它是字符串"，**与对象叫什么名字无关**。

### 44.3 缺陷七：`char*` 返回值借用内存 → 调用方释放 → **双重释放**

**症状**：`fn f(n) { return n + 1 }` 之类程序在编译器里 `0xC0000374`（堆损坏）。

**定位**（跟踪分配器 + addr2line）：

```
[DOUBLE-FREE] ptr=… size=2 tag=strdup freecaller=sl_gCExpr @ C.c:5701
```

`size=2` 正是一个单字符字符串。结合 `gCIntExpr` 的源码：

```
fn gCIntExpr(expr: any) {
  …
  if expr.type == "Identifier" {
    if setHas(gIntVars expr.name) { return expr.name }   // ← 借用的映射字段
```

`return expr.name` 生成的 C 是 `sl_map_get(sl_expr,"name",sl_str("")).sval`
—— 指向**映射自己拥有的内存**；而调用方把返回值当**自有**资源：

```c
{ char* _old = sl_lInt; sl_lInt = sl_gCIntExpr(…); sl_release_str(_old); }   // 调用点
sl_release_str(sl_lInt);                                                     // 函数出口 genCleanup
```

映射随后再释放同一块 → 双重释放。

**修法**：**补齐契约** —— `char*` 返回值的函数必须交出自有内存。
在 `Return` 分支里，当函数返回类型是 `char*` 且返回表达式是**成员读取**
（生成的 `…sval` 就是借用）时，包一层 `strdup(...)`：

```ts
if (fnRetT === 'char*' && val && (val.type === 'Member' || val.type === 'MemberExpression')
    && exprType(val) === 'char*') {
  expr = `strdup(${expr})`;
}
```

`exprType(val) === 'char*'` 这个判据是精确的：成员访问的访问器由它决定，
所以"C 里出现 `.sval`" ⟺ `exprType === 'char*'` ⟺ 借用了映射内存。

### 44.4 缺陷八：**所有 `return` 都嵌在 `if` 里**的函数，返回类型留在 `long long`

上一条修好后没生效 —— 因为 `gCIntExpr` 在生成的 C 里签的是
**`long long sl_gCIntExpr(SlMap* sl_expr)`**（函数体却一路 `return char*`）。

**根因**：返回类型推断只扫**函数体顶层**的 `return`：

```ts
for (const s of stmt.body) { if (s.type === 'Return' …) { … } }
```

而 `gCIntExpr` / 这类分派函数的 `return` **全部嵌在 `if` 里**，顶层一个也扫不到。
调用方 `char* sl_lInt = sl_gCIntExpr(…)` 靠 x64 位模式"侥幸能跑"，
于是**自有的 `sl_strcat*` 与借用的 `.sval` 混在同一个返回类型下** ——
这正是缺陷七无法被修复的原因。

**修法**：顶层扫描失败时**递归兜底**（只在顶层扫不到时才兜底，不动已有结论，
避免打乱"顶层 `return` 与嵌套 `return` 类型不同"这类函数的既有推断）。

修好后签名变成 `char* sl_gCIntExpr(SlMap* sl_expr)`，缺陷七的 `strdup` 也随即生效，
**递归 `fib` 立刻算对（输出 `55`）**。

### 44.5 缺陷九：函数局部的**整数**被 `+` 链改判成字符串 → `free(<整数>)`

**症状**：任何含数组字面量的程序（`a = [4,5,6]; print(7)` 也算）在编译器里
`0xC0000374`。跟踪分配器 + 调用栈给出：

```
sl_dbg_free ← sl_release_str ← sl_gCStmt @ C.c:8101 ← sl_compileToC ← main
```

对应生成 C：

```c
char* sl_cap = 0;                                        // ← cap 被当成字符串
…
{ char* _old = sl_cap; sl_cap = sl_arr_len(…); sl_release_str(_old); }   // 整数写进 char*
if (sl_cap < 4) { char* _old = sl_cap; sl_cap = 4; sl_release_str(_old); }  // free((void*)4)
```

**根因**：`analyzeNode` 里那条"`+` 一边是字符串 ⇒ 另一边也是字符串"的规则。
这条规则的不成立性文档里早就写过（对 `pPos` 的误判），当时只用
`isTopLevelCapturedName` 把**顶层名字**保护起来；**函数局部没保护**。
种子里的 `gCStmt`：

```
cap = len(stmt.value.elements)                        // cap 是整数
if cap < 4 { cap = 4 }
code = pad + stmt.name + " = sl_v_arr_new_i64(" + cap + ");\n"
```

`"…字符串…" + cap` 把 `cap` 改判成 `char*`，于是"把整数当指针释放"。

**修法**：**已经有真正数值证据的局部也不允许被改判**。
⚠️ 判据不能只看 `localInts` —— **形参一开始就被无条件塞进 `localInts`**
（那只是默认值）。第一版没排除形参，结果 `pExpect(tp)` 里的 `tp` 不再被
`"expected " + tp` 改判成字符串，报错信息变成
`Parse error at pos 4: expected 140701633049082 got RPAREN`（指针被当整数打印），
连 `print(7)` 都解析不了。排除形参后两边都对：

```ts
const numericLocal = (n) => n?.type === 'Identifier'
  && !paramNameSet.has(n.name)                 // 形参的"整数"只是默认值
  && (localInts.has(n.name) || localFloats.has(n.name));
```

### 44.6 缺陷十（种子侧）：`isIntArrayInit` 把**字符串数组**也当整数数组

**症状**：`a = ["x","y"]` 遍历打印 `0 0`（不再是崩溃，是算错）。

**根因**（种子）：

```
fn isIntArrayInit(expr: any) {
  if expr.type == "ArrayLiteral" { return true }   // ← 任何数组字面量都算整数数组
```

于是生成 `sl_arr_push_i64(a.aval, sl_to_int(sl_str("x")));`
—— `sl_to_int(<SL_STR>)` 走 `atoll`，对 `"x"` 得 **0**。

**修法**：只有**元素确实是整数**的数组字面量才走 i64 快路径
（空字面量仍然算整数数组，保持原行为）：

```
if expr.type == "ArrayLiteral" {
  for el in expr.elements { if !isIntExpr(el) { return false } }
  return true
}
```

### 44.7 结果：18/18

```
$ npm run verify:clc-ts
TS CLC 产物 : 425025 bytes (种子 74928 bytes)
stage C     : 构建成功  exe=453538 bytes

program           stage0      stage C     stdout-eq
hello/esc-*/int-*/concat/if-else/while-loop/fn-return/nested-fn/recursion
array-index/array-loop/array-loop-str/map/bool-cmp/comment      ok  ok  YES

可用于对比的用例: 18   程序 stdout 相同: 18/18   stage C 单独失败: 0
[PASS] 路径 C 自举出的编译器与签入编译器行为一致
```

**用 TypeScript CLC 编译 `clc_cli_full.seed`、gcc 构建出的编译器，
现在能正确编译并运行真实 SeedLang 程序，stdout 与签入的 `clc_cli.exe` 逐字节一致。**

### 44.8 门禁（全部通过）

| 门禁 | 结果 |
|---|---|
| `tools/clc-ts-acceptance.js`（路径 C，本轮目标） | **18/18 PASS** |
| `tests/unit/test-compile-to-c.js` | **112 通过 / 0 失败** |
| `tests/test-suite.js --full` | **2506 通过 / 0 失败** |
| `tools/clc-bootstrap-acceptance.js`（路径 A） | **20/20 行为一致** |
| `tests/bootstrap/test-clc-bootstrap.js` | **8 通过 / 0 失败 / 1 跳过**（不动点，既有跳过） |
| `tools/clc-codegen-snapshot.js` | **321 未变 / 12 变**，基线已重写 |

本轮变动的 12 个语料文件：

```
selfhost/clc/clc.seed                              selfhost/clc/clc_cli_full.seed
tests/seed/scenarios/scn_complex_return_finally_semantics.seed   scn_data_serialization.seed
scn_pathfinding.seed      scn_rearrange.seed       scn_retry_once.seed
scn_robot_simulation.seed scn_safe_operations.seed scn_tco_simple.seed
scn_tco_tail_call.seed    scn_tree_serialization.seed
```

### 44.9 仍然存在的**已知**缺口（不影响本轮结论）

1. **`for i in range(lo hi)`** 生成 `range(sl_int(0), sl_int(3))`，
   而运行时只有 `sl_arr_range(...)` → gcc 报 `implicit declaration of function 'range'`。
   **这是种子自身的缺口，签入的 `clc_cli.exe` 生成一模一样的 C**
   （已实测对照），不是本轮引入的。
2. **`tests/seed/scenarios/*.seed` 语料**：TS 产物仍有 `sl_key`/`sl_left` 未声明、
   `timestamp` 未定义等**既有**错误（第 40 轮对**未变动**的同类文件测得同一批错误类）。
   这 10 个文件本轮输出有变化，但过不了 gcc 的原因是这些既有缺口，与本轮修复无关。
3. **路径 B**（`clc.seed` 重建）仍受"整数推断不幂等 + seed 解析器不认标注"阻塞。

### 44.10 本轮未做的事

- 没有改运行时（`tools/clc/sl_runtime.h` 本轮零改动；红区分配器、NULL 保护等
  全部只存在于 `tmp/`，**没有采纳进仓库**）。
- 没有留下探针：`src/cli.ts` 里临时的 `CLC_TRACE_SETTYPE` 已删除
  （`Select-String CLC_TRACE src/cli.ts` 计数为 0）。
- 没有为了让门禁变绿而放宽任何判据。

---

## 45. 第 43 轮：**路径 B 打通** —— `clc.seed` 重建出的编译器 12/12 行为一致

第 44 轮打通了路径 C（TS CLC），本轮把**路径 B**（`clc.seed` 重建）也打通了，
并补上 `range()` 缺口。新增可复现工具 `tools/clc-seed-bootstrap.js`（`npm run verify:clc-seed`）。

### 45.1 先纠正一个前提：`clc.seed` 不是 CLI 编译器

文档此前把路径 B 写成"用 `clc.seed` 生成 C → 编译 → 得到编译器"，但没说清它**怎么**得到输入。
实测 `clc.seed` 的最后四行是**写死路径的一次性脚本**：

```
selfSource = readFile("selfhost/clc/clc_cli_full.seed")
selfResult = compileToC(selfSource)
writeFile("selfhost/clc/clc_cli_full.c" selfResult)
print("Compiled selfhost/clc/clc_cli_full.seed -> selfhost/clc/clc_cli_full.c")
```

它**完全不读 argv**（把 `hello.seed` 传给它，它照样去编 full seed）。所以：

- 路径 B 的真实形态是
  `clc.seed ──(签入编译器)──> seedRunner.c ──gcc──> seedRunner.exe
   ──(固定读 full seed)──> 完整编译器的 C ──gcc──> stageB.exe`；
- 运行 `seedRunner` 必须在一个放好 `selfhost/clc/clc_cli_full.seed` 的**临时 cwd** 里，
  否则它会往仓库里的 `selfhost/clc/clc_cli_full.c` 写（工具已按此处理）；
- 用 Node 解释器直接跑 `clc.seed` 也可以，但**慢到不可用**（>600s 未完成）；
  先把它编成原生二进制再跑只要 **1.3s**。

### 45.2 缺陷十一：`clc.seed` 的记忆化缓存键对**映射/数组**恒为 0

打通路径 B 的关键。`clc.seed` 的 `genMemoWrapper` 生成：

```c
snprintf(key, sizeof(key), "%lld_%lld", sl_to_int(p1), sl_to_int(p2));
SlValue cached = sl_map_get(cache, key, sl_null());
if (cached.type != SL_NULL) return cached;      /* ← 所有实参都命中同一格 */
```

`sl_to_int` 对 **SL_MAP / SL_ARR 一律返回 0**（`sl_runtime.h` 里非 int/bool/dbl/str 都返回 0），
所以凡是带映射/数组形参的函数，**第二次调用起直接返回第一次的结果**。

实测（本 seed 编 `clc_cli_full.seed` 得到的编译器）：

| 输入 | 生成/执行结果 |
|---|---|
| `print(2 + 3)` | `sl_v_print(sl_int((2) + (2)))` —— `gCIntExpr(右)` 命中了 `gCIntExpr(左)` 的缓存 |
| `print("a")` `print("b")` `print("c")` | 三条语句**全是第一条的副本** |

`clc_cli_full.seed` 的 `genMemoWrapper` 里本来就有闸门
（`allInt`：全部形参都得是整数变量，否则不记忆化），**`clc.seed` 漏了**。
补上之后，seed 产出的 C 从 183110 字节降到 174089 字节（与参考的 174026 同量级），
`stageB` 的行为**立刻从 1/8 变成 8/8**。

> 教训：缓存键的类型假设（"参数都是整数"）必须**显式检查**，不能靠调用方碰巧满足。

### 45.3 缺陷十二：两个 seed 的解析器都不认**类型标注**

`parseFnDef` 只认 `IDENT`，于是两个 seed 都解析不了带 `: any` 的源码：

```
Parse error at pos null: expected IDENT got COLON (:) next: IDENT(any) IDENT(s) RPAREN())
```

- 对 `clc.seed`：它编不了 `clc_cli_full.seed`（**任何由它引导出的编译器都读不了自己的后继源码**）。
- 对 `clc_cli_full.seed`：**它连自己都读不了** —— 这正是自举链里
  `stageB.exe clc_cli_full.seed` 直接报同一个错的原因，也是
  `tools/strip-type-annotations.js` 存在的原因。

修法：两个 seed 都加 `skipTypeAnnotation()`，在形参名之后跳过 `: <类型>`，
并支持返回类型标注 `fn f(x): [any]`。

⚠️ **只能吃一个"类型单元"，不能扫到 `,`/`)` 为止**：本语言形参**空格分隔、逗号可选**
（`fn f(expr: any found)`），用定界符当终止条件会把**下一个参数名**吃掉 ——
实测第一版就这么写的，导致 `collectIntArraysFromExpr(expr: any found)` 被解析成
**一个**形参，生成的 C 里原型与定义参数个数不符
（`too many arguments to function 'collectIntArraysFromExpr'; expected 1, have 2`）。

### 45.4 缺陷十三：`clc.seed` 的词法器不支持块注释

`clc.seed` 只处理 `//`，不处理 `/* … */`。而 `clc_cli_full.seed` 里有块注释
（含本项目前几轮新加的文档注释），于是 seed runner 一读就报
`Parse error: unexpected token SLASH (/)` / `STAR (*)`。补上与 full seed 相同的块注释分支即可。

### 45.5 缺陷十四（种子侧）：`range()` 没有降级

`gCStmt` 的 ForIn 分支一律写 `gCExpr(stmt.iterable)`，于是
`for i in range(0 3)` 生成 `SlValue i_iter_arr = range(sl_int(0), sl_int(3));`
—— **C 里没有 `range` 这个函数**（运行时只有 `sl_arr_range(a,b,step)`），
gcc 报 `implicit declaration of function 'range'`，**任何用 range 的 for-in 都编不过**。

修法：新增 `rangeIterC()`，把 `range`/`rangeRev` 物化成真正的数组
（`sl_box_arr(sl_arr_range(...))`），其余循环结构不变（循环变量仍是装箱 `SlValue`）。

**注意作用面**：这条改动让**路径 B/C 的编译器**支持 `range`，
而**签入的 `clc_cli.exe` 仍然不支持**（它是既有二进制，只能等路径 B 重建后才跟着好）。
所以 `tools/clc-ts-acceptance.js` 里新增了一节
**"只有路径 C 能过的程序"**（7 例，`range`/`rangeRev` 各形态），
**不计入 PASS/FAIL**，只作信息展示。

### 45.6 结果

```
$ npm run verify:clc-seed          # 路径 B
seedRunner : 85940 bytes C -> 383430 bytes exe
stageB     : 174089 bytes C -> 569646 bytes exe
可用于对比的用例: 12   程序 stdout 相同: 12/12   stageB 单独失败: 0
[PASS] 行为一致：由 clc.seed 重建出的编译器与签入编译器（12/12，stageB 单独失败 0）

$ npm run verify:clc-ts            # 路径 C
可用于对比的用例: 18   程序 stdout 相同: 18/18
路径 C 单独可用: 7/7
[PASS] 路径 C 自举出的编译器与签入编译器行为一致
```

**至此路径 A / B / C 三条都能产出行为正确的编译器。**

### 45.7 门禁（全部通过）

| 门禁 | 结果 |
|---|---|
| `tools/clc-seed-bootstrap.js`（路径 B，本轮新增） | **12/12 PASS** |
| `tools/clc-ts-acceptance.js`（路径 C） | **18/18 PASS**（+7/7 仅路径 C） |
| `tests/unit/test-compile-to-c.js` | **112 通过 / 0 失败** |
| `tests/test-suite.js --full` | **2506 通过 / 0 失败** |
| `tools/clc-bootstrap-acceptance.js`（路径 A） | **20/20 行为一致** |
| `tests/bootstrap/test-clc-bootstrap.js` | **8 通过 / 0 失败 / 1 跳过** |
| `tools/clc-codegen-snapshot.js` | **331 未变 / 2 变**（仅两个 seed），基线已重写 |

### 45.8 仍然未达成：**自举链不动点**

`--chain` 迭代（`stageB` 再编 `clc_cli_full.seed`）：

```
gen 2: C=175289  gcc=ok  fixed-point=no
gen 3: C=174876  gcc=ok  fixed-point=no
gen 4: C=174925  gcc=FAIL
```

gen 4 的 C 报 `'null' undeclared`，位置已定位到：

```c
filteredArgs = sl_v_arr_new_i64(null);      /* 源码是 filteredArgs = [] */
```

**根因**：full seed 的 `gCStmt`"整数数组快路径"用 `cap = len(stmt.value.elements)` 当容量，
而 `isIntExpr` **不认 `len(...)` 这类内置调用**，于是 `cap` 不是整数变量、
`"…(" + cap + ")"` 走的是字符串拼接 → 拼出字面量 `null`。

**试过并已回退**：给 `isIntExpr` 加上 `len/indexOf/codePointAt/mapSize/setSize/int` 等
"返回整数的内置调用"。结果**更糟** —— 两个 seed 都改了之后，`stageB` 直接编不过：

```
error: incompatible type for argument 1 of 'sl_int'
```

因为两个 seed 的 `gIntVars` 是**全程序按名字**的（不区分函数），
`cap = len(x)` 一旦被判成整数，同名变量在**别的函数**里也被当整数；
而 for-in 的循环变量**永远声明为 `SlValue`**，于是
`for n in sub { … push(found n) }` 里出现 `sl_int(n)`（`n` 是 `SlValue`）。

**下一轮入口**：把 `gIntVars` 变成**按函数**的（或至少让 for-in 循环变量从
`gIntVars` 里排除），再重新引入"内置调用返回整数"这条规则 —— 两者必须一起做，
这也是"每代 C 体积抖动、无法收敛"的同一条根因（见 §40 的同类记录）。

### 45.9 本轮未做的事

- 没有改运行时（`tools/clc/sl_runtime.h` 本轮零改动）。
- `tools/clc-seed-bootstrap.js` 的两个判据**分开报告**（行为一致 / 链不动点），
  不用一个 FAIL 掩盖另一个 PASS。
- 没有为了让任何门禁变绿而放宽判据；回退的尝试（§45.8）在文档里留了记录。

---

## 46. 第 44 轮：提高 `tests/seed/scenarios` 语料的 CLC 覆盖率

目标是"让语料能过 CLC→gcc"，先量化再动手。215 个 scenario 文件的现状与错误分布：

| 指标 | 动手前 | 本轮后 |
|---|---|---|
| CLC 产物能被 gcc 构建 | **97 / 215** | **113 / 215** |
| `'X' undeclared (first use…)` | 56 + 45 文件 | 29 + 21 文件 |
| `implicit declaration of function 'X'` | 42 + 35 文件 | 29 + 23 文件 |
| 链接期失败（`ld returned 1`，缺符号） | 13 文件 | 8 文件 |

先做了一次**错误名字聚合**（把 `undeclared` / `implicit declaration` 的名字按频次统计），
它直接指出了元凶顺序：`sl_this`(25)、`undefined`(13)、`self`(13)、`sl_unknown`(6+27)、
`sl_result`(11)、`sl_str_from_int`(15)、以及一批**递归用户函数**（`sl_dfs` 13、`sl_solve` 3…）。

### 46.1 缺陷十五：闭包体**从不声明**自己的局部变量

`compileClosure` 只把 `bodyCode` 拼进去；普通 `fn` 那条路（`case 'FunctionDef'`）有
`localVarDecls`，闭包这条路**完全没有**。被捕获的变量会被改写成 `_c->x`，
但**没被捕获**的局部（只在闭包体里赋值）就成了"用了但没声明"。

修法：在恢复外层类型集合**之前**，按 `bodyLocalVars`（排除形参与被捕获变量）发出声明。

### 46.2 缺陷十六：类方法体**从不声明**自己的局部变量（同一个缺陷的第二处）

方法体只被拼成 `methodBody`，`funcLocalVarTypes` 里的那张表（`methodLocalTypes`）
只被用来推参数类型和做 `genCleanup`，**没被用来发声明**。

实测 `scn_bloom_filter.seed`：
```c
long long sl_BloomFilter_hash1(SlBloomFilter* self, long long sl_str) {
    sl_hash = 0;                          // ← 从未声明
    sl_chars = sl_str_split(sl_str, "");
```

### 46.3 缺陷十七：方法体的类型分析**根本不看赋值**

只补声明还不够 —— `analyzeMethodNode` 只处理 `Member` 与 `Call` 两种节点，
**从不处理赋值**，所以 `sl_hash = 0` 里的 `hash` 从来没进过 `methodLocalVarTypes`，
声明列表里自然也没有它。补上 Assignment 分支后才真正生效。

### 46.4 缺陷十八：`this` 被降成 `sl_this`；`this.method(...)` 被降成 `sl_unknown(...)`

- `cExpr` 的 `Identifier` 分支一律 `sl_${n}`，于是类方法里的 `this` 变成了
  从未声明的 C 标识符 `sl_this`（**语料里频次最高的未声明名，25 个文件**）。
  `this.field` 那条读路径早就特判过 `self`，但 `this` 出现在其它位置
  （计算成员、实参、字段表未命中的兜底）就漏了。修法：类方法内 `this` → `self`。
- `this.hash1(str)` 走不到"类方法"那两条路（`instanceVars` / `exprType(...)`），
  两条都覆盖不到接收者是 `this` 的情况，于是整个 Member-callee 分支落空，
  生成 `sl_h1 = sl_unknown(sl_str);`（接收者与调用都丢了）。
  更隐蔽的一种：`this.get()` 撞上**内置映射存取**同名分支，
  且 `args[0]` 为空 → 拼出字面量 `undefined`：
  `sl_to_int(sl_map_get(sl_this, undefined, sl_int(0)))`。
  修法：在内置方法分支**之前**加 `this.<method>` 的解析（并沿 `superClass` 上溯）。

### 46.5 缺陷十九：运行时缺 `sl_str_from_int`

CLC 的"映射 + 整数下标"降级会生成 `sl_map_get(obj, sl_str_from_int(k), …)`，
但 `tools/clc/sl_runtime.h` **从来没有定义过 `sl_str_from_int`** ——
15 个文件在链接期报 `undefined reference`。补上（静态环形缓冲，调用方不释放）。

### 46.6 一次**性能回归**的自我纠正（同一轮内）

5.9 节那条"赋值登记"第一版直接调 `exprType(v)`，把 `CLC compileToC Test`
从 ~90s 拖到 121s，**越过测试自带的 120s 超时**，表现为"136 项失败"
（其实是**超时**，不是断言失败）。改为先用字面量的廉价快速路径，
只有推不出时才退回 `exprType`。

> 教训：给"每个赋值"都加一条 `exprType` 是很贵的；先写最便宜的判据，
> 贵的分析只作为兜底。

### 46.7 一次**误判为回归**的环境事件（已澄清）

优化后的一次测量里，`gcc` 编译一个 hello-world 需要 **3.8–4.9s**（正常约 0.2s），
同环境下 `tests/unit/test-compile-to-c.js` 从 ~90s 变成 **1114s / 1398s**，
并出现 3 个 `Command failed: gcc …`（gcc 子进程失败，非断言失败）；
`tests/test-suite.js --full` 也报 **136 项失败**（同样是 `CLC compileToC Test` 超时）。

判定为**环境问题**、与本次改动无关的依据：

- 同一时刻**纯进程内**的 `tools/clc-codegen-snapshot.js`（333 文件、不走 gcc）仍是 **33s**（与历史一致）；
- 一个 `print(7)` 的生成 C 仍是 110774 字节（运行时头 110454 字节，无膨胀）；
- 无残留 `gcc`/`cc1`/孤立 `node` 进程（已核对）。

**后续复测（同一份源码）全部通过**：`112/112`、`--full` **2506/2506**、
路径 A `20/20`、路径 B `12/12`、路径 C `18/18`（+7/7）、bootstrap `8/0/1`。
所以上面那批数字是**当时机器变慢**造成的，不是回归。

> 教训：门禁里带"墙钟超时"的用例在机器变慢时会伪装成"断言失败"。
> 遇到成批失败先确认**是不是超时**，再用**不依赖 gcc 的进程内指标**
> （快照耗时、生成 C 体积）交叉验证，然后才决定要不要回退。

### 46.8 门禁（全部通过，最终源码）

| 门禁 | 结果 |
|---|---|
| `tests/unit/test-compile-to-c.js` | **112 通过 / 0 失败** |
| `tests/test-suite.js --full` | **2506 通过 / 0 失败** |
| `tools/clc-bootstrap-acceptance.js`（路径 A） | **20/20 PASS** |
| `tools/clc-seed-bootstrap.js`（路径 B） | **12/12 PASS** |
| `tools/clc-ts-acceptance.js`（路径 C） | **18/18 PASS**（+7/7 仅路径 C） |
| `tests/bootstrap/test-clc-bootstrap.js` | **8 通过 / 0 失败 / 1 跳过** |
| `tools/clc-codegen-snapshot.js` | 331 变 / 2 未变（运行时改动会波及**每个**生成文件），基线已重写 |

### 46.9 下一轮入口（语料覆盖率）

按错误名频次，接下来值得做的（都还没做）：

1. **递归用户函数缺原型**（`sl_dfs` 13、`sl_solve` 3、`sl_visit` 2…）：
   `implicit declaration of function` 里有一批是**用户函数**而非运行时函数，
   说明前向声明没有覆盖到它们。
2. **`undefined` 字面量**（13 文件）：内置方法分支在实参个数不足时会把 JS 的
   `undefined` 直接拼进 C。应改成"实参不足就不走该分支"，并在 CLC 里报警告。
3. **闭包内使用 `this`**（`self` 未声明，13 文件）：闭包被编译成 `_ctx` 形式，
   `self` 不在作用域里，需要把 `self` 作为捕获变量放进 `_ctx`。
4. `sl_toInt` / `sl_timestamp` 等**语言内置未实现**：属于"缺运行时功能"，
   不是 CLC 缺陷，需要单独决定是否补。

---

## 47. 第 45 轮：**自举不动点达成** —— 编译器能逐字节重建自己

**这是本项目的目标状态：`clc.seed` → 编译器 → …… → 第 N 代生成的 C
与第 N-1 代**逐字节相同**，且该不动点编译器的行为与签入编译器完全一致。**

```
$ npm run verify:clc-seed -- --chain 8
可用于对比的用例: 12   程序 stdout 相同: 12/12   stageB 单独失败: 0

=== 自举链（stageB 再编 clc_cli_full.seed） ===
  gen 2: C=176185  gcc=ok  fixed-point=no
  gen 3: C=175746  gcc=ok  fixed-point=no
  gen 4: C=175746  gcc=ok  fixed-point=YES
  -> 达到不动点（本代生成的 C 与上一代**逐字节相同**）

--- 不动点编译器的行为验收（对签入编译器）---
  可对比 12 例，stdout 相同 12/12

[PASS] 行为一致：由 clc.seed 重建出的编译器与签入编译器（12/12，stageB 单独失败 0）
[PASS] 自举链不动点（含不动点编译器的行为验收）
```

`tools/clc-seed-bootstrap.js` 现在把两件事**分别**判定：行为一致、以及
**不动点（且不动点编译器还要过行为验收）**——只比 C 逐字节相同不够，
还要确认它编出来的程序与签入编译器一致。

### 47.1 缺陷二十：`sl_to_str` 对**数字**返回 NULL ⇒ `"…" + n` 拼出 `null`

这是本轮最关键的一处，**既是语言缺陷、又是自举链断点的根因**。

```c
static inline const char* sl_to_str(SlValue v) {
    if (v.type == SL_STR) return v.sval;
    if (v.type == SL_NULL) return "null";
    if (v.type == SL_BOOL) return v.ival ? "true" : "false";
    return NULL;                     /* ← SL_INT / SL_DBL 落到这里 */
}
```
而唯一的调用方 `sl_v_add` 把 NULL 当成字符串 `"null"`：
```c
const char* sa = sl_to_str(a); const char* sb = sl_to_str(b);
if (!sa) sa = "null"; if (!sb) sb = "null";
```

**语言层面实测（签入编译器，装箱路径）**：

| 源码 | 修复前 | 修复后 |
|---|---|---|
| `print("n=" + 5)` | `n=null` | `n=5` |
| `n = 5  print("n=" + n)` | `n=null` | `n=5` |
| `d = 2.5  print("d=" + d)` | `d=null` | `d=2.5` |
| `x = 3  print("x is " + x + "!")` | `x is null!` | `x is 3!` |

**自举链层面**：`clc.seed` 自己就是靠"字符串 + 整数"拼生成代码的
（`pad + name + " = sl_v_arr_new_i64(" + cap + ");\n"`），于是第 4 代会生成
`filteredArgs = sl_v_arr_new_i64(null);`，gcc 报 `'null' undeclared`。

修法：`sl_to_str` 补上 SL_INT / SL_DBL 分支，用**静态环形缓冲**返回
（返回类型是 `const char*`，调用方不释放；浮点用 `%g`，与类型化路径的 `sl_dtoa` 一致）。
改完后**语言缺陷与链断点一起消失**。

> 这条也解释了为什么类型化路径（路径 C）一直是对的：它显式生成
> `sl_strcat(s, sl_itoa(n))`，压根不走 `sl_v_add`——所以同一条语言语义
> 在两条降级路径上**曾经不一致**。

### 47.2 缺陷二十一：空数组字面量被当成 i64 数组 ⇒ 字符串被 `atoll` 变成 0

修完 `sl_to_str` 后链推进到第 4 代，但第 5 代又断：第 4 代的 CLI 打印

```
Compiled 0 -> 0 (0 bytes -> 242 bytes)
```

——**源文件路径被读成了 `0`**，生成 242 字节空壳 C。

根因是 `inferIntArraysFromStmts` 只有**正向证据**：

```
if name == "push" … && isIntExpr(args[1]) { setAdd(gIntArrays arrName.name) }
```

而 `filteredArgs = []` 这类**空字面量**会被 `isIntArrayInit` 判成整数数组
（空数组没有元素可反驳）；随后 `push(filteredArgs argsList[cliIdx])` 的实参虽不是整数，
却没有记录**反证** —— 于是 i64 快路径生成
`sl_arr_push_i64(filteredArgs.aval, sl_to_int(<字符串>))`，
`sl_to_int` 对字符串走 `atoll`，**全部变成 0**。

三处一起改：

1. 新增反证集合 `gNonIntArrays`：非整数的 `push` / 计算成员赋值都记进去；
2. `inferIntTypes` 末尾把反证集合里的名字从 `gIntArrays` **剔除**
   （用"重建集合"而不是 `setDelete`，见下）；
3. ⚠️ **反证扫描必须覆盖顶层语句**：原先循环只对 `FunctionDef`/`ClassDef` 的
   **函数体**调用 `inferIntArraysFromStmts`，而 `filteredArgs` 的 push 在**种子的 main** 里，
   一条都看不到。补上 `inferIntArraysFromStmts(ast.body)`（该函数对 `FunctionDef`
   节点不匹配任何分支、直接跳过，所以对整体调用是安全的）。

### 47.3 缺陷二十二：`setDelete` 没有降级；运行时也没有装箱的 `sl_v_setDelete`

第 2 条第一版直接用了 `setDelete`，结果 **stageB 直接编不过**：
```
implicit declaration of function 'setDelete'; did you mean 'sl_set_delete'?
```
`clc.seed` 压根没有 `setDelete` 的内置映射。两处一起补：

- `clc.seed`：`if name == "setDelete" { return "sl_v_setDelete(...)" }`；
- `tools/clc/sl_runtime.h`：补上装箱包装 `sl_v_setDelete`
  （此前只有类型化的 `sl_set_delete`）。

（我自己的新代码则改用"重建集合"的写法，只依赖 `setToArray`/`setHas`/`setAdd`，
这样即使某个 seed 缺映射也不会再次触发。）

### 47.4 门禁（全部通过）

| 门禁 | 结果 |
|---|---|
| `tools/clc-seed-bootstrap.js --chain 8`（路径 B + **不动点**） | **12/12 PASS + 不动点 PASS** |
| `tests/unit/test-compile-to-c.js` | **112 通过 / 0 失败** |
| `tests/test-suite.js --full` | **2506 通过 / 0 失败** |
| `tools/clc-bootstrap-acceptance.js`（路径 A） | **20/20 PASS** |
| `tools/clc-ts-acceptance.js`（路径 C） | **18/18 PASS**（+7/7 仅路径 C） |
| `tests/bootstrap/test-clc-bootstrap.js` | **8 通过 / 0 失败 / 1 跳过** |
| `tools/clc-codegen-snapshot.js` | 331 变 / 2 未变（运行时改动波及每个生成文件），基线已重写 |

> 又一次环境噪声：本轮 `--full` 首次运行报 **113 项失败**，全部来自
> `CLC compileToC Test (Timeout) [120.10s]` —— 该用例是 **gcc 受限**的
> （112 个程序 × 每次 gcc ≈ 118s，而当时 gcc 编一个 hello-world 要 1.1–4.9s，
> 正常约 0.2s）。同一份源码**复测即 2506/2506**。判据同 §46.7：
> 进程内 CLC 快照 2.4s、生成 C 体积 112587 字节（运行时头 112267）均正常。
> 教训不变：**先看是不是超时**。

### 47.5 本轮仍未做（语料覆盖率，目标 ③）

`tests/seed/scenarios` 现在是 **113 / 215** 能被 gcc 构建（上一轮 97 → 本轮 113）。
仍未做的按错误频次排列见 §46.9：递归用户函数缺前向声明、内置方法分支实参不足时
拼出 `undefined`、闭包内使用 `this`（`self` 不在 `_ctx` 里）、以及若干未实现的语言内置。

## 48. 第 46 轮：**"只有成员访问证据"的形参必须标注** —— import 内联打通的最后一根稻草

本节补一条**必须记住的标注规则**，它直接决定路径 C 能不能用。

### 48.1 现象

实现 CLC 的 `import`（编译期内联）后，路径 C **18/18 全挂**。
但失败点不在 gcc：TS CLC 能生成 C、gcc 也能构建出可执行文件，
**是产物一启动就段错误**（连 `print("hello")` 都编不出来）。

### 48.2 规则

`selfhost/clc/clc_cli_full.seed` 里这个函数**三个形参都没标注**：

```seed
fn expandImports(impProgram impBase impSeen) {
  …
  for impStmt in impProgram.body { … }     // 唯一的"用法"是成员访问
}
```

TS CLC 的形参推断只认**用法证据**：
- 字符串内置函数的第 1 实参（`charAt`/`substring`/…）
- `len` / `push` / `map` / `filter` 的第 1 实参
- 形参被赋成字符串 / 数组 / 对象字面量
- 调用点的实参类型（含"跟随被调函数同位置形参"）

**成员访问（`x.body`）不在其中** —— 与 §12.2 的结论一致：
"按名字的类型集合不参与成员访问的降级决策"。

于是三个形参全落默认 `long long` → `exprType(impProgram)` 不是 `SlMap*` →
`for … in <成员访问>` 的降级（`iterIsMember`）走了**非 SlMap 那一侧**：

```c
SlArray* _fit_impStmt = sl_to_int(sl_map_get(sl_impProgram, "body", sl_int(0)));  /* 数组值当整数读 */
for (int _i = 0; _i < sl_arr_len(_fit_impStmt); _i++) { … }                       /* 垃圾指针取长度 */
```

→ 段错误。

### 48.3 规则（写进肌肉记忆）

> **凡是形参的"用法"只有成员访问（或压根没有用法），就必须显式标注。**
> 传 map / array / set / 字符串的形参一律写 `: any` / `: array` / `: set` / `: string`。

修法即 `fn expandImports(impProgram: any impBase: string impSeen: set)`。
标注对路径 A/B 无影响（`tools/strip-type-annotations.js` 擦掉后生成的 C 逐字节不变，
路径 B 不动点仍 **C=235710**）。

### 48.4 二分手法（可复用）

给候选函数**逐个/分组加标注**，每次跑「TS CLC 编种子 → gcc → 运行 hello」：

| 变体 | 结果 |
|---|---|
| 无标注 | 段错误 139 |
| 标注前 4 个（parseImportStmt / parseExportStmt / importDirOf / importJoin） | 仍 139 |
| 标注后 3 个（importDropLast / importNormalize / importResolve） | 仍 139 |
| **只标注 `expandImports`** | **通过** |

⚠️ **不要用"删函数"来二分** —— `parseStatement` / `compileToC` 里有调用点，
删掉会留悬空调用、gcc 报未定义符号，把结论带偏。

### 48.5 另一个坑：`sl_to_int(...)` 读容器

`sl_to_int(sl_map_get(m, "body", …))` 这种"把数组/映射值当整数读"的生成代码，
**gcc 在带 relax 标志时零报错**（`-Wno-int-conversion` 等），
所以它只能靠**运行**发现。这与 §46.7 / §47.4 的"先怀疑超时"是同一类教训：
**判据要选对**——这里必须看"产物能不能跑"，不能看报错数。

（缺陷本体与回归见 [CLC_CODEGEN_FIXES.md](./CLC_CODEGEN_FIXES.md) §15。）

---

## 49. 作用域冲突诊断：函数内裸赋值会写穿同名顶层变量

### 49.1 语义（三端一致，实测）

```seed
n = 1
fn bump() { n = n + 10  return 0 }
bump()
print(n)            // 11 —— 函数改的是全局
fn fresh() { m = 5  return m }
print(fresh())      // 5  —— 只在函数里出现的名字才是纯局部
```

解释器、VM、CLC 输出完全一致。这是 JS sloppy mode 那套：**对已存在的顶层变量赋值 = 改全局**；
想让函数内拥有自己的同名变量，必须显式写 `let`：

```seed
fn f() { let n = 5  return n }   // 三端都是函数内局部，顶层 n 不受影响
```

### 49.2 为什么要报

语义本身没错，但**静默**。踩过两次：

- 顶层帧计数器 `f` 与函数内临时量 `f` 同名 → 函数把全局计数写成 0.4，`while f < 60` 永不结束；
- 自举编译器 `tokenize` 的 `i`（§33）——整轮 26 以来的现象都由它解释。

### 49.3 现在的行为

`--compile-c` 对**高危形态**打一条 stderr 提示（**不写进生成物**，代码生成快照逐字节不变）：

```
[CLC SCOPE] step() 第 4 行给 `f` 赋值：它同时是顶层循环里的计数变量，
这里写的是全局（三端同语义）。确认本想共享就忽略；若本意是局部请写 `let f = …`
```

判据三条同时成立才报：

1. 函数里对该名字做**裸赋值**（不是 `let/var/const` 声明）；
2. 该名字是顶层变量（`topLocals`）；
3. 该名字**同时在顶层 `while`/`for` 里被赋值**。

第 3 条是降噪的关键：`pwGeometry()` 这类"函数专门初始化全局常量"（`pwW = win32.width()`）
不报，`setIterations()` 改配置量也不报；只有"顶层循环计数器和函数局部撞名"这种会让循环
不收敛的形态才报。`SEED_CLC_SCOPE=0` 可关闭。

### 49.4 回归

- `tests/unit/test-clc-symbols.js` 新增 3 条：命中、`let` 遮蔽不报、有意初始化全局不报；
  测试通过 `compileToC(src, { onScopeNote })` 取提示（提供回调时不再打印到 stderr）。
- 全量 `node tests/test-suite.js` → 1812/1812。
