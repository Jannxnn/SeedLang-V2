# AO 分辨率封顶：4K 从 61 → 83 fps（2026-11-26）

## 结论

CUDA SSAO 的代价按 `aoW*aoH` 线性涨，而 AO 本身是低频遮蔽信号。把 AO 内部分辨率
封顶到 960×540（1080p 的半分辨率）后：

- **1080p 及以下行为逐字节不变**（aoW 本来就 ≤960），出图 A/B `changedPct=0`。
- **4K 帧率 +36%～40%**：黑暗大厅 61→83 fps，大场景 68→95 fps。
- 4K 出图 A/B `avgAbsSum=0`，只有 HUD 数字差异（maxAbsSum=20），AO 软化肉眼不可见。

这是回答「大场景怎么保持 60 fps」的第一项落地优化：**低频后处理不要跟着显示分辨率线性放大**。

## 实测数据（RTX 3080，`SEED_GPU_NOVSYNC=1`，取稳态 10 段中位数）

| 场景 | 配置 | 1280×720 | 1920×1080 | 2560×1440 | 3840×2160 |
|---|---|---:|---:|---:|---:|
| dark_hall | RAD+EM，旧 | 177 | 134 | 105 | 61 |
| dark_hall | RAD+EM，AO cap | — | 134 | — | **83** |
| 3d_game | 旧 | 262 | 175 | — | 68 |
| 3d_game | AO cap | — | 171 | — | **95** |
| dark_hall | RAD+EM，AO=0（上界） | — | 249 | — | 190 |

AO 分段（`SEED_GPU_AODEBUG=1`，ms/帧）：

| 分辨率 | 回读+map | CUDA kernel | 转换+上传 | 合计 |
|---|---:|---:|---:|---:|
| 1080p（AO 960×540） | 1.38 | 2.95 | 0.29 | 4.63 |
| 4K 旧（AO 1920×1080） | 4.47 | 5.40 | 1.12 | 11.00 |
| 4K cap（AO 960×540） | 3.55 | 2.71 | 0.28 | 6.54 |

注意回读仍走全分辨率深度，所以降幅不是满 4 倍；这是下一步可优化点（GPU 侧深度降采样
后只读半分辨率靶，预计再省 2～3 ms）。

## 改动

`tools/clc/sl_gpu_rt.c`：

1. AO 贴图尺寸计算处新增封顶（默认 960，`SEED_GPU_AO_MAXW` 可覆盖，
   `=0` 恢复老的「永远半分辨率」行为）；按宽度比例缩放高度。
2. 主机侧深度降采样循环的步进从固定 `2` 改为 `g.fbW / g.aoW`。
3. `g_aoFrame(..., step, ...)` 传同样的步进值 —— CUDA 侧 `SaoArgs.step`
   本来就支持任意倍率（`view_pos` 里 `((x+0.5)*step)*2/fw-1`），无需改 DLL。

备份：`scratch/sl_gpu_rt.before-aocap.c`（改动前原文件）。

## 复现

```bash
# 重新编译 runtime 到任意 Win32 GPU 样例
node dist/cli.js examples/clc/win32_dark_hall.seed --compile-c --subsystem windows \
  -o scratch/aocap.c
export PATH="/c/msys64/ucrt64/bin:$PATH"
gcc -O3 -march=x86-64-v4 -flto scratch/aocap.c tools/clc/sl_win32_rt.c tools/clc/sl_gpu_rt.c \
  -o scratch/aocap.exe -mwindows -municode \
  -luser32 -lgdi32 -lcomdlg32 -lwinmm -ladvapi32 -lshell32 -ld3d12 -ldxgi -ld3dcompiler

# 帧率 / 分段
SEED_GPU_PERF=1 SEED_GPU_NOVSYNC=1 SEED_RENDER_W=3840 SEED_RENDER_H=2160 \
  SEED_GPU_RAD=1 SEED_GPU_EM=1 SEED_GPU_EM_COLLECT_ONLY=1 scratch/aocap.exe
SEED_GPU_AODEBUG=1 SEED_GPU_NOVSYNC=1 SEED_RENDER_W=3840 SEED_RENDER_H=2160 scratch/aocap.exe

# 出图对账（同帧号）
SEED_GPU_DUMP_BMP=scratch/ao_old.bmp SEED_GPU_DUMP_FRAME=12 SEED_RENDER_W=1920 SEED_RENDER_H=1080 \
  SEED_GPU_RAD=1 SEED_GPU_EM=1 SEED_GPU_EM_COLLECT_ONLY=1 scratch/win32_dark_hall.exe
SEED_GPU_DUMP_BMP=scratch/ao_new.bmp SEED_GPU_DUMP_FRAME=12 SEED_RENDER_W=1920 SEED_RENDER_H=1080 \
  SEED_GPU_RAD=1 SEED_GPU_EM=1 SEED_GPU_EM_COLLECT_ONLY=1 scratch/aocap.exe
node scratch/bmpstat.js scratch/ao_old.bmp scratch/ao_new.bmp
```

## 回滚

`cp scratch/sl_gpu_rt.before-aocap.c tools/clc/sl_gpu_rt.c` 后重编。
或运行时 `SEED_GPU_AO_MAXW=0` 即可恢复旧行为，无需改代码。

## 下一步（尚未做）

- GPU 侧把全分辨率深度降采样成半分辨率 R16 靶，READBACK 只读半分辨率 → 回读从 3.55 ms 降到约 1 ms。
- AO 隔帧更新（相机静止时整帧跳过）：再省一半 AO 成本，代价是动态物体阴影滞后 1 帧。
- 两者都属于「可伸缩档位」，不影响默认画质路径。
