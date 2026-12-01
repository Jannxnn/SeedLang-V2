# SeedLang vs C/C++/Rust 性能实测（2026-11-23）

## 结论先行

> ⚠️ **本节数字来自 `bench/run.js`，负载全被编译器常量折叠，不能用于判断代码生成质量。**
> 见文末《更正》。现行结论（四条路径统一 `-O3 -march=x86-64-v4 -flto`）：
> Seed-CLC 对 C 平均 **0.94x**，即略快于 C。

同一条 CLC → C → gcc -O2 编译链上，SeedLang **平均比 C/C++/Rust 慢 1.4 倍**。
拆开看差异极大：
- **数值计算 / 递归 / 循环 / 数组：基本追平原生（1.0–1.3x）**，`fib` 甚至比 Rust 快（362ms vs 422ms）。
- **字符串是唯一大短板：慢 2.2–3.3x**（引用计数 + 追加开销）。
- 自举编译器 Seed-Self 平均 **1.1x**，比 TS 版 CLC 还快一点。

脚本语言对照：Seed-VM 比 JS-V8 慢 2.4x、比 Python 快约 1.15x（0.87x 的倒数口径见原文）。
注意 Seed-VM loop 只用 10M 次迭代（其他是 100M），loop 项不可直接横比。

## 数据（bench/run.js，3 轮中位数，单位 ms，越低越好）

| 基准 | C | C++ | Rust | Seed-CLC | Seed-Self | JS-V8 | Seed-VM* | Python |
|---|---|---|---|---|---|---|---|---|
| fib | 244 | 298 | 422 | 362 | 215 | 492 | 756 | 2178 |
| loop | 201 | 189 | 193 | 236 | 180 | 470 | 782(10M) | 10334 |
| array | 185 | 198 | 219 | 193 | 190 | 345 | 742 | 881 |
| nested | 258 | 207 | 188 | 243 | 201 | 343 | 758 | 768 |
| string | 199 | 174 | 258 | **578** | 592 | 329 | 873 | 857 |
| math | 179 | 207 | 194 | 213 | 171 | 330 | 1091 | 946 |

比率（Seed-CLC / 原生，越低越接近原生）：
- fib: C 1.5x / C++ 1.2x / Rust **0.86x**（Seed 更快）
- loop: C 1.2x / C++ 1.2x / Rust 1.2x
- array: C 1.0x / C++ 0.98x / Rust 0.88x
- nested: C 0.94x / C++ 1.2x / Rust 1.3x
- string: C **2.9x** / C++ **3.3x** / Rust **2.2x**
- math: C 1.2x / C++ 1.0x / Rust 1.1x

官方汇总：`Seed-CLC vs native (C/C++/Rust) Average ratio 1.4x`；
`Seed-Self vs native 1.1x`；`Seed-VM/JS-V8 2.4x`。

复现：`node bench/run.js`（约 3 分钟）。算法对齐已核对：C/Rust/Seed 都是 `fib(35)` 朴素递归、
1 亿次 `total += i`，不是拿不同工作量比。fib 走 `--no-memo`，避免 CLC 自动记忆化扭曲结果。

## 为什么是这个数

CLC 不是解释器路径，它把 Seed 源码生成 C 再交给 gcc -O2。所以计算密集型代码和手写 C
**同源**，能追平是预期内的。1.4x 的差距来自运行时封装：
- 数组访问生成 `sl_arr_get_dbl` / `sl_arr_set_int` / `sl_arr_ensure`（边界检查 + 可能的扩容）。
- 数值统一装箱成 `double` / `long long`，整数优化机会比原生少。
- 字符串走引用计数 + `sl_str_append`，多次追加导致 string 项 3x。

## 实时渲染场景的推论

渲染 demo (`scratch/realtime_render.seed`) 走的是同一条 CLC 链，生成 C 里：
- `win32.setPixel` 被内联成 `sl_win32_fb_pixels[y*w+x] = color`，**直接写内存帧缓冲**，
  不是逐点 GDI 调用；`present()` 一次性 blt 到窗口。
- 热路径额外开销 = 4 次边界检查 + `double → int` 转换 + 写帧缓冲。
- 实测：150 帧总墙钟 1.1s，其中 3 次 PPM 导出约 0.9s，纯渲染循环约 0.2s ≈ 1.3ms/帧
  （`perfMillis` 毫秒精度，单帧 0.22ms 的数字仅作数量级参考）。

因此渲染场景的语言开销预计同样落在 1.0–1.5x 原生量级，且瓶颈更可能在填充率（软件光栅）
而非语言本身。**局限**：项目里 `README` 提到的 `bench/particle_bench_win32/` 目录实际不存在，
没有渲染专项的 C++/Rust 同算法对照，上述是编译链同源 + 生成 C 架构的推论，不是渲染专项实测。

## 复测（2026-11-23，StringBuilder 两轮强化后）

`node bench/run.js`，3 轮中位数。两次完整运行（第一次 Rust 编译偶发失败、第二次含 Rust）
结论一致：**Seed-CLC vs native 平均 1.0x，已到持平量级**。

第二次完整运行（推荐引用这一组，Rust 列完整）：

| 基准 | C | C++ | Rust | Seed-CLC | Seed/C | Seed/C++ | Seed/Rust |
|---|---|---|---|---|---|---|---|
| fib | 154 | 188 | 167 | 204 | 1.3x | 1.1x | 1.2x |
| loop | 141 | 157 | 141 | 142 | 1.0x | 0.91x | 1.0x |
| array | 157 | 186 | 177 | 156 | 0.99x | 0.84x | 0.88x |
| nested | 153 | 169 | 146 | 173 | 1.1x | 1.0x | 1.2x |
| string | 136 | 133 | 145 | 134 | **0.99x** | **1.0x** | **0.93x** |
| math | 166 | 137 | 140 | 148 | 0.89x | 1.1x | 1.1x |

官方汇总：`Seed-CLC vs native Average ratio 1.0x`；`Seed-Self 1.0x`；
`Seed-VM / JS-V8 2.3x`；`Seed-VM / Python 0.85x`。

**关键变化是 string**：上一轮 578ms、对 C/C++/Rust 为 2.9x/3.3x/2.2x；
本轮 134ms、0.99x/1.0x/0.93x。绝对毫秒会随机器负载整体漂移，**看比率**：
StringBuilder 修好后，字符串已从"明确短板"变成与原生持平。

注意：第一次运行（07:54）机器负载较高，C 的 string 为 399ms、Seed-CLC 335ms，
但汇总仍是 0.99x；第二次（08:04）整体快一倍，比率仍 1.0x。两次独立运行互相印证。

复现：`node bench/run.js`（本次约 2m47s~4m44s）。Rust 偶发 `unused imports` 告警导致
编译被 harness 判失败（手动 `rustc` 同命令可过），重跑即可；不影响 C/C++/Seed 的比率。

## 更正（2026-11-23 晚）：上面这张表不能用来判断代码生成

上表来自 `bench/run.js`，而它的六项负载**全是编译期常量**，`gcc -O2` 会整段折叠；
剩下的耗时里约 **52ms 是 Windows 进程启动**（空程序实测 min 51.6ms）。
证据：直接跑 `bench_c.exe` 的六项都是 51~67ms；`nested` 外层循环 400 次与 6400 次耗时相同（56ms）。

因此这张表的比率主要由启动开销与噪声决定，**不能**作为"追平/落后"的依据。
真实计算对比见 `notes/seedlang-honest-benchmark.md`（`node bench/honest/run.js`）：

| 基准 | Seed-CLC / C | 说明 |
|---|---|---|
| fib | **0.99x [0.95-1.03]** | 生成汇编与 C 参考**逐指令相同**（275 条），无可追空间 |
| nested | 1.08x [1.00-1.13] | 四种循环形状消融差 4% 以内，区间跨 1.0 |
| loop | 1.01x | 持平 |
| array | **1.18x [1.10-1.32]** | 唯一真实差距：`push` 的 `switch` 编成跳转表，每元素一次间接分支 |
| math | 0.70x | Seed 更快 |
| string | 1.40x | C 侧被 gcc 优化成 memset，该列不可比（对 C++ 0.90x） |

**结论修正**：Seed-CLC 与 C/C++ 在同一量级这一定性仍成立（对 C 平均 1.04x），
但"fib 1.3x / nested 1.1x 还差一点"是测量假象——fib 的生成物与 C 逐指令相同，
实测 0.99x；nested 的区间也跨过 1.0。

方法上也有两处修正（否则上面这些数字仍不可信）：单进程内重复 K 次摊薄启动抖动
（`BENCH_REPS`），比率改成"每轮配对的中位数 + 区间"而不是"各自最小值再相除"。

### 第二次更正（2026-11-23 深夜）：flag 没统一，上表仍有偏差

上面那张表里四条路径都用 `-O2`，而生产 CLC 路径是 `-O3 -march=x86-64-v4 -flto`。
统一之后（`bench/honest/run.js` 默认已是最高档）：

| 基准 | Seed / C | 变化 | 说明 |
|---|---|---|---|
| fib | 0.99x [0.97-1.03] | 不变 | 生成汇编与 C 逐指令相同 |
| loop | 1.01x | 不变 | 持平 |
| array | **0.91x** | **1.18x → 0.91x** | `-flto` 把 `sl_arr_push_int` 内联进热循环，编码分派被消化 |
| nested | 1.01x | 1.08x → 1.01x | 区间收敛到 1.0 |
| math | 0.76x | 不变 | Seed 快 24% |
| string | 1.34x | 略降 | C 侧也被 LTO 优化，该列仍不可比（对 C++ 0.75x） |
| **平均** | **0.94x** | 1.04x → 0.94x | Seed 略快于 C |

**关键更正：array 的 1.18x 不是「跳转表」的真差距，而是 `-O2` 没内联造成的。**
原计划的「把 `switch(encoding)` 改成 if 链」不必做了。

编译器侧还有一批 flag 收益没进这张表（`-march` 档位、`-flto`、clang 对比），
见 `notes/seedlang-compiler-flag-tuning.md`。

## 选型建议

- 数值密集 / 算法原型：CLC 路径够用，追平原生，开发速度快。
- 字符串密集处理：两轮 StringBuilder 强化后对 C++ 0.90x、对 Rust 1.16x，不再是要规避的短板
  （对 C 的 1.40x 不算数——C 的写法被 gcc 转成了 memset）。
- 交互式实时渲染：软件光栅下 400×300 线框 1ms 级，可用；但要 GPU 级效果别指望，
  `--gpu`/`--cuda` 是演示向路径。
- 需要严格追平 C++/Rust 的热路径：可在 CLC 里定位到热点手写 C 替换（生成 C 可读），
  这是这个语言"能生成 C"带来的退路。
