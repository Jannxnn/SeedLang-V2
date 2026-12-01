# SeedLang 死代码与同类写穿复查（2026-11-23）

## 结论先行

- **同类写穿：无新增遗漏**。上一轮已把 6 个纯算法临时量改成 `let`；本轮反向复查 157 个
  「多函数写」变量，43 个"各函数首次写都是纯赋值"的疑似全部是刻意跨函数共享状态
  （physics2d 的 `satNX`/`cdP1X`/`bN`、selfhost 编译器的 `gParamVars`/`gCaptured` 等），
  改局部会静默破坏引擎——判定与上轮一致，不动。
- **死代码确实存在，但都在测试用例/基准库里，不是语言缺陷**。静态扫描误报率极高
  （scratch 探针、跨模块 API、EXPECT 约定），下面只列人工核对过的确认项。
- **本轮未删除任何代码**，仅只读扫描 + 归档。

## 一、确认的死代码（非 scratch，逐个人工核对）

### A. 定义但全语料从未调用的函数

非 scratch 共 81 个，按处置分类：

**A1. 测试用例里"写了算法但没测"的函数（34 个，tests/）—— 确认死代码**

| 文件:行 | 函数 |
|---|---|
| tests/seed/basic/retry_pattern.seed:13 | tryOp |
| tests/seed/scenarios/scn_advanced_memoization.seed:21 | debounce |
| tests/seed/scenarios/scn_advanced_memoization.seed:51 | expensiveOp |
| tests/seed/scenarios/scn_backtracking_advanced.seed:3 | findWords |
| tests/seed/scenarios/scn_bit_advanced.seed:33 | findRepeatedDnaSequences |
| tests/seed/scenarios/scn_bit_manipulation.seed:3 | reverseBits |
| tests/seed/scenarios/scn_bit_manipulation.seed:36 | getSum |
| tests/seed/scenarios/scn_complex_json_pipeline.seed:10 | score |
| tests/seed/scenarios/scn_consecutive_sequence.seed:28 | longestConsecutiveSequence |
| tests/seed/scenarios/scn_currying.seed:17 | add3 |
| tests/seed/scenarios/scn_decorator_pattern.seed:38 | slowSquare |
| tests/seed/scenarios/scn_eulerian_path.seed:34 | reconstructItinerary |
| tests/seed/scenarios/scn_function_composition.seed:30 | sumArr |
| tests/seed/scenarios/scn_function_patterns.seed:3 | debounceSimulate |
| tests/seed/scenarios/scn_function_patterns.seed:15 | throttleSimulate |
| tests/seed/scenarios/scn_function_patterns.seed:40 | increment |
| tests/seed/scenarios/scn_game_theory.seed:3 | canIWin |
| tests/seed/scenarios/scn_grid_algorithms.seed:3 | trapRainWater2D |
| tests/seed/scenarios/scn_kth_element.seed:70 | kClosestPoints |
| tests/seed/scenarios/scn_math_functions.seed:3 | superPow |
| tests/seed/scenarios/scn_math_functions.seed:34 | powInt |
| tests/seed/scenarios/scn_number_theory.seed:28 | primeFactors |
| tests/seed/scenarios/scn_object_utilities.seed:3 | createReactive |
| tests/seed/scenarios/scn_parentheses_problems.seed:50 | removeInvalidParentheses |
| tests/seed/scenarios/scn_partition_problems.seed:32 | labels |
| tests/seed/scenarios/scn_peak_finding.seed:20 | findPeakGrid |
| tests/seed/scenarios/scn_sequence_dp.seed:3 | maxEnvelopes |
| tests/seed/scenarios/scn_tree_problems.seed:53 | distanceK |
| tests/seed/scenarios/scn_tree_serialization.seed:3 | findDuplicateSubtrees |
| tests/seed/scenarios/scn_tree_serialization.seed:41 | deserializeTree |
| tests/seed/scenarios/scn_union_find.seed:37 | accountsMerge |
| tests/seed/scenarios/scn_validation.seed:68 | validIPAddress |
| tests/seed/scenarios/scn_validator_pattern.seed:24 | isString |
| tests/seed/scenarios/scn_validator_pattern.seed:43 | isEmail |

实证：`scn_bit_manipulation.seed` 的 `EXPECT: OK:4` 实际断言的是 countBits/singleNumber/
isPowerOfTwo（4 项），`reverseBits`/`getSum` 完全没被断言。

**A2. bench 的 41 个 `*Test` —— 不是死代码**

`bench/industry/bench_industry.seed` 与 `bench_industry_clc.seed` 各 20 个 `*Test`，
以及 `bench/seedlang/bench_seed.seed:155 fibRaw30Test`：这些是基准函数库，
由 `bench/industry/run.js:2056` 读取源码、外部拼调用代码执行。不删。

**A3. selfhost 5 个 + examples 1 个**

| 文件:行 | 函数 | 判断 |
|---|---|---|
| examples/clc/win32_stress_sustained.seed:256 | drawNumber | 确认遗留——实际用的是 drawNumberNice（调 plotDigitNice），这是旧重复版本 |
| selfhost/clc/clc.seed:206 | pMatch | 自举链函数，需结合 bootstrap 确认，未擅动 |
| selfhost/clc/clc_cli_full.seed:379 | pMatch | 同上 |
| selfhost/clc/clc_cli_full.seed:1374 | strBuilder | 疑似编译器状态辅助，未擅动 |
| selfhost/clc/clc_cli_full.seed:1378 | sbAdd | 同上 |
| selfhost/clc/clc_cli_full.seed:1383 | sbBuild | 同上 |

### D. 顶层赋值但从未被读取（死存储）

非 scratch 29 个，其中 tests 17 个（确认项）：

| 文件:行 | 变量 |
|---|---|
| tests/features/game-logic.seed:157 | collisionResult |
| tests/features/game-logic.seed:839 | level |
| tests/seed/scenarios/scn_advanced_memoization.seed:65 | r3 |
| tests/seed/scenarios/scn_advanced_memoization.seed:69 | t1 |
| tests/seed/scenarios/scn_advanced_memoization.seed:70 | t2 |
| tests/seed/scenarios/scn_data_serialization.seed:42 | back |
| tests/seed/scenarios/scn_data_serialization.seed:46 | rebuilt |
| tests/seed/scenarios/scn_hell_suite_2.seed:312 | lazyVal |
| tests/seed/scenarios/scn_observable_pattern.seed:44 | unsub |
| tests/seed/scenarios/scn_observer_pattern.seed:35 | id2 |
| tests/seed/scenarios/scn_promise_like.seed:48 | result1 |
| tests/seed/scenarios/scn_promise_like.seed:49 | result2 |
| tests/seed/scenarios/scn_promise_like.seed:50 | result3 |
| tests/seed/scenarios/scn_quicksort.seed:33 | valid |
| tests/seed/scenarios/scn_rate_limiter.seed:73 | breaker |
| tests/seed/scenarios/scn_safe_operations.seed:21 | r4 |
| tests/seed/scenarios/scn_safe_operations.seed:24 | r5 |

实证：`scn_quicksort.seed` 花整个循环算 `valid`（有序性检查），最终 `result` 只用 `len(sorted)`，
`valid` 从未被断言。这类是"算了但没用"，与 A1 的"写了但没测"同源。

**D 的误报类别**：`result`/`passed`/`ok` 等测试约定名（由 `// EXPECT` 框架读取）已排除；
examples/selfhost 里的 `invaderCount`/`W`/`H`/`shakeX` 等是游戏/编译器运行状态，
由 C 侧或外部逻辑读取，静态看不到，不算死代码。

### C. 未使用的形参（非 scratch 10 个）

- tests/seed/scenarios/scn_function_patterns.seed:40 `x` (increment)
- tests/seed/scenarios/scn_graph_problems.seed:3 `n` (minReorder)
- bench/industry/bench_industry_clc.seed:79 `dt3`~`dt7` (advance) —— 基准签名对齐的占位形参，刻意保留
- bench/seedlang/bench_clc.seed:85 / bench_seed.seed:146 `n` (recursiveFib30Test)

## 二、误报根因（供以后复用）

1. **类方法调用**：`p.foo()` 的 callee 是 `Member.property`（字符串），非 Identifier，必须单独收集。
2. **跨模块 API**：被 import 的模块，其顶层函数是对外接口，本文件看不到调用。
3. **源码作库**：bench_industry.seed 被 run.js:2056 读源码、外部生成调用，静态不可见。
4. **测试 EXPECT 约定**：`result`/`passed` 由测试框架按注释约定读取，文件内无读取点。
5. **scratch 目录**：实验探针天然大量"定义未用/赋值未读"，不应计入清理。
6. **AST 遍历坑**：`value` 字段是表达式容器（`Return.value` / `Assignment.value` / `VarDecl.value`），
   遍历时绝不能当元数据跳过，否则所有读取点丢失、全量误报（本次踩过，修正前误报 7217 项）。
7. **首次写是纯赋值 ≠ 局部临时量**：physics2d 的 satNX 等在多函数里"先赋初值再用"，
   实际是跨函数传结果的通道，改局部会让 SAT 法向退回 (0,0)、静默错值。

## 三、处置建议（均未实施，等用户定）

- 死代码不影响正确性、不影响三后端一致性，纯粹是测试用例质量/遗留代码。
- 若要清理，每删一处都会改变 CLC 快照（生成 C 变化），需逐文件三后端验证 + 刷新基线。
- 建议优先处理 A1/D-tests 的"写了没测/算了没用"：要么补断言（提升覆盖），要么删除（减少噪音），二选一。
- 工具：`scratch/dead-code-audit.js`（高置信度扫描）、`scratch/shadow-recheck.js`（同类写穿复查），
  完整机器结果在 `scratch/dead-code-audit-result.json`。
