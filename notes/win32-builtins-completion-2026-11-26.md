# Win32 内建补齐：标准控件 / 对话框 / 字体 / 音频 / 缩放（2026-11-26）

## 结论先行

针对「内置 Win32 还不完整」的缺口，本轮补了 6 个 API 并新增两个可执行的门禁：

| 缺口 | 补齐 | 验证 |
|---|---|---|
| 没有消息框 | `win32.messageBox(text, caption[, flags])` → IDOK/取消 | headless 下立即返回 1，不阻塞 CI |
| 没有文件对话框 | `win32.openFileDialog(filter, title)` / `saveFileDialog` → 路径字符* | headless 下返回空串 |
| 字体写死 13px | `win32.setFont(name, sizePx)`，6..96px | 18px / 13px 切换后仍能画字 |
| 窗口不可缩放 | `win32.resize(w, h)` + `WM_SIZE` 跟随开关 | 640x480 → 800x600，BMP 尺寸断言 |
| 没有音频 | `win32.beep(freq, ms)`，37..32767 Hz | headless 静默 |
| 没有逐 API 验证 | 两个新门禁 + 两个探针 seed | 33/33 + 8/8 色块 |

**没有**做的：解释器/VM 的 `win32.*`（宿主是 Node，没有 HWND，属独立议题）。

## 一、新增 API 的契约

- `messageBox(text, caption, flags=0)`：UTF-8 转 UTF-16 走 `MessageBoxW`；
  `SEED_WIN32_AUTOCLOSE=1` 时直接返回 **1**（IDOK），避免无人值守卡死。
- `openFileDialog(filter, title)` / `saveFileDialog(filter, title)`：返回 **malloc 自有内存**
  的路径字符串。绝不返回栈缓冲/静态缓冲——SeedLang 侧持有的是指针，多次调用会互相覆盖。
  取消或 headless 返回空串。filter 格式是 Windows 双 NUL（`All (*.*)\0*.*\0`）。
- `setFont(name, sizePx)`：字号夹在 6..96；`name` 参数暂保留但忽略（仍固定 Consolas），
  避免换字体后文字度量漂移影响既有 UI 布局。
- `resize(w, h)`：夹在 160..2560 × 120..1600；重建 DIB 后把旧帧缓冲按**最小公区**拷过去，
  避免闪黑；旧 HBITMAP 必须存下来再删——`sl_win32_create_dib` 会覆盖 `g_hbm`，
  直接 `DeleteObject(g_hbm)` 会把新建的删掉。
- `WM_SIZE`：`SEED_WIN32_FOLLOW_SIZE=1` 时跟随窗口拉伸自动 resize，默认关（避免与显式
  `resize()` 打架）。
- `beep(freq, ms)`：AUTOCLOSE 下静默返回，不发声。

## 二、MinGW / tcc 兼容坑

- MinGW 的 `<commdlg.h>` 已经声明 `GetOpenFileNameW` / `GetSaveFileNameW`，自己再前向声明
  会 `conflicting types` 直接编译失败。用 `#ifdef __TINYC__` 分流：tcc 用自己的
  `SlOpenFileNameW` 结构体 + 前向声明，MinGW 直接 `#include <commdlg.h>` 用系统 `OPENFILENAMEW`。
- `WideCharToMultiByte` 的前向声明必须放在**所有调用之前**（文件顶部），C 不允许先用后声明。

## 三、逐 API 验证门禁（新建）

两个探针 seed + 两个验证脚本，原理相同：每个 API 成功后在顶行画一个 8×8 纯绿色块，
导出的 BMP 里数色块数量。比起对整张图做像素哈希，这样新增 API 时只改一个常量。

- `examples/clc/win32_api_probe.seed`：覆盖 33 个既有 API（窗口/绘图/输入/3D/批量/脏区/
  注册表/标题/消息泵）→ `tools/verify-clc-win32-api.js`（`npm run verify:clc-win32-api`）
- `examples/clc/win32_controls_probe.seed`：覆盖 8 个新 API，最后 `resize(800,600)` →
  `tools/verify-clc-win32-controls.js`（`npm run verify:clc-win32-controls`），顺带断言 BMP
  尺寸变成 800×600。

**探针设计踩过的三个坑**：
1. BMP 是 bottom-up，顶行物理坐标是 `h-1-4`，不是 `4`；
2. `clear()` / `clearDirty()` 会抹掉之前画的色块——清空放在最前，脏区流程放在最后，
   `mark()` 在所有可能清屏的动作之后重画；
3. mark 数量用 `grep -c '^mark()\|^    mark()'` 数调用点，别把 `fn mark()` 定义算进去。

## 四、可回滚

改动前备份：
- `scratch/cli.ts.before-win32-complete-20261126`
- `scratch/sl_win32_rt.before-win32-complete-20261126.c`
- `scratch/sl_win32_public.before-win32-complete-20261126.h`
- `scratch/clc-snapshot-baseline.before-win32-probes-20261126.json`

## 五、验证

| 门禁 | 结果 |
|---|---|
| `npm run build` | 通过 |
| `npm run verify:clc-win32-api` | **33/33** |
| `npm run verify:clc-win32-controls` | **8/8**，resize → 800×600 |
| `npm run verify:clc-win32-ui` | 全过（distinct=683、dark=94.1%、accent=1602、bright=980） |
| `clc-codegen-snapshot.js` | 刷新后 **362/362 unchanged**（新 API 只在 GUI 模式生效，控制台 codegen 零影响） |
| `diff-engines --clc` 抽样 | 1 match + 2 gui-skip，0 分歧 |

---

# 第二轮：标准控件 / 真音频 / DPI 感知（同日 23:30）

## 结论先行

| 缺口 | 补齐 | 验证 |
|---|---|---|
| 没有按钮/菜单/列表框 | `win32.button` / `menu` / `listBox`（即时模式） | `verify:clc-win32-widgets` **3/3**，PostMessage 注入点击 |
| 音频只有 beep | `win32.playSound(path, flags)` / `stopSound()` | 控件探针新增 2 项，**10/10** |
| 高 DPI 模糊 | 进程声明 Per-Monitor V2 + 默认字体按 DPI 缩放 | 四门禁全过，100% DPI 下像素零变化 |

## 一、控件为什么用即时模式，不建原生子窗口

- `sl_win32_gpu_owned=1` 时 `WM_PAINT` 直接 EndPaint，画面由 D3D12 交换链提供。
  原生 BUTTON / LISTBOX 是独立的 HWND 子窗口，会被交换链 backbuffer 盖住；要让它可见，
  得改成分层窗口或改渲染路径，代价远大于收益。
- 原生控件还要改消息泵处理 `WM_COMMAND`，与现有「pollEvents → 绘制 → present」的
  游戏循环模型冲突。
- 即时模式控件全部画在帧缓冲上：GDI 路径和 GPU 路径都能用，也不需要新的 HWND。
  约定：**每帧先 `pollEvents()`，再调控件，最后 `present()`**。

### API 契约

- `win32.button(x, y, w, h, label)` → `1` 表示本帧被点击，`0` 否则。
  绘制：深灰底 + 高亮边框，hover 变亮，按下更深。
- `win32.menu(x, y, w, h, label)` → 同上，但样式是扁平高亮条（菜单栏风格）。
- `win32.listBox(x, y, w, h, items, selected)` → 新选中下标，`-1` 表示未点击。
  `items` 用 `|` 分隔（`"apple|banana|cherry"`），行高固定 18px，选中行蓝底。
  **不用字符串数组**：SeedLang 侧数组是数值数组，传字符串数组要额外协议；
  分隔串最简单，也方便在 `drawText` 里截取单行。
- 一次点击只被**第一个命中的控件**消费：`g_click_latch` 命中后清零，避免重叠控件同时响应。

## 二、关键坑：点击不能在 pollEvents 里算边沿

第一版实现是 `g_click_latch = (g_mouse_buttons & ~prev) & 1`，在 `poll_events` 里更新。
**若 WM_LBUTTONDOWN 和 WM_LBUTTONUP 落在两次 poll 之间**（高帧率 + 快速点按），
`g_mouse_buttons` 已经回到 0，边沿检测丢失点击。

正解：在 `WM_LBUTTONDOWN` 里直接 `g_click_latch = 1`。消息处理只置位，不清位；
控件消费时才清零。这样按下和松开即使同帧也不会丢。

## 三、音频

- `win32.playSound(path, flags)`：`flags` 位 1 = `SND_ASYNC`（不阻塞），
  位 2 = `SND_LOOP`（需同时置位 1）。返回 `0` 成功，`1` 失败。空路径等价于停止。
- `win32.stopSound()`：`PlaySoundW(NULL, NULL, SND_PURGE)`。
- UTF-8 路径转 UTF-16 再调 `PlaySoundW`，中文路径不乱码。
- `SEED_WIN32_AUTOCLOSE=1`（headless）直接返回 0，CI 不发声、不阻塞。
- **TCC 坑**：内置 TinyCC 的 win32 头没有 `mmsystem.h`。用 `#ifndef SND_ASYNC` 条件
  前向声明 `PlaySoundW` 和常量；MinGW 下已定义则跳过，避免 conflicting types。

## 四、DPI 感知

- `wWinMain` 开头调用 `sl_win32_enable_dpi_awareness()`：
  动态 `GetProcAddress("SetProcessDpiAwarenessContext")`，传 `(void*)(intptr_t)-4`
  （`DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`）；失败回退 `SetProcessDPIAware()`。
  动态加载是为了兼容 Win7 / 老 TCC 头文件。
- 默认字体 `13px` 改为 `sl_win32_font_px(13)`：`(13*dpi+48)/96`，144 DPI 下得到 20px。
- **显式 `setFont(name, sizePx)` 不缩放**：调用方传的是物理像素，避免既有布局漂移。
- 帧缓冲与客户区在 Per-Monitor V2 下是 1:1 物理像素，鼠标坐标也是物理像素，
  所以不需要额外换算。

## 五、快照漂移排查：基线记的是旧 dist

本轮快照报 `3 changed / 1 added`，但其中 `bench/industry/bench_industry_clc.seed`、
`examples/clc/raiden_win32.seed` 都没用新 API。排查方法：

1. 把本轮改动前的备份复制成 `src/__cli_prev.ts`；
2. `npm run build` 得到 `dist/__cli_prev.js`；
3. 两个 dist 各自 `compileToC(同一 seed, {sourcePath})`，写文件 `diff`；
4. 结果 **0 行差异** → 本轮改动没有影响这两个文件；
5. 结论：基线里存的是更早的 `dist/cli.js` 输出，上一轮 `--write` 前没有 build。
   临时文件用完即删（`src/__cli_prev.ts`、`dist/__cli_prev.js`）。

刷新后 **363/363 unchanged**。

## 六、验证

| 门禁 | 结果 |
|---|---|
| `npm run build` | 通过 |
| `verify:clc-win32-api` | **33/33** |
| `verify:clc-win32-controls` | **10/10**（新增 playSound / stopSound），resize → 800×600 |
| `verify:clc-win32-widgets` | **3/3** 点击命中（Python PostMessage 注入） |
| `verify:clc-win32-ui` | 全过 |
| `npm test` | **1813/1813** |
| `diff-engines --clc --jobs 4` | 296 match / 20 gui-skip / 2 timeout / **0 compile-fail** |
| `verify:clc-seed` | 13/13 |
| `verify:clc-feature` | 56/56 |
| `clc-codegen-snapshot.js` | **363/363 unchanged** |

## 七、可回滚

- `scratch/cli.ts.before-win32-controls-20261126`
- `scratch/sl_win32_rt.before-win32-controls-20261126.c`
- `scratch/sl_win32_public.before-win32-controls-20261126.h`
- `scratch/clc-snapshot-baseline.before-win32-widgets-20261126.json`
