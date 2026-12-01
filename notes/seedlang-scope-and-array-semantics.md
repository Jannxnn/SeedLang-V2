# SeedLang 数组越界写修复与作用域改造评估（2026-11-23）

## 结论先行

1. **已修（两轮）**：数组越界/稀疏写现在三后端一致 —— 非负整数下标**扩展长度、
   空洞补 `null`**。第一轮改的是解释器（原「静默丢弃」），第二轮改的是 CLC 原生
   （原「只扩 cap 不改 len」，`print(len(a))` 骗人且越界读是堆上的未初始化值）。
2. **未改（有实测证据支撑）**：「函数内赋值顶层同名变量改为真局部」的改造被否决——
   临时实验证明 VM 路径下物理引擎直接失效（bodies=0、joints=0、S3 CHECK 1→0），
   且这正是项目历史上已踩过并修复过的静默错值坑。

## 一、数组越界写：三后端语义撕裂（已修）

实测同一段代码 `a = [1 2 3]` + `a[3] = 9`、`b = [1 2 3]` + `b[6] = 7`：

| 后端 | 修复前 | 现在 |
|---|---|---|
| 解释器 | `len=4, a[3]=9` / `len=7, b[4]=null` | 不变（基准语义） |
| VM | 同解释器 | 不变 |
| CLC（TS 编译器） | `len=3`，`a[3]` 读得到 9；`b[4]` 是**垃圾值**（实测 110 / 24488662283321344） | `len=4` / `len=7`，`print(a)` 给 `[1, 2, 3, null, null, 9]` |
| CLC（种子编译器 `clc_cli_full.seed`） | `len=3`，越界读 `null` | 完全一致（`6 9 null`） |

根因：`src/core/interpreter.ts` 的 `bindAssignmentValue` 里
`if (index >= 0 && index < object.value.length)`，越界时什么都不做；
VM 的 `ARRAY_SET` 直接 `o[k] = v` 走 JS 稀疏扩容；CLC 走 `sl_arr_ensure`（只扩 cap）。

修法：
- 解释器分支改为
```ts
const MAX_ARRAY_INDEX = 1000000;
if (index >= 0 && index < MAX_ARRAY_INDEX) {
  while (object.value.length < index) object.value.push({ type: 'null', value: null });
  object.value[index] = value;
}
```
上限与 VM 默认 `_maxArrayIndex` 一致，防 `a[1e9]=1` 撑爆内存。
负索引写入仍按既有语义忽略（只有读取支持负索引回溯），未改变。
- CLC 侧见下一节。

回归测试：`tests/unit/test-array-sparse-write.js`（9 项，解释器），
CLC 侧是 `tools/clc-feature-probe.js array` 的
`array-index-oob-write` / `array-index-oob-after-push`（原先 7/9，现在 9/9）。

## 一（续）、CLC 侧怎么修的（2026-11-23 第二轮）

三处改动，全部在 `tools/clc/sl_runtime.h` + `src/cli.ts` 的 ACAE 写剥离：

1. **扩 len 的两个助手**：`sl_arr_grow_to`（几何扩容）与 `sl_arr_extend_typed`
   （按当前编码把 len 拉到 i+1、空洞补 0）。上层 `sl_arr_extend_to` 在**有真实空洞**
   （`i > len`）时先 `sl_arr_upgrade(a, SL_ENC_MIXED)` 再补 `sl_null()` ——
   定长 int/float 编码没有 null 位型，只有 MIXED 能区分「写过 0」和「没写过」。
   紧邻追加（`i == len`）不升级，「边写边长」的循环仍是 I32。
2. **三个 setter 加越界分支**：`sl_arr_set_int` / `sl_arr_set_dbl` / `sl_arr_set`
   的守卫是 `(unsigned)i >= (unsigned)a->len`（一条比较同时挡负数），
   冷路径 `*_slow` 负责「按值域升级编码 → 扩 len → 存储」，与解释器同序。
   上限 `SL_MAX_ARRAY_INDEX = 1000000` 与解释器 / VM 对齐。
3. **读路径补边界检查**：`sl_arr_get` 的快路径变成
   `enc == I32 && (unsigned)i < len`；`sl_arr_get_slow` / `sl_arr_get_dbl` /
   `sl_arr_getval` 越界分别返回 `0` / `0.0` / `sl_null()`。
   改前 `[1 2 3]` 读 `a[10]` 是**堆越界读**（实测 83、24488662283321344 这种值）。
   整数上下文给 0 是既有裁决（解释器给 `null`，`sl_to_int(null)` 就是 0）。

**ACAE 快路径的坑**：上一轮刚把「循环体里 `x[i] = v`」剥成裸写 `_sl_r_x[i] = v`，
绕过 setter 就等于绕过 len 维护。所以 `acaeRewriteSlArrSetIntForArray` 生成的语句
改成带守卫的两分支：

```c
{ long long _oi_x = (long long)(idx);
  if ((unsigned long long)_oi_x < (unsigned long long)sl_x->len) _sl_r_x[_oi_x] = v;
  else { sl_arr_extend_i32(sl_x, _oi_x); _sl_r_x = sl_x->i32;
         if (…仍在界内…) _sl_r_x[_oi_x] = v; } }
```

冷路径**只扩 I32 的 len、不换编码**（`sl_arr_extend_i32` / `sl_arr_set_i64_at`）：
编码一变，循环外缓存的 `int*` 就悬垂（union 指针改指 `data`），而快路径的前提
在循环中途没法重新协商。代价是「ACAE 剥过的循环里做稀疏写」空洞是 0 而不是 null
——纯稀疏写的循环通常没有同数组读，本来就不会被剥，已知边界写在这里。

**性能**（同一份 seed、同一组 flag）：
- 粒子 N=3000：每帧 6.18~6.36ms（改前 6.72ms），ACAE 开/关 2.45x（改前 1.79x）。
  比值的另一半来自对照组变慢：非 ACAE 的 `sl_arr_get` 多了 len 检查，
  该循环 12.04 → 15.42ms（+28%）。热路径（ACAE 剥过的）不受影响。
- 诚实基准：平均 0.96x（改前 0.95x），array 0.93x（改前 0.91x），在噪声内。

**门禁**：`clc-feature-probe` 全组 56/56（array 组 7/9 → 9/9）、
test-suite 全绿、`diff-engines --clc` 295 match / 8 gui-skip / **0 分歧**、
`clc-seed-bootstrap` 13/13、codegen 快照 **344/344 变化**（运行时头文件被内联进
每份生成 C，全量 DIFF 属预期，见下）。

**快照基线**（2026-11-23 那轮）：DIFF 不是 codegen 漂移，而是 `sl_runtime.h`
内容进了每份 `.c`；按项目约定「大批量 DIFF 需要用户定」，确认后刷新。

**本轮已修：容器/元素的打印口径（与解释器逐字一致）**

原来的三条分歧（`print(a[3])` 空洞给 `0`、浮点数组 `[1.500000]`、字符串数组带引号
`["x", "y"]`）根因是同一个：print 复用了 **JSON 序列化器**
（`sl_json_stringify_*`，字符串必须带引号、浮点 `%.6f`）。

顺带还发现两条同类分歧，一并修了：
- `print([true false])` 给 `[1, 0]`（布尔在 C 侧只是 U8/I32，没有 tag）；
- `print(d[1])`（`d = [1 "x"]`）给 `0`（MIXED 数组里的字符串被当整数读）。

修法：运行时新增一组**只服务打印**的格式化函数（`sl_display_str` /
`sl_display_arr` / `sl_display_map`），规则抄解释器的 `stringify`：
字符串裸写、浮点 `%.10g`、布尔 `true/false`、空洞 `null`、映射 `{k: v}`。
`jsonStringify()` 仍走原来的 JSON 序列化器（真 JSON，未改）。
打印数组元素（`print(a[i])`）改走 `sl_arr_getval` + 运行时 tag，静态类型
没有 null 位型也不再丢信息；整个布尔数组由 codegen 传静态元素类型
（`sl_display_arr(a, 1)`）才能打回 `true/false`。

仍存在的小分歧：
- `jsonStringify(<容器>)`：CLC 带空格（`[1, 2]`、`{"k": "v"}`）且浮点 `%.6f`，
  解释器是紧凑 JSON（`[1,2]`、`{"k":"v"}`、`[1.5]`）。属序列化器，不在打印口径内。
- 负下标读：解释器回溯（`a[-1]` 取末元素），CLC/VM 都给 `null`。
  要修得同时处理 ACAE 的裸指针读，属独立议题。
- VM 打印带洞数组是 `[1, 2, 3, , , 9]`（JS 稀疏数组 join），解释器/CLC 是 `null`。

## 二、作用域改造评估：为什么不能把顶层全局改真局部

用户选了「改成真局部」，但实测证据表明这个方向会直接破坏现有程序。

### 历史前车之鉴

`src/runtime/vm/compiler.js:2261-2269` 的注释完整记录了同一类坑：
> 原来有「同名自增模式就当局部临时量」的捷径，`sum = 0 ... sum = sum + x` → 局部。
> 它把模块级全局误判成函数局部。实测 physics2d：`collideBoxBox` 里
> `satNX = 0.0` + `satNX = 0.0 - satNX` 触发捷径，satNX/satNY 变成局部槽位，
> 而 `satTest` 写的是全局 —— SAT 法向退回 (0,0)，盒子互相穿透、不下落也不接触。
> 静默错值，性能让位于语义，这条捷径已删除。

现在的 `shouldTreatAsLocalAssign` 在 `hasVisibleGlobal(name)` 时返回 false（保持写穿）。
改成 true 就是上述捷径的超集——命中**所有**顶层全局。

### 本次临时实验（已还原）

把 `return false` 临时改成 `return true`，跑 `physics2d_demo.seed`：

- **VM 路径**：`[S2] bodies=0 contacts=0`、`[S3] len_error=36000 joints=0`、`CHECK S3` 从 1 变 0
  —— 状态数组全部变成函数局部，跨函数共享失效，引擎直接失效。
- **CLC 路径**：表面正常（CLC 有自己的符号分析，本次只改了 VM 编译器），
  说明即使只改一个后端也会造成新的三后端分裂。

实验改动已用备份精确还原（grep 确认无残留）。

### 为什么顶层全局这么多

真实语料里反复跨函数共享的顶层名：`gX0/gY0/gZ1`、`camx/camy/camz`、
`SPP/MAXD/BIG`、`gSph/gNS/gLe` 等（光追与物理引擎的状态）。
一律局部化会静默给出错误结果，而编译器无法检测——比编译失败更危险。

### 建议

保持现状。若确实想降低误伤，可选「加编译期警告」（检测函数内写顶层同名变量时告警，
不阻断执行），但会波及大量现有代码产生噪音，需另行评估。

## 三、四个坑的最终定性

| 坑 | 性质 | 处置 |
|---|---|---|
| 空数组索引赋值变 null | 语言缺陷（三后端撕裂） | **已修**：解释器 + CLC 都已对齐「扩 len、空洞 null」 |
| 顶层变量被函数同名赋值写穿 | 语言设计，三后端一致 | 不改，有实测破坏证据 |
| 建约束读到未 push 的点 | 程序逻辑错误 | 不是语言问题，两遍建表解决 |
| Verlet 能量累积爆炸 | 数值算法稳定性 | 不是语言问题，限幅/调参解决 |

## 复现

```bash
cd G:/Seed
node tests/unit/test-array-sparse-write.js       # 解释器侧 9 项
node tests/unit/test-clc-array-grow.js           # CLC 侧 6 项（len/空洞/负下标/越界读）
node tests/unit/test-clc-print-format.js         # 打印口径 3 项（容器/元素/JSON 不受影响）
node tools/clc-feature-probe.js array            # CLC 侧（种子编译器）9/9

cat > /tmp/oob.seed <<'EOF'
a = [1 2 3]
a[3] = 9
print(len(a))
print(a[3])
b = [1 2 3]
b[6] = 7
print(len(b))
print(b)
EOF
node dist/cli.js /tmp/oob.seed                   # 解释器：4 9 7 [1, 2, 3, null, null, 7]
node dist/cli.js /tmp/oob.seed --vm
node dist/cli.js /tmp/oob.seed --compile-c --run # CLC：与解释器逐行相同
```

## 验证（2026-11-24 这一轮）

| 门禁 | 结果 |
|---|---|
| 测试套件 | **1763 通过 / 0 失败**（新增 `CLC Print Format` 3 项） |
| 三引擎差分 | 295 match / 8 gui-skip / **0 分歧** |
| 自举 `clc-seed-bootstrap` | **13/13** |
| 代码生成快照 | 344/344 变化（`sl_runtime.h` 内联进每份 C，语料无打印容器的用例）→ `--write` → **344/344 一致** |
| 粒子 N=3000 | full **6.86ms/帧**（改前 6.2~6.7ms，同量级） |


---

# 第二轮：负索引 / JSON 口径 / 布尔装箱 / 类构造链（2026-11-24）

## 结论先行

上一轮末尾列的「仍然存在」四项，这轮全部修完，外加一个自己发现的**安全隐患**。

| # | 问题 | 修前 | 修后 |
|---|---|---|---|
| 1 | **ACAE 剥过的循环裸读越界**（安全隐患） | `while i<3 { v = a[i-1] }`：`i=0` 读 `_sl_r_a[-1]`（**堆外**），解释器 80 / CLC 30 | 含算术的下标走守卫 → **80**，与解释器一致 |
| 2 | 负索引读 | 解释器 `a[-1]`=末元素；VM/CLC 一律 `null` | 三后端一致（含字符串 `s[-1]`） |
| 3 | `jsonStringify(<容器>)` | CLC `[1, 2, 3]` / `{"k": "v"}` / `[1.500000]` / `[1,0]` | `[1,2,3]` / `{"k":"v"}` / `[1.5]` / `[true,false]` |
| 4 | VM 打印带洞数组 | `[1, 2, 3, , , 9]`（JS 稀疏 join） | `[1, 2, 3, null, null, 9]` |
| 5 | 类构造链 `P(1,"x").dump()` | 生成的 C 编不过（`makes integer from pointer`） | 正常，输出与解释器逐行相同 |

## 一、ACAE 裸读越界（本轮唯一的安全问题）

上一轮给 ACAE 的**写**加了守卫（`sl_arr_extend_i32`），**读没加**：

```seed
a = [10 20 30 40 50]
i = 0
sum = 0
while i < 3 { v = a[i - 1]; sum = sum + v; i = i + 1 }
print(sum)          // 解释器 80（a[-1] 回溯到 a[4]）；CLC 30（a[-1] 读到 0）
```

生成物是 `_si_v = _sl_r_a[_si_i - 1];` —— 裸读，`i=0` 时是 `a[-1]`，堆外。

**修法不是无条件加守卫，而是按下标形态分流**（`src/cli.ts` 的 `acaeRewriteSlArrGetForArray`）：

- **纯循环变量**下标（`a[i]` / `a[_si_j]`）→ 保持裸读；
- **含算术/函数**的下标（`a[i-1]` / `a[i+1]` / `a[f(i)]`）→ `sl_arr_get_i32_at(_sl_r_a, _sl_n_a, i)`。

理由与代价（实测，N=3000 粒子碰撞 = 4.5M 对 × 7 次读）：

| 方案 | 每帧 | 说明 |
|---|---|---|
| 全裸读（改前） | **6.2~6.9ms** | 有越界风险 |
| 全守卫 + 每次读 `sl_x->len` | **11.65ms** | 每轮两次额外 load（全局指针 + 字段） |
| 全守卫 + 循环外缓存 `_sl_n_x` | **9.62ms** | 5 数组 × (ptr+len) = 10 个活跃值，寄存器溢出 |
| **纯变量裸读 + 算术守卫 + 缓存 len** | **6.93ms** | 与改前同量级（噪声内） |

结论：O(n²) 热循环里「每轮多一次比较」乘 3100 万次就是 2~3ms，**守卫不能无条件铺**。
纯变量下标的越界属于「循环条件本身写错」的程序 bug，不是这里的语义缺口。
`SEED_CLC_ACAE_GUARD=all` 可强制全守卫（排查用），`=0` 全裸读（只用于测量）。

## 二、负索引回溯

解释器 `evaluateMember` 里是 `effectiveIndex = index < 0 ? len + index : index`，
归一化后仍越界给 `null`。VM/CLC 此前一律 `null`（VM 的四处 ARRAY_GET：`execute_op_inline`
/ `run_from_ip` / `run_fast` 的内联快路径 + `run_full`）。

修法：

- **CLC**（`tools/clc/sl_runtime.h`）：`sl_arr_get_slow` / `sl_arr_get_dbl` / `sl_arr_getval` /
  `sl_arr_get_i64_checked` / `sl_arr_get_i64_raw` 全部在守卫前加 `if (i < 0) i += a->len;`；
  字符串的 `sl_str_charAt` / `sl_codePointAt` 同理。
- **VM**：四处 `ARRAY_GET` 的 `Array.isArray(arr) || typeof arr === 'string'` 分支里
  `let _ni = idx; if (_ni < 0) _ni += arr.length;`（只有负数会走到这个分支，热路径零成本）。

**写入仍忽略负下标**（不回溯）—— 解释器 `bindAssignmentValue` 只在 `index >= 0` 时写，
三后端本来就一致，这轮没动。

## 三、jsonStringify 的 JSON 口径

根因三条，全在运行时：

1. **空格**：`sl_json_stringify_map` 的 `', '` / `': '`、`sl_json_stringify_array` 的 `', '`
   → 改成紧凑（解释器直接调 JS `JSON.stringify`，没有空格）。
2. **浮点**：`%.6f` → `sl_json_format_dbl`：从 1 位有效数字往上试到 `strtod` 回读逐位相等
   （ECMAScript 的「最短且可往返」判据），再把 C 的 `e-07` / `e+00` 去前导零。
   实测 `1.5` / `0.1` / `2.5` / `1/3`（`0.3333333333333333`）全对。
   已知未覆盖：`|v| ∈ [1e16, 1e21)` 的巨大整数（JS 用 21 位定点、C 用科学计数法）。
3. **布尔**：`true` 在数组字面量里被装箱成 `SL_BOX_INT(1)`（`src/cli.ts` 数组字面量分支
   缺 bool 判断）→ 改 `SL_BOX_BOOL`。纯 bool 数组本来就已走 MIXED（`allInt` 不收 bool），
   编码不变；混合数组（`[1.5 "x" true]`）也一起修好了。
   顺带给 `jsonStringify(<bool 数组>)` 加了 `sl_json_stringify_arr_b(arr, boolElems)`。

`print` 的 `sl_display_*` 不受影响（上一轮已经与 JSON 序列化器分开）。

## 四、VM 打印带洞数组

`vmStr`（`src/runtime/vm/pattern_match_ops.js`）用 `v.map(x => vmStr(vm, x)).join(', ')` ——
JS 的 `map` **跳过**稀疏空洞、`join` 把空洞当空串。改成按下标遍历、`undefined` 归一成 `null`。

## 五、类构造链

`P(1, "x").dump()` 的 AST：外层 `Call` 的 callee 是 `Member(.dump)`，
`inferClassParamTypesFromExpr` 拿到 `calleeName = ''` 就跳过了 —— **内层构造调用完全没扫到**，
`P_init` 的第二个形参停在 `long long`，生成 `sl_P_new(1, "x")` → gcc 报
`passing argument 2 makes integer from pointer without a cast`。

修法：Call 分支补一句 `if (expr.callee) inferClassParamTypesFromExpr(expr.callee);`
（Member 分支会继续递归它的 object）。

### 已知限制（本轮未修）

**同一个类被不同类型构造**时 CLC 仍会生成编不过的 C：

```seed
P(1, "x").dump()      // 第一个调用点把 a 定成 long long、b 定成 char*
P("y", 2).dump()      // 第二个调用点反向 —— 必然有一边编不过
```

CLC 是静态类型，字段只能有一个类型。要支持得把冲突字段升级成 `SlValue` 动态装箱，
牵连字段声明、读取路径与全部调用点，属独立议题（风险高于本轮收益）。

## 复现

```bash
cd G:/Seed
node tests/unit/test-clc-index-and-chain.js      # 负索引三后端 + 类构造链（6 项）
node tests/unit/test-clc-json-format.js          # JSON 口径 + 布尔 + VM 带洞（6 项）
node tests/unit/test-clc-array-grow.js           # 上一轮的数组扩展语义（6 项）
node tests/unit/test-clc-print-format.js         # 上一轮的打印口径（3 项）

# 负索引
printf 'a = [1 2 3]\nprint(a[-1])\nprint(a[-4])\ns = "abcd"\nprint(s[-1])\n' > /tmp/neg.seed
node dist/cli.js /tmp/neg.seed
node dist/cli.js /tmp/neg.seed --vm
node dist/cli.js /tmp/neg.seed --compile-c --run

# ACAE 读守卫（A/B）
node bench/experiments/particle-split.js --n 3000 --frames 240 --flen 60 --rounds 3
SEED_CLC_ACAE_GUARD=all node bench/experiments/particle-split.js --n 3000 --frames 240 --flen 60 --rounds 3
```

## 验证（本轮结果）

| 门禁 | 结果 |
|---|---|
| 测试套件 | **1775 通过 / 0 失败**（新增 `CLC JSON Format` 6 项、`CLC Negative Index & Class Chain` 6 项） |
| 三引擎差分 | **295 match / 8 gui-skip / 0 分歧**（`--jobs 4`；并发 8 时出现过 4 timeout + 1 divergent，逐项单跑全部 match，是 gcc 争抢 + 安全软件扫描 exe 的噪声） |
| 自举 `clc-seed-bootstrap` | **13/13** |
| 特性探针（种子编译器） | **56/56** |
| 代码生成快照 | 344/344 变化（`sl_runtime.h` 内联）→ 抽样确认差异**全部止于 header 内**（`int main` 之后逐字节相同）→ `--write` → **344/344 一致** |
| 粒子 N=3000 | full **6.92ms/帧**、碰撞 **4.85ms**（改前 6.2~6.9ms / 4.22ms，同量级） |

**并发跑差分的坑**：`diff-engines.js` 默认 `--jobs 8`，8 个 gcc 同时编译 + 立刻执行 exe，
在这台机器上会被安全软件（`dgprotect`）扫描拖到 15s 超时，甚至把运行阶段判成 `stage=run` 失败
（看起来像分歧，单跑却正常）。以后判定"有没有分歧"先看单跑结果，别直接采信并发汇总。
