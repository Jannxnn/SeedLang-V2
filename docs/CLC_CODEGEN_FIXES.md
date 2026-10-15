# CLC 代码生成：已定位并修复的类型推断缺陷（实测）

> 本文记录用**真实 C 编译器**（MSYS2 UCRT64 gcc）跑 `tests/unit/test-compile-to-c.js`
> 之后暴露出的 CLC 缺陷、根因与修复。之前这些用例因为 gcc 在本机静默失败而长期被 SKIP，
> 所以缺陷一直不可见。相关背景见 [BOOTSTRAP_STATUS.md](./BOOTSTRAP_STATUS.md) 与
> [VM_CHARACTERISTICS.md](./VM_CHARACTERISTICS.md)。

## 0. 前置：让 gcc 真的能跑

本机 `gcc.exe` 曾经 `exit=1` 且**没有任何诊断输出**，看起来像链接器缺失。实际原因是
**`cc1.exe` 依赖的 DLL 不在 PATH 上**（`libgmp-10` / `libisl-23` / `libmpc-3` /
`libmpfr-6` / `libzstd`，都在 `ucrt64\bin`）。修法是把编译器自己所在的目录前置到 PATH：

```ts
// tools/resolve-gcc.js
envWithCompilerOnPath(gcc)   // 把 path.dirname(gcc) 前置进 PATH
```

`tests/unit/test-compile-to-c.js` 里所有 gcc / 产物调用都套了这个环境，缺它就会
静默失败并退化成 "14 passed, 0 failed, 99 skipped"。

> ⚠️ 让 gcc 真正跑起来会让 99 个原来 SKIP 的用例执行（约 90 s，上百次 gcc 调用）。
> 因此该测试里有一个**资源契约**：Win32 GUI 用例默认 SKIP，只有显式设置
> `SEED_CLC_WIN32_GUI_TEST=1` 才真开窗口；另设 `CLC_MAX_GC_RUNS` 限流旋钮。

## 1. 缺陷 A：`char*` 赋值产生悬垂指针 / 双重释放

### 症状

```
s = p.name      ->  0xC0000374 STATUS_HEAP_CORRUPTION
b = a           ->  堆损坏（双重释放）
m.name          ->  同上
```

### 根因

CLC 约定 **`char*` 局部变量持有自有字符串**，作用域结束统一 `sl_release_str`。
但右侧并不总是自有所有权：

| 右值形态 | 所有权 |
|---|---|
| 字符串字面量 | 上面已 `strdup`，自有 ✅ |
| 字符串拼接 / 多数内置函数 | 返回新分配串，自有 ✅ |
| **标识符 / 成员访问 / 容器取值** | **借用**别处指针 ❌ |

对借用指针直接赋值 → 别名 → 随后释放就提前放掉了别人还在用的内存。

### 修复

`src/cli.ts` 的 `Assignment` 分支：识别借用来源，补一次 `strdup` 得到真正的自有副本。

```c
/* 之前 */  sl_s = sl_p->name;
/* 现在 */  { char* _old = sl_s; char* _src = (sl_p->name);
              sl_s = _src ? strdup(_src) : NULL; sl_release_str(_old); }
```

借用来源由 `callReturnsBorrowedString()` 判定，依据是**实际生成的 C 里有没有 `.sval`**：

- `sl_map_get(obj, k, def).sval`、`sl_arr_getval(arr, i).sval` → 借用容器内部指针；
- `obj.getStr(k)` → 借用。

这样既覆盖了 `arr[i]` / `m[k]`（它们的元素类型各自不同），又**不会**误伤
`sl_arr_get()` 这条返回整数的路径——之前试图对索引表达式统一套 `char*`
会直接产生 gcc 编译错误。

### 附带修掉的：`getStr` 无法参与类型推断

`stringMethods` / `arrayMethods` 里都有 `toString`，而 `getStr` 只在 `mapMethods` 里；
`mapMethods` 原来排在最后，于是接收者类型未知时（`data` 来自 `jsonParse`）：

```c
long long sl_v = 0;
sl_v = sl_map_get(sl_data, sl_key, sl_str("")).sval;   /* gcc: makes integer from pointer */
```

`mapMethods` 已提前判定。它与另两张表**没有同名项**
（`get/getStr/getDbl/getMap/getArr/set/has/keys/values/entries` 都不在
`stringMethods`、`arrayMethods` 中），所以提前判定不会抢走字符串/数组方法。

## 2. 缺陷 B：构造器参数类型推成整数

### 症状

```seedlang
class Animal { init(name) { this.name = name } }
```

生成 `void sl_Animal_new_into(SlAnimal* self, long long sl_name);`，
而调用处给的是字符串 → gcc 报 `makes integer from pointer without a cast`。

`class method override` / `super: method call expression` 等用例都是这个症状。

### 根因

`analyzeFunctionTypes` 只遍历**顶层 `FunctionDef`**，类方法（含 `init`）走的是
`analyzeClassDef` 里的另一套局部集合，两者都把所有参数先默认登记为 `long long`，
之后没有任何"按用法回推参数类型"的步骤。

### 修复

抽出共用的 `inferParamTypesFromUsage(body, paramNameSet, isInt, setType, isKnownString,
superParamTypes?)`，**函数与方法/构造器都调用它**：

1. **`name = "字符串字面量"`** → `char*`；
2. **`this.<字段> = name`，且该参数与字段都没有数值用法** → `char*`；
3. **`super(name)`** → 取**父类同位置参数的类型**（父类已按源码顺序分析完，可安全查表）。

### 关键坑（第一版就栽在这里）

**SeedLang 的 AST 用 `target` / `value`，不是 `left` / `right`。**
第一版按 `left`/`right` 写，语法上完全正确、逻辑上也完全正确，但永远匹配不到任何赋值，
于是"修好了 0 个用例"。同类节点字段：

| 节点 | 字段 |
|---|---|
| `Assignment` | `target` / `value`（复合赋值另有 `operator`） |
| `BinaryOp` | `operator` / `left` / `right` |
| `Unary` | `operator` / `operand` |
| `Logical` | `operator` / `left` / `right` |
| `SuperCallExpression` | `method`（构造器转发时为 `'init'`）/ `args` |
| `ForIn` | `variable` / `iterable` / `body` |
| `If` | `condition` / `thenBranch` / `elseBranch` |
| 任意语句 | 常被 `Action{ target }` 包一层 |

`+` 在 SeedLang 里**重载为字符串拼接**，所以配合 `+` 时必须排除"另一边是字符串"
的情况，否则 `"score: " + n` 会把 `n` 误判成数值。

### 反向风险：不要把整数参数改坏

推断**从严**——只有"完全找不到数值用法"才敢推成 `char*`。字段也要一并看，
因为类型与字段用法绑定：

```seedlang
class Point {
  init(x y) { this.x = x  this.y = y }
  sumSquare() { return this.x * this.x + this.y * this.y }   // 字段是数值
}
```

`this.x` / `this.y` 参与乘法，`x` / `y` 就必须留 `long long`。第一版只看参数本身，
把 `x`/`y` 推成 `char*`，`sumSquare` 立刻变成指针相乘，
`class with constructor and methods` 由 ✅ 变 ❌——这就是"字段扫描"
（`fieldNumericAnywhere`，全程序一次）存在的原因。

## 3. 缺陷 C：分支内首次赋值的局部变量被推成整数

### 症状

```seedlang
for key in data {
  if key == "name" {
    v = data.getStr(key)     /* v 推成 long long */
    print(v)
  }
}
```

```c
long long sl_v = 0;
sl_v = sl_map_get(sl_data, sl_key, sl_str("")).sval;   /* gcc: makes integer from pointer */
```

### 根因

两层原因叠加：

1. `collectLocalVars` 对"首次赋值发生在 `if` / `while` / `for` 里"的变量**故意不记录
   initExpr**（避免把分支内的值当成保证初始化的值），于是类型推断没有右值可看；
2. 这类变量在 for-in 体内会被归到 `forInScopedVars`（**不是 `locals`**），
   而 `topForInScoped` 只在 `topLocals` 里补登记，`topInitExprs` 里始终没有它。

### 修复

新增 `inferBranchAssignedLocalTypes()`：只为"没有 initExpr 的局部变量"按**分支内首个
赋值右值**取类型，且**只在该变量还没有任何更具体结论时生效**
（`integerVars` 的默认登记不算结论；已判成 string / array / map / float / instance 的不动）。

两个必须注意的顺序／写法问题：

- 必须在 `inferForInVarTypes` **之后**运行——那个 pass 才会把 for-in 用到的非迭代变量
  登记进 `topLocals`；
- **语句要先剥掉 `Action` 包装再判断种类**（`v = ...` 是 `Action{target: Assignment}`），
  否则同样一个都匹配不到。

## 4. 验证

```bash
# 需要真实 gcc；PATH 必须含编译器目录（见 §0）
npm run build
node tests/unit/test-compile-to-c.js
#   -> 112 passed, 0 failed, 1 skipped

node tests/test-suite.js --full
#   -> 2498 passed, 0 failed
```

修复前（gcc 可用时）该文件是 **107 passed / 5 failed**；5 个失败用例是：

| 用例 | 修复 |
|---|---|
| `class inheritance` | §2（含 `super(name)` 取父类参数类型） |
| `class method override` | §2 |
| `class: string property safe access` | §1（堆损坏） |
| `json: parse and get` | §1（`getStr` 借用）+ §1 附带（`mapMethods` 顺序） |
| `for-in: iterate SlMap with value access` | §3 |

## 5. 仍未修的（如实说明）

- **`data.get("k")` 取字符串值时返回 `0`**：`get` 在 CLC 里被静态声明为 `long long`
  （`src/cli.ts` 的 `mapMethods`），而解释器里 `get` 是**多态**的。这是独立的类型系统
  缺口，本次未动——字符串请用 `getStr`。
- **`clc.seed` 自身的代码生成缺陷**：根因（字符串双重转义）已定位并修复，
  当前三条重建路径（A/B/C）均可用并达到逐字节不动点，
  实测状态见 [BOOTSTRAP_STATUS.md](./BOOTSTRAP_STATUS.md) §0 / §1；
  根因细节见 [BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md](./BOOTSTRAP_STRING_ESCAPE_ROOT_CAUSE.md)。

---

## 6. 缺陷 D（共享 C 运行时）：数组的 `arr[i] = v` 被静默丢弃

上面 §1–§3 都在 **代码生成**里；这一条在**共享的 C 运行时** `tools/clc/sl_runtime.h`，
所以两条编译路径（自举链用的种子 CLC、以及 TS CLC）都会踩到。

### 症状

**数组的索引赋值完全没有效果，且没有任何报错或警告**：

```seed
visit = [0 0 0]
visit[1] = visit[1] + 1
visit[1] = visit[1] + 1
print(visit[1])     # 解释器 2；CLC 编译后 0
```

这不是玩具场景。仓库自带的示例 `examples/clc/clc_reliability_dungeon.seed` 就用
`visit[vi] = visit[vi] + 1` 统计访问次数，末尾把 `visit` 做哈希当校验和：

```
解释器   : 8 5 5 20 1 2 14 969744249
CLC 编译 : 8 5 5 20 1 2 14 0          ← 前 7 行都对，校验和恒为 0
```

### 根因

运行时 `sl_v_set_index` **只有 `SL_MAP` 分支，没有 `SL_ARR` 分支**，
对数组的写入落进函数末尾直接返回：

```c
static void sl_v_set_index(SlValue obj, SlValue key, SlValue val) {
    if (obj.type == SL_MAP && obj.mval) { ...; return; }
    /* ← 数组没有分支：写操作被静默丢弃 */
}
```

为什么一直没被发现：**常见的「int 数组」走的是另一条快速路径**（`gIntArrays` 推断命中时，
代码生成直接写 `arr.aval->i64[i] = v`，不经过 `sl_v_set_index`）。只有当变量**没被推断成 int 数组**
（例如 `visit`、以及示例里的 `grid`）时才会走到这条坏路径——而它们恰好不在自动比对语料的覆盖里。

### 修复

给 `sl_v_set_index` 补上 `SL_ARR` 分支，并**与解释器语义对齐**：
越界写**忽略**（不改长度、不扩展），而不是报错。

```c
if (obj.type == SL_ARR && obj.aval) {
    long long idx = sl_to_int(key);
    if (idx >= 0 && idx < obj.aval->len) sl_arr_set(obj.aval, (int)idx, val);
    return;
}
```

（`sl_arr_set` 会按需把数组升级成 `SL_ENC_MIXED`，因此 `a[1] = "x"` 这类混合类型写入也能正确工作。）

### 验证

```bash
npm run verify:clc-feature array     # 新增的 array 探针组（含本条的回归保护）
```

修复后 `examples/clc/clc_reliability_dungeon.seed` 的 8 行输出与解释器**完全一致**（含校验和 `969744249`）。
改动在运行时头文件里，**不影响自举不动点**（不动点比对的是编译器生成的 `.c` 文本，不含被 `#include` 的头文件内容）。

---

## 7. 缺陷 E / F / G：int 数组快速路径的误分类与越界访问

这三条同源于 **int 数组快速路径**（`gIntArrays` 推断 + 其代码生成），本轮**全部修复**。

### F：`m["k"] = v` 让 map 变量被误判成 int 数组

**症状**（静默错值）：

```seed
m = {}
m["k"] = 7
m["j"] = 3
print(m["k"] + m["j"])     # 解释器 10；CLC 编译后 6
```

**根因**：`inferIntArraysFromStmts` 里，计算索引赋值被当成"这个变量是整数数组"的**正向证据**，
而它只看**值**是不是整数，从不检查 `s.object` 到底是不是数组：

```seed
if s.type == "MemberAssignment" && s.computed {
  if isIntExpr(s.value) {
    setAdd(gIntArrays s.object.name)      // ← 只要值是整数就登记，map 也被登记了
```

于是 `m = {}` 之后 `m["k"] = 7` 把 **map 变量 `m`** 登记进 `gIntArrays`，代码生成随即写出

```c
m.aval->i64[sl_to_int(sl_str("k"))] = sl_to_int(sl_int(7));
```

—— 对 map 做**裸数组访问**（把 map 指针当数组指针用，且用 `atoll("k")` 当数组下标）。
单键时读写恰好落在同一个错槽位（侥幸"对"），多键必然串到一起给错值。

**修复**：数组身份只由**数组字面量**（`isIntArrayInit`）或 `push(x, <int>)` 确立；
这条分支只保留**反证**（写入非整数 ⇒ 撤销整数数组身份）：

```seed
if !isIntExpr(s.value) {
  setAdd(gNonIntArrays s.object.name)
}
```

### E：int 数组的越界下标访问没有边界检查

**症状**（静默的堆越界访问）：

```seed
a = []
push(a 1)  push(a 2)  push(a 3)
a[5] = 9
print(len(a))   # 解释器 3
print(a[5])     # 解释器 null；CLC 编译后 9
print(a[3])     # 解释器 null；CLC 编译后 24488662283321344（垃圾值）
```

**根因**：代码生成直接写裸下标 —— `a.aval->i64[i] = v`（hoisted 时 `a_d[i] = v`）、
`sl_int(a.aval->i64[i])`，**完全没有边界检查**。解释器对越界是
「写入**忽略**（不改长度）/ 读出 `null`」。

注意这条**不是"只有非法程序才会踩到"**：`push(a, 1)` 会把 `a` 登记进整数数组
（`inferIntArraysFromStmts` 的 push 分支），随后任何一次越界下标就变成堆越界访问。

**修复**：新增三个运行时助手（`tools/clc/sl_runtime.h`），三处下标访问全部改走它们：

```c
static inline SlValue   sl_arr_get_i64_checked(SlArray* a, long long i);  /* 越界 -> null */
static inline long long sl_arr_get_i64_raw(SlArray* a, long long i);      /* 越界 -> 0（整数上下文） */
static inline void      sl_arr_set_i64_checked(SlArray* a, long long i, long long v); /* 越界 -> 忽略 */
```

### G：`len(map)` 的处置与解释器不一致

解释器对 `len(<map>)` 抛 `RuntimeError('len() requires array or string')`；
CLC 走 `sl_v_len` 静默返回 `0`。

**修复**：用户代码里的 `len(x)` 改走新的 `sl_rt_len`（非数组/非字符串时写 stderr
`Runtime Error: len() requires array or string` 并 `exit(1)`）。
`for-in` 内部仍用 `sl_v_len`，行为不变。

### 验证

```bash
npm run verify:clc-feature array
#   array 组 9/9 与解释器一致（含 array-index-oob-write / array-index-oob-after-push）
```

> 顺带记一条**不属于 CLC** 的差异：`m = map()` 之后 `m["k"] = 7` 再读 `m["k"]`，
> 解释器返回 `null`（`map()` 返回的映射不支持这种下标写），而 `m = {}` 返回 `7`。
> 解释器自身对这两种构造方式并不一致，排查 F 时需要注意别把它算成 CLC 的账。

---

## 8. 缺陷 H（自举特有）：编译器自身的全局变量被函数局部量遮蔽

这一条比上面几条都更隐蔽，因为它不是"某个程序编译错了"，而是**编译器自己被编译错了**。

### 症状

`gIntArrays`（整数数组集合）在编译任何程序时都是**空的**，于是 i64 快速路径基本失效；
`gTryCounter` 读到未初始化的局部值。表现是"性能不对 + 偶尔的怪异行为"，没有任何报错。

### 根因

`gCompileFunc` 在给函数生成局部变量声明时，要跳过**编译器自身的全局变量**，
用的是一份**内联重复写了两遍**的名字白名单：

```seed
if k == "pTokens" || k == "pPos" || ... || k == "gIntVars" || ... { continue }
```

名单里**有** `gIntVars`，但**漏了** `gIntArrays` / `gNonIntArrays` / `gHoistedArrPtrs` /
`gIntParamVars` / `gTryCounter`。于是编译出来的编译器源码里出现：

```c
SlValue inferIntTypes(SlValue ast) {
  SlValue gIntArrays;        /* ← 局部量，遮蔽了文件级全局量 */
  SlValue gNonIntArrays;
  ...
  gIntArrays = sl_v_set_new();   /* 写的是局部量，函数返回后丢弃 */
```

后果：`inferIntTypes` 的**全部**推断结果（数组字面量扫描、反证剔除、`gNonIntArrays` 撤销）
被静默丢弃。i64 快速路径之所以还能"偶尔"生效，纯粹是因为
`inferIntArraysFromStmts` 里那句 `setAdd(gIntArrays ...)` 恰好写到了**全局** ——
那个函数没有对 `gIntArrays` 赋值，因而没有被声明局部量。

> 这也是 §7 里 F/E 两条为何"看起来像边角缺陷"的原因：整个快速路径其实处在一种
> **半死状态**，只有这一条偶然路径在给它供血。

### 修复

把名单抽成单个函数 `isCompilerGlobal(name)`（消除两处重复），补齐漏掉的 5 个名字，
并给另外两个原本**完全没查白名单**的局部声明点也加上同样的检查：

- `gCompileClass` 的构造函数局部量
- `gCompileClass` 的方法局部量

（`main` 的局部声明点本来就用 `!setHas(globalVars k)` 做了排除，无需改动。）

### 生效时机（重要）

这份修复写在 `clc_cli_full.seed` 里，但"是否声明局部量"这个判断是**编译种子的那个编译器**做的。
因此：

- 用**旧的签入编译器**（`selfhost/clc/clc_cli.exe`）编出的 stage1 **仍然带遮蔽**，修复不生效；
- 从**下一代**开始（`npm run verify:clc-seed -- --chain 8` 的 gen3 起）遮蔽消失，
  自举链会收敛到"无遮蔽"的那一版。

### 验证

```bash
npm run verify:clc-seed -- --chain 8    # 自举链收敛 + 不动点 + 不动点编译器的行为验收
```

改动前后可用下面的方式自查（在 stage1.c 里找带缩进的同名声明）：

```bash
grep -n "^  SlValue gIntArrays;" stage1.c    # 修复生效后应为空
```

---

## 9. 缺陷 I：`&&` / `||` 不求值短路（自举链断裂的直接原因）

§7 的 G 把用户代码里的 `len(x)` 换成**与解释器一致的严格版** `sl_rt_len`
（对非数组/非字符串报运行时错误）之后，路径 B 的自举链**当场断在 gen3**：

```
gen 2: C=205282  gcc=ok  fixed-point=no
gen 3: 编译种子失败 -> ...g2.exe ...\g3.c
Runtime Error: len() requires array or string
```

也就是说：**编译器编译自己**的时候，自己踩了一个 `len(<非数组>)`。

### 定位手法（值得复用）

难点在于"报错的是编译器自己"，而且生成的 C 里没有源码行号。做法是把 G 的改动临时
换成一个**带诊断信息且不中断**的版本：

```seed
if name == "len" { return "sl_rt_len_dbg(" + cArgs[0] + ", \"" + escapeCStr(cArgs[0]) + "\")" }
```

```c
/* sl_runtime.h：把**生成出来的实参表达式文本**一起带进去 */
static SlValue sl_rt_len_dbg(SlValue a, const char* what) {
    if (a.type == SL_ARR && a.aval) return sl_int(sl_arr_len(a.aval));
    if (a.type == SL_STR && a.sval) return sl_int((long long)strlen(a.sval));
    {   /* 记录到 dbg_len.log，并按旧语义返回 0 —— 不中断，一次运行收集全部站点 */
        FILE* f = fopen("dbg_len.log", "a");
        if (f) { fprintf(f, "type=%d what=%s\n", a.type, what); fclose(f); }
    }
    return sl_int(0);
}
```

一次 `--chain 4 --keep` 就拿到了答案（日志去重后只有一条）：

```
type=0 what=sl_v_member(sl_v_member(stmt, "value"), "args")
```

`type=0` 是 `SL_NULL`，表达式就是 `stmt.value.args` —— 对应种子第 1744 行：

```seed
if setHas(gIntArrays stmt.name) && stmt.value.type == "Call" && stmt.value.callee.type == "Identifier" && stmt.value.callee.name == "withCapacity" && len(stmt.value.args) >= 1 {
```

### 根因

`stmt.value` 不是 `Call` 节点时，`stmt.value.args` 就是 `null`。这条 `&&` 链本该由
`stmt.value.type == "Call"` 把它挡在前面，但种子把逻辑运算符降成了**函数调用**：

```seed
/* gCExpr，BinaryExpr 分支 */
if expr.op == "&&" || expr.op == "and" { return "sl_v_and(" + l + ", " + r + ")" }
if expr.op == "||" || expr.op == "or"  { return "sl_v_or(" + l + ", " + r + ")" }
```

```c
static SlValue sl_v_and(SlValue a, SlValue b) { return sl_bool(sl_to_bool(a) && sl_to_bool(b)); }
```

C 里函数实参**一定先求值**，所以 `len(stmt.value.args)` 每次都被执行。
`sl_v_len` 时代 `len(null)` 静默返回 `0`，于是 `0 >= 1` 为假、整个条件为假 ——
**结果碰巧正确**，所以这个缺陷长期不可见；一旦 `len` 变严格就立刻爆出来。

解释器 `evaluateLogical` 是短路的，TS CLC 也是直接输出 C 的 `&&` / `||`（同样短路），
**只有种子 CLC 是急切求值的** —— 也就是说这是种子与参考实现的一处真实分歧。

### 修复（第一步：恢复短路）

改用 C 自带的 `&&` / `||` 来承载短路语义，两侧各 `sl_to_bool` 一次装箱：

```seed
if expr.op == "&&" || expr.op == "and" {
  if lInt != null && rInt != null { return "sl_bool((" + lInt + ") && (" + rInt + "))" }
  return "sl_bool(sl_to_bool(" + l + ") && sl_to_bool(" + r + "))"
}
if expr.op == "||" || expr.op == "or" {
  if lInt != null && rInt != null { return "sl_bool((" + lInt + ") || (" + rInt + "))" }
  return "sl_bool(sl_to_bool(" + l + ") || sl_to_bool(" + r + "))"
}
```

三点保证：

1. **右侧不再被无条件求值** —— 短路由 C 的 `&&` / `||` 提供；
2. **结果值与改动前的 `sl_v_and` / `sl_v_or` 完全一致**（仍是 `sl_bool(...)`）；
3. **每个操作数最多求值一次** —— 没有引入"为了取回左操作数而二次求值"的写法
   （`(cond ? r : l)` 那类三元式会把 `l` 求值两次，副作用会翻倍，故当时未采用）。

> 这一步让自举链重新收敛（不动点恢复）。但它**没有**解决下一节的值语义问题。

### 补记：值语义也对齐（后续修复）

第一步留下的"结果值是布尔"其实与解释器不符。解释器 `evaluateLogical` 返回
**操作数本身**（JS 语义）：

```ts
private evaluateLogical(logical: LogicalExpression): SeedValue {
  const left = this.evaluate(logical.left);
  if (logical.operator === 'or')  { if (this.isTruthy(left)) return left; return this.evaluate(logical.right); }
  if (logical.operator === 'and') { if (!this.isTruthy(left)) return left; return this.evaluate(logical.right); }
  ...
}
```

所以 `x = 0 && 5` 解释器得 `0`，而 `sl_bool(...)` 方案得 `false`。
三个条件必须**同时**满足，缺一不可：

| 条件 | C 的 `&&` | 三元式 `l ? r : l` | `sl_v_and(l, r)` 函数调用 |
|---|---|---|---|
| ① 短路（右侧按需求值） | ✅ | ✅ | ❌ 实参先求值 |
| ② 左侧只求值一次 | ✅ | ❌ 求值两次 | ✅ |
| ③ 返回操作数本身 | ❌ 返回 int 0/1 | ✅ | ❌ 返回布尔 |

唯一三者兼得的写法是 **GNU 语句表达式**：把左值先落到局部量，再按真值决定取左取右。

```seed
if expr.op == "&&" || expr.op == "and" {
  return "({ SlValue __sl_l = (" + l + "); sl_to_bool(__sl_l) ? (" + r + ") : __sl_l; })"
}
if expr.op == "||" || expr.op == "or" {
  return "({ SlValue __sl_l = (" + l + "); sl_to_bool(__sl_l) ? __sl_l : (" + r + "); })"
}
```

内层的同名 `__sl_l` 由 C 作用域自然遮蔽，嵌套时**无需唯一编号**；
gcc 与仓库自带 TCC 均支持该扩展（实测）。

安全性排查：语句表达式**不能出现在常量初始化位置**（全局 / `static`）。
种子的顶层全局量只有 `map()` / `set()` / `0` / `null`，无逻辑运算，
所以不会生成 `SlValue g = ({ ... });` 这种非法形式。

> **TS CLC（路径 C）仍是布尔语义**，未同步。它的类型系统把逻辑表达式推断为
> `boolean`，`x = 0 && 5` 会生成 `long long sl_x = 0 && 5;` 而 `print(x)` 按布尔
> 打印 `false`（实测）。要修得同时改类型推断与代码生成，改动面大且
> `verify:clc-ts` 不覆盖该行为，本轮未动。也就是说：**这条分歧现在只剩路径 C**。

### 验证

```bash
npm run verify:clc-seed -- --chain 8
#   gen 4: C=222554  gcc=ok  fixed-point=YES
#   [PASS] 行为一致（13/13）
#   [PASS] 自举链不动点（含不动点编译器的行为验收）

npm run verify:clc-feature logic
#   logic 组 6/6 与解释器一致
```

> 生成 C 的体积因此变化（`sl_v_and(a, b)` → 语句表达式）：
> 不动点从 `C=205282` → `C=210046`（第一步）→ `C=222554`（语句表达式）。
> 不动点本身是"自洽"的，数值变化不影响结论。


## 10. 附带：测试框架超时导致的假失败

`npm test` 曾稳定报 **16 tests failed**，但全部来自同一条
`compileToJS Output Test: Timeout`：该用例要走完 `compileToJS` 的 16 项断言，
本身耗时约 **106–120 s**，而 `tests/test-suite.js` 的**默认超时正好是 120 s**，
机器一忙就翻车（单跑 `node tests/unit/test-compile-to-js.js` 是 16 passed）。

已给该条目显式加 `timeout: 300`（与 `Published Package Usability` 同一处理方式）：

```js
{ name: 'compileToJS Output Test', file: 'unit/test-compile-to-js.js', expected: 16, format: 'unit', timeout: 300, tier: TIER_QUICK },
```

这不是"把失败藏起来"：该用例没有任何断言失败，只是默认超时对它偏紧。

---

## 11. 自查发现：自举烟测的定点项被**静默降级成 SKIP**（并由此修掉 2 条过时断言）

改完 §9 之后，`npm run test:bootstrap` 仍然报 **10 passed / 0 failed** —— 看起来全绿。
但用严格模式一跑就露馅了：

```bash
SEED_CLC_BOOTSTRAP_STRICT=1 node tests/bootstrap/test-clc-bootstrap.js
#   [FAIL] Self-bootstrap fixed point
#   Summary: 8 passed, 1 failed
```

也就是说那条"Self-bootstrap fixed point"已经从 **PASS 悄悄变成 SKIP**，而 SKIP 在默认模式下
**不算失败**。这正是本项目最该警惕的失败模式——**"绿"不等于"验过"**，
上一轮 §7 G 的缺陷之所以能潜伏，也是同一个原因（`sl_v_len` 把错误静默吞掉）。

### 为什么会降级

`tests/bootstrap/test-clc-bootstrap.js` 的定点项比较的是：

```
boot1.c = clc_cli.exe(种子)        # 签入编译器产出的 C
boot2.c = gcc(boot1.c)(种子)       # 由上一代再编一次
h1 === h2 ?
```

这要求**签入 `clc_cli.exe` 的代码生成与种子源码所描述的代码生成一致**。
而签入的 `clc_cli.exe` 是一个**更老的编译器**：它生成 `sl_v_and(` / `sl_v_or(`、
位运算没有整数快速路径、`main` 里没有 try/catch 的 `jmp_buf` 帧。
§9 把种子的 `&&` / `||` 改成短路之后，两边就对不上了 → 哈希不等 → **SKIP**。

> 附带说明一处**设计上的不对称**：`clc.seed`（38 KB，冻结的最小自举种子）至今仍是
> 老代码生成（急切 `&&`、宽松 `sl_v_len`）。这**无害** —— 它只被喂一个固定输入
> `clc_cli_full.seed`，且路径 B 的行为验收 13/13 通过。但它解释了为什么路径 B 里
> `stageB` 是宽松的、而 `g2.exe` 是严格的：前者由 `clc.seed` 生成，后者由 `clc_cli_full.seed` 生成。

### 修复

按 `tests/bootstrap/test-clc-bootstrap.js` 头部早就写好的要求重建签入编译器
（"更新 compileToC 后请重新编译 `selfhost/clc/clc_cli.exe`"）：

```bash
# 1) 签入 exe 是旧解析器，解析不了类型标注，先擦
node tools/strip-type-annotations.js selfhost/clc/clc_cli_full.seed /tmp/rb/seed_stripped.seed
# 2) 旧 exe 编种子 -> C
./selfhost/clc/clc_cli.exe /tmp/rb/seed_stripped.seed /tmp/rb/boot1.c
gcc -O0 -w -I tools/clc -I . /tmp/rb/boot1.c -o /tmp/rb/boot1.exe -lm
# 3) 再迭代一代，确认**幂等**（这才是"不动点"）
/tmp/rb/boot1.exe /tmp/rb/seed_stripped.seed /tmp/rb/boot2.c
gcc -O0 -w -I tools/clc -I . /tmp/rb/boot2.c -o /tmp/rb/boot2.exe -lm
/tmp/rb/boot2.exe /tmp/rb/seed_stripped.seed /tmp/rb/boot3.c
cmp /tmp/rb/boot2.c /tmp/rb/boot3.c      # 必须逐字节相同
# 4) 装回去（clc_cli.exe 不在 git 里，是本地构建产物）
cp /tmp/rb/boot2.exe selfhost/clc/clc_cli.exe
```

⚠️ **`selfhost/clc/clc_cli.exe` 不被 git 跟踪**（`git ls-files selfhost/clc/` 只有 3 个 `.seed`）。
所以每次改动 CLC 的代码生成之后，**每个 checkout 都要各自重建一次**，否则定点项会静默 SKIP。

### 顺带修掉 2 条**过时断言**

重建后 `tests/bootstrap/test-clc-bootstrap.js` 有两条用例立刻失败 —— 它们此前"通过"
纯粹是因为 stage0 是个老编译器，断言的是**老代码生成**的实现细节：

| 用例 | 原断言 | 问题 | 现在 |
|---|---|---|---|
| Test 7 `and/or/not` | 生成的 C 含 `sl_v_and(` / `sl_v_or(` | §9 之后改成 C 自带的 `&&` / `||` | 断言 `&&` / `||` + `sl_v_not(`（**顺带成了 §9 的回归保护**：退回函数调用就会失败） |
| Test 8 `Bitwise operators` | 含 `sl_v_bitAnd` 等 6 个助手 | 字面量操作数会命中整数快速路径，折叠成 `sl_int((5) & (3))`，助手根本不生成 | 把测试程序的操作数换成**非字面量**（`m.k`），助手就真的被生成——保留原断言，且测的是更有意义的路径 |

### 结果

```bash
SEED_CLC_BOOTSTRAP_STRICT=1 node tests/bootstrap/test-clc-bootstrap.js
#   Summary: 9 passed, 0 failed, 0 skipped
```

从"10 passed（含 1 条静默 SKIP）"变成"9 passed / **0 skipped**"——**数字变少，可信度变高**。

### 顺带的收益：路径 A / B 也变强了

把 stage0 换成"与种子代码生成一致"的编译器之后，另两项验收同时提升：

| 项 | 重建前 | 重建后 |
|---|---|---|
| 路径 A `生成 C 相同` | `no`（只有行为一致） | **`YES`**（生成的 C **逐字节相同**） |
| 路径 B 可比较用例 | `12/12`（签入编译器连 `range` 都编不过，该项 `FAIL(gcc)`） | **`13/13`**（`range` 也通过） |

原因很直接：老 stage0 缺少整数快速路径、`range`、try/catch 等实现，
它生成的 C 与新种子描述的代码生成**本来就不可能一致**。
`C-eq` 从 `no` 变成 `YES` 说明"签入编译器 ↔ 种子"这一环现在是**真正对齐**的。

> **教训**：本项目里凡是"静默返回 / 静默跳过"的地方，都要顺手确认它**没有在掩盖问题**。
> `sl_v_len` 静默返回 0 掩盖了 §9；定点项的 SKIP 掩盖了 stage0 漂移。
> 判断自举是否真的健康，请用 `SEED_CLC_BOOTSTRAP_STRICT=1`。

---

## 12. `class` 的代码生成：从「从未跑通的草图」到完整可用

严格说这一节不是"缺陷修复"而是**功能补齐**，但它改动的是同一处代码生成
（`gCompileClass`）与同一份共享运行时（`tools/clc/sl_runtime.h`），
所以在这里留一条索引。完整设计、逐条探针结果都在
**[docs/CLC_CLASS_STATUS.md](CLC_CLASS_STATUS.md)**；
当时暴露出的解释器缺陷（三层 `super` 栈溢出）已在 §13 修复。

一句话概括改动：

| 层 | 改动 |
|---|---|
| 运行时 | 新增可调用值变体 `SL_FN` + `sl_fn` / `sl_v_has_method` / `sl_v_call_method` / `sl_v_call_fn` / `sl_rt_no_super` |
| 代码生成 | 方法（含 `init`）编成统一签名的独立函数 `sl_v_meth_<Cls>_<m>(__self, _args, _argc)`；新增方法表安装器 `sl_v_class_meth_<Cls>` 与构造期 init 运行器 `sl_v_class_init_<Cls>`；`super` 在编译期沿继承链解析到具体类 |
| 内置名撞车 | `a.add(5)` 这类"用户方法名 = 内置方法名"降级成 `sl_v_has_method(...) ? sl_v_call_method(...) : <内置>`（类实例是 `SL_MAP`、Set 是 `SL_PTR`，运行时分得开） |
| 前向声明 | 类没写 `init` 时，构造函数形参要**沿用父类的** —— 否则声明 `SlValue Dog(void)` 与定义 `SlValue Dog(SlValue n)` 冲突（`conflicting types for 'Dog'`） |

验收（2026-10-15）：

```
npm run verify:clc-feature class    # 12 条：全部 PASS
npm run verify:clc-feature          # 43 条：43/43 与解释器一致（零分歧、零缺口）
```

> 改动 `sl_runtime.h` 不影响自举不动点（头文件不参与 `.c` 文本比对）；
> 改动 `gCompileClass` 的代码生成也不影响 —— 编译器自身源码里**没有 class 定义**，
> 所以它编译自己时 `gCompileClass` 根本不执行。实测重建 stage0 后
> `boot1.c ≡ boot2.c ≡ boot3.c` 逐字节相同。
>
> （对比 §9 的逻辑运算符改动：那条路径**编译器自己大量用到**，所以重建时
> `boot1.c ≠ boot2.c`（旧 stage0 用旧代码生成）而 `boot2.c ≡ boot3.c` —— 后者才是不动点判据。）

## 13. 解释器缺陷：`super` 按「实例的父类」解析，三层继承时栈溢出

这条与 CLC 无关，是 **AST 解释器**（`src/core/interpreter.ts`）自身的缺陷，
由 §12 的 class 补齐工作暴露出来（探针 `class-deep-super`）。

### 症状

```seed
class A { init() { this.s = "A" }              speak() { return this.s } }
class B extends A { init() { super() this.s = this.s + "B" } speak() { return super.speak() + "B" } }
class C extends B { init() { super() this.s = this.s + "C" } speak() { return super.speak() + "C" } }
c = C()
print(c.s)
print(c.speak())
```

解释器报 `Runtime Error: Maximum call stack size exceeded`（CLC 输出 `ABC` / `ABCBC`）。

### 根因

`evaluateSuperCall` 用 **实例**的 `superClass` 决定从哪一级开始找：

```ts
let currentClassName = thisValue.superClass;   // ← 实例的父类，不随「当前执行哪个类的方法」变化
```

于是 `C.init` 里的 `super()` 找到 `B.init`；进入 `B.init` 后 `this` 仍是同一个实例，
`thisValue.superClass` 依旧等于 `B` → `super()` 又解析回 `B.init`，无限递归。
两层继承碰巧不出问题（只会找一层），所以此前一直没暴露。

### 修复

`super` 必须从「**当前正在执行的方法所属的类**」的父类开始找。
解释器在方法环境里写入一个内部绑定 `__class__`（方法所属类名），
`evaluateSuperCall` 用它取代 `thisValue.superClass`：

```ts
const ownerName = this.environment.has('__class__')
  ? (this.environment.get('__class__').value as string) : undefined;
let currentClassName: string | undefined;
if (ownerName && this.environment.has(ownerName)) {
  const ownerClass = this.environment.get(ownerName);
  currentClassName = ownerClass.type === 'class' ? ownerClass.superClass : undefined;
} else {
  currentClassName = thisValue.superClass;   // 兜底：无方法所属类信息时退回旧行为
}
```

`__class__` 要在**每个**创建方法环境的地方写入（`evaluateCall` 的 init、
`evaluateSuperCall` 的递归调用、`evaluateMember` 的两处 `boundFn`），
并且 `executeFunctionDef` 建函数环境时要像透传 `this` 一样透传它
（方法体执行在函数自己的环境里，父链指向闭包而非方法环境）：

```ts
if (previousEnv && previousEnv.has('__class__')) {
  funcEnv.define('__class__', previousEnv.get('__class__'));
}
```

递归调用父类方法时，新方法环境的 `__class__` 设为**父类**名，`super` 才能继续往上找。

### 验证

```bash
node dist/cli.js <三层 super 用例>     # 输出 ABC / ABCBC（与 CLC 一致）
npm run verify:clc-feature class      # 12/12 一致（class-deep-super 已从 knownDivergence 转正）
npm test                              # 1392/1392
```

## 14. `match` 的模式补齐：范围 / 或模式 / 守卫

与 §12 同类：不是"缺陷修复"而是**功能补齐**，但改的是同一批文件
（种子 `clc_cli_full.seed` + 共享运行时 `sl_runtime.h`），所以在这里留一条索引。

切片 1（此前）只有**字面量模式**（数字/字符串/布尔）+ 通配 `_`。
本次补上三种，全部与解释器语义对齐：

| 模式 | 语法 | 编译成 |
|---|---|---|
| 范围 | `1..10` | `sl_v_in_range(subj, sl_int(1), sl_int(10))` |
| 或 | `1 \| 3 \| 5` | `sl_v_or(cond1, sl_v_or(cond2, cond3))` |
| 守卫 | `<pattern> if <cond>` | `sl_v_and(<patternCond>, <cond>)` |

### 四个改动点

**① 词法器：`..` 与小数点的歧义**

`1..10` 原先会被数字扫描吃成 `NUMBER "1."` + `DOT` + `NUMBER 10`。数字扫描改成
**只有 `.` 后面紧跟数字才算小数**：

```seed
if i < srcLen && charAt(source i) == "." && i + 1 < srcLen && isDigit(charAt(source i + 1)) {
```

同时新增 `..` → `RANGE` token（放在 `.` → `DOT` 之前）。

**② 解析器：拆成两层**

`parseMatchPattern`（或模式，最低优先级）→ `parseMatchPrimaryPattern`（范围/字面量/通配）。
与解释器的 `parseOrPattern` / `parsePrimaryPattern` 一一对应。范围只在 **NUMBER 之后**
才尝试（解释器亦然），所以 `"a".."z"` 在两边都是语法错误。

case 解析加守卫：`if pPeek().type == "IF" { pAdvance() guard = parseExpr() }`。

**③ 代码生成：抽出 `gMatchCond` 递归**

原先把「模式 → 条件」写死在 match 的循环里。现在抽成可递归的函数
`gMatchCond(pat, subj)`，返回**返回 SlValue 布尔**的 C 表达式（与 `sl_v_eq` 同约定，
调用方统一 `sl_to_bool(...)`）。组合子直接用 `sl_v_and` / `sl_v_or` —— 这里是函数调用，
但两个操作数都是**无副作用**的纯表达式（主体已由 `isSimpleMatchSubject` 保证是
标识符/字面量），所以不存在 §9 那种"急切求值让护栏失效"的问题。

主循环还有一处细节：**只有「通配且没有守卫」才是真正的兜底分支**，可以直接替换三元链。
带守卫的通配（`_ if cond => ...`）在条件不成立时要继续看后面的 case（解释器是 `continue`），
最终落到 `sl_rt_no_match()`。

**④ 运行时：`sl_v_in_range` 的类型门槛**

范围模式**只对 number 生效**（解释器 `if (value.type === 'number')`）。
如果直接拼 `sl_v_ge(v, lo) && sl_v_le(v, hi)`，`sl_v_ge` 对「字符串 vs 数字」会走
`sl_to_int(...)` 转换，于是 `"5"` 会落进 `1..10` —— 与解释器不一致。
所以新增一个显式挡类型门槛的助手：

```c
static SlValue sl_v_in_range(SlValue v, SlValue lo, SlValue hi) {
    if (v.type != SL_INT && v.type != SL_DBL) return sl_bool(0);
    return sl_bool(sl_to_dbl(v) >= sl_to_dbl(lo) && sl_to_dbl(v) <= sl_to_dbl(hi));
}
```

### 连带：纯度分析也要看 guard

`hasSideEffectCall`（自动记忆化的纯度判定）与 `hasCallTo`（递归判定）原先只遍历
`c.body`，**漏了 `c.guard`**。守卫是表达式，可能有副作用或递归调用 ——
漏掉会把不纯函数误判为纯、进而错误地记忆化（副作用只会跑一次）。两处都补上了。

### 验收（2026-10-15）

```
npm run verify:clc-feature match    # 15 条：全部 PASS（原 8 条 + 新增 7 条）
npm run verify:clc-feature          # 50 条：50/50 与解释器一致
```

新增的 7 条覆盖：基本范围、**含两端**（`1` 与 `3` 都要落进 `1..3`）、或模式、
**或模式里嵌范围**（递归）、通配 + 守卫、**守卫不成立时继续看后面的 case**、
**类型门槛**（字符串 `"5"` 不落进 `1..10`）。

### 仍未实现（有意留待后续切片）

解构模式（数组 `[a, b]` / 对象 `{x}`）、类型模式（`x is T`）、标识符绑定
（`n => ...` 把主体绑到 `n`）。注意解释器的 **guard 在绑定环境建立之前求值**
（`evaluateMatch` 里 guard 求值早于 `define`），所以即使将来支持绑定，
guard 里也看不到绑定变量 —— 与解释器保持一致。

## 15. 缺陷 J / K：形参缺类型标注导致的段错误；StringBuilder 重赋值不重置 `.len`

本节两个缺陷都是在实现 CLC 的 `import`（编译期内联）时暴露出来的，
一个是**种子侧**（缺标注），一个是 **TS CLC 代码生成侧**（既有缺陷）。

### 15.1 缺陷 J：种子形参缺类型标注 → TS CLC 产物**一启动就段错误**

**症状**：路径 C（`npm run verify:clc-ts`）**18/18 全挂**，但**不是**在 gcc 处挂 ——
TS CLC 能生成 C、gcc 也能构建出 `stage_c.exe`，问题出在该可执行文件**运行时**：
连 `print("hello")` 都编不出来（段错误，exit 139）。

**误导性线索**：不带 `-Wno-int-conversion` 等 relax 标志直接跑 gcc，会看到
**214 个** int→指针转换错误。验收工具带了 relax 标志，所以它看到的不是这些错误。
（交接笔记曾把这个现象描述为"214 个 gcc 类型推断错误"——描述没错，但**归因错了**。）

**根因**：`selfhost/clc/clc_cli_full.seed` 里

```seed
fn expandImports(impProgram impBase impSeen) { … for impStmt in impProgram.body { … } }
```

**三个形参都没有类型标注**。TS CLC 的形参推断只认**用法证据**
（字符串内置函数首参、`len`/`push`/`map`/`filter` 首参、赋值字面量、调用点实参），
**成员访问（`impProgram.body`）不算证据** → 形参全落默认 `long long`。
于是 `exprType(impProgram)` 不是 `SlMap*`，`for … in <成员访问>` 的降级
（`src/cli.ts` 的 `iterIsMember` 分支）走了**非 SlMap 那一侧**，生成：

```c
SlArray* _fit_impStmt = sl_to_int(sl_map_get(sl_impProgram, "body", sl_int(0)));  /* 把数组值当整数读 */
for (int _i = 0; _i < sl_arr_len(_fit_impStmt); _i++) { … }                       /* 对垃圾指针取长度 */
```

`sl_to_int` 拿到的是数组的 `SlValue`，转出来的整数是垃圾 → `sl_arr_len(垃圾)` 解引用 → 段错误。

**修法**：给形参补类型标注（`skipTypeAnnotation` 认得任意单个类型名）：

```seed
fn expandImports(impProgram: any impBase: string impSeen: set) { … }
```

同批的 `importResolve(impBase: string impRaw: string)` 也补了 ——
它的 `impRaw` 同样被误推成 `long long`，只是靠 64 位指针恰好能 round-trip 才没炸。

**二分过程（可复用）**：给 8 个 import 函数**逐个/分组加标注**再跑「TS CLC 编译种子 →
gcc → 运行 hello」：

| 变体 | 结果 |
|---|---|
| 原样（无标注） | 段错误 139 |
| 标注 {parseImportStmt, parseExportStmt, importDirOf, importJoin} | 仍 139 |
| 标注 {importDropLast, importNormalize, importResolve} | 仍 139 |
| **标注 {expandImports}** | **通过** |
| 标注全部 8 个 | 通过 |

⚠️ **不要用"删函数"来二分**：`parseStatement` 调 `parseImportStmt`、
`compileToC` 调 `expandImports`，删掉会留下悬空调用、让 gcc 报未定义符号，
结论会被污染。**按"给子集加标注"二分才干净。**

**对路径 A/B 无影响**：`tools/strip-type-annotations.js` 会把标注擦掉
（只在原位置留一个空格），擦除后生成的 C 逐字节不变 → 路径 B 不动点仍 **C=235710**。

**教训**：**给 `clc_cli_full.seed` 加函数时，形参标注本身就是正确性的一部分。**
传 map / array / set / 字符串的形参一律要写 `: any` / `: array` / `: set` / `: string`，
不能指望"用法推断"——它看不见成员访问。

### 15.2 缺陷 K：StringBuilder 优化在"整体重赋值"时不重置 `.len`（既有缺陷）

**症状**：while 循环里对"被 StringBuilder 跟踪的字符串变量"做**整体重赋值**后，
结果**静默错误**。

**最小复现**（SeedLang → TS CLC → gcc → 运行）：

```seed
fn tail(s) {
  seg = ""
  i = 0
  n = len(s)
  while i < n {
    c = charAt(s i)
    if c == "/" { seg = "" } else { seg = seg + c }   // 整体重赋值
    i = i + 1
  }
  return seg
}
print(tail("ab/cd"))   // 期望 cd，实际得到空串
```

**根因**：`src/cli.ts` 的 StringBuilder 改写里

```js
sbBody = sbBody.replace(new RegExp(`\\bsl_${v}\\b`, 'g'), `_sb_${v}.data`);
```

是**无差别**替换，于是 `seg = ""`（不是 append，是整体赋值）被改写成
`_sb_seg.data = strdup("")` —— **`.data` 换了，但 `.len` 仍停留在旧值**。
之后 `sl_sb_append` 用 `sb->len` 当写入偏移，从**错误的位置**写：
轻则结果错，重则堆越界。

**影响面**：CLC 的**编译期 import 内联在 TS CLC 产物下永远失败** ——
种子里的 `importNormalize` 正是这种写法（`impSeg = ""`），
于是 `importResolve` 返回空路径，报 `Import error: module not found: `（路径为空白）。
路径 A/B 不受影响（种子自己的编译器没有这个优化）。

**该缺陷在 `HEAD` 就存在**，不是本次引入 —— 只是之前没有代码走到这条路径。

**修法**：这类循环**放弃该优化**、回退朴素 `sl_strcat_inplace` 代码生成
（在 `strBufVars.size > 0` 分支里加一条 `sbVarReassigned` 检查，
与既有的"循环体含嵌套循环则放弃"同一位置）：

```js
const sbVarReassigned = [...strBufVars].some((v) =>
  new RegExp(`\\bsl_${v}\\s*=\\s*(?!sl_strcat_inplace)`).test(bodyCode));
if (sbVarReassigned) return `${pad}while (${cond}) {\n${bodyCode}\n${pad}}`;
```

回归：`tests/unit/test-compile-to-c.js` 的
`while-loop string reset (StringBuilder opt must resync length)`。

### 15.3 验收

路径 A **20/20**；路径 B **13/13 + 不动点 gen4（C=235710）**；路径 C **18/18 + 7/7**；
探针 **56/56**（import 组 6/6）；`npm test` **1392/1392**；
`tests/unit/test-compile-to-c.js` **114 passed / 0 failed / 1 skipped**（115 条）。

⚠️ 注意 `npm test` 是 **Standard 模式**，**不跑 TIER_FULL 的 `test-compile-to-c.js`** ——
改了这个文件要单独 `node tests/unit/test-compile-to-c.js`，
并同步 `tests/test-suite.js` 里的 `expected`（当前 115）。

## 16. 一轮「语料覆盖度」系统排查（299 个 `.seed` 全量差分）

### 16.0 先建度量：差分模式 + 诊断工具

以前没有"CLC 在真实语料上到底能跑多少"的度量，只能靠零散案例。本轮先补工具：

- `tools/diff-engines.js --clc [--jobs N]` —— 三路对比
  （**解释器 / CLC 编译出的二进制 / 直接跑**），按结果分类。
  分类口径：`match` / `build-fail` / `divergent` / `unsupported` /
  `interp-builtin-gap` / `gui-skip` / `timeout`。
- 诊断工具 6 个（都**异步 `spawn`**，见下）：`scan-clc-errors.js`、
  `type-hole-correlate.js`、`find-missing-runtime-fns.js`、
  `classify-build-fails.js`、`probe-ptr-mismatch.js`、`type-trace-aggregate.js`。

⚠️ **`spawnSync` 在本机调 gcc 会间歇 `EBUSY`**（Windows ConPTY 沙箱），
所以这些工具一律用异步 `spawn`。同源问题见 `tests/unit/test-compile-to-c.js`
改用 `execFileSync` 的那次修复。

**全量一次约 9–12 分钟**：299 个文件 × 单例 ~10 s ÷ 8 并发。
单例耗时分解（实测）：解释器 0.76 s + CLC 编译 4.58 s + gcc 4.07 s + 跑二进制 0.63 s，
而 **`user` CPU 时间不到 0.3 s** —— 瓶颈是**进程启动**，不是计算。

### 16.1 最大收益来自「让编译器如实报告」（机制级）

**症状**：175/299 个文件 `build-fail`，但**看不出原因**。

**根因**：编译器回退链 `cl → gcc → clang → tcc` 每步 `catch { /* try next */ }`，
把真实诊断**全部吞掉**。更糟的是**降级成功也不告知** —— gcc 拒绝、tcc 通过时，
用户拿到一个二进制，完全不知道 gcc 说了什么。

**修法**：
1. 记录每次尝试，区分 `missing`（ENOENT/EACCES，真没装）与 `failed`（跑起来了但拒绝）；
2. 全军覆没时打印各编译器的真实 `error:` 行；
3. **降级成功但有编译器拒绝时主动警告**；
4. `SEED_CLC_STRICT_BUILD=1` → 这种情况直接 `exit 4`（默认保留降级行为）。

**效果**：`build-fail` **175 → 94**（其中 32 个变成显式 `unsupported`，19 个变成 `match`）。
**这是本轮收益的绝大部分来源。**

> 教训：**"静默降级"是最贵的缺陷**。它不产生错误信息，只产生"看起来正常"。
> 本项目已有多次同类记录（`sl_v_len` 对非数组静默返回 0、自举定点项静默 SKIP）。

### 16.2 嵌套函数定义 → 硬拒绝

CLC 不支持函数体内再定义 `fn`。原行为是**静默生成错代码**，两种表现：
`fn dfs` 被整个丢掉（调用点仍生成 `sl_dfs(...)`）；
更隐蔽的是 `fn find(x)` 被丢掉后 `find(x)` 落到内置数组版 `sl_arr_find(arr, undefined)`
—— `undefined` 是个 C 标识符，直接 `'undefined' undeclared`。

改为 `throw new ClcCompileError`，退出码 2，消息点名函数并给修法。

### 16.3 柯里化调用 `f(x)(y)` → 硬拒绝

`cExpr` 的 Call 分支在拿不到被调用者名字时**兜底成字面量 `unknown`**：
```ts
const name = typeof calleeName === 'string' ? calleeName : (calleeName.name || 'unknown');
```
于是 `make(4)(5)(6)` 生成 `sl_unknown(6)` —— 一个从未定义的符号。

**踩坑**：第一版预检的递归键只列了**语句字段**
（`body`/`thenBranch`/`callee`/`arguments`…），而 `result = make(4)(5)(6)`
的表达式在 **Assignment 的 `value`** 字段里 → **检测完全没触发**。
**写 AST 遍历时，语句键和表达式键都要列。**

### 16.4 缺陷 L：异常值的类型链（三处，缺一不可）

```c
static long long sl_exception_val = 0;   // ① 运行时：存成 long long
sl_exception_val = "x";                  // ② throw "x" —— 把 char* 赋给它
long long sl_e = sl_exception_val;       // ③ catch 绑定 e 也是 long long
```
实测这是全语料 `build-fail` 的**最大单一来源**（按首个错误统计占 54%）。

**修法**：
1. `sl_exception_val` 改为 `char*`（设计上就是"抛出值的字符串形式"）；
2. Throw 分支按 `exprType` 装箱后转字符串
   （装箱规则抄自 `cExpr` 的 ArrayLiteral 分支：`sl_str`/`sl_box_arr`/`sl_map`/`sl_dbl`/`sl_ptr`/`sl_int`）；
3. catch 绑定改 `char*`，**并且必须 `stringVars.add(catchParam)`** ——
   只改声明不改登记的话 `exprType(e)` 仍返回 `long long`，块内对 `e` 的字符串操作照样生成整数访问。

**连带缺陷**：`hasResult` 的自动打印写死
`printf("%lld\n", (long long)sl_result);`，于是**字符串 `result` 被当整数打印**，
输出垃圾地址值（`error_finally.seed` 打出 `2268109333280`）。
改为按 `varType('result')` 选格式（规则与 `print()` 的 cExpr 分支一致）。

**效果**：`build-fail 134 → 120`（**−14**），`match 103 → 110`。
`error_finally.seed` → `catch-finally`，与 `EXPECT` 一致。

### 16.5 缺陷 M：CONST 提升漏判自增

```c
const long long sl_counter = 0;   // 提升成了 const
sl_counter++;                     // gcc: increment of read-only variable
```
"是否在别处被再次写入"的检查**只匹配 `sl_x = …`**，漏了 `x++` / `x--` / `x += …`。
抽出 `isReassigned(code, name, initVal)` 补一条
`\bsl_<name>\s*(?:\+\+|--|[-+*/%&|^]=|<<=|>>=)`。

> ⚠️ 由此发现**早期几轮的 `clc:match` 分类不可靠**：
> `retry_pattern.seed` 当时就编不过却被记为 `match`（换两份头文件都复现、判定稳定）。
> **`clc:match` 这类"没报错"的结论要抽验，别只信汇总计数。**

### 16.6 缺陷 N/O：计算成员访问 `obj[k]` 的读写两侧

**读侧**（约 4960 行）与**写侧**（Member 赋值分支）都**只在 `if (!t.computed)` 里处理映射**
—— 于是**方括号写法 `cache["k"]` 永远落到数组路径**，点号写法 `cache.k` 才正确。

```c
SlArray* sl_cache = 0;                              // ❌ 声明成数组
sl_cache = ({ SlMap* _obj_1 = sl_map_new(4); … });  // ✅ 赋值却是 map
```

**写侧修法**：在 `if (!t.computed)` 之后补计算属性的 map 分支，key 按类型装箱。
**读侧修法**：key 的转换按类型判断（`sl_map_get` 的 key 形参是 `const char*`，
字符串 key 必须原样传；只有整数 key 才 `sl_str_from_int`）。

**效果：`build-fail` 零变化（120 → 120）。**
最小复现修好了，但语料一个都没动 —— 因为语料里 `cache` 是**函数局部变量、被箭头函数捕获**，
变成闭包上下文字段 `_c->cache`，而判据查的是 `exprType(t.object)` / `objectVars`，
对 `_c->xxx` 这种 Member 形态不生效。

> **教训（本轮最重要）：最小复现能修好 ≠ 语料会改善。改完必须用全量差分复核。**

### 16.7 缺陷 P：映射没有「值类型表」（新增 `mapValueTypes`）

读取路径写死 `sl_to_int(sl_map_get(...))`，于是映射里存**字符串/数组/映射**时
整条读取都被当整数 —— 实测 `cache[key].timestamp` 生成
`sl_map_get(sl_to_int(sl_map_get(...)), "timestamp", …)`，对映射调 `sl_to_int`。
这是**静默错值**类（值本身合法时也照样给错），比编译失败更危险。

**修法**（照 `arrayElementTypes` 的模式，4 处）：
1. 声明 `mapValueTypes = new Map<string, string>()`；
2. 分析阶段 Assignment 分支登记 `localExprType(v)`（用"允许把默认 `long long` 细化为具体类型"的写法）；
3. `exprType` 的 computed Member 分支查表返回；
4. 读取路径按类型解箱（`.sval`/`.aval`/`.mval`/`.dval`/`sl_to_int`），
   默认值由 `sl_int(0)` 改为 `sl_null()`（缺失键 → null，与解释器一致）。

**效果**：`build-fail 119 → 118`，**`match 110 → 111`**（本轮唯一真正修好的文件）。

### 16.8 边际收益曲线（**本节最重要的产出**）

| 阶段 | build-fail | match |
|---|---|---|
| 基线 | 175 | 103 |
| ① 编译器不再吞报错 | 94\* | 122\* |
| ② 异常值类型链 | 120 | 110 |
| ③ map 索引读写 | 120 | 110 |
| ④ computed 访问不覆盖映射 | 119 | 110 |
| ⑤ mapValueTypes | **118** | **111** |

\* ①的 94/122 **不可靠**（见 16.5 的分类问题）。**可信区间是 ② 之后的 120 → 118。**

```
① 机制级修复  → −81
② 单点修复    → −14
③④⑤ 逐层修复 → −1 / −1 / −1
```

**结论：剩下的 118 个是「每文件多层缺陷叠加」。**
`scn_advanced_memoization.seed` 是标本：gcc 错误 **11 → 5 → 3**，每修一层露一层，
最后卡在 `_c->mapper(sl_arg)`（调用被捕获的闭包）。

**下一步的判断依据**：③④⑤ 三轮共改 6 处 codegen、耗时数小时、只换回 1 个 match。
继续逐层补 codegen **不划算** —— 除非先确认某个机制是**多个文件的共同瓶颈**。

### 16.9 三次被实测推翻的假设（**方法论**）

| 假设 | 实测结果 |
|---|---|
| "高阶函数是一大块" | 只占 **2** 个文件 |
| "类型推断是主因" | 是**症状**，根因是闭包/异常值等上游缺陷 |
| "**CLC 不支持闭包**，应明确拒绝" | **完全错误** —— 闭包（含变量捕获）能正常工作 |

第三条尤其危险：动手前写了最小用例验证，结果
`arr.map((x) => x*2)`、`return (x) => x+1`、`n=10; return (x) => x+n`、
闭包捕获数组 `arr[i]` **全部正确**。若按原计划实施，
会误伤这 4 类正常用例**以及语料里大量 `clc:match` 的文件**。

> **凡是准备做「大范围行为变更」（如拒绝某类输入），必须先用最小用例确认该类输入真的不被支持。**

真正的问题是**闭包参数的类型不从调用点传播**：
闭包边界是无类型的 `long long`（`sl_closure_call1(SlClosure, long long)`），
调用点 `g("a")` 把字符串强转成 `long long`，闭包体内 `sl_str_from_int(sl_k)` 再转回字符串
→ 查不到 → 返回默认值。这是闭包 ABI 的固有限制，未修。

### 16.10 验收

| 项 | 结果 |
|---|---|
| `npm test` | 全绿 |
| 路径 A（`tools/clc-bootstrap-acceptance.js`） | **20/20** |
| 路径 B（`tools/clc-seed-bootstrap.js --chain 8`） | **13/13 + gen4 逐字节不动点**（C=235710） |
| 路径 C（`tools/clc-ts-acceptance.js`） | **18/18 + 7/7** |
| 全量差分 | `build-fail 118 / match 111`（299 个） |

⚠️ **改 `src/cli.ts` 的类型推断会改变生成的 C，必须跑三条自举路径复核。**
（npm 脚本名是 `verify:clc-seed` / `verify:clc-ts`，实际文件是
`tools/clc-seed-bootstrap.js` / `tools/clc-ts-acceptance.js`。）

⚠️ **本仓库可能有并行会话在提交**。回答"某问题是否已修"前先看 `git log` ——
本轮就有两个我记录但未修的问题（零参数 `init()`、EBUSY 假失败）被并行会话修掉了。
