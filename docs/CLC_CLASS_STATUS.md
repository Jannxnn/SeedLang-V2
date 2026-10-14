# CLC 的 `class` 支持现状

> 结论先行：**CLC 的 `class` 目前只有「构造 + 字段」跑得通；方法分派、继承、`super` 全部未实现。**
> 种子里的那段方法机器（`gCompileClass` 的 closure 部分）是一份**从未跑通的草图**。
>
> 最后核实：2026-10-15（种子 `selfhost/clc/clc_cli_full.seed`）。
> 验收入口：`npm run verify:clc-feature`（class 组 8 条探针）。

---

## 1. 为什么写这份文档

`ROADMAP.md` 里 `class` 一栏此前写的是「种子里已有 `class` 关键字与 `parseClassDef`，未进验收」——
**未进验收**等于状态未知。本次给 `tools/clc-feature-probe.js` 补上 class 探针组后，
实测结果是「几乎全军覆没」，而且失败原因不是边角缺陷，是**架构缺口**。

同时，`src/cli.ts`（TS 版 CLC，路径 C）里 `class` 是**完整可用**的。
两条编译路径对 `class` 的实现是**两套完全不同的设计**，这一点此前没有文档记录，很容易误判。

---

## 2. 实测结果（探针逐条）

`npm run verify:clc-feature class`，编译器为**由种子重建出的 stage1**，语义基准为 AST 解释器：

| 探针 | 覆盖点 | 结果 |
|------|--------|------|
| `class-ctor-field` | `init` 构造 + 字段读写 | ✅ YES |
| `class-method-call` | `p.m()` 方法调用 | ⬜ GAP |
| `class-multi-instance` | 多实例 + 方法改字段 | ⬜ GAP |
| `class-method-args` | 带参方法 | ⬜ GAP |
| `class-method-calls-method` | `this.m()` 方法内调方法 | ⬜ GAP |
| `class-extends-inherit` | `extends` 继承父类方法 | ⬜ GAP |
| `class-extends-super` | `super(...)` 调父构造 | ⬜ GAP |
| `class-super-method` | `super.m()` 调父方法 | ⬜ GAP |

`GAP` = 已知缺口：不计 FAIL，但会被如实列出；**一旦某个缺口被填上，探针会打印 `FIXED?` 并让整个工具 FAIL**，
提醒把 `knownGap` 标记摘掉、恢复成真正的断言。

---

## 3. 已修复：构造函数 arity 与前置声明不一致

**现象**：连 `class Box { init(v) { this.v = v } }` 都在 gcc 阶段就挂：

```
error: conflicting types for 'Box'; have 'SlValue(SlValue)'
note: previous declaration of 'Box' with type 'SlValue(void)'
```

**根因**：编译主流程在给顶层名字生成**前置声明**时，把 `ClassDef` 的 arity 硬编码成 0：

```seed
if stmt.type == "ClassDef" {
  setAdd(gUserFuncs stmt.name)
  push(funcNames stmt.name)
  mapSet(funcArities stmt.name 0)     // ← 不管 init 有几个参数，都当 0
}
```

而 `gCompileClass` 是按 `init` 的形参生成定义的，于是声明 `Box(void)` 与定义 `Box(SlValue v)` 冲突。

**修复**：按 `init` 的形参个数登记 arity。

```seed
if stmt.type == "ClassDef" {
  setAdd(gUserFuncs stmt.name)
  push(funcNames stmt.name)
  ctorArity = 0
  for m in stmt.body {
    if m.name == "init" { ctorArity = len(m.params) }
  }
  mapSet(funcArities stmt.name ctorArity)
}
```

修复后 `class-ctor-field` 通过，也覆盖了 `examples/clc/clc_reliability_dungeon.seed`、
`examples/clc/raiden_win32.seed` 里 `class` 的真实用法（两者都只用了 `init` + 字段，没有方法调用）。

---

## 4. 未实现：方法分派 / 继承 / super（三个独立缺陷）

以 `class Point { init(x y) {...}  sumSquare() {...} }` + `p.sumSquare()` 为例，
重建编译器生成的 C 是这样的：

```c
SlValue Point(SlValue x, SlValue y) {
  SlValue __self = sl_v_map_new();
  sl_v_mapSet(__self, sl_str("sumSquare"), sl_v_closure_Point_sumSquare);  // ② ③
  sl_v_set_member(__self, "x", x);
  sl_v_set_member(__self, "y", y);
SlValue sl_v_closure_Point_sumSquare(SlValue __self) {                      // ①
  jmp_buf* _try_entry = sl_try_cur;
  return sl_v_add(...);
}

  return __self;
}

int main(int argc, char** argv) {
  p = Point(sl_int(3), sl_int(4));
  sl_v_print(sl_v_call_method(p, sl_str("sumSquare")));                      // ③
}
```

### ① 方法闭包被生成在构造函数体**内部**

`gCompileClass` 先拼构造函数（`header + "{"` … `return __self; }`），
方法闭包的代码被**追加在中间**，于是落进了构造函数体内。
C 不允许嵌套函数定义；而且第 ② 行在闭包定义之前就引用了它。

### ② 函数指针被当作 `SlValue` 传

`sl_v_mapSet(__self, sl_str("name"), sl_v_closure_Point_name)` 把一个**函数指针**
塞进只接受 `SlValue`（结构体）的位置。运行时没有「可调用值」这一变体。

### ③ 运行时缺 `sl_v_call_method`

`obj.m(args)` 被降级成 `sl_v_call_method(obj, "m", args...)`，
但 `sl_v_call_method` 在 `tools/clc/sl_runtime.h` 里**根本不存在**
（全仓库只有种子在引用它）。即使前两个问题修好，这里也只会得到一个链接错误。

### 继承 / super 另外的问题

- `extends` 只生成了一个 `SlValue Name_super(SlValue __self)`，**从不被任何地方调用**；
- 构造函数里那句 `SlValue __super = Super();` 造出的父实例**从未合并进 `__self`**，
  所以父类方法不会进入子类的方法表；
- `gCExpr` 里**没有 `super` 节点处理**（全种子搜 `super` 只有上面那一处），
  所以 `super(n)` / `super.m()` 无从降级。

---

## 5. 与 TS CLC（路径 C）的差异 —— 两套设计

| | 种子 CLC（`selfhost/clc/clc_cli_full.seed`） | TS CLC（`src/cli.ts`） |
|---|---|---|
| 实例表示 | `SlValue`（map），动态 | `typedef struct { …; Parent _super; }`，静态 |
| 构造 | `SlValue ClassName(params)` | `void sl_ClassName_new_into(Cls* self, ...)` |
| 方法 | 存进 map，靠 `sl_v_call_method` 动态分派（**未实现**） | 直接编成 `sl_ClassName_method(self, ...)` |
| 字段访问 | `sl_v_member(obj, "x")` 运行时查表 | `self->x` / `self->_super.x` 静态解析 |
| 继承 / super | **未实现** | 已实现（`analyzeClassDef` + `_super` + `sl_<Parent>_new_into`） |
| 状态 | 构造 + 字段可用 | 完整 |

**含义**：`class` 的 C 后端能力，取决于你用哪条路径。路径 C（`npm run verify:clc-ts`）的 class 是完整的；
自举链（路径 A/B，用的是种子 CLC）的 class 只有构造 + 字段。

---

## 6. 后续如果要补方法分派

种子用的是 **map 动态模型**，要补齐需要一个「可调用值」方案，大致三件事：

1. **运行时**：给 `SlValue` 加一个函数指针变体（如 `SL_FN`），并实现
   `sl_v_call_method(obj, name, n, args...)` —— 从 map 里取出该变体并调用。
2. **代码生成**：把每个方法编成一个统一签名的包装函数
   （如 `SlValue sl_v_meth_<Cls>_<m>(SlValue* args, int n)`），并把**实参个数**也传进
   `sl_v_call_method`（当前代码生成没有传个数，动态分派无从知道要取几个参数）。
3. **修正结构**：把方法闭包**移到构造函数之外**（顶层），并让方法表登记发生在定义之后。

继承与 `super` 则要额外决定：是继续沿用 map 模型（把父类方法表**浅拷贝进**子类表），
还是把 TS CLC 的 struct + `_super` 模型移植进种子（改动更大，但两路径可归一）。

**注意**：改动 `sl_runtime.h` **不影响自举不动点** —— 不动点比对的是编译器生成的 `.c` 文本，
而运行时头文件是被 `#include` 的同一份文件，不参与比对。改动 `gCompileClass` 的代码生成则会影响，
必须重跑 `npm run verify:clc-seed -- --chain 8` 确认不动点仍然成立。

---

## 7. 复现

```bash
# 只跑 class 组（会先用种子重建出 stage1，再逐条编译/运行/比对解释器）
npm run verify:clc-feature class

# 全部特性组（match / try / class）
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
