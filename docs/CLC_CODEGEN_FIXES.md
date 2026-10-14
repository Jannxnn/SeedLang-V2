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
