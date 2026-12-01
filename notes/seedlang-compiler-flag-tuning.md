# CLC 编译器 flag 实测：`-march` 档位与 `-flto`（2026-11-23）

## 结论先行

1. **GCC 默认档位 `-march=x86-64` 只有 SSE2，比开向量化慢近一倍**（nested 1.951x、loop 1.792x）。不显式指定等于白扔一半性能。
2. **`-march=x86-64-v4` 比 `-march=native` 快 23%~26%**（nested 0.770x、loop 0.740x，7 轮配对）。这是反直觉的，原因见下。
3. **`-flto` 在 array 基准上稳定快 20%**（0.805x，7 轮 0.76~0.85）。
4. 组合 `-O3 -march=x86-64-v4 -flto` 相对原生产配置 `-O3 -march=native`，**六项中位 0.908x（快 9.2%）**。
5. `-fipa-pta` / `-fno-plt` / `--param large-function-*` / `-Ofast` 全部无效或不可用（见下）。

## 环境

| 项 | 值 |
|---|---|
| CPU | Genuine Intel(R) 0000 @ 3.40GHz，8 核（Rocket Lake） |
| GCC | 15.2.0（MSYS2 ucrt64，`C:\msys64\ucrt64\bin\gcc.exe`） |
| `-march=native` 解析 | `-march=rocketlake -mtune=rocketlake`，`-mavx512f [enabled]` |

## 实测一：`-march` 档位

基准 = `-O3 -march=native`，3 轮配对中位数，数值越小越快。

| 档位 | nested | loop | array |
|---|---|---|---|
| `x86-64`（GCC 默认） | 1.951 | 1.792 | 0.973 |
| `x86-64-v2` | 1.858 | 1.793 | 0.972 |
| `x86-64-v3`（AVX2） | 1.908 | 0.961 | 0.946 |
| `x86-64-v4`（AVX-512） | **0.776** | **0.722** | 0.981 |
| `native` | 1.000 | 1.000 | 1.000 |

7 轮复测 v4 vs native：

- loop：native 148.3ms → v4 109.7ms，ratio **0.740x** `[0.70-0.91]`
- nested：native 142.8ms → v4 111.6ms，ratio **0.770x** `[0.73-0.80]`

### 为什么 v4 比 native 快

Rocket Lake 的 AVX-512 由两个 256-bit 单元双泵实现。GCC 的 `-mtune=rocketlake` 因此倾向发射
256-bit 向量；而 `-march=x86-64-v4` 走通用调度模型、倾向 512-bit，在这两处热循环上更划算。

**GCC 对这颗 CPU 的专属调优是帮倒忙的。** 这一点也说明「`native` 一定最优」的假设不成立。

物证：用新 flag 编译的 `nested` 产物含 8 处 `zmm` 寄存器引用，旧的 `-march=native` 产物 **0 处**。

## 实测二：其它 flag

基准 = `-O3 -march=native`，3 轮。

| flag | fib | nested | loop | array | math |
|---|---|---|---|---|---|
| `-flto` | 0.988 | 1.010 | 1.005 | **0.792** | 1.011 |
| `-Ofast` | 0.990 | 0.997 | 1.020 | 1.018 | **0.727** |
| `-fno-plt` | 0.999 | 1.001 | 0.971 | 1.054 | 1.030 |
| `-fipa-pta` | 1.000 | 1.005 | 1.014 | 1.024 | 1.022 |
| `--param large-function-*` | 1.001 | 1.075 | 1.002 | 1.041 | 1.087 |
| `-O2`（vs `-O3`） | 1.096 | 1.928 | 2.068 | 1.000 | 1.007 |
| `-O2 -march=native` | 1.090 | 1.042 | 1.973 | 1.018 | 1.017 |

判读：

- **`-flto` 唯一有实质收益的是 array（0.792x）**，7 轮复测中位 0.805x，样本 `0.830 / 0.781 / 0.805 / 0.848 / 0.762 / 0.822 / 0.779`。
  CLC 是单文件生成，收益不来自跨编译单元，而是 LTO 放宽了内联阈值，把
  `sl_arr_get` / `sl_arr_push_int` 的编码分派压进了热循环。
- **`-Ofast` 只在 math 上快 27%，但会改浮点语义**（不保 NaN/Inf、允许重排），对语言实现**不可用**。
- **`-fipa-pta` / `-fno-plt` / `--param` 全部落在 ±5% 噪声内**，无收益。
  （注：`--param large-function-insns` 那组本来是用来验证「巨型 main 拖累优化」的假设，实测否定了这个假设。）

## 实测三：综合收益

基准 = 原生产配置 `-O3 -march=native`。

| 项 | `-O3 -march=x86-64-v4 -flto` | `-O3 -march=x86-64-v3 -flto` |
|---|---|---|
| fib | 1.023 | 1.004 |
| loop | **0.756** | 1.121 |
| array | **0.808** | 0.833 |
| nested | **0.839** | 1.880 |
| string | 0.976 | 1.002 |
| math | 1.002 | 1.000 |
| **中位** | **0.908** | 1.003 |

`v3`（AVX2 兼容档）在 nested 上慢 88%（1.880x）—— 这套代码的性能有一半压在 AVX-512 上。

端到端验证（`nested.seed` 走完整 CLI 原生编译）：

```
旧 (-O3 -march=native):  146.4ms
新 (-O3 -march=x86-64-v4 -flto): 118.2ms   比值 0.810x
输出一致: 873963408
```

## 落地改动

文件：`src/cli/cli_clc_native.ts`

新增三个函数：

- `hostHasAvx512(gccExe, env)` —— 跑一次 `gcc -march=native -Q --help=target`，
  检查 `-mavx512f [enabled]`。失败即视为不支持。
- `resolveClcMarchFlag(gccExe, env)` —— 返回 `-march=x86-64-v4` 或 `-march=native`。
  按进程缓存。`process.arch !== 'x64'` 时直接用 `native`。
- `resolveClcOptFlags(gccExe, env)` —— 组装 `-O3` + march + `-flto`。

两处候选（`gcc-O3+cuda`、`gcc-O3`）从硬编码 `['-O3', '-march=native', ...]`
改为 `[...resolveClcOptFlags(gccExe, gccEnv), ...]`。

### 为什么不能无条件写死 v4

AVX-512 指令在不支持的 CPU 上是**非法指令（SIGILL 崩溃）**，不是降速。
所以先探测编译机能力再选档位，不支持就退回 `native`。

注意：这假设「编译机 ≈ 运行机」。把 exe 拷到异构机器仍需手动降档。

### 覆盖开关

| 环境变量 | 作用 |
|---|---|
| `SEED_CLC_MARCH=x86-64-v3` | 强制指定档位 |
| `SEED_CLC_MARCH=none` | 不加 `-march`（回到 GCC 默认） |
| `SEED_CLC_LTO=0` | 关闭 `-flto`（排查 setjmp/longjmp 稳定性时用） |

## 实测四：GCC vs LLVM（clang 21.1.8）

同一份 CLC 生成的 C，同为 `-O3 -march=x86-64-v4`。基准 = gcc，5 轮配对中位数。

| 项 | gcc（+lto） | clang | clang + lto |
|---|---|---|---|
| fib | 1251ms | **0.577x** | 0.596x |
| loop | 119ms | 0.990x | 1.074x |
| array | 237ms | 0.985x | 0.923x |
| nested | 120ms | 1.100x | 1.127x |
| string | 77ms | 0.959x | 1.036x |
| math | 128ms | 0.994x | 1.000x |
| **中位** | 1.000x | **0.988x** | 1.018x |

判读：

1. **整体几乎平手**（clang 中位快 1.2%，在噪声边缘）。除 fib 外两项各有胜负：clang 在 string 快 4%，
   在 nested 慢 10%。
2. **fib 上 clang 快 42%，这是结构性差异，不是噪声。** 4 个变体两两隔离（5 轮）：
   `gcc v4` 1311ms、`gcc v4+lto` 1253ms、`clang v4` 683ms、`clang v4+lto` 670ms，输出完全一致。
3. **`-flto` 只对 GCC 有效。** clang 加 lto 后整体从 0.988 退化到 1.018（loop +7.4%、nested +12.7%）。

### fib 差异的根因（反汇编证据）

| | 函数体指令数 | 栈帧 | 形态 |
|---|---|---|---|
| GCC | **324** | 232 字节 | 把 `fib(n-1) + fib(n-2)` **树展开**成直线代码 |
| clang | **25** | 40 字节 | 把右分支**线性化**成累加器循环，每次只递归一次 |

GCC 的树展开本身是有益的（`--param max-inline-insns-recursive-auto=0` 关掉展开后，
`sl_fib` 变 36 条指令，但单次耗时从 0.54s 涨到 0.95s）。问题是它展开得**还不够聪明**：
324 条指令、232 字节栈帧，I-cache 压力大。clang 选了另一条路——把
`fib(n) = fib(n-1) + fib(n-2)` 变成

```c
acc = 0;
while (n > 3) { acc += fib(n - 1); n -= 2; }
return acc + n;
```

递归调用次数从"每层两次"降到"每层一次"，配合 40 字节的小栈帧，快 42%。

**这直接回答了「fib 为什么追不平」**：之前 fib 是 0.99x vs C，但那个 C 也是 GCC 编译的，
双方一起被 GCC 的树展开限制住了。换 clang，fib 还能再快 42% —— 所谓「理论差不多」其实还有空间。

### 部署成本

两者产物的 DLL 依赖**完全相同**（KERNEL32 + 一组 `api-ms-win-crt-*`，即 Windows 10+ 自带的 UCRT），
没有额外运行时。产物体积 clang 83KB vs gcc 138KB。

## 实测五：AVX-512 降频传闻（「长负载收益缩水」是否成立）

待验证的说法：

> 一旦跑 AVX-512 重负载，CPU 降频。短 bench 看不出问题，长时间渲染、跑 BVH，
> 频率压下去，收益就缩水，甚至不如 AVX2 稳。

### 结论：在这颗 CPU 上**不成立**，而且 v4 的优势根本不是来自频率

| 场景 | 时长 | v4 首窗 → 末窗 | v3 首窗 → 末窗 | v4 频率采样 |
|---|---|---|---|---|
| 单线程 FMA 微基准 | 120s | 1454 → 1454 轮/2s | 1458 → 1454 | **126%（117 次全恒定）** |
| 8 线程 FMA 微基准（物理核满载） | 120s | 60081 → 60547（**+0.8%**） | 57545 → 59727（+3.8%） | **126%（114 次全恒定）** |
| CLC 真实产物 `nested` × 8 进程并发 | 19.4s vs 65.2s | — | — | — |

三个要点：

**1. 没有任何衰减。** 8 线程满载 120 秒，v4 的吞吐末窗比首窗还高 0.8%（热机效应），
频率计数器 114 次采样全部 126%，没有一次掉档。v3 对照组同样恒定 126%。

**2. 时间尺度上也不该期待衰减。** Intel 的 AVX-512 降频是 **license-based**：
重指令进入流水线后 ~1ms 内切换频率档位，不是跑几分钟才慢慢热下来。
所以「短 bench 看不出、长 bench 才暴露」这个前提本身不成立 —— 2 秒的窗口足够捕捉。
唯一需要更长时间才能暴露的是**散热饱和**，而 120 秒 8 线程满载已覆盖。

**3. 真正的 v4 优势来自指令集能力，不是频率。** 用 CLC 真实产物 `nested`
（`total ^= i * j`，O(N²)）放大到单轮 19~65 秒、8 进程并发：

```
轮 1: v4 19.4s  v3 65.2s  v4/v3 = 0.297x
轮 2: v4 19.4s  v3 66.3s  v4/v3 = 0.293x
```

**v4 快 3.4 倍**，与降频无关。GCC 的向量化报告给出根因：

```
-march=x86-64-v3 : (无任何向量化报告)
-march=x86-64-v4 : nested.c:5355: optimized: loop vectorized using 64 byte vectors
```

AVX2 **没有 64 位整数乘法指令**（`vpmullq` 是 AVX-512DQ 引入的），所以 GCC 在 v3 下
面对 `i64 * i64` 直接放弃向量化，整段退化成标量循环。这不是调优偏好，是硬件指令缺失。

顺带修正上一节的说法：`-march=x86-64-v4` 比 `native` 快 23% 的原因，
除了「512-bit vs 256-bit 宽度」之外还有这一层 —— `native` 解析成 `-mtune=rocketlake`，
其成本模型判断 512-bit int64 乘法不划算，同样退化成 256-bit 甚至标量。

### 双泵的副作用：纯 FMA 算力并不翻倍

Rocket Lake 的 AVX-512 是双泵（一个 512-bit 操作拆成两个 256-bit 微操作），
所以纯 FMA 吞吐与 AVX2 **基本相同**：

| | 8 线程 120s 稳定吞吐 |
|---|---|
| v4 | ~60,500 轮/2s |
| v3 | ~59,200 轮/2s |

只差 2%。**AVX-512 在这颗 CPU 上的价值是「指令存在性」和「前端密度」，不是算力。**
这也解释了为什么它会输给 AVX2 的担忧不成立：两者算力本来就相同，而 v4 多了一批指令。

### 适用范围（这句话在什么地方是对的）

| CPU 世代 | AVX-512 降频 | 说明 |
|---|---|---|
| Skylake-X / Skylake-SP（2017~2019） | **真实存在，重负载降 20~30%** | license-based 降频，甚至影响同 socket 其它核心 |
| Ice Lake / Tiger Lake（2019~2020） | 大幅改善 | Intel 引入细粒度频率控制 |
| **Rocket Lake（本机）** | **实测无影响** | 120s 满载频率恒定 |
| Sapphire Rapids 及之后 | 基本消失 | 按核分档，不再全片降频 |

所以那句话是对 **2017 年 Skylake-X 时代**的准确描述，被当成通用规律流传下来。
在 2026 年的机器上照搬会得出反向结论。

⚠️ 一个诚实的保留：本机 CPU 是工程样品（`Genuine Intel(R) 0000`，ES 芯片），
频率行为可能不同于零售型号；且结论只覆盖 120 秒量级的负载，不含数小时渲染。
但 license-based 降频的毫秒级时间尺度意味着，只要 2 秒窗口内没掉档，跑 2 小时也不会掉。

## 门禁（改动后全部通过）

| 门禁 | 结果 |
|---|---|
| `node tests/test-suite.js` | 全绿，82.45s |
| `node tools/diff-engines.js --clc` | 295 match / 8 gui-skip / **0 分歧**，8m33s |
| `node tools/clc-codegen-snapshot.js` | **344/344 不变**（只改 flag，不动 C 源码，符合预期） |
| `node tools/clc-seed-bootstrap.js` | **13/13** 行为一致 |

## 遗留与注意

1. **`-flto` 让 diff-engines 变慢**（8m33s）。编译时间换运行时间，CI 预算需注意。
2. **`tests/features/extended-features.seed` 的 `bitmask` 项一直失败**（Total 90 / Passed 89）。
   已确认：解释器、CLC 旧 flag、CLC 新 flag **三者都失败**，与本次改动无关，是既有问题，待单独排查。
3. **`bench/honest/run.js` 已统一 flag**（2026-11-23 同日完成）：四条路径都改为
   `-O3 -march=x86-64-v4 -flto`（Rust 用 `-C opt-level=3 -C target-cpu=x86-64-v4`），
   并支持 `BENCH_MARCH` / `BENCH_OPT` / `BENCH_LTO` 覆盖。重测后平均 **0.94x**（Seed 略快于 C），
   其中 array 从 1.18x 变为 **0.91x** —— 之前的「1.18x 慢」是 `-O2` 下没吃到 LTO 内联的假象。
4. **clang / gcc 回退候选已加 `-march`**：走 `resolveFallbackOptFlags()`，沿用同一份探测结果，
   但**不加 `-flto`**（回退场景不该再引入链接器差异）。不影响默认选择顺序，只提升回退质量。
   未把 clang 提到候选首位 —— 它 fib +42% 但 nested -10%，交换不划算。
5. `-flto` 对 clang 有害（中位 1.018），若将来接入 clang 必须**单独**控制 lto 开关，
   不能和 gcc 共用同一串 flag。
