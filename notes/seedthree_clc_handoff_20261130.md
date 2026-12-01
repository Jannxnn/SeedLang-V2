# SeedLang seed-three 场景图库端到端收口（2026-11-30）

## 结论先行

Three.JS 风格场景图库 `examples/clc/seedthree.seed` 与验收 demo `examples/clc/seed_three_demo.seed` 已在本机 CLC 链路端到端跑通：gcc-O3 直接产出 Win32 exe，无头模式在第 60 帧导出 1280x720 BMP（3,686,454 bytes），画面中可见地面、高台与方块阵列。三项全量回归全绿：主测试套件 1824/1824、CLC 特性探针 56/56、自举烟测 10/10。源码改动前已备份 `examples/clc/seedthree.seed.bak-20261130`，可单独回滚。

## 收口动作

- 清理 `src/cli.ts` 两处遗留调试插桩（`[clcdbg:et-iv]` / `[clcdbg:callrecv]`），全文件 grep 清零；`npm run build` 0 错误。
- 重新编译：`node dist/cli.js examples/clc/seed_three_demo.seed --compile-c --subsystem windows`，产物 `examples/clc/seed_three_demo.c` / `.exe`。
- 无头出图：`SEED_GPU_DUMP_BMP=examples/clc/seed_three_demo_out.bmp SEED_GPU_DUMP_FRAME=60 examples/clc/seed_three_demo.exe`，退出码 0，BMP 大小合理。
- 全量回归：`node tests/test-suite.js` 1824/1824；`npm run verify:clc-feature` 56/56；`npm run test:bootstrap` 10/10。

## F1–F7（前会话修复，本轮重跑无回归）

F1 成员链扫描不把类实例字段钉成 SlMap 指针；F2 Member 链字段类型沿类属性表流转；F3 链式接收者方法调用按声明链分派；F4 类字段数组字面量元素类型登记；F5 函数内给全局赋类实例时同步全局声明；F6 类构造调用表达式返回类指针；F6b while 块内首次赋类实例也注册；F7 方法局部浮点单调细化。另修正语料扫描排除 examples/browser。

## 本轮新踩的坑（写 CLC 库必读）

1. 几何池偏移乘 6：`s3GO` 存的是 `s3GV` 的浮点下标，不是顶点序号。写成 `base=(start+i)*6` 会读到别的顶点的法线，画面只剩一条竖线。正解 `base=start+i*6`。数值探针：首个盒子顶点应为 -256,0,256，错版是 256,384,-128。
2. Win32 头把 near/far 当宏：类字段 `this.near/far` 生成 `self->near = ...` 直接编译失败。改名 `nearZ/farZ`。
3. 链式字段读必须以 this 为根：给函数形参标注类类型也不够，`mesh.position.x` 仍生成 map 读；搬进 `Mesh.pack()` 用 `this.position.x` 才走结构体。链式方法调用同理：`this.kids[i].pack()` 可分派，先落到局部变量再调会变 sl_unknown。
4. 方法局部类型推断只看第一遍：从 this 字段或函数调用拿到的 double 会被声明成 long long；赋值末尾加 `+ 0.0` 作 double 证据。函数返回类型标注只管函数，不管方法局部声明。
5. 函数内 push 的数组不登记元素类型：`s3GV = []` 配函数内 push，读点仍生成整数访问器；改成 `s3GV = [0.0]` 后，带 double 返回标注的顶层读取器才生成浮点访问器。
6. 方法局部必须加库前缀：CLC 裸赋值按名判全局，用户顶层若有 g/i/nv，库方法同名局部会写穿成全局。库内统一 `s3g/s3i/s3nv/s3px`。本轮试过 `let i = 0`，反而让类方法后续局部丢声明，未采用。
7. 类内调用点不提供浮点构造证据：`Vec3(0 0 0)` 会把 Vec3 构造形参钉成整数；所有 Vec3 构造一律传浮点字面量，方向向量用 `this.light.dir.set(0.55 -0.8 0.35)` 直接喂字面量。
8. 渲染循环收进 `Scene.render()`：顶层 `s3Render(scene: Scene)` 只做分派；直接以数组元素调 `isVisible()` 与 `pack()`，不经局部变量。

## 文档同步与回滚

本地正文已写入 `docs/CLC_CODEGEN_FIXES.md` 第 21 节、`examples/README.md` 与 `CHANGELOG.md`。库改动前备份在 `examples/clc/seedthree.seed.bak-20261130`；生成的 C / exe / BMP 均可由上面的编译命令重建。未执行任何 git commit，未刷新 CLC 生成快照基线。

## 追加：光照/几何/颜色三连 bug（同日修复）
- 用户问「场景为什么没光照」，A/B 定位到三个独立 bug，全部修复于 `seedthree.seed`：
  1. `Scene.init()` 光源方向 `dir.set(0.55 -0.8 0.35)` Y 为负 → 地面 `dot(n,l)=-0.8` 被 saturate 成 0；改 `+0.8`。A/B：litPct 48%→100%。
  2. `Scene.render()` 里 `s3VI = 0` 被 ACAE 局部化成 `_wl_s3VI`，没写回全局；`Mesh.pack()` 读全局累加值 → 后续 Mesh 写到 s3VB 尾部但 `gpu.mesh` 读数组头 → 只剩地面。正解：顶层函数 `s3ResetVB()` 封装重置。解释器场景 dump（scratch/probe_scene_dump.seed）22 个 Mesh 数据全对，证明是 CLC 生成侧问题。
  3. `Material.colorCode()` 用 `(ri<<16)|(gi<<8)|bi`（高字节 R），运行时解码是低字节 R（sl_gpu_rt.c:5460）→ R/B 互换；改 `(bi<<16)|(gi<<8)|ri`。A/B：maxR/maxB 170/241→241/177。
- 最终出图 `examples/clc/seed_three_demo_out.bmp` 已更新（金字塔橙黄渐变、6 个黄色发光方块可见）。
- 回归：1824/1824、56/56、10/10 全绿。备份 `examples/clc/seedthree.seed.bak-prelight-20261130`（三 bug 修复前）。
