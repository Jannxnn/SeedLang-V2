# gpu.radiosity() 语言层入口：霓虹灯照不亮墙的根因与修复（2026-12-01）

项目：SeedLang / Seed-three 3D 引擎（G:/Seed）
运行时：`tools/clc/sl_gpu_rt.c`（`sl_gpu_radiosity`）；编译器：`src/cli.ts`（方法映射 + C 声明）
探针：`scratch/neon_corridor.seed`
前篇：知识库《霓虹灯真实发光原理与条状拱廊实现-2026-12-01》《自动曝光测光bug亮部百分位修复与地板反射根因-2026-12-01》

## 结论先行

用户反馈「整条霓虹灯都没有把光扩散在墙里面」——灯管自身发亮，墙面纯黑。
根因是**面到面光照（radiosity）只能靠隐藏环境变量 `SEED_GPU_RAD` 开，seed 脚本无法自己请求**。
XZ 发光贴图只作用朝上的面（`upW=saturate((n.y-0.05)*2)`），墙面/天花板 n.y=0 恒零 → 灯照不到墙。
修复：新增 `gpu.radiosity(on, bounce, strength)` 语言层 API，探针显式调用。墙面立刻出现粉/青光晕。
另有一层放大问题：AE 会自动降曝光抵消新增的亮度增益——这是自适应曝光的正常行为，亮度属于审美取舍，未擅自改默认值。

## 1. 诊断（A/B 铁证，固定曝光隔离 AE）

| 配置 | 墙面表现 | mean(RGB) |
|---|---|---|
| 默认（无 SEED_GPU_RAD）| 墙面纯黑，只有灯管自身亮 | 25.6 / 19.9 / 23.5 |
| `SEED_GPU_RAD=1` | 墙面/天花板大面积粉青光晕，地面有反射色 | 59.8 / 40.3 / 52.7 |

`SEED_GPU_EM_PHYS=1` 会自动开 radiosity；普通 `gpu.emissiveBake()` 不会——这就是「有自发光却没 GI」的坑。

## 2. 第二层：AE 反馈抵消

开 radiosity 后场景变亮，75 百分位测光 avgLog2 从 -8.522 升到 -7.899，
AE 自动降曝光 6.616 → 4.296，把刚加的墙面光扩散又压回去（默认 AE 下 mean 18.5 → 12.8）。
这是自适应曝光的**正确行为**，不是 bug；不擅自改算法。亮度用 `NC_KEY` / strength 扫候选交给用户选。

## 3. 修复

1. `tools/clc/sl_gpu_rt.c` 新增 `sl_gpu_radiosity(float on, float bounce, float strength)`：
   - on>0.5：lazy-load CUDA DLL、幂等 `sl_gpu_create_rad()`；缺 `slm_rad_bake` 则关闭并打印；
   - bounce 0..4、`SEED_GPU_RAD_BOUNCE` 可覆盖；strength>0 且 `SEED_GPU_RAD_STRENGTH` 未设时写入；
   - `SEED_GPU_RAD=0` 硬关，保留不改 seed 的 A/B 能力；`SEED_GPU_RADDEBUG=1` 打印实际值。
2. `src/cli.ts` 两处注册：`groups.radiosity`（方法→C 函数映射）+ C 前置声明列表；`npm run build` 重生成 dist。
3. `scratch/neon_corridor.seed` 在 `emissiveBake` 之后显式调用：
   ```
   gpu.radiosity(1 win32.envInt("NC_BOUNCE" 1) win32.envInt("NC_RADSTR" 320) / 1000.0)
   ```
   默认 bounce=1、strength=0.32。

修复前后交付图：`scratch/nb/radiosity_fix_deliver.png`（左 radiosity off 墙全黑 / 右 on 墙有粉青光晕，固定曝光）。

## 4. 候选参数（审美，未改默认）

- 固定曝光下 strength 320/700/1200/2000：mean 27.2/46.9/67.4/92.7，光晕随强度递增。
- 默认 AE 下 key 18/30/50/80：mean 12.8/18.5/27.1/38.6。key 越大墙越亮，均未过曝。
- 候选板：`scratch/nb/rs_board.png`、`scratch/nb/key_board.png`。

## 5. 门禁与回滚

`npm test` 全过、`npm run verify:clc-win32` OK。
回滚：`SEED_GPU_RAD=0` 即可退回旧画面，无需改代码。
备份：`sl_gpu_rt.c.bak-radapi-20261201`、`cli.ts.bak-radapi-20261201`、`neon_corridor.seed.bak-radapi-20261201`。

## 6. 一条纪律

用户明确说过「不要绕开啊，我们要完善，不是特意做效果」。
本轮没在 seed 里堆假光、没关 AE 掩盖问题，而是补上引擎缺失的语言层入口——
让「发光材质照亮场景」这件事脚本作者能自己请求，而不是靠隐藏环境变量。
亮度取舍留给候选图，不擅自定审美。

## 7. 未解决（延续前篇）

- 地板平面反射 slice0 无内容（侧墙反射正常）——仍未修。
- 影视级仍缺：地面湿反射、体积辉光、玻璃管质感、软阴影/IBL/TAA。
