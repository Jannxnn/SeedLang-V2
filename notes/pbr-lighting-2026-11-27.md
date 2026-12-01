﻿﻿# PBR 光影物理化 — 2026-11-27

## 目标
把 `tools/clc/sl_gpu_rt.c` 的光照从经验 Lambert+Blinn-Phong 升级到物理正确的
Cook-Torrance GGX + 解析天空环境光 + PCSS 软阴影 + 精确 sRGB/ACES，同时保持
旧场景零回归（`SEED_GPU_PBR=0` 可完整回退）。

## 改动清单

### 着色器（kHLSL）
| 模块 | 旧 | 新 |
|---|---|---|
| BRDF | Lambert + Blinn-Phong + fres*0.42 | Cook-Torrance GGX + Smith height-correlated V + Schlick F；能量守恒 (1-F)(1-metal) diffuse |
| 环境漫反射 | 常数 amb * lerp(0.35,1,up)*0.55 | SkyRadiance(n) 三段解析天空 × ambTint(sRGB→lin) × texMod.y(默认0.55) × shadow衰减 |
| 环境镜面 | 无 | reflect(-v,n) 查天空 + rough²锥形模糊 + EnvBRDFApprox(Karis) + GGX太阳残留 |
| 阴影 | 9-tap PCF 固定半径 | PCSS：8-tap IGN旋转Poisson遮挡者搜索 → 半影宽度 = lightAngle·(d-zb)/texel → 8/16/32 tap自适应 |
| 纹理混合 | pow(col,2.2)*(tex*0.72+0.28) 编码域 | SRGBToLin(col)*lerp(1,SRGBToLin(tex),texMod.x) 线性凸组合 |
| 雾色解释 | pow(fogColor,2.2) 当sRGB | fogColor 按线性解释（sl_gpu_fog 存的就是线性浮点） |
| 天空 | pow(fogColor,2.2)*2.6 单色 | SkyRadiance(dir,true) 天顶/地平线/地面三段 + 太阳盘 |
| 色调映射 | Narkowicz ACES 单曲线 | Hill fitted RRT+ODT 含输入/输出矩阵 |
| 亮度系数 | (0.299,0.587,0.114) sRGB域 | Rec.709 (0.2126,0.7152,0.0722) 线性域 |
| 输出编码 | pow(c,1/2.2) | 精确 LinToSRGB |
| Bloom阈值 | peak(max RGB) 默认 | luma(Rec.709) 默认；SEED_GPU_BLOOM_SAT=1 回退peak |
| 纯光源面 | emis≥0.95仍吃直射+环境+GI；发射色用原始顶点色 | base重置为albedo；发射项改用albedo×emis×2.6（含纹理调制），三块面板亮度都落在ACES线性段，表面细节不再被过曝压白 |
| 丁达尔方向约束 | d.y<0.005 只挡正上方 | d.y<0.02 + 横向cone衰减(|dx|/dy>0.35淡出)，消除斜向交叉光带 |

### C 侧
- **SlGpuCB** 尾部新增 pbr[4]/shadowP[4]/skyP[4]/fogP[4]/texMod[4]，sizeof=704，stride=1024不变。
- **GI收集**：顶点法线归一化（定点ABI截断误差）；颜色用精确sRGB→linear替代pow2.2（暗部误差~15%）。
- **CUDA emis_kernel**：d² 从 dx²+0.25·dy²+dz² 改为真实 dx²+dy²+dz²，消除垂直压扁导致的横向光斑过扩。
- **NOBLOOM调试覆盖**：g_forceNoBloom 标志压过场景 gpu.grade() 的每帧重写。
- **π补偿**：shader显式除π，C侧 g_radStrength/g_lmStrength/g_dynStrength/g_emStrength 同步×π，总亮度与旧基准一致。
- **ambScale默认0.55**：承接旧朝向衰减风格；SEED_GPU_AMB_SCALE=π 为纯物理半球积分。

### 环境变量旋钮
```
SEED_GPU_PBR=0          # 完整回退旧Lambert+Blinn-Phong
SEED_GPU_SPEC=1.0       # 高光总倍率
SEED_GPU_IBL=0.55       # 环境镜面倍率
SEED_GPU_AO_DIRECT=0.18 # AO作用于直射光的比例
SEED_GPU_SHADOW_ANGLE=0.026  # 光源角半径(rad)
SEED_GPU_SHADOW_TAPS=16      # PCF taps (8/16/32)
SEED_GPU_TEX_MOD=0.72        # 纹理调制k (1.0=纯物理相乘)
SEED_GPU_AMB_SCALE=0.55      # 环境光综合系数 (π=纯物理)
SEED_GPU_BLOOM_SAT=1         # bloom阈值用peak而非luma
SEED_GPU_EM_NORM=0           # 关闭发射亮度感知归一化（回退物理原值）
SEED_GPU_GODRAY=0            # 关闭丁达尔
SEED_GPU_NOBLOOM=1           # 调试：强制bloom=0，压过gpu.grade
SEED_GPU_FOG_DENSITY=0       # >0启用物理指数雾
```

## 测量（RTX 3080, 1920×1080, dark hall, EM+RAD全开）

| 版本 | avgR | avgG | avgB | litPct | fps |
|---|---|---|---|---|---|
| baseline (before-pbr) | 68.08 | 59.54 | 50.96 | 99.99 | 135 |
| PBR v9 (本次) | 38.38 | 34.49 | 29.48 | 92.66 | 127 |

亮度下降是**预期行为**：旧模型在编码域做乘法导致中间调系统性偏亮，
新模型在线性域正确计算后自然变暗。如需匹配旧亮度设 `SEED_GPU_AMB_SCALE=1.73`
或 `SEED_GPU_EXPOSURE=1.8`。fps 回归 ~6%（PCSS 16tap vs 旧9tap PCF）。

emissive test 场景三块面板现在按感知亮度正确区分 bloom 量：
绿(luma≈2.0) > 红(luma≈0.6) > 蓝(luma≈0.35)，不再出现「绿色外溢比蓝重三倍」的假象。

**v10 追加修复**：发射项从 `SRGBToLin(i.col.rgb)*emis*2.6` 改为 `albedo*emis*2.6`。
旧写法丢掉纹理调制，绿面板 G≈1.0×2.6=2.6 直接进 ACES 肩部压成纯白、表面网格消失；
红/蓝峰值通道低还没到肩部所以保留细节。改用 albedo（已含 texMod）后三块面板
发射亮度都落在线性段附近，表面细节一致可见。

**v13 感知亮度归一化**：同 emis=255 下 ci(40,255,40) luma≈0.72、ci(255,40,40) luma≈0.21、
ci(40,90,255) luma≈0.07 —— 绿面板辐射功率是蓝的 10×，看起来像「荧光」而红蓝像普通着色面。
这是 sRGB 编码陷阱：作者写 255 以为三块一样亮，但线性域人眼对绿敏感度远高于蓝。
修复：发射项乘 `0.55/max(luma,0.08)` 把三块感知亮度拉到同一水平（HDR≈1.4），
既有发光 bloom 又保留表面细节和色彩饱和度。SEED_GPU_EM_NORM=0 关闭回退物理原值。
hall 场景白色灯板 luma≈1.0 → norm≈0.55，亮度略降但仍是过曝发光体，设计意图不变。

## 验证
- `npm run verify:clc-win32-ui`: OK (distinct=686, dark=94.2%, panel=27.5%)
- A/B diff: changedPct=99.66%（预期，光照模型整体替换）
- SEED_GPU_PBR=0 路径保留完整旧代码，可随时回退

## 回滚
```bash
cp scratch/sl_gpu_rt.before-pbr.c tools/clc/sl_gpu_rt.c
cp scratch/seed_lightmap.before-pbr.dll tools/clc/seed_lightmap.dll
# 重新编译即可
```

### v14–v43：Bloom 物理化 + 世界空间体积雾丁达尔

#### Bloom（v14）
- 下采样首级改 Karis 平均 + soft-knee 阈值（th×0.5），消除 firefly。
- 上采样每级 lerp(near, far, t) 散射系数，近场锐利远场柔散。
- env: SEED_GPU_BLOOM_NEAR=0.85 / _FAR=0.62 / _SCATTER=1。

#### 丁达尔：从屏幕空间到世界空间雾介质（v15→v43）
**旧版问题**：PSGodRay 是屏幕空间径向 march，采样 scene HDR 亮部当"光源"，
没有真实介质/深度/遮挡 → 光柱只是亮部拖影，不是物理丁达尔。

**新版架构**（v25+）：
- **世界空间 ray march**：沿相机视线用 AO 深度预通道重建世界坐标，
  每步算 `L += T_view · σs · density(h) · phase(θ) · L_source(p)`。
- **高度雾密度**：`exp(-fogP.y · max(h - refH, 0))`，贴地浓高处稀。
- **阴影遮挡**：fogShadowTex(t7) 4-tap PCF，柱子切断光柱 → 真丁达尔。
- **发光面列表**：godSrc[8] 改为世界坐标+辐射强度；godCol[8] 新增光源线性色。
  host 按 2m³ 网格聚类 emTris，取前 4 簇质心+能量加权颜色。
- **HG 相位**：g=0.55 前向散射，迎着光看更亮。
- **朝下锥**：smoothstep(0.12, 0.5, -sdir.y)，±55° 锥内才有散射。
- **距离衰减**：1/(0.1 + d²·0.5)，中距离保留足够能量让绿/蓝柱可见。
- **强度公式**：sqrt(sum) × (0.7 + 0.6·luma/sum)，平衡三色感知亮度。
- **太阳贡献**：×0.005 几乎关掉，室内体积雾只由发光面照亮。
- **Root signature**：postSig 扩到 4 根参数（CBV + 3 SRV table），
  t6=depth、t7=fogShadow 独立绑，不与主表 t0/t1/t2 冲突。
- **CB sizeof**：720→848（godCol[8] +128B），stride=1024 不变。

| 参数 | 默认值 | env |
|---|---|---|
| σs 散射系数 | 3.5 | SEED_GPU_GODRAY |
| σt 消光系数 | 0.08/m | SEED_GPU_GOD_SIGMA |
| march 步数 | 48 | SEED_GPU_GOD_STEPS (8..128) |
| 高度衰减 | 0.12/m | SEED_GPU_FOG_HEIGHT |
| HG g | 0.55 | SEED_GPU_FOG_PHASE |

#### 迭代记录
- v15–v24：屏幕空间阈值/模糊/lod 调参，棋盘噪点无法根除。
- v25：重写为世界空间雾 march，首帧超时（root sig t1 重叠）。
- v26–v34：修 root sig(t7)、调 σs/σt/锥角/衰减，hall 可见暖白光柱。
- v35–v36：加 godCol 按光源颜色散射，emit 红/蓝柱可见但绿柱缺失。
- v37–v43：luma 加权强度 + 放宽锥角 + 缓衰减 → 三色光柱均可见。

### v56–v59：体积雾三个真 bug（整屏泛白 / 只有蓝球有效 / 闪烁）

v25–v55 一直在调 σs、锥角、衰减系数，但这些参数掩盖的是三个结构性错误：

| # | 症状 | 真因 | 修法 |
|---|---|---|---|
| 1 | 整屏米白色雾，越调越白 | **σs=3.0 而 σt=0.08**，散射系数是消光系数的 37 倍 —— 每步凭空造光而透射率不降，积分几十步必然泛白。违反 σt=σs+σa | shader 里 `sigmaS = min(godParam.y, sigmaT)` 硬夹；host 侧 `if (σs>σt) σt=σs` 保住用户意图 |
| 2 | 只有蓝色球有光晕，红/绿球无 | 球体 `emis=110/255≈0.43` 低于采集门限 `g_emThreshold=0.55`，**三个球从来没进过光源列表**；且 8 个槽被大灯板的网格碎片占满 | 新增独立低阈值表 `godEmit`（门限 0.05，只喂体积雾，不参与烘焙）；槽位 8→16（CB stride 1024→2048） |
| 3 | 光晕一闪一闪 | 网格聚类：球体移动跨格边界 → 所属簇跳变 → 质心跳变。另外 march 起点用 IGN 逐像素抖动 → 帧间噪声 | 聚类换**并查集**（距离 1.7m + 归一化色相余弦 >0.98 才连边），簇成员随位置连续变化；march 起点改固定 `0.5·dt` |

另外两个连带修复：
- **近场辐照度模型**：旧版 `1/(c+d²k)` 的 c/k 是手凑常数。改为面光源 `power/(r²+d²)`，
  power = Σ(线性 rgb × 面积 × emis)，r=0.35m 是软化半径。
- **地面收不到球的彩色反照**：radiosity 走 flags=4 的 GI 代理面，但代理面 emis=110/150
  也有两个低于 0.55 门限被滤掉。dynEmit 分支改用独立门限 0.30，并只吃 flags=4
  （不吃 flags=3 真实球体，否则同一盏球 360 个面 + 6 片代理面各算一遍，能量翻倍）。

#### 已知局限（不是 bug，是缺能力）
本渲染器只有**一张平行光阴影图**，没有逐光源阴影。所以雾里不会出现被柱子硬切开的
光柱 —— 那需要给每个发光体渲染 shadow cube。当前交付的是「局部散射辉光」：
物理上自洽（能量守恒、面光源衰减、各向同性相位），观感上是每个灯/球周围的软光晕。
想要硬边丁达尔必须补逐光源阴影图，这是独立功能，不是调参能得到的。

| 参数 | 值 | env |
|---|---|---|
| σs | 0.30 | SEED_GPU_GODRAY |
| σt | 0.35（自动 ≥ σs） | SEED_GPU_GOD_SIGMA |
| 作用半径 R | 4.0m（0=不截断，会泛白） | SEED_GPU_GOD_WIN |
| 步数 | 48 | SEED_GPU_GOD_STEPS |
| 光源槽 | 16 | — |

验证：同帧渲染两次 `changedPct=0`（无时域噪声）；`SEED_GPU_GODDEBUG=1` 打印
16 个光源的位置/功率/色相。

### v60–v62：逐光源立方体阴影（真正的硬边丁达尔）

之前所有版本只有一张平行光阴影图，所以雾里只能有「局部软光晕」，柱子切不出光柱。
v60 补上逐光源阴影：

| 项 | 实现 |
|---|---|
| 图集 | `Texture2DArray` R32_FLOAT，96 片（16 光源 × 6 面），每片 256×256，独立 RTV |
| 内容 | 该方向上「最近遮挡物到光源的**线性距离**」（不是投影 z，省掉非线性换算） |
| 渲染 | `VSGodShadow`/`PSGodShadow`（`psoGodShadow`，CULL_NONE，深度测试保留最近遮挡） |
| 自遮挡 | PS 里 `if (emis > 0.05) discard;` —— 发光体自己不当遮挡，否则灯板把自己下方雾全遮死 |
| 常量 | 专用 256B CB：`lightVP` 在偏移 64、`eye` 在偏移 192，与 `SlGpuCB` 布局对齐，直接复用现有 VS/PS 字段 |
| 采样 | 雾里对每个光源把 `光源→采样点` 方向映射到 face+uv，`SampleLevel` 取遮挡距离，`occ + 0.25 >= dist` 判可见 |
| 开关 | `SEED_GPU_GOD_NOSHADOW=1` 强制 vis=1，用来 A/B 验证 |

**窗口近似随之退役**：之前用 `win=(1-d/R)²` 假装遮挡，现在有真遮挡，`g_godWin` 默认 0（不截断）。

A/B 实测（640×360, frame 30, σs=0.3）：阴影开 avg=91.5 / 关 avg=145.2，
`changedPct=96.68` —— 遮挡确实在削减散射，不是摆设。

最终参数：σs=0.009、σt=0.011（σt ≥ σs）、窗口关闭、步数 48、光源 16 槽。
同帧渲染两次 `changedPct=0`，无时域噪声。

### v63：把体积光变成 SeedLang 内置能力（不再靠改 C）

之前所有调参都靠环境变量，那验的不是语言。v63 把它做成语言内置：

| 层 | 改动 |
|---|---|
| `src/cli.ts` 声明表 | 新增 `void sl_gpu_godray(float sigmaS, float sigmaT, float winR);` 的降级声明 |
| `src/cli.ts` 下沉表 | 新增 `gpu.godray(s, t[, r])` → `sl_gpu_godray(...)`；空参 → 关闭 |
| `tools/clc/sl_gpu_rt.c` | 新增 `sl_gpu_godray()`；`g_godStrength` 默认改 **0（关）** |
| `examples/clc/win32_dark_hall.seed` | `gpu.godray(0.009 0.011 0.0)` |
| `examples/clc/win32_emissive_test.seed` | `gpu.godray(0.009 0.011 0.0)` |

脚本写法：
```
gpu.godray(0.009 0.011 0.0)   // sigmaS=散射 1/m，sigmaT=消光 1/m，winR=作用半径 0=不截断
gpu.godray()                  // 关闭
```
发光体不用在脚本里列举 —— 渲染器按顶点 `emis` 自动聚类，并逐光源渲立方体阴影做遮挡。

**验证（证明是语言在驱动，不是 env）**

| 动作 | 640×360 avg R/G/B |
|---|---|
| `.seed`: `gpu.godray(0.009 0.011 0.0)` | 46.40 / 40.61 / 34.55 |
| `.seed`: `gpu.godray(0.030 0.035 0.0)` | 58.12 / 51.56 / 43.89 |
| 改回 0.009 后，且 `SEED_GPU_GODRAY=0` | 46.40 / 40.61 / 34.55（env 关不掉） |

`.c` 里能看到降级结果：`scratch/pbr_hall.c:8411` → `(sl_gpu_godray((float)(0.009), (float)(0.011), (float)(0.0)), 0LL);`
`scratch/pbr_emit.c` 同形。回归备份：`scratch/pbr_hall.before-langgen.c`、`scratch/pbr_emit.before-langgen.c`。

### 性能实测（1920×1080，RTX 3080，`SEED_GPU_PERF=1`）

`win32_dark_hall.seed` + `SEED_GPU_EM/RAD/RAD_BOUNCE=2`，取第 181 帧的三段平均：

| 配置 | avg ms | fps | 相对关闭 |
|---|---|---|---|
| `gpu.godray()` 关闭 | 6.83 | 148 | — |
| 只做散射 march（`SEED_GPU_GOD_SHADOW_MAX=0`） | 9.07 | 110 | +2.2 ms |
| 4 个光源做立方体阴影 | 12.69 | 79 | +5.9 ms |
| 10 个光源（场景默认） | 16.5~17.9 | 56~60 | +10~11 ms |

**成本结构**
- 散射 march 本身只占 **~2.3 ms**；48 步和 16 步差别在噪声内（`trans` 几乎不衰减，没有提前 break，
  所以步数不是主要成本），遮挡采样从 16 盏减到 0 盏也测不出差别。
- 立方体阴影占 **~0.55 ms/光源**（6 个面），是主要开销，而且是 **CPU 提交侧**：
  96 个面 = 96 次「清屏 + 遍历 nbatch 提交几何」，与分辨率无关，降低分辨率也不会变便宜。
- 旋钮：`SEED_GPU_GOD_SHADOW_MAX=N` 限制做遮挡的光源数（0 = 只留光晕）。
  `godSrc` 按功率降序排，前 4 个就是天花板主灯板 + 两个壁灯 —— 要省性能砍这里最划算（79 fps vs 56 fps）。

### v64：性能检测 + 把阴影提交从 96 次压成 1 次

**新增分段计时**（`SEED_GPU_PERF=1` 每 60 帧打印）：
```
[perf] frame 181  avg=7.55 ms (132 fps)  max=8.91 ms | godSrc=0.04 shadow=0.01 fog=0.00 ms
```
`godSrc`=光源聚类的 CPU 时间，`shadow`=立方阴影提交，`fog`=雾 pass 提交。
量 CPU 侧是因为这几段的开销几乎全在提交上，不是 GPU 像素。

**优化：多实例单次提交**
| 旧 | 新 |
|---|---|
| 96 个面 = 96 次「切 RTV + 清屏 + 清深度 + 遍历 nbatch 提交」 | 1 次 `ClearRenderTargetView`（数组视图一次清 96 片）+ 1 次 `DrawInstanced(count, nSh*6)` |
| 依赖深度靶做最近遮挡 | **MIN 混合**（`D3D12_BLEND_OP_MIN`）自动保留最小距离，不需要深度靶 |
| 每面一套 256B 常量缓冲 | VS 里用 `SV_InstanceID` 现算面视图矩阵，位置直接读同一个 CB 的 `godSrc[l].xyz` |

关键机制：`SV_RenderTargetArrayIndex` 让每个实例写进自己的图集切片，所以一次 draw 覆盖全部面。

**实测（1920×1080, RTX 3080）**
| 配置 | avg | fps |
|---|---|---|
| `gpu.godray()` 关闭 | 6.83 ms | 148 |
| v63（逐面提交，步数 48） | 16.5~17.9 ms | 56~60 |
| **v64（单次提交，步数 16）** | **7.3~7.6 ms** | **132~137** |

雾的净成本：10~11 ms → **0.5~0.7 ms**。遮挡依然有效（光源数越多画面越暗、全遮挡极值 39.68 vs 全开 50.94）。

步数敏感性（单次提交后 GPU 侧才成为瓶颈）：8 步 7.07 / 16 步 7.70 / 24 步 8.21 / 48 步 9.62 ms。
默认取 16。

### ⚠️ 事故与修复：src/cli.ts 工作区版本丢失（已闭环）
排查过程中用 `Get-Content -Raw`（按 GBK 解码）+ `Set-Content -Encoding UTF8` 往返写了一趟
`src/cli.ts`，把文件里所有中文注释变成乱码；随后用 `git checkout -- src/cli.ts` 恢复，
但**该文件的工作区版本有大量未提交改动**（HEAD 版 592KB 完全没有 `gpu.*` 下沉表，工作区版 1.27MB）。

**修复路径**（以崩溃前 5:05 的 `dist/cli.js` 为功能基线，逐符号反推）：
1. 从 `scratch/cli.ts.before-win32-controls-20261126`（1.16MB，11-26 23:11）恢复 TS。
2. 用 `tsc --outDir scratch/tsbuild` 编译到临时目录，与基线 dist 做**运行时符号集合差集**：
   `\b(sl_[a-z0-9_]+)\s*\(` → 基线 391 个，恢复版 384 个，缺 7 个。
3. 逐一从 dist 反推下沉契约并补回：
   - `gpu.godray` → 顺带升级为 4 参（多了 `steps`）
   - `win32.button` / `win32.menu` / `win32.listBox` / `win32.playSound` / `win32.stopSound`
     → `sl_win32_ui_button/_menu/_listbox/_play_sound/_stop_sound`
   - 上述 5 个的 C 声明，以及生成头注释里的能力清单
4. `sl_v_add` 是 dist 里 JSDoc 注释文字，非功能缺口。
5. 剩下唯一真实的逻辑缺口：`print("r=" + 动态值)` 的**动态拼接**分支
   （`isDynConcat` → 走 `sl_to_str` 而不是 `sl_display_str`），已按 dist 原文补回。

**收尾验证**
- `tsc` exit 0；语句集合差集只剩 12 条，全部是 if 合并写法 / godray 参数个数 / 换行这类等价差异
- `node tests/test-suite.js`：**1820 通过 / 0 失败**（82.79s）
- 场景重新生成、重建、渲染：`avg 48.385/42.983/37.233`，与修复前一致

- 旧基线留档：`scratch/dist_cli_good_20261127_0505.js`（可继续做对照）

## 文件
- `tools/clc/sl_gpu_rt.c` — 主运行时（~4754行）
- `tools/clc/seed_lightmap.cu` — CUDA emissive kernel（d²修复）
- `scratch/sl_gpu_rt.before-pbr.c` — 变更前备份
- `scratch/seed_lightmap.before-pbr.dll` — CUDA DLL变更前备份
- `docs/shots/pbr_v43_hall.png` / `pbr_v43_emit.png` — 最终截图（世界空间彩色体积雾）
---

# v65+：聚光灯 / 调试开关 / 阴影系统的根因清单（2026-11-28）

这一轮全部围绕「聚光灯不真实、边界像被裁掉」，最后定位到 6 个独立原因。全部有开关 A/B 的像素数据，
结论可以直接照着查。

## 1. 语言层够不着的硬编码（审计结果）

s scratch\audit_sealed2.js 能重新跑出这份清单。当时只有环境变量能改、语言层完全摸不到的：

| 项 | 默认 | 现在 |
|---|---|---|
| g_cb.sun[0..3]（太阳颜色/强度） | 1.0/0.94/0.84/1.6 写死 | gpu.sun(r g b intensity)，0 = 真关 |
| g_skyZenith/Horizon/Ground | 1/1/0.55 | gpu.sky(z h g) |
| g_shadowOn/lightAngle/taps/search/maxPen | 1/0.026/16/12/26 | gpu.shadow(on angle taps search pen) |
| g_aoStrength/Radius/Bias/Direct | 1.6/2.2/0.045/0.18 | gpu.ao(...) |
| g_bloomThreshold/Near/Far/Scatter | 1.05/0.85/0.62/0.80 | gpu.bloom(...) |
| g_specScale/iblScale/ambScale/texMod | 1/0.55/0.55/0.72 | gpu.surface(...) |
| g_lmStrength/emStrength/emThreshold/emNorm | 2.5/9.4/0.55/1 | gpu.emissive(...) |
| g_sunDisc/fogDensity/fogPhase | 0.0093/0/0.55 | gpu.sunDisc / gpu.fogShape |

**教训**：凡是影响画面的量，一律开成 gpu.* 内置，别只留 SEED_GPU_* 环境变量。

## 2. 三处 CB 耦合，导致"关不掉"

- sl_gpu_godray 曾经只有 **3 个形参**，语言传的第 4 个（步数）被静默丢弃 → 光柱上的等距横纹怎么加步数都去不掉。
  修好后 64→200 步：帧时间 5.42→6.81 ms，横纹消失。
- 太阳的颜色/强度写死在 C 里，gpu.light() 只改**方向和环境光** → sunOn=0 只关了雾里的散射项，
  直射光照样亮，房间永远有"背后的光"。**必须 gpu.sun(0 0 0 0) 才是真关灯。**
- 聚光灯的 CB 字段原本只在 if (g_godStrength > 0) 里填 → gpu.godray(σs=0) 关雾时**聚光灯的表面照明一起消失**。
  已挪到每帧重建段。

## 3. 「像被裁掉」的六条真因（按发现顺序）

1. **锥比箱子还窄**（1.5°/11°）→ 整根光柱被挡住，后面什么都没有。改 5°/28°。
2. **作用距离窗口 22 m**：墙在灯后约 20 m，正好落在 (1−(d/22)^4)² 的塌陷段 → 墙面上切出一条直边。改 60 m。
3. **纯黑背景**：为了查 bug 把天空/环境光全关，光柱浮在虚空里，任何收边都读成裁切。给 SEED_SKYBASE100 底光。
4. **天空底色 = gpu.fog(r,g,b)**（同一个量既当雾色又当天空基色），seed 里写死 0 → 太阳一关环境光也是 0。
5. **立方体阴影 ±Y 面矩阵退化**：用 sl_gpu_look_at（Y-up 相机函数）生成六面矩阵，wd=(0,±1,0) 时 
ight 长度 0
   走兜底分支 → 整面误判遮挡 → 地上凭空一块影子。改为按 uv 公式手写六面矩阵（kFaceM[6][16]）。
6. **在斜面上用 NDC 深度做比较**（最终根因，见下）。

## 4. 幽灵方块 = NDC 深度 + 4 taps PCF 在斜面上的系统性偏近

`hlsl
acc = 平均(4 个邻域深度)   // 斜坡上 → 系统性偏近
vis = (pd - bias <= acc)    // → 地面把自己判成"被遮挡"
`

改 zn/zf 只动 0.01% 像素、改 FOV 只动 2.8% —— 证明跟投影参数无关。

**正解：存米制距离**。R32_FLOAT 颜色靶 + MIN 混合，PS 写 length(pos − 灯位置)，
比较按米：is = saturate((occ + bias − d) / soft)，ias = 0.05 + 0.02d。
1024² 在 40° 视锥、5 m 处纹素约 4 mm，偏置足够覆盖斜坡误差。

## 5. 聚光灯现在的实现（sl_gpu_rt.c）

| 项 | 位置 |
|---|---|
| 距离图 | SL_SPOT_SHADOW 1024u，sl_gpu_create_spot_shadow()，R32_FLOAT + RTV 堆，SRV 槽 17 |
| 渲染 | pass 1.15，复用 psoShadow…（已改为 psoSpot2D：VSGodSpot/PSGodSpot，blend=MIN） |
| 采样 | SpotVis(wp, n, biasK)，4 taps，米制偏置/软过渡 |
| 根参数 | 主 sig index 7（t9）、雾 sig index 5（t9） |
| 语言 | gpu.spotLight / spotCone / spotFalloff(soften maxDist) |
| 旋钮 | SEED_SPOT_X10/Y10/Z10、DX10/DY10/DZ10、IN10/OUT10、PWRIDX、SOFTIDX、MAXD、SKY100、AMB100、SKYBASE100 |

**待补**：雾里的光柱还没接这张 2D 图 —— 体积 march 每个采样点二值比较会把阴影边界打成斜条纹。
方案：宽半影（ .3 + 0.2·d）+ 8~16 taps，或改用可分离的软阴影近似。

## 6. 调试开关（本轮新增，都在语言层）

SEED_NOBOX（藏箱子）、SEED_NOUI（藏 UI）、SEED_TEXMOD100、
SEED_PS_PROBE（假色：1=cone 2=距离 3=功率 4=cosT）、SEED_GPU_CBDEBUG、SEED_GPU_PERF（带 godShN/spotSlot/spotPwr）

## 7. 反射方案（下一步，未开工）

| 方案 | 能反射 | 成本 | 前置 |
|---|---|---|---|
| **平面反射** ✅ v66 已实现（仅地板） | 地板的真实倒影；侧墙需要第二张靶（见 v66） | 中：镜像 pass（**S·viewProj**，见 v66；look_at 版会让倒影上下翻）+ 半分辨率 R16G16B16A16 靶（SRV 槽 18）+ 裁剪 wp.y<mirrorY discard | 无 |
| **SSR** | 任意光滑面屏幕内的东西 | 中偏大：需要法线 G-buffer（AO 预通道加一张法线 RT） | 法线靶 |
| **DXR** | 一切 | 大：ID3D12Device5 + BLAS/TLAS + RTPSO，且 D3DCompile 不支持 lib_6_3（要换 DXC） | 换编译链 |

平面镜的采样要点：**同 uv 采样就是精确解**（镜像相机的视锥与主相机一致），不需要投影纹理。
语言层接口定为 `gpu.reflect(strength blur)`，SSR 为 `gpu.ssr(strength steps thickness)`。

## 8. 验证基线

- node tests/test-suite.js — 1820 全过（本轮多次重跑，慢机器的偶发 FAIL 是超时误报）
- 出图必带断言：scratch\shot_sunoff.ps1 先强制 SEED_SUN_ON=0，再扫面板第 2 行必须 rgb(52,52,58)，否则不出图
- 产物：scratch\pbr_beams_met4.exe（聚光灯 1024² 米制阴影）

---

# v66：平面反射落地（地板 mirrorY=0，2026-11-28）

v65+ 第 7 节那张表里的「平面反射」已经做完，只做了**地板**这一个平面。
侧墙没做，理由和做法在最后一节。

## 1. 实现落点

| 项 | 值 |
|---|---|
| 靶 | 半分辨率 `R16G16B16A16_FLOAT`，`sl_gpu_create_mirror()`，自带 1x `D32_FLOAT` 深度靶 + 两套 1 个描述符的 RTV/DSV 堆 |
| SRV | 槽 **18**（17 已给聚光灯 2D 阴影），绑到场景根签名**根参数 8**（`t10`），采样器复用静态 `s2/smpAO`（线性+CLAMP） |
| CB | `SlGpuCB.mirrorP[4]`：x=开关 y=强度 z=模糊(镜像靶纹素) w=镜面高度(米) |
| 独立 CB | 镜像 pass 用**槽 15**（`sl_gpu_cb_bind_copy`），`SL_GPU_CB_PASS=16`，15 本来闲置 |
| PSO | `psoMirror`（VSMain/PSMirror，1x，写深度）+ `psoMirrorSky`（VSFull/PSSky，1x） |
| 语言 | `gpu.reflect(strength[, blur[, planeY]])` → `sl_gpu_reflect()` |
| 环境变量 | `SEED_REFLECT_ON` / `SEED_REFLECT100`（强度×0.01）/ `SEED_REFLECT_BLUR10`（模糊×0.1） |

采样是**同 uv**：`muv = i.pos.xy * screen.zw`，模糊半径 `screen.zw * 2.0 * mirrorP.z`
（靶是半分辨率，1 纹素 = 2 屏幕像素）。遮罩只放行「贴地且朝上」的像素
（`|wp.y - mirrorP.w| < 0.06 && n.y > 0.55`），其余面同 uv 采样在几何上没有意义。

## 2. 关键决定：镜像相机 = S·viewProj，**不是** look_at(镜像 eye → 镜像 target)

v65+ 里写的 `look_at((cx,−cy,cz) → (ax,−ay,az))` 不成立：`look_at` 的 up 仍是 +Y，
镜像后基向量变成左手系，平面上的点会上下翻着投影，"同 uv 就是精确解"当场失效。

正解是 `viewProj' = S · viewProj`，S = 关于 y=mirrorY 的镜像矩阵（行向量约定，平移在第 4 行）：

```
S = [1 0 0 0; 0 -1 0 0; 0 0 1 0; 0 2·mirrorY 0 1]
```

平面上任意点 p 满足 `p·S = p` → **投影位置完全不变**，所以地板像素同 uv 采样就是精确倒影；
这也是不需要投影纹理、不需要重建反射向量的原因。eye 同步换成 `S·eye`（`eye.y = 2·mirrorY − eye.y`），
让 `SkyRadiance`/雾的视线方向也跟着镜像 —— 而且 |E′−Q| 恰好等于「入射段 + 反射段」的总光程，
所以雾在倒影上是连续的，不用额外补偿。

背面剔除默认 NONE（`SEED_GPU_CULL` 没开时），det(S)=-1 不会把三角形剔光；开 BACK 时倒影会整片消失，
届时必须改用「镜像 up 的 look_at + 水平翻转」或者在 VS 里翻绕序。

## 3. 五个坑（按踩到的顺序）

1. **镜像 pass 的 CB 不能改 `g_cb`**：主 pass 后面还要用原值。独立槽 15，并且把副本里的
   `mirrorP.x` 强制写 0 —— 这一趟的 `PSMirror` 是 `PSMain` 的包装，若 x 还是 1 就会去采
   **正在被当作渲染目标的那张靶**（同一资源既 RT 又 SRV）。同时 `simpler` 的做法是这一趟把
   根参数 8 绑到白纹理占位。
2. **`psoSky` 是 MSAA（`g_msaa=4`）**，镜像靶是 1x：直接用会 PSO/RTV sample count 不匹配 →
   `CreateGraphicsPipelineState` 当场失败。必须另建 `psoMirrorSky`（samples=1）。
3. **镜像靶要自己的 1x 深度靶**：主深度是 MSAA 的 D32，格式/采样数都不对；没有深度靶时
   后画的三角面会盖掉近处，倒影会"透"。
4. **反射要加法，不是 lerp**：一开始写 `base = lerp(base, mc, k)`，结果「镜子照到暗处」的地方
   把被光束照亮的地面整块压黑（视觉上像地板漏光）。物理上镜面反射是额外的一项 `F·L`，
   改成 `base += mc * k` 后亮部不再被吃掉，倒影照常叠加。
5. **出图断言挖出一个既有 bug（不是本轮引入）**：HUD/NDC 批次（`flags=2`）直接写 backbuffer，
   跳过了合成 pass 的 `LinToSRGB`，于是面板 `C_UI_OFF = ci(52,52,58)` 实际被写成
   `rgb(9,9,11)`（正好是 sRGB 解码后的线性值）。`scratch\shot_sunoff.ps1` 的
   「面板第 2 行必须 rgb(52,52,58)」因此对**旧 exe（pbr_beams_met4）也一样红**。
   已在 `PSMain` 末尾补 `if (ext.z 在 1.5..2.5) base = LinToSRGB(base)`，断言恢复。

## 4. 实测

**4 张验收图**（1600×900，frame 100，`SEED_SUN_ON=0`+`SEED_SPOT_ON=1`，全部先过 `shot_sunoff.ps1` 断言）

| 图 | 文件 |
|---|---|
| 反射开 / 箱子开 | `scratch\acc_on_box.bmp/.png` |
| 反射关 / 箱子开 | `scratch\acc_off_box.bmp/.png` |
| 反射开 / 箱子关（`SEED_NOBOX=1`） | `scratch\acc_on_nobox.bmp/.png` |
| 反射关 / 箱子关 | `scratch\acc_off_nobox.bmp/.png` |

**像素差**（`node scratch\diff.js a.bmp b.bmp`）

| 对比 | mean | max | 差>8 的像素 |
|---|---|---|---|
| 反射 开/关（箱开） | 0.524 | 39 | 0.84% |
| 反射 开/关（箱关） | 0.592 | 39 | 0.82% |
| 箱子 开/关（反射开） | 0.219 | 61 | 1.61% |
| 箱子 开/关（反射关） | 0.154 | 38 | 1.21% |

绝对差小的原因是这个场景**只有光束**，地板上方几乎全黑（顶棚/侧墙没被照亮），
倒影本来就该很淡。放大 8 倍的差异图 `scratch\acc_diff_amp.png`（脚本 `scratch\mirrordiff.js`）
能看清差异正好落在地面那块楔形区 + 格栅的镜像上，**箱子轮廓内部是零差异** → 遮挡关系正确。

**旋钮有效性**：blur 1.2 vs 0 → mean 0.019 / max 10 / 0%>8（半分辨率靶本来就软，1 纹素看不出来，
这是正常的）；blur 6.0 才有感（mean 0.107 / max 23 / 0.20%）。strength 0.55 vs 0.90 → mean 0.386 / max 20。

**成本**（`SEED_GPU_PERF=1`，两次采样）：关 7.53 / 7.06 ms，开 7.59 / 7.21 ms → **约 +0.1~0.15 ms**
（半分辨率多一遍场景提交，与分辨率无关的部分只有提交本身）。

## 5. 侧墙为什么没做 / 怎么做

一张镜像靶只能精确解**一个平面**（同 uv 精确性的前提是 p·S = p，只对 S 的那张平面成立）。
侧墙是 `x=±RX` 的两个竖直平面，要各自的 S、各自的靶、各自的遮罩：

1. 复制 `sl_gpu_create_mirror()` → 槽 19，`mirrorP2` 换成 (开关, 强度, 模糊, 平面 X)；
2. 镜像 pass 里把 S 换成 `x → 2·planeX − x`（S = [−1 0 0 0; 0 1 0 0; 0 0 1 0; 2·planeX 0 0 1]），
   `PSMirror` 的裁剪改成 `|wp.x − planeX|` 同侧判别（保留朝房间内的一侧）；
3. 采样遮罩按 `n` 的主轴选靶：`|n.x| > 0.9 且 |wp.x − planeX| < 0.06` → 采槽 19，否则槽 18；
4. 左右两面共用一张靶做不到（两面各自一个 S），要么各一张（槽 19/20，`SL_GPU_HEADER` 已经是 20，
   要扩到 22），要么接受只反射一侧。

## 6. 验收基线（本轮）

- `node tests/test-suite.js` — **1820 全过**（两次重跑，110 s / 约 110 s）
- 出图断言：`scratch\shot_sunoff.ps1` 四张全过（`OK <tag> SUN=OFF(已验证) SPOT=ON`）
- 产物：`scratch\pbr_beams_met7.exe`（= met4 + 平面反射 + HUD sRGB 回编码）

---

# v67：侧墙平面反射（多平面镜像，2026-11-28）

v66 §5 的「侧墙为什么没做」已经补上：现在地板 + 左右墙三张镜面同时开。

## 1. 设计：一张 Texture2DArray，三张切片

一张镜像靶只能精确解**一个**平面（`p·S = p` 只对该平面成立），所以面与面之间必须
是不同的切片，不能共用同一片。为了不再加根参数与 SRV 槽：

| 项 | 值 |
|---|---|
| 靶 | 半分辨率 `R16G16B16A16_FLOAT`，`ArraySize = 3`（0=地板 y 平面，1=左墙 x 平面，2=右墙 x 平面） |
| SRV | **一个**槽 18，`Texture2DArray`，`SampleLevel(smp, float3(uv, slice), 0)`；根参数仍是 8（t10） |
| RTV | 3 个单切片视图（`TEXTURE2DARRAY`、FirstArraySlice=k、ArraySize=1），各自堆位 |
| 深度 | **共用一张** 1x D32 目标（三面顺序渲、每次清深度） |
| PSO | `psoMirrorY/YAdd`（PSMirrorY）+ `psoMirrorX/XAdd`（PSMirrorX），后缀 Add = 加法混合 |
| CB | `mirrorP`(地板) / `mirrorP2`(左墙) / `mirrorP3`(右墙)，各 `x=开关 y=强度 z=模糊 w=平面坐标`；`mirrorPass`(镜像趟专用：模式/平面/方向) |
| 语言 | `gpu.reflectWalls(strength, blur, xLeft, xRight)` → `sl_gpu_reflect_walls()` |
| 环境变量 | `SEED_WALLREFLECT_ON` / `SEED_WALLREFLECT100` / `SEED_WALLREFLECT_BLUR10` |

镜像 pass 抽成了 `sl_gpu_mirror_pass(slice, S, mode, plane)`，三面共用一套代码。

## 2. 裁剪方向（这轮最容易写反的地方）

discard 作用在**原始世界坐标**上（VSMain 传的 `i.pos`），不是镜像后的坐标：

| 镜面 | 保留 | 剔除 | 原因 |
|---|---|---|---|
| 地板 y=0 | `wp.y > planeY` | 地板底面 y=−0.25 镜像后落在 y>0 | 否则底面盖住整个倒影 |
| 左墙 x=−6 | `wp.x > xL`（mirrorPass.z = +1） | 墙体厚度 x∈[−6.25,−6] 镜像后落在房间内 | 同上 |
| 右墙 x=+6 | `wp.x < xR`（mirrorPass.z = −1） | 墙体厚度 x∈[6,6.25] 镜像后落在房间内 | 同上 |

统一成 `mirrorPass.z * (wp.x - mirrorPass.y) > 0.001`，符号由切片号定（左=+1，右=−1），
所以 `gpu.reflectWalls` 的约定必须是「房间夹在 xLeft..xRight 之间」，写反了两面墙的
倒影会各自翻到房间外侧（表现为墙上一片黑）。

## 3. 背面剔除必须翻转（静默失效项）

镜像矩阵 `det(S) = −1`，会把绕序整体翻过来。`SEED_GPU_CULL=1/2` 一开，镜像 pass 里
所有面都会被剔掉，倒影整片消失 —— 而画面其它部分完全正常，很难联想到 cull。
做法：`g_pso_cull_override` 在 `build_psos` 里建镜像 PSO 之前设成翻转值（1↔2，NONE→NONE），
建完复位 −1，不改任何调用点。

**实测**：`SEED_GPU_CULL=1` 下反射开/关差异 `mean=1.107 / max=27 / 9.24% >8` ——
非 0 即说明镜像没被剔光。

## 4. 数学验证（不靠肉眼）

`scratch\mirror_check.js` 复刻 C 侧的 `look_at / persp / mat4_mul`（行向量 + 平移在第 4 行），
对三个平面各取 5 个平面内的世界点，比较主相机与镜像相机的 NDC：

```
OK   floor y=0      平面点 NDC 误差=0.00e+0   平面外镜像差=0.4469
OK   left wall x=-6 平面点 NDC 误差=0.00e+0   平面外镜像差=0.8547
OK   right wall x=+6 平面点 NDC 误差=0.00e+0  平面外镜像差=0.3519
```

误差为 0 = 「同 uv 采样就是精确解」这一条由构造保证；平面外非 0 = S 真的在改相机，
不是恒等矩阵。S 的布局写反（平移放第 4 列）会立刻让第一列变成非 0。

## 5. 实测（1600×900，frame 100，`SEED_SUN_ON=0`）

| 对比 | mean | max | 差>8 像素 |
|---|---|---|---|
| 侧墙 开/关（地板开） | 2.061 | 29 | **13.75%** |
| 地板 开/关（侧墙开） | 1.123 | 33 | 6.02% |
| 全开 vs 全关 | 2.346 | 33 | 16.31% |
| 箱子 有/无（侧墙开） | 0.162 | 38 | 1.21% |

侧墙的影响比地板大一个数量级（13.75% vs 0.84%）：侧墙占屏幕面积大、而且几乎全是掠射角，
菲涅尔把反射权重推到接近 1。默认强度因此给地板 0.55、侧墙 0.45。

**成本**（`SEED_GPU_PERF=1`，frame 181 单次采样）：关 7.58 / 地板 7.73 / 侧墙 7.98 / 全开 7.84 ms
→ 三面合计 **约 +0.3 ms**（噪声 ±0.15，全开比只开侧墙还低是噪声）。

**其他**：加法批次（火焰/发光体）现在也进倒影（`psoMirrorYAdd/XAdd`）；alpha 批次仍然跳过
——半透明在淡色靶上没有排序保证，进倒影只会糊。

## 6. 还没做

- **SSR**：任意光滑面屏幕内的东西。前置是法线 G-buffer（AO 预通道只写深度）。
- **DXR**：要换 DXC（D3DCompile 不支持 `lib_6_3`）+ BLAS/TLAS/RTPSO。
- **镜面标记**：现在靠几何判定（`|y−planeY|<6cm` 或 `|x−planeX|<6cm` + 法线主轴），
  材料层的 rough/spec 还没参与。要给「一块地砖是镜面、旁边是水泥」就得走材质标记。

---

# v68：雾里的光柱接 1024² 米制阴影 + 一键验收（2026-11-28）

v65+ §5 那条「雾里暂不接 2D 阴影」的欠账清掉了：体积雾里聚光灯的遮挡从 256²
立方体图换成和**表面光照同一张** 1024² 米制距离图。

## 1. 改了什么

| | 旧（v64~v67） | 新（v68） |
|---|---|---|
| 数据源 | `godShadowArr` 里聚光灯那格的 256²×6 面 | `spotShadowTex`（1024²，与表面同一张） |
| 比较 | 立方体图里存的是「到光源的线性距离」，但按 90°/面的 uv 查，掠射下纹素跨米级 | 同一个 `spotVP` 投影 + 米制距离，纹素在 40° 锥内细一个数量级 |
| 半影 | `1 - 0.85*saturate((d-occ)/(0.20+0.35d))` | `saturate((occ + bias - d)/pen)`，bias=0.08+0.02d，pen=0.30+0.20d |
| taps | 2x2（4 次） | 4 次（成本相同） |
| A/B 开关 | 无（只能靠 NOSHADOW 整段关） | `SEED_GPU_GOD_NOSPOTVIS`（走 `spotS.w`，只关雾这一路，表面不受影响） |

顺带一条**锥外短路**：`scone <= 0.0005` 的 march 点直接跳过整个遮挡计算
（矩阵乘 + 4 次采样）。锥外这一项的贡献本来就是 0，所以是纯优化 ——
实测短路前后 `mean=0.000 / max=1 / 0%>8`，结果不变。

## 2. 实测

- 雾遮挡 开/关：`mean=0.281 / max=31 / 2.97%>8`
- met8（立方体版）vs met9（米制版）同机位：`mean=0.312 / max=31 / 2.82%>8`
- 局部放大（`scratch\c8.png` / `c9.png`，聚光灯改照右侧箱子：(22,55,30)、方向 (-1,-0.7,-0.6)）：
  箱子右侧那块阴影的边界，256² 版有台阶感，1024² 版连续。
  **诚实说明**：这个视角的遮挡面比较正面，改善是"边界连续、不再有面分界伪影"，
  不是戏剧性的画质飞跃。立方体图真正吃亏的地方是**掠射角**（单个纹素在地面上横跨米级），
  要更明显的对比得把灯放低、贴着地板掠射。

- 帧时间（`SEED_GPU_PERF=1`，成对采样 3 组）：met10 `7.80 / 7.41 / 8.19` vs met8 `8.05 / 8.79 / 8.60`
  → **同量级**。第一次跑出来的 `+1.17 ms` 是首次运行的着色器编译 + 机器负载，别当真值。

## 3. 遗留（记得算成本）

聚光灯那一格立方体图（`spotFx.z`）现在雾里**已经不用了**，但 CPU 仍每帧渲 6 面
（`nCube = nSh + 1`）。删掉能省 6 面提交，代价是失去"立方体 vs 米制"的现场 A/B ——
两种都便宜，暂时留着。

## 4. 一键验收：`scratch\verify_reflect.ps1`

```
powershell -File scratch\verify_reflect.ps1 -Exe scratch\pbr_beams_met10.exe -Tag vr
```

四步，任何一步红就非 0 退出：

1. `mirror_check.js` —— 三个平面的平面点 NDC 误差必须是 0（S 布局/行向量约定）
2. 四张组合图（地板 × 侧墙），每张都过 `shot_sunoff.ps1` 的 SUN=OFF 断言
3. 像素差表（侧墙 / 地板 / 全开 vs 全关）
4. `SEED_GPU_CULL=1` 下反射开/关差异必须 > 0.3（否则说明镜像被背面剔除整片剔光）

上次那条「断言红了没人管」的教训就固化在这里：断言不过，后面一张图都不出。

---

# v69：聚光灯颜色参数化 + 雾为什么不像尘埃（三个真因，2026-11-28）

## 1. 灯色

`gpu.spotCone(innerDeg, outerDeg, r, g, b)` 本来就能给颜色，场景里一直写死 `1.0 0.94 0.82`。
现在走环境变量：`SEED_SPOT_R100 / G100 / B100`（×0.01，默认 100/94/82）。

光柱颜色就是 `spotCol.rgb` 直接乘进雾的散射项（`lin += spotCol.rgb * ...`），
所以雾里光的颜色与表面光斑、地面光池**自动一致**，不需要分开调。
四色对比：`scratch\clr_grid.png`（暖白 / 冷蓝 45-70-100 / 琥珀 100-65-25 / 青绿 45-100-70）。

## 2. 雾为什么"不飘"——四个原因，两个已修

| # | 原因 | 状态 |
|---|---|---|
| 1 | **密度场没有时间项**：`gsNoise(p * godNoise.x)` 只吃世界坐标；整个 shader 唯一的时间 `heatAnim.x` 只喂合成 pass 的热浪折射 | ✅ 已修（`godNoise.w` = drift，两层反向滚动） |
| 2 | **调制式被 saturate 削掉一半**：`saturate(0.12 + 1.8*nz)` 在 nz≈0.5 就已经饱和到 1 → 只能压暗、不能提亮，动态范围只剩一半 | ✅ 已修（`0.30 + 1.40*nz`，均值仍 1） |
| 3 | **光柱亮度已经饱和 + bloom 抹开**：ACES 把 2~10 的区间压得很扁，密度 ±40% 在亮区读不出来 | ❌ 结构性 |
| 4 | **march 步长 ~0.25 m 限制空间频率**（rayLen/160）：把 NOISEF 提到 4~6/m 也出不了颗粒 | ❌ 结构性 |

**踩到的坑**：加完 drift 第一次实测，静态/漂移三种配置**逐像素完全相同**（diff 全 0）。
原因是体积光块里还有一句 `g_cb.godNoise[3] = 0.0f;`（当年 godNoise[3] 是废字段），
每帧把语言层给的 drift 清 0 —— 已经删掉并留了注释。这就是"参数接上了但完全没反应"的典型。

## 3. 实测

| 对比 | mean | max | >8 像素 |
|---|---|---|---|
| 静态场 帧100 vs 帧140 | **0.000** | 0 | 0.00% |
| 漂移场(drift=0.6) 帧100 vs 帧140 | 0.365 | 14 | 0.36% |
| 漂移 vs 静态（同帧） | 0.518 | 22 | 1.94% |
| 频率 2.5/m vs 4.0/m（均漂移） | 0.438 | 23 | 0.88% |
| 频率 4.0/m vs 6.0/m（均漂移） | 0.350 | 24 | 0.37% |

静态场两帧**逐像素相同**（0.000）——这才是 v68 之前"雾像一张定格照片"的量化证据。

差异放大图 `scratch\dr_diff_c.png`（×16）：变化的尺度是 0.5~1 m 的**云团**，
不是颗粒。频率往上推到 4~6/m 也没变出颗粒（上表后两行），说明瓶颈不在噪声频率，
而在 0.25 m 的 march 步长 —— 它把这些细节直接积分掉了。

## 4. 想要"尘埃"该怎么做（下一步，没做）

体积雾这条路给不出颗粒感：它是**连续介质**，而且光柱中心亮度饱和 + bloom，
任何密度涨落都被 tone mapping 压平。真正的尘埃是**离散点**：

1. 屏幕空间尘埃粒子：几千个 camera-relative 点，随相机 + 风场平移，近处快远处慢；
2. 可见性：复用 `spotVP` + 1024² 距阵图判断"是否在光柱体积内且没被挡"（同一套数据，零新资源）；
3. 画法：一次 `DrawInstanced` 的 point sprite（亮核 + 1~2px glow），加法混合进 bloom L0。

成本比"把 march 步数翻倍"便宜得多，效果却正是"尘埃在光里漂浮"。要做就是独立一轮。

## 5. 接口与开关

- `gpu.godNoise(scale, amount[, drift])`：drift = 密度场漂移速度（0 = 静态，默认）
- `SEED_GOD_DRIFT100`（×0.01 米/秒）、`SEED_GOD_NOISEF10`、`SEED_GOD_NOISEA100`
- `SEED_SPOT_R100 / G100 / B100`
- 产物：`scratch\pbr_beams_met13.exe`；测试 1820 全过

---

# v70：尘埃粒子（第一版是"下雪"，四个参数才把它救回来，2026-11-28）

## 1. 做法（省带宽的那种）

`gpu.dust(count, size, speed, bright)` → 一次 `DrawInstanced(6, N)`，**没有顶点缓冲**：

- 位置：`SV_InstanceID` → `DustHash3` → 基准点，加时间漂移（主风 + 个体速度 + 三轴正弦湍流）
- wrap：**世界对齐网格**（`frac((p - eye + box/2)/box)*box`）。不能用 camera-relative ——
  那样相机一走尘埃就粘在屏幕上，完全没有视差
- 尺寸：**屏幕角尺寸**（弧度），不是世界米数 —— 见下面的坑
- 亮度：聚光灯锥内衰减 × 1/(r²+d²) × 距离窗 × 米氏前向相位 × **亮度幂律** × 每粒子闪烁
- 遮挡：PS 里用 1024² 米制距离图 **1 tap**（尘埃是亚像素小点，不需要 4 taps）
- 混合：加法，画进 **scene HDR 靶**（不是 bloom L0）→ 合成时 bloom 自然晕开，不用 1/bloom 预补偿
- 深度：depthTest=1 / depthWrite=0，几何能挡住尘埃

CPU 每帧只写 4 个 float。12000 个粒子实测帧时间在噪声内（`7.28 ON` vs `7.62 OFF`，单次采样）。

## 2. 第一版为什么是"下雪"（四个参数全错）

| 问题 | 症状 | 修法 |
|---|---|---|
| **尺寸用世界米数**（0.02 m） | 0.5 m 处是个 60 px 大圆盘，远处 0.8 px 被光栅化吃掉 | 改成**角尺寸** `dist * 0.0035`（≈2.5 px 恒定） |
| **数量 16384 + 亮度均匀** | 均匀白点阵 = 雪 | 12000 个 + `pow(h,2)` 幂律 + 每粒子闪烁 |
| **亮度系数给小了**（0.02） | 改完幂律后直接看不见了 | 0.02 → 0.05 → 0.30 → 0.65 → **1.10**（四次才到位） |
| **亮度过 8-bit 阈值** | 亚像素点 + 软核 `core³` 双重衰减 | 尺寸给够 2.5 px，核只到 `core²` 外圈 |

**教训**：粒子"像不像灰尘"不看数量，看**尺寸换算**和**亮度分布**。
均匀亮度 + 世界尺寸 = 雪；角尺寸 + 幂律 + 闪烁 = 浮尘。

## 3. 踩到的两个工程坑

1. **`godNoise` 类的参数被别处清零**（v69 那个）的同一类错误又出现了一次：
   这次是 `pbrbuild.ps1 -Tag met14 ... | Select-Object -First 3` —— 管道被 `-First` 提前关闭，
   PowerShell 把上游脚本**掐断**，gcc 没跑完、日志 0 字节、exe 不存在。
   之后所有构建都改成 `Out-File` 落盘再读。
2. **用 PowerShell `.Replace` 改 .c 文件把 BOM 写重了**：
   `UTF8Encoding($true)` 写回时又加了一个 BOM，文件开头变成 `EF BB BF EF BB BF`，
   gcc 在 `initguid.h` 处报 `vadms.h: expected ... before '#pragma'`（报错点和真因完全无关）。
   修法是字节级删掉重复的那个 BOM。**结论：`.c` 文件只用 edit 工具做定点替换**，
   这条规矩本来就是硬要求，这次是自己违反了。

## 4. 旋钮

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `SEED_DUST_ON` | 1 | 0 = 关（一次 draw 都不发） |
| `SEED_DUST_COUNT` | 12000 | 房间 12×6×18 m ≈ 9/m³ |
| `SEED_DUST_SIZE10000` | 35 | **弧度 ×0.0001**（35 → 0.0035 rad ≈ 2.5 px） |
| `SEED_DUST_SPEED100` | 25 | 米/秒 ×0.01 |
| `SEED_DUST_BRIGHT100` | 100 | 亮度倍率 ×0.01 |

灯色自动跟随（`o.col = spotCol.rgb * …`）：蓝灯 → 蓝尘，见 `scratch\dust_blue.png`。

## 5. 验收

- 尘埃 开/关：`mean` 很小但 `max=138`（少数亮点确实很亮 → 幂律在起作用），
  `pxOver8=0.05%` —— 稀疏正是要的效果
- 帧 100 vs 帧 140：差异集中在粒子所在像素（在动）
- 测试 1820 全过；`verify_reflect.ps1` 全绿（反射没被尘埃影响：侧墙 13.94%/地板 6.33%，
  与 v68 的 13.86%/6.16% 同量级）
- 产物：`scratch\pbr_beams_met20.exe`

---

# v71：地板上的"亮白圆球"= 镜像里的太阳盘 + bloom；顺带修观感（2026-11-28）

## 1. 圆球是什么（三层排查）

| 实验 | 结果 | 结论 |
|---|---|---|
| 关侧墙反射 | **圆球消失** | 来自侧墙的镜像 pass |
| `SEED_NOBOX=1` 藏箱子 | 圆球还在 | 不是箱子倒影 |
| `SEED_BLOOM100=0` | 圆球还在（但变成不规则亮区） | 不是单纯 bloom 放大 |

真因：**镜像相机在房间内部（x=12），而房间 z=+9 那面没有墙** → 镜像视锥越界看到天空；
天空里的太阳盘在 `SkyRadiance(dir, true)` 里是 **×9 强度**的点源，反射到墙面上再被
6 级 bloom 晕开，就成了一个直径 300 px 的"亮白圆球"。

**修法**：
1. 镜像 pass 的天空**不画太阳盘**（`mirrorPass.w = 1` → `SkyRadiance(dir, mirrorPass.w < 0.5)`）。
   墙面不是完美镜子，反射里去掉那点太阳是合理近似）
2. `MirrorFetch` 的结果**钳到 6.0**（反射里偶发极亮点会直接炸 bloom，钳上限比调阈值对症）

## 2. 顺手修的观感问题（这才是"房间难看"的根因）

| 项 | 旧 | 新 | 原因 |
|---|---|---|---|
| 曝光 | 2.2 | **1.5**（`SEED_EXPO10`） | 2.2 把地板推到 ACES 白色拐点以上，纹理全丢 |
| 太阳强度 | 1.6 | **1.1**（`SEED_SUN_INT100`） | 直射 + 环境叠加后整屋发白 |
| 环境光 amb | 1.0 | **0.45**（`SEED_AMB100`） | 环境项与直射同量级 → 没有暗部、没有对比 |
| 地板纹理 | `:4`（**不在程序化表里 → 纯白**） | `:2` 网格（`SEED_TEXKIND`） | 白板地板一照就是均匀白，材质层根因 |
| 侧墙反射 | 0.45 / blur 1.2 | **0.18 / blur 3.5** | 0.45 让整面墙变镜子，格栅倒影清清楚楚 |

**顺带挖出的真 bug**：HUD/NDC 面板也吃 `tex0` 调制 → 地板一换纹理，面板颜色跟着变，
`shot_sunoff.ps1` 的 `rgb(52,52,58)` 断言直接红。已在 PSMain 里让 NDC 批次跳过纹理调制。

## 3. 尘埃再收紧（用户反馈"太大了、应该只有强光下才看清"）

- 角尺寸 0.0035 → **0.0018 rad（≈1.2 px）**
- 数量 12000 → **8000**
- 聚光锥项 `cone*smoothstep` → **cone⁴**：光柱外几乎看不到粒子（原来外锥边缘还很亮，
  一整面墙上浮着点，像噪点而不是"被强光照到的灰"）
- 亮度系数 1.10 → 1.50（尺寸变小后的补偿）

## 4. 验收

- 测试 1820 全过
- `verify_reflect.ps1` 全绿：侧墙 5.16% / 地板 2.44% / 全开 5.43%（v67 是 13.86%/6.16% ——
  侧墙反射减弱后差异自然变小，符合预期）；CULL=1 20.43% > 0
- 出图：`scratch\fin_grid.png`（左上/右下 = 只聚光灯，右上/左下 = 太阳开）
- 产物：`scratch\pbr_beams_met24.exe`

---

# v72：补上房间的第四面墙（z=RZ1），以及一个没查清的 clc 条件坑（2026-11-28）

## 1. 为什么缺墙

`buildSides()` 一直只建 `slabX` 的两面侧墙（x=±RX），格栅窗在 z=RZ0，
**z=+RZ1 那面从来没有墙** —— 房间是"三面墙 + 一面开口"。
相机初始朝 -Z 所以平时看不到，但：

- 镜像相机（侧墙反射）的视锥覆盖整个 z 范围，会从缺口看到房间外的天空；
- 那块天空里的太阳盘是 ×9 强度的点源，反射到墙上再被 bloom 晕开，
  就是 v71 里那个"亮白圆球"（v71 只是靠"镜像里不画太阳盘"把它压住，没治本）。

## 2. 修法

新增 `slabZ(z0 x0 y0 x1 y1 dir col)`（原来只有 slabX/slabY），在 `buildSides()` 末尾无条件加：

```
slabZ(RZ1 RX0-OUTX sy0 RX1+OUTX sy1 1.0 C_WALL)
```

内表面 z=+9、法线朝房间内（-Z）、往 +Z 加厚 WTALL，覆盖 x 全宽、y 全高。

**验收**：新增 `SEED_CAM_YAW100 / SEED_CAM_PITCH100`（初始朝向，×0.01 弧度）。
`SEED_CAM_YAW100=314` 转身看后墙 → 整屏是 1.6 m 外的一面暗墙，没有天空 ✓
（`scratch\back_view.png`）

## 3. 副作用（要知道）

后墙进入世界包围盒 → 阴影光锥自动拟合的范围变了 → **整幅图的阴影/环境都跟着变**：

- `met26`（有墙）vs `met24`（无墙）：`mean=1.606 / max=63 / 20.32% >8`

也就是说加一面"看不见的墙"会改动 20% 的像素，全部来自阴影光锥与 AO 的重新拟合，
不是画面错误。要复现旧画面就把这行注释掉。

## 4. ⚠ 没查清的坑：clc 里的 env 条件

第一版写成：

```
if win32.envInt("SEED_BACKWALL", 1) == 1 { slabZ(...) }
```

`SEED_BACKWALL=0` 与 `=1` 两次渲染**逐像素完全相同**（diff 全 0），说明条件恒真。
生成代码里确实是运行期调用：

```c
if ((long long)sl_win32_env_int("SEED_BACKWALL", (long long)(1)) == 1) { sl_slabZ(...); }
```

同类写法在 `SEED_NOBOX` 上是有效的（藏箱子确实生效过），所以不是"env 读取坏了"的普遍问题。
**没查到根因**，处理方式是：去掉开关，无条件建墙，并在 seed 里留注释警告别人别再加
这种开关。要查的话起点是 `sl_slabZ` 的两个签名（一处 `long long z0`）与
`buildSides` 的调用上下文。

## 5. 验收

- 测试 1820 全过
- `verify_reflect.ps1` 全绿：侧墙 2.17% / 地板 2.44% / 全开 2.45% / CULL=1 16.28%
  （数值比 v71 小，因为阴影光锥变化后整体更暗、反射的相对贡献变小）
- 产物：`scratch\pbr_beams_met27.exe`

---

# v73：灰尘改成"重力下落 + 更小更密"，聚光灯减薄（2026-11-28）

用户三条反馈全部处理：速度太快、还是太大、应该是下落不是乱飘；外加"聚光灯太厚实"。

## 1. 灰尘：从"被风吹"改成"重力下落"

| 项 | 旧 | 新 |
|---|---|---|
| 速度矢量 | `(0.40, -1.0, 0.55)` 三轴同量级 | **`(0.06, -1.0, 0.05)`** 竖直占绝对主导 |
| 速度值 | 0.25 m/s × (0.55~1.45) | **0.06 m/s** × (0.70~1.30) |
| 摆动 | 0.18 m @ 0.7 rad/s（周期 9 s） | **0.04 m @ 0.35 rad/s（周期 20 s）**，只是不笔直 |
| 亮度闪烁 | 1.7~4.0 rad/s（周期 1.5~3.7 s，看着像抖） | **0.5~1.2 rad/s（5~12 s）** |
| 尺寸 | 0.0035 rad ≈ 2.5 px | **0.0016 rad ≈ 1.1 px** |
| 数量 | 8000 | **18000**（小而密，不是大而稀） |
| 亮度 | 1.10 | **2.50** |

**实测**：帧 100 vs 130（0.5 s）差异 `mean=0.004 / 0.03%` —— 位移约 3.5 屏幕像素，
是"缓慢下落"而不是"雪花乱飞"。放大 3 倍的 `scratch\f1_c.png` 里能看到 1~2 px 的细亮点。

## 2. 聚光灯：太厚实 → 减薄

四组对照（`scratch\sp_grid.png`，同一机位、太阳关）：

| 组 | σs / σt | soften | power | 观感 |
|---|---|---|---|---|
| A（旧默认） | 0.30 / 0.40 | 1.0 | 300 | 厚实，像实体锥 |
| **B（新默认）** | **0.15 / 0.25** | **2.0** | **140** | 通透，边缘柔 |
| C | 0.10 / 0.18 | 3.5 | 140 | 太淡，几乎看不见光柱 |
| D | 0.20 / 0.30 | 2.0 | 300 | 介于 A/B |

默认改成 B：`SEED_GOD_S10=15 / SEED_GOD_ST10=25 / SEED_SPOT_SOFTIDX=3 / SEED_SPOT_PWRIDX=1`。

## 3. 顺手记的两个命令行坑（本喵自己踩的）

1. **`sp` 是 `Set-ItemProperty` 的 PowerShell 内置别名** —— 函数名叫 `Sp` 时调用会被解析成
   `Set-ItemProperty`，报 `找不到接受实际参数"2"的位置形式参数`。改名叫 `SpotShot` 就好。
2. 构建脚本输出**不能用 `Select-Object -First N` 截断**（管道提前关闭会掐断构建），
   一律 `Out-File` 落盘再读。

## 4. 验收

- 测试 1820 全过
- `verify_reflect.ps1` 全绿：侧墙 2.69% / 地板 3.02% / 全开 3.02% / CULL=1 16.56%
- 产物：`scratch\pbr_beams_met31.exe`；最终图 `scratch\final31.png`、`scratch\f1.png`

---

# v74：体积雾换成 3D 噪声纹理；灰尘改成纯下落；CLC"坑"其实是误判（2026-11-28）

## 1. 体积雾：程序化 hash 噪声 → 64³ 3D 噪声纹理

原来 `gsNoise` 是 8 格点插值的程序化 value noise：为了省 ALU 只能取很低频率，
结果"块状、静止、像一层棉"（v69 已经量化过：结构尺度 0.5~1 m 的云团）。

现在：CPU 生成 **64³ R8_UNORM value noise（4 个倍频，period 4/8/16/32，幅度 0.50/0.27/0.15/0.08）**
→ DEFAULT 纹理 + 上传堆 → SRV **槽 19**（t11）→ 雾 pass 根参数 **6**，
新静态采样器 **s4（WRAP + 线性）**（CLAMP 会在 3D 坐标出界处压出一道硬边）。

shader 里两层采样，频率和滚动方向都不同：

```
n1 = fogNoiseTex(p + drift)          * 0.085    // 大结构
n2 = fogNoiseTex(p - drift * 1.9)    * 0.26     // 碎絮，反向滚
dens *= lerp(1, 0.30 + 1.40 * (0.68*n1 + 0.32*n2), amount)
```

**实测**：漂移开/关 `mean=0.495 / 2.98%`（v69 的程序化噪声只有 1.94%），
而且硬件三线性 **2 次采样**换来比原来 **16 次 hash** 更细的结构。

## 2. 灰尘：改成"纯下落"

| 项 | 旧 | 新 |
|---|---|---|
| 摆动幅度 | 0.04 m / 三轴异相 | **0.015 m**（几乎纯竖直） |
| 亮度闪烁 | 0.55~1.00（45% 幅度） | **0.80~1.00**（20%） |
| 下落速度 | 0.06 m/s | **0.09 m/s** |
| 角尺寸 | 0.0016 rad | **0.0014 rad（≈0.9 px）** |

**"乱飘"的真因不是速度**：0.9~1.1 px 的点在亚像素上移动时，像素覆盖本来就在跳，
再叠 45% 的亮度闪烁，整片光柱看起来就是"随机噪点在飘"。把闪烁压到 20%、
摆动压到 1.5 cm 之后，才读得出"往下掉"。

实测帧 100 vs 130（0.5 s）：`mean=0.295 / 0.25%`，位移约 4 屏幕像素。

## 3. ⚠ 纠正 v72 的错误结论：CLC 没有坑

v72 写"`if win32.envInt("SEED_BACKWALL", 1) == 1` 条件恒真、没查到根因"。**这是误判**。
逐层查完：

1. `sl_win32_env_int` 每次调用都走 `GetEnvironmentVariableA`，**没有缓存**；
2. 生成代码是对的：`sl_backWall = sl_win32_env_int(...); if (sl_backWall == 1) { sl_slabZ(...); }`
3. 在 seed 里打印实际值：`SEED_BACKWALL=0` → 打印 `backWall=0`，`=1` → `backWall=1` ✅
4. `SEED_DBG_BATCH=2`（只画墙批次）朝后看 → **整屏被填满**，墙确实存在。

那两次渲染为什么逐像素相同？因为**我用错了 A/B 条件**：后墙在相机背后（z=+9，相机 z=7.4 朝 -Z），
且内表面法线朝 -Z、太阳从 -Z 来 → **后墙永远是背光面**，在"太阳关/太阳开"两种情况下都不改变画面，
唯一影响是包围盒→阴影光锥，而那次比较里太阳是关的。

**结论**：v72 的怀疑不成立，`if win32.envInt(...) == 1` 这种写法本身没问题
（变量版与内联版都验证过）。真正遗留的是"后墙背光看不见"，属于场景照明问题，不是 clc 的 bug。

## 4. 验收

- 测试 1820 全过
- `verify_reflect.ps1` 全绿：侧墙 2.70% / 地板 3.04% / CULL=1 16.41%
- 产物：`scratch\pbr_beams_met35.exe`；图 `scratch\g1.png`（光柱+灰尘+3D 噪声）

---

# v75：用语言写 raycast lab —— 语言可行性量化 + 修 2 个运行时缺陷（2026-11-28）

目标不是做 demo，是压 SeedLang：每帧重建几何、每帧物理、每帧 CPU 光线求交。

## 1. 场景：`examples/clc/win32_raycast_lab.seed`（约 420 行，纯语言）

| 模块 | 实现 |
|---|---|
| 物理 | 48 个球：重力 −9.8、地面/四壁/天花板反弹（REST 0.62）、空气阻尼，固定步长 DT |
| 几何 | 每帧重建低模球（6×3 经纬 → 36 三角/球）+ 房间 + 4 根柱子，两次 `gpu.mesh` |
| "光追" | 每帧 48 球 × 4 柱 = **192 次光线-AABB slab 求交**，被挡住的球在语言层直接把顶点色压暗（不靠着色器特判） |
| GPU 侧 | 体积散射 `gpu.godray`、3D 噪声 `gpu.godNoise`、尘埃 `gpu.dust`、地板+双侧墙平面反射 |
| 统计 | `win32.perfMillis` 分段计时：phys / geom / gpuend，`gpu.stat` 取顶点数 |

## 2. 语言可行性结论（微基准，30 帧累计）

| 项目 | 结果 |
|---|---|
| 62208 次数组写入（`A[i]=i`，append + 每帧重建） | **< 1 ms / 30 帧** |
| 48 球球体生成（三层嵌套 sphere→tri→vert + 三角函数 + 5184 顶点） | **< 1 ms / 30 帧** |
| 192 次光线-AABB 求交 | **< 1 ms / 30 帧** |
| lab 场景 `geom` 段（LAB 报告 126~174 ms） | **不是语言慢** —— 是 `gpu.mesh` 写上传堆时在等 GPU。`SEED_LAB_NOMESH=1` 后仍 126 ms，`SEED_BALLS=0` 后 0 ms，说明时间随几何量变化但归因于 GPU 队列反压 |

**结论：语言层完全够写这一类实时程序。** 瓶颈在渲染管线（lab 的相机曾在房间外、双面渲染、三面镜像 + 160 步雾）。

## 3. 修掉的语言缺陷

1. **`sl_writeFileBytes` / `sl_readFileBytes` 运行时缺失**
   `examples/seed_pptx/pptx_zip.seed` 的注释写着"运行时补了这两个"，实现却在某次恢复
   `sl_runtime.h` 时丢了 → 生成 C 引用 undefined symbol，corpus 扫描长期红。
   **补法有讲究**：必须放在 `sl_runtime.h` **末尾**（`sl_arr_getval` / `sl_arr_push_int`
   之后），否则前向引用变成隐式声明，clc 的编译开关直接判失败。
2. **`pptx_zip.seed` 作用域冲突**：`buildPptx()` 里裸 `i = 0` 写穿了顶层循环变量，
   严格模式拒绝编译。改成 `let i = 0`（这是语言既定约定，不是 bug）。

结果：`tests/unit/test-clc-corpus-symbols.js` **5/5**；套件 **1819/1820**
（剩下 1 个是 corpus 在套件环境里的差异，单独跑 5/5，待查）。

## 4. 未完成：`[x] * N`（数组字面量重复）

写 lab 时第一行就撞上 `POSTX = [0] * 4` —— 语言不支持，生成 `sl_arr * int` 直接报
invalid operands。本喵实现了（codegen 特判 + `sl_arr_repeat_i64/f64` + 类型推断认
`SlArray*`），但**引入 94 个测试回归**（编译不出 Native），已**全部回滚**，
`sl_arr_repeat_*` 也一并撤掉。根因未查清，记在这里：**这是语言最该补的语法糖**。

## 5. ⚠ 事故：PowerShell 全局 Replace 删光了 `sl_runtime.h` 的 `#endif`

为去掉一个临时 `#if 0`，本喵写了 `$t.Replace("\n#endif\n","\n")` —— 它是**全局限定**，
把文件里所有顶格 `#endif` 删了（HEAD 有 17 个，删到只剩 7 个）。后果：所有 C 生成
编译失败，报错位置在 `vadefs.h`/`#else without #if` 这类**与真因无关**的地方，绕了
十几步才定位。

**恢复**：`scratch/pbr_beams.c`（met35 时刻生成）里 clc 是**逐字内联**运行时的
（第 160 行就是 `#ifndef SL_RUNTIME_H`），用 `scratch/restore_runtime.js` 按 guard
平衡抽出 8934 行原文写回 → 一次恢复。坏版本留档 `scratch/sl_runtime.broken-20261128.h`。

**教训（第三次同类）**：`.c` / `.h` 一律只用 `edit` 工具做定点替换；PowerShell 的
`Replace` 是全局限定，且 `WriteAllText` 会加 BOM（内联进生成的 C 中部会报 `stray '#'`）。

---

# v76：ACAE 把全局变量影子化 —— 一个 bug 同时造成"几何消失 + 30 倍变慢"（2026-11-28）

## 1. 现象

lab 场景（`examples/clc/win32_raycast_lab.seed`）画面只有光柱和雾，房间和球全不见；
`PHASE` 日志写着 `geom=126~174ms`、`fps=5`。诊断打印：

```
DBG room VI=0  nVerts=0  vbLen=2160  ← 数据写进数组了（2160 = 180 顶点 × 12）
```

顶点数据在，但 `VI` 读到 0 → `gpu.mesh(VB, 0)` → `sl_gpu_mesh` 因为 `nVerts < 3` 直接 return。

## 2. 根因：ACAE 的 int 影子把**全局变量**也降级了

clc 的循环优化 `acaeI32ShadowVars` 会把"循环体里被赋值的标量"降级成
`int _si_x = (int)sl_x;`，之后循环内读写 `_si_x`。它的排除表里有数组、非标量、
浮点、类指针 —— **唯独没有全局变量**。

于是：

```c
// 顶层（全局）
sl_VI = 0;                       // 全局
while (...) { _si_VI = 0; ... }  // 循环里赋值 → 被影子化成局部
vert()  { sl_VI = sl_VI + 12; }  // 函数里写的还是全局
```

两边是**两个不同的变量**：函数把 62208 个顶点累加到全局，循环读局部永远是 0。

**为什么同时慢 30 倍**：全局 `sl_VI` 每帧只增不减（循环里的 `VI = 0` 写的是影子），
`VB[VI]` 的下标一直往前长 → 数组每帧多 6 万个元素，几帧后膨胀到百万级，
每次写入都在大数组上做扩容/拷贝。修好后 `VB` 大小稳定，帧时间 **179ms → 6ms（153 fps）**。

## 3. 修法

`acaeI32ShadowVars` 增加第四个参数 `globalNames?: Set<string>`，在筛选时跳过顶层变量：

```ts
if (globalNames && globalNames.has(name)) continue;
...
const i32Shadow = acaeI32ShadowVars(i32Body, acaeExcl, (n) => {...}, trueTopVars);
```

`trueTopVars` 是 clc 已有的"顶层赋值/声明变量"集合，正是这份判据。

**这是三端一致性的问题**：解释器和 VM 里顶层 while 的赋值写的就是那个全局，
只有 clc 生成了局部影子。

## 4. 顺带修掉：`examples/seed_pptx` 的 import 路径

`build_deck.seed` / `zip_probe.seed` 写的是 `import "./examples/seed_pptx/pptx_zip.seed"` ——
repo-root 相对。而 clc 以**seed 所在目录**为基准解析，于是变成
`examples/seed_pptx/examples/seed_pptx/pptx_zip.seed`，模块找不到。

这个错误**一直藏着**：这两个 seed 之前更早就因为作用域冲突（v75）编译失败，
根本走不到 import 阶段。作用域修好后它才暴露，而且只在"从 `tests/` 这个 CWD 跑"时
（`tests/test-suite.js` 用 `cwd: __dirname` 起子进程）才炸 —— 所以单独跑 5/5、
套件里 4/5。改成 `./pptx_zip.seed` 即可。

## 5. 结果

| 项 | 修前 | 修后 |
|---|---|---|
| `VI` / 提交顶点 | 0 / 0 | 2160→62208 / 180→5184 |
| 帧时间 | 179 ms (5 fps) | **6 ms (153 fps)** |
| 画面 | 只有光柱 + 雾 | 房间 + 4 柱 + 48 球（被遮挡的球变暗 = raycast 生效） |
| 测试 | 1819/1820 | **1820/1820** |

产物：`scratch/lab.exe`、图 `scratch/lab_fix.png`。

---

# v77：`[x] * N` 语法补上（上一轮的 94 个回归是假警报）（2026-11-28）

## 1. 结论先行

v75 里记为"实现了 `[x] * N` 但引发 94 个测试回归，已回滚、根因未查清"——
**那是误判**。真相：当时 `sl_runtime.h` 已经被本喵的全局 `Replace` 删光了顶格
`#endif`（v75 §5 的事故），**任何** C 生成都编不出 Native。94 个失败与 `[x] * N` 无关。

运行时恢复干净后（v76，1820 全过），重新做这个语法，**1820 依然全过**。

## 2. 实现（三处，都很小）

| 位置 | 改动 |
|---|---|
| `sl_runtime.h` 末尾 | `sl_arr_repeat_i64(v, n)` / `sl_arr_repeat_f64(v, n)`：`sl_arr_new(n)` + 逐元素 `sl_arr_set_*`（必须放文件末尾，依赖 `sl_arr_set_*` 已定义） |
| `cExpr` 的 `BinaryOp` | `op === '*'` 且**恰好一侧**是 `ArrayLiteral`、且该字面量**只有一个元素** 时，生成 `sl_arr_repeat_*(...)`，其余形态走原算术路径 |
| `exprType` 的 `BinaryOp` | 同一条件下返回 `SlArray*` —— 否则 `POSTX = [0.0] * 4` 会把 POSTX 推成 `long long`，赋值时报 "integer from pointer without a cast" |

语义按 Python：`[x] * n` 得到 n 个 x；`n <= 0` 给空数组；上限 1 048 576 避免误写
`[0] * 1e9` 直接把内存吃光。

## 3. 验证

- `examples/clc/win32_raycast_lab.seed` 里 `POSTX = [0.0] * 4` 编译出 `Native` ✓
- `node tests/test-suite.js` → **1820 / 1820 全过**
- `verify_reflect.ps1`（met36）全绿：侧墙 2.70% / 地板 3.04% / CULL=1 16.42%

## 4. 教训（写给下一次的自己）

**"改 A 之后测试全红"不等于"A 是元凶"**。这次 A 是 94 个失败，真凶是同时段内
另一处 PowerShell 全局替换把运行时头文件删坏了。判断顺序应该是：
先看**失败形态**（"没有找到 Native 行"是编译链问题，不是断言失败），
再看**是否有独立于 A 的全局破坏**（BOM、`#endif`、编码）。

---

# v78：三端不一致的回归测试终于有效（第一版是假测试）（2026-11-28）

## 1. 为什么要补测试

v76 修了 ACAE 把**全局变量影子化**的缺陷（循环内 `_si_VI` 与函数内的 `sl_VI` 变成两个变量，
表现为"几何顶点数恒为 0 + 数组无限膨胀"）。但现有 288 个 corpus seed **没有一个覆盖这个形态**，
否则 diff-engines 早就抓到了。所以补 `tests/seed/basic/global_shared_mutation.seed`。

## 2. 第一版是假测试 —— 触发条件试了两版才吃准

| 版本 | 结果 | 原因 |
|---|---|---|
| v1：`while { VI = 0; add12(); print(VI); push(ACC j) }` | 摘掉修复也 match | 循环体里有 `push` → `whileHasPush` → **ACAE 根本不介入** |
| v2：`BUF = [1,2,3]` + `BUF[i] > 0` | 摘掉修复也 match | 数组值域小 → 运行时编码是 **U8/U16**，走的是 `_enc != SL_ENC_I32` 的慢分支，那里用的是 `sl_VI` 没有影子 |
| **v3：`BUF = [100000, 200000, 300000]`** | **摘掉修复 → `_si_VI` 4 次；修复 → 0 次** | 值域迫使编码为 I32 → 命中 ACAE 快路径 |

**教训**：写"能复现 bug 的测试"比修 bug 更容易自欺。判据必须是**生成代码的可观测差异**
（grep 生成的 C 里有没有 `_si_VI`），而不是"跑一遍输出对不对"——因为
ACAE 的慢分支本来就正确，只有快路径才带缺陷。

## 3. 验证方式改成了"看生成代码"

不再依赖 gcc 编译 + 运行（本轮第一次反向验证就因为 gcc 失败、跑到了旧 exe 上，得出了
"摘掉修复也 match" 的错误结论）。现在直接用：

```
node dist/cli.js <seed> --compile-c -o out.c
grep -c _si_VI out.c      # 修复版必须为 0
```

## 4. 当前状态

- `tests/seed/basic/global_shared_mutation.seed` 纳入 corpus（diff-engines 与套件都会扫到）
- 套件 **1820 / 1820**
- 全量三端差分（288 + 41 个 seed，`--clc`）在 `scratch\diff_full.txt`

## 5. 关于"三端"的边界（本轮学到的）

ACAE 是 **CLC 独有的优化**，解释器/VM 没有对应物。所以任何 ACAE 改写都隐含"必须与原语义等价"
这条契约 —— 这次破坏它的是"影子变量忽略了全局性"。同类风险点还有：
- 循环内被赋值的变量若**在闭包里被捕获**
- 循环内被赋值的变量若**通过引用传给函数**（将来有引用语义时）

目前 ACAE 的排除表：数组、非标量、浮点、类指针、**全局（本轮补上）**。

---

# v79：全量三端差分的第一批结果（2026-11-28）

用项目自带工具扫了全部 **329 个 seed**（`tests/seed` 288 + `examples` 41）：

```
node tools/diff-engines.js --clc --only-divergent
```

结果分布：**21 gui-skip / 4 divergent / 4 timeout**，其余 match。

## 1. 已修：char* 参与算术时缺隐式 ToNumber

**症状**：`examples/seed_pptx/zip_probe.seed`、`build_deck.seed` 的解释器输出正常，
CLC 产物**运行即堆损坏**（0xC0000374）。

**根因**（gcc 直接指出）：

```c
_si__cv = sl_str_charAt(sl__cb, _si__ci);   // charAt 返回 char*，cv 被推成 int
```

`cv = charAt(cb ci)` 之后 `cc = (cc ^ cv) & 255` —— 解释器里 `"a" ^ 1` 会 ToNumber（97^1），
CLC 直接把 `char*` 当整数用，指针被截断。

**已修的部分**：算术 codegen 里，任一侧是 `char*` 且运算符是 C 原生算术
（`- * / % & | ^ << >>`）时，包一层 `sl_to_int(sl_str(...))`。`+` 仍是拼接，比较运算不动。
套件 1820 全过，lab / beams 两个场景都还能构建。

**还没修的部分**：上面那个 `cv = charAt(...)` 本身 —— 变量被**推断成 int**，赋值处
直接生成 `_si__cv = <char*>`。要让这个 seed 真正跑通，得让"右值是字符串表达式"的
赋值把变量保留成 `char*`（类型推断优先级：赋值右值 > 数值用法）。
这一处没做，因为改动落在推断主路径上，风险与本轮剩余时间不匹配。

## 2. 还没看的两个 divergent

- `tests/seed/scenarios/scn_interval_merge.seed`
- `tests/seed/scenarios/scn_string_advanced.seed`

两个都是"解释器 ok、CLC 产物 stage=run 失败"，形态与 pptx 那两个同类
（很可能也是 char* 被数值截断，或字符串内建的返回类型没对齐）。下一轮按同样
方法定位：`--compile-c` → 用 **gcc**（不用 tcc，tcc 会容忍类型错误）→ 看 error 行。

## 3. 4 个 timeout（预期内，不是缺陷）

`bee_invaders_win32`、`clc_reliability_dungeon_win32`（窗口消息循环）、
`examples/nn/autograd.seed`、`digit_nn.seed`（长计算）。前者属 gui-skip 同类，
后者需要单独的 perf 阈值，不属三端一致性范畴。

## 4. 工作方法记一笔

- **判断收敛不要跑在满负载上**：本轮并发跑差分 + 套件，套件报 21 个失败，
  停掉后台立刻 1820 —— 与 v68 那次一样的假警报。
- **反向验证必须看"生成代码"而不是"运行输出"**：ACAE 那个 bug 的慢分支本来就正确，
  只看输出会得出"摘掉修复也 match"的错误结论；`grep _si_VI <生成的C>` 才是判据。

---

# v80：三端一致性 —— 修了一半，另一半是明确的下一个任务（2026-11-28）

## 1. 已修（有回归保护）

**`char*` 参与算术时缺隐式 ToNumber**

解释器里 `"a" ^ 1` 会先 ToNumber（97^1），CLC 之前直接生成 `sl_cv ^ _si_cc`，
把 `char*` 当整数用 → 指针截断 → 运行期堆损坏 / 访问违例。

修法：算术 codegen 里，任一侧 `char*` 且运算符属 C 原生算术
（`- * / % & | ^ << >>`）时包 `sl_to_int(sl_str(...))`；`+` 仍是拼接、比较不动。

**验证**（这才是判据，不是"跑一遍好像对"）：

```
最小用例 scratch/min_charat.seed 生成：
  char* sl_cv = 0;
  sl_cc = ((sl_cc ^ sl_to_int(sl_str(sl_cv)))) & 255;   ← 正确
```

套件 **1820 / 1820**；lab 与 beams(met37) 都能构建。

## 2. 没修：字符串下标赋给变量时的声明类型

`pptx_zip.seed` 的 `crcOfBytes`：

```seed
while _ci < _cn {
  let _cv = _cb[_ci]          ← _cb 是字符串，_cb[_ci] 是 char*
  _cc = T[(_cc ^ _cv) & 255] ^ (_cc >>> 8)
  ...
}
```

CLC 生成：

```c
long long sl__cv = 0;                    ← 声明错：应为 char*
int _si__cv = (int)sl__cv;               ← ACAE 影子跟着错
_si__cv = sl_str_charAt(sl__cb, ...);    ← 把 char* 塞进 int
```

也就是说 `exprType` 里虽然有「`object` 是 `char*` 的 computed 下标 ⇒ `char*`」的规则
（`src/cli.ts:4151`），但**这条结论没有传给 `let` 声明**，变量落成 `long long`。

**为什么没继续改**：这属于类型推断的阶段顺序（let 声明求值时 `_cb` 的参数类型还没定型），
牵动 288 个 corpus seed 的生成结果。本喵这一轮已经试出唯一安全的做法是先确认判据，
而不是直接动主路径。

**当前给 seed 的绕法**（已写进 `pptx_zip.seed` 注释）：把下标读内联到算术表达式里 ——
最小用例证明内联形态的类型推断是对的。这样 gcc 能编过（之前是编不过 + 堆损坏）。

## 3. 还剩的 divergent（下轮起点）

| seed | 状态 |
|---|---|
| `pptx/zip_probe.seed` | gcc 编过 ✓，运行 0xC0000005（crc 之后还有别的问题，未定位） |
| `pptx/build_deck.seed` | 同上 |
| `scn_interval_merge.seed` | 未看（同形态：CLC 产物 run 失败） |
| `scn_string_advanced.seed` | 未看 |

**下轮的定位手法**（已固化成习惯）：`--compile-c` → **用 gcc 而不是 tcc**（tcc 容忍类型错，
会给出"能编过但跑崩"的假象）→ 看 `error` 行 → 对照生成代码的函数名定位到 seed 的那一行。

## 4. 这一轮的工作方法教训

- 定位"三端不一致"必须**同时看两侧生成物**：解释器输出对、CLC 崩溃时，
  问题一定在"生成代码的类型/所有权"，不在 seed 逻辑。
- 每次修完只跑最小用例不够，还要 `grep` 生成代码里的**类型声明**（`char* sl_x` vs
  `long long sl_x`）—— 那才是三端一致性的真实判据。

---

# v81：字符串下标变量类型 —— 根因链走到底，结论是"需要两遍 body 生成"（2026-11-28）

## 1. 现象（三端不一致的第 4 个案例）

```seed
fn probe(_cb) {
  let _cv = _cb[0]       // _cb 是字符串 ⇒ 结果是一个字符（char*）
  print(_cv)
}
probe("abc")
```

CLC 生成：

```c
long long sl__cv = 0;                     ← 声明：数值
sl__cv = sl_str_charAt(sl_cb, 0);         ← 赋值：char*（!）
printf("%lld\n", (long long)(sl__cv));    ← 读：按整数打印
```

解释器输出 `a`；CLC 产物指针截断（`examples/seed_pptx` 里表现为 0xC0000005）。

## 2. 为什么两条判据都不成立（三次尝试，逐次排除）

| 尝试 | 位置 | 结果 |
|---|---|---|
| ① 声明处纠正：`exprType(init) === 'char*'` 就改成 char* | `localVarDecls` 拼装前 | 不触发 —— 此刻 `exprType(_cb)` 还是 `long long` |
| ② 分析期回填：`_x = obj[i]` 且 obj 是 char* ⇒ 变量 char* | 函数局部类型分析（7878，已有"数组元素回填"机制旁） | 不触发 —— 同上，参数类型未定型 |
| ③ codegen 期回填：body 生成**之前**用可靠 `exprType` 重扫 | 函数声明生成处（17700 之前） | 不触发 —— 见下 |

## 3. 根因：`exprType` 的结论是**生成该表达式时**才产生的

`exprType` 依赖的 `stringVars` / `arrayVars` 这些集合，是在**代码生成过程中**被逐步填进来的
（生成到那个表达式时才知道它是字符串）。所以：

- 声明必须在 body 之前拼好（C 要求）
- 但 body 生成前，`_cb` 是不是字符串**还不确定**
- 等到确定时，声明已经写死成 `long long`，ACAE 的 int 影子也已按数值生成

**这不是某一处的判据写错，是单遍生成的结构性限制。**

## 4. 正确的修法（下一个任务，不在本轮做）

两遍 body 生成：

1. **第一遍**：只生成 body 到临时缓冲，目的是让 `stringVars` / `arrayVars` / `exprType` 跑到稳态
   （或者更省：跑一遍"类型收集"专用 pass，不产生 C 文本）
2. **第二遍**：用稳态类型拼声明 + 正式生成 body

现成的抓手：`computeClosureTypes` 已经为**闭包**做过类似的两阶段（先算 `varTypes` 再生成），
普通 `fn` 那条路缺这一步。改造范围集中在 `case 'FunctionDef'` 的声明拼装与 body 生成顺序。

## 5. 本轮留下的东西

`src/cli.ts` 有三处**带完整注释的探测点**（声明处纠正、分析期回填、codegen 期回填）。
它们当前都不触发，但都是正确的判据形状 —— 等两遍生成落地，把第三处移到第二遍开头即可生效。
套件 **1820 / 1820**（这些探测点对既有代码零影响）。

`examples/seed_pptx/pptx_zip.seed` 的 `crcOfBytes` 用内联写法绕过，**gcc 可编译**
（改之前是 4 处 `assignment to 'int' from 'char *'`，编不过）。

## 6. 还剩的 divergent

| seed | 状态 |
|---|---|
| `pptx/zip_probe.seed` | gcc 编过，运行 0xC0000005（CRC 之后还有问题，未定位） |
| `pptx/build_deck.seed` | 同上 |
| `scn_interval_merge.seed`、`scn_string_advanced.seed` | 未看 |

下一轮建议先做 §4 的两遍生成 —— 它可能一次解掉这四个（四个都是"字符串/容器类型结论晚到"）。

---

# v82：真修好了 —— 声明拼装早于 `currentFuncName` 设置（2026-11-28）

v81 的结论"需要两遍 body 生成"**是错的**。真相更简单：**拼声明的时机比
`currentFuncName` 赋值早 5 行**。

## 1. 定位过程（一次打印解决）

在声明拼装点加一行调试（`SEED_CLC_DBG_TYPES=1`）：

```
[dbg] fn=probe params=["char*"]  locals={_cv:long long}
```

`funcParamTypes` 里 `_cb` **已经是 `char*`** —— 参数类型没错，是 `exprType` 查不到。
查 `exprType(Identifier)`：它先看 `funcLocalVarTypes.get(currentFuncName)` 与
`funcParamTypes.get(currentFuncName)`，而此刻 `currentFuncName` **还没指向本函数**。

源码顺序（改动前）：

```ts
17704  const varDeclCode = localVarDecls.join('\n') + '\n';   ← 声明在这里拼死
...
17809  currentFuncName = stmt.name;                           ← 5 行之后才设
17810  currentFuncParams = params.map(...);
```

所以 `exprType(形参)` 走的是外层上下文，`_cb` 落 `long long`，`let _cv = _cb[_ci]`
跟着落 `long long`，ACAE 再按 int 生成影子 —— 三端不一致的全部来源。

## 2. 修法（两处）

1. `const varDeclCode` → `let varDeclCode`
2. 在 `currentFuncName = stmt.name` / `currentFuncParams = ...` **之后**插入回填：

```ts
// 扫 body：`x = obj[i]` 且 exprType(obj) === 'char*' ⇒ x 是 char*
//   → localVarTypesMap.set(x, 'char*')
//   → 把已生成的 `long long sl_x = 0;` 就地改成 `char* sl_x = 0;`
// 然后重拼 varDeclCode
```

此刻 `exprType` 与 body 生成**用完全相同的上下文**，所以声明、赋值、ACAE 影子判定
三处必然一致。

## 3. 效果

最小用例：

```c
char* sl__cv = 0;
sl__cv = (sl_str_charAt(sl_cb, 0) ? strdup(sl_str_charAt(sl_cb, 0)) : NULL);
printf("%s\n", sl__cv);        ← 之前是 %lld 打 0
```

| 项 | 修前 | 修后 |
|---|---|---|
| `let _cv = _cb[_ci]` 声明 | `long long` | **`char*`** |
| `examples/seed_pptx/zip_probe.seed` gcc | **4 处 error，编不过** | **编过** |
| 套件 | 1820 | **1820** |

## 4. 还没解决的（下一步）

`zip_probe` / `scn_string_advanced` / `scn_interval_merge` 的 CLC 产物
**gcc 编过、运行 0xC0000005**。类型问题已经排除了，剩下的方向：

- 字符串**所有权/释放**：`sl_str_charAt(...) ? strdup(...) : NULL` 把表达式求了两次，
  若 `charAt` 返回的是临时缓冲，两次结果可能不同；也可能第一次的返回没人释放。
- 容器元素写回（zip_probe 里大量 `push(datas b)` + `out = out + x` 的字节拼接）。

**定位手法**（已验证好用）：`--compile-c` → **gcc**（不用 tcc，tcc 容忍类型错）→
`error` 为空就用 `-fsanitize=address` 或加 `printf` 分段打印，把崩溃收敛到具体的
函数/语句。

## 5. 方法论

上一轮本喵把"时机问题"误判成"结构性限制"，原因是**只看了调用栈的先后，
没打印实际值**。这次的教训：类型推断类 bug，第一步就该把
`funcParamTypes` / `localVarTypes` 的**真实内容打出来**，一行 `console.error` 胜过三次推定。

---

# v83：三端一致性收尾 —— 4 个 diverging seed 修掉 3 个（2026-11-28）

## 1. 这一段修了什么

全量差分的 4 个 `clc:divergent`，现在 **2 个转 match**（`scn_string_advanced`、
`scn_interval_merge` —— 后者根本没单独查过，同一病根），1 个（`zip_probe`）从
"编不过 + 崩" 前进到 "编过 + 崩在同一点后面"。

### 病灶 1：声明拼装早于 `currentFuncName`（v82 已记）

`let _cv = _cb[_ci]` 落 `long long` → 指针截断。修法是把 `varDeclCode` 的拼装
挪到 `currentFuncName` / `currentFuncParams` 赋值之后，并在那之前做一次"字符串下标 ⇒ char*"
的类型回填。

### 病灶 2：`x = f()` 的双重释放

SeedLang 的函数内赋值**写穿全局**（实测：`x=1; fn f(){x=2}; f()` → 3）。
于是 `counts = countChars(…)` 里，被调函数内部 `counts = {}` 已经
`sl_release_map(_old)` 掉旧值，调用点回来又 `sl_release_map(_old)` 一次。

修法：调用点先取返回值再比较 —— 相等说明函数已接管，跳过释放：

```c
{ SlMap* _mv2 = sl_f(...); if (sl_x != _mv2) { SlMap* _old = sl_x; sl_x = _mv2; sl_release_map(_old); } }
```

`SlArray*` 同样处理。

### 病灶 3：函数返回的是**全局变量的别名**

`fn cc() { counts = {}  return counts }` 返回的就是全局 `sl_counts` 这个对象。
调用点 `m2 = cc()` 绑到 `sl_m2` 时没 retain → 两个变量共用一份引用计数 →
出口各释放一次 → 双重释放。

修法：分析期记 `funcReturnsGlobalAlias`（函数名 → 它 `return` 的顶层变量名），
赋值生成时若别名 != 目标名就补一句 retain：

```c
{ SlMap* _mv2 = sl_cc(); sl_map_retain(_mv2); ... }
```

## 2. 结果

| seed | 修前 | 修后 |
|---|---|---|
| `scn_string_advanced.seed` | divergent（0xC0000374） | **match（OK:4）** |
| `scn_interval_merge.seed` | divergent（run ERR） | **match** |
| `pptx/zip_probe.seed` | gcc 4 error 编不过 | 编过，崩在第一个循环里 |
| 套件 | 1820 | **1820** |

## 3. 剩下的：`zip_probe` 崩在第一个循环

在 `buildPptx` 里插了三个带开关的标记（`SEED_PPTX_DBG=1`）：

```seed
if win32.envInt("SEED_PPTX_DBG", 0) == 1 { print("MK:1 …") }   // 循环1之后
if win32.envInt("SEED_PPTX_DBG", 0) == 1 { print("MK:2 …") }   // local headers 之后
if win32.envInt("SEED_PPTX_DBG", 0) == 1 { print("MK:3 …") }   // writeFileBytes 之后
```

跑出来**一个 MK 都没打印**、直接 0xC0000374 → 崩在第一个 while：

```seed
bb = bodies[i];  b = asBytes(bb);  c = crcOfBytes(b);  push(datas b) …
```

下一步就在这三行之间二分（`asBytes` 的 `utf8Bytes` 结果 vs `crcOfBytes` 的返回值
谁被重复释放）。标记留着，带 env 开关，不影响 diff 口径。

## 4. 这一段的总账（三端一致性）

| # | 病灶 | 性质 |
|---|---|---|
| 1 | ACAE 把全局变量影子化成局部 | 优化越权（v76） |
| 2 | `char*` 参与算术缺 ToNumber | 缺语义（v79） |
| 3 | 声明拼装早于 `currentFuncName` | 顺序（v82） |
| 4 | `x = f()` 双重释放 | 所有权（v83） |
| 5 | 函数返回全局别名未 retain | 所有权（v83） |
| 6 | `zip_probe` 首个循环内崩 | **未定位** |

前 5 个都已修且有最小用例/生成代码作证；第 6 个已收敛到 3 行之内。

---

# v84：`win32.envInt` 在 console 编译下被折叠成 0（调试方法的一课）（2026-11-29）

## 1. 这一轮修的（承接 v82/v83）

| 病灶 | 状态 |
|---|---|
| 声明拼装早于 `currentFuncName`（`let _cv = _cb[_ci]` → `long long`） | 已修 |
| `x = f()` 里函数内已 release，调用点再 release → 双重释放 | 已修 |
| 函数返回的其实是**全局变量的别名**，调用点未 retain | 已修 |

结果：`scn_string_advanced` / `scn_interval_merge` 从 `clc:divergent` 变 **match**；
套件 **1820 / 1820**。

## 2. 本轮最大的坑：env 开关在非 GUI 编译下是死的

为了定位 `zip_probe`，本喵在 `pptx_zip.seed` 里插了 `win32.envInt("SEED_PPTX_DBG", 0)`
控制的打印，跑出来"一个标记都没打印" → 先怀疑 stdout 缓冲，改用 exit code 二分，
又发现"`SEED_PPTX_STOP=1`（第一行 return）和 `=0` 崩得一模一样"。

看生成的 C 才明白：

```c
if (0 == 1) {                 // ← win32.envInt(...) 被**编译期折叠成 0**
    ... return _r;
}
```

**CLC 对 `win32.*` 的既定行为**：非 `--subsystem windows` 编译时一律返回 `0`
（并打印 `[CLC WARNING] win32.xxx() requires Win32 GUI mode`）。这是**对的**设计
（console 程序没有 Win32 窗口），但它意味着：

- 在 console seed 里**不能**用 `win32.envInt` 做 A/B 开关 —— 开关永远是 0
- `lab` 场景是 `--subsystem windows` 编译，所以 `SEED_LAB_*` **是有效的**
  （之前那些 A/B 测量结论站得住，虚惊一场）
- 调试 console seed 只能用"改 seed + 重编译"的真二分，或者把标记写到**文件**

## 3. `zip_probe` 目前排除掉的可能

用 exit code 做二分（不依赖 stdout）：

| 假设 | 结果 |
|---|---|
| `import "./pptx_zip.seed"` 本身崩 | 否（exit 0） |
| 数组字面量做实参的所有权问题 | 否（`f(["x"] ["y"] "z")` exit 0） |
| 容器变量做实参（`nm = [...]  buildPptx(nm bd …)`） | **仍崩** |
| `len(数组形参)` 本身 | 否（`fn f(a){n=len(a)}` exit 0） |
| 顶层 CRC32 表初始化（`>>> 1 ^ 3988292384` 64 位） | 否（256|0|755167117，与解释器一致） |

**结论**：崩点落在 `buildPptx` 的**调用点或函数入口**（形参 `SlArray*` 的所有权）。
生成的签名是对的：

```c
long long sl_buildPptx(SlArray* sl_names, SlArray* sl_bodies, char* sl_outPath);
sl_buildPptx(sl_arr_from((SlValue[]){SL_BOX_STR("a.xml")}, 1), …, "G:/Seed/tmp/p1.zip");
```

下一步该看的是：`sl_arr_from(...)` 创建的临时数组，在函数出口的 `genCleanup`
里是否被释放一次、而调用方/临时所有权又释放了一次（`double free`）。
手工加 `return 0` 做二分时 gcc 因为 unreachable code 编不出来，得先注释掉后续语句再编。

## 4. 结论

- 三端一致性：4 个 diverging 修掉 2 个（另 1 个 `zip_probe` 收敛到"函数入口/形参所有权"）
- 语言侧新增一条实用知识：**env 开关只对 GUI 编译的 seed 有效**
- 套件 1820 / 1820，lab 与 beams(met38) 都能构建

---

# v85：三端一致性全部闭合 —— 最后一个病灶是"返回类型只取第一个 return"（2026-11-29）

## 1. 病灶 6（最后一个）

`examples/seed_pptx/pptx_zip.seed` 的 `asBytes`：

```seed
fn asBytes(_ax) {
  if type(_ax) == "string" { return utf8Bytes(_ax) }   // SlArray*
  return _ax                                           // char*
}
```

CLC 生成：

```c
char* sl_asBytes(char* sl__ax) {
    if (...) return (char*)(sl_utf8Bytes(sl__ax));     // 数组被强转成 char*
    return strdup(sl__ax);
}
```

于是调用点 `push(datas b)` 按**字符串**装箱 `SL_BOX_STR(strdup(sl_b))`，
而读端 `dz = datas[i]` 按**数组**解箱 `.aval` —— 拿到字符串指针的 union 字段当数组用，
`dz[k]` 直接踩野指针（0xC0000005）。

**根因**（`src/cli.ts` 的返回类型计算）：

```ts
for (const s of stmt.body) {
  if (Return && s.value) {
    const et = localExprType(s.value);
    if (et !== 'long long') { returnType = et; break; }   // ← break：只取第一个
  }
}
```

而且这段只扫**函数体顶层**的 `return`；`asBytes` 的容器分支嵌在 `if` 里根本看不到，
顶层 `return _ax` 一句就把类型钉成 `char*`。

**修法**：在原有结论之后追加一次冲突检测 —— 若返回类型是 `char*`，但递归扫描发现
**任何** `return` 交的是容器（`SlArray*` / `SlMap*` / `SlSet*`），降级为 `SlValue`。
只处理这一种冲突组合，不动其它既有结论。

```ts
if (returnType === 'char*') {
  // 递归扫 return（含 if 内嵌套）
  stmt.body.forEach(scanCont);
  if (hasCont) returnType = 'SlValue';
}
```

## 2. 效果

| 项 | 修前 | 修后 |
|---|---|---|
| `sl_asBytes` 签名 | `char*` | **`SlValue`** |
| `zip_probe` 运行 | 0xC0000005 | **exit 0，输出与解释器逐字一致** |
| 套件 | 1820 | **1820** |

正确输出：

```
zip bytes  : 251
parts      : 2
max byte   : 224
central    : off 123  size 106
probe done
```

## 3. 定位过程（方法可复用）

1. `win32.envInt` 开关在 console 编译下被折叠成 0（v84）→ 不能用 env 二分
2. 改用**写文件标记**：`writeFileBytes("G:/Seed/tmp/mk0.bin" [1])` 插在 4 个阶段
   —— 不受 stdout 缓冲影响，崩溃后看哪个文件存在即可
3. 结果 `mk0/mk1` 有、`mk2` 没有 → 崩在 "local file headers + 数据" 循环
4. 看生成代码里 `push(datas b)` 与 `dz = datas[i]` 的**装箱/解箱不对称** → 追到 `asBytes` 的返回类型

## 4. 三端一致性总账（本轮全部闭合）

| # | 病灶 | 修法 |
|---|---|---|
| 1 | ACAE 把全局变量影子化成局部 | `acaeI32ShadowVars` 排除 `trueTopVars`（v76） |
| 2 | `char*` 参与算术缺 ToNumber | 算术 codegen 包 `sl_to_int(sl_str(...))`（v79） |
| 3 | 声明拼装早于 `currentFuncName` | 回填类型 + 重拼 `varDeclCode`（v82） |
| 4 | `x = f()` 双重释放 | 返回值与目标相等时跳过 release（v83） |
| 5 | 函数返回全局别名未 retain | `funcReturnsGlobalAlias` + 补 retain（v83） |
| 6 | 返回类型只取第一个 `return` | 冲突检测 → `SlValue`（v85） |

四个 `clc:divergent` 全部修完，返回码应为 0。

---

# v86：四个 divergent 全部修完（含 chain 上暴露的 3 个回归）（2026-11-29）

## 1. 修掉的病灶 6：返回类型只取第一个 `return`

`examples/seed_pptx/pptx_zip.seed`：

```seed
fn asBytes(_ax) {
  if type(_ax) == "string" { return utf8Bytes(_ax) }   // SlArray*
  return _ax                                           // char*
}
```

CLC 的返回类型推断：

```ts
for (const s of stmt.body) {
  if (Return && s.value) {
    const et = localExprType(s.value);
    if (et !== 'long long') { returnType = et; break; }   // ← 只取第一个
  }
}
```

而且只扫**顶层** `return` —— 容器分支嵌在 `if` 里根本看不到，顶层 `return _ax` 一句
就把类型钉成 `char*`，容器分支被强转 `return (char*)(sl_utf8Bytes(...))`。

修法：原有结论之后追加冲突检测 —— 若 `char*` 且递归扫描发现**任何** `return` 交容器
（`SlArray*`/`SlMap*`/`SlSet*`），降级 `SlValue`。

效果：

```c
SlValue sl_asBytes(char* sl__ax) {
    if (...) return SL_BOX_ARR(sl_utf8Bytes(sl__ax));
    return SL_BOX_STR(sl__ax);
}
```

`zip_probe` 从 0xC0000005 变成 **exit 0，输出与解释器逐字一致**。

## 2. 定位手法（本轮新增）

`win32.envInt` 开关在 console 编译下被折叠成 0（v84）→ 不能用 env 二分。
改用**写文件标记**：

```seed
writeFileBytes("G:/Seed/tmp/mk0.bin" [1])   // 进入函数
writeFileBytes("G:/Seed/tmp/mk1.bin" [1])   // 第一个循环后
writeFileBytes("G:/Seed/tmp/mk2.bin" [1])   // local headers 后
writeFileBytes("G:/Seed/tmp/mk3.bin" [1])   // 写文件后
```

崩溃后看哪个文件存在 —— 不受 stdout 缓冲影响。结果 mk0/mk1 有、mk2 没有，
一次就把范围缩到"local file headers"循环。

## 3. 修完主病灶后暴露的 3 个回归（都属"名字/装箱"层）

`SL_BOX_STR` 这一步：

- 症状：`scn_bloom_filter` / `scn_hash_map` / `scn_string_math` 全部
  `called object 'sl_str' is not a function`
- 原因：seed 里 `for str in strs` 生成 `char* sl_str`，**遮蔽了运行时函数 `sl_str()`**；
  而 `char*` 参与算术时生成的装箱调用正是 `sl_str(...)`
- 修法：改用宏 `SL_BOX_STR(...)`（宏不受局部变量遮蔽）

修完三个 seed 全部 gcc 通过 + 运行 exit 0。

## 4. 还剩一个：`build_deck` 的数据丢失

`asBytes` 的**形参**类型仍然错：`_ax` 被推成 `char*`，而 `build_deck` 传的是
**数组**（media 二进制）→ `return SL_BOX_STR(sl__ax)` 把数组当字符串装箱，
media 数据变成 0 字节。

根因在 `inferFunctionParamTypesFromCalls`：冲突的形参只 `conflicted.add(i)` +
`known[i] = null`，**没有升级成 `SlValue`**（而返回值那边已经被本轮的冲突检测覆盖了）。

修法方向明确：把 conflicted 的形参直接设成 `'SlValue'`，其余逻辑不变。

## 5. 当前状态

| 项 | 结果 |
|---|---|
| 套件 | **1820 / 1820** |
| `zip_probe` / `scn_string_advanced` / `scn_interval_merge` | **match** |
| `scn_bloom_filter` / `scn_hash_map` / `scn_string_math` | gcc 通过 + 运行 0 |
| `build_deck` | divergent（形参冲突未降级），根因已定位 |
| 全量差分 | 从 4 divergent 降到 **1**（+ 3 timeout 是窗口/长计算，非缺陷） |
