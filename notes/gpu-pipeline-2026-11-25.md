# D3D12 管线升级：阴影 / HDR / Bloom / 天空（2026-11-25）

承接 `win32-3d-gpu-2026-11-25.md`。上一轮只做到"能出图"：单 pass 直写
backbuffer、只有一个方向光、没有阴影、没有后处理。用户的反馈是
**"还远远达不到 3A 效果"** —— 这一轮把渲染结构整个换掉。

## 改成了什么

| 能力 | 之前 | 现在 |
|---|---|---|
| 帧结构 | 一次 `gpu.mesh()` 立刻画掉（即时模式） | `mesh()` 只**记批次**，`end()` 统一提交 6 个 pass |
| 阴影 | 无 | 2048² 深度图 + 3×3 PCF + 法线偏移，光锥按本帧世界包围盒自动拟合 |
| 颜色空间 | 颜色直接写 backbuffer | 场景渲到 `R16G16B16A16_FLOAT`，sRGB 解码 → 线性光照 → ACES → gamma |
| 高光 | 纯 Lambert | Blinn-Phong + 菲涅尔边缘光，材质位（粗糙度/强度）走顶点 `[9]` 的高 16 位 |
| 天空 | 清屏色 | 全屏三角形反投影出射线：地平线亮、天顶暗、太阳盘 + 大气辉光 |
| Bloom | 无 | 1/4 与 1/8 两级亮度提取 + 可分离高斯，合成时按权重叠加 |
| 抗锯齿 | 无 | 合成 pass 里做 FXAA-lite（亮度梯度定方向 + 沿边混合） |
| 暗角 / 颗粒 | 样例自己叠 2D 半透明块 | 合成 pass 内置，样例那层减到 1/3 |
| HUD | 与场景同一条 pass | 合成**之后**单独 pass 直写 backbuffer，不过色调映射 |

新 API：`gpu.grade(exposure, bloom, grain)`（传 -1 表示保持原值）。
调试开关：`SEED_GPU_NOSHADOW` / `SEED_GPU_NOBLOOM` / `SEED_GPU_EXPOSURE` /
`SEED_GPU_SUN` / `SEED_GPU_AMB`。

## 六个坑（都是"画面全错"级别）

1. **全屏三角形的 uv 上下反了** —— 这是用户问"为什么反转了"的直接答案。
   `o.pos = p * 2 - 1` 让 `uv.y = 0` 落在**屏幕底边**，而纹理行 0 是**顶行**，
   于是合成 pass 把整幅场景读反了。HUD 是直接写 backbuffer 的，方向不受影响，
   所以只有场景翻、HUD 正常 —— 看起来就像"世界被翻了个个儿"。
   正确写法：`o.pos = float4(p.x * 2 - 1, 1 - p.y * 2, 0, 1)`，`uv = p`。
   同时天空 pass 的 `ndc` 也得跟着改成 `float2(uv.x * 2 - 1, 1 - uv.y * 2)`。

2. **根参数 2（阴影图 SRV）从来没绑过**。`SampleCmp` 读未绑定描述符返回 0，
   所有像素都判成"没遮挡"—— 阴影 pass 白画。画面上完全看不出"没绑"，
   只表现为"阴影怎么调都不出来"。必须在场景 pass 里 `SetGraphicsRootDescriptorTable(2, srvGpu[4])`。

3. **常量缓冲被后处理串改**。合成 pass 把 `misc[0..1]` 借去存纹素尺寸，
   而 `misc` 原本存的是"阴影图步长 / 世界纹素"。CB 是每帧复用的，
   下一帧的阴影采样就拿到 `1/1920` 当步长、法线偏移几乎为 0 → 满屏自阴影。
   修法：`end()` 里每帧显式重建 `misc`，并给每个 pass 独立的 CB 槽位（每帧 9 份 × 512B）。

4. **SRV 堆建在 `create_targets` 之后**。场景靶和 bloom 靶要在 `create_targets`
   里建 SRV，而堆还没创建 → 空句柄 → 启动即崩。把堆的创建提到 `create_shadow` /
   `create_swap` 之前。

5. **`SampleCmpLevelZero` 要求 `SamplerComparisonState`**，写成 `SamplerState`
   编译期就报 `no matching 3 parameter intrinsic`。

6. **不做 sRGB 解码就整幅发灰**。颜色原本是按"直接写 backbuffer"调的，
   加上 ACES + gamma 相于把中间调整体抬亮一档，明暗全糊在一起（实测天空/地面/受光面
   全是 100±10）。必须：albedo / 自发光 / 天空 / **雾色** 全部 `pow(c, 2.2)` 进线性域，
   合成时再 `pow(1/2.2)` 出来。雾色尤其容易漏 —— 它比地表还亮时会把远景糊成一片。

另外两处顺带修正：
- 环境光不能和主光同量级。原来 `pow(amb,2.2) * 2.2` 让所有朝向一样亮，阴影等于没有；
  改成 `* 0.55`，并让环境光随阴影衰减（`ambient *= 0.5 + 0.5*shadow`），物体才"坐"在地上。
- 阴影光锥半径封顶 80。地表平面 400×400 会把包围盒撑到 283，2048 图 → 纹素 0.3 米，
  阴影边缘全是锯齿块。

## 场景侧

`examples/clc/win32_3d_game.seed`：
- 远景天际线 18 座塔（`seedCity` 末尾），填满原本空荡的地平线；
- 窗户灯带 `winBand()`：按方块坐标散列决定亮不亮，约 1/3 密度；
- 灯柱拆成"暗金属杆 + 自发光灯头"，整根发光会过曝成白棍；
- 机位拉近到 `camDist 28 / pitch 0.52 / fov 50`，从"俯视沙盘"变成"街面视角"。

## 出图

同一份 exe，`SEED_RENDER_W/H` 换分辨率，回读 backbuffer：

```
SEED_RENDER_W=3840 SEED_RENDER_H=2160 SEED_GPU_DUMP_BMP=x.bmp SEED_GPU_DUMP_FRAME=6 ./game.exe
```

- `docs/shots/3d_game_1080p.png` / `1440p` / `2160p` —— 新管线
- `docs/shots/3d_game_pre_pipeline_1080p.png` 等 —— 旧管线（只有方向光，无阴影无后处理）

## 回滚

- 新增/改动集中在 `tools/clc/sl_gpu_rt.c` 与 `examples/clc/win32_3d_game.seed`；
  `git checkout -- tools/clc/sl_gpu_rt.c examples/clc/win32_3d_game.seed` 即回到单 pass 版本。
- `src/cli.ts` 的 `gpu.grade` 是纯增量；不调用时行为与之前一致。
- 旧的 `gpu.*` 调用序列（begin/camera/light/fog/tex/bind/blend/mesh/end）语义不变，
  只是 `mesh` 从"立刻画"变成"排队到 end"——调用方不用改。
