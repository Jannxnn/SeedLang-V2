# 自发光物体提供光照：霓虹灯布置（2026-11-25）

## 结论

在 `win32_3d_game.seed` 里用 `emis=255` 画出的灯管，现在会自动成为点光源照亮周围
（青 / 品红 / 黄 / 紫四座灯柱 + 塔基绿环）。默认开启，`SEED_GPU_NEON=0` 关闭。
1080p 第 60 帧 A/B：差异像素 **35.41%**、平均通道差 **+30.074**、最大差 245。

## 实现

- 运行时新增独立 `cbuffer NeonCB : register(b1)`：16 盏 × 2 个 float4
  （`pos.xyz + radius`、`linear rgb + power`），root signature `rp[5]` 为 root CBV。
- `sl_gpu_mesh()` 解码顶点时，把 `emis >= 0.78` 且世界空间的顶点按 **4m 网格**
  聚类（`g_neonC[128]`）；`sl_gpu_neon_upload()` 按 `emis × 颜色和` 排序取前 16 盏，
  颜色按最大通道归一化、强度单独放 w。
- `PSMain` 里累加点光：`albedo × nc.rgb × power × att² × saturate(dd/2.5) × ndl`，
  发光面自己乘 `(1 - emis×0.85)` 不吃光，避免自激励成死白。

## 黑屏 BUG（用户报「黑屏了」）

**根因**：一开始把 b1 绑定放在公共函数 `sl_gpu_cb_bind()` 里。这个函数也被后处理
pass 复用，而那里激活的是只有 2 个参数的 `postSig`；在它下面绑 5 号根参数属于越界，
直接把 D3D12 设备搞掉 → 窗口黑屏。

**修法**：绑定拆成独立的 `sl_gpu_neon_bind()`，只在 `g.rootSig` 激活的场景 pass 和
HUD pass 调用；`sl_gpu_neon_upload()` 只负责写数据。

另一个早期问题：写完上传函数忘了在场景 pass 调用，b1 一直是空的，A/B 无差异。
调试开关 `SEED_GPU_NEONDEBUG=1` 会打印聚类数、选中数和前几盏灯的位置。

## 聚类粒度

2m 网格会把一根灯柱的灯管切成 4~6 个簇，16 个名额全被第一根柱子吃掉；
改 4m 后得到 21 个簇，前几盏正好是四座灯柱 + 塔基，符合预期。

## 强度参数的怪现象（未完全解决）

`SEED_GPU_NEON_POWER` 从 **0.005 到 1.20**，出图像素几乎完全一致（平均差都在
+30.06~30.08，差异 35.40~35.41%）；只有设成 **100** 时整屏才明显变亮
（98.2% 像素、平均 +95）。C 侧调试打印确认传入值正确（debug 里确实显示 0.005 等），
所以不是环境变量没生效。推测是既有 ACES + bloom 把这一点区间的地面全部推到饱和。

**因此不要误以为 power 在 0.1~1.2 之间能调出"柔和"档**——要做到更柔和需要改
距离衰减或全局 bloom 参数，那会影响所有既有画面，本轮没有动。候选图
`docs/shots/3d_game_neon_power_0_10.png` / `_0_35.png` / `_1_20.png` 已留档供核对。

## 回滚

- `SEED_GPU_NEON=0`：不做任何代码改动退回旧画面。
- 改动前备份：`scratch/sl_gpu_rt.before-neon.c`、`scratch/win32_3d_game.before-neon.seed`。
- 本次全部是新增（b1、聚类、灯光几何），没有删改 AO / 光照贴图 / 后处理路径。

## 门禁

测试套件全过；三引擎 296 match；`verify:clc-win32-ui` OK；重建 `gpu_texprobe`
后逐像素对账最大差 0 / 0 个像素。快照未写入基线。
