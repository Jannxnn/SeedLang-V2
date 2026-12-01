# 画面「像素差 / 糊 / 不细腻」的四个独立成因（2026-11-25）

## 结论先行

用户反馈「看着整体像素好差，看着很糊的样子，一点都不细腻」。

这不是一个问题，是四个，各自独立，必须分开修：

| # | 成因 | 症状 | 修法 |
|---|---|---|---|
| 1 | FXAA 参数全过大 | **糊**（全屏选择性中值模糊） | 阈值 0.06→0.16、半径 1.35→0.55、权重上限 1.0→0.5，另补 5 点拉普拉斯锐化 |
| 2 | 零 MSAA | **锯齿**（几何边缘硬台阶） | 场景靶/深度靶 4x MSAA + resolve 到 1x |
| 3 | 纹理只有 1 级 mip | **像素噪点 / 摩尔纹**（地面远处） | 生成完整 mip 链 + 各向异性 8x |
| 4 | 阴影 2048² 覆盖 400m | 阴影边缘阶梯 | **本轮未改**，留后续 |

前两条叠加才叫"既糊又锯齿"—— 这是最差的组合，也是最容易被误判成"分辨率不够"的组合。

## 关键判断：方向错了比参数错了更贵

原 FXAA 不是"参数没调好"，是**它做的事本身不对**：

```hlsl
float3 blur = (Fetch(uv + dir) + Fetch(uv - dir)) * 0.5;
c = lerp(c, blur, saturate(contrast * 6.0));
```

`dir` 沿**梯度方向**（垂直边缘），`contrast > 0.167` 时权重到 1.0 —— 等于把边缘两侧
两三个像素平均后**完全替换**原像素。这能降低"锯齿感"，代价是抹掉一切高频。

真正的抗锯齿应该在光栅化阶段拿覆盖率（MSAA），或者在边缘像素上沿**切线**方向
做受限混合（FXAA 原版）。事后全屏模糊是伪解。

## 改动要点

### MSAA 与多 pass 的接缝

- 只有画进 `sceneMs` 的三个 PSO 用 `SampleDesc.Count = g_msaa`：
  `pso / psoBlend / psoSky`。其余（阴影图、bloom、合成、NDC-HUD）**必须**是 1。
- 深度靶采样数必须与颜色靶一致，DSV 维度用 `D3D12_DSV_DIMENSION_TEXTURE2DMS`
  （MinGW 里没有 `..._MSAA` 这个名字，写错会 `undeclared`）。
- MSAA 靶**不能直接 `Sample`**，必须 `ResolveSubresource` 到 1x。
  所以原来的 `g.scene` 从"渲染靶"变成"解析目标 + SRV 源"，下游一行没改。
- 启动时 `CheckFeatureSupport(MULTISAMPLE_QUALITY_LEVELS)` 逐级降级，
  避免在虚拟显卡上直接崩。

### mip 链为什么值钱

地面 UV = 世界坐标 × 1/4，400m 地面 = 100 次平铺；纹理 64×64 → 16 纹素/米。
远处一个屏幕像素覆盖几十个纹素，没有 mip 就只能点采样。不是"画质不够"，是**采样定律**。

`GetCopyableFootprints` 一次要 14 级的 footprint，逐级 `CopyTextureRegion`，
比逐级建资源简单，也比自己算 RowPitch 可靠。

各向异性 8x 是必须的：地面是极掠射角，各向同性 mip 按最长边选级，
横向细节会被过度模糊成一片灰。

### 锐化要跟对比度挂钩

```hlsl
c += lap * 0.14 * saturate(contrast * 5.0);
```

平坦区 `contrast` 小 → 不加锐。否则只会把胶片颗粒（0.008）放大成可见噪点。
这点很关键：无脑锐化会让"糊"变成"脏"。

## 量化（1080p，同机位同帧）

| 版本 | 平均梯度 | 强边缘占比 |
|---|---|---|
| 旧 | 6.981 | 1.15% |
| 新 FXAA | 7.783 | 1.80% |
| 新 FXAA + MSAA4x | 7.598 | 1.71% |

MSAA 档梯度略低于纯 FXAA 是**预期**：真实覆盖率把台阶换成 2–3 级渐变，
局部梯度降一点，但边缘位置准确、不模糊整块。**不要因为这个数字就以为 MSAA 更糊。**

## 一个没复现的 bug（不掩盖）

第一次跑 MSAA 版本时，右下角有约 84×82 px 的白色梯形。后续 29 次同参数运行
（MSAA=1 十次、MSAA=4 十次、早期九次）**均未复现**。

已加防御：`sceneMs` 创建时带 `D3D12_CLEAR_VALUE`，即使解析边缘有遗漏也读到清屏色。
**根因未确认。** 记录在此，若再次出现优先查 HUD 的 NDC 批次与 RTV 槽位。

## 复现命令

```bash
# 新管线
SEED_WIN32_W=1920 SEED_WIN32_H=1080 SEED_RENDER_W=1920 SEED_RENDER_H=1080 \
SEED_GPU_MSAA=4 SEED_GPU_DUMP_BMP=out.bmp SEED_GPU_DUMP_FRAME=16 ./game.exe

# A/B 关掉 MSAA
SEED_GPU_MSAA=1 ...
```

## 回滚

`git checkout tools/clc/sl_gpu_rt.c` 一处。`SEED_GPU_MSAA=1` 可单独关 MSAA。
`tools/png2bmp.py` 是独立新文件，删掉不影响任何现有路径。
