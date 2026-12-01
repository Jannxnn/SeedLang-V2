# 第三方素材授权清单

本文件记录项目中引入的非本项目原创素材。项目自身代码仍适用根目录 `LICENSE`（MIT）。

## Poly Haven 纹理（CC0 1.0）

来源站点：<https://polyhaven.com/textures>
授权声明：<https://polyhaven.com/license> —— "Our assets are all licensed as CC0 ... You can use our assets for any purpose, including commercial work. You do not need to give credit or attribution."

| 素材 | 作者 | 原始文件（1k JPG） | 本地转换件 | 用途 |
|---|---|---|---|---|
| Brushed Concrete | Dario Barresi（处理）、Dimitrios Savva（摄影） | <https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/brushed_concrete/brushed_concrete_diff_1k.jpg> | `scratch/assets/brushed_concrete_diff_1k.bmp` | 黑盒四壁 albedo |
| Concrete Floor 02 | Rob Tuytel | <https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/concrete_floor_02/concrete_floor_02_diff_1k.jpg> | `scratch/assets/concrete_floor_02_diff_1k.bmp` | 地板/天花板 albedo |
| Metal Plate | Rob Tuytel | <https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/metal_plate/metal_plate_diff_1k.jpg> | `scratch/assets/metal_plate_diff_1k.bmp` | 基座/立柱 albedo |

转换方式：用 Pillow 把 1k JPG 解码后写成 24bpp BMP（引擎 `gpu.tex()` 目前只接受 24/32bpp BMP），未做调色/重绘。原始 JPG 一并保留在 `scratch/assets/` 以便核对来源。

引入日期：2026-12-01。使用范围：仅用于 `scratch/neon_textured.seed` 展示探针，不进入 `examples/clc/` 快照语料。
