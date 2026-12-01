# CLC 的 CUDA 后端（`--compile-cu`）

> 结论先行：**SeedLang 程序可以直接跑在 GPU 上，种子一行不用改。**
> 入口：`node dist/cli.js foo.seed --compile-cu -o foo.cu`，然后 `nvcc` 编它。
>
> 实测（`scratch/pathtrace2.seed`，1600×1200 / 512spp = 9.83 亿采样）：
> CPU 8 核分带 68 秒 / GPU `double` 15.1 秒 / **GPU `float` 3.5 秒**。

---

## 1. 为什么不是"给 CUDA 加个 flag"就完事

CLC 原来就有 `--cuda`，但它只到**库调用级**：`cudaSum()` / `cudaMatmul()` 背后是
`tools/clc/sl_runtime.h` 里手写的几个 kernel，编译器只把调用点换成函数调用。
**没有任何路径能把用户的函数编成 device 代码。**

真正的障碍不是"生成 CUDA C"（CUDA C 是 C 的超集，代码生成器几乎不用改），
而是三条**语义**差异：

| 障碍 | 为什么在 GPU 上不成立 | 后端怎么处理 |
|---|---|---|
| `SlArray*` | 堆分配 + 引用计数的 tagged 数组，device 端没有 per-thread heap | 只读常量表摊成 `__constant__`，`sl_arr_get_dbl(A,i)` → `A[i]` |
| **模块级可变全局** | CUDA 的 `__device__` 全局变量**所有线程共享**。而种子习惯用"全局变量当返回值"在 `hitScene`/`cosDir`/`trace` 之间传结果（`gT`/`gNx`/`gMat`/`gWx`/`gOutR`…），照搬就是数据竞争 | 变成每线程一份的 `SlDevState`，用 `st` 指针透传 |
| 字符串 / 文件 IO | device 端没有 | 只留在 host；kernel 只写像素缓冲 |

第二条是本质的。它没法靠"用户自己小心"解决 —— 每个写 SeedLang 的人都得手动把
全局状态改成传参，那就不是"我的语言能跑 GPU"了。

---

## 2. 实现位置

| | |
|---|---|
| 后端实现 | `src/clc_cuda.ts`（`emitCuda`） |
| CLI 接线 | `src/cli.ts` 的 `options.compileCu` 分支 |
| 参数解析 | `src/cli/cli_argv.ts`（`--compile-cu` / `--cu-precision` / `--cu-kernel` / `--cu-out`） |
| 测试 | `tests/unit/test-clc-cuda.js`（20 条，只验文本，不调 nvcc） |
| 端到端脚本 | `scratch/render-cuda.sh` + `scratch/build-cuda.sh` |
| 显式入口演示 | `scratch/cuda-kernel-demo.seed`（CPU / GPU 共用同一个 `pixel` 函数） |

**为什么在 C 产物上做而不是在 AST 上做**：CLC 的代码生成器已有 3000+ 行，覆盖类型
推断、字符串、闭包、import 内联等全部细节。CUDA 需要的语义差异只有上面四条，
全部可以在 C 层面精确表达；在 AST 上重写一遍等于把代码生成器复制一份，
代价和风险都不成比例。

---

## 3. 四条改写

### 3.1 只读数组 → `__constant__`

```c
// 输入（CLC 产物）
SlArray* sl_gSph;
sl_arr_get_dbl(sl_gSph, sl_kk + 7)

// 输出
__constant__ SlReal sl_gSph[36] = { -1.15, -0.42, ... };
sl_gSph[(sl_kk + 7)]
```

数组字面量必须能**静态求值**（只支持数字字面量）。带变量/函数调用的初始化会报错。

### 3.2 只读标量 → `__constant__ SlConst`

```c
struct SlConst { SlReal BIG; SlReal MAXD; ... };
__constant__ SlConst sl_konst = { 1000000000.0, 4.0, ... };
```

> ⚠️ 结构体**不能叫 `sl_c`**：`occluded` 里有个局部变量就叫 `sl_c`，会撞名。
> 后端会探测冲突并在名字后加 `_`。

模块级 `const long long sl_G = 16;` 这类**整数常量**不塞进结构体 —— 它们参与 `%`
运算，必须保持整数类型，直接原样输出成命名空间作用域的 `const`（device 端就是
编译期常量）。

### 3.3 被 device 函数写入的全局 → 每线程 `SlDevState`

```c
struct SlDevState { SlReal gT; SlReal gNx; ... long long gRng; };
__device__ __forceinline__ long long sl_hitScene(SlDevState* st, double sl_ox, ...);
```

分类**不靠命名约定，靠语义**：某全局的符号在 device 函数段里出现在赋值左侧，
就归入 `SlDevState`。只在像素循环体里被写的（例如网格采样计数器 `gi`/`gj`）
则变成 kernel 局部变量。

> `gi`/`gj` 有个额外的坑：它们在 `trace` 里是**形参名**，遮蔽了同名全局。
> 这类名字必须排除在改写之外 —— 否则 `sl_gi` 会被替换成 `st->gi`，
> 把形参名也一起改掉，直接编译不过。

### 3.4 像素入口 → `__global__` kernel

有两种指定方式，**优先用显式的那种**。

#### 3.4.1 显式：`--cu-kernel=<fn>`（推荐）

种子里写一个签名为 `(x, y)` 的函数，它就是一个像素要做的全部事情：

```
ri = 0
gi = 0
bi = 0

fn pixel(x: int, y: int) {
  ...
  ri = <红>
  gi = <绿>
  bi = <蓝>
}
```

```
node dist/cli.js foo.seed --compile-cu --cu-kernel=pixel -o foo.cu
```

后端生成：

```c
__device__ __forceinline__ long long sl_pixel(SlDevState* st, long long sl_x, long long sl_y);

__global__ void sl_render_kernel(int W, int H, int SPP, unsigned char* __restrict out) {
    int px = ..., py = ...;
    if (px >= W || py >= H) return;
    ... 初始化每线程状态、每像素 RNG ...
    sl_pixel(st, px, py);
    out[o+0] = (unsigned char)st->ri;  // 通道名可用 --cu-out 改
    ...
}
```

校验（全部报错，不静默）：

- 名字必须是 device 函数（否则列出可用函数）
- 必须**正好 2 个形参**（x、y）
- 三个输出通道必须是**模块级变量**，且函数体里**都赋过值** —— 漏一个就报
  `没有给输出通道 bi 赋值`，否则该通道静默全黑

`--cu-out=r,g,b` 可以改通道名（默认 `ri,gi,bi`）。

好处：后端不再依赖"渲染循环长什么样"。`scratch/cuda-kernel-demo.seed` 就是这样：
CPU 侧自己按行按列调用 `pixel()`，GPU 侧由后端包一层 kernel，**同一个函数**。

#### 3.4.2 自动：识别 main 里的像素循环

不写 `--cu-kernel` 时退回位置识别（`pathtrace2.seed` 走这条）：

```c
while (sl_fy < YE) {        →    int px = blockIdx.x*blockDim.x + threadIdx.x;
  while (sl_fx < W) {             int py = blockIdx.y*blockDim.y + threadIdx.y;
    sl_ar = 0.0; ...              if (px >= W || py >= H) return;
    sl_row = ... sl_toString(sl_ri) ...
```

识别约定（**认不出就报错，绝不猜**）：

- 外层 `while (sl_fy < ...)`、内层 `while (sl_fx < ...)`
- 循环体以 `sl_ar = 0.0;` 开头
- 以把像素写进输出字符串那一行结尾（`sl_row = ... sl_toString(sl_ri) ...`）

这条路径的代价是：换一种写法（比如把像素逻辑抽成函数）就认不出来了 —— 所以才有
3.4.1。

两种模式共用：kernel 里每个像素一条独立随机序列（64 位混合后取模），避免相邻像素
种子相近导致相关的噪声纹理。

### 3.5 图像尺寸 W/H/SPP → `__device__` 变量 + host 同步

这三个量是**唯一允许在运行期改的**（`exe out.ppm [W H SPP]`，`render-cuda.sh` 靠它
做低 spp 预览）。但 device 函数看不到 kernel 实参，所以：

```c
__device__ long long sl_W = 1600;   // 编译期初值 = 种子里的值
...
// main 里解析完 argv 之后
{ long long _v = (long long)W; cudaMemcpyToSymbol(sl_W, &_v, sizeof(_v)); }
```

为什么不是 `const`：`const` 是编译期常量，`cudaMemcpyToSymbol` 改不了它，一旦命令行
覆盖尺寸，`pixel()` 里读到的还是旧值 —— 图会按旧尺寸的视锥渲染（看着像被裁了一刀），
而且**不报任何错**。

其余常量（常量表、`BIG`、相机）保持编译期固化 —— 数组本来就是烘进去的，改不了。

> 尺寸取不到编译期值（既不是模块级 `const`，也不是 main 里的字面量赋值）时**报错**。
> 早先默认 1600×1200/512，结果一个 320×240 的演示种子静默渲染成 1600×1200。

---

## 4. 报错清单（不静默生成错码）

| 情况 | 报错信息关键词 |
|---|---|
| 找不到 `while (sl_fy < ...)`（自动模式） | 找不到外层像素循环 |
| `--cu-kernel` 指定的不是 device 函数 | 不是一个 device 函数 + 可用函数列表 |
| `--cu-kernel` 入口形参 ≠ 2 | 必须正好接受 2 个参数 |
| 入口没给某个输出通道赋值 | 没有给输出通道 `X` 赋值 |
| 输出通道不是模块级全局 | 不是模块级全局 |
| 尺寸定不下来 | 找不到 `W` 的编译期取值 |
| 找不到数组字面量 / 元素不是字面量 | 数组元素无法静态求值 |
| device 段出现 `sl_strcat` / `sl_toString` / `sl_arr_from` / `sl_arr_set` / `malloc` / `sl_writeFile` | 字符串拼接 / 写入数组 / 堆分配 … |
| device 函数递归 | CUDA device 代码不支持递归 |
| 代码里出现非 ASCII（不在注释里） | device 端不支持非 ASCII 字符串字面量 |

---

## 5. 必须纯 ASCII

生成的 `.cu` **必须是纯 ASCII**。MSVC 按系统代码页（zh-CN 环境是 936）读源文件，
UTF-8 多字节注释会被错误解码，最常见的后果是**把下一行吃掉** —— 报错行号还完全
对不上，极难定位（踩过两次）。

后端对注释里的非 ASCII 直接丢弃（保留注释结构），代码里的非 ASCII 报错。

---

## 6. 精度：默认 `float`

消费级 GeForce 的 **FP64 吞吐只有 FP32 的 1/64**。全程 `double` 等于把 GPU 降级回
CPU：

| | 时间（1600×1200/512spp） | 吞吐 |
|---|---|---|
| GPU `double` | 15.1 s | 65 M 采样/s |
| GPU `float` | **3.5 s** | 280 M 采样/s |

路径追踪用 `float` 是业界标准做法。画质对得上：GPU float 与 CPU 512spp 的
RMSE 1.93，三通道均值到 0.1 位相同，高频噪声 sd 完全一致（1.173）——这点差异
就是两次独立 512spp 之间的蒙特卡洛噪声本身。

需要更高精度时用 `--cu-precision double`。

---

## 7. 构建

nvcc 需要 MSVC 的 `cl.exe` 及其 `INCLUDE`/`LIB`。`scratch/build-cuda.sh` 手工补齐
（不调 `vcvars64.bat`，因为它会拉起 `reg.exe`，在沙箱里会被拦）。

> **判据是"exe 是否存在"，不是退出码。** nvcc 收尾时会读一次注册表，沙箱拦下
> `reg.exe` 并打印 `PROGRAM BLOCKED BY SECURITY POLICY`；这条消息**不影响产物**。
> 反过来，nvcc 失败时不会删旧 exe，所以构建前必须先 `rm -f`，否则存在性检查会假通过。

---

## 8. 已知限制

1. **只支持"常量表 + 标量"的程序**：没有动态数组、字符串、类实例、闭包上 GPU。
2. 后端在 C 产物上做文本改写，不是 AST 变换 —— 好处是改动小，代价是依赖
   CLC 产物的形态（已经用"认不出就报错"兜住）。
3. 没有异步/流并行、没有多 GPU。
4. 显式 kernel 模式下，`x/y/ri/gi/bi` 这类跨函数传递的值**必须是模块级变量** ——
   device 函数没有别的通道能把结果带出来。
5. 一个 kernel 一次跑完整个帧，没有 tile / 渐进式渲染。

---

## 9. 两个"看起来能用其实会静默出错"的坑

写在这里是因为它们都属于**不报错但结果错**，比编译失败难查得多。

### 9.1 CLC 的常量提升会把 W/H/SPP 挪到区域外

CLC 会把没被改写的模块级变量提升成 `const long long sl_W = 320;`，并且这些声明
**排在第一处普通全局之前**。后端原来按"第一个 `double sl_X;` 到第一处函数前置声明"
切全局段，于是这三个常量落在切片区之外，`sl_W` 在 device 端就成了未定义标识符。

修法：扫全文件找 `const T sl_X = <字面量>;`，但**只保留 device 段真的引用了的名字** ——
运行时序言里也有同形态的行，不按引用过滤会把它们一起搬进 `.cu`。

### 9.2 不是每个种子都有 `gRng`

kernel 模板原来无条件写 `st->gRng = <每像素种子>`。种子不用 `gRng` 时
`SlDevState` 里没有这个成员，nvcc 直接报 `class "SlDevState" has no member "gRng"`。
现在只有 `gRng` 真的进了每线程状态才生成这段。

同理，`sl_W/sl_H/sl_SPP/sl_fx/sl_fy` 这些 kernel 局部变量也改成"像素体引用了才声明"，
否则显式 kernel 模式下会刷一屏 `declared but never referenced`。

---

## 10. 验证

- 单元测试只验文本，不调 nvcc：`node tests/unit/test-clc-cuda.js`（20 条）。
- 端到端：`./scratch/render-cuda.sh`（`SPP=64` 做快速预览，`PREC=double` 换精度）。
  脚本的缓存键包含 `dist/clc_cuda.js` 的哈希 —— 只算种子哈希的话，改完后端还会
  命中旧 `.cu`，出现"明明改了后端图却没变"。
- 正确性对照：`scratch/cuda-kernel-demo.seed` 同一份代码 CPU / GPU 双跑，
  `python scratch/compare_cpu_gpu.py <cpu.txt> <gpu.ppm>` 比 RMSE。
  把 `rnd()` 换成常量后（去掉蒙特卡洛噪声），230400 个通道值里 230369 个**逐字节相同**，
  剩下的 31 个全落在球/棋盘边缘 —— 那是 float 与 double 在"命中 / 未命中"边界上
  翻转造成的，属预期。
