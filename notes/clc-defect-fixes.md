# CLC 缺陷修复记录（2026-11-16）

> 目标：修 CLC（`--compile-c`）的**语义缺陷**，而不是在缺陷之上继续绕。
> 口径：所有结论都有最小复现与实测数字；回归 `node tests/test-suite.js`。

## 0. 结果

| 项 | 结果 |
|---|---|
| 新增回归用例 | 8 个（`scratch/clc_defects/`），修前 5/8 → 修后 **8/8** |
| 全量测试 | **1419/1419 通过**（原 1415 + 新增 4 项断言） |
| 自举一致性 | `tools/clc-seed-bootstrap.js` **13/13** 行为一致 |
| 物理引擎自检 | 解释器 **4/4**、CLC 原生 **4/4** |
| 全语料代码生成变化 | **26 / 333** 个文件（前后哈希对比，详见 §5） |

## 1. 缺陷一：纯形参返回的函数被推成 `long long`，浮点被截断

**症状**

```seed
fn fmin(a b) {
    if a < b { return a }
    return b
}
print("R " + str(floor(fmin(1.5 2.5) * 100.0)))
```

解释器 `R 150`，CLC `R 100`。

**生成的 C**

```c
long long sl_fmin(double sl_a, double sl_b) {   // 参数 double，返回 long long
    if (sl_a < sl_b) { return sl_a; }            // 1.5 → 1
    return sl_b;
}
```

**根因**：`analyzeFunctionTypes` 里 `localExprType(return 值)` 完全不看形参类型，
只查本函数的局部集合（strings/arrays/objects/floats），形参不在其中 → 落到默认
`long long`。而形参的最终类型要到定点迭代**之后**那次
`inferFunctionParamTypesFromCalls` 才落地，两者时序错开。

**修法**：新增收尾步骤 `refineReturnTypesFromFinalParams()`（`src/cli.ts`），在形参
类型最终落地后重看一遍 `return`：

- 只升级仍为默认 `long long` 的函数，不推翻已有结论；
- 只在**所有 return 都是浮点**时升级（`min/max/clamp` 这类纯浮点辅助函数）；
- 刻意不调用 `exprType`（它依赖 `currentFuncName` 等全局状态，收尾阶段调用会串味），
  只认「形参标识符 / 数字字面量 / 二元运算」。

> 试过更激进的版本（第一条 return 是浮点就升级），会把大量混合返回函数一起改掉，
> 虽然语义正确，但评审面太大，已收窄。

## 2. 缺陷二：嵌套数组字面量的元素读取走整数访问器

**症状**

```seed
m = [[1.5 2.5] [3.5 4.5]]
print("R " + str(floor(m[0][0] * 100.0)) + " " + str(floor(m[1][1] * 100.0)))
```

解释器 `R 150 450`，CLC `R 100 400`。

**生成的 C**

```c
sl_arr_get(sl_arr_retain(sl_arr_getval(sl_m, 0).aval), 0)   // 整数 getter
```

构造是正确的（`sl_arr_from` + `sl_dbl(1.5)`），**截断发生在读取**。

**根因**：元素类型推断只处理了「内层是具名数组」的情形
（`outerElements[0].type === 'Identifier'`），内层是**字面量**时一路落到
`long long`，于是选用整数 getter。同样的漏洞在 `exprType` 与 `cExpr` 两处各有一份。

**修法**：两处都补上「内层是 ArrayLiteral → 取首元素类型」的分支
（`src/cli.ts` 的 `exprType` 与 `cExpr` 的 `Member` 分支）。同一假设：同构数组。

## 3. 缺陷三：顶层循环提升全局，循环体内的函数读到旧值

**症状**

```seed
gShown = 0
fn render() { return gShown }
i = 0
while i < 3 {
    gShown = gShown + 1
    print("R " + str(render()))
    i = i + 1
}
```

解释器 `R 1 | R 2 | R 3`，CLC `R 0 | R 0 | R 0`。

**生成的 C**

```c
{ long long _wl_gShown = sl_gShown; long long _wl_i = sl_i;
  while (_wl_i < 3) {
    _wl_gShown++;              // 写本地副本
    ... render() ...           // 但 render() 读 sl_gShown（仍是 0）
    _wl_i++;
  }
  sl_gShown = _wl_gShown; sl_i = _wl_i;   // 循环结束才写回
}
```

**根因**：`loopVarShadow` 把循环体内被赋值的全局整型变量提升成本地副本，循环结束
才写回。只要循环体里出现**函数调用**，这个优化就不成立。此前 Win32 HUD「按键后
数字不刷新」就是这个，当时的规避办法是把状态塞进 `wDiag[]` 数组。

**修法**：新增 `clcBodyCallsUserFunction()`，循环体里命中用户函数调用时
`loopVarShadow.clear()`，放弃提升。**纯计算循环仍保留优化**（新增了一条测试守住
这一点，防止以后一刀切砍掉性能）。

## 4. 附带：import 路径口径统一

`import "physics2d"` 在三种工作目录下结果不同：

- CLC 只按源文件目录 → 从仓库根写的 `import "scratch/lib.seed"` 变成 `scratch/scratch/...`；
- 解释器只按 cwd → 从 `examples/clc/` 运行的脚本找不到同目录模块。

**修法**：两边统一为**源文件目录优先、cwd 兜底**，两个候选都做存在性检查。

- `src/cli.ts` 的 `resolveImportPath`：两个候选按序取第一个存在的；
- `src/core/interpreter.ts`：新增 `sourcePath`（由 CLI 传入），`resolveModulePath`
  按 `dirname(sourcePath)` → `cwd` 顺序尝试；`loadModule` 期间把 `sourcePath`
  切到模块自身路径，模块内 import 因此能递归解析；
- 示例统一改成同目录 `import "physics2d"`；
- `compileToC` 本来就支持 `options.sourcePath`，测试与快照工具此前没传，已补上
  （否则任何带相对 import 的示例都会被误判为「编译失败」）。

## 5. 影响面与快照

用「同一个编译器、同一份语料、前后各算一次 SHA」对比（`scratch/hash_corpus.js`）：

- **26 / 333 个文件生成结果变化**，集中在：Win32 系列 demo（循环里调函数）、
  自举种子、以及少量含浮点辅助函数的算法语料；
- 自举种子变化后仍 **13/13 行为一致**，说明不是"改坏了"；
- `node tools/clc-codegen-snapshot.js` 仍报 DIFF，**但基线本来就在漂**：
  工作树里 `tools/clc/sl_runtime.h` 有 47 行未提交改动，会被内联进每份产物；
  实测 `array_push_pop.seed` 在改动前后生成的 C **逐字节相同**。
- **没有执行 `--write` 刷新基线**——生成结果属于需要你拍板的范畴。

## 6. 回滚

四处改动彼此独立，可单独回退：

| 改动 | 位置 | 回滚方式 |
|---|---|---|
| 返回类型细化 | `src/cli.ts` 的 `refineReturnTypesFromFinalParams` + 末尾调用 | 删函数与调用 |
| 嵌套字面量元素类型 | `src/cli.ts` 的 `exprType` / `cExpr` 两个 `Member` 分支 | 删两个 if 块 |
| 循环提升保护 | `src/cli.ts` 的 `clcBodyCallsUserFunction` + `loopVarShadow.clear()` | 删函数与一行调用 |
| import 口径 | `resolveImportPath` / `resolveModulePath` | 恢复各自的旧候选顺序 |

回归门禁：

```bash
node scratch/run_clc_defects.js          # 8/8
node tests/unit/test-clc-inference-regression.js   # 4/4
node tests/test-suite.js                 # 1419/1419
node tools/clc-seed-bootstrap.js         # 13/13
```
