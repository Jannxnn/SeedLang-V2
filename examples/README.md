# Examples（CLC + Win32 对照）

[← 返回根 README](../README.md)

本目录已 **收窄**：仅保留 **C 后端（CLC）** 与 **Win32 / 对照基准** 相关示例。`--web` 运行时 / 跨栈 compare / 大型浏览器游戏 / sandbox / deliverables 脚本等已移除（`browser/` 不属 Web 运行时，是用能力前门驱动外部浏览器的示例，见下）；稳定性 golden 见 **`tests/deliverables/fixtures/stability-check/`**。

## 布局

- **`hello/`**：最小 `print`、**文件读写式「输入」**（`io_read_file.seed` + `hello_input.txt`），README「Hello World」与 clone 后验证用
- **`browser/`**：用 `browser.*` / `llm.chat` 能力前门驱动真实浏览器的示例（不是上面说的已移除的 `--web` 运行时；由宿主桥 `tools/seed-browser-bridge.js` 提供同步原语）：
  `agent_browser.seed`（单步）、`agent_browser_multistep.seed`（模型给候选、宿主掌舵的 while 循环）、`pages/agent_form.html`（本地表单页）
- **`clc/`**：`.seed` 源（含 `win32_smoke`、`physics_demo_clc`、迷宫 Win32、`raiden_win32` 等）、`run_*_win32.bat`
  - **`seedthree.seed` / `seed_three_demo.seed`**：Three.JS 风格场景图库（Vec3/Material/Mesh/Scene + `s3Box`/`s3Plane` + `gpu.*` 渲染器）与验收 demo。编译：
    `node dist/cli.js examples/clc/seed_three_demo.seed --compile-c --subsystem windows`；
    无头出图：`SEED_GPU_DUMP_BMP=out.bmp SEED_GPU_DUMP_FRAME=60 examples/clc/seed_three_demo.exe`。
    写库前先读 `docs/CLC_CODEGEN_FIXES.md` §21 的 CLC 类型/作用域坑。
- **`particle_bench_win32/`**：`particle_bench.cpp` + Rust，与 `examples/clc/win32_stress_sustained.seed` 语义对齐（见 `npm run verify:particle-bench-consistency`）

## 常用命令（仓库根）

```bash
npm run build
node dist/cli.js examples/hello/hello.seed
node dist/cli.js examples/hello/io_read_file.seed
node dist/cli.js examples/clc/test_clc.seed
node dist/cli.js --compile-c examples/clc/physics_demo_clc.seed
npm run verify:clc-win32
npm run compile:game:dungeon-win32   # → dist/dungeon_win32.c
npm run run:clc-seed                 # 自举：selfhost/clc/clc.seed
```

## 维护

- 新增示例优先放在 **`examples/clc/`** 子目录并附带简短注释（如何编译 / 依赖 gcc 或 Win32）。
- **勿再引入** 依赖 `SeedLangVM`（`src/runtime/vm.js`）的示例脚本。
