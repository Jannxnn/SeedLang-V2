# coro 迭代与内置模块 import 对齐（2026-11-30）

## 结论先行

按上一轮边界核验的结论补了两处真缺口，**三端（解释器 / VM / CLC）行为已对齐**：

1. **`for v in coro` 协程迭代**：解释器与 CLC 补齐（VM 原本就支持）。
2. **`import math` 内置命名模块**：解释器与 CLC 补齐（VM 原本就支持）。

顺带纠正了上一轮边界表里的**三处错误**（见下"实测纠正"）。

## 实测纠正（上一轮我说错的）

| 上一轮的说法 | 实测真相 |
|---|---|
| `import`：解释器 ✅ / VM 部分 / CLC ❌ | **解释器 ❌ / VM ✅ / CLC ❌**（`import math` 在解释器报 `Module not found`，CLC 报 `Import error`） |
| 解释器 coro 不能用，缺 next | **半错**：`coroutine.resume` 三端都能推进（0/1/2 一致），缺的只是 `for v in coro` |
| 三端都不支持 for-in over coro | **错**：VM 支持（预展开），只有解释器和 CLC 不支持 |

教训：`README` / 注释 / 上一轮表格都不能当证据，必须逐端实测。

## 改动 1：`for v in coro`

### 解释器（src/core/interpreter.ts）

- 新增 `resumeCoroutineStep(coro, sendValue)`：返回 `{ done, value }`，`coroutine.resume` 与 for-in 共用。
  - `done` 那次返回生成器的 `return` 值（默认 null），与旧 `resume` 行为一致。
- 三处 for-in 各加协程分支（同步 / async 体内 / 协程体内的 for-in）：
  - `for v in coro` 循环：`while` 里逐步 `resumeCoroutineStep`，`done` 为真即结束。
  - 语义：**按需推进**，不是先收集。

### CLC（src/cli.ts）

- 在 for-in 生成处加协程分支，生成按需 resume：

  ```c
  { SlValue _coro_v = <iterCode>;
    while (!sl_to_bool(sl_coro_done(_coro_v))) {
      SlValue _cvv = sl_coro_resume(_coro_v);
      if (sl_to_bool(sl_coro_done(_coro_v))) break;
      long long sl_v = sl_to_int(_cvv);
      <body>
    } }
  ```

- **两次 done 检查**分别对应「上一轮已结束」和「这一轮 resume 跑完函数体、没有新 yield」——后者返回的是 `return` 值，不能进循环体。
- 识别方式（静态，运行期 `SlCoro*` 与普通指针不可区分）：
  - `for v in gen(4)`：callee 在 `coroFns` 里；
  - `g = gen(3)` 再 `for v in g`：`varType(g) === 'SlValue'`（协程调用返回类型）。
- 循环变量按 `long long`（`sl_to_int`）；yield 字符串/浮点尚未支持。

### VM（未改）

`len(coroutine)` / `keys(coroutine)` 是**预展开**（`src/runtime/vm/builtins/collection.js:32,40-51`，一次性跑完收进 `_values`）。
- 有限协程：结果与解释器/CLC 一致（6）。
- 无限协程 + break：`Invalid array length`（内存耗尽）。**已知差异**，未修——改它要动字节码 for-in 生成与 JIT 快路径，收益不匹配。

## 改动 2：`import math`

### 解释器

- 新增 `getBuiltinModule(name)` + `executeImport` 前置分支：
  - `import math as m` → 绑命名空间对象；
  - `import math` → **模块名本身也绑成命名空间对象**，同时注入裸名（实测 VM 两种写法都通）；
  - 当前只收录 `math`（成员引用已有全局内置）、`coroutine` / `scheduler` / `regex`（引用已有全局对象）。
  - 缺实现的模块（http / parallel / gpu）继续报 `Module not found`，不静默给空对象。

### CLC

- 新增 `CLC_BUILTIN_MODULES = new Set(['math'])`：
  - `expandImports` 遇到白名单模块且无同名 `.seed` 文件 → 丢弃 Import 语句（编译期无命名空间层）；
  - 别名收集：无别名时把**模块名本身**也加进别名集合，`math.sqrt(x)` → `sqrt(x)`；
  - `CLC_MODULE_CONSTANTS = { pi: Math.PI, e: Math.E }`：`math.pi` 折成数字字面量。
    原因：CLC 没有 `PI` / `E` 常量，`print(PI)` 会生成 `sl_PI` 并报未声明（实测）。

### 门禁（tools/diff-engines.js）

- `CLC_UNSUPPORTED` 里 `import <标识符>` 的一刀切正则**收窄**为按模块名判断：
  - 白名单内（`math`）参与差分；白名单外（`http`）仍跳过。
- 同步维护两处白名单（`src/cli.ts` 与 `tools/diff-engines.js`），注释已互相指向。

## 验证

| 项 | 结果 |
|---|---|
| `npm test` | **1824 / 1824 通过** |
| `node tools/clc-feature-probe.js` | **56 / 56** 与解释器语义一致 |
| `diff-engines --clc --limit 30` | 30 / 30 `clc:match`，零分歧 |
| `diff-engines --clc <两个新语料>` | 2 / 2 `clc:match` |
| `node tools/clc-seed-bootstrap.js` | 自举行为一致 **13 / 13** |
| 三端手测 import math | `import math`→2、裸名→3、`as m`→4/true，三端逐字符一致 |
| 三端手测 for-in coro | 求和 6；空协程 0；break 3；continue 4 —— 解释器与 CLC 完全一致 |

新增语料（会被 diff-engines 自动纳入）：

- `tests/seed/basic/coro_forin.seed`（EXPECT: 6）
- `tests/seed/basic/import_math.seed`（EXPECT: 5）

## 复现

```bash
node dist/cli.js tests/seed/basic/coro_forin.seed
node dist/cli.js --vm tests/seed/basic/coro_forin.seed
node dist/cli.js tests/seed/basic/coro_forin.seed --compile-c -o build/coro.c

node dist/cli.js tests/seed/basic/import_math.seed
node dist/cli.js tests/seed/basic/import_math.seed --compile-c -o build/im.c

node tools/diff-engines.js --clc tests/seed/basic/coro_forin.seed tests/seed/basic/import_math.seed --jobs 2
```

## 回滚

改动前备份（`cp` 回去即可，均只涉及三个文件）：

- `notes/interpreter.before-builtin-modules-20261130.ts`
- `notes/cli.before-builtin-modules-20261130.ts`
- `notes/diff-engines.before-builtin-modules-20261130.js`

新增测试语料可单独删除，不影响运行时。
