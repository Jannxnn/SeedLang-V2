# 体积光 / 丁达尔效应（2026-11-26）

## 结论

在现有后处理链上加了径向散射（god rays）体积光：天花板灯板和三颗移动光球都有向四周扩散的光柱，柱子会把光柱切断，不是均匀蒙一层灰雾。

- 1080p 126 fps / 4K 90 fps（全特效 + radiosity + 动态光照 + 体积光）
- `SEED_GPU_GODRAY=0` 完全关闭，出图与改动前 `changedPct=0`
- 旧场景配新 runtime 同样零差异
- `verify:clc-win32-ui` 全过

## 做法

经典屏幕空间径向散射：从像素向光源屏幕位置步进采样亮部，沿途累积；柱子等暗物体在该方向没有亮度，光柱自然被切断。

**关键接法：不新增靶、不动 root signature。** 体积光 pass 只读 bloom L0（t1，已经是阈值提取 + 6 级上采样后的亮部），用加法混合直接写回 bloom L0 的 RTV，合成路径完全不变。顺序必须是「bloom 上采样全部完成 → 体积光加法写 L0 → L0 转 SRV → 合成」。

### 改动

`tools/clc/sl_gpu_rt.c`：

- `SL_GPU_CB_STRIDE` 512 → 1024（原结构 480 字节只剩 32 字节，放不下 godSrc[8]）。C 侧 `SlGpuCB` 与 HLSL `cbuffer CB` 同步加 `godParam` + `godSrc[8]`，字段顺序严格一致
- `PSGodRay`：4 光源 × 12 步径向累积，每像素 hash 抖动打散低分辨率亮部的规则阶梯
- `sl_gpu_god_sources()`：把 `emTris` + `dynEmit` 的面中心用 viewProj 投影到屏幕 uv，按 12×12 屏幕格聚类取能量最高的 4 格（避免灯板 94 个三角挤占光源槽）。行主序矩阵：clip.x = m[0]*x+m[1]*y+m[2]*z+m[3]，uv.y 要翻（纹理行 0 在顶部）
- 加法混合 PSO `psoGodRay`（blend=2，SL_FMT_HDR，postSig）
- `SEED_GPU_GODRAY`：强度，默认 `0.0045`，0 关闭

### 调参踩坑

1. **光源能量必须归一化**：原始 `e=rgb×面积×emis` 可达 9.5，24 步累积直接过曝到全白（avg 从 55 冲到 206）。改用 `sqrt(e)` 并把默认强度压到 0.0045
2. **散射源用 bloom L0 而不是 scene**：scene 全分辨率带宽高，4K 从 117 掉到 85 fps；换 L0 后 4K 90 fps。且 L0 已经阈值提取，散射源天然干净
3. **阈值提到 1.8**：1.0 会把被 radiosity 照亮的墙也当散射源，整面墙发灰
4. **像素抖动必需**：16 步在 1/2 分辨率亮部上会排成规则阶梯，柱子右侧出现竖条纹；hash 抖动把采样点错开，条纹变细颗粒
5. 光源数/步数从 8×24 降到 4×12 帧率几乎没变（86→90），说明瓶颈是带宽而非采样数；视觉差异也很小，保留 4×12

## 回滚

- `scratch/sl_gpu_rt.before-godray.c`
- `SEED_GPU_GODRAY=0` 可只关效果，不回滚代码

## 产物

- 截图：`docs/shots/god_4x12.png`（定稿）、`docs/shots/god0.png`（关闭对照）、`docs/shots/gs0.003.png`、`docs/shots/god_jit.png`（调参过程）

---

## 补充：真实化修正（同日晚）

第一版径向散射的截图被反馈「夸张、不现实」。根因是纯径向散射**各向同性**：
像素向光源方向步进，光源四周任意方向都能累积出光柱，于是出现三个破绽——
光球周围一圈放射状星芒、灯板**上方**也有光柱、被 radiosity 照亮的墙（亮度
1.5~2）越过阈值后叠成整体灰雾。

三处 shader 修正（`tools/clc/sl_gpu_rt.c` 的 `PSGodRay`）：

1. **方向约束**：`if (d.y < 0.005) continue;` — 只保留像素在光源下方的方向。
   灯板/空中光球的光主要向下投射，光源上方不该有光柱。
2. **距离淡入**：`fadeIn = saturate((dist - 0.02) * 16)`，`dist = length(d * (1.6,1))`。
   光要在空气中传播一段距离才散射进相机，光源表面附近几乎不可见——这条
   直接消掉球周围的星芒圈。
3. **散射源阈值**：`(mx - 1.6) * 0.9`（先试 2.5，把散射源几乎砍光，diff 从
   30 掉到 0.9；1.6 保留光柱又压住墙的灰雾）。

强度 `SEED_GPU_GODRAY` 默认 `0.014 → 0.008`（0.003/0.005 几乎不可见，
0.016 又开始夸张）。实测 1080p 125 fps / 4K 99 fps，`=0` 与改动前
`changedPct=0` 零回归，`verify:clc-win32-ui` 通过。

对照图：`docs/shots/god_old_exaggerated.png`（旧·夸张）、
`god_tame0.005.png`（过弱）、`god_tame0.008.png` / `god_tame_final.png`（定稿）、
`god_t16_0.010.png`（偏强）、`god0.png`（关闭）。

备份：`scratch/sl_gpu_rt.before-godray-tame.c`（真实化修正之前）。

---

## 后续（2026-11-28）

march 起点抖动的屏幕空间图案（光柱里的斜向交叉网纹）已单独定位并修复，
见 [`volumetric-god-ray-jitter-2026-11-28.md`](./volumetric-god-ray-jitter-2026-11-28.md)。

