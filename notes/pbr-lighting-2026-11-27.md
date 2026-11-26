# PBR 光影物理化 — 2026-11-27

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