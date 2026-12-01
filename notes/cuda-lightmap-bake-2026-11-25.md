# 路线 B：CUDA 烘焙光照贴图 → D3D12 第二光源

日期：2026-11-25

## 结论

路线 B 已完成。跟路线 A（每帧 SSAO）不同，B 是**一次性烘焙**：CUDA 直接对场景三角形求交，
把「第二光源的可见性」烘进一张 world-space 的 R16_FLOAT 贴图；D3D12 在场景 pass
采样这张贴图，作为一盏独立冷色补光的主光之外第二光源。默认关闭，
设 `SEED_GPU_LM=1` 开启。

## 与 A 的关键区别

| | A：SSAO | B：烘焙光照贴图 |
|---|---|---|
| 输入 | 每帧 1x 深度回读 | 首帧的三角形主机副本 |
| CUDA 频率 | 每帧 | 一次（可 `SEED_GPU_LM_REFRESH=N` 重烘） |
| 结果 | 屏幕空间遮蔽 | world-space 可见性贴图 |
| 采样坐标 | 屏幕 uv | 世界 xz → uv |
| 光源 | 无（乘现有光照） | 独立方向 + 独立颜色 |

## 链路

```
sl_gpu_mesh() 解码顶点时留一份世界空间三角形主机副本（仅烘焙帧）
  → seed_lightmap.dll 的 slm_bake()：Möller-Trumbore 光线/三角形求交
  → 5 tap 可分离模糊 → float 可见性 → sl_f2h → UPLOAD 堆
  → CopyTextureRegion → R16_FLOAT SRV(t4)
  → PSMain 按世界 xz 采样 → 冷色第二光源
```

第二光源方向默认指向 `(-0.55, 0.72, -0.42)`，与主光 `(0.72, 0.62, 0.20)` 不同，
所以两个光源投下的影子方向不同——这不是给主光补阴影，是真正独立的第二盏灯。

## 实测

- 场景三角形 8628 个，256x256 光照贴图，CUDA 烘焙 **141 ms**（含 PCIe 来回拷贝，首帧一次）。
- 可见性 min=0.00 max=1.00 avg=0.997。
- 1920x1080 第 60 帧，同一个 exe、同一确定性动画：
  有差异像素 85.90%，平均通道差 +11.296，最大差 148。
  差异图里能看到灯柱和建筑在地面上投出与主光方向不同的影子。
- 240 帧计时：LM 关 46.9 fps，LM 开 48.6 fps（测量噪声范围内；
  烘焙开销已包含在 240 秒内，后续每帧只多一次贴图采样）。

## 三个坑

1. **冒烟测试的墙与射线共面**。最初把墙放在 z=0 平面、射线方向 dz=0，
   整条射线躺在墙平面内，Möller-Trumbore 行列式为 0，怎么测都是全亮。
   换成垂直于光方向的墙后才出现预期阴影带。
2. **粗剔除把长影裁掉**。按三角形 XZ 包围盒 ±2 米剔除，5 米高墙投出的
   长影被误剔。改为按三角形高度乘水平/垂直方向比动态计算 reach。
3. **每帧复制三角形拖慢 14 fps**。最初只要 `SEED_GPU_LM=1`，每帧都拷贝
   8628 个三角形的 9 个 float，帧率从 48.7 掉到 34.7。改成只在即将烘焙的帧收集，
   帧率恢复到 48.6。
4. **XZ 平面贴图不能直接用在竖面**。建筑立面按地面可见性采样会出现自遮挡条纹；
   在着色器里乘 `saturate((n.y-0.15)*2.5)`，只让朝上的表面吃这盏光，条纹消失。

## 复现

```bash
# CUDA DLL（MinGW exe 不能和 MSVC obj 混链，只能走 DLL C ABI）
./scratch/build-cuda.sh -O3 -arch=sm_86 --shared \
  -o tools/clc/seed_lightmap.dll tools/clc/seed_lightmap.cu
cp tools/clc/seed_lightmap.dll scratch/

# 宿主
node dist/cli.js examples/clc/win32_3d_game.seed --compile-c --subsystem windows \
  -o scratch/win32_3d_game.c

# A/B（SEED_AUTO_FIXEDMS 让动画随帧号走，两图才能对齐）
SEED_RENDER_W=1920 SEED_RENDER_H=1080 SEED_AUTO=1 SEED_AUTO_FIXEDMS=16 \
SEED_GPU_LM=1 SEED_GPU_DUMP_BMP=scratch/on.bmp SEED_GPU_DUMP_FRAME=60 \
  scratch/win32_3d_game.exe
SEED_RENDER_W=1920 SEED_RENDER_H=1080 SEED_AUTO=1 SEED_AUTO_FIXEDMS=16 \
SEED_GPU_DUMP_BMP=scratch/off.bmp SEED_GPU_DUMP_FRAME=60 \
  scratch/win32_3d_game.exe
```

## 开关

| 变量 | 作用 |
|---|---|
| `SEED_GPU_LM=1` | 启用整条烘焙链路（默认 0） |
| `SEED_GPU_LM_RES` | 贴图分辨率，默认 256，范围 32..1024 |
| `SEED_GPU_LM_STRENGTH` | 第二光源强度，默认 0.8 |
| `SEED_GPU_LM_DIR=x,y,z` | 指向第二光源的方向 |
| `SEED_GPU_LM_REFRESH=N` | 每 N 帧重烘（静态场景不需要） |
| `SEED_GPU_LMDEBUG=1` | 打印三角形数、耗时和可见性统计 |
| `SEED_GPU_LMDUMP=<pgm>` | 导出烘焙结果 |

## 回滚

不设 `SEED_GPU_LM` 时行为与 B 之前完全一致；`seed_lightmap.dll` 不存在时也会自动关闭。
所有改动都是新增：CB 尾部三个 float4、根签名 t4、SRV 12 号槽、一张贴图和一个 DLL。
没有删除或替换旧的 AO / 阴影 / 后处理路径。

## 门禁

- `node tests/test-suite.js`：全过
- `node tools/diff-engines.js --clc --jobs 4`：296 match
- `npm run verify:clc-win32-ui`：OK
- `node tools/clc-codegen-snapshot.js`：1 changed / 4 added（基线未写入）
- 用新运行时重建 `gpu_texprobe.exe` 后逐像素对账：最大差 0，0 个像素有差异
- AO 回归：差异像素 6.53%，平均差 -0.394，与修复后的基线一致

## 产物

- `tools/clc/seed_lightmap.cu`（新增）、`tools/clc/seed_lightmap.dll`
- `tools/clc/sl_gpu_rt.c`（CB、根签名、资源、采样、烘焙调度）
- `docs/shots/3d_game_lightmap_1080p.png` / `_off_1080p.png` / `_diff.png` / `_2160p.png`
- `docs/shots/3d_game_lightmap_bake_256.png`（烘焙结果本身）
