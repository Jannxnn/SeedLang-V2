# SeedLang 实时渲染能力实测（2026-11-23）

## 结论先行

SeedLang 有一条**真实可用的实时渲染路径**：CLC 后端 `--compile-c --subsystem windows`
把 `.seed` 编译成原生 Win32 窗口 exe，程序用 `while win32.pollEvents() { ...; win32.present() }`
逐帧刷新。本轮实测 150 帧窗口完整跑通、无崩溃，导出三帧画面验证旋转动画真实生效。

边界：这是 README:263 明说的「小型 Win32 示例向窗口管线，非 GUI 框架」——软件光栅
（setPixel/fillRect/fillCircle），不是 GPU 渲染；`--gpu`/`--cuda` 是演示向路径。

## 实测 demo

文件：`scratch/realtime_render.seed`（约 260 行）

画面：400×300 窗口，34×12 顶点的 3D 线框环面（约 816 条线）+ 55 个确定性星点 +
HUD（FPS/配色）。键盘：← → 改 yaw 转速、↑ ↓ 改 pitch 转速、1/2/3 换配色、空格暂停、ESC 退出。

复现（仓库根）：
```
node dist/cli.js scratch/realtime_render.seed --compile-c --subsystem windows -o build/realtime_render.c
build/realtime_render.exe          # 自动跑 150 帧后退出
```

产物：
- `build/realtime_render.exe`（213,764 字节，gcc-O3）
- `scratch/render/frame_{0,50,100}.ppm` 与 `.png`（400×300，P3）
- `scratch/render/realtime_sheet.png`（1200×300 三帧对比图）
- `scratch/render/stats.txt`（性能统计）

## 性能数字

`scratch/render/stats.txt`：`frames=150 renderAvgMs=0 renderAvgFps=4545 totalWallMs=1100`

- 150 帧总墙钟 1100ms，**含 3 次 PPM 文件导出**（每次约 300ms）。
- 纯场景渲染平均约 0.22ms/帧（perfMillis 是毫秒精度，单帧不足 1ms）。
- 结论：实时渲染性能充足，瓶颈在文件导出而不是画面计算。

## GUI 子系统 API 清单（源码 `src/cli.ts` 的参数校验表）

帧循环：`pollEvents()`（1=继续/0=退出）、`present()`、`perfMillis()`
绘图：`clear(color)`、`setPixel/setPixelUnsafe(x,y,color)`、`fillSpan(x,y,w,color)`、
`fillRect(x,y,w,h,color)`、`fillCircle(cx,cy,r,color)`、`drawText(x,y,color,text)`、
`drawInt(x,y,color,value)`、`clusterBegin/AddSpan/AddRect/AddCircle/Flush`（脏矩形优化）
输入：`isKeyDown(VK)`、`mouseX()`、`mouseY()`、`isMouseDown(btn)`、`mouseWheel()`
窗口：`width()`、`height()`、`setWindowTitle(text)`、`setWindowTitleFmt(...)`、`setWindowTitleStats(...)`
其他：`fiberCreate/Switch/Delete`、`stepBalls/collideBalls`、注册表读写、`shellExec`

颜色是 uint32 **BGRA**：`irgb(r,g,b) = 4278190080 + b + g*256 + r*65536`。

## 本轮踩坑（可复用）

1. **`fabs` 在 CLC 无声明**：生成的 C 报 `implicit declaration of 'sl_fabs'`，gcc 拒编
   （tcc 还额外报 `strtoll` undefined）。解法：内联绝对值
   `if x < 0 { x = 0 - x }`。物理示例 physics2d_win32.seed 里用了 fabs，别照抄。
2. **GUI 模式下 `writeFile` 可用**：实测在窗口循环里写文件成功，可把帧缓冲导出成 PPM
   做离线查看（与 VM 沙箱无文件 IO 不同，CLC 是原生 exe）。
3. **HUD 不进导出缓冲**：`drawText/drawInt/fillRect` 是窗口叠加层，不写自定义 pix 数组；
   导出的 PPM 只含场景。要带 HUD 得自己截图窗口或在 pix 里画，别指望导出。
4. **导出缓冲存 24 位 BGR，不要存 BGRA**：`pix[idx] = col - 4278190080`。
   完整 BGRA（0xFF000000 起）存进 int 数组会变负数，`% 256` 得到负值导致 PNG 解析失败。
5. **大 PPM 用 join 拼接**：逐像素 `out = out + ...` 慢；`push(parts, ...)` +
   `join(parts "\n")` 一次成型。
6. **导出帧必须验证在动**：三帧角度要明显不同，否则可能是 CLC const 提升把
   `yaw/pitch` 变成只读常量（本轮未发生，但值得每次检查）。
7. **遵守 CLC 已知坑**：浮点状态放顶层平行数组（SoA）；不写只 return 形参的小函数
   （clamp/min/max 内联）；渲染函数里不混用字符串局部量 + 浮点 + i32 数组访问
   → HUD 拆成独立函数。

## 回归状态

新增文件只在 `scratch/` 与 `build/`，未改任何 `src/` 或测试源码；
`node tools/clc-codegen-snapshot.js`：338/338 unchanged、0 changed/added/removed。
