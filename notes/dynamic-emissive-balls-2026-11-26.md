# 动态发光球：材质自发光照亮环境（2026-11-26）

## 结论

移动光球现在不只是「自己亮 + bloom 光晕」，而是以**材质发光面**的身份逐帧照亮墙壁、柱子和地面：球移动时周围的青 / 品红 / 琥珀色光斑跟着走。同时光晕明显收紧，球本体保留颜色而不是过曝白点。

- 1080p 128 fps、4K 119 fps（全特效 + radiosity），仍远高于 60 fps 线
- radiosity 静态缓存仍然命中：`cache=hit 0.0ms`，运动没有打穿哈希
- 旧场景配新 runtime 出图 `changedPct=0`，零回归
- `verify:clc-win32-ui` 全过

## 问题归因

之前光球用 `flags=3`（世界空间 HDR 自发光），被 GI 收集的 `flags < 1.5` 条件排除，所以它们只参与 bloom，完全不影响环境。这说明的是「光源在发光」，不是「材质在发光」。

不能简单地让 flags=3 进入静态 radiosity：球每帧移动会让 `recv+emit` 哈希变化，导致每帧重烤约 781 ms。

## 实现

### 1. 新增 flags=4「动态发光代理面」

场景 `examples/clc/win32_dark_hall.seed` 为每颗球额外提交 3 个正交双面四边形（等效各向同性球面光源，边长按面积 `4πr²` 配平）。每球 18 顶点，只有渲染球 360 顶点的 1/20。

三个 shader 通道全部裁剪 flags=4：

- `VSMain`：输出 NDC 外坐标，不渲染
- `VSShadow`：不投阴影
- `VSDepth`：不进 AO 深度预通道

### 2. 独立的动态辐照度烘焙

`tools/clc/sl_gpu_rt.c`：

- `sl_gpu_mesh` 把 flags=4 且 emis 达阈值的面收进 `g.dynEmit`（格式与 `emTris` 相同的 9 float/面，中心 + 法线 + 线性 rgb×面积×emis）
- 每帧 `end()` 中静态 radiosity 缓存命中/重烤之后，调用 `slm_rad_bake(..., bounce=0, ...)` 单独烘一份 `g.dynOut`
- 遮挡传 `occN=0`：球悬在房间中央，遮挡影响很小，省去 BVH 重建约 3.5 ms
- 写回顶点时 `irr = 静态辐照度 + g.dynOut × g_dynStrength`

静态缓存完全不受影响：球动只改 `dynEmitN` 这一份，静态哈希只看 `flags < 1.5` 的几何。

`SEED_GPU_DYN_STRENGTH` 可调，`0` 退回「只有静态光照」，`2.5` 是默认值（让光斑一眼可见）。

### 3. 光晕收紧

- `gpu.grade` 的 bloom 强度 `0.28 → 0.17`
- 球本体 emis `170 → 110`（保留青/品红/琥珀色，不再过曝成白点）
- 代理面 emis 仍为 `150`（照明能量独立，不受球本体视觉亮度影响）

## 实测

| 配置 | 1080p | 4K |
|---|---:|---:|
| 改前（flags=3，只 bloom） | 155 fps | 120 fps |
| 改后（动态辐照度全开） | 128 fps | 119 fps |

出图 A/B（同帧、同机位，1920x1080）：

- 动态照明关 vs 开（frame 12）：`changedPct=29.97`，`avgAbsSum=5.079`，`maxAbsSum=33`
- 强度 1.0 vs 2.5（frame 12）：`changedPct=50.07`，`avgAbsSum=7.302`，最大差 38
- 同一配置 frame 12 vs frame 60：光球位置明显变化，彩色光斑跟着移动

## 回滚

- runtime：`scratch/sl_gpu_rt.before-dynli.c`
- 场景：`scratch/win32_dark_hall.before-dynli.seed`
- 关闭动态照明：`SEED_GPU_DYN_STRENGTH=0`（不需要回滚代码）

## 产物

- 截图：`docs/shots/dyn_final.png`、`docs/shots/dyn0_f12.png`、`docs/shots/dyn1_f12.png`、`docs/shots/dyn25_f12.png`
- 笔记：本文件
