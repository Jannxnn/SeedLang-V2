# 自举现状（实测）

> 本文记录 **自举（self-host）链路的当前实测状态**，不是设计目标，也不替代历史里程碑文档
> [BOOTSTRAP_P0_BASELINE.md](./BOOTSTRAP_P0_BASELINE.md)。
> 结论以本仓库内可复现的命令与产物为准；若你的结果不同，请核对走的是哪条构建路径。
>
> 相关：CLC 代码生成中已定位并修复的类型推断缺陷（**不在自举链路内**）见
> [CLC_CODEGEN_FIXES.md](./CLC_CODEGEN_FIXES.md)。

## 0. 重要更新：根因已定位并修复（字符串双重转义）

> **下面 §1 中「重建路径不可用」已经找到根因并修复**，详见
> [BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md](./BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md)。
>
> 根因：`clc_cli_full.seed` 的 `tokenize()` 存的是**源码原文**（不反转义），
> 而 `gCExpr()` 又对同一串调用 `escapeCStr()` **再转义一次** ——
> 每个字符串字面量被**双重转义**，其中就包括编译器自己的词法器，
> 所以由该 seed 构建出来的编译器**连自己都解析不了**。
> 签入的 `clc_cli.exe` 来自 `clc.seed`（原文直通，正确），
> 这正是「签入的能用、重建的不能用」的原因。

修复后实测：

| 项 | 修复前 | 修复后 |
|---|---|---|
| 自举链断点 | **第 2 代**（`boot2.exe` 无法解析 seed） | **第 4 代**（前 3 代均 gcc 零错误、字符串正确） |
| 重建编译器的行为 | 不可用 | **20/20 程序 stdout 与签入编译器逐字节一致** |
| `tests/bootstrap` 固定点用例 | 拿不到 `boot2.c`，直接报错 | 如实 **SKIP**（能算出两个哈希并比较） |
| **TS 路径（路径 C）产物** | 570 报错 / **无二进制** | **可用**：`npm run verify:clc-ts` → **18/18 行为一致**（见 §44） |

仍阻塞「严格不动点自举」的是两件事：**整数推断不幂等**、**seed 解析器不认标注**，
见根因文档 §4。TS 路径另有"类型推断在同一表达式里混用两种表示"的问题，
见 [CLC_TYPE_ANNOTATIONS.md](./CLC_TYPE_ANNOTATIONS.md) §18。

验收可复现：`node tools/clc-bootstrap-acceptance.js`

## 1. 结论摘要

| 路径 | 结果 |
|---|---|
| **A. 使用仓库签入的 `selfhost/clc/clc_cli.exe`** | ✅ **可用**：**20/20 程序 stdout 一致**，且**生成的 C 逐字节相同**（`C-eq=YES`） |
| **B. 用 `clc.seed` 生成 C → 编译 → 得到编译器** | ✅ **可用 + 达到自举不动点**：重建出的编译器 **13/13 程序与签入编译器 stdout 逐字节一致**，且自举链在第 4 代**逐字节收敛** |
| **C. 用 TS CLC（`--compile-c`）直接编 `clc_cli_full.seed` → 编译** | ✅ **可用**：**18/18 可比较程序与签入编译器 stdout 逐字节一致** |

> ⚠️ **`selfhost/clc/clc_cli.exe` 不被 git 跟踪**（本地构建产物，`.gitignore` 的 `*.exe`）。
> 改动 CLC 的代码生成后必须重建它，否则路径 A 的 `C-eq` 会退化。
> 重建步骤见 [CLC_CODEGEN_FIXES.md](./CLC_CODEGEN_FIXES.md) §11。
> 2026-12-02 起 **哈希不一致默认就是 FAIL**（不再静默 SKIP），报错信息会直接给出重建命令。
> 2026-12-02 实测：`SEED_CLC_BOOTSTRAP_STRICT=1 node tests/bootstrap/test-clc-bootstrap.js`
> → **9 passed, 0 failed, 0 skipped**（此前是 8 passed / 1 skipped——不动点用例一直被 SKIP）。

### 1.1 🚨 这条门禁曾经「结构上不可能失败」（2026-12-02 修正）

上一轮修完超时后有个更根本的问题被翻出来：**为什么自举链从来不会自动报红？**
排查结果是四层叠加，每一层单独就足以让它永远绿：

| 层 | 位置 | 后果 |
|---|---|---|
| L1 | `.gitignore:21: *.exe` | `selfhost/clc/clc_cli.exe` 从不入库 → CI 干净检出**永远拿不到 stage0** → 必然 `CLC prerequisites -> SKIP` |
| L2 | `test-clc-bootstrap.js` 的 `if (h1 !== h2) return 'SKIP'` | 除非手动设 `SEED_CLC_BOOTSTRAP_STRICT=1`，否则哈希不一致**静默降级** |
| L3 | `test-suite.js` 把 `[SKIP]` + exit 0 视为「非失败」 | SKIP 既不进 passed 也不进 failed，汇总里连数字都没有 |
| L4 | 该用例 `tier: TIER_FULL` 且**没有 `timeout` 字段** | 默认 `npm test` 不跑它；`--full` 里又会撞上 120s 默认超时被**误杀成 Timeout**（真实耗时 ~270s） |

也就是说：**它在 CI 里跑不到，跑到了也会超时，不超时也会静默 SKIP，SKIP 还被当成通过。**
静默降级比没有门禁更糟——它会让人以为已经验过了。

修正（四条一起改，缺一条仍然会漏）：

1. **零二进制依赖的新门禁** `tools/verify-clc-fixedpoint.js`：不读任何签入二进制，
   从 `dist/cli.js --compile-c` 重建 stage0 再迭代到逐字节收敛。套件入口
   `tests/bootstrap/test-clc-fixedpoint.js`（`tier: TIER_FULL`，`serial`，`timeout: 1800`）。
   CI 的 `native-full` job 因此**真的会跑**这条链。
2. `test-clc-bootstrap.js` 的哈希不一致改为 `throw`（含重建命令的报错）。
3. `test-clc-bootstrap.js` 在套件里补 `timeout: 1800`（原 120s 必然超时）、`serial: true`。
4. `test-suite.js` 汇总新增 `Skipped:` 计数与**单独的 Skipped 清单**——SKIP 仍然不算失败
   （没有 C 编译器的机器要能跑测试），但**必须可见**。

实测（零依赖，`--from-source`，9m40s）：

```
TS CLC 编种子 -> s0.c                 ok   5.8s
gcc 构建 s0.exe                       ok   4.5s
gen 1: 编译种子 -> g1.c                ok   179.3s
gen 2: 编译种子 -> g2.c                ok   178.0s
gen 3: 编译种子 -> g3.c                ok   199.3s
★ 不动点：g2.c == g3.c（484909 字节，逐字节相同）
各代 C 大小: 484480 -> 484909 -> 484909
[PASS] 自举不动点（从源码重建，不依赖任何签入二进制）
```

> 为什么从源码要 3 代、而用签入 exe 只要 2 代：s0 是 **TS CLC** 的产物（全装箱 `SlValue`），
> 它的代码生成与种子编译器不同，所以 `g1 != g2`；收敛判据是「**存在相邻两代逐字节相同**」，
> 与从哪一代起步无关。
>
> ⚠️ **尚未在 Linux 上实跑过**：以上数据来自 Windows + MSYS2 gcc。工具已改用
> `resolveGcc()`（原写法 `findDefaultMingwGcc()` 在非 Windows 上恒为 null，会让工具在
> ubuntu CI 上直接 FATAL），`sl_runtime.h` 的 Windows 依赖都在 `#ifdef _WIN32` 里，
> 但 CI 首次运行仍需盯一次——**如果它红了，先分清是「平台假设」还是「真的不收敛」**。

> 完整记录见 [CLC_TYPE_ANNOTATIONS.md](./CLC_TYPE_ANNOTATIONS.md) §43–§47。复现：
> `npm run verify:clc-seed -- --chain 8`（路径 B：**13/13 PASS + 不动点 PASS**）、
> `npm run verify:clc-ts`（路径 C，**18/18 PASS**，另有 7/7 仅路径 C 的 `range` 用例）、
> `node tools/clc-bootstrap-acceptance.js`（路径 A，**20/20 PASS**）。
>
> 关于路径 B 的准确形态：`clc.seed` **不是** CLI 编译器（输入/输出路径写死），
> 真实链路是 `clc.seed →(stage0) seedRunner →(固定读 full seed) 完整编译器的 C → gcc → stageB`。

### 1.2 路径 B 也不再依赖签入二进制（2026-12-02）

同一次排查发现路径 B 是**同一种病**：`tools/clc-seed-bootstrap.js` 把 stage0 写死成
`selfhost/clc/clc_cli.exe`，而它被 `*.exe` 忽略 —— CI 干净检出永远没有，于是路径 B
**从来不在 CI 里跑**（不是跳过，是根本没注册）。

现在 stage0 有三种来源：

```
--stage0=auto    有签入 exe 就用，没有就从源码重建（默认）
--stage0=signed  强制签入 exe，缺失直接报错（给出改用 source 的提示）
--stage0=source  强制从源码重建
```

「从源码重建」= `dist/cli.js clc_cli_full.seed --compile-c -o stage0.c` → gcc → stage0.exe，
就是路径 C 已经验证过的那一步（约 10s）。产物是**完整 CLI 编译器**，接口与签入 exe
相同（`<in> <out>`），所以后面整条链路一行没改。

> 为什么不用更短的「TS CLC 直编 `clc.seed`」：那条也能成（实测产出 587KB C、退出码 0），
> 但 `--compile-c` 会顺带**运行**产物，而 `clc.seed` 的产物要跑满 180s 编完整种子
> （被 30s 超时打断），且它按写死的相对路径往 cwd 写文件。副作用比省下的那一步更贵。

**两种 stage0 证明的东西不同，结论文会写明参照是谁**（这条别再混读）：

| stage0 | 结论含义 |
|---|---|
| 签入 exe | `clc.seed` 重建的编译器与**签入编译器**一致（同一血脉两代对比） |
| 源码 stage0 | `clc.seed` 重建的编译器与 **TS CLC** 一致（自举 codegen vs TS codegen） |

实测（两种都 13/13）：

```
--stage0=source  → stage0 = TS CLC 从源码重建（零签入二进制）
                   13 用例 stdout 全同，4m57s
默认（签入 exe）  → 13 用例 stdout 全同，4m59s
```

已注册进套件：`CLC Path B (clc.seed rebuild)`（`TIER_FULL` / `serial` / `timeout: 1800`），
CI 的 `native-full` 因此覆盖了这条路径。

> 工具会在临时 cwd 里运行 `seedRunner`，不会污染仓库。

**结论：路径 A / B / C 三条都能产出行为正确的编译器，且与签入编译器一致；
自举链已收敛到不动点 —— 编译器能够逐字节重建自己。**

```
=== 自举链（stageB 再编 clc_cli_full.seed） ===
  gen 2: C=484909  gcc=ok  fixed-point=no
  gen 3: C=484909  gcc=ok  fixed-point=YES
  -> 达到不动点（本代生成的 C 与上一代**逐字节相同**）
--- 不动点编译器的行为验收（对签入编译器）---
  可对比 13 例，stdout 相同 13/13
```

> `C=` 的数值随生成 C 的写法变化（例如把 `sl_v_and(a, b)` 展开成短路形式就会变大；
> 逻辑运算符改用 GNU 语句表达式后又从 `C=210046` 涨到 `C=222554`，
> match 模式补齐后到 `C=226951`，当前 **`C=484909`**），
> **它不是基准**；判断只看 `fixed-point=YES`。

> ⚠️ **超时要跟着种子大小走**。`-O0` 构建的编译器编完整种子（当前 **233KB**）实测
> **179 / 178 / 199s**，签入编译器编同一份实测 **60s**。这两个数都曾超过工具里的默认超时
> （链 300s、测试首步 30s），把健康代码树误报成 `ETIMEDOUT` / `FAIL`。
> 已按实测值放宽：链 900s、测试首步 300s、自举编译 600s、gcc 300s、
> 套件里三条自举用例各 1800s。**种子每长一次都要重核这几个数。**
> **门禁报 FAIL 时先看是 `ETIMEDOUT` 还是真的语义差异。**

> 达成这一点的关键是 `tools/clc/sl_runtime.h` 的 `sl_to_str` 缺陷：
> 它对 **SL_INT / SL_DBL 返回 NULL**，而 `sl_v_add` 把 NULL 当字符串 `"null"` ——
> 于是装箱路径下 `print("n=" + 5)` 输出 `n=null`，而 `clc.seed` 自己就是靠
> "字符串 + 整数"拼生成代码的，第 4 代因此生成 `sl_v_arr_new_i64(null)` 并编译失败。
> 详见 §47.1。

### 1.3 第五层：`isRequired` 管不住"自己跳过"（2026-12-02）

把前四层修完之后，还剩一个洞：`isRequired: true` **只保证文件存在**，
而测试完全可以自己打印 `[SKIP]` 然后 `exit 0` —— 于是"必跑"变成一句空话。
`isRequired` 在 SKIP 面前没有任何约束力。

现在 SKIP 必须带**原因码**，用例可以声明允许哪些原因：

```js
// tests/test-suite.js
{ name: 'CLC Fixed-Point (from source)', ..., skipReasons: ['no-gcc'] }
```

```
[SKIP:no-gcc] 没有可用的 C 编译器     → 在名单内 → 记为 SKIP（汇总单独列出）
[SKIP:weird]                          → 不在名单 → 记为 FAIL
[SKIP]（没有原因码）                   → 声明了名单 → 记为 FAIL
[SKIP:whatever]（用例未声明名单）      → 不约束，保持历史行为
```

为什么必须这样：CI 的 `native-full` 装了 gcc，所以"没有 gcc"这种跳过在 CI 里
**不应该发生**；一旦发生，说明是别的东西坏了（`dist/` 没构建、脚本路径错了），
那就该红。只留"环境确实缺失"这一种合法跳过。

判定逻辑用四个假用例自证过（允许 / 原因不符 / 无原因 / 未声明）：

```
Passed: 0  Failed: 2  Skipped: 2
Failed tests:
  - B unexpected skip: unexpected skip: weird (allowed: no-gcc)
  - C no reason code: skip without reason code (allowed: no-gcc)
Skipped tests:
  - A allowed skip: [SKIP:no-gcc]
  - D undeclared: [SKIP:anything]
```

顺带修掉两个**参数边界**（都是"静默不跑"那一类）：

- `--chain abc`：`Number('abc')` 是 NaN，`for (gen = 2; gen <= NaN + 1; ...)` 一次都不执行，
  链没跑却照样打印 `[PASS] 自举链不动点`。现在直接 `[FATAL] --chain 需要正整数`。
- `--max-gens=abc`：同样 NaN，报的是"NaN 代内未收敛"，把人往"代码生成不幂等"上带。

超时边界也收紧了一处：两个套件 wrapper 的内部超时从 30min 改成 **25min**，
比套件的 `timeout: 1800` 早 5 分钟——这样超时是**脚本自己**打印诊断，
而不是被套件 kill 后日志里只剩一句 `Timeout`。

## 2. 什么是能工作的（路径 A）

```bash
# 用签入的编译器把一个 seed 编成 C，再用本机 C 编译器构建
selfhost/clc/clc_cli.exe examples/hello/hello.seed out.c
tools/tcc/tcc/tcc.exe -O0 -I. -Itools/clc -o hello.exe out.c
./hello.exe          # -> Hello World
```

`npm run test:bootstrap` 的 10 个 smoke 用例**全部通过**（10/10），这是当前自举回归的主要保障。

> ⚠️ 这 10 个用例跑的是**签入的 exe**，**不覆盖"从种子重建编译器"这条路径**。
> 因此测试全绿并不代表自举链路可重建——这正是本缺陷长期未被发现的原因。

## 3. 最小复现（缺陷在哪）

> ### ⚠️ §3–§9 为修复前的历史排查记录
>
> 以下几节描述的是 **双重转义根因定位并修复之前** 的状态。根因已找到：
> `clc_cli_full.seed` 的 `tokenize()` 存源码原文（不反转义），而 `gCExpr()` 又对同一串
> 调用 `escapeCStr()` 再转义一次，导致字符串字面量被双重转义；详见 §0 与
> [BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md](./BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md)。
>
> **当前实测状态一律以 §0 / §1 为准。** 以下内容仅作排查过程备查——
> 其中的「不可用 / 尚未定位 / 暂不建议自行修复」等结论**均已过期**。

用**两条路径**编译同一份输入并比对。输入：

```seedlang
x = 5
if x > 3 { print("big") }
```

**路径 A（签入 `clc_cli.exe`）—— 正确：**

```c
int main(int argc, char** argv) {
  x = 5;
  if (sl_to_bool(sl_v_gt(sl_int(x), sl_int(3)))) {
    sl_v_print(sl_str("big"));
  }
  return 0;
}
```

**路径 B（由 `clc.seed` 重建的编译器）—— 错误：**

```c
int main(int argc, char** argv) {
  x = sl_int(5);
  x = sl_int(5);      /* 赋值重复 */
  return 0;           /* if 与 print 整段消失 */
}
```

该产物**能编过、能运行，但不输出任何东西**——`if` 被静默丢弃。**是静默错误，不是报错。**

## 4. 缺陷的精确特征

由 `clc.seed` 重建的编译器有以下几个可复现症状。**它们应是同一缺陷的不同表现。**

### 4.1 数组字面量的每个元素都变成第一个元素

输入：

```seedlang
xs = [10 20 30]
for x in xs { print(x) }
```

| 编译器 | 生成的数组 |
|---|---|
| 签入 `clc_cli.exe` | `sl_int(10), sl_int(20), sl_int(30)` ✅ 运行输出 `10 20 30` |
| `clc.seed` 重建的 | `sl_int(10), sl_int(10), sl_int(10)` ❌ **20/30 变成 10** |

### 4.2 字符串字面量变成左侧变量

输入 `c = "m"` / `if c >= "a" && c <= "z" { print("lower") }`：

| 编译器 | 生成 |
|---|---|
| 签入 `clc_cli.exe` | `sl_v_ge(c, sl_str("a"))` ✅ |
| TS CLC（`--compile-c`） | `sl_str_ge(sl_c, "a")` ✅ |
| `clc.seed` 重建的 | `sl_v_ge(c, c)` ❌ **字面量变成 `c`** |

### 4.3 第一条语句之后的语句被丢弃

| 输入 | 签入 exe | `clc.seed` 重建的 |
|---|---|---|
| `a = 5` / `print(a)` | 赋值 + print | `a = sl_int(5);` **两次**，print 丢失 |
| `print(1)` / `a = 5` | print + 赋值 | `sl_v_print(sl_int(1));` **两次**，赋值丢失 |
| `a = 5` / `b = 7` | 两个赋值 | 两个赋值（此例正常） |
| `a = 1` / `b = 2` / `c = 3` | 三条 | 三条（此例正常） |

**规律：只输出第一条语句且它会重复出现；其后语句静默消失。**
两条语句都被正确解析（`ast.body` 计数正确）——问题出在**代码生成阶段的语句遍历**。

### 4.4 产物可能根本不可用

`clc.seed` 重建的编译器在 §4.1 那个 `for` 循环用例上，产物**编译失败或运行无输出**。

### 4.5 规模放大后

| 产物来源（输入均为 `clc_cli_full.seed`） | 大小 | 垃圾表达式 | 可用性 |
|---|---|---|---|
| 签入 `clc_cli.exe` | 170,159 B | 0 处 | ✅ |
| `clc.seed` 重建的编译器 | 97,394 B | 454 处 `sl_v_ge(c, c)` | ❌ |

## 5. 为什么两条重建路径都不通

- **路径 B**：`clc.seed` 自身的代码生成有缺陷（§4），它生成的编译器必然不可用。
  注意缺陷**不在 TS CLC 的表达式生成**（§4.2 显示 TS CLC 对该表达式完全正确），
  而在 `clc.seed` 这一层的生成流程。
- **路径 C**：TS CLC 虽对小输入正确，但对 `clc_cli_full.seed` 这个规模会产出**类型不正确的 C**
  （TCC 报多处 `assignment makes pointer from integer without a cast`），编译能过但**运行即崩**
  （`Parse error: unexpected token 0`）。

即：**TS CLC 还不足以编译这个规模的程序；`clc.seed` 的代码生成目前是坏的。**

## 6. 已排除的可能（避免重复排查）

- **不是 TS CLC 的表达式生成问题**：§4.2 已证明 TS CLC 对同一表达式正确。
- **不是 TS CLC 的 `for-in` 代码生成问题**：实测 TS CLC 把 `for x in [..]` 正确生成
  带编码分派的循环，产物运行输出 `10 20 30` / `n=3 s=60`。
- **不是 `clc_cli_full.seed` 本身的问题**：签入的 `clc_cli.exe` 编译它得到 170 KB 正确产物。
- **不是缺少 `sl_exit` 运行时符号**：该符号已补齐（见 `tools/clc/sl_runtime.h`），
  且它只影响链接期，与本缺陷的"语句丢失/取值错误"无关。
- **不是 C 编译器问题**：同一编译器（仓库自带 TCC）能正确构建路径 A 的产物。

## 7. 未定位的具体代码位置（如实说明）

**`clc.seed` 中导致 §4 症状的具体代码位置尚未定位。** 已确认的相关事实：

- 缺陷在 `clc.seed` 自身的代码生成（不是 TS CLC）；
- 症状是"元素序列生成时每项取到第一项的值" + "语句遍历只输出第一条"；
- 相关函数：`compileToC`（`mainBodyStmts` 构造与循环）、`gCStmt`、`gCExpr`；
  循环写法本身（`for s in mainBodyStmts { mainCode = mainCode + gCStmt(s 1) }`）**看起来正确**。

尝试过的诊断路径均受阻：

- 直接替换 `clc.seed` 的输入：会破坏其内部的**模板字符串**（该文件使用反引号模板）；
- 用 `clc_cli_full.seed` 走 argv 驱动：当前 CLI **不支持向脚本传递 argv**（额外参数被当作文件名）；
- `--eval` 注入：命令行引号会被 SeedLang 解析器吞掉；
- 换用系统 gcc 以排除 TCC 限制：**本机 gcc 静默失败**（`exit=1`，无诊断输出）。

**要定位需在 `clc.seed` 的语句/元素生成处插桩**，而这需要一个能传 argv、且 C 工具链正常的环境。

## 8. 为什么暂不建议自行修复

修复者在动 `clc.seed` 时会遇到一个**闭环困境**：

1. 改了 `clc.seed` → 需要用**签入的 exe** 重新生成 `clc_cli_full.c` → 编译出新的 exe；
2. 但**签入的 exe 才是能正确工作的那个**，而"从 `clc.seed` 重建"这条路本身是坏的
   （§4）——也就是说**你无法用 seed 验证对 seed 的修改**；
3. 唯一可用的验证手段是签入 exe（它编译的是 `clc_cli_full.seed`，不是 `clc.seed`），
   以及 `test:bootstrap` 的 10 个 smoke 用例——**它们都不覆盖本缺陷**。

因此在缺陷定位清楚之前，修改 `clc.seed` 缺少可靠的验证闭环。建议：
**先在工具链正常、且能向脚本传 argv 的环境中完成定位，再谈修复。**

## 9. 对使用者的建议（当前状态，2026-10 复核）

- **需要 CLC 功能时，三条路径都可用**（§1 附复现命令）：
  - 路径 A：直接使用签入的 `selfhost/clc/clc_cli.exe`；
  - 路径 B：`npm run verify:clc-seed`（加 `--chain 8` 继续迭代到逐字节不动点并做行为验收；
    干净检出/CI 加 `--stage0=source`，见 §1.2）；
  - 路径 C：`npm run verify:clc-ts`（TS CLC 直编完整 seed 并构建验收）。
- 若要修改 `selfhost/clc/*.seed`：改完用 `npm run verify:clc-seed` 做行为验收
  （工具在临时目录运行，不污染仓库）。注意 `npm run test:bootstrap` 的 10 个 smoke
  用例只覆盖**签入 exe**，不覆盖"从 seed 重建"路径，不能单独作为重建链路的保障。
- "自举已打通"的表述在当前状态下对路径 A / B / C **均成立**，实测数据见 §1。
