# Changelog

## [Unreleased] — 2026-11-30

### 新增
- `examples/clc/seedthree.seed`：Three.JS 风格场景图库（Vec3/Material/Mesh/PerspectiveCamera/DirectionalLight/Scene + 几何池 + `s3Box`/`s3Plane` + `s3Render`）。
- `examples/clc/seed_three_demo.seed`：场景图库验收 demo（地面 + 高台 + 金字塔方块 + 环绕动画方块），支持 `--compile-c --subsystem windows` 与 `SEED_GPU_DUMP_BMP` 无头出图。

### 修复
- 清理 `src/cli.ts` 遗留的 `SEED_CLC_DEBUG` 插桩，CLC 链分派/类型推断回归全绿。
- 修复 seedthree 几何池偏移按顶点序号误乘 6、相机 `near/far` 与 Win32 宏冲突、类方法链字段降级 map 读、方法局部浮点截断等问题（详见 `docs/CLC_CODEGEN_FIXES.md` §21）。
- 三端对齐（§39）：VM 变量形式 `for v in coro` 改运行期分流按需 resume；解释器 `async fn` + `yield` 按协程工厂处理；CLC 类方法形参标注（`init(m: Material)`）真正参与类型推断；CLC 协程/异步包装器补前置声明。
- 门禁：`diff-engines` 把 `gpu.*` 判为 GUI（只编译不运行）并先剔除注释，消除 seedthree 假 build-fail 与 cuda_tex_probe 误判超时。
- 修复 `while` 块内 `for-in` 生成 `'sl_x' undeclared`：ACAE 的 `int _si_*` 影子把内层循环变量的**声明**当成赋值，现在循环体内声明过的名字不再做外层影子（影响面 4 个文件，新增语料 `forin_in_while.seed`）。

#### CLC 代码生成（原先写在 README 里，迁入此处）

- **`sl_v_set_index` 静默丢弃数组写入**：原先只有 `SL_MAP` 分支，于是 `arr[i] = v` 被静默丢弃——`examples/clc/clc_reliability_dungeon.seed` 的末尾校验和因此恒为 `0`（解释器为 `969744249`）。补上 `SL_ARR` 分支并与解释器对齐（越界写忽略）。详见 `docs/CLC_CODEGEN_FIXES.md` §6；回归保护在 `npm run verify:clc-feature array`。
- **`&&` / `||` 的短路求值与值语义对齐**：种子 CLC 原先把 `&&` / `||` 降成 `sl_v_and(l, r)` / `sl_v_or(l, r)`——那是**函数调用**，C 语义下两个实参都会被求值，于是 `x != null && len(x.args) > 0` 在 `x` 为 `null` 时仍会执行 `len(null)`。`len` 变严格后**编译器编译自己**就中断（自举链 gen3 报 `Runtime Error: len() requires array or string`）。现降级为 GNU 语句表达式 `({ SlValue __sl_l = (l); sl_to_bool(__sl_l) ? (r) : __sl_l; })`，三个条件一次满足：短路、左侧只求值一次、返回操作数本身（JS 语义：`x = 0 && 5` 得 `0` 而非 `false`）。gcc 与自带 TCC 均支持该扩展。详见 §9；回归保护在 `npm run verify:clc-feature logic`（6 条）。⚠️ 路径 C（TS CLC）的类型系统把逻辑表达式推断为 `boolean`，仍是布尔语义，未同步。
- **`class` 完整可用**：C 后端支持构造（`init`）、字段、方法分派、`extends` 继承、`super(...)` 构造转发、`super.m()` 父方法调用。种子走**动态 map 模型**（实例是 map，方法表是以 `sl_fn(...)` 存的条目，`sl_v_call_method` 运行时按名分派），路径 C（`src/cli.ts`）走 struct + `_super` 静态模型，两套设计但都完整。方法名与内置方法撞车（如 `a.add(5)`）由运行时 `sl_v_has_method` 区分——**类实例是 `SL_MAP`，Set 是 `SL_PTR`**，不需要额外标记位。三层 `super` 链也已对齐：解释器原先按「**实例**的父类」解析 `super`，三层继承时会无限递归栈溢出，现改为按「**方法所属的类**」解析（§13）。验收：`npm run verify:clc-feature class`（12 条探针全 PASS），详见 `docs/CLC_CLASS_STATUS.md`。
- **`match` 支持范围 / 或模式 / 守卫**：除字面量模式与通配 `_` 外，可用**范围 `1..10`**（含两端）、**或模式 `1 | 3 | 5`**、**守卫 `<pattern> if <cond>`**（守卫不成立时继续看后面的 case，不是直接兜底）。范围模式带**类型门槛**——只对数字生效，字符串 `"5"` 不会落进 `1..10`。**CLC 后端未实现**：解构（数组/对象）、类型模式、标识符绑定；这几种模式在**解释器侧是实现的**，两条路径能力不一致，勿混谈。验收：`npm run verify:clc-feature match`（15 条探针），详见 §14。


### 验证
- `node tests/test-suite.js` 1824/1824；`npm run verify:clc-feature` 56/56；`npm run test:bootstrap` 10/10。
- `diff-engines --clc --jobs 4`：341 文件 311 match / 24 gui-skip / 2 unsupported / 4 timeout，0 需关注；`clc-codegen-snapshot` 415 文件全一致（基线已刷新）。

## [2.0.0] — 2026-05-09

### 新增
- 多运行时架构：Web / Agent / Game / Graphics / Mobile / Embedded
- 双编译后端：JavaScript + C（原生二进制）
- C 编译器 (compileToC)：引用计数 GC、编码压缩数组、OpenMP/GPU/CUDA 加速
- 字节码虚拟机（80+ 模块化文件）
- JIT 编译器（SSA/内联缓存/寄存器分配/SIMD/尾调用）
- C-style for(;;) 循环
- 位运算符 (`&` `|` `^` `~` `<<` `>>` `>>>`)
- 进制字面量 (0b/0B, 0o/0O, 0x/0X)
- and / or / not 逻辑关键字
- 取模 `%`
- 类定义与继承
- 模式匹配 (match)
- 泛型 (generics)
- 宏系统
- 协程 / Fiber 调度器
- 沙箱隔离
- 跨语言集成（C++/Rust/Python/WASM）
- VS Code 扩展
- 完整工具链（REPL/格式化/检查/调试/包管理）

### CLC 自举编译器
- 基础 C 编译器手写实现 (clc_cli_full.c)
- SeedLang 自编译固定点达成
- let + block scope 支持
- and/or/not 支持
- 位运算支持
- 进制字面量支持
- C-style for(;;) 支持

### 测试
- 全量测试套件 1364+ 用例
- 跨语言性能基准测试

---

历史版本变更记录从 v2.0 开始维护。早期开发日志见 git 提交历史。