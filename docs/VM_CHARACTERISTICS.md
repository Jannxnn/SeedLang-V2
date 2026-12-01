# 字节码 VM（`--vm`）实测特性与边界

> 本文记录 **`--vm` 实际能做到什么**，依据是本仓库内可复现的实测，不是设计意图。
> 定位对照见 `README.md`「性质说明」；仓库地图见 `docs/ARCHITECTURE_MAP.md`。

`--vm` 走的是 `src/runtime/vm/` 下的字节码解释器（与默认的 AST 解释器**并列的另一条实现线**）。
它**不是** `--compile-c` 的替代品，也**不是**性能捷径。下面三条都是实测结论。

## 1. 内置函数集比默认解释器窄（沙箱边界）

### UUID

01a20e4a-be58-761f-862e-9423dfb14e63

VM 路径定位为受约束的执行环境（配合 `global_sanitizer`、`import_policy`、`execution_budget`），
因此**不提供**一部分解释器侧内置。实测差异：

| 内置 | 默认解释器 | `--vm` |
|---|---|---|
| `print`、数学、字符串、数组、对象、JSON 等 | ✅ | ✅ |
| `time()`（毫秒时间戳） | ✅ | ✅ |
| `timestamp()`（Unix 秒） | ✅ | ✅ |
| `date()` | ✅ | ✅ 2026-11-23 补齐（`builtins/extras.js`） |
| `clamp()` / `has()` / `isMap()` / `replaceAll()` | ✅ | ✅ 2026-11-23 补齐 |
| `readFile` / `writeFile` / `exists` / `listDir` | ✅ | ❌ 编译期报 `Undefined variable` |

**实务影响**：`--vm` 下**脚本无法读写文件**（这是有意沙箱边界，不是遗漏）。
需要文件 IO 的脚本请走默认解释器路径。2026-11-23 起，缺失内置不再静默返回 `null`，
而是在**编译期**明确报 `Undefined variable`，拼错名字不会再伪装成"看起来正常的错误结果"。

> `sleep(ms)` 现为**同步阻塞**（优先 `Atomics.wait`，不可用时忙等），两条路径一致。
> 历史注记：它曾两条路径都不阻塞——解释器侧 `async`+`setTimeout` 而 AST 路径不 await，
> VM 侧返回未被 await 的 Promise，`sleep(400)` 实测仅 7ms / 27ms，属静默失效。
> 另注：**解释器侧 `async fn` 的函数体是延后执行的**（`setTimeout(..., 0)`），
> 同步部分先结束时函数体可能不运行；VM 侧内联执行，无此现象。
>
> 历史注记：`time()` 曾因 `src/runtime/vm/modules/system.js` 导出了一个**同名模块**而
> 被 `initGlobalsWithBuiltins` 的"模块后于内置合并"覆盖，导致 `--vm` 下 `time()` 静默返回 `null`，
> 任何用它测耗时的脚本都会得到垃圾结果。该模块已更名 `datetime`，并有回归测试守住
> （`tests/unit/test-vm-builtin-contract.js`）。

## 2. 性能：算术密集更快，数组密集更慢

同一份源码、同一台机器、host 侧计时（避免依赖语言内 `time()`）：

| 负载 | 默认解释器 | `--vm` |
|---|---|---|
| 纯算术紧循环（3,000,000 次迭代） | 549 ms | **208 ms**（约 2.6× 快） |
| 两层 MLP 前向（64×256·256×256 + 64×256·10，约 870 万次乘加） | **6,251 ms** | 11,085 ms（约 1.8× 慢） |

**结论**：VM 在**紧算术循环**上有优势；在**数组下标密集**的负载上反而比 AST 解释器慢。
因此**不要默认"用 VM 就更快"**。真正需要性能时应走 `--compile-c`。

### VM vs 手写 JS 口径（2026-11-18 新增，`npm run bench:vm-vs-js`）

#### UUID

01a20e4a-be58-7291-8137-842270063c47

此前所有 VM 数字都是 **VM 对解释器** 的比值；对手写 JS（原生 V8）的差距从未被测量。
`bench/vm_vs_js.js` 用四个负载 × 四后端（手写 JS / `--compile` 产物 / `--vm` / 解释器）做同源对比，
并断言四端输出一致（parity 门）。修复前后的 VM/手写JS 比值：

| 负载 | 修复前 | 修复后 | 说明 |
|---|---|---|---|
| 标量循环 5M（全局累加） | 89.9× | **4.7×** | loop-JIT 复活后接近原生 |
| MLP 数组密集 ~2M MAC | 210.9× | 185.7× | 循环上限是**全局变量**时编译器无法融合 LOOP_LT_GLOBAL，无 op 96 → 不命中 loop-JIT（待办） |
| 对象属性密集 20 万次调用 | 386.3×（原为栈溢出崩溃） | 262.4× | 带副作用调用的循环被正确放弃（见下），走通用分派；待 propCache 等通用分派优化 |
| fib(23) 递归 | 187.3× | 144.0× | 通用 CALL 路径；`jit.recordCall` 死簿记待清 |

VM/解释器 同步变化：标量 0.19× → **0.01×**（快 100 倍）；其余 0.19-0.40× → 0.18-0.27×。

**本轮修复的三个 bug**（详见 notes/vm-assessment.md）：
1. **P0**：编译器 `_lastExprWasAssign` 跨语句残留——赋值语句后紧跟的 call 语句丢弃 POP 被吞，
   循环里每次迭代泄漏 1 个操作数栈槽，约 3 万次调用后 `operand stack overflow` 崩溃。
2. **P0**：`safeNewFunction` 两参签名丢弃第三个实参（真正的生成源码）——loop-JIT / 整程序 JIT /
   super-FastPath 自诞生起生成的是 `function(g){ __b }` 垃圾函数，调用必抛，缓存打成 null，
   **整个 JIT 层从未生效过**。改变参转发后该层首次真正运行。
3. **loop-JIT 复活后暴露的两个正确性洞**（修后才敢开）：多语句/void leaf 函数体不能当表达式内联
   （副作用被语句级 POP 静默吞掉）；push 增长的数组禁止预分配（三处 prealloc 站点统一门控）。

**整程序 JIT（`_buildJitFastPath`）暂停启用**：救活后实测 `x = 1 / 0` 被静默算成 Infinity
（算术发射未保留 runFast 的除零检查），语义保真度未经测试。恢复前需补三后端语义对照测试。

**剩余差距的三个来源**（按杠杆排序）：
- 循环上限是全局变量/表达式时无 op 96，不命中 loop-JIT（MLP 类主因）
- 对象/方法访问在通用分派里每次分配包装闭包 + 10 路类型级联（`_propCache` 已存在未接线）
- 通用 CALL 路径每次调用的 `jit.recordCall` 死簿记（产物从未被执行）

### 三条路径同负载对照（含 CLC）

#### UUID

01a20e4a-be58-7fdc-84f6-497faaf07a32

`npm run bench:model-paths` 用**同一份源码、同一个负载**横向比较三条路径。
下表为 16 次迭代（共 1.39 亿次 MAC）、扣除各自固定启动开销后的结果：

| 后端 | 单次前向 | 吞吐 | 相对解释器 | checksum |
|---|---|---|---|---|
| 默认解释器（AST） | 6,039 ms | 1.4 MMAC/s | 1× | 173969 |
| `--vm`（字节码） | 10,988 ms | 0.8 MMAC/s | **0.55×** | 173969 |
| `--compile-c` → TCC `-O2` | **29.0 ms** | **300 MMAC/s** | **≈214×** | 173969 |

三条路径 checksum 完全一致，说明结果可对照。

**读数口径与限制（必读）**：

- 上表 C 侧用的是仓库自带的 **TCC**（`tools/tcc`），其优化能力很弱，只应视为**下界**；
  gcc/clang `-O2` 通常明显更快。（本机系统 gcc 不可用，见文末「已知未覆盖」。）
- **原生侧存在显著且不稳定的固定启动开销**（进程创建 + 动态链接），实测在 20–115 ms 之间波动。
  小负载时它可占整段墙钟的 80% 以上，会把 C 侧吞吐算低一个数量级——本脚本因此**自动测量并扣除**该基线，
  并建议用 `--iters` 加大负载。**如果你看到某个 C 侧数字好得或差得离谱，先怀疑启动开销没有扣干净。**
- 这些是单机单次测量，用于判断**数量级与方向**，不是标准测评；
  报数字时请注明走的是哪条路径、C 侧编译器与优化档位（README 已强调勿把 VM 与 CLC 混谈）。

## 3. 与默认解释器的语义一致性

已用回归测试固定在 `tests/unit/test-vm-freevars.js`：11 组涉及**外层作用域变量**的用例
（自由数组下标、自由字符串拼接、`for v in a`、闭包等）在两条路径上输出必须一致。

### 差分测试工具（`npm run diff:engines`）

两条实现互不依赖，因此"同一份源码跑两个引擎、比对输出"是一个通用检验手段。
`tools/diff-engines.js` 把它自动化：通过 CLI 起子进程（天然隔离状态、可设超时）分别跑
默认解释器与 `--vm`，比对 stdout 与退出码，并把分歧分类。

```bash
npm run diff:engines                    # 扫描 tests/seed 与 examples
npm run diff:engines -- --only-divergent --timeout 8000
npm run diff:engines -- path/to/file.seed
```

分类结果中只有 **`divergent`** 需要人工确认；其余 `known:*` 是本文已记录的既定差异：

| 分类 | 含义 |
|---|---|
| `divergent` | 不属于任何已知差异，**应逐个确认是缺陷还是新差异** |
| `known:builtin-gap` | VM 缺内置导致（如 `readFile` → 静默 `null`） |
| `known:interp-builtin-gap` | 解释器缺内置（如 `sum`），VM 有 |
| `known:undefined-leniency` | 历史分类：VM 对未定义名宽松。2026-11-23 起 VM 也编译期报错，此类仅剩 VM 有意不提供的文件 IO 内置 |
| `known:interp-depth-limit` | 解释器递归过深崩，VM 正常 |
| `known:module-gap` | 脚本依赖 `win32.*`，解释器无此命名空间 |
| `known:import-binding` | **文件 import 的绑定口径不同**（见下） |
| `known:async-deferral` | `async fn` 函数体执行时机差异 |
| `known:vm-debug-noise` | VM 把 `[LEAF-DBG]` 之类调试输出混进 stdout |
| `timeout` | 某一侧超时 |

#### `known:import-binding`：普通 `import "x"` 的绑定口径 —— **已统一（2026-10-15）**

##### UUID

01a20e4a-be58-7d3a-bf2b-4a69724dabe1

三方口径现在一致（`import "./lib.seed"`，lib 里定义 `fn greet`，随后直接 `greet("x")`）：

| 引擎 | 做法 |
|---|---|
| 解释器（`src/core/interpreter.ts`） | 运行期把模块**新增的全部全局名**注入当前作用域 |
| CLC（`selfhost/clc/clc_cli_full.seed` 的 `expandImports`） | 编译期把模块顶层定义**内联**进当前编译单元 |
| VM（`src/runtime/vm/compiler.js` 的 `_inlineFileImports`） | **同样是编译期内联**（原先只把模块对象压栈，是少数派） |

⚠️ **VM 为什么必须内联、不能"运行期注入导出名"**：VM 原本用 `resolveFileModule`
起一个**子 VM** 跑模块，再把子 VM 的 globals 当导出。但子 VM 里定义出来的函数，
其字节码里的**全局槽位号**是按子 VM 的编译器分配的，在主 VM 里执行时对不上 —— 实测
`import "./lib.seed" as m; m.getx()`（lib 里 `x = 5` + `fn getx() { return x }`）
返回 `null`（**静默错值**）；模块自己的 `print` 也被子 VM 的输出缓冲吞掉。
内联后一切都在同一个编译单元里，槽位、输出、闭包全部自然一致。

**仍保留的差异（预存在，未修）**：
- `import "<文件>" as m`（命名空间绑定）**不走内联**，仍用子 VM —— 于是
  "模块函数读自己的模块级全局"仍会拿到 `null`、模块级 `print` 仍被吞掉。
- 命名内置模块（`import parallel as p`）**只有 VM 支持**（`vm.initModules()` 注册表：
  `parallel` / `regex` / `matrix` 等）；解释器没有注册表
  （`Module not found: 'parallel'`），CLC 直接
  `Parse error: expected a string path after 'import'`。
  `tests/seed/basic/math_module.seed`（`import math` + `math.pow(2 10)`，EXPECT 1024）
  两个引擎都跑不了 —— 那是"内置模块注册表"的缺口，与文件 import 是两码事。

回归：`tests/unit/test-vm-import.js`（8 条，逐条对照 VM 与解释器）。

**分类器的过度归类是本工具最危险的失效模式**（会把真 bug 洗白成"已知"），
因此规则被独立测试固定：`tests/unit/test-diff-classifier.js`，其中两条专门要求
"非内置名报 Undefined variable"与"无缺失内置的值分歧"**必须留在 divergent**。

首次全量运行发现的真实分歧（示例）：

- `min`/`max` 的实参为**数组**时结果不一致：解释器得 `[object Object]` / 原值，
  VM 得 `NaN`。
- `slice(...)` 结果参与某些运算时表现不一致。
- 两个场景用例（`scn_trampoline.seed`、`scn_complex_loop_exception_consistency.seed`）
  在解释器上**超过 60 秒未结束**，而 VM 约 0.33 秒完成。

> 历史注记：曾有一类缺陷是"函数读取闭包捕获的数组"在 `--vm` 下抛
> `v0 is not defined`（JIT 叶子函数把全局读成 `v<idx>`，但外层 wrapper 只声明形参）。
> 该缺陷对**任何多层模型结构**都是致命的，现已修复并有回归测试守住 —— 它正是这类
> 跨路径对照能抓到的缺陷类型。

### 未定义全局名：2026-11-23 起编译期报错（原为静默 null）

#### UUID

01a20e4a-be58-7f5c-99d9-cbb8d0d4f642

**已修复**。此前 VM 对未定义名静默返回 `null`，拼错名字会伪装成"看起来正常的错误结果"。
现在编译期从 AST 找"读取了但从未写入、也不是内置/模块/host 注入"的名字，直接报错：

| 写法 | 默认解释器 | `--vm`（现在） |
|---|---|---|
| 读取未定义变量 | 报 `Undefined variable: <name>` 并停止 | 编译期报同样的错 |
| 调用未定义函数 | 报 `Undefined variable: <name>` 并停止 | 编译期报同样的错 |

实测对照（`r = parallelMap(xs, ...)` 中 `parallelMap` 并不存在）：
两引擎现在都报 `Undefined variable: parallelMap`，不再有"VM 静默出 0"的分歧。

**实现边界（供维护者参考）**：

- 检查在 `src/runtime/vm/undefined_globals.js`，由 `run_bytecode_resolution.js`
  与 `run_async_resolution.js` 在**编译之后**调用。必须在编译后：
  `import "<文件>"` 会在编译期内联，被导入模块的顶层定义此时才进入 `compiler.globalVars`。
- 合法集合 = AST 中写入/声明的名字 ∪ `compiler.globalVars` ∪ VM 的
  `builtins`/`modules`/`globals`。**必须同时取三者**：`vm.reset()` 会清空 `globals`，
  只取它会把 `len`/`push` 误报成未定义（实测 regression 套件）。
- 这是**宽松**检查（不做作用域精确分析）：名字只要在任意作用域被赋值过就算已定义。
  目的是抓拼写错误，不实现 TDZ / 块级作用域规则。
- 关闭开关：`new SeedLangVM({ strictUndefined: false })`。关闭后恢复旧的静默 `null` 语义。
- 历史根因（仍存在于执行层，被编译期检查挡在前面）：`run_entry.js` / `run_full.js`
  在每次执行前把全局槽位预填 `null`，执行期无法区分"显式写了 null"与"名字不存在"：

  ```js
  for (let i = 0; i < varsLen; i++) globalVals[i] = null;
  ```

  所以严格检查放在编译期，而不是执行期加 `if (v === undefined)`（那判断永远不成立）。

上述 `parallel*` 名字是**早期文档遗留的全局形式，实际不存在**；真正的并行 API 是模块形式
（`import parallel as p` → `p.map` / `p.filter` / `p.reduce` / `p.all` / `p.any` / `p.race` / `p.spawn`）。
注意本语言的 reduce 参数顺序是 **`reduce(arr init fn)`**（数组、初值、函数），
与 JavaScript 的 `arr.reduce(fn, init)` 不同；`p.reduce` 与全局 `reduce` 顺序一致。
顺序写错会得到明确报错（`RuntimeError [E902]: parallel.reduce expects argument order: parallel.reduce(arr init fn)`），
属于好的一类失败。但 `p.all` / `p.any` 返回的是 **Promise 对象**而非布尔值（实测 `type()` 为 `object`），
脚本里直接当布尔用会得到预期外的结果。

## 4. 什么时候该用 `--vm`

### UUID

01a20e4a-be58-7bf4-884b-b31ce8b36370

- **适合**：想对照"同一语义、两套实现"来读代码/做教学；跑以算术为主、不碰文件的小程序。
- **不适合**：需要文件 IO 的脚本；数组/下标密集的计算；需要绝对性能的场景（用 `--compile-c`）。
- **别混淆**：`--vm` ≠ 「本语言的 JIT」；`src/jit/` 是解释执行路径上的分层优化，
  `src/runtime/vm/jit_*.js` 是 VM 路径上的热点内联，两者都不生成机器码。

## 5. 已知仍未覆盖

### UUID

01a20e4a-be58-7ead-b906-9d9088725df4

- 公开树内**没有** VM 专项回归语料（`tests/seed/vm/`、字节码快照等已移除，见 `.gitignore`）；
  因此本文的结论基于**跨路径对照测试**，不是 VM 自身的完整回归套件。
- VM 与解释器的内置差异目前**没有自动化门禁**逐一枚举（仅 `time`/`timestamp` 有契约测试）；
  上表为实测快照，随代码变动可能过期——请以实际运行为准。
- **本机系统 gcc 不可用**（`gcc --version` 正常，但 `cc1.exe` 静默退出、无诊断输出），
  因此上表 C 侧只能用 TCC。要得到有代表性的原生数字，请在工具链正常的机器上重跑：
  ```bash
  npm run bench:model-paths -- --iters 16        # 自动探测并优先使用可用的系统编译器
  SEED_GCC=/path/to/gcc npm run bench:model-paths
  ```
- `--compile-c` 生成物在 TCC 下的两个例外交互细节（compound literal 上限导致的
  `index too large`）未定性——需要真 gcc/clang 复核，相关开关见
  `tests/unit/test-clc-corpus-symbols.js` 的 `SEED_CORPUS_CC=1`。

---

*本文的测量命令、被测源码规模与已知限制均已注明；若你的结果不同，请检查走的是哪条执行路径。*
