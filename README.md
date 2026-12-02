# SeedLang

[![CI](https://github.com/Jannxnn/SeedLang-V2/actions/workflows/ci.yml/badge.svg)](https://github.com/Jannxnn/SeedLang-V2/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json)

一个**可自举的脚本语言实现**：AST 解释器 + 字节码 VM + CLC（Seed → C）原生后端，
编译器本身也用 SeedLang 写（`selfhost/`），并且能收敛到逐字节不动点。

语法刻意贴近 JavaScript 语义（去掉了分号，空格与逗号都是可选分隔符），
所以熟悉 JS 的人基本可以直接读。

> **定位**：个人实验与学习向。读源码、跑示例、改着玩是预期用法；
> 不承诺工业编译器级别的正确性、性能或兼容性。下文所有「实验向」标记都按这个口径理解。

**版本** `2.0.0` · **协议** MIT · **主仓库** [github.com/Jannxnn/SeedLang-V2](https://github.com/Jannxnn/SeedLang-V2)

---

## 目录

- [这是什么](#这是什么)
- [快速开始](#快速开始)
- [语法速览](#语法速览)
- [编译后端](#编译后端)
- [自举（CLC）](#自举clc)
- [命令行速查](#命令行速查)
- [项目结构](#项目结构)
- [可用命令](#可用命令)
- [内置函数速查](#内置函数速查)
- [VS Code 扩展](#vs-code-扩展)
- [回归验证](#回归验证)
- [文档索引](#文档索引)
- [贡献与许可](#贡献与许可)

## 这是什么

**三条可用的执行路径**，语义尽量对齐，改语义时用 `npm run diff:engines` 交叉验证：

| 路径 | 入口 | 特点 |
|---|---|---|
| AST 解释器 | `node dist/cli.js file.seed` | 默认路径，内置函数最全 |
| 字节码 VM | 加 `--vm` | 纯 JS 实现；算术密集更快、数组密集更慢；**无文件 IO**（有意沙箱边界） |
| CLC 原生 | 加 `--compile-c` | 生成 C 再交本机 gcc/clang；自举链走这条 |

**适合拿来做什么**

- 🔧 **练编译器与前后端**：词法 / 语法 / AST / 代码生成 / 自举流水线都在仓库里，当课程设计或 side project 正好
- 🔗 **对照 JS 语义**：控制流与表达式模型刻意贴近 JavaScript，便于对照 ECMA 心智模型（边角差异以规范草稿为准）
- ⚡ **玩 CLI 代码生成**：`--compile` 出 JS、`--compile-c` 出 C；OpenMP / `--gpu` / `--cuda` / Win32 子系统等只是**实验开关**
- 🛡️ **附带玩具级工具**：REPL、格式化、Lint、简单调试、VS Code 语法包

**不要指望什么**

- 不是工业级语言或生产就绪工具链；Web / 游戏 / 嵌入式 / Agent 等场景「能真上线干活」没有承诺
- 仓库里出现的 OpenMP、GPU、CUDA、Win32 窗口、`bench/industry`（目录名历史遗留）等，只表示**有过实验代码或本地脚本**，不等于具备对应领域的可靠工程能力
- 内置函数是「解释器实际注册了什么」的盘点，不是与某标准库 1:1 对齐的承诺
- 两条 CLC 路径（种子 / TS）是两套独立设计，能力不完全一致，文中会标注差异

<details>
<summary>目录取舍备忘（拆 npm 包时的参考，与许可无关）</summary>

整仓 MIT，下表只是「对外叙事想收窄时」的迁移建议，**不是**要求把任何目录改成闭源：

| 取向 | 目录 / 产物 | 说明 |
|---|---|---|
| 叙事与维护优先 | `src/core/`、`src/cli/`（含 CLC）、`tools/clc/`、`selfhost/` | 自举与 `--compile-c` 的最小闭环 |
| 拆仓时可优先迁出 | `jit/`、`aot/`、`native/cpp/`、`ai/`、`python/`、`rust/`、`wasm/` | 与 CLC+自举故事弱相关，迁出可减少误读 |
| 拆仓前要盘点依赖 | `modules/`、`types/`、`errors/`、`async/`、`concurrent/`、`optimizer/`、`memory/`、`ffi/`、`debug/`、`safety/`、`sandbox/` | 多被 core / CLI 间接引用 |
| 公共 API | `src/index.ts`、`src/api.js` | 现为全家桶导出；收窄叙事时建议主推 parse / interpret / CLC |

</details>

## 快速开始

### 前置要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **≥ 22** | 与 `package.json` 的 `engines` 一致；CI 在 22 上验证 |
| npm | 随 Node 附带 | 依赖只有构建期与测试期工具 |
| C 编译器 | 可选 | 只在 `--compile-c` / 自举 / CLC 相关测试时需要 |
| AST DB / LSP 索引 | 需 Node **≥ 22.5** | 依赖内置 `node:sqlite`；低于此版本相关用例自动跳过，不影响主流程 |

C 编译器按 **`SEED_GCC` → `CC` → `GCC` → MinGW 常见路径 → PATH 上的 `gcc`/`clang`** 顺序解析
（见 `tools/resolve-gcc.js`）。MinGW 在 Windows 上通常不在 PATH，设 `SEED_GCC` 为完整路径最省事。

### 安装

```bash
git clone https://github.com/Jannxnn/SeedLang-V2.git
cd SeedLang-V2
npm install
npm run build
```

> **PowerShell 5.x**：不支持一行里的 `&&`，请分步执行上面四条命令。
> 克隆的是 fork 时，把 URL 换成自己仓库 Code → HTTPS 复制到的地址。

### Hello World

```seedlang
print("Hello World")
```

```bash
node dist/cli.js examples/hello/hello.seed
```

**输入 / 输出**：标准输出用 `print(...)`；读磁盘用 `readFile("路径")`，写磁盘用 `writeFile(path, text)`
（与规范 §8 一致，示例见 `examples/hello/io_read_file.seed`）。Node 宿主另有异步一行 `input(可选提示)`，
但 `async fn` 内部的 `await input` 仍受解释器异步体实现所限，**教程与可靠脚本优先用文件 IO**。

### 最小闭环

想「clone 下来能动两下」只需三步：安装 → 跑 `examples/hello/hello.seed` → `--compile` 出 JS 再 `node` 跑一次。
再往下试 `--compile-c`（需本机编译器），其余 CLI 开关当**选修实验**。

### REPL 与其它入口

```bash
npm run repl                                  # 交互模式
node dist/cli.js -e 'print(1 + 2)'            # 内联执行
node dist/cli.js examples/clc/test_clc.seed   # CLC 语料
node dist/cli.js --compile examples/clc/test_clc.seed -o demo.js
node dist/cli.js --compile-c examples/clc/physics_demo_clc.seed
```

## 语法速览

与 JavaScript 的主要差异：**无分号**；列表 / 参数可用**空格或逗号**分隔（逗号可选）。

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

// 数组 / 对象（空格或逗号分隔均可）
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

**宏（编译期）**：`macro name(params) { … }`，调用 `name!(args)`。宏体里**新引入**的绑定会重命名以避免撞名；
**形参**代入调用处的实参，可读写调用方变量（规范里称「部分卫生」）。详见 [规范 §7.4](docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md#74-macro-system)。

**`sleep(ms)` 是同步阻塞的**（优先 `Atomics.wait`，不可用时忙等），两条路径一致。
历史注记：它曾**两条路径都不阻塞**——解释器侧写成 `async`+`setTimeout` 而 AST 路径不 await，
VM 侧返回未被 await 的 Promise，`sleep(400)` 实测仅耗 7ms / 27ms，属静默失效；现已修复并有回归测试。

**`async fn` 体的执行时机**（解释器与 VM 已对齐）：调用即内联执行——身体同步跑到第一个真 `await` 才挂起，
之后由语句级驱动器续跑（镜像 VM 的 `OP.AWAIT` 模型）。`async fn` 内 `r = await <promise>` 绑定的是**解析后的真值**；
顶层裸 `await` 遇到 promise 值会**明确报错**（指引写 `async fn main() { ... }` 再 `main()`）。
await 暂只支持「值位置」（赋值右侧 / 声明值 / return 值 / 条件 / for-in），调用实参等更深位置与 Switch/Match 体内仍是同步语义。
详见 [docs/AI_QUICK_START.md](docs/AI_QUICK_START.md)。

> **未定义的全局名两条路径都会报错**：VM 从 AST 做编译期检查，报 `Undefined variable: <name>`，不再静默得到 `null`。
> 需要旧宽松行为可用 `new SeedLangVM({ strictUndefined: false })` 关闭检查。

完整语法规范见 [LANGUAGE_SPEC_REFACTOR_DRAFT.md](docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md)。

## 编译后端

### JavaScript 后端（`--compile` / `-c`，实验向）

将 `.seed` 编译为 `.js`，带 memoization、内联、minify 等**玩具级优化**，产物请勿默认当通用打包产物。

```bash
node dist/cli.js --compile app.seed -o app.js
node dist/cli.js --compile app.seed --minify
```

### C 后端（`--compile-c`，实验向）

将 `.seed` 编译为 `.c`，再由本机 gcc/clang 链接成可执行文件。内置一大段模板化 C 支撑库（体量 ≠ 工程质量）。
下列条目均为「代码里有过这条路」，**不**表示工业可用的内存模型、并行正确性或 GPU 栈：

| 开关 | 说明 |
|---|---|
| 引用计数 GC | 实验性自动释放策略，非并发安全承诺 |
| 编码压缩数组 | 若干紧凑表示的尝试，非通用高性能数据结构保证 |
| `--parallel`（OpenMP） | 可能在部分循环上插入 pragma，需自行验证语义与安全 |
| `--gpu`（OpenCL） | 演示向路径，覆盖有限算子 |
| `--cuda` | 只是 `cuda=true; gpu=true` 的开关，走 CLC 路径，依赖环境齐全时才值得一试 |
| `--compile-cu` | 独立的 CUDA codegen 路径，生成 `.cu` 需 nvcc；配套 `--cu-precision` / `--cu-kernel` / `--cu-out` / `--cu-window` |
| `--subsystem windows` | 小型 Win32 示例向窗口管线，非 GUI 框架 |

```bash
node dist/cli.js --compile-c app.seed
node dist/cli.js --compile-c app.seed --parallel
node dist/cli.js --compile-c app.seed --gpu
node dist/cli.js app.seed --compile-cu --cu-kernel my_kernel --cu-out out.cu
node dist/cli.js --compile-c win32_app.seed --subsystem windows
```

**已知限制（CLC 相对解释器的差距）**

- `match` 的**解构（数组/对象）、类型模式、标识符绑定**未实现；范围 / 或模式 / 守卫已实现
- 路径 C（TS CLC）把逻辑表达式推断为 `boolean`，`&&` / `||` 仍是布尔语义，未与种子的 JS 值语义同步
- 原生协程依赖 Windows Fiber
- 无 HTTP 宿主（`win32.*` / `gpu.*` 等内置是 CLC 自己的一套，不要与解释器侧混谈）

**CLC 基准 C 代码与本地编译**：`bench/compile_clc_bench.js` 会生成 `bench/seedlang/bench_clc.c`（默认带 OpenMP 友好的并行输出）。
若 shell 里没有 MinGW，直接打 `gcc` 会误报「未安装」——设 `SEED_GCC`（或 `CC`）为编译器完整路径，
或跑 `npm run compile:bench-clc`（按 `SEED_GCC` / `CC` / 常见 Windows 路径解析，退回 PATH，带 `-fopenmp`，可用 `SEED_OPENMP=0` 关闭）。

**热点优化（`src/jit`）是什么**：在 **AST / 中间表示**上做类型画像、常量折叠、SSA 等优化，并把热点结果缓存在 `Map` 里供解释执行使用；
**不会**生成机器码，也**不使用** `new Function` / `eval`。与常见引擎的「CPU JIT」不是同一概念，更接近**解释器上的分层优化**。
讨论「跑得快不快」时请明说用的是 `--compile-c` + 本机编译器还是解释器，避免统称「这个语言 JIT」。

## 自举（CLC）

编译器自己用 SeedLang 写，三条重建路径互为对照：

| 路径 | 命令 | 证明什么 |
|---|---|---|
| A · 签入编译器 | `node tools/clc-bootstrap-acceptance.js` | 签入的 `clc_cli.exe` 行为正确 |
| B · 从种子重建 | `npm run verify:clc-seed` | 用 `clc.seed` 重建编译器并通过行为验收 |
| C · TS CLC 编种子 | `npm run verify:clc-ts` | TypeScript CLC 能把完整种子编成可用编译器 |
| 不动点 | `npm run verify:clc-fixedpoint` | **零二进制依赖**：从源码重建，迭代到相邻两代逐字节相同 |

```bash
npm run verify:clc-seed                        # 路径 B，默认用签入 exe 当 stage0
npm run verify:clc-seed -- --stage0=source     # 强制从源码重建 stage0（干净检出也能过）
npm run verify:clc-fixedpoint -- --from-source # 不动点，CI 跑的是这条
npm run test:bootstrap                         # 自举烟测
```

> ⚠️ `npm run run:clc-seed` 用 `selfhost/clc/clc.seed` 生成 C，**它不是一个 CLI 编译器**：
> 输入/输出路径写死为 `selfhost/clc/clc_cli_full.{seed,c}`，会直接往仓库里写文件。
> 要做「用 clc.seed 重建编译器」的验收，请用 `npm run verify:clc-seed`（在临时目录里跑，不污染仓库）。

两条路径的 stage0 证明的东西不同：用签入 exe 只证明「exe 与种子编译器一致」，不证明「零二进制也能重建」。
当前状态与各路径的实测数字见 **[docs/BOOTSTRAP_STATUS.md](docs/BOOTSTRAP_STATUS.md)**。

## 命令行速查

完整解析见 `src/cli/cli_argv.ts`。

| 类别 | 开关 |
|---|---|
| 执行 | `--eval/-e`（内联）、`--vm`、`--watch/-w` |
| 检查 | `--ast`、`--ast-db`、`--tokens`、`--format`、`--lint`、`--stats` |
| JS 编译 | `--compile/-c`、`--js-cache`、`--source-map`、`--no-memo`、`--minify` |
| CLC | `--compile-c`、`--clc-cache`、`--clc-strict`、`--clc-require-native`、`--parallel` |
| GPU / CUDA | `--gpu`、`--cuda`、`--compile-cu`（+ `--cu-*`） |
| Win32 | `--subsystem windows` |
| 调试 | `--debug`、`--debugger`、`--verbose`、`--time` |
| Profiles | `--web`、`--agent`、`--game`、`--graphics`（实验向） |

## 项目结构

> 只是入口与并行线的粗览，目录会随实验变动，**以源码为准**。逐目录的「读代码从哪开始」见 [docs/ARCHITECTURE_MAP.md](docs/ARCHITECTURE_MAP.md)。

```
SeedLang-V2/
├── src/
│   ├── core/                     # 编译器核心（TS）
│   │   ├── lexer.ts              # 词法分析
│   │   ├── parser.ts             # 语法分析
│   │   ├── ast.ts                # AST 节点类型
│   │   ├── interpreter.ts        # 解释器（含全部内置函数注册）
│   │   ├── coroutine.ts          # 协程
│   │   ├── macro_expand.ts       # 宏展开
│   │   └── debugger.ts           # 调试器
│   ├── cli/                      # CLI 拆分模块：参数解析 / 运行模式 / REPL / 开发工具 /
│   │                             #   CLC 原生链接 / Win32 链接 / JS 编译器 / sourcemap
│   ├── cli.ts                    # CLI 入口（含 compileToC 等大函数）
│   ├── index.ts · api.js         # 库入口与聚合导出
│   ├── runtime/vm/               # 字节码 VM（纯 JS：vm.js + compiler/run_*/jit_*…）
│   └── jit/ aot/ async/ modules/ types/ errors/ safety/ sandbox/ native/ wasm/ …
├── tools/
│   ├── clc/                      # CLC 运行时头 sl_runtime.h（唯一来源）+ Win32 运行时
│   ├── tcc/                      # Tiny C Compiler 分发版
│   ├── resolve-gcc.js            # C 编译器解析（SEED_GCC → CC → GCC → MinGW → PATH）
│   └── seed-{doc,format,lint,pm}.js · seed-web-compile.js
├── selfhost/                     # CLC 自举（clc.seed 等）
├── docs/ · tests/ · bench/ · examples/ · editors/vscode/ · scripts/ · data/
├── dist/                         # tsc 输出，勿手动编辑
└── repl.js · package.json · tsconfig.json
```

## 可用命令

下表是最常用的部分，完整列表见 `package.json`（共 71 个脚本）。

| 命令 | 说明 |
|---|---|
| `npm run build` | TypeScript 编译 |
| `npm test` | 标准测试档（功能 + 集成） |
| `npm run start` / `npm run repl` / `npm run dev` | 运行 CLI / REPL / ts-node 开发模式 |
| `npm run lint:seed` | SeedLint 代码检查（另有 `:strict` / `:json`） |
| `npm run lsp` | LSP 服务器 |
| `npm run diff:engines` / `diff:engines:clc` | 解释器 / VM / CLC 语义差异对照（**改语义后必跑**） |
| `npm run verify:clc-feature` | CLC 新特性探针（重建编译器 vs 解释器） |
| `npm run verify:clc-fixedpoint` | 自举不动点（零二进制依赖） |
| `npm run verify:clc-seed` / `verify:clc-ts` | 路径 B / 路径 C 验收 |
| `npm run verify:clc-win32` | Win32 子系统验收（另有 `-ui` / `-api` / `-controls` / `-widgets`） |
| `npm run verify:vm-seed-builtins` | VM 内置函数种子专项 |
| `npm run verify:vm-compiler-seed` | VM 编译器种子专项 |
| `npm run verify:vm-core-seed` | VM core 层种子专项 |
| `npm run probe:interp-builtins` | 解释器内置函数探针 |
| `npm run test:bootstrap` | 自举烟测 |
| `npm run bench:parallel` | 多语言墙钟对照（玩具基准，勿当行业标准） |
| `npm run bench:game:ci` | 游戏向基准门禁（本地脚本，非云端工业 CI） |

## 内置函数速查

以下是**解释器侧**实际注册的内置名（约 180+ 个全局名，见 `src/core/interpreter.ts` 的 `setupBuiltins*` 系列），
按类别盘点**主干**，不是完整清单；覆盖度与边界行为随实验变化，**不要**假设与某标准库 1:1 对齐。

| 类别 | 函数 |
|---|---|
| **数学** | abs, floor, ceil, round, min, max, sqrt, pow, sin, cos, tan, log, exp, random, randomInt, clamp, sum, avg, inRange, PI, E |
| **字符串** | len, upper, lower, trim, split, join, replace, replaceAll, substring, charAt, codePointAt, fromCharCode, startsWith, endsWith, repeat, indexOf, lastIndexOf, includes, padStart, padEnd, format, capitalize, camelCase, kebabCase, snakeCase, template, truncate |
| **数组** | len, push, pop, shift, unshift, slice, concat, reverse, sort, sortBy, indexOf, findIndex, map, filter, reduce, find, every, some, flat, flattenDeep, fill, unique, zip, unzip, chunk, groupBy, first, last, take, drop, count, difference, intersection, union, without |
| **对象** | keys, values, entries, fromEntries, merge, has, hasPath, getPath, setPath, pick, omit, invert, isEmpty, deepEqual, deepClone, deepMerge |
| **类型** | type, typeof, instanceof, toInt, toFloat, toString, toBool, parseInt, parseFloat, isNaN, isFinite, isMap, isArray, isObject, isFunction, isString, isNumber, isNil |
| **文件** | readFile, writeFile, readFileBytes, writeFileBytes, exists, isFile, isDir, listDir, mkdir, remove |
| **时间** | time, timestamp, date, dateFormat, sleep（**同步阻塞**，见上文） |
| **JSON** | jsonParse, jsonStringify |
| **正则** | regexMatch, regexTest, regexReplace, regexSplit |
| **网络** | httpGet, httpPost, fetch, jsonRequest（`setupNetworkBuiltins`；CLC 原生侧无 HTTP 宿主） |
| **AI / LLM** | llmChat, llmChatStream（`setupAiBuiltins`） |
| **数据库** | dbSet, dbGet, dbDelete, dbKeys, dbHas, dbClear（`setupDatabaseBuiltins`） |
| **矩阵** | matAdd, matSub, matScale, matTranspose, matmul, matZeros, matIdentity, matDet |
| **能力前门** | `cap(name, ...)` — 宿主注入能力的同步前门，标准名见 [`src/core/capabilities.ts`](src/core/capabilities.ts)（`fs.read` / `fs.write` / `process.exec` / `net.http` / `llm.chat` / `tool.*`）；返回 Promise 的 handler 会报错 |
| **命名空间对象** | `coroutine`、`scheduler`、`ast`、`gui`、`color`、`vector`、`Promise`（含 resolve / reject / all / race） |
| **其它工具** | forEach, str, num, input, range, rangeRev, get, setProp, copy, contains, clone, tap, pipe, compose, memoize, debounce, throttle, retry, timeout, env, getEnv, setEnv, exit, args, once, after, before, negate, constant, times, mapSet/mapGet/mapHas/mapDelete/mapKeys/mapValues/mapEntries/mapSize/mapClear, setAdd/setHas/setDelete/setSize/setToArray/setClear, toBinary, toOctal, toHex, parseBase, formatBase |
| **并行** | **解释器侧无 `parallel` 模块**；`import parallel as p` 的 `p.map` / `p.filter` / `p.all` / `p.any` / `p.race` / `p.spawn` 是 **VM 侧**实现（`src/runtime/vm/modules/parallel.js`）。`p.reduce(arr init fn)` 与全局 `reduce(arr init fn)` 顺序一致（本语言是**数组、初值、函数**，与 JS 的 `arr.reduce(fn, init)` 不同） |

`--vm` 路径的内置集更窄：**无文件 IO**（有意沙箱边界）；`date` / `clamp` / `has` / `isMap` / `replaceAll` 已补齐。
实测特性与边界见 [docs/VM_CHARACTERISTICS.md](docs/VM_CHARACTERISTICS.md)。

## VS Code 扩展

源码在 [`editors/vscode/`](editors/vscode/README.md)，功能包括语法高亮、代码片段、语言配置，以及 Run / Compile / Format / Lint 命令。

```bash
cd editors/vscode
npm install
npm run compile
# 然后在 VS Code 里按 F5 启动调试
```

## 回归验证

改动 **编译器核心**（`src/core/`）、**CLC / CLI 编译路径**（`src/cli/`、`src/cli/clc_*.ts`）
或**自举相关**后，建议依次跑：

```bash
node tests/test-suite.js --standard   # 标准测试（与 npm test 相同）
node tests/test-suite.js --full       # 完整测试，含性能/压力与 C 后端
npm run test:bootstrap                # 自举烟测（若触及 selfhost）
npm run verify:clc-feature            # CLC 新特性探针（若给 CLC 加了语言特性）
npm run diff:engines -- --clc         # 三端语义对照
node bench/run.js                     # 本地墙钟对照（读法见下）
```

### 性能基准读法（诚实口径）

- `bench/run.js` 等多处通过 **`execSync` 子进程墙钟**测量整段命令（生成、编译、执行可能都在一次计时里），读数前要分清测的是哪一段
- 走 **C 后端**的对照流程一般是「`--compile-c` 生成 C → gcc/clang 编译 → 运行原生可执行文件」。与 CPython / Node 直跑对比时，结果混有**编译器优化级别**、**libc 与宿主环境**以及**生成 C 的质量**；
  不宜把整个加速比表述成「SeedLang 语言单独的胜利」，更准确是「当前工具链 + 生成代码」相对某基线的墙钟
- 细粒度分解、消融与自查口径见 [docs/PERFORMANCE_VERIFICATION_CHECKLIST.md](docs/PERFORMANCE_VERIFICATION_CHECKLIST.md)

### CI

`.github/workflows/ci.yml`：push 到 `main` 与每个 PR 自动跑 `npm ci` → `build` → quick / standard 测试 → `SeedLint`；
另一个 job 安装 C 编译器后跑 full 测试并启用 CLC 语料交叉验证（只检查 Git 跟踪的 `.seed` 文件）。
纯净环境缺编译器时，相关测试会带原因码跳过，汇总里单列。

其中 **`Published Package Usability`** 按**真实用户方式**验证「快速开始」的命令：`npm pack` → 安装到临时目录 →
通过 bin 执行 `seedlang <file>` / `--vm` / `--compile`，并确认产物可运行。
补这一环的原因：此前所有测试都用 `node <repo>/dist/cli.js` 这种**开发者用法**，绕开了打包/安装环节，
导致「发布包缺文件 → 任意命令崩溃」这类缺陷长期存在。

## 文档索引

| 文档 | 说明 |
|---|---|
| [docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md](docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md) | 语言规范草稿（权威） |
| [docs/ARCHITECTURE_MAP.md](docs/ARCHITECTURE_MAP.md) | 仓库与主链地图，「读代码从哪开始」 |
| [docs/AI_QUICK_START.md](docs/AI_QUICK_START.md) | Hello World、`print`、常用语法速查 |
| [docs/AI_PROMPT.md](docs/AI_PROMPT.md) | 给模型用的 SeedLang 语法与约定 |
| [docs/SYNTAX_MENTAL_MODEL.md](docs/SYNTAX_MENTAL_MODEL.md) | 为何有人觉得语法「杂」、推荐单一写法与对外口径 |
| [docs/VM_CHARACTERISTICS.md](docs/VM_CHARACTERISTICS.md) | `--vm` 实测特性与边界 |
| [docs/BOOTSTRAP_STATUS.md](docs/BOOTSTRAP_STATUS.md) | 自举链路当前实测状态 |
| [docs/CLC_CODEGEN_FIXES.md](docs/CLC_CODEGEN_FIXES.md) | CLC 代码生成的已知缺陷与修复记录 |
| [docs/CLC_CLASS_STATUS.md](docs/CLC_CLASS_STATUS.md) | CLC `class` 支持范围 |
| [docs/PERFORMANCE_VERIFICATION_CHECKLIST.md](docs/PERFORMANCE_VERIFICATION_CHECKLIST.md) | 性能结论的自查口径 |
| [examples/README.md](examples/README.md) · [bench/experiments/README.md](bench/experiments/README.md) · [bench/game/README.md](bench/game/README.md) · [editors/vscode/README.md](editors/vscode/README.md) | 各子目录的说明 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |

## 贡献与许可

MIT 开源，学习与实验向；欢迎 **Issue / PR**（默认预期是玩具质量，请自行把握投入）。

- [CONTRIBUTING.md](CONTRIBUTING.md) — 开发环境、提交流程、提交信息规范
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — 社区行为准则
- [SECURITY.md](SECURITY.md) — 漏洞报告与支持版本
- [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) — 第三方素材（CC0 贴图等）的来源与许可

源码与文档均在 [`LICENSE`](LICENSE)（MIT）下开放使用、修改与分发。
