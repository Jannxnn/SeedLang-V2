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

**现状（2026-11-24，语义又推进了一轮）**：越界**写**不再是「忽略」，而是
**扩 len、空洞补 `sl_null()`**，与解释器/VM 对齐 —— 上面那段的
`a[5] = 9` 之后 `len(a)` 是 **6**、`a[3]` 读到 **`null`**（整数上下文里是 0）。
对应的运行时改动：`sl_arr_extend_to` + 三个 setter 的越界分支，
`sl_arr_set_i64_checked` 也从「忽略」改成「扩 len」。
打印侧同时改走 `sl_display_str`（见 `notes/seedlang-scope-and-array-semantics.md`），
所以 `print(a[3])` 输出 `null` 而不是 `0` 或堆垃圾。

**再推进（2026-11-24 同日）**：**负下标**三后端对齐 —— 解释器 `a[-1]` 取末元素
（`effectiveIndex = index < 0 ? len + index : index`），CLC 的五个读路径
（`sl_arr_get_slow` / `get_dbl` / `getval` / `get_i64_checked` / `get_i64_raw`）
与字符串的 `sl_str_charAt` / `sl_codePointAt` 都补了回溯；VM 四处 `ARRAY_GET` 同步。
写入仍按解释器语义忽略负下标。ACAE 剥过的循环里，**含算术**的下标
（`a[i-1]`）也改走带守卫的 `sl_arr_get_i32_at`（纯循环变量下标保持裸读，原因见
`notes/seedlang-particle-bottleneck.md` 的「ACAE 读守卫的取舍」）。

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
> 后者已于 2026-12-02 彻底修掉：哈希不一致改为默认 FAIL，并新增零二进制依赖的
> `npm run verify:clc-fixedpoint`（详见 `BOOTSTRAP_STATUS.md` §1.1 的"四层不可能失败"）。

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

## 17. 路径追踪暴露的三处类型推断缺陷（浮点数组 / 跨函数全局）

写 `scratch/pathtrace2.seed`（迭代式 path tracer）时，CLC 生成的 C 出现
"图全黑 / 法线截断 / 堆损坏"三类症状。逐层定位后是**三个独立缺陷**，
都不是演示脚本的问题。

### 17.1 形参数组的元素标注不参与返回类型推断

```seed
fn vdot(a: [double] b: [double]) {
  return a[0]*b[0]+a[1]*b[1]+a[2]*b[2]
}
```
生成 `static inline long long sl_vdot(...)` —— 点积被截断成整数。
同源问题让
```seed
fn vcross(a: [double] b: [double]) {
  return [a[1]*b[2]-a[2]*b[1] ...]
}
```
生成 `sl_arr_from_ints((long long[]){...})` —— 叉积恒为 0，法线全废。

**根因**：`localExprType` / `exprType` 的 `Member(computed)` 分支只查
`localArrays` / `arrayVars`，而**形参不在这些集合里**（`analyzeFunctionTypes`
末尾会把形参删掉）。于是 `a[0]` 落回默认 `long long`。
只有当文件里**恰好存在同名顶层数组变量**时才"碰巧"推对（这也是最小用例
一度复现不出来的原因：`a`/`b` 是全局数组时反而正确）。

**修复**：两处 `Member(computed)` 都加"当前函数形参的显式元素标注"查询
（`funcParamAnnotElemTypes`），优先级高于按用法推断。

**顺带补的传播**：`return vmul(a, s)` 这类"返回另一个用户函数调用"的数组，
元素类型沿调用链传播（`funcReturnArrayElemTypes`）。缺这条时 `vunit` 没有
元素类型结论，`hx = nn[0]` 仍会把法线截断。

### 17.2 顶层数字字面量没有预登记 ⇒ 跨函数读写全局 double 被推成整数

```seed
gA = 0.0
fn setA(v) { gA = v }
fn useA() { x = gA
  return x }          // 期望 double，实际 long long：1.5 → 1
```

**根因**：`analyzeFunctionTypes` 之前有一轮"顶层容器类型预登记"，但
`isLit` 只认字符串/数组/对象字面量，**不认数字字面量**。`gA = 0.0` 要到
函数分析**之后**才进 `floatVars`，于是函数体内 `x = gA` 推成 long long。

**修复**：把 `NumberLiteral` / `Number` 纳入预登记（只影响 `double` 结论，
整数字面量仍走默认）。

### 17.3 函数退出时把"写穿到全局"的数组当成局部释放（堆损坏）

SeedLang 的语义（解释器实测）：函数内 `x = ...` 若 `x` 是**外层已存在的
变量**，就是修改外层变量；只有新名字才是局部。

```seed
count = 0
fn bump() { count = count + 1 }   // 解释器：count=2
```
CLC 的 `shadowTopLocal` 为了保住这个语义，对"局部与顶层同类型"一律**不声明
同名局部**（写穿全局）。但函数收尾的清理列表仍把 `cc` / `nn` 当成局部数组
`sl_release_arr(...)` —— 于是把全局数组释放掉，调用方再读就是 use-after-free。
路径追踪跑到第 4 个像素就 `0xC0000374`（堆损坏）。

**修复分两步**：
1. 新增 `topGlobalsSharedAcrossFuncs`（**被其它函数引用过的顶层名**）：
   这类名字必须写穿全局，不能 shadow。原判据只覆盖容器，这里扩到**标量**
   ——否则 `gA = v` 会被声明成同名局部，全局永远不更新（实测 `r=0` 而非 4.5）。
2. 其余"函数内首次出现即写"的名字（`hitScene` 的 `cc = [...]`）按
   `funcFirstTouchWrite` 判定为**本函数新局部**，声明同名局部并正常释放。
   `count = count + 1` 首次出现是**读**，仍写穿全局，累加器语义不变。

> 教训：`shadowTopLocal` 的"同类型不 shadow"和函数收尾的"释放所有局部"
> 是**两个必须同口径**的判断。只改一处就会出现"声明成全局、释放当局部"。

### 17.4 附带发现：CLC 不释放表达式临时数组

`sl_vadd(a, sl_vmul(b, s))` 里 `sl_vmul` 的结果没有任何释放点。递归 + 数组
返回的路径追踪每条路径泄漏几十个 `SlArray`：320x240/24spp 实测 **8.6 GB**
并开始换页。这是 CLC 没有临时值所有权模型的固有限制，不是本轮能修的。

**演示的应对**：改成**迭代式** path tracer（标量 + 全局命中记录，无递归、
热路径零数组分配），内存恒定在 **25 MB**，同时快一个量级。
这不是绕开类型缺陷 —— 缺陷本身已在 17.1–17.3 修掉。

### 17.5 验收

见本轮回归结果（`npm test` / 三条自举路径 / 特性探针 56/56）。

## 18. `pow` 的代码生成无条件强转 `long long`（类型推断与代码生成不一致）

### 18.1 现象

路径追踪的色调映射用 `pow(x, 0.4545)` 做 gamma，结果整幅图**全黑**。查生成
的 C：

```c
double sl_rr = (long long)pow(sl_xr, 0.4545);   // 0.42 → 0
```

变量声明成了 `double`，**表达式本身却已经被截断**。同一现象在塑料材质的
高光 `pow(nh, 48.0)` 上重复出现（高光永远消失）。

### 18.2 根因

`pow` 的类型推断是"首实参 double ⇒ double"，而且**两处都写对了**：

| 位置 | 判据 |
| --- | --- |
| `exprType`（src/cli.ts ~3900） | `powArgs[0]` 是 double ⇒ `double` |
| `localExprType`（src/cli.ts ~5387） | `callArgs[0]` 是 double ⇒ `double` |
| `abs` / `min` / `max` 的代码生成 | 都按首实参类型选 `fabs`/`llabs`、`fmin`/`sl_min` |
| **`pow` 的代码生成**（src/cli.ts ~13058） | **无条件 `(long long)pow(...)`** ← 唯一漏掉的一处 |

于是"推断说是 double、生成的表达式却先截断成整数"。这比推断错更隐蔽：
`str()` 打印出来是 `0` 而不是 `0.42`，但没有任何类型错误。

### 18.3 修复

代码生成与 `abs` 对齐，按首实参类型分流：

```ts
const powArgExpr = (expr.arguments || expr.args || [])[0];
const powArgType = powArgExpr ? exprType(powArgExpr) : 'long long';
if (powArgType === 'double') return `pow(${args.join(', ')})`;
return `(long long)pow(${args.join(', ')})`;
```

整数底数（`pow(2 10)`）仍然走整数分支，输出 `1024`，不影响既有用例。

> 遗留：**只按首实参传染**，所以 `pow(2, 0.5)` 仍是整数（得 1）。这与两处
> 推断一致，属于"语义不理想但两端一致"；要改需同时动三处，本轮未做。

### 18.4 顺带确认：解释器与原生逐字节一致

修完后用整幅路径追踪做端到端校验（48×36 / 16spp，含 LCG、`sqrt`、`cos`、
`sin`、`pow`、`floor`、字符串拼接、`writeFile`）：

| | 结果 |
| --- | --- |
| 修复前 | 5184 个采样值里 239 个不同，最大差 27 |
| 修复后 | **逐字节 IDENTICAL** |

也就是说之前那 4.6% 的差异**全部**来自 `pow` 截断，不是 libm 与 JS `Math`
的 ULP 差异 —— 后者在本例中恰好没有造成可见偏差。

### 18.5 探针

`scratch/probe-libm.seed` 逐行打印 `cos/sin/pow/sqrt`，用于分开"数学库不一致"
与"代码生成不一致"这两类问题。注意解释器打印 double 是 17 位有效数字、
原生是 6 位（`sl_toString_d`），**数值比对不能直接 `cmp` 文本**，要按数值比。

### 18.6 自举种子里的同一处（未修）

`selfhost/clc/clc_cli_full.seed:3060` 走的是 boxed 代码生成：

```seed
return "sl_int((long long)pow(sl_to_dbl(" + cArgs[0] + "), sl_to_dbl(" + cArgs[1] + ")))"
```

同样把 double 幂截断成整数。修它要改种子并重建 stage0（擦标注 → 编种子 →
gcc boot1 → 迭代到不动点 → 装 boot2），且该文件当时正被并行会话编辑，本轮
未动。**用 CLC 自举链编译带 `pow(double, double)` 的程序会得到与 TS CLC
不同的结果**，排查这类分歧先看这里。

---

## 19. 缺陷 L：`: double` 标注被静默当成 `long long`（渲染竖亮带的真身）

### 19.1 现象

`scratch/scenes/_core.seed` 的 Cornell 房间路径追踪里，球面正中有一条
**硬边竖亮带**，两侧整片纯黑。宽度固定 ~25px，不随球体大小/距离变化。
CPU（`--compile-c`，double）与 CUDA 两条路径**都出现**，所以不是 GPU 后端问题；
关掉 NEE（纯路径追踪）也还在，所以不是光源采样问题。

用单射线探针（`scratch/_raydbg*.seed`）逐弹射打印，看到：

```
fx= 90  b=0 p=(-0.448,-0.046,1.459) n=(-0.498,-0.274,-0.823)
        [bounce] w=(-0.543,0.434,-0.719)          ← 与解释器逐位相同
        b=1 p=(-0.103, 0.037,1.321) n=(0.114,0.181,0.977)
```

`w` 一样、起点一样，**但下一次命中点不在射线上**：它落在球体背面，
即"光线从球内部打回来"。解释器同一像素命中左墙。

### 19.2 根因

生成的 C 签名是：

```c
long long sl_hitScene(long long sl_ox, double sl_oy, double sl_oz, double sl_dx, …);
long long sl_trace   (long long sl_ox, double sl_oy, …);
```

**第一个形参 `ox` 是 `long long`** —— 射线起点的 x 被截断成整数。弹射后
`ox = px+dx*0.0035` 里 `px ∈ [-0.9, 0.9]` 全部截成 0，起点被拉到 x=0：
- `px ≈ 0` 的那一列（球面正中经线）截断恰好无害 → **竖亮带**；
- 其余位置起点落在球体内部 → 光线自交、ping-pong 到 `MAXD` → 纯黑。

为什么标注 `ox: double` 没生效：

1. `src/core/parser.ts` 的 `parseBaseType` 把所有 C 风格类型词归一到 SeedLang 的
   `number`：`double`/`float` → `number`，`int`/`long long` → 也是 `number`。
   **浮点与整数在 AST 里已经无法区分。**
2. `src/cli.ts` 的 `cTypeFromTypeNode` 把 `number` 映射成 `long long`。

于是 `: double` 一律变整数。类型求解器通常能按"用法证据"（参与浮点运算）
把它救回 `double`，所以这个缺陷长期不可见；只有形参**只被读、没有算术证据**
（或被自引用赋值绕住）时才漏出来 —— `trace` 的 `ox` 正好是这种。

### 19.3 修法

保留一位 `isFloat`，语义层仍是 `number`（解释器 / VM / 类型检查都不受影响），
只有 CLC 的 C 类型映射读它：

```ts
// parser.ts
if (words.includes('double') || words.includes('float')) {
  return { kind: 'primitive', name: 'number', isFloat: true };
}
// cli.ts / cTypeFromTypeNode
if (node.isFloat === true) return 'double';
```

修完 `sl_trace(double sl_ox, …)`，竖亮带消失，球面明暗平滑，地面出现接触阴影。

### 19.4 回归

`tests/unit/test-clc-inference-regression.js` 新增 3 条，其中关键的一条**直接断言
解析结果**而不是 C 签名 —— 签名那一层会被求解器掩盖，断言 AST 才守得住
"浮点与整数必须可区分"这个契约：

```js
const prog = parse('fn f(a: double b: int c: string) { print(a) }');
// a.name === 'number' && a.isFloat === true
// b.name === 'number' && b.isFloat !== true
```

撤销 `isFloat` 后这条会失败（实测 6 passed / 1 failed）。

### 19.5 同一事故里暴露的另一个坑：脚本的"静默复用"

排查过程中有两次被脚本骗过：

1. `render-scene.sh` / `probe.sh` 的缓存键只算 `dist/clc_cuda.js` 的哈希，
   改了 `cli.ts` / `parser.ts` 仍命中旧 `.cu` → **"明明修了后端，图一点没变"**。
   现在键里含 `dist/cli.js` + `dist/clc_cuda.js` + `dist/core/parser.js`。
2. `rm -f "$EXE"` + `[ -f "$EXE" ]` 的存在性判据不可靠（`rm -f` 静默忽略失败，
   旧 exe 被占用时仍"通过"检查）→ 渲染的是上一轮场景。判据改成
   **`[ "$EXE" -nt "$CU" ]`**（exe 必须比 .cu 新）。
3. `render-scene.sh` 从场景文件里 `sed` 出 `W/H/SPP`，取不到时带着空值往下走，
   同样静默复用旧产物。现在取不到直接报错退出。

---

## 20. 材质对照：抛光镜面变"透明幽灵"——赋值不能跟着开关搬进 `if`

### 20.1 现象

把金属的粗糙度锥改成**按球体给**（`gSph[kk+8]`，0 = 完美镜面）之后，`rough = 0`
的镜面球渲染成一颗"幽灵"：能看到它后面的地板、后墙，连墙角的竖线都笔直穿过去，
只有边缘一圈淡淡的亮环；球心反射出来的是灰墙。同一份场景把 `rough` 写成 `1e-9`
就完全正常（粉左 / 蓝右 / 黑方块 / 白高光全对）。

`1e-9` 加到 0.5 量级的浮点上在 float 里就是加 0（低于 1 ulp），所以两者的
**反射方向逐位相同** —— 但出图天差地别。

### 20.2 根因

改之前的写法：

```c
rx = dx-kk2*nx   // 反射方向算进 rx/ry/rz
...
dx = rx+(rnd()-0.5)*2.0*rough   // ← 这一步同时完成了"落到镜面方向"和"扰动"
```

我把整段扰动包进 `if rough > 0.0 { … }` 时，把 `dx = rx` 也一起包了进去。
于是 `rough = 0` 时 `dx/dy/dz` **仍然是入射方向**，光线直接穿过球体。

### 20.3 修法

先无条件落成镜面方向，再按参数扰动：

```c
dx = rx
dy = ry
dz = rz
if rough > 0.0 {
  dx = rx+(rnd()-0.5)*2.0*rough
  ...
}
```

### 20.4 为什么难查（下次直接用这几招）

- 生成的 `.cu` / `.c` **看起来完全正确**，两条分支只差一个字符（`>` vs `>=`），
  `diff` 出来只有一行。
- CPU 后端与 CUDA 后端结果**逐位相同**（142.9/138.5/140.1 vs 142.9/138.4/140.1）
  → 不是后端问题，是种子逻辑问题。
- 关 NEE、关遮挡、去掉墙面测试都还在 → 不是采样/几何问题。
- **决定性的一招：单变量着色实验。** 把前墙涂成纯红 `(1,0,0)`，再看镜面球里
  有没有红像素。`rough=0` 时球心是 `142.9,138.5,140.1`（一点红都没有）
  → 反射光线**根本没指向前墙**。这一步直接把"反射方向错了"钉死，
  比读生成代码快得多。

### 20.5 顺带对齐的两处场景参数

- **每球粗糙度**：原来写死 0.13（≈7.4° 锥），等于给所有金属一律套磨砂，
  镜面里的灯像从"方形亮块"糊成一条横带、粉/蓝/黑开口的边界全部发虚。
  现在 `gSph[kk+8]` 是锥的**半宽**，抛光写 0。
- **前墙 = 相机所在的开口**：参考图里镜面球正中那块纯黑方块就是它。
  用 `gFr ≈ 0.03` 近似（不是黑墙，是没有墙）。留 0.70 灰时球心反射灰墙，
  整颗球和背景糊成一片 —— 看着也像"半透明"，很容易和上面的 bug 混为一谈。

### 20.6 仍未对齐的量（不是 bug）

- **镜面球的焦散**：`camera→地板→镜面→灯` 这类路径从地板侧采不到，
  delta 材质又没有 NEE，所以镜面球投下的是"干净的黑影"，
  而参考图里是"淡影 + 亮焦散核"。要补得上光子映射或双向路径追踪。
- **场景 A（蓝/黄墙 + 4 球竖排）的定量色溢**只有参考的 1/4~1/5，
  但参考图本身的色调曲线不中性（"灰"天花板 64/72/57 偏绿、"灰"地面
  94/119/133 偏蓝），灯位也未知，故只作结构测试，不作定量基准。


---

## 21. 玻璃球的焦散：边缘为什么是方块、为什么满屏白点

### 21.1 现象

玻璃球脚下的"亮斑"边界是**直边 + 直角**（看着像一块被压扁的方块），
阴影区还铺着一层撒盐一样的白点。参考图里同位置是一块**边缘柔和、
贴着球底的月牙**。

### 21.2 方块从哪来

阴影射线做的是"这条折射链能不能打到灯"，而灯板是**矩形**。
布尔判断下，能被照亮的那些地面点 = 灯板矩形经过球面折射后的投影 ——
一个带直边和直角的区域。这就是方块。

### 21.3 白点从哪来（两个独立原因）

1. **visT 早期版本用了 NEE 采到的那个灯点来定折射方向。**
   每个样本采到的灯点不同 → 折射路径不同 → "能不能打到灯"对每个样本
   都是独立的 0/1 → 高方差，就是撒盐。改成**灯板中心**（确定性方向）后
   透射率变成地面点的平滑函数，噪点直接消失。
2. **重复计数。** `漫反射 → 镜面/玻璃 → 灯` 这一路 BSDF 采样打出的直接光，
   和 visT 在 NEE 里估的是同一份光。两边都加 → 亮一倍 + 方差爆炸。
   加一个 `viaG` 标记（漫反射之后遇到镜面/玻璃就置 1），到灯板时跳过自发光。
   注意 `specOnly == 1` 的路径（相机→镜面→灯）**不能**跳过 —— 那是镜面里
   那个干净的灯像。

### 21.4 修法

```c
// 方向用灯板中心，不用采样点
lcx = (gLX0+gLX1)*0.5
lcz = (gLZ0+gLZ1)*0.5
...
// 最后一段：算折射后打在灯板平面的位置，按"离矩形多远"给 smoothstep
pen = (gLX1-gLX0)*0.55
cov = 1.0-od/pen            // od = 到矩形的外距离
cov = cov*cov*(3.0-2.0*cov)
return tv*cov
```

镜面球（mat 1）走同一条链：反射后继续，最后同样按覆盖度收尾 ——
铬球脚下因此也有平滑焦散，而不是死黑一块。

效果（场景 B，708×522 / 256spp）：

| 量 | ours | ref |
|---|---|---|
| 整体均值 | (116.1, 97.4, 117.7) | (119.4, 96.7, 120.4) |
| 高频噪声 | **0.0053** | 0.0066 |
| 色溢 地面左 / 后墙右 | +12.1 / −10.0 | +12.2 / −9.4 |

噪声从 0.0106 降到 0.0053（比参考还干净），方块边缘消失。

### 21.5 这条近似缺什么（说清楚，别当成实现了）

- **没有光束会聚增益**。visT 只判断"这条链看不看得见灯板"，所以焦散是
  "被照亮的一块"，**不会比周围地面更亮**。真实的球面焦散是球面像差形成的
  亮环 + 光轴尖点，要光迹追踪或光子映射才能出。
- **高光偏灰**。玻璃的镜面反射是 Fresnel ≈ 4.5%（49° 入射），算出来
  199/255；参考图那颗球顶上是**饱和的方形亮块**，说明它的渲染器用了
  抛光波瓣（Blinn-Phong 那类），不是纯 delta Fresnel。要补得把玻璃的
  NEE 改成"漫反射 + 抛光波瓣"两路常驻，而不是现在这种按 gm 分支。

### 21.6 附带踩到的 CLC 坑：函数之后定义的顶层变量进不了 device 段

色调映射里想加一个白点常量：

```c
// 渲染段（在所有 fn 之后）
WPWT = 2.2
```

结果 nvcc 报 `identifier "sl_WPWT" is undefined`。原因：CLC 把**第一个
函数之前**的顶层变量当文件作用域全局量，**函数之后**的顶层赋值会被当成
`main` 的局部量 —— CUDA 后端切全局段时切不到它。同理，在顶层循环里
新引入的变量（`den`、`wp2`）也会变成 main 的局部量，后端不会为 kernel
声明它们。

结论：**渲染段里不要引入新的顶层变量**。白点常量直接内联（`1/W² = 0.2066`），
中间量复用已经存在的名字（`mx`）。这一条和 §19.5 的"静默复用"是一类问题：
生成出来的代码看起来对，错在"某个名字不在你以为的那一层"。

---

## 22. 焦散为什么是方块：单条射线看不到孔径

§21 把焦散的**边界**做软了，但形状还是不对 —— 画面里那块是**梯形/方块**。
这一节把根因查到底。

### 22.1 先搞清楚"物理上该长什么样"

不看渲染器，直接从灯板正向采样、经玻璃球折射两次、落到地面数落点密度
（脚本 `scratch/caustic_beam.py`，300 万条光束）：

```
真实焦散足迹（场景 B，玻璃球 (1.05,-0.48,1.75) r=0.72 n=1.5）
 1.19  .:-=+#%%%%#**++=--:.
 1.22  .:-=+#@@%%%#**+==-:.
 1.24  .:-=*%@@@%%%#*+==-:.
 1.27   :-=*%@@@@@%%#*+=-:.
 1.30   .-=+#@@@@@%%#++--..
 1.33   .:=+#%@@@%%%#+=-:.
 1.36   .:-=*%%%%%%#*+--:.
 1.42    .:-=**###*+=-:..
```

**是一块椭圆**：约 0.66 × 0.64 m，中心 (1.23, 1.67)，中心最亮、四周平滑衰减。
而"从地面点朝灯板中心发一条射线 + 灯板矩形覆盖"给出的是
**矩形 0.9 × 0.8 m，四边直、内部亮度均匀**。所以方块不是折射算错，
是**估计方法本身看不见孔径**。

### 22.2 为什么单条射线一定是矩形

地面点 P 被照亮，靠的是球面上整片**入射孔径**（一个圆盘）各自折射后落到
灯板上。单条中心射线只代表孔径正中那一个点，于是：

- 形状：得到的是"灯板矩形的像"，直边 + 直角；
- 亮度：0/1 二值，内部均匀、没有梯度 → 一块发白的补丁。

真实足迹是"矩形的像 ⊕ 孔径的像"，圆盘一卷，四角变圆、整体变椭圆；
亮度是"孔径里有多大比例能通到灯板"，中心 5/5、边缘 1/5，自然出梯度。

### 22.3 一个走了弯路的分支：把覆盖度模糊一下

第一反应是"孔径等价于一次模糊"，于是把矩形覆盖改成可分离的圆角矩形
（四条边各一次 smoothstep 再相乘，`edge01()`）：

```c
cov = edge01((hx-gLX0)/rap) * edge01((gLX1-hx)/rap)
    * edge01((hz-gLZ0)/rap) * edge01((gLZ1-hz)/rap)
```

代价是 0（不用多打射线），但**结果是梯形，比方块更难看**。原因：
真正切出那条直边的**不是灯板矩形的边，而是出射面的全内反射截止**
（`st2b > 1` 直接 `return 0`）。模糊只能在同一位置把边界压暗，
改不了它的形状。把 `pen` 从 0.22·lw 放大到 0.55·lw 也一样 —— 方块变梯形。

### 22.4 有效解法：孔径平均（5 条）

每条射线瞄准孔径上不同的点（中心 + 四个对角象限，半径 = 孔径的角半径
换算到灯板平面上的 `gApR`），折射路径不同、出射角不同，TIR 截止就落在
不同位置 —— 5 条叠起来那条硬边才被抹成渐变：

```c
rap = gApR                    // = wl * tan(asin(R/|P-球心|))
if rap > lw*0.75 { rap = lw*0.75 }
q = rap*0.7071
sum = v0 + vis1(lc+q lc+q) + vis1(lc-q lc+q) + vis1(lc+q lc-q) + vis1(lc-q lc-q)
return sum*0.2
```

关键细节：

- **只对玻璃（mat 5）做**。镜面球对灯板是 delta 反射，足迹本来就该清晰；
  对它做平均会在亮斑里压出一圈**硬边的暗环**（实测：镜面球影子里出现一片
  "暗刀片"）。判据用 `gApMat`（第一次打到的镜面物是 1 还是 5）。
- **只对着色面是漫反射时做**（`diff` 参数）。焦散落在地板上，不落在球自己
  身上，球面像素的 NEE 不必付这份代价。
- **`gApR` 必须钳**。贴着球面时 `R/dpc → 1`，`tan` 会炸（实测算出 9 m）。
- `gApR` 的几何推导：球心 = 命中点 − n·R；`dpc = |P − 球心|`；
  `gApR = wl · tan(asin(R/dpc))`。不需要额外传参。

效果：708×522 / 512spp，861ms → 1126ms（**1.31×**）。一开始用 9 条
（中心 + 8 条圆周）是 1944ms（2.26×），形状和 5 条几乎一样，不值。

指标（场景 B）：

| 量 | ours | ref |
|---|---|---|
| 整体均值 | (116.0, 97.2, 117.6) | (119.4, 96.7, 120.4) |
| 高频噪声 | **0.0038** | 0.0066 |
| 色溢 地面左 / 后墙右 | +12.9 / −10.4 | +12.2 / −9.4 |

场景 A（`stack_blueyellow`）整体均值 `(127.6, 131.8, 125.8)` 一字未变 ——
全漫反射场景不走这条链，没有被波及。

### 22.5 仍然没有的：折叠线

孔径平均只修形状与梯度，**不产生亮环**。球面焦散的折叠线（亮环 + 光轴
尖点）需要光束会聚的增益 1/|J|（对"地面点 → 灯板平面"映射求 Jacobian），
或者干脆光子映射。两者都没做：

- Jacobian 方案实测走不通 —— 在灯板矩形像的范围内 |detJ| 只在 7.15~10.4
  之间变化（45%），**没有奇点**，乘上去只是整体调亮度，出不来环。
  而且这个场景地板其实在会聚点**之前**，物理上本来就不该有环。
- 光子映射要一块地板辐照度网格，而 CUDA 后端拿不到运行期网格（见 §23）。

### 22.6 顺带发现：镜面球影子里那片"暗刀片"（未修）

放大镜面球脚下的影子，里面有一片**硬边的深色刀片**。已确认与焦散改动无关：
把 `visT` 里镜面球分支直接改成 `return 0`，刀片**一模一样**。所以它来自
别的路径（间接光/接触阴影那一路），不是阴影射线的镜面链。留待下一轮。

---

## 23. 编译期发现：主机端填充的数组在 CUDA 端读不到

做光子映射前先试了"顶层（main）填充一个模块级数组、设备函数只读"，结论是
**CUDA 后端拿不到运行期数据**，两个独立的坑：

### 23.1 写数组的函数会被判成 device 函数

```c
gG = [0.0 ... 0.0]
fn fillGrid() { i=0  while i<10 { gG[i] = i*i*1.0  i=i+1 } }
fn pixel(x: int y: int) { v = gG[x%10] ... }
fillGrid()          // 只在 main 里调用
```

```
CLC CUDA: CUDA 后端：device 函数里用到了写入数组（device 端只读常量表）
（\bsl_arr_set），device 端没有对应语义。
```

后端**不按调用图**判断谁是 host 函数：只要某个函数体里出现数组写入就报错，
哪怕它只被 `main` 调用。把填充循环**内联到顶层**（不在任何 `fn` 里）就通过了。

### 23.2 通过了也读不到 —— `__constant__` 的初值来自字面量

内联之后能生成，数组变成 `__constant__ SlReal sl_gG[10] = { 0.0, ... }`，
但**初值是全零**：`__constant__` 的初始化取自种子里的字面量，主机端的
`gG[i] = i*i` 赋值不会反映进去。生成的 `.cu` 里主机侧代码其实只剩后端
自己写的驱动模板（`cudaMemcpyToSymbol(sl_W/H/SPP)` + kernel 启动），
**种子的顶层代码整段被丢掉了**，所以主机端填充根本不会执行。

结论：**CUDA 路径上不可能有"运行期计算、设备端读取"的网格**。
要走上这条路，只有两条：

1. 后端加一条"主机端写过的只读数组 → `__constant__` + 启动前
   `cudaMemcpyToSymbol`"的通道（`__constant__` 上限 64 KB，
   double 只有 8192 个元素，够一块 90×90 的地板网格）；
2. 焦散只在 CPU 路径实现，GPU 路径保留孔径平均近似，并**显式记录这条分歧**
   （不能让 GPU 静默渲染出没有焦散的图）。

当前选的是 2 的"都不做"：孔径平均在两条路径上都有效，所以没有分歧。

### 22.7 会聚增益：光斑必须比地面亮一个数量级

孔径平均修好了形状，但亮度还是不对 —— 参考图那颗球脚下的焦散是**近白的亮楔**，
比周围地面亮约一个数量级；我们算出来的最多和周围地面一样亮。原因是
`visT` 只算"孔径里有多大比例能通到灯板"（0..1 的覆盖度），完全没有算
**灯板那块面积的通量被压进了一个更小的足迹**。

面积比就是 |detJ|，`J = ∂(灯板平面落点)/∂(地面点)`。用两次前向差分求
（中心那一条已经打过）：

```c
hstep = 0.03
vis1(ox+hstep oy oz lc)   -> ax,az   // ∂Q/∂x
vis1(ox oy oz+hstep lc)   -> bx,bz   // ∂Q/∂z
det = |ax*bz - az*bx|
gain = clamp(det, 1, 5)
```

实测 |detJ| ≈ 7.5~10（中心 7.5、足迹边缘 10），与"比地面亮一个数量级"
完全对得上 —— 不是硬凑的系数。通量守恒也自洽：足迹面积 = 灯板面积/|detJ|，
亮度乘 |detJ|，总通量不变。

代价：两次额外追踪，708×522/512spp 1126ms → 1346ms（1.56× vs 单射线）。

**踩到的坑：`gOk` 只在"走到平面判定"的分支里置 1**。射线直接命中灯板
（`gMat == 3.0`）时是**提前 return**，没走到那段 —— 于是"命中灯板"的点
增益恒为 1，只有足迹**边缘**（射线落到灯板外）才算出 7~10。
结果是一圈亮环套一个黑洞。修法：`gMat == 3.0` 的分支也要回传落点。

### 22.8 还没解决的：足迹仍是"灯板矩形的像"

增益一开，轮廓就暴露了 —— 现在那块亮斑是个**圆角四边形**，直边还在。
原因是覆盖度的 1.0 等值线就是灯板矩形的像，而参考图里是一个**月牙**。
把 `re`（圆角半径）从 0.30·lw 试到 0.75·lw、增益上限从 16 试到 3.5，
都只能磨圆四角，改不了直边。

真正要圆，得让足迹由**孔径**决定而不是灯板矩形决定。三条路：

1. **光子映射**：从灯板采样、经球折射、落到地板累积成辐照度网格。
   形状/亮度全对（`scratch/caustic_beam.py` 就是它的 CPU 版原型），
   但 CUDA 后端拿不到运行期网格（§23），要先用 CPU 路径。
2. **Specular manifold sampling**：对 delta 链解"落点约束"方程。
3. 折中：把足迹从"灯板矩形的像"换成"孔径的投影"再乘覆盖度 ——
   需要球的孔径几何，且对非球形物体不通用。

当前状态：形状圆角四边形（比原来的方块好、比方块亮），亮度与参考同量级。

### 22.9 定案：反向估计整条放弃，改成**前向光子烘焙**

§22.1–22.8 的全部努力（孔径平均、会聚增益、圆角覆盖）都只在"把方块修得圆一点"，
始终出不来真正的圆。根因是**结构性的**：反向估计里"从地面点朝灯板发一条射线"
这条射线只代表球面孔径正中一个点，足迹必然是灯板矩形的像。怎么调都是圆角方块。

现实（用户给了一张实物照片）里，玻璃球压在地面上，光斑是**圆的**、中心最亮、
边缘平滑衰减 —— 因为那是"从灯板出发、经球面折射、落到地板"的**光束脚印**，
形状由孔径（球面圆盘）决定，和灯板是方是圆无关。

**改法**：焦散彻底离开 `visT`，改成离线烘焙一张地板辐照度贴图。

```
scratch/bake_caustic.py <scene.seed> <out.seed>
   网格 73x37  格子 0.057 m  范围 x[-2.05,2.05] z[0.75,2.75]
   光子落地 273273 个
   峰值辐照度 0.9427  同点直射 0.07675  会聚倍数 12.28
```

`visT` 于是只剩**一条直线求交**（直射可见度），焦散由 `cauLookup()` 双线性插值：

```c
tv = visT(pox poy poz)                 // 直射：被挡住就是 0
if tv <= 0.0 {                         // 挡住的地方看焦散贴图
  if poy < gY0+0.02 {                  // 贴图是地板上的分布
    if ny > 0.9 {
      cw = cauLookup(pox poz)
      if cw > 0.0 { tv = cw*gCauGain } // 会聚倍数 = 12.3
    }
  }
}
```

三个直接好处：

1. **形状对了** —— 圆/椭圆，由孔径和球面像差决定，不再是灯板矩形的像。
2. **亮度自动对** —— 通量守恒给出的会聚倍数 12.28，与"比地面亮一个数量级"
   吻合，不需要 §22.7 那种 `clamp(gain, 1, 5)` 的手调上限。
3. **更快** —— 708×522/512spp：861ms（单条折射链）→ 1126ms（5 条孔径平均）
   → 1346ms（加增益）→ **744ms**。少了 4~5 条折射链，只剩一次插值。

顺带消失的：镜面球影子里那片**硬边暗刀片** —— 它不是焦散，是 `visT` 里
"镜面球反射到地板"和"反射到天花板"两支撞出来的硬边界。镜面链整段删掉后
就没有了（§22.6 那条"未修"就此关闭）。

形状仍然做不到的部分：**折叠线**（亮环 / 光轴尖点）。烘焙网格 6 cm 的分辨率
加上 2 轮模糊会把折叠线抹平。要出亮环得提高网格分辨率（受 `__constant__`
64 KB 限制）或者直接在烘焙里做光子密度估计（不模糊）。

指标（场景 B，708×522/512spp）：

| 量 | ours | ref |
|---|---|---|
| 整体均值 | (116.6, 97.9, 118.2) | (119.4, 96.7, 120.4) |
| 高频噪声 | **0.0042** | 0.0066 |

场景 A（全漫反射）整体均值 `(127.6, 131.8, 125.8)` 一字未变，烘焙产出空网格。

---

## 24. CUDA 后端：两个"只支持一个数组"的隐藏假设

接上焦散贴图（种子里第二个数组）时，后端连着炸了两次。两处都是
**"种子里只有一个数组"的隐含假设**，`gSph` 单打独斗时永远碰不到。

### 24.1 数组字面量只按第一次出现定位

```ts
const start = mainBlock.indexOf(`sl_arr_from((SlValue[]){`);   // ← 永远找到第一个
```

于是 `gCauGrid` 认到了 `gSph` 的字面量上，报"字面量定位失败（最近的
sl_arr_from 属于 gSph）"。修法：**连赋值目标一起匹配**，并取最后一次赋值。

```ts
const anchor = `${symbol} = sl_arr_from((SlValue[]){`;
const start = mainBlock.lastIndexOf(anchor);
```

### 24.2 读数组时要求"当前数组"且索引必须是单个标识符

```ts
for (const arr of arrays) {
  s = replaceCalls(s, 'sl_arr_get_dbl', (args) => {
    if (parts[0].trim() !== symbol) throw ...;   // ← 处理 gSph 时读到 gCauGrid 就抛
    return `${symbol}[(${parts[1]})]`;
  });
}
```

两个问题：① 按数组循环却要求 args[0] 等于当前数组，第二个数组的读取必然被
第一个数组的迭代判非法；② 索引只接受单个标识符，`g[i*NZ+j]` 这种最普通的
二维寻址直接报错。

修法：一次遍历改写所有读取，只校验目标是不是**已声明的只读数组**，索引
表达式原样透传（`sl_gCauGrid[(sl_i0 * sl_gCauNZ + sl_j0)]`）。

结果：`Constant arrays: sl_gSph[18], sl_gCauGrid[2701]`，`Per-thread state`
回到 17 个，GPU 路径与 CPU 路径都用同一张贴图。

### 24.3 顺带加固：`render-scene.sh` 吞掉 CLC 的退出码

```bash
node dist/cli.js "$SEED" --compile-cu -o "$CU" | sed 's/^/  /'   # ← 退出码是 sed 的
```

后端报错、`$CU` 没更新，`build-cuda` 就**静默复用上一轮的旧 .cu**，表现为
"改了代码图一点没变"（实测踩到：焦散贴图根本没进产物，画面还是旧方块）。
修法：`set -euo pipefail` + 显式查退出码。这和 §21.6 的"静默复用"是同一类病。

## §25 焦散贴图分辨率：57 mm → 8 mm

§22.9 的烘焙能出圆了，但格子是 **57 mm**，而焦散本身只有 ~30 cm 宽（约 5 格）——
形状几乎全靠双线性插值撑着，观感是"一团雾"，没有亮核。

### 25.1 为什么格子会被撑到 57 mm

网格范围原来是"所有镜面/玻璃球的包围盒 + 1 m 余量"。场景 B 两颗球跨 x 4.1 m，
格子 = 4.1/72 = 57 mm。而焦散**只落在玻璃球脚下那一小块**，其余 80% 的面积
是空的。为了让 `__constant__` 装得下（64 KB = 8192 个 double），只能粗。

### 25.2 改法：按真实足迹圈范围，再由 64 KB 反解格子

两处改动：

1. **只烘折射球**（`mat == 5`）。凸镜面球是发散镜，物理上不产生焦散；把它算进去
   只是往贴图里加一层低频提亮，和 NEE/BSDF 采样重复计数。
2. **先跑一遍光子拿落点，再用"粗直方图 + 峰值百分比"圈范围**：
   - 0.08 m 粗直方图累加通量 → 找峰值 → 取 ≥ 4% 峰值的格子求包围盒 → 加 15% 余量。
   - 直接取落点的分位数包围盒**不行**：全内反射/偏折的杂散光子会散到整块地板，
     裁到 0.05% 还是把整个房间框进来（实测网格退化成 9 cm 一格）。
3. **格子边长由上限反解**，不再固定 NG：
   `(W/c+1)(H/c+1) = MAXCELLS` → 解一元二次方程求 1/c。

```
网格 96x84  格子 0.008 m  范围 x[0.90,1.66] z[1.27,1.93]
光子落地 1691642 个（300 万光子，只喂一颗玻璃球）
峰值辐照度 1.27  同点直射 0.07652  会聚倍数 16.60
峰值落点 x=1.300 z=1.519  离边界 0.25 m
```

8 mm 一格，焦散横跨约 40 格。代价是每格光子变少（500k 落点 / 8064 格 ≈ 62 个，
噪声 12%），所以光子数从 90 万提到 **300 万**（烘焙 26 s，一次），模糊保留 1 轮
3×3（等效核 24 mm）。实测 0 轮与 1 轮肉眼无差别。

### 25.3 两个"空贴图"的坑

- **没折射球时必须给最小网格**。空场景的 bbox 是 0.2×0.2 m，求解器会把它填满
  89×89 = 7921 个零，白吃掉 63 KB 的 `__constant__` 额度（场景 A 实测中招）。
  改成 `nx = nz = 2`。
- **烘焙要缓存**，否则每次渲染多 26 s。缓存键必须含**烘焙脚本本身** + 场景 +
  三个环境参数，只按场景名缓存的话改了 `bake_caustic.py` 还命中旧贴图
  —— 和 §24.3 的 `.cu` 缓存是同一类坑。

### 25.4 顺带修：`hitScene` 的近裁剪不能写死 0.02

`hitScene` 里每个面都有 `if tt > 0.02`。对**阴影射线**这是错的：球与地面相切，
地面上距接触点 d 的点到球面的距离 ≈ `d²/(2R)`，R = 0.72 时 d < 0.17 m 全都
小于 0.02 —— 阴影射线把球判成"太近、忽略"，接触区被算成被照亮。

改成按调用者给 `gEps`：`trace` 每轮弹射前恢复 0.02（防自交），`visT` 用 0.0004
（起点已经沿方向偏移 0.0035，不需要余量）。实测对整幅图的影响在 0.2/255 量级，
但语义是对的。

### 25.5 核对：阴影"离球很远"不是 bug

用户看到"球像浮空、阴影飘在下方"，怀疑是阴影算错了。写了两个独立工具核对：

- `scratch/shadow_truth.py`：解析法把地面 visT 直接光栅化（相机模型照抄
  `_core.seed`），输出真值图。**阴影是一整块连续的椭圆**，紧贴球底。
- `scratch/shadow_diag.py`：沿地面一条线，把"真值"和"渲染器 visT 的每一步"
  并排打印（中心射线命中谁、gT-tl、od、cov）。

结论：**渲染器是对的**。剖面里那段"亮楔"是球**后方**（z ≈ 2.6~3.4）被照亮的
地面，阴影在 z ≈ 1.5~2.3，再往前 z < 0.95 又是亮地面 —— 亮-暗-亮正是
"阴影是一条带、两边都是亮地面"的正确结果。把像素坐标反推回世界坐标就一眼看穿。

教训：**判断"阴影不对"之前先把像素反推成世界坐标**，否则很容易把正确的
透视结果当成 bug，然后去改一个没坏的地方。

唯一真实的边角问题：**恰好落在切点上的那一格**，起点偏移后落进球内部
（`cq < 0`），`t0 < 0` 被跳过、`t1` 没人用 → 判定成被照亮。那个点被球自身
挡住、相机在上方看不到，暂不处理。

## §26 阴影边缘为什么"硬"：阴影射线打错了目标

### 26.1 现象

用户：`还有阴影问题，边缘太过硬了`。剖面量下来，本影边界是 0 → 1 的**跳变**，
然后外面挂着一圈很宽的糊边 —— 观感是"一刀切 + 外扩晕开"。

### 26.2 根因

`visT` 一直朝**灯板中心**打一条阴影射线：

```c
lcx = (gLX0+gLX1)*0.5;  lcz = (gLZ0+gLZ1)*0.5;   // ← 中心
...
if gMat == 3.0 { return 1.0 }                    // 打到灯 → 1
if gT < tl-0.02 { return 0.0 }                   // 被挡 → 0   ← 硬边界在这
// 再补一个写死的 smoothstep 半影
pen = (gLX1-gLX0)*0.55;  cov = 1.0-od/pen;       // ← 只在球外侧生效
```

两个问题叠在一起：

1. **本影边界是二值的**。可见度只由"中心那一条射线通不通"决定，
   边界两侧是 0 和 1，过渡带宽度 = 0（实际 1~2 px）。
2. **补的那个半影位置不对**。`cov` 只在"中心射线没被挡"的分支里算，
   而且宽度写死 `0.55 × 灯板宽`（场景 B = 0.90 m，约 146 px），
   比物理半影（0.177 m ≈ 29 px）宽 5 倍。于是画面是"硬核心 + 超宽糊边"。

### 26.3 改法：阴影射线瞄准**这个样本采到的灯点**

NEE 本来就在灯板上采了一个点 `(qx,qy,qz)`，但只用来算 `fac`，可见度却另打一条
中心射线。把两者统一即可：

```c
tv = visT(pox poy poz qx qy qz)   // 朝这个采样点打
```

```c
fn visT(ox oy oz tx ty tz) {
  ...方向 = (tx,ty,tz)-(ox,oy,oz)，偏移 0.0035
  gEps = 0.0004
  hitScene(...)
  if gMat == 3.0 { return 1.0 }
  return 0.0
}
```

整个 `cov` / `pen` 那段删掉。半影宽度改由**灯板真实面积**决定，
由 512 spp 自己积分出来 —— 这才是无偏估计：

    E[L(x,ω)·V(x,ω)]，ω 采自灯板

代价 **0**：还是 1 条射线。场景 B 708×522/512spp：646 ms → 660 ms。

### 26.4 为什么这次不会"满屏撒盐"

§旧记录说"用 NEE 采样点会让每样本独立 0/1 → 满屏撒盐"。那是另一回事：
当时 `visT` 里还带着**玻璃透射链**（出射面 TIR 截止切出一条硬边），0/1 会把
那条硬边变成椒盐。玻璃链早已删掉（焦散交给烘焙贴图），现在 `visT` 只剩
"不透明球/墙"的 0/1，方差上界就是 p(1-p) ≤ 0.25，512 spp 下 ≈ 2.2%。

实测高频噪声 **0.0045 → 0.0044**（参考 0.0066），完全没撒盐。
另外 NEE 的灯板采样本来就是 16×16 分层（`cu=(gi+3*di)%G`），半影里也不会出条带。

### 26.5 核对

- 场景 B 玻璃球脚下阴影，y=470 横剖面：从亮到暗的 10%→90% 过渡 **32 px**。
  解析值 = 灯板半宽 0.82 × h/(L-h) = 0.82 × 0.72/3.34 = 0.177 m，按 162 px/m
  折算 ≈ **29 px**。对得上 —— 半影现在是物理的，不是手调的。
- 放大 4 倍看边缘：连续渐变，无台阶、无等高线、无撒盐。
- 场景 B 整体均值 `(116.3,97.6,118.0)` → `(116.7,98.2,118.4)`，基本不变（估计量无偏）。

### 26.6 场景 A 仍然对不上（不是这次引入的）

场景 A 的阴影明显比参考更淡更短。根因是**场景参数漂移**，不是渲染：
- 我们的灯板是 2.2 × 0.7 m、放在球**前方**（z 0.5~1.2，球在 z 2.2），
  于是阴影往 +z 落在球背后，相机看到的正下方是**被照亮**的地面；
  参考图里阴影明显在球前下方，说明它的灯在球**后方**或更靠上。
- 我们的地面亮度 210/255，参考 62~170 —— 曝光量级都不一样（参考图的色调曲线
  不中性，场景 A 一直只当"结构/无伪影"测试用）。

要真对齐得重推场景 A 的灯位/尺寸/相机，属于场景参数工作，和渲染器无关。

## §27 玻璃"不通透"：F0 写死、白点够不到、高光只有 delta

用户：`这里的玻璃质感不是很通透` → `你看他的边缘。他是菲涅尔的`

### 27.1 先量，别猜

| 量 | 参考 | 我们（改前） |
|---|---|---|
| 球内 p95 / p99 | 204 / 255 | 157 / 186 |
| 球内 >240 像素占比 | **3.7%** | **0.0%** |
| 镜面球高光 bbox | 33×40 px | 24×15 px |

参考的高光是**实心白块**，我们的是**碎点细条**，而且最高只到 237。

**轮廓上其实没有亮环**：沿 r/R = 0.94→1.07 每 1% 采一次，参考和我们都平在
130~137，没有任何凸起。所以"边缘发亮"的观感来自高光与对比度，不是一条亮边。

### 27.2 真 bug：`F0` 写死 0.04，`gIor` 对高光完全无效

```c
fr5 = 0.04+(1.0-0.04)*k5;      // ← 0.04 是 IOR 1.5 的 F0，写死了
```

实测把 `gIor` 从 1.5 提到 1.9，球内像素分布**一模一样** —— 只改了折射角和焦散，
高光一点没动。改成从折射率推：

```c
f05 = (gIor-1.0)/(gIor+1.0);  f05 = f05*f05;   // F0 = ((n-1)/(n+1))²
fr5 = f05+(1.0-f05)*k5;
```

### 27.3 白点 W=2.2 够不到纯白

高光的线性值 = `F0·Le`。IOR 1.7 → F0 = 0.067，Le = 40 → 2.68；乘曝光 0.62
得 1.65。W=2.2 时压到 233，永远到不了 255。

把白点收到 **W=1.6**（1/W² = 0.3906）：高光到 255，整幅均值 116.7 → **118.7**
（参考 119.4），过曝像素 1.56%（参考 1.19%），没有失控。

### 27.4 结果

```
场景 B 整体均值  (118.7, 99.2, 120.4)  参考 (119.4, 96.7, 120.4)
球内 >240 占比   0.4%（参考 3.7%，改前 0.0%）
焦散会聚倍数     16.6 → 27.6（IOR 1.7 透镜更强，物理上该变）
GPU 708x522/512spp  ~650 ms
```

### 27.5 仍然差的：高光是 delta，参考是光泽波瓣

两颗球的**镜面高光都比参考短 2.7 倍**（镜面球 15 px vs 40 px 高）。
镜面球是 `rough=0` 的纯镜面，所以这不是玻璃的问题，是**几何**：
delta 反射只能给出灯板的像（我们灯板 1.64×1.05 m，像就只有那么大），
而参考的高光比灯板的像**大得多** —— 说明它的高光是**光泽波瓣**，
把灯板的像散开了，再由饱和的色调曲线保住一块实心白核。

试过加大 `rough`：0.05 / 0.08 / 0.15 都只让高光更暗更糊（p99 反而降），
因为我们的曲线不够"硬"，散开就掉到白点以下；0.15 时整颗球直接变成磨砂塑料。

**要真正补上，得给玻璃做 NEE 的 Blinn-Phong 高光波瓣**（像 mat 2 那样），
让高光大小由波瓣指数控制、且无噪。这是下一步，不是这一轮。

> **§29 更新**：这里说的"高光短 2.7 倍"有一半不是几何问题 —— 玻璃的
> delta 反射路径被错误地清了 `specOnly`，灯像被 `CLAMP=20` 削掉一半
> （灯板 40）。修掉之后高光从 37×28 的抖点变成 48×45 的实心白块，
> 参考是 70×48。剩下的差距（更柔、更大）才是"没有光泽波瓣"。
> 另外 `rough` 加到 0.06/0.12 会让整颗球噪点炸开，见 §28.4。

### 27.6 顺带记一笔：场景 A 被白点变化拖累了

场景 A 整体均值 129.3 → 133.4（参考 116.3）。它本来就偏亮 13，现在偏 17。
场景 A 的灯板 2.2×0.7 m 放在球**前方**，和参考的灯位不一致（见 §26.6），
属于场景参数欠账，不是渲染器问题。

---

## §28 玻璃"像哑光塑料"的真凶：弹射上限 4 太浅

用户反馈：`你看他的边缘。他是菲涅尔的`。

先按字面核对"边缘"：对每个像素做精确射线-球求交，用**入射角**定义径向
坐标（球内 `rho = sqrt(1-cos²)`，`cos = -(n·d)`；球外
`rho = sqrt(1-disc/R²)`，两段在轮廓处连续），扫全角度平均亮度。

```
rho         0.90-0.95  0.95-1.00  1.00-1.05  1.05-1.10
参考          119.75     119.40     119.41     118.47
我们(改前)     114.84     118.11     126.52     124.31
```

参考在轮廓上是**平的**（球的内外亮度一致，边缘"消失"），我们有一个台阶。
但**两边都没有亮环** —— 参考那种"边缘发亮"的观感不是一圈亮线。

（顺带否掉一个错误度量：用"到投影圆心的像素距离 / 最大距离"归一化不行。
球偏离光轴 19°，轮廓是**椭圆**，最大距离比平均半径大 10%，分桶会整体错位。）

### 28.1 先把三个嫌疑变量拆开做对照

只改一个变量，各渲一张 192 spp：

| 变体 | 球内 meanL | 边缘能量 | 饱和度 | p05 | p95 |
|---|---|---|---|---|---|
| 参考 | 121.50 | 4.734 | 0.161 | 82.8 | 165.7 |
| base（MAXD 4 / frost .12 / rough .02） | 115.83 | 6.788 | 0.115 | 70.1 | 159.8 |
| MAXD 12 | 123.19 | 8.061 | **0.160** | **82.4** | **165.2** |
| frost 0 | 118.34 | 7.814 | 0.121 | 67.3 | 163.6 |
| rough 0 | 115.46 | 8.142 | 0.116 | 68.8 | 159.9 |

**MAXD 是唯一的驱动项。** 磨砂系数和粗糙度都不是。

### 28.2 为什么

`MAXD = 4` 时，相机→玻璃前表面→后表面→墙 正好用掉 4 跳。于是任何一次
**内部全反射**（玻璃球里到处都是：出射面入射角超过临界角就 TIR）都会把
路径截断成黑。球内于是只剩"中心透射 + 一圈死黑"，观感就是**不透明的哑光球**。

改成 12 之后，三个指标一次全部落回参考值：

```
MAXD 4 -> 12：饱和度 0.115 -> 0.159（参考 0.161）
              p05    70.1  -> 83.2 （参考 82.8）
              p95   159.8  -> 164.8（参考 165.7）
              耗时  1698  -> 1806 ms（+6%）
```

### 28.3 副作用：整幅变亮 4%，所以曝光改成场景参数

弹射不再截断 ⇒ 间接光不再丢失 ⇒ 整幅均值 103.2 → 108.1（参考 103.2 附近）。
原来曝光是 `_core.seed` 里写死的 `ex = 0.62`，改它会把场景 A 一起动
（A 是按老曝光校的）。改成场景文件里的 `gEx`，B 用 0.59、A 保持 0.62。

**但 `ex = gEx` 在顶层直接读全局会炸** —— 见 §30。

### 28.4 `rough` 对玻璃没有用，别再加

球表的 `rough` 那一项原意是"把色带边缘揉软"，注释也是这么写的。实测
关掉前后球内边缘能量 8.06 → 8.14、饱和度 0.160 → 0.167，**没有差别**。
它揉不软任何东西（色带的软是 §28.2 的截断造成的），只是白加方差。
已改成 0。

再往上加更糟：`rough` 0.06 / 0.12 时高光确实柔了一点，但整颗球**噪点炸开**、
内部结构糊掉（见下表），因为那只是"随机扰动反射方向"，不是按波瓣做
重要性采样 —— 峰值的能量没有守恒地重新分配，只是被摊薄。

```
             高光斑尺寸   内部色带边界   噪声
rough 0      48x45 px    清晰          0.0049
rough 0.06   ~60x50      变糊          明显变差
rough 0.12   更散        很糊          严重
```

---

## §29 玻璃高光被削掉一半：delta 路径不该清 `specOnly`

修完 §28 之后高光还是不对：一块**半饱和的抖点**（一半样本过白、一半没过），
而且只有参考的 1/3 大。

### 29.1 定位

`CLAMP = 20.0`，而灯板 `gLe = 40.0`。收尾处：

```c
if emit == 0 {
  if lAr > CLAMP { lAr = CLAMP }
  ...
}
```

`emit` 只在打到光源时被赋值：`emit = specOnly`。也就是说
**"到目前为止只走过镜面弹射"的路径不钳位**（它是干净的灯像），
夹过漫反射的路径钳位（那是高方差焦散）。

镜面球走 `mt == 1` 分支，从不清 `specOnly` ⇒ 灯像拿满 40。
玻璃走 `diff == 0` 分支，里面有一句 `specOnly = 0` ⇒ 灯像被削到 20。

于是"相机→玻璃菲涅尔反射→灯"这条**零方差**的干净路径被当成了焦散。

### 29.2 修法

```c
if diff == 0 {
  nee = 0
  // **不要清 specOnly**。它由下一跳的漫反射去清（else 分支里那句）。
}
```

### 29.3 效果

高光从"半饱和抖点"变成**实心白块**：

```
高光斑 bbox     改前 ~37x28（且 n 只有 158，说明是抖点）
                改后 48x45，实心
```

### 29.4 用消融确认"高光确实全部来自菲涅尔"

把 `fr5` 强制置 0（玻璃完全不做菲涅尔反射）重渲：**高光完全消失**，
而右下那条粉红轮廓弧**还在**（它来自折射/全内反射带出的墙色，不是反射）。

所以用户那句"他是菲涅尔的"是对的，而且是可复现的判据 —— 别再靠观感。

---

## §30 两个编译器/后端缺陷（这轮顺手踩到的）

### 30.1 CLC：只被顶层代码读到的全局会被降级成 main 的局部量

```c
gA = 0.5     // 只在顶层用
gB = 2.0     // 在 fn 里用
fn scale(x: double) { return x*gB }
s = s + scale(1.0) + gA
```

产物：

```c
double sl_gB;                        // 文件作用域 —— 真全局
...
int main() {
  double sl_gA = 0.5;;               // 变成 main 的局部量了
  ...
  sl_out = sl_s + sl_gA;
}
```

纯 C 跑得通（值和作用域都够用），但 **CUDA 后端要按"主机段 / 设备段"
切文件**：设备段里出现 `sl_gEx` 就成了未声明符号，nvcc 报
`identifier "sl_gEx" is undefined`。

**绕过**：让一个函数引用它一次，CLC 就会升成真全局：

```c
fn exposure() { return gEx }
...
ex = exposure()      // 顶层不再直接读 gEx
```

已加回归 `tests/unit/test-clc-cuda.js` →
`只被顶层读的全局会被降级成 main 局部量（已知缺陷，函数引用可绕过）`。
**这条测试故意断言"缺陷仍然存在"**，将来 CLC 修好了它会失败并提示改判据。

### 30.2 CUDA 后端：零参 device 函数会生成 `sl_X(SlDevState* st, )`

补 `st` 的规则原来是"把 `sl_X(` 换成 `sl_X(st, `"，零参函数就多一个逗号：

```c
__device__ __forceinline__ SlReal sl_exposure(SlDevState* st, ) {
```

nvcc 报 `expected a type specifier`。原来只特判了 `rnd`，用户自己写一个
零参函数就踩。

修法（`src/clc_cuda.ts`，device 段与像素体两处）：先处理空括号，再走通用规则，
**且通用规则要跳过已补过 st 的调用**：

```ts
dev = dev.replace(new RegExp(`\\b${symbol}\\(\\)`, 'g'), `${symbol}(st)`);
dev = dev.replace(new RegExp(`\\b${symbol}\\((?!st[,\\)])`, 'g'), `${symbol}(st, `);
```

⚠️ 只做第一步不做负向断言的话，第二步会二次插入 → `sl_X(st, st)`，
nvcc 报 `parameter "st" is not a type name`。实测踩过。

已加回归 → `零参 device 函数：原型不留悬空逗号，调用点补 st 一次`。
`node tests/unit/test-clc-cuda.js` 22/22。

---

## §31 "墙反光"能不能做：能，但它是几何问题不是渲染器问题

用户给了参考图左墙的裁切，问"像这样的墙反光能实现吗"。

### 31.1 先定性：它是漫反射，不是镜面

量亮斑中心与四周的**饱和度**（`(max-min)/max`）：

```
位置         RGB            亮度   饱和
亮斑中心   (162, 92,102)   107.6  0.432
亮斑上方   (153, 88, 95)   102.3  0.425
亮斑下方   (152, 89, 96)   102.9  0.414
左侧边缘   (106, 62, 68)    71.8  0.415
靠墙角     (134, 74, 85)    87.6  0.448
```

饱和度在亮斑上**几乎不变**（0.41~0.45），只是变亮 —— 镜面反光会**泛白**
（饱和度下降）。所以这团斑是**纯漫反射照明**，不是高光。

### 31.2 我们已经在做同一件事，峰值位置也对得上

解析算左墙（x=-3）的直射辐照度 E，沿图像 x 扫描，峰值落在 x≈100-110：
参考的实测峰值也在 x≈100-110。形状一致。

### 31.3 差的是对比度，而且差得超出"直射"能解释的范围

```
左墙水平剖面（y=220）   x=10   峰值    比值
参考                     70    126    1.79
我们                    101    113    1.12
```

把输出反推回线性：参考的线性对比度约 **3.7~4.3×**，而"墙离灯板近边 2.2 m"
这个几何下，沿墙的直射变化上限只有 **1.42×**。解方程确认过：
`(d2/d1)^4 = 3.7` 在 Δx=2.18 m 时**没有正解**。所以参考的左墙必然离灯更近。

### 31.4 试过但**没用**的两条路

| 尝试 | 结果 |
|---|---|
| 给左墙加光泽材质（新 mat 7，NEE Blinn-Phong） | 墙面 101→110、峰值 113→111，**反而更平**。从这块墙看灯板的镜面方向偏到画面外（uu≈-1.9），波瓣只贡献一层近乎均匀的提亮 |
| 灯板往左墙挪 1.2 m（`gLX0=-2.02 gLX1=-0.38`） | 暗端 101→113、峰值 113→137，比值只到 1.21。整体被提亮，对比度没改善 |

### 31.5 真正有效的是"墙靠近灯"：收窄房间

`gX0=-1.8`（墙离灯板近边 0.98 m）：

```
暗端 101→86，峰值 113，比值 1.12→1.30
```

而且**墙面上出现了参考那种二维柔和亮斑**（见 `scratch/_wall_three.png` 右栏），
不再是纯水平单调渐变。方向确认。

### 31.6 顺带查出一个真错误：我们的房间深了 2.5 m

左墙/后墙的墙角暗线位置（y=220 找亮度极小值）：

```
参考          x = 163
我们 gZ1=7.0  x = 216
我们 gZ1=4.5  x = 171   <- 基本吻合
```

反解：`uu = 1.75*(-3)/(z1+3)`，参考的 163 → `z1 ≈ 4.45`。
所以场景 B 的 `gZ1 = 7.0` 应该是 **4.5 左右**。

⚠️ 但**不要只改深度**：改成 4.5 之后后墙变近、整间房变亮（后墙 123→186），
墙面反而更平（1.12→1.11）。深度、灯位、反照率、曝光必须一起重推。

### 31.7 排除了暗角

天花板（84/87/78 vs 88/96/85）、后墙（117/121/118 vs 112/113/110）两边差都在 5
以内，没有径向压暗。所以不是后期 vignette。


## §32 数字的"文本形态"：四个引擎出口统一到 ECMAScript（2026-11-24）

解释器里数字就是 JS 的 `number`，`print` / `+` 拼接 / `toString` / `jsonStringify`
最终都落到 `String(x)`（`JSON.stringify` 的数字部分也是 `Number::toString`）。
CLC 这边曾经有 **五份** 各自的格式化：`%g`（`sl_dtoa` / `sl_to_str` / `join`）、
`%.10g`（打印）、`%.6f`（JSON）。同一条语句，三条引擎三种文本。

### 32.1 只留一份 `sl_format_number`（`tools/clc/sl_runtime.h`）

按规范的**四段判据**实现（`n` = 小数点相对首位的位置，`k` = 有效数字个数）：

| 条件 | 形态 | 例 |
|---|---|---|
| `k ≤ n ≤ 21` | 整数补 0 | `1e20` → `100000000000000000000` |
| `0 < n ≤ 21` | 定点 | `123.456` |
| `-6 < n ≤ 0` | `0.000ddd` | `1e-6` → `0.000001` |
| 其它 | 科学计数 | `1e21` → `1e+21`、`1e-7` → `1e-7` |

有效数字串用「`%.*e` 从 0 位小数试到 17 位，`strtod` 回读相等就停」求最短往返。
改完这几处一起走它：

```
sl_dtoa / sl_toString_d        字符串拼接、toString、str()
sl_to_str(SL_DBL)              装箱值的字符串化
sl_arr_join                    数组 join
sl_disp_value(SL_DBL) / sl_v_print   打印
sl_json_format_dbl             jsonStringify（额外规矩：NaN/±Inf → "null"）
```

效果（`0.1+0.2` / `1/3` / `1e20`）：

```
解释器  0.30000000000000004   0.3333333333333333   100000000000000000000
CLC改前 0.3                   0.333333             1e+20
CLC改后 0.30000000000000004   0.3333333333333333   100000000000000000000
```

⚠️ 打印链路上 `printf("%.10g", …)` 三处（单实参 / 多实参 / 自动打印 `result`）
必须一起换成 `sl_display_number(…)`，漏一处就是"同一个值两种文本"。

### 32.2 数字字面量的静态类型：超过 `2^53` 必须当 double

`exprType` 原来的判据是"非整数 或 源码里有小数点"。于是 `1e20` 被判成
`long long`，生成 `(long long)(100000000000000000000)` —— **未定义行为**，
实测打印出垃圾值，而且 `print` 走 `%lld` 与解释器的 21 位定点完全不同。

新增第三条判据 `!Number.isSafeInteger(value)`，并收成**一个函数**
`numberLiteralIsDouble(e)`：`exprType` 有两份拷贝、字段证据表、数组元素类型表
一共六处都在判"这个字面量是不是浮点"，任何一处漏掉都会两边推成不同类型 →
生成的 C 编不过（`sl_P_new(1, "x")` 就是这么来的）。

`cExpr` 的出口随之改为「`numberLiteralIsDouble` 为真就保证有 `.`/`e`」：
`1e20` → `100000000000000000000.0`（C 里是精确的 double），`1e21` → `1e+21`
（不能再补 `.0`，否则 `1e+21.0` 是非法后缀）。

### 32.3 `jsonStringify(标量)` 生成的 C 编不过

分派逻辑只认 `SlArray*`，其余一律发给 `sl_json_stringify`（签名 `SlMap*`）：

```c
jsonStringify(1e20)  →  sl_json_stringify(100000000000000000000)
gcc: passing argument 1 of 'sl_json_stringify' makes pointer from integer
```

新增 `sl_json_stringify_scalar(SlValue)`（复用 `sl_json_stringify_value`，返回
自有内存），生成端按静态类型装箱：`char*` → `sl_str_view`（不拷贝，只读）、
`double` → `SL_BOX_DBL`、`bool` → `SL_BOX_BOOL`、`null` 字面量 → `sl_null()`。
`jsonStringify(1)` / `("x")` / `(true)` / `(null)` 现在分别给
`1` / `"x"` / `true` / `null`，与解释器逐字相同。

### 32.4 `print(null)` 与 `[1 null 2]`

`null` 的静态类型是 `long long`（为了参与比较/算术不必特判），于是
`print(null)` 落到 `printf("%lld", 0)`、数组字面量落到 `sl_arr_from_ints`：

```
print(null)        解释器 null            CLC 0
print([1 null 2])  解释器 [1, null, 2]    CLC [1, 0, 2]
```

修法：打印与容器装箱先认**字面量本身**（`isNullLiteralExpr`），不看静态类型；
数组的 `allInt` 快路径遇到 null 元素直接放弃（退回 MIXED + `sl_null()`）。

⚠️ 仍未修：`x = null` 之后 `print(x)` 还是 `0`（顶层变量的类型表里没有
"null" 这一档，改成 `SlValue` 会牵动整条算术链）。比较语义不受影响。

### 32.5 tcc 兜底路径缺 `strtoll`

```
tcc: error: undefined symbol 'strtoll'
```

`toInt` / `parseInt` 的运行时实现用 `strtoll`，而仓库自带的 tcc 在 Windows 上
不导出这个符号 —— "只有 tcc、没有 gcc"的机器上，任何用到 `parseInt` 的程序
都编不出来（tcc 是正式兜底路径，不是玩具）。加一层包装：

```c
#if defined(__TINYC__) && defined(_WIN32)
static long long sl_strtoll(const char* s, char** end, int base) {
    return (long long)_strtoi64(s, end, base);
}
#else
#define sl_strtoll strtoll
#endif
```

⚠️ 顺带确认 tcc 的另一个**既有**限制（与本次改动无关）：它不接受嵌套复合字面量
`(SlValue[]){ SL_BOX_BOOL(1), … }`，报 `index too large`。任何含 MIXED 数组
字面量的程序在 tcc 下都编不出来；gcc 路径不受影响。

### 32.6 门禁

```
node tests/test-suite.js                  1785 通过 / 0 失败（新增 10 项）
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/clc-codegen-snapshot.js        344/344（先验证差异范围再 --write）
```

快照 344 个文件全变是**预期**的：`sl_runtime.h` 会被内联进每一份生成的 C。
逐文件核对过尾部（`int main(` 之后）：只有 7 个文件因为 `print(<double>)` 的
发射点变化而不同（`examples/clc/test_clc.seed`、`win32_stress_sustained.seed`、
`tests/seed/basic/math_abs_sqrt.seed`、`core/core_math_mix.seed`、
`features/feat_matdet.seed`、`scn_math_operations.seed`、`scn_safe_divide.seed`），
其余 337 个只差 header。

### 32.7 已知未修（本轮新增/确认）

- **同一个类被不同类型构造**（`P(1)` + `P("x")`）：当时判定为高风险未修，
  **已于 §34 修复**（冲突字段与 init 形参成对降级为 `SlValue`，并补齐
  类外赋值与 super() 转交的装箱路径）。
- `format("{}", x)` 是**唯一**不走 `String(number)` 的出口（解释器刻意
  `toFixed(6)`），别顺手"统一"。
- `x = null` 之后 `print(x)` 仍打 `0`（顶层类型表没有 null 这一档）。
- tcc 不接受嵌套复合字面量（`(SlValue[]){ SL_BOX_BOOL(1), … }`，报
  `index too large`）——既有缺陷，任何 MIXED 数组字面量在 tcc 下都编不过。

## §33 两个兜底缺口：null 变量打印与 tcc 复合字面量（2026-11-24 晚）

### 33.1 `x = null` 后的 `print(x)`：只修"唯一一次赋值"这一种

`null` 的静态类型是 `long long`（参与算术/比较时不必特判），于是 `print(null)` 曾被
打成 `0`。字面量本身已在 §32.4 修掉；本轮处理**变量初值为 null** 的情形。

第一版把 `x = null` / `let z = null` 登记成 `SlValue`（与"闭包返回动态值"同一条路），
`print` 走 `sl_display_str` 按 tag 给 null。`tests/test-suite.js` 全绿，但
`diff-engines --clc` 出现 **4 个 build-fail**：

```
scn_advanced_memoization.seed   assigning to 'SlValue' from 'long long'
scn_function_patterns.seed      assigning to 'char *' from 'SlValue'
scn_hell_suite_2.seed           returning 'SlValue' but 'long long' expected
scn_redundant_connection.seed   cannot convert to a pointer type
```

四处都是同一个形态：`x = null` 之后**还有第二次赋值**（数字 / 字符串 / 指针）。
把变量改成动态槽会牵动 `return`、指针强转、闭包捕获等整条链，风险远大于收益。

最终口径（`src/cli.ts`）：新增 `multiAssignedNames`，只在**全程序只赋值一次且那次是
null 字面量**时登记动态值。判据故意保守 —— 宁可"多次赋值的变量第一次 print 仍打 0"，
也不改已有变量的 C 类型。实测语料里新增 2 个快照变化
（`scn_guard_pattern.seed`、`scn_promise_like.seed`），都是只赋一次 null 的顶层/局部量。

### 33.2 tcc 兜底不支持结构体复合字面量

仓库自带 tcc（`tools/tcc/tcc/tcc.exe`）是"机器上只有 gcc 不可用"时的正式兜底。
实测它的限制比想象的宽又窄：

```c
(SlValue[]){ SL_BOX_INT(1), SL_BOX_INT(2) }   → tcc: index too large
(SlValue[]){{ SL_INT, .ival = 1 }, …}        → gcc / tcc 都能编
```

即：**结构体复合字面量本身可以，元素用函数调用/嵌套复合字面量初始化不行**。
任何含 MIXED 数组字面量的程序在 tcc 下都编不出来（gcc 路径不受影响）。

修法放在 `src/cli/cli_clc_native.ts` 的**编译回退链**，不在代码生成端：

1. 扫描生成的 C，定位每个 `(SlValue[]){…}`（花括号配对、跳过字符串）；
2. 顶层逗号切分元素，把 `SL_BOX_INT` / `SL_BOX_DBL` / `SL_BOX_STR` /
   `SL_BOX_BOOL` / `SL_BOX_ARR` / `SL_BOX_MAP` / `sl_null` / `sl_ptr` /
   `sl_closure_ptr` 等写法改写成 `{SL_TAG, .field = value}`；
3. `SL_BOX_ARR/MAP` 的空指针语义用运行时 tag 保住：
   `{(x) ? SL_ARR : SL_NULL, .aval = (struct SlArray_s*)(x)}`；
4. 改写后的临时 `.tcc.c` **只传给 tcc**，gcc/cl 仍读原 `.c`，编译后清理临时文件。

所以生成物与 344 个快照基线**不受此项影响**；只有 33.1 带来的 2 个文件变化。

### 33.3 测试与门禁

新增 `tests/unit/test-clc-tcc-fallback.js`（2 项）：用非法的 `SEED_CLC_MARCH`
让 gcc 候选失败，强制落到 tcc，再比对解释器输出；覆盖 MIXED 数组 / JSON 标量 /
`format` / 闭包实参 / null 变量。`test-clc-number-format.js` 增加 1 项 null 变量。

```
node tests/test-suite.js                  1788 通过 / 0 失败（1785 + 3）
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
node tools/clc-codegen-snapshot.js        先 342/344（仅 2 个 null 用例变化），
                                         核对来源后刷新基线 → 344/344
```

⚠️ 本轮仍未修的同一类冲突已在 §34 解决（见下）。

## §34 同一类被不同类型构造：冲突字段降级为动态值（2026-11-24 晚）

§32.7 把它列为「静态类型下无解」，本轮修掉了。

### 34.1 症状与根因

```seed
class P { init(a, b) { this.a = a; this.b = b } }
P(1, "x").dump()
P("y", 2).dump()
```

先到先得地把字段定成 `long long`、构造函数形参却按第二次调用改成 `char*`，
生成 `sl_P_new` 里 `makes pointer from integer without a cast`。tcc 兜底能勉强
编出来但运行崩溃 —— **静默坏值比编译失败更危险**。

### 34.2 修法：字段与形参成对降级

在两轮 `inferClassParamTypesFromCalls` 之后统一看证据表
`classFieldTypeEvidence`：同一个 `类.字段` 同时出现「数字」和「指针」证据时，
把字段与所有写进它的 `init` 形参一起改成 `SlValue`。构造调用点已有的
`boxToSlValue` / 方法体的装箱路径随即生效，无需另造 ABI。

配套三个细节（每个都是实测才发现的）：

1. **cStmt 的外部字段赋值**：`p.a = 42` 原先直接生成 `self->a = 42`
   （`incompatible types when assigning to type 'SlValue' from type 'int'`）。
   新增 `fieldRhsForType`，方法内、类外、分支内的赋值共用一套装箱/解箱。
2. **super() 转交**：`init(y) { super(y) }` 里子类形参名 `y` 与父类字段 `x`
   不同名，构造点拿不到字段证据，却把父类 `init` 形参改成了新类型。
   在 `analyzeClassDef` 里按 super 实参序号补「子类形参 → 父类字段」映射，
   并把证据同时记到真正持有字段的祖先上（否则两边各自自洽，冲突检测不到）。
3. **子类的 properties 是父类表的副本**：只改祖先那份，子类仍按旧的 `char*`
   生成 `self->_super.x = strdup("")`，给 `SlValue` 赋 `char*`。
   降级时把相关类的字段表一起同步。

编译期仍会提示「字段 a/b 在不同构造点拿到不同类型，已降级为动态值」，
但不再是「生成的 C 会编不过」。

### 34.3 验证

新增 `tests/unit/test-clc-dynamic-field.js`（4 项）：交叉构造打印、动态字段的
算术/拼接/比较/方法内赋值、类外与分支内赋值、经 super() 转交的继承场景。
tcc 兜底路径也复验通过（强制非法 `-march` 触发降级）。

```
node tests/test-suite.js                  1792 通过 / 0 失败（新增 4 项）
node tools/clc-codegen-snapshot.js        344/344 unchanged（语料里没有这类冲突）
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
```

## §35 BUG 审查后的七项修复（2026-11-24 晚）

从 `notes/clc-bug-audit-2026-11-24.md` 的 12 个对抗用例出发，逐条修掉 8 项清单里的
7 项，另修两个顺带发现的口径问题。所有改动都可在 `git diff` 中单独回看。

### 35.1 指针间字段冲突：静默错值（最危险）

§34 的降级判据只认「数字 vs 指针」。`P([1 2])` 与 `P({"k": 3})` 让同一个字段拿到
`SlArray*` / `SlMap*`，字段停在先到的类型、形参按后到的落地；gcc 拒绝后回退 tcc
能编出二进制，但 `sl_display_arr(SlMap*)` 读错内存 —— **静默错值**。

改判据为「出现多种不兼容类型」（数值之间、闭包之间除外），并补读路径的权威判定：
新增 `upgradedDynamicFields`（`类名.字段`），`exprType` 的 Member 分支在
`fieldTypeHints` / `objectFields` 等弱证据**之前**查它；`printIndexValueExpr` 与
computed Member 的兜底也要认「对象是 SlValue ⇒ 数组在 `.aval`」。

### 35.2 函数 / 方法返回类型没跟着动态值升级

`fn id(x) { return x }` 被调用点推成 `id(SlValue)` 后，`funcReturnTypes` 还停在
早期局部表算出的 `long long`：`return x` 生成 `sl_to_int(sl_x)`，字符串实参得 0。
`let z = null; return z` 同理。

在**最后一次** `inferFunctionParamTypesFromCalls`（生成前那次）之后补一轮保守升级：
return 表达式本身是动态形参 / 动态局部量 / `SlValue` 时，把返回类型升级为 `SlValue`
（只升不降）。方法用同一判据，但要递归看 `return t + 1` 的操作数是否动态。

⚠️ 位置很关键：早于最后一次推断的插入点看不到最终的 `SlValue` 形参，补了也白补。

### 35.3 方法内动态局部量

`ensureDynamicValueLocalsScanned` 原来只扫 `FunctionDef`，方法里的
`t = this.a` 仍声明成 `long long sl_t`，赋值生成 `sl_to_int(self->a)`。
补一轮：遍历类 AST 的方法，赋值右值是动态字段读取且目标只赋值一次时，
登记进 `dynamicValueNames` / `funcLocalVarTypes`。

### 35.4 动态值的一元负号

`-p.a` 曾直接生成 `-(SlValue)`，gcc / tcc 都编不过。现在 `SlValue` 操作数走
`sl_v_neg`；静态非数值（`char*` / 容器 / 类指针）走 `NAN` 常量（解释器 `-"x"` 是 NaN），
`exprType` 同步返回 `double`。`sl_v_neg` 对 `SL_STR` 也返回 `NAN`（此前给 0）。

### 35.5 VM 函数内 let / var

`undefined_globals.js` 收集「已定义名字」时只取 `node.pattern || left || target`，
完整 parser 的 `VarDecl` / `LetDecl` 把名字放在 `node.name`，于是 `let z = 1` 的 z
不在合法集合，`print(z)` 被静态检查报 `Undefined variable`。补一个 `|| node.name`。

### 35.6 format 占位符口径

VM 的 `format` 只实现 `$n`；CLC 只实现 `{}`。解释器两种都支持（`{}` 优先、数组展开、
非整数 `toFixed(6)`）。两边各自补齐，三后端逐字一致。

### 35.7 调试警告污染用户输出

`clcWarnings.push('CONST: pending=… vdCount=…')` 与
`clcWarnings.push('CONST: promoted … globals to const')` 是编译期调试输出，会被
内联进每份生成 C 的 `/* CLC WARNINGS */` 块。两条都已移除。

### 35.8 门禁

新增 `tests/unit/test-vm-declaration-format.js`（2 项），
`test-clc-dynamic-field.js` 从 5 项扩到 9 项。

```
node tests/test-suite.js                  1799 通过 / 0 失败
node tools/diff-engines.js --clc --jobs 4 295 match / 8 gui-skip / 0 分歧
node tools/clc-seed-bootstrap.js          13/13
node tools/clc-feature-probe.js           56/56
node tools/clc-codegen-snapshot.js        344/344（删警告后刷新基线）
```

18 个对抗用例现在只剩 **1 项**差异：`0 / 0` 的除零语义
（解释器抛 `Division by zero`、VM 抛 `division error`、CLC 给 `NaN`）——
不在本轮清单内，留待后续。

⚠️ 审查报告与复现用例：`notes/clc-bug-audit-2026-11-24.md`，
`%TEMP%/sl/bugs/`（18 个 `.seed` + `compare.py`）。

## 36. 除零语义：三后端统一为 `Division by zero`（2026-11-24 第七轮）

BUG 审查 18 个对抗用例的最后一项：`0 / 0` 在解释器抛 `Division by zero`、
VM 抛 `division error`，CLC 给 `NaN`。展开后还发现两个更严重的分支：
VM 的 `% 0` 被常量折叠成 `NaN`（退出码 0），loop-JIT 把 `1 / 0` 发射成裸 JS `/`
得到 `Infinity`；CLC 的动态值 `sl_v_div/sl_v_mod` 直接把除数替换成 1。

### 36.1 VM

- `run_fast.js` / `run_full.js`：未捕获错误的文本与 try/catch 的错误值统一为
  `Division by zero`；`OP.MOD` 补上与 `OP.DIV` 相同的零除数检查（含 try/catch 分派）。
- `execute_op_inline.js` / `run_from_ip.js` 的 `OP.MOD` 同样抛
  `SeedLangError('Division by zero')`。
- `compiler.js` 常量折叠：`case '%'` 原来无条件算 `left % right`，零除数得到
  `NaN`；改成 `right !== 0 ? … : undefined`，让运行时路径抛错。
- JIT：`jit_compiler.js` 与 `jit_fast_path.js` 的 `/`、`%` 发射点只在**除数确定是
  非零常量**时才保留原生代码；其余情况 `return null` / `canBuild = false`，
  交给字节码路径检查。这样 `x % 2 == 0` 的 for-in 仍命中融合 JIT（回归测试守住），
  而 `1 / 0` 的循环不再静默算出 `Infinity`。

### 36.2 CLC

- `tools/clc/sl_runtime.h` 新增 `sl_div_dbl` / `sl_mod_i64` / `sl_mod_dbl`，
  并把 `sl_v_div` / `sl_v_mod` 的「除数替换为 1」改成抛错。
- 抛出走 `sl_promise_throw` 而不是 `sl_throw`：生成代码的 try/catch 用的是
  `sl_catch_depth` / `sl_catch_buf` / `sl_exception_val`，`sl_throw` 用的是另一套
  `sl_try_cur`，调用后者会绕过 catch 直接 exit(1)。
- `src/cli.ts`：`%` 生成 `sl_mod_dbl` / `sl_mod_i64`，`/` 生成 `sl_div_dbl`。

### 36.3 测试

新增 `tests/unit/test-division-by-zero.js`（10 项，注册进套件）：整数/浮点除法、
`0 / 0`、变量除数、整数/浮点取模、try/catch 错误值逐字比对、类字段作除数、
loop-JIT 回退。每项都同时跑解释器、`--vm`、`--compile-c --run` 三路并比对
stdout 与最后一行 stderr。


## §37 Win32 交互式 UI：能用，但要自己写控件（2026-11-24）

问的是「在 Win32 里写一个 UI，能不能交互用」。结论：**能**。
`examples/clc/win32_ui_demo.seed` 是一个 640×480 的即时模式界面，带
标签页 / 按钮 / 复选框 / 单选 / 滑杆 / 开关 / 画布，鼠标与键盘都实测生效。

### 37.1 可用的原语

`win32.*` 只提供**像素级**能力，没有原生控件：

| 类别 | API |
|---|---|
| 绘制 | `clear` / `fillRect` / `fillCircle` / `fillSpan` / `setPixel` / `drawText` / `drawInt` |
| 输入 | `isKeyDown(vk)`（电平）、`mouseX/mouseY`、`isMouseDown(0/1/2)`、`mouseWheel()`（读后清零） |
| 窗口 | `pollEvents` / `present` / `setWindowTitle(Fmt)` / `perfMillis` / `envInt` |

所以按钮、勾选框、滑杆全部是「矩形 + 命中测试 + 自己维护状态」，大约 400 行。

### 37.2 修掉的一处坐标 BUG

`WM_LBUTTONDOWN/UP`、`WM_RBUTTONDOWN/UP`、`WM_MBUTTONDOWN/UP` 原先只改按键位，
**不更新 `g_mouse_x/y`**（只有 `WM_MOUSEMOVE` 更新）。真实鼠标一般会先发 MOVE，
所以平时看不出来；但触摸板轻点、程序化 `PostMessage` 这类「只有 DOWN/UP」的路径
会用上一次的旧坐标做命中测试 —— 实测点 `[+]` 却命中了侧栏标签页。

修法：六个按钮消息都从 `lParam` 同步坐标（`sl_win32_rt.c` 的 `SlWndProc`）。
这条改动不影响生成 C，只影响 GUI 链接期运行时。

### 37.3 体验边界

- 字体固定 `Consolas 13px`（`sl_win32_ensure_text_font`），中文靠系统字体链接回退，
  实测可读；想做标题/大字号得自己用矩形拼或用 `fillCircle` 画。
- 没有文本输入（无 `WM_CHAR` 转发、无 IME），要做输入框得自己把 VK 映射成字符。
- 没有 DPI 感知，窗口固定 640×480（`SL_WIN32_FB_W/H`），高 DPI 下系统会拉伸。
- 纯软件光栅：全屏重绘时 640×480 约 160–230fps，加 60fps 节流后 CPU 占用可以忽略。

### 37.4 验证方式

- 渲染：`SEED_WIN32_AUTOCLOSE=1 SEED_WIN32_AUTOCLOSE_MS=700 SEED_WIN32_DUMP_BMP=x.bmp app.exe`
  → 退出前把帧缓冲导出成 BMP（`sl_win32_dump_bmp`）。
- 交互：用 `PostMessage` 注入 `WM_KEYDOWN/UP`、`WM_MOUSEMOVE`、`WM_LBUTTONDOWN/UP`、
  `WM_MOUSEWHEEL`。实测结果：计数页点两次 `[+]` + 两次空格 + 勾选自动递增 → `count=30`；
  控件页拖拽 + 滚轮 → `slider=85`、开关变绿；画布页三段拖拽 → 39 个点、笔刷 12px；
  按 Esc 1.03s 退出（自动关闭设的是 9s）。
- 手动注入：`tools/win32_ui_probe.py counter|controls|canvas`（ctypes 调 `PostMessage`，不用 Add-Type），
  跑完把截图导成 BMP。
- 工具：`tools/verify-clc-win32-ui.js`（编译 → 跑 0.7s → 导 BMP → 断言尺寸/配色/文字像素），
  `npm run verify:clc-win32-ui` 会打印 4 项检查。无桌面/无编译器时按 skip 处理，不会假失败。

## 38. 仪表盘化改造：在「没有 alpha、没有大字号」的前提下做视觉（2026-11-24 第九轮）

§37 的界面能用，但看着平。这一轮把 `examples/clc/win32_ui_demo.seed` 整体重做成
一块 640×480 的仪器台（1315 行，四个模块：COUNTER / CONTROLS / CANVAS / TELEMETRY）。
没有改运行时、没有改代码生成，只用了 `fillRect` / `fillCircle` / `drawText` / `drawInt`
四个原语。以下是可复用的做法与踩到的点。

### 38.1 约束 → 对策

| 约束 | 对策 |
|---|---|
| 字体固定 Consolas 13px，没有大字号 API | 大数字用**七段数码管**（矩形拼），字高 66px，视觉层级靠几何而不是字号 |
| 没有 alpha 混合 | 辉光用**预生成暗色**做外圈（`CYANX` 包 `CYAN`）；渐变用 12 条色带近似 |
| 没有三角函数内建可用（`sin` 在 CLC 里有，但渲染路径里混浮点会触发整数编码快路径） | 示波器用**整数三角波**，全程 `long long` |
| `drawText` 每次 `CreateCompatibleDC` + 选位图 | 一帧文本调用控制在 ~35 次，宁可多画矩形 |
| 没有圆角、没有阴影 | 用 1px 边框 + 四角 L 形标记（`corner()`）建立"仪器面板"的骨架 |

### 38.2 七段数码管是这套界面的主力

`segDigit()` 里 7 段的 bitmask：`a=1, b=2, c=4, d=8, e=16, f=32, g=64`，
0..9 的遮罩表直接写成 if 链（CLC 对数组字面量/嵌套数组不友好，if 链最稳）。

三个细节决定像不像真表盘：

1. **鬼影段**：先把 7 段全部用近黑色（`GHOST = rgb(10,24,30)`）画一遍，再点亮。
   未点亮的段留一层轮廓，整块屏才有 VFD/LED 的"屏感"，而不是几个孤立色块。
2. **前导零要暗**：`drawNumber(..., sig, col, dimcol, ghost)` 多带一个有效位数，
   左侧补零用 `CYAND`。`000042` 里只有 `42` 是亮的 —— 这一步比加发光更有效。
3. **段厚与间距**：42×66 的字符、段厚 7、字符间距 7。竖直段长 `vt = (h - 3t) / 2`
   （=22），`g` 段在 `y + t + vt`，`d` 段在 `y + h - t`，这样接缝只差 1px。

`drawNumber` 里对 `ddiv` 做 `int(ddiv / 10)`：CLC 的 `/` 是浮点除法，
不 `int()` 包一层的话，除法结果会把后续下标/尺寸推成 double。

### 38.3 示波器：整数三角波 + 竖条连线

```
p1w = (sx * 3 + int(now / 6)) % 128
if p1w > 64 { p1w = 128 - p1w }
y1 = center - (p1w - 32)
```

两列之间取 `min/max` 画一条竖条（宽 2）而不是画点，线条才连续；否则在 60fps 下
会看到虚线。CH2 用不同的频率（`sx * 2`）与相位（`+30`）/幅度（`*3/4`），
两条轨迹才不会完全同步、看着像一根。

### 38.4 布局与克制

- 栅格：顶栏 40px、侧栏 132px、内容区 148..628、状态栏 28px；所有面板对齐这条轴。
- 强调色只出现在三处：选中态、七段数码管、CH1 轨迹。其余全是灰阶 + 1px 线，
  颜色一多就廉价。
- 每页只留**一个主视觉**：COUNTER 是数码屏，CONTROLS 是电平柱，CANVAS 是笔迹，
  TELEMETRY 是示波器。其他元素都是陪衬。
- 动效只用三种：顶栏扫光、数码屏扫描线、示波器扫描线。全部由 `now` 取模驱动，
  没有状态机、没有缓动函数。

### 38.5 代价与验证

- 一帧约 330 次绘制调用（其中文本 ~35 次），`sleep(16 - spent)` 节流后稳定 58~60fps
  （不节流 200fps 上下）。四个页面切换、鼠标拖拽、滚轮都无卡顿。
- `tools/verify-clc-win32-ui.js` 的断言从"某个精确底色"改成结构性判据
  （原来断言 `BG` 精确等于某个颜色，重做配色后必然假失败）：
  `distinct ≥ 300` / 暗像素 55%..98% / 面板色 ≥ 8% / 强调色 ≥ 600 / 亮文字 ≥ 500。
  实测：distinct 739、dark 94.2%、panel 27.5%、accent 2034、bright 980。
- `tools/win32_ui_probe.py` 增加 `telemetry` 场景，四页坐标全部按新布局更新。
- 快照语料仍是 345 个（同一个示例文件内容变了），`--write` 刷新后 345/345 unchanged；
  旧基线备份在 `/tmp/baseline.bak3`。

### 38.6 回滚

`examples/clc/win32_ui_demo.seed`、`tools/verify-clc-win32-ui.js`、`tools/win32_ui_probe.py`
目前都还没纳入 git（`git status` 里是 `??`），这一轮是**原地重写，没有版本可 checkout**。
上一版（§37 的能力验证版，约 570 行）完整留在会话记录里，需要时可以照记录恢复成
`win32_ui_demo_v1.seed` 与新版并存。

确定性可回滚的只有快照基线：刷新前备份在 `/tmp/baseline.bak3`，覆盖回
`tools/clc-snapshot-baseline.json` 即可。

## 39. GPU 后端：D3D12 硬件管线、纹理采样、alpha 混合（2026-11-25）

此前 Win32 后端只有 GDI 软件光栅：没有纹理采样、没有 alpha、分辨率写死 640x480。
这一轮把它补成一条真正的 GPU 管线，并把能力沉淀成语言的 `gpu.*` API，而不是一次性示例。

### 39.1 结构

| 文件 | 职责 |
|---|---|
| `tools/clc/sl_gpu_rt.c` | 新增，D3D12 运行时（~1250 行 C，零警告）：设备/队列/3 帧 FLIP_DISCARD 交换链、RTV+DSV 堆、根签名（CBV + SRV 表 + 静态采样器）、两套 PSO、每帧上传顶点缓冲（48MB）、常量缓冲、纹理 SRV、`D3DCompile` 运行期编译内联 HLSL |
| `tools/clc/sl_win32_rt.c` | 帧缓冲尺寸改为 `SEED_WIN32_W/H` 可配并夹紧；新增 `sl_win32_gpu_owned`：GPU 接管后 `WM_PAINT` 跳过 GDI 贴图（否则盖掉交换链，画面全黑） |
| `src/cli/clc_win32_link.ts` | `CLC_WIN32_GPU_RT_FILENAME` / `CLC_GPU_LIBS_MINGW = d3d12,dxgi,d3dcompiler` / 源文件路径解析 |
| `src/cli/cli_clc_native.ts` | 链接源与库按「GPU 运行时是否存在」动态追加；tcc 兜底**剔除** GPU 源与 GPU 库（tcc 无 D3D 头，会得到「能启动但画不出」的假产物） |
| `src/cli.ts` | `gpu.*` 与 `win32.r3d*` 映射 + `clcWinGui` 前导声明 |
| `examples/clc/win32_3d_game.seed` | 3D 建造演示（使用纹理/alpha/自发光/任意分辨率） |

顶点跨语言布局：i32 定点数组，每顶点 12 个 int32 —— 位置/法线 `*256`、UV `*1024`、
颜色 `0xFFRRGGBB`（负数等位）、自发光 0..255、alpha 0..255、标志（0 受光 / 1 不受光 / 2 NDC 直通）。

### 39.2 五个让画面「什么都没画」的坑（按发现顺序）

1. **`gpu.mesh` 收的是顶点数，不是 int 数。** Seed 侧把 `VI`（每个顶点 +12）当顶点数传，
   运行时读进 12 倍的垃圾 → 满屏巨大三角形。症状：屏上有几何但完全不成形。
2. **常量缓冲里的矩阵必须声明 `row_major`。** C 侧 memcpy 的是行主序数组，HLSL 的
   `float4x4` 默认按**列主序**打包，读进来就是转置矩阵：`w` 那一列变成 0，所有顶点被整体裁掉。
   症状：只有清屏色，一颗像素都不出来（也解释了为什么之前"修矩阵"时好时坏）。
3. **行向量约定下，view 的基向量要按列写。** `u[c] = dot(p, 第 c 列)`，把 right/up/forward
   横排进 `m[0..2]/m[4..6]/m[8..10]` 会让 `viewY` 串到 `fwd.z` 上：
   地面被压成一条 5px 横线（看上去像"相机高度没生效"）。正确写法是竖着写：
   `m[0]=rx, m[1]=ux, m[2]=fx; m[4]=ry, m[5]=uy, m[6]=fy; …`，平移仍在 `m[12..14]`、`m[15]=1`。
   透视矩阵原本就是对的（`m[10]=zf/(zf-zn), m[11]=1, m[14]=-zn*zf/(zf-zn)`）。
4. **光照方向约定要一次说清。** 着色器算 `dot(n, -lightDir)`，若 API 直接存调用方给的
   "指向太阳"向量，地板永远只剩环境光。现在 `gpu.light` 的入参定义为**指向光源**，
   实现里取反存"光照行进方向"，调用方不再到处写负号。
5. **透明 HUD 的 z。** NDC 直通标志写 `z=0`（最近），配合混合 PSO 的 `DepthWriteMask=ZERO`，
   后画的层才能压在前面的层上；否则 HUD 内部会互相遮挡。

诊断手段（都留着）：`SL_GPU_DEBUG=1` 打印 viewProj / 首顶点 / 每批包围盒 + CPU 侧复算的
clip→ndc，`SL_GPU_VERTS=1` 打印逐顶点坐标。**CPU 侧复算 NDC 是分界点**：矩阵错还是光栅错，
一打印就分清，比反复改着色器快得多。

### 39.3 无头出图（截图链路换成真正像素）

窗口截图靠 `PrintWindow`，会受 DPI 与缩放影响，4K 下根本不能当证据。改为**回读 backbuffer**：

```
SEED_GPU_DUMP_BMP=out.bmp           # 第 N 帧把 backbuffer 存成 32bpp BMP
SEED_GPU_DUMP_FRAME=110             # 默认 40
SEED_GPU_DUMP_EXIT=1                # 存完自动 WM_CLOSE（默认 1）
SEED_GPU_NOVSYNC=1                  # 关垂直同步量真实帧率
```

实现要点：`CopyTextureRegion` 的目标缓冲行距必须 256 字节对齐
（`(w*4+255)&~255`）；footprint 格式必须与交换链一致（`R8G8B8A8_UNORM`，不是 BGRA）；
BMP 写负数高度=顶行在前，省一次翻转。`tools/bmp2png.py` 转 PNG（只依赖 zlib）。

### 39.4 分辨率解耦

`SEED_WIN32_W/H` 决定窗口，`SEED_RENDER_W/H` 决定交换链，中间由
`DXGI_SCALING_STRETCH` 拉伸。所以 960x540 的窗口里可以渲 3840x2160，
鼠标 NDC 仍用窗口尺寸（`win32.width/height`），投影宽高比用交换链尺寸。
**测试时必须选同宽高比**（都 16:9），否则画面被拉伸、拾取也会偏。

实测（Rocket Lake 集显/独显同一台机，`SEED_AUTO=1`，180 帧，含启动）：

| 渲染分辨率 | 垂直同步 | 关垂直同步 |
|---|---|---|
| 1920x1080 | 63 fps | 188 fps |
| 2560x1440 | 62 fps | 170 fps |
| 3840x2160 | 61 fps | 153 fps |

4K 仍 153fps，瓶颈在 Seed 侧每帧重建约 1.1 万顶点的 CPU 工作，不在 GPU。
出图：`docs/shots/3d_game_1080p.png` / `_1440p.png` / `_2160p.png`。

### 39.5 语言级的 CLC 陷阱：局部名被提升成文件级变量并复用类型

`num4` 里用 `ax` 当数字排布的游标（double），而顶层自动演示块里 `ax` 被赋成
`int(sin(...)*8)`。CLC 把函数体内未声明的名字提升为**文件级**变量，并沿用已经推断出的类型
——`sl_ax` 是 `long long`，于是 `sl_ax = sl_nx` 把 -0.955 截断成 0，四位读数全画在屏幕原点，
y 坐标却是对的（那个变量是真 double）。症状极具迷惑性：几何存在、数量对、位置全错。

由此得出的写法约束（已写进样例注释）：
1. **函数内的局部量要与顶层变量、其他函数的局部量都不重名。** 样例里统一加了前缀
   （`g*` 段内、`h*` HUD、`n*` 数字、`w*` 世界、`e*` 自发光、`pk*` 拾取）。
2. 同名的 double 跨函数共享不至于立刻出错，但**只要有一处被推成整数，所有使用者一起坏**。
3. 这条目前靠纪律而非编译器检查：`tests/unit/test-clc-corpus-symbols.js` 只查符号存在性，
   查不出类型复用。后续可以做一个「跨函数同名局部」的 lint（本次用脚本列了一遍，
   样例里已无重复）。

### 39.6 顺带修的两处

- `tools/screenshot.py` 的标题匹配从 `FindWindowW` 精确匹配改为 `EnumWindows` 子串匹配
  （标题里有实时 fps，精确匹配永远失败），并用 `PrintWindow(PW_RENDERFULLCONTENT)` 替代
  `BitBlt`（后者在 D3D 窗口上会 180° 翻转 + DPI 缩放）。
- `tests/unit/test-clc-corpus-symbols.js` 的 runtime 概念补上链接期模块
  （`sl_win32_rt.c` / `sl_gpu_rt.c`）：`sl_gpu_*` 确实存在，只是不在 `sl_runtime.h` 里。
  `RUNTIME` 仍只用于 `splitUserCode` 定位内嵌头，语义没有被削弱。

### 39.7 回滚

- `tools/clc/sl_gpu_rt.c`、`tools/bmp2png.py`、`examples/clc/win32_3d_game.seed` 都是新增文件，删掉即回滚；
  `sl_win32_rt.c` / `src/cli*.ts` 的改动都是「有 GPU 运行时才生效」的追加分支，
  删掉 `sl_gpu_rt.c` 后链接源与库会自动退回纯 GDI 路径。
- 快照基线已刷新（用户确认后执行 `--write`）：345 → **347** 条。写入前后逐条比对
  `added=2, removed=0, changed=0`，即只补了两个新示例，既有 345 条哈希一位没动；
  重新比对为 347/347 unchanged。若要撤销：`git checkout tools/clc-snapshot-baseline.json`。

## 40. 软件光栅 `sl_r3d_*`：五个真 bug 与颜色通道统一（2026-11-25）

`examples/clc/win32_3d_builder.seed`（无 GPU 兜底路径）此前是「HUD 正常、场景满屏碎三角形」。
按「最小用例 → 单要素对照」逐层剥开，一共**五个**独立缺陷，任何一个都能让画面全废。
记录在这里是因为它们全部是**跨语言契约**问题，不是调用方的笔误。

另有一条**误判**（40.3 的逗号分参）当场被我写进结论、次日复核时被否证，也一并留在文里
当反面记录 —— 它说明「改一处、画面没变好」就该回头质疑那处改动，而不是继续往下猜。

**证据**：`docs/shots/3d_builder_ladder.png` / `.html` 是五步阶梯，每格只比前一格多修一处
（碎三角 → 地形通但建筑是平躺薄片 → 立体但色错 → 色对但只有一座 → 完整）。
中途每步都留了帧，`docs/shots/3d_builder_stage{1..5}.png`。单张「修复前」截图没有判读价值：
五个缺陷叠在一起时，任何单点判断都会被其余四个掩盖。

### 40.1 光栅器只接受正面积，一半的面永远画不出来

`sl_r3d_tri` 原判据：

```c
area = (fx1 - fx0) * (fy2 - fy0) - (fx2 - fx0) * (fy1 - fy0);
if (!(area > 0.0f)) { g_r3d_rej++; return; }
```

`area` 的符号只表示**屏幕绕序**（y 向下时顺时针为负）。凸体的四个侧面里，总有一半绕序为负 ——
实测一个 -X 面四角 `q = (19599412,22592441) (20968892,24015600) (20968800,22243976) (19553096,20840954)`，
两个三角形的叉积分别是 **-2.4e12** 和 **-2.4e12**，全部被拒。画面里只剩顶面薄片相互叠成一条带，
看起来像"碎三角形"，其实是"只有水平面"。

现在改成双向：

```c
/* area 为负时 inv_area 同为负，重心坐标 e0/e1/w2 仍然正确；
 * 背面剔除交给调用方在世界空间做（法线点乘视线）。 */
if (!(fabsf(area) > 1e-9f)) { g_r3d_rej++; return; }
```

**代价**：调用方忘记剔除时会把背面也画出来（多花填充率，视觉上因深度测试通常不可见）。
**收益**：不再有"某个朝向的面永远消失"这种极难定位的隐性契约。

### 40.2 16.16 定点叉积在 int64 里溢出

地形用屏幕空间叉积做背面剔除，写法是「定点域整数相乘」：

```c
ax = int(SXP[c]) - int(SXP[a])      /* SXP = 像素 * 65536 */
cr = ax * by - ay * bx
```

`SXP` 最大可到 `640 * 65536 ≈ 4.2e7`，但**超出屏幕的顶点**（`FOVD/czz` 在 czz 接近近平面时爆炸）
可以让它到 `4.8e9`。两两相乘 = **2.3e19**，超过 int64 上限 `9.2e18` → 溢出后符号翻转 →
**一半格子被随机剔除**，表现为"棋盘状黑洞"。

修法：在 double 域算。

```c
crf = (SXP[c] - SXP[a]) * (SYP[b] - SYP[a]) - (SYP[c] - SYP[a]) * (SXP[b] - SXP[a])
if crf > 0.0 { ... }
```

double 的 53 位尾数在 2.3e19 量级仍能正确保留符号，这正是剔除需要的全部信息。

> 排查提示：这类溢出**不会崩、不会警告**，症状是"数量对、位置对、缺一半"。
> 与"绕序写反"的症状几乎一样，区别是绕序错了会更规整（整片缺或整片翻），溢出是碎块。

### 40.3 误判更正：逗号分参没问题，真正的坑是「值后面紧跟括号」

> 本节原先写成「CLC 的实参分隔符是空格、逗号会把 8 个实参切乱」。**这个判断是错的**，
> 2026-11-25 用最小用例 + 回看当轮生成的 `builder.c` 否证了它，留在这里当反面记录。

**否证证据一**：当轮第一次生成（修复前）的 `builder.c` 第 6869–6874 行，六个面的调用是

```c
sl_faceShade(sl_wx + sl_s, sl_wy, sl_wz, sl_s, sl_baseR, sl_baseG, sl_baseB, 0);
...
```

实参个数与顺序**全对**。也就是说那 6 行逗号写法本来就能正确生成，
后来改成空格+落变量只是**风格统一，不是修复**（改了之后画面并没有变好，随即才查出 40.4）。

**否证证据二**：最小用例（`argsep.seed` / `argsep2.seed`，`--compile-c` 直接看产物）

```
fn f(a b c) { return a + b*10 + c*100 }
f(1, 2, 3)        → sl_f(1, 2, 3)                  ✅
f(1 2 3)          → sl_f(1, 2, 3)                  ✅
f(1, 2, (x - y))  → sl_f(1, 2, sl_x - sl_y)        ✅
f(1, 2, x - y)    → sl_f(1, 2, sl_x - sl_y)        ✅
```

**逗号和空格都是合法分隔符**，括号包住一个完整表达式也没问题。

**真正的坑**是空格分参时，某个实参的值后面**紧跟一个括号组**：

```
fn g(a b c d e) { ... }
g(0 y0 W (y1 - y0) 3)
  → sl_g(0, sl_y0, sl_W(sl_y1 - sl_y0), 3)     ← 4 个实参，且把 W 当函数调用
  → gcc: called object 'sl_W' is not a function / too few arguments to function 'sl_g'
```

`W (…)` 被解析成「调用 W」。这正是
`win32.fillRect(0 y0 W (y1 - y0) ci(...))` 少一个实参、
报 `win32.fillRect(x, y, w, h, color) expects 5 arguments`、整片天空没画出来的原因。
修法是先把括号算式落成变量再传（`bh = y1 - y0`）。

**结论**：判据只有一条 —— 空格分参时不要让实参以 `(` 开头；或者干脆统一用逗号。
`W - 190` 这种不带括号的二元表达式两种写法都正常，所以 HUD 一直没事。

### 40.4 方块与地形的坐标基不一致，整座城被推到 30 米外

- 地形顶点：`TX[ti] = TORG + tii * TS`（`TORG = -TG*TS*0.5`，格号 0..TG）
- 方块：`wx = TORG + gx * TS`（`gx` 来自 `buildScene`，范围 -9..5）
- 拾取：`tx = int(pkHx + 20.5) - 20` → 格号 = **世界坐标 / TS 取整**

后两者是「格号以原点为中心」，只有 `drawBlock` 又加了一次 `TORG`。
结果塔被放到 `x = -28.9 + (-2)*1.7 = -32.3`，正好在地形边界外 —— 远处只有一片空地。

改成 `wx = gx * TS` 后塔立刻出现在画面中央。**判据**：`buildScene` 与 `updatePick` 用同一套格号，
`drawBlock` 必须跟它们一致，只有地形顶点用绝对索引。

### 40.5 `ci()` 的通道顺序与帧缓冲相反，整幅画偏橙

帧缓冲是 top-down BGRA（小端即 `0xAARRGGBB`），所以 r 必须在**高位**：

```c
/* 对 */
return 4278190080 + rr * 65536 + gg * 256 + bb     /* win32_ui_demo.seed */
/* 错 */
return 4278190080 + bb * 65536 + gg * 256 + rr     /* win32_3d_builder.seed 原版 */
```

错的那版把 r 放低位、b 放高位，等于全图红蓝互换。因为所有颜色都走这一个函数，画面**自洽地偏橙**
（红蓝互换后仍是有层次的暖色），肉眼不容易判定"这是 bug"——
直到采样像素才看出来：塔顶 `(159,132,112)`、地形 `(144,118,98)`、侧楼 `(178,148,126)`，
**全是 R > G > B 的橙褐**，本该是青蓝的 `ci(24, 96, 112)` 也变成了橙。

统一到 `0xAARRGGBB` 后，`fogOf` 的拆包/打包也要同步（`r0 = (col>>16)&255`、`b0 = col&255`），
地形基色改回显式的暖灰 `ci(lum*1.06, lum*0.99, lum*0.88)`（原先是靠通道互换"意外"得到暖色）。

### 40.6 局部名污染：`while k < 6` 只跑一次

`blockAt` 内部用 `k` 当扫描游标，而 `k` 是**文件级**变量（CLC 把函数内未声明的名字提升到文件级）。
`addBlock → blockAt` 返回时 `k` 已经被改成 `BN`，于是 `buildScene` 里的

```c
k = 0
while k < 6 { ... addBlock(gx 0 gz 3) ... k = k + 1 }
```

第一次迭代后 `k = BN` 就退出 —— **6 根柱子只建出 1 根**（`blocks=53`，手工计数应为 75）。
给 `blockAt`/`delBlock`/柱子循环分别换成 `bak`/`dlk`/`pck` 后 `blocks=75`，
画面才出现环绕主塔的六根红柱。

这是 §39.5 那条约束的**第二次踩坑**（第一次是 `num4` 的 `ax`）。两次的共同点：
出错的名字都是 `k` / `ax` 这种**极短、人人都想用**的名字。

### 40.7 场景参数：碗形坡度与相机高度必须匹配

`heightAt` 的 `bowl = rad*rad*0.013` 在角落（`rad ≈ 40.9`）给出 **21.7 米**的盆地边缘，
而相机 `camY = focY - fwdY*camDist ≈ 12` 米 —— 相机在谷底，四周全是陡壁，
画面自然"满屏尖三角"。这不是渲染 bug，是场景参数。

调整到 `bowl = rad*rad*0.0062`（边缘 ~10 米）+ `camPitch = 0.62` / `camDist = 34`（相机 ~21 米）
后，俯视盆地 + 中央塔 + 六根外圈柱的构图才成立。

### 40.8 结论与代价

| 项 | 修前 | 修后 |
|---|---|---|
| 场景可见性 | 满屏碎三角形，无建筑 | 中央塔 + 侧楼 + 6 根环柱 |
| `blocks` | 53（循环被污染） | 75 |
| 色调 | 全图橙褐（通道互换） | 灰塔 / 红顶 / 棕楼 / 暖灰地形 |
| 地形完整度 | 棋盘状黑洞 | 连续，仅近平面裁剪 |
| 帧率（640x480，AUTO） | 55~59 fps | 58~59 fps |
| 门禁 | — | `test-suite` 1809/1809；快照刷新后 347 条、347/347 unchanged；bootstrap 13/13；probe 56/56；`verify:clc-win32-ui` OK |

改动集中在两个文件：

- `tools/clc/sl_win32_rt.c`：`sl_r3d_tri` 的双向光栅（一处判据 + 注释）。
- `examples/clc/win32_3d_builder.seed`：§40.2~40.7 的调用方修复。

**回滚**：`sl_win32_rt.c` 只动了 `area` 判据，恢复 `if (!(area > 0.0f))` 即回到"只画正向面"；
样例是新增文件（`git status` 里是 `??`），整体删除即回滚。

**未做**：软件光栅路径没有纹理采样、没有 alpha 混合、没有光照模型（只有逐面常数亮度），
这些能力在 GPU 路径（§39）里才有。`sl_r3d_*` 的定位是"没 D3D12 的机器上还能出图"，
不是与 GPU 路径对等。

---

## §41 GPU 管线升级：多 pass、阴影、HDR / Bloom、天空

§39 的 GPU 后端只有"一个 pass 直写 backbuffer + 一个方向光"，出图能看，但离
"游戏画面"差得远。§41 把帧结构整个换成多 pass，并把这条链路上踩到的坑记在这里。

### 41.1 帧结构：先记录、后提交

`gpu.mesh()` 不再立刻 `DrawInstanced`，而是把顶点解码进 VB 后记一条批次
（`first / count / blend / tex / ndc`），`end()` 时统一提交：

```
阴影 pass（2048² 深度图，只画世界批次）
  → 天空 pass（全屏三角形，深度关闭）
  → 场景 pass（R16G16B16A16 浮点靶，深度开）
  → Bloom（1/4 与 1/8 两级亮度提取 + 可分离高斯，共 6 个 pass）
  → 合成（ACES + FXAA-lite + 暗角 + 颗粒 → backbuffer）
  → HUD pass（NDC 批次直写 backbuffer，不过色调映射）
```

必须改成两阶段的原因是**阴影要把同一批顶点再画一遍**，即时模式在
`mesh()` 返回时几何已经画掉了，没法重放。

### 41.2 全屏三角形的 uv 朝向（画面上下翻转）

```hlsl
float2 p = float2((id << 1) & 2, id & 2);
o.pos = float4(p * 2.0 - 1.0, 0.0, 1.0);   /* 错：uv.y=0 落在屏幕底边 */
o.pos = float4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);  /* 对 */
```

D3D 的裁剪空间 +y 是**屏幕上方**，而纹理行 0 是**顶行**。按 `p*2-1` 摆顶点时，
`uv.y = 0` 落在底边，采样就把纹理读反了 —— 整幅场景上下翻转。
HUD 是合成之后直接写 backbuffer 的，方向不受影响，所以现象是
**"世界翻了、HUD 没翻"**，很容易误判成投影矩阵的问题。

天空 pass 用的是同一份 uv，`ndc` 也要跟着写成
`float2(uv.x * 2 - 1, 1 - uv.y * 2)`，否则天空与几何反向。

### 41.3 阴影图 SRV 从来没绑上

根签名里 `t1` 是阴影图，但 `sl_gpu_mesh` 只 `SetGraphicsRootDescriptorTable(1, 纹理)`。
`SampleCmp` 读未绑定描述符返回 0，`0 <= ref` 恒真 → 所有像素都判"没遮挡"。
**症状是"阴影怎么调都不出现"，而不是报错。** 场景 pass 里必须补一次
`SetGraphicsRootDescriptorTable(2, g.srvGpu[4])`（整帧绑一次即可，不必逐批次）。

### 41.4 常量缓冲被后处理串改

合成 pass 需要纹素尺寸做 FXAA，当时把 `misc[0..1]` 借去存 `1/w, 1/h`。
但 `misc` 原本是"阴影图步长 / 世界纹素 / 开关"，而 CB 是**每帧复用**的，
于是下一帧的阴影采样拿到 `1/1920` 当 PCF 步长、法线偏移约等于 0 →
地表整片自阴影，画面变成一团黑。

修法两条：
1. 每个 pass 用独立 CB 槽位（每帧 9 份 × 512B，`SL_GPU_CB_PASS`）；
2. `end()` 开头无条件重建 `misc`，不依赖"上一次是谁写坏的"。

### 41.5 sRGB 解码（不做出图整幅发灰）

颜色是按"直接写 backbuffer"调的显示值。加了 ACES + gamma 之后，如果仍拿
这些值当线性光照，中间调会被整体抬亮一档：实测天空、地面、受光面全落在
`100±10`，明暗完全糊在一起。

规则：**进入光照前 `pow(c, 2.2)`，合成时 `pow(1/2.2)` 出来**。
albedo、自发光、天空、雾色四处都要做 —— 雾色最容易漏，它比地表亮时
远景会被糊成一片灰。

### 41.6 其余三处

- `SampleCmpLevelZero` 的采样器必须声明成 `SamplerComparisonState`，
  写成 `SamplerState` 直接编译失败。
- 场景靶 / bloom 靶的 SRV 在 `create_targets` 里创建，所以 **SRV 堆必须早于
  `create_swap`**，否则句柄是空的，启动即崩。
- 阴影光锥按世界包围盒拟合时**半径要封顶（80）**。地表平面 400×400 会把
  半径撑到 283，2048 图对应纹素 0.3 米，阴影边缘全是块状。

### 41.7 材质位

顶点 `[9]` 原来只放自发光 0..255，高 16 位空着。现在：

```
bit0..7   自发光
bit8..15  粗糙度（0..255）
bit16..23 高光强度（0..255）
```

低两字节都为 0 时取默认电介质（粗糙 0.55 / 高光 0.16），所以老样例不改也有高光。
`SlGpuVert` 相应加了 `rough / spec` 两个 float，输入布局多一个 `TEXCOORD2`
（偏移 64，每顶点 72 字节）—— 顶点数组本身仍是 12 个 int32，跨语言契约没变。

### 41.8 验证

- `tests/test-suite.js` → 全部通过（1809 项）
- `clc-codegen-snapshot.js` → 346 unchanged / **1 changed**（就是被改的
  `win32_3d_game.seed`）/ 0 added / 0 removed
- 三档分辨率回读出图：1920×1080 / 2560×1440 / 3840×2160，
  产物在 `docs/shots/3d_game_{1080p,1440p,2160p}.png`

**回滚**：`sl_gpu_rt.c` 与 `win32_3d_game.seed` 两处 `git checkout` 即回到单 pass 版本；
`gpu.grade` 是纯增量 API，不调用时行为不变。

---

## 42. CUDA → D3D12 纹理通路：从「两条路各自能跑」到「数值对得上」（2026-11-25）

### 42.1 要证明什么

语言有两条互不相干的 GPU 路径：`--compile-cu` 把种子编成 device 代码，`--subsystem
windows` 把 `gpu.*` 接到 D3D12。问题很直接 —— **CUDA 算出来的数据，D3D12 能不能当
纹理用，而且数值一个 bit 都不变？**

没有做 CUDA/D3D12 interop（需要 external memory + 共享堆，工作量和风险都不是这个
阶段该碰的）。走文件搬运：

```
CUDA kernel ──写──> PPM(P6, 8-bit) ──ppm2bmp.py──> BMP
                                                    │
                                              gpu.tex(0, path)
                                                    │
                                           采样 → backbuffer
                                                    │
                                    SEED_GPU_DUMP_BMP ──> BMP ──> 逐像素比
```

判据只有一条：**回读图和源图逐字节相同**。不设容差、不看"肉眼一样"。

### 42.2 结果

`examples/clc/cuda_tex_probe.seed` 在 GPU 上算一张 512×512 的灰度靶（径向渐变 +
32px 网格 + 底部 8 段色阶 + 左上纯黑 / 右上纯白），点位刻意选成对量化、gamma、
偏移敏感的形状。

| | |
|---|---|
| 尺寸 | 512×512，262144 像素 / 786432 通道值 |
| 最大差 | **0** |
| 平均差 | **0.000000** |
| 有差异像素 | **0（0.0000%）** |
| 结论 | **通过** |

证据图：`docs/shots/cuda_tex.png`（CUDA 算的）、`docs/shots/cuda_d3d12_readback.png`
（D3D12 回读的）—— 两张 md5 不同，因为 32bpp 的 alpha 通道不同；RGB 逐字节相同。

### 42.3 为什么能零误差：NDC 批次是直写 backbuffer 的

一开始以为会因为 ACES / gamma / 8-bit 舍入差个 ±1，结果一个都没有。查下去发现是
结构原因，不是运气：

```c
/* 场景 pass：只画世界空间批次 */
if (!g_batch[i].ndc && !g_batch[i].blend)
  sl_gpu_draw_batch(&g_batch[i]);

/* 合成 pass：ACES + gamma + bloom + 暗角 + 颗粒 */
sl_gpu_fullscreen();

/* HUD pass：NDC 批次直接画到 backbuffer，在合成之后 */
for (i = 0; i < g.nbatch; i++) {
  if (!g_batch[i].ndc) continue;
  sl_gpu_draw_batch(&g_batch[i]);
}
```

`flags=2`（NDC 直通）的批次走最后一遍，**渲染目标就是 backbuffer 本身**，前面所有
调色都绕过了。所以「NDC 四边形 + 逐像素对齐」这条路径天然无损 —— 它验证的是
**纹理上传 + 采样 + 回读**这段数据通路，而不是色调映射链。

这个结论反过来限制了它的适用范围：**世界空间几何没法用这个办法对账**，它必经
ACES，而且有透视插值。要验世界空间只能靠视觉（见 42.5）。

### 42.4 逐像素对账怎么做

```bash
# 1) CUDA 侧
node dist/cli.js examples/clc/cuda_tex_probe.seed --compile-cu \
  --cu-kernel=pixel -o scratch/cuda_tex_probe.cu
./scratch/build-cuda.sh -O3 -arch=sm_86 -o scratch/cuda_tex_probe.exe scratch/cuda_tex_probe.cu
./scratch/cuda_tex_probe.exe scratch/cuda_tex.ppm 512 512 1

# 2) PPM -> BMP（纯标准库，不依赖 PIL）
python tools/ppm2bmp.py scratch/cuda_tex.ppm scratch/cuda_tex.bmp --bpp 32

# 3) D3D12 侧
node dist/cli.js examples/clc/gpu_texprobe.seed --compile-c --subsystem windows \
  -o scratch/gpu_texprobe.c
SEED_WIN32_W=512 SEED_WIN32_H=512 SEED_RENDER_W=512 SEED_RENDER_H=512 \
SEED_GPU_DUMP_BMP=scratch/texprobe_rt.bmp SEED_GPU_DUMP_FRAME=12 \
  ./scratch/gpu_texprobe.exe

# 4) 比
python tools/texprobe-diff.py scratch/cuda_tex.bmp scratch/texprobe_rt.bmp --tol 1
```

`tools/ppm2bmp.py` 同时能反向（BMP → PPM）和读写 24/32bpp，`read_bmp` 被
`texprobe-diff.py` 直接 import，两个工具共用一套解析。

### 42.5 世界空间：`gpu_texpanel.seed`

`examples/clc/gpu_texpanel.seed` 把同一张 CUDA 纹理贴到场景里的一块面板上，走完整
世界空间链路（视图投影、法线光照、距离雾、ACES）。图：`docs/shots/cuda_d3d12_panel.png`。

两个必须注意的点：

- **`tex0` 是全局单张纹理**，所有受光批次都采样它，`albedo = pow(col,2.2) * (t*0.72+0.28)`。
  地面和后墙必须 `gpu.bind(1)` 切到 `":4"`（纯白程序化纹理），否则它们也会带上 CUDA 图案。
- 面板底色不能用纯白：`col=1.0` 会让 `albedo` 直接过曝，纹理只剩网格线。用中灰
  （`ci(120,120,120)`）+ 曝光 0.70 才把色阶条压回可见区间。

### 42.6 这一轮踩到的三个坑

**① CLC 的 `/` 是浮点除法，整数取余必须用 `%`。**

```seed
tpMx = x - (x / 32) * 32      // 恒等于 0：x/32 是 double，乘回 32 精确还原 x
if tpMx == 0 { tpV = 255.0 }  // 于是每个像素都命中，整幅图刷成白色
```

`%` 会生成 `sl_mod_i64`（整数语义），行为正确。这类 bug 的形态是「条件恒真」，
不会报错，只会让输出整体错 —— 和 §40 里 `W (…)` 被当成调用是同一类。

**② CUDA 后端要求程序里至少有一个模块级数组。**

```
CLC CUDA: 没找到任何模块级数组（SlArray*），当前只支持"常量表 + 标量"的程序
```

纯标量的种子会被直接拒绝。加一张真正有用的常量表（这里是 8 档色阶值）即可，
顺便也验证了 `__constant__` 数组路径。

**③ GPU 顶点颜色的低字节是 R，不是 §40 那套 `0xAARRGGBB`。**

```c
/* sl_gpu_mesh 里解包 */
o->r = (float)(c & 0xFF) / 255.0f;
o->g = (float)((c >> 8) & 0xFF) / 255.0f;
o->b = (float)((c >> 16) & 0xFF) / 255.0f;
o->a = s[10] > 0 ? s[10] / 255.0f : ((c >> 24) & 0xFF) / 255.0f;
```

所以种子里的 `ci(r,g,b) = -16777216 + b*65536 + g*256 + r`（**低字节 r**），
和 §40 软光栅的 `ci()`（`0xAARRGGBB`，低字节 b）**正好相反**。两套 API 共用
`ci` 这个名字是历史包袱，写混了不会报错，只会红蓝互换。

### 42.7 `SEED_GPU_TEXPROBE`：旁路光照

`PSMain` 里加了一条分支：`misc.w > 0.5` 时直接返回采样到的 `tex0`，不参与光照、
雾、自发光。用途是看「纹理在几何上的原始映射」而不被光照掩盖。

```hlsl
float4 t = tex0.Sample(smp0, i.uv);
if (misc.w > 0.5) { return float4(t.rgb, 1.0); }
```

`misc.w` 原本是没被使用的 `skyOn` 位，现在改成 probe 标志；C 侧 `g_cb.misc[3]`
在 init 和每帧重建两处都跟着 `g_texProbe` 走。

**已知限制（没查清，如实记录）**：也试过在 `PSComposite` 里加同样的旁路（跳过
ACES 直接搬 scene），但采样回来是全白（255）。用常量品红替换返回值可以整屏变
品红，说明分支确实执行了，所以问题在 `tex0` 那一侧而不是分支本身。这个分支已
**回退**，`SEED_GPU_TEXPROBE` 现在只旁路光照、不旁路调色。要逐像素对账还是走
42.4 的 NDC 直写路径。

### 42.8 验证

- `tests/test-suite.js` → **1809 / 1809 通过**
- `clc-codegen-snapshot.js` → 346 unchanged / **1 changed**（`win32_3d_game.seed`，
  §41 遗留）/ **3 added**（本轮三个新种子）/ 0 removed。基线未刷新，等确认。
- 对账：`texprobe-diff.py` → 最大差 0，超阈 0，**通过**

**回滚**：删除 `examples/clc/{cuda_tex_probe,gpu_texprobe,gpu_texpanel}.seed` 与
`tools/{ppm2bmp,texprobe-diff}.py` 即完全回退；`sl_gpu_rt.c` 的改动是三处赋值 +
一条着色器分支，`git checkout` 该文件也能单独回滚（不影响 §41 的管线）。

---

## §43 画面"糊 + 锯齿 + 像素感"：四个独立成因（2026-11-25）

用户反馈：「看着整体像素好差，看着很糊的样子，一点都不细腻」。

先看图再改代码，定位到**四个互相独立的成因**，不是一个问题。

### 成因 1：FXAA 在全屏模糊（"糊"的直接原因）

`PSComposite` 里原来的写法：

```hlsl
if (contrast > 0.06) {
  float2 dir = (g / gl) * t * 1.35;          // 半径 1.35 纹素
  float3 blur = (Fetch(uv + dir) + Fetch(uv - dir)) * 0.5;
  c = lerp(c, blur, saturate(contrast * 6.0)); // contrast>0.167 就 100% 替换
}
```

三个参数同时过大：

| 参数 | 旧值 | 问题 |
|---|---|---|
| 触发阈值 | 0.06 | 地面网格线、窗灯、雾的缓变都超过它 |
| 混合半径 | 1.35 纹素 | 把边缘两侧两三个像素抹到一起 |
| 权重上限 | 1.0 | `contrast > 0.167` 时**完全丢弃原像素** |

结果不是"抗锯齿"，是"全屏选择性中值模糊"。HUD 是 NDC 直写、不过这一层，
所以 HUD 锐利、场景糊 —— 对比之下更明显。

改为阈值 0.16 / 半径 0.55 / 权重上限 0.5，并补一层细节回补：

```hlsl
float3 lap = c * 4.0 - (cN + cS + cE + cW);
c += lap * 0.14 * saturate(contrast * 5.0);
```

系数跟随局部对比度 —— 平坦区不加锐，否则只放大胶片颗粒。

### 成因 2：完全没有 MSAA（"锯齿"的根本原因）

`D3D12_RESOURCE_DESC.SampleDesc.Count` 与 `D3D12_GRAPHICS_PIPELINE_STATE_DESC.SampleDesc.Count`
在**所有**渲染靶与 PSO 上都是 1。几何边缘没有覆盖率信息，只能靠后处理糊 ——
这正是"既糊又锯齿"这种最差组合的由来。

改动：

- 新增 `g.sceneMs`（MSAA 渲染靶）+ `g.scene`（1x 解析靶，只作 SRV 源）
- 深度靶 `SampleDesc.Count = g_msaa`，DSV 维度用 `D3D12_DSV_DIMENSION_TEXTURE2DMS`
- `sl_gpu_make_pso()` 增加 `samples` 参数；只有 `pso / psoBlend / psoSky` 传 `g_msaa`，
  阴影图 / bloom / 合成 / NDC-HUD 全部传 1
- 每帧场景 pass 之后 `ResolveSubresource(g.scene, 0, g.sceneMs, 0, R16G16B16A16_FLOAT)`，
  屏障 `RT → RESOLVE_SOURCE` / `→ RESOLVE_DEST` / `→ PIXEL_SHADER_RESOURCE`
- 启动时用 `CheckFeatureSupport(MULTISAMPLE_QUALITY_LEVELS)` 逐级降级，
  `SEED_GPU_MSAA=0|1|2|4|8` 可覆盖，启动打印 `[gpu] msaa=Nx`

**注意**：MSAA 靶不能直接 `Sample`，必须 resolve。所以 `g.scene` 从"渲染靶"降级为
"解析目标 + SRV 源"，bloom 与合成读的都是它，下游一行没改。

### 成因 3：所有纹理只有 1 级 mip（"像素感"的一半）

`sl_gpu_make_srv()` 里 `MipLevels = 1`、`Texture2D.MipLevels = 1`，采样器
`MaxAnisotropy = 1`。地面 UV 按世界坐标 1/4 平铺，400m 地面 = 100 次重复；
64×64 程序化纹理在远处一个屏幕像素覆盖几十个纹素 —— **没有 mip 就只能点采样**，
必然产生摩尔纹和噪点，这是画面上"细碎噪点"的主要来源。

改动：

- `sl_gpu_make_srv()` 生成完整 mip 链（最多 14 级），CPU 侧盒式降采样
  （`sl_gpu_box_down()`，按比例映射，非 2 次幂也正确）
- 用 `GetCopyableFootprints(..., 0, mipCount, ...)` 拿逐级 footprint，
  一次 Map、逐级上传、逐级 `CopyTextureRegion(SubresourceIndex = m)`
- SRV `Texture2D.MipLevels = mipCount`
- 场景采样器改 `D3D12_FILTER_ANISOTROPIC` + `MaxAnisotropy = 8`
  （地面是极掠射角，各向同性 mip 会按最长边选级，横向细节被过度模糊）
- 顺带修了一个泄漏：同一槽位重复 `gpu.tex()` 时旧的 `texRes` / `texUpload` 没释放

### 成因 4：阴影分辨率与 PCF 核（次要，未改）

`SL_GPU_SHADOW 2048` 覆盖 400×400 地面 → 0.195 m/纹素，PCF 3×3 只有
0.6m 的软边。阴影边缘的阶梯在这个尺度下可见。本轮没动，留作后续。

### 量化结果（1080p，同一机位、同一帧）

| 版本 | 平均梯度 | 强边缘像素占比 |
|---|---|---|
| 旧（MSAA=1 + 旧 FXAA） | 6.981 | 1.15% |
| 新 FXAA（MSAA=1） | 7.783 | 1.80% |
| 新 FXAA + MSAA 4x | 7.598 | 1.71% |

MSAA 档的梯度略低于纯 FXAA 档是**预期的**：MSAA 用真实覆盖率把台阶换成 2–3 级渐变，
局部梯度会降一点，但边缘位置准确、不模糊整块。强边缘占比从 1.15% 提到 1.71%（+57%）
说明细节回来了。

### 一个没复现的偶发 artifact（如实记录）

第一次跑 MSAA 版本时，右下角出现一块约 84×82 像素的白色梯形，同一机位后续
**29 次运行均未复现**（MSAA=1 与 MSAA=4 各 10 次、加早期 9 次）。
加固：`sceneMs` 创建时带 `D3D12_CLEAR_VALUE`（`sl_gpu_tex2d_clear()`），
即使某帧解析在边缘有遗漏，读到的也是清屏色而不是显存随机内容。
**根因未确认，没有假装修好。**

### 产物

- `docs/shots/3d_game_aa_1080p.png` / `3d_game_aa_2160p.png`（新管线成品）
- `docs/shots/3d_aa_compare.png`（上=旧 / 下=新，同一区域 2x）
- `tools/png2bmp.py`（新增，PNG→BMP 纯标准库，用于把旧 PNG 拉回来做对比）

### 门禁

- `tests/test-suite.js` → **全部通过**
- `clc-codegen-snapshot.js` → 346 unchanged / 1 changed（§41 遗留）/ 4 added / 0 removed
  （本次改动未影响代码生成；`particle_water_win32.seed` 非本轮产物）
- 逐像素对账复跑：**最大差 0 / 有差异像素 0** —— mip 链与各向异性没有破坏 §42 的闭环

**回滚**：`git checkout tools/clc/sl_gpu_rt.c` 一处即可；`png2bmp.py` 是独立新文件，
删除不影响任何现有路径。`SEED_GPU_MSAA=1` 可单独关掉 MSAA 做 A/B。

---

## §44 阴影里的噪点与"刷新纹"：颗粒放错了位置，还逐帧换种子（2026-11-25）

用户反馈：「阴影里有强烈的噪点和像刷新纹一样的效果」。

不是阴影贴图的问题，是合成 pass 末尾那段"胶片颗粒"。原代码：

```hlsl
float n = frac(sin(dot(uv * 1024.0 + post.z, float2(12.9898, 78.233))) * 43758.5453);
c += (n - 0.5) * post.w;                       // post.w = 0.008（线性空间）
return float4(pow(saturate(c), 1.0 / 2.2), 1.0);
```

三处独立错误叠加，正好一个症状一个：

| # | 错误 | 后果 |
|---|---|---|
| 1 | 噪声加在 **gamma 之前**（线性空间） | `pow(x,1/2.2)` 在暗部的导数 `0.4545·x^-0.545` 极大：线性 ±0.008 在暗部被放大成 ±25/255，噪点全挤在阴影里 |
| 2 | 哈希输入含 `post.z = frameNo * 0.016` | 每帧换一次种子 → 静止画面里噪点逐帧重排，就是"刷新纹" |
| 3 | 幅度按**线性值**给（0.006~0.008） | 在 8-bit 输出上等于 1.5~2 LSB，量级本身也偏大 |

### 量化（1080p，同一暗块 20×20，只统计阴影内部）

| | 均值 | 标准差 | 唯一值数 |
|---|---|---|---|
| 修复前 | 12.2 | **7.65**（相对 63%） | 21 |
| 修复后 | 13.3 | **0.63**（相对 4.7%） | 4 |

标准差降到 1/12。图：`docs/shots/3d_shadow_noise_fix.png`（上=旧 / 下=新，同区域 3x）。

### 修法

```hlsl
c = pow(saturate(c), 1.0 / 2.2);              // 先做色调映射
float2 px = uv / t;                            // 屏幕像素坐标（t = 1/fbW, 1/fbH）
float n = frac(sin(dot(px, float2(12.9898, 78.233))) * 43758.5453);
c += (n - 0.5) * (post.w / 255.0);             // 幅度单位改成 8-bit LSB
```

三条对应关系：噪声移到 gamma **之后**（感知均匀，暗部不再被放大）、去掉 `post.z`
（图案固定，不再逐帧重排）、`post.w` 的单位从线性改为 LSB。

`g_grain` 默认值 0.006 → **0.75 LSB**，`gpu.grade()` 第三参同步改语义（>4 截断），
新增 `SEED_GPU_GRAIN` 环境变量便于 A/B。种子里的 `gpu.grade(1.35 0.7 0.008)`
改为 `0.8` —— 旧值在新单位下等于关闭抖动。

**为什么不能干脆关掉**：ACES + 8-bit 输出在雾和天空的平滑渐变上会出现色阶断层
（这也是"刷新纹"的另一种可能来源）。0.75 LSB 的静态抖动足够打散断层，又低于
人眼在纯色块上的分辨阈。实测天空剖面从大段重复值变成逐级 +1（见下）：

```text
关闭抖动(旧语义)：73 73 74 75 75 74 74 75 75 75 ... (长段相同)
0.8 LSB 抖动     ：73 74 75 75 75 76 76 76 77 77 ... (逐级)
```

### 帧间稳定性验证

同一机位导出第 16 帧与第 40 帧，比较上半幅 896000 像素：

```text
不同像素 0 / 896000 = 0.000%   最大差 0   平均差 0.00000
```

修复前这两帧会有大面积差异（噪点重排）—— 这就是"刷新纹"的实测证据。

### 产物

- `docs/shots/3d_shadow_noise_fix.png`（对比图，上=旧 / 下=新，3x）
- `docs/shots/3d_game_aa_1080p.png` / `3d_game_aa_2160p.png`（新图）
- `docs/shots/3d_game_aa_1080p_oldgrain.png`（旧图留档，便于重新生成对比）

### 门禁

- `tests/test-suite.js` → **全部通过**
- `clc-codegen-snapshot.js` → 1 changed（本轮的 `win32_3d_game.seed` grade 参数）/
  4 added / 0 removed，基线仍未写入
- §42 逐像素对账：**最大差 0 / 0 个像素有差异**（抖动改在 gamma 之后，NDC 直写路径不受影响）

**回滚**：`git checkout tools/clc/sl_gpu_rt.c examples/clc/win32_3d_game.seed`。
`SEED_GPU_GRAIN=0` 可单独关掉抖动看断层。

---

## §45 CUDA SSAO → D3D12 混合渲染，以及一个「左上角象限」BUG

### 做了什么

打通路线 A：CUDA 实时算 SSAO，经 half 精度写进 `R16_FLOAT` 贴图喂给 D3D12 场景 pass。
MinGW exe 与 MSVC/nvcc 编译的 CUDA 代码不能混链，所以边界是 DLL 的 C ABI
（`LoadLibrary` + `GetProcAddress`，只传裸指针和标量）。链路：

```
1x 深度预通道（MSAA 深度取不出来）→ CopyTextureRegion → READBACK
  → 2×2 降采样 → seed_ao.dll → float AO → sl_f2h → UPLOAD → R16_FLOAT SRV
  → PSMain 采样（环境光全额 + 直射光 0.35 比例）
```

16 样本半球核、世界空间距离比较（NDC 深度在该场景挤在 0.9894~1.0，常数 bias
会把遮挡全判掉）、衰减用 `ds-dq` 而不是 `|Q-P|`（墙面离地面点几米，用后者会把
墙角遮挡全丢）、可分离模糊 7 tap × 2 趟。

### 用户看到的现象与根因

用户问「为什么左上角有一片和其他位置不一样的颜色」。那是**唯一正确的区域**：

`sl_gpu_create_ao()` 复用刚填好的深度纹理 `D3D12_RESOURCE_DESC td` 创建 AO 贴图，
只改了 `Format = DXGI_FORMAT_R16_FLOAT` 和 `Flags`，**忘了改 `Width/Height`**。
于是纹理实际是 1920×1080，而上传只覆盖左上 960×540。屏幕左上象限采到有效 AO
（地面 ≈1.0，不变暗），其余区域采到未初始化显存（≈0.25 灰），被整体压暗约 23/255。

判别过程（变量逐个分离，不靠单张图凑数）：

| 实验 | 结果 | 排除/确认 |
|---|---|---|
| 导出 CUDA 侧 AO 贴图 | 地面 255，墙角发暗 | CUDA 结果正常 |
| `SEED_GPU_AO_STRENGTH=0.0001` | 与 AO 关闭完全一致 | 差异来自 AO 项 |
| 强制上传全 1（0x3C00） | 依然压暗 | 不是 CUDA 数值 |
| TEXPROBE 输出 `aoV`，固定 UV(0.5,0.5) | 64/255 | GPU 侧读到 0.25 |
| 回查资源创建 | 纹理 1920×1080 vs 上传 960×540 | 根因 |

**修法**：创建 AO 贴图前补两行：

```c
td.Width = (UINT64)g.aoW;   /* 半分辨率，不能沿用上面深度纹理的 depthW */
td.Height = (UINT)g.aoH;
```

### 另外两个坑

- `sl_gpu_write_bmp()` 曾只剩定义、没有调用点，导致所有 `SEED_GPU_DUMP_BMP`
  运行都 `NO_BMP`（`dumpDone`/`dumpExit` 成了孤立变量）。已在 `sl_gpu_wait()` 后补回。
- `SEED_AUTO=1` 用 `perfMillis()` 驱动相机，A/B 两图机位/楼高不同（差异 291%）。
  新增 `SEED_AUTO_FIXEDMS=16`：动画时间由帧号算出，施工触发也换成帧驱动的
  `animFrame`。同配置两次运行差异降到 0.01%，A/B 才有意义。

### 量化（1920×1080，第 60 帧，同一 exe）

| | 有差异像素 | 平均通道差 | 最大通道差 |
|---|---|---|---|
| 修复前 | 80.44% | 14.855 | 203 |
| 修复后 | **6.54%** | **-0.409** | 148 |

修复后的差异图只剩建筑底部接触暗部，平面地面不再整体变暗，象限边界消失。
240 帧计时：AO 关 3.64 s（66.0 fps），AO 开 4.82 s（49.8 fps）。

### 产物

- `docs/shots/3d_game_ao_1080p.png` / `3d_game_ao_off_1080p.png` / `3d_game_ao_diff.png`
- `docs/shots/3d_game_ao_2160p.png`（4K）
- `notes/ao-cuda-d3d12-2026-11-25.md`（完整踩坑与复现）
- `tools/clc/seed_ao.cu` 编译产物 `tools/clc/seed_ao.dll`；`scratch/build-cuda.sh` 加
  `-Xcompiler=-utf-8`（MSVC 默认按 GBK 解析 UTF-8 中文注释会吞掉换行）

**回滚**：`SEED_GPU_AO=0` 不做任何代码改动即可退回旧画面；
不设 `SEED_AUTO_FIXEDMS` 时演示行为与之前完全一致。

---

## §46 路线 B：CUDA 烘焙光照贴图 → D3D12 第二光源

路线 A 是每帧 SSAO；B 是一次性烘焙。宿主在 `sl_gpu_mesh()` 解码顶点时留一份
世界空间三角形主机副本（仅在即将烘焙的帧），`seed_lightmap.dll` 用
Möller-Trumbore 对每张 lightmap texel 朝第二光源方向发射射线，求交结果经 5 tap
可分离模糊后转成 half 上传 `R16_FLOAT` 贴图。D3D12 在 PSMain 里按世界 xz 采样，
作为一盏**独立冷色补光**——方向和颜色都与主光不同，投影方向也不同。

默认关闭，`SEED_GPU_LM=1` 开启；DLL 不在时自动退回旧路径。CB 尾部新增三个 float4，
根签名 t4，SRV 堆 12 号槽。没有删除或替换任何旧的 AO / 阴影 / 后处理代码。

### 三个需要记住的坑

1. 冒烟测试里墙与射线共面时行列式为 0，结果永远全亮——墙必须垂直于光方向。
2. XZ 包围盒粗剔除要按三角形高度 × 水平/垂直比动态放宽，否则高墙的长影被裁掉。
3. 三角形主机副本只能在烘焙帧收集：每帧复制 8628 个三角形让 1080p 从 48.7
   掉到 34.7 fps，改成按需收集后恢复到 48.6。

XZ 平面贴图不能直接用在竖面（会自遮挡成条纹），着色器里乘
`saturate((n.y-0.15)*2.5)` 只让朝上的表面吃第二光源，条纹消失。

### 量化（1920x1080，第 60 帧，同一 exe）

| | 差异像素 | 平均通道差 | 最大差 |
|---|---|---|---|
| LM 开 vs 关 | 85.90% | +11.296 | 148 |

烘焙 256² / 8628 三角形耗时 141 ms（首帧一次）；240 帧计时：关 46.9 fps、
开 48.6 fps（噪声范围内）。AO 回归 6.53% / -0.394，与修复后基线一致。

### 产物

- `tools/clc/seed_lightmap.cu`（新增）、`tools/clc/seed_lightmap.dll`
- `docs/shots/3d_game_lightmap_1080p.png` / `_off_1080p.png` / `_diff.png` /
  `_2160p.png` / `3d_game_lightmap_bake_256.png`
- `notes/cuda-lightmap-bake-2026-11-25.md`（完整复现与回滚）

门禁：测试套件全过、三引擎 296 match、Win32 UI OK、新运行时逐像素对账最大差 0；
快照仍是 1 changed / 4 added，基线未擅自写入。

---

## §47 自发光体提供光照：霓虹灯布置，以及一次黑屏事故

场景里 `emis=255` 的灯管现在会自动变成点光源。运行时在 `sl_gpu_mesh()` 解码顶点时
把高 `emis` 世界空间顶点按 4m 网格聚类，`sl_gpu_neon_upload()` 取前 16 个簇写进
独立的 `b1`（`NeonCB`，root CBV `rp[5]`），`PSMain` 按点光公式累加到 `base`。
发光面自己不吃这盏光（`(1 - emis×0.85)`），避免自激励死白。

`win32_3d_game.seed` 新增 `buildNeon()`：四座灯柱各一种颜色的腰环 + 竖管 + 地面十字，
塔基四段绿环。默认开，`SEED_GPU_NEON=0` 关；`SEED_GPU_NEON_RADIUS/POWER` 可调，
`SEED_GPU_NEONDEBUG=1` 打印聚类明细。

### 黑屏根因

一开始把 b1 绑定放进公共的 `sl_gpu_cb_bind()`。后处理 pass 也调它，但那里用的是
只有 2 个根参数的 `postSig`；绑 5 号参数越界 → D3D12 设备被移除 → 窗口黑屏。
**教训**：root signature 不同的 pass 不能共用绑定函数。绑定已拆成 `sl_gpu_neon_bind()`，
只在场景和 HUD pass 调用。另外记得上传函数必须在场景 pass 真正调用，否则 b1 全 0、
功能静默失效。

### 量化与遗留

1080p 第 60 帧、同一 exe：开/关差异 **35.41%** 像素、平均 **+30.074**、最大 245。
`SEED_GPU_NEON_POWER` 在 0.005~1.20 之间出图几乎完全一样（ACES+bloom 饱和），
只有 100 才明显变化；要更柔和必须改衰减或全局 bloom，本轮没动。

产物：`docs/shots/3d_game_neon_{1080p,off_1080p,diff}.png`、
`3d_game_neon_power_{0_10,0_35,1_20}.png`、`notes/neon-emissive-lighting-2026-11-25.md`。
门禁全过，快照基线未写入。

---

## §48 一次体检带出的 5 条 CLC 缺陷 + 2 条工具链缺陷（2026-11-26）

来源：全量检测（tsc / 1813 项测试 / lint / examples 全量重编）之后做的手工能力盘点，
每一条都有最小复现、都能在三后端对照里看到差异。**全部已修**，回归见
`tests/unit/test-clc-diagnosed-fixes.js`（7 项）。

### 1. 子类省略 `init` 时构造签名没继承

```seedlang
class Animal { init(n) { this.n = n } speak() { return "sound:" + this.n } }
class Cat extends Animal { speak() { return "meow:" + this.n } }
c = Cat("Rin")
```

调用点按 `methods.get('init')` 推断（`analyzeClassDef` 把父类方法表整张复制进子类），
生成 `sl_Cat_new("Rin")`；而构造器生成只看 `stmt.methods`，找不到 init 就出零参
`sl_Cat_new()` → gcc `too many arguments to function 'sl_Cat_new'`。
更糟的是**自动降级 tcc 通过后静默丢字段**（输出 `" meows"`）。

修法：`cStmt` 的 `ClassDef` 分支在「无自有 init + 有父类 init」时合成一个只做
`super(...)` 转发的构造器，形参表与父类一致，类型证据从 `${父类}_init` 的表里查。

### 2. 除法结果参与位运算

```seedlang
ratio = life * 255 / maxLife        // double
c = particleColor[i] & 0x00FFFFFF | (ratio * 0x01000000)
```

CLC 的 `/` 一律生成 `sl_div_dbl`（与 VM 一致，见 §36 附近的分工），于是
`invalid operands to binary | (have 'long long' and 'double')`。
`examples/clc/raiden_win32.seed` 现场重编必死在这里 —— 签入的 exe 是**旧编译器**产物，
所以长期表现为「签入能跑、重编不能」。

修法：`&`/`|`/`^`/`<<`/`>>` 的任一侧是 `double` 时按 JS 的 ToInt32 语义先
`(long long)` 强转再运算。

### 3. 宏调用恒返回 0

```seedlang
macro twice(x) { x * 2 }
print(twice!(21))    // 解释器/VM 42，CLC 0
```

CLC 的 codegen 没有宏展开阶段，遇到 `MacroCall` 只生成占位函数调用：
`printf("%lld\n", (long long)((sl_macro_twice(21), 0)))` —— 逗号表达式丢弃结果、硬编码 0。
**静默错值**比编译失败更危险。

修法：`compileToC` 在 `expandImports` 之后调用与解释器/VM 共用的
`expandMacrosInProgram`，`MacroCall` 节点从此到不了 codegen。

### 4. `import "x" as m` 别名

```seedlang
import mod_lib as lib
print(lib.triple(7))   // CLC: sl_unknown(7) / sl_lib undeclared
```

CLC 是**编译期内联**：模块顶层名字直接进全局，没有解释器那种命名空间对象。
`expandImports` 又把 `Import` 节点整个消掉，别名信息随之丢失。

修法：`expandImports` **之前**收集别名，之后把 `m.x` 重写成 `x`
（CLC 的导出口径本来就是平铺的，去掉前缀即等价）。

### 5. 解释器顶层 `await` 用户 async fn 得 undefined

```seedlang
async fn work() { sleep(50)  return "done" }
r = await work()
print(r)                // 解释器 undefined，--vm done
```

`interpret()` 是同步签名，顶层 `await` 只落到 `evaluateAwait` 的
「返回裸 Promise 当挂起标记」分支，同步路径没人 await 它，于是 `r` 绑到 Promise。
（`async fn main(){...}` 包一层能用，是因为那时 `await` 在驱动器内。）

修法：新增 `Interpreter.interpretAsync`，对**含 await 的顶层语句**走
`executeStatementAsync` 并按序 await，其余语句仍走同步路径；CLI 的
file / eval / watch 三个入口改用它。

### 6. `tools/seed-format` 把 `=>` 拆成 `= >`

运算符加空格规则（`formatSpaces` / `formatOperators`）不认 `=>`，
格式化后源码直接 `Lexer Error: Unexpected token: >`。**格式化器改坏源码**是最坏的一类工具缺陷。

修法：`formatLine` 先把 `=>` 换成哨兵，处理完再还原。

> 注：`--format`（`src/cli/cli_dev_tools.ts`）只做重排版、不碰运算符，一直是安全的；
> 坏的只有 `tools/seed-format.js` 这条 `seed-format format` 路径。

### 7. `--subsystem console` 带 `-municode`

`GCC_WIN32_CONSOLE_FLAGS = ['-mconsole', '-municode']`：`-municode` 让 MinGW CRT 走
`wmain`/`wWinMain` 入口，而控制台 CLC 程序只生成 `main` →
`undefined reference to 'wWinMain'` → `collect2.exe: error: ld returned 1 exit status`。
随后 CLI 自动降级 tcc（对入口宽容）才出 exe —— 即「批量编译时莫名 tcc 降级」的真因。

修法：console 子系统的旗标只留 `-mconsole`；GUI（`-mwindows`）保持 `-municode`
（那里的 `wWinMain` 由 `sl_win32_rt.c` 提供）。

### 门禁（修复后实测）

- `npm run build` 0 错误；`tests/test-suite.js --standard` **1820/1820**（新增 7 项）
- 自举路径 A **20/20**、生成 C 相同；`verify:clc-feature` **56/56** 与解释器一致
- `examples/clc` 全量重编：**27/27 一次 gcc-O3 通过**（修复前 23 gcc + 1 失败 + raiden 死）
- `seed-lint` 0 error

## §49 `--full` 终验带出的 3 条真缺陷 + 7 条陈旧断言（2026-11-27）

来源：§48 修复后跑 `tests/test-suite.js --full`（2968 项），10 个失败集中在 4 个套件。
逐条复现后分成两类：**3 条真缺陷**（修引擎）与 **7 条陈旧断言**（测试期望落后于
已文档化的语义决策，修测试）。全部处理后 `--full` 复跑见文末门禁。

### 8. 分支型宏体在表达式位置展开失败（真缺陷，CLC）

```seedlang
macro max(a b) {
    if a > b { return a }
    return b
}
result = max!(15 42)     // CLC: return outside a function (line 3)
```

§48.3 把 `expandMacrosInProgram` 接进 CLC 后暴露：`exprFromMacroExpansion`
只认「末句是值」的宏体，`[If(then=[Return a]), Return b]` 这种**每条路径都以
return 结束**的形态被拆成 pre 语句 + 末句，If 里的裸 return 落到顶层 → 校验器拒绝。
解释器此前靠 ReturnSignal 侥幸对，但走的是运行时兜底而非展开语义。

修法：`macro_expand.ts` 新增 `foldReturnsToExpr` —— 识别「所有路径均以 return
结束」的语句序列，折成 `Conditional` 链（`if c { return t } <rest>` →
`c ? t : fold(rest)`；if/else 双 return 后的语句不可达丢弃）。三后端共用，
`max!(15 42)` / `max!(99 3)` 在 interp/VM/CLC 都给 42 / 99。

### 9. 协程结果参与字符串拼接时 print 走错格式化器（真缺陷，CLC）

```seedlang
coro g() { yield 1 }
print("r=" + coroutine.resume(g()))
```

生成 `printf("%s\n", sl_display_str(sl_v_add(...)))`。`sl_display_str` 是
**print 口径**（容器 `[1, 2]`），而字符串拼接需要的是**值→字符串**转换
（`sl_to_str`，JS String(x) 语义）。标量两者一致所以长期没炸，测试契约
（test-compile-to-c.js「coroutine results inside string concatenation」）
明确要求 concat 场景经 `sl_to_str`。

修法：`cli.ts` print 分支对 `at === 'SlValue'` 且实参是 `+` 二元表达式的，
发射 `sl_to_str(...)`；其余动态值仍走 `sl_display_str`。

### 10. `toString(容器)` 三后端三个样（真缺陷，interp + VM + CLC 运行时）

```seedlang
b = await all([resolve(3) resolve(4)])
print("aliasAll:" + toString(b))
// 解释器: aliasAll:[object Object],[object Object]   ← String(SeedValue[])
// VM:     aliasAll:3,4                               ← JS Array.join
// CLC:    aliasAll:[3,4]                             ← JSON 口径
```

`print(b)` 三后端都是 `[3, 4]`（打印口径 stringify），唯独 `toString` 各走各的。

修法（统一到打印口径 `[3, 4]` / `{a: 1}`，字符串裸写）：
- 解释器 `toString` 内置：array/object/instance 走 `this.stringify(val)`；
- VM `builtins/collection.js`：新增 `vmStringifyValue`，数组/普通对象递归格式化；
- CLC `sl_runtime.h` 的 `sl_to_str`：SL_ARR/SL_MAP 分支从 `sl_json_stringify_*`
  改为 `sl_display_str(v)`（**真 JSON 的 `jsonStringify()` 内置不受影响**，
  它直接调 `sl_json_stringify_*`）；
- loop-JIT 四处 `toString` 发射点改为 `return null`（放弃 JIT 该调用，回退
  字节码路径走内置），否则热循环里 `String(arr)` 又给 `3,4`。

### 11–17. 七条陈旧断言（修测试，不改引擎）

| # | 套件 / 用例 | 旧期望 | 实际（三后端一致）| 依据 |
|---|---|---|---|---|
| 11 | runtime-errors「Modulo by zero returns NaN」| NaN | 抛 `Division by zero` | §除零统一（test-division-by-zero.js，2026-11-24）|
| 12 | runtime-errors「Array index out of bounds (negative)」| null | `arr[-1]` = 末元素 3 | 负下标回溯语义（test-clc-index-and-chain.js，2026-11-24）|
| 13 | security「Host class instance leaked constructor」| 实例 proto === null | proto 是共享方法表原型（本身 null-proto），constructor 不可达 | instance_ops._instanceProtoFor 性能优化（2026-11）|
| 14 | security「process global injection still reachable」| success:true + null | 编译期 `Undefined variable: process` 拒绝执行（success:false）| undefined_globals 检查；注入本身已被 readonly+policy 双重阻断 |
| 15 | security「Function global injection still reachable」| 同上 | 同上（`Fn`）| 同上 |
| 16 | stability「let in function modifies outer scope」| 40（写穿）| 30（函数级遮蔽）| 三后端实测均 30；let 是函数级作用域 |
| 17 | stability「jit functionASTs tracks functions」| `new SeedLangVM({optimizationLevel:3})` 有 `.jit` | JIT 2026-11-18 起默认关闭，需 `jit:true` opt-in；且 owner 无 `.jit` 转发 | vm.js 构造器注释 |

修正方式：11/12 改断言并补一条「归一化后仍越界给 null」（`arr[-5]`，套件 21→22 项，
test-suite.js expected 同步）；13 放宽为「两步内到 null-proto 且 ctor 不可达」；
14/15 接受「Undefined variable 拒绝」也算阻断；16 期望改 30 并更名 shadows；
17 显式 `jit:true` 并经 `vm._vm.jit` 访问，且真正调用一次函数触发登记。

### 门禁（修复后实测）

- `npx tsc` 0 错误
- `test-compile-to-c.js` **134/134**（修复前 131/134）
- runtime-errors **22/22**、security **63/63**、stability **128/128**
- 守门复核：division-by-zero **10/10**、clc-index-and-chain **6/6**、clc-json-format **6/6**
- `--standard` 全量 **全绿**；`verify:clc-seed --chain 8` 不动点 YES（gen3 逐字节相同，13/13）；
  `verify:clc-ts` 18/18 + 7/7；`SEED_CLC_BOOTSTRAP_STRICT=1` 冒烟 9/9
- `seed-lint` 1627 文件 0 error
- `--full` 复跑：**2969/2969 全绿**（529.65s；修复前 2958/2968，10 失败）

## §50 GPU 材质自发光：烘焙贴图默认 512² + res() 资源泄漏修复（2026-11-27）

背景：用户问「WIN32 场景里材质自发光的光影效果需要优化吗」。排查
`examples/clc/win32_emissive_test.seed` → `sl_gpu_rt.c` EM 通道 →
`seed_lightmap.cu` `slm_bake_emis`。管线本身健全（面光源积分、遮挡射线、
软膝 bloom、ACES），但发现两处可修：

### 18. 烘焙贴图默认分辨率偏低（观感）

`g_lmRes = 256`：28m 场景一格 ≈ 0.11m，灯板正下方亮核只有十几个 texel，
放大后光斑呈块状。A/B 实测（同机位第 8 帧 dump）：

- 256²：`emissive: 256x256 faces=30 occ=60 140ms max=0.857 avg=0.096`
- 512²：`emissive: 512x512 faces=30 occ=60 140ms max=0.859 avg=0.096`

kernel 远未吃满 GPU，分辨率翻倍耗时不变；代价仅 +9MB 内存/显存。
修法：默认 `g_lmRes = 512`（`SEED_GPU_LM_RES` 仍可覆盖，32..1024）。
统计量 max/avg 几乎不变证明只是采样密度提升，不是能量变化。

### 19. gpu.res() 泄漏 LM/EM 贴图与主机缓冲（真缺陷）

`sl_gpu_release_targets()` 只释放 rt/depth/scene/bloom/AO，不碰
lmTex/lmUp/emTex/emUp 与 lmHost/lmHalf/emHost/emHalf；而
`sl_gpu_create_lm/create_em` 每次 `create_targets()`（init 和每次 res()）
都无条件重新 CreateCommittedResource + malloc。后果：

- 每调一次 `gpu.res()` 漏一份贴图显存 + 上传堆 + 主机缓冲；
- `lmBaked/emBaked` 不复位 → 新贴图从未烘焙却被 shader 当"已烘焙"采样
  （SRV 指向已释放资源，未定义行为）。

修法：
- `release_targets` 补释放 lm/em 的 Tex/Up（Unmap 后 Release）与四个主机
  缓冲，并复位 `lmBaked/emBaked`；
- `lmTris/emTris` 是跨 res() 复用的纯主机三角缓冲，改为**只在指针为空时
  分配**（原来 create_em 里无条件 malloc emTris 也是重复泄漏点）。

### 门禁（修复后实测）

- emissive_test 默认（无 LM_RES env）：`512x512 ... 110–171ms`，dump 正常
- 2560×1440 高分辨率：dump 正常，无 failed
- dark_hall（EM_COLLECT_ONLY + RAD bounce2）：radiosity 正常出图，
  多灯颜色渗色/遮挡阴影与历史基准一致
- 对照图：scratch/em_opt_base.bmp（256 旧默认）vs scratch/em_opt_v2.bmp（512 新默认）

### 附带：corpus 编译交叉验证的两处测试缺陷（SEED_CORPUS_CC=1）

开 `SEED_CORPUS_CC=1` 复核 sl_gpu_rt.c 改动时暴露 `test-clc-corpus-symbols.js`
的 cross-check 本身有两处问题（引擎无恙）：

1. **GUI 语料按控制台编译**：cross-check 调 `compileToC` 不传 `clcSubsystem`，
   而 win32.*/gpu.* 的 extern 声明只在 `clcSubsystem==='windows'` 时发射 →
   8 个 GUI 示例全部 implicit-declaration 报错。修法：源码含 `win32.`/`gpu.`
   调用时按 `{ clcSubsystem: 'windows' }` 生成（与真实用法
   `--compile-c --subsystem windows` 一致）。
2. **自举入口被硬塞给 gcc**：`clc_cli.seed`/`clc_cli_full.seed` 调用
   `compileToC` 等编译器自身内置，--compile-c 能力集刻意不含（KNOWN_UNRESOLVED
   已有逐条说明），只能由 clc.seed 自举链编译。cross-check 对这两个文件跳过
   语法检查（符号门其余断言仍覆盖它们）。

修后：`SEED_CORPUS_CC=1` **6/6**；默认模式 5/5；`test-compile-to-c.js` **134/134**。

### 20. lmTris 收集条件的运算符优先级缺陷（真 bug，顺带修）

`sl_gpu_mesh` 里光照贴图三角形收集的条件原为：

```c
if ((g.lmOn && (...) || (g.emOn && (...))) ||
    dst[0].flags < 1.5f && g.lmTriN + nVerts / 3 <= g.lmTriCap)
```

`&&` 优先级高于 `||`，等价于 `(A||B) || (flags<1.5 && cap)` ——
**只要几何是世界空间就无条件收集**，LM/EM 全关时也白跑解码+拷贝；
更糟的是容量检查只挂在右支，左支成立时 `lmTriN` 可越过 `lmTriCap`
写穿 `lmTris` 缓冲（200000 面上限）。修法：把 flags/容量检查包进
同一个与项 `((A)||(B)) && flags<1.5 && cap`。

回归：emissive_test `512x512 faces=30 occ=60 141ms max=0.859`（与修前
逐值一致，证明只是去掉冗余路径、不改能量）；EM 关闭时不再收集；
dark_hall radiosity 出图与基准一致。

### 感官效果评估结论（要不要再调观感？）

**不需要再动默认观感参数。** 逐项 A/B 实测后的判断：

- **bloom / ACES / 曝光**：六级 mip 链 + 软膝阈值 + 峰值通道提取 already
  让高饱和红/蓝灯板出辉光；`g_bloomThreshold=1.05` 恰好把"被照亮的墙"
  挡在发光之外。调低会全屏灰雾，调高会丢彩色辉光——当前是平衡点。
- **体积光（god rays）**：`SEED_GPU_GODRAY` 0.008/0.05/0.12/0.5 四档
  出图**逐字节相同**。根因不是强度：PSGodRay 散射源阈值 `mx>1.6` 只放行
  过曝灯芯，而灯板峰值 ~2.6 仅中心几像素过线，12 步径向采样几乎全落在
  阈值下 → 累加≈0。要可见光柱必须降阈值/加长步进，代价是灰雾，属风格
  取舍而非缺陷。保持保守默认 0.008，并在注释里写明这个几何限制。
- **烘焙分辨率**：256→512 已是本轮唯一有正收益的观感改动（§50.18），
  再上 1024 对该场景无可见差异、只涨内存。

即：管线健全，观感参数已在合理平衡点；本轮真正该修的是资源泄漏、
收集条件优先级、测试交叉验证三处**正确性**问题，均已修复并回归。


## 21. seed-three 场景图库端到端（2026-11-30）

### 已完成
- 清掉 `src/cli.ts` 两处遗留插桩（`[clcdbg:et-iv]` / `[clcdbg:callrecv]`），`grep -n clcdbg src/cli.ts` 为 0；`npm run build` 0 错误。
- `examples/clc/seedthree.seed`（Vec3/Material/Mesh/PerspectiveCamera/DirectionalLight/Scene + 几何池）与 `examples/clc/seed_three_demo.seed` 用
  `node dist/cli.js examples/clc/seed_three_demo.seed --compile-c --subsystem windows` 编译通过（gcc-O3 直出，无需 tcc 兜底）。
- 无头出图：`SEED_GPU_DUMP_BMP=examples/clc/seed_three_demo_out.bmp SEED_GPU_DUMP_FRAME=60 seed_three_demo.exe` → BMP 1280×720、3,686,454 bytes；场景几何可见。
- 全量回归：`node tests/test-suite.js` **1824/1824**、`npm run verify:clc-feature` **56/56**、`npm run test:bootstrap` **10/10**。

### F1–F7 编译器修复回顾（前会话，本轮重跑确认无回归）
F1 顶层/函数级成员链扫描不把类实例字段钉成 `SlMap*`；F2 Member 链字段类型沿类属性表流转；
F3 链式接收者方法调用走 `chainRecvClass` 声明链分派（**不能用 exprType 解析接收者**）；
F4 类字段数组字面量元素类型登记（含二维）；F5 函数内给全局赋类实例时同步全局声明与 instanceVars；
F6 `exprType(ClassCtor(...))` 返回 `SlClass*`；F6b while 块内首次赋类实例也注册 instanceVars；
F7 方法局部浮点单调细化（保留 `0.0` 的 double 证据）。另：语料扫描排除 examples/browser。

### 本轮新踩的坑（写 CLC 库/ demo 必读）
1. **几何池偏移乘 6**：`s3GO` 存的是 `s3GV` 的**浮点下标**，不是顶点序号；写 `base=(start+i)*6` 会读成别的顶点的法线/下一个顶点坐标，画面只剩一条竖线。正解 `base=start+i*6`。数值探针：首个盒子顶点应为 `(-256,0,256)`，乘 6 时是 `(256,384,-128)`。
2. **Win32 头把 `near`/`far` 当宏**：类字段 `this.near/far` 生成 `self->near = ...` 直接 `expected identifier`。改名 `nearZ/farZ`。
3. **链式字段读必须以 `this` 为根**：`fn f(mesh: Mesh){ mesh.position.x }` 即使形参标了类类型，仍生成 `sl_map_get((SlMap*)sl_m->position,...)`；把逻辑搬进 `Mesh.pack()` 用 `this.position.x` 才走 `self->position->x`。链式**方法调用**同理：`this.kids[i].pack()` 可分派，先落到局部变量再调则变 `sl_unknown()`。
4. **方法局部类型推断只看第一遍**：从 `this.x` / 函数调用 / 数组元素拿到的 double 会被落声明成 `long long`；在这些赋值末尾加 `+ 0.0` 作 double 证据（`px = this.position.getX() + 0.0`、`rx = wx*cs + wz*sn + 0.0`）。`fn ...(): double` 只管函数返回类型，不管方法局部声明。
5. **函数内 push 的数组不登记元素类型**：`s3GV = []` + 在 `s3GeoVert()` 里 `push(s3GV x)`，读点仍生成整数访问器 `sl_arr_get`；改成 `s3GV = [0.0]` 预置浮点字面量后，`s3GVAt()` 才生成 `sl_arr_get_dbl`。顶层带 `: double` 返回标注的读取器是把双精度带进方法的可靠通道。
6. **方法局部必须加库前缀**：CLC 裸赋值按名判全局，用户顶层若有 `g`/`i`/`nv`，库方法里的同名局部会写穿成全局（三端同语义，严格模式会报诊断）。库内统一用 `s3g/s3i/s3nv/s3px...`。`let i = 0` 在本轮会让类方法后续局部丢声明（`sl_nv undeclared`），未采用。
7. **类内调用点不能给构造形参提供浮点证据**：`Vec3(0 0 0)` 在 `DirectionalLight.init` 里会把 `Vec3.init(x y z)` 钉成 long long；所有 `Vec3(...)` 一律传浮点字面量。方向向量改为 `this.light.dir.set(0.55 -0.8 0.35)` 直接喂字面量。
8. **渲染循环收进 `Scene.render()`**：顶层 `s3Render(scene: Scene)` 只剩 `return scene.render()`；`this.kids[i].isVisible()` / `.pack()` 直接用数组元素调方法，不经局部变量。

### 回滚
备份：`examples/clc/seedthree.seed.bak-20261130`（改动前的库）。生成的 `.c/.exe/.bmp` 可随时由上面的编译命令重建。

### 2026-11-30 追加：光照/几何/颜色三连 bug（seed-three demo 出图全黑根因）
1. **光源方向取反语义**：`gpu.light(dx dy dz ...)` 的 `(dx,dy,dz)` 是「指向光源」，运行时
   `sl_gpu_light()` 取反存 `lightDir`，着色器 `l = -lightDir` 再取回。库里写 `dir.set(0.55 -0.8 0.35)`
   Y 为负 → 光从地面下方来，地面法线 `(0,1,0)` 的 `dot(n,l) = -0.8` 被 `saturate` 成 0，
   只剩 0.32 环境光 → 画面几乎全黑。正解 `dir.set(0.55 0.8 0.35)`（Y 正 = 光源在上）。
   A/B：`litPct` 48%→100%，avgR 48→63。
2. **ACAE 循环局部化写穿全局**：`Scene.render()` 的 while 循环里直接 `s3VI = 0` 被 ACAE 局部化成
   `_wl_s3VI = 0`，只在循环局部生效；`Mesh.pack()` 读全局 `sl_s3VI` 拿到累加值 → 后续 Mesh 顶点
   全写到 `s3VB` 尾部，而 `gpu.mesh(s3VB, nv)` 永远读数组头 → 画面只剩第一个 Mesh（地面）。
   正解：把重置包进顶层函数 `fn s3ResetVB(){ s3VI = 0 return 0 }`，函数体内的全局写入不被 ACAE 局部化。
   症状：解释器场景 dump 数据全对（22 个 Mesh 位置/几何/颜色正常），但 CLC 出图只有地面+高台；
   bmpstat 的 maxG/maxB 从 163/177 升到 230/241（发光方块出现）确证修复。
3. **顶点颜色字节序反了**：运行时解码是【低字节 R】`r=c&0xFF, g=(c>>8)&0xFF, b=(c>>16)&0xFF`
   （`sl_gpu_rt.c` 的 `sl_gpu_mesh` 解码处），而 `Material.colorCode()` 写成
   `(ri<<16)|(gi<<8)|bi`（高字节 R）→ R/B 互换，橙黄金字塔显示成青蓝、黄色发光块显示成青白。
   正解 `(bi<<16)|(gi<<8)|ri`。A/B：maxR/maxB 从 170/241 翻成 241/177。

## 22. 类方法形参标注、协程包装器前向声明（2026-11-30）

### 22.1 类方法形参标注此前是「读掉就丢」

`init(m: Material)` 里的 `: Material` 一直被 `parseClassDef` 的三个方法分支
`parseTypeExpression()` 读完即弃，对 CLC 类型推断零作用。

- 症状：**纯库文件**（`import "seedthree"`，自身没有任何 `Mesh(...)` 构造调用点）里
  `this.m` 停在 `long long`，`this.m.colorCode()` 生成 `sl_unknown()`；
  gcc 报 `implicit declaration of function 'sl_unknown'`。
  同一文件被 demo import 时能过，是因为构造调用点的实参把字段类型反推了出来。
- 修法：解析器统一走 `parseMethodParams()`，标注按下标对齐保留进 `FunctionDef.paramTypes`；
  `analyzeClassDef` 里用 `cTypeFromTypeNode` 落到形参表，字段由末尾既有的
  「形参 → 字段」回填拿到同一类型。
- 结果：`SlMesh.m` 是 `SlMaterial*`，库单独编译不再出现 `sl_unknown`。

### 22.2 `__coro_wrap_*` / `__async_wrap_*` 没有前置声明

函数原型是 `funcDefs` 末尾用正则从定义串里生成的，只匹配 `sl_` 开头的名字；
两个包装器是 `static inline SlValue __coro_wrap_x(...)`，不匹配。

- 症状：`fn caller(n) { for v in later(n) ... }` 而 `coro later` 定义在后时，
  gcc 报 `'__coro_wrap_later' undeclared`（普通函数有 `sl_*` 原型所以没事）。
- 修法：同一映射里补一条 `__coro_wrap_|__async_wrap_` 的匹配，输出 `static inline` 原型。

### 22.3 门禁：`gpu.*` 属于 GUI 目标

`sl_gpu_*` 只在 `--subsystem windows` 链接里提供，`diff-engines` 的 GUI 判据
原来只看 `win32.`，于是纯 GPU 库（seedthree）被当普通程序编译 → 假 `clc:build-fail`。
判据扩到 `\bgpu\s*\.`，并且**先剔除注释**：`cuda_tex_probe.seed` 只在说明文字里提到
`gpu.tex()`，曾被误判成 GUI 程序、白套 windows 子系统并超时。

回滚：`parseMethodParams` 换回「读掉标注」+ 删 `analyzeClassDef` 的
`declaredMethodParamTypes` 段；删原型正则里新增的那条匹配；
`tools/diff-engines.js` 的 `usesWin32` / `usesWin32Namespace` 去掉 `gpu` 项与
`stripSeedComments`。

## 23. 发光烘焙逐帧刷新：光斑跟随运动光源 + 分辨率代价实测（2026-11-30）

### 23.1 症状与根因

用户反馈「打开发光体后，地面的光斑没有跟随发光源」。查下来不是效果近似的问题——
`seed_lightmap.dll` 本来就是 CUDA 光追（`slm_bake_emis` 对每个地面 texel 做发光面
积分 + 遮挡求交，遮挡走 BVH），**根因是它只在首帧烘焙一次**：三处刷新闸门都写成
`!g.emBaked`，第一次烘完 `emBaked=1` 就再也不进去，运动的光源自然只有原地那一片光斑。

### 23.2 修法

- `Gpu` 加 `int emRefresh`；三处闸门（LM 三角形收集、发光面收集、`slm_bake_emis` 调用）
  统一改成 `!g.emBaked || g.radOn || g.emRefresh > 0`（调用处再加
  `g.frameNo % g.emRefresh == 0`）。`0` 保留旧的「首帧一次」语义。
- 新增 `gpu.emissiveBake(on, refreshFrames, res)`：`seed` 层开关，`res<=0` 沿用
  `SEED_GPU_LM_RES`。**必须在 `gpu.res()` 之后调用**——`sl_gpu_create_em()` 内部
  `if (!g.emOn) return 0`，`res()` 时 `emOn` 还是 0，所以贴图要在这里补建。
- 环境变量（做 A/B 不用重编 demo）：`SEED_GPU_EM=0` 硬关（脚本写了 `emissiveBake(1…)`
  也照样关）、`SEED_GPU_EM_REFRESH=N`、`SEED_GPU_EM_RES=N`。
- CUDA 侧：`ensure_emis` 的三个 `g_dERaw/g_dETmp/g_dEOut` 和遮挡缓冲
  `g_dEmOcc/g_dEmOccBox` 改成按容量缓存（`g_eRes` / `g_emOccCap`）。原来每次调用都
  `cudaMalloc`+`cudaFree`，而 `cudaMalloc` 是同步的——逐帧调用时单帧飙升到 1.1–4 s，
  缓存后稳态降到几十毫秒。

### 23.3 分辨率代价：128 与 256 出图不可区分

同一帧、`refresh=0` 固定方块位置出图对比（1280×720，8bit）：

| 烘焙分辨率 | `slm_bake_emis` 耗时 | 与 256 的画面差异 |
| --- | --- | --- |
| 256 | 63 ms | — |
| 192 | 16–31 ms | avg 0.008 / max 2 |
| 128 | 0–15 ms | avg 0.021 / max 5 |

贴图本身（128 双线性放大到 256 再比）avg 0.54、max 41（只出现在光斑边缘）、
`px>10` 占 0.42%，亮度覆盖 19.86% vs 20.13%。结论：光斑是软光斑，128 已够采样，
demo 默认改成 `gpu.emissiveBake(1 1 128)`；换大场景若边缘发虚再上 256。

### 23.4 踩坑：这台机器上帧率数字不可信

先按帧率做 A/B，同一配置两轮跑出 14 fps 和 49 fps；`nvidia-smi` 显示 GPU 利用率
100%、显存 9869/10240 MiB——Wallpaper Engine、Steam、Edge、Doubao 等一直在跑。
**判定帧率前先看 `nvidia-smi`**，否则会把环境噪声当成代码回归。
稳定的口径是烘焙自身的耗时（`GetTickCount64` 包住 `g_emBake`）和逐像素出图对比，
这两个不受桌面程序影响。

另外 `[perf]` 的 `avg` 是从第 0 帧起的累计均值（每 60 帧打一次 59 帧窗口），
首帧 CUDA 初始化会污染前几个数字，看 `max` 和尾部窗口更可靠。

### 23.5 验证

- 贴图层面：`SEED_GPU_EMDUMP` 出 PPM，f20 vs f60 逐像素 228759/262144 变化（87%）。
- 画面层面：f20/f60 两帧 avg 4.18、`px>30` 占 2.95%，而两帧平均亮度 72.45/72.20
  ——光斑在动、总能量守恒。
- 回归：`test-suite` 1826/1826、`verify:clc-feature` 探针 56/56、
  `test:bootstrap` 10/10、`verify:clc-win32` OK。
- 顺手清掉 `[perf]` 里每 60 帧无条件多打的两行 `[dbg] spotFx3` / `[cube]`，
  改成 `SEED_GPU_CUBEDEBUG` 门控。

回滚：`sl_gpu_rt.c` 三处闸门恢复 `!g.emBaked`、删 `sl_gpu_emissive_bake` 及 cli.ts
的声明/注册；`seed_lightmap.cu` 的 `ensure_emis` 换回每次 malloc/free。
备份：`sl_gpu_rt.c.bak-emrefresh-20261130`、`sl_gpu_rt.c.bak-dbgcleanup-20261130`、
`seed_lightmap.cu.bak-emcache-20261130`、`src/cli.ts.bak-emrefresh-20261130`、
`seed_three_demo.seed.bak-emrefresh-20261130`。

### 23.6 追加：方块本体不发光 —— emis 没过 bloom 阈值（同日）

光斑跟随修好后用户接着报「方块没有发光效果」。剖面实测（沿亮块向外每 2px 取 R）：

```
-15..0   : 239~247   方块本体
+5..+70  : 30,28,28,27…   5px 内直接回落到背景，零辉光
```

链路是这样断的（全部可算）：

```
albedo(黄 1.0,0.85,0.30) 线性 = (1.00, 0.69, 0.074)
emLuma   = 0.712
emNorm   = 0.55 / max(emLuma,0.08) = 0.772      ← g_emNorm 默认=1
发射项   = albedo × (160/255) × 2.6 × 0.772 = (1.26, 0.87, 0.09)
峰值 1.26；luma = 0.90  <  bloom 阈值 1.05     → PSDownFirst 判定不过阈值，辉光恒 0
```

三个因素叠加：`emis` 偏低、`emNorm` 把本来够亮的黄又压低 23%、bloom 用 luma 而不是峰值判定。
A/B 拆开看（`emis` × `SEED_GPU_BLOOM_SAT`，距亮块 2/8/24px 的 R，背景 ≈40）：

| emis | 通道 | 2px | 8px | 24px | 结论 |
| --- | --- | --- | --- | --- | --- |
| 160 | luma | 36.2 | 40.0 | 39.9 | 与背景无差别 = 完全不发光 |
| 160 | peak | 45.9 | 46.6 | 42.5 | 刚过阈值，目视仍不可见 |
| 255 | luma | 80.6 | 66.6 | 52.6 | **明显辉光** |
| 255 | peak | 94.6 | 76.8 | 56.9 | 更亮，仍不发灰 |

**主因是 `emis`**：255 时 luma 通道本身就够（80.6）。所以只改 demo 的
`setEmissive(160)` → 255，**不动任何引擎默认值**，零全局回归风险。
`SEED_GPU_BLOOM_SAT=1`（峰值通道）作为可选增强保留 —— 全幅 A/B 显示它只影响
6.59% 像素（>1 级）、1.74% 显著，集中在发光体周围，不会让被 GI 照亮的墙面整面发光。

实测门槛：这类黄色发光体在默认 luma 通道下 `emis` 需要 **≳ 187** 才刚过 1.05 阈值
（`2.007 × emis/255 × 0.712 > 1.05`）。写 `setEmissive(160)` 以为是「很亮」，
实际落在阈值下方 —— 这条要记进 `seedthree.seed` 的材质注释里。

demo 把 emis 参数化成 `win32.envInt("SEED_ORB_EMIS" 255)`，扫值不必重编。

改前后全幅差异 avg 2.25、`px>4` 占 12.34%（集中在 6 个方块周围）。

顺带把之前的「AO+EM 两个 CUDA DLL 打架导致秒级卡顿」结论**推翻**：环境干净后实测
**16.78ms / 60fps，max 20.39ms**（sleep(16) 封顶），逐帧重烤 @128 的稳态成本完全没问题。
之前的 5fps 与 3.7–5.1s 尖峰是 Wallpaper Engine / Steam / Edge 抢占 GPU 造成的。

### 23.7 追加：两道闸门不一致 —— 「地面亮了，材质却没在发光」（同日）

用户接着质疑：「材质不是材质自发光，因为你这里材质都没发光，地面却亮起了光亮」。
这个观察是对的，问题不在烘焙链路，而在**两个阈值不是同一个**：

| 闸门 | 判据 | 换算成 emis |
| --- | --- | --- |
| 允许当地面/体积光源 | `emis ≥ g_emThreshold = 0.55` | ≥ 140 |
| 本体看得出发光（过 bloom） | `2.6 × 0.55 × emis/255 > g_bloomThreshold(1.05)` | ≥ 187 |

140 至 187 之间就是一贯区：地面光池在，方块本体像涂了层黄漆。实测 `emis=160`
（低于 187）地面仍有增量 `R+30 / G+24 / B+6`（在 (259,535) 与 (407,365) 两点），
而本体剖面 5px 内就回落到背景 —— 与用户描述完全一致。

**因果验证**（不是推理，是实验）：把发光材质临时改成绿色 `(0.20, 1.0, 0.35)`
重新出图，地面光斑增量变成 `R+0 / G+47 / B+10`（另一处 `-4 / +59 / +13`）。
地面光的色相跟着材质色走，证明它就是材质 EM 通道经 `slm_bake_emis` 积分的结果，
不是任何独立光源。另外把 `emis` 设 0，地面增量直接归零。

修法：新增 `sl_gpu_em_threshold()`，默认把「算不算光源」对齐到「表面是否真过
bloom 门槛」：

```c
static float sl_gpu_em_threshold(void)
{
  float th = g_emThreshold;
  if (!g_emThresholdSet && g_emNorm > 0) {
    float need = g_bloomThreshold / (2.6f * 0.55f);  /* ≈0.734 → emis≈187 */
    if (need > th) th = need;
  }
  return th;
}
```

`g_emNorm` 把表面 luma 归一到 0.55（与 albedo 无关），所以这个门槛是**颜色无关**的单一值。
`g_emThresholdSet` 在脚本调 `gpu.emissive(threshold≥0)` 或设 `SEED_GPU_EM_THRESHOLD`
时置 1 —— `win32_godray_beams` / `win32_raycast_lab` 都显式传 0.55，行为不变。
`g_emNorm` 关掉后阈值随颜色变、没有统一值，退回旧默认 0.55。
两处使用点（发光面收集 `if (emis < ...)`、radiosity recv 的 `o[15]` 自发光标记）统一走这个函数。

验证：demo 默认 `emis=255` 出图与改动前**逐字节相同**（md5 一致，无回归）；
`emis=160` 地面增量变为 **0**，与「本体不发光」一致。

**顺带发现的观感问题**：浅黄 `(1.0, 0.85, 0.30)` 乘 2.6 增益后三通道一起撞 ACES 肩部，
方块烧成近白，看起来像塑料块而不是灯。改成饱和琥珀 `(0.98, 0.62, 0.14)` 后，
光晕与地面光池都是暖橙、边缘保留色相 —— 这才是「材质在发光」的观感来源。
demo 已改（备份 `seed_three_demo.seed.bak-ambercolor-20261130`）。

**未处理但记录在案**：`(259,535)` 附近方块基座处有一块**深黑的太阳阴影**正好落在
光池里。物理上没错（发光体照样挡太阳），但被 GI 照亮的区域仍是纯黑，视觉上会读成
「这是个不透明的挡板，floor 的光另有来源」。要消掉得在阴影 pass 里跳过自发光批次
（`emis ≥ 阈值的整批不写深度`），属于全局行为改动，未做，等确认。

### 22.4 while 里的 for-in：ACAE 影子把内层循环变量当外层变量

最小复现：

```seed
arr = [1 2 3]
i = 0
while i < 2 {
    for x in arr { print(x) }
    i = i + 1
}
```

CLC 生成 `'sl_x' undeclared`（gcc / tcc 都报）。根因在 `acaeI32ShadowVars`：
它用 `\bsl_(\w+)\s*=` 扫「循环体里被赋值的标量」，而内层 for-in 生成的
`long long sl_x = …` **也匹配**（声明里同样有 `sl_x =`）。于是外层 while 在循环入口
发 `int _si_x = (int)sl_x;`，此时 `sl_x` 还没声明；同时把体内所有 `sl_x`
改写成 `_si_x`，再在循环尾写回 —— 三层作用域全乱。

顶层 `for x in arr` 不套 while 时看不出来（没有外层 ACAE 包装），
所以这个形状一直没被语料覆盖。

修法：`acaeI32ShadowVars` 先扫一遍**循环体内的声明**
（`long long|int|double|float|char*|SlValue|SlXxx*` + `sl_name`），
声明过的名字一律不做外层影子 —— 出现在循环体里的声明必然是内层作用域，
外层影子对它没有意义。

影响面：快照只有 4 个文件变化（`scn_binary_search_optimization` /
`scn_dynamic_programming` / `scn_speed_optimization` / `seed_three_demo`），
说明只影响「体内声明了同名标量」的循环。`clc-ci-gate` 正确性 PASS。

新增语料 `tests/seed/basic/forin_in_while.seed`（EXPECT `8|4`：while 内 for-in
带 continue + 协程变量形式带 continue），三端一致。

### 23.8 追加：发光烘焙换成三角形面光源解析积分（同日）

**问题**：`emis_kernel` 把每个发光三角形收缩成质心一个点，用
`E = L·A·cosθs·cosθr/d²` 累加。这在小光源/远场是对的，但本质是
「12 个点光源」而不是「6 个面」，近场会露馅。

**修法**：新增 `slm_bake_emis_tri`，逐 texel 用 Lambert 多边形辐照度闭合式
做真正的面积分：

    E = (L/2) · | n_rec · Σ_i (a_i × b_i)/|a_i × b_i| · θ_i |

- `tri` 每面 12 float：`v0 xyz / v1 xyz / v2 xyz / 线性rgb×emis`。**面积由顶点
  自带**，不再乘 area；也不再需要 `d2 < 0.25` 那个人工距离下限。
- 宿主新增 `g_emFace` 顶点流。`emTris` 的 9 float 布局被 godray/radiosity 共享，
  不能改，所以单开一条。
- 默认走解析路径；`SEED_GPU_EM_KERNEL=point` 回退点近似（A/B 用）；
  `SEED_GPU_EM_BLUR=0` 关 3x3 盒模糊。DLL 缺该符号时自动回退，老 DLL 不会崩。

**实测（128²，72 面，254 遮挡三角）**

| 场景 | 解析 vs 点近似 全幅 | max | px>6 |
| --- | --- | --- | --- |
| 方块 2.2m 高（默认，远场） | avg 0.127 | 9 | 0.151% |
| 方块 0.55m 高（近场探针） | avg 0.095 | 28 | 0.65% |

**结论：远场数学等价，当前 demo 看不出差别。** 放大 16 倍的差异图在默认高度
下近乎全黑。原因是 0.8m 面板在 2.5m 高时 d/R ≈ 5.5，球光源在球外就是严格
1/d²，两种写法收敛到同一个值。

近场（0.55m，d/R≈1.2）差异呈**放射状条纹**——12 个离散点光源各投一个光斑叠加
的结果，解析路径连续。这是这次改动真正的收益，只是当前场景参数用不到。

**成本**：烘焙 15–16ms @128，与点近似相同（`acosf` 开销被内存访问掩盖）；
整帧 16.73ms / 60fps 未变。

**副产品**：`SEED_GPU_EM_BLUR` 开关实测整幅 avg 0.012——128 分辨率 + 双线性
采样下盒模糊对成品没有影响。它原本是旧内核用来抹「三角状亮斑」的补丁，
解析路径不需要。

**未解决（下一轮候选）**：竖直面仍然完全不吃光（shader
`upW = saturate((n.y - 0.05) * 2)`，`n.y=0` 直接 0）。实测关 bloom 后高台侧壁
增量仅 +1.1，开 bloom 时 +15.9 **全部是屏幕空间溢光**。要修必须走 radiosity
的任意朝向路径，成本从 15ms 跳到 ~250ms，得先做代理面或隔帧。

**备份**：`tools/clc/seed_lightmap.cu.bak-trilight-20261130`、
`tools/clc/sl_gpu_rt.c.bak-trilight-20261130`、
`tools/clc/seed_lightmap.dll.bak-trilight-20261130`

### 23.9 追加：光斑穿透悬空板 —— XZ 贴图缺高度维度（同日）

**症状**（用户实测）：悬空板下方放一个发光方块，板的**顶面**出现橙色光斑。
光源在板下面，光斑却出现在板上面 —— 物理上不可能。

**根因不是"穿透"，是贴图根本没有高度这一维**：

```hlsl
float upW = saturate((n.y - 0.05) * 2.0);   // 只看法线
base += giDiff * eL * upW * giK;            // eL 来自二维 XZ 辐照度图
```

`emiMap` 是给**地面（y≈0）**烘的一张 XZ 平面辐照度图，shader 按「法线朝上」
把同一张图贴给**所有**朝上的面。板顶面 n.y=1，于是照单全收。板多厚都不影响
—— 它压根没参与判断。

**修法：加一路「竖直高度限位场」**（`slm_emis_height`，新增导出，不动任何现有
烘焙路径）：

对每个 texel，从 `(x, rayY, z)` 沿 **+Y** 发一条射线，记第一个撞到的遮挡面的
世界 y 写进 `outH`（撞不到填 1e4）。XZ 投影落在三角形外就整块跳过，所以朴素
遍历也够快（128² 只需一次）。结果塞进 `emTex` 的 **alpha 通道**（原本恒为 1.0，
没用），shader 端：

```hlsl
float4 eS = emiMap.SampleLevel(smpAO, euv, 0);
float hOk = saturate((eS.a + 0.05 - i.wp.y) * 20.0);   // 0.05m 软过渡
base += giDiff * eS.rgb * upW * hOk * giK;
```

三种几何一次判对：

| 接收面 | 高度 | 该 XZ 点上方首个遮挡 | 判定 |
|---|---|---|---|
| 板下地面 | 0 | 板底 2.52 | 0 < 2.52 → 吃光 ✓ |
| 悬空板顶面 | 2.68 | 板底 2.52 | 2.68 > 2.52 → **不吃** ✓ |
| 实心台顶面 | 1.00 | 它自己 1.00 | 1.00 < 1.00+eps → 吃光 ✓ |

**踩坑：双线性采样在遮挡边界漏光**。第一版做完，板顶后缘仍有一条 1–2 像素的
橙色细条。原因是边界 texel 把 `1e4`（无遮挡）和 `2.52`（板底）混成中间值，
板顶那一条被判为可见。修法：上传前做一次 **3×3 min 腐蚀**
（`sl_gpu_em_height_shrink`），把「有遮挡」区域外扩一个 texel（≈0.19m）。
板外一圈地面会少吃一点光，但板顶彻底干净。

**只在首帧烘一次**：高度场只依赖遮挡几何，与光源位置/强度无关。`emRefresh`
每帧重烤辐照度时不重算它。

**验证**：

| 检验 | 结果 |
|---|---|
| 探针（板 y=3.2，发光方块在板下，俯视） | 修前板顶有明显橙色光斑；修后板顶**完全干净** |
| 同探针低机位 | 板下阴影区的橙色光斑**仍在**，边缘平滑无块状伪影 |
| demo frame 1000，`SEED_GPU_EM_HEIGHT` 1↔0 | 只有 **112 像素（0.01%）**变化，最大 **1.2 级**，全在中央高台附近 |
| `SEED_GPU_EM_HEIGHT=0` 的 md5 | `a091119a…` — **与上一轮三圈周期的基准逐字节相同**，说明开关能完全退回旧行为 |
| 帧率 | 16.66ms / 60fps，与改动前 16.73 一致 |

**已知限制**：高度场是首帧烘的静态快照。遮挡几何若在运行时移动（板升起来、
墙倒了），限位不会跟着更新 —— 需要 `SEED_GPU_EM_HEIGHT` 那套做成周期性重烘，
目前没做。发光体本身移动不受影响（它不进遮挡三角形集合）。

**开关**：`SEED_GPU_EM_HEIGHT=0` 退回旧行为（A/B 用）。

**备份**：`tools/clc/sl_gpu_rt.c.bak-emheight-20261201`、
`tools/clc/seed_lightmap.cu.bak-emheight-20261201`、
`tools/clc/seed_lightmap.dll.bak-emheight-20261201`

---

## 23.10 物理一致发光 + 自动曝光 + bloom 能量修正（2026-12-01）

**需求**：1cm 霓虹在黑盒里能照亮多少？能否照亮整个黑盒？发光材质要达到影视级。

**结论先行**：旧路径下 1cm 霓虹照不亮黑盒（只有 1 个像素亮点，墙面全黑）——
竖直面 `upW` 零收光 + XZ 贴图只有地面。三项修复后能照亮整个黑盒。
但"影视级"仍谈不上：当前是纯色几何 + 单次 GI，缺软阴影/IBL/材质纹理。

### 1. 物理一致发光（SEED_GPU_EM_PHYS=1）

旧路径的发光强度与本体亮度口径不一致（`o[6..8]=cr·area·emis`），
且发射阈值沿用 bloom 门槛 0.734（emis≈187），低 emis 的灯完全不发光。
新路径：
- 发射 = `albedo_lin × emis × 2.6 × emNorm × area`（与 HLSL 本体同一 radiance）
- CUDA `slm_rad_set_sided(1)` 单面发射（旧默认双面）
- 阈值降到 0.004（emis=60/160 也参与照明，实测曝光单调递减）
- 强制 radiosity 开、关 XZ 贴图光照

验证：地板 E=5.9e-4 / 天花板 5.6e-4 对称、四墙 2.8e-4 对称（bounce=1，
墙间反射高 16–47%）。数值与理论 `A·G·cosθi·cosθj/d²` 吻合。

### 2. 自动曝光（gpu.autoExposure(on, key, speed)）

新增 API + `sl_gpu_auto_exposure`。HDR scene 降到 8×8 log2 亮度靶 →
readback → CPU 几何平均 → log 域平滑趋近 `log2(key) - avg`。
- **测光 clamp 下限必须 1e-7**，不是 1e-4：黑盒 scene 在 1e-5 量级，
  1e-4 把所有格子夹成同一个值 → 测光矩阵 8×8 全 -13.288，失去区分能力。
- 测光取曝光前 HDR（scene SRV = slot 5），取错槽会得到全黑。
- `g_aeHave` 门控：首次拿到真实测光才一步到位，避免 avg=0 时 target=-2.5 带偏。
- 实测：emis 60/160/255 → 曝光 3.9e4 / 1.4e4 / 8679（单调），画面均值平滑。

### 3. Bloom 能量修正（关键）

**症状**：1cm 霓虹的 2 像素亮点，bloom 糊成覆盖半屏的白色方块；
emis 从 20 到 255 都一样，参数调不出来。

**根因**：旧合成 `ACES((c + b) * exposure)` —— bloom 在 HDR 域直接加到 scene，
跟着 scene 一起被曝光放大。自动曝光把暗室放大 1e4 倍时，霓虹 bloom
也被放大 1e4 → 6 级 mip 铺满全屏饱和。

**修法**：bloom 移到曝光域（真实相机传感器行为）：
- 合成改 `ACES(c * exposure + b * bloomStrength)`；曝光=1 时两式逐字节相同（零回归）
- `sl_gpu_bloom_threshold_now()` 不再除以曝光，阈值固定 1.05（曝光后域）

**验证**：参数矩阵 4×3（bloom 0/0.1/0.2/0.35 × key 0.015/0.025/0.040）：
修前 b≥0.10 全部 sat 30%+ 糊成白板；修后 sat 全部 0.1%，柱子/基座/墙面
梯度全清晰，bloom 只贡献轻微辉光。

### 4. 交付对比（同机位同参数）

`scratch/nb/DELIVER_ab.png`：
- 左（旧 XZ 路径）：mean=0.0，纯黑只有 1 像素亮点
- 右（新物理+GI+AE+bloom修）：mean=13.2，>8 的像素 61%，sat=0.0%

**门禁**：test-suite 1827/1827、verify:clc-win32 OK、快照 412 changed 属遗留漂移未 --write。

**备份**：`tools/clc/sl_gpu_rt.c.bak-bloomnorm-20261201`、
`tools/clc/sl_gpu_rt.c.bak-emphys-20261201`、
`tools/clc/seed_lightmap.cu.bak-emphys-20261201`

**未做**：软阴影、IBL/反射探针、材质纹理、TAA、多 bounces >1 的成本优化。
"影视级"需要这些，不是调参能达到的。

---

## 23.11 现成 CC0 贴图接入 + CLC 形参类型截断坑（2026-12-01）

**需求**：上一节结论是"缺材质纹理"，按用户长期规则先找现成素材，不自己画。

### 1. 素材来源与转换

Poly Haven（全站 CC0，<https://polyhaven.com/license>）三张 1k diffuse：
`brushed_concrete`（墙）、`concrete_floor_02`（地/顶）、`metal_plate`（基座/柱）。
原始 JPG 保留在 `scratch/assets/`；用 Pillow 解码写成 24bpp BMP
（引擎 `gpu.tex()` 只接受 24/32bpp BMP，见 `sl_gpu_load_bmp`）。
授权清单写入 `THIRD_PARTY_LICENSES.md`，`LICENSE` 里加了指向说明。

### 2. 引擎现状（调查结论）

- `gpu.tex(slot,path)` → `sl_gpu_tex` → `sl_gpu_load_bmp`（仅 BMP）→ `sl_gpu_make_srv`（R8G8B8A8 + 完整 mip）→ `gpu.bind(slot)` → batch `tex` → shader `tex0.Sample` → `albedo *= lerp(1, SRGBToLin(t.rgb), texMod)`。
- 只有 4 个纹理槽、全局单张按 batch 切换；**没有**法线贴图、cubemap/HDRI、per-material 贴图字段。seedthree 的 `Material` 无 map 字段，`s3GeoVert` UV 恒为 0。
- 因此展示探针 `scratch/neon_textured.seed` 不走 seedthree，自己写 12-int 顶点（带 UV）并按批次 `gpu.bind`。

### 3. 关键坑：CLC 未标注标量形参会生成 long long，把小几何截断成退化面

症状：贴图版全黑，日志报 `[gpu] radiosity: 收不到发光面`；追踪确认每批 `s9=255`（emis 正确），但 `emTriN` 恒为 0。

根因：`fn face(ax ay az ...)` 未标类型 → 生成的 C 是 `sl_face(long long ax, ...)`；
`box()` 里 `cx - hw`（0.01171875/2 这类小数）在调用点被截断成整数，
1cm 霓虹的 12 个三角全退化，`len2 < 1e-9` 被发射收集跳过。

修法：12 个坐标形参全部写 `: double`：
```
fn face(ax: double ay: double az: double ... dz: double) { ... }
```
重编后 `emTriN=12`、`radRecvN=2424`，画面恢复。
**纪律**：写几何辅助函数时，凡是参与坐标/UV 运算的形参一律显式 `: double`，
不要依赖推断；验证手段是 `--compile-c` 产物里 grep 函数签名。

### 4. 结果

`scratch/nb/tex_cmp.png`（左纯色 / 中贴图 texMod=0 / 右贴图 texMod=0.85）：
同一种子、同机位、同曝光，mean 13.2 → 12.8（纹理只改细节不改总能量），
sat 0.0%；放大图 `tex_850_zoom.png` 可见墙面水泥颗粒、地面污渍、金属菱形花纹。
`texmod_board.png` 给出 0 / 0.40 / 0.85 / 1.00 四档候选（推荐 0.85）。

仍未做：法线贴图、HDRI/IBL、软阴影 —— 引擎目前没有对应通道，不是调参能补的。

---

## 23.12 霓虹灯真实发光原理 + 条状拱廊（2026-12-01）

**需求**：用户给参考图（霓虹隧道），指出「1cm 发光方块不是霓虹灯」，要条状、要按霓虹灯真实发光原理做。

### 1. 霓虹灯真实发光机制（查证：科普中国 / scifun.org / UCA 光谱实验）

- 密封玻璃管抽真空充低压惰性气体（5–15 torr），两端电极加 1000–5000V → **冷阴极辉光放电**
- 电子撞击气体原子激发 → 回落放**固定能级差光子** = **线光谱**（不是黑体连续谱）
- **颜色由气体种类决定、与温度无关**：氖=橙红(640nm)、氦=粉红、氩=蓝紫、氪=蓝绿
- 管径 6–15mm，可弯任意形状；管芯辉光比管壁亮

### 2. 对照当前实现的三处错误

| 真实霓虹 | 旧做法 |
|---|---|
| 细长玻璃管可弯 | 1cm 立方体（2 像素白点） |
| 线光谱饱和色 | `emNorm` 按 luma 归一化把色相冲淡、过曝冲白 |
| 管芯白热 + 管壁彩色 + 暗电极 | 六面均匀发光、无结构 |

### 3. 修复

- **关掉 emNorm**：`gpu.emissive(0 -1 -1 -1)`（norm=0）。emNorm 把任意颜色 luma 拉到 0.55，线光谱色相被抹掉。关掉后 `radiance = albedo_lin × emis × 2.6`，色相保留。
- **条状拱廊探针** `scratch/neon_corridor.seed`：沿走廊排 5 道拱，粉红/青/橙/蓝紫交替，管径 1.2cm，管芯 0.5cm 白热（emis=255）；地面两侧灯带。
- **关键坑：斜段几何**。第一版 `seg()` 只画轴对齐盒（if 三方向取最大），圆弧的斜段三个分支都不满足被整个丢弃 → 拱顶只剩天花板碎横条。**正解**：用叉乘构造正交横向基 e1/e2，直接生成沿任意方向的四侧面管（完整支持三维斜段）。
- **拱顶高度**：cy + rx*sin*0.42 = 2.97m 超过天花板 2.80m 被切掉；降到 cy=1.90、系数 0.40。

### 4. 平面反射（未完全解决，诚实记录）

引擎有 `gpu.reflect(strength blur planeY)` + `gpu.reflectWalls`，镜像 pass 正常（`mirrorP=[1 0.7 1.5 0]`、三面 drawn=7）。但**地面倒影只在墙角一条细线**，主体地面黑。

诊断过程：差值图（反射开-关）证明反射生效（mean 7.53、max 146）但增量集中在墙角；扫相机高度 0.7/1.1/1.5m 无改善。`PSMirrorY` 用 `PSMain` 自发光会算，`discard wp.y<planeY`。推断是镜像靶投影/同 uv 采样在当前几何下对不上，属引擎反射的老问题，本轮未修。

**参考图的地面湿反射**尚未复现，是距离参考图最大的差距。

### 5. 对比结果

`scratch/nb/neon_final_compare.png`（2×2）：旧 1cm 方块 / 新拱廊 / 高曝光拱廊 / 参考图。
- 旧：mean=13.3、sat=0%，纯色方块+粉台面，完全不像霓虹灯
- 新拱廊：mean=22.6、sat=0.4%，**多色拱管+纵深+白热管芯，明确是霓虹灯**

**门禁**：verify:clc-win32 OK；test-suite 全过（单独重跑 CLC Diagnosed Fixes 7/7，并行时偶发失败是抢资源）；快照 412 changed 遗留漂移未 --write。

**备份**：`scratch/neon_tube.seed.bak`（改造前）、`scratch/neon_textured.seed`（原版保留）。

**未做**：地面湿反射（引擎反射对不上）、体积辉光、灯管玻璃质感。**「影视级」仍未达到**。
