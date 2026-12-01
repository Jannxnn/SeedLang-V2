# 辉光为什么不细腻 / 场景是不是加了全局光（2026-11-26）

## 结论先行

1. **辉光确实有问题，是三个 bug 叠加**，不是审美问题：
   - 1/4 级 bloom 算完没人用：合成 pass 只取 `t2`（1/8 级），`A0` 白算一趟。
   - `A1` 最后一次写是 V pass，合成前**没转 SRV**，以 `RENDER_TARGET` 状态被采样
     （未定义行为；NVIDIA 上侥幸能读到，所以一直没炸）。
   - 亮度提取是**单点采样降采样**，1/4 与 1/8 降采样都走样，亮源边缘逐帧抖。
2. **场景里没有任何全局光**：`gpu.light(0 1 0 0 0 0)` 后三参是环境光，全 0；
   `gpu.fog(0 0 0 1000 2000)` 雾也关了。shader 里 `ambient = pow(amb.rgb,2.2)*...` 乘的是 0。
3. **但看起来像全局光，根因是 radiosity 少除了一个 π**：
   `rad_kernel` 里 `w = cosθi·cosθj / d²`，标准辐照度式是 `/(π·d²)`。
   房间被整体抬亮 3.14 倍，ACES 肩部把中高调压成一片，梯度被吃掉了。

## 量化

radiosity 强度校准前后（1280×720，bounce1，同一场景）：

| 采样点 | strength=1.0（旧） | strength=0.32（新） |
|---|---|---|
| 主灯正下地板 | 122 | 102（画面最亮） |
| 中景地板 | 128 | 72 |
| 地面前景 | 85 | 39 |
| 左前角地板 | 47 | 21 |
| 右前角地板 | 22 | 12 |
| 天花板中央 | 18 | 9 |

旧版最亮点在地板中景（128），主灯正下方反而只有 122 —— 说明画面主体不是灯的直接光，
而是各灯叠加后的均匀底色。校准后主灯正下方重新成为最亮点，角落/中央比 5.8 → 8.5。

光晕垂直剖面（主灯下缘 x=560，向下每 5px 取峰值通道）：

```
旧（单级 1/8）：147 127 107  88  71  58  47  39  32  27  24  21  20  17   半衰 ~12px
新（两级+宽模糊）：157 149 140 134 126 120 113 108 101  94  85  77  68  59   半衰 ~45px
```

光晕半衰半径 12px → 45px，衰减从"一圈白边"变成连续过渡。

## 改动

`tools/clc/sl_gpu_rt.c`

- `Fetch()`：合成两级 bloom，`b0*post.z + b1`，**叠加而非加权平均**。
  加权平均（`b0*z + b1*(1-z)`）会把远场能量分走一半，光晕反而缩小一半。
- `PSBright()`：4-tap box 降采样（偏移半个目标纹素），消除降采样走样。
- 合成前补 `A1 → PIXEL_SHADER_RESOURCE` barrier。
- `SL_GPU_CB_PASS` 9 → 12：合成用 7、HUD 用 8，宽模糊用 9/10。
- 1/8 级再跑一遍 H/V，采样间距 ×2.5（直接乘在 `dir` 上，shader 不用改）。
- 新增 `SEED_GPU_BLOOM_MIX`（近场权重，默认 0.45，0=只有远场）。
- 新增 `SEED_GPU_RAD_STRENGTH`（radiosity 总倍率，**默认 0.32**）。
- `post[2]` 从废弃的 `frameNo*0.016` 改为 bloom 近场权重。

`examples/clc/win32_dark_hall.seed`

- `lampDown` 改 3×3 细分 + 四角异色顶点（`quad4c`），边缘亮度 0.92（几乎均匀）。
- `gpu.grade` 曝光 1.7 → 2.6（补偿 radiosity 校准后的整体变暗）。

## 踩到的坑

1. **给灯板加 0.70 暗角是错的**。顶点色是 sRGB，shader 里 `pow(2.2)` 才变线性，
   0.70 的色值只剩 0.45 的线性亮度 → bloom 提取量从 0.72 掉到 0.37 →
   光晕整圈消失（剖面 147→46）。平板灯是均匀漫射体，暗角不符合物理。
   只留 0.92 的极轻衰减消掉"纯平色块"的死板。
2. **`SEED_GPU_EM_STRENGTH` 在 `EM_COLLECT_ONLY` 下不生效**（它只作用于 XZ 贴图那一路），
   拿它当亮度旋钮会得到逐像素相同的两张图。
3. 天花板吃不到贴装灯：`rad_kernel` 有 `dist < 0.2 && q[9] <= 0` 的近距离剔除，
   而灯板贴在天花板下 6cm。这是**有意保留**的——真实吸顶灯背面不发光，
   天花板就该只有反弹光。若将来做吊灯/灯槽，把灯往下移即可，不要动这条规则。

## 回退

```bash
# 旧亮度基准（2026-11-25 那批对比图）
SEED_GPU_RAD_STRENGTH=1 ...
# 旧的单级 1/8 bloom
SEED_GPU_BLOOM_MIX=0 ...
# 旧的灯板（纯色 1 quad）
cp scratch/win32_dark_hall.before-lampgrad.seed examples/clc/win32_dark_hall.seed
# 旧的运行时
cp scratch/sl_gpu_rt.before-bloom2.c tools/clc/sl_gpu_rt.c
```

## 产物

- `docs/shots/bloom_fix_compare.png`（旧 / 新 b1 / 新 b2 三联）
- `docs/shots/final_f1.png`、`docs/shots/final_f2.png`
- `docs/shots/rad_s100.png`（strength=1 对照）、`docs/shots/rad_spi.png`（1/π 校准）
