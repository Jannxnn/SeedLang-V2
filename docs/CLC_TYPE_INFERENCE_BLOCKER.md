# CLC 类型推断的架构性障碍（自举路径 C 的实测诊断）

> 本文记录为了打通**路径 C**（用 TS CLC 编译 `clc_cli_full.seed` 得到可用编译器）
> 所做的实测诊断。结论：障碍不是若干个独立 bug，而是**推断过程本身缺少统一的
> 不动点求解**。相关文档：[BOOTSTRAP_STATUS.md](./BOOTSTRAP_STATUS.md)（自举现状）、
> [CLC_CODEGEN_FIXES.md](./CLC_CODEGEN_FIXES.md)（已修的代码生成缺陷）。

## 0. 复现（3 条命令）

```bash
npm run build
node dist/cli.js --compile-c selfhost/clc/clc_cli_full.seed -o rebuilt.c
gcc -O1 -w -o rebuilt.exe rebuilt.c -lm      # 需要 PATH 含编译器目录，见 CLC_CODEGEN_FIXES.md §0
```

结果是**上千条类型冲突**，全部形如：

```
error: passing argument 1 of 'sl_map_get' makes pointer from integer without a cast
error: invalid type argument of '->' (have 'long long int')
error: assignment to 'char *' from 'long long int' ...
```

`rebuilt.c` 能生成（390 KB），但**编不过**，所以路径 C 目前仍不可用。

## 1. 已定位并修复的 3 个具体成因

这三条都**已修**，且 `tests/unit/test-compile-to-c.js` 112/112 与
`tests/test-suite.js --full` 2498/2498 全绿（无回归）。

### 1.1 函数形参类型推断被 `!topLocals.has(...)` 整体禁用

`collectLocalVars` 做的是**整程序**扫描，所以**每个函数的形参名都会进 topLocals**。
而 `analyzeFunctionTypes` 里所有"按用法推形参类型"的规则都写着
`if (!topLocals.has(args[0].name)) setType(...)` —— 这条 guard 本意是"别动顶层变量"，
实际效果是**对形参永不成立**，于是形参类型推断等于没有。

修法：引入 `funcOwnedLocals`（每个函数自己拥有的局部名 = 形参 + 函数体内被赋值的名），
用 `isTopLevelCapturedName()` 取代裸的 `topLocals.has()` 判断。

### 1.2 同名遮蔽：函数内的局部变量被当成顶层全局

```
t = null                          # 顶层
fn pExpect(tp) { ... t = pPeek() ... }   # 局部的 t
```

`collectLocalVars` 把两处 `t` 归为同一个 topLocal，于是函数内的 `t` 被当作全局，
`localInts.add('t')` 被跳过 —— `t` 保持 `long long`，
生成 `sl_map_get(sl_t, "type", ...)`。这一类是**最大宗**。

修法：同样用 `funcOwnedLocals` 判定，函数内被赋值的名字一律按**局部**处理。

### 1.3 容器/内置函数的实参类型没有统一登记

`mapSet(gKeywordsMap "fn" "FN")` 里的 `gKeywordsMap` 只能是映射，但没有任何规则
反推这一点（`gKeywordsMap = map()` 还被误判成 `SlArray*`）。原来的
`stringFuncs1stArg` 清单只覆盖字符串/数组，且只在函数体内生效。

修法：
- 新增声明表 `BUILTIN_ARG_TYPES`（`mapGet`/`mapSet`/`setAdd`/`push`/`charAt`… 的
  "第 N 个实参必须是什么类型"），函数内与顶层共用；
- `map()` 零/单参调用判为 `SlMap*`（`arr.map(fn)` 是方法调用，走另一分支），
  `set()` 零参判为 `SlSet*`；新增 `setVars` 与 `varType` 的 `SlSet*` 出口。

## 2. 实测效果：修好了 4 类，但**净增**了错误

对比 HEAD 版 `cli.ts` 与当前版（两者都是 `npm run build` 后重新生成 `rebuilt.c` 再 gcc）：

| | HEAD 版 | 当前版 |
|---|---|---|
| gcc 报错总数 | **1254** | **1538** |
| `sl_map_get` 实参 1 | 832 | **1180** |
| `sl_set_has` / `sl_set_add` 实参 1 | 46 + 44 | **0** ✅ |
| `sl_str_charAt` 实参 1 | 41 | **0** ✅ |
| `invalid type argument of '->'` | 0 | **42** ❌ |

**读法：**

- §1.1/§1.2/§1.3 的修复**确实生效**：集合类、`charAt` 类错误整类消失。
- 但 §1.3 里"把顶层数组字面量的元素类型提前登记"这条**过度推断**了：
  它把 `SlArray*` 标给了本不该是数组的变量，于是代码生成走了数组取值路径
  （`sl_arr_getval(...)->...`），反而新造出 42 条 `->` 错误，并把
  `sl_map_get` 一类推高到 1180。
- 单独 A/B 这条预登记：开 = 1538，关 = 1653 —— 它是**局部正收益**，
  但它同时掩盖/暴露了别的路径，所以**总数不是单调指标**。

**结论：错误总数在不同类别之间搬家，说明"再补一条规则"不会收敛。**
这正是 §3 要解决的问题。

## 3. 根因：推断过程没有统一的不动点

CLC 的类型信息散落在**十几条彼此有先有后却互为前提的 pass** 里：

| 信息 | 生产者 | 消费者 | 冲突 |
|---|---|---|---|
| `arrayVars` | topLocals 循环 | `exprType('arr[i]')` | 算元素类型要先知道它是数组，而"知道是数组"又发生在算元素类型之后 |
| `arrayElementTypes` | topLocals 循环 | `exprType('arr[i]')` | 同上 |
| `funcReturnTypes` | `analyzeFunctionTypes` | 调用点的 `exprType` | 按源码顺序，被调函数可能定义在后面 |
| `funcParamTypes` | `analyzeFunctionTypes` | 跨函数实参推断 | 形参类型只能由调用点得知，而调用点分析又依赖形参类型 |
| 顶层变量类型 | 符号分析**之后**的循环 | 函数体分析 | 函数体分析期间看不到顶层容器类型 |

我实际观察到的一次具体死锁（已修，但性质是通病）：

```
tokens = [{ type: "EOF" value: "" }]
fn take() { t = tokens[i] ... return t }
```

`exprType('tokens[i]')` 需要 `arrayVars.has('tokens')` 成立才去查 `arrayElementTypes`，
而 `arrayVars` 是在**符号分析之后**才填的 → 函数体分析期间 `tokens[i]` 永远返回
`long long` → `take()` 返回 `long long` → 调用方 `t = take()` 也是 `long long`。
把预登记提到分析之前能修好**这一条链**（已实测），但每修一条链就会让另一条
原本被掩盖的路径暴露出来，错误总数只是在不同类别之间搬家。

**这就是为什么"再来一个补丁"不会收敛。**

## 4. 建议的下一步（需要决策）

要真正打通路径 C，应该把上述 pass 合并成**一个带工作表的约束求解**：

1. 收集约束（而不是在遍历中就地写结论）：
   - `x = <expr>` → `type(x) ⊒ type(expr)`
   - `f(a₁…aₙ)` → `type(paramᵢ of f) ⊒ type(aᵢ)`
   - `arr[i]` → `type(elem of arr) ⊒ type(result)`
   - `return e` → `type(f) ⊒ type(e)`
   - 内置表 `BUILTIN_ARG_TYPES` 作为硬约束
2. 用工作表算法迭代到不动点（这些约束都是单调的 `⊒`，必然收敛）；
3. 冲突时**由外向内**取更具体的那个类型，并记录诊断，而不是静默取默认值 `long long`。

规模估计：新增约 400–700 行，替换现有 12+ 条零散 pass 的职责。
风险：会触及 `src/cli.ts` 里几乎所有类型决策点，
**必须靠 `test-compile-to-c.js`（112 例）+ 全量 2498 例兜底**。

在动手之前需要确认：
- 是否接受这个规模的重构？
- 还是先接受"路径 C 暂不可用"，把精力放在别处？

## 5. 当前仓库状态

- `src/cli.ts`：改动通过全部 2498 例（无回归）。其中
  - §1.1（`funcOwnedLocals` 取代裸 `topLocals.has` 判断）与 §1.2（同名遮蔽）
    是**明确的 bug 修复**，建议保留；
  - §1.3 的 `BUILTIN_ARG_TYPES` 表同样建议保留；
  - **"顶层数组字面量元素类型提前登记"这条建议撤回或重做** ——
    实测它会过度推断出 `SlArray*`，新增 42 条 `->` 类型错误（见 §2）。
    它在 A/B 里是局部正收益（1538 vs 1653），但属于"用一种错换另一种错"，
    正确做法应由 §4 的约束求解统一处理。
- `selfhost/clc/clc_cli_full.seed`：**未改动**。
- 签入的 `selfhost/clc/clc_cli.exe`：**未改动**，仍是唯一可用的编译器（路径 A）。
- 路径 B（由 `clc.seed` 重建）与路径 C（TS CLC 编全量 seed）：**均仍不可用**。

> ⚠️ **上面这条结论已过期，见 §6。** 本节其余内容保留为当时的实测记录。

## 6. 后续更新（2026-10-15）：路径 B / C 均已打通，本文的"架构性障碍"结论被推翻

**结论先行**：三条自举路径现在**全部可用**（见 [BOOTSTRAP_STATUS.md](./BOOTSTRAP_STATUS.md) §1）：

| 路径 | 现状 |
|---|---|
| A（签入 exe） | 20/20，生成 C 逐字节相同 |
| B（`clc.seed` 重建） | 13/13 + 自举链第 4 代**逐字节不动点** |
| C（TS CLC 直编全量 seed） | 18/18 + 7/7 仅 C 可用的 `range` 用例 |

### 6.1 关键更正：路径 C 的最后一根稻草不是"缺不动点求解"，而是**缺类型标注**

本文 §3 断言"再补一条规则不会收敛、必须上约束求解"。这个判断对**当时的失败形态**成立，
但对最终打通路径 C 而言是**过度归因**：真正卡住的是一条**具体的、可局部修掉的**缺陷 ——

> `selfhost/clc/clc_cli_full.seed` 里 `expandImports(impProgram impBase impSeen)`
> **没有任何类型标注**。TS CLC 的形参推断只认"用法证据"（字符串内置首参、
> `push/len/map/filter` 首参、赋值字面量、调用点实参），**成员访问（`impProgram.body`）
> 不算证据** → 三个形参全落默认 `long long` → `for impStmt in impProgram.body` 的降级
> 走错分支，生成 `sl_to_int(sl_map_get(impProgram,"body",…))`（把**数组值当整数读**）
> 再接 `sl_arr_len(垃圾)` → **产物一启动就段错误**。

修法就是把形参标上类型（`impProgram: any impBase: string impSeen: set`），**不需要**本文 §4
提议的 400–700 行约束求解重构。

**方法论教训**：本文用"gcc 报错总数"当收敛指标，而该指标在不同错误类别之间搬家时会失真
（§2 已观察到 1254 → 1538 的净增）。**"错误总数不降"不等于"补规则没用"** ——
本次真正的判据是**可执行文件能否跑起来**（段错误 vs 正常输出），而不是报错计数。

### 6.2 同时修掉的第二个既有缺陷（TS CLC 代码生成）

`src/cli.ts` 的 while 循环 StringBuilder 优化里，`\bsl_<v>\b → _sb_<v>.data` 是**无差别**替换：
循环体里 `seg = ""` 被改写成 `_sb_seg.data = strdup("")` 却**不重置 `.len`**，
后续 `sl_sb_append` 从**错误偏移**写入 → 静默错值。
- 最小复现：`fn tail(s){ seg=""; while(i<n){ c=charAt(s i); if(c=="/"){seg=""} else {seg=seg+c} }; return seg }`
  → `tail("ab/cd")` 返回**空串**（应为 `cd`）。
- 它让 CLC 的编译期 import 内联在路径 C 下永远失败（种子里的 `importNormalize` 正是这种写法）。
- 该缺陷在 `HEAD` 就存在，非本次引入；修法是这类循环**放弃该优化**、回退朴素 `sl_strcat_inplace`。

### 6.3 现在还要不要做 §4 的约束求解？

**需要重新评估，不再是"不做路径 C 就不可用"的阻塞项。** 支持做的理由仍在
（类型信息散落在十几条互为前提的 pass 里，见 §3），但它的收益应重新按
[CLC_CONSTRAINT_SOLVER_STATUS.md](./CLC_CONSTRAINT_SOLVER_STATUS.md) 的实测口径衡量 ——
那里记录了解算器已实现但**默认关闭**（接进 codegen 会推高 bootstrap 报错数）。

