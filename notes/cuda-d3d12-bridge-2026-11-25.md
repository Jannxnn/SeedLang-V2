# CUDA → D3D12 纹理通路验证（2026-11-25）

## 结论

**CUDA 算的图，D3D12 当纹理采样回来，8-bit 数值一个 bit 都没变。**

| | |
|---|---|
| 尺寸 | 512×512（262144 像素 / 786432 通道值） |
| 最大差 | **0** |
| 平均差 | **0.000000** |
| 有差异像素 | **0（0.0000%）** |

没做 CUDA/D3D12 interop，走文件搬运：CUDA kernel → PPM → BMP → `gpu.tex()` →
采样 → backbuffer → `SEED_GPU_DUMP_BMP` → 逐像素比。

## 为什么能零误差

不是运气，是结构原因：**`flags=2`（NDC 直通）的批次在合成 pass 之后直接画到
backbuffer**，绕过 ACES / gamma / bloom / 暗角 / 颗粒。所以这条路径天然无损。

反过来说：**这条办法验不了世界空间几何**（必经 ACES + 透视插值），那边只能看
视觉。`gpu_texpanel.seed` 就是干这个的。

## 三个新坑

### 1. CLC 的 `/` 是浮点除法

```seed
tpMx = x - (x / 32) * 32      // 恒等于 0
if tpMx == 0 { tpV = 255.0 }  // 每个像素都命中，整幅图刷白
```

`x/32` 是 double，乘回 32 精确还原 `x`，所以差值恒 0。整数取余必须用 `%`
（生成 `sl_mod_i64`）。这类 bug 不报错，只让条件恒真。

### 2. CUDA 后端要求至少一个模块级数组

```
CLC CUDA: 没找到任何模块级数组（SlArray*），当前只支持"常量表 + 标量"的程序
```

纯标量种子直接被拒。加一张有用的常量表即可（这里是 8 档色阶值）。

### 3. GPU 顶点颜色低字节是 R，和软光栅的 `ci()` 相反

```c
o->r = c & 0xFF;  o->g = (c>>8)&0xFF;  o->b = (c>>16)&0xFF;
```

- GPU（`sl_gpu_rt.c`）：`ci(r,g,b) = -16777216 + b*65536 + g*256 + r`（低字节 r）
- 软光栅（`sl_win32_rt.c`，§40）：`0xAARRGGBB`（低字节 b）

两套都叫 `ci`，写混不报错，只红蓝互换。

## 未决

`PSComposite` 里加过一条 probe 旁路（跳过 ACES 直接搬 scene），采样回来是**全白**。
用常量品红替换返回值能整屏变品红 → 分支确实执行了，问题在 `tex0` 那一侧。已回退，
没继续追。`SEED_GPU_TEXPROBE` 现在只旁路光照，不旁路调色。

## 产物

| 文件 | 作用 |
|---|---|
| `examples/clc/cuda_tex_probe.seed` | 生成 512×512 灰度靶（渐变+网格+色阶+黑白块） |
| `examples/clc/gpu_texprobe.seed` | NDC 全屏四边形，逐像素对账用 |
| `examples/clc/gpu_texpanel.seed` | 世界空间面板，看透视/光照/雾 |
| `tools/ppm2bmp.py` | PPM ↔ BMP，纯标准库 |
| `tools/texprobe-diff.py` | 逐像素对账，退出码即结论 |
| `docs/shots/cuda_tex.png` | CUDA 算的源图 |
| `docs/shots/cuda_d3d12_readback.png` | D3D12 回读（RGB 逐字节同源图） |
| `docs/shots/cuda_d3d12_panel.png` | 3D 场景里的效果 |

## 复现

```bash
# CUDA 侧
node dist/cli.js examples/clc/cuda_tex_probe.seed --compile-cu \
  --cu-kernel=pixel -o scratch/cuda_tex_probe.cu
./scratch/build-cuda.sh -O3 -arch=sm_86 -o scratch/cuda_tex_probe.exe scratch/cuda_tex_probe.cu
./scratch/cuda_tex_probe.exe scratch/cuda_tex.ppm 512 512 1
python tools/ppm2bmp.py scratch/cuda_tex.ppm scratch/cuda_tex.bmp --bpp 32

# D3D12 侧
node dist/cli.js examples/clc/gpu_texprobe.seed --compile-c --subsystem windows \
  -o scratch/gpu_texprobe.c
SEED_WIN32_W=512 SEED_WIN32_H=512 SEED_RENDER_W=512 SEED_RENDER_H=512 \
SEED_GPU_DUMP_BMP=scratch/texprobe_rt.bmp SEED_GPU_DUMP_FRAME=12 \
  ./scratch/gpu_texprobe.exe

# 对账
python tools/texprobe-diff.py scratch/cuda_tex.bmp scratch/texprobe_rt.bmp --tol 1
```

## 回滚

删掉上面三个 `.seed` 和两个 `.py` 即完全回退。
`sl_gpu_rt.c` 的改动只有三处赋值 + 一条 `PSMain` 分支，单独 `git checkout` 该文件
也不会影响 §41 的六 pass 管线。

## 门禁

- `tests/test-suite.js` → 1809/1809
- `clc-codegen-snapshot.js` → 346 unchanged / 1 changed（§41 遗留）/ 3 added / 0 removed
  （基线未刷新，等确认）
