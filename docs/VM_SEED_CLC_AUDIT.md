# VM 自举种子 vs CLC：可编译性审计清单

> 2026-12-02 更新。回答「自举的 VM 自身能被 C 生成器编译吗？」——
> **编译层已经能：35/35 严格通过（含新增的 `stmt_if.seed` / `stmt_while_head.seed` / `expr_short_circuit.seed` / `value_equals.seed`）；运行时层仍默认走 compileToJS，
> 原生 ABI 已到 R2（`opcodes` + `const_fold`，默认关闭，端到端慢 25× 已收口为能力验证）。**
> 本文保留“先自足再继续”的起点（5/26）与根因分类，末尾补原生 ABI 对拍结论。
>
> 相关背景：
> - [CLC_TYPE_INFERENCE_BLOCKER.md](./CLC_TYPE_INFERENCE_BLOCKER.md) — 架构性障碍（缺不动点求解），通过路径 C（`clc_cli_full.seed`）诊断。
> - [CLC_CODEGEN_FIXES.md](./CLC_CODEGEN_FIXES.md) — 已修的代码生成缺陷。
> - [VM_BOOTSTRAP_HANDOFF.md](./VM_BOOTSTRAP_HANDOFF.md) — Phase 4 进度与本审计的结论摘要。

## 1. 两层现状（必须分清）

| 层 | 机制 | 现状 |
|---|---|---|
| **种子编译器如何运行** | `compiler_seed.js` 的 `loadJsCompiler()` 取 `dist/cli/js_compiler.js` 的 `compileToJS`，把 `.seed` 编成 JS 源码，再 `new Function(...)` 包装 | **依赖 JS 编译器，不是自足的** |
| **种子能否走 CLC** | `node dist/cli.js <seed> --compile-c` | **35/35 通过**（2026-12-01 达成 31/31，2026-12-02 新增三个代码生成种子 + 一个 core 层种子后 35/35；审计起点是 5/26） |

这就是「只有 CLC 编译器自举，语言主实现不自举」的精确含义。

## 2. 实测方法（可复现）

```bash
# 严格判据：非严格模式下 conversions 会误判为 OK，必须开严格
SEED_CLC_STRICT_BUILD=1 node dist/cli.js selfhost/vm/<file>.seed --compile-c -o /tmp/x.c
# 通过判据：输出含 "Native:" 字样（gcc 真的产出了 exe）；只看生成 C 不算通过
```

注意：26 个失败文件**都能生成 C**（约 370–430 KB），失败发生在 gcc/tcc 编译阶段。

## 3. 通过清单（5）

`conversions` / `math_basic` / `math_log` / `peephole` / `strings`

共同特征：纯计算、不传 AST 对象图、不返回联合类型（mixed object/array/number）。

## 4. 失败清单按根因分类（26）

分类维度是**能否靠改种子源码绕过**，而不是错误表象。一个文件可能有多个根因，故各类之和 > 26。

### R1 — 静态成员名变成裸 C 标识符（7 文件）｜**已修 CLC（2026-12-01 当晚）**

- 受影响（原始）：`ast_captured` / `ast_contains` / `ast_locals` / `ast_rename` / `ast_substitute` / `ast_yield` / `func_spec`
- 症状：`'type' undeclared` / `'name' undeclared` / `'body' undeclared` / `'callee' undeclared` / `'params' undeclared` / `'pattern' undeclared`
- **根因纠正**：不是「`node[k]` 的 `k` 被静态替换」。触发需要两个条件同时成立：
  1. `node[k]`（键类型未知）把 `node` 推断成 `SlArray*`；
  2. 静态成员 `node.type` 的 `prop` 在 `src/cli.ts:13493` 是**裸字段名字符串**，
     落到 `sl_arr_get(${obj}, (long long)${prop})` 后变成 `sl_arr_get(sl_node, (long long)type)`。
- 最小复现（`/tmp/r1_static2.seed`）：函数里同时有 `node[k]` 和 `return node.type`。
  只有 `node.type`（无 `node[k]`）时 `node` 推成 `SlMap*`，生成正确；
  改写成 `node["type"]` 也绕不过（同样落到数组读取）。
- 修法：非计算成员 + 数组推断对象按映射字段读（字段名带引号）；
  同类还有字符串键计算成员、`char*`/`SlArray*` 目标的字段值解箱、`mapObjectForField` 强转。
- 现状：R1 症状（裸标识符 undeclared）在全部 31 个种子里已消失；上述 7 个里
  `ast_contains` / `ast_rename` / `ast_substitute` / `func_spec` 已严格通过，
  其余 3 个仍卡在 R2 残留。

### R2 — 动态值 `SlValue` 未 unbox（17 文件）｜**必须修 CLC**

这是最大的一类，表现为多种 gcc 错误，但根因同源：**运行时动态类型值被当成具体 C 类型用**。

| 子类 | 文件数 | 代表错误 |
|---|---|---|
| R2a 一元 `!` | 17 | `wrong type argument to unary exclamation mark` |
| R2b 数组指针 | 9 | `passing argument 1 of 'sl_arr_len' makes pointer from integer without a cast`、`sl_arr_getval`、`sl_arr_retain` |
| R2c map 指针 | 6 | `passing argument 1 of 'sl_map_get' from incompatible pointer type`、`sl_map_retain`/`sl_map_merge` |
| R2d struct 运算 / 指针赋值 | 17 | `operation on a struct`、`wrong type argument to bit-complement`、`invalid operands to binary * (SlArray* and SlArray*)`、`assignment to 'char *' from 'long long int'`、`pointer value used where a floating-point was expected` |
| R4 函数参数类型 | 7 | `incompatible type for argument 9 of 'sl_scanInnerSeed'`、`argument 3 of 'sl_shouldLocal'` |

- 证据：`const_fold.c:9822` 把 `sl_map_get()` 返回的 `SlValue`（结构体）直接传给
  `sl_val_to_str_owned_or_null(char*)`；`const_fold.c:9943` 对两个 `SlArray*` 做 `*`。
- 判断：种子无法靠标注绕过（形参已注入谓词仍是动态值）。与
  `CLC_TYPE_INFERENCE_BLOCKER.md` 描述的架构性障碍同源。
- 优先级：**P0**（与 R1 并列）。修好 R2 会一次性解锁 17+ 文件。

### R3 — 运行时符号缺失（6 文件）｜**种子可绕过**

- 受影响：`clamp` / `collections` / `hypot` / `predicates` / `sign` / `sum_avg`
- 症状：`implicit declaration of function 'sl_isNaN'` + `undefined symbol 'sl_isNaN'`；
  同类还有 `sl_unknown` / `sl_Number`。
- 判断：**这些是宿主注入的 ABI 函数**（JS 路径里由桥接层传入），CLC 路径没有对应运行时符号。
- 两条修法：
  1. **种子侧**：改成 CLC 原生支持的写法（如 `x != x` 代替 `isNaN(x)`），需逐例验证语义；
  2. **CLC 侧**：补运行时符号 `sl_isNaN` / `sl_Number` / `sl_unknown`。
- 优先级：**P1**。可以独立推进，不依赖 R1/R2。

### R5 — 其它（6 文件）

`ast_locals` / `ast_yield` / `const_fold` / `emit` / `opcodes` / `var`，
含 `'sl_undefined' undeclared`（5 文件）、`invalid type`、`cannot convert to a pointer type`。
其中 `sl_undefined` 很可能与 R2 同源（未定义值的 C 表示缺失）。

## 5. 修复优先级建议

| 优先级 | 内容 | 解锁文件数 | 依赖 |
|---|---|---|---|
| **P0-a** | ~~R1：字段名保住引号~~ **已完成** | 7 | 裸标识符错误全清；4/7 已严格通过 |
| **P0-b** | R2：动态 `SlValue` unbox + 函数形参加类型标注 | 17 | **已完成**：`!`/算术/字符串/数组目标解箱、闭包证据锚点、按 arity 拆闭包、opt-in `: value` 异构返回 ABI |
| **P1** | ~~R3：`sl_isNaN` / `sl_Number` 符号~~ **已完成**；`sl_unknown` 走种子侧改写 | 6 | `sl_unknown` 不补运行时符号（会掩盖 import 别名缺陷） |
| **P2** | ~~R5：`sl_undefined` 的 C 表示~~ **已完成**（空对象指针） | 6 | 4 个文件中 3 个已严格通过；`const_fold` 仍有 R2 |

**顺序理由**：P0 两条解锁面最大（17+7，覆盖全部 compiler 类种子）；P1 可并行且风险低；
P2 等 P0-b 后复查，避免重复劳动。

## 6. 为什么必须先做这件事

Phase 4 已经自举了 25 块 compiler 逻辑（见交接单），但全部依赖 `compileToJS` 才能运行。
若继续往下做，每加一块都会：
1. 增加一块**只能在 JS 宿主上跑**的 SeedLang 代码；
2. 扩大「CLC 无法编译的种子」集合；
3. 最后要自足时，返工量随块数线性增长。

用户的判断（2026-12-01 04:27）：**先自足再进行，不然后面太多返工**。本清单即执行起点。

## 7. 验收判据（已完成编译层，运行层仍是独立任务）

```bash
# 全部 35 个种子在严格模式下都必须产出 Native
for f in selfhost/vm/*.seed; do
  SEED_CLC_STRICT_BUILD=1 node dist/cli.js "$f" --compile-c -o /tmp/x.c | grep -q Native: || echo "FAIL $f"
done
```

补充判据：
- 生成的 `.exe` 实际执行结果要与 JS 路径逐例一致：`npm run verify:vm-native-abi`
  当前 **85/85**（`opcodes` / `ast_contains` / `const_fold` + 桥接 + 字节码一致性）；
- 默认关闭开关时行为逐字不变（Phase 4 的强约束）。

## 8. 运行时原生 ABI R0 → R1 → R2（2026-12-02）

编译层 35/35 只证明“能生成原生代码”，不证明“原生执行语义正确”。
`tools/verify-vm-native-abi.js`（`npm run verify:vm-native-abi`）补上后半句：

- 生成 wrapper → `SEED_CLC_STRICT_BUILD=1` 编译 → 运行 exe → 与 `compileToJS`
  的 JS 参考逐例比较规范化输出。
- 当前 **85/85 PASS**：`opcodes` 19 例、`ast_contains` 13 例、`const_fold` 8 例、
  `compiler_seed.op` 原生桥接 19 例 + 字节码 1 例、
  `const_fold` 原生桥接 24 例（8 用例 × 三函数）+ 字节码 1 例。
- 覆盖的 ABI：标量/映射参数、AST 映射、宿主谓词闭包、动态值下标、
  `: value` 异构返回、对象展开、**常驻进程文件通道**。

本轮暴露并修掉的生成器缺口：

| 缺口 | 症状 | 修法 |
|---|---|---|
| 声明类型 vs 表达式类型分裂 | `sl_map_get(sl_node, …)` 的 `sl_node` 是 `SlArray*` | `mapObjectForField` 用 `varType`；`objectVars` / `SlMap*` 读取路径统一补 `(SlMap*)` |
| 动态值传给闭包形参被拒 | `v = node[k]` 退回 `SlArray*`，映射按数组解引用 `encoding` → segfault | `ensureDynamicValueLocalsScanned` 放行“传给闭包形参” |
| 动态下标固定走 map | AST 的 `args` 是数组，`sl_map_get(sl_v.mval, …)` 读错 union | 生成 `sl_v_index(sl_v, boxedKey)` |
| `const_fold` 字面量读取 | 数字/字符串按 `char*` 装箱，原生字符串折叠返回指针值 | `evalSeed` 用 `dynGet`；wrapper 的 `dec` 标 `: string` |

⚠️ **“35/35 严格编译”不能替代运行时判据**：`const_fold` 就是编译通过、
原生字符串折叠语义错误的实例。任何后续原生替换都必须以 exe↔JS 输出一致为准。

R1 接入（2026-12-02）：`opcodes.seed` 已通过
`src/runtime/vm/native_seed.js` 接进 `compiler_seed.js`，开关
`SEED_VM_COMPILER_NATIVE=opcode`，默认关闭；18 个已知算子一次批量查询并缓存，
未知算子单次查询。冷启动约 4.9s（首次编译 exe），热启动约 0.16–0.4s / 2 次进程
（受系统负载影响）。

R2 接入（2026-12-02）：`const_fold.seed` 通过 `src/runtime/vm/native_fold.js`
接成**常驻原生进程**，开关 `SEED_VM_COMPILER_NATIVE=constant-fold`。请求/响应走
文件通道（`req.json` + `req.ready(id)` → `resp.json` + `resp.ready(id)`）。
首次编译 exe 8.2s；24 次请求合计 770ms、单次最大 58ms、均值 ~32ms。
逐函数回退：某函数首次失败后该进程后续全走 JS，`_STRICT=1` 时不回退。

⚠️ **端到端代价**：295 个种子语料，默认全关 **6.6s**，`SEED_VM_COMPILER_NATIVE=all`
+ `_STRICT=1` **166s（25×）**，两边都是 295/295 PASS。结论：R0–R2 证明的是
**语义可行**，不是性能可行；进程级文件通道不可能靠优化抹平这 25×。
要真正替换运行时，得走共享库/FFI，或把整层 compiler 编成单个 exe。

R2 新增的 ABI 缺口（都已修）：

| 缺口 | 症状 | 修法 |
|---|---|---|
| 闭包形参只转发不调用 | `sl_evalSeed` 第 2 参类型不符，`dec` 被推成 `long long` | 函数内加死代码锚点 `if false { dec("") }` |
| 分支内首次赋值的异构结果 | `abiV = cf.evalSeed(...)` 被推成 `long long`，字符串/布尔/null 全变整数 | 不在分支里存异构结果，改在函数顶层拼 JSON 字符串返回 |
| wrapper 顶层变量名撞内部名 | `CLC: Cannot access 'cNative' before initialization` | `abiId` → `foldId` |

边界：仍是进程级原型（一模块一 wrapper/exe），没有共享库或 FFI；
宿主谓词仍是 wrapper 内的 SeedLang 函数；目前只有 `opcodes` 与 `const_fold` 接入。
`Atomics.wait(1)` 轮询每轮 10–16ms，是剩余延迟主因。
下一步建议把 `ast_contains` 按 R2 模式接入，但**先量调用频次**——单次 32ms 的
成本只有在一次编译里调用几十次时才值得，否则不如 R1 的批量查询。
