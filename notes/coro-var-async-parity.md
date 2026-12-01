# 协程变量形式 / async+yield / 类方法形参标注：三端收口（2026-11-30 第二轮）

## 结论先行

上一轮补齐「`for v in gen(n)` 直接调用」后，还剩三处**只在特定写法下暴露**的三端差异，
本轮全部收掉：

1. **协程先绑变量再迭代**（`it = gen(n); for v in it`）：VM 仍走 `keys(coroutine)` 预展开
   （副作用提前、无限协程 `Invalid array length`）。→ 加运行期分流，三端一致。
2. **`async fn` 里带 `yield`**：解释器一律返回 promise，`for v in ag(3)` 报
   `Cannot iterate over type: promise`；VM/CLC 直接给协程对象。→ 解释器改为「yield 优先」。
3. **CLC 类方法形参标注被丢弃**：`init(m: Material)` 只是被解析器读掉，对类型推断零作用；
   纯库文件（没有构造调用点可反推）里 `this.m.colorCode()` 生成 `sl_unknown()`。

另修两个门禁噪声：CLC 协程包装器的**前向引用**、`diff-engines` 把 `gpu.*` 当普通程序。

## 1. VM：变量形式 for-in 协程按需 resume

位置：`src/runtime/vm/compiler.js` 的 `forInStmt`。

原来的静态路径只认 `for v in gen(n)`（callee 是已知协程函数名）。变量形式编译期不可知，
落到通用分支 `keys(iterable)`，而 `keys(coroutine)` 会**整段跑完**收进 `_values`。

改法：通用分支入口先发一次 `__coro_kind(iter)`（新增内部内置，见
`src/runtime/vm/builtins/bootstrap_wiring.js`），在**循环外**分流：

- 协程：`__coro_done` 判结束 → `__coro_resume` 取下一个值 → 再判一次 done
  （resume 之后已 done 说明拿到的是 return 值，不进循环体）→ 循环体。
- 其它：保持原来的 `keys()` 快照路径，一条指令没动。

两条分支各生成一份循环体（字节码翻倍），换来**热循环零运行期开销** —— 若把分支放进循环内
每轮多两条指令，VM 的 `for x in arr` 基准会被拖慢。`bench:vm:ci` 实测仍 PASS
（scalar 4.99ms / array 7.38ms / ctor 12.80ms，slack 2.5×）。

## 2. 解释器：`async fn` + `yield` = 协程工厂

位置：`src/core/interpreter.ts` 的 `executeAsyncFunctionDef`。

VM 的 fiber 判定在 `ASYNC` 包装之前，所以 `ag(3)` 直接是协程对象。解释器原来无条件返回
promise（async IIFE），`yield` 抛的 `YieldSignal` 还会把 promise 变 rejected。
现在开头一句：`if (this.bodyHasYield(fnDef.body)) return this.executeCoroutineDef(...)` ——
与普通 `fn` 的「自动协程」同一条路。CLC 本来就按协程处理，改完三端输出一致。

## 3. CLC：类方法形参标注真正参与类型推断

两处改动：

- `src/core/parser.ts`：类方法三个分支（`fn static` / `static Name(...)` / 普通方法）
  统一走新的 `parseMethodParams()`，标注按**下标对齐**保留进 `FunctionDef.paramTypes`
  （以前是 `parseTypeExpression()` 读完即丢）。
- `src/cli.ts` 的 `analyzeClassDef`：方法形参表初始化后，用 `cTypeFromTypeNode` 把标注
  落到 `mSetType`；字段类型由末尾既有的「形参 → 字段」回填拿到同一类型。

为什么必须做：字段类型的常规来源是**构造调用点的实参**。`examples/clc/seedthree.seed`
是纯库（`import "seedthree"`），自己没有任何 `Mesh(...)` 调用点，于是 `this.m` 停在
`long long`，`this.m.colorCode()` 编译成 `sl_unknown()`（gcc: implicit declaration）。
标注落地后 `SlMesh.m` 是 `SlMaterial*`，库单独编译也过。

## 4. CLC：协程/异步包装器补前置声明

`funcDefs` 末尾会按正则给 `sl_*` 生成原型，但 `__coro_wrap_*` / `__async_wrap_*`
是 `static inline SlValue`，不匹配，没有原型。`fn` 里先调用、协程后定义时 gcc 报
`'__coro_wrap_later' undeclared`（普通函数因为 `sl_*` 有原型所以没事）。
在同一个 map 里补一条匹配即可。

## 5. diff-engines：`gpu.*` 也算 GUI，且先剔注释

`gpu.*` 与 `win32.*` 一样需要 `--subsystem windows`（`sl_gpu_*` 只在 GUI 链接里提供），
不判 GUI 会把 `seedthree.seed` 当普通程序编译 → 假的 `clc:build-fail`。
同时判定前先用 `stripSeedComments()` 去掉 `//` 与 `/* */`：`cuda_tex_probe.seed`
只在注释里写了 `gpu.tex()`，曾被误判成 GUI 程序、白套 windows 子系统并超时。

单测补两条（`tests/unit/test-diff-classifier.js`，24 → 26）：
代码用 `gpu.*` → gui-skip；只有注释提到 `gpu.*` → match。

## 语料

| 文件 | 内容 | EXPECT |
|---|---|---|
| `tests/seed/basic/coro_forin_var.seed` | 变量形式 / 无限协程 + break / 数组迭代 / 函数内局部 | `a,body1,b,body2\|0,1,2,3\|30\|6` |
| `tests/seed/basic/async_yield_forin.seed` | `async fn` + yield，两次迭代同一工厂 | `0,1,2\|6` |

`tests/seed/basic/global_shared_mutation.seed` 补了 `// EXPECT: 12` 与 `result = VI`
（它原本只靠 print 给 diff-engines 看，seed runner 报 Missing EXPECT）。

## 6. 顺带修掉：while 里的 for-in 触发 ACAE 影子误判

写回归用例时发现的**既有**缺陷（与上面的协程改动无关）：

```seed
arr = [1 2 3]
i = 0
while i < 2 { for x in arr { print(x) }  i = i + 1 }
```

CLC 报 `'sl_x' undeclared`。原因：`acaeI32ShadowVars` 用 `\bsl_(\w+)\s*=`
扫「被赋值的标量」，内层 for-in 的**声明** `long long sl_x = …` 也匹配；外层 while
于是在循环入口发 `int _si_x = (int)sl_x;`（此时未声明），并把体内 `sl_x` 全改写成
`_si_x`。修法：先扫循环体内的声明形态（`long long|int|double|float|char*|SlValue|SlXxx*`
+ `sl_name`），声明过的名字不做外层影子。

影响面很小：快照只有 4 个文件变化（3 个 scn_speed/dp/binary_search + seed_three_demo）。
新增语料 `tests/seed/basic/forin_in_while.seed`（EXPECT `8|4`，含 for-in 内 continue
与协程变量形式内 continue）。

## 门禁结果

| 门禁 | 结果 |
|---|---|
| `npm test` | 1824/1824 |
| `diff-engines --clc --jobs 4` | 341 文件：311 match / 24 gui-skip / 4 timeout / 2 unsupported / **0 需关注** |
| `clc-feature-probe` | 56/56 |
| `clc-seed-bootstrap` | 13/13，stageB 单独失败 0 |
| `clc-ts-acceptance` | 路径 C 7/7 |
| `bench:vm:ci` | PASS（parity 全 ✓） |
| `test-diff-classifier` | 26/26 |
| `seed runner` | 295/295 |
| `clc-ci-gate` | PASS（正确性） |

4 个 timeout 均为既有：`gpu_texpanel`、`win32_3d_game`（GUI 链接慢，接近阈值、受并行度
影响）、`nn/autograd`、`nn/digit_nn`（训练型负载）；`cuda_tex_probe` 修掉误判后已回到 match。

## 回滚

- VM 分流：还原 `compiler.js` 里 `forInStmt` 的 `__coro_kind` 段 + 删
  `bootstrap_wiring.js` 的 `__coro_kind`。
- 解释器：删 `executeAsyncFunctionDef` 开头的 `bodyHasYield` 分支。
- CLC 标注：`parseMethodParams` 换回「读掉标注」；删 `analyzeClassDef` 里的
  `declaredMethodParamTypes` 段。
- `seedthree.seed`：`init(g m: Material)` → `init(g m)`（备份 `seedthree.seed.bak-*` 仍在）。
- ACAE 影子：删掉 `acaeI32ShadowVars` 里的 `declaredInBody` 扫描与两处 `continue`。
- 快照基线：`notes/clc-snapshot-baseline.before-20261130.json` 是刷新前的旧基线。
