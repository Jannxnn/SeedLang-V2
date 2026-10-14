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
