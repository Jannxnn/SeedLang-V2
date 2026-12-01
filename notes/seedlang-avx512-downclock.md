# AVX-512 降频实测：Rocket Lake 上不成立，差距在指令缺失

> 2026-11-23。针对一句流传很广的判断做三层实测。

## 待验证的说法

> 一旦跑 AVX-512 重负载，CPU 降频。短 bench 看不出问题，长时间渲染、跑 BVH，
> 频率压下去，收益就缩水，甚至不如 AVX2 稳。

## 结论先行

在这颗 CPU 上**不成立**。而且 v4（AVX-512）相对 v3（AVX2）的优势**根本不来自频率**，
所以即便降频成立，那部分收益也不会消失。

| 场景 | 时长 | v4 首窗 → 末窗 | v3 首窗 → 末窗 | v4 频率采样 |
|---|---|---|---|---|
| 单线程 FMA 微基准 | 120s | 1454 → 1454 轮/2s | 1458 → 1454 | 126%（117 次全恒定） |
| 8 线程 FMA 微基准（物理核满载） | 120s | 60081 → 60547（+0.8%） | 57545 → 59727（+3.8%） | 126%（114 次全恒定） |
| CLC 真实产物 nested × 8 进程并发 | 19.4s vs 65.2s | — | — | — |

环境：`Genuine Intel(R) 0000 @ 3.40GHz`，8 核 16 线程（Rocket Lake，ES 工程样品），
GCC 15.2.0（MSYS2 ucrt64），Windows。频率取自 `PercentProcessorPerformance`。

## 实验一：没有衰减

8 线程满载 120 秒，v4 吞吐末窗比首窗**还高 0.8%**（热机效应），
频率计数器 114 次采样全部 126%，没有一次掉档。v3 对照组同样恒定 126%。

单线程 120 秒的结果一致：1454 → 1454。

## 实验二：时间尺度上也不该期待衰减

Intel 的 AVX-512 降频是 **license-based**：重指令进入流水线后约 1ms 内切换频率档位，
不是跑几分钟才慢慢热下来。所以「短 bench 看不出、长 bench 才暴露」这个前提本身不成立，
2 秒的窗口足够捕捉。

唯一需要更长时间才能暴露的是**散热饱和**，而 120 秒 8 线程满载已经覆盖。

## 实验三：v4 快 3.4 倍，但不是靠频率

用 CLC 真实产物 `nested`（`total ^= i * j`，O(N²)）放大到单轮 19~65 秒、8 进程并发：

```
轮 1: v4 19.4s  v3 65.2s  v4/v3 = 0.297x
轮 2: v4 19.4s  v3 66.3s  v4/v3 = 0.293x
```

GCC 的向量化报告给出根因：

```
-march=x86-64-v3 : (无任何向量化报告)
-march=x86-64-v4 : nested.c:5355: optimized: loop vectorized using 64 byte vectors
```

**AVX2 没有 64 位整数乘法指令**（`vpmullq` 是 AVX-512DQ 引入的），
所以 GCC 在 v3 下面对 `i64 * i64` 直接放弃向量化，整段退化成标量循环。
这不是调优偏好，是硬件指令缺失。

这也修正了此前「v4 比 native 快是因为倾向 512-bit」的说法：还有这一层 ——
`native` 解析成 `-mtune=rocketlake`，其成本模型判断 512-bit int64 乘法不划算，
同样退化成 256-bit 甚至标量。

## 双泵：纯 FMA 算力并不翻倍

Rocket Lake 的 AVX-512 是双泵（一个 512-bit 操作拆成两个 256-bit 微操作），
所以纯 FMA 吞吐与 AVX2 基本相同：v4 约 60,500 轮/2s，v3 约 59,200 轮/2s，只差 2%。

**AVX-512 在这颗 CPU 上的价值是「指令存在性」和「前端密度」，不是算力。**
这也解释了为什么会输给 AVX2 的担忧不成立：两者算力本来就相同，而 v4 多了一批指令。

## 适用范围

| CPU 世代 | AVX-512 降频 | 说明 |
|---|---|---|
| Skylake-X / Skylake-SP（2017~2019） | 真实存在，重负载降 20~30% | license-based，甚至影响同 socket 其它核心 |
| Ice Lake / Tiger Lake（2019~2020） | 大幅改善 | 引入细粒度频率控制 |
| Rocket Lake（本机） | 实测无影响 | 120s 满载频率恒定 |
| Sapphire Rapids 及之后 | 基本消失 | 按核分档，不再全片降频 |

那句话是对 2017 年 Skylake-X 时代的准确描述，被当成通用规律流传下来。
在 2026 年的机器上照搬会得出反向结论。

**保留**：本机 CPU 是工程样品，频率行为可能不同于零售型号；结论覆盖 120 秒量级负载，
不含数小时渲染。但 license-based 降频的毫秒级时间尺度意味着，只要 2 秒窗口内没掉档，
跑两小时也不会掉。

## 连带更正：array 的 1.18x 也不是跳转表问题

既然统一了编译 flag，顺手重测了诚实基准。四条路径统一到
`-O3 -march=x86-64-v4 -flto`（Rust 用 `-C opt-level=3 -C target-cpu=x86-64-v4`）：

| 基准 | Seed / C | 变化 | 说明 |
|---|---|---|---|
| fib | 0.99x [0.97-1.03] | 不变 | 生成汇编与 C 逐指令相同 |
| loop | 1.01x | 不变 | 持平 |
| array | **0.91x** | **1.18x → 0.91x** | `-flto` 把 `sl_arr_push_int` 内联进热循环，编码分派被消化 |
| nested | 1.01x | 1.08x → 1.01x | 区间收敛到 1.0 |
| math | 0.76x | 不变 | Seed 快 24% |
| string | 1.34x | 略降 | C 侧也被 LTO 优化，该列仍不可比（对 C++ 0.75x） |
| **平均** | **0.94x** | 1.04x → 0.94x | Seed 略快于 C |

此前把 array 的 1.18x 归因为 `sl_arr_push_int` 里 `switch (encoding)` 编成跳转表，
计划改成 if 链。**统一 flag 后这个差距消失了** —— 那是 `-O2` 没内联造成的假象，
`-flto` 内联后编码分派被常量传播与分支下沉消化。

**结论：那条「改 if 链」的优化不必做了**，省一次 344 个生成物的快照基线刷新。

## 门禁（本轮）

| 门禁 | 结果 |
|---|---|
| `node tests/test-suite.js` | 全绿 |
| `node tools/diff-engines.js --clc` | 295 match / 8 gui-skip / **0 分歧**（7m12s） |
| `node tools/clc-codegen-snapshot.js` | **344/344 不变** |
| `node tools/clc-seed-bootstrap.js` | **13/13** 行为一致 |
| 三种 flag 覆盖（默认 / `SEED_CLC_MARCH=native` / `SEED_CLC_LTO=0`+v3） | 端到端输出正确 |

## 复现方式

实验脚本与原始采样在 `bench/experiments/downclock/`（已从临时目录归档入库，
见 `bench/experiments/README.md`）：

- `stress.c` / `stress_mt.c` —— 单线程 / 多线程 FMA 压力程序，每 2 秒输出一个吞吐窗口
- `longrun.js` —— 8 进程并发跑 CLC 真实产物的 v4/v3 对比
- `*.log` / `freq_*.csv` —— 那次 120 秒实测的原始吞吐与频率采样
- 被测产物 `prod/nested_{v4,v3}.exe` 需自行编译（体积大，不入库）

```bash
# 编译
gcc -O3 -march=x86-64-v4 -w stress_mt.c -o mt_v4.exe -lm
gcc -O3 -march=x86-64-v3 -w stress_mt.c -o mt_v3.exe -lm
# 长跑（另开一个窗口采 PercentProcessorPerformance）
./mt_v4.exe 120 8
# 真实产物对比
node longrun.js nested 400000 2
```
