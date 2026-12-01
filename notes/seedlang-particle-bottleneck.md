# 粒子压测到底卡在哪：不是绘制，是数组元素访问的分派

日期：2026-11-23
对象：`examples/clc/win32_stress_sustained.seed`（640×480、N 颗圆盘、O(n²) 碰撞、GDI 逐帧提交）
脚本：`bench/experiments/particle-split.js`、`bench/experiments/array-access-probe.c`

## 结论先行

1. **一帧 14.3ms 里，绘制只占 0.02ms。** 碰撞 `collideResolve()` 占 13.56ms（**95%**），
   步进 + 两个热函数 + 背景几乎不可测。
2. **与 C++ 参考实现的 2 倍差距，全部来自数组元素访问。** 同一个双循环：
   `sl_arr_get` 每个元素 **2.95ns**，裸 `int32_t*` **1.08ns**，把编码分派提到循环外 **1.05ns**。
3. **我上一轮说「瓶颈在 GDI 逐圆绘制，要按半径预算扫描线半宽」是错的。** 那条路最多能省
   0.02ms/帧。绘制代码没问题，不用改。
4. 编译器 flag 在这个负载上**没有收益**（v4 +5%、v4+lto +1.6%，都在噪声内），因为时间不花在
   可被编译器重排的算术上。

## 证据一：分段耗时（N=3000，每帧 14.3ms）

做法：编译同一份 seed 的删减版本，跑 60 与 240 两个帧数取墙钟差、再除以帧差。

| 变体 | 每帧 | 相对 full | 该变体删掉了什么 |
|---|---|---|---|
| `full` | 14.32ms | 1.000x | — |
| `norender` | 14.30ms | 0.999x | `drawBackground` + `renderDisks` + `present` |
| `nocollide` | 0.76ms | 0.053x | `collideResolve` |
| `simonly` | 0.08ms | 0.006x | 步进 + 两个热函数 + 碰撞 |

于是：碰撞 **13.56ms（95%）**、绘制 **0.02ms（0.1%）**、其余 **0.68ms**。

3000 颗粒子、平均半径 5，每帧约 3.3 万条扫描线、21 万个像素——在 1.2MB 的 DIB 上
（L2/L3 常驻）这点写入量确实是微秒级。`sqrt` 也不是瓶颈：`sqrtsd` 吞吐 ~4-6 周期，
3.3 万次 ≈ 0.06ms。

## 证据二：微基准把三种写法摆在同一个循环里

`array-access-probe.c` 里同一份碰撞逻辑写四遍，diag 与碰撞次数逐位相同（4680）：

| 写法 | 每对成本 | 相对裸访问 | 说明 |
|---|---|---|---|
| 裸 `int32_t*` | 1.08ns | 1.00x | C++ 参考实现的写法 |
| `sl_arr_get`（现行 CLC 生成物） | **2.95ns** | **2.72x** | 每个元素一次编码分派 |
| 合并成一次 `if` 链 | 2.93ns | 2.71x | 没有收益：switch 已编成跳转表，换成比较链不更快 |
| 守卫式（一次比较 + 外置慢路径） | 2.02ns | 1.87x | 只收回三分之一 |
| 编码提到循环外 | 1.05ns | 0.97x | **完全追平裸访问** |

根因在 `sl_arr_get`：每次读都要 `switch (a->encoding)`。GCC 不能把它提到循环外——
循环体里有 `sl_arr_set_int(a, i, v)` 写同一块内存，编译器无法证明这些写入不会改到
`a->encoding` 字段，所以每次迭代都得重新读、重新分派。

## 折算到整帧（含端到端实测）

先按碰撞段线性缩放估算，再用「只替换 `sl_arr_get` 实现」的生成物实测验证：

| 方案 | 碰撞段 | 整帧 | 折算 FPS | 状态 |
|---|---|---|---|---|
| 现状（改前） | 13.6ms | 14.3ms | 70 | — |
| 守卫式访问（运行时候选） | 9.3ms | 10.1ms | ~99（+43%） | **已落地**，实测 10.25ms |
| 分派外提（代码生成） | 4.8ms | 5.6ms | ~179（+159%） | 未做，改 `src/cli.ts` |

**端到端实测（`full.c` vs 只改 `sl_arr_get` 的 `full_fast.c`，同 flag `-O3 -march=x86-64-v4 -flto`）**：

```
base  每帧 15.17ms  (65.9 fps)
fast  每帧 10.78ms  (92.7 fps)      1.41x
输出一致: diag / collisions 完全相同
```

比估算的 +43% 略低一点，因为守卫判断本身还有成本（微基准里 2.02ns vs 裸 1.08ns）。
替换的实现就是：

```c
static long long sl_arr_get_slowpath(SlArray* a, int i) __attribute__((noinline));
static inline long long sl_arr_get(SlArray* a, int i) {
    if (SL_LIKELY(a->encoding == SL_ENC_I32))
        return (long long)a->i32[i];
    return sl_arr_get_slowpath(a, i);
}
```

语义与原来逐字等价：I32 分支本来就是 `sl_arr_get_raw` 的第一个 case；其余编码原样落到慢路径。

对照：C++ 参考实现自报 141 FPS（7.1ms/帧）。守卫式之后 Seed 到 92.7 FPS，分派外提之后
会反超它——C++ 那边画圆时对包围盒逐像素测试，而 CLC 的运行时是按扫描线填充的。

## 为什么不能只在运行时修

- `sl_arr_get` 的 `switch` 已经是最优形状（跳转表）；换成比较链实测没有收益（2.93 vs 2.95ns）。
- 想让它被提到循环外，必须让编译器相信 `a->encoding` 在循环内不变——C 里做不到
  （写入通过 `int*` 进行，可能别名到结构体字段）。
- 剩下的唯一办法是代码生成端把「这个数组的元素类型已确定为 int」这件事显式写进生成物：
  要么发一个带守卫的类型化取值器（1.87x），要么在循环入口版本化（2.72x）。

**这两条都会改到 `tools/clc/sl_runtime.h` 或 `src/cli.ts`，按项目约定需要重刷
`tools/clc-snapshot-baseline.json`（344 个生成物）。**

## 已落地：守卫式快路径（2026-11-23 晚间）

`tools/clc/sl_runtime.h` 里的 `sl_arr_get` 改为「一次 I32 比较 + 外置慢路径」，慢路径
`sl_arr_get_slow` 标 `noinline`：

```c
static SL_NOINLINE long long sl_arr_get_slow(SlArray* a, int i);

static inline long long sl_arr_get(SlArray* a, int i) {
    if (SL_LIKELY(a->encoding == SL_ENC_I32))
        return (long long)a->i32[i];
    return sl_arr_get_slow(a, i);
}
```

**慢路径为什么必须 `noinline`**：放回 `static inline` 后，哪怕逻辑一样，循环体会膨胀，
收益归零（实测 2.93ns vs 2.02ns）。「少一次分派」抵不过「循环体变大」。

验证结果：

| 项 | 结果 |
|---|---|
| 粒子分段 | `full` 14.32ms → **10.25ms**（1.40x）；碰撞段 13.56 → 9.58ms |
| 生成物差异 | 单文件对比：**只有 `sl_arr_get` 这 29 行**，无其他波及 |
| 非 I32 回归面（I64 数组） | 59.3ms → 59.4ms（**0.996x**，无回归） |
| 测试套件 | 全绿 |
| 三引擎差分 | 295 match / 8 gui-skip / **0 分歧** |
| 自举 | **13/13** |
| 代码生成快照 | 344 个全变（头文件内联），已按确认刷新 → **344/344 一致** |

## 第二轮：把编码分派整个提到循环外（1.79x）

第一轮只做到「一次比较 + 外置慢路径」（2.02ns/对）。上限是「循环外分派一次」
（1.05ns/对，接近裸 `int32_t*` 的 1.08ns）。这一轮把上限落地了。

### 改在哪

`src/cli.ts` 的 ACAE（while 循环的编码分派特化）原先有一条硬闸门：

```js
const whileUnsafeArrSet = /sl_arr_set\(/... || /sl_arr_set_dbl\(/... || /sl_arr_set_int\(/...;
if (whileGetMatches && !whileHasPush && !whileUnsafeArrSet && ...) { /* 才做特化 */ }
```

**只要循环体里有一次数组元素写，整段特化就放弃。** 于是所有「边读边写」的循环
（碰撞、积分、排序、DP）全部退回每次元素访问重新分派。粒子碰撞正是这个形状。

现在放开 `sl_arr_set_int`，条件是：

1. 每个 int 写的**目标数组必须都在本次要提升的读数组集合里**（同一个变量名读+写）；
2. 体内没有 `sl_arr_set` / `sl_arr_set_dbl`（前者可能把编码升到 MIXED 装箱、后者升到 F64，
   都会让循环外那次 `_enc` 判定失效）；
3. 体内没有嵌套的编码分派块（嵌套块会重新声明同名 `_sl_r_x`，内层 realloc 只刷新内层指针，
   外层手里那份就悬垂）；
4. 没有超出 int32 的**字面量**写入（`dist[i] = 1000000000000` 这种：老代码会把数组升级到
   I64 保住值，快路径直写 int 槽位会截断 —— 静默错值，必须拦住）。

### 必须补的一步：`sl_arr_ensure` 之后刷新缓存指针

`x[i] = v` 生成 `{ sl_arr_ensure(sl_x, i+1); sl_arr_set_int(sl_x, i, v); }`。快路径把
`int* _sl_r_x = sl_x->i32` 提到循环外，而 `sl_arr_ensure` 在 `cap < need` 时 `realloc` ——
缓冲区会搬走。所以每个 ensure 之后补一句：

```c
{ sl_arr_ensure(sl_x, i+1); _sl_r_x = sl_x->i32; _sl_r_x[i] = v; }
```

成本是一次已缓存行的 load，realloc 分支本身极冷。i64 分支不缓存指针（每次 `sl_x->i64[...]`），
不需要这一步。

### 结果

同一份 seed、同一组 flag、交替跑 3 轮（`bench/experiments/particle-acae-ab.js`）：

| 变体 | 每帧 | 帧率 |
|---|---|---|
| 改前（`SEED_CLC_ACAE_SET=0`） | 12.04ms | 83 fps |
| 改后 | **6.72ms** | 149 fps |

**1.79x**，`frame / collisions / diag` 逐位相同（`240|8830|11114590`）。

分段（`particle-split.js`，N=3000，167 FPS 量级）：

| 变体 | 每帧 | 说明 |
|---|---|---|
| `full` | **5.97ms** | 第一轮改后还是 14.32ms |
| `norender` | 5.53ms | 绘制 ≈ 0.4ms（这段噪声大） |
| `nocollide` | 1.75ms | 碰撞 **4.22ms**，占 71% |

碰撞从 13.56ms 降到 4.22ms（**3.2x**），每对 0.94ns —— 已经压到裸 `int32_t*` 的 1.08ns 以下区间，
**这条路的收益到此为止**。再快只能换算法（网格/扫掠剪枝），不再是编译器的事。

和 C++ 参考实现同口径对比（`particle-flags.js`，N=3000，同一批 flag）：

| 变体 | 每帧 | 折算 FPS |
|---|---|---|
| `seed-old`（`-O3 -march=native`） | 6.75ms | 148 |
| `seed-v4`（`-O3 -march=x86-64-v4`） | **6.15ms** | 163 |
| `cpp-new`（C++ 参考，同 flag） | 7.21ms | 139 |

C++ 那一列自身波动很大（三轮 3.84 / 7.00 / 7.21ms），所以只能说**同量级**：
改前 Seed 落后一个身位（14.3ms vs 7ms），现在两者都在 140~160 FPS 区间打转，差距落在噪声里。
别写成「反超 C++」——单轮最小值不可信。


### 代价与护栏

| 项 | 结果 |
|---|---|
| 测试套件 | 全绿（1381 项） |
| 三引擎差分 | 295 match / 8 gui-skip / **0 分歧** |
| 自举 | **13/13** |
| 代码生成快照 | 38/344 变化（排序、DP、win32 示例）→ 确认后刷新，**344/344 一致** |
| 应急开关 | `SEED_CLC_ACAE_SET=0` 只关「写循环的剥离」，读循环照旧 |

开关只关写循环这一点很重要：第一版把它写成「关掉整条 ACAE」，A/B 的对照组连
`physics2d` 的只读循环都失去了特化，测出来的加速比是虚的。

### 顺带发现（已在同日晚些时候修掉）

`a[len(a)] = v` 这种**越界一位写入**当时在两条路径上语义不同：

```seed
a = [1 2 3]
a[3] = 9
print(len(a))
```

解释器输出 `4`（写入即扩展），CLC 输出 `3`（`sl_arr_ensure` 只扩 cap、不改 len）。
读 `a[3]` 还能读到 9，但 `len` 骗人。语料里没有这种写法，所以三引擎差分一直是绿的。

**已修**：运行时加 `sl_arr_extend_to`（扩 len；有真实空洞时升级 MIXED 补 `null`），
三个 setter 走「越界 → 扩 len → 存」，`sl_arr_get*` 补边界检查，ACAE 剥掉的裸写
加 `i < len` 守卫。详见 `notes/seedlang-scope-and-array-semantics.md`。


### 一个无效的负向测试（记下来免得再踩）

第一版负向测试写的是「浮点数组 + `int(a[i])`」，测出 1.054x 就以为有回归。查生成物发现
`int(a[i])` 走的是 `sl_arr_get_dbl`，**根本不经过被改的 `sl_arr_get`** —— 两份二进制里
那个函数连差异都没有，1.054x 纯属噪声。换成 I64 数组（`push(a 3000000000 + i)`，
编码升为 `SL_ENC_I64`）后才是真正落到慢路径的负载。

## 顺带修正的测量方法（之前的粒子数字全部作废）

| 坑 | 后果 | 现在的做法 |
|---|---|---|
| stdout 全缓冲 + 用 autoclose 定时器结束进程 | 200 帧的跑次实际只跑到 132/133/139 帧，逐帧成本算错 | 编译前删掉 `while win32.pollEvents() {}` 保活循环，让进程自然退出 |
| 用 `frames=1` 当基线做差 | 窗口创建是秒级常量，测出过 **-1155 fps** | 改成 60 与 240 两个帧数相减 |
| 变体运行时用 `-O2` 且不带 `-march` 编译 | 绘制代码跑在 SSE2 上，等于给 Seed 变体穿小鞋 | 运行时按变体同 flag 编译（生产路径本来就是这么做的） |

## 附带发现：`bench/honest/array.seed` 只测 push，不测读

在这条快路径上验过一遍：同一份 `array` 基准的生成物，替换 `sl_arr_get` 后是 1.05x
（211.9ms vs 218.1ms，落在噪声内）。原因是它的负载只有：

```seed
arr = withCapacity(n)
while i < n { push(arr i); i = i + 1 }
print(len(arr))
```

**没有任何元素读取**，所以读路径的快慢在这个基准里根本体现不出来。也就是说，
「array 0.91x vs C」这条数字衡量的是**追加**，不是索引访问；索引密集的代码要另建基准。

## 复现

```bash
npx tsc                                       # 需要 dist/cli.js
node bench/experiments/particle-acae-ab.js --n 3000 --frames 240 --flen 60 --rounds 3
node bench/experiments/particle-split.js --n 3000 --frames 240 --flen 60 --rounds 3
node bench/experiments/particle-flags.js --n 3000 --frames 240 --flen 60 --rounds 5

gcc -O3 -march=x86-64-v4 -flto -I tools/clc \
    bench/experiments/array-access-probe.c -o bench/experiments/out/arrprobe.exe -lm
./bench/experiments/out/arrprobe.exe 3000 6
```

## 第三轮：ACAE 读守卫的取舍（2026-11-24）

上一轮把 ACAE 的**写**改成带越界守卫（`sl_arr_extend_i32`），**读还是裸读**。
实测发现 `while i < 3 { v = a[i-1] }` 在 `i == 0` 时直接读 `_sl_r_a[-1]`（堆外）：
解释器 80（回溯到 `a[4]`）/ CLC 30（读到 0）。读守卫必须补。

**但守卫不能无条件铺。** 四个方案实测（N=3000 粒子，碰撞 4.5M 对 × 7 次读 = 3100 万次）：

| 方案 | 每帧 | 原因 |
|---|---|---|
| 全裸读（改前） | 6.2~6.9ms | 有越界风险 |
| 全守卫，每次读 `sl_x->len` | 11.65ms | 每轮两次额外 load（全局指针 + 字段） |
| 全守卫 + 循环外缓存 `int _sl_n_x` | 9.62ms | 5 数组 × (ptr+len) = 10 个活跃值，x86-64 只有 14 个可用寄存器 → 溢出到栈 |
| **纯变量裸读 + 算术下标守卫 + 缓存 len** | **6.93ms** | 与改前同量级 |

最后的形态（`src/cli.ts` 的 `acaeRewriteSlArrGetForArray`）：

```c
/* a[i]           → */ _si_v = _sl_r_a[_si_i];
/* a[i-1]         → */ _si_v = sl_arr_get_i32_at(_sl_r_a, _sl_n_a, (long long)(_si_i - 1));
```

- 纯循环变量下标保持裸读：它的越界是「循环条件本身写错」的程序 bug；
- 含算术/函数的下标走守卫：这才是容易无意越界的那类；
- `_sl_n_x` 在循环外缓存，`sl_arr_extend_i32` 之后刷新（`acaeRewriteSlArrSetIntForArray` 的冷路径）；
- 循环体里调用**用户函数**时不缓存 len（函数内部可能 push 同一个数组）：`lenCacheSafe`。
- `SEED_CLC_ACAE_GUARD=all` 强制全守卫（排查），`=0` 全裸读（只用于测量）。

**教训**：`sl_x->len` 看着只是一个字段，但在 O(n²) 内层循环里就是两次额外 load × 3100 万次。
「加个边界检查」的代价必须按迭代次数算，不能按代码行数算。

### 顺带修的浮点字面量

`1.0e21` 生成成 `1e+21.0`（`src/cli.ts` 的 `cExpr` 给整数值浮点字面量补 `.0`，
没判断 `String(1e21)` 已经是 `"1e+21"`）→ gcc `invalid suffix '.0' on floating constant`。
修法：`ns` 已含 `.`/`e`/`E` 时不再补。

### 仍未对齐：标量浮点打印精度

`print(1.0 / 3.0)`：解释器 `0.3333333333333333`，CLC `%.10g` 给 `0.3333333333`；
`print(0.1 + 0.2)`：解释器 `0.30000000000000004`，CLC `0.3`。
`jsonStringify` 已经用最短往返（`sl_json_format_dbl`），但 `print(<double>)` 仍是 `%.10g`。
改它会让大量既有 `EXPECT:` 变动，属独立议题。
