# SeedLang 三后端 BUG 审查（2026-11-24 晚）

范围：最近几轮修复的高风险区（动态字段降级 / null 变量登记 / 数字格式 / tcc 兜底），
用 12 个对抗性用例逐字比对解释器、VM、CLC（`--compile-c --run`）。
结果：**5 个用例三后端一致，7 个有真实差异**。用例与对比脚本在
`%TEMP%/sl/bugs/`（12 个 `.seed` + `compare.py`），可直接复现。

## 结论清单（按严重度）

| # | 现象 | 后端 | 复现 | 根因 / 位置 |
|---|---|---|---|---|
| 1 | 函数内 `let` 一律 `Undefined variable` | VM | `fn f(){ let z = 1; return z }` | 与 null 无关，`let z = 1` 也一样。VM 编译/执行未登记函数内 `let` 声明。 |
| 2 | 动态字段做闭包实参得到 `0` | CLC | `g = fn(x){return x}`；`g(p.a)`（p.a=7）→ `0`，解释器 `7` | 生成 `sl_closure_call1(sl_g, SL_ARGV((SlValue)(sl_p->a)))`，传参链没对齐动态字段（dyn_call.c:5951）。 |
| 3 | 动态字段赋给方法局部量后丢失 | CLC | `t = this.a; return t + 1`（q.a="t"）→ `1`，解释器 `t1` | 局部 `t` 未登记为动态：生成 `long long sl_t; sl_t = sl_to_int(self->a)`，打印走 `%lld`。 |
| 4 | 字段在两种指针类型间冲突 → 生成类型错配 | CLC | `P([1 2])` + `P({"k":3})` | 降级判据只认「数字 vs 指针」，`SlArray*` vs `SlMap*` 漏判；生成 `sl_display_arr(sl_p->a)` 但 `sl_p->a` 是 `SlMap*`，gcc 拒绝后**降级 tcc"通过"**（静默错值风险）。`src/cli.ts` 的 `classFieldTypeEvidence` 降级块。 |
| 5 | 动态字段取负编不过 | CLC | `-p.a` → `wrong type argument to unary minus` / tcc `operation on a struct` | `cExpr` 的 Unary 分支没检查 `exprType === 'SlValue'`，生成 `-(SlValue)`。 |
| 6 | 动态局部量 `return z` 得到 `0` | CLC | `fn f(){ let z = null; print(z); return z }` → 打 `null` 但返回 `0` | 返回生成 `sl_to_int(sl_z)`，函数返回类型仍是 `long long`。 |
| 7 | `format("{}", x)` 原样输出 | VM | `format("{}",7)` → `{}`，解释器 `7` | VM 内置只实现 `$1` 占位（`src/runtime/vm/builtins/ai_async.js:69`），`{}` 未实现。 |
| 8 | `[CLC WARNING] CONST: pending=0 vdCount=2` 混入用户警告 | CLC | 含 const 折叠的程序 | `src/cli.ts:18902` 一行调试 `clcWarnings.push` 未删，属噪音。 |

## 判据与背景

- 对比用例：`dyn_arr` / `null_once` / `num_edge` / `acae_write` / `arr_acae` 等 5 项三后端逐字一致，
  说明上一轮的 null 登记、数字格式、ACAE 读写守卫没有回归。
- #2~#6 都出自上一轮「冲突字段降级为 `SlValue`」只走通了「构造 → 字段读 → 外部赋值」这条主链，
  闭包实参、方法局部量、指针间冲突、一元运算、`return` 五条支路没覆盖。
- #1、#7 是 VM 的既有缺口，与本轮 CLC 改动无关，但被这次对抗用例顺带发现。
- #4 最危险：gcc 拒绝后回退到 tcc 能编出二进制，但类型错配读的是错误内存，
  **静默错值比编译失败更危险**。

## 未改动

本次仅审查，未改任何源码；上述 8 项是否修、按什么顺序修，待用户确认。

## 后续：18 个对抗用例已全部收口（2026-11-24 第七轮）

第六轮修完上表 8 项 + 2 个新发现，仅剩 `0 / 0` 除零语义。第七轮继续修完：

- VM：`division error` → `Division by zero`（含 try/catch 错误值）；
  `OP.MOD` 补零除数检查；常量折叠的 `% 0` 不再算成 `NaN`；
  loop-JIT 只在除数是非零常量时发射 `/` `%`，否则回退字节码路径。
- CLC：新增 `sl_div_dbl/sl_mod_i64/sl_mod_dbl`，动态值路径不再把除数替换成 1；
  抛出走 `sl_promise_throw`（生成代码 try/catch 用的是 `sl_catch_buf`，不是
  `sl_throw` 的 `sl_try_cur`）。
- 新增 `tests/unit/test-division-by-zero.js`（10 项，三后端逐字比对）。
- 详见 `docs/CLC_CODEGEN_FIXES.md` §36。
