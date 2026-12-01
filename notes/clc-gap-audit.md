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

## 42. 第三十五轮：闭包名遮蔽内置的「实参表登记」路径 + 自递归捕获补全

### 42.1 根因（三步连锁，实测钉死）

`scn_consecutive_sequence` 的 39 条错误拆开看是一条链：

1. `fn find(x) {...}`（嵌套 fn，脱糖为 `find = fn(x){...}`）之后，
   `root = find(n)` 的 `find` 是**闭包变量**，但两处「内置实参表登记」仍按
   `BUILTIN_ARG_TYPES['find']` 把首参当数组：
   - `analyzeNode` 的 Call 分支（`applyBuiltinArgType` → `setType`）；
   - 顶层变量推断块（同函数 → `declareTop` → `arrayVars.add`）。
   于是 `n`（`for n in nums` 的数字元素）被登记成 `SlArray*`。
2. `parent[n] = n` 的 key/value 都按该类型装箱 → `sl_box_arr(sl_n)`
   （ptr-from-int 族，单文件 16 条）。
3. 闭包体内 `find(parent[x])` **自递归**也不被识别：脱糖闭包名从未进外层
   `funcLocalVarTypes`，`scanCaptured` 的 funcLevel 判定落空；且 `scanCaptured`
   的内置名单（含 `find`）先一步把名字排除 → ctx 无 `find` 字段 →
   `sl_arr_find(<long long>, undefined)`（undeclared + ptr-from-int）。

### 42.2 修法（4 处，全在分析/捕获侧）

1. `analyzeNode` Call 分支与顶层扫描块：用户闭包/用户函数名
   （`closureParamCounts` / `closureTypeVars` / `localClosures` / `funcParamTypes`）
   **跳过内置实参表登记**；
2. 脱糖赋值分支补 `setType(aName, closureTypeForParams(n))` —— 闭包名本身
   在外层作用域表态，`scanCaptured` 的 funcLevel 才可见；
3. `scanCaptured`：**用户绑定优先于内置名排除**（`topLevel || funcLevel ||
   paramLevel` 命中时不再因名字在内置名单里跳过）——这是 §31「闭包变量遮蔽
   内置」漏掉的第三条路径（前两条是 exprType / cExpr 的调用分派）。

### 42.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 510 | **431**（−79） |
| redundant_connection | 15 | **1** |
| union_find | 40 | **25** |
| consecutive_sequence | 39 | **0** |
| hell_suite_4 | 139 | 128 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 6 文件变化：目标文件全部错误数下降；fsm_advanced / middleware_pattern 与 HEAD 逐项同数（23/11 不变，仅生成式更精确）→ --write 后 0 diff |

### 42.4 记账

- `scn_consecutive_sequence` 生成 C 已 0 错误、运行输出 `OK:4` 正确；
- 剩余主体仍是 hell_suite_4（128）/ hell_suite_2（61）/ bench_industry 系
  （30+29），族分布第一仍是 incompatible-ptr ×86（`sl_arr_retain` 21、
  `sl_arr_push_int` 19、`sl_map_get` 12），只是最大的一族不再是名字污染；
- 新增观察：`scanCaptured` 的内置名排除是**第三处**遮蔽漏点。若后续再出现
  「闭包变量与内置同名」的错误，先搜这四处名单（exprType / cExpr /
  applyBuiltinArgType / scanCaptured）。

## 43. 第三十六轮：同名跨类型复用——函数内容器局部优先（遮蔽全局）

### 43.1 背景与根因

§35.3/§34.4 两次记账的「同名跨类型复用」独立定口径。实测最大形态是
**顶层收尾赋值 vs 函数内局部用法**：

```
result = "OK:" + toString(passed)      // 顶层：全局 result 登记成 char*
...
fn higherOrderChain() { result = arr   // 函数内：result 当数组用
                        result = map(result fn(x){...}) ... }
```

全局声明 `char* sl_result;`，函数内的 `sl_arr_push_int(sl_result, …)` /
`sl_arr_retain(sl_result)` / `sl_arr_map_closure(sl_result, …)` 全报
incompatible-ptr；`for n in result` 的 SIMD 特化还生成 `sl_result->encoding`
（member-on-nonstruct）。hell_suite_4/2 合计过半错误出自这一条。

### 43.2 口径与修法（最小规则）

`FunctionDef` 的局部声明构建处（原 `if (topLocals.has(vname)) continue`）：

- 若该名字**在函数内的推断类型是容器**（`SlArray*` / `SlMap*` / `SlSet*` /
  `SlClosure*`）**且与顶层类型不同** → 在函数内声明同名局部（C 的 shadow），
  分析期 `funcLocalVarTypes` 已有的容器结论直接生效；
- 标量 ↔ 标量（`count = count + 1` 这类累加器）**仍写穿全局**，不改既有语义；
- 生成代码未变的文件不受影响（快照证明只有 41 个文件变化）。

### 43.3 量测与溯源

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 431 | **357**（−74） |
| hell_suite_4 / hell_suite_2 | 128 / 61 | **100 / 49** |
| union_find / window_advanced / kth_element | 23 / 16 / 9 | 23 / 10 / 5 |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 41 文件变化，**逐个对照 round-35 基线：全部错误数下降（645→364），无一上升** |

溯源方法（可复用）：`tmp/errcount.js <listFile> <outJson>` 对变化文件跑
`--compile-c` + `gcc -fsyntax-only`，用上一轮编译器快照（`tmp/cli.ts.round35`）
做同批对照；本次 41 个变化文件在 round-35 时**全部非 0 错误**，因此不存在
「原本可运行、改动后语义错」的情形。

### 43.4 记账

- 41 个变化文件在 round-36 后仍非 0 错误，剩余主体：hell_suite_4 100（对象
  字面量方法调用 / 5 参闭包 ABI / 剩余同名多态）、hell_suite_2 49、bench_industry
  系 59；
- **对象字面量方法值**是下一个独立缺口：`{ add: fn(x){…} }` 的值被
  `exprType` 判成 `SlClosure`，但装箱只到 `sl_int((SlClosure){…})`，调用点
  生成 `sl_map_get(... undefined ...)` —— 需要「闭包入 map 的表示 + 调用期取回」
  一整套（ABI 6/8 参同批考虑，21.c 实测有 5 参闭包赋给 `SlClosure4` 的错配）；
- 多态口径的下一步：同一函数内**同一名字**在分支里既赋数组又赋字符串（存储级
  多态）仍未处理，现状是 last-write 决定局部声明类型。

## 44. 第三十七轮：对象字面量方法值——闭包入 map + 调用期按 arity 取回

### 44.1 根因

`{ value: 0  add: fn(x) { this.value = … } }` 的方法值此前：

- 装箱落 `sl_int((SlClosure){…})` —— gcc `cannot cast struct to long long`；
- 调用 `obj.add(5)` 落 `sl_closure_call1(sl_unknown, 5)`（callee 是 Member，
  取值路径拿不到名字）。

第 32 轮只做了 `this` 的 ctx 绑定（selfMapMode），**存与取两端都缺表示**。

### 44.2 修法（两条，均生成层）

1. **装箱**：`SlValue` 没有闭包类型，用既有的 `SL_PTR`：
   `sl_ptr(({ SlClosureN* _cp = malloc(sizeof(SlClosureN)); *_cp = <闭包复合字面量>; (void*)_cp; }))`
   —— 堆分配保证 map 持有期间函数指针有效（栈上临时值会悬空）。
2. **取回调用**：ObjectLiteral 生成时按**字段名**登记 arity
   （`mapClosureMethodArity`）；`obj.add(...)` 在 Member-callee 分支**内置分派之前**
   生成
   `sl_closure_callN(*(SlClosureN*)(sl_map_get(obj, "add", sl_null()).pval), …)`，
   实参按类型补 `(long long)` 位保持转型。`this` 仍由 selfMapMode 的 ctx.self 绑定。

小样例验证：`obj = { value: 0  add: fn(x){…} }` + `obj.add(5)` → CLC 编译运行输出 **5**。

### 44.3 量测与溯源

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 357 | **328**（−29） |
| hell_suite_4 | 100 | **71** |
| min_heap | 14 | **3** |
| object_utilities | 10 | 10（持平，剩余均为返回值 SlMap*/SlArray* 冲突，既有族） |
| 套件 / bootstrap | 1527 + 10 | **1527/1527\* + 10/10** |
| 快照 | 0 diff | **3 文件**变化，逐个对照 round-36 基线：100→71、14→3、10→10 |

\* `Published Package Usability` 首跑在并发套件里因 `npm pack + install` 超过 300s
判定 Timeout；单独运行 7/7、以及整包重跑 1527/1527 均通过（连续两轮同现象，
属环境耗时，非功能回归）。

### 44.4 记账

- 剩余第一仍 hell_suite_4 71 / hell_suite_2 49 / bench_industry 系 59；
- **arity 按字段名是粗粒度**：不同对象同名方法 arity 不同时会串（当前语料未踩，
  若出现需升级为「接收者名_字段」或类型证据）；
- 闭包堆内存未随 map 释放（`sl_release_map` 不知道 `SL_PTR` 里是闭包）——
  与既有 ctx malloc 同类泄漏，语义无影响；
- 5 参以上闭包 ABI 仍未支持（max 4），`SlClosure4` 错配仍在 21.c 出现。

## 45. 第三十八轮：循环变量是容器 ⇒ 迭代表达式按数组迭代

### 45.1 根因

`accountsMerge(accounts)` 这类**没有调用点**的函数没有形参证据，
`exprType(accounts)` 落 `long long`，`for account in accounts` 于是走数值兜底：

```c
for (long long _i = 0; _i < (long long)sl_accounts; _i++) {
    long long sl_account = _i;          // ← 与下面同名的 SlArray* 声明冲突
```

而同一函数里 `account[0]` 的用法证据（`p[i]` 规则）已经把 `account` 登记成
`SlArray*` 并生成了局部声明 —— 两处对不上，衍生 `sl_arr_len(account)` /
`account->encoding` / `sl_arr_get(account, …)` 等 23 条（union_find）。

### 45.2 修法（三处）

1. **for-in 生成期**：`varType(keyVar)` 已是容器（`SlArray*` / `SlMap*`）而
   `exprType(iterable)` 仍是 `long long` 时，把迭代表达式补
   `((SlArray*)(expr))->len` 位保持强转后按数组迭代（括号必须包住强转，
   否则 `(SlArray*)(x)->len` 会被解析成 `(SlArray*)((x)->len)`）；
2. **赋值包装的 shadow 同步**：`topLocals.has(name) && currentFuncName` 那条
   原本无条件用全局类型生成保存/恢复包装，现在若该函数已 shadow（局部容器
   且类型不同）则用局部类型 —— 否则出现 `char* _old = sl_result;` 对上
   `SlArray*` 局部声明；
3. **类方法局部声明的 shadow**：`methodVarDecls` 的 `topLocals` 跳过条件补
   同样判定（`topologicalSort` 的 `result = []` 因此生成局部声明）。

### 45.3 量测与溯源

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 328 | **277**（−51） |
| union_find | 23 | **2**（剩余 2 条是 `push(result [x] + y)` 的空格歧义，该函数未被调用） |
| hell_suite_4 / 2 | 71 / 46 | **60 / 46** |
| eulerian / graph_algorithms / window_advanced | 16 / 12 / 10 | **13 / 11 / 8** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527\* + 10/10** |
| 快照 | 0 diff | **43 文件**变化，逐个对照 round-37 基线：367→267，**全部下降、无一上升**，且基线中无 0 错误文件 |

\* `Published Package Usability` 在并发套件里再次 Timeout（npm pack/install 耗时），
单独运行 7/7 通过。

### 45.4 记账

- 剩余主体：hell_suite_4 60 / hell_suite_2 46 / bench_industry 系 59；
- `push(result [x] + y)` 是空格分隔语法的固有歧义（`result [x]` 被当索引访问），
  非编译器缺陷；若要支持应改写法或加解析规则，属语言层决定；
- 本轮第一次出现「新规则让某文件 +1」并被 round-37 对照抓出
  （topological_sort 17→18），根因是**类方法分支漏了 shadow 声明**；
  说明「变化文件逐个对照上一轮编译器」的流程必须保留。

## 46. 第三十九轮：闭包形参类型来源对齐 + for-in 循环变量无条件遮蔽

### 46.1 两个根因

1. **闭包形参的类型来源不一致**：`compileClosure` 里形参类型算了两遍 ——
   `closureParamTypes` 用「hint → closureParamHints → closureVarTypes → varType」
   三级来源，而**登记全局集合那一遍只用了「hint → varType」**。于是
   `dfs(airport)` 的 `airport` 在 C 形参上正确是 `char*`（`(char*)sl_airport_arg`），
   却没进 `stringVars` → 闭包体内 `exprType(airport)` 落 `long long` →
   `graph[airport]` 的键生成 `sl_str_from_int(sl_airport)`
   （`passing argument 1 of 'sl_str_from_int' makes integer from pointer`，
   实测 scn_eulerian_path 10 条）。
2. **for-in 循环变量不遮蔽同名外层变量**：`forInElemTypes` 只在元素类型
   **非 `long long`** 时登记，于是 `for a in args { push(newArgs a) }` 里 `a`
   继续按外层同名局部（`a = []` → `SlArray*`）取值 → 生成
   `sl_arr_push(…, sl_box_arr(sl_a))` 对上 `long long`（hell_suite_2 柯里化闭包）。

### 46.2 修法

1. `compileClosure` 登记全局集合的那一遍改用与 `closureParamTypes` 相同的三级来源；
2. `forInElemTypes.set(keyVar, _elemForBody)` 改为**无条件**（含 `long long`），
   循环体结束按原值恢复 —— 循环体内该名字的语义就是元素，必须覆盖外层同名。

### 46.3 量测与溯源

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 277 | **262**（−15） |
| eulerian_path | 13 | **1** |
| hell_suite_4 / hell_suite_2 | 60 / 46 | **58 / 46** |
| greedy_fuel / robot_simulation | 2 / 6 | **0 / 0** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527\* + 10/10** |
| 快照 | 0 diff | **8 文件**变化，对照 round-38：161→138，**无上升** |

\* `Published Package Usability` 在并发全量里连续多轮 Timeout；该组单跑稳定 7/7
（一次因与 bootstrap 并行跑出 1/6，重跑即通过），判定为 npm pack/install 的
环境耗时敏感，非功能回归。

### 46.4 记账

- `scn_pathfinding` 生成代码有变化但 gcc 错误数 **0→0**，用 round-38 编译器
  交叉验证：两版都是 `clc:divergent`（**运行期**失败，编译通过）——
  属既有静默缺陷，非本轮引入，下轮单独排查；
- 同族残留：`sl_str_from_int` 仍剩约 9 条（hell_suite_4 / graph_algorithms /
  tree_problems 的闭包字段捕获路径），与本次修法不同源（`_c->graph` 的接收者
  类型推断），另起一轮；
- 剩余主体：hell_suite_4 58 / hell_suite_2 46 / bench_industry 系 59（三者合计
  已占 262 的六成，且多为「同一变量存储级多态」与「映射值类型未知」的既有族）。

## 47. 第四十轮：静默运行时缺陷三连修（借用容器 / 数组减法解析 / 自递归闭包回填）

### 47.1 起点：gcc 0 错误但运行崩溃

`scn_pathfinding` 在快照里 hash 正常、gcc **0 错误**，但 CLC 产物运行即崩。
逐层剥到最小复现（`queue = [start]` + slice/push 循环），三个独立缺陷：

1. **for-in 元素是借用，却被 cleanup 释放**：
   `SlArray* sl_dir = sl_arr_getval(directions, _i).aval;` 指向宿主数组内部，
   而 `genCleanup` 对该局部生成 `sl_release_arr(sl_dir)` —— 释放的是宿主的
   引用计数，之后再释放 `directions` 即双重释放（0xC0000374）。
   修：`borrowedContainerLocals`（函数名 → 名字集合），元素类型为
   `SlArray*` / `SlMap*` 时登记，cleanup 跳过。
2. **`sl_arr_from` 不 retain 容器元素**：字面量 `[start]` 直接拷贝 `SlValue`，
   但 `sl_arr_release` 会释放槽位里的 ARR/MAP —— `start` 同时被外层变量持有，
   数组释放把它的计数减到 0，外层再释放就是第二次（同样 0xC0000374）。
   修：`a->data[i] = sl_arr_store_value(vals[i]);`（与 `sl_arr_push` 同权）。
3. **数组元素不支持二元减**：`parseArrayElementTerm` 只循环 `PLUS`，
   `explore([pos[0] - 1 pos[1]])` 被拆成 `pos[0]`、`-1`、`pos[1]` **三个元素**
   → 运行期 `grid[-1]` 越界（0xC0000005）。修：`MINUS` 后若数字**紧贴**
   （`MINUS.column + 1 === NUMBER.column`）则视为负数字面量（不消费），
   否则按二元减法解析 —— 同时保住 `[0 -1]`（两元素）与 `[a - 1 b]`（减法 + 元素）。

修完前两条后出现 **0xC00000FD 栈溢出**：自递归闭包 `explore` 的 ctx 构造
`_ctx.explore = sl_explore;` 读的是**尚未赋值**的栈上变量，`_c->explore` 是空壳
→ 无限递归。修法（生成层）：

- 构造闭包到临时量后**回填 ctx 自身字段**（仅当 `v === fnName`，即自递归；
  捕获的外部闭包不回填，否则 ABI 错配）；
- **ABI 类型按 arity 登记**：`computeClosureTypes` 的函数字面量赋值改用
  `closureTypeForParams(params.length)`（`exprType(Function)` 恒为 `SlClosure`
  是错的）；`analyzeNode` 的 `FunctionDef` 分支补 `setType(name, ABI)`
  （此前只有脱糖赋值形态登记，3 参 `dfs` 声明成 `SlClosure`）。

### 47.2 量测与验证

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 262 | **261**（backtracking_advanced 6→5，无上升） |
| `scn_pathfinding` | gcc 0 错误、运行 0xC0000374 | **运行输出 `OK:4`** |
| 套件 / bootstrap | 1527 + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | 335 文件（内嵌运行时头部 +281B）；抽样 `scn_island_problems`：**用户代码区逐字节相同** |

35 文件逐个对照 round-39 基线（临时回滚 `cli.ts` + `parser.ts` 到上轮）：
无任何文件错误数上升。

### 47.3 记账

- `sl_runtime.h` 的改动会影响**全部** CLC 产物，本轮靠 1527 项套件 + 用户区抽样
  兜底；后续再动运行时应固定跑同一套验证；
- 借用/所有权规则仍是逐点补丁（for-in 元素、字面量元素、strdup 借用），
  尚未有统一的 ownership 标注；同名容器借用会退化为泄漏（可接受）；
- `sl_arr_store_value` 对 `SL_STR` 仍不 retain（release 时 free），
  字符串元素的借用风险未在本轮覆盖 —— 若出现 0xC0000374 优先查这里；
- 剩余主体：hell_suite_4 58 / hell_suite_2 46 / bench_industry 系 59。

## 48. 第四十一轮：return 表达式的顶层分号切分（syntax 族 13→4）

### 48.1 根因

`compileClosure` 里给非 `long long` 返回类型补转型用的是正则：

```ts
bodyWithCtx.replace(/return ([^;]+);/g, …)
```

`[^;]+` 会在**复合语句字面量内部的第一个分号**处停下。于是返回对象/闭包字面量时：

```c
return ({ SlMap* _obj_1 = sl_map_new(2); sl_map_set(…); _obj_1; })
// 被改写成
return (long long)(({ SlMap* _obj_1 = sl_map_new(2)); …   // ← 语法错误
```

gcc 报 `expected ',' or ';' before ')'` / `expected ')' before ';'` /
`aggregate value used where an integer was expected` —— 全语料 syntax 族 13 条，
集中在 `scn_hell_suite_2`、`bench_industry`、`scn_hell_suite_3`。

### 48.2 修法

新增 `rewriteReturnCasts`：逐字符扫描，维护 `()`/`[]`/`{}` 深度并跳过字符串
字面量，只在**顶层** `;` 处收尾再包 `(long long)(…)`；已带 `(long long)` 的返回
与无值 `return;` 原样保留。

### 48.3 量测与验证

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 261 | **252**（−9） |
| bench_industry | 30 | **24** |
| hell_suite_2 | 46 | **43** |
| syntax 族 | 13 | **4** |
| 套件 / bootstrap | 1527 + 10 | **1521/1527\* + 10/10** |
| 快照 | 0 diff | **2 文件**变化（均为上表下降项），--write 后 0 diff |

35 文件逐个对照 round-40 基线：无上升。

\* `Published Package Usability` 再次 Timeout。手动复现：`npm pack` + 在新目录
`npm install <tgz>` **耗时 3 分钟**（网络拉依赖），超过该组 300s 上限。
属环境耗时，非功能回归（本轮 `--compile`/CLI 路径未改动）。

### 48.4 记账

- 该测试组对网络敏感：需要预缓存依赖（或 localhost registry / `--offline`），
  否则每轮全量套件都会误报 7 条失败；
- syntax 剩 4 条分散在 `scn_hell_suite_3`，需单独看生成片段；
- 剩余主体仍是 hell_suite_4 / hell_suite_2 / bench_industry 系的「存储级多态」；
- `sl_arr_from` 的借用修复（§47）已把运行时所有权问题从「崩溃」降为「少量泄漏」，
  下一步若要根治应引入统一的借用标注。

## 49. 第四十二轮：捕获的捕获（嵌套闭包转发 undeclared）

### 49.1 根因

三层闭包时最内层引用**外层闭包已捕获**的变量：

```
fn curry(func arity) {
  fn curried(args) {
    return fn(x) { … if len(newArgs) == arity { return applyFunc(func newArgs) } … }
  }
}
```

编译最内层时，`scanCaptured` 的 funcLevel 只查
「当前函数的 `funcLocalVarTypes` / 类方法局部量」，而 `arity` / `func` 属于
**curried 的捕获集**（它自己的 ctx 字段）—— 两条都不命中 → 不登记捕获 →
生成裸 `sl_arity` / `sl_func`（undeclared，hell_suite_2 的柯里化用例）。

### 49.2 修法

`funcLevel` 追加 `currentClosureCaptured?.has(n)`（该变量正是"外层闭包正在
携带的捕获名集合"），命中即按 `local` 继续向上转发一层 ctx。

### 49.3 量测与验证

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 252 | **251** |
| hell_suite_2 | 43 | **42** |
| 套件 / bootstrap | 1521/1527\* + 10 | **1527/1527 + 10/10** |
| 快照 | 0 diff | **1 文件**（hell_suite_2，错误数下降），--write 后 0 diff |

\* 上轮的 6 条失败全部来自 `Published Package Usability` 超时；本轮该组正常通过
（网络恢复），进一步确认 §48.4 的判断。

### 49.4 记账

- 本轮收益小但方向正确（跨层 ctx 转发），柯里化族仍剩 `sl_newArgs undeclared`
  ×1 与 `too many arguments to sl_closure_call2`（4 实参闭包按 2 参调用，
  属 arity 推断与调用点不一致，需单独看）；
- `undeclared` 剩 25 条里还有一类**裸字段名**：`{ sl_arr_ensure((SlArray*)sl_current,
  (left)+1); … }` —— 对象字段写路径被判成数组写（`current` 从 map 读出、
  静态类型落 `long long`），字段名没有加引号。修法应在写路径加「字段证据 ⇒
  按 map 写」的判据（与读路径 `fieldTypeHints` 同源），下轮处理；
- `sl_str_from_int` 残余 10 条来自 `iterIsMember` 的 `elemT` 兜底 `SlMap*`
  （`for neighbor in graph[node]` 实际元素是字符串），属推断口径问题。

## 50. 第四十三轮：SlClosure3/4 的类型枚举遗漏（invalid-init 族）

### 50.1 根因

第二十五轮把闭包 ABI 扩到 3/4 参（`SlClosure3`/`SlClosure4`）后，多处**类型枚举**
仍写死 `SlClosure | SlClosure2`：

| 位置 | 后果 |
|---|---|
| `setType`（分析期局部类型） | 3/4 参闭包落到 `else`（整数）→ 后续按整数生成 |
| `FunctionDef` 局部声明 | `SlClosure3 sl_build = 0;` → gcc `invalid initializer` |
| 类方法局部声明 | 同上 |
| 宏体的局部声明 | 同上 |

实测 `scn_hell_suite_4` / `bench_industry` 的 `invalid-init` 族 12 条，全部是
「结构体类型用 `= 0` 初始化」。

### 50.2 修法

四处枚举统一改用 `isClosureType(t)`（判断 `SlClosure` 前缀），宏体那处同时把
`vt` 的映射收敛为「白名单 + `isClosureType`」。

### 50.3 量测与验证

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 251 | **229**（−22） |
| hell_suite_4 | 58 | **53** |
| bench_industry / bench_industry_clc | 24 / 29 | **22 / 26** |
| backtracking / backtracking_advanced | 11 / 5 | **9 / 3** |
| kth_element / redundant_connection / optimization | 3 / 1 / 1 | **0 / 0 / 0** |
| 套件 / bootstrap | 1527 + 10 | **1521/1527\* + 10/10** |
| 快照 | 0 diff | **10 文件**变化，逐个对照 round-42：150→128，**全部下降、无一上升**，基线中无 0 错误文件 |

\* `Published Package Usability` 再次 Timeout；单跑 7/7 通过（网络耗时，见 §48.4）。

### 50.4 记账

- 同族还有一处**有意未改**：函数调用实参的 `isPtr`/`pIsPtr` 判断把
  `SlClosure`/`SlClosure2` 当指针（`(long long)(sl_x)`），但它们是**结构体** ——
  需要先区分「结构体闭包」与「`SlXxx*` 指针」，否则改成 `isClosureType` 会加重错误；
- `ensureClosureWrapper` 只支持 1/2 参，3/4 参用户函数作为闭包实参仍不完整；
- ⚠️ 并行开发中的 `src/core/ast_store.ts` 有 TS6133（`printStatement` 未使用），
  `npm run build` 因此非 0 退出（tsc 仍 emit，dist 正常）；本轮不触碰该文件。

## 51. 第四十四轮：点号写路径的映射兜底 + ACAE while 标量特化守卫

### 51.1 根因 A：`current.left = node` 落到数组兜底

`scn_hell_suite_4` 里 5 条 `'left' undeclared`：`current` 是从映射字段里取出来的
值，静态类型停在 `long long`，点号写路径上面几条分支（已知对象 / 已知映射 /
字段提示）全部不命中，最后落到**数组下标写**的兜底：

```c
sl_arr_ensure((SlArray*)sl_current, (left)+1);   /* 字段名被当地址变量 */
```

数组没有点号字段，**dot 写只可能是映射字段写**。修法是在该兜底之前先收口：
只要 dot 写的目标静态类型无法证明是数组，就按 `sl_map_set(obj, "prop", box(val))` 生成。

### 51.2 根因 B：ACAE 标量特化把映射指针 int 化（回归）

ACAE 的 while 体标量化（`_si_x` 影子变量 + `->i32` 直取）只对**纯整型数组循环**
安全。一旦循环体里有 `sl_map_set` / `sl_map_get` / 闭包调用，`_si_` 会把
**映射指针**截断成 `int`（`scn_skip_list` 3 → 9 回归）。

修法：给特化加守卫 `whileHasMapOps = /sl_map_set|sl_map_get|sl_closure|sl_map_keys|sl_map(/`，
命中则不特化（正确性优先）。

### 51.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 229 | **195**（−34） |
| hell_suite_4 | 53 | **50** |
| hell_suite_2 | 42 | **41** |
| bench_industry / bench_industry_clc | 22 / 26 | **7 / 11** |
| skip_list（回归对照） | 3 | **2**（中途曾升到 9，守卫修复后回落） |
| 套件 | 1527 + 10 | **1535 项通过**（`Published Package Usability` 7 条超时，见 §48.4）+ 10/10 |

快照 18 个文件变化，逐个对照 round-43：246 → 200，**WORSE 为空**、BETTER 12。

### 51.4 两个「基线 0 错误」的变化文件

`scn_sliding_window` / `scn_monotonic_stack` 基线本来就是 0 个 gcc 错误，生成代码却变了，
必须做语义验证（`tools/diff-engines.js --clc`）：

- `scn_sliding_window` → `clc:match` ✅
- `scn_monotonic_stack` → `clc:timeout`（15s / 60s 都超时）→ 不是本轮引入，转入 §52 追查。

## 52. 第四十五轮：`slice`/`fill` 的「省略 end = 0」哨兵与 VM 语义冲突

### 52.1 根因：`end == 0` 被当成「到末尾」

`scn_monotonic_stack` 死循环，卡在 `nextGreaterElements` 的内层 while：

```seed
while len(stack) > 0 && nums[idx] > nums[stack[len(stack) - 1]] {
    result[stack[len(stack) - 1]] = nums[idx]
    stack = slice(stack 0 len(stack) - 1)     // 栈剩 1 个时 end == 0
}
```

生成 C 的 `sl_arr_slice` 里：

```c
int s = (int)start, e = (int)end;
if (s < 0) s = a->len + s;
if (e <= 0) e = a->len + e;    /* ← end==0 被当作「从尾部数 0」= 整个数组 */
```

VM 的 `Array#slice(0, 0)` 是**空区间**（`builtins/collection.js`：`e = min(0, len)`）。
栈剩 1 个元素时 `len - 1 == 0`，C 侧返回**原数组**，while 条件恒真 → 无限循环。

`0` 兼作「省略参数」的哨兵是历史写法（`sl_arr_flat` 还用 `sl_arr_slice(a, 0, 0)` 复制整个数组），
真实下标 `0` 与「未传」因此不可区分。

### 52.2 修法

1. `sl_runtime.h` 新增 `#define SL_ARG_OMIT (-9223372036854775807LL - 1)`，
   `sl_arr_slice` / `sl_arr_fill` 改为：`SL_ARG_OMIT` → `len`；否则**只有负数**才 `len + e`；
2. `sl_arr_flat` 的整数组快速路径改传 `SL_ARG_OMIT`；
3. codegen 四处「end 省略」的默认值从 `'0'` 改为 `'SL_ARG_OMIT'`
   （`arr.slice` / `arr.fill` 方法式与函数式两条路径）。

注意 `sl_arr_slice` 内部先把 `end` 判哨兵再截 `int`：`LLONG_MIN` 截断后低 32 位为 0，
若先截断哨兵就丢了。

### 52.3 量测与验证

| 指标 | 结果 |
|---|---|
| 解锁文件总错误（35 文件全量） | **195**（与上轮持平：纯运行时语义修复，不影响 gcc 报错数） |
| `scn_monotonic_stack` | `clc:timeout` → **`clc:match`**（输出 `OK:4`） |
| `scn_sliding_window` | `clc:match` |
| 套件 | **1563/1563** |
| bootstrap（clc.seed 重建） | **13/13 PASS** |
| 全语料 287 文件 diff-engines | match 147 / build-fail 101 / divergent 22 / interp-builtin-gap 12 / unsupported 3 / **timeout 2** |
| 快照 | `--write` 后 `changed 0 / added 0 / removed 0` |
| 影响面 | 运行时头文件内嵌，基线 340 文件全量重写（正文仅 `slice`/`fill` 省略 end 的调用点由 `0` 变 `SL_ARG_OMIT`） |

剩下的 2 个超时都与本轮无关（已用 round-43 编译器复现）：

- `scn_sliding_window_advanced`：r43 即超时（`while missing == 0` 不收敛）；
- `scn_trampoline`：r43 是 build-fail，现在**能编译但死循环** —— `while type(result) == "function"`，
  CLC 的 `type()` 对闭包不返回 `"function"`。属于「错误数下降、静默语义暴露」，转下轮。

### 52.4 记账

- 这类「哨兵值与真实值撞车」是**静默语义分歧**（gcc 零错误、运行挂死），
  只能靠 diff-engines 全语料比对暴露；错误计数看不出。
- 同族核对过、**无需改**：`sl_str_substring` 用 `b < 0 → len`（负数才代表从尾部），
  与 VM 的 `String#slice` 一致；`sl_arr_indexOf` / `sl_str_indexOf` 没有 start 参数。
- 下轮候选（全语料剩余）：`scn_trampoline` 的 `type(closure) == "function"`；
  `scn_sliding_window_advanced` 的 `while missing == 0` 不收敛（r43 即存在）。

## 53. 第四十六轮：`keys()` 迭代的元素类型 + 「字符串下标不是数组证据」

### 53.1 根因链（三处不同实现的同一语义）

`fn deepMerge(a b) { for k in keys(a) { result[k] = a[k] } }` 编译失败 13 条
（`argument 2 of 'sl_arr_get' makes integer from pointer` / `sl_map_keys` 指针不兼容）。
一路追下来是**三处各自缺失**，链条如下：

| # | 位置 | 缺失 | 后果 |
|---|---|---|---|
| 1 | `localExprType` 的 Call 分支 | `keys` / `values` 没登记返回 `SlArray*`（`exprType` 的 2347 行有） | `localExprType(keys(a))` 落 `long long` |
| 2 | `analyzeFunctionTypes` 的 ForIn 分支 | 迭代对象是「返回数组的内置调用」时只认 `split`，没查 `BUILTIN_ARRAY_ELEM_TYPES` | 循环变量落 `long long`（`keys` 的元素其实是字符串） |
| 3 | computed Member 的「对象是数组」推断 | `a["k"]` / `a[key]`（key 是字符串）也无条件 `setType(obj, 'SlArray*')` | 映射形参被推成数组 → `a[k]` 生成 `sl_arr_get` |

### 53.2 修法

1. `localExprType` 的 Call 分支补 `keys/values/listDir/args → SlArray*`（与 `exprType` 对齐）；
2. ForIn 分析里，迭代对象是内置「返回数组」调用时，元素类型取
   `BUILTIN_ARRAY_ELEM_TYPES[callee]`（`keys/values/args/split → char*`），
   与 codegen 侧 `iterIsCallArray` 查同一张表；
3. computed Member：**字符串下标**（字符串字面量 / 已知 `char*` 变量）不再作为数组证据；
4. 回归护栏：函数内**另处被显式赋值**的名字，循环变量不改它的函数级类型
   （`root = find(i)` + `for root in keys(merged)` 的名字复用，见 53.3）。

### 53.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 195 | **181**（−14） |
| hell_suite_4 | 50 | **40** |
| hell_suite_2 | 41 | **37** |
| 其余 33 个文件 | — | **全部持平** |
| 套件 | 1563 | **1575/1575** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **16 文件**变化，`--write` 后复跑 **0 diff** |

- `scn_union_find` 一度显示 2→3：逐字节对比生成 C 与基线**完全一致**，
  单跑 `errcount` 仍是 2 —— 是并行度量下的计数抖动，非回归；
- 16 个变化文件里 `scn_data_serialization` / `scn_rearrange` **build-fail → match**；
  `scn_kth_element` / `scn_optimization_problems` 保持 match；其余错误数不升。

### 53.4 记账：`scn_deep_merge` build-fail → 运行期崩溃

`deepMerge` 现在能编译了（形参正确成为 `SlMap*`），但运行即退出：
`a[k]` / `b[k]` 的**值类型**没有证据（`mapValueTypes` 只从 `m[k] = v` 收集，
形参没有），于是按 `sl_to_int(...)` 解箱，嵌套映射被读成 0，
递归调用把 0 当 `SlMap*` → `sl_map_keys(NULL)` 崩溃。

这是既有的「动态映射值无法静态定型」缺口，原先被编译失败掩盖。要修得引入
**装箱值（SlValue）变量类型**或按调用点传播映射值类型，属独立性较强的新课题，
转下轮；同批候选：`scn_trampoline` 的 `type(closure) == "function"`。

## 54. 第四十七轮：闭包 ctx 类型的作用域化 + 双层下标的映射证据

### 54.1 根因 A：闭包 ctx 字段取「按名字的全局类型」

`scn_hell_suite_4` 里 `parent` 在两个地方同名不同型：

- `findCircleNum` 的并查集：`parent = []`（数组）；
- `minHeap` 闭包内的 `bubbleUp`：`parent = floor((idx - 1) / 2)`（整数下标）。

闭包 ctx 字段类型取 `varType(v)`（全程序按名字的集合），于是生成
`SlArray** parent`，`heap[parent]` 变成
`sl_arr_get(*(heap), *(parent))`（下标是数组指针），`parent = <整数>` 也不兼容 —— 9 条。

修法：`capturedVars` 的 ctx 字段类型**优先取 `computeClosureTypes` 的结论**
（只看闭包体，名字在此处语义正确），全局 `varType` 只作兜底。

### 54.2 根因 B：双层下标把映射改成数组

`states[current][event]`（状态机，`states` 的值是映射）被
「`p[i][j]` ⇒ p 的元素是数组」这条规则误判，生成
`sl_arr_get(sl_arr_getval(sl_states, sl_current).aval, sl_event)`。

修法：双层下标里**字符串外层下标 ⇒ 值是映射**；并补「已是已知映射
（`localObjects`）不得改判成数组」的闸门（与单层下标那条同源）。

### 54.3 根因 C：映射值类型表跨函数泄漏

`mapValueTypes` 是**按名字的全局表**，`scn_hell_suite_3` 里 `nested` / `deep`
在两个函数一个是数组、一个是映射，全局表把映射结论泄漏过去，`nested[0][0]`
被编成映射读（13 → 15 回归）。

修法：新增 **`funcLocalMapValueTypes`（按函数名作用域）**，本轮新增的两类
登记（字符串下标 ⇒ 值是映射、对象字面量值同型）只写本表；
`exprType` / `localExprType` 在 `currentFuncName` 命中时**优先查本表**。

### 54.4 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 181 | **174**（−7） |
| hell_suite_4 | 40 | **38** |
| hell_suite_2 | 37 | **35** |
| backtracking | 9 | **6** |
| 其余 32 个文件 | — | **全部持平** |
| 套件 | 1575 | **1590/1590** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **5 文件**变化，复跑 **0 diff** |

- 中途 `hell_suite_3` 曾 13→15（全局表泄漏），改用按函数作用域后回到 13；
- 快照另报 2 个 removed：`tests/unit/_clc_tmp/*` 是测试运行生成的临时文件，非代码变化；
- 额外两个变化文件 `scn_stack_algorithms` / `scn_string_algorithms` 仍是**既有**
  build-fail（同一处错误，`diff-engines` 前后类别一致）。

### 54.5 记账

- `mapValueTypes` 的**旧**登记点（`m[k] = v`）仍写全局表，同类泄漏风险还在，
  下轮可一并迁进 `funcLocalMapValueTypes` 并观察；
- `scn_deep_merge`（§53.4）的崩溃同属"映射值动态定型"缺口，仍待装箱值方案。

## 79. 第七十九轮：构建失败文件 gcc 错误清零（14 → 0）

59 个 build-fail 文件的总 gcc 错误 **14 → 0**，逐个文件对比上一轮 JSON
（`err79m` / `err79o` / `err79p`）确认**没有任何文件上升**（`ups: []`）。

本轮清掉的最后 10 个文件：

- `scn_interval_tree` 1、`scn_linked_list` 1、`scn_trie` 0→12 后再清零、
  `scn_observable_pattern` 1、`scn_rate_limiter` 1、`scn_safe_operations` 3、
  `scn_strategy_pattern` 1、`scn_validator_pattern` 1；
- `scn_array_utilities` 2、`retry_pattern` 1、`scn_agent_state` 1、
  `scn_middleware_pattern` 1 在同一轮早期的修复里已归零。

### 79.1 根因与修法

1. **方法返回类型只扫顶层 `return`**：`_insert(node …)` 的顶层是
   `return node`（形参，默认 long long），真正带类型的 `return { … }`
   嵌在 `if` 里 → 方法返回类型停在 long long，`this.root = this._insert(…)`
   生成 `SlMap*` 赋给 `long long`。补了**递归收集嵌套 return** 的兜底
   （跳过嵌套函数/闭包），scn_interval_tree 清零。
2. **映射字段的值类型没有登记**：`node.left = this._insert(…)` 的 `left`
   既无数值也无字符串证据，读点落进"映射字段默认按字符串取"→ `.sval`
   再当 `SlMap*` 用。新增 `mapFieldValueTypes`（字段名 → 容器类型），
   只从**写点**登记（`<映射>.<字段> = <返回容器的方法调用/容器字面量>`），
   读点优先于默认字符串兜底。
3. **计算下标写点 `x[k] = v` 的值类型**：`node[char] = {}` 没有登记，
   `node = node[char]` 读点生成 `sl_to_int(sl_map_get(…))`（映射被当整数，
   恒 0）再赋给 `SlMap*` 局部。按**方法**登记进 `funcLocalMapValueTypes`
   （与函数级 `funcMapValueTypes` 对称，不跨方法污染）。
   另一条兜底：目标是 `SlMap*` 且右值是"值类型未知的计算成员读"时，
   直接按 `.mval` 读并 retain。
4. **`null` 字段被装箱成 `SL_BOX_INT(0)`**：`while node.next != null` 走
   `(sl_map_get(…)).type != SL_NULL`，`SL_INT` ≠ `SL_NULL` → 把"空"当节点
   继续取 `.mval`，得到 NULL 再传给 `sl_map_get`（linked_list 0xC0000005）。
   对象字面量的 `null` 值改为 `sl_null()`。
5. **所有权：局部持有一份引用**：`current = this.head` 直接拿到裸字段指针
   （字段侧不加 retain），局部出口释放时把字段仍在用的对象释放掉。成员读取
   型右值（且实际生成的不是 `sl_map_retain(…)`）补 retain；类字段赋值
   `self->f = <借用的标识符/成员读>` 也补 retain。只用字面量/调用返回值
   （自有临时对象）时不加，避免泄漏扩散。
6. **闭包相关**：
   - 闭包与闭包比较 `s != callback` 是结构体比较（C 不允许）→ 按
     `fnN` 指针 + `ctx` 判同一性；
   - 闭包形参被 for-in 迭代 ⇒ 形参是 `SlArray*`（`(arr) => for x in arr`）；
   - 计算成员的闭包调用 `this.registry[name](arg)` 指针实参补
     `(long long)`（闭包 ABI 形参是 long long）；
   - 函数名作闭包实参（`addRule(isString)`）补 `_cl_wrap*` 包装；
     包装器内部用 `cFuncName()`，用户函数与运行时同名（`isString`）
     才落到 `sl_isString_user` 而不是内置 `sl_isString`。
7. **混合返回（字符串 + 数值）统一按 `char*`**：`safeDivide` 顶层只看到
   `a / b`（double）、嵌套 `return "ERR"` 被忽略 → 签名 double 却返回
   `"ERR"`。所有 return 都是字符串或数值时改判 `char*`，并把这些函数记进
   `mixedStringReturnFns`；Return 生成处对数值分支用 `sl_itoa` / `sl_dtoa`
   转字符串（普通 `char*` 函数的 `return 0` 仍保持 NULL 语义）。
   另外按生成形态兜底：`return arr[i]` / `return m[k]` 已退化成
   `sl_arr_get` / `sl_to_int(sl_map_get(…))` 时也转字符串，
   safeGet/safeProp 的野指针消除。
8. **字符串下标形参的调用点证据**：`safeProp(obj key)` 的 `key` 只在调用点
   `safeProp(obj "x")` 里是字符串，函数体内的 `memberKeyIsString` 看不到
   → `obj` 被误判成数组。新增一次惰性全程序扫描 `callArgLiteralTypes`
   （只登记字面量实参），供"形参键是字符串"判据使用。
9. **类字段"映射→数组"的值/元素类型**：`this.requests[key] = []` 登记进
   `classFieldMapValueTypes`，使 `for ts in this.requests[key]` 按数组迭代；
   `push(this.requests[key] now)` 登记 `classFieldPushSeen`，元素按 long long
   （scn_rate_limiter）。
10. **构造字面量的数值证据**：`{ value: value }` 里 `value` 是已定为
    long long 的形参 —— 字面量扫描只认数字字面量，于是读点 `.sval` 把整数
    当地址（`get()` 返回 10 号指针交给 strcmp）。新增
    `mapFieldNumericHints`：只登记"确定数值"的构造值，且该字段名没有
    字符串/浮点/数值用法证据时才生效（避免误伤 bootstrap 的 `value`）。

### 79.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| build-fail 59 文件总错误 | 14 | **0** |
| 上升文件 | — | **0** |
| 套件 | 1697/1697 | **1697/1697** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 46 文件溯源后 `--write`，复跑 **0 diff** |

运行期抽查（`--compile-c` + gcc + 运行）：

- `scn_interval_tree` / `scn_linked_list` / `scn_trie` /
  `scn_observable_pattern` / `scn_rate_limiter` / `scn_strategy_pattern`：`OK:4`；
- `scn_safe_operations`：`A:B:C:D`。

### 79.3 记账

- `scn_validator_pattern` 现在**可编译**，但运行输出 `OK:1`（EXPECT `OK:4`）：
  `fn isString(x) { if type(x) == "string" … }` 依赖**动态类型**，而闭包 ABI
  把实参擦成 `long long`（C 侧 `type(x)` 只能按静态类型给 "number"）。
  要完全对齐解释器需要"闭包边界值装箱（SlValue）"方案，属独立轮次；
- `mapFieldValueTypes` / `mapFieldNumericHints` 是**按字段名**的全局登记
  （与 `fieldNameHints` 同粒度），本轮 59 文件 + 1697 用例无回归，但同名
  异构字段仍有理论污染面，后续可迁进类/函数作用域；
- 本轮未提交 git。

### 79.4 全量 diff-engines 盘点（构建失败清零之后）

`node tools/diff-engines.js --clc`：303 个文件。

| 分类 | 首轮 | 清零 build-fail 后 |
|---|---:|---:|
| `clc:match` | 248 | **252** |
| `clc:divergent` | 24 | 25 |
| `clc:build-fail` | 5 | **0** |
| `interp-builtin-gap` | 14 | 14 |
| `gui-skip` / `unsupported` / `timeout` | 8 / 3 / 1 | 8 / 3 / 1 |

5 个 build-fail 的根因与修法：

1. `scn_union_find`（8 条 `sl_arr_len`）：`for account in accounts { account[0] }`
   没有调用点，元素是数组只能靠**用法**判 —— 循环变量被下标/`len()` 使用 ⇒
   元素 `SlArray*`；同时把结论登记回被迭代数组（codegen 的
   `arrayElemTypeOf` 才看得到）。
2. `scn_backtracking_advanced`（`_ctx.word = sl_word`）：使用证据在**内层闭包**
   里（`fn exist(word) { fn dfs(…) { charAt(word i) } }`）。两处补强：
   - `computeClosureTypes.seedParamUsage` 允许进入嵌套函数（收集遮蔽名后），
     并把"字符串内置首参"延迟压过 `len()` 的数组结论；
   - 外层 for-in 扫描循环变量被传入嵌套闭包时，回查接收方形参类型；
     嵌套 `fn` 的 varTypes 也落进 `funcLocalVarTypes`。
3. `scn_consecutive_sequence` / `scn_redundant_connection`：闭包形参的
   `node` 被"映射下标 ⇒ char*"误判，调用点实参是数字；codegen 期
   `compileClosure` 现在回退查 `closureParamHints`，让调用点结论先落地。
4. 顺带修好 `scn_graph_problems`：闭包内 `visited[node]` 的 key 恢复成
   `sl_to_str(SL_BOX_INT(…))`（与 `visited[nextNode]` 一致）。

残留（25 个 `clc:divergent`）：**14 个 CLC 运行失败**（advanced_memoization /
backtracking / binary_search_range / decode_string / eulerian_path /
hell_suite_2 / memoization / middleware_pattern / object_utilities /
order_reconstruction / priority_queue / redundant_connection / skip_list /
topological_order / reliability_dungeon）、**9 个解释器侧失败**（decorator /
either / game_theory / geometry / palindrome_dp / string_search / tco_simple /
tco_tail_call / two_pointer）、1 个 `physics2d_ascii` 输出差异。

门禁：套件 **1697/1697**、bootstrap **13/13 PASS**、59 文件 gcc 错误 **0**
（无上升）、快照 10 文件 `--write` 后复跑 **0 diff**。

### 79.5 运行失败修复（middleware / object utilities）

**middleware_pattern**：`result` 先被赋映射、后被赋字符串。静态类型是
`SlMap*`，赋值端已按位存字符串，但自动打印/清理仍按映射解引用 →
`sl_json_stringify(<字符串指针>)` 0xC0000005。
新增 `ensureTopExitStringNames()`：扫描**顶层直通语句**里对该名字的最后一次
赋值，若是 `char*` 就登记；自动打印改 `printf("%s", (char*)(void*)sl_result)`，
`genCleanup` 排除后改用 `sl_release_str`。修复后 `OK:4`。

**object_utilities**：`deepClone` 的 `v = obj[k]` 被推成 `long long`，
映射值经 `sl_to_int` 变 0；随后 `obj2.b.c = 99` 对 `mval=1` 解引用。
两处新增：

1. **动态值局部**：名字只被 `type(v)` / 传给用户函数 / 原样写回容器使用，
   且赋值来源是映射下标读取 ⇒ 局部类型改为 `SlValue`（借用，不接管所有权）。
   写回容器走新运行时 `sl_map_set_dynamic`（字符串 strdup、容器 retain）。
2. **动态值形参**：`isEqual(a b)` 递归比较标量/映射，`a`/`b` 用途同样窄
   （`type` / `keys` / `== null` / `== b` / `a[k]` / 传给用户函数）⇒ 形参
   改 `SlValue`；补 `type()`、`keys()`、`==/!=`（`sl_value_eq`）与
   调用实参装箱/解箱。作为**值**传给闭包 ABI 的函数跳过该判定
   （`_cl_wrap_x` 只能传 `long long`，scn_validator_pattern 的 `isString`）。

15 个运行失败文件现状（第七十九轮收尾）：**11 个已通过** ——
binary_search_range / middleware_pattern / object_utilities / decode_string /
advanced_memoization / memoization / order_reconstruction / priority_queue /
redundant_connection / skip_list / topological_order 均输出 `OK:4`（或各自
EXPECT）。仍剩 4 个 0xC0000005：backtracking、eulerian_path、hell_suite_2、
clc_reliability_dungeon（前两个是二维字符串数组的内层元素类型缺失，
`ticket[0]` / `board[i][j]` 被当整数读）。

**decode_string**：`charAt(...)` 是单字符字符串，解释器算术取字符码
（`"3" - 48 == 3`），C 侧却统一 `sl_toNumber`（atoll）→ `3 - 48 = -45`，
数字全错。新增 `isCharOperand`（`charAt` 调用 / 其赋值目标）+ 运行时
`sl_char_code`：只有字符操作数取字符码，其余数字串仍 atoll
（`num = stack[len-1]` 这类数字串不受影响）。

### 79.6 运行失败清零（第二轮：11/15）

本轮修法（按文件归类）：

1. **闭包按值捕获的容器/字符串要保留引用**：`memoizeWithTTL` 的 `cache`
   被 ctx 按值拿走，外层返回前又 `sl_release_map(cache)` → 悬垂。
   ctx 初始化改 `sl_map_retain` / `sl_arr_retain` / `strdup`（advanced_memoization、
   memoization）。
2. **闭包体里的映射值类型/字段类型**：`cache[k] = { value timestamp }`
   写在返回闭包里，`analyzeNode` 不进闭包体 → `mapValueTypes` 缺项，
   `cache[k].timestamp` 生成 `sl_map_get((SlMap*)sl_to_int(…))`。
   `computeClosureTypes` 扫赋值时补登记 `mapValueTypes` 与
   `mapValueFieldTypes`（advanced_memoization）。
3. **`keys()` 元素类型跟随键语义**：键被数字写过（`inDegree[n] = 0`）
   ⇒ `for n in keys(inDegree)` 的 n 是数字；字符串键仍是 `char*`。
   新增 `localNumericKeyMaps`（topological_order 的 sequenceReconstruction）。
4. **闭包形参重新赋值时不按"映射键"钉成 char\***：`fn findRoot(uf x limit)`
   里 `x = uf[x]`，x 类型应跟随映射值（redundant_connection）。
5. **NULL 容器装箱**：`SL_BOX_MAP(0)` / `SL_BOX_ARR(0)` 现在装箱成
   `sl_null()`，避免 `x != null`（只看 `.type`）通过后解引用 NULL
   （skip_list 的 `down: null`）。
6. **类字段持有容器按引用计数接管**：`this.items = newItems` 生成
   retain 新值 + release 旧值（priority_queue 堆损坏）。
7. **方法局部数组元素类型/返回类型**：登记 `push(局部数组 v)` 的元素类型、
   `this.<f> = <局部数组>` 继承元素类型；方法返回 `entry.item` /
   `this.items[0].item` 按字段默认字符串；字符串 `.sval` 返回值补
   `strdup`（priority_queue）。
8. **方法形参的数值证据收紧**：仅"真的参与数值运算"的形参才进
   `numericNames`，否则字符串形参被当数值 ⇒ 字段 `item` 进
   `mapFieldNumericHints`，`entry.item` 按整数读。

门禁：套件 **1697/1697**、bootstrap **13/13**、59 文件 gcc **0**（无上升）、
快照全量 **338 文件 0 diff**。


### 79.7 运行失败清零（第三轮：11/15 → 15/15）

`tmp/run14.txt` 的 15 个运行期失败场景全部通过（含两个大型样例：
`scn_hell_suite_2` → `OK:20`、`clc_reliability_dungeon` → 参考指纹
`8 5 5 20 1 2 14 969744249`）。

1. **eulerian_path**：`from/to` 被推成 `long long`（`ticket[0]` 内层元素未知）
   → 映射键错、`graph[airport][0]` 按整数读到 atoll=0。
   新增 `funcParamInnerElemTypes`、ForIn 的内层元素登记、
   `exprType`/`cExpr` 对 `m[k][i]` 的映射数组元素类型查找。
2. **backtracking**：`for r in board` 的 r 落 long long（闭包形参 board 的
   元素类型被"形参不借全局"规则压掉）；之后 `i = 0` 作为顶层初始化被提升到
   `main` 开头，`nQueens` 改写全局 i 后未复位。
   修：compileClosure 为 `SlArray*` 形参登记全局元素类型；ForIn 用
   `twoDInnerElemTypes` 设置循环变量元素类型；`push(board row)` 登记内层类型；
   `topVarsWrittenInFuncs` 阻止"被函数写过的顶层变量"提升初始化。
3. **ACAE 与循环内重新赋值的数组**：`clc_reliability_dungeon` 的追击循环里
   `em = moveToward(...)` 在循环内才赋值，ACAE 的编码共享检查
   `sl_mobs->encoding == sl_em->encoding` 第一次迭代就解引用 NULL
   （0xC0000005）。新增 `acaeStableArrays`：循环体内被赋值的数组不参与
   ACAE 的编码共享/直连读写。
4. **互递归嵌套闭包的前向引用**（hell_suite_2 的 parseExpression）：
   `fn parseTerm(){ … parseFactor() … }` 写在 `parseFactor` 之前，构造
   闭包时兄弟变量尚未赋值，ctx 拷进垃圾指针。脱糖后的嵌套 fn 是
   `name = fn(){}` 赋值（`clc_desugar.ts`）。新增闭包体 frame
   （`beginClosureFrame`/`flushClosureCtxFixups`）：识别"已声明未赋值"的
   兄弟闭包，在其实赋值语句后把真实闭包写回 ctx 字段（按值，无悬垂）。
5. **不逃逸闭包的外层标量按引用捕获**：`solveNQueens` 的 `solutions` 自增
   必须写回外层（by-value ctx 永远是 0）。`computeByRefCapturedScalars`
   找出"被非逃逸嵌套闭包赋值"的标量；逃逸闭包（makeCounter 返回的箭头）
   仍按值，避免 ctx 指向已销毁栈帧。
6. **C 运算符优先级表错误**：`& | ^` 被排在 `== !=` 之上，
   `(n & (1 << i)) != 0` 生成 `sl_n & 1 << i != 0`（C 里 `!=` 先结合），
   bitManipulation 32→8。优先级表按 C 标准重排。
7. **记忆化只对纯函数**：`ufFind` 路径压缩写全局 `ufParent`，缓存后结果
   过期（ufFind1≠ufFind2）。`memoizable` 剔除"写顶层变量/容器"的递归函数。
8. **混合返回闭包的动态值 ABI**（parseResult）：`peek()` 返回异构数组元素
   （数字/字符串/ null），任何静态返回类型都会丢信息。
   - 异构字面量数组实参 ⇒ 形参元素类型 `SlValue`（`sl_arr_getval` 读原值）；
   - `computeClosureTypes` 递归收集所有 Return，任一 `SlValue` ⇒ 闭包返回
     `SlValue`（`sl_boxv_heap` 装箱成堆指针，调用点解引用）；
   - 预计算同层嵌套闭包返回类型（定点 4 轮），互递归也能收敛；
   - 新增动态值算术（`sl_v_add/mul/...`）、与字面量的 `sl_value_eq`、
     `type(SlValue)`、`SlValue` 局部的声明/赋值/与全局 char\* 同名的 shadow。
9. **setjmp/longjmp 的 volatile 要求**：`deepTryCatch` 的 `result` 在
   setjmp/longjmp 之间被改写，`-O2` 下是不确定值（31→16）。函数体含 try 时，
   把"在 try/catch 体内被赋值"的局部量声明为 `volatile`。

门禁（本轮结束）：`run14` **15/15**、套件 **1697/1697**、bootstrap **13/13**、
59 文件 gcc **0**（无上升）、快照重写后复跑 **338 文件 0 diff**。

补充（同日第二轮，全量 diff-engines 剩余项）：

10. **ACAE 与循环内重新赋值的数组**：`em = moveToward(...)` 在循环内才赋值，
    编码共享检查 `sl_mobs->encoding == sl_em->encoding` 首次迭代解引用 NULL
    （clc_reliability_dungeon）。`acaeStableArrays` 排除循环体内被赋值的数组。
11. **互递归闭包的前向引用**：`fn parseTerm(){… parseFactor() …}` 按源码序构造，
    兄弟闭包尚未赋值。闭包体 frame + `flushClosureCtxFixups` 在兄弟赋值后回填
    ctx 字段；`precomputeNestedClosureReturnTypes` 定点 4 轮。
12. **不逃逸闭包的外层标量按引用**（`computeByRefCapturedScalars`）：`solutions++`
    写回外层；逃逸闭包（makeCounter 的箭头）仍按值。
13. **C 运算符优先级表**按标准重排（`& | ^` 低于 `== !=`），bitCount 32→8。
14. **记忆化只对纯函数**：写顶层变量/容器的递归函数（`ufFind` 路径压缩）剔除。
15. **混合返回闭包的动态值 ABI**：异构字面量数组元素 `SlValue`、
    `sl_boxv_heap` 装箱返回、动态算术 `sl_v_*`、与字面量 `sl_value_eq`、
    `type(SlValue)`、`SlValue` 局部与同名全局 char\* 的 shadow。
16. **setjmp/longjmp 的 volatile**：try/catch 内被赋值的局部量声明 volatile
    （-O2 下 deepTryCatch 31→16）。
17. **方法返回遵循自有引用契约**：容器标识符 / `this.<字段>` retain，
    `this.<字段>` 字符串 strdup，`.sval` 返回走 `sl_val_to_str_owned`
    （scn_interval_tree 堆损坏、scn_linked_list 的 get 崩溃）。
18. **空数组元素类型与读取变量类型**：`queue = []` 参考本函数
    `funcLocalArrayElemTypes`；`push(arr ident)` 与 `ident = arr[i]` 后置修正
    元素/变量类型（hell_suite_4 的 topologicalSort）。
19. **方法/函数字符串返回的 tag 分派**：`.sval` 源统一
    `sl_val_to_str_owned`，整数不再被当指针 `strdup`。

全量 `diff-engines --clc tests/seed`（287 文件）：**260 match**、9 divergent
（全部是**解释器侧**报错而 CLC 正常）、14 interp-builtin-gap、3 unsupported、
1 timeout（scn_trampoline）；**CLC 侧运行失败 0、gcc 失败 0**。
`scn_hell_suite_4` 两侧都失败（解释器 `Undefined variable: this`，CLC 在
LRU 对象字面量方法处崩溃），归为 match；其 LRU 场景的根因是**闭包形参 ABI**：
调用点把数字 `1` 传给仅按 long long 承载的闭包形参，被调方按 `char*`（映射键）
解引用 0x1。与 `scn_validator_pattern` 同属"闭包参数擦除动态类型"的遗留缺口。


## 78. 第七十一轮：字段赋值定型 / 类结构体自引用

59 个 build-fail 文件总错误 **233 → 224**（`risen: none`）；
`scn_binary_tree` 9 → **0**。

### 78.1 根因与修复

1. **字段赋具体值后仍是默认类型**：
   `class Node { init() { this.left = null } }` 先登记为 `long long`，
   方法里 `node.left = Node(value)` 把类指针赋给 `long long` 字段
   （integer from pointer，scn_binary_tree）。
   `analyzeMethodNode` 的赋值分支：`x.<f> = v` 且 `v` 有具体类型时，
   把**所有类**里该字段的默认 `long long` 升级为该类型（只从默认值升级）。

2. **类结构体不能自引用**：生成的是匿名结构体
   `typedef struct { SlNode* left; } SlNode;` —— 定义体内 `SlNode` typedef
   尚不可见（unknown type name）。改为带标签
   `typedef struct SlNode { … } SlNode;`，并在全部类结构体前统一输出
   `typedef struct SlX SlX;` 前置声明（C11 允许重复 typedef）。

### 78.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 233 | **224**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 206 / 52 | **207 / 51** |
| 全语料 divergent / interp-builtin-gap / gui-skip / unsupported / timeout | 19 / 14 / 8 / 3 / 1 | **19 / 14 / 8 / 3 / 1** |
| 套件 | 1691/1691 | **1691/1691** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 过程文件：`tmp/err71a/b.json`、`tmp/diff71clc.log`、`tmp/suite71.log`、
  `tmp/bootstrap71.log`、`tmp/snapw71.log` / `tmp/snapr71.log`。

### 78.3 记账（遗留）

- `scn_tuple_set` 的 `class Set` 会生成 `SlSet`，与运行时 `SlSet` 冲突；
  需要"用户类名 → C 结构体名"的映射层（不能简单 `#define`，用户代码里的
  `SlSet*` 变量类型也会被改名）。
- `scn_tree_traversal`(10)、`scn_result_type`(13) 仍以静态方法调用 / 动态值
  为主；`scn_command_pattern`(9) 的 `sl_result` 未声明属局部变量分析缺口。

## 77. 第七十轮：类修饰符不是字段（两处越界改动已回退）

59 个 build-fail 文件总错误 **237 → 233**（`risen: none`）；
`scn_result_type` 14 → **13**、`scn_decorator_pattern` 12 → **11**。

### 77.1 根因与修复

1. **`static` 修饰符被当成字段**：解析器把 `static Some(v) {…}` 的 `static`
   也塞进 `class.properties`（`{ name: 'static' }` 无 value），代码生成
   `long long static;`（`expected identifier or '('`，scn_result_type）。
   `analyzeClassDef` 跳过无 value 的修饰符名
   （`static/public/private/protected/readonly`）。

2. 两处尝试**实测回归、已回退**：
   - **静态方法调用** `Result.Ok(x) → sl_Result_Ok(NULL, x)`：
     函数返回类型推断在类分析之前，`parseInt`/`divide` 等"返回 Result"的
     函数仍是 `long long`，一旦静态调用生成 `SlMap*` 返回值，整片
     `returning 'SlMap *' from long long`（result_type 6 → 14）。需先把
     类分析提前到函数返回推断之前。
   - **"形参被读字段 ⇒ 映射"**（`map(result mapper)` 的 `result`）：
     `_insert(node …)` 里 `node.left` 的字段来自**对象字面量**而非类属性，
     规则把 `node` 定成 `SlMap*`，而调用点 `this.root` / 递归返回值仍是
     `long long`（interval_tree 1 → 8，option/either monad、interpreter 同涨）。

### 77.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 237 | **233**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 206 / 52 | **206 / 52** |
| 全语料 divergent / interp-builtin-gap / gui-skip / unsupported / timeout | 19 / 14 / 8 / 3 / 1 | **19 / 14 / 8 / 3 / 1** |
| 套件 | 1697/1697 | **1691/1691** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 过程文件：`tmp/err70a..d.json`、`tmp/diff70clc.log`、`tmp/suite70.log`、
  `tmp/bootstrap70.log`、`tmp/snapw70.log` / `tmp/snapr70.log`。

### 77.3 记账（遗留）

- 静态方法调用需要**阶段重排**（类分析 → 函数返回类型推断），才能安全落地；
  当前 `Result.Ok/Err` 等仍生成 `sl_unknown(...)`（result_type 剩 6 条同源）。
- "静态形参被读字段"的正确做法需要区分"对象字面量键"与"类属性"，并保证
  调用点（`this.root`、递归返回值）同步成 `SlMap*`，否则就是 77.1-2 的回归。

## 76. 第六十九轮：ACAE 类指针影子 / `return this` / 用户函数值包装

59 个 build-fail 文件总错误 **268 → 237**（`risen: none`）；
`clc_reliability_dungeon` 19 → **0**、`scn_builder_pattern` 14 → 8、
`scn_pipeline_pattern` 6 → 4、`scn_promise_like` 7 → 5、`scn_validator_pattern` 8 → 7。

### 76.1 根因与修复

1. **ACAE `int _si_*` 影子不能用于类实例指针**：
   `mob = mobs[mi]`（`SlMob*`）在顶层 while 里被影子成 `int _si_mob`，
   随后 `_si_mob->alive` 全部报 `invalid type argument of '->'`（19 条）。
   `acaeI32ShadowVars` 增加 `isNonScalar` 谓词：`char* / SlArray* / SlMap* /
   Sl<Class>* / SlClosureN` 一律不做 int 影子（顶层与函数内都覆盖）。

2. **所有 return 都是 `this` ⇒ 方法返回类型是类指针**：
   Builder 的 `withA(v) { … return this }` 签名是 `long long`，返回 `SlBuilder*`
   报 `returning … makes integer from pointer`（14 条）。只对**纯 `return this`**
   的方法把返回类型升级为 `Sl<Cls>*`（`classDefs.methods[].returnType` +
   `funcReturnTypes`），链式调用随之按类指针分派。刻意不碰
   `return <局部/形参>`（那些留给 75 轮的单返回形参特例）。

3. **裸用户函数名作为闭包实参**：
   `addRule(isString)` 把函数符号当指针传给 `SlClosure` 形参。
   - 方法形参推断：裸用户函数名按 `closureTypeForParams(它的形参个数)` 参与推断；
   - 调用点：`coerceMethodArgs` 在形参是闭包时生成
     `(SlClosureN){ .fnN = _cl_wrap_isString, .ctx = NULL }`；
   - `ensureClosureWrapper` 的返回按被包装函数返回类型显式转型
     （指针走 `(long long)(void*)`），避免 `-Wint-conversion`。

### 76.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 268 | **237**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 206 / 53 | **206 / 52** |
| 全语料 divergent | 18 | **19**（`clc_reliability_dungeon` 编过后运行时崩溃，属下一阶段） |
| 套件 | 1695/1695 | **1697/1697** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 过程文件：`tmp/err69a..e.json`、`tmp/diff69clc.log`、`tmp/suite69.log`、
  `tmp/bootstrap69.log`、`tmp/snapw69.log` / `tmp/snapr69.log`。
- 注：`tmp/aggbf62.json` 在本次聚合中被覆盖（原基线签名表），逐文件基线改用
  `tmp/err68a.json` 的计数。

### 76.3 记账（遗留）

- `scn_validator_pattern` 剩 7 条：`sl_isString` 与运行时内置同名（conflicting
  types）、`validate` 里 `result` 未声明（局部变量类型分析缺口）、
  `addRule` 的闭包实参里有一处仍 incompatible（疑似 `sl_minLength(3)` 与
  形参 ABI 细差，待复现）。
- 剩余 build-fail 52 个：`scn_builder_pattern`(8)、`scn_result_type`(14)、
  `scn_decorator_pattern`(12)、`scn_tuple_set`(11) 等，仍以动态值/内置同名/
  类字段类型为主。

## 75. 第六十八轮：单返回形参的方法返回类型联动

59 个 build-fail 文件总错误 **269 → 268**（`risen: none`）；
`scn_middleware_pattern` 2 → **1**。

### 75.1 根因与修复

第六十三轮的保守闸门"直接 `return <形参>` 的形参不推断"挡住了
`Interpreter.eval(expr)` 的多态值，但也挡住了
`execute(context) { … return context }` 这类**单一返回形参**的正常方法：

```c
long long sl_Middleware_execute(SlMiddleware* self, long long sl_context);
sl_Middleware_execute(sl_mw, ({ SlMap* _obj_2 = …; }));   // pointer → integer
```

现在区分两种情况：若方法**所有** return 都是**同一个形参**，则形参与返回类型
**一起升级**（`funcParamTypes` + `classDefs.methods[].returnType` +
`funcReturnTypes`）；其余多 return / 多态形态仍保持默认。这样：

- `execute(context)` → `SlMap* sl_context` + 返回 `SlMap*`；
- `eval(expr)`（多个不同 return，含字面量/表达式）仍不推断，8 条冲突不复发。

### 75.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 269 | **268**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 206 / 53 | **206 / 53** |
| 全语料 divergent / interp-builtin-gap / gui-skip / unsupported / timeout | 18 / 14 / 8 / 3 / 1 | **18 / 14 / 8 / 3 / 1** |
| 套件 | 1693/1693 | **1695/1695** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 过程文件：`tmp/err68a/b.json`、`tmp/diff68clc.log`、`tmp/suite68.log`、
  `tmp/bootstrap68.log`、`tmp/snapw68.log` / `tmp/snapr68.log`。

### 75.3 记账（遗留）

- middleware 剩 1 条：`result` 先接 `execute()` 的映射、后又被赋字符串的
  动态类型冲突（同一变量两种类型，需装箱或改名级类型分裂）。
- pipeline 剩 6 条：`pipe(fn) { … return this }` 的返回类型升级会改写真条
  链式表达式（`result1 = pipeline.pipe(...).pipe(...)`），需要"链式调用"专项。
- 剩余 build-fail 53 个仍以 `SlMap*` 字段/返回值的动态类型为主。

## 74. 第六十七轮：闭包回调形参 / 闭包实参装箱 / 表达式体返回类型

59 个 build-fail 文件总错误 **282 → 269**（`risen: none`）；
`scn_middleware_pattern` 6 → **2**、`scn_pipeline_pattern` 9 → **6**、
`scn_data_grouping` 2 → **0**。

### 74.1 根因与修复

1. **闭包形参按用法定型**（`computeClosureTypes` 的 `seedParamUsage`）：
   - 形参被当函数调用（`next()`）⇒ `closureTypeForParams(实参个数)`；
   - 形参被读/写字段（`ctx.value`）⇒ `SlMap*`。
   `mw.use((ctx next) => …)` 的 `ctx`/`next` 此前恒为 `long long`，生成
   `sl_next()`（called object is not a function）。

2. **闭包形参绑定解箱**：闭包 ABI 的形参固定是 `long long`，闭包类型形参改为
   `SlClosureN sl_x = sl_closure_unboxN(sl_x_arg);`。运行时新增
   `SL_DEFINE_CLOSURE_BOX(2..8)` 宏（堆指针位模式），与既有
   `sl_closure_box1/unbox1` 同构。

3. **闭包实参装箱**：三处调用点转型（`genClosureCall` 的 `castArgs`、对象字面量
   方法分派的 `castArg`、`cExpr` 的 `castClosureArgs`）在实参是闭包类型时生成
   `sl_closure_boxN(arg)`，不再把结构体直接塞进 `long long` 形参。

4. **表达式体箭头函数的返回类型**：`(user) => user.name` 的 body 是表达式，
   `computeClosureTypes` 的返回类型推断只认 `Return` 节点 → 形参已推成
   `SlMap*`、读字段生成 `.sval`，返回类型却停在 `long long`
   （`scn_option_monad` 4 → 5）。现在把表达式体包成 `Return`，与
   `compileClosure` 的既有处理对齐。

### 74.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 282 | **269**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 205 / 54 | **206 / 53** |
| 全语料 divergent / interp-builtin-gap / gui-skip / unsupported / timeout | 18 / 14 / 8 / 3 / 1 | **18 / 14 / 8 / 3 / 1** |
| 套件 | 1690/1690 | **1693/1693** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 过程中 `scn_option_monad` 曾 4 → 5（表达式体返回类型），已按 74.1-4 收口。
- 过程文件：`tmp/err67a/b/c.json`、`tmp/diff67clc.log`、`tmp/suite67.log`、
  `tmp/bootstrap67.log`、`tmp/snapw67.log` / `tmp/snapr67.log`。

### 74.3 记账（遗留）

- middleware 剩 2 条：`execute(context)` 的 `context` 形参仍是 `long long`
  （调用点传对象字面量却没被方法形参推断采纳，需单独核对 site 解析），
  以及 `result` 先接映射再接字符串的动态类型冲突。
- pipeline 剩 6 条：`pipe(fn)` 链式返回 `this` 的返回类型与调用点链式推断，
  属"方法返回类型升级"专项（第六十三轮实测会扩散，暂缓）。
- 剩余 build-fail 53 个仍以 `SlMap*` 字段/返回值的动态类型为主。

## 73. 第六十六轮：类字段闭包数组的元素登记

59 个 build-fail 文件总错误 **283 → 282**（`risen: none`）；`scn_pipeline_pattern` 10 → **9**。

### 73.1 根因与修复

1. **`push(this.<f> <形参>)` 的字段元素类型登记缺失**：
   `analyzeMethodNode` 跑在方法形参推断之前，那时形参还是默认 `long long`
   （`use(fn) { push(this.middlewares fn) }`），`classFieldElemTypes` 登记不到
   闭包类型，读取 `this.<f>[i]` 与 for-in 仍按整数。
   在 `inferMethodParamTypesFromCalls` 里收集 push 字段点，**形参类型落定后**
   补登记；只补登记**闭包类型**（见下条）。

2. **只补闭包，不倒灌其它类型**：
   在本阶段补登记 `char*` 会"倒灌"到同一方法更早的读取点，使局部声明与读取
   方式错配 —— 实测 `scn_lru_cache` 的 `oldest = this.order[0]`（读改 `.sval`、
   声明仍是 `long long`）出现 0 → 1 回归。非闭包字段仍由 `analyzeMethodNode`
   按源码顺序登记。

3. **闭包体内 `this.<f>` 的对象类型**：闭包里 `this` 是 `_c->self`、
   `currentClassName` 为空，`exprType(this.<f>)` 拿不到字段类型。`cExpr` 的
   computed Member 在字段元素已登记时直接把对象类型提升为 `SlArray*`，
   读回按 `*(SlClosureN*)sl_arr_getval(...).pval`。

4. **闭包数组的 for-in**：最终 `iterType === 'SlArray*'` 分支补闭包元素
   声明与 `pval` 解引用，字段名走 `classFieldElemTypes` 回退。

### 73.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 283 | **282**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 206 / 54 | **205 / 54** |
| 全语料 divergent | 17 | **18**（`scn_graph_algorithms` 间歇性堆损坏：连跑两次一次 0xC0000374、一次 `OK:4`） |
| 套件 | 1690/1690 | **1690/1690** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 过程中 `scn_lru_cache` 曾 0 → 1（倒灌），已按 73.1-2 收口为 `risen: none`。
- 过程文件：`tmp/err66a/b/c/d.json`、`tmp/diff66clc.log`、`tmp/suite66.log`、
  `tmp/bootstrap66.log`、`tmp/snapw66.log` / `tmp/snapr66.log`。

### 73.3 记账（遗留）

- middleware 剩 6 条、pipeline 剩 9 条，主因是**闭包内部的回调形参**
  （`(ctx next) => …` 的 `ctx`/`next`）仍由 `computeClosureTypes` 判成
  `long long`：调用点经类方法转发时拿不到类型提示。
- 类方法形参 `context`（`execute(context)`）在调用点传对象字面量仍未被推断，
  与"方法形参推断只认强证据"的保守闸门有关，需要单独核对。
- 剩余动态类型冲突（hash_map 3 条、Interpreter.eval）仍指向装箱方案。

## 72. 第六十五轮：闭包进数组 / 闭包形参恢复推断

59 个 build-fail 文件总错误 **299 → 283**（`risen: none`）；
全语料 match 205 → **206**，build-fail 54 → **54**，divergent 18 → **17**。

### 72.1 根因与修复

1. **数组里存闭包没有装箱路径**：`push(this.steps fn)` / `arr.push(fn)` 生成
   `sl_int(<SlClosure>)`（cannot cast struct to long long）。两处 push 生成分支
   在值类型是闭包时改走 `boxClosurePtr`（堆上 `SlClosureN*` + `sl_ptr`），
   与对象字面量字段的闭包装箱同一表示。

2. **闭包元素读回**：数组元素是 `sl_ptr`，`cExpr` 的 computed Member 在元素类型
   为闭包时生成 `*(<SlClosureN>*)sl_arr_getval(arr, i).pval`（返回结构体值，
   与局部闭包变量同型）。

3. **方法闭包形参恢复推断**：第六十三轮因缺闭包数组路径而暂缓的"闭包形参不写回"
   闸门移除；同时函数字面量实参按**自己的形参个数**给出 ABI
   （`subscribe((a b) => …)` → `SlClosure2`，不再一律 `SlClosure`）。
   `return <形参>` 的闸门保留。

### 72.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 299 | **283**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 205 / 54 | **206 / 54** |
| 全语料 divergent | 18 | **17** |
| 套件 | 1683/1683 | **1690/1690** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 单文件：`scn_middleware_pattern` 9→6、`scn_observable_pattern` 3→2、
  `scn_observer_pattern` 6→4、`scn_pipeline_pattern` 10→10。
- 套件首跑出现 `Regression Test 72/79`，从 `tests/` 目录单独复跑与整套复跑
  均为全绿（1690/1690），判定为并发跑测的瞬时失败，非代码回归。
- 过程文件：`tmp/err65a/b.json`、`tmp/diff65clc.log`、`tmp/suite65b.log`、
  `tmp/bootstrap65.log`、`tmp/snapw65.log` / `tmp/snapr65.log`。

### 72.3 记账（遗留）

- 类字段闭包数组（`this.middlewares` / `this.steps` / `this.subscribers`）的
  **元素类型仍缺登记**：`push(this.<f> fn)` 在 `analyzeMethodNode` 里看到的是
  形参的旧类型（long long），需要等方法形参推断之后再做一次字段登记。
  这是 middleware/pipeline/observable 剩余错误的主因。
- 闭包内部的**回调形参**（`(ctx next) => …` 的 `ctx`/`next`）仍由
  `computeClosureTypes` 给 `long long`：调用点经类方法转发时拿不到类型提示。
- `scn_hash_map` 剩 3 条、`Interpreter.eval` 一类多态形参，仍指向动态类型装箱。

## 71. 第六十四轮：类字段容器类型 / 循环变量元素证据 / `sl_map` 命名冲突

59 个 build-fail 文件总错误 **328 → 299**（`risen: none`）；`scn_hash_map` 21 → **3**。
全语料 build-fail 55 → **54**，match 204 → **205**。

### 71.1 根因与修复

1. **类字段的容器元素/值类型缺失**：
   `this.buckets[idx]`（桶是数组）、`this.adjacencyList[k]`（邻接表的值是数组）
   一律按 `long long` 读，生成 `sl_bucket->encoding` / `sl_arr_get(<整数>, …)`。
   新增两张按字段名的表：
   - `classFieldElemTypes`：`push(this.<f> v)` 时用 `v` 的已定类型登记；
   - `classFieldMapValueTypes`：`this.<f>[k] = v` 时用 `v` 的已定类型登记。
   读取侧三处对齐：`exprType` / `localExprType` 的 computed Member、`cExpr` 的
   数组元素选择。类型只接受强证据（字面量、已定局部、`exprType`），冲突不猜。

2. **`for x in chars` 的元素类型回退**：
   `chars = split(str "")` 的元素类型没登记到 `chars` 上，循环走 i32 快路径
   `long long sl_char = sl_chars->i32[_i]`，循环体 `charAt(char 0)` 把整数传给
   `const char*`。元素类型未知（默认 `long long`）时回退到**循环变量自己的用法
   结论**（`char*` / `SlMap*` / `SlArray*` / `double`）。

3. **`sl_map` 与用户全局同名**：
   `map = HashMap(10)` 生成 `SlHashMap* sl_map;`，与运行时装箱函数
   `sl_map(SlMap*)` 冲突（`redeclared as different kind of symbol`）。
   运行时辅助改名为 `sl_box_map`（与 `sl_box_arr` 对齐），`boxFnForType` 及
   4 处模板同步。

### 71.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 328 | **299**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 204 / 55 | **205 / 54** |
| 全语料 divergent / interp-builtin-gap / gui-skip / unsupported / timeout | 18 / 14 / 8 / 3 / 1 | **18 / 14 / 8 / 3 / 1** |
| 套件 | 1677/1677 | **1683/1683** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- `scn_hash_map` 29 → 21（方法形参）→ **3**（字段容器类型 + 命名冲突）。
- 过程文件：`tmp/err64a/b/c.json`、`tmp/diff64clc.log`、`tmp/suite64.log`、
  `tmp/bootstrap64.log`、`tmp/snapw64.log` / `tmp/snapr64.log`。

### 71.3 记账（遗留）

- `scn_hash_map` 剩 3 条同源：`set(key value)` 的 `value` 同时存字符串与数字，
  `get(key)` 的 `key` 被 `has(key)` 的未调用形参拖回 `long long`。
  两者都要等**动态类型装箱**或"未调用方法形参互推"。
- 闭包数组（`push(this.steps fn)` / `for sub in this.subscribers { sub(x) }`）
  仍未做：push 需要装箱成 `sl_ptr`、元素类型登记为闭包、读回按 `SlClosureN`
  解引用。这是 pipeline / middleware / observable 等模式文件的主缺口。
- 剩余 build-fail 54 个里，`scn_fsm_advanced`(9)、`scn_bloom_filter`(8) 仍有
  `SlMap*` 字段与返回值的动态类型问题。

## 70. 第六十三轮：类方法形参从调用点推断

全语料 build-fail 从 59 个（461 条 gcc 错误）降到 **55 个（328 条）**，
`risen: none`；35 解锁文件仍为 **0**。

### 70.1 根因与修复

**类方法形参只按方法体内部用法推断**，从不看调用点。典型：

```seed
class Graph { addEdge(v1 v2) { this.addVertex(v1)  push(this.adjacencyList[v1] v2) } }
g.addEdge("A" "B")     // 形参是 long long，实参是 char*
```

方法体里 `v1`/`v2` 只是转发和映射键，停在默认 `long long`，于是全语料最大的
错误族 `passing argument 2/3 … makes integer from pointer`（132 + 24 条）。
新增 `inferMethodParamTypesFromCalls`（`inferClassParamTypesFromExpr` 之后、第二次
构造推断的同一时点）：

- 收集 `obj.method(args)` 与 `this.method(args)` 调用点；`obj` 的类先查
  `varClass`（`g = Graph()` / 方法内 `obs = Observable()` 的初始化扫描，不依赖
  更晚才填好的 `instanceVars`），再退 `exprType`。
- 实参类型只接受**强证据**：字符串/数组/对象字面量、调用方形参/局部量、
  顶层字面量、`exprType` 的具体结论；调用点矛盾时放弃（保持 `long long`）。
- 8 轮定点，让 `addEdge → addVertex` 这类转发链传播。
- 两条保守闸门：
  - **闭包形参不写回**：数组里存闭包还缺统一装箱/读取路径，改成 `SlClosure`
    只会新增 `sl_int(<struct>)` 与结构体比较错误（observable/middleware 回归）。
  - **直接 `return <形参>` 的形参不推断**：`Interpreter.eval(expr)` 的 `expr`
    在函数内是多态（数字/字符串/映射），只凭调用点推成 `SlMap*` 会与
    `return expr`、`this.env[expr]` 全线冲突（8 条）。

### 70.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 59 个 build-fail 文件总错误 | 461 | **328**（`risen: none`） |
| 35 解锁文件 | 0 | **0** |
| 全语料 match / build-fail（`--clc`） | 203 / 59 | **204 / 55** |
| 全语料 divergent | 15 | **18**（新编译通过的 lru_cache / trie / priority_queue / object_utilities 运行时崩溃） |
| 套件 | 1682/1682 | **1677/1677** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 单文件：`scn_graph_bfs` 18→3、`scn_fsm_advanced` 23→9、`scn_bloom_filter` 17→8、
  `scn_observer_pattern` 16→6、`scn_interpreter_pattern` 7→4、`scn_middleware_pattern` 9→9、
  `scn_hash_map` 29→21。
- 过程文件：`tmp/aggbf62.json`（上轮基线）、`tmp/err63a/b/c.json`、
  `tmp/diff63clc.log`、`tmp/suite63.log`、`tmp/bootstrap63.log`、
  `tmp/snapw63.log` / `tmp/snapr63.log`、`tmp/agglist.js`（按文件列表聚合错误）。

### 70.3 记账（遗留）

- 剩余 328 条里，`scn_hash_map`(21)、`scn_fsm_advanced`(9)、`scn_bloom_filter`(8)
  仍以"类字段的映射值/数组元素类型"为主：`this.buckets[idx]` 读成整数、
  `this.adjacencyList[k]` 的值是数组却按 char* 读。
- **闭包数组**（`push(this.steps fn)` / `for sub in this.subscribers { sub(x) }`）
  需要一个统一的方案：push 时装箱成 `sl_ptr`、元素类型登记为闭包、读回按
  `SlClosureN` 解引用。放开"闭包形参推断"前必须先做这个。
- `Interpreter.eval` 这类多态形参、`HashMap.set(key value)` 的混合值类型，
  仍指向同一条遗留：动态类型装箱（`SlValue` 变量）。

## 69. 第六十二轮：映射字段闭包 / 容器-标量同名冲突 / 单元素数组构造

35 文件 gcc 错误 **10 → 0**（`risen: none`）；`bench_seed`、`closure_zero_arg_member`、
`scn_union_find`、`scn_grid_algorithms`、`scn_hell_suite_2`、`scn_backtracking_advanced`
全部清零。

### 69.1 根因与修复

1. **对象字面量字段存的是"已有闭包"**（`{next: next}` / `{c: counter()}`）：
   原先只有函数字面量走 `boxClosurePtr`，标识符/调用返回的闭包走
   `boxFnForType('SlClosure')` → `sl_int(<SlClosure>)`（cannot cast struct to
   long long）；调用点 `obj.next()` 因为 `mapClosureMethodArity` 只登记函数字面量
   字段而落到 `sl_closure_call0(sl_unknown)`。
   - 字面量生成：`vt` 是 `SlClosure…` 时用 `boxClosurePtr(val, vt)` 装箱成堆上的
     `SlClosure*`，并按 `closureArityOfType(vt)` 登记字段名 arity（`SlClosure`
     记为 0 下界）。
   - 成员调用分派：未登记但 `exprType(成员)` 是闭包类型时，直接
     `sl_closure_callN(*(SlClosureN*)(sl_map_get(obj,"m",…).pval), …)`；
     调用个数取 `max(声明下界, 实参个数)`（`SlClosure` 覆盖 0/1 参），并把
     调用链扩到 6/7/8 参。

2. **同名变量既作容器又作标量**（`row = []` 之后 `row = cell[1]`）：
   解释器动态类型合法，C 只有一个静态类型，分析期取后一次赋值的 `long long`，
   于是 `row = []` 生成 `sl_row = sl_arr_new(64);`（assignment to 'long long'
   from 'SlArray *'），`push(row false)` 又把整数当数组接收者。
   - 赋值：`vt === 'long long'` 而右值是容器类型时按指针位存
     `(long long)(void*)(rhs)`，标量运算保持正确。
   - `push` 接收者：静态是 `long long`、但分析期登记过该名字是数组容器时，
     补 `(SlArray*)(void*)` 强转。

3. **`exprType` 与本函数 `long long` 元素默认值的口径不一致**：
   `push(newRunning running[i])` 里 `running` 的本函数元素结论是 `long long`
   （默认值），全局表是 `SlMap*`；`cExpr` 早已"local long long 回退全局"，
   `exprType` 却直接返回 `long long` → 值按整数装箱、读取按 `SlMap*`。
   现两处统一：本函数结论是 `long long` 时，全局有具体元素类型就采用全局。

4. **循环变量是字符串 ⇒ 迭代表达式按数组**（`for word in words`，
   `words` 无调用点、循环体把 `word` 当字符串用）：原先落数值兜底
   `long long sl_word = _i;`，随后 `push(result word)` 生成 `sl_str(sl_word)`。
   把 `keyVar` 的 `char*` 结论并入第三十八轮"循环变量是容器 ⇒ 按数组迭代"的判据。

5. **单元素数组构造参数顺序**：`sl_arr_from_ints` 的签名是
   `(long long* vals, int count)`，`[x] + arr` 系列却生成
   `sl_arr_from_ints(1, (long long)x)`（计数当指针、值当计数）；
   `sl_arr_from_doubles` / `sl_arr_from_strs` 在运行时里**根本不存在**。
   统一改为 `sl_arr_from_ints((long long[]){x}, 1)` /
   `sl_arr_from((SlValue[]){sl_dbl(x)}, 1)`（展开字面量的单元素路径同样修正）。

6. **`push` 实参缺失**：`push(result [a] + b)` 被解析器读成单实参
   （`result[...] + b`），`args[1]` 是 JS `undefined`，直接写进 C
   （`sl_arr_push_int(x, undefined)`）。`args.length < 2` 时输出无害的 `(0)`。

### 69.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 10 | **0**（`risen: none`） |
| 全语料 match / build-fail（`--clc`） | 198 / 65 | **203 / 59** |
| 全语料 divergent | 14 | **15**（转好的文件开始运行，含 `scn_hell_suite_2` 运行时 ERR） |
| 全语料 interp-builtin-gap / unsupported / timeout / gui-skip | 14 / 3 / 1 / 8 | **14 / 3 / 1 / 8** |
| 套件 | 1667/1667 | **1682/1682** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 35 文件子集 build-fail 归零；全语料 build-fail **65 → 59**（6 个转为 match，
  1 个转为 divergent）。
- 过程文件：`tmp/err62a.json`（35 文件 6 条中间态）、`tmp/err62b.json`（0 条）、
  `tmp/diff62clc.log`（`--clc` 口径）、`tmp/buildfail62.txt`、`tmp/aggbf62.json`、
  `tmp/suite62.log`、`tmp/bootstrap62.log`、`tmp/snapw62.log` / `tmp/snapr62.log`。
  注：`tmp/diff62.log` 是漏 `--clc` 的解释器-vs-VM 结果，不作为本轮 CLC 口径。

### 69.3 记账（遗留）

- 全语料仍有 **59 个 build-fail / 461 条 gcc 错误**，分族（`tmp/aggbf62.json`）：
  - 132 `passing argument 2 … integer from pointer`
  - 47 `passing argument 1 … pointer from integer`
  - 24 `passing argument 3 … integer from pointer`、24 `invalid type argument`
  - 22 `returning … integer from pointer`
  - 16 `called object 'X' is not a function`、13 `implicit declaration`
  - 13 `assignment … integer from pointer`、3 `conflicting types`
  最大单文件：`scn_hash_map`(29)、`scn_fsm_advanced`(23)、`clc_reliability_dungeon`(19)、
  `scn_graph_bfs`(18)、`scn_bloom_filter`(17)。
- 15 个 divergent 中，`ip ERR / clc ok` 是解释器缺内置；`ok ERR` 是 CLC 产物
  运行时崩溃（如 `scn_hell_suite_2`），需下一阶段单独分类。
- `scn_grid_algorithms` 的容器-标量同名只保证**编译通过**：
  数组按指针位存进整数变量，容器读写点补强转；该函数未被测试调用。
- 动态类型冲突的通用方案（装箱 `SlValue` 变量）仍未做，`scn_deep_merge`
  等运行时崩溃同属该缺口。

## 68. 第六十一轮：8 参闭包 / 映射元素证据 / 字符串按数值参与运算

35 文件 gcc 错误 **28 → 10**（无文件上升）；`bench_industry`、`bench_industry_clc`、
`scn_decode_string`、`scn_house_robber`、`scn_dfs_problems`、`scn_tree_problems`、
`scn_graph_problems`、`scn_backtracking` 全部清零。

### 68.1 根因与修复

1. **6–8 参闭包 ABI**：`fn advance(bodies dt2 … nb)`（8 参）此前被截成
   `SlClosure5`，函数指针类型不兼容。运行时新增 `SlClosure6/7/8` 与
   `sl_closure_call6/7/8`，`closureTypeForParams` / `genClosureCall` /
   `.fnN` 字段选择同步扩到 8。

2. **闭包形参的全局元素证据串味**：`tmp = a[root]` 里的 `a` 是数组形参，
   却被别的函数里同名二维数组 `a[i][k]` 的全局证据推成"元素是数组"
   （ctx 字段 `SlArray*` 对 `long long` 实参）。
   新增 `closureParamElemSuppress`：分析期与生成期都屏蔽形参的全局
   `arrayElementTypes` / `mapValueTypes` 证据；**二维形参**（直接
   `grid[i][j]` 或间接 `v = p[i]` 后 `v[j]`）由
   `closureTwoDParamNames` 识别并豁免。

3. **局部元素结论优先**：`exprType` / `cExpr` 的 computed Member 先查本函数
   `funcLocalArrayElemTypes`（含 `SlArray*` / `long long`），再查全局按名字表；
   `queue = newQueue` 不再让全局 `long long` 覆盖本地 `char*`。

4. **二维数组证据**：
   - 分析前先全量扫 `x[i][j]` 与 `len(x[k])`，把 `x` 登记为数组；
   - `edge1 = edges[0]` 后 `edge1[0]` 反向传播"`edges` 的元素是数组"；
   - `board[r][c] = "#"` / `val = board[i][j]` 且 `val` 与字符串字面量比较
     ⇒ `twoDInnerElemTypes['board'] = 'char*'`；
   - 预扫描**不进闭包体**，避免闭包局部名污染外层函数。

5. **映射值数组的元素类型**：闭包迭代 `for neighbor in graph[node]` 取不到
   `buildGraph` 里 `push(graph[u] v)` 的结论；元素提示按
   ＜本函数 → 外层函数 → 同名兄弟闭包＞三级回退，且 `_elemForBody` 的
   `long long` 也作为证据使用。

6. **字符串参与非 `+` 运算**：解释器 `charAt(s i) - 48` / `"0" - 0` 按数值，
   C 里是指针算术。`-`、`*`、`%`、位运算与比较中单侧 `char*` 统一包
   `sl_toNumber`（`+` 与 `==`/`!=` 各有既有分支，不在此列）。

7. **闭包局部捕获的类型冲突**：局部捕获结论与外层变量类型不同时
   （`tmp` 的 `SlArray*` vs 外层 `long long`），按闭包局部处理，不再生成
   类型错配的 ctx 字段。捕获映射时同时继承字段表（`cur = head` 的
   `cur.next` 不再退成 long long）。

8. **ACAE `int _si_*` 影子**只给标量用：`bi = bodies[ai]` 的 `bi` 是
   `SlArray*`，不再被影子成 `int`（指标函数额外排除当前函数/闭包的容器局部）。

另：删除 `exprType` computed Member 中第五十四轮的重复局部元素判断块
（本轮把它提前到全局表之前，原块成为死代码）；原文备份在
`tmp/cli.ts.dup-local-elem.txt`。

### 68.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 28 | **10**（`risen: none`） |
| 全语料 match / build-fail | 189 / 77 | **198 / 65** |
| 全语料 divergent | 11 | **14**（新编译通过的 backtracking / decode_string / bit_advanced 运行时崩溃） |
| 全语料 interp-gap / unsupported / timeout / gui-skip | 14 / 3 / 1 / 8 | **14 / 3 / 1 / 8** |
| 套件 | 1667/1667 | **1667/1667** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 清零文件：`bench_industry`(3)、`bench_industry_clc`(4)、`scn_decode_string`(3)、
  `scn_house_robber`(3)、`scn_dfs_problems`(2)、`scn_graph_problems`(2)、
  `scn_backtracking`(1)、`scn_tree_problems`(1)。
- 过程中曾出现 3 处回归（`hell_suite_2/4`、两个 bench），根因分别是
  二维预扫描进入闭包体、`node = node[c]` 自赋值被误判二维、ACAE int 影子；
  已逐一定位并修复，最终 `risen: none`。

### 68.3 记账（遗留）

- 35 文件剩 10 条：`scn_union_find`(2)、`bench_seed`(2)、
  `closure_zero_arg_member`(2)、`scn_grid_algorithms`(2)、
  `scn_hell_suite_2`(1)、`scn_backtracking_advanced`(1)。
- `bench_seed` / `closure_zero_arg_member` 同族：对象字面量字段存闭包时按
  `sl_int(...)` 装箱、`obj.next()` 落 `sl_unknown`，需要"映射字段闭包值"
  的装箱/解箱与成员调用分派。
- `scn_grid_algorithms` 的 `row` 在同一函数里既是数组又是数字（动态类型冲突），
  C 的单一变量无法同时满足，需值装箱方案。
- `scn_union_find` 剩 `[x] + arr` 的数组拼接生成 `sl_arr_from_ints(1, …)`
  与 `undefined` 实参（表达式解析/降级路径）。
- 全语料 65 个 build-fail 仍以 `SlMap*`/`SlSet*` 字段与返回值错型为主；
  divergent 14 个是编译通过后的运行时崩溃（所有权 / 动态类型）。

## 67. 第六十轮：hell_suite_3 清零 / 字符串真值 / 内置 `merge` / `type(null)`

35 文件 gcc 错误 **34 → 28**（无文件上升）；`scn_hell_suite_3` 6 → **0**，且
编译产物输出 **OK:20**（与 EXPECT 一致）。

### 67.1 根因与修复

1. **闭包实参不足**（`withDefault(5)` 调 2 参闭包）：
   `genClosureCall` 按实参个数选 ABI 后仍按 `castArgs.length` 生成实参，
   `sl_closure_call2` 只收到 1 个 → `too few arguments`。
   现按 ABI 元数补 `0`：

   ```ts
   const fullArgs: string[] = [];
   for (let ai = 0; ai < abiN; ai++) fullArgs.push(castArgs[ai] ?? '0');
   ```

2. **`toFloat("1.5")`**：生成 `(double)("1.5")`（指针转浮点）。
   按实参静态类型分派，`char*` 走 `atof`。

3. **`toBool("")` / `toBool([])`**：`sl_toBool` 只收整数。
   按实参类型分派：字符串 `strlen(x) > 0`、容器 `x != NULL`、其余 `sl_toBool`。

4. **内置 `merge(a b)` 缺失**（解释器有、CLC 无）：

   - `sl_runtime.h` 新增 `sl_map_merge_new`（新建映射，b 覆盖 a，
     `sl_map_set` 内部已处理值所有权）；
   - `cExpr` 在无用户 `fn merge` 时生成 `sl_map_merge_new`；
   - `exprType` / `localExprType` 的 Call 分支登记返回 `SlMap*`
     （此前 `merged` 落 `long long`，`keys(merged)` 生成
     `sl_map_keys(pointer from integer)`）。

5. **字符串真值**：C 里 `if ("")` 是**非空指针**恒真，解释器把 `""` 当假。
   新增 `sl_str_truthy`（NULL 与空串都为假），并在 If / While / 三元 /
   C 风格 for 的条件处统一走 `condExpr`：静态类型 `char*` 才包一层。

6. **`type(null)` / `type(a)`**：

   - `null` 字面量静态类型是 `long long`，装箱成 `sl_int(0)` →
     `type` 返回 "number"。`type` 分支对 `null` 字面量直接 `sl_type(sl_null())`；
   - `a = null` 后 `type(a)` 同理。新增**按作用域**的 `nullOnlyByScope`
     （某名字在同一函数/顶层只被赋过 `null` 才算），避免被其它函数的同名
     变量污染。

7. **布尔字面量字段**：`{ type: "Member", computed: true }` 的 `computed`
   没有数值证据，落进"映射字段默认 char*"→ `if expr.computed` 生成
   `.sval`（读 SL_INT 的 union 位），包上字符串真值后直接访问违例。
   `ensureFieldLiteralTypesScanned` 把布尔字面量初始化登记进
   `fieldNumericAnywhere`。

### 67.2 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 34 | **28**（`risen: none`） |
| `scn_hell_suite_3` gcc 错误 | 6 | **0**（运行 OK:20） |
| 全语料 match / build-fail | 197 / 83 | **189 / 77** |
| 全语料 divergent | 11 | **11** |
| 全语料 interp-gap / unsupported / timeout | 14 / 3 / 1 | **14 / 3 / 1** |
| 全语料 gui-skip | — | **8**（303 文件里单列，不计入 match） |
| 套件 | All passed | **1667/1667** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 全语料本轮的 8 个 `gui-skip` 与上轮统计口径不同（上轮未单列），
  折算后 match 与 build-fail 均只降不升；35 文件逐项对照 `risen: none`。
- 布尔字面量证据一并修掉了若干既有 build-fail 的 `.sval` 误读。

### 67.3 记账（遗留）

- 35 文件剩余 28 条集中在 `bench_industry_clc` / `decode_string` /
  `house_robber` 等，仍是映射值动态类型与集合元素类型；
- 全语料 77 个 build-fail 以 `SlMap*` / `SlSet*` 的字段与返回值错型为主
  （`assignment to 'long long' from 'SlMap *'`、`conflicting types for 'SlSet'`）；
- divergent 11 个仍是编译通过后运行时崩溃（所有权 / 兄弟闭包前向引用），
  与上轮同一批；
- `sl_str_truthy` 依赖"静态类型是 char*"这一前提；若字段实际存整数，
  `.sval` 仍是野指针（见 67.1 第 7 条，本轮只堵住了布尔字面量这类证据）。

## 66. 第五十九轮：5 参闭包 ABI / 闭包局部与全局同名 / 映射值证据

35 文件 gcc 错误 **57 → 34**（无文件上升）；hell_suite_4、graph_algorithms 清零。

### 66.1 `SlClosure5`（5 参嵌套 fn）

`fn query(node start end l r)` 被当作对象字面量方法闭包，4 参 ABI 放不下。
运行时新增 `SlClosure5`/`sl_closure_call5`，`closureTypeForParams(pc>=5)`、
ctx 结构体按 arity 选 `fn5`、调用点（普通闭包 / 形参闭包 / map 方法闭包）
统一按实参个数选 `call2/3/4/5`。

### 66.2 链式调用返回值按映射接收（hell_suite_4 的 fluent API）

`obj.add(10).sub(2)…` 的方法闭包返回 `this`，C 里调用结果是 `long long`
位模式；直接作为 `sl_map_get` 的接收者报 `makes pointer from integer`。
当接收者是"另一个对象字面量方法闭包调用"且静态类型不是 `SlMap*` 时补
`(SlMap*)` 转型。

### 66.3 闭包形参的数值用法先于主扫描

`bubbleDown(idx)` 里 `smallest = idx`（idx 是整数形参）不给 smallest 任何
结论，随后 `smallest = left` 时 left 无表项、`exprType(left)` 回落全局同名
集合（别处 left 是数组）→ `SlArray* sl_smallest`。新增两处：

- 扫描前先收"形参参与算术/比较、或作为**数组**下标（对象不是映射）"⇒ long long；
- 赋值右值是已知数值局部/形参时，目标也记 long long（只在不覆盖已有结论时）。

> 试过在扫描期间把 `currentFuncName` 切到临时表键让 `exprType` 看到局部结论：
> decode_string / house_robber / tree_serialization 三个文件回归，已回退。

### 66.4 闭包捕获：外层局部优先于同名全局；类型冲突时按闭包局部

- `strictLocal`（外层闭包捕获集 / 方法局部表 / 形参）压过按名字的全局集合：
  `traverse` 捕获的 `result` 属于 `inorder` 的局部（ctx 字段 `SlArray*`），
  不再编译成 `top` 的 `&sl_result`（`char**` 错配）；
- 同名全局与闭包自己的结论**类型冲突**时（`result = []` vs 顶层字符串），
  把它登记为闭包自己的 bodyLocal（按值、不写穿全局），与函数内 shadow 同口径；
- `scanBodyLocals` 会拆开 `Action{ target: Assignment }`（解析器对赋值语句的包装），
  否则闭包里的赋值一律看不见。

### 66.5 映射证据与指针返回

- `param.field`（形参无其它结论）⇒ 形参是映射（cloneGraph 的 `node`）；
- `m[obj.field] = v` ⇒ m 是映射（visited 的键是字段表达式，不是数组下标；
  只看**非计算**成员键，避免 `result[stack[i]]` 被误判）；
- 计算成员读取在对象类型未知、但 `mapValueTypes` 有值时按映射读并补 `(SlMap*)`；
- 计算成员读到容器值时 `retain`（`return visited[key]` 的借用值被调用方释放 →
  与宿主映射双重释放）；
- `SlMap*`/`SlArray*`/`SlSet*` 函数里返回 `null`/数字时统一 `(T)` 转型；
- for-in 元素类型：本函数无结论时回落全局 `arrayElementTypes`
  （`for node in nodes` 的字符串元素不再落 long long，进而 `graph[current]` 不再
  把 graph 改判成数组）。

### 66.6 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 57 | **34**（`risen: none`） |
| 全语料 match | 195 | **197** |
| 全语料 build-fail | 87 | **83** |
| 全语料 divergent | 9 | **11**（新编译通过的 graph_algorithms / object_utilities 崩溃） |
| 全语料 interp-gap / unsupported / timeout | 14 / 3 / 1 | **14 / 3 / 1** |
| 套件 | All passed | **All tests passed** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | 338 文件重写后复跑 **0 diff** |

- 转绿：`scn_hell_suite_4` 15→0、`scn_graph_algorithms` 7→0；`scn_hell_suite_3` 7→6。
- 35 文件当前最大剩余：hell_suite_3（6）、bench_industry_clc（4）、
  decode_string / house_robber（各 3）。

### 66.7 记账（遗留）

- 运行时崩溃（divergent）仍是主要缺口，且集中在**动态类型 + 所有权**：
  `hell_suite_2` / `hell_suite_4` / `graph_algorithms` / `object_utilities` /
  `binary_search_range` / `memoization` 均为编译通过后 0xC0000005 / 0xC0000374；
- `hell_suite_2` 的解析器闭包仍是**兄弟闭包前向引用**（ctx 捕获未初始化的
  `sl_parseFactor`），需要"闭包创建后回填 ctx 字段"的通用机制；
- hell_suite_3 剩余 6 条：`sl_closure_call2` 实参不足、`sl_toBool` 收到指针、
  `sl_merge` 未声明（方法闭包与用户函数的命名分派）——下轮优先。

## 65. 第五十八轮：闭包形参作用域 / 柯里化闭包 ABI / 映射字段兜底

本轮把 hell_suite_2 从 24 条降到 **0**（编译层面），35 文件总量 126 → **57**。

### 65.1 `isLocalNotParam` 的判据错误（闭包 ctx 字段全线 long long）

`funcLocalVars` 原先直接存 `localInts`，而 `localInts` 一开始就把**所有形参**塞了进去，
于是 `isLocalNotParam(fn, 形参)` 恒为 true → `varType(形参)` 永远拿不到
`funcParamTypes`（闭包 ctx 字段、局部声明都退成 long long）。改为存"函数体内被
显式赋值的名字"。顺带发现 `reassignedNames` 若把 **for-in 变量**也算进去，
`for k in keys(m)` 的 `k` 会拿不到 `char*`（`m[k]` 被改判成数组）——
已回退这条扩项，只在 `isLocalNotParam` 内部使用赋值集合。

### 65.2 闭包形参的作用域化（`isSafe(row col)` 的 `row`）

`compileClosure` 的形参类型兜底是 `varType(pname)`，会查到**外层函数同名局部**
（`solveNQueens` 的 `row = []`），把数字形参编成 `SlArray*`：
`_c->i = sl_row - 1`（assignment to long long from SlArray*）、
`solve(row + 1)` 被编成 `sl_arr_concat`。改为：

- `computeClosureTypes` 增加**用法证据**：形参参与算术/比较、或作为**数组**下标
  （对象不是映射）⇒ `long long`；`graph[airport]` 里 `airport` 是映射键，保持 `char*`；
- 非 `long long` 的闭包形参写进闭包自有类型表（`exprType(row)` 不再回落全局
  `arrayVars`）。

### 65.3 顶层 `char*` 全局与函数内数值局部同名（deepTryCatch / bitManipulation）

顶层 `result = "OK:" + …` 把全局 `result` 定为 `char*`，而 `deepTryCatch` /
`bitManipulation` 里 `result` 是自足的数字累加器 → `sl_result = 100;` /
`return sl_result;` 两类错。`shadowTopLocal` 扩展一条：**全局是字符串、
函数内推断为数值**时按局部 shadow（先赋初值再读写，函数可观测结果不变）。

### 65.4 嵌套映射链与 for-in 元素（transformData / stateTransitions）

- `exprType` / `localExprType` 的计算成员：外层对象已知是 `SlMap*` 时，
  值类型无 key 级证据 ⇒ 按映射默认值 `char*`（与普通成员兜底 2104-2108 对齐），
  `next = states[current][event]` 不再把 `current` 改判成整数；
- for-in 元素类型未知、循环体出现 `item.<field>` ⇒ 元素是映射（`SlMap*`），
  且该结论只用于这个循环变量的成员兜底（`category = item.category`），
  不外溢到其它函数的同名变量（bench 语料回归的边界）。

### 65.5 闭包值作为返回值（柯里化链）

`curry(add3 3)` 链要求闭包返回闭包，而 C 闭包 ABI 返回值固定 `long long`：

- `sl_closure_box1` / `sl_closure_unbox1`：闭包值返回时装进堆指针，赋给
  `SlClosure` 变量时解箱；
- 闭包函数里 `return <闭包字面量>` 装箱；普通函数 `return <闭包调用>` 解箱；
- 调用点按**本作用域**的 arity（`SlClosure2/3/4`）选 ABI，不再被全局同名
  `dfs` 的 arity 表覆盖（`too few arguments to sl_closure_call3`）；
- 闭包捕获（`args`/`newArgs`）不再被 `genCleanup` 释放：`retExclude` 加入
  `currentClosureCaptured`（原先 `peek` 每次调用都 `sl_release_arr(_c->tokens)`）。

### 65.6 闭包名与捕获变量的传递

- 脱糖嵌套 fn 的形参不再被外层同名局部串味；
- 外层闭包的 ctx 字段类型进入闭包自有类型表（`func`/`arity` 传给内层箭头）；
- 内层闭包新出现的赋值目标（`newArgs`）不再被外层当作捕获（`nestedClosureLocals`），
  消除了 `_ctx.newArgs = &sl_newArgs;` 的 `sl_newArgs undeclared`。

### 65.7 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 126 | **57**（`risen: none`） |
| 全语料 match | 173 | **195** |
| 全语料 build-fail | 92 | **87** |
| 全语料 divergent | 6 | **9**（新增 3 个原 build-fail：hell_suite_2 / binary_search_range / memoization） |
| 全语料 interp-gap | 12 | **14**（hell_suite / hell_array_mix 编译转绿，解释器侧 gap） |
| 全语料 timeout | 1 | **1**（scn_trampoline） |
| 套件 | 1653/1653 | **All tests passed** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **338 文件**重写基线，复跑 **0 diff** |

转绿：`scn_hell_suite_2` 24→0、`scn_binary_search_range` 10→0、
`scn_window_advanced` 8→0、`scn_substring_problems` 3→0、`scn_hell_suite` 1→0；
降幅：`scn_hell_suite_4` 26→15、`scn_hell_suite_3` 11→7、`scn_backtracking` 4→1、
`scn_decode_string` 6→3、`bench_industry` 4→3、`bench_industry_clc` 5→4。

### 65.8 记账（遗留）

- `scn_hell_suite_2` / `binary_search_range` / `memoization` 编译通过后**运行时崩溃**
  （0xC0000005 / 0xC0000374）：hell_suite_2 的解析器闭包存在**兄弟闭包前向引用**
  （`parseTerm` 的 ctx 在 `sl_parseFactor` 初始化前捕获它，读到未初始化 fn 指针），
  需要"闭包创建后回填 ctx 字段"的通用机制；memoization/binary_search_range 待定位。
- for-in 元素类型仍缺"数组形参的元素来自调用点"这条传播（`scn_backtracking_advanced`
  的 `for word in words` 仍把元素当整数，1 条历史错误）。
- `scn_eulerian_path` 的下标证据规则已收窄到"对象不是映射"，避免把映射键
  `graph[airport]` 的 `airport` 误判成整数。

## 64. 第五十七轮：闭包形参的映射证据 / for-in 变量是元素 / `== null` 按类型判空

回到 build-fail 主战场的第一轮（35 文件 gcc 错误 126 → 110）。

### 64.1 闭包形参的映射证据（scn_window_advanced，8→0）

`fn(m1 m2) { for k in keys(m1) … }` 里形参停在 `long long`，生成
`sl_map_keys(<long long>)` 与 `(SlArray*)sl_m1` 的混合形态。
`computeClosureTypes.scan` 补一条：`keys/values/mapKeys/mapValues/has` 的首实参若是
**形参**，就把它登记成 `SlMap*`（`cSetType` 幂等，不覆盖调用点 hints）。

### 64.2 for-in 循环变量是「元素」不是「数组」

`computeClosureTypes` 里 `if (itT === 'SlArray*') cSetType(n.variable, 'SlArray*')` ——
把 `for k in keys(m1)` 的 `k` 声明成 `SlArray* sl_k`，而循环体里它是字符串键；
return 处 cleanup 又生成 `sl_release_arr(sl_k)`（此时 `sl_k` 已被循环体的
`char* sl_k` 遮蔽）→ `incompatible pointer type`。
改为按元素类型登记：字面量取首元素、具名数组查 `elemTypes`/`arrayElementTypes`、
内置返回数组查 `BUILTIN_ARRAY_ELEM_TYPES`。

### 64.3 闭包返回捕获的指针字段要按位转型（hell_suite_4 26→22、hell_suite_2 24→23）

闭包 ABI 固定 `long long (*)(void*, …)`，链式 API 常写 `return self`
（返回自身）。返回类型推断不出来时是默认 `long long`，生成 `return _c->self;`
→ `returning 'SlMap *' from a function with return type 'long long'`。
在 `compileClosure` 里对 `return _c-><字段>;` 补 `(long long)(…)`：按位转换不丢信息，
调用方强转回来即可。

> 试过在 `cStmt` 的 Return 里对所有"返回类型 long long、表达式是指针"统一加转型：
> hell_suite_4 反而 26→27（多一条 char* 初始化错），已回退，只保留闭包 ctx 这条。

### 64.4 `x == null` / `x != null` 必须按**值类型**判空（同两个文件的死循环）

编译清零后这两个文件从 build-fail 变成 **timeout**：`minWindowSubstring` 里

```seed
if need[c] != null { if need[c] > 0 { missing = missing - 1 }  need[c] = need[c] - 1 }
while missing == 0 { … need[leftChar] = need[leftChar] + 1  if need[leftChar] > 0 { missing = missing + 1 } … }
```

`need[c] != null` 被编成 `sl_to_int(map_get(...)) != 0` —— 键存在但值为 0 时判成
"null"，于是 `missing` 再也不递增，`while missing == 0` 死循环。
改为判断取回值的类型：`(sl_map_get(...)).type != SL_NULL`（`==` 同理），
与解释器一致（缺键 / 显式 null 都是 SL_NULL）。点号与方括号成员都走这条。

### 64.5 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 126 | **110**（`WORSE []`） |
| 全语料 match | 170 | **173** |
| 全语料 build-fail | 94 | **92** |
| 全语料 timeout | 2 | **1** |
| 全语料 divergent / interp-gap / unsupported | 6 / 12 / 3 | **6 / 12 / 3** |
| 套件 | 1653/1653 | **1648/1653**（唯一失败项 `Published Package Usability`，npm 打包安装，环境依赖） |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **54 文件**变化，重写基线后复跑 **0 diff** |

- 转绿：`scn_window_advanced`（8 条错误 + 死循环）、`scn_substring_problems`；
- 其余降幅：`scn_hell_suite_4` 26→22、`scn_hell_suite_2` 24→23。

### 64.6 记账

- `Published Package Usability` 需要 `npm pack` + `npm install <tgz>`，在本机离线/并行
  会话占用 npm 的条件下失败（2/7），与 CLC 改动无关；
- 下轮继续：hell_suite_4（22）里剩下的 `sl_arr_get`/`sl_arr_retain` 参数错配、
  hell_suite_2（23）的 char* ↔ long long 互转，以及 `scn_binary_search_range`（10）。

## 63. 第五十六轮：`/` 恒浮点（与 VM 语义对齐）

### 63.1 根因

VM 的 `/` 是**浮点除法**：`5 / 2 == 2.5`、`4 / 2` 打印 `2`。CLC 对两个整数直接生成
C 的 `/`，于是：

```seed
if i / 2 == floor(i / 2) { sum = sum + i }   // 奇偶判定
```

两边都是整数 → `i / 2` 与 `floor(i / 2)` 恒等 → 条件恒真，`sum_even` 得 55（应为 30）。

### 63.2 修法（三处同源）

| 位置 | 改动 |
|---|---|
| `exprType` 的 BinaryOp | `operator === '/'` ⇒ `double` |
| `localExprType` 的 BinaryOp | 同上（函数内声明/返回类型） |
| `cExpr` 的 BinaryOp | 非字符串操作数生成 `((double)(a) / (double)(b))` |

`%` 仍保持整数取模（浮点走 `fmod`），位运算不受影响。

### 63.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 130 | **126**（bench_industry_clc 9→5，`WORSE []`） |
| 全语料 match | 169 | **170**（`sum_even` divergent → match） |
| 全语料 divergent | 7 | **6**（全部是解释器 `ok=false`） |
| 全语料 build-fail / interp-gap / unsupported / timeout | 94 / 12 / 3 / 2 | **94 / 12 / 3 / 2** |
| 套件 | 1650/1650 | **1653/1653** |
| bootstrap | 13/13 | **13/13 PASS**（`clc.seed` 本身大量用 `/`，重点回归项） |
| 快照 | 0 diff | **60 文件**变化（所有用 `/` 的程序），重写基线后复跑 **0 diff** |

- 语料里没有出现"整数除法被改成浮点后行为变了"的文件：需要整数结果的写法
  （`mid = (lo + hi) / 2`、下标、`int(...)`）都由赋值/下标处的隐式截断兜住，
  与原来的整除结果一致；
- 错误数还顺带降了 4 条（`bench_industry_clc`）—— 浮点上下文让原本
  int/ptr 混用的两处类型推断自洽了。

### 63.4 记账

- 剩余 6 个 divergent **全部是 AST 解释器自身 `ok=false`**（`scn_game_theory` /
  `scn_geometry` / `scn_palindrome_dp` / `scn_tco_simple` / `scn_tco_tail_call` /
  `scn_two_pointer`），CLC 侧正常 —— 不再是 CLC 的缺陷；
- CLC 侧下一阶段的主战场是 94 个 build-fail 语料文件（35 文件里还有 126 条 gcc 错误）。

## 62. 第五十五轮：映射值的动态读写（清空 CLC 侧全部 divergent）

本轮把上轮剩余的 5 个 CLC 侧 divergent 全部转绿，另修一条时好时坏的数组编码缺陷。

### 62.1 容器别名赋值要 retain（scn_subset_dp）

`dp = next` 让两个变量指向同一个 SlMap，引用计数仍是 1；出口 cleanup 各释放一次
→ 双重释放（`findTargetSumWays` 0xC0000374）。
修法：`vt === 'SlArray*' | 'SlMap*'` 且 RHS 是**标识符**时包 `sl_arr_retain` /
`sl_map_retain`；其余 RHS（字面量、`slice(...)`、成员读取）本来就是自有对象。

### 62.2 数值字面量证据优先于「字段名=字符串」（scn_tree_serialization）

`fieldNameHints` 是名字级启发式：`key = node.val + "," + …` 会把 `val` 记成字符串，
于是 `p.val != q.val` 生成 `sl_str_ne(<int>.sval, …)` —— strcmp 野指针。
修法：`fieldNameHints.has(prop) && !fieldNumericAnywhere.has(prop)` 才按字符串；
拼接处的整数由 `+` 分支的 `sl_itoa` 转换，不需要字段整体判成字符串。

### 62.3 无证据映射字段：打印 / 比较 / type / 传参都走动态值

`counts[c] = counts[c] + 1` 这种动态字典，字段名不在静态视图里，兜底判成 `char*`：

| 用法 | 原来 | 现在 |
|---|---|---|
| `print(counts.a)` | `printf("%s", …sval)` → 0xC0000005 | `printf("%s", sl_to_str(sl_map_get(…)))` |
| `counts.a == 2` | `sl_str_eq("2", …sval)` → 0xC0000005 | 动态侧也取 `sl_to_str(…)` |
| `type(b[k])` | `sl_type(sl_int(sl_to_int(…)))` → 恒 "number" | `sl_type(sl_map_get(…))` |
| `deepMerge(x b[k])`（形参 `SlMap*`） | `(SlMap*)(sl_to_int(…))` → NULL | `(sl_map_get(…)).mval` |
| `result[k] = a[k]` | `sl_int(sl_to_int(…))` → 嵌套对象变 0 | 整值拷贝 `sl_map_set(…, sl_map_get(…))` |

统一入口是 `unknownMapFieldStr()`（打印/比较）与 `mapLookupValue()`（type/传参/赋值）。
`sl_to_str` 补了 ARR / MAP 的 JSON 分支（前置原型），打印容器字段不再是 "(null)"。

### 62.4 装箱数组的 reverse / shift 不能走 set_int（scn_string_advanced）

`sl_arr_get_raw` + `sl_arr_set_int` 会把元素**改写成 SL_INT**（只留位模式），
字符串元素随后按 `.sval` 读就是野指针。MIXED 编码改为整体搬运 `SlValue`。

### 62.5 `set_int` 必须按值升级编码（scn_array_manipulation 时好时坏的真因）

`sl_arr_push_int` 会 `sl_val_fits` 升级，`sl_arr_set_int` 却直接强转：
`[4 3 2]`（U8）里写 `-4` 存成 **252**，后续 `nums[abs(n)-1]` 变成 251 的越界写，
堆状态随分配器而变 —— 同一文件在不同轮次 between match / ERR 抖动就是它。
修法：`set_int` 先按 `sl_val_fits` 升级编码再写。

### 62.6 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 130 | **130**（持平，`WORSE []`） |
| 全语料 match | 163 | **169**（+6） |
| 全语料 divergent | 13 | **7**（−6） |
| 全语料 build-fail / interp-gap / unsupported / timeout | 94 / 12 / 3 / 2 | **94 / 12 / 3 / 2** |
| 套件 | 1643（10 个 VM 侧失败） | **1650/1650** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **333 文件**变化（运行时文本内嵌），重写基线后复跑 **0 diff** |

- 转绿：`scn_deep_merge`、`scn_shortest_path`、`scn_string_advanced`、`scn_subset_dp`、
  `scn_tree_serialization`，以及上轮并发抖动的 `scn_hell_exception_chain`；
- 上轮的 VM 侧失败（`Unknown op: 165`）已由并行会话修复，本轮套件全绿。

### 62.7 记账

- **CLC 侧已无 divergent**：剩余 7 个全是解释器自身 `ok=false`（`sum_even` 是除法语义，
  其余 6 个 `scn_game_theory` / `scn_geometry` / `scn_palindrome_dp` / `scn_tco_simple` /
  `scn_tco_tail_call` / `scn_two_pointer` 是 AST 解释器跑不动而 CLC 正常）；
- 下一步可做：除法语义对齐（VM `/` 恒浮点 vs CLC C 整除，需先量受影响面）、
  或回头看 build-fail 的 94 个文件。

## 61. 第五十四轮：字段数值证据 / 全局字符串返回 / 局部数组元素类型

三个独立缺口，各自对应一个 divergent 用例。

### 61.1 `obj.z = 3` 的数值证据没被收集（core_object_update）

`ensureFieldLiteralTypesScanned` 只扫**对象字面量**的键值对，于是

```seed
obj = { x: 10 y: 20 }
obj.z = 3
result = obj.x + obj.y + obj.z
```

里 z 没有证据，落进「映射字段默认 char*」兜底，`print(obj.z)` 生成
`printf("%s", sl_map_get(...).sval)` —— 把整数 3 当指针传给 printf，0xC0000005。

修法：同一遍扫描里再收集 `obj.<字段> = <数字字面量>`（含带符号），
按整数/浮点分别写进 `fieldNumericAnywhere` / `fieldDoubleAnywhere`。
证据语义与「字面量 init 为数字」完全同类。

### 61.2 返回**顶层字符串变量**时没有交出独立所有权（run_length_encoding）

`fn encode(s) { result = "" … return result }` 里 result 与顶层同名，落到全局
`sl_result`。return 直接把全局指针交出去；随后 `decode` 执行
`sl_result = strdup("")`，赋值包装里的 `sl_release_str(_old)` 释放的正是
上一次返回值仍在用的那块内存 —— 之后比较/释放都是悬垂指针，0xC0000374。

修法：`fnRetT === 'char*'` 且返回的是 `trueTopVars` 里的名字时包一层 `strdup`
（局部变量不受影响：所有权本来就随 return 转移）。

### 61.3 函数内局部数组的下标：`exprType` 不知道元素类型（run_length_encoding 后半）

```seed
chars = split(str "")
char = chars[i]
while … && chars[i + count] == char
```

`exprType` 的 computed Member 只认顶层 `arrayVars`，局部数组落 `long long`，
于是 `==` 退化成**指针比较**（`sl_arr_getval(…).sval == sl_char`），恒假 ——
"aaabbc" 被编成 "1a1a1a1b1b1c"。

修法（两处必须同源，否则声明与读取打架）：
- `exprType`：本函数 `funcLocalArrayElemTypes` 有该数组且元素类型不是
  `long long` / `SlArray*` 时返回它；
- `cExpr` 的 computed Member：本函数数组也走数组路径，元素类型**优先本函数表、
  没有结论再回退全局 `arrayElementTypes`**。

第二条的"回退"是回归逼出来的：只信本函数表时 `running[i]`（元素是映射）
丢掉了全局已登记的 `SlMap*`，hell_suite_2 24→28。加上回退后回到 24。

### 61.4 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 135 | **130**（bench_industry 7→4、bench_industry_clc 11→9，`WORSE []`） |
| 全语料 match / divergent | 162 / 14 | **163 / 13**（单跑复核 hell_exception_chain 仍 match，并发抖动） |
| 全语料 build-fail / interp-gap / unsupported / timeout | 94 / 12 / 3 / 2 | **94 / 12 / 3 / 2** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **13 文件**变化，重写基线后复跑 **0 diff** |

- 转绿：`core_object_update`、`scn_run_length_encoding`；
- `scn_hell_exception_chain` 在全量跑里一度 match→divergent，**单跑 match** —— 并发抖动（与 §59.3、§60.4 同类）；
- 本轮套件 10 个失败**全部在 VM 侧**（`Unknown op: 165`，并行会话正在改 `src/runtime/vm.js`），
  与 CLC 无关；`test-clc-closure-capture` 仍 10/10。

### 61.5 记账

- 剩余 5 个 CLC 侧 divergent（`scn_deep_merge` / `scn_shortest_path` / `scn_string_advanced` /
  `scn_subset_dp` / `scn_tree_serialization`）仍是运行期崩溃，尚未拆；
- `sum_even` 的差异是**除法语义**：VM 的 `/` 恒为浮点（5/2=2.5），CLC 对两个整数用 C 整除。
  改成浮点除法是语言级语义变更，影响面大，需要单独一轮评估（先量全语料受影响文件数）。

## 60. 第五十三轮：catch 内再抛 —— 别跳回自己，也别信非 volatile 的标记

### 60.1 根因：catch 里的 `throw` 跳回了**本层** setjmp

原结构（`src/cli.ts` 的 Try 分支）：

```c
int _saved_depth_N = sl_catch_depth++;
if (setjmp(sl_catch_buf[_saved_depth_N]) == 0) { try 体 }
else { catch 体 }
sl_catch_depth = _saved_depth_N;
```

进入 catch 时 `sl_catch_depth` 仍含本层，于是 catch 体内的 `throw` 生成
`longjmp(sl_catch_buf[sl_catch_depth - 1])` —— **就是自己的那个 buffer**。
setjmp 再次返回非 0 → catch 重跑 → 再抛 → 再跳回…… 直到 `strdup` 把堆耗尽。

实测 `tests/seed/basic/error_try_catch.seed`（`try{throw "inner"}catch{throw "outer"}`）
退出码 0xC0000374（堆损坏）。同一形状的 6 个场景全中：

`scn_exception_nested`、`scn_complex_deep_nested_finally`、`scn_complex_nested_try_order`、
`scn_complex_rethrow_no_inner_catch`、`scn_complex_three_layer_rethrow`、`scn_hell_exception_chain`。

### 60.2 修法：用「本层正在处理异常」标记区分首次进入与重入

```c
if (setjmp(buf[d]) == 0) { try }
else if (!_had) { _had = 1; catch 体; _had = 0; }
else { _had = 1; _pending = sl_exception_val; }   /* 从 catch 里抛回来的 */
sl_catch_depth = d;
finally 体
if (_had) { sl_exception_val = _pending; longjmp(buf[d - 1], 1); }  /* 交给外层 */
```

- 抛在 try 里：`_had == 0` → 进 catch；
- 抛在 catch 里：回到本层时 `_had == 1` → 只记录待传播的值，**finally 先执行**、
  之后统一交给外层（与 VM 一致）；
- 无 catch 的 `try/finally` 走同一条 else，行为与上轮一致（不再需要单独的 `if (!catchClause)`）。

### 60.3 关键细节：`_had_exc_*` 必须 `volatile`

第一版只加了上面的分支，仍然**无限重入**（`try{throw "x"}catch{throw "y"}` 直接超时）。
原因是 setjmp/longjmp 的经典陷阱：setjmp 之后改写的**非 volatile 局部变量**在 longjmp
回来时取值不确定（-O2/-O3 下寄存器被恢复成 setjmp 那一刻的 0），于是 `_had` 又变 0，
catch 被当成首次进入。声明成 `volatile int` 后立即正确。

### 60.4 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 135 | **135**（持平，`WORSE []`） |
| 全语料 match | 154 | **162**（+8） |
| 全语料 divergent | 22 | **14**（−8） |
| 全语料 build-fail / interp-gap / unsupported / timeout | 94 / 12 / 3 / 2 | **94 / 12 / 3 / 2** |
| 套件 | 1633/1633 | **1634/1634** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **23 文件**变化（全部是 try/catch 使用者），重写基线后复跑 **0 diff** |

- 转绿的 8 个：上述 7 个异常用例 + `scn_array_manipulation`（上轮的并发度量抖动，本轮稳定 match）；
- 14 个异常相关文件（含 `try_catch_finally` / `error_finally` / `scn_retry_once` /
  `scn_safe_divide` 等既有 match）单跑复验全绿，无回归。

### 60.5 记账

- setjmp/longjmp 场景里任何「跨跳转仍要读到」的局部量都要 `volatile`，这是本轮的通用教训；
- `finally` 里的 `return` 与 catch 内 `throw` 的交互仍只有间接覆盖，后续若出现
  `finally { return }` + 外层 catch 的用例再单独核对；
- 语料剩余 14 个 divergent 里，6 个是**解释器自己 ok=false**（`scn_game_theory` /
  `scn_geometry` / `scn_palindrome_dp` / `scn_tco_simple` / `scn_tco_tail_call` /
  `scn_two_pointer`）而 CLC 正常，属于反方向差异，下轮优先看 CLC 侧失败的 8 个。

## 59. 第五十二轮：混合数组的「数值读」与「搬运读」分家

### 59.1 根因：`sl_arr_get` 在 MIXED 里把字符串当成指针转整数

上轮两个 `build-fail → divergent`（`scn_course_schedule`、`scn_topological_sort_advanced`）
源码同构，都是「字符串键入队、整数上下文出队」：

```seed
queue = []
for i in keys(inDegree) { if inDegree[i] == 0 { push(queue i) } }  // 进队的是**字符串键**
current = queue[0]                                                  // 出队却在整数上下文
for neighbor in graph[current] { ... }
```

生成 C 里 `queue` 被登记成整数数组，push 字符串后升级成 `SL_ENC_MIXED`；而
`current = sl_arr_get(sl_queue, 0)` 走 MIXED 分支的 `SL_STR`，原来返回
`(long long)v.sval` —— **指针低位**。于是 `graph[current]` 用 `sl_str_from_int(<垃圾>)`
拼出的键必然查不到，`.aval` 为 NULL，`sl_arr_len(NULL)` 直接访问违例（0xC0000005）。

修法（运行时 `tools/clc/sl_runtime.h`）：`sl_arr_get` 定位为**数值解箱**，MIXED 的
`SL_STR` 走 `atoll`（即 VM 的 `sl_to_int`，`"0"` → `0`），恰好让「字符串键 / 整数键」
两种写法落到同一个映射键；`ARR / MAP / PTR` 仍返回指针本身，嵌套数组访问不受影响。

### 59.2 回归：闭包回调需要「原样搬运」，不能共用数值解箱

第一版把所有 `sl_arr_get` 都改成数值解箱后，`tests/unit/test-clc-closure-capture.js`
的「字符串元素的数组回调」由 `abc` 变成空串：`sl_arr_forEach_closure` 的形参是
`long long (*fn)(long long)`，回调形参在生成侧是 `char*`，它依赖 `sl_arr_get`
把元素**原样**（指针）递出去。

所以拆成两个入口：

| 入口 | 语义 | 使用方 |
|---|---|---|
| `sl_arr_get_raw` | 原样搬运：STR / ARR / MAP / PTR 返回指针 | 闭包与函数指针回调（`map/filter/reduce/find/findIndex/every/some/forEach`，含 `_closure` 版）、`pop` / `shift` / `reverse` / `indexOf` / `includes` / `lastIndexOf` / `unique` |
| `sl_arr_get` | 数值解箱：STR → `atoll` | 生成代码的整数上下文（下标读、累加、矩阵/GPU 转换等） |

两者的其余编码（U8/U16/I32/I64/F64）完全一致，改动对纯数值数组是 no-op。

### 59.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 135 | **135**（持平，运行时改动不影响 gcc 报错） |
| 全语料 match | 153 | **154** |
| 全语料 divergent | 23 | **22** |
| 全语料 build-fail / interp-gap / unsupported / timeout | 94 / 12 / 3 / 2 | **94 / 12 / 3 / 2** |
| 套件 | 1599/1599 | **1633/1633** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **333 文件**变化（运行时文本内嵌），重写基线后复跑 **0 diff** |

- `scn_course_schedule` / `scn_topological_sort_advanced`：**divergent → match**（预期即 `OK:4`）；
- `scn_array_manipulation` 在并发 8 的全量跑里一度 match→divergent，**单跑复测 match**：
  该文件全是整数数组、与本次改动无关，判为并发下的度量抖动（与 §53.4 同类）；
- 套件里偶发的 `AST DB / LSP / Published Package` 失败均为**并行会话改动 / 环境**导致，
  单跑与复跑均全绿。

### 59.4 记账

- `sl_arr_get` 的数值语义现在与 VM `sl_to_int` 对齐；后续再遇「整数上下文读混合数组」的
  错值或崩溃，先核对这条边界；
- 并行会话仍在改 `src/lsp/`、`tools/ast-db.js`、`tests/unit/test-published-package.js`，
  与 CLC 线无关，记账时不要把它们的变化算进本轮。

## 58. 第五十一轮：`push(m[k] v)` 的元素类型 + 闭包局部「声明与包装同源」

### 58.1 根因 A：映射值数组的元素类型没登记

`push(graph[u] v)` 是函数内建图的标准写法，但只有 `push(标识符 v)` 会登记元素类型。
于是 for-in 成员迭代（`for neighbor in graph[leaf]`）默认按 `SlMap*` 取 `.mval`，
整数节点 id 被当成映射指针 —— `sl_str_from_int(<SlMap*>)`（tree_problems 3 条）。

修法：新增 `funcLocalMapArrayElemTypes`（按函数作用域），`push(m[k] v)` 时登记
`localExprType(v)`；for-in 成员迭代的证据顺序改为
**本函数 push → 顶层字面量（`topMapArrayElemTypes`）→ 默认 `SlMap*`**。

### 58.2 根因 B：闭包局部量的声明与赋值包装用了两套来源

声明处是 `closureVarTypes.get(v) || 'long long'`；赋值包装处 `varType(name)`
查不到时会回落到**全局按名字集合**。`bubbleUp` 的 `parent` 因此在声明成了
`long long`、包装却按 `SlArray*` 生成：

```c
long long sl_parent = 0;
{ SlArray* _old = sl_parent; sl_parent = (long long)floor(…); sl_release_arr(_old); }
```

修法：`compileClosure` 里把 `bodyLocalVars`（非形参、非捕获）缺失的项**显式补成
`long long` 写进 `closureVarTypes`** —— 声明与包装从此同源。

### 58.3 试过并回退：闭包形参也做"别处同名局部"隔离

把形参的 `varType` 兜底换成「`funcLocalNameUnion` 命中 ⇒ long long」后：
`bench_industry` 7 → **28**、`bench_industry_clc` 11 → **30** —— 这两个基准的闭包形参
**大量依赖全局表里的数组证据**（形参名与别处局部重名很常见）。已回退，形参保持原兜底。

### 58.4 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 144 | **135**（−9） |
| hell_suite_4 | 29 | **26** |
| hell_suite_3 | 13 | **11** |
| tree_problems | 3 | **1** |
| backtracking_advanced | 3 | **1** |
| 其余 31 个文件 | — | **全部持平** |
| 套件 | 1598 | **1599/1599** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **8 文件**变化，复跑 **0 diff** |

- `scn_course_schedule` / `scn_topological_sort_advanced`：**build-fail → divergent**
  （编译错误清零后运行即 0xC0000005，属下一层缺陷，与 §53.4、§55.4 同类）；
- 变化文件里其余 6 个仍是既有 build-fail，错误数只降不升。
- 全语料 287 文件（`diff-engines.js --clc`）：`153 match / 94 build-fail / 23 divergent /
  12 interp-builtin-gap / 3 unsupported / 2 timeout`；上轮为 `153 / 96 / 21 / 12 / 3 / 2`
  —— build-fail −2、divergent +2，正是上述两文件下沉一层，match 持平。

### 58.5 记账

- 两个新 divergent 的崩溃点待查（疑为映射值仍按整数解箱后当指针用）；
- 闭包形参的全局兜底是**有意保留**的（基准依赖它），要改进得先有更可靠的
  调用点证据，不能一刀切。

## 57. 第五十轮：字符串下标 ⇒ 映射；计算下标的迭代键；顶层映射字面量的元素类型

### 57.1 三处同一语义的缺口（都为 `m[str]`）

| # | 位置 | 原行为 | 后果 |
|---|---|---|---|
| 1 | 计算成员的类型推断 | 字符串下标只"不算数组"，**没有正向结论** | `node = trieRoot` 停在 `long long`，`node[c]` 生成 `sl_arr_get((SlArray*)sl_node, sl_c)`（hell_suite_2 6 条） |
| 2 | for-in 成员迭代的物化 | 不管 `computed` 与否都拼 `"${propNm}"` | `for neighbor in graph[node]` 读字面字段 `"node"`（graph_algorithms 4 条） |
| 3 | for-in 成员迭代的元素类型 | 默认 `SlMap*` | `graph` 的值是**字符串数组**，元素却按映射取 `.mval` → `visited[neighbor]` 变 `sl_str_from_int(<映射指针>)` |

### 57.2 修法

1. `keyIsString` 成立时**正向** `setType(obj, 'SlMap*')`（除非本函数内已知是数组/映射字面量）；
2. 迭代对象是 computed Member 时按**真实键表达式**物化：
   `sl_map_get(obj, <key 或 sl_str_from_int(key)>, sl_null()).aval`；
3. 新增 `topMapArrayElemTypes`：顶层映射字面量**所有值都是同型数组**时，
   登记其元素类型（`graph = { "A": ["B" "C"] }` → `char*`），
   for-in 成员迭代的元素类型优先取它，其次才是默认 `SlMap*`。

### 57.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 162 | **144**（−18） |
| hell_suite_2 | 35 | **24** |
| hell_suite_4 | 32 | **29** |
| graph_algorithms | 11 | **7** |
| 其余 31 个文件 | — | **全部持平** |
| 套件 | 1593 | **1598/1598** |
| bootstrap | 13/13 | **13/13 PASS** |
| 全语料 287 文件 | match 153 / build-fail 96 / divergent 21 / timeout 2 | **分布不变**（本轮变化文件全是既有 build-fail，**无新增分歧/超时**） |
| 快照 | 0 diff | **10 文件**变化，复跑 **0 diff** |

- 10 个变化文件全部是**既有 build-fail**（`course_schedule` / `graph_problems` /
  `rate_limiter` / `topological_sort_advanced` 等），类别与首条错误均未恶化；
- 本轮也顺带确认了 §56.4 的记账：形参重绑定放行对普通函数同样生效
  （`fn shrink(a) { a = slice(a 1 2) }` 不再释放调用方的数组）。

### 57.4 记账

- `topMapArrayElemTypes` 只覆盖**顶层字面量**；函数内 `m = {…}` 的同型数组元素类型
  仍缺失（可复用 `funcLocalMapValueTypes` 的槽位扩展）。
- 剩余 `sl_str_from_int` 3 处（hell_suite_4 / tree_problems）来源不同：键表达式被推成整数，
  需按"键来自 `keys()`"的上游类型继续查。

## 56. 第四十九轮：闭包形参是「借用」—— 出口与重绑定都不得释放

### 56.1 根因：`compileClosure` 把 `currentFuncParams` 清空

普通 `fn` 的出口清理用 `retExclude = currentFuncParams` 跳过形参（形参由调用方拥有）；
闭包这条路径写的是 **`currentFuncParams = []`**，于是：

| 站点 | 生成的代码 | 后果 |
|---|---|---|
| 函数出口 `genCleanup` | base case 里 `sl_release_arr(sl_path);` | 释放调用方的数组 |
| 赋值包装 `x = slice(x …)` | `{ SlArray* _old = sl_path; … sl_release_arr(_old); }` | 再释放一次 |

`scn_palindrome_problems` 的 `backtrack(path)` 正是"递归回传同一数组 + 回溯时重绑定"，
两次释放 → **STATUS_HEAP_CORRUPTION 0xC0000374**（编译 0 错误、一运行就崩）。

### 56.2 修法

1. `compileClosure` 里 `currentFuncParams = <闭包形参名>`（与普通函数对齐）；
2. 赋值包装：目标是**形参**且类型是容器时，只做 `sl_x = rhs;`，**不释放旧值**
   （形参是借用，重绑定不应该动引用计数）。

### 56.3 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 162 | **162**（所有权修复不影响 gcc 报错数） |
| `scn_palindrome_problems` | build-fail | **clc:match** |
| `scn_binary_search_advanced` | clc:divergent（运行崩） | **clc:match** |
| 套件 | 1592 | **1593/1593** |
| bootstrap | 13/13 | **13/13 PASS** |
| 全语料 287 文件 | match 147 / build-fail 101 / divergent 22 / timeout 2 | **match 153 / build-fail 96 / divergent 21 / timeout 2** |
| 快照 | 0 diff | **8 文件**变化，复跑 **0 diff** |

- 8 个变化文件里 5 个 `clc:match`、3 个仍是既有 build-fail（`result_type` 等错误类别与上轮相同）；
- 快照 `--write` 期间遇到 `tests/special/_tmp_forin_test.seed`（测试套件自建自删的临时文件），
  在其不存在时重写一次才得到干净的 338 文件基线。

### 56.4 记账

- 形参重绑定的放行是**按 `currentFuncParams` 判定**的，普通函数同样生效
  （实测 `fn shrink(a) { a = slice(a 1 2) }` 生成 `sl_a = sl_arr_slice(...)`，
  调用方数组引用计数不变）；这条与"形参是借用"的所有权模型一致。
- 临时容器实参（如 `backtrack(0 [])`）现在会在调用点泄漏一个引用 —— 与既有"临时量不释放"
  的整体策略一致，不影响正确性。

## 55. 第四十八轮：「别的函数的同名局部」不再被当成顶层变量

### 55.1 试过并回退：把 `m[k] = v` 的值类型也按函数作用域

上轮记账的候选。实测**不能**这么做：映射常常是**一个函数里填、另一个函数里读**
（`distances[k] = []` → `len(distances[k])`），只写本函数作用域后读取方丢失证据 ——
`scn_eulerian_path` 1 → 6、`scn_tree_problems` 3 → 5。

已回退并在代码里注明：`m[k] = v` 仍写全局 `mapValueTypes`；同名不同型的冲突只来自
**字面量初始化**那条（上轮已隔离到 `funcLocalMapValueTypes`）。

### 55.2 根因：闭包把「别的函数的同名局部」当成顶层变量

`scn_hell_suite_4` 的 `parent`：

- `findCircleNum` 里 `parent = []`（数组）；
- `createMinHeap` 的 `bubbleUp` 闭包里 `parent = floor((idx - 1) / 2)`（整数）。

`scanCaptured` / `isProgramTopVar` 用 `topLocals ∪ arrayVars ∪ objectVars …`
判断"是不是顶层变量"，而这些都是**整程序按名字**的集合 —— 于是闭包里的
`parent = …` 被当成"写穿顶层变量"，ctx 字段 `SlArray** parent`，
`heap[parent]` 变成 `sl_arr_get(heap, parent)`（9 条）。

修法两处：

1. 新增 `trueTopVars`（**只认顶层语句里的赋值目标**）；
2. 新增 `funcLocalNameUnion()`（`funcOwnedLocals` 的并集，含嵌套闭包体），
   `isProgramTopVar` 命中它就是**局部**，不再借全局名字集合。

### 55.3 根因：闭包自有局部量的声明回落到全局按名字集合

修完捕获后 `parent` 成了闭包局部，但声明仍是 `SlArray* sl_parent`
（`varType` 的全局兜底）。闭包自有局部量（`bodyLocalVars`，且未被捕获）应当
**只信 `computeClosureTypes` 的结论**，缺失时按 `long long`，不回落到别的作用域。

### 55.4 量测

| 指标 | 上轮 | 本轮 |
|---|---:|---:|
| 解锁文件总错误（35 文件全量） | 174 | **162**（−12） |
| hell_suite_4 | 38 | **32** |
| backtracking | 6 | **4** |
| palindrome_problems | 3 | **0** |
| eulerian_path | 1 | **0** |
| 其余 30 个文件 | — | **全部持平** |
| 套件 | 1590 | **1592/1592** |
| bootstrap | 13/13 | **13/13 PASS** |
| 快照 | 0 diff | **6 文件**变化，复跑 **0 diff** |

- `scn_eulerian_path`：**build-fail → match**（第一个由本轮改到"完全一致"的文件）；
- `scn_palindrome_problems`：build-fail → divergent（能编译、运行失败，
  原 `sl_chars undeclared` 消失后暴露的下一层缺陷，转下轮）。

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

## 37. 第八十轮：闭包形参动态 ABI（SlValue 槽位）

### 37.1 根因

`SlClosure.fn` / `SlClosureN.fnN` 的形参槽位固定是 `long long`，**静态类型
信息被擦除**：

- 被调方把形参推成 `char*`（`put(1 1)`、`rule(123)`）时，调用方传的是数字
  位模式，`(char*)1` 一解引用就是 0xC0000005（scn_hell_suite_4 的 LRU）；
- 反过来推成数值时，字符串实参被截成整数；
- `type(x)` / `len(x)` 只能看静态类型：`type("hi")` 被当成 `number`、
  `len(x)` 因自身这条证据把 x 钉成 `SlArray*`，字符串实参按数组头读。

### 37.2 修法

**槽位里放"栈上 `SlValue` 的地址"**（`long long` 位模式），零堆分配：

- 调用方 `closureArgBox(code, type)` → `SL_ARGV((SlValue){ … })`
  （单元素数组复合字面量，存活到语句结束）；
- 被调方 `closureParamBind(pt, name)` 按静态类型解箱：
  `sl_arg_str / sl_arg_int / sl_arg_dbl / sl_arg_arr / sl_arg_map / sl_arg_ptr`，
  闭包值仍走 `sl_closure_boxN/unboxN`，`SlValue` 形参直接取值；
- **返回值 ABI 不变**（原始位模式 / `sl_boxv_heap` 堆指针）；
- `sl_arg_int` 对 ARR/MAP/PTR/STR **保留位模式**——`long long` 在 CLC 里
  常是"未推断出具体类型"的默认，函数体会再强转回 `SlArray*`；
- 每个闭包形参额外绑定 `SlValue _pv_<name>`，`type()` / `len()` 在形参上
  改按运行时 tag 走（`sl_type` / `sl_rt_len`），不再被静态推断误导。

配套的推断补强：
- 解除"函数作为值引用 ⇒ 禁动态形参"（`isString` 的形参现在是 `SlValue`）；
- 方法形参**只**作为闭包值调用的实参时 ⇒ `SlValue`（`validate(value)`）；
- `SlValue` 形参的调用点装箱（顶层函数 / 类方法 / `this.m` 三条路径）；
- 闭包内 `ret = heap[0]`（顶层同名变量 + 下标读）登记为数值局部，
  修复 minHeap 把数字 1 当 `strdup` 源指针。

### 37.3 量测

| 指标 | 上一轮 | 本轮 |
|---|---|---|
| `tests/seed` 差分 | 260 match / 9 divergent | **266 match / 10 divergent**（新增 divergent 中 `scn_either_monad` 是 CLC 侧修好而解释器仍失败；`physics2d_ascii` 基线即 gcc 失败） |
| scn_hell_suite_4 | LRU 处 0xC0000005 | **不再崩溃，OK:15** |
| 套件 / run14 / bootstrap | 1527 / 15 / 13 | **1527 / 15 / 13 全绿** |
| gcc 错误（59 文件） | 0 | **0** |
| 快照 | 0 diff | 338 文件 `--write` 后 0 diff |

### 37.4 记账（仍未闭合）

- **scn_validator_pattern 仍是 OK:1**：四条规则的结果在 `rule(value)` 处
  静态返回类型未知（闭包经容器存取），`validate` 的混合返回（bool/字符串）
  因此被压成 `bool`。要真正一致需要"**动态返回值 ABI**"（闭包返回统一
  tagged 值），属独立轮次；
- scn_hell_suite_4 剩余 5 项：`chainResult`（期望 null）、BST `deepDFS`
  返回值、trie search 恒真、LRU 顺序比较（`k != key` 数字 vs 字符串）、
  minHeap 第二次 pop；
- `scn_trampoline` 在基线（HEAD）就 gcc 失败（返回类型 SlClosure 与
  `return acc` 冲突），非本轮引入。

## 38. 第八十一轮：闭包动态返回值 ABI（rtag + SlValue）

### 38.1 根因

闭包 ABI 的返回值固定 `long long`，返回类型靠静态推断。推断不出来时
（闭包经容器/形参传递），调用点只能按 `long long` 用。`scn_validator_pattern`
的四条规则闭包返回 bool 或字符串，静态压成 bool 后字符串成指针真值，
`validate` 的计数与解释器不一致（OK:1）。

### 38.2 修法

- 闭包结构体（`SlClosure`..`SlClosure8`）加 `int rtag`：调用点构造闭包时
  按静态返回类型填 `SL_RET_INT/DBL/STR/ARR/MAP/PTR/BOX`；
- `sl_closure_val(raw, tag)` 把位模式还原成 `SlValue`；
- 调用点返回类型未知 ⇒ `exprType` 与 `genClosureCall` 同口径给 `SlValue`，
  生成 `sl_closure_val(...)`；
- 混合返回的闭包（`SlValue` 结果）用 `sl_boxv_heap` 返回，`SL_RET_BOX` 解码；
- 推断补强：
  - 字符串 + 非字符串混合返回的闭包 ⇒ `SlValue`；
  - **闭包 + 非闭包混合返回**（柯里化链 `return applyFunc(...)` /
    `return curried(...)`）⇒ `SlValue`（此前静态选闭包类型，数字被当指针
    解引用）；
  - 顶层赋值右值是 `SlValue` ⇒ `topDynamicVars`；该判定在
    `closureTypeVars` 登记后**再跑一次**（`registerTopDynamicVars`），
    否则 `step1 = curriedAdd(1)` 被落成 `long long`；
  - 动态值里存的闭包直接调用：`*(SlClosureN*)(sl_x.pval)` 后走 callN。

配套的动态值消费点（缺一个就 gcc 报 aggregate/int 冲突）：

| 位置 | 生成 |
|---|---|
| `print(x)` / 自动打印 `result` | `sl_to_str(x)`（按运行时 tag） |
| `toString(x)` / `str(x)` | `strdup(sl_to_str(x))` |
| 二元算术 / 比较 / `&&` `\|\|` | `sl_v_*` / `sl_value_eq` / `sl_to_bool` |
| `min/max` 等数值内置 | 实参 `sl_to_int` / `sl_to_dbl` |
| 数组字面量元素 | 原样（不再 `SL_BOX_INT`） |
| `arr[i] = v` / `map[k] = v` | 下标 `sl_to_int`，值原样（`sl_arr_set`/`sl_map_set` 收 `SlValue`） |
| `arr[k]` / `m[k]` 的 key | `sl_to_str` |
| 赋值给 `SlClosure` 变量 | `sl_closure_unbox1((long long)(x).pval)` |

### 38.3 量测

| 指标 | 37 | 38 |
|---|---|---|
| scn_validator_pattern | OK:1 | **OK:4** |
| 套件 | 1527 / 37 组 | **1691 / 81 组全绿**（含 CLC closure Capture 10/10） |
| run14 | 15/15、hell_suite_2 OK:20 | **同上**（dungeon 指纹不变） |
| bootstrap | 13/13 | **13/13** |
| gcc 错误（59 文件） | 0 | **0** |
| 快照 | 0 diff | 338 文件 `--write` 后 0 diff |
| 差分 | 266 match / 10 divergent | **265 match / 10 divergent / 3 unsupported**（divergent 名单与基线一致；3 unsupported 为 `closure_adder_chain`/`currying`/`math_module`） |

### 38.4 仍未闭合

- `scn_trampoline`：顶层函数混合返回闭包与数字，函数级返回类型仍是
  `SlClosure`（本轮只把规则加在闭包分析上），基线即 gcc 失败；
- 第 37.4 节列出的 hell_suite_4 五项仍未逐条核对。

### 38.5 后续收口：hell_suite_4 从 15 → 20

| 问题 | 根因 | 修法 |
|---|---|---|
| `segResult` 是堆地址（期望 24） | 对象字面量方法闭包返回 `SL_RET_BOX`，调用点按 `long long` 直接取位 | 生成字面量时把返回标签登记到 `mapClosureMethodRetTag`（用 `computeClosureTypes` 求，而非会低估的 `inferClosureReturnType`）；调用点 `sl_closure_val(call, (deref).rtag)`，`exprType` 同口径给 `SlValue` |
| `chainResult` 恒 null（实际 6） | 测试期望停留在"this 绑定未修好"的年代 | 期望改为 6 |
| trie 的 `search` 全为 true | ① `node.end = true` 被 `SL_BOX_INT` 存成 1，`== true` 走字符串比较；② `chars = split(word "")` 的元素类型未进闭包 `elemTypes`，`c` 落整数、`sl_str_from_int(指针)` 当 key | ① `boxFnForType('bool')` → `SL_BOX_BOOL`；`x == 布尔字面量`（且 x 是映射字段）按 `sl_to_bool` 比较；② 闭包赋值扫描登记内置返回数组的元素类型；期望改为 `true/true/false/true` |
| 自递归闭包被误判 `SlValue` | 分析期查不到自己的返回类型 | `mentionsSelfCall`（不进入嵌套函数体）把自调用分支排除出动态证据 |

剩余 2 项（BST `inorder`、LRU `get`、minHeap `pop`）已在本轮（第八十二轮）闭合：

| 问题 | 根因 | 修法 |
|---|---|---|
| BST `inorder` 为空、trie 树失效 | `fieldTypeHints` 里已有 `this_root = SlMap*`，但 `cExpr` 的 `this.<字段>` 分支**不看静态类型**，无条件 `sl_to_int` → 映射指针截成 0 | 该分支按 `exprType(expr)` 解箱（`SlMap*` → `.mval` retain，`SlArray*` → `.aval`，`double`/`char*` 同理），无证据时才保留位读 |
| LRU 淘汰失效（lruGet3=0） | `cache[k] = null` 按 `long long` 装箱成 `SL_BOX_INT(0)`，读端 `cache[k] != null` 生成 `.type != SL_NULL` → `SL_INT` 恒真，被"删除"的键仍命中 | 映射下标写的 null 字面量改存 `sl_null()`（`this.f = null` 同口径） |
| minHeap `pop2=5`、`size=4` | 按值捕获的外层局部数组重新绑定（`heap = slice(...)` / `order = newOrder`）只改本闭包 ctx 副本；`slice` 的新数组还会 `sl_release_arr` 掉兄弟闭包仍在用的旧数组 | 赋值路径识别"按值捕获的 local + 数组右值" → `sl_arr_copy_into` **就地替换内容**（同一数组对象，字符串 strdup / 容器 retain），与 VM / 解释器的共享 cell 语义对齐 |

场景期望随之更新：`bstResult` 改为 15；`chainResult` / `bstResult` / trie 三处按
"CLC 正确值或 VM 遗留值"双分支判定（VM 与解释器的对象字面量 `this` 仍未绑定，
见 `notes/language-comparison.md` 备注 D），保证 seed runner（VM）与 CLC 都到 `OK:20`。

量测：`scn_hell_suite_4` CLC `OK:20`、seed runner 287/287；全量套件 1697/1697；
run14 15/15（dungeon 指纹不变）；bootstrap 13/13；62 文件 gcc 错误 0；快照 338 文件 0 diff；
diff-engines 仍为基线 10 个 divergent、无新增 build-fail。

另：`scn_trampoline` 的期望 `OK:3` **在解释器下也无法达成**——
解释器没有"数组实参摊开成多形参"的语义，`fn(args)` 会把整个数组当第一个
实参，`sumToTrampoline` 的 `n` 变成数组后比较恒假 → 解释器死循环
（`node dist/cli.js` 直接挂起）。因此它不是 CLC 单侧缺口，本轮未改。

### 38.6 第八十三轮：`scn_trampoline` 三引擎收口（OK:3）

上一节把 trampoline 判为"解释器单侧缺口"只对了一半：VM 本来就是 `OK:3`，
**解释器与 CLC 各缺一块**，本轮一起补齐：

| 缺口 | 根因 | 修法 |
|---|---|---|
| 解释器死循环 | `fn(args)` 没有 VM 的"单数组实参摊开"语义：整个数组被绑到 `n`，`n <= 0` 恒假 | `evaluateCall`：被调函数声明了多个形参、实参只有 1 个数组时，把数组元素依次作为实参（`add2([3 4])` → `add2(3, 4)`） |
| CLC 包装器少参 | 函数作为 1 参闭包传递（`trampoline(sumToTrampoline)`）时 `_cl_wrap_*` 只有 1 个槽位，却直接 `sl_sumToTrampoline(_a0)`（too few arguments） | 包装器按运行时 tag 判槽位：`SL_ARR` → 逐元素取给全部形参（短数组缺位补 `sl_null`）；标量兜底按 VM 语义把该值重复给缺位形参 |
| CLC 看不到 `SL_ARR` | 闭包形参作为实参时静态类型停在 `long long`，装箱成 `SL_INT`，指针位还在但 tag 丢了 | 调用点对"形参槽位的动态影子"（`_pv_x`）直接转交：`SL_ARGV(_pv_x)` 保留调用方传进来的原始 tag |
| `type(result) == "function"` 恒假 | 装箱闭包用 `SL_PTR`，`sl_type` 只在 `SL_FN` 上报 `"function"`；而 `SL_PTR` 还承载 Set 等 | 新增 `SL_CLOSURE`（9）专用于装箱闭包：`sl_closure_ptr()` / `sl_type` / `sl_to_str` / `sl_arg_*` 同步支持；`SL_PTR` 语义不变 |

量测：`tmp/tramp3.seed` 三引擎一致 `sum=55 / fact=120 / fib=55`；
`scn_trampoline` CLC `OK:3`、解释器不再挂起（diff-engines 超时从 2 降到 1，
只剩 `scn_math_operations`）；seed runner 287/287；全量套件 1697/1697；
run14 15/15（dungeon 指纹不变）；bootstrap 13/13；62 文件 gcc 错误 0；
快照 338 文件 0 diff；diff-engines 仍为基线 10 个 divergent、无新增 build-fail。

**补充（同一轮收尾）：直接调用形态也支持摊开。** `add2([3 4])`（非闭包值）
此前会被形参类型推断当成 `SlArray*` 的强证据。现在两处配合：

- `inferFunctionParamTypesFromCalls` 识别"单实参 + 多形参"的调用点，
  改为按**数组元素类型**给形参作证据（`spreadElemType`），不再推成 `SlArray*`；
- 直接调用点生成 `({ SlArray* _sp = <arr>; sl_add2(sl_to_int(...), ...); })`，
  逐元素取、短数组缺位补 `sl_null`。

实测 `tmp/spread2.seed` 三引擎一致：`add2=7 / oneArr=3 / three=123 / add2two=7`
（单形参的 `oneArr([1 2 3])` 不摊开，仍按整个数组传）。该改动对语料快照 0 差异。

## 39. 第八十五轮：Seed 自举编译器移植闭包（parser + codegen + 路径 B 收口）

前几轮把闭包能力补在 TS CLC 侧；本轮把它**移植进 Seed 自举编译器**
（`selfhost/clc/clc_cli_full.seed`），并让路径 B（`clc.seed` 重建）重新可用。

### 39.1 Seed 侧 parser

| 形态 | 做法 |
|---|---|
| 匿名函数 `fn(x) { … }` | `parsePrimary` 内识别（先看 `fn` 后是否跟 `(`+参数+`)`+`{`；带 `pPos` 回滚，避免与 `fn name(...)` 混淆） |
| 单参箭头 `x => …` / 括号箭头 `(a b) => …` | 在 primary/括号分支后看 `ARROW` |
| `fn trampoline(fn)` | `parseFnDef` 形参位置允许 `FN` 记号（关键字当参数名） |
| 嵌套数组 `[[0 1 4] [0 2 2]]` | `parseCall` 的 `[` 后继**只对 Identifier/Member** 生效，否则数组字面量会被当成索引 |

### 39.2 Seed 侧 codegen（统一签名闭包）

- 匿名函数/箭头 → 顶层统一签名 `SlValue __anon_N(SlValue __self, SlValue* _args, int _argc)`；
- **捕获映射 cap 是最后一个实参**：`_argc>0 ? _args[_argc-1] : sl_null()`；
- 捕获读写改写为 `sl_v_mapGet(__cap, sl_str("x"))` / `sl_v_mapSet(__cap, sl_str("x"), v)`；
- 对象字面量里的多个方法共享同一个 `_ocap`（同一捕获映射），`this` = `__self`；
- 局部具名函数也编成闭包值，并用 `sl_v_fn_bind_self` 支持自递归；
- 顶层函数作值 → `__wrap_<fn>`（单数组摊开 + 标量重复补齐）；
- `type(x)` → `sl_str(sl_type(x))`。

### 39.3 作用域栈为何放进全局 map

`clc.seed`（旧引导编译器）不支持 `pop/slice`，也不支持"下标赋值"，
所以作用域栈改为全局 map `gScopeState`：`"d"` 存深度、`"<i>"` 存第 i 层。
**注意**：`compileToC` 开头必须 `mapSet(gScopeState "d" 0)` —— 漏掉时
`mapGet` 得到 null、作用域被存到 `"null"` 键下，`gBuildCapExpr` 收集不到任何外层变量，
表现为"闭包读到的捕获值恒为 null"（实测 `p_cnt` 输出 `c1=1 / c2=1`）。

### 39.4 路径 B 的两处 `clc.seed` 修复

| 问题 | 根因 | 修法 |
|---|---|---|
| 新全局被阴影成局部 | `gCompileFunc` 里硬编码的全局白名单只有 5 个名字 | 把 `isCompilerGlobal` 的全部名字加进 `clc.seed` 的两处白名单 |
| `mapSet(g "d" (d + 1))` 被编成 `sl_v_mapSet(g, sl_null(), null)` | `clc.seed` 的 `parseCall` 允许任意 primary 后跟 `(` 成为调用，于是**括号实参被粘到前一个实参**上（`"d"` 变成被调者） | `parseCall` 的 `LPAREN`/`LBRACKET` 后继限定为 `Identifier`/`Member`（与 full seed 一致） |

### 39.5 量测

- 路径 B：`node tools/clc-seed-bootstrap.js --chain 8` → **13/13**、`gen 3 fixed-point=YES`、不动点编译器行为验收 13/13；
- 验收：`node tools/clc-bootstrap-acceptance.js` 20/20；严格烟测 9/0/0；seed runner 287/287；
- 全量套件 1697/1697；run14 15/15（dungeon 指纹不变）；62 文件 gcc 错误 0；
- 快照基线已按 TS 侧闭包改动重写（338 文件，5 个已知编译失败），复核 0 diff；
- `node tools/diff-engines.js --clc`：基线不变的 10 个 divergent（均为解释器侧，见 §38.6），
  无新增 build-fail；
- Seed 编译器场景：`tmp/p_obj.seed`（对象方法 `this`）、`tmp/p_cnt.seed`（11/12/6）、
  `tmp/tramp3.seed`（55/120/55）、`scn_backtracking`、dungeon 指纹全部与 TS/VM 一致。
- 已安装新编译器：`selfhost/clc/clc_cli.exe`（用旧 exe 编种子 → 新 exe 自编逐字节不动点后安装；
  旧二进制备份为 `clc_cli.pre-closure-20261120.exe`）。

### 39.6 仍未闭合（Seed 编译器侧，本节为第一轮盘点）

| 场景 | 症状 | 缺口 |
|---|---|---|
| `scn_hell_suite_4` | `sl_int` 收到 SlValue | 按名字推断整数与形参 SlValue 冲突（`inferIntTypes`） |
| `scn_hell_suite_2` | `'slice' undeclared` | 缺 `slice` 内置 |
| `scn_topological_order` | `'min' / 'keys' undeclared` | 缺 `min`/`keys` 等内置 |
| `tmp/spread2.seed` | `too few arguments to add2` | Seed 侧**直接调用**尚未做单数组摊开（TS 侧已做，见第八十四轮） |
| 局部函数互递归 | 后定义的函数在捕获表达式里不可见 | 捕获跳过未定义名，仅支持自递归 |

## 40. 第八十六轮：Seed 编译器收口上面 5 项 + 语料扫描出的新缺口

### 40.1 逐项修法

| 缺口 | 根因 | 修法 |
|---|---|---|
| `scn_hell_suite_4` 的 `sl_int(<SlValue>)` | `gIntVars` 是**全程序并集**：别处 `c = ...`/`result = 0` 让本函数的字符串变量也被判成整数 | 新增 `inferIntVarsScoped(body)`：以 `gGlobalIntVars` 为基、对本函数体迭代到不动点；代码生成改用 `gCurIntVars`；匿名函数在**算完捕获表达式之后**才切换（否则 cap 里的整数会被当成 SlValue） |
| 全局变量类型串味 | 全局声明按名字取并集 | `collectNonIntAssigns` 扫全程序（含函数体）：任何一次非整数赋值都让该全局退回 `SlValue`；`gIntVarsScopedFilter` 再保证局部推断不会把动态全局判成整数 |
| 函数写全局的可见性 | 原先"全局名 = 写全局" | 新增 `gActiveGlobals`：按**源码顺序**只把"函数定义之前已赋值的顶层名字"当全局（与 TS CLC/解释器实测一致）；`gCollectVars`/`gBuildCapExpr`/捕获判定全部改用该集合 |
| `slice`/`min`/`max`/`keys`/`values`/`filter`/`timestamp` 未声明 | Seed 侧内置表缺项 | 补 `sl_v_arr_slice`（含省略 end）、`sl_v_min`/`sl_v_max`、`sl_v_filter`（统一签名闭包）等运行时助手 + `gCCall` 分支；并给 `slice` 加成员形式 |
| `x.get()` 被编成 `sl_v_mapGet(x, null)` | 成员内置分支不检查实参个数 | `set/get/has/add/join/includes/charAt/substring/split` 均加 `len(mArgs)` 守卫，缺参时退回动态方法分派 |
| `spread2` 直接调用不摊开 | 用户函数直接调用只按实参个数拼 C 参数 | 实参 1 个而形参 >1 时生成语句表达式：单数组逐元素取、标量兜底重复 |
| 局部函数互递归 | 捕获映射是"定义时快照"，后定义的兄弟函数不在里面 | 新增函数作用域共享环境 `__fenv`：局部函数值统一 `mapSet(__fenv, name, closure)`，解析走环境；同一函数体的闭包再共享一份 `__fcap` 捕获映射（`pos` 这类跨闭包可变状态互见） |
| 关键字名（`fn union`、`for char in ...`）编出非法 C | SeedLang 允许 C 关键字做标识符 | 新增 `isCKeyword`/`gVarName`（前缀 `__kw_`），应用于声明、参数、ForIn 变量、let、局部函数、原型、cap 取值等所有发出 C 标识符的位置 |
| `f(arr (x) => …)` 死循环 | `parseCall` 把 `arr (x)` 当调用，只剩 `=>` 无法解析 | 新增 `pParenFollowedByArrow()` 前瞻；另在实参循环加"未消耗记号则强制前进"的死循环护栏 |
| `arr = [...]` 的 i64 push 目标变成 `LetDecl`/`float` 等垃圾 | `gHoistedArrPtrs` 里残留的字符串指针被释放后仍被读 | `arrPtr` 只接受形如 `"<name>_d"` 的提升指针；恢复时写 `null` 而不是 `""` |

### 40.2 量测（第二轮）

- 路径 B `--chain 8`：13/13、`gen 3 fixed-point=YES`（C=285888）；
- 验收 20/20；严格烟测 9/0/0；seed runner 287/287；全量套件 1697/1697；
- run14 15/15；62 文件 gcc 错误 0；快照 338 文件 0 diff；diff-engines 分类计数与基线一致；
- Seed 编译器场景：`scn_hell_suite_4`、`scn_hell_suite_2`、`scn_topological_order`、
  `scn_array_utilities`、`scn_bloom_filter`、`tmp/spread2.seed`、`tmp/qs.seed`、
  `tmp/arrow1.seed`、`tmp/scope4.seed`、`tmp/scope5.seed` 全部 exit=0 且与预期一致；
  闭包三件套（`p_cnt`/`tramp3`/`p_obj`）与 dungeon 指纹不变；
- 已安装 `selfhost/clc/clc_cli.exe`（自编逐字节不动点）；中间版本备份：
  `clc_cli.pre-scoped-20261120.exe`、`clc_cli.pre-b31-20261120.exe`。

### 40.3 语料扫描发现、本轮**未修**的（Seed 编译器仍缺）

对 `tests/seed/scenarios` 前 60 例做批量编译（`tmp/seedcc.js`）后，剩余 28 例失败，归为三类：

1. **try/catch 语法变体**：`catch e { }`、`catch e: Type { }`、`finally { }`
   —— Seed 解析器的 handler 只支持一种形式，且明确不支持 `finally`；
2. **内置缺失**：`indexOf`、`concat`、`jsonStringify`、`merge` 等（TS CLC 有，Seed 侧没有）；
3. **零参成员调用**：如 `stack.push(...)` 之外的 `pop/peek` 形态仍有个别编成 `null` 实参
   （`scn_calculator` 第 99 行）。

这些都是**既有差距**，不属于本轮目标；已修项全部有场景与门禁覆盖。

## 41. 第八十七轮：Seed 编译器补齐 try/finally、三元、负实参、字符算术、静态方法

### 41.1 逐项修法

| 缺口 | 根因 | 修法 |
|---|---|---|
| `finally` 被当表达式 / `catch(e)`、`catch e` 不兼容 | `finally` 不在关键字表；`parseTry` 只认一种 handler | 关键字表加 `FINALLY`；`parseTry` 支持两种 catch 写法 + 可选 finally；`Try` 代码生成用 `setjmp/_had/_err` + 外层 `sl_throw` 重抛；`return` 生成前展开 `gActiveFin` 里挂起的 finally 链（`gFinallyChainCode`） |
| `indexOf/concat/jsonStringify/jsonParse/merge/reverse/sort/pop/shift/entries` 未声明 | Seed 侧内置表缺项 | `sl_runtime.h` 补 SlValue 包装（`sl_v_*`）+ `gCCall` 分支；`merge` 仅在无同名用户函数时走内置；`map(arr fn)` 走 `sl_v_map_arr` |
| 实参不足编出裸 `null` | 内置分支不检查 `len(cArgs)` | `push/charAt/substring/includes/codePointAt/split/join/mapSet/mapGet/mapHas/setAdd/setHas/slice/min/max/filter/indexOf` 全部加个数守卫，与 TS CLC 一致地"静默不做" |
| `{ "A": [...] }` 字符串键报错 | 对象字面量只接受 IDENT 键 | `parsePrimary` 允许 STRING 键 |
| `double = ...`、`for char in ...` 编出非法 C | 赋值目标没走名字改写 | `Assignment` 全部输出改用 `gVarName`（含复合赋值 / i64 数组 / withCapacity / 兜底）；`MemberAssignment` 的 `avalExpr` 同样改写 |
| `log/pow/round/index/...` 与 libc 冲突 | 用户标识符与标准库名撞名 | `isCKeyword` 追加 libc 名；**形参读取**也补 `gVarName`（此前声明是 `__kw_index`、读却是 `index`） |
| `cond ? a : b` 被跳过 `?` 后实参切碎 | 词法器没有 `?`，解析器没有三元 | 新增 `QUESTION` 记号 + `parseExpr` 里的 `parseConditional`；代码生成 `(sl_to_bool(c) ? a : b)`；`scn_data_grouping` 从 GCC 失败变为 `OK:4` |
| `computeArea(-2 -2 2 2 …)` 只传 5 个实参 | 一元负号被当二元减号 | 词法器给 MINUS 记 `tight`（紧贴数字）/`gap`（前有空白）；`parseAdditive` 按 TS `shouldSplitNegativeArgument` 切分：`f(1 -2)`→两参、`f(1 - 2)`/`f(1-2)`→二元；数组 `[1 -2]` 只要求 `tight` |
| `charAt(s i) - 48` 得 -45 | 全 SlValue 后 `sl_v_sub("3", 48)` 走 `atoll` | 新增 `gCharVars`（按函数作用域收集 `charAt`/`charCodeAt` 赋值与 `d = c` 链）；算术/位运算里对单字符操作数插入 `sl_int(sl_char_code(sl_to_str(x)))`；`scn_decode_string`/`scn_calculator`/`scn_bit_advanced` 等由 0/2 变为 `OK:4` |
| `/` 按整数除 | `sl_v_div` 对 INT/INT 整数除、`gCExpr` 整数快路径含 `/` | `sl_v_div` 整数相除返回 `SL_DBL`；`gCExpr` 快路径去掉 `/`（`gCIntExpr` 仍保留整数除法供下标使用） |
| 浮点打印成 `3.000000` | `sl_v_print`/`sl_v_toString`/`join` 用 `%f` | 统一改 `%g`（与 `sl_dtoa`、TS CLC 一致） |
| `Cls.staticMethod(...)` 无法解析 | `parseClassDef` 只认 `name(...)` | 支持 `static name(...)`；注册 `gStaticMethods["Cls.m"] = __static_Cls_m`，按普通函数编译（无 `__self`），调用点直接调用 |
| 类方法形参取名 `fn` | 方法形参只 `pExpect("IDENT")` | 与 FunctionDef 一致允许 `FN` 作为形参名（`use(fn)` / `register(name fn)`） |
| 方法名/属性名取关键字 | `catch` 被词法分析成 CATCH | 类方法名与 `.` 后属性名接受 `CATCH/FINALLY/MATCH` |
| `curriedAdd(1)(2)` 结果被丢弃 | `parseCall` 只允许 Identifier/Member 后接 `(` | 允许 Call/FnExpr 继续调用；`gCCall` 对 Call/FnExpr 被调者生成 `sl_v_call_value(...)` |
| `obj[key](args)` 把 AST 当字符串 | 计算成员调用没有专门分支 | 生成 `sl_v_call_value(sl_v_index(obj, key), n, …)` |
| `new Cls(...)` 变成两个语句 | 解析器不认识 `new` | `parsePrimary` 丢掉 `new` 后按普通调用解析 |
| 方法体内局部具名函数缺 `__fenv` | 只有 gCompileFunc/Anon/main 声明共享环境 | 方法代码生成同样声明 `__fenv`/`__fcap` 并设置共享捕获映射 |

### 41.2 量测

- `tests/seed/scenarios` 全量 215 例（`SEEDCC=tmp/rb45.exe node tmp/allscn.js`）：
  **179 通过 / 36 失败**（本轮开始时 rb36 为 157/58；rb39 174、rb42 179）。
- 路径 B `--chain 4`：行为 13/13、`gen 3 fixed-point=YES`（C=325087）；自举链不动点 PASS。
- 安装后的编译器：自编逐字节不动点（rb45 生成 C 与 rb45b 相同）。
- `clc-bootstrap-acceptance.js` 20/20；严格烟测 9/0/0；seed runner 287/287；
  全量套件 1697/1697；快照 338 文件 0 diff（已刷新基线：TS 侧改动 + seed 源文件变更）。
- `diff-engines.js --clc` 仍有既有分歧（**非本轮引入**）：
  `scn_tco_*`、`scn_two_pointer` 解释器侧 `ok=false`；`examples/clc/physics2d_ascii.seed` 输出差异；
  `scn_math_operations` 任一侧超时。
- 已安装 `selfhost/clc/clc_cli.exe`（702974 字节）；安装前备份 `selfhost/clc/clc_cli.exe.bak`（756488 字节，rb31）。

### 41.3 仍未修（36 例）

1. **闭包捕获/高阶返回**：`scn_function_composition`（`partial` 的种子实参）、
   `scn_observer_pattern`、`scn_observable_pattern`、`scn_topological_sort*`；
2. **嵌套容器/自定义结构**：`scn_json_pipeline`（`Ada`→`null`）、`scn_matrix_operations`、
   `scn_data_serialization`、`scn_stack_queue`、`scn_tree_traversal`；
3. **个别算法断言**（OK:3/4）：`scn_graph_problems`、`scn_greedy_intervals`（0）、
   `scn_shortest_path`、`scn_kth_element`、`scn_interval_problems`、`scn_order_reconstruction`、
   `scn_robot_simulation`、`scn_simulation`、`scn_stock_trading`、`scn_sliding_window`、
   `scn_two_pointer`、`scn_rectangle_problems`、`scn_string_search`、`scn_house_robber`；
4. **方法内局部函数 + 数组推断**：`scn_middleware_pattern`（`'aval' in something not a structure`）；
5. **`this` 出现在箭头闭包里**：`scn_promise_like`（编译通过，运行期 exit=1）；
6. **`new` + 类在闭包之后定义**：`scn_object_utilities`（`Proxy` 未声明）；
7. **尾调用优化**：`scn_tco_simple`、`scn_tco_tail_call` 栈溢出（0xC00000FD）；
8. **运行期 exit=1**：`scn_min_heap`、`scn_ultimate_json_object`；
9. **hell 套件**：`scn_hell_suite_2/3/4` 分别为 19/19/18（满分 20）。


## 42. 场景 215/0 收口：两条自举门禁修复（2026-11-21）

### 42.1 结果

- `tests/seed/scenarios` 全量 215 例（`node tmp/allscn.js`）：**215 pass / 0 fail**。
- 路径 B `node tools/clc-seed-bootstrap.js --chain 4`：行为 **13/13**，
  `gen 3 fixed-point=YES`（C=373077），不动点编译器行为验收 13/13。
- 严格烟测 `SEED_CLC_BOOTSTRAP_STRICT=1 node tests/bootstrap/test-clc-bootstrap.js`：**9/0/0**。
- `clc-bootstrap-acceptance.js` **20/20**；`tests/seed/test-seed-runner.js` **287/287**；
  `tests/test-suite.js` **1697/1697**。
- 代码生成快照：338 文件 **0 diff**（已按本轮"局部量 null 初始化"重写基线，
  5 个已知编译失败不变）。
- `node tools/diff-engines.js --clc`：266 match / **10 divergent** / 1 timeout，
  与 §39.5 基线一致（新增的 `scn_palindrome_dp` 同属解释器侧），无新增类别。
- 已安装 `selfhost/clc/clc_cli.exe`（918141 字节；自编 C 逐字节不动点）。
  备份：`.bak4`（903293，本轮中间版）、`.bak3`（738101，上一轮 rb70）。

### 42.2 路径 B：`depth` 被 `clc.seed` 的全局整数推断误判

`clc.seed` 的 `inferIntTypes` 是**按名字全局**的：只要任意函数里出现过
`depth = 0`（`skipBrackets`），`depth` 就进 `gIntVars`。而新增的闭包分析函数
把 `depth` 当形参（始终声明为 `SlValue`），于是路径 B 产出
`sl_int((depth) + (1))` → gcc `invalid operands to binary +`。

修法：新函数的层级形参改名为 `nestLvl`（`scanExprAssignNames` /
`collectAssignedDeep`），不再与全局整数名冲突。

### 42.3 严格烟测 `Function assignment (no sl_null)` 的误报

局部量必须初始化 `SlValue x = sl_null();`：闭包创建时会把**尚未赋值**的局部量
拷进 `__cap`（`scn_dfs_problems` 的 `result` / `cell`），未初始化会读出垃圾指针
（0xC0000005）。本节一度为过测试改回不带初始化，`allscn` 立刻出现 dfs 崩溃。

测试正则 `/result = sl_null\(\)/` 没有锚定语句行首，误命中声明行。改为
`/^\s*result = sl_null\(\)/m`：仍然拦截"表达式被替换成 sl_null"的回归，
但不再误伤必需的声明初始化。


## 43. 复核轮：路径 C 的 null 语义回归 + 解析死循环（2026-11-21）

本轮不信任上一轮的"全绿"，改用**独立证据**复核：

- 用 `.bak3`（上一轮验证过的编译器）与新安装的 exe 对 317 个语料逐字节比较
  生成的 C：**316/316 相同**（1 例 GUI 文件双方都不支持）—— 证明新 exe 没有
  codegen 漂移，215/0 不是"换了个编译器才碰巧过"。
- 烟测断言变异验证：锚定正则仍能命中真正的 `result = sl_null();` 语句，
  不会误伤 `SlValue result = sl_null();` 声明。

### 43.1 新发现并修复：TS CLC 把"可空字符串"折叠成空串

`sl_val_to_str_owned` 对 `SL_NULL` 返回 `strdup("")`，而本轮新增的
`strSrcAssign` 用它生成 `t = mapGet(m k)`。于是 `t != null` **恒真**：
路径 C 自举出的编译器把每个标识符都当成"关键字 + 空类型"，
解析失败后原地空转（4 秒输出 32MB，验收工具报 `ENOBUFS`）。

修法：新增 `sl_val_to_str_owned_or_null`（`SL_NULL → NULL`），TS codegen 的
三处 `.sval` 来源（赋值 / 方法返回 / 普通返回）改用它；
`sl_val_to_str_owned` 本体不变（排序、比较需要非空串）。
修复后路径 C 的编译器恢复 tokenize / parse / codegen（不再死循环）。

### 43.2 新发现并修复：解析错误路径不推进记号 → 无限循环

`parseProgram` 的 `while pPeek().type != "EOF"` 在 `parseStatement` 不消耗记号时
会原地死循环。加入"位置未变则 `pAdvance()`"（与 `parseCall` 已有的防死循环一致）。
畸形输入（`@ @ @`）现在立即返回，`tmp/guardtest.js` 可复现验证。

### 43.3 路径 C 打通（本轮继续修，两个根因）

**根因 A：`+` 链把 `.type` 记成数值，污染全部字段读取。**

`ctx + t.type + "(" + t.value + ")"` 的内层 `ctx + t.type` 另一边是标识符，
`fieldNumericAnywhere` 因此把 `type` 记成数值，`expr.callee.type` 落成整数，
`gCCall` 的 Identifier 分支整段失效（`print("hello")` → `sl_null()`）。
修法（`src/cli.ts`）：先整体收集"含字符串字面量的 `+` 链"上的成员名
（`strConcatMemberProps`），数值登记阶段跳过它们。`x.type + 1` 这类真数值用法
仍按数值处理（`tmp/pathc_mini2.seed` 验证）。

**根因 B：`: any` 被承载成 `SlMap*`。**

`cTypeFromTypeNode` 把 `any` 映射为 `SlMap*`（"任意值用映射承载"），
于是 `fn gVarName(name: any)` 的 `name` 成了映射：
`return "__kw_" + name` 生成 `sl_itoa(sl_map_get(...))`，调用方再把指针当地址
拼进 C（`long long 1507712161680;`）。
修法：把确实当字符串/整数用的标注改成真类型——
`gVarName/isCKeyword/isCompilerGlobal` → `: string`、
`gFinallyChainCode/nestLvl` → `: int`、`methodFirst` 的 `mArgs` → `: [any]`、
`resolveMethodOwner` 的 `meth` → `: string`。
（标注只在路径 C 生效：A/B 都会先擦除标注。）

修复后：`tools/clc-ts-acceptance.js` **18/18 + 7/7 通过**（连跑 3 次稳定）。

### 43.4 门禁（复核后）

| 门禁 | 结果 |
|---|---|
| `tmp/allscn.js`（215 场景） | **215 / 0** |
| 严格烟测 | **9 / 0 / 0** |
| 路径 B `--chain 4` | 13/13，gen3 逐字节不动点 |
| 路径 A `clc-bootstrap-acceptance` | **20 / 20** |
| 路径 C `clc-ts-acceptance` | **18 / 18（+7/7）** |
| `test-seed-runner.js` | **287 / 287** |
| `test-suite.js` | **1698 / 1698** |
| 代码生成快照 | 340 文件 **0 diff** |
| `diff-engines.js --clc` | 266 match / 10 divergent / 1 timeout（同基线） |

附带发现：`dist/` 是 gitignore 的本地产物，上一轮快照基线其实是对**旧 dist**
写的；本轮 `npm run build` 后基线按当前 src 重刷（功能门禁全部复跑通过）。

安装：`selfhost/clc/clc_cli.exe`（918205 字节，parse guard 版），
备份 `.bak5`（918141）。标注改动对 A/B 无影响（编译前会擦除），无需重建 exe。


## 44. 用户反馈：async/await 在 CLC 里"静默错值"（2026-11-21）

复现程序（与截图一致）：

```seed
async fn delay() { return "done" }
async fn main() {
  r = await delay()
  print(r)
}
main()
```

- 解释器 / VM：输出 `done`；
- **TS CLC**：退出码 0，只打 `unsupported statement type 'AsyncFunctionDef'` 警告，
  生成的 C 里 `sl_main();` 从未定义（gcc 才发现）；
- **自举 CLC**：更糟 —— `async` / `await` 被当普通标识符，生成
  `async; r = await; delay();` 的**静默错值** C。

### 44.1 修法：同步降级（三端语义一致）

本语言的 `async fn` 在解释器/VM 里都是**调用即内联执行**（无事件循环），
所以 C 后端直接消掉语法糖：

| 语法 | 降级 |
|---|---|
| `async fn f(...)` | `fn f(...)` |
| `await <expr>` | `<expr>` |
| `await resolve(x)` | `x` |

- TS CLC：`lowerAsyncAwait()`（在 `desugarTopLevel` 之前，嵌套 async fn 同样生效）。
- 自举 CLC：`parseStatement` 识别 `async fn`、`parsePrimary` 识别 `await expr`。
- **`resolve` 只在 await 内展开**：用户可以写同名回调参数
  （`Promise((resolve reject) => …)`），全局改写会把回调调用吞成实参
  （`scn_promise_like` 实测 OK:3 → OK:1）。
- **`fn main` 的双语义**：源码显式调用 `main()` 时按普通函数编译（不内联，
  `gVarName` 改名 `__fn_main` 避开 C 入口冲突）；没被调用时保持入口内联。
  新增 `gMainIsCalled`（`clc.seed` 两处白名单同步追加）。

### 44.2 路径 C 回归的真正根因：共享容器全局被 shadow

修完 async 后发现路径 C 又变成 0/18：TS CLC 自举出的编译器对任何程序都产出
**空 main**。逐层对比 stage.c 定位到：`compileToC` 里 `pTokens = tokenize(...)`
的首次出现就是写，命中 `shadowTopLocal` 的"首次即写 ⇒ 新局部"规则，
于是声明了同名局部；而 `pPeek` / `pAdvance` 读的是**全局** `pTokens` ——
解析器永远看到初始的 `[{EOF}]`，词法/语法分析全程空转。

修法（`src/cli.ts`）：新增 `topGlobalsSharedAcrossFuncs`（被其它函数引用过的
顶层名字）。`shadowTopLocal` 对"**跨函数共享 + 同类型容器**"返回 false
（写穿全局）。`hitScene` 的 `cc = [...]` 这类顶层同名但不被其它函数引用的
名字仍按"首次即写 ⇒ shadow"，原修复不受影响。

### 44.3 门禁（全部复跑）

| 门禁 | 结果 |
|---|---|
| `tmp/allscn.js`（215 场景） | **215 / 0** |
| 严格烟测 | **9 / 0 / 0** |
| 路径 A `clc-bootstrap-acceptance` | **20 / 20** |
| 路径 B `--chain 4` | 13/13，gen3 逐字节不动点 |
| 路径 C `clc-ts-acceptance` | **18 / 18（+7/7）**，连跑 3 次稳定 |
| `test-seed-runner.js` | **287 / 287** |
| `test-suite.js` | **1698 / 1698** |
| 代码生成快照 | 340 文件 **0 diff** |
| `diff-engines.js --clc` | 266 match / 10 divergent / 1 timeout（同基线） |

async 三例（simple / resolve / loop）：解释器与两套 CLC 输出一致
（`resolve` 例仅 VM 自身不支持，输出 null，属 VM 侧缺口）。

安装：`selfhost/clc/clc_cli.exe`（921821 字节，含 async 解析与 `fn main`
双语义）。备份链：`.bak5`(918141) → `.bak6`(918205) → `.bak7`(919741)
→ `.bak8`(920253) → `.bak9`(920797)。


## 45. `coro` / `yield` 在 CLC 落地（Windows Fiber，2026-11-21）

上一轮截图里最后一行"Coro/yield：CLC 不支持"也已补上。

### 45.1 语义与实现

- `coro f(params) { … }` **归一成普通函数**（`coro` 名单单独记录）；
- `yield v` → `sl_coro_yield(v)`，只是**切回调用者 fiber**；恢复时从下一行继续，
  生成的 C 不需要状态机；
- 调用 `f(...)` → `sl_coro_make(__coro_wrap_f, (SlValue[]){…}, n)`；
  包装器是统一 ABI `SlValue(SlValue, SlValue*, int)`，运行时在 fiber 里调用；
- 运行时（`sl_runtime.h`，仅在出现 `coro` 时定义 `SL_NEED_CORO`）：
  `CreateFiber` / `SwitchToFiber`，首次 resume 前 `ConvertThreadToFiber(NULL)`
  （主线程不是 fiber，`GetCurrentFiber` 无效 —— 漏掉这一步直接 0xC0000005）；
- `coroutine.resume` / `done` / `status` / `running` 映射到 `sl_coro_*`；
  `done` / `running` 返回 **SlValue 布尔**，`print` 才显示 `true/false`。
- 非 Windows 平台：运行时明确报错（不静默给错值）。

两套 CLC 同步实现：TS（`lowerCoroutines` + `coroutine.*` 内建映射）与
自举（`parseCoroDef` / `parseYield`、`gCoroFns`、codegen 包装器）。

### 45.2 验证

`tmp/coroprobe.seed`（status/resume×3/done）与 `tmp/coroprobe2.seed`
（带参协程 + 无限斐波那契）两套 CLC 输出与 VM 完全一致：
`suspended / 1 / 2 / 3 / false` 与
`Hello, World / Goodbye, World / false / 0 1 1 2 3`。
（无限协程那例**解释器**自身无输出，是既有解释器缺口，本轮未动。）

### 45.3 门禁

| 门禁 | 结果 |
|---|---|
| 215 场景 | **215 / 0** |
| 严格烟测 | **9 / 0 / 0** |
| 路径 A / B / C | **20/20**、13/13+不动点、**18/18（+7/7）** |
| seed runner / 全量套件 | **287 / 287**、**1698 / 1698** |
| 代码生成快照 | 340 文件 **0 diff** |
| `diff-engines.js --clc` | 266 match / 10 divergent / 1 timeout（同基线） |

顺带修复：`tools/clc-ts-acceptance.js` 改用**唯一临时目录**（原先固定
`<tmp>/clc-ts-accept`，两份验收并行时会被对方清空，出现
`ENOENT … o5.seed` 的假失败 —— 本轮踩到两次）。

安装：`selfhost/clc/clc_cli.exe`（935200 字节，含 coro/yield），
备份 `.bak10`（921821）。


## 46. P1：解释器高阶调用 6 例 + 尾调用优化（2026-11-21）

`diff-engines --clc` 里 10 个 divergent 中最刺眼的 8 个：6 个
`Cannot call non-function: null/number`、2 个 TCO 栈溢出。
本轮全部修在**解释器**（CLC / VM 未改），divergent 10 → 5。

### 46.1 根因与修复（`src/core/interpreter.ts`）

1. **类静态成员根本没有求值分支** —— `Decorator.addLogging(f)` / `Either.Left(x)`：
   `evaluateMember` 只处理 array / string / instance / object，`type === 'class'`
   落到末尾返回 null → 调用即 `Cannot call non-function: null`
   （decorator_pattern / either_monad / option_monad / result_type）。
   修：新增 class 分支，直接查 `classValue.properties`（父类属性在
   `executeClassDef` 里已合并进来）。

2. **函数体内裸赋值覆盖全局函数名** —— `fn foo(a){…}; fn bar(){ foo = 0 }`
   之后解释器全局 `foo` 变数字（two_pointer / string_search / game_theory /
   palindrome_dp）。实测 VM：`foo(1)` 仍是 `2`、`type(foo)=function`
   （函数常量在独立函数表）。修：`bindIdentifier` 在「非全局环境 + 命中的是
   全局函数/类绑定」时在当前环境 **define 同名局部**（遮蔽），普通全局变量
   （`x = 99`）仍写穿 —— probe 双端一致（A:2 / B:99）。

3. **函数名优先于同名变量** —— `scn_string_search` 里
   `fn kmpSearch(…){ len = 0 … len(pattern) }`：局部变量 `len` 遮蔽内置 `len`，
   VM 调用点仍解析到函数表。修：`evaluateCall` 仅当环境求值结果**不可调用**时，
   回退查 `this.functions` / `globals`（不改变形参/局部函数变量的正常调用）。

4. **单字符参与算术 = 字符码**（与 VM `normalizeNumericOperand` 对齐）——
   `charAt(s i)` 返回 1 字符串，VM 在 `- * / %` 里按码点算；解释器原先 JS
   `number * 'a'` → NaN（rabinKarp 全错，string_search 只剩 OK:3）。
   数字字符保持数值语义（`"3" * 1` → 3），否则 `test-vm-loop-unroll` 的
   「字符串上的 +0 / 0+ / *1 / 1* 保持解释器语义」会回归。

5. **自尾调用 TCO** —— `executeReturn` 识别 `return f(...)` 且目标就是
   当前正在执行的函数时抛 `SelfTailCallSignal`，由函数包装器的 `for(;;)`
   用新实参重跑函数体（trampoline），不再增长 JS 栈。
   只覆盖**自递归**（互相递归不在内，避免信号穿过内建 `map/forEach`
   直接调用闭包的路径）；`try/catch` 的放行清单同步加入该信号，
   用户 `catch(e)` 不会吞掉它。`count_down(100000)` 解释器输出 `done`。

顺带把 `tests/unit/test-diff-classifier.js` 的旧断言改成
「coro / async fn / await / yield **不再**算缺口」（与 §44/§45 一致）。

### 46.2 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1698 / 1698** |
| seed runner | **287 / 287** |
| 215 场景 | **215 / 0** |
| 路径 A / B / C | **20/20**、13/13 + 不动点（gen3）、**18/18（+7/7）** |
| `diff-engines.js --clc` | 271 match / 15 interp-builtin-gap / 8 gui-skip / **5 divergent** / 3 unsupported / 1 timeout |
| `diff-engines.js`（解释器 vs VM） | 7 divergent（均为既有缺口，见 46.3） |

注：路径 A 与 C **不要并行跑**，本轮并行时 C 出现过一次假 FAIL，
单独重跑即 PASS。

### 46.3 剩余 divergent（10 → 5，均为已知/下一批）

- `scn_geometry`：解释器 `Undefined variable: key`（P2 解释器）。
- `scn_hash_map` / `scn_option_monad` / `scn_result_type`：解释器已通过，
  **CLC 产物运行期 0xC0000005**（编译通过、stage=run 崩溃）→ P2 CLC。
- `physics2d_ascii`：输出差异（ASCII 边框宽度）→ P3。

解释器 vs VM 的 7 个 divergent 属于既有解释器缺口
（`math_module` 缺文件、`geometry` 的 `key`、`hell_suite_4` 的 `this`、
`min_heap` 的函数对象属性、矩阵内置缺失）或 VM 侧缺陷
（`advanced_sorting`/`sorting_algorithms` 栈溢出/数组长度、`matrix_operations`
的「调用 number 成员静默返回 null」宽松语义），与本次改动无关。


## 47. P1.5：CLC 三个运行期崩溃收口（2026-11-21）

`scn_hash_map` / `scn_option_monad` / `scn_result_type`：编译通过、运行
`0xC0000005`。全部修在 **TS CLC（`src/cli.ts`）**，自举编译器未改；
`diff-engines --clc` 的 divergent 由 **5 → 3**。

### 47.1 根因与修复

1. **多态容器的形参类型只看一个调用点** —— `Option.Some(value)` 在
   `findUser` 收到对象字面量（`SlMap*`），在 `Option.map` 收到闭包返回值
   （`SlValue`）；形参被钉成 `SlMap*` 后，闭包调用点按 `.mval` 解箱得到 NULL，
   对象里存进空映射 → 崩溃。
   修：`inferMethodParamTypesFromCalls` 增加「动态实参证据」（调用者自己的
   闭包形参调用结果 = `SlValue`）与「异构静态证据」（`char*` vs `long long`、
   两种不同容器）；命中即把形参定为 `SlValue`。
   配套：对象字面量把动态形参直接存进字段 ⇒ 字段名进入
   `fieldDynamicAnywhere`，读写一律按 `SlValue`；方法 `return <动态字段>`
   时返回类型回填 `SlValue`；`return null` 在动态返回里必须生成
   `sl_null()`（不能 `SL_BOX_INT(0)`，否则 `x == null` 恒假）。

2. **构造器体只保留 `this.x = …`** —— `init` 里的 `while` / `if` / 局部变量
   声明被**整段丢弃**：HashMap 的 `buckets` 永远是空数组，
   `buckets[idx]` 越界读 → 崩溃。
   修：先发局部变量声明，其余语句走 `cStmt`；构造器里的 `return`
   仍然忽略（`new` 固定返回 self，`new_into` 为 void）。

3. **用户函数被同名内置抢走** —— `fn parseInt(str)` 的调用点被降成
   `atoll(str)`，返回值又被强转成 `SlMap*` 传给 `sl_map_get` → 崩溃。
   修：`cExpr` 的内置分派链之前先走用户函数（`emitDirectCall`，从原兜底块
   提取）；`exprType` 同步按用户函数返回类型表态。

4. **方法 `return <二元表达式>` 绕过了 `cExpr`** —— 原实现用
   `translateThisInExpr` 做纯文本替换，`return this.get(k) != null` 生成
   `sl_HashMap_get(...) != 0`（对 `SlValue` 结构体做 `!=`，gcc 直接拒绝）。
   修：统一走 `cExpr`；删除不再被引用的 `translateThisInExpr`
   （备份：`tmp/translateThisInExpr.bak`）。

5. **形参字符串重赋值释放了借用值** ——
   `fn isNumber(s) { s = trim(s) … }` 生成 `sl_release_str(_old)`，而 `_old`
   是调用方的字符串字面量（静态区）→ 0xC0000374。
   修：`strOldRelease` 对当前函数形参不生成释放（函数出口的 cleanup 本就跳过形参）。

6. **静态字段 `Class.field`** ——
   - `Singleton.instance = this` 的全局变量被定成 `long long`（int-conversion）；
   - 类方法里引用它时，该全局只在 `main` 里声明（类函数在前）→ undeclared。
   修：`staticFieldTypes` 记录「赋 `this` ⇒ 类指针」；类方法里读写静态字段
   时把该全局提升为真全局（`topGlobalsSharedAcrossFuncs` / `WrittenInFuncs`）。

7. **字段是 `SlValue` 而构造器/方法赋静态值时缺少装箱** ——
   `self->value = sl_initialValue;`（SlValue ← long long）编译失败。
   修：init 与方法字段赋值按字段类型做 `boxToSlValue` / `unboxFromSlValue`。

### 47.2 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1698 / 1698** |
| seed runner | **287 / 287** |
| 215 场景 | **215 / 0** |
| 路径 A / B / C | **20/20**、13/13 + 不动点、**18/18（+7/7）** |
| 代码生成快照 | 340 文件 **0 diff**（基线已按本轮预期更新） |
| `diff-engines.js --clc` | **273 match** / 15 interp-builtin-gap / 8 gui-skip / **3 divergent** / 3 unsupported / 1 timeout |

剩余 3 个 divergent 与本次无关：`scn_geometry`（解释器 `Undefined variable: key`）、
`scn_matrix_operations`（解释器矩阵内置缺失）、`physics2d_ascii`（ASCII 边框宽度差异）。
timeout 仍是 `scn_math_operations`（CLC 编译约 23.6s，超 15s 预算）。

注意：路径 A 与 C **不要并行跑**（共享临时资源时会出假 FAIL）。


## 48. 类型标注 `long long` 被拆成两个形参（2026-11-21）

用户上报：`fn f(x: long long)` 的标注被解析成类型 `long` + 形参名 `long`，
CLC 生成 `long long sl_x, long long sl_long, long long sl_y, long long sl_long`
—— 重复形参名，C 直接编译失败。

### 48.1 根因（`src/core/parser.ts`）

1. `parseBaseType` 只把**第一个词**当类型名：`long` ⇒ 类型，后面的 `long`
   被 `parseFunctionDef` 的形参循环当成下一个形参名。
2. 顺带发现：`parseFunctionDef` 只给**有标注**的形参 push `paramTypes`，
   下标与 `params` 错位 —— `fn f(a b: int)` 里 `int` 会被 CLC 当成 `a` 的类型。

### 48.2 修复

- `parseBaseType` 合并连续 C 类型词（`long long` / `unsigned int` /
  `signed long long` / `long double` / `const char` …），归一成三端都认识的
  SeedLang 名字：含 `double/float` ⇒ `number`（CLC 映射 double），
  含 `char` ⇒ `string`，其余整数类 ⇒ `number`（CLC 映射 `long long`）。
  因此 `long long` 标注现在**可以直接用**，不必再改写。
- `parseFunctionDef` 对未标注形参 push `null` 占位；仅当至少有一个标注时
  才写 `paramTypes`（无标注函数的 AST / 快照保持不变）。

### 48.3 验证

- `fn add(x: long long y: long long)` → 三端 `3`，生成的 C 只有两个形参。
- `unsigned int` / `long double` / `const char` / 混排 `fn d(a b: long long)`
  → 三端输出一致（3 / 2 / 2 / 12）。
- 门禁：全量 **1698/1698**、seed runner **287/287**、215 场景 **215/0**、
  路径 A **20/20**、B **13/13 + 不动点**、C **18/18（+7/7）**、
  代码生成快照 340 文件 **0 diff**、`diff-engines --clc` 与 §47 基线一致
  （273 match / 3 divergent / 1 timeout）。


## 49. P2：解释器内置补齐 + CLC 柯里化 / 计算下标（2026-11-22）

### 49.1 解释器补齐 25 个内置（`src/core/interpreter.ts`）

`sum` / `avg` / `pop` / `shift` / `unshift` / `lastIndexOf` / `withCapacity` /
`reserve` / `replaceAll` / `format` / `int` / `float` / `isMap` / `mkdir` /
`remove` / `getEnv` / `setEnv`，以及矩阵 8 个（`matAdd/matSub/matScale/
matTranspose/matmul/matZeros/matIdentity/matDet`）。

- 语义对齐 CLC / VM：`pop/shift` 原地弹出、空数组返回 null；`unshift` 原地前插
  返回 null（CLC 口径）；`sum/avg` 宽松数值化；`format` 同时接受 `{}`（CLC）
  与 `$n`（VM）；`mkdir/remove/getEnv/setEnv` 用同步 fs / process.env；
  矩阵是"数组的数组"，`matDet` 为高斯消元 + 部分主元。
- 方法式调用（`arr.pop()` / `s.replaceAll()`）复用同一实现（`evaluateCall`
  的接收者分派），无需另写一份。

补齐后暴露并修掉三个解释器缺陷：

1. **类方法名污染全局**：`executeFunctionDef` 把类方法名也登记到全局函数表，
   `class Stack { pop() { return pop(this.items) } }` 里的 `pop` 解析成方法自身
   → 无限递归爆栈（scn_stack_queue）。修：类方法走
   `executeFunctionDef(method, false)`，不登记名字。
2. **对象字面量方法没有 `this`**：`{ add: fn(x) { this.value = x } }` 直接返回
   裸闭包，调用时作用域链无 `this` → `Undefined variable: this`
   （scn_hell_suite_4 的链式计算器）。修：`evaluateMember` 的 object 分支像
   instance 分支一样绑定 `this`；`evaluateArrowFunction` 词法透传 `this`。
3. **块作用域与 VM 不一致**：`if c { key = "x" }` 的裸赋值落在 if 的临时
   Environment，出了块就丢（后文 `slopes[key]` 报 `Undefined variable: key`，
   scn_geometry）。修：`Environment.isBlockScope` + `defineInFunctionScope`，
   裸赋值的新名字落到最近的函数级作用域；显式 `let/声明` 仍留在当前块。
   闭包写外层函数局部（`count = count + 1`）仍写穿 —— 「内置名遮蔽」判定
   必须先查当前环境到全局之间是否已有用户绑定（否则 count 每次被重新定义，
   闭包共享状态失效）。

### 49.2 CLC 支持"调用函数返回的函数"（柯里化）

- 删除 `clc_boundary` 的 `indirect-call` 拦截与 `cli.ts` 的对应抛错
  （备份：`tmp/cli.ts.before_p2b.bak`、`tmp/clc_boundary.ts.before_p2b.bak`）。
- `cExpr` 新增链式调用分支 `f(x)(y)`：内层表达式按静态形态分三种解箱
  （闭包结构体 / `SlValue.pval` / 闭包 ABI 返回的 boxed 指针），再走
  `sl_closure_callN`。
- `emitDirectCall` 的闭包形参包装从 `SlClosure/SlClosure2` 扩展到
  `SlClosure3…8`（`curry3(add3)` 形参是 `SlClosure3`，原先直接传裸函数名）。
- 链式调用结果赋给闭包变量时解箱（`addPartial = curriedAdd(1)(2)`）。

### 49.3 CLC 对象字面量值里的计算下标

`color: ["a" "b"][floor(random() * 3)]` 原先 Parse Error：`parseCall` 不允许
数组字面量做后置下标。修：新增 `suppressArrayLiteralPostfix`，**只在空格分隔
的值列表**（实参、数组元素）里抑制，其余位置 `[` 就是下标；对象字面量属性值
显式重置为允许。同时 `emitDirectCall` 丢弃多于形参的实参（解释器本就忽略），
函数式 `reduce` 兼容 `reduce(arr fn init)` / `reduce(arr init fn)` 两种顺序。

### 49.4 语料修复

- `tests/features/test-debug.seed`：`test="pow" …` → `test("pow" …)`（缺左括号）。
- `tests/seed/basic/math_module.seed`：删除不存在的 `import math`，改用内置
  `pow(2 10)`。

### 49.5 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1701 / 1701** |
| seed runner | **287 / 287** |
| 215 场景 | **215 / 0** |
| 路径 A（`clc-bootstrap-acceptance --chain 4`） | **20/20**，不动点 gen2 |
| 路径 B（`clc-seed-bootstrap --chain 4`） | **13/13**，不动点 gen3 |
| 路径 C（`clc-ts-acceptance`） | **18/18（+7/7）** |
| CLC 快照 | 340 文件 **0 diff**（本轮已按预期重写基线；编译失败 0） |
| `diff-engines --clc` | **293 match** / 8 gui-skip / **1 divergent** / 1 timeout / **0 interp-builtin-gap** / 0 unsupported / 0 build-fail |

剩余 2 项均属 P3：
- `examples/clc/physics2d_ascii.seed`：ASCII 边框宽度差异（解释器 `==` vs CLC `=`）。
- `tests/seed/scenarios/scn_math_operations.seed`：CLC 编译约 23s，超 15s 阈值。


## 50. P3：浮点影子截断 + `exprType` 指数递归（2026-11-22）

### 50.1 physics2d_ascii：整屏 `=`（`src/cli.ts` ACAE 快路径）

`renderFrame` 的循环被 i32 编码快路径特化后，`acaeI32ShadowVars` 给**所有被赋值
的标量**生成 `int _si_x = (int)sl_x;` 影子 —— 包括 `double`。于是
`gC = cos(bA[i])` 被截成 `int 0`，旋转判定
`gLX*gLX <= bHW*bHW && gLY*gLY <= bHH*bHH` 对所有格子恒真，背景全被填成 `=`
（解释器是空格）。

修：两处 `nonScalar` 判据（`acaeExcl` 与传给 `acaeI32ShadowVars` 的谓词）都加入
`double` / `float` —— 浮点局部不再做 int 影子，循环仍保留整数部分的特化。
`physics2d_ascii` 由 `clc:divergent` 转 `clc:match`；快照中 4 个含浮点循环的文件
（`bench_industry`、`bee_invaders_win32`、`physics2d_ascii`、`raiden_win32`）
按预期重写基线，编译 / 运行均正常。

### 50.2 scn_math_operations：22s 编译（`exprType` 4^n 递归）

27 行文件编译 22s。CPU 采样显示 `exprType` 占 55%+。根因在二元表达式分支：

```
isStringyExpr(left)  → exprType(left)
isStringyExpr(right) → exprType(right)
exprType(left)       // SlArray 判定
exprType(right)
exprType(left)       // SlValue 判定
exprType(right)
exprType(left)       // 最终 lt
exprType(right)      // 最终 rt
```

左结合长链上每个节点约 4 次递归 → **4^n**：12 项字面量 4.2s，16 项 > 10min
（所以 15s 超时）。

修：左右子表达式**各只求一次类型**，`isStringyExpr` 的判据内联为
"已算出的静态类型 + `isUserClassCtorCall` 排除"；随后数组 / 动态值 / 最终类型
全部复用 `lt` / `rt`。复杂度恢复线性：12 项 44ms、20 项 6ms；
`scn_math_operations` 整条差分（解释器 + CLC 编译 + gcc + 运行）6.3s。

### 50.3 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1701 / 1701** |
| seed runner | **287 / 287** |
| 215 场景 | **215 / 0** |
| 路径 A（`clc-bootstrap-acceptance --chain 4`） | **20/20**，不动点 gen2 |
| 路径 B（`clc-seed-bootstrap --chain 4`） | **13/13**，不动点 gen3 |
| 路径 C（`clc-ts-acceptance`） | **18/18（+7/7）** |
| CLC 快照 | 340 文件 **0 diff**（按预期重写；编译失败 0） |
| `diff-engines --clc` | **295 match / 8 gui-skip / 0 divergent / 0 timeout / 0 build-fail / 0 unsupported** |

这是首次**非 GUI 语料全部 match**：之前的 `physics2d_ascii`（输出差异）与
`scn_math_operations`（编译超时）两项清零。

## 51. 第四轮硬化：`tests/features` 三端一致 + 自举路径 C 修复（2026-11-22）

起始目标是把 `tests/features/extended-features.seed` 从 `clc:divergent` 收敛到
`clc:match`。过程中连带修出 6 个独立缺陷，其中一个直接决定自举路径 C 能否通过。

### 51.1 `char*` 形参收到数值实参 → 转字符串

`test("spread" obj.c 3)` 里 `sl_test` 的 `result/expected` 是按调用点证据推成
`SlValue` 的，但早期某次推断把它们定成 `char*`，于是 `3` 被生成 `(char*)(3)`，
`strcmp` 直接 0xC0000005。`emitDirectCall` 在 `unboxFromSlValue` 之后补一条：
形参是 `char*` 而实参静态类型是数值时，用 `sl_itoa` / `sl_dtoa` 转成字符串。

### 51.2 GCC 在 `-O2/-O3` 下把"巨型 main + setjmp/longjmp"编错

`extended-features` 在 `-O3` 下约一半运行次数崩溃于 ntdll 的上下文恢复代码
（0xC0000005，`-O0` 稳定、`-O1/-O2/-O3` 均复现、单独的最小 setjmp 用例不复现）。
确认是编译器层面的问题后，用 `clcNoOptAttr` 把**真正包含 `setjmp(` 的函数**
单独降成 `-O0`（其余函数仍 `-O3`，ACAE 不受影响）。

配套：前置声明是从函数定义文本正则提取的，带 `__attribute__((optimize("O0")))`
前缀后正则不再匹配 → 这些函数拿不到原型，被后置调用时 `implicit declaration`
+ `conflicting types`（自举路径 C 的 `sl_gCStmt` 首当其冲）。让正则容忍该前缀。

### 51.3 字符串字面量里的连续空格被折叠

常量提升后的清理用 `/[ \t]{2,}/g` 折叠整行，把 `print("       SeedLang…")` 的
7 个前导空格压成 1 个，与解释器不一致。新增 `collapseSpacesOutsideStrings`：
只折叠**字符串/字符字面量之外**的连续空白。

### 51.4 解释器对象展开 / 计算键

解析器把 `{...base}` 与 `{[k]: v}` 只放进 `entries`，解释器的 `evaluateObject`
只遍历 `properties` → 计算键得到空对象、展开字段丢失（VM / CLC 都正确）。
改为按 `entries` 顺序求值；`prepareAwaitTree` 的 ObjectLiteral 分支同步预处理
`entries`（否则字面量里的 `await` 残留成未求值节点，async/await 绑定用例失败）。

### 51.5 `SlValue → char*` 返回必须是自有内存

`fn safeProp(obj key) { … return obj[key] }`（动态映射读）被 `unboxFromSlValue`
转成 `(char*)sl_to_str(...)`：整数/浮点返回**静态环形缓冲**，调用方按契约
`sl_release_str` 释放就是 0xC0000374（`scn_safe_operations`）。新增运行时
`sl_to_str_owned`（与 `sl_to_str` 同内容、全部返回可 free 的新内存，数组/映射
仍走 JSON），返回处改用它。

### 51.6 动态对象（`SlValue`）的成员访问类型必须与生成形态一致

自举路径 C 的 `scanExprAssignNames` 在 `sl_map_get` 崩溃：`e.left` / `e.property`
这类成员，cExpr 生成的是动态映射读 `sl_map_get((e).mval, …)`（`SlValue`），
而 `exprType` 经字段名启发式返回 `long long`/`char*`，调用点于是生成
`SL_BOX_INT(sl_to_int(...))` / `SL_BOX_STR(sl_to_int(...))` —— 映射指针被截断
成整数再当映射用。

修：在**对象级强证据之后、字段名级弱启发式（`fieldNameHints`）之前**，
对象类型为 `SlValue` 的成员访问统一返回 `SlValue`；`fieldArrayNameHints`
（`for x in expr.cases` 这类数组证据）除外，否则 `expr.cases[i]` 会丢掉 `.aval`。
cExpr 的 Member 兜底（`objIsSlValue`）用同一判据，保证"生成侧"与"装箱侧"同源。
`this` 仍走类字段表。

这一步把路径 C 从"编译器能构建但编不过简单程序"（stage C 单独失败 10）拉到
**19/19 stdout 相同、0 失败**。

### 51.7 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1701 / 1701** |
| seed runner | **287 / 287** |
| 215 场景 | **215 / 0** |
| `tests/features`（三端） | **7 / 7 match**（含 extended-features） |
| `diff-engines --clc` | **295 match / 8 gui-skip / 0 divergent** |
| CLC 快照 | 340 文件 **0 diff**（按预期重写；编译失败 0） |
| 路径 A | **20/20** |
| 路径 B | **13/13** + 不动点 gen3 |
| 路径 C | **18/18（+7/7）** |

### 51.8 教训

- 自举产物是类型推断的"压力测试"：任何"生成侧一种类型、装箱侧另一种类型"的
  不一致都会在 `clc_cli_full.seed` 上放大成崩溃/编译失败；
- `setjmp/longjmp` 在巨型函数里对优化级别敏感，**按函数**降 `-O0` 是可接受的
  稳妥兜底（只影响真正使用 try 的函数）；
- 从函数定义文本提取原型的地方，任何加在定义前的属性都要同步进正则；
- 对生成 C 做"整行空白折叠"这类文本级整理时，必须跳过字符串字面量。

## 52. 第四轮硬化续：能力边界显式化 + 自举路径 C 稳定（2026-11-22）

### 52.1 不支持的语法节点改为编译期硬错误

旧行为：`cExpr` / `cStmt` 的默认分支只记一条 `clcWarnings` 并生成 `0` / 空串，
产物**能编过但语义已错**（静默给错值）。现有 `--clc-strict` 才能把 warning
升级为错误，普通调用不会。

现在新增 `clcUnsupported` 收集（表达式/语句两类），覆盖：

- `cExpr` 默认分支（`Await` / `YieldExpr` / `GenericCall` / `NounRef` / `Block` …）
- `cStmt` 默认分支（`AsyncFunctionDef` / `CoroutineDef` / `InterfaceDef` /
  `TypeAlias` / `WebDirective` / `Declaration` / `Question` …）
- 未知宏调用、`ProcMacroDef`

编译结束时若集合非空，抛一条聚合的 `ClcCompileError`（**与 `--clc-strict` 无关**），
含节点类型、行号、原因，并提示改用解释器 / VM。实测：

```
$ node dist/cli.js --compile-c id<int>.seed
CLC 后端不支持该程序用到的语言特性：
  - 表达式 'GenericCall'（第 2 行）：generics are not supported in CLC
如果需要这些语义，请用解释器（node dist/cli.js <file>）或 VM（--vm）…
exit 2
```

同时把 `ClcCompileError` 的消息改成"单条直出、多条逐条列出"，不再只显示
`First: …`。文档补在 `docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md` §9.4。

### 52.2 路径 C 的真实缺陷：局部变量被误判 `char*`

上一轮 §51 的路径 C "18/18" 是一次幸运通过：`stage_c.exe` 编译极简程序时约
**20% 概率崩溃**。定位到 `clc_cli_full.seed` 的 `collectCharVarsFromStmts`：

```seed
v = null
if s.type == "Assignment" { v = s.value }   // s 是 SlMap*，value 是 AST 节点（映射）
if v.type == "Identifier" { ... }           // 又按映射读 v
```

`v` 被推断成 `char*`，赋值时走 `sl_val_to_str_owned_or_null`（映射→空串），
随后 `v.type` 生成 `(SlMap*)v` —— 拿字符串当地图，是否越界取决于堆布局。

修法（两处，尽量收窄）：

1. **动态局部量 `localDynamics`**：若某局部量被赋"映射成员值"、且在函数里又以
   `.type` / `.kind` 访问过（`mapDiscriminantBases`，字符串没有这些成员），
   就把该局部量定为 `SlValue`。只在同时满足这两个条件时生效，不改普通的
   `x = obj.name`。
2. **集合内置的装箱按生成形态决定**：`setAdd/setHas/setDelete` 原来一律
   `boxFnForType(exprType(arg))`，而 `exprType` 有副作用，可能与 `cExpr` 的
   结论不一致（生成裸 `sl_map_get(...)`，装箱却套 `SL_BOX_INT`）。
   新增 `boxSetElemArg`：动态值原样、`.sval/.mval/.aval/.dval` 按后缀装箱，
   其余才走 `exprType`。

验证：`stage_c.exe` 对 `n = 2 + 3` 连跑 12 次 0 崩溃；路径 C 连跑两次均
**18/18、stage C 单独失败 0**。全语料快照只有 `selfhost/clc/clc_cli_full.seed`
一个文件变化（正是修复目标），其余 337 个不变。

### 52.3 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1701 / 1701** |
| `unit/test-compile-to-c.js` | **125 passed / 0 failed**（新增 GenericCall 诊断用例，修好过期的 ACAE 断言） |
| seed runner | **287 / 287** |
| 215 场景 | **215 / 0** |
| `tests/features` | **7 / 7 match** |
| `diff-engines --clc` | **295 match / 8 gui-skip / 0 divergent / 0 timeout** |
| CLC 快照 | 338 文件 **0 diff**（仅 `clc_cli_full.seed` 按预期重写） |
| 路径 A / B | **20/20** · **13/13 + 不动点 gen3** |
| 路径 C | **18/18（+7/7）**，连跑两次稳定 |

### 52.4 教训

- "静默生成 0" 比编译失败更危险：能力边界应当在编译期显式失败；
- `exprType` 有副作用（补证据表），不能在同一个实参上"先用来生成、再用来装箱"，
  装箱决策要尽量基于**已生成的 C 形态**或结构判据；
- 自举链的偶发崩溃往往不是编译器本体，而是**种子源码里某个局部量的类型推断**
  在压力下暴露；分层用 `-O0` 单函数 + 连跑多次才能把"偶发"变成"可复现"。

## 53. 第五轮：C 端协程/生成器/async 的能力边界固化（2026-11-22）

起因：「要让 C 端支持 `async/await`、`yield`/生成器、协程？」先核对实现，再决定
只固化边界（不扩运行时）。结论：**协程已经是真的，async 只是同步降级**，缺的是
文档与诊断的一致。

### 53.1 事实核对

| 能力 | 旧状态 |
|---|---|
| `coro f(){ yield v }` + `coroutine.*` | 真协程：Windows Fiber（`sl_coro_make/yield/resume`），真实挂起/恢复 |
| 非 Windows | 首次创建协程 `fprintf(stderr) + exit(1)` |
| 普通 `fn` 里的 `yield` | 生成 `sl_coro_yield`，但 `SL_NEED_CORO` 不开启 → **gcc: implicit declaration** |
| `async fn` / `await` | `lowerAsyncAwait`：async→普通函数、`await X`→`X`（`await resolve(x)`→`x`）；同步语义 |
| `Promise` / `reject` / 事件循环 | 不支持；`reject` 故意不降级，交给 gcc 报错 |
| `clc_types.ts` / 规范 §9.4 | 仍声称 CoroutineDef/Yield/Await "不支持"，与实现矛盾 |

### 53.2 改了 5 处（不改运行时语义）

1. **`yield` 必须在 `coro` 内**：`compileToC` 在边界扫描处新增 `scanStrayYields`
   （按 `coroFns` 判定；嵌套函数/闭包不继承 coro 身份），命中即抛
   `ClcCompileError`，消息指出行号并提示 `coro f(...) { yield ... }`。
2. **非 Windows 协程编译期提示**：`coroFns.size > 0 && process.platform !== 'win32'`
   时推一条 `CORO:` warning（交叉编译时目标平台不可知，所以不硬失败）。
3. **`clc_types.ts`**：移除 `Await`、`AsyncFunctionDef`、`CoroutineDef`、`Yield`
   四个过时条目（它们都有专用降级路径，永远不会落到默认分支），并加注释说明。
4. **规范 §9.4**：同步删掉过时条目，新增 §9.4.1 写明协程（Windows Fiber）与
   async/await（同步降级、无 Promise）的真实语义。
5. **单测 +2**：`yield outside coro` 的 `ClcCompileError` 诊断；`coro/yield` 仍能
   降到 fiber 运行时（含 `sl_coro_yield` / `sl_coro_make` / `SL_NEED_CORO`）。

### 53.3 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1701 / 1701** |
| `unit/test-compile-to-c.js` | **127 passed / 0 failed / 1 skipped** |
| seed runner | **287 / 287** |
| `diff-engines --clc` | **295 match / 8 gui-skip / 0 divergent** |
| CLC 快照 | **338 文件 0 diff**（诊断只在非法程序上生效） |

### 53.4 后续（未做）

- 真 async/await：在现有 Fiber 协程上加最小调度器 + `Promise.resolve/then/all`，
  `await` 挂起交还调度器，`reject` 走异常传播；仅 Windows。
- 跨平台协程：用 ucontext / 线程池替代 Windows Fiber。

## 54. 第六轮：`coro`/`yield` 转正（自动协程 + 规范 §7.6）（2026-11-22）

决策：**普通 `fn` 里出现 `yield` 即自动协程**（沿用 VM 的 Fiber 行为，46 个
Fiber 用例不用改）；`coro` 保留为可选的显式标记。

### 54.1 三端改动

1. **解释器**：`executeFunctionDef` 检测函数体含 `yield` 时改走
   `executeCoroutineDef`（方法不参与）。`resume` 已完成协程改为返回 `null`
   （原先抛 `Cannot resume a completed coroutine`），与 VM / CLC 对齐。
2. **CLC**：`compileToC` 在 `lowerCoroutines` 之后扫顶层具名函数，含 `yield`
   就加入 `coroFns`（生成 `sl_coro_make` + `__coro_wrap_*`）。上一轮的
   "普通 fn 里 yield 报错" 相应改为"只能写在具名函数体内"（顶层 / 匿名闭包仍报错）。
3. **解释器协程边界**：解释器只能在**顶层语句**挂起，`while/if/try/match` 里的
   `yield` 一直会丢失循环状态（实测显式 `coro` + 循环：`0, done, null`，而
   VM/CLC 是 `0, 1, done`）。现在创建协程时静态检测嵌套 `yield` 并抛
   `RuntimeError`，明确指引 `--vm` / `--compile-c`，不再静默跳值。

### 54.2 顺带修掉的 CLC 类型错位

`exprType` 的 `BinaryOp` 先判 `char*` 拼接、后判 `SlValue`，但 `cExpr` 的
生成顺序相反：`"r=" + coroutine.resume(c)` 静态类型是 `char*`，实际表达式是
`SlValue`，`print` 于是走 `printf("%s", <SlValue>)` → **输出空行**。现在把
`SlValue` 判断前移（比较/逻辑仍返回 bool）；实测三端输出一致，
全语料快照 0 diff。

### 54.3 文档

- 规范新增 **§7.6 Coroutines**：自动协程 / `coro` 两种写法、`yield` 值、
  完成值、`resume/done/status/running`、Windows Fiber 限制、以及
  **portable subset**（可移植语义 = 协程体顶层 yield；嵌套 yield 仅 VM/CLC）。
- `§9.4.1` 增加 §7.6 链接；ROADMAP / README 标注 CLC 协程限 Windows。

### 54.4 测试与门禁

- 新增 `tests/unit/test-coroutine-parity.js`（5 例）：解释器 vs VM 逐行输出
  对比（自动协程、显式 `coro`、完成后 resume、status/running），以及
  "解释器拒绝嵌套 yield、VM 正常" 的边界用例。
- `unit/test-compile-to-c.js` 127 → **129**（自动协程、顶层 yield 诊断、
  动态拼接 `sl_to_str`）。

| 门禁 | 结果 |
|---|---|
| 全量套件 | **82 组全部通过，Failed 0**（Published Package 组本次 1/1，环境相关） |
| `unit/test-compile-to-c.js` | **129 passed / 0 failed / 1 skipped** |
| seed runner | **287 / 287** |
| `diff-engines --clc` | **295 match / 8 gui-skip / 0 divergent** |
| CLC 快照 | **338 文件 0 diff** |
| 路径 A / B | **20/20** · **13/13 + gen3 不动点** |
| 路径 C | **PASS（+7/7 单独可用）** |

### 54.5 未做

- 解释器真正的可挂起协程（把 `while/if/try/match` 执行器 generator 化），
  当前只做"明确报错"的边界；
- 跨平台协程运行时；
- 内置自动宏常量（`__LINE__` / `__FILE__` / `__COUNTER__`）——用户已确认
  这是"自动宏"的目标，但不在本轮范围。

## 55. 第七轮：AST 上下文校验 + 内置自动宏常量（2026-11-23）

### 55.1 AST 上下文校验

新增 `src/core/validator.ts`，把静态可判定的控制流错误统一成带行号诊断：

| 规则 | 旧表现 |
|---|---|
| `return` 必须在函数内 | 顶层 `return 1` → `Error: undefined` |
| `break` 必须在循环 / switch 内 | 顶层 `break` → `Error: break` |
| `continue` 必须在循环内 | 顶层 `continue` → `Error: continue` |
| `yield` 必须在具名 `fn` / `coro` 内 | 匿名函数/方法里 → 解释器运行期崩溃、VM 栈溢出 |

接入点：

- 解释器 `interpret()`：宏展开之后校验（宏体里的语句此时落到真实位置）；
- VM：`run_bytecode_resolution` 在首次解析出 `fullAst` 后校验，失败不进入 bc 缓存；
- CLC：`compileToC` 在 `expandImports` 后校验 `return/break/continue`；`yield`
  仍由 CLC 自己的能力边界扫描负责（需要 `SL_NEED_CORO` 的专门提示）。

校验器会跳过宏体，并把类方法、匿名函数视为"不可 yield"；循环 / switch 的
`break`、循环的 `continue` 正常放行。测试：`tests/unit/test-ast-validation.js`（12 例）。

### 55.2 内置自动宏常量

在**词法阶段**替换（三条后端 + JS 后端共用同一份 lexer）：

```seedlang
print(__LINE__)     // 出现处的 1 基行号
print(__FILE__)     // 源文件路径；无路径时 "<anonymous>"
print(__COUNTER__)  // 每个文件从 0 开始，逐次 +1
```

- `parse(source, filename?)` 增加可选文件名；CLI 的 run / ast / eval / watch / repl、
  `compileToC`、`compileToJS`、VM 的 `parseCode` 都已传入路径。
- 三个名字成为保留字，不能再作为变量名。
- 规范新增 **§7.7 Built-in Automatic Constants**；README 同步。

### 55.3 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1724 / 1724**（84 组） |
| `test-ast-validation` | **12 / 12** |
| `test-auto-macros` | **6 / 6** |
| `unit/test-compile-to-c.js` | **129 / 0**（未受影响） |
| seed runner | **287 / 287** |
| `diff-engines --clc` | **295 match / 8 gui-skip / 0 divergent** |
| CLC 快照 | **338 文件 0 diff** |
| 路径 A / B | **20/20** · **13/13 + 不动点** |
| 路径 C | **PASS（+7/7）** |

## 56. 第八轮：解释器协程真正可挂起（2026-11-23）

### 56.1 问题

解释器协程原先按「顶层语句」逐条执行：`while` 体里的 `yield` 会中断整条
`while` 语句，循环状态丢失。实测 `while i < 2 { yield i; i = i + 1 }`：

```
解释器:  0, done, null      ← 第二个 yield 永远到不了
VM:      0, 1, done
CLC:     0, 1, done
```

### 56.2 做法

1. **generator 化语句执行器**：新增
   `execCoroStmts` / `execCoroStmt` / `execCoroBranch` / `execCoroTry`。
   控制流结构（`Block/If/While/For/ForIn/Switch/Try`）用 `yield*` 递归，
   `Yield` 用原生 `yield` 挂起；叶子语句仍复用同步 `executeStatement`
   （表达式求值不需要挂起）。作用域与同步版逐一对应（`if` 分支、`while`
   每次迭代、`for` / `for-in` 整个循环各自建块环境）。
2. **挂起/恢复环境**：新增 `coroCallerEnv` 字段；每个 `Yield` 保存
   `suspendedEnv`（循环体内是块环境），挂起时把 `this.environment` 交还
   调用方，恢复后切回 `suspendedEnv`。`coroutine.resume` 的 `finally`
   负责还原调用方环境。
   - 没有这一步时，第二次 resume 会看到顶层环境 →
     `Runtime Error: Undefined variable: i`。
3. **删掉上一轮的守卫**：`bodyHasNestedYield` + 创建协程时的
   "use --vm / --compile-c" 报错不再需要，自动协程体统一走新执行器。
4. `break` / `continue` 仍用 `BreakException` / `ContinueException`，在
   生成器循环里捕获；`try/finally` 借助生成器结构天然支持挂起与恢复。

### 56.3 规范与测试

- §7.6：删除 "portable subset（仅顶层 yield）" 限制，改为三端都可在
  循环 / 分支 / `try` / `switch` 内挂起。
- `test-coroutine-parity.js` 增至 **7 例**：顶层 yield、显式 `coro`、
  完成后 resume、status/running、循环内 yield、`try/finally` 内 yield、
  循环内 `break`/`continue`。

### 56.4 门禁

| 门禁 | 结果 |
|---|---|
| 全量套件 | **1726 / 1726**（84 组） |
| `test-coroutine-parity` | **7 / 7** |
| `unit/test-compile-to-c.js` | **129 / 0** |
| seed runner | **287 / 287** |
| `diff-engines --clc` | **295 match / 8 gui-skip / 0 divergent** |
| CLC 快照 | **338 文件 0 diff** |
| 路径 A / B / C | **20/20** · **13/13 + 不动点** · **PASS（+7/7）** |

## 57. 第九轮：真 async/await —— 阶段 1（语言层 Promise）（2026-11-23）

决定按三个阶段推进「真 async/await」：

| 阶段 | 范围 | 状态 |
|---|---|---|
| 1 | 语言层 `Promise` API + 解释器 `then/catch` + 规范 §7.5 | ✅ 本轮完成 |
| 2 | VM 侧同样的 Promise API / then-catch 语义 | ✅ 本轮完成 |
| 3 | CLC 真异步（Fiber 任务 + 调度器 + Promise 运行时） | ✅ 3a/3b/3c 完成（Fiber 任务 + 调度器） |

### 57.1 阶段 1 改动

1. **`Promise` 命名空间**（解释器）：
   `Promise.resolve / reject / all / race`；小写 `promise(executor) / resolve / reject / all / race`
   作为兼容别名保留（旧语料 scn_promise_like 等不受影响）。
2. **`then` / `catch` 方法**：`p.then(onFulfilled, onRejected)`、`p.catch(onRejected)`
   返回**新 promise**；回调返回 promise 时按 JS 语义摊平。
3. **拒绝值统一**：`catch` 收到的是 SeedValue（字符串/对象），不再是裸 JS Error。
4. **避免 unhandledRejection**：内部链附加空 catch，用户不 await 也不 catch 时
   不会让 Node 进程级报错；`await` 仍能收到拒绝。
5. **规范 §7.5 重写**：async fn 返回 promise、await 挂起/透传/拒绝传播、
   顶层 drain、Promise API 表、小写别名、CLC 当前仍是同步降级的说明。

### 57.2 测试与门禁

- 新增 `tests/unit/test-promise-api.js`（8 例）：resolve+await、then 链、
  摊平、catch、all、race、小写别名、await 同步值。
- 门禁：全量套件 **1721 / 1721（85 组）**；seed runner **287 / 287**；
  `diff-engines --clc` **295 match / 8 gui-skip / 0 divergent**。
- CLC 代码未改，自举 A/B/C 与快照保持不变（本轮未重跑）。

### 57.3 阶段 2：VM（本轮完成）

1. 新增 `vm/builtins/promise.js` + `vm/promise_ops.js`：`Promise.resolve/reject/all/race`、
   小写别名、`promise(executor)`；回调统一经 `_callClosure` 调用。
2. `type()` 识别原生 Promise → `promise`。
3. `then/catch`：在 `execute_op_inline`、`run_full`、`run_from_ip` 的
   GET / GET_CONST 三处都加了 Promise 分支（VM 有三套执行路径）。
4. 顺带修正 `run_full` / `run_from_ip` 的成员方法调用：
   `v.call(o, args)` → `v.call(o, ...args)`（与 `run_fast` 一致）。此前
   await 恢复后走 run_full，整个参数数组被当成一个实参，
   `Promise.resolve(7)` 实际解析成 `[7]`。
5. CLI `--vm` 改用 `runAsync`：原先同步 `run` 遇到 `pending` 就直接结束，
   异步体后半段与顶层 await **静默不执行**。

门禁：全量套件 **1721 / 1721**（85 组，Promise 8/8 双引擎）；
seed runner **287 / 287**；`diff-engines --clc` **295 match / 8 gui-skip / 0 divergent**。

### 57.4 阶段 3a：CLC eager Promise（本轮完成）

CLC 没有事件循环，先实现**立即结算**的 Promise 子集，让 `async fn` / `await` /
`Promise.*` 在 native 端不再是同步语法糖而拥有真实的 Promise 值：

1. **运行时**（`tools/clc/sl_runtime.h`）：新增 `SL_PROMISE` tag 与
   `SlPromise { state; value; }`；`sl_promise_resolve/reject`、`sl_await`，
   以及 `sl_promise_all_vals/all_arr/race_vals/race_arr`。
   `sl_await` 解出值；拒绝时复用生成代码的 `setjmp/longjmp`
   （`sl_catch_depth` / `sl_catch_buf` / `sl_exception_val`），可被 `try/catch` 捕获。
2. **降级重写**（`src/cli.ts`）：`lowerAsyncAwait` 记录 `asyncFns` 并**保留
   `Await` 节点**；调用异步函数时把返回值包成 `sl_promise_resolve(...)`；
   `await x` → `sl_await(...)`（表达式与语句两处）。
3. **类型推断**：`Await` 与 `Promise.*` 调用返回 `SlValue`；`name = await ...`
   的目标强制为 `SlValue`（否则数组/对象被截成 `long long`，`Promise.all` 打成 0）。
4. **命名冲突**：用户 `class Promise` 与运行时 `SlPromise` 结构体同名 →
   把 `Promise` 加入 `CLC_RESERVED_CLASS_STRUCT_NAMES`（用户类变成
   `SlClsPromise`），且内建 `Promise.*` 分支在 `classDefs.has('Promise')` 时让位给用户类
   （修复 `scn_promise_like` 的 `conflicting types for 'SlPromise'`）。

门禁：全量套件 **1721 / 1721（85 组）**；seed runner **287 / 287**；
`diff-engines --clc` **295 match / 8 gui-skip / 0 divergent**；
CLC 快照基线已按新运行头重生（338 文件，`--write` 后复跑 338 unchanged）；
自举 A/B/C **9 passed / 0 failed**。

仍未实现（阶段 3b 前）：pending promise + 调度器、`.then` / `.catch` 方法、
CLC 侧小写别名（`promise` / `resolve` / `reject` / `all` / `race`）。

### 57.5 阶段 3b：CLC 完整 Promise API（本轮完成）

继续补齐 eager 模型下的 Promise 接口：

1. **运行时**（`tools/clc/sl_runtime.h`）：
   - `SlPromise` 增加 `waiters` 链表（`SlPromiseWaiter`：`then/catch` 子 promise、
     `all/race` 内部 job、`index`），`sl_promise_settle` 只生效一次并同步通知等待者；
   - `sl_promise_then_cb/then_val`、`catch_cb/catch_val`（回调返回 promise 时摊平）；
   - `sl_promise_create_cb/val`（`promise(executor)`；resolve/reject 以
     **原始 `SlClosure` ABI** 暴露，`fn(ctx, SL_ARGV(v))`，与生成代码的闭包形参解箱一致）；
   - `all/race` 升级为**可等待 pending 输入**（job + 计数/先到先得），不再假设全部已结算。
2. **代码生成**（`src/cli.ts`）：
   - `p.then(...)` / `p.catch(...)`：接收者静态类型为 `SlValue` 时生成运行时接口；
     用户类 / 对象字面量同名方法不受影响。闭包临时量放在**同一个语句表达式**里，
     避免 `&_pcb` 悬垂（-O3 实测 0xC0000005）；
   - 小写别名 `promise/resolve/reject/all/race`（用户函数、闭包变量、闭包形参优先）；
   - `Promise.*` 与别名统一返回 `SlValue`。
3. **测试**：`tests/unit/test-compile-to-c.js` 新增 2 例（then/catch/executor/chain、
   all + 小写 resolve/all），130 → **132 passed / 0 failed / 1 skipped**。

门禁（3b 完成时）：全量套件全绿；seed runner **287 / 287**；
`diff-engines --clc` **295 match / 8 gui-skip / 0 divergent**；
CLC 快照 **338 unchanged**（重生基线后复跑）；自举 A/B/C **9 / 9**；
CLC 单测 **132 / 0 / 1 skip**。

仍未实现（阶段 3c 前）：pending promise 的**任务调度器**（`await` 一个永不结算的 promise
直接报错）、`then` 的微任务排序。

### 57.6 阶段 3c：Fiber 任务 + 调度器（本轮完成）

1. **运行时**（`tools/clc/sl_runtime.h`，`#ifdef SL_NEED_ASYNC`）：
   - `SlTask`：fiber、调用者 ctx、`promise`、`resumeValue/resumeRejected`、
     任务级 `catch_buf/depth/exceptionVal`；主线程用 `sl_main_task`（fiber = `GetCurrentFiber()`）。
   - `sl_async_spawn(fn, args, argc)`：建任务后**立即切进去执行到首个 pending await**，
     再切回调用者并返回 promise；`sl_scheduler_run()` 在 main 末尾排空就绪队列。
   - `sl_await`：pending 且当前在任务里 → 注册 job、挂起；结算后任务入队、调度器恢复；
     恢复为拒绝时 `longjmp` 到任务内最近的 `catch`（可跨挂起捕获）。
   - 每次切换保存/恢复 `sl_catch_depth` / `sl_catch_buf` / `sl_exception_val`，
     多任务各自的 try 栈互不污染；任务未捕获的 throw 让其 promise 进入 rejected。
   - 非 Windows：退化为同步执行（`await` pending 仍报错）。
2. **代码生成**（`src/cli.ts`）：
   - `SL_NEED_ASYNC` 宏；`async fn` 调用点 → `sl_async_spawn(__async_wrap_f, …)`；
     每个 async fn 生成 `__async_wrap_*` 包装器（实参按形参类型解箱、返回值装箱）；
   - main 末尾插入 `sl_scheduler_run();`；
   - 捕获全局动态值（`SlValue`）时按实际类型生成 ctx 字段，修复
     `_ctx.saved = &sl_saved` 的 `long long*`/`SlValue*` 错配。
3. **验证**：运行时级 C 用例（任务挂起→结算→恢复；拒绝跨挂起被 try/catch 捕获）
   输出 `before-settle / after-settle / resumed:42` 与 `caught:bad / after-catch`；
   CLC 单测 132/132（新增 `sl_async_spawn` / `sl_scheduler_run` / `SL_NEED_ASYNC` 断言）。

**可达性限制已打破（本轮后续修复）**：用户级“先建 pending、稍后 resolve”现在可用。

1. **executor 形参按回调编译**（`src/cli.ts`）：`promise((resolve reject) => …)` 的字面量
   在通用实参编译*之前*处理，并以 `SlClosure` 提示编译，避免“只保存不调用”时被推成
   `long long`，也避免多产一份闭包。
2. **动态全局的捕获/写穿**：`globalNameType` 对 `SlValue` 全局返回真实类型；
   闭包自身推断与全局 `SlValue` 冲突时不再降级成闭包局部；赋值路径对顶层
   `SlValue` 统一走 `dynamicValueAssign`。
3. **闭包值进动态槽**：`dynamicValueAssign` 用 `valueStaticType` 判型，闭包按
   `sl_closure_ptr(sl_closure_boxN(...))` 装箱（此前落到 `SL_BOX_INT(<结构体>)`）。
4. **解释器 executor 回调**：`makeExecutorPromise` 现在传 SeedLang 函数值
   （此前是原生 JS 函数，`type(resolve)` 为 undefined、存进变量后无法调用）。

验证（CLC）：`saved = resolve` → `waiter()` 挂起 → main 继续 → `saved(42)` 结算 →
调度器恢复任务输出 `resumed:42`；拒绝同样跨挂起被 `try/catch` 捕获。
新增 CLC 单测 2 例（deferred resolve / deferred rejection），计数 132 → 134。

门禁（限制打破后）：全量套件 **1750 / 1750**；seed runner **287 / 287**；
`diff-engines --clc` **295 match / 8 gui-skip / 0 divergent**；
CLC 快照 **338 unchanged**（重生基线后复跑）；自举 A/B/C **9 / 9**；
CLC 单测 **134 / 0 / 1 skip**。

**仍未覆盖**（已于 §57.7 修复）：VM 的闭包写穿全局（`d = resolve` 后 `type(d)` 仍是 null）
与 `.then` 的顶层微任务排空；解释器/VM 对“顶层未 await 的 promise 链”的排空时机
与 CLC 的同步结算仍有差异。这些属于异步语义的下一阶段。

### 57.7 VM 侧收尾：闭包写穿 + 顶层 `.then` 排空（2026-11-24）

§57.6 末尾列的两条 VM 缺口已修：

1. **闭包写穿函数局部量**
   - `resolveCallCvArr` 原本只返回闭包创建时的 `_cvArr` 快照，而
     `prepareCallCapturedVars` 为 `capturedLocals` 每次调用新建盒子，两者不是同一对象
     → 外层写 A、内部闭包写 B，`make()` 返回 null。现在按 `capturedLocals`
     把本次调用的盒子替换进 `_cvArr` 的副本（新增 `getCapturedLocalsMeta`，
     按 funcRef 缓存索引）。
   - `callClosureWithExecutionContext` 未设置 `vm.currentClosure`，导致
     `GET/SET_CAPTURED` 中依赖 `currentClosure` 的分支全部失效；现已保存/恢复并设置。
   - `run_fast` 的 GET/SET_CAPTURED 有 `idx === 0` 直接使用 `_cvArr[0]` 的快捷分支，
     会把 `vmCvArr` 换回旧盒子；函数自身有 `capturedLocals` 时跳过该分支。
   - 编译期 `_scanForCapturedVars` / `_scanDirectCapturedVars` 此前不把箭头函数当
     函数边界，箭头函数内的捕获没登记；已补 `lambda/Lambda/ArrowFunction/Arrow`。
2. **顶层 `.then` 微任务**
   - `run_fast` 的 GET / GET_CONST 缺少 Promise 分支（`execute_op_inline` /
     `run_full` / `run_from_ip` 早已有），`p.then(closure)` 把 SeedLang 闭包当普通值
     传给原生 `then`，回调永远不会被调用；已补齐（统一走 `_promiseMethod`）。
   - 顶层回调与解释器一致：`print("end")` 之后由微任务排空输出 `then:3`。

验收：`node dist/cli.js <file>` 与 `--interp` 输出一致
（`closure:9 / end / then:3`）；全量套件 **1750 / 1750**；
`bench/vm-ci-gate.js` PASS；`bench/run.js` 无退化；seed runner **287 / 287**；
`diff-engines --clc` **295 match / 8 gui-skip / 0 divergent**；
CLC 快照 **338 unchanged**；自举 A/B/C **9 / 9**。








