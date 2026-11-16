# 用 SeedLang 写 2D 刚体物理引擎：交付与踩坑复盘

日期：2026-11-15　项目：G:/Seed（SeedLang）

## 结论先行

用**纯 SeedLang** 写了一个可用的 2D 刚体物理引擎，并在解释器与 CLC 原生 C 两条执行路径上跑通 4 个场景 / 4 项自检（各 4/4 PASS）。另外产出两个"看得见"的入口：终端 ASCII 动画、Win32 原生窗口 exe。

- 稳态场景（落球 / 盒堆叠）在解释器与 CLC 下**逐位一致**：`y=91111`（千分位）、`energy=0`、`maxpen=161`。
- 多接触混沌场景（摆链 / 8 球斜坡）末态数值会分叉，自检改为只判定物理不变量，不承诺逐位一致。
- VM 后端按 `examples/README.md` 约定不在示例支持范围，实测有模块标量导入限制（见坑 5）。

顺手修了一个**编译器 BUG**：`src/cli.ts` 的 CLC `import` 路径解析口径（详见 §3.1），全量回归 1415/1415 通过。

## 1. 交付物

| 文件 | 作用 |
|---|---|
| `examples/clc/physics2d.seed` | 引擎核心，27 KB，纯 SeedLang |
| `examples/clc/physics2d_demo.seed` | 4 场景 + 机器可判定自检（解释器 / CLC） |
| `examples/clc/physics2d_ascii.seed` | 终端 ASCII 动画（解释器） |
| `examples/clc/physics2d_win32.seed` | Win32 原生窗口动画（CLC `--subsystem windows`） |
| `build/physics2d_demo.exe` | CLC 原生自检产物，224 KB |
| `build/physics2d_win32.exe` | Win32 窗口产物，255 KB |
| `src/cli.ts` | 仅改 `resolveImportPath()` 一处，8 行，可单独回退 |

运行（**必须在仓库根**，import 相对 cwd）：

```bash
node dist/cli.js examples/clc/physics2d_demo.seed
node dist/cli.js --compile-c examples/clc/physics2d_demo.seed -o build/physics2d_demo.c
node dist/cli.js examples/clc/physics2d_ascii.seed
node dist/cli.js examples/clc/physics2d_win32.seed --compile-c --subsystem windows -o build/physics2d_win32.c
build/physics2d_win32.exe          # 双击打开窗口，ESC 退出
```

## 2. 引擎能力

半隐式欧拉积分、重力与线性/角阻尼；圆 + 旋转盒（OBB）刚体；包围圆宽相；圆-圆 / 圆-OBB / OBB-OBB(SAT) 窄相（盒-盒支持双接触点）；顺序冲量求解器（法向 + 库仑摩擦 + **累积冲量**）；位置投影修正；静态体与质量/转动惯量；距离约束（关节）；`lockRotation()`（fixedRotation）；弹性只在新接触施加一次。

数据结构全部是**顶层平行数组**（SoA）：`bX/bY/bVX/bVY/bA/bW/bIM/bII/...`，预分配 64 刚体 / 512 接触 / 32 关节，索引赋值、不依赖 `clear()`。

## 3. 实测数据

解释器与 CLC 原生，`physics2d_demo.seed`：

```
[S1 drop]  y=91111 vy=0  bounces=1  energy=0      maxpen=161   CHECK 1
[S2 stack] contacts=10 energy=1860 maxpen=467
           top_y=55246 bottom_y=90265（盒间距 ≈11.7，符合半高 6）  CHECK 1
[S3 chain] len_error=615 joints=3                              CHECK 1
[S4 ramp]  bodies=13 contacts=14 narrow_tests=6230              CHECK 1
DEMO_DONE
```

回归门禁（修 `src/cli.ts` 后）：`node tests/test-suite.js` → **1415 passed / 0 failed**（34.7s）。

`node tools/clc-codegen-snapshot.js` 报 DIFF，**与本次改动无关**：工作树里 `tools/clc/sl_runtime.h` 本来就有 37 行未提交修复（+37/-10），CLC 会把它内联进每份产物；且基线落后于新增文件（`examples/clc/uninstall_browser.seed`、`tests/unit/_clc_tmp/*` 被列为 added）。按项目约定**没有执行 `--write` 刷新基线**。

## 4. 踩坑清单（按定位顺序，均实测）

### 4.1 CLC 的 import 路径口径不一致 —— 已修编译器

`src/cli.ts:255 resolveImportPath()` 只按**源文件目录**解析；解释器/VM 与 `docs/CHEATSHEET.md` 的口径是**进程 cwd**。从仓库根跑 `node dist/cli.js scratch/a.seed` 时，`import "scratch/lib.seed"` 被拼成 `scratch/scratch/lib.seed` → `Import error: module not found`。

修法（最小、可回滚）：优先按 cwd 解析，找不到时回退到旧的"相对源文件目录"，保证既有语料行为不变。修复后三引擎探针输出一致（`R1 3.5 / R2 4.25 / R3 3500`）。

### 4.2 CLC 会把嵌套数组 / 数组中的对象的浮点字段截断成整数

探针 `rows = [[1.0 2.0] [3.0 4.0]]; rows[0][1] = 7.5` → CLC 读回 `7`；`bs = [b]; bs[0].y = 8.5` → `8`。但**顶层浮点数组** `a[0]=1.25`、`push(b 3.125)` 无损。
→ 引擎一律用顶层平行数组，不用结构数组/嵌套数组。

### 4.3 "只 return 形参"的小函数会被 CLC 推成 `long long`

`fn fmax(a b) { ... return a }` 生成 `long long sl_fmax(...)`，于是 `fmax(0.161-0.05, 0.0)` 变 0，位置修正整体失效（解释器 `y=91.111` / CLC `y=91.758`）。
→ min/max/clamp **全部内联成局部赋值**（局部变量类型由赋值源决定，三引擎一致）。`fabs` 因函数体有 `0.0 - v` 浮点运算证据，CLC 能推成 `double`，可保留。

### 4.4 `: float` 返回标注：CLC 需要，VM 拒绝

加 `: float` 能把 CLC 签名修成 `double`，但 VM 对标注做运行时类型检查，报 `Return type mismatch: expected 'float', got 'number'`，整个模块失效。
→ **不用类型标注**，靠 §4.3 的写法绕开。另注：CLC 的 `pow(2.0 0.5)` 返回 1（小数指数错误），`atan2` 在解释器未定义，`randomInt` 在 CLC 无声明 —— 引擎全部避开，只用 `sin/cos/sqrt/abs/floor/min/max`。

### 4.5 `import` 的标量是快照，数组按引用共享

import 后主脚本读 `wFrame` 永远是 0，但模块内函数改的是模块自己的全局；`bY[1]` 却能读到最新值。
→ 标量诊断量写进共享数组 `wDiag[]`（0=最大穿透 1=时间 2=帧 3=接触数 4=宽相 5=窄相 6=动能 7=刚体数）；世界参数用 setter 函数改。

### 4.6 `if` / `while` 是块级作用域

块内**首次赋值**的名字在块外不可见（`addBody` 里 `inertia` 报 `Undefined variable`；`collideCircleBox` 的 `nlx/nly/depth` 同理）。
→ 跨分支使用的局部变量必须在函数体开头先声明。

### 4.7 求解器数值稳定性（三个叠加的坑，都是实测出来的）

1. **弹性在迭代里反复施加**：`solveOne` 每轮按当前 `vn` 重算 `(1+e)`，10 次迭代把能量乘上去 → f=350 后每帧 ×1.11，球静止但盒子能量炸到 1492。
2. 把弹性挪到帧首一次后仍发散 → 补**累积冲量** `kPn/kPt`（每轮只施加增量、总冲量 clamp ≥0），这是根因；关闭弹性仍每帧 ×1.12 证明与 restitution 无关。
3. 弹性只在**新形成的接触对**施加（`kPrevA/kPrevB`），且同一对的第 2 个接触点不弹（`kFirst`）。

修复后 S2 能量 1492 → 0.017（无弹性版本）/ 1.86（正常版本），maxpen 0.467。

### 4.8 密排盒堆叠的 SAT 轴跳变

盒子轻微旋转后，SAT 最小穿透轴在 x/y 间跳变，法向被选成水平方向，塔被推散成一横排。
→ 引擎加 `lockRotation()`（逆惯量置 0），堆叠场景调用后恢复为正确的垂直塔（盒间距 11.7）。需要角动力学的刚体不调用它（Win32 演示里的动态盒会旋转）。

### 4.9 CLC「整数数组编码快路径」把渲染函数局部变量全标成 `int`

`renderFrame()` 里同时有字符串 `gCh` 与浮点局部变量，且循环体访问 i32 数组 `bType`；生成 C 把 `_si_gCh` 声明为 `int`，却对它 `strdup(" ")`，gcc 报 40+ 条 `char* / int` 混用错误。
→ **不擅自改编译器核心**，把可视化拆成独立入口：主 demo 只做数值自检（CLC 可编译），ASCII 与 Win32 各自单独跑。

### 4.10 CLC 类型集合按名字串味

`correctJoints()` 的 `dx/dy/d2/d` 生成成 `long long`（其它函数同名变量是 `double`），浮点差值被截断 → 关节长度算错。
→ 改成专属名 `jdx/jdy/jd2/jd` 后，解释器与 CLC 的稳态场景逐位一致。

### 4.11 各后端一致性边界（如实记录）

| 后端 | 结果 |
|---|---|
| 解释器 | 4/4 CHECK，全部场景物理正确 |
| CLC 原生 C | 4/4 CHECK；S1/S2 稳态逐位一致；S3/S4 末态数值分叉（多接触混沌 + 后端浮点/类型推断） |
| VM | 已知限制：`bodyCount()` 返回空，模块标量导入语义导致 9 刚体场景 `bN` 读不到、宽相不执行、物体直接穿过地面。按 `examples/README.md`「勿再引入依赖 SeedLangVM 的示例脚本」的约定，未改 VM 核心 |

### 4.12 demo 自身的两个索引 bug（非引擎问题）

- 链长校验从 `gIdx=1` 起算，读到了上一场景残留在槽位 4 的旧刚体 → 误差虚高 30.483，实际 0.615。
- 数组预分配后 `sceneReset()` 只清 `bN` 不清槽位，写场景时必须完整覆盖全部索引。

## 5. 回滚方式

- 新增的 4 个 `.seed` 与 `notes/` 文档互不影响，删除即可完全回退。
- `src/cli.ts` **仅 `resolveImportPath()` 一处**（约 8 行，带 `[2026-11-15]` 注释），`git diff src/cli.ts` 可核对；需要时单独还原该文件即可，引擎源码仍可在解释器下运行。
- `build/physics2d_*.{c,exe}` 是生成产物，可直接删除重建。
- 未执行 `clc-codegen-snapshot.js --write`，快照基线保持原样。

## 6. 性能基准（2026-11-15 补测）

### 口径

- 场景：N 个半径 4 的球 + 地面/左右墙，`step()` 固定 60 fps 步长；预热 60 步后计时。
- 计时：统一**外部墙钟**（Node `performance.now()` 包住子进程），3 次取中位，扣除「0 步」基线以排除模块解析/初始化。
  解释器/VM 用 `time()`（毫秒）交叉校验；**CLC 的 `time()` 返回秒**，精度不够，故 CLC 用 30000 步大样本 + 外部计时。
- 主基准：`scratch/run_physics_bench.js 300`、`scratch/run_physics_bench_clc.js 30000`；
  成本拆解：`scratch/pbench_variants.js`；模板 `scratch/pbench_template.seed`。

### 每步耗时（ms/step，越小越好）

| 刚体数 N | 解释器 | steps/s | VM | CLC 原生 | steps/s | CLC 相对解释器 |
|---|---|---|---|---|---|---|
| 8  | 2.716  | 368   | 6.25  | 0.00707 | 141520 | 384× |
| 16 | 6.104  | 164   | 13.50 | 0.01428 | 70011  | 427× |
| 32 | 14.397 | 69    | 33.18 | 0.03121 | 32037  | 461× |
| 48 | 19.911 | 50    | 49.14 | 0.04748 | 21061  | 419× |

（CLC 列来自 30000 步大样本，与 300 步小样本同量级；小样本因墙钟噪声大不作为结论依据。）

### 结论

- **60 fps 预算 = 16.67 ms/步**。解释器在 N≤16 时轻松实时，N=32 勉强（14.4ms），N=48 掉帧（19.9ms）。
  VM 比解释器慢 2.3~2.5 倍（数组密集场景，与 `docs/VM_CHARACTERISTICS.md` 的口径一致）。
- **CLC 原生完全不差**：每步 7~47 微秒，比实时预算快 350~2300 倍；引擎的 `wMaxBodies=64` 上限下也只需约 0.06 ms/步。
  换句话说瓶颈不在语言后端，而在"用不用 CLC 编译"。
- 耗时随 N 近似**线性**（8→48 是 6 倍 N、约 6.7~7.3 倍耗时），说明 N≤48 时包围圆宽相的 O(N²) 不是主导。

### 成本拆解（N=32）

| 变体 | 解释器 ms/step | CLC ms/step | CLC steps/s |
|---|---|---|---|
| 完整 `step()`（wIter=10） | 15.098 | 0.03301 | 30296 |
| 仅 `integrate()` | 1.284 | 0.00223 | 447659 |
| `step()` wIter=6 | 11.881 | 0.02299 | 43499 |
| `step()` wIter=4 | 10.414 | 0.01939 | 51577 |

→ **碰撞检测 + 冲量求解占 91.5%（解释器）/ 93.2%（CLC）**，纯积分只占 7~9%。
→ 低风险优化候选：`setIterations(6)` 省 21%（解释器）/ 30%（CLC），`setIterations(4)` 省 31% / 41%；
   **三种 wIter 下 demo 的 4 项自检都是 4/4 PASS**。引擎默认保持 `wIter=10`（稳定性优先），
   需要提速时一行 `setIterations(6)` 即可，无需改引擎。

### 基准脚本的两个小坑

- 模板注释里也写了 `__BN__` 占位符，`String.replace` 只替换第一个匹配 → 代码里的占位符残留、
  脚本报未定义变量、外部计时出现负值。改用 `split().join()` 全局替换。
- runner 里 `let` 变量声明放在调用之后 → 暂时性死区 `ReferenceError`，需提到文件顶部。

## 9. 要不要改善：决策与可自己试的开关（2026-11-16）

**结论：不改引擎默认值 `wIter=10`。** 理由（全部来自 §6/§7 实测）：

- 交付路径是 CLC 原生，0.007~0.047 ms/步，已比 60 fps 预算（16.67ms）快 350~2300 倍；
  再省 30% 用户完全无感。
- 解释器的慢是运行时本质（AST 遍历 + 数组密集），`setIterations(4)` 也只能把
  N=48 的 19.9 ms/step 降到约 15.7，仍贴着预算线，救不了掉帧。
- 改默认值会改变所有场景的物理行为；虽然 `wIter=4/6` 下 demo 自检仍 4/4 PASS，
  但自检阈值宽，不值得为基准数字去动已经稳定的求解器。

**已做（零风险、可回滚、不碰引擎源码）**：`examples/clc/physics2d_win32.seed` 增加
`1 / 2 / 3` 键实时把求解迭代数切到 `4 / 6 / 10`，HUD 同步显示当前 ITER 与每帧耗时(ms)。
按 `build/physics2d_win32.exe` 双击运行即可自己对比「提速 vs 稳定性」，然后决定要不要改默认值。

重新编译：

```bash
node dist/cli.js examples/clc/physics2d_win32.seed --compile-c --subsystem windows -o build/physics2d_win32.c
```

验证：`SEED_WIN32_AUTOCLOSE=1 ./build/physics2d_win32.exe` → exit 0。

### 新坑：CLC 的 while 循环标量提升会让 GUI 状态读不到更新

主循环里给整型标量 `gIterShown` 赋值，生成的 C 把它提升成局部：

```c
{ long long _wl_gIterShown = sl_gIterShown;
  while (...) { ... _wl_gIterShown = 4; ... sl_render(); ... }
  sl_gIterShown = _wl_gIterShown; }   // 循环结束才写回
```

`render()` 读的仍是全局旧值 → HUD 永远显示 10。（`gFrameMs` 未被提升，帧耗时正常。）
→ **跨函数读的运行时状态一律放共享数组**（这里用 `wDiag[9]`），数组元素赋值不会触发该提升。
   改后生成 C 为 `sl_arr_set_dbl(sl_wDiag, 9, ...)` / `sl_arr_get_dbl(sl_wDiag, 9)`，行为正确。

---

## 11. 后续：这些坑已在 CLC 里修掉（2026-11-16）

上面 §4.2（嵌套数组浮点截断）、§4.3（纯形参函数返回 `long long`）和 §9 的顶层循环提升，
**都已在编译器层面修复**，见 `notes/clc-defect-fixes.md`。

因此本文里为绕开它们而写的这些写法，**不再是必需的**：

- 内联 `min/max/clamp`（原 §4.3 的规避）；
- 「一律用顶层平行数组、不用嵌套数组」的建模约束（原 §4.2 的规避）；
- 把跨函数状态塞进 `wDiag[]`（原 §9 的规避）。

为了不动已通过 4/4 自检的引擎，这些写法**暂不回改**，仅在此记录：新代码可以直接用
浮点辅助函数与嵌套数组字面量。回归门禁见 `tests/unit/test-clc-inference-regression.js`。


