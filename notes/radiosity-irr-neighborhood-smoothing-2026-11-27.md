# Radiosity 邻域平滑：消除逐三角形常量的低模块状（2026-11-27）

## 结论先行

在 CUDA DLL 内部（`slm_rad_bake` 最终 `cudaMemcpy` 之后）对每面辐照度做一次
**共享顶点邻域面积加权平均**，runtime 写回逻辑一字不改。1m 粗网格的棋盘格
从「非常明显」变成「基本消失」，平均亮度基本守恒（avgG 37.25→36.64，W=0.7）。

**默认关闭**：`SEED_GPU_RAD_SMOOTH=1` 才开。这是因为它会牺牲一点局部对比度
（把受光面和背光面的能量平均），需要用户按场景决定。

## 一、根因与方案

- 根因：irr 是**每面一个常量**，写回顶点时 `v[0].ir=v[1].ir=v[2].ir=...`，
  所以光栅化插值也插不出渐变——每个三角形内部平坦，相邻三角形之间跳变。
  1m 网格必出棋盘格，0.5m 近处仍有淡块，0.25m 才平滑但首帧 3.1s。
- 方案：按**共享顶点**建邻接（不是按空间距离），对每面 irr 做面积加权平均。
  共享顶点保证只在同一闭合曲面内平滑，不会把靠墙的箱子混进墙面。
  发光面（emisFlag=1）不参与平滑：既不作源也不被改，避免纯光源被抹平。
- 位置：完全在 DLL 内部完成，`slm_rad_bake` 把 irr 从 device 读回 `out` 后
  调 `rad_smooth_irr(recv, recvN, out)`。runtime 的写回循环
  （`sl_gpu_rt.c:4964`）不需要改。

## 二、参数

| 环境变量 | 含义 | 默认 |
|---|---|---|
| `SEED_GPU_RAD_SMOOTH` | 0=关，1=开 | 0（关闭） |
| `SEED_GPU_RAD_SMOOTH_K` | 迭代轮数 0..4 | 1 |
| `SEED_GPU_RAD_SMOOTH_W` | 混合系数 0=原值，1=完全邻域平均 | 0.5 |

实现细节：顶点坐标量化到 1/10000 米作 key（每轴 21 位，覆盖 ±1600m），
`unordered_map<key, vid>` 建全局顶点 id，`vertFaces[vid]` 存邻接面列表。
每轮用双缓冲（src/dst）避免原地更新造成不对称；面积用三角形叉积算。

## 三、A/B 数据（1920×1080 场景截图缩到 640×480，RTX 3080）

测试场景 `examples/clc/win32_dark_hall.seed`，固定机位 `SEED_AUTO_FIXEDMS=16`，
`SEED_GPU_EM=1 SEED_GPU_EM_COLLECT_ONLY=1 SEED_GPU_RAD=1 SEED_GPU_RAD_BOUNCE=2`，
`SEED_GPU_DUMP_FRAME=5`。HUD 占底部约 80 行，统计里已包含但不影响结论。

### 0.5m 网格（默认）
| 配置 | avgR | avgG | avgB | changedPct | avgAbsSum | maxAbsSum |
|---|---|---|---|---|---|---|
| 平滑关 | 39.027 | 37.285 | 33.344 | — | — | — |
| W=0.5 / 1轮 | 39.116 | 36.899 | 32.853 | 26.73% | 3.755 | 61 |

视觉：地板淡块几乎消失，肉眼差异很小。

### 1.0m 网格（块状最明显）
| 配置 | avgR | avgG | avgB | changedPct | avgAbsSum | maxAbsSum |
|---|---|---|---|---|---|---|
| 平滑关 | 39.035 | 37.249 | 33.305 | — | — | — |
| W=0.7 / 1轮 | 39.125 | 36.644 | 32.551 | 31.95% | 5.988 | 70 |
| W=1.0 / 2轮 | 39.272 | 36.053 | 31.783 | 47.64% | 11.266 | 116 |

视觉：1m 网格无平滑时地板和墙的棋盘格非常明显；W=0.7/1轮后地板变柔和渐变、
墙面也平滑，近处仍有淡格；W=1.0/2轮棋盘格基本全消，但墙面明显变暗
（暗面被亮面平均拖累），整体对比度下降。

**推荐默认**：W=0.7 / 1轮（`SEED_GPU_RAD_SMOOTH=1 SEED_GPU_RAD_SMOOTH_W=0.7`），
兼顾平滑和亮度守恒。代码里默认值仍是 W=0.5，偏保守。

## 四、性能

平滑在主机端做，仅在 radiosity 缓存 miss（首帧 / 场景变化）时随 `slm_rad_bake`
执行一次，缓存命中路径完全不跑。recvN ≈ 10000（0.5m 网格）时，
建哈希 + 2 轮邻接平均的纯 C++ 循环预计 <10ms，相对 97ms 的烘焙成本可忽略。
精确数字待并行会话空闲后补测（见下方「待办」）。

## 五、可回滚 / 部署状态

- 源码：`tools/clc/seed_lightmap.cu`（加了 STL include + `rad_smooth_irr` +
  一处调用）；备份 `scratch/seed_lightmap.before-rad-smooth-20261127.cu`。
- **正式 DLL 尚未替换**：`tools/clc/seed_lightmap.dll` 保持原版
  （md5 `173eab56ec0688ce468326232085689d`），备份在
  `scratch/seed_lightmap.before-rad-smooth-20261127.dll`。
- 平滑版 DLL 在 `scratch/seed_lightmap_smooth.dll`（md5 `35bd43a583c630c05ccfc13d4e1f8215`）。
- 原因：23:10 另有并行会话正在用原 DLL 做聚光灯/光束场景出图，替换会打断它。
  等那条线结束后，用 `cp scratch/seed_lightmap_smooth.dll tools/clc/seed_lightmap.dll`
  即可启用。

## 六、待办

1. 等并行会话结束，替换正式 DLL，重跑 A/B 确认逐像素一致；
2. 用 `SEED_GPU_RADDEBUG=1` 精确测平滑引入的首帧耗时；
3. 决定代码里的默认值是否从 W=0.5 改成实测更优的 0.7；
4. 门禁：`npm test`、diff-engines、快照（改了 .cu 不影响 codegen，但 DLL 换了要跑
   Win32 UI 相关的端到端验证）。
