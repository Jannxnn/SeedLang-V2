# CLC 结论仲裁：用 C 编译器当裁判（第 3 轮）

> 承接 [CLC_CONSTRAINT_SOLVER_STATUS.md](./CLC_CONSTRAINT_SOLVER_STATUS.md)。
> 那份文档的结论是"约束求解器信息量已超过旧逻辑，但接进 codegen 反而让 bootstrap 变差"。
> 本文用**编译结果**（而不是类型字符串）定位原因，并记录已修的缺陷与未修的事实。

## 1. 工具：`tools/clc-adjudicate.js`

同一个 seed 文件，在多种 `SEED_CLC_SOLVER` 模式下分别生成 C、分别交给 gcc，
比较**真实的编译结果**（是否编过、错误数、错误类别净变化）。

```bash
node tools/clc-adjudicate.js selfhost/clc/clc_cli_full.seed
node tools/clc-adjudicate.js --corpus --modes "",params,all
```

## 2. 用仲裁工具找到的机制

在 bootstrap（`clc_cli_full.seed`）上跑仲裁，`params` 相对默认模式的**错误类别净变化**：

```
+  119  passing argument N of 'X' from incompatible pointer type
+   12  array subscript is not an integer
   -9  passing argument N of 'X' makes pointer from integer without a cast
  -15  passing argument N of 'X' makes integer from pointer without a cast
```

即：类型推断的改进**确实消掉了 24 条错误**，但同时**新引入 131 条**。
新引入的两类各有明确成因，且都是**独立的既有缺陷**，不是推断本身算错。

### 2.1 `array subscript is not an integer` —— 记忆化假设参数是整数

生成的记忆化代码是：

```c
static long long _memo[256] = {0};
static char _memo_set[256] = {0};
if (sl_p >= 0 && sl_p < 256) { if (_memo_set[sl_p]) return _memo[sl_p]; }
```

这**只在参数是整数时成立**。而 `canMemo` 原来只检查了**返回类型**：

```ts
const canMemo = memoRetType === 'long long' || memoRetType === 'double';
```

一旦参数被推断成 `char*` / `SlMap*`（类型推断改进后很常见），就会生成
`_memo[sl_expr]` 这种"拿指针当数组下标"的代码。

**已修**（`src/cli.ts`）：加上参数类型检查。

```ts
const memoParamType = (funcParamTypes.get(stmt.name) || [])[0] || 'long long';
const canMemo = (memoRetType === 'long long' || memoRetType === 'double')
                && memoParamType === 'long long';
```

验证（最小用例，单参数 + 返回整数 + 参数是字符串）：

| | 参数类型 | 是否发 `_memo[]` | 编译错误 |
|---|---|---|---|
| 默认 | `long long` | 是（合法） | 0 |
| `params` | `char*` | **否**（闸门生效） | **0** |

修前在 `params` 下会生成 `_memo[sl_s]` 并报 `array subscript is not an integer`。
默认模式下参数恰好都是 `long long`，所以这个缺陷一直没暴露 —— 是**潜在缺陷**。
修复后 333 文件快照仍为 **0 差异**（默认路径逐字节不变）。

### 2.2 `incompatible pointer type` —— 用户类名撞运行时 C 类型名

`tests/seed/scenarios/scn_tuple_set.seed` 定义了 `class Set`，
而运行时已有 `typedef struct SlSet_s {...} SlSet;`。
两套 typedef 同名，gcc 报 `conflicting types for 'SlSet'`。

**已定位、未修**。修法是把这类类名改名（`Set` → `SlUserSet`），但实测
"只改类型名字符串"不够：类方法与构造器的 C 名（`Sl<类名>_<方法>`）在另外几处独立生成，
改名必须全局一致。一次只改类型名映射的尝试**改动了十几个原本正常的类文件**，
因此已完整回退，风险留待专门处理。

实测整个 333 文件语料**只有这一个类名会撞**。

## 3. 其余 `incompatible pointer type` 的成因

同一批错误里还有一类是**同名变量跨作用域类型串味**：

```seedlang
# 顶层
result = compileToC(source subsystem)     # char*
# class Set 的方法里
result = Set()                            # 应该是类指针
```

CLC 的类型集合（`stringVars` / `arrayVars` / …）是**按名字**存的、不带作用域，
于是 `result` 因为顶层是字符串而让方法里的 `result` 也变成 `char*`，
生成 `char* _old = sl_result; sl_result = sl_Set_new();`。

这是**既有设计**（不是本轮引入），也是"信息量更多反而更差"的主要来源之一：
旧逻辑的稀疏推断让这类串味不那么明显。

## 4. 第 4–5 轮：在推断与 codegen 两侧各试了多种方案，记录有效/无效的边界

### 4.0 一句话总结

**默认路径有净收益的只有 §4.1（记忆化闸门）**；其余全部尝试（4 个推断变体、
1 个比较 codegen 修复、1 个类名改名）**实测都是持平或更差，均已完整回退**。
bootstrap 稳定停在 **1538 个 gcc 错误、无产物**。

### 4.1 有效：记忆化参数类型闸门（已在默认路径生效）

见 §2.1。**实测效果**：`SEED_CLC_SOLVER=params` 下
`array subscript is not an integer` 从 **12 条降到 0 条**；
默认路径 333 文件快照 **0 差异**。

### 4.2 有效但很小：`param.field` → 参数是映射（试验开关）

AST 节点在 seed 里是映射，但被推成字符串/整数。实测把"参数被当作对象访问"
作为证据可以改善一点点，**且判据越严越好**：

| 判据 | 改动文件 | bootstrap 错误 |
|---|---|---|
| 不看别的证据，见 `param.field` 就改判 | 20 | 1599（更差） |
| 要求"该参数无字符串来源证据" | 9 | 1539（持平） |
| **要求"该参数当前仍是整数"** | **4** | **1535**（略好） |

第三种判据最小可信，用 `SEED_CLC_MEMBER_MAP=1` 打开（默认关闭）。

### 4.3 无效：把混合类型的比较改合法（已回退）

兜底会生成 `sl_to_int(...) == "NumberLiteral"`（整数比字符串字面量）。
改成按字符串比较后生成代码确实更合法
（`x == "5"` → `sl_str_eq(sl_itoa(sl_x), sl_s)`），112 例与全量 2498 例都通过。

但对 bootstrap **没有好处**：错误总数仍是 1538、类别分布完全不变，
而且 `params` 下 incompatible pointer 从 119 涨到 **130**。
它治的是症状：根因是变量的类型本身就错了，比较算子只是把错误暴露出来；
在类型错的前提下"把比较改合法"只是把错误挪到下游。**已回退。**

### 4.4 无效：用户类名与运行时 C 类型名冲突（完整改名后仍回退）

`tests/seed/scenarios/scn_tuple_set.seed` 定义 `class Set`，与运行时的
`typedef struct SlSet_s {...} SlSet;` 撞名，gcc 报 `conflicting types for 'SlSet'`。

第 3 轮只改"类型名映射"失败（类方法/构造器的 C 名在另外十几处独立生成）。
第 5 轮做了**完整改名**：把类型名、构造器 `_new` / `_new_into`、方法前缀
全部收敛到 `cClassName()` 出口。结果：

| | 数值 |
|---|---|
| 撞名文件的编译错误 | 18 → **16** |
| 改动文件数 | **54** |
| bootstrap 错误 | 1538 → **1542（更差）** |
| 112 例 / 全量 | 均通过 |

撞名确实消除了（`SlSet` → `SlUserSet`），但只带来 2 条错误的收益，
却因为改动了方法名前缀而牵动 54 个文件、bootstrap 反而多 4 条错误。
**收益远小于风险，已完整回退。**

> 注：该文件剩余的 16 条错误另有成因（`this.items` 在方法内被当成未知类型，
> 生成 `sl_unknown()`），与撞名无关 —— 即便修好撞名也不足以让它编译通过。

## 5. 根因的结构性描述

把 1180 条 `sl_map_get` 报错按**所在 C 函数**归类后，前 10 名是：

```
176x  gCollectVars            161x  gCStmt              128x  inferIntArraysFromStmts
108x  hasRecursiveCall        108x  hasSideEffectStmt   104x  inferIntVarsFromStmts
 83x  gCExpr                   60x  collectIntArraysInStmts
 56x  gCIntExpr                46x  gCCall
```

这 10 个函数的首参都是 **AST 节点**（映射）或 AST 节点数组，
但都被推成了 `long long` / `char*`。也就是说：

> **bootstrap 的瓶颈不是"个别规则算错"，而是 CLC 缺少"AST 节点就是映射"这条类型事实。**

这条事实在 seed 里有强结构证据（`stmt.type`、`expr.value`、循环里 `arr[i]` 取字段……），
但要正确传播它，需要能同时处理"函数实参 → 形参"与"形参 → 返回类型"的**联立**推断 ——
正是第 1 轮建立的那套约束求解器。而它的结论接进 codegen 会让错误数上升
（第 3 轮实测 1538 → 1589~1692），因为 codegen 侧还有同名变量跨作用域串味等既有缺陷，
两侧互相掩盖。

**结论：继续在推断侧或 codegen 侧单独加规则，都不收敛。**
第 4、5 轮四次尝试（两个推断变体、一个比较修复、一个完整类名改名）
全部持平或更差，就是这个判断的实证。

## 6. 结论

**已修（默认路径生效）**：记忆化参数类型闸门；`array subscript` 类别归零。

**试验开关**：`SEED_CLC_MEMBER_MAP=1`（1538 → 1535，默认关闭）。

**已试并回退**（5 项，均有实测数据）：两个更宽的映射推断判据、
混合类型比较 codegen 修复、完整类名改名、只改类型名映射。

**已定位未修**：类型集合按名字存储导致跨作用域串味（§3）；
`this.<field>` 在方法内解析失败生成 `sl_unknown()`（§4.4 注）。

**bootstrap 现状**：`clc_cli_full.seed` → 478,768 字节 C → **1538 个 gcc 错误、无产物**；
路径 A（签入的 `clc_cli.exe`）仍是唯一可用编译器。`SEED_CLC_SOLVER` 默认关闭。


