# 编译器 / flag 实验脚本

[← 返回根 README](../../README.md)

2026-11-23 那次 `-march` 档位、`-flto`、GCC vs LLVM、AVX-512 降频实测的可复现脚本。
结论写在 `notes/seedlang-compiler-flag-tuning.md` 与 `notes/seedlang-avx512-downclock.md`，
这里是产出那些数字的原始程序。

粒子的分段归因（绘制 0.1% / 碰撞 95% / 数组访问 2.7x）记在
`notes/seedlang-particle-bottleneck.md`，对应 `particle-split.js` 与 `array-access-probe.c`。

**这些脚本不是门禁，也不进 CI。** 它们依赖本机的 MSYS2 工具链路径，换机器要改常量。

## 前置条件

| 项 | 要求 |
|---|---|
| 编译器 | `C:\msys64\ucrt64\bin\gcc.exe`（GCC 15.2.0），脚本里硬编码此路径 |
| clang（仅 `gcc-vs-llvm.js`） | `C:\msys64\clang64\bin`，21.1.8 |
| Node | 已构建 `dist/cli.js`（`npx tsc`） |
| 数据文件 | 先跑 `node bench/experiments/prepare.js` |

`prepare.js` 会把 `bench/honest/seedlang/*.seed` 编成同目录下的 `*.c`。这些 `.c` 与 `*.exe`
都不入库（见 `.gitignore`），每次重跑前重新生成即可。

## 脚本一览

| 脚本 | 回答什么问题 | 输出 |
|---|---|---|
| `matrix.js` | 各 `-O2/-O3/-flto/-Ofast/-fipa-pta` 组合的相对耗时 | 每个 test 一行，`中位 ratio` + 输出一致性 |
| `arch.js` | `-march=x86-64{,-v2,-v3,-v4,native}` 五档差多少 | 以 native 为基准的比值 |
| `v4.js` | v4 vs native 的 7 轮复测（`arch.js` 出现反直觉结果时的验证） | 中位数 + `[min-max]` 区间 |
| `best.js` | 生产配置 vs `v4+lto` vs `v3+lto` 的综合收益 | 六项各自比值 + 中位 |
| `lto.js` | `-flto` 在 array 上的收益是否稳定 | 7 轮配对 ratio |
| `fibcmp.js` | fib 上 GCC 与 clang 的差距（先由 `gcc-vs-llvm.js` 产出的 exe） | 四个变体的绝对 ms |
| `gcc-vs-llvm.js` | GCC vs clang 全项对比（可带 `-flto`） | 以 gcc 为基准的比值表 |
| `verify.js` | 改 flag 后，新旧生产产物是否同输出、快多少 | 比值 + 输出比对 |
| `particle-flags.js` | 粒子压测（`win32_stress_sustained`）在新旧 flag 下、以及与 C++ 参考实现的差距 | 每帧毫秒 + 折算 FPS |
| `particle-split.js` | 一帧的时间花在绘制 / 碰撞 / 步进哪一段（编译若干删减版本对比） | 每帧毫秒 + 各段占比 |
| `array-access-probe.c` | `sl_arr_get` 的编码分派 vs 裸 `int32_t*` vs 分派外提，每对元素多少纳秒 | ns/次 + 相对倍数 |
| `particle-slowpath-ab.js` | `sl_arr_get` 的 I32 快路径对**非 I32 数组**有无回归（I64 编码负载） | 改前/改后墙钟比值 |
| `particle-acae-ab.js` | 把「边读边写的 while 循环」纳入 ACAE（分派外提）值多少（`SEED_CLC_ACAE_SET=0` 做对照） | 每帧毫秒 + 加速比 + 输出比对 |

> ⚠️ 两个 `particle-*.js` 会**真的弹出 Win32 窗口**（640×480）。
>
> - seed 跑满帧数后进入 `while win32.pollEvents() {}` 保活循环、不再重绘，看起来就是
>   「窗口卡住不动」。两个脚本都在**编译前删掉该循环**，让进程打完输出自己退出。
> - **不要 kill 进程来结束它**：stdout 是全缓冲的，kill 会丢掉缓冲区里所有输出。
>   第一版靠 autoclose 定时器收尾，结果 200 帧的跑次只跑到 132/133/139 帧，数字全部作废。
> - 逐帧成本用两个帧数相减（`--flen` 基线 / `--frames` 正式），**不要用 frames=1**：
>   窗口创建是秒级常量，相减会把噪声放大成负数。
>
> 仍建议不要在录屏或演示时跑它们。

典型顺序：

```bash
node bench/experiments/prepare.js          # 生成 *.c
node bench/experiments/arch.js             # 档位差异
node bench/experiments/v4.js               # 复测可疑结果
node bench/experiments/best.js             # 综合收益
node bench/experiments/gcc-vs-llvm.js 5    # 参数 = 轮数
```

`gcc-vs-llvm.js` 会自己补生成缺失的 `.c`，但 `arch.js` / `v4.js` / `lto.js` / `verify.js`
依赖 `prepare.js` 或前序脚本留下的产物。

## downclock/：AVX-512 降频实测

| 文件 | 用途 |
|---|---|
| `stress.c` | 单线程 FMA 压力（`./stress_v4.exe <秒>`），输出「每 2 秒完成轮数」 |
| `stress_mt.c` | 多线程版（`./mt_v4.exe <秒> <线程数>`） |
| `longrun.js` | 用 CLC 真实产物做多进程并发长跑（`node longrun.js nested 400000 2`） |
| `cmp.py` | 解析上面的吞吐日志，算首窗/末窗比（`python cmp.py`） |
| `*.log` / `freq_*.csv` | 那次 120 秒实测的原始吞吐与频率采样，留作证据 |

编译方式（脚本里没写死，因为要同时出 v3/v4 两份）：

```bash
cd bench/experiments/downclock
gcc -O3 -march=x86-64-v4 -w stress_mt.c -o mt_v4.exe -lm
gcc -O3 -march=x86-64-v3 -w stress_mt.c -o mt_v3.exe -lm
objdump -d mt_v4.exe | grep -c zmm    # 应 > 0；v3 版应为 0
```

频率采样用 PowerShell 读 `Win32_PerfFormattedData_Counters_ProcessorInformation` 的
`PercentProcessorPerformance`，约每 0.7s 一次，与压力进程并行跑 125s。

## 判读口径（别退回「各自取最小值再相除」）

1. **同轮配对**：每轮内先跑 A 再跑 B，比的是同一段系统状态；再对「每轮 ratio」取中位数，
   而不是对各自的最小值相除。后者会被单次幸运采样带偏（同一对二进制曾测出 1.08x 和 0.98x）。
2. **进程内重复**：`BENCH_REPS` 让被测程序自己循环 K 次，摊薄进程启动与冷缓存，
   避免把 ~52ms 的启动开销当成语言差距。
3. **输出必比**：每个脚本都会校验各变体 stdout 一致，防止「快是因为算错了」。
4. **规模来自运行期**：`.seed` 用 `getEnv` 取 `BENCH_N`，避免被 gcc/LLVM 常量折叠成闭式。
5. **确认负载真的走到被改的代码**：改 `sl_arr_get` 时，`int(a[i])` 走的是
   `sl_arr_get_dbl`，拿它做负向测试等于在测两份相同二进制的噪声（实测出现过假的 1.054x）。
   改运行时函数前，先在生成物里 `grep` 一下调用点。

## 产物目录

`out/` 下全是编译产物与中间 `.c`，已被 `.gitignore` 忽略。**不要往这里放 `.seed`**：
`tools/clc-codegen-snapshot.js` 会扫描仓库里的 `*.seed`，实验用的 seed 会被当成新用例计入快照
（曾因此让快照多出一个 added 文件）。
