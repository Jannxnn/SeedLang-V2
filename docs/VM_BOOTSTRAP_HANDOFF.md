# VM 自举 Phase 4 — 下会话交接单

> 更新于 2026-12-01 06:30。新会话**只读本文件 + `MEMORY.md` 的「VM 自举」小节**即可接续，
> 不必重读长对话。本文件是交接点，不是背景介绍。

## 当前状态（一句话）

Phase 4「builtins → compiler → core」：
- **任务 A 已完成**：builtins 从 15 个 / 6 文件扩到 **34 个 / 10 文件**，新增 `'exact'`/`'str'` ABI；
  门禁 `npm run verify:vm-seed-builtins` **291/291 PASS**。
- **任务 B 已落二十五块**：常量折叠三函数、`op()`、`_peephole()`、`emit`/`patch`/`const`、
  `var()`、`substituteParams()`、`_renameInternalVars()`、`_collectLocalVars()`、
  `_scanForCapturedVars()` / `_scanDirectCapturedVars()`、`_containsIdentifier()` /
  `_containsSelfCall()`、`_getCalleeExpectedParamCount()` /
  `_normalizeCallArgsForNegLiteral()`、`_containsYield()` / `_containsYieldInner()`、
  `_getPushRangeReturnArrayFuncSpec()` / `_isOnlyZeroArgCallableUsage()` /
  `_isOnlyConstCallableUsage()`、`_isClassicFibAstNode()` / `_canElideClassicFibFunction()`、
  `_isSeriesSum/Square/SquareMinusFuncAstNode()`、`_markClassicFibFuncs()`、
  `_containsLoopControlStmt()`、**`ifStmt()`（第一块代码生成）**、**`_whileHeader()`**、
  **`expr()` 的 `and`/`or` 短路**；
  开关 `SEED_VM_COMPILER_SEED=1|constant-fold|opcode|peephole|emit|var|ast|locals|captured|contains|callee-args|yield|func-spec|fib|series|fib-mark|loop-control|counter-factory|node-uses-id|index-assign|push-range|stmt-if|stmt-while-head|expr-logic`；
  运行时原生开关另见 `SEED_VM_COMPILER_NATIVE=opcode|constant-fold`（默认关）。
  门禁 `npm run verify:vm-compiler-seed` **663/663 PASS**（逐节点 + 字节码逐字节，
  含「全开」与「每个代码生成块单块」各 42 个源码，外加 2 个 while 尾部可达性守卫）。
  **`compile()` 里全部 `_constFoldFuncKinds` 分类器（fib / sum_i / sum_i2 / sum_i2_minus_i）
  已由 SeedLang 覆盖**，外加多数小纯函数 + 六类 AST 遍历 + 调用参数归一 + if 代码生成。
  运行时成本（295 语料）：默认与全开在噪声内（中位数 7485 vs 7412 ms，差异 ~1%）——
  自举块**没有可测的编译期开销**。
- **护栏已就位**：**逐语句字节码定位工具** `tools/vm-stmt-code-ranges.js`
  （`npm run stmt-ranges`，自检 `npm run stmt-ranges:self-test`）**17/17 PASS**。
  内置语料 **26** 条，覆盖 fib 标记的两条变体分支、while 的 LOOP_LT 快路径 / 降级三段式，
  以及 while 尾部融合的兜底分支（`c && (i = i + 1)` 形态）。
- **任务 B 第十七刀已落**：`_markClassicFibFuncs()` 整块搬到 `selfhost/vm/fib_mark.seed`，
  开关 `SEED_VM_COMPILER_SEED=fib-mark`。这是 `func()` 内部逻辑**第一次被整体搬走**
  （输入是 code+consts，不是 AST）。
- **任务 B 第十八刀已落**：`_containsLoopControlStmt()` 搬到 `selfhost/vm/loop_control.seed`，
  开关 `SEED_VM_COMPILER_SEED=loop-control`。
- **第十九刀（不可达，仅能力验证）**：`_isCounterFactoryFuncAstNode()` 搬到
  `selfhost/vm/counter_factory.seed`，开关 `counter-factory`。所在优化路径当前 parser 下不可达，
  见下方「可达性调查」，不得算作实际路径覆盖。
- **第二十刀（可达，有收益）**：`_nodeUsesIdentifier()` 搬到 `selfhost/vm/node_uses_id.seed`，
  开关 `node-uses-id`。
- **第二十一刀（可达，有收益）**：`_matchIndexAssignForC()` 搬到
  `selfhost/vm/index_assign.seed`，开关 `index-assign`。
- **第二十二刀（可达，有收益）**：`_capturePushRangeForC()` 搬到
  `selfhost/vm/push_range.seed`，开关 `push-range`。门禁 519/519（当时口径）。
- **第二十三刀（第一块代码生成）**：`ifStmt()` 搬到 `selfhost/vm/stmt_if.seed`，
  开关 `stmt-if`。与前二十二刀的**纯函数**性质不同：这是**驱动式 ABI**——种子负责
  控制流，宿主注入 9 个能力作为独立形参（不能传带方法的宿主对象，CLC 对形参对象上的
  成员调用会生成 `sl_unknown`）。门禁 549/549（当时口径）。详见下方专节。
- **第二十四刀（while 头部）**：`whileStmt()` 的头部（常量折叠 + 三条融合快路径）
  搬到 `selfhost/vm/stmt_while_head.seed`，开关 `stmt-while-head`；尾部 130 行融合
  留在 JS。顺带量出全仓 **72/159 个算子从未产出**。
  ⚠️ **尾部不是死代码**（2026-12-02 修正）：`while i < 5 { c && (i = i + 1) }` 会触发
  尾部的兜底分支产出 `INC_GLOBAL_JUMP`，语义已验证 6/6 正确。详见下方专节。
- **第二十五刀（`expr()` 第一块）**：`expr()` 的 `and`/`or` 短路代码生成搬到
  `selfhost/vm/expr_short_circuit.seed`，开关 `expr-logic`。12 行纯控制流，
  6 个宿主回调。门禁 **663/663 PASS**，`stmt-ranges` **30/30**，
  严格 CLC **35/35**。这是 `expr()` 里唯一一块**可达且无作用域状态**的逻辑，
  其余 550 行几乎全是 `findLocal` / `globalVars` / `currentFuncConst` 分派。
- **任务 C 第一刀（core 层）**：`value_ops.seedEquals`（51.5 万次调用）搬到
  `selfhost/vm/value_equals.seed`，开关 `SEED_VM_CORE_SEED=value-equals`。
  core 层判据换成**穷举值域矩阵**（没有字节码可对拍）：`npm run verify:vm-core-seed`
  **486/486 PASS**（22×22 + 别名 + 防假绿）。详见下方任务 C 专节——**core 层不适合
  继续按「搬纯函数」自举**，测过的 65 个导出函数里 35 个可达，但全部落在
  「零逻辑守卫 / 宿主对象记账 / 需重写 JS 语义」三类。
- `npm test` 单并发最新 **1880/1880 PASS**（2026-12-02，R2 收尾后；207s）。
  上一轮 1852/1852 是第十五刀后（2026-12-01 02:33；首次那次
  `Published Package Usability 2/7` 是 pack/install 环境偶发，单组两次 7/7）。
  295 种子语料在 builtin 开关开/关、编译器开关开/关下结果一致（0 failed）。
  早期外部 `agent_browser*.seed` / `seedthree.seed` 的 `sl_unknown` 干扰已消失
  （04:27 外部进程改过符号扫描测试跳过 `examples/browser`；不是本轮自举成果）。
- **尚未动** compiler 的 `func()` / `expr()` 大块，core 层完全没动。
- **运行时原生化 R0 → R1 → R2**（2026-12-02）：`npm run verify:vm-native-abi`
  **85/85 PASS**。R0 覆盖 `opcodes` / `ast_contains` / `const_fold` 三块原生 exe；
  R1 把 `opcodes.seed` 的 `opSeed` 真正接进 `compiler_seed.js`
  （`SEED_VM_COMPILER_NATIVE=opcode`）；R2 把 `const_fold.seed` 接成**常驻原生进程**
  （`SEED_VM_COMPILER_NATIVE=constant-fold`），文件通道收发、热请求 ~32ms。
  两项都带编译级字节码一致性判据，默认关闭。
  ⚠️ **端到端慢 25×**（295 种子：6.6s → 166s），语义全对、性能不可接受——
  见下方专节与任务 A。

## 📋 先自足再继续：CLC 缺陷清单已完成（2026-12-01 04:35）

用户判断：**先自足再进行，不然后面太多返工**。已产出
[`docs/VM_SEED_CLC_AUDIT.md`](./VM_SEED_CLC_AUDIT.md)：31 个种子严格模式实测，
5 通过 / 26 失败，按「能否靠改种子绕过」分四类：

| 优先级 | 根因 | 解锁文件 | 说明 |
|---|---|---|---|
| **P0-a** | R1 运行时变量被错误内联成字面量标识符 | 7 | `node[k]` 的 `k` 被静态替换成 `type`/`name` 等裸标识符，**会静默改变语义** |
| **P0-b** | R2 动态 `SlValue` 未 unbox | 17 | 一元 `!`/数组/ map/struct 运算的类型错，同源；与 `CLC_TYPE_INFERENCE_BLOCKER.md` 的架构障碍相关 |
| **P1** | R3 运行时符号缺失 | 6 | `sl_isNaN`/`sl_unknown`/`sl_Number`，种子可绕过或补符号 |
| **P2** | R5 `sl_undefined` 等 | 6 | 可能与 P0-b 同源，等 P0-b 后复查 |

✅ **该暂停已解除**（2026-12-02）：31/31 严格编译达成，运行时 ABI 对拍 85/85 达成，
端到端代价已量化（25×）。用户决定把 R0–R2 收口为能力验证，**恢复新增自举块**，
从任务 B 的 `_containsIdentifier` / `_containsSelfCall` 起步。

### P0-a 动手结果（2026-12-01 当晚）：5 → 23 / 31 严格通过

**R1 根因纠正**：不是「`node[k]` 的 `k` 被内联」。最小复现
`/tmp/r1_static2.seed` 显示：函数里先有 `node[k]`（键类型未知 ⇒ 推断成 `SlArray*`），
再有静态成员 `node.type` 时，`src/cli.ts:13493` 的 `prop = propName` 是**裸字段名**，
落到 `sl_arr_get(${obj}, (long long)${prop})` 就成了 `sl_arr_get(sl_node, (long long)type)`
—— `'type' undeclared`。改写成 `node["type"]` 也绕不过（同样落到数组读取）。

已改（均带回归判据）：
- `src/cli.ts`：非计算成员在数组推断对象上按映射字段读（字段名带引号）。
- `src/cli.ts`：字符串键的计算成员 `node[k]` 按映射字段读。
- `src/cli.ts`：`!SlValue` 先 `sl_to_bool` 解箱（R2a）；`char*` 目标接数组/映射元素读取（R2b）；
  `SlArray*` 目标接未知字段值（R2d）；`mapObjectForField` 对数组推断对象补 `(SlMap*)`。
- `tools/clc/sl_runtime.h`：补 `sl_isNaN` / `sl_Number` / `sl_undefined`（P1/P2）。
  ⚠️ **不要补未知方法兜底符号**：它会掩盖 import 别名缺陷，既有测试靠文本匹配识别。
- `selfhost/vm/{collections,predicates}.seed`：`Number.isNaN` 改成
  `type(x) == "number" && isNaN(x)`；`JSON.stringify` 改成纯 SeedLang 的 `objectKey()`。
- `tests/unit/test-compile-to-c.js`：新增 R1 回归，断言生成的 C 不含 `(long long)type`
  且含带引号的 map key，并编译运行得 `7`。

继续推进后严格编译 **31/31 PASS**（2026-12-01；审计起点 5/26）。

第二轮修掉的 7 个：`ast_captured` / `ast_locals` / `ast_yield` / `collections` /
`fib_mark` / `fib_spec` / `index_assign`。手段分三类：

1. **闭包证据锚点**：只被转发给别的函数、从不被直接调用的闭包形参，CLC 会推成
   `long long`，递归调用时实参/签名不匹配。在函数里放 `if false { isX(node) }`
   ——死代码分支仍被类型推断扫描，运行时零副作用。实测无调用点的最小复现
   （`/tmp/anchor_p2.seed`）失败、`/tmp/anchor_p4.seed` 带死代码锚点通过。
   用于 `fib_mark` / `fib_spec` / `ast_captured` / `ast_yield` / `ast_locals`。
2. **按 arity 拆闭包**：`index_assign.seed` 里同一个 `isId` 既按 1 参又按 2 参调用，
   生成 `SlClosure` 与 `SlClosure2*` 互转。种子拆成 `isId1`/`isId2`，
   `compiler_seed.js` 把同一个 JS 函数注入两次。
3. **生成点按目标类型解箱**：`len(node.params)` 字段值未知 → 从 `sl_map_get().aval`
   取长度；`localScope[name] = v` 的字符串下标 → 走映射写；`name = declName(...)`
   的用户函数返回 → 位级转 `char*`。

`const_fold` 的解法：**opt-in 的 `: value` 返回类型标注**，不动默认推断。
- `src/core/parser.ts` 接受 `value` 类型名；`src/cli.ts` 的 `cTypeFromTypeNode` 映射成 `SlValue`；
  函数返回类型已是 `SlValue` 时生成器会自动 `boxToSlValue` 装箱各分支。
- `tools/clc/sl_runtime.h` 加 `SL_UNDEF=11` / `sl_undefined_value()`，与 `SL_NULL` 严格区分；
  动态值比较遇到 `undefined` 字面量用该哨兵，不能装成整数 0。
- `src/cli.ts`：从 `: value` 函数取值的局部量（`operand`/`left`/`right`）登记进
  `dynamicValueNames`，允许它们参与比较/算术/下标/`len`/`push`；一元 `~` 对 `SlValue`
  走 `sl_v_bitNot`；返回 `undefined` 的指针目标不再误加 `sl_map_retain`。
- `selfhost/vm/const_fold.seed` 给 `evalSeed` 标 `: value`，`optimizeSeed` 加 `dec` 锚点。

⚠️ **「31/31 严格编译」只证明种子文件能由 CLC 编成原生代码**；当前桥接层仍用
`compileToJS` 运行种子，离「运行时也由原生编译器替代 JS 宿主」还差原生 ABI 装配
（宿主谓词/闭包注入、exe 与 JS 路径逐例对拍）。别把这两个层次混为一谈。

语义抽检：`/tmp/value_abi.seed` 的 `undefined`/`null`/数字三态原生输出正确；
`/tmp/cf_native.seed` 通过 `import` 调 `evalSeed` 原生算出 `1+2=3`。

门禁：`verify:vm-compiler-seed` 519/519、`verify:vm-seed-builtins` 291/291、
CLC 输出组 136/136、符号扫描 5/5、`npm test` 1852/1852。

## 运行时原生化 R0：原生 ABI 对拍（2026-12-01 06:20，R2 已扩到 85/85）

新增 `tools/verify-vm-native-abi.js` + `npm run verify:vm-native-abi`。
它不再只问“能不能编成 exe”，而是让**同一条种子逻辑在原生 exe 里执行**，
再与 `compileToJS` 的 JS 参考路径逐例比较规范化输出：

| 模块 | 用例数 | 覆盖的 ABI |
|---|---:|---|
| `opcodes.seed` | 19 | 标量 + 映射参数（18 个已知算子 + 1 个未知算子归 NOP） |
| `ast_contains.seed` | 13 | AST 映射 + 宿主谓词闭包 + 动态值下标 |
| `const_fold.seed` | 8 | `: value` 异构返回 + 对象展开 + 未折叠分支 |

做法：脚本生成 wrapper（`args()` 选用例名）→ `SEED_CLC_STRICT_BUILD=1` 编译 →
运行 exe → 与 JS 参考比对。wrapper 里的宿主谓词（`isArr`/`isObj`/`keysOf`/
`isFnBoundary`/`isIdType`/`isCallType`）是 SeedLang 函数，不是 JS 闭包注入。

### 本轮修掉的 CLC 缺口

1. **声明类型与表达式类型分裂**：形参 `node` 的 `exprType` 可能说 `SlMap*`，
   函数签名却落成 `SlArray*`，字段读取生成裸 `sl_map_get(sl_node, …)`。
   `mapObjectForField` 现在用 `varType` 的声明类型参与判定；
   `objectVars` 与 `exprType === SlMap*` 两条读取路径也统一经它补 `(SlMap*)`。
2. **动态值传给闭包形参被误拒**：`v = node[k]` 已是动态值候选，但 `isArr(v)`
   被 `ensureDynamicValueLocalsScanned` 判成“窄用途之外”，于是 `v` 退回
   `SlArray*`；运行时映射按数组解引用 `encoding` → segfault。已把
   “传给闭包形参”纳入合法用途。
3. **动态下标固定走映射**：`v[j]` 原先固定生成 `sl_map_get(sl_v.mval, …)`，
   但 `v` 可能是数组（AST 的 `args`/`body`）。改为 `sl_v_index(sl_v, boxedKey)`，
   按运行时 tag 分派数组/映射/字符串。
4. **AST 种子的动态形参**：`ast_contains.seed` 的 `node` 标 `: value`，
   动态字段读取用 `dynGet(m,k): value`；`keysOf` 回调标 `(v: map): array`。
5. **`const_fold` 的字面量读取**：`evalSeed` 的 `node.value` 改 `dynGet`，
   否则数字被按字符串指针装箱；wrapper 的 `dec` 必须写 `: string`。

🚨 **“只编过”不等于“语义对”**：`const_fold` 在 31/31 严格编译里通过，
但原生跑字符串折叠返回的是指针值。这个门禁抓到的正是这类假阳性。
后续任何“原生替换”都必须以 exe↔JS 逐例输出一致为判据。

### 运行时原生化 R1：`opcodes` 接进桥接层（2026-12-02）

- 新增 `src/runtime/vm/native_seed.js`：生成 `opcodes.seed` wrapper → 严格 CLC
  编 exe → **一次批量**查询 18 个已知算子并缓存；未知算子单次原生查询。
- `compiler_seed.js` 新增 `SEED_VM_COMPILER_NATIVE=opcode|opcodes|1|all`；
  `SEED_VM_COMPILER_NATIVE_STRICT=1` 时装配失败直接抛错，不静默回退到 JS。
- 门禁 `verify:vm-native-abi` 从 40 扩到 **60/60**：新增 19 个桥接逐例比对 +
  1 个「原生 op 开关前后字节码逐字一致」。
- 成本实测：冷启动（首次编译 exe）约 **4.9s**；热启动（exe 已缓存）约
  **0.16–0.4s / 2 次进程**（批量 18 个 + 未知 1 个，受系统负载影响）。
  默认关闭，不能作为默认运行时。
- 仍**不是**完整运行时替换：一个模块一个 exe、无常驻进程/共享库/FFI；
  宿主谓词仍是 wrapper 内的 SeedLang 函数；目前只有 `opcodes` 这一块接入。
- 下一步建议：先把 `const_fold` 做成同样的「批量/缓存」接入，再评估常驻进程
  或共享库；不要一次性替换整套 compiler 桥接。

### 运行时原生化 R2：`const_fold` 常驻原生服务（2026-12-02）

- 新增 `src/runtime/vm/native_fold.js`。`optimizeExpr` / `evalConstant` /
  `isConstant` 在一次编译里会被调用几十次，一调用一进程（~80ms/次）不可接受，
  所以让 exe **常驻**，用文件做请求/响应通道：

  ```
  JS : 写 req.json -> 写 req.ready(id)
  exe: 见 req.ready -> 读 req.json -> 调 const_fold.seed
       -> 写 resp.json -> 写 resp.ready(id)
  JS : 轮询 resp.ready，id 对上后读 resp.json
  ```

- 开关 `SEED_VM_COMPILER_NATIVE=constant-fold|const-fold|1|all`；
  `_STRICT=1` 时不回退。**逐函数**回退：某个函数首次失败后该进程后续全走 JS，
  避免一次 ABI 抖动拖垮整轮编译。
- 门禁 `verify:vm-native-abi` 从 60 扩到 **85/85**：新增 24 个桥接逐例
  （8 用例 × isConstant/eval/optimize）+ 1 个字节码一致。
- 成本实测：首次编译 exe **8.2s**；24 次请求合计 **770ms**、单次最大 **58ms**、
  均值 ~32ms。仍显著慢于纯 JS（同一批请求 JS 侧是微秒级），**不能作默认**。
- **端到端代价（2026-12-02 实测，295 个种子语料）**：

  | 开关 | 耗时 | 相对 |
  |---|---|---|
  | 默认（全关） | **6.6s** | 1× |
  | `SEED_VM_COMPILER_NATIVE=all` + `_STRICT=1` | **166s** | **25×** |

  两者都是 295/295 PASS——**语义一致、性能不可接受**。这组数字是「运行时原生
  当前只是能力验证」最硬的证据，也说明下一步不该继续往进程级通道上加模块。
- 未做：常驻进程仍是"一个 wrapper 一个 exe"，无共享库/FFI；`Atomics.wait(1)`
  轮询每轮 10–16ms，是剩余延迟主因。

#### R2 踩到的四个坑（都已修，别重犯）

| 现象 | 根因 | 修法 |
|---|---|---|
| `sl_evalSeed` 第 2 参类型不符；`sl_abiEvalResponse` 第 2 参 integer from pointer | `dec` 只被转发、从不直接调用 → CLC 推成 `long long` | 函数内加死代码锚点 `if false { dec("") }` |
| `eval` 三个用例 native 返回 `__UNDEF__`（字符串/布尔/null 变整数） | `abiV = cf.evalSeed(...)` 在 if 分支内首次赋值，被推成 `long long`，`SL_BOX_INT` 装箱 | 不在分支里存异构结果；新增 `abiEvalResponse(node: map, dec): string` 在函数顶层调用并直接拼 JSON 字符串 |
| `CLC: Cannot access 'cNative' before initialization` | wrapper 顶层变量名 `abiId` 撞上 CLC 内部名 | 改名 `foldId`（只改 `abiReq` 不够） |
| 父进程退出码变 SIGTERM；热请求 1.7s | 子进程同 job + `exit` 钩子里 `kill()`；热路径 `rmSync` 被 Windows 扫描拖慢 | `spawn({detached:true})` + `unref()`；退出只写 `stop` 文件（服务空闲 60s 自退）；热路径不删文件、固定名覆盖 |

⚠️ **`sl_map_merge` 类型错**：`optimizeSeed` 返回标注 `: map` 无效，必须
`fn optimizeSeed(node: any, dec): any`，并在 wrapper 侧用 `abiMap(cf.dynGet(req,"node"))`
做转换——`req.node` 静态读取会被当成 `char*`。

## ⚠️ 历史记录：编译层自足之前的实测（2026-12-01 04:25，已过时）

> 下面“5 通过 / 26 失败”是**修复前**的起点，保留用于追溯根因。
> 2026-12-01 06:00 后严格编译已是 **31/31**；运行时原生化见上一节 R0。

用户问「自举的 VM 自身能被 C 生成器编译吗？」——当时的回答是**不能**。必须分两层回答：

**层 1：桥接层怎么跑种子**（实际生效路径）
`compiler_seed.js` 的 `loadJsCompiler()` 取 `dist/cli/js_compiler.js` 的 `compileToJS`，
把 `selfhost/vm/*.seed` 编成 **JS 源码**，再 `new Function(...)` 包装成 Compiler 方法。
也就是说：**种子编译器依赖 JS 编译器（compileToJS）才能运行**，不是自足的。
这正是记忆里"只有 CLC 编译器自举，语言主实现不自举"的精确含义。

**层 2：种子文件能否走 CLC（`--compile-c`）**
实测 31 个 `selfhost/vm/*.seed`，用 `SEED_CLC_STRICT_BUILD=1` 严格判据：
- **5 通过**：`conversions` / `math_basic` / `math_log` / `peephole` / `strings`
- **26 失败**：其余全部。都能**生成 C**（391KB 级），但 gcc/tcc 编译不过。
- 典型错误：`sl_undefined undeclared` / `wrong type argument to unary exclamation mark`
  / `passing argument 1 of sl_map_get from incompatible pointer type`
  / `atof makes pointer from integer` / `sl_isNaN sl_unknown implicit declaration`
  —— **全是 CLC 类型推断缺陷**，不是 SeedLang 语法不支持。
- 注意：非严格模式下 `conversions` 会显示"无法编译"但仍退出码 0，
  必须用 `SEED_CLC_STRICT_BUILD=1` + 检查 `Native:` 字样，否则误判。

**结论与定位**：
- 这不是本次 Phase 4 的回归，是一直存在的边界。Phase 4 的定位是**能力验证，不是性能优化**
  （SeedLang→JS 与 JS 版同速），速度主线才是 `--compile-c`。
- 想让种子编译器"自我托管"（用 CLC 编译自己的 seed）需要修 CLC 类型推断，
  那是另一条独立工作线，会改变默认行为、**不要在 Phase 4 里顺手做**。
- 判据已确认：种子编译器当前是「JS 宿主上的 SeedLang 逻辑」，
  **不是**「可在 CLC 上自举的独立编译器」。

## 下会话第一件事

```
npm run verify:vm-seed-builtins
npm run verify:vm-compiler-seed
npm run verify:vm-native-abi
npm run stmt-ranges:self-test
```
四条都全绿说明地基完好，直接从下面的任务队列取第一项开工。

---

## 已完成记录

### 任务 A：集合/字符串类 builtins SeedLang 化 ✅

- 新增 `selfhost/vm/{predicates,conversions,strings,collections}.seed`（4 文件 / 19 个新 builtin）。
- `seed_builtins.js` 的 REGISTRY 15 → 34；新增两种 ABI：
  - `'exact'`：严格透传，连 null/undefined 都不归一。**类型判定必须用这个模式**，
    否则 `isNumber(undefined)` 会因 `'raw'` 填 0 而假绿。
  - `'str'`：`String(v ?? '')`，对应 core.js 字符串口径；先 `?? ''` 再 String，
    否则 `String(null)` 变成 `"null"`。
  - `unique` 用 `'raw'` + `defaults: [[]]` 对齐 JS 的 `args[0] ?? []`，
    非数组原值必须在种子里返回，不能用 `'array'` 吞掉。
- `unique` 没有 `set.add` 编译映射（`add()` 会编成未定义全局），改用数组 seenKeys +
  线性查找；`sameKey` 显式补 SameValueZero 的 NaN 分支。
- 门禁比对数组返回值必须递归 deepEqual，`Object.is` 不够。
- 未做：`count`（依赖 `vm._callClosure`/`fn([item,idx])`，ABI 无法等价归一）、
  `flat`（依赖 for-of 迭代字符串，ABI `'array'` 会把 `"123"` 吞成 `[]`）。
  要做得先扩 ABI 或给编译器补映射，别硬塞。

### 任务 B 第一刀：常量折叠 ✅

- 新增 `selfhost/vm/const_fold.seed`，实现 `isConstantSeed` / `evalSeed` / `optimizeSeed`。
- 新增桥接 `src/runtime/vm/compiler_seed.js`，开关 `SEED_VM_COMPILER_SEED=1|constant-fold`；
  `createSeedConstantFolder(true)` 供门禁在进程内强制取种子实现。
- `compiler.js` 三个方法开头各加一行 `_seedConstFolder` 转发；默认关闭时行为不变。
- 新增门禁 `tools/verify-vm-compiler-seed.js` + npm script `verify:vm-compiler-seed`：
  - 18 个叶节点比 `isConstant`/`evalConstant`；
  - 34 个 AST 用例比 `optimizeExpr` 输出；
  - 9 个 .seed 源码在子进程开/关编译，比对 `code/consts/vars/funcNames/lineMap` 全字段。
- ⚠️ 门禁进程若已设 `SEED_VM_COMPILER_SEED`，JS 参考也会变成种子版 → 假绿；
  工具已加防御性退出。子进程用独立 env 不受影响。

### 任务 B 第二刀：算子表 `op()` ✅

- 新增 `selfhost/vm/opcodes.seed`，实现 `opSeed(name, map)`：
  `map[name]` 动态下标（SeedLang 支持），查不到回 `0`（`OP.NOP`）。
- OP 数值表是编译器/VM 共享数据，不是编译逻辑，由桥接层从 `opcodes.js` 注入；
  种子负责查表与未知算子归 NOP 的逻辑。
- 桥接改为按字段开关：`1|all` 两块都替换，`constant-fold` / `opcode` 各自单独替换；
  `compiler.js` 四个方法都按字段判断，缺字段就走原 JS 方法。
- 门禁扩到 **80/80**：新增 20 个算子名逐项比对（含未知算子/空串），
  字节码比对同时覆盖两块模块。

### 任务 B 第三刀：字节码 peephole ✅

- 新增 `selfhost/vm/peephole.seed`，实现 `peepholeSeed(code, starts)`，三条规则原地改写数组。
- `starts` 是宿主注入的 `Set`，用 `starts.has(i)` 判断指令起点；**不能用 `len(starts)`**
  （`__len__` 对 Set 返回 0，因为 `Object.keys(set)` 为空），要用 `starts.size`。
- 三条规则都只在指令起点生效，避免把操作数 `20` 误当 `OP.ADD`
  （`GET_GLOBAL 20; RETURN` 曾被改成 `GET_GLOBAL 146`，VM 静默返回 undefined）。
- 门禁扩到 **89/89**：新增 9 个 peephole 用例，含操作数伪装、jump 不符、起点不符、空 starts。
- ⚠️ 门禁里调 `Compiler.prototype._peephole` 要用 `.call({code,_opStarts})`；
  箭头函数没有 `this`，包装时会踩 TypeError。

### 任务 B 第四刀：字节码写入原语 ✅

- 新增 `selfhost/vm/emit.seed`，实现 `emitSeed` / `patchSeed` / `constSeed`。
- `emit` 同步维护宿主注入的 `Set`（`.add()` 可直接用），返回值是 `len(code) - 参数个数`；
  种子里的四个顺序 `if` 与 JS 版嵌套三元等价。
- `const` 的字符串实体解码仍由宿主 `dec()` 注入。
- 门禁扩到 **101/101**：新增 5 个 emit + 6 个 const + 1 个 patch 用例，
  比对返回值与 `code`/`consts`/`starts` 最终状态。
- ⚠️ **CLC 符号契约**：`--compile-c` 对「形参对象上的 `.add()` 方法调用」会生成
  未定义的 `sl_unknown(...)`，`tests/unit/test-clc-corpus-symbols.js` 会拦下。
  改成宿主注入的函数参数 `addStart(starts, i)`（编译成函数指针调用）即可；
  `.has()` / `.size` 目前没问题。
### 任务 B 第五刀：变量槽位 `var()` ✅

- 新增 `selfhost/vm/var.seed`，种子返回 `{ value, varCount }`，
  桥接包装成 `(vars, name, idx, varCount) => {value,varCount}`；
  `compiler.js` 把 `varCount` 写回 `this.varCount`。这是第一处「种子函数回传计数器」的 ABI。
- `hasOwnProperty` 同样用宿主注入函数参数（避开 CLC 的 `sl_unknown` 陷阱）。
- 门禁扩到 **106/106**：新增 5 组操作序列，比对返回值、`vars` 对象与 `varCount` 终态，
  覆盖显式 idx=0、重复名、`toString`/`hasOwnProperty` 这类原型链同名槽位。

### 任务 B 第六刀：AST 递归替换 `substituteParams()` ✅

- 新增 `selfhost/vm/ast_substitute.seed`：数组逐元素、id 三类型查表替换、其余节点浅拷贝后
  递归所有对象型字段。字段顺序按 `Object.keys` 原序，保证生成节点逐字段一致。
- 泛型原语 `Array.isArray` / `typeof === 'object'` / `Object.keys` 用宿主函数参数注入：
  SeedLang 的 `__type__` 把数组单列为 `'array'`，而 JS 的 `typeof [] === 'object'`；
  CLC 运行时**没有 `sl_keys`**，直接写 `keys()` 会被全语料符号扫描拦下。
- 门禁扩到 **118/118**：12 个 AST 用例，含假值映射不替换、数组体、额外 `line` 字段、嵌套 call。
- ⚠️ 门禁里 JS 参考要用 `js.substituteParams(...)`（`new Compiler()` 实例），
  不能用 `Compiler.prototype...call({})`——原实现递归调用 `this.substituteParams`。

### 任务 B 第七刀：AST 内部变量重命名 `_renameInternalVars()` ✅

- 新增 `selfhost/vm/ast_rename.seed`，与 `ast_substitute.seed` 同构，多处理
  `forIn.keyVar` / `varDecl.pattern.name` / `function|FunctionDef.name` 三处。
- 桥接的 `ast` 块改为一次编译两个种子文件，`cachedAst` 从单函数变成对象；
  `compiler.js` 按字段转发。
- 门禁扩到 **130/130**：12 个重命名用例（假值不重命名、三处特殊字段、嵌套 call、line 字段）。
- 剩余 AST 遍历建议先做闭包捕获扫描（`_scanForCapturedVars` / `_scanDirectCapturedVars`）。

### 任务 B 第八刀：局部变量收集 `_collectLocalVars()` ✅

- 新增 `selfhost/vm/ast_locals.seed`：遍历 AST 登记局部名；`localScope` 原地改写，
  返回 `localCount`。注入 8 个宿主函数：`isArr/isObj/keysOf/hasIn` +
  `hasVisibleGlobal/existsInOuterScopes/isKnownFunctionName/containsIdentifier`。
- 为了 JS 路径与种子路径共用判断，把原本在 `_collectLocalVars` 内的三个闭包
  提取为 Compiler 方法：`_hasVisibleGlobalForLocals` / `_existsInOuterScopesForLocals` /
  `_isKnownFunctionNameForLocals`（行为不变）。
- 门禁扩到 **143/143**：13 个用例覆盖全局遮蔽、已知函数遮蔽、外层局部、显式声明、
  Action/expr/assign 三种赋值形式、function/lambda 早退。
- 🚨 **重大坑：种子编译必须 `{ noMemo: true }`**。JS 编译器的自动记忆化把
  `JSON.stringify([...args])` 当 key，函数型参数全变成 null；对 `emit` /
  `collectLocalVars` 这类**原地改写参数对象**的递归函数，相同入参会命中上一轮缓存
  并跳过副作用。实测 `scn_memoization` 的 `key` 未登记为局部，字节码
  `SET_LOCAL 1` 变 `SET_GLOBAL 1`。桥接已对所有种子统一关 memo。

### 任务 B 第九刀：闭包捕获扫描 ✅

- 新增 `selfhost/vm/ast_captured.seed`，同时实现 `scanForSeed` / `scanDirectSeed`，
  对应 `_scanForCapturedVars()` / `_scanDirectCapturedVars()`。
- 与 `_collectLocalVars` 同构，但多注入三样宿主行为：
  - `addCaptured(s, n)` 代替 `capturedSet.add(n)`（避开 CLC `sl_unknown`）；
  - `newScope()` 返回 `Object.create(null)`，保证 `toString` 这类名字不被原型链误判；
  - `collectLocal` 回调由 `compiler.js` 传 `this._collectLocalVars`，所以 `captured`
    档独立开时仍走宿主 JS 版；与 `locals` 档同开时才自动走种子版。
- 箭头函数/lambda 必须算闭包边界（六种 type 名都覆盖），这是此前
  `fn make() { x = null  f = (v) => { x = v }  f(9)  return x }` 返回 null 的根因。
- `scanInner` **不能**在嵌套函数处停：JS 版会把函数体内所有 identifier 都纳入捕获判断。
- 门禁扩到 **165/165**：10 个深度捕获 + 10 个直接捕获用例，另加 2 个闭包源码
  （嵌套 `fn` 与箭头函数）做字节码逐字节比对。
- 288 语料在默认 / `captured` / `1` 三档输出逐字一致；新种子未引入未定义符号。

### 任务 B 第十刀：标识符/自调用检测 ✅

- 新增 `selfhost/vm/ast_contains.seed`，实现 `containsIdSeed` / `containsSelfCallSeed`，
  对应 `_containsIdentifier()` / `_containsSelfCall()`；新增独立开关 `contains`。
- 边界必须逐字保留：
  - `_containsIdentifier` 只在 `function` / `FunctionDef` 提前返回 false；
    `lambda` / `ArrowFunction` / `Arrow` **不是**边界，仍继续递归。
  - `_containsSelfCall` 完全不设函数边界，函数体里的自调用照样能找到。
  - `type` 字段永远跳过；字符串/数字字段不递归。
- 🚨 **循环体内不能用 `return true` 提前退出**：SeedLang 把 `for` 循环体包成
  `__forIn_N(i)` 辅助函数，循环里的 `return` 只退出辅助函数，外层循环继续跑，
  最终仍返回 false。本轮实测 `containsIdentifier` 在嵌套 binary/array 上全错。
  改用 `found` 标志累加，最后 `return found`。
- 门禁扩到 **199/199**：17 个标识符 + 15 个自调用用例，另加 2 个源码
  （`f(f(n-1))` 嵌套自调用、`f = f` 同名函数赋值）做字节码逐字节比对。
- 288 语料在默认 / `contains` / `1` 三档输出逐字一致。

### 任务 B 第十一刀：调用参数归一 ✅

- 新增 `selfhost/vm/call_args.seed`，实现 `getCalleeParamCountSeed` /
  `normalizeArgsSeed`，对应 `_getCalleeExpectedParamCount()` /
  `_normalizeCallArgsForNegLiteral()`；新增独立开关 `callee-args`。
- 语义边界：
  - 期望参数数：callee 必须是 identifier/id/Identifier 且有 name；
    先查 `currentFuncConst`（名字匹配 + params 为数组），再查 `funcASTs[name]`；
    两者都没有返回 `null`。`funcASTs` 为 null 时种子提前返回，避免下标访问抛错。
  - 归一只在 `expected === args.length + 1` 且末参是 `binary '-'`、
    left 为 identifier 三类、right 为 number 时生效；
    输出 `[...args.slice(0,-1), left, {unary - right}]`，用 `range`+`push` 拼数组。
- 注入：`isArr` / `isIdType` / `isInt = Number.isInteger`；
  `getCount` 回调由 `compiler.js` 传 `this._getCalleeExpectedParamCount`
  （沿用 captured 档 collectLocal 模式，独立开时仍走宿主 JS 版）。
- 门禁扩到 **232/232**：16 个参数数查询 + 15 个归一用例 + 2 个源码
  （`add3(1, x - 3)` / `f(1, y - 3)`）做字节码逐字节比对。
  源码已用 hook 验证过 `changed=1`，确实触发归一而非两侧都不触发的假覆盖。
- 288 语料（现为 295 passed）在默认 / `callee-args` / `1` 三档输出逐字一致；
  符号扫描 5/5，新种子无 `sl_unknown`。

### 任务 B 第十二刀：yield 检测 ✅

- 新增 `selfhost/vm/ast_yield.seed`，用 `containsYieldImpl(node, isTop, ...)` 一个实现
  同时覆盖 `containsYieldSeed` / `containsYieldInnerSeed`（避免互递归），对应
  `_containsYield()` / `_containsYieldInner()`；新增独立开关 `yield`。
- 唯一语义差异：顶层版对 `function`/`FunctionDef` 遍历 body（递归走 inner 语义），
  inner 版对 function/lambda/CoroutineDef 一律 false。`macroCall` 查宿主宏体
  （注入 `macros` -> `getMacroBody(name)`），查完**不提前 return**，继续通用遍历。
- 🚨 **新坑：循环体内首次赋值的变量不会登记到外层 `let`**。生成 JS 里
  `val = node[ks[i]]` 因在 `for` 体内首次赋值，被包进 `__forIn_N` 后变成隐式全局，
  递归调用覆盖它导致通用遍历漏检（case 6/7/20）。修法：函数顶层先 `val = null`
  让编译器登记为外层局部变量。这是 `noMemo` 之后的同类作用域陷阱。
- 门禁 DUMP 遇 coroutine 源码 `consts` 含循环引用，`JSON.stringify` 抛错；
  改用 `WeakSet` replacer 把重复引用标成 `[CIRCULAR]`，开/关两侧仍逐字可比。
- 门禁扩到 **261/261**：27 个 yield 用例（顶层+inner 各一次）+ 2 个「普通 fn 含 yield」
  源码（`fn gen(n) { yield n ... }` 被 for-in 迭代）字节码逐字节。已 hook 验证
  调用点 `calls=2/trues=2`，避免假覆盖。
- 295 语料在默认 / `yield` / `1` 三档输出逐字一致；符号扫描 5/5。

### 任务 B 第十三刀：函数规格识别 + 调用形状遍历 ✅

- 新增 `selfhost/vm/func_spec.seed`，三个函数：
  - `getPushRangeReturnArrayFuncSpecSeed` → `_getPushRangeReturnArrayFuncSpec()`
  - `onlyCallableUsageSeed(node, name, mode)` → `_isOnlyZeroArgCallableUsage()` /
    `_isOnlyConstCallableUsage()`（同构，用 `mode='zero'|'const'` 合一个实现）。
  - 新增独立开关 `func-spec`。
- 结构匹配边界：function + 0 参 + 3 句 body（空数组初始化 / forC / return arr）；
  `forC` 必须 `i=0; i<end; i=i+1`，end 为非负整数；循环体单句 push（成员调用或全局
  push 两种形式）；return 的数组名须与初始化名一致。`isNumValue(n, null)` 表示不检查
  具体值（SeedLang 侧不用 undefined 传参）。
- 🚨 再次踩到第十二刀的同类坑：`args = node.args` 只写在 `isTarget` 分支，非 target
  分支递归传的是初始 null，导致 case 11/12 漏检。已把赋值提到分支外。
  **规则强化：种子函数里所有在分支/循环中首次赋值的变量，先在函数顶层初始化，
  并且检查赋值是否覆盖所有分支路径。**
- 注入 `isArr/isObj/isIdType/isNumValue/isInt/propName/keysOf`，避开 CLC `sl_unknown`
  与 SeedLang 类型口径差异。
- 门禁扩到 **315/315**：19 个结构匹配用例（逐字段破坏）+ 34 个调用形状用例
  （两方法各 17）+ 2 个 push-range 源码字节码比对。源码 hook 验证
  `spec=1 / zeroMap=1 / elided=1`。
- `forC` 源码语法是 `for (i = 0; i < 5; i = i + 1) { ... }`（分号形式），
  不是 `for i = 0; ...`；门禁源码据此写。
- 295 语料在默认 / `func-spec` / `1` 三档输出逐字一致；符号扫描 5/5。

### 任务 B 第十四刀：经典斐波那契识别 ✅

- 新增 `selfhost/vm/fib_spec.seed`，两个函数：
  - `isClassicFibAstNodeSeed` → `_isClassicFibAstNode()`：严格结构匹配
    `fn name(p) { if p <= 1 { return p } return name(p-a) + name(p-b) }`，
    `(a,b)` 必须是 `(1,2)` 或 `(2,1)`（顺序可互换）。
  - `canElideClassicFibFunctionSeed` → `_canElideClassicFibFunction()`：
    前者 + 从 `idx+1` 起所有语句里 name 只以常量单参调用出现。
    复用已自举的 `_isOnlyConstCallableUsage`，由 `compiler.js` 以回调注入
    （`fib` 档独立开时走宿主 JS 版，与 `func-spec` 档同开时才走种子版）。
  - 新增独立开关 `fib`。
- 门禁扩到 **347/347**：20 个结构匹配用例（含 1/2 与 2/1 互换、差值 1/3 反例）
  + 7 个 elide 用例，另加 4 个源码字节码比对（正例 2 + 阴性对照 2）。
- 阴性对照很关键：`g = fib`（当值用）和 `fib(x)`（非常量参数）都**不** elide，
  但 `_classicFibNames` 仍登记。已 hook 验证这两条确实走到不同分支，
  否则「两种判定都返回 false」无法区分。
- 295 语料在默认 / `fib` / `1` 三档输出逐字一致；符号扫描 5/5。

### 任务 B 第十五刀：系列求和模式识别 ✅

- 新增 `selfhost/vm/series_spec.seed`，用 `isSeriesFuncSeed(node, kind, ...)` 一个实现
  覆盖三个函数（`kind` = `sum` / `square` / `squareMinus`），对应
  `_isSeriesSumFuncAstNode()` / `_isSeriesSquareFuncAstNode()` /
  `_isSeriesSquareMinusFuncAstNode()`；新增独立开关 `series`。
- 三者前 80% 完全相同：0 参 + 3 句 body + `acc = 0` + `forC(i=0; i<p; i=i+1)` +
  `return acc`。只有循环体累加式不同：
  - `sum`：`acc = acc + i`
  - `square`：`acc = acc + i*i`
  - `squareMinus`：`acc = (acc + i*i) - i`（**外层是减法**，left 是 `acc + i*i`）
- 🚨 第三种的形状容易写反：不是 `acc - i*i + i`（那是左结合加法），
  而是 `(acc + i*i) - i`。第一版门禁就是按错的形态写的，三种全 false 才发现。
  判据：`b0.right.op === '-'` 且 `b0.right.left.op === '+'`。
- 门禁扩到 **419/419**：22 个形态用例 × 3 个方法 = 66 项，另加 3 个源码字节码比对
  （分别登记为 `sum_i` / `sum_i2` / `sum_i2_minus_i`，hook 已验证）。
- 至此 `compile()` 里全部 `_constFoldFuncKinds` 分类器都已被 SeedLang 覆盖。
- 295 语料在默认 / `series` / `1` 三档输出逐字一致；符号扫描 5/5。

### 任务 B 第十六刀（护栏）：逐语句字节码定位工具 ✅

**不是自举，是安全网**。动 `func()` / `expr()` 之前必须先有它。

- 新增 `tools/vm-stmt-code-ranges.js`，`npm run stmt-ranges`。
  `stmt()` 里每编译完一条语句就抓一帧快照：`bytes`（**该语句自己生成的字节码**）、
  `codeStart/codeEnd/span`、`constsLen/constsTail`、`varsCount/varsTail/varCount`、
  `localsLen/funcNamesLen/stmtRangesLen`、`fibKinds/elided/nopRanges/opStarts`。
  同一份源码分别用「JS 参考」和「种子版」跑，逐语句 diff，报第一条不一致的语句、
  不一致的字段、以及字节级首个差异位置。
- 钩子由 `this._stmtTrace = []` 打开，默认 `null` 零开销（实测 2.3 vs 2.1 ms/次，
  差异在噪声内）。`compile()` 顶层循环 + `func()` 两处 + `coroutineDef` 三处都接了钩子，
  并加了 `_currentFuncName` 以便区分「哪个函数体的第几条语句」。
- 配套方法：`_traceStmtResult()` / `_bodySeqId()` / `_constTag()`，
  以及 `_nopStmtRange()` 里累加 `_nopTraceCount`（NOP 抹除次数是 push-range 一类的
  可观测副作用，不记下来定位不到）。

**自检 `npm run stmt-ranges:self-test` = 17/17 PASS**。它给种子侧注入四种已知缺陷，
要求每种都被检出、且落在**具体语句**上：

| 注入 | 缺陷语义 | 期望检出字段 |
|---|---|---|
| `var-off` | 变量槽位整体 +1 | `bytes` |
| `const-dup` | 常量表条目重复插入 | `constsLen` + `bytes` |
| `emit-len` | 每条指令后多发一个 NOP | `span` + `bytes` |
| `cap-drop` | 闭包捕获扫描恒返回 0 | `bytes` |

另加反向断言：**无注入时 13 条内置语料必须全部干净**（防假阳性）。

🚨 **本工具自己踩过的两个坑，改工具时务必守住**：

1. **模块钩子匹配串**：`compiler.js` 里写的是 `require('./compiler_seed')`，
   **没有 `.js` 后缀**。第一版用 `endsWith('compiler_seed.js')` 判断，钩子从未命中，
   四种注入全部"通过"，工具照样打印「逐语句一致」。→ 改用 `/compiler_seed$/`。
   **判据**：改动工具后必须跑 `--self-test`，不能只跑基线。
2. **工厂返回值是后填的**：`createSeedConstantFolder()` 先建好 `result` 对象，
   再逐块 `Object.assign`。在工厂内部读 `r.emit` / `r.var` 拿到的是 `null`。
   → 用 `Proxy` 在**属性被读的那一刻**才取原实现。同理，`var` 的签名是
   `(vars, name, idx, varCount) -> {value, varCount}`，`emit` 是
   `(code, starts, addFn, op, arg...)`，`const` 是 `(consts, v)`——别照直觉写。

⚠️ 另一条观测（对后续自举有用）：`op()` 的注入在 `print(1 + 2 * 3)` 上看不到差异，
因为常量二元会被 `optimizeExpr` 先折叠掉、根本走不到 `op()`。
**"改了一行却没差异"要先怀疑这条路径没被走到**，而不是怀疑工具。

**其它验证**：3 个真实种子文件（`series_spec` / `fib_spec` / `func_spec`，共 179 条语句）
逐语句一致；默认 / `series` / `1` / `fib` / `emit` 五档开关下 13/13 全一致；
`verify:vm-compiler-seed` 仍 **419/419 PASS**（说明钩子没改坏字节码）。

### 任务 B 第十七刀：字节码级经典 fib 标记 `_markClassicFibFuncs()` ✅

**这是 `func()` 内部逻辑第一次被整块搬走**——关键区别：它的输入是 `(code, consts)`，
不是 AST。这代表了 `func()` / `expr()` 里可搬走的一类：**字节码后处理**。

- 新增 `selfhost/vm/fib_mark.seed`：`markFibFuncSeed(code, consts, f, op, isFunc, isArr)`
  判定单个函数常量，返回 `{ok, ip}`；`scanFibFuncsSeed(...)` 扫整个常量池，
  返回 `[{idx, ok, ip}]`。开关 `SEED_VM_COMPILER_SEED=fib-mark`。
- **判定进种子，副作用留宿主**：种子不写 `f._isClassicFib`、不碰 `globalThis`，
  只返回纯数据；`compiler.js` 拿结果落标记。这样门禁能直接比对返回值，
  而不是"改完再看最终字节码对不对"。
- OP 数值以**数组**注入（`op[0]=LT_CONST_RETURN_LOCAL` … `op[9]=RETURN_SIMPLE`），
  不走 `map[name]` 查表——这个函数要扫整个常量池，按名字查表在每个字节上都在发生。
- `ip` 字段保留原 JS 版 S1..S12 的失败站点信息（等价于"结束时 ip 停在哪"），
  失败时拼成 `globalThis.__cfSite = 'ip=N'`。原版那套 S 编号是为逐个条件调试用的，
  自举后没必要再逐条对齐，但**站点的可观测性要保住**。

🚨 **坑：`len()` 不能用来判数组**。`len(null)` 是 0、`len(obj)` 是对象的键数，
第一版用 `len(x) < 0 { return false }` 当 `isArray` 用，会把**没有 params 的函数**
误判成 **0 参函数**——恰好是要排除的情形。必须走宿主注入的 `isArr`（`Array.isArray`）。

⚠️ **另一个观测：`fn fib(n){...}` + `print(fib(10))` 编出来常量池里没有函数对象**，
因为整个调用被常量折叠求值掉了。要测标记必须让 fib 出现在常量池里：
`x = 3  print(fib(x))`（实参非常量）或 `g = fib`（函数值逃逸）。
**写 fib 相关用例前先确认 consts 里有 `type:'func'` 条目**，否则"两侧都扫到 0 个"会假绿。

- 门禁从 419 扩到 **433/433**：7 条源码 × (逐项比对 + 扫描数断言 + 命中数断言)。
  命中数断言是关键——只比 seed vs js 时，两侧都漏扫也是"一致"。
  7 例覆盖：`(n-1)+(n-2)` / `(n-2)+(n-1)` / `n<2` 融合变体 / `(n-1)+(n-1)` 阴性对照 /
  两参函数 / 普通加法 / 双函数常量只命中一个。
- 有效触发已验证：hook 计数显示两条源码各走一次种子分支，0 次 JS 兜底。
  五档（默认 / `fib-mark` / `1` / `fib` / `series`）字节码逐字相同；
  逐语句定位工具 17/17；自检 17/17。

### 任务 B 第十八刀：循环体控制语句检测 `_containsLoopControlStmt()` ✅

纯 AST 遍历，第二种"整块搬走"的形态（第十七刀是字节码后处理，这刀是 AST 谓词）。

- 新增 `selfhost/vm/loop_control.seed`：`hasLoopControlSeed(stmts, self, isArr)`，
  开关 `SEED_VM_COMPILER_SEED=loop-control`。递归由桥接层注入回调 `self`
  （种子代码不写 `this.`），`isArr` 同样是宿主注入。
- **判据**：它决定 `whileStmt` 能否用 `LOOP_LT` 融合快路径——body 里有 break/continue
  就必须降级成三段式，生成的字节码完全不同。所以这个谓词一错，`continue` 语义就被吞。
- 🚨 **必须用 `found` 标志，不能在循环体里 `return true`**：`for` 体被包成
  `__forIn_N` 辅助函数，`return true` 只退出辅助函数。本次守住了这条，没踩。
- 🚨 **`one = [s.alternate]` 这类"条件分支内首次赋值"必须提到函数顶层初始化**，
  否则变成隐式全局变量。本次写了 `one = null` 在顶部，正确。
- 四种嵌套位置（then / else / body / alternate）**必须全覆盖**：只测顶层 break 的话，
  漏掉 alternate 分支也"一致"——门禁里 22 个用例覆盖了全部四种 + 8 层深嵌套。
- 门禁 433 → **455/455**（22 例逐例比对 + 1 项"两态都有"的用例有效性断言）。
- 有效触发：hook 显示种子分支 2 次、JS 兜底 0 次，`true`/`false` 两态都出现。
- 逐语句工具语料扩到 **20/20**（新增 3 条 while，覆盖 `LOOP_LT` 快路径 vs 降级三段式）。

### 任务 B 第二十二刀：push 循环捕获 `_capturePushRangeForC()` ✅

可达块（12 次调用 / 12 次命中，idx 与 const 各 6 次），按新判据先验证再动手。

- 新增 `selfhost/vm/push_range.seed`，开关 `SEED_VM_COMPILER_SEED=push-range`。
  识别四种形态：`a.push(i)` / `a.push(7)` / `push(a,i)` / `push(a,7)`，
  返回 `{arrName, idxName, start, end, codeStart, codeEnd, pushKind, pushConst}`。
- **codeStart/codeEnd 由宿主原样透传**（是循环生成字节的定位信息），种子不计算。
- ⚠️ **ABI 归一**：种子里 `pushConst: null` 表示"无常量"，JS 基准是 `undefined`。
  桥接层做 `{...r, pushConst: r.pushConst === null ? undefined : r.pushConst}`。
  与 builtins 的 'raw'/'exact' 归一同类——不能让 null 漏到下游。
- 🚨 **SeedLang 对象字面量不支持尾逗号**：`{a:1, b:2,}` 报
  `Expected property key ... found RBRACE`。这在前面几刀没遇到过。
- 门禁 505 → **519/519**：13 例（四种命中形态 + 非零起点 + 5 类阴性 + 3 脏输入），
  固定传 `codeStart=10/codeEnd=20` 验证透传，并断言 idx/const 两形态都覆盖。
- 有效触发：种子分支 9 次、JS 兜底 0 次、命中 9 次（idx 6 / const 3）。

🚨 **本刀工具坑：Python raw string + `\\n` 会写进 JS 字面双反斜杠**。
Python `r"...'a=[]\\nfor...'..."` 在文件里留下 `\n`（两个字符），Parser 把源码
当单行解析，生成循环 AST，`clone()` 无限递归 → **V8 OOM（4GB heap）**。
修法：普通字符串里写 `'\\n'`（最终文件里是 `\n` 转义），或 raw string 里写 `'\n'`。
**跨语言写源码时，先 `node --check` + 打印一行确认转义层，再跑门禁。**

### 任务 B 第二十一刀：索引赋值循环匹配 `_matchIndexAssignForC()` ✅

可达块（实测 8 次调用 / 4 次命中），按新判据先验证再动手。

- 新增 `selfhost/vm/index_assign.seed`，开关 `SEED_VM_COMPILER_SEED=index-assign`。
  识别 `for (i=0; i<n; i=i+1) { a[i]=i }`，返回 `{arrName, idxName, start, end}`。
- ⚠️ **必须兼容新旧两种 AST 格式**：`init`/`update` 在当前 Parser 下是
  `{type:'expr', expr:{type:'assign'}}`（旧格式），而 body 里的 `a[i]=i` 直接是
  `{type:'assign'}`。种子里用 `if isObj(x) && x.type=='expr' { x = x.expr }`
  做 unwrap，与基准同口径。**不要统一成一种格式**——那是改语义。
- 宿主注入 `isObj`/`isId`/`isNum`，与已自举的 func_spec/series_spec 同模式。
- 门禁 491 → **505/505**：13 例，用**真实 Parser 解析的 forC 节点**做用例
  （比手工 AST 更能验证混合格式），含非零起点、不同变量名、5 类阴性
  （右值非 idx / push 形态 / 步长非 1 / `<=` / body 多句）+ 4 个脏输入。
- 有效触发：种子分支 6 次、JS 兜底 0 次、命中 4 次。
- 逐语句语料 23 → **24**（新增正例 + 非零起点变体）。

### 任务 B 第二十刀：标识符全图遍历 `_nodeUsesIdentifier()` ✅

**第一刀按新判据选出的方法**：先 hook 验证 `calls>0 && oks>0` 再动手。
实测在 4 条顶层 forC 语料上 4 次调用、4 次命中，种子分支 4 次、JS 兜底 0 次。

- 新增 `selfhost/vm/node_uses_id.seed`，开关 `SEED_VM_COMPILER_SEED=node-uses-id`。
- 语义：遍历**任意对象图的全部自有属性**（含数组元素、嵌套对象），只对
  三种 id 形态（id / identifier / Identifier）且 name 相等返回 true。
  与已自举的 `ast_contains.seed` 不同——那个只查标识符节点，这个查全图。
  注意 `{name:'x'}` 必须是 false（普通字符串属性不当标识符）。
- 用途：`_isIdentifierUnusedInRemainingStmts()` 判断变量在后续语句是否还被用，
  供 push-range 的 NOP 抹除使用——**有实际编译收益**。
- 宿主注入：`isObj` / `isArr` / `keysOf`（Object.keys）/ `isId` / 递归 `self`。
- 🚨 本刀又踩了一次"循环内变量顶层初始化"：`j = 0` 写在 while 内首次赋值，
  写完立刻发现并提到顶层。**写种子时先扫一遍所有赋值点**，不要等门禁报。
- 门禁 473 → **491/491**：17 例（数组/深层嵌套/三种 id 大小写/普通 name 属性阴性）+ 两态断言。
- 逐语句语料 20 → **23**（新增 3 条顶层 forC 覆盖 NOP 抹除路径）。

### ⚠️ `compileToJS Output Test` 偶发 11/16（2026-12-01 03:53）

全量一次出现 5 个失败，全在该组。排查：
- 单组串行复跑 **16/16 PASS**；`dist/` 时间戳稳定（02:42，无并发重写）。
- 根因：`tests/unit/test-compile-to-js.js` 的 `compile()` 用**固定临时文件名**
  `_tmp_compile_test.seed` / `_tmp_compile_test.js`，靠 `dist/cli.js --compile` 写回。
  全量测试资源紧张时多个进程争用同一临时文件，断言读到别人的输出。
- 判据：失败集中在该组 + 单组 16/16 + `dist/` 稳定 → 偶发，不是 Phase 4 回归。
  全量复跑 **1852/1852 PASS**。与 `Published Package Usability` 的偶发同类。

### ⚠️ 可达性调查（2026-12-01 03:35）：成片的 `_try*ForC` 是死代码

第十九刀追查中发现一个**影响后续选块的重要事实**：`_isCounterFactoryFuncAstNode`
所在的 `_tryElideClosureCounterLoopForC()` 在当前 parser 下**不可达**：

- `parseCounterBind()` 要求 `s.type === 'expr' && s.expr.type === 'assign'`（**旧 AST 格式**），
  而当前 Parser 对 `c = counter()` 直接产出 `{type: 'assign'}`（无 `.expr` 包裹）。
- 三种真实写法（直接调用 / 对象属性 `{c: counter()}` / 前置 `n=0`）实测
  `_isCounterFactoryFuncAstNode` 调用次数均为 **0**。
- 广检查 9 个 `_try*ForC`（StringConcat / ConstArrayAssign / MathOpFloorHalf /
  TernaryParity / SeriesClosedForm / PushRange / PushRangeVar / ObjectLiteral /
  ClosureCounter）在 9 条顶层 forC 语料上**全部 0 命中**。
- 另外：函数体内的 `forC` 常被 push-range 优化整函数 elide（`stmt()` 收到 `function`
  后因 `_elidedClassicFibFuncs.has(name)` 直接 `break`），所以函数体里的循环也到不了
  `forCStmt()`。顶层 `forC` 能到 `forCStmt()`（实测 3/3），但里面的 `_try*` 仍不命中。

**结论**：这些 `_try*ForC` 是遗留优化，真正的有效路径在别处
（push-range 实际走 `_capturePushRangeForC()` + NOP 抹除，门禁 hook 打在
`_getPushRangeReturnArrayFuncSpec` 上，所以以前"验证过触发"没错——只是触发的是另一条路）。

**对自举的影响**：
- 第十九刀保留为**纯能力验证**（门禁 473/473，种子实现正确），但不得声称"实际路径覆盖"。
- **后续选块必须先做可达性验证**：hook 目标方法 + 跑一批语料，确认 `calls>0 && oks>0`
  再动手。只做"纯 AST 判定正确"不够——不可达的块自举了也没有生产价值。
- 修死代码会改变默认关闭时的行为，违反 Phase 4 的"逐字一致"原则，**不要顺手修**。

### 外部干扰记录（2026-11-30 03:49 起）

- `examples/browser/agent_browser.seed` 与 `examples/browser/agent_browser_multistep.seed`
  是**未跟踪**文件，03:49 后由外部出现/改动，分别含 7 / 9 处 `cap(...)`，
  CLC 明确不支持 → `test-clc-corpus-symbols` 的
  「every seed compiles to C without throwing」变 4/5，`npm test` 1820/1821。
  与本轮 Phase 4 改动无关（本轮新增种子不产生未定义符号）；不要擅自删改这些外部文件。
- 04:27 左右**外部进程**又改了 `tests/unit/test-clc-corpus-symbols.js`：
  `collectSeeds()` 现在跳过 `examples/browser` 目录（理由是 Agent 种子依赖解释器/VM
  的 `cap(...)` 注册，CLC 按设计不支持）。之后单组复跑 5/5。这不是本轮 Phase 4 的改动，
  不要把它算作自举成果；若外部进程回滚，1 个失败会回来。
- 04:46 左右外部又出现未跟踪的 `examples/clc/seedthree.seed`，CLC 生成物含
  `sl_unknown`，使符号扫描回到 4/5（全量 1822/1823 的唯一失败项）。本轮
  `ast_contains.seed` 自身生成物只有 `sl_containsIdSeed` / `sl_containsSelfCallSeed`，
  没有未定义符号。
- ⚠️ **`Published Package Usability` 偶发 2/7（2026-12-01 02:24 一次）**：该组做
  `npm pack` + `npm install <tgz>` + 起 CLI，受磁盘/进程压力影响，全量里偶发失败；
  单组复跑连续两次都是 **7/7**，全量复跑也全绿。判据：单组 7/7 + 报错在 pack/install
  阶段（不是 seed 运行阶段）→ 环境偶发，不是 Phase 4 回归。别去改包配置。
- ⚠️ 04:13–04:17 与 04:30 左右 `dist/` 被并发重写，导致一次 `npm test` 出现
  **52 个无关组假失败**（`dist/core/interpreter.js` 被读到写一半，报
  `SyntaxError: Unexpected end of input`，测试套件显示 "No results parsed"）。
  判据：单组串行复跑全绿、`node --check dist/core/interpreter.js` 事后正常、
  `dist/` 224/238 文件时间戳集中在这两个窗口。**测试前先确认没有 tsc 正在写 dist**。

---

## 任务队列（未完成的按顺序）

### 任务 A：已收口（2026-12-02，用户决定）

**运行时原生化 R0–R2 到此为止**，定位为**能力验证**，不是运行时替换。

收口依据（295 个种子语料，2026-12-02 实测）：

- 默认全关：6.6s，295/295 PASS
- `SEED_VM_COMPILER_NATIVE=all` + `_STRICT=1`：**166s（25×）**，295/295 PASS

结论：**语义可行、性能不可接受**。进程级文件通道的固有成本（每次请求一次
10–16ms 轮询 + 一次 JSON 序列化）不可能靠优化抹平。已达成的事实是：

- 31 个种子都能由 CLC 编成原生 exe（编译层自足）
- 其中 3 块的逻辑真的能在原生 exe 里跑对，且与 JS 参考逐例一致（85/85）
- `opcodes` / `const_fold` 能接进 `compiler_seed.js`，开关前后字节码逐字相同

**不再做的事**：不再往进程级通道上加模块（`ast_contains` 也不接）。
真要替换运行时，得走共享库/FFI，或把整层 compiler 编成单个 exe——都是独立立项，
不在 Phase 4 范围内。

⚠️ 常驻进程的孤儿风险仍在（父进程被强杀时 `stop` 写不进去，靠 60s 空闲自退兜底）。
开关默认关闭，不影响任何生产路径。

### 任务 B 剩余：纯函数块已切完，下一刀是 `stmt()` / `expr()`

**2026-12-02 量化结论**（`npm run probe:compiler-methods`，295 个种子语料）：
compiler.js 里还有 **44 个**方法没接种子，其中**只有 9 个可达**，而这 9 个全是
基础设施 / IO / 宿主状态谓词，**没有一个适合搬**：

| 方法 | calls | 归类 | 为什么不搬 |
|---|---|---|---|
| `_recordStmtCodeRange` | 5694 | 工具记账 | 往 `_stmtCodeRanges` Map 写字节区间，纯宿主副作用 |
| `_traceStmtResult` | 5694 | 工具钩子 | `_stmtTrace` 为空时应零开销，搬走反而多一次调用 |
| `_existsInOuterScopesForLocals` | 2017 | 宿主状态 | 读 `this.locals`，是 `_collectLocalVars` 的注入点 |
| `_hasVisibleGlobalForLocals` | 1895 | 宿主状态 | 读 `globalVars`/`globalVarFirstOrder`，同上 |
| `_isFrameLocal` | 307 | 宿主状态 | 包 `findLocal`，读 `this.locals` + `currentFuncConst` |
| `_seedTopLevelGlobals` | 295 | 状态构建 | 扫 AST 填三个宿主集合，输出不是纯数据 |
| `_inlineFileImports` | 295 | 文件 IO | 读磁盘、递归内联模块 |
| `_isKnownFunctionNameForLocals` | 42 | 宿主状态 | `funcASTs[name]` 一次查表 |
| `_resolveImportFile` | 1 | 文件 IO | 路径解析 |

**35 个方法在生产路径上 0 命中**，包括所有 `_try*ForC`、宏展开全家桶
（`_expandSubstitutionMacro` 等）、`_isSimpleAddFuncAstNode`、
`_isIdentifierUnusedInRemainingStmts`、`_nopStmtRange`。这些搬过去只能算能力验证，
**不要再往上投入**（历史上 9 个 `_try*ForC` 已经白搬过一轮）。

所以任务 B 剩下的唯一实质工作就是 **`stmt()` / `expr()` 的代码生成主体**。

**进度（2026-12-02）**：`ifStmt()` 已完成（第二十三刀），见下方专节。`stmt()` 里
各语句类型在 295 语料上的频次：`assign` 44.7% / `if` 16.3% / `expr` 14.6% /
`return` 9.8% / `while` 5.3% / `function` 4.5% / `forIn` 2.6%，其余 <0.6%。

**已完成**：`ifStmt()`（第二十三刀）、`_whileHeader()`（第二十四刀）、
`expr()` 的 `and`/`or`（第二十五刀）。
`whileStmt` 的尾部 130 行**仍留在 JS**——不是因为它死了（它可达，见专节），
而是因为它是一条独立的融合逻辑，值得单独一刀。

**结论（2026-12-02）：任务 B 的代码生成主体已到收益边界。** 剩下三块都不划算：

| 候选 | 行数 | 为什么不划算 |
|---|---|---|
| `stmt()` 的 `case 'expr'` | 15 | 内容全是 `_lastExprWasAssign` / `_exprAsStmt` / `_lastConstAssign` 三个**宿主标志**的读写。搬过去 = 9 个回调包 8 行，比 `ifStmt`（9 回调 / 26 行）更空 |
| `stmt()` 的 `assign` / `Return` / `LetDecl` | 41 / 39 / 37 | 90% 是 `findLocal` + `capturedVars` + `globalVars` 四分支作用域解析，本来就是宿主状态 |
| `expr()` 的算子特化 | ~68 | 同上（`findLocal` / `globalVars` 分派），且全仓 **72/159 个算子从未产出**，大片不可达 |
| `whileStmt` 尾部融合 | ~130 | 唯一可达分支只有兜底 `INC_GLOBAL_JUMP`，其余 5 个要求 `bodyLen === 0` 的 `expr(assign[id])` 形态，无 AST 生产者能产出 → 白搬（同 9 个 `_try*ForC`） |

**判据**：一块逻辑值不值得搬，看「纯逻辑行数 / 宿主回调数」。`ifStmt` 26/9 值得，
`and`/`or` 12/6 值得（且是 `expr()` 唯一无作用域状态的块），`case 'expr'` 8/9 不值得。

**不要做 `assign` / `forIn`**：逻辑 90% 是作用域解析（local/captured/global 四分支 +
捕获登记 + 新建局部槽 + temp local），这些本来就是宿主状态；搬过去种子只会变成一串
`h.xxx()` 调用，没有实质逻辑迁移。

**成本参照**：驱动式 ABI **没有可测的编译期开销**（295 语料，默认与全开中位数
7485 vs 7412 ms，差异 ~1%，在噪声内）。和原生 ABI 的 25× 完全不是一个量级。

**目标**：把语句/表达式代码生成 SeedLang 化，每刀都要字节码级 oracle。

**做法**：
1. 每切一刀先 `npm run stmt-ranges` 跑基线（当前 **26/26 干净**），改动后再跑；
   失败时工具直接报「函数名[语句下标] 类型 + 不一致字段 + 首字节偏移」，照那条查。
2. `npm run stmt-ranges:self-test` 必须 **17/17**——工具退化成哑巴比没有工具更危险。
3. 建议从**单一语句类型**起步（如 `if` / `while` / `assign`），不要一次动整个 `stmt()`。
4. 自举 core 层（任务 C）之前，先确认所有种子编译都带 `{ noMemo: true }`。

**判据**：
- 沿用 `tools/verify-vm-compiler-seed.js` 的两层结构；JS 参考必须是未替换的 Compiler 方法。
- **每加一块先扩 `vm-stmt-code-ranges.js` 的 BUILTIN 语料到能覆盖新块的分支**，
  再用 `--self-test` 确认工具仍能看见差异。
- 字节码级不一致即使运行结果相同也算失败。
- 每加一个模块都扩一个独立开关位（如 `SEED_VM_COMPILER_SEED=stmt-if`），
  不要直接把所有模块绑在 `1` 上，便于二分定位。

### 任务 B 第二十三刀：驱动式 ABI（`ifStmt`）

前二十二刀都是**纯函数**：输入 AST/字节码，输出数据，宿主负责副作用。
代码生成不是纯函数——它要 emit 字节码、改 `this.code`、递归编译子语句。
所以引入第二种 ABI：**种子做驱动，宿主注入能力**。

```seed
fn ifStmtSeed(node: map, prep, isConst, truthy, exprFn, emit2,
              patchAt, stmts, elseIf, opJF, opJ) { ... }
```

九个能力 + 两个算子常量，全部作为**独立形参**。三条硬约束：

1. **不能传一个带方法的宿主对象**再调 `h.emit(...)`——CLC 对形参对象上的成员调用
   会生成 `sl_unknown`，直接破坏 32/32 严格编译。
2. **每个形参只用一种 arity**。同一形参混用 `f(x)` 与 `f(x,y)` 会生成
   `SlClosure` / `SlClosure2` 互转，编译失败。
3. **只被转发的闭包形参要放证据锚点**（`if false { prep(node) }`），否则被推成
   `long long`。

宿主侧用 **WeakMap** 缓存回调数组（`ifStmtHostOf(self)`），不往 Compiler 上加实例字段：

```js
const _ifStmtHostCache = new WeakMap();
function ifStmtHostOf(self) {
    let host = _ifStmtHostCache.get(self);
    if (host) return host;
    host = [ (n) => self.optimizeExpr(n), ..., OP.JUMP_FALSE, OP.JUMP ];
    _ifStmtHostCache.set(self, host);
    return host;
}
```

回调数组只依赖 `self`，所以每个 Compiler 实例只分配一次，而不是每条 if 语句一次。

#### 🚨 这一刀差点假绿：门禁语料里没有「非常量 if-else」

第一版接好后，`verify:vm-compiler-seed` 545/545 全绿。但**故意把
`patchAt(endPos)` 改成 `patchAt(elsePos)` 注入缺陷后，门禁仍然 545/545 通过**。

原因：原 26 个语料里两个 if 的条件都是常量
（`if 1 < 2 {...}` / `if "a" == "a" {...}`），`optimizeExpr` 把整个 if 折掉了，
**根本走不到 emit/patch 路径**，缺陷无处暴露。

修法：补两个非常量 if-else 语料（含 else-if 链），并把门禁从「只有全开一组」
扩成「全开 + 单块各一组」。现在注入同样的缺陷会得到 **4/549 FAILED**
（2 个新用例 × 2 组）。

**判据**：新增一块自举逻辑后，必须**故意注入一个缺陷**确认门禁变红。
只跑通不够——门禁本身可能看不见这条路。

### 任务 B 第二十四刀：while 头部 + 全仓算子可达性测绘

`whileStmt()` 有 218 行，但**不是一块**：头部（常量折叠 + 三条融合快路径）先搬，
尾部（约 130 行字节码融合）留下。

#### 🚨 更正：尾部**不是**死代码（2026-12-02 复查）

第一版结论写的是「尾部确认是死代码，不搬」。**这个结论错了**，复查时找到反例：

```seed
i = 0
c = 1
while i < 5 { c && (i = i + 1) }
print(i)          // 5，语义正确
```

这条会走到尾部**兜底分支**（`compiler.js` 的 `else` 分支）产出 `INC_GLOBAL_JUMP`。
`||` 同样成立；把 `+1` 换成 `+2` 也成立。

**根因**：`_exprAsStmt` 是**整棵子树**的编译期标志，不是单节点的。`stmt()` 的
`case 'expr'` 把它设成 `true` 后编译整个表达式树，所以 `c && (i = i + 1)` 里
嵌套的 assign 也能看到它 —— 于是 `expr()` 的全局快路径产出 `INC_GLOBAL`，而它恰好
是这条语句 emit 的**最后 3 个字节**（`&&` 的 `JUMP_FALSE` 在它之前）。尾部条件
`code[codeLen-3] === OP.INC_GLOBAL` 因此命中。

**为什么最初的测绘没抓到**：1396 个语料里没有任何一处 `while` body 以
`cond && (i = i + 1)` 结尾 —— 是**语料未覆盖**，不是语言不可达。而且尾部会把
`INC_GLOBAL` **原地改写成** `INC_GLOBAL_JUMP`（`code.length -= 3` 后重发），
所以只看最终字节码里的 `INC_GLOBAL` 数量永远是 0，天生看不见这条路。

原始测绘数据（仍然有效，只是解读要改）：

| 算子 | 全仓 1396 语料产出次数 |
|---|---|
| `LOOP_LT` | 13 |
| `LOOP_LT_GLOBAL` | 17 |
| `LOOP_LT_LOCAL2` | 123 |
| `LOOP_LT_GLOBAL2` | 1 |
| `INC_GLOBAL` | 0（语料未覆盖；合成用例可达） |
| `INC_GLOBAL_JUMP` | 0（同上） |
| `FOR_COUNT` / `FOR_SUM` / `FOR_ADD_CONST` / `FOR_COUNT_EVEN` / `LOOP_INC_GLOBAL_SIMPLE` | 0 |

**尾部各分支的实际可达性**（合成用例逐条试）：

| 分支 | 条件 | 可达 |
|---|---|---|
| `FOR_COUNT` / `LOOP_INC_GLOBAL_SIMPLE` | `usedLoopLt && bodyLen === 0` | ❌ |
| `FOR_COUNT_EVEN` | `bodyLen === 13` + 精确算子序列 | ❌ |
| `FOR_SUM` / `FOR_ADD_CONST` | `bodyLen === 3` + 精确算子序列 | ❌ |
| **兜底 `INC_GLOBAL_JUMP`** | `code[len-3] === INC_GLOBAL` | ✅ |

前五个都要求 `bodyLen === 0` 或极短的精确序列，即 body 必须是裸的
`{type:'expr', expr:assign[id]}` —— 而**没有任何 AST 生产者会产出这个形态**：
`parser.js` 对裸 `i = i + 1` 给 `assign`，`ast_helpers.js` 显式把
`Assignment` + `left.type==='id'` 规范成 `assign`，只有 member/index 左值才包成
`expr(assign)`（而它们的左值不是 `id`，进不了快路径）。

**处理**：**不移除**。它是可达且语义正确的语言路径（6/6 语义用例通过），
删掉会静默改变 `cond && (i = i + 1)` 这类代码的字节码，违反「默认关闭时逐字一致」。
它作为**独立一刀**待搬（尾部融合 = 纯字节码后处理，形状接近 `fib_mark.seed`）。

**教训**：算子级测绘的结论只能写成「语料未覆盖」，不能写成「死代码」。
判死代码要么找到 AST 生产者层面的不可能性证明，要么用合成用例穷举语法形态。

#### 顺带：72/159 个算子从未产出

OP 表 159 项里只有 **87 项**被产出过，**72 项从未出现**。这意味着 `expr()` / `func()` 里
不少特化分支也是语料未覆盖。**动手前先确认目标代码依赖的算子真的会被产出**——方法级别的
可达性（`probe:compiler-methods`）不够，算子级别也要看；但反过来，算子没产出也**不等于**
代码死了，还得再问一句「有没有语法形态能让它产出」。

#### 头部怎么接

驱动式 ABI，14 个形参。宿主先算好 `oc = optimizeExpr(condition)` 与
`ctl = _containsLoopControlStmt(body)`，种子选路径并直接 emit，返回
`[mode, endPos, usedLoopLt]`：

| mode | 含义 | 宿主动作 |
|---|---|---|
| 0 | 常量假条件 | 直接 `return`，不生成字节码 |
| 1 | 已走融合路径 | 用 `endPos` / `usedLoopLt` 继续 |
| 2 | 不融合 | 自己 `expr(oc)` + `emit(JUMP_FALSE, 0)` |

`kindOf(name)` 归一成数字（-1 都不是 / 0 当前帧局部 / 1 捕获 / 2 全局），避免把
`{type, idx}` 这种异构对象跨 ABI 传——`localKind` + `localIdx` + `isFrameLocal` +
`isGlobal` 四个谓词被压成一个。

验证：9 个用例覆盖四条路径（含常量真/假、含 break/continue 的非融合），种子版与 JS 版
字节码逐字节一致；注入 `endPos` 缺陷后门禁 **2/589 FAILED**，归因到正确用例。

**门禁结构升级**：第 24 组从「只测 `stmt-if`」改成 `ONLY_MODES` 列表，加新代码生成块
只需往里加一项。

### 任务 B 第二十五刀：`expr()` 的 and/or 短路

为什么只切这 12 行，而不是整个 `expr()`：先按分支量了一遍行数。

| `expr()` 分支 | 行数 | 性质 |
|---|---|---|
| `assign` | 166 | 作用域四分支 + 捕获登记 → 宿主状态 |
| `Call` | 140 | 内置折叠表 + 特化优化 → 宿主状态 |
| `Binary` | 80 | 其中 **`and`/`or` 的 12 行是纯控制流**，其余 68 行是 `findLocal`/`globalVars` 分派 |
| `Assignment` | 37 | 作用域 |
| `template` | 33 | 字符串拼接 |
| 其余 | ~130 | 多为 AST 形态适配 |

`stmt()` 同理：最大的 `assign` 41 行、`Return` 39 行、`LetDecl` 37 行，都是作用域解析；
`case 'expr'` 只有 15 行且内容全是 `_lastExprWasAssign` / `_exprAsStmt` / `_lastConstAssign`
三个宿主标志的读写——搬过去就是「9 个回调包 8 行」，比 `ifStmt`（9 回调 / 26 行）更空，
**按「不做 assign / forIn」的同一标准，这一刀不做**。

所以 `and`/`or` 是 `expr()` 里唯一「可达 + 无作用域状态」的代码生成块。

#### ABI

```seed
fn shortCircuitSeed(kind: string, left: map, right: map,
                    exprFn, emit1, emit2, patchFn, codeLen, op) { ... }
```

6 个宿主回调 + 1 个算子数组。两个设计点：

1. **`emit` 的 arity 必须拆成 `emit1` / `emit2`**。`emit(OP.POP)` 与
   `emit(OP.JUMP_FALSE_PEEK, 0)` 混用同一个形参会让 CLC 生成
   `SlClosure` / `SlClosure2` 互转，编译失败。这与 `whileHead` 里 `emit3` 的处理同源。
2. **`codeLen` 单独回调**，不传 `code` 数组。`patch` 的偏移是
   `code.length - pos - 2`，只需要长度；传数组会把可变容器跨 ABI，没必要。

#### 🚨 踩到的坑：两字节指令用单参 emit

第一版写的是 `falseJump = emit1(opJF)`，比对时字节码少了 1 个字节：

```
js   ... 62,3,5, 10,1 ...
seed ... 62,2,   10,1 ...     // POP 没了，偏移也差 1
```

`JUMP_FALSE_PEEK` 是**两字节**指令（操作码 + 偏移占位）。`emit1` 只压了操作码，
随后的 `patch(falseJump, …)` 正好写到 `falseJump + 1`，把紧跟的 `POP` 踩掉，
于是偏移从 3 变 2。改成 `emit2(opJF, 0)` 后 9/9 用例字节码逐字节一致。

**判据**：把 `emit` 拆 arity 时，要按**指令的实际字节宽度**选，不是按源码里写没写参数。

#### 验证

- 字节码：9 个用例（`&&`/`||` × 真/假、三段链、函数内、混合）逐字节一致。
- 语义：11 个用例在「全关 / `expr-logic` / `all`」三种模式下都 **11/11**。
- 缺陷注入（两次，各打一个分支）：
  - `and` 的 `patch` 偏移 −1 → **5 个 bytecode FAIL + 5 个单块 FAIL**（全部是 `&&` 用例）；
  - `or` 的 `skipJump` 偏移 −1 → **5 + 5 FAILED**（全部是 `||` 用例）。
  两个分支各有一条独立断言，不是靠同一处覆盖。
- 严格 CLC：**34/34**（新增 `expr_short_circuit.seed`）。

### 任务 C：core 层

#### 先测绘：core 不是「方法集合」

compiler 那套「切一个方法」的做法**不能照搬**。core 的形状是：

```
runFull()           4459 行，一个巨型 switch(op)，case 全是单行
run_fast()          3151 行，同型
run_from_ip()       1754 行，同型
execute_op_inline() 2398 行，同型
jit_compiler()      2895 行，字符串生成
+ 一堆纯逻辑模块（value_ops / closure_ops / instance_ops / frame_limits / …）
```

巨型 switch 整块是 VM 实例状态机（`sp`/`fp`/`ip`/`stack`/`frameTop`），**不按函数粒度切**。
可搬的只有后面那批纯逻辑模块。

所以新增了 `npm run probe:core-modules`（`tools/probe-core-modules.js`）：
在 VM 加载**之前**把 14 个模块的导出函数换成计数包装器（`run_full` 顶部是
`const { safeAddValues } = require('./value_ops')`，只要包装先执行，解构拿到的就是包装器），
再跑 317 个语料统计 calls。

#### 测绘结果（2026-12-02）

**35/65 可达，30 个 0 命中。** 但可达的那批按「能不能无损搬」分成三类，两类都不划算：

| 类别 | 代表 | calls | 为什么不搬 |
|---|---|---|---|
| **3 行守卫** | `frame_limits.ensureOperandHeadroom` | **950 万** | 内容只有一个比较 + throw；它就在最热路径上，搬过去只多一层 ABI 开销，零逻辑收益 |
| **宿主对象记账** | `closure_ops.resolveCallCvArr` | 78.9 万 | 73 行全是 `_cvArr` / `_cvRef` / `frameCache` / `hasOwnProperty` 的读写，搬过去是一串回调（同 `assign` 的判定） |
| **JS 专有语义** | `value_ops.normalizeNumericOperand` | 135 万 | 用正则 + `charCodeAt`；SeedLang **没有 `charCodeAt`**，且 `toNumber("a")` 返回 **0 而不是 NaN**，非 ASCII 场景无法保证逐例一致 |
| 同上 | `value_ops.safeAddValues` | 52 万 | 兜底分支 `a + b` 依赖 JS 对全部类型对的隐式转换；用 SeedLang 重写 = 重写 JS 的 `+` 规范，静默分歧风险极高 |
| 同上 | `object_key_safety.*` | 1.6 万 | `Set.has()` 在 SeedLang 里不可用（`s.has(1)` 返回 null），`decodeSeedObjectKey` 还要 `String(n) === key` 的精确格式化 |

**唯一能证对齐的是 `value_ops.seedEquals`**（51.5 万次）：SeedLang 的 `==` 除
null/undefined 松散相等外等同 `===`，而「松散」那一步的最终结果与 `seedEquals`
的 nullish 分支**相同**，所以整体等价。

#### 第一刀：`value_ops.seedEquals`

`selfhost/vm/value_equals.seed`，开关 `SEED_VM_CORE_SEED=value-equals`，
桥接 `src/runtime/vm/core_seed.js`（与 `compiler_seed.js` 同型，默认全关返回 null）。

判据不是「跑语料输出一致」——core 层没有字节码可对拍，语料也只覆盖少数分支。
改用**穷举值域矩阵**（`npm run verify:vm-core-seed`）：

- 22 个样本 × 22 = **484 对**，覆盖 null / undefined / false / true / 0 / -0 / 1 / -1 /
  NaN / Infinity / "" / "0" / "1" / "a" / [] / [1] / {} / {a:1} / 函数 / Symbol / BigInt / Date；
- 加 1 个别名用例（两个不同数组引用必须不相等）；
- 加 1 个**防假绿**断言：种子调用次数必须 ≥ 矩阵规模（否则两侧都退化成空跑也会全绿）。
- 当前 **486/486 PASS**。
- 缺陷注入：删掉 `nullish == false` 分支 → **4/486 FAILED**，正好是
  `(null,false)` / `(undefined,false)` / `(false,null)` / `(false,undefined)` 四例。
- 严格 CLC **35/35**。

#### 结论

**core 层不适合按「搬纯函数」的方式继续自举。** 剩下的可达函数要么是零逻辑守卫，
要么是宿主对象记账，要么需要重写 JS 语义。真正要把 core 搬走，只有一条路：
**用 SeedLang 重写 `runFull` 的解释循环**（并用 CLC 编成原生才有意义）——
那是另一个量级的工程，不是「再切一刀」。

不要为了凑数去搬 `ensureOperandHeadroom` 这类守卫：它在最热路径上（950 万次/317 语料），
加一层 ABI 只会让解释器变慢，而「自举」的收益是零。

---

## 铁律与坑（违反就会浪费半天）

1. **NaN 口径**：JS 数值 builtin 用 `Number(x)||0` 把 NaN 归 0；SeedLang 的 `x+0.0` 保留 NaN。
   seed 源码必须先 `isNaN(x)` 归一，否则 `clamp(NaN,0,10)` 之类立刻分叉。
2. **floor 不能自举**：`compileToJS` 把 `floor(x)` 编成 `(x|0)`，`floor(-1.5)` 得 -1。
   **修好代码生成前别碰**。
3. **缺省值**：log/log2/log10 是 `x ?? 1`，不是 0。
4. **判定类 builtin 用 `'exact'`**：`'raw'` 会把 undefined/null 填 0，
   让 `isNumber(undefined)` 假绿。
5. **门禁判据**：builtin 直接比对桥接层原始返回值，不要用 `print`（显示归一会掩盖 NaN/-0）；
   数组返回值要 deepEqual。compiler 门禁比 AST + 字节码全字段。
6. **开关默认关闭**：`SEED_VM_SEED_BUILTINS` / `SEED_VM_COMPILER_SEED` 为空时行为必须与改动前逐字节一致；
   每次改动后跑 `npm test`。
7. **测试超时抖动**：这台机器上 `npm test` 默认 120s 单用例上限偶尔会把
   CLC Number Format / Dynamic Class Field / Division by Zero Parity 误判成 Timeout。
   症状是三个用例都卡在 120s 整。单独跑通常全绿；临时把
   `tests/test-suite.js` 的 `testFile.timeout || 120` 改成 300 跑完再**还原**。
8. **不要重做已证伪的方向**：CLC-JIT 加速、子进程 runner、怀疑 hook 拆了 fast path。
   速度主线始终是 `--compile-c`；Phase 4 是能力验证，不是性能优化。
9. **SeedLang 编译器不支持数组展开**：`[...a, ...b]` 解析报错；对象展开 `{...n, x:1}` 支持。
   需要拼数组就用 `range` + `push` 循环。
10. **`add()` 不是种子原语**：`set()` 能编成 `new Set()`，但 `add(s,v)` 会编成未定义全局调用。
    用数组 + 线性查找模拟 Set，并手动补 NaN 的 SameValueZero 语义。
11. **种子编译一律 `{ noMemo: true }`**：JS 编译器自动 memo 的 key 用 JSON.stringify，
    函数参数变 null；对原地改写参数对象的递归函数会跳过副作用，产生"字节码级别静默错误"。
12. **循环体内不要用 `return` 提前退出**：SeedLang 把 `for` 循环体包成
    `__forIn_N(i)` 辅助函数，循环里的 `return true` 只退出辅助函数，外层循环继续跑，
    最终仍返回 false。用 `found` 标志累加，循环结束后统一 return。`continue` 可以。
    每次新增种子都要确认桥接里带了这个选项。

---

## 关键路径速查

| 用途 | 路径 |
|---|---|
| 计划与进度 | `docs/VM_BOOTSTRAP_SPLIT_PLAN.md` |
| 本交接单 | `docs/VM_BOOTSTRAP_HANDOFF.md` |
| builtin 种子源码 | `selfhost/vm/*.seed`（10 个文件） |
| 常量折叠种子源码 | `selfhost/vm/const_fold.seed` |
| 算子表种子源码 | `selfhost/vm/opcodes.seed` |
| peephole 种子源码 | `selfhost/vm/peephole.seed` |
| 写入原语种子源码 | `selfhost/vm/emit.seed` |
| 变量槽位种子源码 | `selfhost/vm/var.seed` |
| AST 替换种子源码 | `selfhost/vm/ast_substitute.seed` |
| AST 重命名种子源码 | `selfhost/vm/ast_rename.seed` |
| 局部变量种子源码 | `selfhost/vm/ast_locals.seed` |
| 捕获扫描种子源码 | `selfhost/vm/ast_captured.seed` |
| 标识符/自调用检测种子源码 | `selfhost/vm/ast_contains.seed` |
| 调用参数归一种子源码 | `selfhost/vm/call_args.seed` |
| yield 检测种子源码 | `selfhost/vm/ast_yield.seed` |
| 函数规格识别种子源码 | `selfhost/vm/func_spec.seed` |
| 斐波那契识别种子源码 | `selfhost/vm/fib_spec.seed` |
| 系列求和识别种子源码 | `selfhost/vm/series_spec.seed` |
| builtin 桥接 + REGISTRY | `src/runtime/vm/builtins/seed_builtins.js` |
| compiler 桥接 | `src/runtime/vm/compiler_seed.js` |
| 装配（一般不用改） | `src/runtime/vm/builtins/bootstrap_wiring.js` |
| builtin 门禁 | `tools/verify-vm-seed-builtins.js` |
| compiler 门禁 | `tools/verify-vm-compiler-seed.js` |
| 语义基准 | `src/runtime/vm/builtins/{core,collection,extras,data}.js` |
| 编译器实现 | `src/runtime/vm/compiler.js`（任务 B 的对象） |
| 长期记忆 | `.workbuddy-ai/memory/MEMORY.md` |

## 常用命令

```
npm run verify:vm-seed-builtins                          # 34 个种子 builtin 门禁
npm run verify:vm-compiler-seed                          # 常量折叠逐节点 + 字节码门禁
npm run verify:vm-native-abi                             # 原生 exe 对拍 + op/fold 桥接 + 字节码一致
npm run probe:compiler-methods                           # 选块前必跑：哪些方法可达、哪些已自举
npm run probe:compiler-methods -- --include='basic/*'    # 只跑某类语料
npm run probe:core-modules                               # core 层：哪些导出函数可达（317 语料）
npm run probe:core-modules -- --json                     # 机器可读
npm run verify:vm-core-seed                              # core 层种子 vs JS：穷举值域矩阵
SEED_VM_CORE_SEED=value-equals node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_NATIVE=opcode node -e "require('./dist/cli.js')"   # 只走原生 op
SEED_VM_COMPILER_NATIVE=constant-fold node -e "require('./dist/cli.js')"  # 只走原生 fold
npm run stmt-ranges                                      # 逐语句字节码定位（改 func()/expr() 前必跑）
npm run stmt-ranges:self-test                            # 定位工具自检：注入缺陷确认能被看见
npm run stmt-ranges -- --verbose <a.seed>                # 打印全部语句表
npm run stmt-ranges -- --inject=var-off                  # 演示某一类缺陷怎么被定位
node tests/seed/test-seed-runner.js                      # 288 个种子语料（默认关）
SEED_VM_SEED_BUILTINS=all node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=1 node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=constant-fold node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=opcode node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=peephole node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=emit node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=var node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=ast node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=locals node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=captured node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=contains node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=callee-args node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=yield node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=func-spec node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=fib node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=series node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=fib-mark node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=loop-control node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=node-uses-id node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=index-assign node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=push-range node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=stmt-if node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=stmt-if node tools/vm-stmt-code-ranges.js   # 单块逐语句对拍
SEED_VM_COMPILER_SEED=stmt-while-head node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=expr-logic node tests/seed/test-seed-runner.js
SEED_VM_COMPILER_SEED=expr-logic node tools/vm-stmt-code-ranges.js
SEED_VM_COMPILER_NATIVE=opcode SEED_VM_COMPILER_NATIVE_STRICT=1 node tests/seed/test-seed-runner.js
npm test                                                 # 全套回归（确认 dist 无并发写入）
npm test -- --parallel 1                                 # 排查并发假失败时用
SEED_VM_SEED_BUILTINS=all SEED_VM_SEED_BUILTINS_VERBOSE=1 node dist/cli.js --vm <脚本>
SEED_VM_COMPILER_SEED=1 SEED_VM_COMPILER_SEED_VERBOSE=1 node dist/cli.js --vm <脚本>
```
