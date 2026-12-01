# 面光源证明：材质面确实在照亮其他表面（2026-11-25）

## 一句话结论

用户追问「确定是材质发出的光照亮面？确保不是点光源」。答案是**确定的**。
两个点光源绝不可能通过的实验（改面积、改法线朝向）加上颜色轮换实验，三重证据链闭合：
**颜色来自材质、强度来自面积、方向来自法线**。

## 为什么点光源解释不通

点光源只有「位置 + 颜色 + 强度」，没有面积、没有法线。当前实现若偷偷退回到点光源，
那么「把发光面面积缩到 1/4」和「把发光面竖起来」都不应改变地面光斑。
实测两项都让光斑发生了符合面光源积分预期的变化。

## 代码层面的证据

`tools/clc/sl_gpu_rt.c`（宿主，收集每个发光三角形成 9 float）：

```c
float e1x = b->x - a->x, ...;   // 三角形两条边
float cx = e1y*e2z - e1z*e2y;   // 叉积
float area = 0.5f * sqrtf(len2);              // 面积来自真实几何
o[3] = cx / sqrtf(len2);                       // 法线来自叉积归一化
o[6] = powf(a->r,2.2f) * area * emis;          // 强度 = 线性色 × 面积 × emis
```

`tools/clc/seed_lightmap.cu`（CUDA kernel，对每个地面 texel 积分）：

```cuda
float nl = fabsf(q[3]*(-dx) + q[4]*(-dy) + q[5]*(-dz)) * invD;  // 面法线余弦
float rec = dy * invD;                                           // 地面接收余弦
float w = (nl * rec) / d2;                                       // 余弦积 / 距离平方
accR += q[6] * w; ...                                            // 按颜色累加
```

这是 Lambert 面光源积分的标准形式（面积已在 q[6..8] 里）。整条 NeonCB 点光源路径
（`g_neonC[128]` 聚类、16 盏灯的 CB/shader 循环）在上一轮已删除，代码里无点光源残留。

## 实验证据（决定性）

测试场景 `examples/clc/win32_emissive_test.seed` 加 `SEED_EM_PROOF=1/2/3`：
单块绿面，位置（0,5,0）、颜色 ci(40,255,40)、高度全部相同，只改几何属性。

| 模式 | 几何 | 面积 | 烘焙 max / avg | 画面 |
|---|---|---|---|---|
| 1 基准 | 水平面 hx=hz=1.2 | 5.76 | **0.776 / 0.028** | 大片亮绿光斑 |
| 2 缩面积 | 水平面 hx=hz=0.6 | 1.44（1/4） | **0.201 / 0.007**（≈1/4） | 光斑明显变小变暗 |
| 3 转法线 | 竖直面 hx=hy=1.2 | 5.76（同基准） | **0.172 / 0.009** | 正下方光斑几乎消失，仅侧面残留 |

- **模式 2 vs 1**：面积 1/4 → 光强约 1/4。点光源没有面积参数，做不到。
- **模式 3 vs 1**：面积相同、位置相同、颜色相同，只把法线从朝上转成水平 →
  正下方光斑消失（法线与入射方向垂直，余弦≈0），只有侧面还能收到斜射光。
  点光源是全向的，没有法线，做不到。

另有一次独立实验（`SEED_EM_ROT=1`）：把红/绿/蓝三块材质颜色轮换位置，
地面光斑颜色跟着材质走（原红位换绿材质→绿光斑），证明颜色确实取自材质顶点色。

三重独立性：**颜色→材质色，强度→面积，方向→法线**。是材质面在照亮其他表面。

## 前提与边界

- 烘焙贴图按世界 XZ 采样，只作用朝上的表面（地面/屋顶）；竖墙吃不到。
  这是采样域的限制，不是「点光源」——夜里的竖直面若也要吃材质光，需换三轴/探针烘焙。
- 材质本体自发光与烘焙照明是同一材质的两种表现：本体走 `emis` HDR + bloom；
  环境照明走 CUDA 面积分贴图。上一轮修了 bloom 对高饱和纯色的阈值歧视。

## 复现

```bash
cd /g/Seed
node dist/cli.js examples/clc/win32_emissive_test.seed --compile-c --subsystem windows \
  -o scratch/win32_emissive_test.c
for p in 1 2 3; do
  SEED_RENDER_W=640 SEED_RENDER_H=360 SEED_GPU_EM=1 SEED_EM_PROOF=$p \
  SEED_GPU_EMDEBUG=1 SEED_WIN32_AUTOCLOSE=1 SEED_WIN32_AUTOCLOSE_MS=700 \
  SEED_GPU_DUMP_BMP=scratch/proof$p.bmp SEED_GPU_DUMP_FRAME=5 \
  scratch/win32_emissive_test.exe 2>&1 | grep emissive
done
```

产物：`/g/Seed/docs/shots/emissive_proof_area_full.bmp`、
`emissive_proof_area_quarter.bmp`、`emissive_proof_normal_vertical.bmp`。

## 门禁

- `npm test`：全过。
- `npm run verify:clc-win32-ui`：OK。
- 证据只改测试场景（GUI，diff-engines 中属 gui-skip），引擎代码未动。
