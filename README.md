# SeedLang

[![CI](https://github.com/Jannxnn/SeedLang-V2/actions/workflows/ci.yml/badge.svg)](https://github.com/Jannxnn/SeedLang-V2/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Node (AST DB)](https://img.shields.io/badge/node-%E2%89%A522.5%20(AST%20DB)-blue.svg)](package.json)

> **个人实验与学习向** 的玩具语言实现：语法上贴近「AI 友好 + JS 语义」的练习题目；**读源码、跑示例、改着玩** 即可，勿当作工业编译器或业务交付工具。

**版本**: `2.0.0` | **协议**: MIT | **规范**: [LANGUAGE_SPEC_REFACTOR_DRAFT.md](docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md) | **仓库/主链地图**: [ARCHITECTURE_MAP.md](docs/ARCHITECTURE_MAP.md)

**主仓库（对外请用完整 HTTPS，避免只写 `org/repo` 或被客户端裁成半截）**：[https://github.com/Jannxnn/SeedLang-V2](https://github.com/Jannxnn/SeedLang-V2)（与 `package.json` 的 `repository` 一致）。若你克隆的是 fork，请在该仓库 GitHub 页的 **Code → HTTPS** 复制地址，替换下文 `git clone` 中的 URL。

**开源**：当前仓库内的源码与文档均在 **`LICENSE`（MIT）** 下开放使用、修改与分发。下文「对外承诺」「专项测试未收录」说的是 **维护叙事与目录取舍**，**不是**收回开源许可；若你 fork 后自行删掉子模块，仍以你仓库里的许可证为准。

### 性质说明（必读）

- **不是**工业级语言或生产就绪工具链；**不承诺** Web / 游戏 / 嵌入式 / Agent 等场景能「真上线干活」。仓库里出现的 OpenMP、GPU、CUDA、Win32 窗口、`bench/industry`（目录名）、「并行」「交付物」等，只表示 **有过实验代码或本地脚本**，**不等于**具备对应领域的可靠工程能力。
- **阅读主线（学习向）**：若想跟代码走一圈，可优先跟 **`--compile-c`（CLC）**、**自举**（`selfhost/`、`npm run test:bootstrap`）与 **AST 解释器**；其余多为拼图式实验。
- **字节码 VM（`--vm`）**：练习用路径之一，**不**作为能力宣传；与 CLC / 规范勿混谈。**实测特性与边界**（内置集比解释器窄：无文件 IO；算术密集更快、数组密集更慢；与解释器的语义一致性对照）见 **[docs/VM_CHARACTERISTICS.md](docs/VM_CHARACTERISTICS.md)**。**VM 专项回归文件**（单元测、`tests/seed/vm/` 语料、字节码快照）**已从本公开树移除**；本地若自行补回，请勿提交（见 `.gitignore`）。

### 对外承诺 / 拆仓备忘（MIT 下仍可整仓保留）

若你希望 **对外叙事只强调 CLC + 自举**，但 **代码仍全部 MIT 留在本仓库**，可参考下表做文档或日后拆 npm 包——**不是**要求把这些目录改成闭源：

| 取向 | 目录 / 产物 | 说明 |
|------|----------------|------|
| **叙事与维护优先** | `src/core/`、`src/cli/`（含 CLC）、`tools/clc/`、`selfhost/` | 自举与 `--compile-c` 的最小闭环。 |
| **拆仓时可优先考虑迁出** | `jit/`、`aot/`、`native/cpp/`、`ai/`、`python/`、`rust/`、`wasm/` | 与 CLC+自举故事弱相关；迁出可减少外界误读（许可仍可 MIT）。 |
| **拆仓前要盘点依赖** | `modules/`、`types/`、`errors/`、`async/`、`concurrent/`、`optimizer/`、`memory/`、`ffi/`、`debug/`、`safety/`、`sandbox/` | 多被 core / CLI 间接引用；需配合依赖裁剪。 |
| **公共 API** | `src/index.ts`、`src/api.js` | 现为全家桶导出；若叙事收窄，可在文档或后续版本中强调 **parse / interpret / CLC** 为「主推集成面」。 |

**结论**：**整仓开源（MIT）** 与 **对外只说清承诺边界** 可以同时成立；不必把 jit～wasm 当成「必须闭源」，除非你另有商业策略要在别的许可证下分发。

---

## 适合拿来做什么

- 🤖 **练编译器与前后端**：默认偏「空格分隔」；**逗号可作可选分隔符**（数组、对象、实参等与 JS 类似），解析、代码生成、自举流水线——当课程设计或 side project 正好。
- 🔗 **对照 JS 语义**：控制流与表达式模型刻意贴近 JavaScript，便于对照 ECMA 心智模型（仍可能有边角差异，以规范草稿为准）。
- ⚡ **玩 CLI 代码生成**：可试 `--compile` 出 JS、`--compile-c` 出 C 再交给本机 gcc/clang；OpenMP / `--gpu` / `--cuda` / Win32 子系统等仅为 **实验开关**，默认假定你会自己判断能不能用、该不该用。
- 🛡️ **附带玩具级工具**：REPL、格式化、Lint、简单调试与 VS Code 语法包——方便本地折腾，**不是**可与主流工业链对标的一套。

## 快速开始

```bash
# 克隆 & 安装（将下列 URL 换成你的 fork 或上游仓库）
git clone https://github.com/Jannxnn/SeedLang-V2.git
cd seedlang && npm install && npm run build

# REPL 交互模式
npm run repl

# 运行 .seed 文件（最小示例 examples/hello/；CLC 语料见 examples/clc/）
node dist/cli.js examples/hello/hello.seed
node dist/cli.js examples/clc/test_clc.seed

# 编译到 JavaScript
node dist/cli.js --compile examples/clc/test_clc.seed -o demo.js

# 编译到 C 并构建原生二进制（需要 gcc/clang）
node dist/cli.js --compile-c examples/clc/physics_demo_clc.seed

# 自举 CLC 管线（仓库根 selfhost/）
npm run run:clc-seed
# ⚠️ 该命令用 selfhost/clc/clc.seed 生成 C；clc.seed **不是 CLI 编译器**
#    （输入/输出路径写死为 selfhost/clc/clc_cli_full.{seed,c}），会直接往仓库里写文件。
#    要做「用 clc.seed 重建编译器」的验收，请用下面这条（在临时目录里跑，不污染仓库）。

# 路径 B：用 clc.seed 重建编译器并做行为验收 —— 已通过（13/13 + 逐字节不动点）
npm run verify:clc-seed
#    加 --chain 8 会继续迭代自举链，直到**逐字节不动点**并验收不动点编译器的行为
#    （已达成：gen 4 与 gen 3 的生成 C 逐字节相同）

# 路径 C：用 TypeScript CLC 把完整种子编成 C、构建出编译器，并做行为验收 —— 已通过（18/18）
npm run verify:clc-ts
# 路径 A：签入编译器的自举验收 —— 20/20
node tools/clc-bootstrap-acceptance.js
# 总览见 docs/BOOTSTRAP_STATUS.md，细节见 docs/CLC_TYPE_ANNOTATIONS.md §43–§47

# 运行测试
npm test

# 性能基准测试
node bench/run.js

# 多核/并行对照基准
npm run bench:parallel
```

### Hello World（输出语法）

最小程序就是一行输出；仓库里有一份可直接运行的文件：

```seedlang
print("Hello World")
```

```bash
node dist/cli.js examples/hello/hello.seed
```

**输入 / 输出（怎么接数据）**：标准输出用 **`print(...)`**；从磁盘读入用 **`readFile("相对或绝对路径")`**，写出用 **`writeFile(path, text)`**（与规范 §8 一致）。仓库示例：`node dist/cli.js examples/hello/io_read_file.seed`。Node 宿主另有异步一行 **`input(可选提示)`**（stdin）；CLI 会 **`await` 顶层语句返回的 Promise**，但 **`async fn` 内部的 `await input`** 仍受解释器异步体实现所限，**教程与可靠脚本优先用文件 IO**；细节见 **[docs/AI_QUICK_START.md](docs/AI_QUICK_START.md)**（文中「输入与输出（IO）」一节）。

更长的语法片段与「给 AI 看的」写法见 **[docs/AI_QUICK_START.md](docs/AI_QUICK_START.md)**、**[docs/AI_PROMPT.md](docs/AI_PROMPT.md)**（与 README 互补：README 偏安装与后端，这两份偏语法与提示词）。

**Windows PowerShell（5.x）**：若一行命令里的 `&&` 报错，请分步执行，例如：

```powershell
Set-Location seedlang   # 换成你的克隆目录
npm install
npm run build
```

### 最小上手闭环（本地玩玩）

若只想「clone 下来能动两下」：

1. `npm install && npm run build`
2. `node dist/cli.js examples/hello/hello.seed`（最小示例；也可把上面的 `print("Hello World")` 存成任意 `.seed` 再跑同命令）
3. `node dist/cli.js --compile your.seed -o out.js`，再 `node out.js`（产物结构随示例变化，接进严肃项目前请先读生成代码）

想继续可试 `--compile-c` + 本机编译器；其它 CLI 开关当 **选修实验**。读代码入口见 **[docs/ARCHITECTURE_MAP.md](docs/ARCHITECTURE_MAP.md)**。

> **CLC 代码生成的已知缺陷与修复**：让 gcc 真正跑起来之后（本机曾是 `cc1.exe` 的 DLL 不在 PATH 上，表现为 gcc 静默失败），`tests/unit/test-compile-to-c.js` 暴露出一批类型推断缺陷——字符串赋值的悬垂指针/双重释放、构造器参数被推成整数、分支内首次赋值的局部变量被推成整数。均已定位并修复，实测记录（含 AST 字段名 `target`/`value` 等踩坑点）见 **[docs/CLC_CODEGEN_FIXES.md](docs/CLC_CODEGEN_FIXES.md)**；**自举链路的根因（字符串双重转义）亦已定位并修复**，三条重建路径（A/B/C）均可用且自举链收敛到逐字节不动点（见 [docs/BOOTSTRAP_STATUS.md](docs/BOOTSTRAP_STATUS.md) §0 / §1）。

> **另修掉一个共享 C 运行时的静默错误**：`sl_v_set_index` 原先**只有 `SL_MAP` 分支**，
> 于是数组的 `arr[i] = v` 被**静默丢弃**——`examples/clc/clc_reliability_dungeon.seed` 的末尾校验和
> 因此恒为 `0`（解释器为 `969744249`）。已补上 `SL_ARR` 分支并与解释器对齐（越界写忽略）。
> 详见 **[docs/CLC_CODEGEN_FIXES.md](docs/CLC_CODEGEN_FIXES.md) §6**；回归保护在 `npm run verify:clc-feature array`。

> **`&&` / `||` 的短路求值与值语义均已对齐**：种子 CLC 原先把 `&&` / `||` 降成
> `sl_v_and(l, r)` / `sl_v_or(l, r)` —— 那是**函数调用**，C 语义下两个实参都会被求值，
> 于是 `x != null && len(x.args) > 0` 在 `x` 为 `null` 时仍会执行 `len(null)`。
> `len` 变严格（与解释器对齐）后，**编译器编译自己**就中断了
> （自举链 gen3 报 `Runtime Error: len() requires array or string`）。
> 现降级为 **GNU 语句表达式** `({ SlValue __sl_l = (l); sl_to_bool(__sl_l) ? (r) : __sl_l; })`，
> 三个条件一次满足：**短路**（右侧按需求值）、**左侧只求值一次**
> （不是 `l ? r : l` 那种两次求值的写法）、**返回操作数本身**
> （JS 语义：`x = 0 && 5` 得 `0` 而非 `false`）。gcc 与自带 TCC 均支持该扩展。
> 实现细节见 **[docs/CLC_CODEGEN_FIXES.md](docs/CLC_CODEGEN_FIXES.md) §9**；
> 回归保护在 `npm run verify:clc-feature logic`（6 条）。
> ⚠️ 路径 C（TS CLC）的类型系统把逻辑表达式推断为 `boolean`，仍是布尔语义，未同步。

> **CLC 的 `class` 现已完整可用**：C 后端支持构造（`init`）、字段、**方法分派**、`extends` **继承**、
> `super(...)` 构造转发、`super.m()` 父方法调用，语义与解释器对齐。
> 种子走的是**动态 map 模型**（实例是 map，方法表就是 map 里以 `sl_fn(...)` 存的条目，
> `sl_v_call_method` 运行时按名分派；`super` 则在编译期沿继承链解析到具体类），
> 与路径 C（TS CLC，`src/cli.ts` 用 struct + `_super` 静态模型）是两套设计，但都完整。
> 方法名与内置方法名撞车（如 `a.add(5)`）由运行时 `sl_v_has_method` 区分——
> **类实例是 `SL_MAP`，Set 是 `SL_PTR`**，不需要额外标记位。
> 三层 `super` 链也已对齐：解释器原先按「**实例**的父类」解析 `super`，三层继承时会无限递归栈溢出，
> 现已改为按「**方法所属的类**」解析（`docs/CLC_CODEGEN_FIXES.md` §13）。
> 验收：`npm run verify:clc-feature class`（12 条探针**全部 PASS**）。
> 详见 **[docs/CLC_CLASS_STATUS.md](docs/CLC_CLASS_STATUS.md)**。

> **CLC 的 `match` 已支持范围 / 或模式 / 守卫**：除原有的字面量模式（数字/字符串/布尔）
> 与通配 `_` 外，现在可用 **范围 `1..10`**（**含两端**）、**或模式 `1 | 3 | 5`**、
> **守卫 `<pattern> if <cond>`**（守卫不成立时继续看后面的 case，不是直接兜底）。
> 范围模式带**类型门槛** —— 只对数字生效，字符串 `"5"` 不会落进 `1..10`（与解释器一致）。
> **CLC 后端未实现**：解构（数组/对象）、类型模式、标识符绑定。
> **解释器侧这几种模式是实现的**（数组/对象解构、类型模式、标识符绑定），两条路径能力不一致，勿混谈。
> 验收：`npm run verify:clc-feature match`（15 条探针）；实现细节见
> **[docs/CLC_CODEGEN_FIXES.md](docs/CLC_CODEGEN_FIXES.md) §14**。

### 热点优化（`src/jit`）说明

该目录中的流水线在 **AST / 中间表示** 上做类型画像、常量折叠、SSA 等优化，并把热点结果缓存在 `Map` 中供解释执行路径使用；**不会**生成机器码，也**不使用** `new Function` / `eval` 执行编译产物。与常见引擎中的「CPU JIT」不是同一概念；更接近 **解释器上的分层优化**。若要和别人讨论「跑得快不快」，请明说用的是 **`--compile-c` + 本机编译器** 还是解释器，避免统称「这个语言 JIT」。

### 性能基准读法（诚实口径）

- `bench/run.js` 等多处通过 **`execSync` 子进程墙钟**测量整段命令（生成、编译、执行可能都在一次计时里），读数前要分清测的是哪一段。
- 走 **C 后端**的对照：流程一般是「SeedLang `--compile-c` 生成 C → 调用 gcc/clang 编译 → 运行原生可执行文件」。与 **CPython / Node 直跑基准脚本**对比时，结果里混有 **编译器优化级别（如 `-O2`）**、**libc 与宿主环境** 以及 **生成 C 的质量**；不宜把整个加速比都表述成「SeedLang 语言/解释器单独的胜利」，更准确是 **「当前工具链 + 生成代码」相对某基线的墙钟**。
- 细粒度分解、消融与自查口径（执行模型 / GCC 消融 / Win32 / profiling）：见 **`docs/PERFORMANCE_VERIFICATION_CHECKLIST.md`**。

### CLC 基准 C 代码与本地编译

`bench/compile_clc_bench.js` 会生成 `bench/seedlang/bench_clc.c`（默认带 OpenMP 友好的并行 CLC 输出）。**Cursor / 某些 CI 的 shell 里可能没有把 MinGW 加进 PATH**，直接打 `gcc` 会误报「未安装」；此时请二选一：

- 设置环境变量 **`SEED_GCC`**（或通用的 **`CC`**）为编译器**完整路径**，例如 MinGW 的 `x86_64-w64-mingw32-gcc.exe`。
- 或在仓库根目录执行 **`npm run compile:bench-clc`**：会先按 `SEED_GCC` / `CC` / 常见 Windows 路径解析，再退回 PATH 上的 `gcc` / `clang`，并带 **`-fopenmp`** 链接（可用 **`SEED_OPENMP=0`** 关闭）。产物：`bench/seedlang/bench_clc.exe`。

## 语法速览

SeedLang 与 JavaScript：**无分号**；列表/参数可用 **空格或逗号** 分隔（逗号为可选，兼顾可读性与极简写法）

```seedlang
// 变量与基本类型
num = 42
name = "SeedLang"
flag = true

// 函数定义（参数可用空格或逗号分隔）
fn add(a b) {
  return a + b
}
// fn add(a, b) { ... }  // 等价

// 数组/对象（空格或逗号分隔均可）
arr = [1 2 3]
arr2 = [1, 2, 3]
obj = { name: "Alice" age: 20 }
obj2 = { name: "Alice", age: 20 }

// 调用函数（空格或逗号分隔实参）
print(add(1 2))
print(add(1, 2))

// 流程控制
if num > 0 {
  print("positive")
}

while i < 10 {
  i = i + 1
}

for item in arr {
  print(item)
}

// 箭头函数
map(arr (x) => x * 2)

// 类定义
class Person {
  init(name) { this.name = name }
  greet() { print("Hello " + this.name) }
}

// 异步 / 协程
async fn fetch() { ... }
coro gen() { yield 1 }
// 协程：解释器 / VM 跨平台；--compile-c 的原生协程依赖 Windows Fiber
// 自动宏常量：__LINE__ / __FILE__ / __COUNTER__

// match 模式匹配：字面量 / 范围(含两端) / 或模式 / 守卫 / 通配
r = match score {
  100 => "满分"
  90..99 => "优秀"        // 范围，只对数字生效
  1 | 3 | 5 => "奇数"     // 或模式
  n if n > 10 => "大数"   // 守卫，不成立则继续下一个 case
  _ => "其它"
}

// 错误处理
try { ... } catch(e) { ... }

// 模块
import math; import utils as u
export fn helper() { ... }
```

> match 的**解构 / 类型模式 / 标识符绑定**在解释器侧可用，CLC 后端暂未实现（见上文）。

**宏（编译期）**：`macro name(params) { … }`，调用 `name!(args)`。宏体里**新引入**的绑定会重命名，避免和调用方作用域撞名；**形参**代入调用处的实参，可读写调用方变量（规范里称为「部分卫生」）。详见 [LANGUAGE_SPEC_REFACTOR_DRAFT.md §7.4](docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md#74-macro-system)。

> 完整语法规范见 [LANGUAGE_SPEC_REFACTOR_DRAFT.md](docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md)

## 编译后端

### JavaScript 后端（`--compile` / `-c`，实验向）

将 `.seed` 编译为 `.js`，带 memoization、内联、minify 等 **玩具级优化**，产物请勿默认当通用打包产物。

```bash
node dist/cli.js --compile app.seed -o app.js
node dist/cli.js --compile app.seed --minify
```

### C 后端（`--compile-c`，实验向）

将 `.seed` 编译为 `.c`，再由本机 gcc/clang 尝试链接成可执行文件。内置一大段 **模板化 C 支撑库**（体量≠工程质量）。下列条目均为 **「代码里有过这条路」**，**不**表示工业可用的内存模型、并行正确性或 GPU 栈：

- **引用计数 GC** — 实验性自动释放策略，非并发安全承诺
- **编码压缩数组** — 若干紧凑表示的尝试，非通用高性能数据结构保证
- **OpenMP** — `--parallel` 可能在部分循环上插入 pragma，需自行验证语义与安全
- **`--gpu`（OpenCL）** — 演示向路径，覆盖有限算子
- **`--cuda`** — 只是 `cuda=true; gpu=true` 的开关，走 CLC 路径，依赖环境齐全时才值得一试；**不等于**下一条
- **`--compile-cu`** — 独立的 CUDA codegen 路径，生成 `.cu` 需 nvcc；配套 `--cu-precision` / `--cu-kernel` / `--cu-out` / `--cu-window`
- **`--subsystem windows`** — 小型 Win32 示例向窗口管线，非 GUI 框架

```bash
node dist/cli.js --compile-c app.seed
node dist/cli.js --compile-c app.seed --parallel
node dist/cli.js --compile-c app.seed --gpu
node dist/cli.js --compile-c app.seed --cuda
node dist/cli.js app.seed --compile-cu --cu-kernel my_kernel --cu-out out.cu
node dist/cli.js --compile-c win32_app.seed --subsystem windows
```

其它常用 CLI 开关（完整解析见 `src/cli/cli_argv.ts`）：`--eval/-e`（内联执行）、`--watch/-w`、`--ast` / `--ast-db` / `--tokens`（AST 检查）、`--format` / `--lint` / `--stats`、`--js-cache` / `--source-map` / `--no-memo`、`--clc-cache` / `--clc-strict` / `--clc-require-native`、`--debug` / `--debugger` / `--verbose` / `--time`。实验向 Profiles：`--web` / `--agent` / `--game` / `--graphics`。

## 项目结构

> 下面只是**入口与并行线**的粗览；目录会随实验变动，**以源码为准**。逐目录的「读代码从哪开始」见 [docs/ARCHITECTURE_MAP.md](docs/ARCHITECTURE_MAP.md)。

```
seedlang/
├── src/                          # 核心源码（TypeScript / JavaScript）
│   ├── core/                     # 编译器核心（TS）
│   │   ├── lexer.ts              # 词法分析器
│   │   ├── parser.ts             # 语法分析器
│   │   ├── ast.ts                # AST 节点类型定义
│   │   ├── interpreter.ts        # 解释器
│   │   ├── compiler.js           # 编译器辅助
│   │   ├── coroutine.ts          # 协程支持
│   │   ├── macro_expand.ts       # 宏展开
│   │   └── debugger.ts           # 调试器
│   ├── cli/                      # CLI 模块（从 cli.ts 拆分）
│   │   ├── cli_argv.ts           # 参数解析
│   │   ├── cli_usage.ts          # 帮助/版本输出
│   │   ├── cli_run_modes.ts      # 文件运行 / eval / watch / --vm 等模式
│   │   ├── cli_async_drain.ts    # 顶层 Promise 收尾
│   │   ├── cli_repl.ts           # REPL 交互模式
│   │   ├── cli_dev_tools.ts      # format/lint/stats/init
│   │   ├── cli_clc_native.ts     # C 编译 & 原生链接
│   │   ├── clc_win32_link.ts     # Win32 子系统链接
│   │   ├── clc_runtime.ts        # 读取 tools/clc/sl_runtime.h（已非内嵌模板）
│   │   ├── clc_types.ts          # CLC 常量 & 错误类
│   │   ├── js_compiler.ts        # JS 编译器（compileToJS）
│   │   ├── seed_source_map.ts    # --compile 的 sourcemap 拼装
│   │   └── compiler_shared.ts    # 共享 AST 分析工具
│   ├── cli.ts                    # CLI 入口（含 compileToC 等大函数）
│   ├── index.ts                  # 库入口（npm 包的解析/运行面）
│   ├── api.js                    # 聚合入口（体积大；导出面见「开源边界」）
│   ├── token-counter.js          # Token 计数器
│   ├── runtime/vm/               # 字节码 VM（纯 JS：vm.js + compiler/run_*/jit_*…）
│   └── …                         # 另有 jit / aot / async / concurrent / modules /
│                                 #   types / errors / safety / sandbox / native / wasm 等
│
├── tools/                        # 工具链
│   ├── clc/                      # CLC 运行时头文件 sl_runtime.h（唯一来源）与 Win32 运行时
│   ├── tcc/                      # Tiny C Compiler 分发版
│   ├── resolve-gcc.js            # C 编译器解析（SEED_GCC → CC → GCC → MinGW → PATH）
│   ├── seed-doc.js               # 文档生成器
│   ├── seed-format.js            # 代码格式化器
│   ├── seed-lint.js              # 代码检查器
│   ├── seed-pm.js                # 包管理器
│   └── seed-web-compile.js       # Web 编译器
│
├── dist/                         # 编译产物（tsc 输出，勿手动编辑）
├── docs/                         # 规范与指南文档（含 ARCHITECTURE_MAP.md）
├── tests/                        # 测试套件（tests/test-suite.js 为入口）
├── bench/                        # 性能基准测试（脚本同时含 SeedLang 侧与对照语言源码）
│   ├── run.js                    # 主基准测试（跨语言墙钟对照）
│   ├── game/                     # 游戏专项基准
│   ├── industry/                 # 本地对照脚本（目录名历史遗留，非行业标准套件）
│   ├── seedlang/                 # SeedLang 专项基准（含生成的 CLC C 代码）
│   ├── sources/                  # 各语言基准源码（含并行版本）
│   └── win32/                    # Win32 性能测试
├── examples/                     # `hello/` 最小脚本 + CLC / Win32（见 examples/README.md）
│   ├── clc/                      # `.seed`、Win32 bat、应力/展示用例
│   └── particle_bench_win32/     # C++/Rust 与 CLC 对齐的 Win32 粒子基准
├── selfhost/                     # CLC 自举（clc.seed 等）
├── scripts/                      # 工具脚本
├── editors/vscode/               # VS Code 扩展源码
└── data/                         # 数据/配置
```

## 可用命令（均为本地开发/实验脚本）

| 命令 | 说明 |
|------|------|
| `npm run build` | TypeScript 编译 |
| `npm run start` | 运行 CLI |
| `npm run repl` | 启动 REPL |
| `npm test` | 运行标准测试档（功能 + 集成） |
| `npm run bench:parallel` | 多语言墙钟对照（玩具基准，勿当行业标准） |
| `npm run dev` | ts-node 开发模式 |
| `npm run bench:game` | 游戏向示例基准脚本 |
| `npm run bench:game:ci` | 本地门禁脚本（非云端工业 CI 承诺） |
| `npm run bench:game:trend` | 本地趋势输出 |
| `npm run bench:game:hotspots` | 热点辅助脚本 |
| `npm run lint:seed` | SeedLint 代码检查 |
| `npm run diff:engines` / `diff:engines:clc` | 解释器 / VM / CLC 语义差异对照（改语义后必跑） |
| `npm run verify:clc-feature` | CLC 新特性探针（重建编译器 vs 解释器） |
| `npm run verify:clc-win32` | Win32 子系统验收（另有 `-ui` / `-api` / `-controls` / `-widgets`） |
| `npm run verify:vm-seed-builtins` / `verify:vm-compiler-seed` | VM 内置 / 编译器种子专项 |
| `npm run probe:interp-builtins` | 解释器内置函数探针 |
| `npm run lsp` | LSP 服务器 |
| `npm run test:bootstrap` | 自举烟测 |

## 内置函数速查（名字盘点，≠工业级库表）

以下为**解释器侧**实际注册的内置名（约 180+ 个全局名，见 `src/core/interpreter.ts` 的 `setupBuiltins*` 系列），此处按类别盘点**主干**，不是完整清单；覆盖度与边界行为随实验变化，**不要**假设与某标准库 1:1 对齐。CLC（C 后端）另有一套内置（`win32.*`、`gpu.*` 等，见下文「编译后端」），不要与解释器侧混谈。

| 类别 | 函数 |
|------|------|
| **数学** | abs, floor, ceil, round, min, max, sqrt, pow, sin, cos, tan, log, exp, random, randomInt, clamp, sum, avg, inRange, PI, E |
| **字符串** | len, upper, lower, trim, split, join, replace, replaceAll, substring, charAt, codePointAt, fromCharCode, startsWith, endsWith, repeat, indexOf, lastIndexOf, includes, padStart, padEnd, format, capitalize, camelCase, kebabCase, snakeCase, template, truncate |
| **数组** | len, push, pop, shift, unshift, slice, concat, reverse, sort, sortBy, indexOf, findIndex, map, filter, reduce, find, every, some, flat, flattenDeep, fill, unique, zip, unzip, chunk, groupBy, first, last, take, drop, count, difference, intersection, union, without |
| **对象** | keys, values, entries, fromEntries, merge, has, hasPath, getPath, setPath, pick, omit, invert, isEmpty, deepEqual, deepClone, deepMerge |
| **类型** | type, typeof, instanceof, toInt, toFloat, toString, toBool, parseInt, parseFloat, isNaN, isFinite, isMap, isArray, isObject, isFunction, isString, isNumber, isNil |
| **文件** | readFile, writeFile, readFileBytes, writeFileBytes, exists, isFile, isDir, listDir, mkdir, remove |
| **时间** | time, timestamp, date, dateFormat, sleep（`sleep(ms)` 为**同步阻塞**；注意解释器侧 `async fn` 的函数体是延后执行的，见下） |
| **JSON** | jsonParse, jsonStringify |
| **正则** | regexMatch, regexTest, regexReplace, regexSplit（`src/core/interpreter.ts` `setupBuiltins`） |
| **网络** | httpGet, httpPost, fetch, jsonRequest（`setupNetworkBuiltins`；CLC 原生侧无 HTTP 宿主） |
| **AI / LLM** | llmChat, llmChatStream（`setupAiBuiltins`） |
| **数据库** | dbSet, dbGet, dbDelete, dbKeys, dbHas, dbClear（`setupDatabaseBuiltins`） |
| **矩阵** | matAdd, matSub, matScale, matTranspose, matmul, matZeros, matIdentity, matDet（`setupBuiltins`） |
| **能力前门** | `cap(name, ...)` — 宿主注入能力的同步前门，标准名见 [`src/core/capabilities.ts`](src/core/capabilities.ts)（`fs.read` / `fs.write` / `process.exec` / `net.http` / `llm.chat` / `tool.*`）；返回 Promise 的 handler 会报错。 |
| **命名空间对象** | `coroutine`、`scheduler`、`ast`、`gui`、`color`、`vector`、`Promise`（含 resolve / reject / all / race） |
| **其它工具** | forEach, str, num, input, range, rangeRev, get, setProp, copy, contains, clone, tap, pipe, compose, memoize, debounce, throttle, retry, timeout, env, getEnv, setEnv, exit, args, once, after, before, negate, constant, times, mapSet/mapGet/mapHas/mapDelete/mapKeys/mapValues/mapEntries/mapSize/mapClear, setAdd/setHas/setDelete/setSize/setToArray/setClear, toBinary, toOctal, toHex, parseBase, formatBase |
| **并行** | **解释器侧无 `parallel` 模块**；`import parallel as p` → `p.map` / `p.filter` / `p.all` / `p.any` / `p.race` / `p.spawn` 是 **VM 侧**实现（`src/runtime/vm/modules/parallel.js`）。`p.reduce(arr init fn)` 与全局 `reduce(arr init fn)` 顺序一致（本语言是**数组、初值、函数**，与 JS 的 `arr.reduce(fn, init)` 不同） |

> **`sleep(ms)` 是同步阻塞的**（优先 `Atomics.wait`，不可用时忙等），两条执行路径一致。
> 历史注记：它曾**两条路径都不阻塞**——解释器侧写成 `async`+`setTimeout` 而 AST 路径不 await，
> VM 侧返回未被 await 的 Promise，`sleep(400)` 实测仅耗 7ms / 27ms，属静默失效；现已修复并有回归测试。
>
> **`async fn` 体的执行时机（2026-11-18 解释器与 VM 已对齐）**：解释器侧**调用即内联执行**——
> 身体同步跑到第一个真 `await` 才挂起，之后由语句级驱动器续跑（镜像 VM 的 `OP.AWAIT` 模型）。
> 旧实现的 `setTimeout(..., 0)` 延迟已移除：「脚本同步部分先结束导致函数体根本不运行」的问题不复存在。
> ```seedlang
> async fn w() { sleep(400)  print("inside") }
> w()
> print("sync-done")     // 两条路径现在都打印两行（inside 在 400ms 后）
> ```
> `async fn` 内 `r = await <promise 内置>` 绑定的是**解析后的真值**（此前绑裸 Promise、
> 成员访问全是 null）；顶层裸 `await` 遇到 promise 值会**明确报错**（指引写
> `async fn main() { ... }` 再 `main()`），顶层同步值（如 `await sleep()`）继续透传。
> await 暂只支持「值位置」（赋值右侧 / 声明值 / return 值 / 条件 / for-in）；
> 调用实参等更深位置与 Switch/Match 体内仍是同步语义。详见 [docs/AI_QUICK_START.md](docs/AI_QUICK_START.md)。
>
> `--vm` 路径的内置集差异：**无文件 IO**（有意沙箱边界）；`date`/`clamp`/`has`/`isMap`/`replaceAll`
> 已于 2026-11-23 补齐，见 [docs/VM_CHARACTERISTICS.md](docs/VM_CHARACTERISTICS.md)。
>
> ✅ **未定义的全局名现在两条路径都会报错**（2026-11-23 修复）：VM 从 AST 做编译期检查，
> 报 `Undefined variable: <name>`，不再静默得到 `null`。例：`parallelMap(xs, fn)` 这个不存在的名字
> 在两条路径上都会明确报错。需要旧宽松行为可用 `new SeedLangVM({ strictUndefined: false })` 关闭检查。

## VS Code 扩展

扩展源码位于 `editors/vscode/`：

```bash
cd editors/vscode
npm install
npm run compile
```

功能包括：
- 语法高亮（seedlang.tmLanguage.json）
- 代码片段（snippets/seedlang.json）
- 语言配置（language-configuration.json）

## 回归验证

修改 **编译器核心**（`src/core/`）、**CLC / CLI 编译路径**（`src/cli/`、`src/cli/clc_*.ts`）或 **自举相关** 后建议执行：

```bash
node tests/test-suite.js --standard   # 标准测试（与 npm test 相同）
node tests/test-suite.js --full       # 完整测试，含性能/压力与 C 后端
npm run test:bootstrap          # 自举烟测（若触及 selfhost）
npm run verify:clc-feature      # CLC 新特性探针：重建编译器 vs 解释器语义（若给 CLC 加了语言特性）
node bench/run.js               # 本地墙钟对照（读法见上文；非标准测评）
```

另有 `.github/workflows/ci.yml`：**push 到 `main` 与每个 PR** 自动跑
`npm ci` → `build` → quick / standard 测试 → `SeedLint`；另一个 job 安装 C 编译器后运行
full 测试并启用 CLC 语料交叉验证，且只检查 Git 跟踪的 `.seed` 文件。纯净环境若缺少编译器，相关测试仍会自行跳过。

其中 **`Published Package Usability`** 按**真实用户方式**验证上面「快速开始」的命令：
`npm pack` → 安装到临时目录 → 通过 bin 执行 `seedlang <file>` / `--vm` / `--compile`，
并确认编译产物可运行。补这一环的原因：此前所有测试都用 `node <repo>/dist/cli.js` 这类
**开发者用法**，绕开了打包/安装环节，导致「发布包缺文件 → 任意命令崩溃」这类缺陷长期存在。

## 社区与开源

MIT 开源，学习与实验向；欢迎 **Issue / PR**（默认预期是玩具质量，请自行把握投入）：

| 文档 | 说明 |
|------|------|
| [docs/AI_QUICK_START.md](docs/AI_QUICK_START.md) | Hello World、`print`、常用语法速查（人类与 AI 辅助） |
| [docs/SYNTAX_MENTAL_MODEL.md](docs/SYNTAX_MENTAL_MODEL.md) | 为何有人觉得语法「杂」、推荐单一写法与对外口径 |
| [docs/AI_PROMPT.md](docs/AI_PROMPT.md) | 给模型用的 SeedLang 语法与约定 |
| [docs/VM_CHARACTERISTICS.md](docs/VM_CHARACTERISTICS.md) | `--vm` 实测特性与边界（内置集差异、性能对照、已知未覆盖） |
| [docs/BOOTSTRAP_STATUS.md](docs/BOOTSTRAP_STATUS.md) | 自举链路的**当前实测状态**：可用的路径与不可重建的原因 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境、提交流程、提交信息规范 |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | 社区行为准则 |
| [SECURITY.md](SECURITY.md) | 漏洞报告与支持版本 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |

## License

MIT
