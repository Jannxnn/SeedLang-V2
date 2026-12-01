# Bloom 歧视高饱和纯色 + 材质驱动验证（2026-11-25）

## 结论（先说要点）

用户反馈自发光测试场景「红蓝材质没有自发光，只有绿色才是」。核对后是两件独立的事：

1. **材质本体一直在自发光**，问题在 bloom 亮度提取——Rec.709 感知亮度把高饱和纯色的辉光全滤掉了。
2. **地面光斑确实由材质颜色驱动**，用颜色轮换实验证明（换材质颜色，光斑跟着换，不跟位置走）。

另订正上一轮文档的错误数据：A/B 差异 13.88% 是读图错误，**正确值 16.12%**。

## 1. Bloom 为什么只让绿色发光

`sl_gpu_rt.c` 的 `PSBright` 原实现：

```hlsl
float l = dot(c, float3(0.2126, 0.7152, 0.0722));  // Rec.709 感知亮度
float k = max(0.0, l - 0.72) / max(l, 1e-4);       // 阈值 0.72
```

自发光 HDR = `pow(saturate(col), 2.2) * emis * 2.6`。三个纯色材质算出来：

| 材质 | HDR (R,G,B) | 感知亮度 luma | 过 0.72 阈值？ |
|---|---|---|---|
| 红 ci(255,40,40) | (2.600, 0.044, 0.044) | **0.588** | 否 → 无辉光 |
| 绿 ci(40,255,40) | (0.044, 2.600, 0.044) | **1.872** | 是 → 强辉光 |
| 蓝 ci(40,90,255) | (0.044, 0.263, 2.600) | **0.385** | 否 → 无辉光 |

Rec.709 权重里红 0.2126、蓝 0.0722，纯红/纯蓝即使物理强度 2.6，感知亮度也到不了阈值。**这是公式对高饱和色的系统性歧视，不是材质没自发光。**

on/off 对照图（`/g/Seed/docs/shots/emissive_test_on.bmp` vs `_off.bmp`）也证实：`SEED_GPU_EM` 只控制地面烘焙，三个盒子本体在开/关两种模式下都是亮的。

## 2. 修法

`PSBright` 改用「峰值通道」判定是否够亮，辉光颜色仍用原 `c`：

```hlsl
float luma = dot(c, float3(0.2126, 0.7152, 0.0722));
float peak = max(c.r, max(c.g, c.b));
float l = emParam.z > 0.5 ? peak : luma;   // emParam.z 是保留位
float k = max(0.0, l - 0.72) / max(l, 1e-4);
return float4(c * k, 1.0);
```

- 默认开（`g_bloomSat=1`）；`SEED_GPU_BLOOM_SAT=0` 回退旧公式供 A/B。
- 白/灰物体峰值≈感知亮度，基本不受影响；只有高饱和发光体受益。
- 验证：640×360 A/B 通道增量 R/G/B = **+2.34 / +1.25 / +1.23**，红蓝盒子周围出现彩色光晕。
- 副作用检查：主游戏场景新旧公式只差 **2.53%** 像素（max 48），无过曝/死白/失真。

## 3. 材质驱动验证（颜色轮换实验）

测试场景 `examples/clc/win32_emissive_test.seed` 加 `SEED_EM_ROT=1`：把三块发光材质的颜色轮换位置（红→绿位、绿→蓝位、蓝→红位）。

结果（`/g/Seed/docs/shots/emissive_mat_rotation.bmp`）：
- 原红位换成绿材质 → 地面光斑变**绿**；
- 原绿位换成蓝材质 → 地面光斑变**蓝**；
- 原蓝位换成红材质 → 地面光斑变**红**。

光斑颜色跟着材质走，而不是跟着固定位置/固定颜色走。证明 CUDA 面光源积分（`slm_bake_emis`，法线余弦 × 距离平方反比 × 可见性射线）确实用的是材质颜色，是真实的「材质照亮其他表面」。

## 4. 读图踩坑（导致上一轮数据错误）

本项目 GPU dump 的 BMP 是 **32bpp BGRA**，负高度（top-down）：

```
bpp = b.readUInt16LE(28)        // = 32，不是 24
rowStride = width * 4           // 不是 width * 3
通道顺序 B, G, R, A
```

上一轮误按 24bpp `w*3` 解析，图像被斜向拉伸、颜色错位（缩略图甚至整幅发绿）。订正后 1280×720 A/B（`SEED_GPU_EM=1` vs `0`）：

- 差异像素 **16.12%**（148540 / 921600）
- 平均通道差之和 **5.49**
- 最大单通道差 **87**

旧文档 `/g/Seed/notes/emissive-material-bake-2026-11-25.md` 里的 13.88% / 0.94 作废。

## 5. 回滚 / 复现

备份：
- `scratch/sl_gpu_rt.before-bloomfix.c`（bloom 修改前）
- `scratch/win32_emissive_test.before-rot.seed`（颜色轮换开关加入前）

```bash
# 新公式（默认）
SEED_RENDER_W=640 SEED_RENDER_H=360 SEED_GPU_EM=1 \
SEED_WIN32_AUTOCLOSE=1 SEED_WIN32_AUTOCLOSE_MS=800 \
SEED_GPU_DUMP_BMP=scratch/bloom_on.bmp SEED_GPU_DUMP_FRAME=5 \
scratch/win32_emissive_test.exe

# 旧公式对照
SEED_GPU_BLOOM_SAT=0  # 其余同上

# 材质颜色轮换
SEED_EM_ROT=1         # 其余同上
```

## 6. 门禁

- `npm test`：全过（1812/1812）。
- `npm run verify:clc-win32-ui`：OK。
- `node tools/diff-engines.js --clc --jobs 4`：296 match / 15 gui-skip，无分歧。
- 快照：1 changed（`win32_3d_game.seed`）/ 5 added，未擅自 `--write`。

## 产物

- `docs/shots/emissive_bloom_fixed.bmp` / `emissive_bloom_old.bmp`（640×360，红蓝辉光有无对照）
- `docs/shots/emissive_mat_rotation.bmp`（640×360，材质颜色轮换证明）
- `docs/shots/emissive_test_on.bmp` / `_off.bmp`（1280×720，数据订正后的 A/B）

## 追加：面光源 vs 点光源的决定性证明（22:31）

用户追问「确定是材质发出的光影响面？确保不是点光源」。做了两个点光源绝不可能通过的实验。
测试场景加 `SEED_EM_PROOF=1/2/3`，单块绿面、位置高度颜色全相同，只改几何属性：

| 模式 | 几何 | faces | 烘焙贴图 max / avg | 画面 |
|---|---|---|---|---|
| 1 基准 | 水平面 hx=hz=1.2，面积 5.76 | 2 | **0.776 / 0.028** | 地面大片亮绿光斑 |
| 2 缩面积 | 水平面 hx=hz=0.6，面积 1.44（1/4） | 2 | **0.201 / 0.007**（≈1/4） | 光斑明显变小变暗 |
| 3 转法线 | 竖直面 hx=hy=1.2，面积同为 5.76，法线水平 | 2 | **0.172 / 0.009** | 正下方光斑几乎消失，仅侧面残留 |

**点光源只有位置和颜色，没有面积/法线概念**——若实现是点光源，这三种情况光斑应完全相同。
实测面积 1/4 → 光强 1/4、法线转 90° → 正下方光斑消失，证明积分真的用了三角形的
面积（`sl_gpu_rt.c:2528` 叉积算 `area`）和法线（`o[3..5]=叉积归一化`），
CUDA kernel（`seed_lightmap.cu:297` 的 `nl`、`:304` 的 `w=(nl*rec)/d2`）逐面求辐照度。

配合此前的颜色轮换实验（换材质颜色→光斑跟着换），三重独立性证据链闭合：
**颜色来自材质、强度来自面积、方向来自法线 —— 是材质面在照亮其他表面，不是点光源。**

产物：`docs/shots/emissive_proof_{area_full,area_quarter,normal_vertical}.bmp`
