# 材质自发光照亮场景（2026-11-25）

## 结论（先说要点）

用户指出上一版「霓虹灯」不是材质自发光，而是把 emis 顶点聚类成 16 盏点光源照亮地面。本轮按用户要求**删除整条点光源路径**，重做一套真正由材质发光驱动的光照：

- 发光三角形（emis≥阈值）作为**面光源**，CUDA 对每个地面 texel 做「法线余弦 × 距离平方反比 × 可见性射线」积分，输出 **RGB 辐照度贴图**（RGBA16F，t5 / SRV 13）。
- D3D12 着色器采样该贴图乘 albedo 加到 `base`，这才让「材质的光亮渲染场景」。
- 发光面本体仍由原有 `emis` 项自发光（HDR + bloom），两者是同一材质的两种表现。

新建独立测试场景 `examples/clc/win32_emissive_test.seed`：三块红/绿/蓝发光面悬在地面上方，两根不发光柱子做遮挡。

1080p 之前先以 1280×720 出图，`SEED_GPU_EM=1` vs `0`：差异像素 **16.12%**、平均通道差之和 **5.49**、最大单通道差 **87**。视觉上三块彩色光斑清晰可见，柱子后方有阴影。

> **数据订正（同日晚）**：最初报的 13.88% / 0.94 是错的——截图是 **32bpp BGRA**（`bpp=32`, `height<0` top-down），当时误按 24bpp `w*3` 行距解析，图像被斜向拉伸、颜色错位（缩略图甚至整幅发绿）。用 `w*4` 正确解析后得上面的数字。以后读本项目的 dump BMP 一律先查 `readUInt16LE(28)` 位深。

## 为什么删点光源

点光源路径（`sl_gpu_rt.c` 的 `NeonCB` / `g_neonC[128]` 聚类 / `sl_gpu_neon_upload/bind` / PSMain 的 16 盏循环）本质是「拿 emis 顶点当灯的位置，再手写一个衰减函数」，光照与材质的面积、法线、颜色无关——只是借用了 emis 数值当开关。用户要的是光照真的来自材质本身，所以整条删掉。

## 实现细节（含踩坑）

### CUDA 新导出：`slm_bake_emis`
在 `tools/clc/seed_lightmap.cu`，与旧 `slm_bake` 共用 DLL：
```
int slm_bake_emis(const float *emit, int emitN, const float *occ, int occN,
                  const float *bmin, const float *bmax, int res, float *out)
```
- `emit`：每面 9 float = 中心 xyz / 法线 xyz / 线性 rgb × 面积 × emis。宿主在 `sl_gpu_mesh` 里从三角形的叉积算面积和法线，颜色 `pow(col,2.2)` 解码到线性。
- `occ`：遮挡三角形（复用 `g.lmTris`），每条射线做 Möller-Trumbore 求交。
- `out`：`res*res*3` float RGB。后续 3×3 盒模糊抹掉三角中心离散造成的亮斑。

### 关键 BUG 1：只开 EM 不开 LM 导致空指针
`g.lmTris` 原本只在 `sl_gpu_create_lm()`（lmOn 时）分配。测试场景只设 `SEED_GPU_EM=1`，`g.lmTris=NULL`、cap=0，CUDA 入口检查 `!occ` 直接返回 0。
修法：`sl_gpu_create_em()` 里若 `g.lmTris==NULL` 就分配并设 `lmTriCap`。

### 关键 BUG 2：地面自遮挡让贴图全黑
射线起点 `rayY = bmin.y + 0.12`，而地面盒从 -0.5 到 0，起点在地面**内部**。射线一出起点就命中地面自身，所有发光面被判遮挡，烘焙结果 min=max=avg=0。
修法：遮挡求交忽略起点 0.55m 内的命中（地面厚度），只认更远的柱子/墙。修后 max=0.857、avg=0.096。

### 关键 BUG 3：SLT 隐式声明
`sl_gpu_create_em()` 定义在使用点之后，gcc 报 implicit declaration。加前置声明 `static int sl_gpu_create_em(void);`。

### 强度默认值的来由
发光面离地 5m，`d²≈25`，地面 albedo 又暗（`pow(0.23,2.2)≈0.04`），默认 strength=1 时光斑几乎看不见。实测 strength=5 画面明显，故把默认 `g_emStrength` 定为 **3.0**，可用 `SEED_GPU_EM_STRENGTH` 覆盖。

## 与旧路径的关系 / 回滚

- `SEED_GPU_LM=1` 的方向光烘焙完全保留，与本路径互不干扰（t4 vs t5、SRV 12 vs 13、CB 字段独立）。
- 不设 `SEED_GPU_EM` 时 `g.emOn=0`，`emParam.y=0`，shader 分支短路，画面与改动前一致。
- 改动前备份：`scratch/sl_gpu_rt.before-emissive.c`、`scratch/seed_lightmap.before-emissive.cu`、`scratch/win32_3d_game.before-emissive.seed`。
- 删除的点光源代码清单（可据此回滚）：g 结构 `neonCb/neonMap/neonGpu`；`SlNeonCluster` + `g_neonC[128]` + `g_neonOn/Radius/Power`；HLSL `NeonCB(b1)` 与 PSMain 的 16 盏循环；`SEED_GPU_NEON*` 环境变量；`sl_gpu_neon_upload/bind`；`sl_gpu_mesh` 聚类块；场景/HUD pass 的两次绑定；根签名 rp[5]（已复用为 t5 描述符表）。

## 开关 / 复现

```bash
# CUDA DLL（含 slm_bake_emis）
./scratch/build-cuda.sh -O3 -arch=sm_86 --shared \
  -o tools/clc/seed_lightmap.dll tools/clc/seed_lightmap.cu
cp tools/clc/seed_lightmap.dll scratch/

# 宿主
node dist/cli.js examples/clc/win32_emissive_test.seed --compile-c --subsystem windows \
  -o scratch/win32_emissive_test.c

# A/B（固定帧出图）
SEED_RENDER_W=1280 SEED_RENDER_H=720 SEED_GPU_EM=1 SEED_GPU_EMDEBUG=1 \
SEED_WIN32_AUTOCLOSE=1 SEED_WIN32_AUTOCLOSE_MS=900 \
SEED_GPU_DUMP_BMP=scratch/em_on.bmp SEED_GPU_DUMP_FRAME=5 scratch/win32_emissive_test.exe
# 对照：去掉 SEED_GPU_EM 或设为 0
```

| 变量 | 作用 |
|---|---|
| `SEED_GPU_EM=1` | 启用材质自发光烘焙（默认 0） |
| `SEED_GPU_EM_STRENGTH` | 发光贴图强度，默认 3.0 |
| `SEED_GPU_EM_THRESHOLD` | 发光面的 emis 阈值，默认 0.55 |
| `SEED_GPU_EMDEBUG=1` | 打印面数、遮挡三角形数、耗时、贴图 min/max/avg |
| `SEED_GPU_EMDUMP=<ppm>` | 导出 RGB 烘焙贴图（P6 PPM） |

## 产物

- `docs/shots/emissive_test_on.bmp` / `_off.bmp` / `_diff.bmp`（1280×720）
- `scratch/em_on5.bmp`（strength=5 的早期对照，用于定默认值）

## 门禁

- `npm test`：1812/1812 全过。
- `npm run verify:clc-win32-ui`：OK（distinct colors 685、dark 94.3%、panel 27.5%）。
- `node tools/clc-codegen-snapshot.js`：1 changed（win32_3d_game.seed 注释）、5 added（含新测试场景），未写入基线。
- `node tools/diff-engines.js --clc --jobs 4`：296 match、15 gui-skip，无分歧（新测试场景是 GUI，跳过属预期内）。

知识库：https://www.workbuddy.cn/space/d/xgLnDZrbsVSvgf4gCB8szF （已验证语义检索命中）

## 追加：bloom 歧视高饱和纯色 / 材质驱动验证（22:12-22:30）

用户反馈「红蓝材质没有自发光，只有绿色才是」。核对后是两件事：

### 1. 材质本体一直在自发光，问题在 bloom 阈值
on/off 对照图里红/绿/蓝三个盒子本体都亮（`SEED_GPU_EM` 只控地面烘焙，不控本体）。
差别在辉光：`PSBright` 用 Rec.709 感知亮度 `dot(c,(0.2126,0.7152,0.0722))` 卡 0.72。
自发光 HDR = `pow(col,2.2)*2.6`，算得：
- 红 (2.600,0.044,0.044) → luma **0.588** < 0.72 → 无辉光
- 绿 (0.044,2.600,0.044) → luma **1.872** > 0.72 → 强辉光
- 蓝 (0.044,0.263,2.600) → luma **0.385** < 0.72 → 无辉光

感知亮度对高饱和纯色有系统性歧视（红/蓝通道权重 0.21/0.07）。
修法：`PSBright` 在 `emParam.z>0.5` 时改用峰值通道 `max(c.r,c.g,c.b)` 判定阈值，
辉光颜色仍用原 `c`。默认开；`SEED_GPU_BLOOM_SAT=0` 回退旧公式。
验证：640×360 A/B 通道增量 R/G/B = +2.34/+1.25/+1.23，红蓝盒子周围出现彩色光晕。
主游戏场景新旧对照只差 2.53% 像素（max 48），无过曝/失真。

### 2. 材质确实在照亮别的表面（颜色轮换实验）
`SEED_EM_ROT=1` 把三块材质颜色轮换（红→绿位、绿→蓝位、蓝→红位），
地面光斑颜色**跟着材质走**而不是跟着位置走：原红位换绿材质后地面变绿光斑，
原蓝位换红材质后地面变红光斑。证明 CUDA 积分用的是材质颜色，不是固定色/位置色。

### 数据流订正
本项目 dump BMP 是 **32bpp BGRA**（`bpp=32`，负高度 top-down）。
按 24bpp `w*3` 读会斜向拉伸、颜色错位。读图前务必 `b.readUInt16LE(28)` 确认位深，
行距用 `w*4`，通道顺序 BGR(A)。上面 13.88% → 16.12% 的订正即由此而来。
