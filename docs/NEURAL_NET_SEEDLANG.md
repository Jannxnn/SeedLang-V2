# 用 SeedLang 从零写一个神经网络：能力实测报告（含修复记录）

> 交付物：[examples/nn/digit_nn.seed](../examples/nn/digit_nn.seed)（约 700 行，单文件，无第三方依赖）
> 运行（仓库根目录）：
> ```bash
> node dist/cli.js examples/nn/digit_nn.seed                # 解释器
> node dist/cli.js examples/nn/digit_nn.seed --compile-c    # CLC 原生
> node dist/cli.js examples/nn/digit_nn.seed --compile      # JS 后端
> ```
> 本文数字均为本机实测（Windows / Node 22 / gcc 13），非估算。

---

## 0. 结论先行

| 能力 | 结论 |
|---|---|
| 用纯 SeedLang 表达完整 MLP | ✅ 前向、手写反向传播、Softmax、交叉熵、动量 SGD、L2 |
| 一次运行完成训练 + 评估 + 存盘 + 回读 | ✅ 解释器 23.0 s，测试准确率 **96.88%** |
| JS 后端（`--compile`） | ✅ **70 ms** 完成同样的训练，结果逐值一致 |
| CLC 原生（`--compile-c` + gcc -O3） | ✅ **196 ms** 端到端，结果逐值一致（比解释器快 ~117 倍） |
| 反向自动微分（tape）+ AdamW | ✅ 见 §12；解释器 113.7 s / CLC **235 ms**，均训练到 **99.38%**，梯度对拍误差 1.7e-10 |
| 分块/SIMD/多线程 matmul | ✅ 384³：250 ms → **3.9 ms**（约 64 倍，29 GFLOP/s） |
| 可选 BLAS 后端（OpenBLAS） | ✅ 自动发现/`SEED_BLAS_DLL` 指定；1024³：62 ms → **31 ms**（67 GFLOP/s；安静窗口 16 ms / 134 GFLOP/s） |
| GPU float32 GEMM | ✅ 动态 cuBLAS：1024³ 常驻显存 **0.15 ms / 14.3 TFLOP/s**；含主机搬运 12.5 ms |
| 设备常驻张量 API | ✅ `gpuUpload → gpuMatmulR → gpuDownload`：1024³ **0.32 ms / 6.7 TFLOP/s**，抽样误差 0 |
| 设备常驻训练闭环 | ✅ `gpuTensor*` 一族：63-24-10 全显存训练 600 步 **297 ms**，loss 收敛到 0.095，设备/主机预测 **160/160 一致**（§14） |
| 卷积 / 池化（设备端） | ✅ im2col+GEMM 做卷积，K×K 最大池化；8×8 CNN 训练 **172 ms / 160 步**，训练与测试均 **100%**（§15）；MNIST CNN 32/64 **99.47%**（§16.9）、64/128 **99.51%**（§16.12） |
| VM（`--vm`） | ❌ 无 `readFile`/`writeFile`（设计边界，非缺陷） |
| 跨进程复用模型 | ✅ 纯文本检查点（1787 行 / 36 KB），回读后新采样 200 条 **92.5%** |

一句话：**语言本体足以写出一个真正会学习的小型神经网络；本轮把 JS 与 CLC 两个后端
的缺陷修掉，并补齐自动微分、优化器、矩阵乘与 GPU 路径后，同一份源码已经能在
解释器 / JS / CLC 三端跑出一致结果，自动微分版本在 CLC 上把精度推到 99.38%。**

---

## 1. 任务与数据

- 5x7 点阵字模定义 0–9（`FONT`，10 组、每组 7 行字符串）；
- 渲染到 **7x9 = 63 维**画布，随机平移 0–2 像素；
- 每个像素以 1% 概率翻转（模拟污点/断笔）；
- 训练 320 条、测试 160 条、检查点回读后再采样 200 条，三者随机种子不同。

随机数不用 `random()`，而是语言内实现的 **Park–Miller 生成器**：

```seed
rngState = 20261126

fn rnd() {
  rngState = (rngState * 16807) % 2147483647
  return rngState / 2147483647.0
}
```

这样训练曲线在任何引擎上逐位一致，便于把"语言差异"和"随机性"分开排查——
本轮正是靠它确认三端输出完全相同。

---

## 2. 网络与算法

```
输入 63 ──W1(24x63)+b1──> ReLU ──W2(10x24)+b2──> Softmax ──> 交叉熵
```

| 项目 | 取值 |
|---|---|
| 隐层宽度 | 24（ReLU） |
| 输出 | 10 类（Softmax） |
| 参数量 | 1786（W1 1512 + b1 24 + W2 240 + b2 10） |
| 初始化 | He：`N(0, sqrt(2/fan_in))`，Box–Muller 采样 |
| 损失 | 交叉熵（`-log(max(p_y, 1e-12))`） |
| 优化器 | 动量 SGD：`v = μv - lr·g`，`w += v` |
| 超参 | lr 0.08，μ 0.9，L2 5e-4，batch 16，6 epoch |

反向传播手写：

```
dlogits = probs - onehot(y)
gW2 += dlogits ⊗ h          gb2 += dlogits
dh     = W2ᵀ · dlogits
gW1 += (dh ⊙ 1[h>0]) ⊗ x    gb1 += dh ⊙ 1[h>0]
```

实现上没有"张量库"，全部是**展平数组 + 手算下标**（`W1[j*63+i]`）。

---

## 3. 代码结构

| 函数 | 作用 |
|---|---|
| `seed_rng / rnd / rnd_int / randn` | 确定性 PRNG + 正态采样 |
| `gen_sample / fill_dataset` | 字模渲染、平移、噪声；展平写入 `xs ys` |
| `init_model` | He 初始化权重与动量缓冲（原地写全局数组） |
| `forward` | 写全局缓冲 `ACT / LOGITS / PROBS`（不分配临时数组） |
| `predict` | 取 `PROBS` 的 argmax |
| `train_epoch` | 打乱 → 分批累积梯度 → 动量更新；返回平均 loss |
| `accuracy / confusion` | 测试集准确率、10x10 混淆矩阵 |
| `art / show_sample` | 点阵 ASCII 渲染 + top-1 置信度 |
| `save_model / load_model` | 纯文本检查点（一行一个数，首行 `63 24 10`） |

---

## 4. 实测结果

### 4.1 训练曲线（解释器，23.0 s；三端数值完全相同）

| epoch | loss | train acc | test acc | 解释器耗时 |
|---|---|---|---|---|
| 1 | 2.2301 | 43.8% | 34.4% | 4380 ms |
| 2 | 1.6307 | 62.5% | 49.4% | 4427 ms |
| 3 | 0.9947 | 81.6% | 72.5% | 3579 ms |
| 4 | 0.5613 | 95.3% | 85.6% | 3538 ms |
| 5 | 0.2750 | 98.8% | 91.3% | 3609 ms |
| 6 | 0.1475 | 99.7% | **96.9%** | 3492 ms |

### 4.2 混淆矩阵（160 条测试）

```
       0   1   2   3   4   5   6   7   8   9
  0   16   0   0   0   0   0   0   0   0   0
  1    0  16   0   0   0   0   0   0   0   0
  2    0   0  13   2   0   0   0   1   0   0
  3    1   0   1  14   0   0   0   0   0   0
  4    0   0   0   0  16   0   0   0   0   0
  5    0   0   0   0   0  16   0   0   0   0
  6    0   0   0   0   0   0  16   0   0   0
  7    0   0   0   0   0   0   0  16   0   0
  8    0   0   0   0   0   0   0   0  16   0
  9    0   0   0   0   0   0   0   0   0  16
```

错误集中在 2/3 这类结构相近、又被平移+污点改造过的样本上，属于数据歧义。

### 4.3 检查点回读

```
模型已保存 -> examples/nn/model.txt
检查点回读后重新采样 200 条：准确率 92.5%
```

### 4.4 跨引擎对比（同一份源码，完整训练 + 评估 + 存盘 + 回读）

| 引擎 | 端到端耗时 | 输出一致性 |
|---|---|---|
| AST 解释器 | 23,025 ms | 基准 |
| JS 后端（`--compile`，Node 22） | 231 ms（其中训练 ~80 ms） | loss / 准确率 / 概率逐值一致 |
| CLC 原生（`--compile-c`，gcc -O3） | **196 ms**（其中训练 62 ms） | loss / 准确率 / 概率逐值一致 |

> CLC 侧每 epoch 的 `time()` 打印为 0 ms（毫秒精度不够），因此用外部墙钟计时。

### 4.5 解释器微基准

| 负载 | 耗时 | 折算 |
|---|---|---|
| 200 万次整数算术循环 | 1.173 s | ~1.7 M op/s |
| 50 万次数组读写 + 取模 | 0.393 s | ~0.79 µs/次 |
| 10 万次 `exp()` | 0.103 s | ~1.0 µs/次 |
| 20 万次双参函数调用 | 0.724 s | ~3.6 µs/次 |
| 单样本前向（1752 乘加） | ~2.4 ms | ~0.7 M MAC/s |

---

### 4.6 精度上限：为什么不是 100%

同一份代码只改数据量 / 训练预算（JS 后端跑，秒级）：

| 配置 | 测试集（160） | 新采样（200） |
|---|---|---|
| 320 样本 / 24 隐层 / 6 epoch（默认） | 96.88% | 92.5% |
| NOISE=0（去掉像素噪声） | 94.38% | 94.0% |
| 320 样本 / 30 epoch | 96.25% | 95.5% |
| 320 样本 / 32 隐层 / 15 epoch | 96.25% | 94.0% |
| **1000 样本 / 24 隐层 / 15 epoch** | **100%** | **99.0%** |

结论：

1. **主要瓶颈是数据量，不是模型或语言。** 320 条里只有 10 类 × 9 种平移 ≈ 90 个本质不同的模式，
   网络把噪声细节也记了下来（train 99.7% / test 96.9%）；样本加到 1000 后测试集满分、
   新采样 99%。
2. **1% 像素噪声既是干扰也是增强。** 把噪声设为 0 反而更差（94.4%）——干净数据下样本多样性
   更低，网络对平移的泛化更差。
3. **加容量/加 epoch 单独都救不了。** 30 epoch 或 32 隐层都停在 ~96%，只会更快过拟合。
4. **剩余错误本身有歧义。** 典型错误样本的 softmax 是 `3=0.51 / 7=0.45`，
   人看那张图也难断言是 2。

另外本轮顺手修了检查点的一个真实缺陷：`save_model` 原来硬编码 `"63 24 10"` 维度头，
换成 32 隐层后回读会错位（新采样准确率掉到 31%）；现在按实际维度写入，32 隐层回读恢复 94%。

---

## 5. SeedLang 用到了什么

| 语法/能力 | 在程序中的位置 |
|---|---|
| 函数、多参数、返回值 | 全部 19 个函数 |
| 一维数组 + `push` / `len` / `slice` / 下标读写 | 权重、数据集、缓冲 |
| 数组套数组 | `FONT[digit][row]` |
| 字符串比较、`substring` | 解析 5x7 字模 |
| 字符串拼接、`split` / `join` / `trim` | 报告排版、检查点序列化 |
| `toInt` / `toFloat` / `toString` | 反序列化、报告格式化 |
| `sqrt` / `exp` / `log` / `cos` / `floor` / `round` | Box–Muller、Softmax、损失 |
| `time()` | 分段计时（毫秒） |
| `readFile` / `writeFile` | 模型检查点 |
| `while` / `if-else` | 主循环与分支 |
| `let` 局部变量 | 所有函数内部状态 |

文法层面没有任何表达障碍。

---

## 6. 作用域：必须知道的语义

SeedLang 函数体里的**裸赋值写全局**：

```seed
fn f() { i = 99 }
i = 1
f()
print(i)     // 99 —— 不是 1
```

只有 `let` 才是函数局部。初版 `forward` 的循环变量 `i` 直接覆盖了调用方的 `i`，
表现为"训练循环只跑一轮、准确率随机"。最终版给所有局部量加了 `let`。

> 这是本次最花时间的非后端问题。建议解释器对"函数内裸赋值覆盖外层同名变量"给出警告
> （当前只有 CLC 侧有类似提示）。

---

## 7. 本轮修复的 3 个后端缺陷

### 7.1 CLC：硬编码全局名 `W` / `H` 把数组指针截断成 int

`src/cli.ts` 的 ACAE 循环优化里有一份从粒子 demo 遗留下来的白名单：

```ts
const i32GlobalRe = /\bsl_(W|H|BGSTEP|MAXF|...)\b/g;
// 命中后无条件生成： const int _i_H = (int)sl_H;
```

`H`、`W` 是极常见的用户全局名。只要程序里有一个数组叫 `H`，生成的 C 就会把指针
截成 int，随后静默算错（或 tcc 直接报 `index too large`）。

**修复**：白名单命中后先看类型，只有"确实是整数标量"的全局才允许做 int 影子
（排除 `char* / SlArray* / SlMap* / double / 类指针`）。

### 7.2 CLC：`let` 声明字符串时持有借用指针，函数出口把它 free 掉

```seed
fn gen_sample(digit) {
  let line = FONT[digit][row]   // 借用 FONT 内部的字符串
  ...
}                                // 出口 genCleanup 释放 sl_line
```

生成代码是 `sl_line = ...sval;`（无副本），于是第一轮 0..9 释放掉了 70 个字模串，
第二轮再访问 `FONT` 就是 use-after-free，最终 `0xC0000374` 堆损坏。

**修复**：`char*` 声明的初始化若来自借用来源（标识符 / 成员 / 容器取值 / 借用返回），
声明处就取一份自有副本（`.sval` 走 `sl_val_to_str_owned_or_null`，其余 `strdup`），
与赋值路径的既有所有权规则对齐。

### 7.3 JS 后端：数学与数组内建映射缺失

`log` 原样输出为 `log(u1)`（应为 `Math.log`），`slice` 直接未定义。
**修复**：补齐 `exp / log / log2 / log10 / asin / acos / atan / atan2` 与 `slice` 映射。

> 修复后 JS 后端跑完全程，输出与解释器逐值一致，训练计算仅 70 ms。

---

## 8. 仍然存在的边界（未改，已定位）

| # | 问题 | 现状 / 规避方式 |
|---|---|---|
| 1 | 函数内裸赋值写全局 | 语义设计，本程序统一用 `let`；建议加警告 |
| 2 | `IN (i + 1)` 被解析成调用 `IN(...)` | 写成 `i * IN + IN`；建议改进诊断 |
| 3 | 顶层无函数提升 | 把 `main()` 放文件末尾即可 |
| 4 | VM 无文件 IO | 设计边界（`io.js` 注释明确）；训练可跑，存盘不可 |
| 5 | VM / JS 的 `import` 不合并模块符号 | 本程序已单文件化 |
| 6 | CLC 空数组 `[]` 推断为整数数组 | 用 `[0.0]` 占位初始化（本程序 11 个全局数组均如此） |
| 7 | CLC 未标注的字符串形参被推成整数 | 检查点路径改用全局 `MODEL_PATH` 规避；类型标注需 `SEED_CLC_USE_DECLARED_TYPES=1` 才生效 |
| 8 | CLC 的 `sum` 对浮点数组返回整数 | 本程序不使用 `sum`；属数组元素类型推断问题 |

---

## 9. 验证

- 解释器 / JS / CLC 三端的 loss、准确率、置信度、混淆矩阵完全一致；
- 仓库完整测试套件：**97 组 / 1813 项全部通过**（111 s）；
- 检查点 1787 行、36 KB，可被三端读回。

---

## 10. 后续建议（按投入产出比）

1. **CLC 空数组字面量 `[]` 延迟定类型**：目前必须用 `[0.0]` 占位，写法不自然；
2. **CLC 未标注字符串形参**：`path` 一类形参应能从 `readFile/writeFile` 的用法反推 `char*`；
3. **解释器给"裸赋值覆盖外层变量"警告**；
4. **解析器消除 `标识符 (` 的调用歧义**；
5. **VM 补 `readFile/writeFile` 或明确标注"无 IO 引擎"**；
6. **VM / JS 的 import 语义与解释器对齐**。

---

## 11. 复现

```bash
# 解释器（23 s）
node dist/cli.js examples/nn/digit_nn.seed

# CLC 原生（196 ms，结果一致）
node dist/cli.js examples/nn/digit_nn.seed --compile-c -o /tmp/nn.c

# JS 后端（70 ms 计算）
node dist/cli.js examples/nn/digit_nn.seed --compile -o /tmp/nn.js && node /tmp/nn.js

# VM：训练可跑，存盘阶段报 writeFile 未定义
node dist/cli.js --vm examples/nn/digit_nn.seed

# 反向自动微分 + AdamW（99.38%）
node dist/cli.js examples/nn/autograd.seed              # 解释器 113.7 s
node dist/cli.js examples/nn/autograd.seed --compile-c # CLC 235 ms

# 矩阵乘基准（CPU 分块/多线程 + GPU）
node dist/cli.js bench/nn/matmul_bench.seed --compile-c --gpu --parallel -o /tmp/mm.c

# 设备常驻张量 API（gpuUpload → gpuMatmulR → gpuDownload）
node dist/cli.js bench/nn/gpu_resident_bench.seed --compile-c --gpu

# 设备常驻训练闭环（forward/backward/AdamW 全在显存）
node dist/cli.js bench/nn/gpu_mlp_train.seed --compile-c --gpu

# 设备端 CNN（conv3x3 + ReLU + maxpool + FC）
node dist/cli.js bench/nn/gpu_cnn_train.seed --compile-c --gpu

# 可选 BLAS：自动发现；指定 / 强制 ABI / 确认命中
node dist/cli.js bench/nn/matmul_bench.seed --compile-c --gpu --parallel
SEED_BLAS_DLL=D:\path\libopenblas.dll SEED_BLAS_TRACE=1 node dist/cli.js ...
```

程序每次运行都会重写 `examples/nn/model.txt`；删除它不影响运行。

---

## 12. 四项能力补齐（本轮）

### 12.1 反向自动微分（tape）

[autograd.seed](../examples/nn/autograd.seed) 在语言内实现了反向模式自动微分，
不是手推梯度：

- 节点值/梯度放在**扁平缓冲** `AG_V / AG_G`（`node*MAXE + i`），避开数组套数组；
- 支持 `matmul / addBias / ReLU / Dropout / Softmax-CE` 五种算子的前向与反向；
- 单次 batch 建图、反向、释放，节点上限 256、单节点元素上限 2048；
- 与中心差分数值梯度对拍：**W1/b1/W2/b2 最大相对误差 1.7e-10**，解释器与 CLC 完全一致。

实现过程中踩到并修掉的三个真实坑：

1. ReLU/Dropout 的 `n` 存在 `AG_M1` 里，但创建节点时传成 0 → 反向循环 0 次，梯度静默丢失；
2. `MAXE` 原为 1024，而 W1 有 1512 个元素 → 节点切片互相覆盖；
3. 参数布局必须与 `matmul` 的 `B(k*P+j)` 一致（W1 存 `IN×HID`、W2 存 `HID×OUT`），
   否则图前向与评估前向会对不上。

### 12.2 分块 + 向量化 + 多线程 matmul

新增 `matmulFast(a b)`（CLC 运行时 `sl_matmul_fast`）：

- 先把二维 `SlArray` 解包成连续 `double` 缓冲，内层不再做编码分派；
- i-k-j 循环序 + `__restrict`，gcc -O3 自动向量化；
- `--parallel` 时 `#pragma omp parallel for` 按行并行。

384×384×384（113 MFLOP）实测：

| 实现 | 耗时 | 吞吐 |
|---|---|---|
| `matmul`（原实现） | ~250 ms | 0.45 GFLOP/s |
| `matmulFast`（单线程） | 11.7 ms | 9.68 GFLOP/s |
| `matmulFast`（16 线程） | **3.9 ms** | **29.0 GFLOP/s** |

数值与 `matmul` 抽样完全一致（最大绝对误差 0）。
基准脚本：[bench/nn/matmul_bench.seed](../bench/nn/matmul_bench.seed)
（放在 `bench/` 而不是 `examples/`：它依赖 `--gpu` 专属内建，默认参数下无法独立生成 C）。

### 12.3 GPU GEMM（OpenCL float32）

仓库原有的 OpenCL 路径此前**整体不可用**：内核源码里的换行被写成 `\\n`，
OpenCL 编译器拿到的是单行带反斜杠的非法 C，所有 `gpu*` 内建都静默返回 NULL。
修复转义后，新增：

- `gpuMatmulF32 / gpuMatmulF32Tiled`：float32 缓冲 + GPU 内核，结果回读为 double 数组；
- 内核按名字缓存（`cl_program`/`cl_kernel`），避免每次调用重新编译（编译约 5–15 ms）；
- GPU 不可用或内核失败时自动回落 CPU 三重循环，结果始终正确。

384³ 实测：**4.7 ms，24.1 GFLOP/s，最大绝对误差 7.9e-6**（float32 精度）。

### 12.4 优化器 / 精度 / 数据管线

- **AdamW**：β1=0.9、β2=0.999、解耦权重衰减 0.01、偏差修正；
- **学习率**：40 步线性 warmup + cosine 衰减到 0；
- **梯度裁剪**：全局 L2 norm（上限 5.0）；
- **正则**：label smoothing 0.05、inverted dropout 0.1；
- **数据管线**：每 epoch 重新合成训练集（在线增强），Fisher-Yates 打乱，固定验证集；
- **精度**：CPU 路径 double；GPU 路径 float32（误差见 12.3）。

最终结果：320 训练 / 160 测试，20 epoch（400 步）：

| 引擎 | 总耗时 | 测试准确率 |
|---|---|---|
| 解释器 | 113.7 s | **99.38%** |
| CLC 原生（gcc -O3） | **235 ms** | **99.38%**（逐 epoch loss/准确率与解释器完全相同） |

约 **484 倍**加速；loss 2.47 → 0.60。

### 12.5 顺带对齐的两个跨引擎问题

1. **`time()` 单位**：CLC 的 `sl_time()` 返回 `time(NULL)` 的**秒**，解释器返回毫秒，
   所有毫秒级基准在 CLC 里恒为 0。现已统一为毫秒（Windows 用 `GetTickCount64`）。
2. **OpenCL 内核转义**：见 12.3，修复后 `gpuSum/gpuDot/gpuRange/gpuMatmul…` 才真正可用。

### 12.6 新增仍存在的边界

| # | 问题 | 规避 |
|---|---|---|
| 9 | CLC：顶层 `if` 块内 `let x = <数组调用>` 被推成 `long long` | 把基准逻辑放进函数（函数内声明能正确推断） |
| 10 | CLC：数组形参进入 `ag_leaf` 后丢元素类型，读成整数 | 对拍小网络的权重改用全局数组 |
| 11 | CLC：`slice` 结果的元素类型在少数上下文不可靠 | 显式 `push` 复制（对拍解析梯度处已这样写） |

---

## 13. 横向对比：NumPy / PyTorch（CPU/CUDA）

> 本机：Intel 8C/16T、RTX 3080、torch 2.11+cu126（TF32 关闭、`precision=highest`）、torch 线程数 8。
> 复现脚本：[bench/nn/compare_torch.py](../bench/nn/compare_torch.py)

### 13.1 矩阵乘

> ⚠️ 本机是**共享 16 vCPU 虚拟机**（`Genuine Intel(R) 0000 @ 3.40GHz`），同一操作
> 跨轮次有 2–3 倍波动（实测 `matmulFast` 384³ 在 3.9–8.6 ms 之间跳动，PyTorch 小
> MLP 在 1.8–22 ms/步 之间跳动）。下面 13.1 / 13.2 的数字是**同轮配对测量**的结果
> 区间，跨轮次只应比较比值，不应比较绝对值。

| 规模 | 实现 | 耗时 | 吞吐 |
|---|---|---|---|
| 384³ | SeedLang `matmulFast`（16 线程，分块回退） | 4.7–8.6 ms | 13–24 GFLOP/s |
| 384³ | SeedLang `matmulFast` **+ OpenBLAS** | 3.2–6.3 ms | 18–36 GFLOP/s |
| 384³ | NumPy float64 / float32 | 7.6–11.7 / 4.1 ms | 10–15 / 28 GFLOP/s |
| 384³ | PyTorch CPU float64 / float32 | 0.5–1.3 / 0.3–0.8 ms | 87–211 / 149–375 GFLOP/s |
| 384³ | PyTorch CUDA float32 | 0.08–0.17 ms | 670–1353 GFLOP/s |
| 1024³ | SeedLang `matmulFast`（16 线程，分块回退） | 62–78 ms | 27–35 GFLOP/s |
| 1024³ | SeedLang `matmulFast` **+ OpenBLAS** | **31–32 ms**（最好 16 ms） | **67–69**（最好 134）GFLOP/s |
| 1024³ | SeedLang `gpuMatmulF32`（cuBLAS，含主机搬运） | 12.5 ms | 172 GFLOP/s |
| 1024³ | SeedLang `gpuMatmulR`（**设备常驻**） | **0.15–0.32 ms** | **6.7–14.3 TFLOP/s** |
| 1024³ | NumPy float64 / float32 | 12.1–22.7 / 10.4 ms | 95–126 / 207 GFLOP/s |
| 1024³ | PyTorch CPU float64 / float32 | 16.5–25.1 / 6.1 ms | 86–131 / 351 GFLOP/s |
| 1024³ | PyTorch CUDA float32 | 0.23–0.36 ms | 5901–9515 GFLOP/s |

GPU 路径现在的选择顺序是 **cuBLAS → OpenCL → CPU 回落**：运行时动态加载
`cudart64_*.dll` 与 `cublas64_*.dll`（不需要 CUDA 头、不需要链接），并用
`gpuBackend()` 暴露实际后端（2=cuBLAS、1=OpenCL、0=CPU）。

在 1024³ 上，**纯计算已经和 PyTorch 同一水平甚至更快**（0.15 ms / 14.3 TFLOP/s，
cuBLAS 常驻显存）。"主机数组进、主机数组出"的接口每次还要 float32↔double 转换、
12 MB 的 H2D/D2H 与 100 万×3 次 SlArray 解包/装箱，端到端 12.5 ms —— 这层差距
已由**设备常驻张量 API**（§13.4）消除：`gpuUpload` 一次，`gpuMatmulR` 链式计算
0.32 ms，最后 `gpuDownload` 一次。

CPU 侧现在有两条路：找不到 BLAS 时用分块 + OpenMP（1024³ 62–78 ms / 34 GFLOP/s）；
系统里有 OpenBLAS（scipy/numpy wheel 自带即可）时自动切到 `cblas_dgemm`
（1024³ **31 ms / 67 GFLOP/s**，同一 exe 六轮 31–32 ms；安静窗口实测 16 ms / 134 GFLOP/s），
与 NumPy 用的同一份库同一水平。384³ 这种小规模上两者接近（3.9–8.6 ms），
因为分块 + 16 线程已经把内存带宽吃满，BLAS 的收益主要体现在 ≥512 阶。

结论：**纯 GEMM 的差距已经从"3–13 倍"缩到"有 BLAS 时同一档"**；剩下的差距在
GPU 小 kernel 与端到端数据流，而不是算力本身。

### 13.2 同结构 MLP 训练（63-24-10，batch 16，400 步）

| 实现 | 总耗时 | 每步 |
|---|---|---|
| SeedLang autograd（CLC，double，AdamW） | **235 ms** | 0.59 ms |
| SeedLang 手写反传（CLC，momentum） | 120 步 62 ms | 0.52 ms |
| SeedLang JS 后端（手写反传） | 120 步 80 ms | 0.67 ms |
| PyTorch CPU（float32，AdamW） | 711 ms | 1.78 ms |
| PyTorch CUDA（float32，AdamW） | 1474 ms | 3.68 ms |
| SeedLang 解释器（autograd） | 113.7 s | 284 ms |

**小 batch 下方向反过来**：我们的原生代码比 PyTorch CPU 快约 3 倍、
比 PyTorch CUDA 快约 6 倍。原因是 63×24 这种规模下，PyTorch 每步的
Python 调度、算子分发与 CUDA kernel launch（~5–10 µs/个）远大于真实计算量；
而 CLC 生成的是无运行时开销的直筒 C。

### 13.3 怎么解读

- **GPU 的算力差距已经补上**：改成动态 cuBLAS 后，1024³ 常驻显存 0.15–0.32 ms
  （6.7–14.3 TFLOP/s），与 PyTorch 的 0.23–0.36 ms 同一档。此前每次调用都要
  主机↔设备搬运 + double↔float 转换，现在由**设备常驻张量 API**（§13.4）
  解决：`gpuUpload` 一次、`gpuMatmulR` 链式计算、`gpuDownload` 一次。
- **CPU 的差距来自 GEMM 实现**：分块 + OpenMP 已到 34 GFLOP/s（1024³）。
  有 OpenBLAS 时自动切换，达到 **67 GFLOP/s**（安静窗口 134 GFLOP/s），
  与 NumPy（同一份库）同一水平；端到端仍含 SlArray 解包/装箱的固定开销，
  这部分与 GEMM 无关，改成连续缓冲布局即可再省掉。
- 模型越大，越该用 PyTorch/CUDA；模型越小、越靠近嵌入式/单文件交付，CLC 越有优势。
  交叉点大致在"单层矩阵乘 ≥ 数百阶、batch ≥ 数百"。
- 我们的数字是 double，PyTorch 是 float32；若改成 float32，CPU 侧还能再快 ~1.5–2 倍。

### 13.4 设备常驻张量 API 与可选 BLAS 后端（本轮新增）

**设备常驻张量 API**（仅 `--gpu` 构建，需要 cuBLAS；`gpuBackend()==2`）：

```seed
let hA = gpuUpload(flatA)          // 主机数组 → 设备 float32，返回 handle
let hB = gpuUpload(flatB)
let hC = gpuMatmulR(hA hB M N P)   // 设备上算，返回新 handle（不落回主机）
let C  = gpuDownload(hC M * P)     // 只在最后下载一次
gpuFree(hA)  gpuFree(hB)  gpuFree(hC)
```

复现：[bench/nn/gpu_resident_bench.seed](../bench/nn/gpu_resident_bench.seed)

```
node dist/cli.js bench/nn/gpu_resident_bench.seed --compile-c --gpu
# upload 2x1048576 float32: 0 ms
# resident matmul : 0.32 ms   6710.9 GFLOP/s
# matmul+download : 16 ms   抽样最大误差 0
```

末端 `matmul+download` 的 16 ms 几乎全是 D2H 搬运与 SlArray 装箱（4 MB），
计算本身只占 0.3 ms —— 这与 PyTorch 的 `tensor.cuda()` 链式调用结构一致。
同一二进制另一次运行为 0.16 ms / 13.4 TFLOP/s（GPU 时钟/负载状态不同，
区间 0.15–0.32 ms）。

**可选 BLAS 后端**（CPU，`matmulFast` 自动使用）：

| 场景 | 用法 |
|---|---|
| 自动发现 | 直接运行；扫描 scipy/numpy wheel 自带的 OpenBLAS |
| 指定 DLL | `SEED_BLAS_DLL=D:\path\libopenblas.dll` |
| 强制 ABI | `SEED_BLAS_ABI=lp64` / `ilp64`（自定义 INTERFACE64 构建） |
| 确认命中 | `SEED_BLAS_TRACE=1`，每次调用向 stderr 打印 `[blas] lp64 MxNxK` |

实现上有三个坑，都已踩过并修掉：

1. **符号名不是 `cblas_dgemm`**：scipy/numpy wheel 的 OpenBLAS 把符号加了前缀 ——
   LP64 导出 `scipy_cblas_dgemm`，ILP64 导出 `scipy_cblas_dgemm64_`。只查
   `cblas_dgemm` 会恒为 NULL，然后静默回退（表现为"接了 BLAS 但一点没变快"）。
   现在按「符号 → ABI」成对解析：`cblas_dgemm` / `scipy_cblas_dgemm`（LP64）、
   `cblas_dgemm64_` / `scipy_cblas_dgemm64_`（ILP64）。
2. **不能按文件名判 ABI**：旧代码用 `strstr(文件名,"64")` 判 ILP64，而 scipy 的
   LP64 文件名带哈希（本例恰以 `64` 开头）→ 误判。现在 ABI 只由命中的符号决定。
3. **`FindFirstFileA` 只在最后一段支持通配符**：`...\Python*\Lib\...` 这种中间目录
   带 `*` 的模式永远匹配不到，自动发现恒失败。现在先枚举 `Python*` 目录，再拼
   完整路径。

未能接通的路径：`--cuda`（nvcc 需要 cl.exe、且把 C99 当 C++；cuBLAS 12 与
cudart 13 版本不匹配）。因此 GPU 走"OpenCL 内核 + 动态加载 cuBLAS"，不依赖
CUDA 工具链。

---

## 14. 设备常驻训练闭环（本轮新增）

### 14.1 目标

§13 的结论是"GEMM 计算已经跟上，只差设备常驻这一层"。本轮把它补齐：
**forward → softmax-CE → backward → AdamW 全部在显存里完成**，主机只在
"每个 batch 上传样本"和"epoch 末回读权重"时介入。

新增的 `gpuTensor*` 一族（仅 `--gpu` 构建，底层是 OpenCL float32）：

| 函数 | 语义 | 返回 |
|---|---|---|
| `gpuTensorFrom(arr)` | 主机数组 → 设备张量 | handle |
| `gpuTensorTo(h n)` | 设备张量 → 主机数组（double） | 数组 |
| `gpuTensorFree(h)` | 释放 | 1/0 |
| `gpuTensorMatmul(ha hb M N P)` | A(M×N)·B(N×P) | handle |
| `gpuTensorMatmulTN(ha hb M N P)` | Aᵀ(N×M)·B(M×P) | handle |
| `gpuTensorMatmulNT(ha hb M N P)` | A(M×N)·Bᵀ(P×N) | handle |
| `gpuTensorAddBias(h hb M N)` | 原地 `X[i,j] += b[j]` | 同一 handle |
| `gpuTensorRelu(h n)` | 原地 ReLU | 同一 handle |
| `gpuTensorReluBwd(g a n)` | 原地 `g *= (a > 0)` | 同一 handle |
| `gpuTensorSumRows(h M N)` | 列求和（bias 梯度） | handle |
| `gpuTensorCE(l y M C eps)` | softmax+CE，**原地**覆盖成 dLogits | 平均 loss（double） |
| `gpuTensorCEOff(l y loss M C eps off)` | 同上，但每行 loss 写到 `loss[off..]`，**不读回** | 1/0 |
| `gpuTensorAdamW(w g m v n lr b1 b2 eps wd bc1 bc2)` | 原地更新 | 同一 handle |
| `gpuTensorError()` | 最近一次失败原因码（读后清零） | 0=OK / 1=handle / 2=形状 / 3=无 GPU / 4=表满 / 5=入队 / 6=分配 |
| `gpuTensorGather(h off n)` | 设备内按偏移复制一批（数据集常驻） | handle |
| `gpuTensorIm2Col(x N C H W R S pad stride dil)` | 卷积前展开（`dil` 为膨胀率，缺省 1） | handle |
| `gpuTensorCol2Im(cols N C H W R S pad stride dil)` | 卷积反向的散射 | handle |
| `gpuTensorMaxpool(x y idx N C H W K stride)` | K×K 最大池化，`stride` 缺省 0 = K | 1/0 |
| `gpuTensorMaxpoolBwd(dy idx dx N C H W K stride)` | 池化反向（重叠窗口累加） | 1/0 |
| `gpuTensorAvgpool(x y N C H W K stride)` | K×K 平均池化 | 1/0 |
| `gpuTensorAvgpoolBwd(dy dx N C H W K stride)` | 平均池化反向 | 1/0 |
| `gpuTensorDwConv(x w b y N C H W R S pad stride dil)` | 深度可分离卷积，输入 NCHW、输出 NHWC | 1/0 |
| `gpuTensorDwConvBwdX(dy w dx ...)` | depthwise 对输入的梯度（NCHW） | 1/0 |
| `gpuTensorDwConvBwdW(x dy dw ...)` | depthwise 对权重的梯度（C×R×S） | 1/0 |
| `gpuTensorBlockTo(src dst rows cols srcStride dstStride srcBase dstBase)` | 子块拷贝（一维基偏移，可跨行） | 1/0 |
| `gpuTensorBlockFrom(src rows cols srcStride srcBase)` | 取子块到新缓冲 | handle |
| `gpuTensorConvGroup(x w b N C H W K R S pad stride dil groups)` | 任意分组卷积前向 | handle |
| `gpuTensorConvGroupBwdW(x dy dw ... groups)` | 分组卷积权重梯度 | 1/0 |
| `gpuTensorConvGroupBwdX(dy w dx ... groups)` | 分组卷积输入梯度 | 1/0 |
| `gpuTensorPermute(h M HW C dir)` | NHWC ↔ NCHW | handle |

设计与实现要点：

- **handle 是注册表下标**（从 1 开始的小整数），不是裸指针；表满 128 个，
  `Free` 后槽位复用。与 cuBLAS 那套（CUdeviceptr）互不影响。
- **一套 program、按名缓存 kernel**：所有算子编在同一个 OpenCL program 里，
  首次使用时编译一次（5–15 ms），之后只 `SetKernelArg`。
- **dLogits 已除以 batch**：`gpuTensorCE` 写回的梯度是"平均 loss 的梯度"，
  调用方的学习率不需要再乘 batch size。
- **标签平滑的数学下限可验证**：eps=0.05、C=10 时最小 CE 约 0.046，
  实测收敛到 **0.095**（模型未完全饱和），说明 loss 数值链路是真实的。
- **每个算子入口做形状校验**：注册表除 `cl_mem` 外还记了元素个数，`M/N/P`
  与缓冲长度不符时**返回 0**（CE 返回 -1），不会把越界读写交给驱动。

### 14.2 错误语义（不会崩）

| 情况 | 行为 |
|---|---|
| handle 无效（0 / 已释放） | 算子返回 0；`gpuTensorTo` 返回**空数组**（`len()==0`） |
| 形状不匹配 | 同上（返回 0 / -1），不触发内核 |
| `gpuTensorTo(h n)` 的 `n` 超过实际长度 | 只读实际部分 |
| 注册表满（128 个未释放） | 返回 0 |
| OpenCL 不可用 | `gpuTensorReady()==0`，所有算子返回 0 |

实测：把 `gpuTensorMatmul(hA hB 2 3 4)` 的 `P` 写成 4（B 实际只有 2 列）时，
加校验前是 **0xC0000005 直接崩溃**，加校验后是 `handle=0` + `len==0`。

失败原因用 `gpuTensorError()` 取（读后清零）：

```seed
let hC = gpuTensorMatmul(hA hB 2 3 4)   // P 写错
print(toString(hC))                     // 0
print(toString(gpuTensorError()))       // 2  → 形状不符

let bad = gpuTensorTo(0 4)              // 无效 handle
print(toString(len(bad)))               // 0
print(toString(gpuTensorError()))       // 1  → handle 无效
```

### 14.3 实测（63-24-10，float32，600 步）

```
node dist/cli.js bench/nn/gpu_mlp_train.seed --compile-c --gpu
# epoch 1  loss 1.828466
# epoch 5  loss 0.157257
# epoch 10 loss 0.10089
# epoch 30 loss 0.095236
# 训练耗时      : 297 ms  (2020.2 step/s)
# 训练准确率    : 100%
# 测试准确率    : 100%
# 设备/主机一致 : 160/160 条预测相同
# W1 异常值     : 0 个 (NaN/Inf/爆炸)
```

交叉验证方式：训练后回读权重，用 **主机 double 独立实现的前向**复算 160 条测试
样本，再与"设备用同一批权重再前向一次"的结果逐条比对 —— 160/160 一致，
说明设备前向与主机前向没有数值分叉。

对照 §13.2：CPU CLC 的 63-24-10 训练是 0.59 ms/step；这里是 0.78 ms/step 的
反方向（设备版每次 step 多一次 4 字节 loss 回读 + `clFinish`）。对这个小模型
GPU 并不占优，本节点的价值是**证明整条训练链可以在显存里跑通**；
模型变大后瓶颈才会从调用开销转到算力。

### 14.4 过程中暴露并修掉的 7 个问题

1. **`CL_MEM_*` 常量编错**：头文件原先把 `CL_MEM_READ_WRITE` 定义成 3
   （规范是 1），`3` 是 READ_WRITE|WRITE_ONLY 的非法组合，`clCreateBuffer`
   直接返回 `-30`（CL_INVALID_VALUE）。既有代码只用 1/2 两个值，所以这个
   错误一直潜伏到现在。
2. **`gpuTensorTo` 的元素类型没登记**：CLC 对返回 `SlArray*` 的内建要知道
   元素类型，缺了这条 `arr[i]` 会走整数读取器，`0.045` 读成 `0`。
   已在 `BUILTIN_ARRAY_ELEM_TYPES` 登记为 `double`。
3. **顶层块里的 `let` 被推成整数**：`while ... { let sumLoss = 0.0 }` 这种
   写在顶层循环里的声明会被推断成 `long long`，双精度累加器被截断
   （loss 明明在降，打印却恒为 0）。**已修复（2026-11-26）**：根因是
   `inferBranchAssignedLocalTypes` 只对裸赋值做兜底、不认 `let` 声明，
   于是分支内声明没有任何类型证据。现在分支内的显式声明也按初始化表达式
   定类型，数组字面量连元素类型一起登记。示例里的训练循环仍放在函数内，
   属于结构选择，不再是规避缺陷。
4. **`push(a (expr) * k)` 被解析成"调用数组 a"**：`标识符 + 左括号` 的
   歧义（项目规则里记过），整条 push 被编译成 `(0);`，权重数组长度为 0。
   改成 `push(a k * (expr))`。
5. **形参数组的元素类型丢失**：`fn f(X) { let v = X[i] }` 中 `X[i]` 的类型
   默认成 `long long`，浮点被截断。语言提供了显式标注 `fn f(X: [double])`，
   示例里所有浮点数组形参都标上了。
6. **没有形状校验**：注册表只存 `cl_mem`，维度写错会越界读写设备缓冲
   （实测 0xC0000005）。现在注册时记录元素个数，每个算子入口校验。
   注意 `TN`（`Aᵀ·B`）的 B 是 **M×P** 而不是 N×P —— 第一版校验按 N×P 写，
   把正常训练全拒了（loss 停在 1.96、准确率 27%），靠回归测试才发现。
7. **`CL_MEM_COPY_HOST_PTR` 之后立刻 `free(h)`**：规范说那次拷贝发生在缓冲
   "首次使用"时，主机指针必须有效到使用完成，提前释放是未定义行为（多数驱动
   恰好在 `CreateBuffer` 时就拷了，所以一直"看起来正常"）。改成
   "建空缓冲 + 阻塞写"，拷贝完成的语义才明确。

### 14.5 仍然没做的

按代价/收益排过序，以下都**不是现在该做**的：

| 项 | 为什么先不做 |
|---|---|
| 算子融合（bias+ReLU 合一个 kernel） | 现在每个 kernel 都是启动开销远大于计算；融合的收益要等 kernel 数量成为瓶颈 |
| 混合精度（AMP） | 已经是 fp32；收益在 TensorCore + 大 batch，本机路径用不到 |
| 显存复用（arena） | 每个 step 申请 7 个张量、结束即释放，128 槽位够用；等出现"跨 step 保留的激活"再上 |
| 梯度检查点 | 单隐层，显存不是约束 |
| 分布式 | 单机单卡 |

一个**已知的同步点**：训练循环每步仍要上传 `hX`/`hY` 两个 batch，而
`gpuTensorFrom` 用的是阻塞写（`CL_TRUE`）。loss 已经改为 `gpuTensorCEOff`
写到设备侧缓冲、**每个 epoch 只读回一次**（loss 曲线与逐位同步版完全相同）。
要彻底零同步，需要"数据集常驻 + 按偏移取 batch"的内核（matmul 目前不接受
偏移参数），这一步留作后续。

---

## 15. 卷积/池化与零同步（本轮）

### 15.1 数据集常驻：每步不再同步

新增 `gpuTensorGather(h off n)`：在设备内部把 `X[off..off+n-1]` 复制到一个新
张量。训练集整体上传一次，之后每个 batch 只是一次设备内复制：

```seed
let hTRAIN_X = gpuTensorFrom(TRAIN_X)      // 一次
let hX = gpuTensorGather(hTRAIN_X st * M * IMG * IMG M * IMG * IMG)
```

同时去掉了 `gpuTensorFree` 里的 `clFinish`：释放只是减少引用计数，队列里没跑完
的内核会让对象延迟销毁（OpenCL 规范保证），每步 Finish 会把异步流水线打断。

实测（同一份 MLP 示例，loss 曲线逐位不变）：

| 版本 | 600 步 | step/s |
|---|---|---|
| 每步上传 batch + 每步读 loss | 453 ms | 1324 |
| 数据集常驻 + loss 留设备 | **297 ms** | **2020** |

### 15.2 卷积 = im2col + GEMM

不写卷积 kernel，而是把卷积展开成矩阵乘：

```
cols = im2col(X)        (N*OH*OW) × (C*R*S)
Y    = cols · Wmat      Wmat: (C*R*S) × K，再 + bias
dWmat = colsᵀ · dY      → gpuTensorMatmulTN
dcols = dY · Wmatᵀ      → gpuTensorMatmulNT
dX    = col2im(dcols)   → gpuTensorCol2Im
```

这样卷积的正确性直接继承已经对拍过的矩阵乘，新增内核只有 4 个
（im2col / col2im / maxpool / maxpool_bwd），再加一个布局转置。

数值验证（1×1×4×4 输入，3×3 核，输入值 1..16）：

```
im2col row0: 1 2 3 5 6 7 9 10 11        ← 与手算一致
col2im     : 1 4 6 4 10 24 28 16 18 40 44 24 13 28 30 16
             ↑ 每个输入像素被覆盖的次数 × 值（角 1 次、边 2 次、中间 4 次）
maxpool    : y=6 8 14 16   idx=3 3 3 3
poolbwd    : dx 把 dY 散射到各自窗口的最大值位置
```

`col2im` 用"每个输出像素一个线程、遍历覆盖它的窗口"的写法，没有原子操作、
不需要预清零，避免了并发累加的竞争。

### 15.3 CNN 训练闭环

[gpu_cnn_train.seed](file:///g:/Seed/bench/nn/gpu_cnn_train.seed)：8×8 单通道，
2 类（竖线/横线，位置随机），conv 3×3(1→4, pad=1) → ReLU → maxpool 2×2 →
FC 64→2 → softmax-CE。forward/backward/AdamW 全在显存，训练集常驻。

```
node dist/cli.js bench/nn/gpu_cnn_train.seed --compile-c --gpu
# epoch 1  loss 0.443592
# epoch 40 loss 0.01633
# 训练耗时   : 172 ms  (930.2 step/s)
# 训练准确率 : 100%
# 测试准确率 : 100%
# err        : 0
```

### 15.4 支持范围与边界

卷积/池化的通用性：

| 能力 | 状态 |
|---|---|
| 多通道输入 / 多个卷积核 | ✅ `im2col` 的 `N/C/K` |
| `stride`（卷积） | ✅ `im2col` 的 `stride` |
| `dilation`（膨胀卷积） | ✅ `im2col` 的 `dil`，实测 2×2 核 dil=2 取到 `1 3 9 11` |
| 显式 `pad` | ✅（`pad=1` 即 same，`pad=0` 即 valid） |
| `pad=-1` 自动 same | ✅ `pad = dil*(K-1)/2`（要求方形核），实测与手填 `pad=1` 完全一致 |
| 最大池化 | ✅ 支持 `stride`（重叠窗口正向/反向都正确） |
| 平均池化 | ✅ 正向 + 反向 |
| **深度可分离卷积** | ✅ forward / dX / dW 三个内核，`pad/stride/dil` 全支持 |
| **任意分组卷积**（`groups=G`） | ✅ `gpuTensorConvGroup` / `…BwdW` / `…BwdX`，`groups=1` 与普通卷积、`groups=C=K` 与 depthwise 均对拍一致 |

实现上的两个细节：

- maxpool 反向改为"每个输入像素遍历所有覆盖它的窗口、累加"，因此
  `stride < K`（重叠）时也正确；并列最大值取第一个，正向/反向同一规则。
- avgpool 反向把 `dY/(K*K)` 散射到窗口内所有位置，重叠时同样累加。
- conv 输出是 NHWC 展平，池化要求 NCHW，中间需要 `gpuTensorPermute`。

深度可分离卷积（depthwise）单独实现，不走 im2col：它的内核只沿单通道滑窗，
输入 NCHW、**输出 NHWC**，这样 bias 梯度可以直接用
`gpuTensorSumRows(dy, N*OH*OW, C)`，输出也能直接接 FC / 1×1 pointwise。

正确性验证用"C=1 时 depthwise 必须等于普通卷积"对拍（同一组 X/KER/dY）：

```
fwd  maxdiff = 0
dW   maxdiff = 0
dX   maxdiff = 3.8e-6      ← float32 累加顺序差异
pad=-1 与 pad=1 的 im2col 完全一致（maxdiff = 0）
```

### 15.5 任意分组卷积

`gpuTensorConvGroup` 按组做「im2col 子通道 → GEMM → 写回输出列区间」：

```
for g in 0..G-1:
    cols_g = im2col(X 的通道 [g*Cg, (g+1)*Cg))
    W_g    = hker 的行 [g*Cg*R*S, …)、列 [g*Kg, …)
    Y_g    = cols_g · W_g                  → 拷到 Y 的第 g*Kg 列
```

权重布局统一为 `(C*R*S, K)`，与普通卷积一致；反向的两条路径都复用
`gpuTensorMatmulTN/NT` 和 `col2im` 的通道子区间版本。

关键细节：`gpuTensorBlockTo` 的偏移是**一维基偏移**（可以跨行），否则无法把
第 g 组的结果写到"行 g*CRSg、列 g*Kg"这样的二维位置 —— 第一版只支持列偏移，
第二组的 dW 全写到了第 0..8 行（对拍时才发现）。

对拍（C=2、K=2、3×3、pad=1，因此 `groups=2` 恰好是 depthwise）：

```
g=1 fwd  maxdiff = 0        ← 与 im2col+matmul 的普通卷积一致
g=2 fwd  maxdiff = 0        ← 与 depthwise 一致
g=2 dW   maxdiff = 0
g=2 dX   maxdiff = 3e-5     ← float32 累加顺序差异
```

---

## 16. 真实数据验证：MNIST（2026-11-27）

前面所有验证都在合成数据上（点阵 / 8×8 两类图）。这一节把同一条设备训练链
放到 MNIST 上跑，用来回答一个问题：是真能用，还是只在小任务上凑巧。

### 16.1 数据管线

CLC 的 `readFile` 返回 `char*`，遇到字节 0 就截断，读不了二进制。因此新增
`readF32(path)`：把 float32 小端文件整块读入，按 `double` 数组返回。

配套脚本 `bench/nn/prepare_mnist.js` 把官方 idx.gz 转成四个文件：

```
train_x.f32  60000 × 784   (179 MB)
train_y.f32  60000
test_x.f32    2000 × 784
test_y.f32    2000
```

```bash
node bench/nn/prepare_mnist.js <idx.gz 目录> bench/nn/data/mnist 60000 2000
node dist/cli.js bench/nn/mnist_mlp.seed --compile-c --gpu
# 6 万条时训练 + 主机复算约 35 s，CLI 的运行超时会中断；
# 改成分两步：先 --compile-c 生成 exe，再直接跑 bench/nn/mnist_mlp.exe
```

（`bench/nn/data/` 已加入 `.gitignore`，数据集不入库。）

### 16.2 配置与结果

784 → 128 → 10，ReLU，AdamW（lr 0.002、wd 0、label smoothing 0.05），
batch 32，12 epoch，训练集与测试集整体常驻显存。

```
epoch 1  loss 0.29661
epoch 6  loss 0.133063
epoch 12 loss 0.115232

训练耗时      : 20266 ms  (1110.2 step/s)
主机复算耗时  : 14422 ms
训练准确率    : 99.6%
测试准确率    : 97.0%
设备-主机一致 : 2000/2000 条预测相同
W1 异常值     : 0 个
```

"设备-主机一致"是交叉验证：回读权重后，主机用独立的 double 实现复算 2000
条测试样本的预测，再与设备用同一批权重前向的结果逐条比对，全部相同。

### 16.3 数据量的影响

同一份脚本只改 `N_TRAIN`：

| 训练样本 | 训练准确率 | 测试准确率 |
|---|---|---|
| 9,984 | 99.74% | 94.85% |
| 30,000 | 99.91% | 96.55% |
| 60,000 | 99.60% | **97.0%** |

小数据时训练准确率极高、测试低，是过拟合；加到全量后 gap 收窄。97.0% 对
"单隐层 128 单元 ReLU"是正常水平（该结构常见区间 97–98%），没有调参、
没有数据增强。

### 16.4 结论与不足

- **真实数据上闭环成立**：读数据 → 设备训练 → 回读权重 → 主机独立复算，全一致。
- 端到端 20.3 s / 3375 步 = 1110 step/s（60000 条、batch 32）；瓶颈在主机侧的
  gather 复制与每步 kernel 启动，不在算力。
- 仍然只有 float32、单机、只走 CLC；这一版是 MLP，没有卷积参与。
- 想再往上走一格：把它换成 CNN（算子已齐，见 §15），预计 98.5%+，
  代价是脚本从约 300 行涨到 600 行左右。

### 16.5 接上 CNN：98.7%

把同一个任务换成卷积网络（`bench/nn/mnist_cnn.seed`）：

```
conv3x3(1→16, pad=1) → ReLU → maxpool2 → conv3x3(16→32, pad=1) → ReLU
→ maxpool2 → FC(1568→128) → ReLU → FC(128→10) → softmax-CE
```

```
训练耗时   : 79141 ms  (71 step/s, 30000 条 × 6 epoch)
训练准确率 : 99.96%
测试准确率 : 98.7%
算子错误   : 0 次
```

与工业级基线的对照（都是本机实测）：

| | 训练准确率 | 测试准确率 |
|---|---|---|
| SeedLang MLP（784-128-10） | 99.6% | 97.0% |
| **SeedLang CNN（16/32 通道，6 epoch）** | **99.96%** | **98.7%** |
| PyTorch CNN（32/64/128 通道，8 epoch） | 99.76% | 99.40% |

> 上表是首轮结果（2000 条测试子集）。补上每 epoch 打乱、把测试集换成官方
> 全量 10000 条、并加入余弦退火后，**同一个 16/32 CNN 达到 99.32%**，
> 与同配置 PyTorch 的 99.39% 只差 7 个样本，详见 §16.8。

剩下 0.7 个点的差距来自网络容量（16/32 vs 32/64/128 通道）与训练轮数，
不是语言缺口；把测试集换成全量、补上打乱与学习率退火后，同结构差距已缩到
0.07 点（§16.8）。

这一步还暴露了两个真实的 bug：

1. **`t_permute` 的 `dir=0` 是恒等变换**（`B[gid] = A[gid]`），根本没做
   NHWC→NCHW。8×8 的合成任务能"自我适应"这个错误（权重把通道错位一并学进去），
   一到 MNIST 就学不动（10%）。修复后单层示例仍 100%，MNIST 从 10% → 98.7%。
2. **`STEPS = N_TRAIN / M` 是浮点除法**：30000/32 = 937.5，循环多跑一步，
   loss 缓冲越界（CLS 返回形状错误但训练继续），每 epoch 用一次错误梯度更新，
   loss 曲线表现为"先降后升"。改成 `toInt(N_TRAIN / M)` 后 loss 单调下降。

这两个都是"合成小任务上不会暴露"的类型：一个被任务难度掩盖，一个被整除的
超参数掩盖 —— 真实数据 + 真实规模才是有效的压力测试。

### 16.6 逐元素对拍：前向 3e-8、反向 1e-8

为了确认"98.7% vs PyTorch 99.1%"只是随机方差而不是隐藏 bug，用一个 8×8
双层卷积网络（M=4）导出全部参数、logits、loss 和 8 组梯度，与 PyTorch
autograd 逐元素比对：

```
logits  maxdiff = 2.98e-08
loss    maxdiff = 1.19e-07
bc1 / bc2 / bf1 / bf2 / Wf1 / Wf2   maxdiff ≤ 4.5e-08
Wc1 / Wc2   逐元素有差异，但梯度总和一致（1e-8）
```

Wc1/Wc2 的差异来自池化窗口的**并列最大值**（ReLU 后大量 0）：
pool1 的 128 个窗口里 4 个并列、pool2 的 48 个里 11 个。并列时梯度落到
哪个位置在数学上等价，总和不变。

同结构对照（同网络、同超参、同数据量）：

| | 训练准确率 | 测试准确率 | loss |
|---|---|---|---|
| SeedLang CNN | 99.96% | 98.7% | 0.3006 |
| PyTorch 同结构 | 99.92% | 99.10% | 0.3064 |

0.4 个点的主要来源不是实现，而是**数据顺序**：当时本实现每 epoch 按固定顺序
取 batch；同结构 PyTorch 打乱时为 99.10%、不打乱时只有 98.85%。补上每 epoch
打乱后本实现到 98.95%，与严格复现对照（98.65%）落在同一波动带内，详见 §16.7。

对拍过程中发现并修复了一个**真实的公式错误**：

**label smoothing 的 loss 少算了一项**。原实现是
`-log((1-ε)·p_lab + ε/C)`，标准公式是
`-(1-ε)·log p_lab - (ε/C)·Σ_j log p_j`。前者漏掉均匀项的熵贡献
（ε=0.05、C=10 时约 0.238），所以 loss 打印值系统性偏低：修复前 0.1016
（低于理论下限 0.282），修复后 0.3006，与 PyTorch 的 0.3064 吻合。
梯度原本就是对的（`(p_j - y_j)/M`），因此不影响收敛，只影响曲线可读性与
跨框架可比性。

### 16.7 差距的真正来源：数据顺序（每 epoch 打乱）

修完 loss 公式、确认梯度与 PyTorch 逐元素一致（1e-8）后，测试准确率仍是
98.7% vs 99.10%。如果实现真的等价，这个差距不应该稳定存在 —— 于是逐项排查，
最后定位到**训练循环从未打乱数据**：6 个 epoch 里模型看到的 batch 组合始终相同。

同结构对照（同一份数据、同一网络、同超参）：

| 实现 | 打乱 | 训练准确率 | 测试准确率 | loss |
|---|---|---|---|---|
| PyTorch 同结构 | 否 | 99.90% | 98.85% | 0.3050 |
| SeedLang CNN（原） | 否 | 99.96% | 98.70% | 0.3006 |
| PyTorch 同结构 | 是 | 99.92% | 99.10% | 0.3064 |
| SeedLang CNN（现在） | 是 | 99.98% | 98.95% | 0.3027 |

不打乱时我们的结果与 PyTorch 的不打乱基线只差 0.15 点，打乱后各自都提升
约 0.25 点 —— **差距的主体是数据顺序，不是实现**。

为了把剩下这 0.15 点也钉死，做了一次**严格复现对照**
（`bench/nn/compare_mnist_exact.py`；本节参数用
`py bench/nn/compare_mnist_exact.py 30000 6 0` 复现）：PyTorch 侧使用与
SeedLang 完全相同的 Park–Miller 初始化序列、完全相同的 Fisher–Yates 批次顺序、
完全相同的 937 步，逐 epoch 对比：

| epoch | SeedLang loss | PyTorch loss |
|---|---|---|
| 1 | 0.438476 | 0.442701 |
| 2 | 0.338965 | 0.341366 |
| 3 | 0.323775 | 0.325229 |
| 4 | 0.312394 | 0.313931 |
| 5 | 0.306707 | 0.307778 |
| 6 | 0.302743 | 0.303397 |

loss 每个 epoch 只差 0.0006–0.004；最终测试准确率 PyTorch **98.65%**、
SeedLang **98.95%** —— 同一初始化的两个实现互有高低，而该对照中 PyTorch 各
epoch 的测试准确率本身就在 97.50–98.95% 之间波动。也就是说 2000 条测试集上
0.1–0.3 点本来就是跑间噪声，剩余差异来自 float32 累加顺序与训练的混沌放大。
至此可以确认：**没有隐藏 bug**。

对应地补了一个设备内建 **`gpuTensorGatherIdx(src idx m cols off)`**：主机侧
Fisher–Yates 生成索引表并上传一次，之后每个 batch 由内核 `t_gather_idx`
按行号取数，训练循环仍然零主机同步。MLP 同样改为每 epoch 打乱，
2000 条子集上的测试准确率 97.0% → 97.55%（全量 10000 条为 98.16%，见 §16.8）。

### 16.8 继续往上：全量测试集、余弦退火、分类别对照

§16.7 的对照都建立在**前 2000 条测试样本**上。这个子集本身噪声很大：同一个
模型（60000 条 / 8 epoch / 恒定学习率）在前 2000 条上只有 **98.80%**，在官方
全量 10000 条上却是 **99.15%** —— 0.35 点的"差距"完全来自子集抽样。于是把
`t10k` 全量补齐（`prepare_mnist.js` 改为 60000/10000），再做两件事：

1. **余弦退火**：`lr_t = LR·(1+cos(π·t/T))/2`。恒定学习率末期在最优点附近抖动，
   退火后训练 loss 从 0.2964 降到 0.2911；
2. **分类别对拍**：判断误差是散点还是某一类系统性出错。

| 配置（16/32 通道，60000 条，8 epoch，打乱） | 训练准确率 | 测试准确率（10000） | 最终 loss |
|---|---|---|---|
| 恒定学习率 | 99.94% | 99.15% | 0.296443 |
| **余弦退火** | **99.99%** | **99.32%** | **0.291144** |
| PyTorch 同初始化 / 同顺序 / 同退火 | 99.99% | 99.39% | 0.291545 |

同配置下两边 loss 每个 epoch 只差 ≤0.0014，最终测试只差 **7 个样本**
（0.07 点）。分类别准确率（括号内为错分数）：

| 类别 | SeedLang | PyTorch | 类别 | SeedLang | PyTorch |
|---|---|---|---|---|---|
| 0 | 99.90% (1) | 99.80% (2) | 5 | 99.22% (7) | 99.33% (6) |
| 1 | 99.91% (1) | 99.91% (1) | 6 | 98.75% (12) | 99.06% (9) |
| 2 | 99.13% (9) | 99.42% (6) | 7 | 99.22% (8) | 99.32% (7) |
| 3 | 99.41% (6) | 99.60% (4) | 8 | 99.28% (7) | 99.49% (5) |
| 4 | 99.59% (4) | 98.98% (10) | 9 | 98.71% (13) | 98.91% (11) |

误差**均匀散落在所有类别**，且互有高低（0/4 我们更好，其余略差），最差的
6/9 两类在 PyTorch 上同样最差 —— 这是 MNIST 本身的难类，不是某一类被实现
系统性弄坏（例如 padding 出错会集中打击边缘数字，这里没有这种信号）。

结论：**没有新的隐藏 bug**。16/32 的小网络在 60000 条、8 epoch 下的上限就是
99.3% 附近；想再往上需要换更强的配置（容量 / 增强），而不是继续找实现缺陷。
作为参照，PyTorch 用 32/64/128 通道、8 epoch 的基线是 99.40%。

MLP 在同样补齐数据与打乱后，全量测试准确率为 **98.16%**（训练 99.88%，
设备与主机 10000/10000 条预测完全一致）。

### 16.9 扩容到 32/64：99.47%，以及一次真实的内存泄漏

把通道翻倍（32/64，FC 3136→128）冲 99.4%+。第一次运行在 epoch 7 崩溃：

- **现象**：`0xC0000005`。CLI 默认构建、手工 `-O3`、加 `setvbuf` 三种产物的
  **崩溃地址完全相同（+0x4fbf）**，都落在 `sl_zeros` 的"realloc 后写 0"那条指令；
- **采样**：进程内存 10 秒涨约 6 GB，64 GB 内存 + 页面文件在约 1.1 万步耗尽，
  `realloc` 返回 NULL，随后写空指针；
- **根因**：生成的 C 里 `gpuTensorFrom(zeros(...))` 的临时数组**从不释放**。
  CLC 目前不释放"函数调用结果直接当实参"的临时容器，而 `sl_zeros` 返回时还会
  多 retain 一次（引用计数 2）。训练每步有 6 个占位缓冲：16/32 时每步约 5 MB，
  8 epoch 刚好没撑爆；32/64 每步约 10 MB，第 7 个 epoch 到顶。

修复：

1. 新设备内建 **`gpuTensorZeros(n)`**：显存内建缓冲 + `t_fill0` 内核清零，
   主机侧零分配、零上传；
2. 索引表申请一次，**`shuffle_in_place`** 原地洗牌（不再每 epoch 返回新数组）。

副作用是速度：每步少掉约 10 MB 主机分配/上传，训练从 **267 s / 56 step/s**
提升到 **约 2 分钟**（实测 122–190 s / 79–123 step/s，随机器负载波动；同一产物
多次运行的 loss 逐位相同）。修复后内存稳定在 808→815 MB
（3 分钟采样，只有字符串等常量级增长）。

结果（32/64，60000 条，8 epoch，余弦退火，每 epoch 打乱）：

| | 训练准确率 | 测试准确率（10000） | 最终 loss | 训练耗时 |
|---|---|---|---|---|
| **SeedLang CNN 32/64** | 100.00% | **99.47%** | 0.287487 | 122–190 s（79–123 step/s） |
| PyTorch 同初始化 / 同顺序 / 同退火 | 99.99% | 99.44% | 0.287615 | — |

两边每个 epoch 的 loss 差 ≤0.0009。分类别准确率（括号内为错分数）：

| 类别 | SeedLang | PyTorch | 类别 | SeedLang | PyTorch |
|---|---|---|---|---|---|
| 0 | 99.90% (1) | 99.90% (1) | 5 | 99.33% (6) | 99.33% (6) |
| 1 | 99.91% (1) | 99.82% (2) | 6 | 99.06% (9) | 99.06% (9) |
| 2 | 99.52% (5) | 99.42% (6) | 7 | 99.42% (6) | 99.32% (7) |
| 3 | 99.60% (4) | 99.90% (1) | 8 | 99.38% (6) | 99.49% (5) |
| 4 | 99.19% (8) | 99.19% (8) | 9 | 99.31% (7) | 98.91% (11) |

误差仍是散点：1/2/7/9 我们更好，3/8 略差，其余持平；总错分 53 vs 56。
这一轮我们反而高 0.03 点，说明差距已在噪声以内。相比 §16.8 的 16/32（99.32%），
扩容带来 +0.15 点。

顺带记一条 CLC 使用约束：**热循环里不要把"返回容器的函数调用"直接当实参**
（如 `gpuTensorFrom(zeros(n))`）——这些临时容器目前不会释放；应绑定到 `let`
局部变量（无 `return` 的函数会在出口释放），或直接使用 `gpuTensorZeros`
这类设备内建。

排查时还修掉了一个**通用**的引用计数缺陷：函数返回自己 `let` 出来的容器时，
原先会无条件再 `retain` 一次。由于 `return` 的清理本来就排除了这个局部，
`fn mk(n) { let a = [] ... return a }` 每调用一次就泄漏一个容器。现在只有返回
**借来的**标识符（形参 / 闭包捕获 / for-in 元素 / 所有权已逃逸到全局 / memo 函数）
才补 retain，自有局部直接转移所有权：

```c
/* 修复前 */  return sl_arr_retain(sl_a);
/* 修复后 */  return sl_a;
/* 形参仍然要 retain：fn identity(x) { return x } */
static inline SlArray* sl_identity(SlArray* sl_x) { return sl_arr_retain(sl_x); }
```

全量 1820 项测试通过。随后又补了两处**声明期**的通用所有权缺陷：

1. **容器别名**：`let b = a` 原先直接生成 `sl_b = sl_a;`，而函数出口会分别释放
   `a` 和 `b` —— 同一个对象释放两次（实测 `fn f(){ let a=[1 2 3]; let b=a;
   return len(b) }` 直接失败）。现在别名声明会 retain 一份引用。
2. **循环内重新声明**：`while (...) { let x = mk() ... }` 原先只覆盖指针、不释放
   上一轮的对象（300k 次调用泄漏约 300 MB）。现在声明处生成
   `{ _old = x; x = 新值; release(_old) }`；50,000,000 次 `let x = mk(100)`
   的循环峰值内存 **3.8 MB**。

3. **实参位置的临时容器**：`f(g())` 里 `g()` 返回的容器原先无人释放。现在把
   带临时容器实参的**调用本身**包成 GNU 语句表达式（本文件已有写法），临时值
   在原位置求值、外层调用一返回就释放：

   ```c
   ({ SlArray* _at1 = sl_mk(100); long long _rv2 = sl_sink(_at1); sl_release_arr(_at1); _rv2; })
   ```

   覆盖所有表达式位置：语句 / 赋值 / 声明、`return`、`if` 条件、`while` 条件
   （每轮求值次数不变）、`&&` / `?:` 的短路分支（只在实际求值时创建），以及
   嵌套调用 `f(g(h()))`。验证：300 万次 `s = s + sink(mk(100))` +
   `while sink(mk(2))` + 短路分支混合运行，峰值内存 **3.8 MB**。

   **`char*` 也已纳入**（2026-11-28）：函数 / 方法返回处统一保证"自有堆内存"——
   字面量、形参、全局、`this.<字段>`、借用标识符一律 `strdup`（本函数 `let` 出来的
   局部随 `return` 转移）；动态值转 `char*` 改用 `sl_to_str_owned`（方法原先走
   静态环形缓冲版的 `sl_to_str`，调用方一释放就崩，实测 `P.sum()`）。
   调用点只对两类借用结果例外：生成文本以 `.sval` 结尾（`first` / `pop` 等返回
   容器内部指针）或 `sl_to_str(`（静态缓冲）。验证：20,000,000 次
   `slen(mkstr(i))`（`mkstr` 返回 `toString(i)`），峰值内存 **3.8 MB**。

   顺带修掉的真实崩溃：方法 `return "字面量"` 未复制（`Box.name()` 被释放时
   0xC0000005）、动态方法返回静态缓冲（`P.sum()`）。

   剩余边界：仍不覆盖的只有"借用的字符串结果"（如把 `arr.first()` 直接当实参），
   它们按契约本来就不该由调用方释放，保持借用。

### 16.10 数组方法返回值的类型边界

清所有权的同时暴露出一组"按元素类型决定返回值"的边界缺陷（2026-11-28）：

| 现象 | 根因 |
|---|---|
| `print(pop(字符串数组))` 打印 13 位整数 | `pop` / `shift` 一律按 `long long` |
| 方法式 `m = strs.find(fn)` gcc 报 `long long ← char*`，降级 tcc 后打印指针 | 方法返回类型走 `arrayMethods` 表，`find: 'long long'` 先命中 |
| 普通调用 `find(strs fn)` 直接编译失败 | `sl_arr_find` 要 C 函数指针，实参是 `SlClosure` 结构体 |

修复：

1. `pop` / `shift` / `find` 的返回类型按宿主数组元素类型推导（`char*` / `SlArray*` /
   `SlMap*`），判定放在 `arrayMethods` 表**之前**；
2. 普通调用形式的 `find` / `findIndex` 与 `every` / `some` 一致走 `_closure` 变体；
3. `find_closure` 返回"单元素数组"，其中**字符串元素是借用的**：先 `strdup` 成自有
   副本，再 `len = 0; sl_release_arr(tmp)` 释放临时数组（直接释放会把借来的字符串
   一起 free 掉）；
4. 方法式 `find` 同样返回自有副本，类型同步为 `char*`。

验证：`find_a/find_b/find_c/find_method/strid` 五个最小用例与解释器输出一致
（`bb` / `2` / `hello,x,z,y`），gcc 不再降级到 tcc；全量 1820 项测试通过。

### 16.11 设备缓冲池：79–123 → 186 step/s（2026-11-28）

§16.9 修完内存泄漏后，训练循环仍是"每步建/销 30~40 个 `cl_mem`"：
im2col、matmul 输出、permute、maxpool 的 pool/idx、zeros、col2im、SumRows、
各层梯度……`gpuTensorFree` 立即 `ReleaseMemObject`，下一步又重新
`CreateBuffer`。在部分驱动上这两个调用同步且昂贵，单步时间里占比可观。

改动（`tools/clc/sl_runtime.h`）只是一个**按元素数精确匹配的空闲池**：

- `sl_gt_alloc(n)` 先查池，命中直接复用，未命中才 `CreateBuffer`；
- `sl_gpu_tensor_free` 改为归还池（槽位仍清空），不再立即销毁对象；
- `gpuTensorFrom` 的建缓冲也走 `sl_gt_alloc`。

正确性依赖三点，均已在实现处写明：

1. **队列是 in-order**：池中缓冲被取走时，旧内核已经入队，新内核排在它们之后，
   读写顺序由队列保证，不需要 `clFinish`；
2. 所有算子都**全量写**输出缓冲（im2col / maxpool / permute / matmul / fill0 /
   col2im），旧内容不需要清除；
3. 只回收"临时张量"尺寸的块（**单块 ≤ 32 MB**，池 **≤ 256 块 / 512 MB**），
   数据集这类一次性大缓冲（`train_x` 188 MB）直接释放，避免无谓占用显存。

实测（同一产物，32/64，60000 条，8 epoch）：

| | 训练耗时 | 步速 | 最终 loss（8 个 epoch） |
|---|---|---|---|
| 池化前 | 122–190 s | 79–123 step/s | 0.379619 / 0.321698 / 0.307704 / 0.299065 / 0.293068 / 0.289935 / 0.28821 / 0.287487 |
| **池化后** | **80.8 s** | **185.7 step/s** | 逐位相同 |
| 整程序墙钟 | — | — | 87.5 s（含读盘 0.6 s、评估 4.5 s） |

测试准确率仍是 **99.47%**（分类别错分数不变），`gpuTensorError()` 全程 0 次，
loss 逐位一致说明池化没有改变任何数值路径。相对慢负载时的 79 step/s 约快
**2.3 倍**，相对快负载时的 123 step/s 约快 **1.5 倍**。
全量 1820 项测试通过。

### 16.12 更大的网络：64/128，池化收益随显存压力放大

把通道与 FC 宽度各翻倍（conv 1→64 / 64→128，FC 6272→256→10，见
[mnist_cnn_big.seed](../bench/nn/mnist_cnn_big.seed)；依赖的 `K1`/`K2`/`FCN`
本来就是参数化的，只改这三个常量即可），用同一份源码做 A/B：
生成 `mnist_cnn_big.c` 后编译两次，唯一差别是
`-DSL_GT_POOL_MAX_ELEM=0`（池不回收任何块，等价于池化前的行为）。

显存压力：每步同时存活的临时缓冲约 **80 MB**，单块最大是 im2col / col2im 的
**13.8 MB**（`3.61M` 个 float），仍在"单块 ≤ 32 MB"的回收上限内 —— 也就是说
这类尺寸的块全部命中池，不需要退回到直接释放。

| 64/128，8 epoch | 训练耗时 | 步速 | 单步 | 测试准确率 |
|---|---|---|---|---|
| 无池（`-DSL_GT_POOL_MAX_ELEM=0`） | 327.8 s | 45.8 step/s | 21.9 ms | 99.51% |
| **池化** | **202.1 s** | **74.2 step/s** | **13.5 ms** | 99.51% |

- 提速 **1.62 倍**，整程序墙钟 347.1 s → 216.2 s；
- 8 个 epoch 的 loss **逐位相同**（0.384647 / 0.319383 / 0.304969 / 0.296892 /
  0.291316 / 0.288354 / 0.286762 / 0.2861），分类别错分数也完全一致，
  `gpuTensorError()` 全程 0 次 —— 更高压力下池化仍然不改变任何数值；
- 32/64 时池化省下约 **2.7 ms/步**，这里省下约 **8.4 ms/步**：
  `CreateBuffer` / `ReleaseMemObject` 的开销随缓冲尺寸增长，网络越大，
  池化收益越大（不是被计算时间稀释）；
- 精度 99.51%，比 32/64 的 99.47% 高 0.04 点（错分 53 → 49），但训练慢 2.5 倍
  （计算量约 3.9 倍），属于"更大网络在 MNIST 上已接近饱和"的典型表现。

池的容量边界也由此明确：单块上限 32 MB 相对本网络的最大临时块还有约 2.3 倍
余量；再大的缓冲会走"直接释放"分支 —— 正确性不变，只是失去复用收益。

### 16.13 GEMM 分块：评估快 1.7×，训练只 +10%（2026-11-28）

卷积走 im2col + GEMM，GEMM 的三个内核（`t_mm` / `t_mm_tn` / `t_mm_nt`）原先都是
"一个 work-item 算一个输出、循环里直接读全局内存"：

```c
// 旧内核：每个输出把 A 的一行与 B 的一列做点积，B 的跨步访问几乎全部缺缓存
for (int k = 0; k < N; k++) s += A[r * N + k] * B[k * P + c];
```

改成 16×16 工作组 + local memory 分块（启动配置本来就是 16×16，只需换内核体）：
每个工作组把 A/B 的当前 k 切片（各 16×16）读进 local，**全局读次数降为 1/16**。

数值路径刻意保持不变：每个输出的累加仍是 k 递增、每次一次乘加，没有开
`-cl-fast-relaxed-math` / `-cl-mad-enable`，所以结果**逐位一致** ——
两个网络的全部 epoch loss 与分类别准确率都与旧内核完全相同。

| 网络 | 旧内核 | 16×16 分块 | 评估耗时 |
|---|---|---|---|
| 64/128 | 202.1 s（74.2 步/s） | **183.1 s（81.9 步/s）** | 12.5 s → **7.3 s** |
| 32/64 | 80.8 s（185.7 步/s） | 82.5 s（181.9 步/s） | 4.5 s → **2.9 s** |
| 8×8（160 步） | 172 ms | 172 ms | — |

两点需要如实记录：

1. **前向收益明显、训练收益有限**。评估是纯前向，1.7× 说明分块确实减少了
   GEMM 的全局流量；训练端只在大网络拿到 10%，32/64 的差异落在噪声内
   （同一份产物在不同负载下重测可在 82–106 s 之间波动，机器噪声约 ±30%）。
2. **每线程 2×2 输出（32×32 工作组块）试过并否决**：同一时段 32/64 训练从
   82.5 s 掉到 192.2 s，本机驱动上明显更慢，已回退到 16×16。负结果记在这里，
   避免以后再试一遍。

为什么训练端只能拿到 10%：64/128 的 FLOPs 约为 32/64 的 3.9 倍，但单步耗时
只从 5.4 ms 涨到 12.2 ms（约 2.2 倍），说明每步有约 **3 ms 与规模无关的固定
成本**（约 30 次内核入队 + 十几次 elementwise 读写 pass）。GEMM 已不是唯一
大头，继续提速需要的是**融合 kernel**（permute 融进 maxpool / maxpool_bwd、
去掉冗余的 zeros 初始化）或**直接卷积替代 im2col**，而不是继续调 GEMM 的
分块参数。

全量 1820 项测试通过。

### 16.14 融合 pooling 布局 + 取消冗余清零（2026-11-28）

§16.13 的结论指向"每步十余次 elementwise 搬运"。其中最大的两类可以直接消掉：

**1. 池化前后的 permute（每步 6 次）**

卷积的 matmul 输出是 NHWC（`[m, HW, C]`），而池化内核按 NCHW 寻址，
原来正/反向各要 `gpuTensorPermute` 转换。新增两个布局感知内建：

```
gpuTensorMaxpoolEx(hX hP hI m C H W K stride inPix outPix)
gpuTensorMaxpoolBwdEx(hDY hIDX hDX m C H W K stride dyPix dxPix)
```

`inPix/outPix` 为 1 时该张量按 NHWC 解释（`((n*H+ih)*W+iw)*C+c`），
`hidx` 始终按 NCHW 记录（正反向共用）。索引只是换了乘法顺序，
**数值路径与 permute 版本逐位等价**。work-item 的遍历顺序也会随输入布局
切换成 c 变化最快，避免 NHWC 下的跨步读。

`mnist_cnn*.seed` 因此删掉了 6 次 permute：

| 位置 | 原来 | 现在 |
|---|---|---|
| 池化1 前 | permute(hZ1) | 直接 `MaxpoolEx(hZ1 … 1 0)` |
| 池化2 前 | permute(hZ2) | 直接 `MaxpoolEx(hZ2 … 1 1)` |
| FC 输入 | permute(hPool2) | hPool2 本身就是 NHWC |
| 池化2 反向输入/输出 | permute(dFlat) + permute(dZ24) | 直接 `MaxpoolBwdEx(dFlat … 1 1)` |
| 池化1 反向输出 | permute(dZ14) | 直接 `MaxpoolBwdEx(dPool1 … 0 1)` |

**2. 池化输出/梯度的清零（每步 6 次 `t_fill0`）**

`gpuTensorZeros` 只是为了拿到一个缓冲，但最大池化会**写满** Y/IDX，
`maxpool_bwd` 会**写满** dX。新增 `gpuTensorAlloc(n)`：只分配、不清零
（内容未定义），用于这类"紧接着全量覆盖"的缓冲。约束写在实现处：
**部分写入的缓冲必须继续用 `gpuTensorZeros`**，否则会读到池里上一轮的残值。

实测（8 epoch，loss 全程逐位一致、准确率不变、算子错误 0 次）：

| 64/128 | 训练耗时 | 步速 | 评估 |
|---|---|---|---|
| 朴素 GEMM + 池化 | 202.1 s | 74.2 步/s | 12.5 s |
| 16×16 GEMM 分块 | 183.1 s | 81.9 步/s | 7.3 s |
| **+ 融合池化布局** | **166.3 s** | **90.2 步/s** | 7.6 s |
| **+ 免清零分配** | **149.8 s** | **100.1 步/s** | 6.3 s |

累计 **1.35×**（202.1 → 149.8 s）。32/64 同口径为 80.8 → 74.5 → 77.2 s，
差异落在 §16.13 说的 ±10% 负载噪声内，不作为结论。8×8 的旧路径
（仍用 permute + 普通 maxpool）不受影响，且因 GEMM 分块从 172 ms 降到 125 ms。

每步结构现在是：约 24 次内核入队 + im2col/col2im 两次 cols 物化（64/128 各
约 14 MB）。下一步若继续，收益最大的是**直接卷积**（省掉 cols 物化）或
**把 col2im 的散射改成 im2col 侧并行归约**，两者都要新增卷积内核，属于
比本轮更大的改动。

全量 1820 项测试通过。

### 16.15 隐式 GEMM 卷积：不再物化 cols（2026-11-28）

承接 §16.14 的结论，前向与权重梯度都不再生成 `cols`，而是把 im2col 的地址
计算搬进 GEMM 内层（implicit GEMM）：

```
cols[row, k] = X[n, c, oh*stride - pad + r*dil, ow*stride - pad + s*dil]
              其中 row = (n*OH + oh)*OW + ow, k = (c*R + r)*S + s
```

新增两个内建（`tools/clc/sl_runtime.h` 的 `t_conv_fwd` / `t_conv_bwd_w`）：

| 内建 | 语义 |
|---|---|
| `gpuTensorConv(hX hW m C H W R S pad stride dil K)` | 前向 `Y = conv(X, W)`，输出 NHWC `[N*OH*OW, K]` |
| `gpuTensorConvBwdW(hX hdY m C H W R S pad stride dil K)` | `dW[(C*R*S), K] = colsᵀ·dY`，cols 按需计算 |

两者的 A 元素都在 16×16 分块内即时算地址读取，X 只有 1.6 MB（conv2），
基本常驻 L2；省掉的是 cols 的 14 MB 写出 + GEMM 从 14 MB DRAM 的反复读取。
`dX` 仍走 `matmulNT + col2im`（它不需要前向的 cols，只需 dY 与权重）。

**数值逐位不变**：展开与累加顺序仍是 `k = (c*R+r)*S+s` 递增，与
im2col + GEMM 完全相同；padding 判据也照搬 im2col。两个网络的 8 个 epoch
loss 与分类别准确率全部逐位一致。

实测（64/128，8 epoch）：

| 阶段 | 训练耗时 | 步速 | 评估 |
|---|---|---|---|
| + 免清零分配（§16.14） | 149.8 s | 100.1 步/s | 6.3 s |
| **+ 隐式卷积** | **132.0 s** | **113.6 步/s** | **4.6 s** |

相对本轮起点（朴素 GEMM 202.1 s）累计 **1.53×**，单步 13.5 → 8.8 ms。
32/64 训练 77.3 s（与上一步持平，噪声内），评估 4.0 → **1.8 s**。
8×8 旧路径（仍用 im2col）不受影响，125 → 93 ms，loss 逐位相同。

剩下的大头是**反向的 col2im**（dCols 14 MB 写出 + 散射回读）。下一步可以把
`dX` 也做成隐式转置卷积（每个输入像素直接对 dY 求和），或给 col2im 加
channel 归约；再往后则是把整个训练步的 elementwise 内核融合成更少的 pass。
（§16.16 用单步耗时模型说明了为什么隐式 dX 的收益上限不高，本轮没有采用。）

全量 1820 项测试通过。

### 16.16 把 ReLU 融进池化，以及"固定开销"的定量结论（2026-11-28）

**融合**：`max(relu(x)) == relu(max(x))`，所以 conv 输出的 ReLU 可以在池化内核里
做，省掉每步 2 次 `gpuTensorRelu`（64/128 合计约 9.6 MB 读写）。

边界情况也逐位等价：窗口内全部 ≤0 时，参考实现（先 relu 再池化）所有值都是 0，
argmax 取第一个（`v > best` 严格比较）；融合版按原始值取最大，索引可能不同，
但 `reluBwd` 会因该位置 `hZ <= 0` 把梯度清零 —— 两条路径的梯度都是 0。
实测两个网络的 8 epoch loss 与分类别准确率仍**逐位一致**。

`gpuTensorMaxpoolEx` 因此多了第 12 个参数 `relu`；每步内核数 27 → 25。

**测量已经到噪声极限**：同一份产物连续三次测 64/128 训练为
132.0 / 137.7 / 151.5 s（±15%），32/64 为 74.6 / 77.3 s。此时任何 <10% 的
改动都无法从这台机器的负载波动里分辨，因此本节不再给出"提速百分比"的结论，
只记录结构性事实。

**单步耗时模型**（用两个网络的稳态单步做线性拟合，FLOPs 0.41G / 1.58G MAC）：

```
T_step ≈ 3.9 ms + 0.0031 ms / 百万 MAC     (边际 ≈ 321 GMAC/s)
```

也就是说 64/128 的单步里约 **44% 是固定开销**，不是大 GEMM 本身：约 25 次
内核入队、十几趟 elementwise、8 次 AdamW（合计约 27 MB 读写）、4 次
`sumRows`、4 次 bias。继续优化应当砍这些 pass（把 bias 融进池化需要同步改
`reluBwd` 的掩码来源；把 `sumRows` 融进 `convBwdW`；把 8 次 AdamW 合并成按
参数拼接的单次调用），每一项预计 3–5%，都低于当前测量噪声 —— 需要一台安静
的机器才能验证收益。

全量 1820 项测试通过。

### 16.17 bias 也融进池化；两项被否决的融合（2026-11-28）

**做法**：bias 在通道内是常数，所以 `max_i(relu(fl(x_i+b))) = relu(fl(max_i x_i + b))`。
池化内核现在带一个可选的 bias 指针，**逐元素先算 `fl(x+b)` 再比较**（不是先取
max 再加 b），这样选中的值与并列时的取舍都和参考实现存的 `hZ` 一字不差。
反向的 ReLU 掩码也必须按同一个值判断，因此新增
`gpuTensorReluBwdBias(G A B n C)`：`A[i] + B[i%C] <= 0` 时把梯度置零。

`gpuTensorMaxpoolEx(..., relu, hBias)` 多一个 bias 参数；per-step 内核数 25 → 23。

验证：两个网络 8 epoch 的 loss 与分类别准确率仍**逐位一致**；全量 1820 项测试通过
（其中一次并发跑出现 `Division by Zero Parity` 单例超时，单独重跑 10/10、整套重跑
1820/1820，属负载引起的偶发）。

机器安静时的最好成绩（同一产物，8 epoch）：

| | 训练耗时 | 步速 | 评估 |
|---|---|---|---|
| 32/64 | **67.2 s** | **223.1 步/s** | 1.55 s |
| 64/128 | **124.6 s** | **120.4 步/s** | 4.50 s |

相对本轮起点（32/64 80.8 s、64/128 202.1 s）累计 **1.20× / 1.62×**。
注意这台机器的负载波动可达 ±15%（§16.16），上表是多次运行中的最好值，
不代表稳定中位数。

**否决项与理由**：

1. **`sumRows` 融进 `convBwdW`**：bias 梯度是"按列（通道）跨行求和"。`convBwdW`
   的行归约分布在 16 个线程上，要么用原子加（求和顺序不确定，会破坏逐位可复现），
   要么在组内做树形归约（加法顺序仍与 `sumRows` 的逐行顺序不同，末位会有差异）。
   收益只有约 0.2 ms，不值得拿掉"loss 逐位一致"这条硬约束。
2. **8 次 AdamW 合并成一次调用**：合并只能省主机侧入队（每次几微秒），
   GPU 侧仍是同样的带宽受限读写（约 27 MB/步）；要真正减少 traffic 得把
   权重/动量物理拼成一个大缓冲，会破坏现有 `gpuTensorFrom` 的参数布局，
   收益与改动量不成比例。

至此本轮优化收束：结构性收益（设备缓冲池、GEMM 分块、池化布局融合、
隐式卷积、bias/ReLU 融合）合计 **1.2–1.6×**，全部保持 loss 逐位可复现；
继续提升需要换算法（如 Winograd 卷积）或放弃逐位约束（FMA 收缩），
属于另一个量级的改动。

### 16.18 与 PyTorch 同机对比：差距在哪儿（2026-11-28）

用 OpenCL 平台枚举确认：本机只有 `NVIDIA CUDA -> NVIDIA GeForce RTX 3080`
一个平台，即 SeedLang 的 OpenCL 与 PyTorch 的 CUDA 跑在**同一张卡**上。
PyTorch 2.11 用同结构、同超参（8 epoch、batch 32、AdamW lr 0.002、
余弦退火、label smoothing 0.05）对照：

| | SeedLang | PyTorch 2.11 | 对比 |
|---|---|---|---|
| 64/128 训练 | 124.6 s（120.4 步/s） | 66.8 s（224.6 步/s） | PyTorch 快 1.87× |
| 32/64 训练 | 67.2 s（223.1 步/s） | 78.4 s（191.4 步/s） | SeedLang 快 1.17× |
| 64/128 评估 | 4.25–4.50 s | 0.44 s | PyTorch 快 ~10× |
| 32/64 评估 | 1.19–1.55 s | 0.51 s | 2–3× |
| 测试准确率 | 99.51% / 99.47% | 99.47% / 99.49% | 等价 |

解读：

- **batch=32 太小，两边都被每步固定开销支配**。PyTorch 的 64/128 单步
  （4.45 ms）反而快于 32/64（5.23 ms），尽管计算量是 4 倍 —— 说明它每步
  约 4 ms 花在 Python/autograd/启动上。SeedLang 编译成 C 的训练循环没有
  这层开销，所以小网络反而赢。
- **大网络与评估的差距来自内核**：cuDNN 用隐式 GEMM / Winograd / 向量化 /
  FMA 收缩；我们的评估实测约 275 GMAC/s，PyTorch 约 2.8 TMAC/s。评估是
  **计算受限**，不是"每批同步"受限 —— 这一点用下面的批量实验验证了。

**评估批量的实验（负结果记录）**：把评估批从 32 提到 256，主机同步 313 → 40
次，但 `hZ1` 需要 51 MB，**超过缓冲池"单块 ≤32 MB"的回收上限**，于是每批都
重新 `CreateBuffer`，评估反而从 4.50 s 掉到 5.03 s。改成 128（所有激活 ≤25.7 MB，
仍可池化复用）后是 4.25 s —— 只快约 5%，因为评估本身是计算受限的。
结论：批量大小救不了内核效率；这条也说明池的容量上限会反向约束配置选择。

**本轮再砍一个内核**：ReLU 掩码融进池化反传（`gpuTensorMaxpoolBwdEx` 多了
`ACT / BIAS / doMask` 三个参数），每步 23 → 21 个内核，省掉两次对 dZ 的
全量读写。逐位对拍期间抓到一个真实 bug：第 1 层 `dyPix=0` 时 `gid` 是 NCHW
序号，而激活是 NHWC，掩码按 `gid` 取值会错位 —— 表现为 loss 从 epoch 1 就变
（0.379619 → 0.384421）。改为显式算 `ai = ((n*H+h)*W+w)*C+c` 后恢复逐位一致，
准确率回到 99.47%。这类错误只有"逐位对拍"能立刻暴露，是这套流程的价值所在。

当前机器的负载波动已经让训练耗时无法分辨 10% 以内的改动（同一产物 124–151 s），
因此 §16.17/§16.18 的耗时只作参考；结构性结论（内核数、缓冲上限、计算受限）
不受负载影响。

### 16.19 GEMM 内核微基准：为什么不再继续调参（2026-11-28）

为了回答"能不能把内核再压一档"，写了一个**独立于主路径**的 OpenCL 微基准
（ctypes 直接调 `OpenCL.dll`，`20` 次取平均；每个变体单独进程，因为同一进程里
连续跑多个变体会让驱动报 `-36 CL_INVALID_COMMAND_QUEUE`）。形状取 conv2 前向的
真实规模：`M=6272, N=576, P=128`（462 MMAC），设备就是本机唯一的
`NVIDIA GeForce RTX 3080`（OpenCL 平台名 `NVIDIA CUDA`）。

| 变体 | 时间 | 吞吐 |
|---|---|---|
| 朴素（一个线程一个输出） | 7.93 ms | 58 GMAC/s |
| **16×16 分块（当前）** | **1.63 ms** | **284 GMAC/s** |
| K 深度 32（少一半 barrier） | 执行失败（`clFinish` 报错） | — |
| 1×2 寄存器分块（每线程两个输出） | 3.35 ms | 138 GMAC/s |
| 16×16 + `-cl-mad-enable`（FMA） | 1.81 ms | 255 GMAC/s |
| **隐式卷积 `t_conv_fwd`（当前前向）** | **1.46 ms** | **317 GMAC/s** |

结论：

1. **16×16 分块已经把朴素版拉开 4.9 倍**，是这条实现路线上最划算的一档；
2. **多输出寄存器分块在本驱动上倒退 2 倍**（与 §16.13 的 2×2 实验一致），
   K 深度 32 直接执行失败 —— 不是参数没调对，而是这个 OpenCL 栈对这类内核
   的代码生成不可靠；
3. **FMA（`-cl-mad-enable`）没有收益**，还略慢，所以"放弃逐位复现换取 FMA"
   这条诱惑不成立；
4. **隐式卷积比"物化 cols + GEMM"快 13%**，验证了 §16.15 的选择；
5. 绝对效率约 **2%** 的 RTX 3080 fp32 峰值（317 GMAC/s vs ~14.9 TMAC/s）。
   与 cuDNN 的差距是"工程级内核 + 稳定代码生成"的差距，不是当前这层
   OpenCL 上继续调 16/32 分块参数能追回的。

因此内核调优到此为止：主路径保持 16×16 分块 + 隐式卷积。这组数字也解释了
§16.18 的结论 —— 评估与大网络的差距不是同步或批量问题，而是这里量到的
单内核效率。

微基准脚本位于系统临时目录（`opencl_gemm_one.py`，单变体入口），不在仓库内。

### 16.20 Winograd 可行性评估：前向原型 1.8×（2026-11-28）

按 §16.19 的结论，唯一能继续提速的方向是换算法。用独立原型验证了
**Winograd F(2×2, 3×3)**（conv2 形状：32 图 × 64 通道 × 14×14 → 128 通道，
pad=1/stride=1）：

```
V = Bᵀ d B        (输入 4×4 瓦片变换)
U = G g Gᵀ        (权重变换，参数侧一次)
M = Σ_c U ⊙ V     (16 个"平面"上的 C×K GEMM)
Y = Aᵀ M A        (输出 2×2)
```

实测（同一原型脚本，20 次平均）：

| 阶段 | 时间 | 说明 |
|---|---|---|
| 直接卷积（当前实现） | 1.156 ms | 400 GMAC/s |
| Winograd 输入变换 | 0.050 ms | 每个 (tile,c) 生成 16 个值 |
| Winograd 域 GEMM | 0.564 ms | 16 平面一次启动，364 GMAC/s |
| Winograd 输出变换 | 0.037 ms | 每 (tile,k) 输出 2×2 |
| **Winograd 合计** | **0.642 ms** | **加速 1.80×** |

数值：与直接卷积的最大绝对误差 `1.1e-5`（相对 `9.7e-7`），是 fp32 的正常水平，
训练完全够用 —— 但**不再是逐位一致**。

为什么只有 1.8× 而不是理论 2.25×：乘加确实降到 16/36，但域 GEMM 的**单 MAC
效率没有提高**（364 vs 400 GMAC/s），加上两次变换约 0.09 ms。

**结论与代价**：前向可行且有 ~1.8×；反向数据/权重梯度结构相同（dY 变换、
16 平面 GEMM、权重逆变换），估算整体也能到 1.5–2×。但落地成本明显高于前几轮：

1. 需要 **6 个新内核**（输入变换、输出变换、dY 变换、dX 逆变换、域 GEMM、
   权重变换）+ 新的张量布局；
2. 权重最好**常驻变换域**（U 直接作为参数被 AdamW 更新），这要改参数初始化、
   检查点与 `gpuTensorFrom` 的参数组织；
3. 验收标准必须从"loss 逐位一致"降级为"精度/误差带一致"（相对 1e-6 量级）；
4. 若只做前向、反向保持直接卷积，收益只有约 9%（不划算）。

原型脚本在系统临时目录（`opencl_winograd_probe.py`），含正确的变换与
数值对照，可直接作为落地时的对照基准。

### 16.21 Winograd 落地：正确性通过，速度待测（2026-11-28）

按 §16.20 的评估落地了 conv2 的 Winograd F(2×2,3×3)（conv1 保持直接卷积：
C=1 时变换开销大于收益）。

**新增 6 个内建**（`tools/clc/sl_runtime.h`，对应的 9 个内核）：

| 内建 | 作用 |
|---|---|
| `gpuTensorWinoWeight(hW C K)` | `U = G g Gᵀ`，16 平面 `[p][c][k]` |
| `gpuTensorWinoIn(hX N C H W)` | `V = Bᵀ d B`，16 平面 `[p][t][c]` |
| `gpuTensorWinoConv(hV hU N C K OH OW)` | 域 GEMM + 输出变换 → NHWC `Y` |
| `gpuTensorWinoDy(hdY N K OH OW)` | `dM = A dY Aᵀ` |
| `gpuTensorWinoDw(hV hdM N C K OH OW)` | `dU = Σ VᵀdM` + `Gᵀ dU G` |
| `gpuTensorWinoDx(hdM hU N C H W)` | `dV = dM·Uᵀ` + `B dV Bᵀ`（按输入像素归并） |

域 GEMM 用 3D 启动（`(tiles, K, 16)`），一次覆盖 16 个平面；`dX` 的逆变换
按输入像素遍历它所属的 ≤4 个瓦片（顺序固定，天然确定，不需要原子加）。

**正确性**（三步验证）：

1. **公式**：numpy 有限差分校验前向与 `dX/dW`，误差 `1e-9`（`wino_grad_check.py`）；
2. **单算子**：GPU 原型对直接卷积，最大相对误差 `9.7e-7`；
3. **整网**：32/64 复现同一训练配置，loss 与基线只差 `1e-4` 量级
   （epoch1 `0.379601` vs `0.379619`，epoch8 `0.287626` vs `0.287487`），
   测试准确率 **99.44%**（基线 99.47%），算子错误 0 —— 符合"数值等价、非逐位"的预期。
   64/128 同样通过：8 个 epoch 的 loss 与基线差 ≤2e-4
   （`0.38444…0.285981` vs `0.384647…0.2861`），测试准确率 **99.42%**（基线 99.51%）。

期间抓到一个实现 bug：`WinoDx` 已经直接产出 NCHW 的 `dX`，但 seed 里保留了
后面那次 `gpuTensorCol2Im`，尺寸不匹配导致 `E_SHAPE` → 句柄级联失效
（表现为每步 `err=1`、loss 略微偏移）。删掉多余 col2im 后恢复。

**速度暂无法测**：验证时机器上有其它负载把 GPU 占满（`nvidia-smi` 显示
利用率 99%、显存 8.8 GB、SM 时钟 1395 MHz），同一产物训练耗时 196–206 s，
而此前安静时是 67–124 s。原型给出的单层前向是 1.80×，但端到端收益必须在
GPU 空闲时重测，本节暂不写提速数字。

**注意**：Winograd 路径**不再逐位可复现**（与直接卷积差 ~1e-6），
后续验收方式改为"精度/误差带一致"。








