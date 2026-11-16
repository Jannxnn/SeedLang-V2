# SeedLang VM 可用性评估（2026-11-16）

结论先行：**能用，但要换用法。** 它不是"纯负优化"，也不是"再优化一下就好"——
它是一个**只覆盖了部分程序形状的优化**：命中形状时快两个数量级，没命中时比解释器还慢，
而且没命中的路径里藏着一处会静默算错的循环展开缺陷（本次已修）。

---

## 1. 它是不是"自己语言写的"？

不是。VM 仍是 30,787 行 JavaScript（109 个文件）。用 SeedLang 写的是 **CLC**
（`selfhost/clc/`，约 4,476 行），它自己编译到 C，**不是 VM**。

| 组件 | 实现语言 | 规模 |
|---|---|---|
| 解释器 | TypeScript | 4,995 行，单文件 |
| 字节码 VM | JavaScript | 30,787 行，109 个文件 |
| CLC（自举） | SeedLang | 4,476 行 → 生成 C |

---

## 2. 性能实测（本机，程序内 `time()`，ms）

同一台机器、同一份 SeedLang 源码，只换 `--vm`：

| 负载 | 解释器 | VM | 结论 |
|---|---:|---:|---|
| `fib(24)` ×3（调用密集） | 1,100 | 344 | **VM 快 3.2×** |
| `fib2(24)` ×3（改写法，形状识别不命中） | 1,050 | 600 | **仍快 1.75×**，按调用次数折算与 fib 相同 |
| 局部数组嵌套循环（1.02M 次迭代） | 851 | **1** | **VM 快约 800×**（JIT 命中的形状） |
| 全局数组嵌套循环（256k 次） | 300 | 430 | VM 慢 1.6~2× |
| 纯标量循环（256k 次） | 148 | 303 | VM 慢 2× |

关键判断：**调用路径的优势是真的、通用的**，不是只对编译器认得出的 fib 形状有效
（换成不同写法的 `fib2` 仍快 1.75×，按调用次数折算每调用耗时几乎一样）。

~~慢的地方也很具体：`GET_GLOBAL`（opcode 10）每次读全局都要做一次
`this.builtins[varName]` 属性查找，再回退 `hasOwnProperty`。紧循环里这是每指令一次的代价。
这是唯一值得动的高价值热点。~~

> **本节这段判断已被 §7 推翻（2026-11-16 复查）。**
> `runFast` 的数值全局读走 `typeof v === 'number'` 直接返回，根本到不了 `builtins`；
> 差距在分派函数本身过大（88 KB > V8 的 60 KB 顶级编译阈值）。详见 §7。

---

## 3. 本次修掉的缺陷：常量上界循环展开

**症状**：`fn s(arr) { s=0.0 j=0 while j<N { s=s+arr[j] j=j+1 } }`，当 `N` 是字面量且 ≥8、
能被 4 整除时，结果错误——不报错。

实测（数组元素全为 1.0）：

| 上界 N | 期望 | 修复前 | 修复后 |
|---|---:|---:|---:|
| 4 / 5 / 6 / 7 | 4/5/6/7 | 正确 | 正确 |
| 8 | 8 | **NaN**（越界读到 undefined） | 8 |
| 12 | 12 | 12 | 12 |
| 16 | 16 | 16 | 16 |
| 100 | 100 | **80**（每轮前进 5 而非 4） | 100 |

**根因**（`src/runtime/vm/jit_compiler.js`）：展开循环前要剥离循环体里的计数器自增，
但只匹配 `i++;` 和 `i+=1;` 两种写法。本编译器在多数情况下生成的是 `i=(i+1);`，
匹配不到，于是展开成：

```js
for (; i < N; i += 4) { ...body(含 i=(i+1))... }
```

每轮实际前进 5 个下标，读 4 个元素 → 跳元素；当 N 恰好等于数组长度时越界读 `undefined` → NaN。

**修法**（+20/-2，两处 regex + 两处护栏）：
1. 补一条 `i=(i+1);`（含括号形式）的剥离规则；
2. 剥离后若循环体**仍在写**循环变量，直接放弃展开，走朴素循环。
   展开只是性能优化，正确性优先。

**验证**：新增 `tests/unit/test-vm-loop-unroll.js`（5 条，覆盖 4/8/16/100 上界、写回、
与解释器逐字对照），已纳入测试套件；全量 **1424/1424 通过**。
回滚：`git checkout -- src/runtime/vm/jit_compiler.js tests/test-suite.js`
（回归测试文件可单独保留或删除）。

---

## 4. "剪得太碎"是多少

| 指标 | 数值 |
|---|---|
| 文件数 / 总行数 | 109 / 30,787（平均 282 行/文件） |
| < 100 行的文件 | 75 个（其中 < 40 行：37 个） |
| 纯转发层 `public_vm_*.js` | 17 个文件，906 行 |
| `run_*.js` | 27 个文件，9,861 行 |
| 分派实现副本 | 4 份：`run_fast`(131 case) / `run_full`(167) / `run_from_ip`(131) / `execute_op_inline`(145) |
| 操作码 | 157 个，其中 40 个（25%）是融合/专用指令（`LEAF_ADD_GLOBAL_CONST2`、`CALL_INLINE_CLOSURE1_SET_GLOBAL`、`FOR_NESTED_MUL_SUM`…） |
| 编译器里的形状识别器 | 30 个 `_is*` / `_match*` / `_try*`，含 `_isClassicFibAstNode` |

对照解释器：4,995 行、单文件、一套语义。VM 用 6 倍代码量换来"部分形状更快"。

这个结构本身就是 bug 的温床：4 份分派副本各自维护，融合指令只服务一种形状，
形状识别器与真实代码脱节——本次的 NaN 就是"识别器认为剥离成功、实际没剥离"。

---

## 5. 建议

**不建议用 SeedLang 重写。** 重写会丢掉现在唯一的真优势（JIT 命中的形状快 2 个数量级），
而 VM 的问题不是语言表达力不够，是缺一条"从字节码到执行"的统一流水线。

按优先级：

1. **冻结新增优化**：不再加融合指令、不再加形状识别器。现在每加一个，就多一条只对某个
   基准程序有效的路径，且没有测试守得住。
2. **让 VM 回到它该在的位置**：主力执行是 CLC（原生），解释器是调试/语义基准，
   VM 作为**第二后端的一致性门禁**（`tools/diff-engines.js` 已经存在，应进 CI）。
3. **只修一个性能点**：`GET_GLOBAL` 的 `builtins` 属性查找。把"这个名字是不是内建"
   在编译期定下来（或缓存成按槽位的位图），预期能把紧循环的 2× 差距抹平——
   这是唯一有确定收益的优化方向。
4. **要减代码只有一条路**：4 份分派副本合成 1 份 + 删掉编译器已不再发射的融合指令。
   这属于重构，需要单独排期，且必须在"双后端一致性门禁"建立之后做。

---

## 6. 复现命令

```bash
# 缺陷复现（修复前会打印 NaN / 80）
node dist/cli.js --vm scratch/probe_bound2.seed

# 三组性能对照
node dist/cli.js scratch/vmbench3.seed        # 调用密集
node dist/cli.js --vm scratch/vmbench3.seed
node dist/cli.js scratch/probe_scale.seed     # 局部数组循环
node dist/cli.js --vm scratch/probe_scale.seed

# 回归
node tests/unit/test-vm-loop-unroll.js
node tests/test-suite.js
```

---

## 7. 复查：`GET_GLOBAL` 不是热点（2026-11-16）

§2 结尾那句"`GET_GLOBAL` 的 `builtins` 属性查找是唯一值得动的高价值热点"**判断错了**，
本次用三组实验推翻，并找到了真正的原因。

### 7.1 边际成本实验（先证伪）

在同一个 `while` 循环里，逐次增加每轮的全局读次数，其余结构不变；
循环 120 万次，程序内 `time()`，单位 ms：

| 每轮全局读 | 解释器 | VM |
|---:|---:|---:|
| 0 | 515 | 1,341 |
| 1 | 570 | 1,389 |
| 2 | 642 | 1,628 |
| 4 | 1,016 | 2,174 |
| 8 | 1,228 | 3,149 |

**读 0 个全局时 VM 已经是解释器的 2.6 倍**。也就是说差距在"每条指令的分派"上，
不在全局读上——把全局读全部删掉，VM 一样慢。

而且 `run_fast` 的 `GET_GLOBAL` 实现里，数值走的是第一个分支
（`typeof v === 'number'`），**根本不会**走到 `builtins[varName]`；
那句话对 `runFast` 不成立，只对 `execute_op_inline.js` 那条罕用回退路径成立。

### 7.2 隔离实验：线性 if 链不是原因

分派前导是 41 条 `if (op === N)` 再进 124 个 case 的 `switch`。
把这一段单独抽出来做对照（6144 条操作码序列 × 6000 万次）：

| 形态 | ns/op |
|---|---:|
| 41 条线性 if 链 | 3.09 / 3.02 |
| 等价 switch | 3.05 / 2.93 |

V8 的分支预测吃掉了这个差别。**换 switch 没有意义**，不做。

### 7.3 CPU profile 指向分派函数本身

`--cpu-prof` 采样（n=8 那个负载）：

| 函数 | 自耗时占比 |
|---|---:|
| `run`（`run_entry.js`） | 67.7%（行级 ticks 全落在第 188 行 = `this.runFast(bc)` 调用点，即被内联的 runFast） |
| `runFast` | 21.9% |
| `safeAddValues` / GC / 加载 | 合计 < 1% |

`hardenArrayObject`、builtins、字符串键查找都不在榜上。开销 100% 在分派。

### 7.4 真因：`runFast` 太大，V8 拒绝顶级编译

`runFast` 是一个约 2,800 行的单函数，字节码实测 **88,288 字节**。
V8 的 `--max-optimized-bytecode-size` 默认 **61,440**。

后果不是"优化差一点"，而是**根本不会尝试**：

```
# 默认阈值
$ node --trace-opt scratch/size_probe.js | grep runFast
（无任何输出）

# 放开阈值
$ node --max-optimized-bytecode-size=1000000 --trace-opt scratch/size_probe.js | grep runFast
[marking <JSFunction runFast> for optimization to TURBOFAN ... reason: hot and stable]
[compiling method <JSFunction runFast> (target TURBOFAN) OSR]
[completed optimizing <JSFunction runFast> (target TURBOFAN) OSR]
```

编译一次 69~79 ms，之后常驻。

### 7.5 实测收益

| 负载 | 修复前 | 修复后 | 倍数 |
|---|---:|---:|---:|
| `scratch/gg/m8.seed`（120 万轮全局读写） | 3,120~3,244 ms | 286~296 ms | **10.8×** |
| 物理基准 16 球 × 1500 步 | 21,189 ms | 3,239 ms | **6.5×** |
| `vmbench3` fib（命中 `_isClassicFibAstNode`） | 372 ms | 376 ms | 1.00× |
| `vmbench3` fib2（不命中形状） | 637 ms | 498 ms | 1.28× |
| 解释器路径（三个负载） | — | — | 无变化 |
| CLI 启动 | — | — | 无变化（噪声级） |

**为什么 fib 不动**：它走的是专用形状路径（`_compileLeafFunction` 生成的独立小函数），
本来就小、本来就能进 TurboFan。这次的收益只落在"没命中形状、退回通用分派"的代码上。

这恰好解释 §2 那个矛盾现象：**命中形状快两个数量级，没命中比解释器还慢**。
不是两类程序有本质差别，而是——命中的走小函数（可优化），没命中的走
那个 88 KB 的巨函数（不可优化）。

### 7.6 修复

`src/runtime/vm/tierup_policy.js`（新增）+ `src/runtime/vm.js` 一行调用：

```js
require('./vm/tierup_policy').enableVmTierUp();
```

- 只在 Node 宿主生效（判 `process.versions.node`），浏览器/嵌入式直接跳过。
- 进程级生效，把"允许顶级编译的函数大小"整体放宽到 128 KB。
- `SEED_VM_TIERUP=0` 可关闭，回到 V8 默认行为。
- 只调 tiering，不碰语义：1424/1424 测试通过；物理基准 `contacts`/`frame`
  在开关前后完全一致。

这是**宿主层的权宜**，不是 VM 自己的修复。结构性正解仍是 §5 第 4 条：
把 4 份分派副本合成 1 份、并把巨函数拆到 60 KB 以下——那样即使不依赖这个 flag
也能拿到 TurboFan。

### 7.7 顺带发现：一处静默错误（已在 §8 修复）

追查过程中发现 VM 在物理模块上 **静默返回 undefined**：

```bash
node dist/cli.js --vm scratch/probe_bn.seed      # bodyCount() → undefined
node dist/cli.js      scratch/probe_bn.seed      # bodyCount() → 19
```

解释器对，VM 错，且不报错。已收缩到 3 行可复现：

```seed
g0 = 0
...            // 共 20 个全局，让 bN 落在槽位 20
g19 = 19
bN = 0
fn cnt() { return bN }
```

`str(cnt())` 在 VM 下是空串（undefined），解释器是 `0`。特征：

- **只有槽位正好是 20 时复现**；0~19、21+ 都正常。
- 函数体加任何东西（第二个全局引用、多一条语句）就好，因为槽位变了。
- 与本次 tier 改动无关（`SEED_VM_TIERUP=0` 一样复现），也与 `--strict` 无关。
- 已排除 leaf JIT：`_leafReferencesUndeclaredVar` 会把 `v20` 判为未声明并回退字节码。
- `bodyX(i) → bX[i]` 另有 minor 分歧：VM 返回 `undefined`、解释器返回 `null`。

真实影响：`examples/clc/physics2d.seed` 的 `bodyCount()` 在 VM 下返回 undefined，
所以物理引擎**不能**在 VM 上做一致性门禁，直到这个修掉。

---

## 8. 修复：peephole 把操作数当成操作码（2026-11-16）

§7.7 那个被标为"未修"的静默错误，**根因不在 VM，在编译器**。

### 8.1 定位过程

先用分叉实验缩小范围（把 bN 放在槽位 20，其余不变）：

| 写法 | 解释器 | VM |
|---|---|---|
| `print(str(bN))` 直接读 | 7 | 7 |
| `v = bN; print(str(v))` | 7 | 7 |
| `fn cnt() { return bN }; print(str(cnt()))` | 7 | **空串** |
| `fn getb() { x = bN; return x }` | 7 | 7 |
| `fn cnt() { return bN + g0 }` | 7 | 7 |

**只有"函数体仅一条 `return <全局>`"会坏**。这形状正是 leaf JIT 的候选，
但给 `_compileLeafFunction` 挂探针后，两个 leaf 全是 `REJECTED` —— 排除 JIT。

于是直接 dump 字节码，真相是编译器自己产出的：

```
84: JUMP(5)
86: GET_GLOBAL(146)   ← 操作数是 146，但 vars 只有 22 个
88: RETURN(64)
```

`vars.indexOf('bN') === 20`，`20` 恰好是 `OP.ADD` 的编号。

### 8.2 根因

`Compiler._peephole()`（`src/runtime/vm/compiler.js`）为了把
`ADD(20); RETURN(64)` 融合成 `ADD_RETURN(146)`，是**逐字节**扫的：

```js
for (let i = 0; i < len - 1; i++) {
    if (code[i] === 20 && code[i + 1] === 64) {
        code[i] = 146;
    }
}
```

字节码是「操作码 + 操作数」混排的扁平数字数组，**操作数的值完全可能等于某个操作码编号**。
`GET_GLOBAL 20; RETURN` 里的 `20` 是槽位号，却命中 `20 && 64` 规则被改成了 `146`：

```
GET_GLOBAL 20 RETURN  →  GET_GLOBAL 146 RETURN
```

VM 读 `globalVals[146]` 得到 `undefined`，不报错。

同一个 `_peephole()` 里还有两段同类逐字节匹配（`94/61/91`、`142/118`），风险相同。

### 8.3 影响面比"槽位 20"大得多

触发条件是「某个操作数的值恰好是 20，且下一个字节是 `RETURN(64)`」。也就是：

- 第 21 个全局变量 / 局部变量 / 常量 / 跳转偏移……
- 只要那条指令后面紧跟 `return`。

**全语料 303 个 `.seed` 文件逐字节 diff，实测命中 6 个文件**：

| 文件 | 位置 |
|---|---:|
| `tests/seed/scenarios/scn_consecutive_sequence.seed` | @203 |
| `tests/seed/scenarios/scn_math_functions.seed` | @179 |
| `tests/seed/scenarios/scn_string_dp.seed` | @249 |
| `tests/seed/scenarios/scn_tree_algorithms.seed` | @176 |
| `tests/seed/scenarios/scn_validation.seed` | @162 |
| `examples/clc/physics2d.seed` | @6050 |

六处全部是 `146` 变回 `20`，且**没有新增融合（0 处）**——优化一个都没丢；
其余 230 个文件字节码完全一致（另有 67 个文件因子进程超时未纳入对比）。

`examples/clc/physics2d.seed` 就是踩中的：`bodyCount()` 的 `return bN` 中 `bN` 在第 20 槽。
若 `vars.length > 146`，读到的是**另一个变量的值**——比 undefined 更难查。

### 8.4 修复

编译期维护指令起始位置集合 `_opStarts`，`_peephole()` 只在**真正的指令起始处**匹配：

- `emit()` 里 `this._opStarts.add(this.code.length)`；
- 6 处直接 `code.push(OP.CALL_BUILTIN, …)` 改走 `emit()`，保证不漏记；
- 编译类方法时切换 `code` 数组，`_opStarts` 同步保存/恢复；
- `_peephole()` 加 `if (!starts.has(i)) continue;`，**边界信息缺失时直接放弃优化**
  —— 错的字节码比慢的字节码危险得多。

顺带把第一段的循环上界从 `len - 3` 修成 `len - 6`（它访问 `code[i + 6]`）。

### 8.5 验证

| 项 | 结果 |
|---|---|
| 最小复现 `fn cnt() { return bN }`（槽位 20） | 空串 → **7** |
| 槽位 0~41 逐个扫描 | 解释器 / VM **全部一致** |
| `physics2d.seed` 字节码 @6050 | 旧 `146` → 新 `20`（唯一的误伤点） |
| `ADD_RETURN` 融合是否还在 | 在（`return g(a) + h(b)` 仍生成 146） |
| `LT_CONST_RETURN_LOCAL` 融合 | 在 |
| 编译耗时（physics2d） | 旧 8.6ms / 新 7.5ms（中位，无退化） |
| 全语料 303 文件 diff | 误伤修复 6 处，新增融合 0 处 |
| 全量回归 | **1435/1435**（新增 6 项） |

新增 `tests/unit/test-vm-peephole-boundary.js`（6 项）。已用旧版编译器验证过
其中两条断言在修复前**确实失败**（`GET_GLOBAL` 后跟 146、索引越界），不是空测试。

### 8.6 当时仍未修：VM 的 import 不支持源文件目录（已在 §9 修复）

修完这个之后想在 VM 上跑 `examples/clc/physics2d_demo.seed` 做一致性门禁，仍然挡住：

```
$ node dist/cli.js --vm examples/clc/physics2d_demo.seed
Runtime Error: Unknown module 'physics2d'
```

`src/runtime/vm/import_policy.js` 的 `resolveFileModule()` 只做
`path.resolve(process.cwd(), name)`，没有「源文件目录优先」。
CLC 与解释器在 2026-11 初已统一成「源文件目录优先、cwd 兜底」，**VM 没跟上**。
VM 目前完全没有 `sourcePath` 概念，要修需要贯通 `SeedLangVM` 选项 → CLI 传参 → 解析函数。
属于独立改动，未与本次混在一起。

## 9. 修复：VM 的 import 与「模块级全局被当局部」（2026-11-16）

接 §8.6。一句话结论：**`--vm` 现在能跑 `physics2d_demo.seed`，输出与解释器逐行一致，
4 个场景 CHECK 全 1**。中间挖出三层缺陷，一层修完才看得见下一层。

### 9.1 三层缺陷

| # | 现象 | 根因 |
|---|---|---|
| 1 | `Runtime Error: Unknown module 'physics2d'` | VM 只把 `./x`、`../x`、`x.seed` 当文件；**裸名**直接查内置模块表，查不到就报错。且文件解析只按 `process.cwd()` |
| 2 | 修完 1 后能跑，但所有数值是 0 | 编译期 `_inlineFileImports` 的 `_resolveImportFile` 也只按 cwd 找文件 → 找不到就不内联，退化成**运行期子 VM** 加载。子 VM 里编译出的函数携带的是子 VM 的全局槽位号，在主 VM 执行时读到的全是 `undefined`（VM 对未定义全局是宽松的，不报错） |
| 3 | 修完 2 后 S2 堆叠崩掉（`contacts=2` vs `10`，能量 3.9e6 vs 1860） | `compiler.js` 的 `_collectLocalVars` 有一条捷径：函数内「先赋常量、后自增同名变量」就当**函数局部**临时量。physics2d 的 `satNX = 0.0` + `satNX = 0.0 - satNX` 正好命中 → `satNX/satNY` 变成 `collideBoxBox` 的局部槽位，而 `satTest` 写的是全局 → SAT 选出的法向退回 `(0,0)` → 盒子互相穿透 |

第 3 层是最典型的「静默错值」：不报错、不崩溃，只是物理全错。字节码证据：

```
collideBoxBox:  ip=2207 SET_GLOBAL 64 (satBest)     ← 全局
                ip=2211 SET_LOCAL  6  (local#6)     ← 却是 satNX
                ip=2215 SET_LOCAL  7  (local#7)     ← 却是 satNY
satTest:        ip=1474 SET_GLOBAL 64 (satBest)
                ip=1478 SET_GLOBAL 65 (satNX)
                ip=1482 SET_GLOBAL 66 (satNY)
```

### 9.2 修复（8 个文件）

| 文件 | 改动 |
|---|---|
| `src/runtime/vm.js` | 新增 `_sourcePath`（构造选项 `sourcePath`），`_resolveImportModule` 透传 |
| `vm/import_policy.js` | `buildFileModuleCandidates()`：**源文件目录优先、cwd 兜底**；裸名也走一次文件解析；缓存键改成**解析后的绝对路径**（`./lib` 与 `./lib.seed` 不再重复执行）；子 VM 带上 `sourcePath`，模块内部的嵌套 import 相对模块自己 |
| `vm/compiler.js` | `_inlineFileImports(ast, sourcePath)` / `_resolveImportFile(name, sourcePath)` 同口径；内联时把当前模块文件当作该层语句的 basePath |
| `vm/run_cache_key.js`（新增） | 字节码 / JIT 缓存键 = 源码 + `sourcePath` |
| `run_bytecode_resolution.js` 等 5 处 | 换用上面的缓存键（字节码、fast-path、async、JIT 全局缓存、`_lastCode`） |
| `run_guard_runtime_overrides.js` / `run_guard_child_vm.js` | 支持 `vm.run(src, { sourcePath })`，隔离运行换 VM 实例时也带走 |
| `vm/compiler.js`（同上） | 删掉「同名自增 → 局部」捷径 |
| `vm/jit_compiler.js` | 删掉 `[LEAF-DBG] localCount > 20` 的调试输出（它会混进程序 stdout） |

### 9.3 为什么缓存键必须带 sourcePath

`import` 是**编译期内联**的，编译结果取决于「相对哪个目录找文件」。缓存若只按源码正文
做键，同一段文本在不同目录（典型：各测试往自己的临时目录写一份内容相同的 `lib.seed`）
会命中别人编译出的字节码 —— 静默跑错模块，而且只在「先跑过另一个目录」时复现。
未设置 `sourcePath` 时键与原来**逐字节相同**，老路径零影响。

### 9.4 验证

| 项 | 结果 |
|---|---|
| `node dist/cli.js --vm examples/clc/physics2d_demo.seed` | 跑完，4 个 CHECK 全 1，2.5s |
| VM vs 解释器输出 | **逐行一致**（含 S1~S4 全部数值：`91111 / 55246 / 615 / 395214`） |
| 异目录启动（`cd /tmp`） | 同样通过 |
| `node src/runtime/vm.js <file>`（独立入口） | 同样通过 |
| 全量回归 | **1449/1449**（新增 14 项：import +6、freevars +4、physics2d +4） |
| `physics2d.seed` 旧断言 | 解释器 / VM 现在完全一致 |

新增测试：
- `tests/unit/test-vm-import.js` +6：sourcePath 的源目录优先、裸名、嵌套、cwd 兜底、
  `run()` 逐次传入、缺文件报错；
- `tests/unit/test-vm-freevars.js` +4：跨函数写全局、`nx = 0.0` 与 `nx = 0.0 - nx` 并存
  （physics2d 形状）、以及与解释器逐例比对；
- `tests/unit/test-vm-physics2d-demo.js`（4 项）：VM 加载、4 个 CHECK、与解释器逐行比对、
  换 cwd 仍通过。

### 9.5 影响面与风险

- **缓存键**：只在 `sourcePath` 非空时变化；为空的路径（REPL、bench、旧调用方）与改动前一致。
- **删掉的局部化捷径**：少数脚本里「顶部声明 + 函数内自增」的累加量会从局部变回全局。
  这正是解释器与 CLC 的语义（顶部名字 = 文件级全局），所以是**纠正**而不是回归；
  代价是这类名字多了数组索引寻址，性能略降。全量回归无失败。
- **`_fileModuleCache`** 仍是模块级（跨 VM 实例）缓存，本轮未动；键换成了绝对路径，
  不会误共享，但导出对象身份仍跨实例复用。

### 9.6 遗留

- 解释器仍然是「模块标量按值快照、数组按引用」——VM 内联后与 CLC 一致，**解释器才是少数派**。
  `physics2d_demo` 之所以三条路径都过，是因为它只从顶层读模块标量、函数内部自洽。
  要不要让解释器也改成按引用，属于独立设计决定，未动。
- CLC 代码生成快照当前是全量 DIFF，来源是 `tools/clc/sl_runtime.h` 的未提交改动
  （会被内联进每份生成 C），与本轮改动无关；判断前先看 `git status`。

## 10. 性能验证：删掉局部化捷径没有代价（2026-11-16）

§9 删掉那条「同名自增 → 函数局部」的捷径时，我说过「代价是这类名字多了数组寻址，性能略降」。
这句话当时没实测，属于推测。现在补上实测：**推测是错的，没有可测到的代价**。

### 10.1 A/B 方法

旧捷径用 `SEED_VM_OLD_LOCAL=1` 临时挂回去（改动仅限 `_collectLocalVars` 的一处 if，
跑完即删，工作区 grep 残留 0），同一份 `scratch/pbench_template.seed`（16 球，含盒/圆混合场景），
每配置 5 次取中位，并扣除 0 步启动基线。两遍交叉顺序以排除热机/顺序偏差：

| 轮次 | 配置 | 1000 步 | 1500 步 |
|---|---|---:|---:|
| 第一遍 A→B | 旧捷径 | — | 3041 ms |
| 第一遍 A→B | 当前语义 | — | **2998 ms** |
| 第二遍 B→A→B | 当前语义 | 1997 ms | — |
| 第二遍 B→A→B | 旧捷径 | 1986 ms | — |
| 第二遍 B→A→B | 当前语义 | 1943 ms | — |

差异全部在 ±1.5% 以内，小于同一配置内的抖动幅度（1997 vs 1943，2.7%）。
**结论：删捷径对 physics2d 这类负载没有可测影响。**

### 10.2 为什么没有代价

看运行期实现就清楚，两者的差距只有一条 Map 查找：

```
SET_LOCAL:   stack[fp + idx] = value                       // 纯数组索引写
SET_GLOBAL:  vars[vi] -> _globalNameIdx.get(name) -> globalVals[gi] = value
             // 一次单态 Map 查找 + 一次数组索引写
```

- TurboFan 下 `Map.get` 是单态的，几纳秒量级；
- 受影响的名字在 physics2d 里只有 `satNX` / `satNY` 两个（每次 `collideBoxBox`
  调用写 2 次，中间还隔着 4 条轴上的 SAT 投影计算）；
- 每步真正的开销在积分、数组遍历、`cos/sin` 上，这点差异被完全掩盖。

换句话说：**这条捷径省下的不是「数量级」，是「千分之一」。** 而它带来的错值是静默的、
只在特定代码形状下出现（`satNX = 0.0` + `satNX = 0.0 - satNX`），排查成本远高于收益。

### 10.3 当前性能基线（供以后回归对比）

| 负载 | 数字 | 说明 |
|---|---:|---|
| VM 16 球 × 1500 步 | **2998 ~ 3163 ms** | tierup 开；约 2.0 ~ 2.1 ms/步 |
| 同上，`SEED_VM_TIERUP=0` | 19992 ms | 13.3 ms/步 |
| **tierup 净收益** | **6.32×** | 与 §7.5 的 6.5× 一致（机器抖动内） |
| 解释器同负载 | 9136 ms | 6.1 ms/步；VM 比解释器快 **3.05×** |
| 16 球 × 1000 步 | 1943 ~ 1997 ms | 同上口径 |

§7.5 记的 3239 ms 与现在 2998 ms 的差别属于机器状态抖动（本轮同一份代码两次跑就出现
2450 ms 与 3000 ms 的差异），不构成回归或改进。

### 10.4 回归

`node tests/test-suite.js` → **1449 / 1449 通过**（A/B 临时开关已移除，确认无残留）。
