# 协程 yield 类型 + VM 按需迭代（2026-11-30）

> 结论先行：两处**静默/结构性**分歧已修，三端（解释器 / VM / CLC）在协程迭代上行为一致。
> 全程只改 `src/cli.ts`、`src/runtime/vm/compiler.js`、`src/runtime/vm/builtins/bootstrap_wiring.js`，
> 另加两个回归语料。备份见文末。

## 一、CLC：`yield "x"` 静默变 0

### 现象

```
coro strs() { yield "x" yield "y" }
for s in strs() { print(s) }     // 解释器/VM: x y      CLC: 0 0
coro flts() { yield 1.5 yield 2.5 }
for f in flts() { print(f) }     // 解释器/VM: 1.5 2.5  CLC: 1 2
```

静默错值，比编译报错更难发现。

### 根因

`src/cli.ts` 的协程 for-in 分支把循环变量写死成
`long long sl_<v> = sl_to_int(_cvv);` —— 不管 yield 实际是什么类型。
`sl_coro_resume` 返回的是 `SlValue`，解箱方式必须按静态类型选。

### 修法

1. 新增 `coroYieldTypeOf(coroName)`（`src/cli.ts:928`），**惰性**推断：
   - 字面量看语法：`TextLiteral` → `char*`、带小数的 `NumberLiteral` → `double`、
     `ObjectLiteral` → `SlMap*`、`ArrayLiteral` → `SlArray*`、整数/布尔 → `long long`；
   - 非字面量（`yield lines[i]`、`yield buf`）走 `exprType`，但必须临时把
     `currentFuncName` 指到该协程，否则看不到它自己的局部类型表；
   - 结果缓存进 `coroYieldTypes`。
2. **类型必须在 `genLoopBody()` 之前定**（`src/cli.ts:20076-20096`）：
   `forInElemTypes.set(keyVar, _elemForCoro)` 提前写入，循环体与循环骨架用同一份类型。
   骨架声明 `char*`、body 仍按 `long long` 生成时，`print` 会把指针打成
   `2002597906992` 这种天文数字。
3. 循环骨架用 `unboxFromSlValue('_cvv', declT)` 解箱，`elemDecl` 直接取 `declT`
   （**不能**只白名单 `char*`/`double`/`SlValue`：`SlMap*` 会落成 `long long` 却取 `.mval`
   → gcc `int-conversion`）。

### 踩坑

- `varType(keyVar)` 不能用来判断"有没有类型证据"：函数级预扫描会给未定型局部
  填默认 `long long`，于是"没证据"被当成"证据是整数"。改用 `_elemForBody`
  （循环体真实用法）+ `coroYieldTypeOf`。
- `yield lines[i]` 一开始推断不出类型，试过"未知就按 `SlValue`"，结果
  `total + v` 生成 `long long + SlValue`，gcc 直接拒绝 —— 这是**回归**。
  最终靠 `exprType` 在协程上下文里解析，才既保留算术又修好字符串。

## 二、VM：`keys(coroutine)` 预展开

### 现象

```
coro g() { print("a") yield 1 print("b") yield 2 }
for v in g() { print("body" + toString(v)) }
```

| 后端 | 输出 |
|---|---|
| 解释器 / CLC | `a body1 b body2` |
| VM（修前） | `a b body1 body2` |

协程整个先跑完，副作用顺序错。无限协程 + `break` 还会 `Invalid array length`
（`keys()` 把 yield 全收进 `_values`）。

### 修法

- `compile()` 预扫描收集协程名 `this._coroFns`（`compiler.js:555`）：
  `CoroutineDef`（注意**大写 C**，`stmt` 里的 `case 'coroutineDef'` 是小写归一后的名字，
  直接照抄会永远匹配不到）或含 `yield` 的 `function`。
- `forInStmt` 里，只有**被迭代表达式是对已知协程函数的直接调用**时才走新路径
  （`compiler.js:4854`），生成：

  ```
  __coro = gen(n)
  loop: if done(__coro) break
        __v = resume(__coro)
        if done(__coro) break      # 这次是 return 值
        v = __v
        <body>
        goto loop
  ```

- 新增两个内部内置 `__coro_done` / `__coro_resume`（`bootstrap_wiring.js:56`），
  用 `__` 前缀避免与用户标识符冲突。`CALL_BUILTIN` 走 `this.builtins[name]`，
  `run_fast` / `run_full` / `run_from_ip` / `execute_op_inline` 都无需改。
- 其它 for-in（数组 / 映射 / 字符串 / 集合）**指令序列一字未变**。

## 三、回归语料

| 文件 | 覆盖 |
|---|---|
| `tests/seed/basic/coro_yield_types.seed` | 字符串 / 浮点 yield |
| `tests/seed/basic/coro_iter_order.seed` | 副作用顺序（push 到全局数组，按 yield 交错） |
| `tests/seed/basic/coro_forin.seed`（既有） | 整数 yield + 累加 |

三个语料都**同时 `print` 与写 `result`**：`diff-engines` 比的是 stdout，
只写 `result` 的话两边都是空输出，"clc:match" 等于没测。

## 四、验证

```
三端手测 7 例（order / forin / edges / yield_types / yield_expr / yield_map / in_fn）  全一致
npm test                                    全部通过（0 失败）
node tests/seed/test-seed-runner.js         291 通过 / 1 失败（见下）
clc-feature-probe                           56/56
diff-engines --clc --limit 20               20/20 clc:match
diff-engines --clc 三个协程语料               3/3  clc:match
clc-seed-bootstrap                          13/13
```

已知遗留（非本轮引入）：`tests/seed/basic/global_shared_mutation.seed` 缺 `// EXPECT:`，
seed runner 报 `Missing EXPECT comment`。该文件是 2026-11-28 的未跟踪语料，
本来就按 diff-engines（比 stdout）写的，没走 seed runner。未改。

## 五、复现与回滚

```bash
# CLC yield 类型
node dist/cli.js scratch/coro-probe/yield_types.seed --compile-c -o build/y.c

# VM 顺序
node dist/cli.js --vm scratch/coro-probe/order.seed

# 三端差分
node tools/diff-engines.js --clc tests/seed/basic/coro_iter_order.seed --jobs 1
```

回滚（改前备份）：

- `notes/cli.before-coro-yield-types-20261130.ts`
- `notes/vm-compiler.before-lazy-coro-20261130.js`
- `notes/vm-bootstrap-wiring.before-lazy-coro-20261130.js`

## 六、仍未做

- VM 的**变量形式** `g = gen(3); for v in g` 仍走 `keys()` 预展开（静态拿不到协程名）。
  CLC 侧同类形式靠 `SlValue` 静态类型识别，已支持。
- 解释器对 `async fn` 带 yield 的迭代报 `Cannot iterate over type: promise`
  （VM 与 CLC 都能跑）。属解释器的 Promise 语义问题，未动。
