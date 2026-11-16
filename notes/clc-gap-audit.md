# CLC 缺口审计：ROADMAP 上那些"占位符"的实测真相

> 2026-11-16。起因是「看看哪些有占位符，处理这些占位符」。
>
> 一句话结论：**ROADMAP 里标着"⬜ 计划中 / 未实现"的 4 项里，3 项其实早就能用**。
> 真正缺的是「嵌套 / 组合形态」和「解释器侧」，而且**解释器在多项上反而落后于 CLC**。

---

## 1. 审计方法

全仓库先扫了一遍占位符类标记（`TODO` / `FIXME` / `placeholder` / `__XXX__` / 空实现 / 0 字节源文件）：

| 类别 | 结果 |
|---|---|
| `TODO` / `FIXME` / `XXX` / `HACK`（src、tools、tests、examples、docs、notes、bench） | **0 处** |
| 0 字节源文件 | 0 个 |
| 空实现 stub | 0 处 |
| `__SEED_BUDGET_INSN__` / `__SEED_BUDGET_TIME__` | 哨兵错误消息（`throw` 后外层比对字符串），功能正常 |
| `{{name}}` / `{{params}}`（`src/ai/integration.js`） | 模板变量，运行时替换，正常 |
| `__CLOSURE_ARG__`（`src/cli.ts:5593`） | **只生成、从不消费**，全仓库仅 1 次出现 —— 死代码 |
| `__BN__` / `__STEPS__` | 基准模板占位，生成时替换，正常 |

所以"占位符"实际指的是 **ROADMAP「CLC 待实现特性」表里的状态标记**。逐条实测：

工具：`dist/cli.js`（解释器）+ `dist/cli.js --compile-c` + gcc + 运行产物，
19 个用例覆盖 generics / match 解构 / finally / import。脚本见 `scratch/clcgap/run.js`、`run2.js`。

## 2. 实测矩阵（修复前）

| 用例 | 解释器 | CLC | 谁缺 |
|---|---|---|---|
| 泛型函数 `fn id<T>(x)` / `x: T` / `fn pair<A B>` | ❌ `Cannot call non-function` | ✅ 42 / 1 | 解释器 |
| 泛型类 `class Box<T>`（无字段标注） | ✅ 7 | ✅ 7 | — |
| 泛型类 `class Box<T> { value: T }` | ❌ Parse Error | ❌ Parse Error | **两边都缺**（共享 parser） |
| `match` 数组解构 `[a, b]` | ✅ 7 | ✅ 7 | — |
| `match` 数组 `rest` `[a, ...rest]` | ❌ 落到 `_` | ❌ 落到 `_` | **两边都缺** |
| `match` 嵌套数组 `[[p, q]]` | ✅ 3 | ❌ gcc 拒绝整份 C | CLC |
| `match` 对象解构 `{x, y}` | ❌ `Cannot read properties` | ✅ 12 | 解释器 |
| `match` 嵌套对象 `{q: {x}}` | ❌ 同上 | ❌ gcc 拒绝 | **两边都缺** |
| `match` 类型模式 `n is int` | ❌ 落到 `_` | ❌ 条件恒真抢分支 | **两边都缺** |
| `match` 类型模式 `s is string` | ✅ str | ❌ 编译失败 | CLC |
| `match` 解构 + 守卫 | ❌ `Undefined` | ✅ asc | 解释器 |
| `finally` 基本 / 无 catch | ❌ 不执行 | ✅ 执行 | 解释器 |
| `finally` + `return` | ✅ 1 | ✅ 1 | — |
| 嵌套 try + `finally` + rethrow | ✅ `outer: inner` | ❌ 只输出 `fin`（**吞异常**） | CLC |
| 未捕获 `throw` | ✅ `Runtime Error: boom` | ❌ **段错误 exit 139** | CLC |
| `import` 裸名 / `as` / 嵌套 / 循环 / 无扩展名 / 上级目录 | ✅ | ✅ | — |

## 3. 修了什么（5 处）

全部在 `src/cli.ts` + `src/core/parser.ts`，不改运行时。

### 3.1 `match` 的 `...rest` 永远不匹配

`compileMatchPattern` 的数组分支把长度条件写死成 `len == elems.length`。
`[a, ...rest]` 的 `elements` 只有 1 个，于是长度必须恰好 1 —— 多一个元素就落到 `_`。

```ts
// 修前
const conds = [`${matchVar}->len == ${elems.length}`];
// 修后
const conds = [`${matchVar}->len ${pattern.rest ? '>=' : '=='} ${elems.length}`];
```

### 3.2 嵌套解构生成非法 C —— `matchType` 是个**从来没用过的参数**

`generateMatchBindingCode(pattern, matchVar, matchType)` 的第三参数在函数体里
**一次都没被引用**，所有绑定一律写死 `long long`：

```c
// `[[p, q]]` 修前生成的 C（gcc: passing argument 1 makes pointer from integer）
long long sl_p = sl_arr_get(sl_arr_get(a, 0), 0);
// 修后
long long sl_p = sl_arr_get(sl_arr_getval(a, 0).aval, 0);
```

同时 `compileMatchPattern` 对嵌套模式**完全不生成内层条件**，绑定阶段拿到的是野指针。
现在先判运行时 type tag 再递归：

```c
sl_arr_getval(a, 0).type == SL_ARR && sl_arr_getval(a, 0).aval->len == 2
```

### 3.3 `n is int` 条件恒真

类型名列表里只有 `number` / `num`，`int` 落到函数末尾的 `return '1'`：

```ts
// 修前：只认 4 个名字
if (tn === 'string' || tn === 'str') ...
if (tn === 'number' || tn === 'num') ...
return '1';        // ← `int` 走这里，恒真
```

后果是 `n is int` 抢走所有后续分支。实测 `v = "hi"` 时两个分支的条件都编成 `if (1)`。
修成别名集合（`int`/`integer`/`long`/`float`/`double`/`bool`… + `string`/`str`/`text`/`char` + `array`/`list` + `object`/`map`/`dict`）。

另外：类型不符的分支既然永不执行，就**不再生成绑定** —— 否则
`long long sl_n = <char*>` 会让 gcc 拒绝整份 C（`-Wint-conversion`）。

### 3.4 类字段类型标注 `value: T` 三条后端全挂

`src/core/parser.ts` 的类体解析把 `:` 当成"下一个字段名"的开头：

```
class Container<T> { value: T }
                     ^ Parse Error at 2:8 - Expected property name
```

`docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md §7.1` 里这是合法语法。改成复用已有的
`parseTypeExpression()`（泛型实参 / 数组 / 函数 / 可空一并覆盖），只读不写进 AST。

### 3.5 异常语义两处

**吞异常**：`try/finally`（无 catch）生成 `else { /* 空 */ }`，longjmp 落到本层后
执行完 finally 就继续往下走，外层 catch 永远收不到。现在用 `_had_exc_N` + `_pending_exc_N`
记下未处理的异常，finally 之后重新 `longjmp` 给外层。

**未捕获段错误**：`throw` 生成 `longjmp(sl_catch_buf[sl_catch_depth - 1], 1)`，
`sl_catch_depth == 0` 时下标是 `-1` —— 越界访问 `jmp_buf` 数组，实测 exit 139。
ROADMAP 写的"未捕获时写 stderr + exit(1)"其实一直没实现。现在：

```
Runtime Error: boom     (stderr)
exit=1
```

## 4. 修完后

| 用例 | 解释器 | CLC |
|---|---|---|
| `match` 嵌套数组 / 嵌套对象 | ✅ / ❌ | ✅ ✅ |
| `match` rest | ❌ | ✅ |
| `match` 类型模式 int / string | ❌ / ✅ | ✅ ✅ |
| 泛型类单字段 `Box<T>` | ✅ | ✅ |
| 嵌套 try + finally + rethrow | ✅ | ✅ |
| 未捕获 throw | ✅ | ✅ exit 1 |

`match-arr-rest` 等用例里解释器仍是 99（落到默认分支）—— **解释器才是现在的少数派**。

## 5. 剩余缺口（第二轮已全部修完）

> 第一轮（本文 §1–§4）只动了 CLC 的 match / try。第二轮把「解释器侧」和
> 「本轮新发现」一起处理完，逐条状态见下表；改法与踩坑见 §8。

| # | 缺口 | 状态 |
|---|---|---|
| 1 | 泛型类多字段 + 字符串字段 | ✅ 已修 —— 构造调用点推断只按「形参序号」落地，且把形参名当字段名。`init(a, b) { this.first = a }` 里 `a` 不是字段，于是字段留 `long long`、形参被改成 `char*`。现补「形参 → 字段」映射表（`fieldForParam`）。另：方法形参**根本不支持类型标注**（`init(a: A)` 直接 Parse Error），已补 |
| 2 | 解释器：泛型函数调用 | ✅ 已修 —— 声明登记成 `genericFunction`，调用只看 `function`。普通调用现按空类型参数实例化 |
| 3 | 解释器：对象解构 / 解构+守卫 | ✅ 已修 —— 对象值的属性在 `.properties`，`matchPattern` 却读 `.value`（null）；守卫在绑定进环境**之前**求值 |
| 4 | 解释器：`finally` 不执行 | ✅ 已修 —— `executeTry` 从头到尾没读过 `finallyBlock` |
| 5 | 解释器：类型模式 `n is int` | ✅ 已修 —— 补别名表（与 CLC 的 `compileMatchPattern` 同集合） |
| 6 | 解释器：`...rest` | ✅ 已修 —— 长度条件 `!==` → `>=`，并绑定切片 / 剩余键 |
| 7 | `__CLOSURE_ARG__` | ✅ **不是死代码，是漏洞** —— `arr.reduce(fn)`（单实参）会落到 `sl_arr_reduce(obj, args[0], 0)`，把占位符原样写进 C：`'__CLOSURE_ARG__' undeclared`。现单独处理单实参形态（累加器取首元素、从 1 开始） |
| 8 | `match` 里 `return` 会跳过 `finally` | ✅ 已修 —— C 的 `return` 直接跳函数出口，而 finally 是拼在 try 块后面的顺序代码。现给 `return` 生成 finally 链（先求值到 `_ret_N`，再跑 finally，最后 return） |
| 9 | 解释器：方法式内置调用 | ✅ 新发现并已修 —— `arr.map(f)` / `s.upper()` 在解释器里一律 `Cannot call non-function: null`（只有函数式 `map(arr, f)`），而规范与 CLC 都是方法式。现按「接收者是数组/字符串 → 方法名查内置表，接收者作为第一实参」分派；顺带补了**根本不存在**的 `forEach` 内置，并让 `reduce` 同时接受两种实参顺序 |
| 10 | CLC：`arr.find(fn)` 返回值类型 | ✅ 已修 —— 运行时 `sl_arr_find_closure` 返回的是「装进长度 1 数组」的元素（C 无法返回多态），代码生成端却当元素用。现按元素类型拆箱 |

**第三轮已修（见 §9）**：上述第一条「闭包赋值不回传」是**误诊**。真因是
`scanBodyLocals` 把顶层变量登记成闭包自己的局部，生成遮蔽用的新变量；按引用捕获的机制
本来就在（ctx 里存指针）。第三轮把它与零参数闭包、类方法闭包形参一起修完。

**仍未修（记录在案）**：

- CLC `find` 拆箱后，未找到时数值上下文返回 `0`，解释器是 `null` —— 仅在
  `== null` 这类判断上可区分。
- 闭包**逃逸**（被返回 / 存进容器）且捕获函数内局部变量时仍是值复制：栈帧结束后
  局部变量已失效，按引用会悬空，所以只在「不逃逸的数组回调」上启用引用捕获。
  嵌套 `fn` + 返回这类形态本来就被严格预检明确拒绝（不是静默错值）。
- 数组元素是**浮点**时，闭包形参仍是 `long long`，小数被截断（`1.5 → 1`）。
  曾试过位级传真（`sl_dbl_bits` + 运行时 `sl_arr_arg_bits`），但 `map/reduce` 是
  内联展开、直接把 C 表达式塞进 `.fn(...)`，不走统一转型，原本能算的 30 会变成 0，
  已回退。彻底修需要把闭包 ABI 改成「逐形参签名」，属独立课题。
- 「数组里装类实例 / 闭包」这一族：`scn_tree_traversal`、`scn_observable_pattern`
  等语料仍编不过（闭包 ABI 错误已消除，剩下的是数组元素类型推不出 `Sl<Class>*` /
  `SlClosure`、以及 `this` 在闭包体内不可用）。详见 §9.5。

## 6. 验收

```bash
node tests/unit/test-clc-match-patterns.js   # 7 项
node tests/unit/test-clc-try-finally.js      # 4 项
node tests/test-suite.js                     # 1460 / 1460
```

全量套件从 1449 增至 **1460**，失败 0、跳过 0。
`npm run verify:clc-feature` 走的是**自举版**编译器（`selfhost/clc/clc_cli_full.seed`
构建的 stage1），与本次改的 TS 版（`dist/cli.js --compile-c`）是两套实现，
探针 56/56 依旧全过。

## 7. 为什么 ROADMAP 会过时这么多

那些状态标记是**某个时间点的快照**，feature probe 却一直在跑、缺口被填上后没人回头改文档。
更麻烦的是方向也反了：文档默认"CLC 落后于解释器"，而实测显示在 match 解构 / 类型模式 /
finally 上 CLC 更完整。以后判断某特性"谁缺"，**先跑一遍用例，不要信表**。

## 8. 第二轮：解释器侧的 6 个缺陷 + 3 个新发现

第一轮的结论是「解释器在多项上反而落后于 CLC」。这一轮把解释器补齐，并把
新暴露出来的三个坑一起修掉。

### 8.1 解释器：`finally` 从来没被执行过（`executeTry`）

`finallyBlock` 字段 parser 会解析、AST 里有，但 `executeTry` **一次都没读过它**：

```
try { throw "boom" } catch(e) { print("caught") } finally { print("finally") }
→ caught          // 修复前
→ caught / finally // 修复后
```

按 JS 语义重写：先跑 body / catch，把**控制流信号**（return/break/continue/yield）
和异常都当成"挂起"，`finally` 无条件执行后再重放；`finally` 自己抛出的信号覆盖挂起的那个。

### 8.2 解释器：`match` 的四种形态

| 形态 | 修复前 | 根因 |
|---|---|---|
| `{x, y}` 对象解构 | `Cannot read properties of null (reading 'get')` | 解释器对象值的属性在 `.properties: Map`，`.value` 是 null；`matchPattern` 按 `.value` 读 |
| `[a, ...rest]` | 静默落到默认分支 | 长度条件写死 `!==` |
| `n is int` | 恒不匹配 | 运行时类型名是 `number`，别名表里没有 `int` |
| `{x, y} if x > 3` | `Undefined` | 守卫在 `new Environment` **之前**求值，看不见绑定 |

另外 `{x, ...rest}` 绑定出来的对象形状是 `{ type:'object', value: Map }`，
与 `evaluateObject` 的 `{ type:'object', value:null, properties: Map }` 不一致 ——
`q.y` 读不到。现在统一成后一种。

### 8.3 解释器：泛型函数的普通调用

`fn id<T>(x)` 登记为 `type:'genericFunction'`（带 `instantiate`），而 `evaluateCall`
只认 `type === 'function'`：

```
fn id<T>(x) { return x }
print(id(42))      // Runtime Error: Cannot call non-function: genericFunction
```

只有 `id<int>(42)` 这种显式泛型调用能走通（那是另一条 `evaluateGenericCall` 分支）。
现在普通调用按**空类型参数**实例化 —— 泛型参数在函数体里只是类型占位，值来自实参。

### 8.4 方法式内置调用（新发现，默认后端整块缺失）

```
nums.map(fn(x) { return x * 2 })    // Cannot call non-function: null
"abc".upper()                       // 同上
```

解释器只有函数式 `map(nums, f)`。但 `docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md` 的数组方法表
写的是方法式，CLC 也一直按方法式生成（`methodProp === 'map'` 等分支）。

修法是**不做第二套实现**：`evaluateCall` 在接收者是数组/字符串时，把方法名当内置函数
查全局表，接收者作为第一实参 —— 两套写法共享同一份逻辑，不会各自漂移。

顺带补了两个洞：

- `forEach` 内置**根本不存在**（CLC 有分支）：`arr.forEach(f)` → `Undefined variable: forEach`；
- `reduce` 只认 `reduce(arr, init, fn)`，`arr.reduce(fn)` 报实参顺序错误。
  现在按实参类型区分两种顺序。

### 8.5 CLC：`return` 跳过 `finally`

C 里 `return` 直接跳函数出口，而 finally 是**拼在 try 块后面**的顺序代码：

```
fn f(v) { try { match v { 1 => { return 7 } _ => { r = 3 } } } finally { print("fin") } }
f(1)  →  解释器 `fin` + `7`；CLC 只 `7`
```

做法：维护一个「当前词法上包着这条语句的 finally 栈」，生成 `return` 时展开成

```c
{ char* _ret_7 = <值>;
  <finally 语句>
  <出口清理>
  return _ret_7; }
```

求值顺序按 JS（先算返回值再跑 finally，所以 finally 里改变量不影响返回值）。
进入函数/闭包/方法体时清空这张栈 —— 否则 `try { fn f() { return 1 } } finally {…}`
里的 `return` 会把外层 finally 带进闭包体。

### 8.6 CLC：`return "字符串字面量"` 会堆损坏

对照实验（`return` 在 try 内 / try 外）意外暴露的**独立**缺陷：

```
fn f() { return "R" }
v = f()
print(v)      // exit 3221226356 (0xC0000374 堆损坏)，stdout 全空
```

赋值那边一直是对的（`r = "R"` → `sl_r = strdup("R")`），只有 return 漏了 strdup，
调用方按"自有指针"保存、程序结束 `free` 到只读段里的字面量。

### 8.7 CLC：泛型类多字段（`init(a, b)` 名字不同）

```seed
class Pair<A B> { first: A  second: B  init(a, b) { this.first = a  this.second = b } }
p = Pair(7, "x")
```

构造调用点推断只按**形参序号**落地，并且把 `initInfo.params[i]` 直接当字段名查
—— `a`/`b` 不是字段，于是字段留 `long long`、形参被改成 `char*`：

```c
typedef struct { long long first; long long second; } SlPair;
sl_Pair_init(SlPair* self, long long sl_a, char* sl_b) { self->second = sl_b; }  // gcc 拒绝
```

现补 `fieldForParam`（扫 init 体里的 `this.<字段> = <形参>`）。同时方法形参原本
**不支持类型标注**（`init(a: A)` 报 `Expected ')' after parameters`，而 `fn f(x: T)` 合法），
已让两条路一致。

### 8.8 CLC：`arr.reduce(fn)` 把占位符写进 C

`__CLOSURE_ARG__` 被审计标成"只生成不消费的死代码"，实测**是活的漏洞**：
reduce 的单实参形态落到 `sl_arr_reduce(obj, args[0], 0)`，`args[0]` 正是占位符：

```
error: '__CLOSURE_ARG__' undeclared (first use in this function)
```

同批还发现 `arr.find(fn)` 的返回值类型不对：运行时 `sl_arr_find_closure` 返回的是
「装进长度 1 数组」的元素（C 没法返回多态），代码生成端当元素直接赋值 →
`assignment to 'long long int' from 'SlArray *'`。现按元素类型拆箱。

占位符的判据还有第二个问题：**只看方法名、不看接收者类型**。用户类里同名方法同样中招 ——

```
class Observable { map(f) { … } }      →  sl_Observable_map(sl_counter, __CLOSURE_ARG__);
class TreeNode  { find(f) { … } }      →  sl_TreeNode_find(sl_root, __CLOSURE_ARG__);
```

实测 2 个语料文件（`scn_observable_pattern` / `scn_tree_traversal`）。数组那批方法各自从
`expr.arguments` 直接取闭包，本来就不需要这个占位符，所以整段生成逻辑**直接删掉**；
删后全语料 `__CLOSURE_ARG__` 出现次数归零。

（这两个文件仍编不过，但换成另一个**更早就有**的缺口：把 SeedLang 闭包传给**类方法的形参**时
类型不匹配 —— `incompatible type for argument 2 of sl_TreeNode_find`。属闭包实参 ABI，未修。）

reduce 分支顺带改成**两种实参顺序都认**：方法式 `arr.reduce(fn)` / `arr.reduce(fn, init)`
（第一个实参是闭包）与函数式 `reduce(arr, init, fn)`（第二个是闭包），判据只看闭包在第几个位置。

### 8.9 验收

```bash
node tests/unit/test-interpreter-match-patterns.js   # 16
node tests/unit/test-interpreter-generics.js         # 7
node tests/unit/test-interpreter-methods.js          # 11
node tests/unit/test-try-catch-control-flow.js       # 17（+6 项 finally）
node tests/unit/test-clc-try-finally.js              # 8（+4 项 return-through-finally）
node tests/unit/test-clc-class-fields.js             # 3
node tests/unit/test-clc-array-methods.js            # 5
node tests/test-suite.js                             # 全量
```

## 9. 第三轮：闭包捕获 / 闭包 ABI

第二轮把"未修"清单里的一条写成「CLC 闭包捕获是值复制」，这一轮实测发现**是误诊**：
按引用捕获的机制（ctx 里存指针）一直都在，坏在捕获登记和形参签名。逐个拆开：

### 9.1 顶层变量被当成闭包自己的局部（写穿丢失）

```seed
s = 0
nums.forEach(fn(x) { s = s + x })
print(s)          // 解释器 6，CLC 0
```

生成的 C：

```c
static long long sl_closure__cl_1_1(void* _ctx, long long sl_x) {
    long long sl_s = 0;      // ← 全新局部，不是外面的 sl_s
    sl_s += sl_x;
    return 0;
}
```

`compileClosure` 的 `scanBodyLocals` 只排除「当前函数的局部 / 形参」，
**顶层作用域不在其中**，于是 `s = s + x` 里的赋值目标被登记成 `bodyLocalVars`；
`scanCaptured` 随后因为 `allLocal` 含 `s` 而跳过它 —— 捕获表为空，
`ctx` 就成了 `NULL`（这大概是上一轮把它记成"值复制"的原因）。

修法：`isProgramTopVar()`（`topLocals ∪ stringVars ∪ arrayVars ∪ objectVars ∪
instanceVars ∪ objectFields`）在 `scanBodyLocals` 里排除顶层名字。这与解释器一致：
`Environment.assign` 沿作用域链找到外层 `s` 并写穿，赋值**不是**新建局部。

### 9.2 顺带炸出 const 提升的静默堆写入

修完 9.1 后能编译但一运行就崩（stdout 全空）。原因：捕获后写入变成
`(*_c->s) += …`，而 const 提升的文本扫描只看 `sl_s = …` / `sl_s++`，看不见这种写，
于是 `s = 0` 被提成 `const long long sl_s = 0;` —— `_ctx.s = &sl_s` 拿到只读段指针。

修法：所有 `capturedTopVars` 一律从 `topConstPending` 里剔除（宁可不优化）。
实测修后 `CONST: promoted 0 globals to const`，输出 6。

### 9.3 函数内局部：只在「不逃逸」时按引用

```seed
fn sumAll(nums) { total = 0  nums.forEach(fn(x) { total = total + x })  return total }
```

顶层修完后这一例仍是 0：局部捕获（`kind === 'local'`）在 ctx 里存的是**值**
（`long long total;`），闭包写的是副本。直接改成指针有悬空风险 —— 闭包可能被
返回或存进容器活过栈帧。

所以给 `compileClosure` 加 `captureLocalsByRef`，**只在数组方法回调**
（`map/filter/reduce/find/findIndex/every/some/forEach`，同步调用、回调不逃逸）
时传 true。逃逸形态保持值复制；「嵌套 fn + 返回」本来就被严格预检明确拒绝，
不会静默给错值。

### 9.4 零参数闭包 / 类方法闭包形参

| 缺陷 | 症状 | 根因 |
|---|---|---|
| 零参数闭包 | `initialization of 'long long (*)(void*, long long)' from incompatible pointer type` | `SlClosure.fn` 固定两参，闭包却生成 `(void*)`；现补占位形参 `long long _unused_arg` |
| 类方法形参 | `called object 'sl_pred' is not a function` + `incompatible type for argument 2` | `fn` 那条路有「被调用 ⇒ SlClosure」规则（2629 行），类方法 `analyzeMethodNode` 没有；形参默认全进 `localInts2` |
| 闭包调用实参 | `passing argument 2 of 'sl_closure_call1' makes integer from pointer` | `closureTypeVars` 那条路会把 `char*` 等显式转 `long long`，另外三处漏了 |
| 返回布尔的内置 | `print(nums.some(f))` 打 `0`，解释器打 `false` | `exprType` 对比较返回 `bool`、对这类内置返回 `long long`；`print` 现在补一层"看调用名"的判断，不动类型系统 |

### 9.5 元素类型：回调形参、数组形参

```seed
words = ["a", "b", "c"]
out = ""
words.forEach(fn(w) { out = out + w })     // CLC 曾输出一串 18 位数字
fn joinAll(words) { for w in words { … } }  // 形参元素类型无从得知 → 编译错误
```

- `find/findIndex/every/some/forEach` 与函数式 `map/filter/reduce` 此前都给闭包传
  **空类型提示 `[]`**，形参落成 `long long`，`out + w` 生成 `sl_strcat(out, sl_itoa(w))`。
  现统一走 `arrayElemTypeOf`（复用已有辅助，不另造一套）。
- 方法式 `map/filter/reduce` 的三处 `arrayElementTypes.get(arrName)` 也换成 `arrayElemTypeOf`。
- `arrayElemTypeOf` 新增 `funcParamElemTypes`（`函数 → 形参 → 元素类型`），由
  `inferFunctionParamTypesFromCalls` 从调用点推断：实参是数组字面量就取首元素类型，
  是标识符就查已有元素类型。这让 `fn joinAll(words)` + `joinAll(["a","b"])` 终于可用。

**试过并回退**：浮点元素的位级传真。见 §5「仍未修」，内联展开的调用点绕过了统一转型，
把原本"截断但能算"的结果变成 0。

### 9.6 两处场景语料的进度

`scn_tree_traversal` 与 `scn_observable_pattern` 此前因 `__CLOSURE_ARG__` /
闭包 ABI 报错，现在这些错误**已全部消失**（`sl_closure_call1` 指针实参、
`called object 'sl_pred'` 都没了）。但两个文件仍编不过，剩下的是另一族：

- `this.children = []` 被建成 i32 数组，装不下 `SlTreeNode*`；
- `for child in this.children` 把元素读成 `SlMap*`，`child.find(...)` 落到数组的
  `find` 分支，最后生成 `sl_unknown(...)` 或 `sl_arr_find(...)`；
- 闭包存进数组后取出来调用（`Observable.subscribe` → `sub(...)`）没有 `SlClosure`
  元素类型；闭包体内用 `this` 时 `self` 未声明；方法返回 `char*` 但签名是 `long long`。

即「数组里装类实例 / 闭包」+「闭包里访问 this」这条链，属独立课题，未修。

### 9.7 验收

```bash
node tests/unit/test-clc-closure-capture.js   # 8 项，CLC 与解释器逐行比对
node tests/test-suite.js                      # 全量
```

语料扫描（`scratch/scan-markers.js`）：341 个 `.seed`，`compileToC` 失败数
保持 44（无新增），`__CLOSURE_ARG__` 泄漏 0。注意这个扫描只看**代码生成**阶段，
gcc 的类型错误要单独 `--compile-c` 才看得到。

CLC 代码生成快照仍是**全量 DIFF（331 文件）**：来源是 `tools/clc/sl_runtime.h`
早就存在的未提交改动被内联进每份生成 C，与本轮无关 —— 本轮对 `sl_runtime.h`
的净改动为 0（加过又完整回退）。判断前先看 `git status`。

## 10. 第四轮：类方法返回类型 / 方法局部量的闭包捕获

这一轮继续啃 `scn_observable_pattern` 与 `scn_tree_traversal`，只保留"能独立验证、
不会造出静默错值"的修复。

### 10.1 类方法返回类型用错了符号表

`analyzeClassDef` 算 `mReturnType` 时走的是全局 `exprType`，而那一刻 `currentFuncName` 是
null，方法局部量与 `this.<字段>` 全都看不见：

```
class Observable { map(mapper) { obs = Observable(...)  return obs } }
→ long long sl_Observable_map(...)        // 应是 SlObservable*
→ doubled = counter.map(f) 被推成 SlArray*
→ doubled.get() 生成 sl_map_get(sl_doubled, undefined, sl_int(0))
→ error: 'undefined' undeclared
```

现用方法自己的符号表（`methodLocalVarTypes` / `mGetType` / `props` / 构造函数名）来判返回类型。
`TreeNode.find()` 里 `return this.value` 也能拿到字段类型。
验收：`tests/unit/test-clc-closure-capture.js` 的「类方法返回类型」用例。

### 10.2 用户类方法抢不过内置表（exprType）

`exprType` 的 Member 调用分支把 `mapMethods` / `stringMethods` / `arrayMethods` 三张表放在
**类方法查找之前**，于是用户类的同名方法一律按内置算：`Observable.get()` → `long long`，
`Observable.map()` → `SlArray*`（这正是 10.1 连锁错误里 `doubled` 类型错的第二半）。

现把「接收者确定是用户类实例」的判定提到三张表之前；数组 / 映射 / 字符串等内置容器不会命中，
三张表行为不变。`scn_observable_pattern` 的 gcc 错误从 12 降到 8。

### 10.3 方法内的闭包看不见方法局部量与 `this`

普通 `fn` 会把局部量登记进 `currentFuncInitExprs`，**类方法没有**，所以：

```
class Foo { make() { y = 7  return fn() { return y + this.x } } }
→ error: 'sl_y' undeclared
→ error: 'self' undeclared
```

- 方法局部量：在 `compileClosure` 里补查 `funcLocalVarTypes.get(currentFuncName)`
  （捕获判定与 `parentScopeVars` 两处都要加）。
- `this`：C 里它就是方法形参 `self`，闭包是独立函数没有这个形参。现把 `self` 当成一个
  捕获字段放进 ctx（`Sl<Class>* self`，类实例是堆对象，值复制不悬空），生成体里
  `self` → `_c->self`。

验收：`tests/unit/test-clc-closure-capture.js` 的「方法内闭包捕获方法局部量与 this」用例。

### 10.4 试过并回退：从调用点补类方法形参类型

加了一个 pass 扫描 `counter.subscribe(fn)` / `root.addChild(child1)` 这类调用，把
`funcParamTypes` 里的 `long long` 改成 `SlClosure` / `SlTreeNode*`。
结果**喜忧参半**：`addChild` 签名修好了（tree 错误 11→8），但 `push(this.children, node)`
立刻把 `SlTreeNode*` 当整数装箱成 `sl_int(sl_node)` —— 而 `this.children = []` 又是 i32 数组，
于是变成「**能编过但值错**」的静默错误，比编译失败更危险。

已完整回退这一 pass。要真正修需要同时做「类字段数组元素类型」+「类实例指针装箱 sl_ptr」
+「for-in 按 `.pval` 读」一整条链，属独立课题，见 §5 未修清单。

### 10.5 验收与现状

```bash
node tests/unit/test-clc-closure-capture.js   # 10 项，CLC 与解释器逐行比对
node tests/test-suite.js                      # 1522 / 1522，0 失败
```

两处场景语料的 gcc 错误数：`scn_observable_pattern` **12 → 7**，`scn_tree_traversal` 11（未变）。
observable 剩下的是「闭包存进数组再取出来调用」+ `Observable.subscribe` 的 callback 形参类型；
tree 剩下的是「数组装类实例」那一族（见 10.4）。两者仍未编译通过，但没有新增静默错值。

## 11. 全语料 gcc 基线（2026-11-16，修正版）

上一版扫描把 warning 也算成失败，得出「340 文件、296 失败、0 干净」的无效数据。
修正后（`scratch/scan-gcc-errors.js`，只把 `error:` 算失败，warning 单独计数）：

```
total=340  codegenFail=44  gccClean=177  gccFailed=119
warningLines=688  warnOnlyFiles=177
```

错误行分类（按出现次数）：

| 类别 | 次数 |
|---|---:|
| int / 指针不匹配 | 1504 |
| 其他 | 226 |
| 未声明标识符 | 51 |
| 闭包 ABI | 39 |
| 方法分派（sl_unknown / undefined） | 13 |

按错误数排序的前六个文件：

| 错误数 | 文件 |
|---:|---|
| 312 | `selfhost/clc/clc.seed` |
| 187 | `selfhost/clc/clc_cli_full.seed` |
| 57 | `tests/features/extended-features.seed` |
| 57 | `tests/seed/scenarios/scn_sorting_algorithms.seed` |
| 46 | `tests/seed/scenarios/scn_hash_map.seed` |
| 42 | `examples/clc/physics_demo_clc.seed` |

**最重要的修正**：前两轮投入的 `scn_observable_pattern`（7 错）与 `scn_tree_traversal`
（11 错）在这 119 个文件里排在很后面 —— 它们是"有趣但低杠杆"的目标。
真正的主线是 **int/pointer mismatch**，尤其自举产物：`selfhost/clc/clc.seed` 里
`fn isIntExpr(expr)` 的形参被推成 `char*`，却做 `sl_map_get(sl_expr, "type", …)`，
再把结果 `sl_to_int(...)` 送进 `sl_str_eq` / `sl_str_includes` —— 一个模式复现数百次。

最小复现（`scratch` 外的 `/tmp/maparam2.seed`）：`expr.value` 被推成整数，
传给 `includes(expr.value ".")` 时生成 `sl_arr_includes(sl_to_int(...), ".")`。

**建议的下一步优先级**：先修「函数形参的映射字段类型」（成员用作字符串内置首参、
或递归传给形参为 `SlMap*` 的函数），拿 `selfhost/clc/clc.seed` 的 312 作为量化目标；
再做「数组装类实例 / 闭包」那条链；闭包 ABI 与方法分派属于尾部（39 / 13 次）。

## 12. 第五轮：映射字段类型（主线，312 → 84）

按 §11 的基线转去修"整数/指针不匹配"这条主线。过程中确认了源码里早就写着的一条结论：
`inferParamTypesFromUsage` 的注释记录了「把 `expr` 从 `char*` 改成 `SlMap*`」的失败实验
（错误数 1538 → 1599 / 1539），并指出**真正的修法在 codegen 侧**。这一轮按这个指引做。

### 12.1 两处 codegen / 推断修复

1. **字段类型反推**（`seedFunctionParamTypesFromStructure`）：原有规则只认字符串内置的
   首参是 `Identifier`，`includes(expr.value, ".")` 这种**字段访问**首参完全漏掉。
   现补：首参是 `对象.字段` 且内置确定吃字符串时，登记 `fieldTypeHints[on_prop] = 'char*'`；
   `includes/indexOf` 要求第二实参是字符串字面量（否则可能是字符串数组）。
   最小复现从 2 条 gcc 错误降到 0。
2. **Member 兜底按字段类型分派**（`cExpr`）：兜底分支原来无条件生成
   `sl_to_int(sl_map_get(obj, prop, sl_int(0)))`。对象静态类型被推错时（自举产物里
   `isIntExpr(expr)` 的 `expr` 是 `char*`、实际是映射），字段提示明明是 `char*`
   却被 `sl_to_int` 成整数，与字符串字面量比较恒 false，并级联出大量类型错。
   现有正向字段提示时按 `.sval` / `.mval` / `.aval` / `.dval` 取，对象静态类型不是
   `SlMap*` 时补一次强转；没有证据时保持原兜底。

### 12.2 量测

| 指标 | 修前 | 修后 |
|---|---:|---:|
| `selfhost/clc/clc.seed` gcc 错误 | 312 | **84** |
| `selfhost/clc/clc_cli_full.seed` | 187 | 177 |
| 全语料 int/pointer 错误行 | 1504 | **1266** |
| 全语料 gcc 失败文件数 | 119 | 119 |
| 全语料 gcc 干净文件数 | 177 | 177 |

其它高频文件（`extended-features` 57、`scn_sorting_algorithms` 57、`scn_hash_map` 46、
`physics_demo_clc` 42）没变 —— 这一处专治"字段被推错 + 对象静态类型错"的级联。

### 12.3 试过并回退

在 `exprType` 的 Member 分支里让 `fieldTypeHints` 盖过 `funcLocalVarTypes` 的默认
`long long`：自举错误数完全没动（312），已回退。`cExpr` 兜底那处才是对的着力点。

### 12.4 验收

新增 `tests/unit/test-clc-map-field-types.js`（3 项：includes 字符串分派、
字段与字面量比较不再恒假、递归映射形参形态）；全量套件 **1525 / 1525，0 失败**。

### 12.5 剩余

`clc.seed` 的 84 条里最大的一族是 27 条 `sl_map_get` "pointer from integer"：
同一变量在**另一条生成路径**（赋值到字符串变量时）没有带上 12.1 的强转。
其余为 9 条 `sl_gCExpr` 整数/指针、9 条 `SlArray*` 初始化、6 条映射指针不兼容、
5 条返回类型不匹配。再往下做需要先统一各条生成路径的对象转型策略，属下一步。

### 12.6 收尾：统一各条生成路径的对象强转

§12.5 留下的 27 条 `sl_map_get` "pointer from integer"，根因是**同一变量在不同生成路径上
强转不一致**：比较/字符串字段那条路已按字段提示补了 `(SlMap*)`，但

- `x = obj.field` 的字符串赋值路径（cStmt 里 `{ char* _old = …; char* _src = sl_map_get(...) }`）没补；
- `for v in obj.arrayField` 的 materialize 路径没补（这里连字段类型提示都没有，只有
  `fieldArrayNameHints` —— 但"字段是数组"本身就足以证明对象来自映射）；
- Member 兜底的**最后一行**（字段本身没有提示时，如布尔字段 `expr.computed`）没补。

抽了 `mapObjectForField(objNode, propName)` 给三条路径共用，判据：
对象不是 `SlMap*` 且「该字段有正向提示 / 字段名在 `fieldArrayNameHints` / 对象上任意字段
有正向提示 / 对象静态类型是 `long long`」→ 补 `(SlMap*)`。
**同一个对象上任意字段有提示就算映射**这条很关键：布尔字段 `expr.computed` 自己没有
类型提示，但 `expr.type` / `expr.value` 有；不这样统一，同一变量一半能编过一半编不过。

量测（承接 §12.2）：

| 文件 | §12.2 后 | 本轮后 |
|---|---:|---:|
| `selfhost/clc/clc.seed` | 84 | **43** |
| `selfhost/clc/clc_cli_full.seed` | 177 | 168 |

累计：`clc.seed` **312 → 43（约 86%）**，`clc_cli_full.seed` 187 → 168。
剩余 43 条已不是"映射字段取值"这一类，而是调用方/被调方签名不匹配
（`sl_gCExpr` 9、返回 `char*` 的函数返回整数 5、`SlArray*` 初始化 5、
`sl_hasSideEffectCall` / `sl_hasCallTo` 等），属下一课题。

新增第 4 项测试（同一映射对象上的布尔字段），`test-clc-map-field-types.js` 共 4 项。

### 12.7 再收尾：强转路径统一 + 嵌套链 + 无证据字段

§12.6 之后又做了三处，都属于同一条"映射字段取值"主线：

1. **三条生成路径统一强转**（§12.6 已详述）：`mapObjectForField` 覆盖比较兜底、
   字符串赋值、for-in materialize；`clc.seed` 84 → 66 → 43。
2. **顶层嵌套成员链**：`scanAnyMember` 只跑在函数体内，顶层 `o.user.name` 拿不到
   `o_user → SlMap*` → 编译过但运行 0xC0000005。现把同形扫描提前到类型表建立处，
   并去掉对顶层基名的误排除（顶层扫描里基名本来就是全局名）。必须**早于**顶层变量类型
   登记，否则 `sl_result` 仍被声明成 long long。
3. **无类型证据的映射字段按字符串取**：`sl_to_int(sl_map_get(...))` 对字符串恒得 0；
   有数值证据（`fieldNumericAnywhere`）的字段保持 long long，其余按 char* 读。
   这条面最宽，已用全量套件 + 全语料 gcc 基线双重验证。

最终量测（相对 §11 初始基线）：

| 指标 | 初始 | 最终 |
|---|---:|---:|
| `selfhost/clc/clc.seed` gcc 错误 | 312 | **37** |
| `selfhost/clc/clc_cli_full.seed` | 187 | **167** |
| 全语料 int/pointer 错误行 | 1504 | **1104** |
| gcc 干净文件 | 177 | **180** |
| gcc 失败文件 | 119 | **116** |

新通过（gcc 层面）：`scn_json_pipeline`（输出 `Ada`，符合 EXPECT）、
`scn_complex_json_pipeline`（`83`，符合 EXPECT）、`scn_ultimate_json_object`。
**注意最后一个输出 `ok-1` 而 EXPECT 是 `ok-3`**：`len(o.data)` 中的 `data` 是 JSON 数组，
但 CLC 无法从字符串字面量静态得知字段类型，按字符串读使 `len` 得 1。
这是静态信息缺失造成的**静默错值**，已记录为限制，不再靠猜字段类型解决。
`test-clc-map-field-types.js` 增至 5 项（新增顶层嵌套映射字段用例）。

### 12.8 剩余 37 条的构成

已不再是"映射字段取值"这一类：`sl_gCExpr` 签名不匹配 9、返回 `char*` 的函数返回整数 5、
`SlArray*` 初始化 5、`sl_hasSideEffectCall` / `sl_hasCallTo` / `sl_gCompileFunc` 等
调用方与被调方签名不一致。属下一课题（函数签名的一致性推断）。

## 13. 第七轮：函数签名不一致（12.8 的下一课题）

§12.8 留下的 37 条已不是映射字段取值，而是**调用方 / 被调方签名不一致**。
这一轮按"位级转型约定"统一处理，与闭包调用 `castClosureArgs()` 同一思路。

### 13.1 四处修复

1. **用户函数调用按被调形参转型**：`cExpr` 的普通函数调用处现在知道 `funcParamTypes[callee]`。
   - 形参 `long long`、实参是指针 → `(long long)(arg)`：CLC 常把"其实当映射用"的形参
     推成 long long（函数体里自己 `(SlMap*)sl_x` 转回来），调用点不转型 gcc 就报
     `makes integer from pointer without a cast`。
   - 形参是指针、实参是别的指针 → `(<形参类型>)(arg)`：`gCCall(expr)` 形参是 char*，
     实参是映射指针，函数体又转回 SlMap*，补一次转型即可。
   - 形参是指针、实参是 `long long`（CLC 的"没推出来"默认值）→ 同样按形参转型。
2. **`char*` 返回函数的数字分支**：`return 0` 在 cleanup / finally 路径里被声明成
   `long long _r = 0; return _r;`，与函数签名 char* 打架。现在统一按 `char*` 声明
   临时量并 `(char*)` 转型（`NULL`）。
3. 这两处都不改函数签名本身 —— 类型推断的默认值很难一次判对，位级转型是
   "实参位模式 → 形参声明"的最小契约，函数体自己知道该怎么解释。

### 13.2 量测（相对 §12.7 最终值）

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| `selfhost/clc/clc.seed` gcc 错误 | 37 | **12** |
| `selfhost/clc/clc_cli_full.seed` | 167 | **59** |
| 全语料 int/pointer 错误行 | 1104 | **904** |
| gcc 干净文件 | 180 | **181** |
| gcc 失败文件 | 116 | 115 |

`clc.seed` 已退出错误数前十（12 条）。新通过：`scn_retry_once.seed`。
相对最初基线（§11）：`clc.seed` **312 → 12**、`clc_cli_full` **187 → 59**、
int/pointer **1504 → 904**、gcc 干净文件 **177 → 181**。

### 13.3 剩余与风险说明

`clc.seed` 剩余 12 条主要是**赋值目标的容器类型不一致**（`SlArray*` ← `long long`、
`SlSet*` ↔ `long long`），属于局部变量类型推断，不是调用签名，未继续处理。

**风险**：把 `long long` 实参按被调指针形参转型，会在"源程序真的传了整数"时
把一个整数变成野指针。CLC 里 long long 大多是"没推出来"的默认而不是真实类型，
这比原来编译失败更容易跑出错值；因此只对**已知被调形参是指针**时转型，
不猜被调函数的签名。属可接受权衡，但需要在后续类型推断完善后回收这些转型。

## 14. 第八轮：完整 CLI 自举冲刺（部分）

目标 `clc_cli_full.seed`（59 条），本轮降到 **50**。做了两处：

1. **函数式 `includes` 第二参装箱 + 按值比较**：`sl_arr_includes(a, long long)` 用
   `sl_arr_get(a,i) == val` 按位比较，字符串元素装箱成 `SlValue` 后指针位当然对不上。
   新增运行时 `sl_arr_includes_val(SlArray*, SlValue)`：字符串用 strcmp、浮点按数值、
   其余按位模式比较；codegen 改调它并传 `boxFnForType(t1)(arg1)`。
   验证 `includes(names "a")` / `includes(nums 2)` 两后端输出一致。清掉 9 条。
2. 尝试修 `sl_itoa(char*)` 12 条未果（见下）。

**未修的根因（源码级多态）**：`parsePrimary()` 返回 AST map，`subj = parsePrimary()`，
但 `gMatchCond(pat subj)` 里把 `subj` 直接当字符串拼接：
`"sl_v_eq(" + subj + ", …)"`。CLC 推 `subj` 为 `SlMap*`，于是拼接降级生成
`sl_itoa(sl_subj)` → `makes integer from pointer`。这不是类型推断错，是**种子源码
把 AST 节点当代码字符串用**的多态写法；修它需要引入 AST→源码的显式转换，
超出本轮范围，未动。同类还有 `sl_str_charAt` 收到 map、`sbAdd` 的 `parts`
被推成 char* 等。

**验收**：全量套件 1527/1527；`clc_cli_full.seed` 59 → 50，`clc.seed` 12 不变。

## 15. 第九轮：种子源码类型标注（自举继续）

沿着 §14 的结论「源码本身把 AST 节点当代码字符串用」，直接在种子源码里补类型标注，
而不是继续在 CLC 里补转型。改了 3 行（备份 `/tmp/clc_cli_full.seed.bak`）：

- `fn gMatchCond(pat: any subj: string)` —— `subj` 是 `gCExpr(expr.subject)` 的结果，
  即生成的 C 源码字符串，不是 AST map。清掉 12 条 `sl_itoa(指针)`。
- `fn methodFirst(node: any obj: string prop: string builtinExpr: string mArgs: any)` ——
  `obj`/`prop`/`builtinExpr` 都用于拼接生成的 C 代码。清掉 5 条。
- `fn sbAdd(sb: any s: string)` —— `s` 是代码生成片段。清掉 1 条。

`clc_cli_full.seed` gcc 错误 **50 → 38**，`clc.seed` 12 不变，全量套件 1527/1527。

**剩余 38 条**主要是两类 CLC 推断 bug（非源码多态）：
- `mArgs` 这类「数组变量 + `[0]` 索引访问」被推成 `SlMap*`（签名 `SlMap* sl_mArgs`），
  导致 `sl_arr_getval(SlMap*)` 等类型错；
- `sb.parts` 这类对象字段被推成 `char*` 而不是 `SlArray*`，导致 `sl_arr_push(char*, …)`；
- 以及 `sl_set_add` 第二参在 `exprType`/`cExpr` 之间转型不一致（`sl_str(sl_to_int(…))`）。

下一步应修 CLC 的「数组索引 → 元素类型」与「对象字段数组类型」推断，而不是继续标注源码。

## 16. 第十轮：形参直返与返回类型（小步，含一次回退）

- **保留**：`localExprType` 的 Identifier 分支现在会查本函数最终形参类型表
  （`funcParamTypes`）。此前形参在 `localXxx` 集合里被 delete，`fn f(x) { return x }`
  的返回类型永远停在 long long。收益：`clc_cli_full` 38 → 37、`clc.seed` 12 → 10。
- **回退**：试图在 `refineReturnTypesFromFinalParams` 里把"所有 return 同类型"升级为
  该具体类型。最小案例 `fn identity(x) { return x }` 能编过了，但接 `r.a` 时运行时崩溃
  —— 返回 map 的所有权/释放契约没跟上，属于把编译错误换成运行时错误，不可接受。
  已完整回退，错误数不变，行为回到原来的清晰 gcc 错误。

**全量套件 1527/1527。**

**结论**：`clc_cli_full` 从 59 降到 37 后，再往下每类都牵出更深的所有权/多态问题
（返回 map 的释放契约、数组形参的上下文串味、字段数组类型）。继续在 CLC 侧补转型
的边际收益已很低且风险上升。建议暂停自举冲刺，先建回滚点（当前 45+ 文件未提交），
再决定是否单独攻「返回值所有权契约」这一族。

## 17. 第十一轮：返回值所有权契约（已提交 a57a7b3）

1. **返回类型收尾升级**：`refineReturnTypesFromFinalParams` 里，若所有 return 都推成
   同一具体类型（char*/SlMap*/SlArray*），就按它升级返回类型。此前 `fn f(x){return x}`
   的返回类型永远 long long。
2. **借用返回 retain**：返回 `SlMap*/SlArray*/SlSet*` 且值是 Identifier（形参/外层局部）
   时，返回前 retain 一次。函数出口 genCleanup 与调用方 release 不再双重释放。
   最小案例 `fn identity(x){return x}` 此前退出 0xC0000374（堆损坏），现退出 0。
   Member 读取在 cExpr 里已 retain，不重复。
3. **运行时补 `sl_set_retain`**：`return sl_found`（SlSet*）会生成该调用但运行时没有。
   注意前向声明必须用 `struct SlSet_s*`——`SlSet` typedef 在 1894 行，声明区（146 行）
   直接用别名会报 unknown type name，表现为各文件错误数 +2。
4. **快照基线对齐**：7 文件 diff（physics2d*、uninstall_browser、inl_*）溯源为
   **已提交的第十轮 localExprType 修复**（当时漏跑快照）。本轮改动经哈希对比确认
   在语料上零输出变化。--write 后全语料 340 文件 0 diff。

**遗留**：`fn identity(x){return x}` + 读数字字段 `r.a` 仍崩——字段类型推断把
数字字段当 char* 打印（`sl_map_get(...).sval` + `%s`），是另一族问题（字段类型），
不是所有权。所有权契约本身已闭环。

验收：套件 1527/1527；clc.seed 10、clc_cli_full 37（本轮改动语料不可见，预期内）。

## 18. 环境备忘：Git Bash 下 gcc 静默失败（2026-11-16）

复测 §17 基线时发现：在 Git Bash（非 MSYS2 shell）里调 `C:/msys64/ucrt64/bin/gcc.exe`，
会 **exit=1 且零输出**——连 `int main(void){return 0;}` 都编不过。根因：`cc1.exe`
加载不了 `libmpfr-6.dll`（DLL 在 `C:/msys64/ucrt64/bin/`，但该目录不在 Git Bash 的
PATH 里；直接运行 cc1.exe 可见 `error while loading shared libraries`）。gcc 把子进程
的失败吞掉，表现为静默 exit 1，比 `tools/scan-clc-errors.js` 头注释警告的
spawnSync EBUSY（间歇性拿到 0 条错误）更隐蔽——两者都会把「gcc 坏了」误读成「0 错误」。

**修法**：调 gcc 前把 `/c/msys64/ucrt64/bin` 加进 PATH。修复后复测 §17 基线：
`clc.seed` 10、`clc_cli_full` 37，与笔记口径完全一致。

## 19. 第十二轮：字段/元素类型推断（§15、§17 遗留三子问题）

### 19.1 三处证据补全 + 一处兜底分派

1. **映射字面量初始化的数值证据**（`ensureFieldLiteralTypesScanned`，新）：
   全程序扫一次 `{ a: 42 }` / `{ v: 1.5 }`，把字段名登进 `fieldNumericAnywhere`
   （整数）/ `fieldDoubleAnywhere`（浮点，新集合）。此前数值证据只认"参与过
   算术/比较"，**字面量初始化这个最直接的正面证据没人收**。字面量与读取点经函数
   中转会断（`r = identity({ a: 42 })` 后读 `r.a`：identity 返回 Identifier，
   `funcReturnFields` 只登记返回字面量的函数、`objectFields` 对不上 `r`），只有
   字段名级证据还能对上——与 `fieldNameHints`（字符串**用法**证据）对称的另一半。
   第十一轮遗留的 `identity + r.a` 即此：`.sval` + `%s` 把 SL_INT 的 union 位当
   指针解引用，实测 0xC0000005 → 现退出 0、输出与解释器一致。
   只认数字字面量 / 一元 ± 套数字字面量；`{ a: someVar }` 不算证据（那是 long long
   默认值的"没推出来"形态，当数值证据会把真字符串字段读成 atoll 得 0）。
   浮点按 `.dval` 读（exprType Member 兜底返回 'double' + cExpr 生成
   `sl_map_get(..., sl_dbl(0)).dval`），两者同时命中时整数优先（sl_to_int 读
   SL_DBL 只截断，`.dval` 读 SL_INT 是把整数位当 double 解引用）。
2. **数组字面量初始化的字段证据**：同一扫描里 `{ parts: [] }` 把字段名登进
   `fieldArrayNameHints`（与 for-in 证据同一张表）。§15 的 `sb.parts` 三条
   （`strBuilder` 全家死代码从未被调用，`push(sb.parts s)` / `join(sb.parts "")`
   的 Member 接收者证据没人收集——applyBuiltinArgType 4489 行只认 Identifier）
   全部清除。
3. **`: any` 形参按体内用法细化**：`cTypeFromTypeNode` 把 `any` 无条件承载成
   SlMap*（5246 行）。形参若在函数体内有数组用法（`localArrays`，来自 for-in /
   len / push），按 SlArray* 落地，否则维持原行为。§15 的 `methodFirst(… mArgs:
   any)`（体内 `for a in mArgs` + `len(mArgs)`，却被标 `SlMap* sl_mArgs`）清除。
   只对 `any` 放开，`string`/`int` 等真标注不被用法推翻。
4. **兜底读取分派接上名字级证据**：cExpr Member 兜底块（对象级 `fieldTypeHints`
   缺席那条路）原先只按对象级提示分派。修复 2 使 `exprType` 能判出
   SlArray*（scn_min_heap 的 `heap: [...]`），但对象类型未知时读取仍生成
   `sl_to_int(...)`，外层下标路径随之丢掉 `(SlArray*)` 强转。现在对象级提示缺席时
   退到 `exprType(expr)` 的名字级结论（只放行 SlArray*/SlMap*/double——char* 的
   字符串用法证据不接，对象类型未知时 `mapObjectForField` 拿不到强转依据，会把
   原本能编过的 `sl_to_int` 读法换成 int-conversion 错误）。
   连带收益：`stmt.then` / `stmt.alt` / `funcNode.params` / `funcNode.body` 等
   AST 数组字段改按 `.aval` + retain 读，`clc.seed` **10 → 6**。

### 19.2 量测（相对 §17 基线，PATH 修复后口径）

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| `selfhost/clc/clc.seed` gcc 错误 | 10 | **6** |
| `selfhost/clc/clc_cli_full.seed` | 37 | **33** |
| 全量套件 | 1527/1527 | 1527/1527 |
| bootstrap P0 | 10/10 | 10/10 |
| 快照基线 | 340 文件 0 diff | 复核后 --write，回归 0 diff |

快照差异共 10 文件，逐条溯源：8 个测试文件全部是"数字字段按整数读 / 数组字段按
`.aval` 读"的预期语义修正（object_nested 的 `obj.user.age + obj.user.score` 此前
竟走 `sl_strcat` 字符串拼接）；`scn_min_heap` 22 → 18 条 gcc 错误。

### 19.3 已知语义翻转点与遗留

- **`scn_data_serialization` 的 `parsed.age == "30"`**：源码级多态——`age` 在
  line 46 初始化为 int（`{ age: 30 }`）、line 51 存的是 querystring 解析出的
  字符串 "30"。数值证据使读取变 `sl_to_int`（atoll("30")=30，读对），但比较
  生成 `30 == "30"` 的 **int vs 指针** C（恒 false）；旧路径 `sl_str_eq(.sval,…)`
  对字符串存储是对的。修它要在 `==` codegen 做 JS 宽松相等的数值↔字符串强制
  （`sl_str_eq(sl_str_from_int(x), lit)`），牵动共享比较路径，本轮不动，已记账。
- **`fn f(items: any)` + `for it in items` 迭代整数数组仍崩**（新旧同样崩，非本轮
  回归）：for-in 元素类型未知时默认 char*，`s + it` 变字符串拼接、返回类型被
  第十一轮 refine 升成 char*。属「数组形参元素类型」族，与 `any` 细化修完后
  暴露得更清楚了，是下一候选。
- `clc.seed` 剩 6 条、`clc_cli_full` 剩 33 条：多为赋值目标容器不一致、
  map-value 类型（`gClassCtorParams` 存数组值按 int 读）、以及 `expr.args[i]`
  元素访问的 mapValueTypes 缺口。

验收：套件 1527/1527；bootstrap 10/10；`identity + r.a`、直连字面量、浮点字段
三个最小案例 exit=0 且与解释器输出一致。

## 20. 第十三轮：数组形参的元素类型（§19.3 遗留）

### 20.1 根因：基础设施已在位，被两道闸门挡死

§19.3 的崩溃案例（`fn sumAll(items: any)` + `sumAll([1 2 3])`）根因链：
调用点元素类型推断**本来就有**（`inferFunctionParamTypesFromCalls` 末尾的
`funcParamElemTypes` 收集，消费端 `arrayElemTypeOf` 也已接线），但：

1. **容器类型回写被闸门挡住**：回写条件 `ts[i] === 'long long'` 只覆盖默认值，
   `any` 占位承载的 `SlMap*` 不被覆盖。于是形参停在 SlMap*，调用点按第七轮
   规则把数组强转 `(SlMap*)` 传进去，函数体内 `for it in items` 走 map 迭代
   （`sl_map_keys(数组指针)`）→ 0xC0000005。
2. **整数元素被显式跳过**：`if (et === 'long long' || et === 'SlArray*') continue;`
   ——注释自己举了 `sumAll([1,2,3])` 是 long long 的例子，代码却把它扔了。
   元素类型拿不到 → for-in 循环变量退 char* 默认读 `.sval` → `s + it` 变字符串
   拼接 → 返回类型被第十一轮 refine 升成 char* → `printf("%s")` 打数字。

### 20.2 修复

1. **`funcAnyParams` 登记 + 回写放开**：形参里 `: any` 的下标集合（与
   `funcAnnotArrayParamIdx` 同一预扫描）。回写条件增加：`any` 占位（当前
   SlMap*）+ 调用点证据 SlArray* → 放行。只放开数组一种（容器-vs-容器），
   其余实参结论不覆盖；多调用点矛盾由既有 `conflicted` 机制清空。
2. **整数元素也记录**（只认数字字面量首元素，与 §19.1 的 `ensureFieldLiteralTypesScanned`
   同一保守口径）：`[1 2 3]` → long long、`[1.5]` → double、`["a"]` → char*
   （原逻辑）；`[x y]` 类型未知的标识符元素仍不算证据（long long 的"没推出来"
   形态）。同一形参见到互相冲突的元素证据（`elemSeen`）整体作废。

### 20.3 效果与量测

- `sumAll([1 2 3])`：解释器 6；CLC 原 segfault → **6**，且 for-in 直接降成
  `sl_items->i32` + `#pragma omp simd` 整数快速通道，签名/返回/printf 全对。
- `joinAll(["a" "b" "c"])`：字符串元素路径不变。
- **语料 340 文件 0 diff**（改动只对语料里不存在的形态生效）；`clc.seed` 6、
  `clc_cli_full` 33 持平；套件 1527/1527。

### 20.4 记账

- **函数内 `let s = "hi"` 的字面量初始化类型缺口**（预先存在，新旧编译器探针
  逐字节同错）：局部 let 拿字符串字面量初始化，类型不登记、声明缺失、
  return 落 long long 孔。这是 §19.1 字段证据的**函数内变量**同构问题，
  下一轮首选。人工多态用例（同一形参既喂字符串数组又喂整数数组）新旧都
  编不过——elem 冲突作废只是把"静默错误"变"响亮错误"。
- **套件 flaky 一次**：本轮首跑 1521/1528（7 失败且总数 +1），随后 3 连跑
  全干净。未溯源到具体用例，疑似条件用例/环境负载；后续复现需留日志。
- §19.3 的 `==` 宽松相等强制仍在待办。

## 21. 第十四轮：函数内 `let` 字面量初始化（§20.4 遗留）

### 21.1 根因：一行守卫

`analyzeFunctionTypes` 的初始化登记只处理 `Assignment || Assign`（§20.1 的
`setType(tName, et)` 那条路），**`VarDecl`/`LetDecl` 语句整类没人管**。函数内
`let s = "hi"` 于是：变量不进 `funcLocalVarTypes` → `case 'FunctionDef'` 的
`localVarDecls`（7851 行起）不给它发声明 → `sl_s = "hi";` 悬空；`return s` 落
long long 孔。探针 `fn t(){ let s = "hi" return s }` 新旧编译器逐字节同错
（§20.4 记账的预先存在缺口）。

语料没大面积炸是因为大量 let 靠**后续用法**补救（len/push/比较/内置实参表/
赋值链），只有"初始化是唯一证据"的形态踩中——而 `tests/unit/clc_regression/`
的 5 个 `test_let_*.seed` 恰好全是这种形态，旧编译器合计 **10 条 gcc 错误**
（basic 2 / int 3 / mixed 1 / scope 3 / while 1），一直带着伤。

### 21.2 修复

把 `VarDecl`/`LetDecl` 归入同一条登记路径：target 归一化为
`node.target || node.left || (node.name ? Identifier : null)`，value 归一化为
`node.value || node.right || node.init`。其余逻辑（ObjectLiteral →
`localObjectFields`、mapValueTypes、数组解构）不动，自动惠及 let 形态。

### 21.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 5 个 `test_let_*` gcc 错误合计 | 10 | **0** |
| `clc.seed` / `clc_cli_full` | 6 / 33 | 6 / 33（持平） |
| 全量套件 / bootstrap P0 | 1527 + 10 | **1527/1527 + 10/10** |
| 快照基线 | 0 diff | 5 文件差异（恰为 test_let_*）溯源后 --write，回归 0 diff |

diff 方向全部正确：`char* sl_s = strdup("hello")` + `%s`（此前
`printf("%lld", (long long)(sl_s))` 把 char* 当整数打印）、`SlMap* sl_obj` 正确
声明 + 字段预取、释放配对补齐。

### 21.4 记账

- `joinAll` 人工多态用例（同一形参既喂字符串数组又喂整数数组）：本轮后
  **编译干净**，字符串调用点运行正确，整数调用点仍垃圾值/崩溃（elem 冲突作废
  → char* 默认读整数箱）。源码级多态在 CLC 无解， Interpreter 语义正确即验收。
  §19.3 的 `==` 宽松相等强制仍在待办。

## 22. 第十五轮：exprType/cExpr 读取一致化（char* 接入 + 全局类型回退）

### 22.1 两个不一致缺口

1. **char* 名字级证据只影响类型判断、不影响读取**。第十二轮刻意没让
   `fieldNameHints` 的 char* 进 cExpr 兜底（怕无强转依据时把能编过的 sl_to_int
   换成 int-conversion），但它反向制造了 **exprType / cExpr 分歧**：
   `exprType(stmt.value)` 经 fieldNameHints（"字段出现在字符串拼接里"）返回
   char*，读取却仍生成 `sl_to_int(...)`——于是调用点转型判断按 char* 认为
   "无需转型"，实际 C 是整数（实测 clc.seed `gCIntExpr(stmt.value)` 2 条
   `makes integer from pointer` + ObjectLiteral 里 `sl_str(sl_to_int(...))` 1 条
   ——外层包装按 char* 选型、内层读取走整数）。
   修：char* 接入兜底，**闸门是 `mapObjectForField` 实际产出 `(SlMap*)` 前缀**
   （对象有字段提示/同对象任一字段有提示），没有依据时保持原 sl_to_int。
2. **exprType 的 Identifier 分支漏了 setVars**（`varType` 一直有、exprType 没有）。
   加上对称检查 + **赋值登记的全局回退**：`collectFuncOwnedLocals` 的
   ownsLocal 启发式（"函数内赋值过 → 私有局部"）会把函数内修改的顶层全局当
   私有（种子大量 `gXxx = ...` 全局可变状态），`saved = gDeclaredVars` 的源类型
   被 long long 吞掉。修：赋值登记在局部结论是 long long 默认值时回退全局
   exprType（任何已有局部结论不回退，不推翻影子变量判定）。

### 22.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| `clc.seed` | 6 | **3** |
| `clc_cli_full` | 33 | **24** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 2 文件（仅两自举文件）溯源后 --write，回归 0 diff |

diff 全部是 `sl_to_int(sl_map_get(...))` → `sl_map_get(..., sl_str("")).sval`
（强转保留）。

### 22.3 记账

- **语义翻转点**：`if stmt.value == 0` 现在生成 `sval == 0`（指针比整数）。
  与 §19.3 的 `age == "30"` 同族——源码级多态，`==` 的数值↔字符串宽松相等
  强制仍是总解。
- **save/restore 族根因是结构顺序**：`setVars`/顶层容器定型（4840/4867/5096
  行一带）在函数分析定点循环（4739 行）**之后**，分析期 exprType 永远看不到
  集合类型。本轮的全局回退只救了 2 条（savedParamVars/savedDeclared 在
  clc_cli_full 里的形态）；clc.seed 剩 3 条仍卡在声明期。下一候选：把顶层
  容器定型前移到定点循环之前（或加一次 ensure 预扫），风险面大需单独一轮。
- **套件 flaky 已两次，签名固定**：`Published Package Usability` 300s 超时
  （内部 npm pack/install 涉网络），7 = 它的子用例数，总数同步少 7。复现时
  重跑即可，勿误读为回归。

## 23. 第十六轮：顶层容器定型预登记（§22.3 遗留的结构顺序）

### 23.1 结构问题与修法

流水线顺序是死的：**函数分析定点循环（`MAX_ANALYZE_ROUNDS`）在前，顶层全量
登记（元素类型/对象字段/内置实参传播/求解器采纳）在后**——分析期 exprType
对顶层容器一律 long long。类的构造调用推断早先就踩过同一顺序坑（注释原话
"跑得太早：那时顶层全局的类型还没被登记"），解法是补跑；本循用同一思路做
**预登记**：在定点循环前，按 `topInitExprs` 把顶层容器类型加进
stringVars/arrayVars/objectVars/setVars/floatVars。

守卫三条：
1. **加法**：名字已有任何具体结论就跳过（与 `declareTop` 同一口径）；
2. **不碰精细表**（`arrayElementTypes` / `objectFields` / 形参表）——避免
   "先写下的粗糙值被 `!has` 冻住"（4902 行区预登记注释的老教训）；
3. **只认本身可靠的形态：字面量 + 0 参内置**（`set()` / `map()`）。
   首版用 `exprType(init)` 通吃，实测 3 文件 +4 条回归：scn_observable_pattern
   的 `doubled = counter.map(f)` 在定点前 `funcReturnTypes` 还空着，exprType
   误落 arrayMethods 兜底成 SlArray*；scn_complex_json_pipeline 的
   `result = decoded.sum + decoded.count` 经级联把 char* 推错。方法调用/二元
   表达式的类型要等后续轮次才可靠——收紧后回归全部消除（三文件回到基线）。

### 23.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| `clc.seed` | 3 | **1** |
| `clc_cli_full` | 24 | **16** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 7 文件溯源后 --write，回归 0 diff |

快照 7 文件：两自举文件（save/restore 家族清除）+ 5 个 physics2d* 变体——
**精度改善**：物理半宽/半高（bHW/bHH/hx/hy/hw/hh）从 long long（小数截断）
变 double，预登记让浮点初始化在分析期可见、函数返回类型随之升级。

### 23.3 记账

- `clc.seed` 剩 1 条：`gFuncReturns` 在某函数被局部误判成 SlArray*（源码里它
  恒为 map，`{ SlArray* _old = ... }` 保存/恢复包装随之错型）——一次性上下文
  误判，未修。
- `clc_cli_full` 剩 16 条构成：gClass\* 映射的 mapValueTypes（cur/superName 作
  键）、`expr.args[i]` 元素类型、sbBuild 返回类型、若干一次性形态。下一候选
  仍是 `==` 宽松相等强制（牵动共享比较路径）与 mapValueTypes 收集补全。

## 24. 第十七轮：mapGet/mapSet 值类型（试过并回退）

### 24.1 思路与实测

§23.3 点名的 gClass\* 族（~9 条）根因是 `mapGet(X k)` 恒返回 long long
（`BUILTIN_RETURN_TYPES`/`localExprType` 双处硬编码），而值类型证据就在
`mapSet(X k v)` 调用里。方案：mapSet 填 `mapValueTypes`（按 map 名、先到先得），
exprType/localExprType 的 mapGet 分支查表，cExpr 按 `exprType` 分派
（char* → `.sval`、SlArray* → `.aval` + retain，与 Member 兜底同构）。

实测两个方向都更差：
1. **只加填充+消费**：`clc_cli_full` 16 → **37**（+21）。gClassOwnMethods/
   gClassCtorParams 的值（局部 `[]` 数组）登记成功，`ms`/`parentParams` 变成
   指针；但 gClassSuper 没登记——它的值 `superName` 在**分析期**是 long long，
   于是 `cur` 仍是 int 作键（int-conversion ×11）而数组读法已生效（新增
   release_arr(int) ×4）——**部分登记造成指针/整数混合态，比整齐的 long long
   更差**。
2. **补 localExprType Member 的映射默认 char\***（与 exprType 1592 行对齐，
   这是 exprType/cExpr 不一致的第三处实例）：→ **35**，级联更广
   （`constructorParams = m.params` 等形态把数组字段误判成 char*，连锁污染
   gClassCtorParams 的登记值）。

### 24.2 探针确认的事实（供下次直接用）

- analyzeNode 的递归（`Object.values` 全量）能到达 if 嵌套里的 mapSet，
  4 个 gClass mapSet 全部命中填充点；被拒原因是 `localExprType(args[2])`
  返回 long long（superName 经 `localExprType(cNode.superClass)` → Member
  分支无映射默认 → long long；constructorParams 经 for-in 内的
  `= m.params` 重赋值被 setType 成 long long 覆盖了 `= []` 的 SlArray*）。
- `mapValueTypes` 现有两个写入点（`m[k] = v` 收集 + 本轮未落地的 mapSet 收集）
  与两个消费点（computed `m[k]` 读 + 未落地的 mapGet）；表本身按名全局共享，
  多态 map 名（同名不同值型）没有冲突作废机制——落地方案必须先补冲突作废。

### 24.3 结论

与 2353 行一带注释的旧结论同构：**在类型推断里继续加规则，只会把错误在
"类型不兼容 / 整数当指针用"之间搬运**。gClass\* 族的正确修法是先统一
localExprType 与 exprType 的 Member 语义（一个函数收编另一个，而不是各补各的
兜底），再谈 mapGet 值类型——工程量是一个独立轮次以上，且必须带
"部分登记 = 混合态"的守门测试（本轮回退的 +21 就是它的模样）。
本轮零改动提交，基线 1/16 保持，套件 1527/1527。

## 25. 第十八轮：两套 exprType 差异清单（前置分析）+ 表对齐首笔

### 25.1 差异清单（exprType 1399 行 / localExprType 2454 行，26 个消费点全在 analyzeFunctionTypes 生态）

| 分支 | exprType 有、localExprType 缺/错 |
|---|---|
| Member 非计算 | `fieldTypeHints`（跨函数对象级提示）、`returnFieldsOf`（调用结果字段）、`objectFields`（顶层字面量字段表）、instanceVars 类属性、**映射默认 char\*/double**（§24.1 实测它被需要的反面）、memberChainKey（`a.b.c` 链） |
| Member 计算 | 数组字面量内层元素推断（1483 行） |
| BinaryExpr | **比较 → bool**（local 落 long long）、`+` 数组分支 |
| Logical | **整个分支缺失**（local 落 long long，exprType → bool） |
| Call 内置 | `map()` 0 参错判 SlArray*（exprType → SlMap*，1743 行）——**历史 bug 残留**；`set()` 整个不认识（→ long long）；join/reverse/sort/slice/concat/unique/flat/fill/pop/shift 等约 10 项 |
| Unary | `-`/`+` local 传染操作数类型，exprType 落默认 long long——**方向相反的不一致** |
| Conditional | char\*/bool 优先序不同（then=bool, else=char\* 时两边答案不同） |
| Identifier | forInElemTypes / boolVars / classDefs 只有 exprType 查（local 靠 localXxx 六集合 + 顶层委托） |

**已咬人的三处**（本轮修）：`map()` 0 参错判（`gFuncReturns = map()` 登记成数组，
save/restore 包装错型，clc.seed 最后 1 条 + clc_cli_full 2 条）；`set()` 不认识
（`savedDeclared = set()` 落 long long，§22.3 遗留）；赋值全局回退只认 Identifier
源（Call 源享受不到）。

### 25.2 本轮代码改动（表对齐，非新规则）

1. localExprType 的 `map` 拆出 0 参建图 → SlMap*、`set` 0 参 → SlSet*（守卫与
   exprType 1743/1748 行一致：用户类 Set/Map 撞名时不表态）。
2. 赋值登记的全局回退（§22.1 加的）从 Identifier 源扩到 Call 源——
   `x = set()` 函数内写法与顶层同权。

### 25.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| `clc.seed` | 1 | **0（自举冲刺开始以来首次清零）** |
| `clc_cli_full` | 16 | **14** |
| 场景语料抽测（10 文件） | — | 合计 −8、零回归（sequence_dp −4、advanced_sorting −2） |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 12 文件溯源后 --write，回归 0 diff |

### 25.4 统一工程的路线判断（供立项）

差异清单里**机械对齐**（内置表逐项补齐、比较→bool、Logical 分支）是低风险
批量活，可分批做、每批带语料抽测；**语义分歧**（映射默认 char\* 是否进 local、
Unary 是否传染、Conditional 优先序）是第十七轮证明会炸的雷区——必须逐项带
"部分登记=混合态"守门测试单独评估。建议顺序：先机械对齐（预计还能清 5-10 条），
再评估语义分歧的每一条是否值得动。

## 26. 第十九轮：机械对齐第一批（内置表）+ 保存/恢复包装类型修正

### 26.1 改动（全部镜像 exprType 已有语义，无新规则）

1. **localExprType 内置表补齐**（§25.1 清单的 Call 行）：
   - 无条件 double 组：sqrt/sin/cos/tan/log/exp/asin/acos/atan/atan2/log2/log10
     ——此前 local 缺 asin 系/log2/log10（落 long long），且把 sqrt 系错放实参
     传染组；
   - 实参传染组：abs/pow/min/max（首实参 double → double）；
   - random 按 arity：0 参 double、1+ 参 long long；
   - 容器/字符串组：reverse/sort/slice/concat/args/values → SlArray*；
     join/format/getEnv/replaceAll/toLower/toUpper → char*。
   只补**与 long long 默认有分歧**的项（pop/shift/time 等本就 long long，不重复）。
2. **保存/恢复包装类型跟随文件作用域声明**：varType 先查 funcLocalVarTypes，
   而走到 `{ T _old = sl_x; ... }` 包装的赋值写的是 topLocals 全局——同名跨作用域
   时（顶层 `reversed = reverseWords(...)` 是 char*、函数内局部推成 SlArray*）
   包装类型与全局声明错位（实测 scn_cipher_algorithms 两条 incompatible
   pointer）。修：topLocals 命中时屏蔽 currentFuncName 重取 varType。

### 26.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| `clc.seed` | 0 | 0（保持清零） |
| `clc_cli_full` | 14 | **13** |
| 快照 43 文件全量新旧对比 | — | **净 −40**（29 改善 / 10 持平 / 4 恶化 +9） |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |

### 26.3 记账

- 4 个恶化文件（binary_search_optimization +3、subarray_problems +3、
  pipeline_pattern +2、calculator +1）逐个溯源为同一**同名跨作用域**族：
  包装类型改对后，RHS 的多态赋值错误显形（错误搬运而非新缺陷）。
  `reversed` 的案例已存档：顶层 char* / 函数内 SlArray* 同名——名字级集合的
  既有约束（求解器注释 4820 行一带早有声明）。
- 下一批机械对齐：比较 → bool、Logical 分支（§25.1 BinaryExpr/Logical 行）。

## 27. 第二十轮：机械对齐第二批（比较/Logical → bool）+ bool 的 C 落地

### 27.1 改动

1. **localExprType 补比较/位运算/Logical 分支**（镜像 exprType 1620-1623/1942 行）：
   比较 → bool、位运算 → long long、`+` 数组分支 → SlArray*、Logical 整支补上。
   此前 `return a == b` / `return a and b` 的函数返回类型推不出 bool。
2. **'bool' 的 C 落地口径统一**：生成 C 的前导没有 stdbool，`bool` 只在 gcc 的
   C23 默认下碰巧可用、tcc 报 `'bool' undeclared`。三处归一化：
   `funcType`（签名）、Return 分支的两个 `_r` 声明点（`exprType(val) === 'bool'`
   → long long）——**顺带修复了预先存在的隐患**：exprType 的 'bool' 一直在泄漏
   进 `_r` 声明，20 个语料文件里都有 `bool _r = 0;`（tcc 不可编译），全部归一化。

### 27.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| `clc.seed` / `clc_cli_full` | 0 / 13 | 0 / 13（持平——bool 缺口不在自举文件咬人） |
| 快照 20 文件新旧对比 | — | 错误数全部持平（delta 0）；`bool _r` 残留清零 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 产物 `bool` 出现次数 | ~20 处 | **0** |

### 27.3 记账

- 本轮是**语义中立的一致性修复**：错误数不变，价值在（a）两套 exprType 又
  对齐两支；（b）tcc 兼容性隐患清零；（c）funcReturnTypes 从此可能出现 'bool'
  而不产生坏签名。
- §25.4 清单剩余：语义分歧三条（映射默认 char\* 是否进 local、Unary ± 传染
  方向、Conditional 优先序）——每条需带守门测试单独评估，不适合批量。
- 40 个 snapshot compile failures 未盘点（与 tcc bool 隐患可能有交集，值得
  单独一轮统计归类）。

## 28. 第二十一轮：compile failures 归类盘点（只读，零改动）

全语料 340 文件里 40 个 compile failures（实际枚举 46 个，差异是 scratch 内
import 解析的非确定性）**逐个枚举 + 按根因归类**，结论：**没有一个可修的
编译器 bug**——全部是刻意拒绝或有意为之的测试夹具。

| 族 | 数量 | 性质 |
|---|---:|---|
| 嵌套函数定义被拒（`fn` 写在函数体内） | ~24 | **strict 模式刻意拒绝**，报错自带修法指引（"请把嵌套函数提升到顶层"）。支持嵌套 fn 是特性工程不是 bug；这些文件存在是为了测解释器/VM 的闭包语义（closure_counter、dfs 系、backtracking 系） |
| 柯里化/高阶调用被拒 | ~3 | 同上，刻意拒绝（closure_adder_chain 等） |
| import 目标缺失 | ~6 | 有意的失败夹具（scratch/imptest2/missing.seed、tests/seed/basic/math_module.seed 引用不存在的 math.seed）——测 import 失败路径 |
| 解析器不认的 VM 宏语法 | ~4 | `src/runtime/vm/macros/*.seed` 是 **VM 运行时内部件**（`||` 宏体、计算属性键），从不该被 CLC 编译；tests/features 两件是特性测试非 CLC 目标 |

**判读**：snapshot 的 compile failures 基线是「这些文件编不过也要被记录」的
设计（注释原话："编译失败也纳入基线……'突然能编了'也会被发现"）——它的价值
是守住"意外修复/意外退化"，不是待修清单。§27.3 记账的"与 tcc bool 隐患可能
有交集"**证伪**：40 个失败全是解析/strict 拒绝层，与 C 产物层无关。

盘点工具已固化为 `tools/list-compile-rejects.js`（与 `classify-build-fails.js`
的 gcc 错误层互补：一个管生成层拒绝、一个管 C 产物层编译）。

## 37. 第三十轮：三实验回退——证据分级是前置（零代码改动）

### 37.1 本轮三次尝试（全部回退，611 基线保持）

| 实验 | 结果 | 死因 |
|---|---:|---|
| computeClosureTypes 扫描重排（临时表键上下文先行） | 611→632 | 链式推断让早期误判传染后续节点 |
| ForIn 迭代对象 varTypes-first | 611→625 | 同上：扫描期误判遮蔽更优的全局证据 |
| 脱糖闭包的调用点形参提示（closureParamHints 三级来源） | 611→622（dfs 11→7 ✓、backtracking −1 ✓、其余 +16） | hint 被 char\* 默认值的实参污染——`t.value` 这类"名字级 char\* 默认"的实参把真数组的形参带歪 |

三次的共同死因：**分析期 exprType 的结论没有证据分级**——"名字级 char\* 默认"
（映射字段默认字符串）、"没推出来 long long"、真字面量证据在类型系统里
无法区分，任何"优先采用分析期结论"的路线都会放大误判。

### 37.2 方向规格（下次直接照做）

1. **先做证据分级**：exprType 的结论带上来源标签
   （`{ t, conf: 'literal' | 'usage' | 'default' }` 或并行 Map）；
   type-trace 工具（SEED_CLC_TYPE_TRACE）已能统计"没推出来"落点，扩成
   分级统计后先看分布再动手；
2. **hints 只收 literal/usage 级**实参类型，default 级不参与（本轮第 3 实验
   的直接修正版）；
3. 顺带解决：map for-in 键（`for k in handlers` → k: char\*）在闭包扫描里
   仍缺 SlMap\* 分支。

### 37.3 量测口径修正（重要）

§34 的"735"与§35/36 的"667/613"是**不同文件集合**的口径（735 = 35 文件全量；
109 = 旧缓存假象）。本轮起统一口径：**35 个解锁文件全量编译 = 611**（当前）。
套件 1527/1527、bootstrap 10/10 恒定；快照零 diff（本轮零代码改动）。

## 39. 第三十二轮：对象字面量方法闭包的 this 绑定

### 39.1 形态与语义

`createBST()` 返回 `{ root: null, insert: fn(val){ this.root ... } }`——`this`
指字面量自身（调用点 `obj.insert(5)` 的动态绑定）。此前 this 按类实例编译成
`self->X`，非类上下文 self 未声明（hell_suite_4 'self' undeclared ×10）。

### 39.2 实现

1. compileClosure 新参 `selfMapMode/selfExpr`：ctx 字段 `SlMap* self` +
   init `_ctx.self = ${selfExpr}`（字面量构建期指针已有效，后续 map_set
   填充对闭包可见）；类路径（captureThis）不变；
2. cExpr `this.X` 读：map 模式 → `sl_to_int(sl_map_get(_c->self, "X", sl_int(0)))`
   （位保持——指针位往返与旧 (long long)self->value 等价，null 检查在
   union 语义下成立）；
3. cStmt `this.X = v` 写：map 模式 → `sl_map_set(_c->self, "X", 装箱值)`；
4. cExpr 裸 `this`：map 模式 → `_c->self`；
5. ObjectLiteral：Function/Arrow 值属性以 selfMapMode + selfExpr=objId 编译；
6. currentClosureSelfMap 旗标在 compileClosure 设置/恢复（与捕获上下文同款）。

### 39.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| hell_suite_4 | 155 | **148**（self 族清除） |
| hell_suite_2 / hell_suite_3 | 61 / 14 | 61 / 14 持平 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 1 文件溯源后 --write，回归 0 diff |

### 39.4 记账

- hell_suite_4 剩 148 条是多族混合大杂烩（sl_int 收容器实参、arr_get 索引
  char* 化、push_int 不兼容——多为 result/t 命名多态与 elem 链问题）；
- this 的字段级类型（this.value 是数组）在位保持读取下靠位往返，精度有限——
  若后续需要 this.X 的强类型读，可把字面量字段的 exprType 结论挂进
  ctx 字段细化（与 §26 的 closureVarTypes 同手法）。

## 38. 第三十一轮：argTypeConf 证据分级落地（§37.2 规格）

### 38.1 实现

1. **argTypeConf(e)**（exprType 后，function 声明防 TDZ）：轻量镜像 exprType
   的关键判定点，结论带 conf：
   - strong：字面量；全局按名集合（字面量赋值/内置表登记）；
     usage 级字段证据（fieldTypeHints / objectFields / fieldArrayNameHints /
     fieldNameHints）；BUILTIN_RETURN_TYPES / funcReturnTypes；
     computed 的 arrayElementTypes / mapValueTypes；
   - weak：funcLocalVarTypes / funcParamTypes（顺序式推断）；
     「映射字段默认 char\*」猜猜看兜底；
   - unknown：long long 默认洞。
2. **调用点 hints 重接（只收 strong）**：analyzeFunctionTypes 前置两遍扫描
   （名 → fn 节点；调用点实参 argTypeConf 过滤 + 冲突位作废）→
   computeClosureTypes(hints) + closureParamHints/Counts/ReturnTypes/varTypes
   登记；compileClosure 形参三级来源（调用方 hints → closureParamHints →
   closureVarTypes → varType）。
3. **computeClosureTypes 补 map for-in 键分支**：`for k in someMap` → k: char\*。

### 38.2 量测（分级前后对照）

| 指标 | 无分级（§37.1 实验 3） | **分级后（本轮）** |
|---|---:|---:|
| backtracking | 15→14（+污染） | **11** |
| dfs_problems | 11→7（+污染） | **7** |
| union_find | 42→43 | **40** |
| island | 0 | 0 |
| 全解锁文件总数 | 611→622（+11 污染） | **612**（+1） |
| 套件 / bootstrap | — | **1527/1527 + 10/10** |
| 快照 | — | 9 文件溯源后 --write，回归 0 diff |

## 40. 第三十三轮：混合 ==/!= 宽松相等强制（分级门控版）

### 40.1 背景

§19.3/§22.3 两次记账；早期实验**无分级全量强制被回退**（错误 1538 时代，
"治症状"——类型错的前提下把比较改合法只是挪错误）。第三十一轮 argTypeConf
落地后语境已变，按分级门控重做。

### 40.2 实现

cExpr Binary 的 ==/!= 分派尾部（char*-char* 分支之后、裸 C 兜底之前）：
- 数值侧 **argTypeConf conf=strong**（long long / double）且字符串侧任意
  char* → `sl_str_eq(sl_str_from_int(num), str)`（double 用 sl_dtoa）；
- != 镜像 sl_str_ne；
- argTypeConf Member 补数值字面量初始化证据分支
  （fieldNumericAnywhere → long long 标 **strong**）——
  `parsed.age == "30"` 的数值侧即此级。

### 40.3 量测与语义验证

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误 | 612 | **605**（−7） |
| scn_data_serialization（翻转点） | 8 | 5（`30 == "30"` 两种存储形态均正确） |
| CLC 输出 vs 解释器（该文件逐行 diff） | 有差异 | **一致** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 4 文件溯源后 --write，回归 0 diff |

语义验证：`parsed.age == "30"` 生成
`sl_str_eq(sl_str_from_int(sl_to_int(sl_map_get(...))), "30")`——
sl_to_int 对 SL_STR（atoll("30")=30）与 SL_INT（.ival=30）两种存储都得到 30，
两种形态下比较均为真，与解释器宽松相等一致。

## 41. 第三十四轮：嵌套数组元素类型落地（单轮最大收益 −95）

### 41.1 根因

round-13 的调用点元素收集守卫 `et === 'SlArray*'` 一律跳过——
`findRedundantConnection([[1 2] [2 3]])` 的 edges 元素（**行数组**）拿不到 →
`for edge in edges` 的 edge 落 long long → `edge[0]` / `union(edge[0] edge[1])`
全线 ptr-from-int（redundant_connection 22 条 + 冗余可达同类文件）。
嵌套数组（邻接表/网格/矩阵）是种子语料的普遍形态。

### 41.2 修法

删掉守卫里的 `|| et === 'SlArray*'`：ArrayLiteral 首元素是数组字面量 = 真嵌套
证据（`[x y]` 未知名仍跳过——long long 的"没推出来"形态）；冲突作废机制
（elemSeen）兜底混合形态。消费端（for-in 访问器 5873-5880、计算读 5823、
mapValueTypes）本就处理 SlArray* 元素——删守卫后直接全线贯通。

### 41.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 605 | **510**（**−95**，单轮最大） |
| redundant_connection | 68 | **15**（−53） |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 15 文件溯源后 --write，回归 0 diff |

目标族净 −11、全局污染 +1（无分级版：局部 −5、污染 +16）——**分级是
hints 路线成立的前提**这一判断被验证。

## 29. 第二十二轮：嵌套 fn 脱糖为闭包变量（生成层拒绝 → 可编译）

### 29.1 方案

`compileToC` 入口加 **desugarNestedFns** 前置变换：函数体内的
`fn name(...) {...}` 声明改写为 `name = fn(...) {...}` 赋值（Function 表达式），
更深层嵌套递归脱糖。闭包机制（`compileClosure` + `sl_closure_callN`）对函数
表达式本来就支持（`closure.seed` 是 bootstrap P0 用例），分析侧的闭包登记
（analyzeNode 的 localClosures/closureParamCounts/closureReturnTypes）也已存在
——缺的只是把"声明形态"归到"赋值形态"。配套三件：

1. **analyzeNode 扩展**：`name = fn(...)` 赋值形态同样登记
   closureParamCounts / closureReturnTypes（顶层 VarDecl 路径已有、赋值形态补齐）；
2. **调用路径判定扩展**（exprType Call 尾部 + cExpr Call）：除全局
   closureTypeVars 外，也认 `funcLocalVarTypes.get(currentFunc)?.get(name)`
   为 SlClosure/SlClosure2——只查全局集合会让调用点落回 `sl_inc(...)`
   未定义符号（原始失败形态 ①）；
3. **scanNested 预扫保留**（脱糖后命不中，作未预期形态的防线）。

### 29.2 语义边界（实测）

- **指针型捕获**（数组/映射，dfs/backtracking/union-find 系的主要用法）：
  按位复制 = 共享内容，变异正确，与解释器一致；
- **标量捕获变异**：`closure_counter` 的 `count = count + 1` 在 CLC 下
  **输出 6 与解释器一致**——早先审计记的"捕获按值复制不回传"已被此前的
  闭包修复覆盖（对被捕获且被赋值的标量走引用语义）；EXPECT 仅解释器
  runner（tests/seed/test-seed-runner.js）消费，无 CLC 侧断言。
- ⚠️ **ClassDef 不特判进 insideFn**：首版把类体当函数体递归，方法
  FunctionDef 被误转成闭包赋值、类整个摧毁（实测 CLC class Field Types 0/3、
  closure Capture 7/10）——方法由类机制编译，嵌套 fn 脱糖对方法体不适用，
  维持 scanNested 原行为。

### 29.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 生成层拒绝（全语料枚举） | 46 | **11**（全部为有意夹具：import 缺失/VM 宏/解析错误） |
| 解锁文件 | — | **35**（嵌套 fn ~30 + 柯里化 ~3 + 方法内 2） |
| `clc.seed` / `clc_cli_full` | 0 / 13 | 0 / 13（自举文件无嵌套 fn，持平） |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 37 文件 FAIL→真实哈希，--write 后 0 diff（compile failures 40→**5**） |

解锁文件进入"可修复人群"但 gcc 层有错误（union-find 46 / backtracking 18 /
dfs_problems 24）——它们此前连生成都不通过，现在与其他语料同一起跑线。

## 30. 第二十三轮：解锁文件的错误分类 + 自递归闭包修复

### 30.1 分类（40 个解锁文件）

3 个纯闭包文件**全净**（closure_counter / closure_zero_arg_direct /
complex_closure_isolation），32 个有错误：not-a-function ×23、
incompatible-ptr ×23、ptr-from-int ×21、init-incompat ×11。
⚠️ 教训：首轮分类脚本把 gcc 套进了 `node` 前缀（execFileSync 统一入口的
副作用），误报"35 全净"——工具的每个调用点都要人工核对一遍。

### 30.2 修复（两个机制缺口）

1. **闭包体内的自递归调用**：`dfs(r+1, c)` 在 dfs 自己的闭包体里——
   compileClosure 置 `currentFuncName = null`，调用路径查不到类型表 →
   `sl_dfs(...)` 被捕获名改写成 `_c->dfs(...)` → **called object is not a
   function**（not-a-function 主族的根因）。修：新增
   `currentClosureCaptured` / `currentClosureOuterFn` 上下文（compileClosure
   保存/恢复），调用路径（exprType 尾部 + cExpr Call）在闭包体内改查
   "捕获名 + 外层函数类型表"，命中即生成 `sl_closure_callN(sl_dfs, ...)`
   （改写后 `_c->dfs` 是合法 SlClosure 结构）。
2. **SlClosure/SlClosure2 按 arity 对齐**：compileClosure 按参数数选结构体
   （2 参 → SlClosure2），但 localExprType 的 Function 分支与
   funcLocalVarTypes 构建（3680/4522 行）一律 SlClosure——自递归 2 参闭包
   `SlClosure sl_dfs ← (SlClosure2){...}`。修：三处统一按
   `closureParamCounts >= 2` 区分（exprType 的 Identifier 路径 1445 行早已
   区分，对齐的是表达式路径与落表路径）。

### 30.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| island_problems（单一缺陷样板） | 10 | **0（首个全清零的解锁场景）** |
| union_find / backtracking / dfs_problems | 46 / 18 / 24 | 41 / 15 / 22 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 30 文件溯源后 --write，回归 0 diff |

### 30.4 剩余族（解锁文件的错误主体）

union-find 系剩 41 条等，是既有类型推断家族在新代码上的自然分布
（ptr-from-int / incompatible-ptr / undeclared / init-incompat 混合），
按既有打法逐步收敛即可；单文件攻坚性价比开始让位于**按族横向推进**。

## 31. 第二十四轮：闭包变量遮蔽内置（not-a-function/undeclared 横向推进）

### 31.1 修复

按错误形态聚合（109 条 / 15 形态）后，union_find 的 undeclared 族根因是
**遮蔽失效**：函数内 `find = fn(x){...}`（脱糖产物）的 `find(x)` 调用被内置
find 抢走 → `sl_arr_find(sl_i, undefined)`。修法：

1. 提取 `isClosureVarName` / `genClosureCall`（function 声明——exprType 在
   定点循环即被调用，const 箭头实测 TDZ："Cannot access 'isClosureVarName'
   before initialization"）；
2. cExpr Call 分支**最前**（内置 if 链之前）判闭包变量遮蔽；深层原站点降为兜底；
3. exprType Call 同步遮蔽（返回类型按 closureReturnTypes，不落内置 long long）。

### 31.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| union_find | 41 | 42（**−4 undeclared 修复** +1 循环推断产物，见下） |
| consecutive_sequence | 45 | **39** |
| hell_suite_4 | 198 | **191** |
| island_problems / backtracking / dfs | 0 / 15 / 22 | 持平 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 1 文件溯源后 --write，回归 0 diff |

**记账**：union_find 的 +1 是循环推断产物——`root = find(i)` 的
closureReturnTypes['find'] 经 `find 返回 parent[x]` ↔ `parent[x] = find(...)`
的环形链落成 SlArray*，把本应是整数的 root 带歪。循环推断的收敛需要
"return 类型不参与本轮回写"类的守门，单独处理。

### 31.3 流程教训（两次踩中）

**探针 + `git checkout -- src/cli.ts` 与未提交工作不能共存**：本 probe 恢复
流程把未提交的轮内改动回退了两次（第二次靠 tmp 里的产物对比发现 dist 回退、
快照"0 diff"暴露）。规则：**探针前先提交**（或 probe 只改 dist 副本）；
轮内每完成一个可验证单元立即 commit。

## 32. 第二十五轮：闭包 ABI 扩展到 3/4 参（SlClosure3/4 + call3/4）

### 32.1 背景

"too many arguments to function 'sl_closure_call2'" ×14（§30.1 聚合）的根因：
运行时 ABI 只有 0/1/2 参（SlClosure/SlClosure2），而种子的嵌套回调有
3 参（backtracking 的 `isSafe(board row col)`）和 4 参（dfs_problems 的
`dfs(r c visited prevHeight)`）——compileClosure 把 4 参 fn 塞进 2 参结构体
（fn 签名不匹配），调用点把全部实参塞进 call2（too many arguments）。
审计 §14 早有预言："把闭包 ABI 改成逐形参签名，属独立课题"。

### 32.2 改动（全镜像 SlClosure2 既有模式）

1. **运行时**（tools/clc/sl_runtime.h）：SlClosure3/4 结构体 + call3/call4；
2. **compileClosure 结构体发射**：按 params.length 分层选型（isReduce 恒 SlClosure2）；
3. **genClosureCall**：call2/3/4 配 SlClosure2/3/4；
4. **arity 决策点收编**：exprType Identifier（1529）/ localExprType Function
   （2773）/ varType（5822）/ VarDecl 闭包（8189）/ funcLocalVarTypes 落表
   （3689/4531）→ `closureTypeForParams(pc)`；
5. **判定收编**：isClosureVarName / exprType 尾部 / setType 系的
   `=== 'SlClosure' || === 'SlClosure2'` 配对 → `isClosureType(t)`（startsWith）；
6. **ensureClosureWrapper 后缀**：`'2'` → String(paramCount)（3/4 参包装不再
   与 2 参撞名）。

### 32.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| dfs_problems | 22 | **9**（4 参 dfs 解锁） |
| backtracking | 15 | **14**（isSafe ABI 错误清除） |
| union_find / island | 42 / 0 | 42 / 0 持平 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 335 文件 = **内嵌运行时头部更新**（逐文件核对 island：用户代码零变化），--write 归零 |

### 32.4 记账

- backtracking 剩 14 条与 dfs_problems 剩 9 条的主体是 **ctx 字段类型串**
  （`_c->r` 等被外层不完备分析拖成 long long）与**捕获判定**（for-in 循环
  变量 r 被当成捕获进 ctx）——需要闭包捕获机制的专项理解，不适合盲修；
- ≥5 参闭包无 ABI（emit warning 路径未做，语料未出现）。

## 33. 第二十六轮：闭包体作用域化（沙箱 + 自有类型表 + ctx 细化）

### 33.1 根因链（实测钉死）

analyzeNode 的闭包体遍历把闭包自己的局部量泄漏进**外层**函数的类型集合
（ForIn 分支的 setType(keyVar)、赋值 handler 的 setType）→ 泄漏后
scanBodyLocals 的 isFreeName 把闭包自己的 for-in 变量当外层作用域名
（parentScopeVars 命中）→ 不进 bodyLocalVars → scanCaptured 当 func 级
捕获进 ctx → 字段 long long → `_c->r->len` invalid-type、`_c->r = ...aval`
不兼容赋值（dfs/backtracking invalid-type-arg 主族）。

### 33.2 修法（三层）

1. **分析沙箱**：FunctionDef 分支的闭包体遍历前快照 9 个局部集合、走完恢复；
   泛型递归跳过 Function/ArrowFunction/Arrow 体；
2. **闭包自有类型表**：compileClosure 独立扫闭包体（赋值字面量 / for-in 变量
   与元素 / push 元素），登记 funcLocalVarTypes[fnName] +
   funcLocalArrayElemTypes[fnName]，body codegen 期 `currentFuncName = fnName`
   ——既有"本函数自己的局部类型优先"查表机制自动命中；
3. **ctx 字段细化**：外层结论是 long long 默认时按闭包自有表细化。

### 33.3 量测与代价

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| binary_search_range | 31 | **15**（−16，闭包体数组类型正确落地） |
| dfs_problems / backtracking / union_find | 9 / 14 / 42 | 11 / 15 / 43（+4：沙箱切断意外依赖——闭包体数组曾靠泄漏喂全局表） |
| island_problems | 0 | 0 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 38 文件溯源后 --write，回归 0 diff |

净 −12。+4 的代价是"闭包体数组靠泄漏喂全局表"的既有依赖被切断——
正确的长期形态就是作用域化，这些文件随闭包体类型分析的规则补全继续收敛。

### 33.4 流程教训（第三次，升级为铁律）

探针命令里**永远不放 git checkout**——本轮 declareTop 探针把未提交的
第二十六轮改动整体抹掉（靠 HEAD diff 复盘发现），全部重做。规则升级：
**轮内每完成一个可验证单元立即 commit；探针一律先提交或改副本**。

## 34. 第二十七轮：收集器沙箱补全（undeclared 116→49）

### 34.1 根因

第二十六轮沙箱只覆盖了 analyzeNode 与 compileClosure 的 scanBodyLocals；
**collectLocalVars（src/cli/compiler_shared.ts）的泛型递归同样走进脱糖闭包体**
——`qsort = fn(a lo hi){ pivot = ... }` 的 pivot/qi/qj 被记成**外层**的
locals/initExprs → scanCaptured 的 funcLevel（`currentFuncInitExprs.has(n)`）
判真 → 误捕获进 ctx → ctx 初始化引用外层不存在的名字（实测 bench_industry
`_ctx.pivot = sl_pivot` 的 'undeclared' ×116）。aggregate 脚本修正缓存 bug 后
才看到全貌：解锁文件 735 条（此前 109 是 3 文件的假象）。

### 34.2 修法（沙箱原则补全到收集器）

- `collectLocalVars`（compiler_shared.ts）泛型递归跳过 Function/Arrow 体
  （FunctionDef 已有 findModifications 特判）；
- `compileClosure` 的 scanBodyLocals 同跳过（闭包内的闭包）。

### 34.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量编译） | 735 | **667**（−68） |
| undeclared 族 | 116 | **49** |
| bench_industry / industry_clc / bench_seed | 57 / 54 / 2 | **48 / 47 / 2** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 25 文件溯源后 --write，回归 0 diff |

### 34.4 记账

- 剩余主力转向 **bench_industry 系**（62+61 条）：`sl_arr_get((SlArray*)sl_bi, 4)
  - sl_dx * ...` 的 ptr-from-int（算术里数组元素读取的 elem 类型）、
  incompatible-ptr（result 变量 char*/SlArray* 多态）——既有家族在
  大文件上的分布，按族推进；
- aggregate/classify 工具已固化可重复运行（记得删 tmp 缓存或换文件名）。

## 35. 第二十八轮：数组下标写路径同权补强转（ptr-from-int 200→146）

### 35.1 修法

`x[i] = v` 的数组写路径（8654 行一带）裸传对象表达式——对象静态类型停在
long long（"没推出来"默认）时，读路径早有位往返强转
（`sl_arr_get((SlArray*)sl_bi, 1)`，5864 行一带），写路径却裸传 →
`sl_arr_ensure(sl_bi, ...)` ptr-from-int。修：long long 默认时补
`(SlArray*)` 强转（char* 下标写与已知容器保持原样）。实测形态：
bench_industry 的 `bi = bodies[ai]`（bodies 元素类型未知）→ `bi[4] = ...`。

### 35.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误 | 667 | **613**（−54） |
| ptr-from-int（args） | 200 | **146** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 19 文件溯源后 --write，回归 0 diff |

### 35.3 记账

- **同名跨类型复用**（backtracking_advanced：顶层 `result = []`（4 行）与
  `result = "OK:" + ...`（146 行）共用一个全局）——存储级多态，类型冲突
  策略（首容器 init 优先 vs 现行 last-write）需要独立轮次定口径，
  现状是错误在闭包使用点与 146 行之间搬运；
- 下一批：incompatible-ptr ×86（同上一族）、int-from-ptr ×82（arr_set 侧
  的镜像形态）。

## 36. 第二十九轮：computeClosureTypes——闭包返回类型分析期落地

### 36.1 根因与修法

`sl_t = (SlMap*)(sl_closure_call1(sl_makeTree, sl_d));` 配 `long long sl_t`
——闭包返回类型在 **codegen 期**才由 compileClosure 填（closureReturnTypes），
分析期的赋值登记看不到 → decl 落 long long、调用结果带 (SlMap*) 强转 →
每处 1 条 int/pointer 错。

修法：把第二十六轮的闭包扫描提取为 **computeClosureTypes(fnNode, hints)**
（独立扫赋值字面量 / for-in / push，产出 varTypes / elemTypes / retType；
retType 用临时表键注册 varTypes 后按 exprType 求值，用后即删）：
- **compileClosure** 改调它（inline scan 删除；retType 循环删除）；
- **分析期赋值登记**（脱糖形态）改用它——closureReturnTypes 在分析期落地，
  顺带把闭包自有 varTypes 提前注册（codegen 期以同内容幂等重设）。

### 36.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误 | 613 | **611** |
| bench_industry | 48 | **30**（−18，闭包调用赋值 decl 批量修正） |
| backtracking_advanced | — | 9 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 13 文件溯源后 --write，回归 0 diff |
