# 发光烘焙逐帧刷新：地面光斑跟随运动光源（SeedThree / CLC，2026-11-30）

## 结论先行

1. **光斑不跟随不是「近似算法」的问题**：`seed_lightmap.dll` 本来就是 CUDA 光追
   （`slm_bake_emis` 对每个地面 texel 做发光面光源积分 + BVH 遮挡求交）。
   真实根因是**只在首帧烘焙一次**——三处刷新闸门都写成 `!g.emBaked`，
   第一次烘完 `emBaked=1` 就再也不进去。
2. 已修：`emRefresh>0` 时按帧重跑；demo 默认 `gpu.emissiveBake(1 1 128)`，光斑随
   6 个环绕方块移动。
3. **烘焙分辨率 128 与 256 出图不可区分**（逐像素 avg 0.021 / max 5），
   成本 63ms → 0~15ms。大场景边缘发虚再上 256。
4. **这台机器上帧率数字不可信**：判帧率前先看 `nvidia-smi`。

## 改动点

| 位置 | 改动 |
| --- | --- |
| `tools/clc/sl_gpu_rt.c` | `Gpu` 加 `int emRefresh`；三处闸门改 `!g.emBaked \|\| g.radOn \|\| g.emRefresh>0`（调用处加 `frameNo % emRefresh == 0`）；新增 `sl_gpu_emissive_bake(on, refresh, res)` |
| `tools/clc/seed_lightmap.cu` | `ensure_emis` 三个缓冲 + 遮挡缓冲按容量缓存（`g_eRes` / `g_emOccCap`），不再每次 `cudaMalloc/free` |
| `src/cli.ts` | 声明 + 注册 `emissiveBake: sl_gpu_emissive_bake, n: 3` |
| `examples/clc/seed_three_demo.seed` | `gpu.res()` 之后加 `gpu.emissiveBake(1 1 128)` |

## 关键坑

### 1. `gpu.emissiveBake` 必须在 `gpu.res()` 之后调用

`sl_gpu_create_em()` 开头是 `if (!g.emOn) return 0`。`gpu.res()` 建资源时 `emOn` 还是 0，
所以贴图一定没建。`sl_gpu_emissive_bake` 里显式补建（`if (g.ok && !g.emTex && !sl_gpu_create_em())`）。

### 2. 逐帧 `cudaMalloc` 是同步的

原实现每次调用都 malloc/free 三个 `res*res*3` 浮点缓冲 + 遮挡缓冲，逐帧调用时单帧
飙升到 **1.1–4 s**。改成按容量缓存后稳态 63 ms（256 分辨率）。

### 3. 环境变量要能压过脚本

脚本写了 `emissiveBake(1 …)` 之后，再做「开/关」A/B 就没法只用环境变量了。
`SEED_GPU_EM=0` 做成硬开关（进函数先把手上的 `on` 归零），
`SEED_GPU_EM_REFRESH` / `SEED_GPU_EM_RES` 覆盖两个数值参数——不用为每个组合重编 demo。

### 4. 判帧率前先看 `nvidia-smi`

同一配置两轮跑出 14 fps 和 49 fps。`nvidia-smi` 显示
**GPU 利用率 100%、显存 9869/10240 MiB**——Wallpaper Engine、Steam、Edge、Doubao
一直在跑。窗口模式 + 桌面合成器争抢时，任何「帧率 A/B」都是噪声。

稳定的口径只有两个：

- **被测代码自身耗时**：`GetTickCount64` 只包住 `g_emBake()` 调用（`[gpu] emissive: … ms`）。
- **逐像素出图对比**：`SEED_GPU_DUMP_BMP` + `SEED_GPU_DUMP_FRAME`，
  同帧、同样场景状态（`SEED_GPU_EM_REFRESH=0` 固定方块位置）。

另外 `[perf]` 的 `avg` 是从第 0 帧起的窗口均值（每 60 帧打一次 59 帧窗口），
首帧 CUDA 初始化会污染最前面几个数，看 `max` 和尾部窗口更可靠。

### 5. 出图 BMP 是负高度（top-down）

`SEED_GPU_DUMP_BMP` 写的是 `height = -720`（top-down）。自己写缩小脚本时如果按
bottom-up 处理行序，图会上下颠倒——看到「地面在上、天空在下」先怀疑这个。

## 实测数据

### 烘焙耗时 vs 分辨率

| res | `slm_bake_emis` 耗时 | 说明 |
| --- | --- | --- |
| 256 | 63 ms | 稳态 |
| 192 | 16–31 ms | |
| 128 | 0–15 ms | demo 默认 |

### 成品画面差异（1280×720，同帧，refresh=0 固定方块）

| 对比 | avg | max | px>4 |
| --- | --- | --- | --- |
| 256 vs 192 | 0.008 | 2 | 0.000% |
| 256 vs 128 | 0.021 | 5 | 0.000% |

### 贴图层面（128 双线性放大到 256 再比）

avg 0.54、max 41（只在光斑边缘）、`px>10` 占 0.42%、
亮度覆盖 19.86%（256）vs 20.13%（128）。

### 光斑确实在跟随（f20 vs f60）

- 贴图：228759/262144 个 texel 变化（87%），maxdiff 514。
- 画面：avg 4.18、`px>30` 占 2.95%，而两帧平均亮度 72.45 / 72.20（能量守恒）。

## 验证 / 回归

- `node tests/test-suite.js` → **1826/1826**
- `npm run verify:clc-feature` → 探针 **56/56**
- `npm run test:bootstrap` → **10/10**
- `npm run verify:clc-win32` → **OK**
- `node tools/clc-codegen-snapshot.js` → 410 unchanged / **4 changed** / **1 added**
  - `examples/clc/seed_three_demo.seed`：本轮改的（预期）
  - `scn_binary_search_optimization` / `scn_dynamic_programming` / `scn_speed_optimization`：
    三个文件不含 `gpu.` / `win32.`，**与本轮无关**，属基线刷新后的遗留漂移
  - `tests/seed/basic/forin_in_while.seed`：新增语料，无基线
  - **未执行 `--write`**，等确认

## 顺手清理

`[perf]` 每 60 帧无条件多打两行 `[dbg] spotFx3=` / `[cube] n=… drawn=…`，改成
`SEED_GPU_CUBEDEBUG` 门控（`g_godCubeDrawn` 全仓库只有初值、从不赋值，
`drawn=0` 恒真，是死调试）。

## 回滚

- `sl_gpu_rt.c` 三处闸门恢复 `!g.emBaked`；删 `sl_gpu_emissive_bake` 与 cli.ts 的声明/注册。
- `seed_lightmap.cu` 的 `ensure_emis` 换回每次 malloc/free。
- 备份：
  - `tools/clc/sl_gpu_rt.c.bak-emrefresh-20261130`
  - `tools/clc/sl_gpu_rt.c.bak-dbgcleanup-20261130`
  - `tools/clc/seed_lightmap.cu.bak-emcache-20261130`
  - `tools/clc/seed_lightmap.dll.bak-emcache-20261130`
  - `src/cli.ts.bak-emrefresh-20261130`
  - `examples/clc/seed_three_demo.seed.bak-emrefresh-20261130`

## 追加：两道闸门不一致 —— 「地面亮了，材质却没在发光」

用户质疑：「材质不是材质自发光，因为你这里材质都没发光，地面却亮起了光亮」。

### 结论

观察成立，但根因不是「光斑来自别的光源」，而是**两个阈值不是同一个**：

| 闸门 | 判据 | 换算 emis |
| --- | --- | --- |
| 允许当地面/体积光源 | `g_emThreshold = 0.55` | ≥ 140 |
| 本体看得出发光（过 bloom 1.05） | `2.6 × 0.55 × emis/255 > 1.05` | ≥ 187 |

140–187 区间：地面有光池、本体像涂了层黄漆。

### 因果实验（不是推理）

1. 把发光材质临时改绿 `(0.20, 1.0, 0.35)` 重编出图 → 地面光斑增量变成
   `R+0 / G+47 / B+10`（另一处 `-4 / +59 / +13`）。**光池色相跟着材质色走**。
2. `emis=0` → 地面增量归零。
3. 2×2 正交（烘焙 × bloom）：烘焙贡献 avg 2.33（19.7% 像素，重心在画面下半 =
   地面），bloom 贡献 avg 1.18（重心在方块附近）。光斑 2/3 来自地面辐照、1/3 来自 bloom。

### 修法

`sl_gpu_em_threshold()`：默认把光源门槛抬到 bloom 门槛
（`g_bloomThreshold / (2.6 × 0.55) ≈ 0.734` —— `g_emNorm` 把 luma 归一到 0.55，
所以这个门槛与 albedo 无关）。`g_emThresholdSet` 在脚本调
`gpu.emissive(threshold≥0)` 或设 `SEED_GPU_EM_THRESHOLD` 时置 1，尊重脚本；
`g_emNorm` 关掉时退回 0.55。两处使用点（发光面收集、radiosity recv 的 `o[15]`）统一走它。

验证：默认 `emis=255` 出图**逐字节不变**（无回归）；`emis=160` 地面增量 → 0。
`win32_godray_beams` / `win32_raycast_lab` 显式传 0.55，行为不变。

### 观感：浅黄撞 ACES 肩部

`(1.0, 0.85, 0.30) × 2.6` 三通道一起撞肩部 → 方块烧成近白，像塑料块。
改饱和琥珀 `(0.98, 0.62, 0.14)`：光晕与地面光池都是暖橙、边缘保留色相。
备份 `examples/clc/seed_three_demo.seed.bak-ambercolor-20261130`。

### 未处理

方块基座处有一块深黑的太阳阴影落在光池里。物理正确（发光体照样挡太阳），
但视觉上会读成「不透明挡板 + 另有光源」。消除需在阴影 pass 跳过自发光批次，
属全局行为改动，未做。

### 备份

- `tools/clc/sl_gpu_rt.c.bak-embloomalign-20261130`
- `examples/clc/seed_three_demo.seed.bak-ambercolor-20261130`

## 追加：发光烘焙换成三角形面光源解析积分

用户问「这个光斑效果是否符合真实的物理效果」。审查后判定：
**公式对、几何与离散化不物理**，按可修性给了三条建议，用户选第 3 条
（改 kernel，不动 shader / 不动其它场景）。

### 改了什么

新增 `slm_bake_emis_tri`（`tools/clc/seed_lightmap.cu`），逐 texel 用
Lambert 多边形辐照度闭合式做真正的面积分：

    E = (L/2) · | n_rec · Σ_i (a_i × b_i)/|a_i × b_i| · θ_i |

- 输入 `tri` 每面 12 float：`v0 xyz / v1 xyz / v2 xyz / 线性rgb×emis`。
  **面积由顶点自带**（闭合式内建），不再乘 `area`；也不再需要
  `d2 < 0.25` 那个 0.5m 人工下限——正下方天然有界。
- 宿主新增 `g_emFace` 顶点流（`sl_gpu_rt.c`）。`emTris` 的 9 float 布局被
  godray（`godSources`）和 radiosity（`slm_rad_bake` 的 emit 入参）共享，
  不能改 stride，所以单开一条 12 float 的流，只在 `sl_gpu_create_em` 分配。
- 默认走解析路径；`SEED_GPU_EM_KERNEL=point` 回退点近似；
  `SEED_GPU_EM_BLUR=0` 关 3×3 盒模糊。DLL 缺 `slm_bake_emis_tri` 时
  `g_emBakeTri == NULL` 自动回退，老 DLL + 新 runtime 不会崩。

### 结果：正确性提升，观感几乎没变

| 场景 | 全幅 avg | max | px>6 |
| --- | --- | --- | --- |
| 方块 2.2m 高（默认，远场） | 0.127 | 9 | 0.151% |
| 方块 0.55m 高（近场探针） | 0.095 | 28 | 0.65% |

远场差异放大 16 倍后**近乎全黑**。原因是物理上必然：0.8m 面板在 2.5m 高时
d/R ≈ 5.5，球光源在球外就是严格 1/d²，两种写法收敛到同一个值。点近似的
误差只在 d 与 R 同量级时浮现。

近场（d/R ≈ 1.2）的差异呈**放射状条纹**：12 个离散点光源各投一个圆斑叠加，
边缘出现星芒状突起；解析路径是连续的。这是本次改动的真实收益，只是当前
demo 的参数用不到。

**成本**：烘焙 15–16ms @128（与点近似相同，`acosf` 开销被内存访问掩盖）；
整帧 16.73ms / 60fps 未变。

### 顺带确认的两件事

1. `SEED_GPU_EM_BLUR` 开/关实测整幅 avg **0.012**——128 分辨率 + 双线性采样下
   盒模糊对成品没有影响。它本是旧内核抹「三角状亮斑」的补丁，解析路径不需要。
2. 远端地面那 +4 级增亮（`emis=255` vs `0`）**是物理正确的**，不是 bug。
   20m 外 E≈0.022，Lambert 后约 4 级 sRGB，与实测 22.7/18.6 吻合。之所以
   看起来"整个地面都亮"，是缺 auto-exposure，不是公式错。

### 下一步候选（未做）

- **竖直面吃光**：shader `upW = saturate((n.y-0.05)*2)`，`n.y=0` 直接 0。
  实测关 bloom 后高台侧壁增量仅 +1.1；开 bloom 的 +15.9 **全部来自屏幕空间
  溢光**，与几何无关。修它必须走 radiosity 的任意朝向路径，成本 15ms → ~250ms。
- 提高烘焙分辨率（>128）能让解析的三角轮廓显现，成本按 res² 涨。

### 备份

- `tools/clc/seed_lightmap.cu.bak-trilight-20261130`
- `tools/clc/sl_gpu_rt.c.bak-trilight-20261130`
- `tools/clc/seed_lightmap.dll.bak-trilight-20261130`
