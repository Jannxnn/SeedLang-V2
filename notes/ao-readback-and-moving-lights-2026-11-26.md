# AO 回读链路改造 + 移动发光球（2026-11-26）

## 结论

上一轮把 AO 贴图封顶到 960×540 后，回读仍是全分辨率深度（4K 下 3.55ms）。
这一轮把 **AO 深度预通道直接按 AO 分辨率渲染**，回读天然就是半分辨率，
不再需要全分辨率 memcpy + CPU 逐点降采样：

- 1080p 回读段 **1.38ms → 0.32ms**；4K **3.55ms → 0.36ms**。
- 4K 黑暗大厅帧率 **132 → 137 fps**（全特效 + radiosity），大场景同量级。
- 出图 A/B：1080p / 4K `changedPct=0`、`avgAbsSum=0`，仅 HUD 数字差。

新增 `SEED_GPU_AO_INTERVAL=N`（默认 1）：隔帧 AO 时整条深度预通道 + 回读 +
CUDA 都跳过，4K再省约 12 fps；偶数帧出图与逐帧版 `changedPct=0`。

场景新增 3 颗移动发光球，用新顶点标记 **flags=3**（世界空间 + HDR 自发光 +
bloom，但不进 radiosity 烘焙/包围盒）。球每帧动，静态 radiosity 缓存仍命中，
帧率与无球版完全相同（1080p 148 / 4K 137 fps）。

## 关键设计：flags=3 动态发光体

原有 flags 语义：0=受光世界空间，1=不受光世界空间，2=NDC 直通（HUD）。
flags=3 是新语义：世界空间、正常 ACES/光照/bloom，但 `flags < 1.5` 的
四种收集（lmTris / emTris / radRecv / 包围盒）全部排除它。

改动只在 `tools/clc/sl_gpu_rt.c` 三处：
1. `VSMain` / `PSMain` 的 NDC 判断 `ext.z > 1.5` → `> 1.5 && < 2.5`；
2. batch 的 `b->ndc` 判断同步改；
3. `gpu.mesh` 注释说明 flags=3。

运行时若用旧 runtime 跑 flags=3 的顶点，球会被当 HUD 画成屏幕空间贴图，
所以场景和 runtime 必须一起更新。

## 实测数据

| 配置 | 1080p | 4K |
|---|---:|---:|
| AO 全分辨率回读（上一轮） | 134 fps | 83 fps |
| AO 半分辨率回读（本轮） | 148 fps | 137 fps |
| 本轮 + `SEED_GPU_AO_INTERVAL=2` | — | 142 fps |
| 本轮 + 3 颗移动光球 | 148 fps | 137 fps |

AO 分段（`SEED_GPU_AODEBUG=1`，4K）：回读 0.36 + CUDA 3.34 + 转换 0.35 = 4.05ms
（上一轮 cap 版是 3.55 + 2.71 + 0.28 = 6.54ms）。

移动光球两帧（第 12 / 60 帧）差异 `changedPct=10.23%、avgAbsSum=8.485`，
确认球在动且光晕随之移动；截图 `docs/shots/balls_f12.png`、`balls_f60.png`、
`balls_final.png`。

## 踩坑：GPU 采样降采样方案走不通（已放弃）

最初尝试的是「保留全分辨率深度靶 → 新增全屏 pass 采样降采样到 R32_FLOAT 小靶
→ 只读小靶」。新增了 PSO / RTV / SRV，但采样始终读到 null descriptor 特征：
`tex0.SampleLevel(...).r = 0`、`.a = 1`；`.r + .a = 1`（真纹理应为 2）。
隔离测试结果：

- shader 输出常量 0.5 → 回读 0.5（说明命令、RTV、Copy、Map 链路正常）；
- 绑定已知有效的 slot 0（白色纹理）→ 读到 1.0（绑定机制正常）；
- 解绑 DSV 后转 SRV、改用 `Load` 整数坐标、换 slot 14/15/0/1 → 仍读不到深度。

未定位根因，**没有继续硬啃**：改成让深度预通道直接渲染半分辨率，从源头
消除「全分辨率深度需要降采样」这件事。结果更简单、更快、出图零差异。
这条路径的备份在 `scratch/sl_gpu_rt.before-aodepth.c`（本轮改动前的可用版本），
中间失败尝试的产物在 `scratch/aodepth*.exe`（勿当作交付版本）。

## 回滚

- runtime：`cp scratch/sl_gpu_rt.before-aodepth.c tools/clc/sl_gpu_rt.c` 回到
  「AO 封顶 + 全分辨率回读」版本；`scratch/sl_gpu_rt.before-dynball.c` 是
  加入 flags=3 之前、已含半分辨率回读的版本。
- 隔帧 AO：不设 `SEED_GPU_AO_INTERVAL` 即为默认逐帧。
- 移动光球：`cp scratch/win32_dark_hall.before-balls.seed examples/clc/win32_dark_hall.seed`。

## 复现

```bash
node dist/cli.js examples/clc/win32_dark_hall.seed --compile-c --subsystem windows \
  -o scratch/balls.c
export PATH="/c/msys64/ucrt64/bin:$PATH"
gcc -O3 -march=x86-64-v4 -flto scratch/balls.c tools/clc/sl_win32_rt.c tools/clc/sl_gpu_rt.c \
  -o scratch/balls.exe -mwindows -municode \
  -luser32 -lgdi32 -lcomdlg32 -lwinmm -ladvapi32 -lshell32 -ld3d12 -ldxgi -ld3dcompiler

SEED_GPU_PERF=1 SEED_GPU_NOVSYNC=1 SEED_RENDER_W=3840 SEED_RENDER_H=2160 \
  SEED_GPU_RAD=1 SEED_GPU_EM=1 SEED_GPU_EM_COLLECT_ONLY=1 scratch/balls.exe
SEED_GPU_AO_INTERVAL=2   # 隔帧 AO
SEED_GPU_AODEBUG=1       # 回读 / CUDA / 转换三段耗时
```

## 门禁

- `npm run verify:clc-win32-ui`：OK（distinct=684 / dark=94.2% / panel=27.5% / accent=1602）。
- 新 runtime 跑旧场景 vs 旧 runtime 跑旧场景：1080p `changedPct=0`（回归零差异）。
