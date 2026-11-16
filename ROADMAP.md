# SeedLang Roadmap

> SeedLang 发展路线图 — 当前进度、短期目标、长期愿景

**最后更新**: 2026-05-09 | **当前版本**: 2.0.0

---

## 项目愿景

SeedLang 是一个 **AI-first 编程语言**，目标是在保持 JavaScript 语义兼容的前提下，用极简语法降低 token 消耗，同时提供编译到原生二进制的能力。SeedLang 的设计哲学：**少写、快跑、到处用**。

三大核心支柱：
1. **极简语法** — 空格分隔、无逗号、无分号，适合 AI 生成和人类阅读
2. **双编译后端** — JavaScript 后端（Web/Node.js 部署）+ C 后端（原生二进制，支持 OpenMP/GPU/CUDA）
3. **多运行时** — Web / Agent / Game / Graphics / Mobile / Embedded 六大运行时

---

## 当前状态

### ✅ 已完成 (v2.0.0)

#### 语言核心
- [x] 极简语法（空格分隔、无逗号、无分号）
- [x] 变量赋值、基本类型（Number、String、Bool、Null）
- [x] 算术/比较/逻辑表达式
- [x] `if/else` 条件分支
- [x] `while` 循环
- [x] `for-in` 迭代循环
- [x] `break` / `continue`
- [x] 函数定义与调用（多返回值）
- [x] 箭头函数 `(x) => x * 2`
- [x] 闭包
- [x] 数组/对象字面量
- [x] 成员访问 `.` / 索引访问 `[]`
- [x] and / or / not 逻辑关键字
- [x] 取模 `%`
- [x] C-style for(;;) 循环
- [x] 位运算符 (`&` `|` `^` `~` `<<` `>>` `>>>`)
- [x] 进制字面量 (0b/0B, 0o/0O, 0x/0X)

#### 高级语言特性
- [x] `class` 类定义（构造函数、方法）
- [x] 类继承
- [x] `match` 模式匹配
- [x] `generics` 泛型
- [x] `try/catch/finally` 错误处理
- [x] `throw` 异常抛出
- [x] 协程 `coro` / `yield`
- [x] `async/await` 异步编程
- [x] 模块系统 `import` / `export`
- [x] 宏系统 `macro`（过程宏）
- [x] `proc` 过程宏

> 上面这份清单描述的是**语言本身**（AST 解释器 + JS 后端）的能力。
> **C 后端（CLC）的覆盖度是另一回事**，单独见下方「CLC 待实现特性」表。
>
> ⚠️ **反直觉的现状（2026-11-16 实测）**：在 `match` 解构 / 类型模式 / `finally` /
> 泛型函数 / 对象解构这几项上，**CLC 已经比解释器更完整**。同一批用例里，
> 解释器报 `Cannot read properties of undefined`、`Cannot call non-function`、
> 或干脆不执行 finally，而 CLC 全部给出正确结果。追这些缺口时要先确认"是谁缺"，
> 不要默认"CLC 落后"——ROADMAP 里这张表曾经整体过时，见 `notes/clc-gap-audit.md`。

#### 编译后端
- [x] JavaScript 编译器 (`compileToJS`)
  - 自动 memoization
  - 内联优化
  - Minify
- [x] C 编译器 (`compileToC`)
  - 2200+ 行 C 运行时 (sl_runtime.h)
  - 引用计数 GC
  - 编码压缩数组 (U8/U16/I32/I64/F64/Mixed)
  - OpenMP 并行（自动安全循环检测）
  - GPU 加速（OpenCL）
  - CUDA 加速（cuBLAS）
  - Win32 原生 GUI（`--subsystem windows`）

#### 工具链
- [x] CLI 命令行工具
- [x] REPL 交互模式
- [x] 代码格式化器 (`seed-format`)
- [x] 代码检查器 (`seed-lint`)
- [x] Token 计数器
- [x] 调试器
- [x] 文件监视器
- [x] 包管理器 (`seed-pm`)
- [x] Web 编译器
- [x] 文档生成器
- [x] VS Code 扩展（语法高亮、代码片段）

#### 运行时
- [x] 字节码虚拟机（VM，80+ 模块化文件）
  - JIT 编译器（SSA/内联缓存/寄存器分配/SIMD/尾调用）
  - 协程/Fiber 调度器
  - 模块系统
  - 沙箱隔离
- [x] Web 运行时（DOM/组件）
- [x] Agent 运行时（任务/记忆/工具）
- [x] Game 运行时（场景/实体/物理/音频）
- [x] Graphics 运行时（Canvas/终端渲染）
- [x] Mobile 运行时（设备/传感器/通知）
- [x] Embedded 运行时（GPIO/I2C/SPI）

#### 跨语言集成
- [x] C++ Native Addon
- [x] Rust 绑定（Cargo）
- [x] Python 绑定
- [x] WASM 加载器
- [x] 外部函数接口 (FFI)

#### 测试
- [x] 全量测试套件 1364+ 测试用例
- [x] 性能基准测试（跨语言对比：JS/Python/Lua/C/C++/Rust）
- [x] 压力/并发/安全测试

---

### 🔴 进行中 — CLC 自举编译器

SeedLang 正在通过 **自举** (self-bootstrap) 构建自己的原生编译器。CLC (C Language Compiler) 是一个用 SeedLang 编写的 SeedLang→C 编译器，可以通过自身编译自己。

#### CLC 自举状态

| 里程碑 | 状态 | 说明 |
|--------|------|------|
| M0: 基础 C 编译器 (手写 C) | ✅ 完成 | `clc_cli_full.c` (104KB) — 完整编译器手写实现 |
| M1: 自举固定点 | ✅ 完成 | Seed 编译器自编译, SHA256 一致 |
| P1: 语法特性 | ✅ 完成 | let/block, and/or/not, 位运算, 进制字面量, for(;;) |

#### CLC 待实现特性

| 优先级 | 特性 | 状态 |
|--------|------|------|
| P1 | `//` 单行注释 / `/* */` 多行注释 | ✅ 已支持（`tools/clc-bootstrap-acceptance.js` 的 `comment` 用例） |
| P2 | `try/catch/throw/finally` 错误处理 | ✅ **已完整**（2026-11-16 补齐最后两处）—— `throw expr` + `try/catch` + **`finally` 无条件执行**；`try/finally`（无 catch）在 finally 之后把异常**继续抛给外层**（此前会静默吞掉）；**未捕获异常写 stderr（`Runtime Error: <值>`）并 `exit(1)`**（此前是 `longjmp` 越界访问 `jmp_buf[-1]`，实测**段错误** exit 139）。**且 try 体内的 `return` 会先跑 finally**（C 的 `return` 直接跳函数出口，此前 match 分支里的 `return 7` 会跳过 finally）。验收：`npm run verify:clc-feature try`（8 条探针）+ `tests/unit/test-clc-try-finally.js`（8 项） |
| P2 | `import/export` 模块系统 | ✅ **已支持**（2026-11-16 复核，此前标"计划中"是过时的）—— 裸 `import`、`export` 透明、嵌套 import、循环依赖去重、无扩展名、上级目录全部通过。验收：`npm run verify:clc-feature import`（6 条探针全部 PASS） |
| P3 | `class` 类定义与继承 | ✅ **已支持** —— 构造（`init`）、字段、**方法分派**、`extends` **继承**、`super(...)` 构造转发、`super.m()` 父方法调用全部可用，并与解释器语义对齐。种子走动态 map 模型（方法表存进实例 map，`sl_v_call_method` 分派；`super` 在编译期解析到具体类）。验收：`npm run verify:clc-feature class`（12 条探针**全部 PASS**）；详见 `docs/CLC_CLASS_STATUS.md` |
| P3 | `match` 模式匹配 | ✅ **已完整**（2026-11-16 补齐三项）—— 字面量（数字/字符串/布尔）、通配 `_`、范围 `1..10`、或模式 `1 \| 3 \| 5`、守卫、**数组/对象解构（含嵌套）**、**`...rest`**、**类型模式 `x is int`**。此前：`...rest` 的长度条件写死 `==` 永远不匹配；嵌套解构不生成内层条件、把 `SlArray*` 当整数传给 `sl_arr_get`（gcc 拒绝整份 C）；`is int` 里的 `int` 不在类型名列表里，条件恒真抢走所有分支。验收：`npm run verify:clc-feature match`（15 条探针）+ `tests/unit/test-clc-match-patterns.js`（7 项） |
| P3 | `generics` 泛型 | ✅ **已支持**（2026-11-16 补齐多字段）—— 泛型函数、单/多字段泛型类、方法形参标注（`init(a: A, b: B)`）均可用。此前的缺口是构造调用点推断只按「形参序号」落地、且把形参名当字段名查，`init(a, b) { this.first = a }` 里字段留 `long long` 而形参被改成 `char*`。现补「形参 → 字段」映射表。验收：`tests/unit/test-clc-class-fields.js`（3 项）+ `tests/unit/test-interpreter-generics.js`（7 项） |
| P3 | 类字段类型标注 `value: T` | ✅ **已支持**（2026-11-16）—— parser 层此前把 `:` 当成"下一个字段名"的开头，`class Container<T> { value: T }` 直接报 `Parse Error at 2:8 - Expected property name`，**三条后端全部不可用**。现复用 `parseTypeExpression`，泛型实参 / 数组 / 可空等形态一并覆盖 |

> **已修复的 CLC 闭包缺陷（2026-11-16，第三轮）**：上一轮「未修」里写的
> 「CLC 闭包捕获是值复制」经实测**是误诊** —— 按引用捕获的机制本来就在，坏在捕获登记：
> `scanBodyLocals` 把顶层变量当成闭包自己的局部，生成遮蔽用的新变量，`ctx` 才成了 `NULL`。
> 本轮修完 6 处：顶层变量写穿（含 const 提升误把被写变量提成只读）、不逃逸的数组回调
> 按引用捕获函数内局部、零参数闭包的函数指针签名、类方法被当函数调用的形参推成
> `SlClosure`、闭包调用的指针实参转型、返回布尔的内置打印（`some/every` 打 `true` 而非 `1`）。
> 另修数组元素类型两处：回调形参统一走 `arrayElemTypeOf`（字符串元素此前被 `sl_itoa`
> 当成数字）、数组形参的元素类型从调用点推断（`fn joinAll(words)` + `joinAll(["a","b"])`）。
> 验收：`tests/unit/test-clc-closure-capture.js`（8 项，CLC 与解释器逐行比对）。
> 详见 `notes/clc-gap-audit.md §9`。
>
> **仍未修**（`notes/clc-gap-audit.md §5`）：浮点元素经闭包形参时小数被截断（位级传真会
> 破坏内联的 `map/reduce`，已回退）；数组里装类实例 / 闭包、闭包体内用 `this` 这一族；
> `scn_tree_traversal` / `scn_observable_pattern` 的闭包 ABI 错误已清零但仍有其他类型错误。
>
> **已修复的 CLC 类方法 / 闭包缺陷（2026-11-16，第四轮）**：
> 类方法的返回类型此前一律走全局 `exprType`，拿不到方法局部量与 `this.<字段>`，
> `Observable.map()` 被推成 `long long` → 调用方的 `doubled.get()` 落到内置 `sl_map_get`，
> 生成 `'undefined' undeclared`；`exprType` 里三张内置表还排在类方法查找之前，
> 用户类的 `get` / `map` 同名方法永远抢不过内置。两处已修。
> 另修方法内闭包的两类未声明符号：方法局部量不在 `currentFuncInitExprs`（现补查
> `funcLocalVarTypes`），以及 `this` 在闭包里就是方法形参 `self`、闭包函数没有它
> （现作为 `Sl<Class>*` 捕获字段放进 ctx）。验收：`tests/unit/test-clc-closure-capture.js`
> （10 项，逐行比对 CLC 与解释器）。`scn_observable_pattern` gcc 错误 12→7。
>
> **已知限制**：`scn_ultimate_json_object` 编译通过但输出 `ok-1`（期望 `ok-3`）——
> CLC 无法静态知道 JSON 字符串里 `data` 字段是数组，按字符串读使 `len` 得 1，属静默错值。
>
> **仍未修**：数组里装类实例 / 闭包、闭包存进数组后再调用、`subscribe` 的回调形参类型。
> 试过从调用点补形参类型，但会造出「类实例指针被 `sl_int` 装箱进 i32 数组」的静默错值，
> 已回退 —— 要修需连带字段数组元素类型与 `sl_ptr` 装箱，属独立课题。详见
> `notes/clc-gap-audit.md §10`。
>
> **CLC 映射字段类型主线（2026-11-16，第五轮）**：按全语料基线（见 `notes/clc-gap-audit.md §11`）
> 转去修占比最大的「整数/指针不匹配」。确认此前的结论是对的 —— 把形参从 `char*` 改成
> `SlMap*` 只会在类型推断里把错误挪位置；有效修法在 codegen：字段提示为字符串时，
> Member 兜底按 `.sval` 取而不是 `sl_to_int(...)`，并对静态类型不可信的对象补 `SlMap*` 强转。
> 另补「字符串内置首参是 `对象.字段` 时反推字段类型」。量化：`selfhost/clc/clc.seed`
> gcc 错误 **312 → 37**，全语料 int/pointer 错误行 **1504 → 1104**、
> gcc 干净文件 177 → 180（三个 JSON 场景首次编译通过）。
> 验收：`tests/unit/test-clc-map-field-types.js`（5 项）。详见 `notes/clc-gap-audit.md §12`。
>
> **CLC 函数签名一致性（2026-11-16，第七轮）**：用户函数调用处按**已知**的被调形参类型
> 补位级转型（形参与实参类型不一致时不猜函数签名，只对已知签名做转换），
> `char*` 返回函数的数字返回分支统一按 `char*` 声明临时量。
> `selfhost/clc/clc.seed` gcc 错误 **37 → 12**、`clc_cli_full.seed` **167 → 59**；
> 相对全语料初始基线：int/pointer 错误行 **1504 → 904**，gcc 干净文件 **177 → 181**。
> 剩余 12 条是局部变量容器类型不一致（`SlArray*`/`SlSet*` ↔ long long），属独立课题。
> 详见 `notes/clc-gap-audit.md §13`。
>
> **完整 CLI 自举（2026-11-16，第八轮，部分）**：新增运行时 `sl_arr_includes_val`
> 按 `SlValue` 类型比较数组元素（字符串 strcmp、浮点按值、其余按位），
> 修掉函数式 `includes` 对字符串元素恒 false 及 9 条类型错；
> `clc_cli_full.seed` gcc 错误 **59 → 50**。剩余 50 条含 12 条源于种子源码把 AST 节点
> 当代码字符串用的多态写法（`gMatchCond(pat subj)` 里 `subj` 是 map 却被字符串拼接），
> CLC 类型系统无法表达，需显式 AST→源码转换，属独立课题。详见 `notes/clc-gap-audit.md §14`。
>
> **已修复的 CLC 代码生成缺陷（2026-10-15）**：本轮修掉 4 条，均见 `docs/CLC_CODEGEN_FIXES.md`。
>
> 1. **§7 F** `m["k"] = v` 会把 map 变量误判成 int 数组（多键时静默给错值）；
> 2. **§7 E** int 数组越界下标无边界检查（裸读堆，实测读出垃圾值）；
> 3. **§7 G** `len(<map>)` 与解释器不一致（CLC 静默返回 0，现改为与解释器同样报错）；
> 4. **§8 H** 编译器自身的全局量被函数局部量**遮蔽**（`gIntArrays` 推断结果被整份丢弃）；
> 5. **§9 I** `&&` / `||` 不求值短路 —— 这是 G 变严格后**自举链 gen3 断裂**的直接原因。
>    后已进一步改为 GNU 语句表达式，同时把**值语义**也对齐解释器（`0 && 5` 得 `0` 而非 `false`）。
>
> 另修一处**解释器**自身的缺陷（§13）：`super` 原先按「实例的父类」解析，三层继承时无限递归栈溢出，
> 现改为按「方法所属的类」解析。
>
> 自举三条路径现状：A `20/20`（且**生成的 C 逐字节相同**）、B `13/13` + **逐字节不动点（gen4）**、C `18/18`；
> 冒烟 `9/9`（**严格模式 `SEED_CLC_BOOTSTRAP_STRICT=1`，0 skipped** —— 默认模式下定点项会在哈希不等时静默 SKIP）。
> 另修了测试框架的一个假失败：`compileToJS Output Test` 因默认 120 s 超时抖动（本身需 ~106–120 s），
> 已显式放宽到 300 s（`tests/test-suite.js`）。

> **已修复的解释器缺陷（2026-11-16，第二轮）**：默认后端在多处反而落后于 CLC，本轮补齐 6 项 ——
> `finally` 从未执行（`executeTry` 解析了 `finallyBlock` 却从不读）；`match` 的对象解构报
> `Cannot read properties of null`、`...rest` 恒不匹配、`is int` 恒不匹配、守卫看不见绑定；
> 泛型函数普通调用报 `Cannot call non-function: genericFunction`；**方法式内置调用整块缺失**
> （`arr.map(f)` / `s.upper()` 一律 `Cannot call non-function: null`，且 `forEach` 内置根本不存在、
> `reduce` 只认 `(arr, init, fn)` 一种实参顺序）。
> 验收：`tests/unit/test-interpreter-{match-patterns,generics,methods}.js`（16 + 7 + 11）、
> `tests/unit/test-try-catch-control-flow.js`（17）。详见 `notes/clc-gap-audit.md §8`。
>
> **已修复的解释器缺陷（2026-10-15）**：`return` / `break` / `continue` 写在 `try` 块内时，
> 解释器曾把它们当成异常吞进 `catch`（例如 `fn f(x) { try { if x > 0 { throw "p" } return "ok" }
> catch(e) { return "caught:" + e } }` 在 `f(-1)` 返回 `caught:[object Object]` 而非 `"ok"`）。
> 根因：`executeTry` 的 `catch (e)` 无差别捕获了 `ReturnSignal` / `BreakException` /
> `ContinueException` / `YieldSignal` 这些**控制流信号**。现已在 `src/core/interpreter.ts`
> 中放行这四类信号。回归测试：`tests/unit/test-try-catch-control-flow.js`（11 例）。

---

## 短期计划 (P1-P2, v2.1)

### P1: 注释支持
- `//` 单行注释
- `/* */` 多行注释 / 行内注释
- 在 tokenizer 中跳过注释内容

### P2: 错误处理 + 模块系统
- `try/catch/throw` 完整语义
- `import` / `export` 模块加载
- 运行时错误传播

---

## 中期计划 (P3, v2.2-v2.3)

### P3: 面向对象 + 高级特性
- `class` / `init` / 方法定义 / `this`
- 类继承 / `super` 调用
- `match` 模式匹配（值匹配、类型匹配、解构）
- `generics` 泛型函数与类
- `interface` / `impl` trait 系统

### 编译器优化
- 更多 JIT 优化（逃逸分析、内联提升）
- CLC 编译产物性能对标 GCC -O2
- 增量编译
- LSP 语言服务器协议

---

## 长期愿景 (v3.0+)

### 语言演进
- 类型推断增强（全程序类型推导）
- Algebraic Effects（代数效应）
- 结构化并发
- 编译时计算 (comptime)
- 元编程（编译期反射）

### 生态系统
- 标准库扩展（HTTP、数据库、加密、机器学习）
- 包注册中心 (registry)
- CI/CD 集成
- 云函数运行时
- IDE 深度集成（JetBrains / VS Code 高级功能）

### 性能
- 全 AOT 编译路径
- LLVM 后端探索
- ThreadSanitizer / AddressSanitizer 集成
- 编译产物大小优化（< 100KB 最小二进制）

---

## 发布节奏

| 版本 | 预计 | 主要内容 |
|------|------|----------|
| v2.0.0 | ✅ 已发布 | 多运行时、双编译后端、完整工具链 |
| v2.1.0 | 规划中 | P1-P2 完成，CLC 注释+错误处理+模块 |
| v2.2.0 | 规划中 | P3 前半（class / match） |
| v2.3.0 | 规划中 | P3 后半（generics / interface） |
| v3.0.0 | 远期 | 全特性 CLC，生态建设 |

---

## 贡献指南

欢迎贡献！详见 `CONTRIBUTING.md`。开发流程：

1. Fork 仓库
2. 创建特性分支
3. 修改代码 + 添加测试
4. 运行 `npm test` 确保全量通过
5. 运行 `node bench/run.js` 确保性能无退化
6. 提交 Pull Request

---

## License

MIT © 2026 SeedLang Team