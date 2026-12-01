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