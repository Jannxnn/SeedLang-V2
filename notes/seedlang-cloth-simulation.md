# SeedLang 布料物理模拟：实现与踩坑（2026-11-23）

> 与知识库已有《SeedLang 物理引擎交付与踩坑复盘（2026-11-15）》的关系：
> 那篇是**刚体**（SAT 碰撞 + 冲量求解器），本篇是**柔体布料**（Verlet + 距离约束松弛）。
> 本篇的坑 2/3 是那篇 §4.10「顶层按名字串味」与 §4.12「数组预分配」结论的再次印证，
> 坑 4（Verlet 能量累积）与坑 5（VM 静态检查）是本次新发现。

## 结论

用纯 SeedLang 写了一个 Verlet 质点弹簧布料模拟（`scratch/cloth_wind.seed`）：
520 质点、2892 条约束（结构/剪切/弯曲）、重力 + 时变风场 + 球体/地面碰撞、
按应变着色的 PPM 输出。解释器与 VM 后端都跑通 96 帧；VM 因沙箱边界不含文件 IO。

产物：`scratch/cloth/cloth_contact_sheet.png`（六帧对比）、`frame_*.png/.ppm`、
`cloth_frames.json`（质点坐标序列）。

## 实现要点

- 浮点状态全部放顶层平行数组（segX/segY/segPX/segPY），符合 CLC 友好约束。
- Verlet 积分：`x' = x + (x-px)*damp + a*dt²`，约束用 Gauss-Seidel 松弛 8 次。
- 三类约束：结构 stiff=1.0、剪切 0.55、弯曲 0.22。
- 应变 = 当前长度/静止长度 - 1，映射蓝→青→黄→红。
- 输出 P3 PPM 纯文本，再用 `scratch/cloth/ppm2png.js`（Node zlib，零依赖）转 PNG。

## 踩坑记录（按发生顺序）

1. **空数组不能用索引赋值扩容**：`pixR[p] = 14` 写进 `[]` 全部变成 null，
   生成的 PPM 是 `null null null`。必须先 `push` 预分配到位。
2. **顶层名字是文件级全局**：主循环变量 `f` 被 `drawLine` 内的同名局部变量污染，
   输出 `frame 0.9997...` 而非 `frame 0`，且只存了一帧。把主循环改名 `frameNo` 解决。
   这印证了工作记忆里"顶层别用短名"的约束——不仅 CLC，解释器也共享全局。
3. **建约束必须在所有点就位之后**：第一遍 push 点的同时建约束，会引用尚未 push 的
   后续点，rest 算成 null/NaN，布料直接炸开（线条乱飞）。拆成两遍后正常。
4. **Verlet 能量累积会爆炸**：初始参数（damp=0.992、wind=620）下，前两帧正常，
   第三帧整体飞出画面（y 变负）。修复：damp 降到 0.978、wind 降到 260、
   迭代升到 8，并给每步速度加 `vmax=6.0` 限幅。
5. **VM 检查器是 AST 级的**：即使 `writeFile` 调用在从未被调用的函数体里，
   也会触发 `Undefined variable: writeFile`。这是上一轮"编译期静态检查"的预期行为，
   不是误报——VM 按设计不提供文件 IO。

## 复现

```bash
cd G:/Seed
node dist/cli.js scratch/cloth_wind.seed
for f in scratch/cloth/frame_*.ppm; do node scratch/cloth/ppm2png.js "$f" "${f%.ppm}.png"; done
node scratch/cloth/make_sheet.js   # 六帧对比图
```

VM 侧（去掉文件 IO 后）：`node dist/cli.js --vm scratch/cloth/cloth_vm.seed`
