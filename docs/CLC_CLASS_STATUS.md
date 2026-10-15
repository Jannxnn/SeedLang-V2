# CLC 的 `class` 支持现状

> 结论先行：**CLC 的 `class` 现已完整可用** —— 构造、字段、方法分派、`extends` 继承、
> `super(...)` 构造转发、`super.m()` 父方法调用全部实现，并与 AST 解释器语义对齐。
>
> 最后核实：2026-10-15（种子 `selfhost/clc/clc_cli_full.seed`）。
> 验收入口：`npm run verify:clc-feature class`（class 组 12 条探针，**全部 PASS**）。

---

## 1. 设计总览（种子 CLC 的 map 动态模型）

种子 CLC 走的是**动态 map 模型**，与 TS CLC（路径 C）的 struct + `_super` 静态模型是两套设计：

| | 种子 CLC（`selfhost/clc/clc_cli_full.seed`） | TS CLC（`src/cli.ts`） |
|---|---|---|
| 实例表示 | `SlValue`（`SL_MAP`），动态 | `typedef struct { …; Parent _super; }`，静态 |
| 构造 | `SlValue ClassName(params)` | `void sl_ClassName_new_into(Cls* self, ...)` |
| 方法 | 存进 map，`sl_v_call_method` 动态分派 | 直接编成 `sl_ClassName_method(self, ...)` |
| 字段访问 | `sl_v_member(obj, "x")` 运行时查表 | `self->x` / `self->_super.x` 静态解析 |
| 继承 / super | 方法表浅拷贝 + 编译期解析目标 | `analyzeClassDef` + `_super` + `sl_<Parent>_new_into` |
| 状态 | **完整** | 完整 |

---

## 2. 生成代码的形态

以 `class Animal { init(n) {...} name() {...} }` / `class Dog extends Animal { init(n) { super(n) } }` 为例：

```c
/* 每个方法（含 init）都是一个统一签名的独立函数，放在构造函数之前 */
SlValue sl_v_meth_Animal_init(SlValue __self, SlValue* _args, int _argc) { … }
SlValue sl_v_meth_Animal_name(SlValue __self, SlValue* _args, int _argc) { … }

/* 方法表安装器：先装父类的，再装自己的（同名覆盖） */
static void sl_v_class_meth_Animal(SlValue __self) {
  sl_v_mapSet(__self, sl_str("name"), sl_fn(sl_v_meth_Animal_name));
}

/* 构造期 init 运行器：自己有 init 只跑自己的；没有则原样转发给父类 */
SlValue sl_v_class_init_Animal(SlValue __self, SlValue* _args, int _argc) {
  (void)sl_v_meth_Animal_init(__self, _args, _argc);
  return sl_null();
}

SlValue Animal(SlValue n) {
  SlValue __self = sl_v_map_new();
  sl_v_class_meth_Animal(__self);
  SlValue _ctor_args[1];
  _ctor_args[0] = n;
  (void)sl_v_class_init_Animal(__self, _ctor_args, 1);
  return __self;
}

/* ---- Dog ---- */
SlValue sl_v_meth_Dog_init(SlValue __self, SlValue* _args, int _argc) {
  SlValue n = _args[0];
  sl_v_call_fn(sl_v_class_init_Animal, __self, 1, n);   /* ← super(n) */
}

static void sl_v_class_meth_Dog(SlValue __self) {
  sl_v_class_meth_Animal(__self);                        /* ← 继承父类方法表 */
}

SlValue sl_v_class_init_Dog(SlValue __self, SlValue* _args, int _argc) {
  (void)sl_v_meth_Dog_init(__self, _args, _argc);
  return sl_null();
}

SlValue Dog(SlValue n) { … }
```

三块机器的分工：

1. **`sl_v_meth_<Cls>_<m>(__self, _args, _argc)`** —— 方法体。统一签名是为了动态分派
   （调用方只知道"名字 + 实参个数"）。`init` 也走这条线（`sl_v_meth_<Cls>_init`），
   只是**不进方法表**，这样 `super(...)` 能像调普通方法一样直接调到父类那份 `init`。
2. **`sl_v_class_meth_<Cls>(__self)`** —— 方法表安装器。先递归装父类的，再装自己的，
   子类同名方法自然覆盖父类（与解释器"子类 properties 覆盖父类"一致）。
3. **`sl_v_class_init_<Cls>(__self, _args, _argc)`** —— 构造期 init 运行器。
   自己有 `init` 只跑自己的（父类的 `init` 只有显式 `super(...)` 才跑）；
   自己没有则把实参**原样转发**给父类，继续向上找最近的定义者。

---

## 3. 运行时新增（`tools/clc/sl_runtime.h`）

| 名字 | 作用 |
|---|---|
| `SL_FN`（`#define SL_FN 8`） | `SlValue` 的「可调用值」变体。实例是 map，"方法表"就是 map 里以 `sl_fn(...)` 存的条目 |
| `SlMethodFn` / `sl_fn(f)` | 方法函数指针类型与装箱构造 |
| `sl_v_has_method(obj, name)` | 接收者是不是**类实例且带同名用户方法**。用于解决"用户方法名与内置方法名撞车" |
| `sl_v_call_method(obj, name, argc, ...)` | `obj.m(args...)` 动态分派 |
| `sl_v_call_fn(fn, self, argc, ...)` | **按函数指针直接调用**，供 `super(...)` / `super.m(...)` 绕过实例自己的方法表 |
| `sl_rt_no_super(what)` | 编译期没解析出 super 目标时的运行时兜底（stderr + exit） |

`sl_v_has_method` 的判据：**类实例是 `SL_MAP`，Set 是 `SL_PTR`，数组是 `SL_ARR`** ——
所以"是类实例"可以纯靠类型区分，不需要额外的标记位。

---

## 4. 方法名与内置方法名撞车（`methodFirst`）

`a.add(5)` 里的 `add` 既可能是 Set 的 `add`，也可能是用户类 `Adder` 的 `add`。
代码生成期不知道接收者类型，运行时分得开 —— 于是容易撞名的内置方法降级成：

```c
sl_v_has_method(a, "add") ? sl_v_call_method(a, sl_str("add"), 1, sl_int(5)) : sl_v_setAdd(a, sl_int(5))
```

覆盖名单：`add` / `toArray` / `set` / `get` / `has` / `size` / `keys` / `values` / `join` / `includes`。

两点设计约束：

- **只在接收者是标识符时才包这层**（`methodFirst` 里 `if node.type != "Identifier" { return builtinExpr }`）。
  标识符求值无副作用，出现两次绝对安全；复杂接收者（`f().add(1)`）维持原行为，
  免得引入"求值次数与解释器不一致"的新分歧。
- 用 C 三元式而不是"先算内置再覆盖"：三元式**只求值被选中的那一支**，
  不会白跑内置、也不会重复求值实参。

副作用安全：`sl_v_has_method` 对非 `SL_MAP` 一律返回 0，对普通 map（键存的是非 `SL_FN` 值）也返回 0。

---

## 5. `super` 的编译期解析

解释器 `evaluateSuperCall` 的口径：从**实例的 superClass** 出发沿继承链向上，
找**第一个**定义了该方法（`init` 也算）的类，用同一个 `this` 调它。

C 里没有反射，所以生成期把"哪个类的哪个方法"解析成具体函数名。
种子里维护四张编译期表：

| 表 | 内容 |
|---|---|
| `gClassSuper` | 类名 → 父类名 |
| `gClassOwnMethods` | 类名 → 该类**自己声明**的方法名数组（不含继承、不含 init） |
| `gClassOwnInit` | 类名 → 是否自己声明了 init |
| `gClassCtorParams` | 类名 → 构造函数形参名数组（自己没 init 时沿用父类的） |

`resolveMethodOwner(cls, m)` / `resolveInitOwner(cls)` 沿 `gClassSuper` 向上找拥有者。
解析成功则生成 `sl_v_call_fn(sl_v_meth_<Owner>_<m>, __self, …)`；
解析失败（整条链都没有）则生成 `sl_rt_no_super("m")`。

**编译期还要正确处理构造函数的有效形参表**：类没写 `init` 时要沿用父类的形参 ——
否则前向声明会按"自己的 init 有几个参数"发出 `SlValue Dog(void)`，
而类体里因为继承了父类 init 定义成 `SlValue Dog(SlValue n)`，gcc 报
`conflicting types for 'Dog'`。

---

## 6. 验收结果（class 组 12 条）

`npm run verify:clc-feature class`，编译器为**由种子重建出的 stage1**，语义基准为 AST 解释器：

| 探针 | 覆盖点 | 结果 |
|------|--------|------|
| `class-ctor-field` | `init` 构造 + 字段读写 | ✅ YES |
| `class-method-call` | `p.m()` 方法调用 | ✅ YES |
| `class-multi-instance` | 多实例 + 方法改字段 | ✅ YES |
| `class-method-args` | 带参方法（且方法名与内置 `add` 撞车） | ✅ YES |
| `class-method-calls-method` | `this.m()` 方法内调方法 | ✅ YES |
| `class-extends-inherit` | `extends` 继承父类方法 | ✅ YES |
| `class-extends-super` | `super(...)` 调父构造 | ✅ YES |
| `class-super-method` | `super.m()` 调父方法 | ✅ YES |
| `class-inherit-init` | 子类不写 init，继承父类 init（含形参表） | ✅ YES |
| `class-deep-inherit` | 三层继承，底层方法可达 | ✅ YES |
| `class-deep-super` | 三层 `super` 链 | ✅ YES |
| `class-override-super` | 同名覆盖 + `super` 取父类那一份 | ✅ YES |

全量特性探针 `npm run verify:clc-feature`（match / try / class / array / logic 五组共 43 条）：
**43/43 与解释器语义一致 —— 零已知分歧、零已知缺口**。三条自举路径同时回归：
路径 A 20/20（生成 C 逐字节相同）、路径 B 13/13 + 不动点 gen4、路径 C 18/18；
严格烟测 9 passed / 0 failed / 0 skipped；`npm test` 1392/1392。

---

## 7. 解释器的三层 `super` 缺陷（已修复）

`class-deep-super` 曾暴露解释器侧**栈溢出**（`Maximum call stack size exceeded`），CLC 侧给出正确结果。

**根因（解释器的缺陷）**：`evaluateSuperCall` 用 `thisValue.superClass` 决定从哪一级开始找，
而 `thisValue` 是**实例**，它的 `superClass` 恒等于实例所属类的直接父类 —— 不随"当前正在执行哪个类的方法"变化。

于是三层继承时：`C.init` 里的 `super()` → 找到 `B.init`；进入 `B.init` 后，实例的 `superClass` 仍是 `B`，
`super()` 又解析回 `B.init` → 无限递归。两层继承碰巧不出问题（只会找一层），所以此前一直没暴露。

**已修复**：解释器改为按**方法所属的类**解析（JS 语义）。方法环境里写入内部绑定 `__class__`（方法所属类名），
`evaluateSuperCall` 用它取代 `thisValue.superClass`；递归调用父类方法时把新环境的 `__class__` 设为父类名。
`__class__` 还需在 `executeFunctionDef` 建函数环境时像 `this` 一样透传（方法体执行在函数自己的环境里，
父链指向闭包而非方法环境）。

探针 `class-deep-super` 已从 `knownDivergence` **转正为普通断言**（两边输出 `ABC` / `ABCBC`）。
完整记录见 **[docs/CLC_CODEGEN_FIXES.md](CLC_CODEGEN_FIXES.md) §13**。

> 注意还有一处**同类但相反**的分歧：逻辑表达式的值语义（`0 && 5`）。
> 种子 CLC 已对齐解释器（见 `CLC_CODEGEN_FIXES.md` §9 补记），**路径 C（TS CLC）仍是布尔语义**。

---

## 8. 历史记录：修复前的三个独立缺陷

修复前 class 只有「构造 + 字段」跑得通，方法分派 / 继承 / `super` 是三个独立缺口：

### ① 方法闭包被生成在构造函数体**内部**

`gCompileClass` 先拼构造函数（`header + "{"` … `return __self; }`），方法闭包的代码被**追加在中间**，
于是落进了构造函数体内。C 不允许嵌套函数定义；而且方法表登记在闭包定义之前就引用了它。

### ② 函数指针被当作 `SlValue` 传

`sl_v_mapSet(__self, sl_str("name"), sl_v_closure_Point_name)` 把一个**函数指针**塞进只接受
`SlValue`（结构体）的位置。运行时没有「可调用值」这一变体（即现在的 `SL_FN`）。

### ③ 运行时缺 `sl_v_call_method`

`obj.m(args)` 被降级成 `sl_v_call_method(obj, "m", args...)`，但它在 `sl_runtime.h` 里**根本不存在**，
即使前两个问题修好也只会得到链接错误。

### 继承 / super

- `extends` 只生成了一个 `SlValue Name_super(SlValue __self)`，**从不被任何地方调用**；
- 构造函数里那句 `SlValue __super = Super();` 造出的父实例**从未合并进 `__self`**，
  父类方法不会进入子类的方法表；
- `gCExpr` 里**没有 `super` 节点处理**，`super(n)` / `super.m()` 无从降级。

---

## 9. 复现

```bash
# 只跑 class 组（会先用种子重建出 stage1，再逐条编译/运行/比对解释器）
npm run verify:clc-feature class

# 全部特性组（match / try / class / array / logic）
npm run verify:clc-feature

# 保留工作目录，便于查看生成的 C
node tools/clc-feature-probe.js class --keep

# 改动种子后必须确认自举链未受影响
node tools/clc-bootstrap-acceptance.js              # 路径 A
npm run verify:clc-seed -- --chain 8                # 路径 B（含逐字节不动点）
npm run verify:clc-ts                               # 路径 C
```

> Windows 上注意：`C:\msys64\ucrt64\bin` 不在系统 PATH，直接调 `gcc` 会**静默失败**。
> 上面的 npm 脚本内部已通过 `tools/resolve-gcc.js` 处理；手工调用时需先
> `export PATH="/c/msys64/ucrt64/bin:$PATH"`。

**注意**：改动 `sl_runtime.h` **不影响自举不动点** —— 不动点比对的是编译器生成的 `.c` 文本，
而运行时头文件是被 `#include` 的同一份文件，不参与比对。改动 `gCompileClass` 的代码生成则会影响，
必须重跑 `npm run verify:clc-seed -- --chain 8` 确认不动点仍然成立。

---

## 8. `init` 形参类型与字段类型不一致（**仅路径 C**，已修复）

> 本节记录一个**后发现的缺陷**及其修法，2026-10-15。**不影响上文 §6 的 43/43 结论** ——
> 探针那 43 条没有覆盖下面这个形状。修法与修后结果见本节末尾。

### 复现（3 行就够）

```seed
class C {
  init(v) {
    this.v = v
  }
}
c = C(44)
print(c.v)      // 解释器 / 路径 A：44 ；路径 C：**生成编不过的 C**
```

路径 C（`node dist/cli.js x.seed --compile-c`）生成的 C：

```c
typedef struct { long long v; } SlC;          /* 字段是 long long */
SlC* sl_C_new(char* sl_v) {                   /* 形参却是 char* —— 不一致 */
    SlC* self = (SlC*)malloc(sizeof(SlC));
    memset(self, 0, sizeof(SlC));
    self->v = sl_v;                           /* error: assignment to 'long long int' from 'char *' */
    return self;
}
...
printf("%lld\n", (long long)(sl_C_new(44)->v));   /* error: passing argument 1 of 'sl_C_new' makes pointer from integer */
```

**gcc 报 3 条 `-Wint-conversion` 错误**（属"响亮失败"，不是静默错值）。

### 触发条件（**修前**，已收窄）

| 形状 | 路径 C |
|---|---|
| `init(v) { this.v = v }` + `print(c.v)` | ❌ 失败 |
| `init(v) { this.v = v }` + `print(c.v + 1)` | ✅ 通过 |
| `init(x y) { this.x = x  this.y = y }` + `sumSquare()`（字段**参与算术**） | ✅ 通过 |
| `init(v) { this.v = v }` + `C("s")`（传字符串） | ✅ 通过 |
| `init() { this.v = 7 }`（无形参） | ✅ 通过 |

即：**只有当字段既没被数值使用、又只被当作任意值使用时**才失败。

### 根因

`src/cli.ts` 的 `inferParamTypesFromUsage` 把「形参被存进字段」（`this.v = v`）
当作**字符串证据**（注释里的例子是 `class Animal { init(name) { this.name = name } }`）。
但**字段本身没有声明类型，默认是 `long long`** —— 于是形参推成 `char*`、字段仍是
`long long`，两边不一致。

代码里已有一个"数值用法"护栏（字段参与算术/位运算就把形参留 `long long`，
见 `inferParamTypesFromUsage` 的注释），但它**只认算术**，认不出 `print(c.v)`
这类"非字符串但也非数值"的用法。

### 为什么是"潜在"而不是"活跃"

- **路径 A（签入 `clc_cli.exe`）正确**：它走动态 map 模型，没有 `sl_C_new`，
  实测输出 44。**所以这是 TS CLC（路径 C）独有的缺陷。**
- **语料没踩到**：`tests/seed` + `examples` 里 53 个用 `class` 的文件，
  抽查的 `class_counter_instances` / `class_method` / `class_method_call` / `class_state`
  在路径 C 下**全部通过**（它们的字段都参与了算术）。

### 修法（已实现，2026-10-15）

**不能**靠"让字段跟着形参变成 `char*`" —— 那会把 `sl_C_new(44)` 变成
"整数当指针"，把**响亮失败换成静默错值**，比原来更糟。

实际做法是**让构造调用点成为字段与形参类型的唯一权威**：

1. **删掉** `inferParamTypesFromUsage` 里那条「形参被存进字段 ⇒ 字符串」的启发式。
   它只改形参、不改字段，正是"两个类型源打架"的来源。真正"字段存字符串"的写法
   （`A("cat")`、`A(s)`）由下面第 2 条覆盖，比这条猜测更准。
2. `inferClassParamTypesFromExpr`（本来就在做"用调用点反推"）改成
   **同时**写回**字段**与 **`init` 形参**（含父类转发链），并且只在**确实拿到了类型**时写：
   - `exprType(arg) !== 'long long'`（如 `A("cat")` → `char*`），或
   - 实参是**数字字面量**，或
   - 实参是标识符且**顶层 `name = <字面量>` 表**里有它。
     （`topLevelLiteralTypes` —— 因为 `exprType` 对**顶层变量**在这一刻还给不出答案：
     顶层变量的类型要晚得多才登记。这与 `registerArrayLiteralElemTypes` 同一手法。）
3. 两条证据都拿不到时**一起**保持默认 `long long` —— 至少**一致**、生成的 C 能编过，
   而不是一边 `long long` 一边 `char*` 直接编译失败。

修完实测（路径 C，与解释器输出逐条一致）：

| 形状 | 修前 | 修后 |
|---|---|---|
| `C(44)` 字面量 | ❌ | ✅ 44 |
| `C(x)`（`x = 44`） | ❌ | ✅ 44 |
| `C(1 + 2)` 表达式 | ❌ | ✅ 3 |
| `C(f())` 函数返回 | ❌ | ✅ 44 |
| `A("cat")` 字符串字面量 | ✅ | ✅ cat |
| `A(s)`（`s = "dog"`） | ✅ | ✅ dog |
| 字段参与算术（`sumSquare`） | ✅ | ✅ 25 |
| 继承 + `super` | ✅ | ✅ `Sun r=5` |

回归：`tests/unit/test-compile-to-c.js` 新增 7 条 class 用例。
