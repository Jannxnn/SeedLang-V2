# CLC 约束求解器：现状与剩余工作

> 承接 [CLC_TYPE_INFERENCE_BLOCKER.md](./CLC_TYPE_INFERENCE_BLOCKER.md)。
> 那份文档给出结论"必须做约束求解重构"；本文记录**重构已完成的部分**、**实测数据**、
> 以及一个**重要的反面结论**：解算器已经超过旧逻辑的信息量，但把它接进 codegen 会
> 让 bootstrap **变差**。

## 0. 一句话现状

解算器的类型信息量已全面超过旧的顺序式推断（形参 21 vs 44 中的有效覆盖、
返回类型 56 vs 64、数组元素 25 vs 20、变量 243 条），
**但 `SEED_CLC_SOLVER` 的任何组合都会让 bootstrap 的 gcc 报错数上升**
（1538 → 1589 / 1637 / 1688 / 1692）。因此该开关**默认关闭**，
生成代码与重构前逐字节相同（333 文件快照 0 差异）。


## 1. 已完成

### 1.1 类型格与解算器（`src/cli/clc_type_solver.ts`）

- 内部类型表示 + 具体程度排序 + `join`（取上确界）。
- 关键不变量：**任一侧 `unknown` 取另一侧**；两侧冲突 → `unknown`（保守回落），
  而不是猜方向。数值之间 `long long ⊔ double = double`。
- `toCType` 把 `null` / `bool` 归一化（CLC 里布尔就是整数，`null` 不是合法 C 类型名）。

### 1.2 约束收集与工作表求解（`src/cli/clc_constraint_solver.ts`）

五类约束：`sub`（赋值/表达式传播）、`elem`（下标取元素）、`atleast`（硬约束，
如内置表与字面量）、函数实参→形参、`return`→函数返回类型。

按 `函数名\u0000变量名` 隔离变量作用域 —— 这是为了根除旧逻辑里"整程序
`collectLocalVars` 导致同名局部互相污染"的问题。

### 1.3 行为等价性护栏（无需 C 编译器）

- `tools/clc-codegen-snapshot.js` + `tools/clc-snapshot-baseline.json`：
  对 **333 个语料文件**计算生成 C 的哈希，一行命令就能看出重构有没有改坏别的东西。
  实测可复现（连续两次运行完全一致）。
- `tools/clc-solver-compare.js`：逐项对比"旧顺序式结论"与"新解算器结论"。

### 1.4 灰度开关（`src/cli.ts`）

`SEED_CLC_SOLVER=params|returns|vars|all`（逗号分隔）控制**采纳哪些**解算器结论。
未设置时只求解、不采纳，**生成代码与重构前逐字节相同**（已用 333 文件快照验证）。

## 2. 实测数据

### 2.1 与旧逻辑的一致度（333 个语料文件、1997 个可比条目）

| | 数值 |
|---|---|
| 完全一致的文件 | **283 / 333** |
| 有分歧的文件 | 48 |
| 解算器抛异常 | 0 |

分歧分布（旧 → 新）：

| 条数 | 分歧 | 判读 |
|---|---|---|
| 38 | `param: long long -> SlArray*` | 解算器**对**（参数被当数组用） |
| 14 | `param: SlArray* -> SlMap*` | 需逐个复核 |
| 10 | `param: long long -> SlMap*` | 解算器大概率对 |
| 9 | `param: long long -> char*` | 解算器**对** |
| 8 | `return: SlArray* -> SlMap*` | 需复核 |
| 7 | `return: long long -> char*` | 解算器大概率对 |
| 3 | `param: SlArray* -> char*` | 需复核 |
| 其余 | 各 1–2 条 | 噪声量级 |

已核对的两个具体分歧（解算器胜）：

```
# tests/seed/scenarios/scn_trie.seed
long long sl_Trie_insert(SlTrie* self, long long sl_word)   # 旧
long long sl_Trie_insert(SlTrie* self, char* sl_word)       # 新（调用处传 "apple"）

# tests/seed/scenarios/scn_bloom_filter.seed
hash1(str) / hash2(str)   # 旧推成 long long，新推成 char*
```

### 2.2 采纳后的效果

- `SEED_CLC_SOLVER=params` 只改动 **2 个文件**的生成 C（经过第 2 轮后仍是这 2 个）。
- `tests/unit/test-compile-to-c.js`（112 个真编译用例）：**112/112 通过**
  （`params` 与 `params,returns` 两种模式都验过）。
- bootstrap 错误数：**1538 → 1518**（`params`）/ 1522（`params,returns`）。
  是真实下降，但幅度很小。

## 3. 第 2 轮：修掉 5 个求解器自身缺陷，覆盖率大幅提升

第 1 轮结束时解算器"跑完几乎没结论"（形参只有 5/44）。逐层定位后修掉 5 个缺陷：

| # | 缺陷 | 症状 | 修法 |
|---|---|---|---|
| 1 | `nameVar` 没 materialize 槽位 | 约束指向从未登记的键，一条都解不出 | 调用处补 `getVar` |
| 2 | 工作表在**约束收集之前**快照 | 中转槽位不进队列，字面量类型传不出去 | 改到收集之后取种子 |
| 3 | 约束索引键写成 `dst` | 类型抬升后推不出去 | 改成按 `src`（触发源）索引 |
| 4 | 求解器往 AST 挂 `__tvar` | **污染 AST**，外层靠 `JSON.stringify` 做结构相等的 ACAE 循环融合静默失效 | 换 `WeakMap` |
| 5 | 作用域哨兵写成字符串字面量 `'\u0000ret'` | 键里混进转义序列文本，返回类型槽位全对不上 | 用 `String.fromCharCode(0)` 显式构造，并抽成 `RET_SLOT` / `FIELD_SEP` / `METHOD_SEP` 常量 |

随后又修了两个**语义**缺陷：

- **`join` 不单调**：`join(arr(null), arr(null))` 返回 `arr(unknown)`，比输入**更不具体**，
  于是槽位在两个表示之间无限往返、工作表永不收敛（bootstrap 达上限仍 `converged:false`）。
  修法：`sameType` 把 `null` 与 `{kind:'unknown'}` 视为等价；
  `elevate` 增加"拒绝降级"闸门，用**递归**的 `isMoreSpecific` 判定
  （只比顶层 `kind` 会把 `SlArray*<unknown>` 误判成比 `SlArray*<SlMap*>` 更具体，
  把已推出的元素类型又挡回去）。
- **`elem` 约束方向反了**：写成了 `elemOf(元素, 容器)`，而语义应是
  "元素类型从 `src` 流向 `dst`"，且判据要看 `src` 是不是数组而不是看 `dst`。
  修法：约束改为 `{dst, src, isArray, alsoKey}`，两种语义分开处理
  （src 是数组 → 取它的 `elem`；src 是元素 → 把 `dst` 抬成 `SlArray*<src>`）。

### 3.1 覆盖率变化（`clc_cli_full.seed`，2293 行）

| | 旧逻辑 | 第 1 轮 | 第 2 轮 |
|---|---|---|---|
| 形参槽位有结论 | 44 | 5 | **12** |
| 函数返回类型有结论 | 64 | 26 | **55** |
| 数组元素类型 | 20 | 0 | **1** |
| 变量类型有结论 | — | 65 | **217** |
| 收敛 | — | ❌ 达上限 | ✅ 11091 轮 / 51 ms |

数组元素类型仍只有 1（旧逻辑 20）——**这是下一步的主要缺口**。

### 3.2 与旧逻辑的一致度（333 文件 / 1997 条目）

| | 数值 |
|---|---|
| 完全一致的文件 | 270 / 333 |
| 解算器抛异常 | 0 |

分歧集中在"解算器给出更具体/更正确的类型"：`param: long long -> SlArray*` 59 条、
`return: long long -> char*` 16 条、`param: long long -> SlMap*` 17 条。
**注意**：这些"看起来更对"的结论，接进 codegen 之后反而让 bootstrap 变差（见 §3.3）。

## 3.3 第 3 轮：把解算器接进 codegen 反而变差（关键反面结论）

第 2 轮末修掉了一个致命的**通路**缺陷：`visitStmt` 的通用兜底分支按字段递归，
下钻了实参却**不对调用节点本身**跑 `visitExpr`，于是
`push(xs v)` 这类**表达式语句**整条走不到 Call 规则上。
显式把 Call 路由到 `visitExpr` 之后，元素类型立刻打通（最小用例：
`push(xs {a:"A"})` → `xs : SlArray*<SlMap*>`；`arrayElemTypes` 从 1 涨到 25，超过旧逻辑的 20）。

覆盖率随即全面超过旧逻辑：

| | 旧逻辑 | 第 3 轮解算器 |
|---|---|---|
| 形参槽位有结论 | 44 | 21（旧口径含大量 long long 默认值，不可直接比） |
| 函数返回类型 | 64 | **56** |
| 数组元素类型 | 20 | **25** |
| 变量类型 | — | **243** |

**但 bootstrap 的 gcc 报错数全线上升：**

| `SEED_CLC_SOLVER` | 报错数 |
|---|---|
| （关闭，默认） | **1538** |
| `vars` | 1589 |
| `params` | 1637 |
| `params,returns` | 1641 |
| `all` | 1692 |

也就是说：**信息更多 ≠ 结果更好**。主类仍是 `sl_map_get` 实参 1
（关闭时 1180 条，开 `params` 后 1054 + 119 条 incompatible-pointer）。

### 这说明什么

旧的顺序式推断虽然"信息量少"，但它的填充值恰好更契合 CLC 运行时的实际形态 ——
大量变量保持 `long long`，而 `sl_map_get(long long)` 这类调用在**生成 C 的层面**
比"被推成错误的具体类型（如 `SlArray*`）"更容易连带通过编译。
换句话说，**当前的主要障碍不是推断强度不够，而是推断方向与 codegen 的期望不一致**。

因此正确的下一步不再是"提高覆盖率"，而是：

1. **逐个复核分歧**（尤其 `param: long long -> SlArray*` 59 条、
   `SlArray* -> SlMap*` 14 条），确认解算器是真的对、还是和 codegen 的约定不一致；
2. 在**生成 C 的层面**验证（不是只看类型字符串）——对每条分歧分别编译，
   看哪一侧真的能过；
3. 只有当某条分歧被证明"解算器侧可编译"时才纳入采纳集合。

## 4. 剩余工作（按优先级）

1. **分歧仲裁**（上面第 2 步）：建一个"逐条分歧 → 分别生成 C → 编译"的工具，
   用编译结果而不是类型字符串来判定谁对。这是当前最有价值的一步，
   也是唯一能把"信息量"转成"更少报错"的路径。
2. **`arr[i] = v` 写入反推元素类型**（目前只处理读）。
3. **复核 `SlArray* <-> SlMap*` 分歧**。
4. 在 1 得出结论前，**保持 `SEED_CLC_SOLVER` 默认关闭**。

## 5. 当前结论

- 求解器框架、特征化护栏（333 文件快照 + 112 例真编译）、灰度开关都已就位，
  且**默认路径逐字节不变**，112/112 与全量 2498 例全绿。
- 解算器的信息量已超过旧逻辑（返回类型 56、数组元素 25、变量 243）。
- **但把它接进 codegen 会让 bootstrap 报错数从 1538 升到 1589–1692。**
  这是本轮最重要的发现：**打通自举的瓶颈不在推断强度**，
  而在"推断结论与 codegen 期望不一致"。下一步应转向**分歧仲裁**，
  而不是继续加规则。


