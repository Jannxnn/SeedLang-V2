# Radiosity 顶点插值：消除粗网格格子化（2026-11-27）

## 问题
`win32_dark_hall` 在 1m 网格下地板/墙面有明显菱形/棋盘状明暗块。此前 CUDA 侧
`rad_smooth_irr`（整面平均）虽能消除，但亮暗面互混导致墙面变暗（avgG 37.25→36.05）。

## 根因
`radOut` 每面一个 rgb 常量，写回时三顶点同值。1m 网格等于 1m 分辨率的辐照度场，
GPU 线性插值后就是菱形格。0.25m 网格基本无格子（采样密 16 倍）但首帧 3.1s。

## 方案（已落地）
在 `sl_gpu_rt.c` 写回前新增顶点插值：**共享顶点 + 法线夹角 60° 内**的邻面做面积加权
平均，得到每面三个不同的 rgb（`radVOut`，recvN×9），GPU 光栅化自动插值。
- 邻接表按顶点坐标量化到 1/10000m 建哈希（每轴 21 位），只在同一闭合曲面内平滑。
- 法线夹角限制保证墙地折角、箱子边界不被混（crease 可用 `_CREASE` 调）。
- 缓存里恒存插值后的 9 float/面；缓存命中路径零额外开销。
- 开关**默认开**（2026-11-27 23:46 收口）：`SEED_GPU_RAD_VSMOOTH=0` 才关闭；`_W` 混合系数默认 1.0，`_CREASE` 默认 60°。之前是默认关、必须显式 `=1`。
- 备份 `scratch/sl_gpu_rt.before-vsmooth-20261127.c`（首次落地）、`scratch/sl_gpu_rt.before-vsmooth-default-20261127.c`（默认开启前）；补丁 `scratch/vsmooth_clean.patch`。

## A/B（dark_hall，固定机位，RAD bounce2）
| 配置 | changedPct | avgG | 视觉 |
|---|---|---|---|
| 1m 基线 | — | 37.249 | 明显棋盘格 |
| 1m + 顶点插值(W=1) | 6.8% | 37.270 | 亮度守恒，残留淡菱形块 |
| 1m + crease=179 | 27.7% | 37.371 | 全平滑仍残留菱形 → 根因是采样密度 |
| 1m + CUDA平滑0.7 + 顶点插值 | 40.6% | 36.683 | 无额外改善，墙面变暗（弃用） |
| **0.5m + 顶点插值** | — | 37.265 | **地板平滑渐变，格子基本消失（推荐）** |
| 0.25m 基线（无插值） | — | — | 无格子但首帧 3.1s |

结论：顶点插值解决"整面常量台阶"，0.5m 网格解决"采样密度"，两者配合最优。

## 默认开启后的验证（2026-11-27 23:30~00:01）
- 默认 vs `SEED_GPU_RAD_VSMOOTH=1`（640×480 固定机位、frame 12）：changedPct=0、avgAbsSum=0、maxAbsSum=1 → 默认值已生效。
- 默认 vs `SEED_GPU_RAD_VSMOOTH=0`：changedPct=0.48%、avgAbsSum=0.586、maxAbsSum=36 → 关闭路径仍可 A/B。
- 首帧烘焙：1080p 828ms(on)/812ms(off)，4K 844ms(on)/813ms(off)，插值多 16~31ms（≈2~4%，仅缓存 miss）。
- 稳态帧率（`SEED_GPU_PERF=1 SEED_GPU_NOVSYNC=1`，1080p/4K）：
  - 1080p on 15.3~15.9ms（63~66 fps），off 15.5~16.5ms（61~65 fps）；
  - 4K on 21.1~21.9ms（46~48 fps），off 22.0~23.4ms（43~46 fps）；
  - 结论：稳态无可测成本，波动内；默认开启安全。
- 门禁：`npm run build`、`npm test`（1820/1820）、`test:bootstrap`（10/10）、`verify:clc-seed`（13/13）、`verify:clc-win32`（OK）、`verify:clc-win32-ui/api/controls/widgets` 全过。
- **旧阻塞已解除**：`exprOverrides` TDZ 报错是并行会话 build 中间产物；00:23 重建后复跑消失。
- `clc-codegen-snapshot`：基线 11-26 已陈旧（362 changed + 4 added，因 `src/cli.ts` 新增 349 行）。备份 `scratch/clc-snapshot-baseline.before-20261128.json` 后 `--write` 刷新，复验 367/367 unchanged、0 changed/added/removed。唯一编译失败是已知严格作用域拦截 `tests/features/game-logic.seed`，基线照例记为 `FAIL:`。
- **新发现回归（非本改动）**：`diff:engines --clc --jobs 4` 现在 294 match/20 gui-skip/4 timeout/**2 divergent**，退出码 1。分歧：`scn_interval_merge.seed`、`scn_string_advanced.seed`，解释器 OK、CLC 原生 heap corruption（退出码 `0xC0000374`）。隔离对照（`scratch/head-tree`，只回退 `cli.ts`）后 status=0、输出 `OK:4` → 确认是并行会话对 `src/cli.ts` return 路径的 `ownedLocal` 判断改动跳过了容器 retain，返回已释放的局部容器。生成 C 差异仅 3 处：`sl_arr_retain(sl_merged)`→`sl_merged`、`sl_map_retain(sl_counts)`→`sl_counts`。未擅自改并行会话的编译器代码。
- 并行会话在本轮备份（23:30）之后继续修改 `sl_gpu_rt.c`（spotLight 立方体阴影 / `faceV` 段），默认开关的两行仍完整保留；本轮性能数字是在含这些并行改动的最新 runtime 上测得。

## 早期零回归验证
- 新 runtime + 开关关闭 vs 旧 runtime（1m 网格）：changedPct=0，avgG 完全相同，max 差 1（HUD 计时）。
- 干净版 exe 与隔离开发版逐像素一致（changedPct=0）。

## 与并行会话的协同
同日另有会话做 PBR/聚光灯（`sl_gpu_rt.c` 23:16 改 spotLight 区）。补丁只碰 radiosity
区（结构体字段 254、函数 2498、分配 2506、烘焙/写回 4952+），不冲突。部署基于最新
正式文件重新生成补丁，并行会话的 spotLight 改动完整保留。

## 待办
- 把 `win32_dark_hall.seed` 默认 CELL 保持 0.5m（已是默认），A/B 用 `SEED_DEMO_CELLX100=100` 才需 1m。
- 如要进一步消除 1m 残留菱形，只能加密 recv 采样（成本上升），不推荐。
