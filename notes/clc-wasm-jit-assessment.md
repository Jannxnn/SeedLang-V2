# CLC → WASM in-process JIT 评估（2026-11-29）

## 结论先行

**链路已跑通，但在当前负载上找不到 wasm 相对 VM 自带 JS JIT 的速度优势。**
wasm 加速岛的价值不在"比 V8 快"，而在：

1. 可移植确定性：结果不依赖 V8 的形状命中 / tier-up 运气；
2. 语义 oracle：可作为三后端对照的独立第四路，验证 JS JIT 是否算错；
3. 性能下限稳定：不受 `runFast` 巨型分派函数不被 JIT 的影响。

如果目标是"让 SeedLang 脚本更快"，当前最有效的仍是 `--compile-c` 整程序原生，
或用 VM 已有的 leaf/loop JS JIT；wasm 热点 JIT 现阶段是**架构验证**，不是性能主线。

## 已实现

- `tools/clc-jit-wasm.js`：CLC 生成 C → 严格抽取 `sl_hot` 函数体 → token/调用白名单
  guard → 拼极简 shim → clang wasm32 → Node `WebAssembly` 进程内同步调用。
  缓存 key 含编译器指纹 + 源码 + clang 版本；冷编译 ~1s，命中 ~165ms。
- `src/runtime/vm/clc_jit.js`：VM 内函数级 hook，开关 `SEED_CLC_JIT=1`。
  参数 guard 失败 / 编译失败 / wasm 异常一律回退字节码；一次异常永久关闭 hook。
- `src/runtime/vm/run_fast.js`：4 参数调用点插入 hook。
- 门禁：`verify:clc-jit-wasm`、`verify:clc-jit-vm`、`bench:clc-jit-wasm`。
- 语义对照样例：`tests/jit/hot_loop_parity.seed`、`hot_loop_vm_clc.seed`、`hot_loop_guard.seed`。

## 为什么没有速度优势（实测，别再重复试）

对以下形态逐一测过，VM 都能把 `hot` 编译成 JS 原生函数（`_nativeFn=object`）：

| 函数形态 | leaf/localCount | VM 是否 JIT | wasm vs plain |
|---|---:|---:|---:|
| 简单数值循环 | 6 | 是 | ~1.0x |
| 24 局部变量 | 29（超 leaf 阈值 20） | 是（loop-JIT 兜住） | 0.68x（wasm 更慢） |
| 带 break 的循环 | 7 | 是 | 无优势 |
| 双层嵌套循环 | 7 | 是 | 无优势 |
| 多分支 if/else | 7 | 是 | 无优势 |
| 自递归 | 4 | 是 | 无优势 |

关键数据：

- `wasm.call` 本身 100000 次仅 11ms（极快，不是 wasm 慢）；
- 端到端冷启动：clang 编译 ~3.7s；缓存命中 plain 1.03s vs wasm 1.02s；
- 之前误读的 4.7s 是 clang 冷编译，不是 wasm 执行慢。

VM 的 leaf-JIT + loop-JIT + 融合指令叠加后覆盖极强，`localCount>20` 这类
leaf 限制被其它路径兜住。找"leaf-JIT 盲区"这条路已证伪，不要再试。

### 关于"hook 拆掉 fast path 导致倒退"——已证伪并修正

早先推测 hook 里 `vm._jitFastPath = null; vm._tinyFastPath = null` 拆掉了
整程序 fast path，导致端到端倒退 24%。**这个前提是错的**：
`maybeInstall` 在 `run_entry.js` 的首次执行分支里调用，此时两个 fast path
都还是 `null`（probe 用 `typeof` 看到 object，实为 `null` 被误读）；
运行结束后才由 loop JIT 构建。所以那两行清空是 no-op。

用三组对照隔离真实原因（20000 次 hot）：
```
plain     642ms   无 hook
noactive  845ms   hook 安装 + wasm 编译，但从不调用  → +203ms
jit       882ms   wasm 激活                          → 仅 +37ms
```
倒退几乎全部来自**一次性 wasm 编译**（缓存命中 ~200ms / 冷 ~3.7s），
不是 wasm 调用慢，也不是 fast path 被拆。

**修法（已落地）**：编译改为 lazy。安装阶段只标记 `_clcJitPending`，
`run_fast` 首次看到 hot 调用、且调用次数达阈值（默认 4）时才真正编译并绑定。
效果：
- 短脚本（只调 hot 1 次）不触发编译：plain 303ms vs jit 321ms（噪声级）；
- 热脚本不再倒退：plain 697ms vs jit 650ms（ratio 1.07）；
- 门禁仍全绿（wasm 在达到阈值的样例上正常激活）。
改动文件：`src/runtime/vm/clc_jit.js`（lazy 编译 + getWasm 闭包）、
`src/runtime/vm/run_fast.js`（hook 条件加 `_clcJitPending`）。

## 语义边界验证（VM JIT 当前是干净的）

```
1/0     解释器 / VM 都报 Division by zero
5%0     解释器 / VM 都报 Division by zero
"a"+1   解释器 / VM 都得 "a1"
```

历史上整程序 JIT 因把 `1/0` 静默算成 Infinity 被暂停（见 run_entry.js 注释），
当前默认关闭它是对的。wasm 可作为将来恢复整程序 JIT 时的对照基线。

## wasm 路线的已知边界

- 白名单只吃纯标量函数体：`sl_vN`/`sl_iN` 局部变量 + `sl_arr_get_dbl` 读取；
  出现任何其它函数调用 / 全局写入都被 guard 拒绝并回退。
- 数组需从 VM 值拷贝进 wasm 线性内存，大数组场景拷贝成本未评估。
- 热触发靠源码 directive + 固定阈值 4，未接运行时类型反馈 / 自适应阈值。
- 未做对象 / 字符串 / 闭包。

## 建议的下一步（按价值排序）

1. **把 wasm 定位成语义 oracle**：加一个 `verify:jit-oracle` 门禁，
   用 wasm 结果对照解释器 / VM / CLC，专门覆盖 JS JIT 易错的边界
   （除零、字符串拼接、浮点边界、嵌套循环），为将来恢复整程序 JIT 兜底。
2. 若要追速度，先修 hook 与整程序 fast path 的冲突：只在 fast path 不存在时
   才安装 wasm，避免对已被整程序 JIT 覆盖的脚本倒退。
3. 扩展白名单到对象/字符串闭包前，先评估拷贝成本，别为 coverage 牺牲正确性。

## 四路语义 oracle 门禁（已落地）

`tools/verify-jit-oracle.js`（npm: `verify:jit-oracle`）：同一组数值热点样例，
四路独立执行并比对：AST 解释器 / VM / CLC 原生 / wasm。
样例覆盖 linear、branch、nested-loop、break、manyvars、float-scale 六种形态，
容差 1e-9。实测 **6/6 四路一致**。

配套修复：CLC 的数组读取已演进成"编码分派"形态
（`SL_ENC_I32/I64` 快路径 + `sl_arr_get` fallback + `__restrict__` 临时指针），
旧的极简 shim 编不过。wasm shim 已升级：
- 匹配当前 `SlArray` ABI（encoding/union/len/cap/refcount）；
- 提供 `SL_ENC_*` / `SL_LIKELY` / `sl_arr_get` / `sl_arr_get_slow`；
- JS 侧数组统一编码为 `SL_ENC_F64`，I32/I64 分支不会命中；
- 缓存键升到 `seed-clc-jit-wasm-v2-array-abi`。
guard 也从白名单改为黑名单（白名单跟不上 CLC ABI 演进），
只拒绝分配/IO/全局写入等真正危险的符号。

这个 oracle 是 wasm 路线当前最实在的价值：为将来恢复被暂停的整程序 JIT
提供确定性对照基线。

## 一句话

链路通了、门禁全绿、语义四路一致；但"更快"没兑现。
这是一个合格的架构原型和语义 oracle，不是一个已经盈利的性能优化。
