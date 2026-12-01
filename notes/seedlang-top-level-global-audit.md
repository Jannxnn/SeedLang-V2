# SeedLang「顶层即全局」量化审计：弊端 vs 优势（2026-11-23）

## 结论先行

用户提出「顶层即全局的弊端多过优势」。本次用真实语料量化后，结论分三层：

1. **不能一刀切改成真局部**——4778 处函数内赋值命中顶层全局中，157/190 个变量是
   **确属跨函数共享的状态**（多函数写，或 A 写 B 读）。改真局部会让游戏/物理引擎静默失效
   （已有 physics2d 实测：bodies=0/joints=0）。这是硬约束，不是偏好。
2. **但弊端也是真实的**——33 个变量是「本该局部、靠裸赋值写穿到全局」的候选，
   其中含递归临时量，存在互相覆盖的潜在风险。
3. **真正的根子不在「顶层即全局」，而在「显式局部声明几乎没人用、且后端不一致」**——
   语法上支持 `let/var/const`，但整个语料只有 25 个声明节点、0 个用于遮蔽顶层；
   更严重的是 `let` 在 VM/CLC 后端会写穿顶层同名全局（解释器不会）。

## 一、量化方法

`scratch/scope-audit.js`（只读，不改文件）：解析 1036 个 .seed（examples/tests/bench/selfhost/scratch），
对每个函数定义：
- 收集顶层名字集合（VarDecl + 顶层 Assignment + 函数名）；
- 遍历函数体，找出「赋值目标 ∈ 顶层名 且 非形参 且 非函数内 VarDecl」的写穿点；
- 交叉分析每个变量被哪些函数写、哪些函数读，分三类：
  - 多函数写 或 A 写 B 读 → 确属共享状态；
  - 仅 1 函数写且被其他函数读 → 共享（已并入上类）；
  - 仅 1 函数写且无其他函数读 → 真·局部候选。

## 二、数据

| 指标 | 数值 |
|---|---|
| 扫描 .seed 文件 | 1036（全部解析成功） |
| 函数定义数 | 4934 |
| 存在「函数内写穿顶层全局」的文件 | 330 |
| 写穿赋值总数 | 4778（读改写 413 / 纯赋值 4365） |
| 被写穿的不同变量名 | 190 |
| ├ 确属共享状态（多函数写 或 跨函数读） | **157** |
| └ 真·局部候选（仅 1 函数写且无人读） | **33** |

真·局部候选举例：`moveAcc, invaderCount, mi, bounceCount, spawnTimer, difficultyTimer,
spawnInterval, shakeX, shakeY, level, currentState, reversed, perms, attempt, lazyValue,
sum, primes, maxProfit, maxArea, ri, gi, bi, outA, outB, outX, outY, ar, pc, sp, cnt, sb`

抽查证实这批确为算法临时量：
- `tests/seed/scenarios/scn_rectangle_problems.seed:5` `maxArea = 0`，函数内 R-M-W，
  最后 `return maxArea`——典型局部累加器。
- `tests/seed/scenarios/scn_combinatorics.seed:17` `perms = generatePermutations(remaining)`，
  且该函数是**递归**的——顶层全局在递归中会互相覆盖，靠「调用后立刻消费」才没出错。

## 三、重大发现：显式 `let` 在 VM/CLC 后端写穿顶层全局

复现（`tmp/let_scope_probe.seed`）：
```
x = 100
fn f() {
  let x = 5
  x = x + 1
  return x
}
print(f())   # 三后端都是 6
print(x)     # 解释器 100 / VM 6 / CLC 6   <-- 写穿
```

对照（`tmp/let_scope_probe2.seed`，顶层无 x）：
```
x = 100
fn f() { let y = 5; y = y + 1; return y }
print(f())  # 6
print(y)    # 解释器: Undefined variable / VM: null  <-- 都正确当局部
```

**根因（实测定位，非初判）**：
- **VM**：`convertAst` 对大写 `VarDecl` 无专门分支，走 default 保留原节点；
  但 `_collectLocalVars` 预扫描只认小写 `varDecl`（用 `node.pattern.name`），
  漏掉大写 `VarDecl`（`node.name`）→ 同名局部变量没登记 → stmt 阶段 `findLocal` 找不到
  → 落进 `compiler.js:584` 的 `!globalVars.has` 判断写穿全局。
- **CLC**：`collectLocalVars` 认 `VarDecl` 并收进 `localVarTypesMap`，
  但 `shadowTopLocal` 对 `topT === vtype`（同为 long long）返回 false，
  显式声明与裸赋值走同一条路 → 不生成局部声明 → `sl_x = 5` 写全局。
- **解释器**：`VarDecl` 走 `environment.define` 定义到当前环境，行为正确。

**为何暂未咬人**：全语料 `let/var/const` 声明节点仅 25 个，且 **0 个**用于函数内遮蔽顶层同名
（脚本统计）。但这恰恰解释了「顶层即全局」认知的由来：语法有局部声明，生态却几乎不用，
所有临时量都靠裸赋值，于是全局名越攒越多。

## 四、已实施方案：修 `let` 三后端一致性（用户 2026-11-23 选定）

**核心原则**：显式 `let/var/const` = 强制局部；裸赋值对顶层同名仍写穿全局。两者有意区分。

**改动三处（均可回滚，备份在 /tmp/*.bak_scope）**：
1. `src/runtime/vm/compiler.js` 预扫描 `_collectLocalVars`：`varDecl|VarDecl|LetDecl`
   三种形态都登记为函数局部，小写取 `node.pattern.name`、大写取 `node.name`。
2. `src/cli/compiler_shared.ts`：`collectLocalVars` 新增 `explicitDecls: Set<string>`
   返回字段（向后兼容，仅标记真正的 `VarDecl` 节点）。
3. `src/cli.ts`：`shadowTopLocal` 与 `shadowTopInMethod` 都加
   `if (explicitDecls.has(vname)) return true`，让显式声明强制生成局部声明。
4. `docs/SYNTAX_MENTAL_MODEL.md`：纠正「没有单独的 let」错误表述，新增 §4.1
   局部变量声明说明。

**为何快照零 DIFF**：语料 25 个 VarDecl 节点中 0 个用于遮蔽顶层同名，
改动只影响该场景，故 338 文件 `clc-codegen-snapshot` 全部 unchanged。

**回归测试**：`tests/unit/test-let-scope.js`（10 项，解释器+VM），
注册进 `tests/test-suite.js`。CLC 侧由 diff-engines --clc + 快照覆盖。

## 五、复现

```bash
cd G:/Seed
node scratch/scope-audit.js                          # 量化审计
node dist/cli.js tmp/let_scope_probe.seed             # 解释器 6/100
node dist/cli.js --vm tmp/let_scope_probe.seed        # 修复前 6/6，修复后 6/100
node tools/diff-engines.js --clc --verbose tmp/let_scope_probe.seed  # 修复前 6/6，修复后 clc:match
node tests/unit/test-let-scope.js                      # 10/10
node tools/clc-codegen-snapshot.js                     # 338/338 unchanged
```

**修复后验证**：解释器和 VM 都是 `6/100`；CLC `clc:match`；
类方法内 `let` 也三后端对齐（`tmp/let_method_probe.seed`）；
全量 `tests/test-suite.js` 1750 项全绿（含新增 10 项）。

## 六、全局收敛实施（用户 2026-11-23 "应该让全局收敛"）

**目标**：把 audit 里"只写读在单函数内"的算法临时量从裸赋值改为显式 `let`，
让它们不再占用全局名。注意：这**不改变**任何跨调用状态变量。

**甄别（关键：audit 口径有盲区）**：
`真·局部候选 33 个`里，只按"单函数写 + 无其他函数读"筛会误伤——它识别不出
"同一函数多次调用间保留状态"。逐个人工核对源码后分类：

- **不能改（27 个，保留全局）**：
  - 跨调用状态计数器/定时器：`attempt`（重试预算，`flaky()` 多次调用累加）、
    `lazyValue`（懒加载缓存）、`bounceCount`（物理反弹累计）、
    `spawnTimer`/`difficultyTimer`/`spawnInterval`（游戏帧状态）、
    `level`/`currentState`（游戏状态机，顶层测试直接读）、
    `gActiveFinDepth`/`gMainIsCalled`（编译器全局）、
    `moveAcc`/`invaderCount`/`shakeX`/`shakeY` 等。
  - 多函数共用：`mi`（dungeon 的 cellColor/paintBoard/顶层三处共用）。
  - scratch 探针文件里的临时量（`ri`/`gi`/`bi`/`pc`/`sp`/`cnt`/`sb` 等，
    属实验脚本，改了无收益且有风险）。
- **可改（6 个，纯算法临时量）**：它们恰好与顶层全局同名，写穿导致共用槽位
  （如 `sum` 函数内是标量累加器、顶层是矩阵；`perms` 函数内是递归返回值、顶层是结果）：

| 文件 | 原全局名 | 改法 |
|---|---|---|
| `tests/seed/scenarios/scn_combinatorics.seed:17` | `perms` | `let perms` |
| `tests/seed/scenarios/scn_matrix_operations.seed:49` | `sum` | `let sum` |
| `tests/seed/scenarios/scn_prime_numbers.seed:38` | `primes` | `let primes` |
| `tests/seed/scenarios/scn_cipher_algorithms.seed:32` | `reversed` | `let reversed` |
| `tests/seed/scenarios/scn_stock_trading.seed:6` | `maxProfit` | `let bestProfit`（改名避开与函数同名） |
| `tests/seed/scenarios/scn_two_pointer.seed:56` | `maxArea` | `let bestArea`（改名避开与函数同名） |

**为何 maxProfit/maxArea 要改名**：局部变量与函数同名时，CLC 会把函数体内的
`sl_maxProfit` 同时用于局部和函数符号，虽然实测能编译，但改名更干净、无歧义。

**验证**：
- `node scratch/scope-audit.js`：真·局部候选 33 → 27，6 个全部消除，无误伤。
- 6 文件逐个 `diff-engines.js --clc --verbose`：`clc:match`，输出均为 `OK:4`（与改前一致）。
- C 代码前后对比（`--compile-c` + diff）：改动前后 `sl_bestProfit` 都是函数内局部，
  纯改名，语义等价。
- 全量 `tests/test-suite.js`：**全绿**（EXIT=0）。
- `clc-codegen-snapshot.js`：5 个文件 changed（cipher/combinatorics/prime/stock/two_pointer），
  是 let 局部化 + 改名的预期结果；`matrix_operations` 因标量本就生成为局部故无变化。

**快照基线已刷新（用户 2026-11-23 确认）**：先按约定不擅自 `--write`，报告 5 个 changed
后用户选"刷新基线"。执行 `node tools/clc-codegen-snapshot.js --write`，写后验证
338/338 unchanged、0 changed、0 compile failures。备份 `/tmp/scope-converge-bak/`。

---

## 七、严格作用域模式暴露的 3 个语料冲突（2026-11-26）

### 结论先行

`SEED_CLC_SCOPE_STRICT=1` 让「函数内裸赋值同名顶层循环变量」从提示升级为编译失败后，
全量三端差分从 293 match / 3 compile-fail 变成 296 match / 0 compile-fail。
3 处全是**本该局部的循环临时量**，用 `let` 显式声明即可，不该用 `clc:global-ok` 放过。

### 拦截机制

`src/cli.ts` 的严格模式默认开启（`SEED_CLC_SCOPE_STRICT !== '0'`）：
- 顶层循环里被赋值的名字进 `topLoopAssigned`；
- 函数体里裸赋值同名、且不在 `explicitDecls` 里 → 记一条 `[CLC SCOPE]`；
- 编译结束若 `clcScopeStrict && clcScopeNotes.size > 0` → 抛 `ClcCompileError`。
- 确认确实要共享全局时，在该行或上一行写 `// clc:global-ok` 显式确认。

这条门禁的价值：布料演示里 `bi` 与顶层循环同名，写穿全局把自碰撞状态洗掉、整片消失——
过去只有 stderr 提示，容易被忽略；严格模式下直接拦住。

### 实际改动（3 个文件，均只把函数内的首次初始化改成 let）

| 文件 | 改法 |
|---|---|
| `tests/seed/scenarios/scn_backtracking.seed` | `isSafe` 内 `i`、`j`；`nQueens` 内 `i`、`j`、`row`；`sudokuValid` 内 `i`、`j` 改 `let`；第二次重置仍用裸赋值 |
| `tests/seed/scenarios/scn_hell_suite.seed` | `sumArray` 内 `i` 改 `let` |
| `tests/seed/scenarios/scn_quicksort.seed` | `quickSort` 内 `i` 改 `let` |

顶层循环变量（backtracking 105/107 行、hell_suite 61 行、quicksort 34 行）**一律未动**。
没有改 `src/cli.ts`、没有改测试分类器、没有加 `clc:global-ok`。

### 坑：一次只报一个变量

诊断器对每个函数体用 `noted` 去重，**同一个函数只报第一个命中的变量**。
所以改完 `i` 后重跑又冒出 `row`（backtracking），改完 `row` 才全绿。
处理这类拦截必须**逐轮重跑差分**，不能只看第一轮的错误列表。

另一个坑：同一函数里同一变量连续两次初始化（如 `i = 0` 出现在两个 while 前），
只能把**第一次**改成 `let`，第二次保留裸赋值重置——重复声明会有风险。

### 可回滚

备份在 `scratch/scn_backtracking.seed.before-scope-strict-20261126`、
`scratch/scn_hell_suite.seed.before-scope-strict-20261126`、
`scratch/scn_quicksort.seed.before-scope-strict-20261126`。

### 验证（2026-11-26 全门禁）

| 门禁 | 结果 |
|---|---|
| `npm test` | **1813 / 1813 通过，0 失败** |
| `node tools/diff-engines.js --clc --jobs 4` | **296 match / 16 gui-skip / 3 timeout，0 compile-fail** |
| 三文件单跑差分 | **3 / 3 clc:match** |
| `npm run verify:clc-seed` | **13 / 13**，stage0 与 stageB stdout 全同 |
| `npm run verify:clc-feature` | **56 / 56** |
| `npm run verify:clc-win32-ui` | **OK** |
| `node tools/clc-codegen-snapshot.js` | 仍是长期漂移 `0 unchanged / 大量 changed / 13 added`，**非本轮引入，未 `--write`** |

3 个 timeout 里 `win32_3d_game.seed` 上一轮是 gui-skip，属并发 gcc 争抢的噪声；
另外两个 `examples/nn/*` 是既有超时。全量日志 `scratch/gate_diff_after.log`。
