# 自举失败的根因：字符串转义被处理了两次

> 本文记录一次**已定位并已修复**的根因（不是推测，均有可复现命令与产物）。
> 相关：[BOOTSTRAP_STATUS.md](./BOOTSTRAP_STATUS.md)、[CLC_TYPE_ANNOTATIONS.md](./CLC_TYPE_ANNOTATIONS.md)。

## 1. 结论（一句话）

`selfhost/clc/clc_cli_full.seed` 的 `tokenize()` 把字符串字面量**按源码原文**存进 token，
而 `gCExpr()` 又对同一串调用 `escapeCStr()` **再转义一次** —— 于是每个字符串都被**双重转义**。

后果：**任何由该 seed 构建出来的编译器，都会把它读到的每一个字符串字面量写坏**，
其中就包括它自己的词法器（`escapeCStr` / `tokenize` 的字符判断）。
所以它**连自己都解析不了**，自举必然失败。

签入的 `clc_cli.exe` 为什么可用？因为它来自**另一份源码** `clc.seed`：

```seed
// selfhost/clc/clc.seed:565  —— 原文直通，不调用 escapeCStr，天然正确
if expr.type == "StringLiteral" { return "sl_str(\"" + expr.value + "\")" }
```

```seed
// selfhost/clc/clc_cli_full.seed:1085  —— 对原文又转义一次
if expr.type == "StringLiteral" { return "sl_str(\"" + escapeCStr(expr.value) + "\")" }
```

这就解释了长期存在的矛盾现象：**签入的二进制能用，但用仓库源码重建出来的编译器不能用**。
不是类型推断不够好，而是**字符串被写坏了**。

## 2. 证据

### 2.1 三方对比

输入（SeedLang）：

```seed
print("a\\b")
print("q\"q")
print("line1\nline2")
```

| 编译器 | 对 `"a\\b"` 的产出 | 判定 |
|---|---|---|
| `clc_cli.exe`（签入，源于 `clc.seed`） | `sl_v_print(sl_str("a\\b"))` | ✅ 正确 |
| 由 `clc_cli_full.seed` 重建（修复前） | `sl_v_print(sl_str("a\\\\b"))` | ❌ 双重转义 |
| TS CLC（`--compile-c`） | `printf("%s\n", "a\\b")` | ✅ 正确 |

### 2.2 生成链前后对比

修复前：

```
clc_cli.exe(seed) -> a.c (170159) -> gcc -> a.exe      ✅ 可用
a.exe(seed)       -> boot2.c (170164) -> gcc -> boot2.exe
boot2.exe(seed)   -> ❌ Parse error: expected IDENT got RETURN ... TRUE ...
```

`boot2.exe` 已经不能用 —— 它的词法器在比较 `c == "\\\""`（两个字符）而不是 `c == "\""`，
所以扫描字符串时永远找不到结束引号。自举链在**第 2 代断掉**。

修复后：

```
clc_cli.exe(seed) -> a2.c (171014) -> gcc -> a2.exe    ✅
a2.exe(seed)      -> b2.c (170821) -> gcc(0 err) -> b2.exe   ✅ 字符串正确
b2.exe(seed)      -> b3.c (170740) -> gcc(0 err) -> b3.exe   ✅
b3.exe(seed)      -> b4.c           -> gcc(1 err) ❌            ← 断点后移到第 4 代
```

即：**断点从第 2 代推到了第 4 代**，前 3 代全部可构建、字符串全部正确。

### 2.3 行为验收（自举产物 vs 签入编译器）

用**同一个** SeedLang 程序分别经「签入编译器」与「由 seed 重建的编译器」编译、
各自 gcc 构建、各自运行，比较**程序 stdout**：

```bash
node tools/clc-bootstrap-acceptance.js
# 可用于对比的用例: 20   程序 stdout 相同: 20/20   签入编译器不支持而跳过: 0   stage1 单独失败: 0
# [PASS] 重建出的编译器与签入编译器行为一致
```

20/20 全部**输出逐字节一致**（含 6 个专门覆盖转义的用例）。
`bench/*` 里另有大量用例超出签入编译器能力（例如 `withCapacity(...)` 根本没被降低，
产生 `implicit declaration of function 'withCapacity'`），与本次修复无关，故未纳入。

> 注意：`generated C identical: 0` 是**预期**的。重建出的编译器带了整数快路径
> （`sl_v_print(sl_str(...))` vs `printf("%s\n", ...)`），生成 C 形态不同但**行为等价**。
> 所以「行为一致」才是这里的正确判据，而不是「生成 C 逐字节相同」。

## 3. 修复

改动只在 `selfhost/clc/clc_cli_full.seed` 的 `tokenize()`：把「取原文切片」改为**真正反转义**，
使 `StringLiteral.value` 成为**逻辑字符串**，从而与 `escapeCStr()`（以及 TS CLC、解释器）的语义对齐。

```seed
    if c == "\"" {
      i = i + 1
      strVal = ""
      while i < srcLen && charAt(source i) != "\"" {
        litCh = charAt(source i)
        if litCh == "\\" && i + 1 < srcLen {
          escCh = charAt(source i + 1)
          if escCh == "n" { strVal = strVal + "\n" }
          else if escCh == "t" { strVal = strVal + "\t" }
          else if escCh == "r" { strVal = strVal + "\r" }
          else if escCh == "0" { strVal = strVal + "\0" }
          else { strVal = strVal + escCh }
          i = i + 2
        } else {
          strVal = strVal + litCh
          i = i + 1
        }
      }
      push(tokens { type: "STRING" value: strVal })
      i = i + 1
      continue
    }
```

设计说明：

- 转义集合 `\n \t \r \0 \\ \"` 与 `escapeCStr()` **严格互逆**，因此「反转义再转义」是恒等变换，
  与 `clc.seed` 的原文直通**产出相同**。
- 遇到未知转义（如 `\x`）按「丢掉反斜杠」处理，是安全默认；`\uXXXX` 目前**不支持**（两份 seed 都不支持，
  TS CLC 支持），已在 §5 记为已知差异。
- 变量名特意用 `litCh` / `escCh`：TS CLC 的类型集合是**按名字全局登记、不区分作用域**的，
  复用 `ch`（在注释分支里是整数）有被推断成整数的风险。
- 顺手修掉一个隐藏缺陷：原来源码里的**字面换行**（多行字符串）会原样进入 `sl_str("...")` 产生**非法 C**；
  反转义后统一变成 `\n`。

**未改动 `clc.seed`**：它是原文直通、自洽且正确的，也是签入 `clc_cli.exe` 的来源，动它会破坏该二进制的可追溯性。

## 4. 原先的阻塞点（2026-12-02 复查：B、C 均已解决）

> **本节已过期。** 下面 B / C 两条当时记为"仍未完成"，复查时实测都已消失；
> 真正让 `npm run verify:clc-seed -- --chain N` 报 FAIL 的是**工具超时**，不是自举缺陷。
> 现状见 [BOOTSTRAP_STATUS.md](./BOOTSTRAP_STATUS.md) §1 与 §46 of
> [CLC_TYPE_ANNOTATIONS.md](./CLC_TYPE_ANNOTATIONS.md)。

| # | 当时记的阻塞点 | 复查结论（2026-12-02） |
|---|---|---|
| B | **整数推断不幂等**：`b3.c` vs `b4.c` 有 43 处 `SlValue x` ↔ `long long x` 漂移，`b2.c != b3.c != b4.c` | ✅ **已收敛**。实测 `gen1.c == gen2.c == gen3.c == gen4.c`（全部 484909 字节，`cmp` 逐字节相同）；官方工具 `--chain 5` 报 **gen 3 fixed-point=YES**，不动点编译器的行为验收 **13/13** |
| B' | 上一条的症状：第 4 代出现 `pTokens = sl_v_arr_new_i64(null);` → `'null' undeclared` | ✅ 不再出现 |
| C | seed **解析器不认标注**：`clc_cli_full.seed` 里有 `: any`，由它构建的编译器报 `expected IDENT got COLON` | ✅ **已修复**。`clc_cli_full.seed` 的解析器里有 `skipTypeAnnotation()`（第 662 行起），当前种子含 **71 处**标注仍能被 stageB 直接编译；`tools/strip-type-annotations.js` 已不是必需桥接（测试里还留着，属冗余） |
| D | TS CLC 路径 570 个 gcc 报错，只有 12 个是硬错误 | 未复查（不在本次范围） |

**真正的失败原因（已修）**：`tools/clc-seed-bootstrap.js` 的链式迭代用默认 300s 超时，
而 `-O0` 构建的编译器编 210KB 完整种子实测 **176s**，机器有并发负载时就超时，
第 2 代被误判成 `ETIMEDOUT`。同理 `tests/bootstrap/test-clc-bootstrap.js` 里
第一步（签入编译器编种子，实测 **60s**）用的是 30s 默认超时，必然失败。
两处都已按实测值放宽（链 900s / 首步 300s / 自举编译 600s / gcc 300s）。

**教训**：种子每长一次，这些"按当时的秒数"设的超时就会变成假失败。
门禁报 FAIL 时先看错误是 `ETIMEDOUT` 还是真的语义差异——前者是工具问题。

## 5. 已知差异 / 未覆盖

- `\uXXXX` 转义：TS CLC 支持，两份 seed 都不支持（本次未动）。
- `\0` 在 C 字符串里会截断（`strdup` 语义），两份 seed 与 TS 路径**都存在**这个固有限制。
- 行为验收覆盖 20 个小型程序（`tools/clc-bootstrap-acceptance.js`，可复现）；
  `bench/*` 中大量用例超出签入编译器能力（例如 `withCapacity(...)` 根本没被降低，
  产生 `implicit declaration of function 'withCapacity'`），与本次修复无关。

## 6. 回归证据（本次改动后）

| 门禁 | 结果 |
|---|---|
| `tools/clc-codegen-snapshot.js` | 333/333 一致（仅 `clc_cli_full.seed` 一个文件变化，基线已更新） |
| `tests/unit/test-compile-to-c.js` | **112 passed, 0 failed, 1 skipped** |
| `tests/bootstrap/test-clc-bootstrap.js` | **8 passed, 0 failed, 1 skipped**；其中「自举不动点」用例现在是**如实 SKIP**（修复前是拿不到 `boot2.c` 直接报错） |
| `tests/test-suite.js --full` | **2506 passed, 0 failed** |
| 自举链 `--chain 5` | gen1/2/3 `gcc=ok`，gen4 `gcc=FAIL`（修复前 gen2 即断） |
| 行为验收 | **20/20** 程序 stdout 与签入编译器逐字节一致 |
