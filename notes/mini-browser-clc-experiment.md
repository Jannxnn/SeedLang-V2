# SeedLang CLC 迷你浏览器实验

日期：2026-11-30

## 结论

能写一个 SeedLang 驱动的窗口，显示预抓取或简单下载的 HTML 页面。它证明的是「SeedLang 能自绘 GUI 并解析简单标记」，不是「SeedLang 能替代浏览器引擎」。

本次走的是零改运行时路线：只用现有 win32.fillRect / drawText / 输入 builtin，以及现有字符串数组 builtin。没有新增 FFI、没有 WebView2/CEF、没有改 src/cli.ts 或 C 运行时。

## 新增文件

- examples/browser/mini_browser.seed —— 浏览器主体，约 380 行 SeedLang
- examples/browser/pages/home.html —— 本地首页
- examples/browser/pages/about.html —— 说明页
- examples/browser/pages/history.html —— 缺失能力清单页
- examples/browser/pages/fetched.html —— 由抓取工具生成的真实网页子集
- tools/fetch_page.js —— 用 Node 内置 fetch 把任意网页压成一行一个标签的 HTML 子集
- examples/browser/run_mini_browser.bat —— 一键 Seed 到 C 到 EXE 并运行
- build/mini_browser.c / build/mini_browser.exe / build/mini_browser.bmp —— 编译与验证产物

## 构建与运行

一键方式：双击 examples/browser/run_mini_browser.bat。

手工方式：

node dist/cli.js examples/browser/mini_browser.seed --compile-c --subsystem windows -o build/mini_browser.c

gcc -O2 -I tools/clc -o build/mini_browser.exe build/mini_browser.c tools/clc/sl_win32_rt.c -luser32 -lgdi32 -lwinmm -mwindows -municode -lm

抓取真实网页：

node tools/fetch_page.js https://example.com examples/browser/pages/fetched.html

界面快捷键：1/2/3/4 切页，4 是抓取页；B 后退；滚轮和上下键滚动；点击蓝色链接；ESC 退出。外链走 win32.shellExec 打开系统浏览器。

## 支持的 HTML 子集

title、h1、h2、p、li、br、a href。解析器只依赖 indexOf、substring、split、replace、trim、startsWith、charAt。长行用 cut 截断而不是换行，因为 drawText 每帧调用数要控制在 35 次以内。

## 验证结果

- Seed 到 C 编译成功，生成 C 约 380 KB，gcc-O3 直接产出 build/mini_browser.exe。
- 用 SEED_WIN32_AUTOCLOSE=1、SEED_WIN32_AUTOCLOSE_MS=800、SEED_WIN32_DUMP_BMP 无头运行，exit=0，导出 build/mini_browser.bmp。
- 截图确认：标题栏、地址栏、白色内容区、H1、正文、蓝色下划线链接、状态栏均正常，无乱码和重叠。
- 抓取工具实测 https://example.com 返回 200，生成 4 行 HTML 子集。

## 踩坑

1. 用了未定义的 DIM 颜色常量，生成的 C 报 sl_DIM undeclared，gcc 和 tcc 都拒绝。补上 DIM 定义即可。这类错误不是 CLC 编译器缺陷，是脚本里漏了全局名。
2. HTML 第一行 html/head 包装行如果用 stripTags 处理，会留下和 h1 重复的一行标题。解析器里显式跳过以 html 开头的行。
3. 函数内修改全局变量要写 clc:global-ok 注释，否则 CLC 的作用域推断会出错。
4. 函数返回 char* 时不能返回静态字面量，统一返回 substring、trim、replace 或字符串拼接产生的自有内存。
5. 右侧信息块原来放在 x=300，和左侧副标题尾端重叠；移到 x=430 后消失。
6. 地址栏 cut 取前 40 字符，长路径会被截短；这是刻意控制 drawText 宽度的取舍。

## 仍然缺失

- 没有嵌入浏览器控件：全仓无 WebView2、CEF、Chromium 实现。
- 没有语言层 FFI：external.ffi 只是宿主 JS API，seed 源码访问不到。
- CLC 原生侧无 HTTP、无 WebSocket；win32 只有 DIB 自绘。
- 没有文本输入控件，地址栏只能显示，不能手输网址。

## 后续两条路

1. 真要 AI 快速驱动网页：宿主 Node 加 Playwright 驱动 Chrome，SeedLang 通过 cap 注册 browser.navigate、browser.click、browser.snapshot 等工具，AgentRuntime 和 llmChat 负责决策。改动集中在新增桥接文件。
2. 真要独立 exe 自带网页控件：照 tools/clc/sl_gpu_rt.c 里 LoadLibrary 加 GetProcAddress 的模式，新写 WebView2 的 C ABI 包装 DLL，并在 src/cli.ts 增补 browser 星号 builtin 映射。工作量大，且会碰到运行时改动，需先备份。
