# 软件光栅路径修复：五个 bug 与颜色通道统一（2026-11-25）

## 一句话

`examples/clc/win32_3d_builder.seed`（无 D3D12 的兜底路径）此前是「HUD 正常、场景满屏碎三角形」。
逐个剥开是**五个独立的跨语言契约 bug**，不是一处笔误。修完后 640x480 稳定 58~59fps，
画面为「俯视盆地 + 中央塔 + 六根环柱」。

对照：[`win32-3d-gpu-2026-11-25.md`](./win32-3d-gpu-2026-11-25.md) 是硬件路径（`gpu.*`）。
两条路径并存：GPU 有纹理/alpha/光照模型，软件光栅只有逐面常数亮度 + 深度缓冲。

## 五个 bug（按发现顺序）

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| 1 | 满屏碎三角，看不出地形 | `heightAt` 碗形 `rad²*0.013` 在角落给到 **21.7 米**，相机只有 12 米高，四周全是陡壁 | 系数降到 `0.0062`，相机抬到 0.62 rad / 34 米 |
| 2 | 地形呈棋盘状黑洞 | 16.16 定点叉积 `4.8e9 × 4.8e9 = 2.3e19` **溢出 int64**，符号翻转 | 叉积改在 double 域算 |
| 3 | 地形只画一半格子 | 第二个三角形绕序与第一个相反（`(b,d,c)` vs `(a,c,b)`），而当时光栅器只收正面积 | 改成 `(b,c,d)` 同向（#6 改成双向光栅后这条其实已不影响结果，保留为一致性） |
| 4 | 整片天空没画，报 `fillRect expects 5 arguments` | 空格分参时 `W (y1 - y0)` 被解析成「**调用 W**」，`(y1-y0)` 变成它的实参，参数少一个 | 括号算式先落成变量 `bh = y1 - y0` 再传 |
| 5 | 城被搬到地形外 30 米 | `drawBlock` 用 `wx = TORG + gx*TS`，而 `buildScene`/拾取用「格号以原点为中心」 | 改成 `wx = gx*TS` |

> **一处误判（已更正）**：同一轮里曾把 `faceShade(wx + s, wy, ...)` 的逗号分参判成
> 「8 个实参全乱」，并据此改写。事后回看**修复前**的 `builder.c`（6869–6874 行），
> 实参个数与顺序完全正确 —— **逗号是合法分隔符**，那次改写只是风格统一、画面并没有因此变好。
> 详见 `docs/CLC_CODEGEN_FIXES.md` §40.3。

修完 1~5 后仍有三个：

| # | 现象 | 根因 | 修法 |
|---|---|---|---|
| 6 | 塔只剩顶面薄片相互叠成一条带 | `sl_r3d_tri` 只接受 `area > 0`，四个侧面的屏幕叉积实测 **-2.4e12**，全被拒 | 双向光栅：`fabsf(area) > 1e-9f` |
| 7 | 整幅画偏橙，没有色彩区分 | `ci()` 打包成 `0xAABBGGRR`，而 DIB 是 BGRA（需 `0xAARRGGBB`）→ 红蓝互换 | 统一到 `0xAARRGGBB`，`fogOf` 拆包同步 |
| 8 | 6 根柱子只建出 1 根（`blocks=53`） | `blockAt` 的 `k` 是文件级变量，返回时改写了 `buildScene` 的循环计数器 | 内部名换 `bak`/`dlk`/`pck`，`blocks=75` |

> 5 和 8 是同一类：`k` / `ax` 这种短名在 CLC 里是**文件级共享**的。
> 这是 §39.5 那条约束的第二次踩坑。

## 判据（下次遇到类似症状怎么分）

- **缺一半、呈棋盘/条纹** → 先查绕序与符号，再查整数溢出。溢出不会崩、不会警告。
- **数量对但位置全错** → 局部名类型串味（§39.5 / §40.6）。
- **某个朝向的面永远不出现** → 光栅器的绕序判据（本次 #6）。
- **颜色自洽但整体色偏** → 采样像素，别靠眼睛。红蓝互换后仍是有层次的暖色。
- **实参个数警告** → 空格分参时实参**不要以 `(` 开头**（会被当成调用上一个值）；
  逗号分参没有这个歧义，`f(1, 2, (x - y))` 实测正常。

## 验证（可复现）

```bash
node dist/cli.js examples/clc/win32_3d_builder.seed \
  --compile-c --subsystem windows -o /tmp/b.c
cd /tmp
SEED_WIN32_AUTOCLOSE=1 SEED_WIN32_AUTOCLOSE_MS=2500 \
  SEED_WIN32_DUMP_BMP=b.bmp ./b.exe
python tools/bmp2png.py b.bmp b.png
```

`SEED_WIN32_AUTOCLOSE` 必须是 `=1`（只设 `_MS` 不会触发定时器），两个都要设。

实测：`blocks=75 tris=2746 fps=58`（640x480，`SEED_AUTO` 自转视角）。

出图：`docs/shots/3d_builder_fixed.png`。

## 证据：五步阶梯（为什么单张 before 图没用）

第一版只留了「修复前 / 修复后」两张。用户一看就指出**修复前那张根本看不出是什么**——
五个缺陷同时在场，任何单点判断都会被其它四个掩盖，作为证据是废的。

改成**每格只多修一处**的阶梯，中途每步都留了帧（回读 backbuffer，同一套环境变量）：

| 格 | 画面 | 这一步新增修的东西 |
|---|---|---|
| 1 | 满屏碎三角，无建筑 | 起点（五个缺陷全在） |
| 2 | 地形连续，建筑是平躺的顶面薄片 | 碗形坡度/相机、定点溢出、第二三角绕序、坐标基 |
| 3 | 建筑有体积了，颜色全错 | `sl_r3d_tri` 改双向光栅 |
| 4 | 颜色对了，只有一座塔 | `ci()` 通道顺序 |
| 5 | 完整：台阶塔 + 副楼 + 6 环柱 | 局部名污染（`k` → `bak`/`dlk`/`pck`） |

- 总览：`docs/shots/3d_builder_ladder.png`（1968×996，左下角白字 1–5）
- 说明页：`docs/shots/3d_builder_ladder.html`（每格配症状/根因/改动）
- 单帧：`docs/shots/3d_builder_stage{1..5}.png`
- 拼图脚本：`C:/Users/www61/AppData/Local/Temp/ladder.py`（纯标准库，读 BMP 写 PNG；
  临时文件，重建时按需重写）

判读要点：第 2 格是最有信息量的一格 —— 地形已经正常，所以「建筑是趴在地上的薄片」
这个异常**无法被其它噪声掩盖**，肉眼就能定位到「侧面被丢了」。


## 改动文件

- `tools/clc/sl_win32_rt.c` — `sl_r3d_tri` 的 `area` 判据 + 注释（一处逻辑，约 8 行）。
- `examples/clc/win32_3d_builder.seed` — bug 1~5、7、8 的调用方修复，约 40 行。
- `docs/CLC_CODEGEN_FIXES.md` — 新增 §40（含每条的症状/根因/修法/回滚）。

## 门禁

- `node tests/test-suite.js` → **1809 / 1809 通过**
- `node tools/clc-codegen-snapshot.js` → 首轮 **345 unchanged / 0 changed / 2 added**
  （新增两个示例）；用户确认后已 `--write` → **347 条**，逐条比对 `added=2 / removed=0 / changed=0`，
  复跑 **347/347 unchanged**。
- `node tools/diff-engines.js --clc --jobs 4` → **295 clc:match + 11 gui-skip，0 分歧**
- GPU 路径回归：`win32_3d_game.seed` 1080p 出图正常（纹理/alpha/光照/雾/数码管 HUD 全在）
- `node tools/clc-seed-bootstrap.js` → **13/13**（`stageB` 单独失败 0）
- `node tools/clc-feature-probe.js` → **56/56**
- `node tools/verify-clc-win32-ui.js` → **OK**（5 项断言全过）

## 回滚

- `sl_win32_rt.c`：恢复 `if (!(area > 0.0f))` 即回到「只画正向面」。
- `win32_3d_builder.seed`：新增文件（`git status` 显示 `??`），整体删除即回滚；
  但 `sl_r3d_*` 能力本身保留在运行期，无 GPU 的机器仍可用。

## 未做 / 已知限制

- 软件光栅**没有**纹理采样、alpha 混合、逐像素光照 —— 这些只在 GPU 路径（§39）。
- 640x480 是编译期常量（`SEED_WIN32_W/H` 可覆盖，但软件路径放大后填充率线性上升）。
- 场景美术仍是程序化纯色块，没有阴影/SSAO/后处理。
