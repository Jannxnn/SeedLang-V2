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

## 4. 仍未完成（不是本文的修复范围）

| # | 阻塞点 | 现状 |
|---|---|---|
| B | **整数推断不幂等** | `b3.c` vs `b4.c` 有 43 处 hunks 纯属 `SlValue x` ↔ `long long x` 漂移；`inferIntTypes/gIntVars/gIntArrays` 是整程序启发式，编译自己时每代会翻转判断，因此**没有不动点**（`b2.c != b3.c != b4.c`） |
| B' | 上一条的**症状** | 第 4 代出现 `pTokens = sl_v_arr_new_i64(null);` → `error: 'null' undeclared`。推断翻转导致容量参数没被赋成数字 |
| C | seed **解析器不认标注** | `clc_cli_full.seed` 里已有 22 处 `: any` / `[any]`，但由它构建的编译器报 `expected IDENT got COLON`。所以「喂 exe」仍需 `tools/strip-type-annotations.js` 桥接，严格意义上还不是自举 |
| D | TS CLC 路径 | 570 个 gcc 报错，其中**只有 12 个是硬错误**；其余 558 个是 `-Wint-conversion`（GCC 14+ 把它从警告提升为错误）。路径 A 的**全装箱 `SlValue` 产物是 gcc 零错误**的，说明「干净产物」这个标准要靠保守装箱达到 |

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
