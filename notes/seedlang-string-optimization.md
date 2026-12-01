# SeedLang 字符串性能优化：StringBuilder 正则回溯 bug

日期：2026-11-23

## 结论先行

CLC 路径的字符串拼接（如 `s = s + "x"` 循环）此前比手写 C 慢 2.9~3.3x。
根因**不是**没有优化，而是已有的 StringBuilder 优化被一个正则回溯 bug 完全挡住——
338 个快照文件里 0 个用上过。修正一行正则后，10 万次拼接基准 **470ms → 79ms（6x）**，
输出不变，三后端语义一致，全量测试与自举验收全绿。

## 证据链

### 1. 瓶颈定位（微基准 scratch/strbench.c）

| 实现 | 10万次拼接耗时 |
|---|---|
| `sl_strcat_inplace` 现状（每次 `strlen(a)`） | 0.382 s |
| 调用方缓存长度（不 strlen） | 0.004 s |
| SDS 头存长度 | <0.0001 s |
| 手写 C 基线 | <0.0001 s |

`sl_strcat_inplace` 每次都 `strlen(a)` 从头扫，循环 N 次就是 O(N²) 字符扫描。
运行时里字符串**没有引用计数**（`sl_release_str` 直接 `free`），所以慢与 GC 无关。

### 2. 关键发现：优化存在但从未生效

`src/cli.ts` 的 while codegen（约 17116 行）有 StringBuilder 路径：识别
`sl_X = sl_strcat_inplace(...)` 循环，改写成 `SlStrBuf` + 预分配 + 长度缓存，
典型生成 `sl_s.data[sl_s.len++] = 'a'`，完全消除 strlen。

但 `tools/clc-snapshot-baseline.json` 的 338 个文件里含 `_sb_` / `sl_sb_append` 的是 **0 个**。

### 3. 根因：正则回溯使守卫永远误判

`sbVarReassigned` 守卫（挡住 `seg = ""` 这类整体重赋值，避免 `_sb_.len` 不同步）：

```js
// 原写法（有 bug）
new RegExp(`\\bsl_${v}\\s*=\\s*(?!sl_strcat_inplace)`).test(bodyCode)
```

`\\s*` 在 `=` 后可以回溯到 0 个空格。对 `sl_s = sl_strcat_inplace(...)`，
引擎在 `=` 之后、空格之前的位置停下，下一字符是空格而非 `sl_strcat_inplace`，
否定前瞻**误判通过** → 把 append 当成重赋值 → 放弃优化。
因为几乎所有字符串循环都有 append，`sbVarReassigned` 恒为 true。

诊断方法（临时在 dist/cli.js 加 stderr 输出，已还原）：
```
[SBDIAG] match=s varType=char*
[SBDIAG] ENTER strBufVars=s forced=null nested=false
[SBDIAG] REASSIGNED=true for s   ← 卡在这里
```

### 4. 修法（src/cli.ts 一行）

```js
// 把空格挪进否定前瞻，堵住回溯
new RegExp(`\\bsl_${v}\\s*=(?!\\s*sl_strcat_inplace)`).test(bodyCode)
```

语义验证（6 个用例全过）：放行 `s = s + x` / 无空格 append / `_fr` 版本，
仍挡住 `seg = ""` / `q = substring(...)` / 字面量赋值（后者正是注释里
记录的静默错值场景，保护必须保留）。

## 修复后生成代码示例

`bench/seedlang/bench_string.seed` 生成 C 的关键段：

```c
{ SlStrBuf _sb_s = sl_sb_new(sl_s);
  sl_sb_ensure(&_sb_s, 100000 + _sb_s.len + 1);
  long long _wl_i = sl_i;
  while (_wl_i < 100000) {
    _sb_s.data[_sb_s.len++] = 'a';
    _wl_i++;
  }
  _sb_s.data[_sb_s.len] = '\0';
  sl_s = sl_sb_to_str(&_sb_s);
}
```

## 验证结果（全部独占跑，避免并发假失败）

| 项目 | 结果 |
|---|---|
| 端到端性能（5 次中位数） | 朴素 470ms / 运行时单槽缓存 83ms / StringBuilder 79ms |
| 正确性用例（多变量交替拼接 + 循环内 str() 转换） | 优化版与原版输出一致 `ab13cd24 / 01234` |
| CLC 全量差分 `diff-engines --clc` | 295 match / 8 gui-skip / **0 divergent** |
| 全量测试 `tests/test-suite.js` | **1750/1750** |
| 自举验收 `clc-seed-bootstrap.js` | **13/13 stdout 一致** |
| CLC 快照 | 初 8 changed（用户确认后 `--write`），写后 338/338 unchanged |

三个曾出现假失败的套件（VM Free-Variable Scope / Closure / Architecture）
单独重跑全绿（27/27、13/13、251/251）——原因是三任务并发跑导致资源竞争，
不是代码回归。**教训：重验证不要并发跑多个重套件。**

## 被否决的替代方案

在运行时 `sl_runtime.h` 给 `sl_strcat_inplace` 加单槽指针+长度缓存（83ms，5.6x）：
有效且正确性边界已验证，但要改运行时、且是"补丁式"规避；StringBuilder 是既有
正统路径，修它零运行时改动、收益更大（79ms），故未采用。

## 可复用经验

1. **正则里 `(?!...)` 前面若有可回溯的 `\\s*`/`.*`，否定前瞻会被回溯绕过**。
   修法是把可变部分移进前瞻内部（`(?!\\s*literal)`），或用 `[ \\t]+` 等不可空匹配。
2. "优化代码存在但从未生效"是可检测的信号：**在快照基线里搜生成物的特征串**
   （这里搜 `_sb_` 得到 0），比读代码推断更可靠。
3. 编译期优化 bug 的守卫不能随便放开——注释里常记录着它防过的静默错值案例，
   要写正反两组用例确认"放行该放行的、仍挡住该挡的"。
4. 大验证并发跑会产生假失败，失败项单独重跑确认后再定性。

## 改动文件

- `src/cli.ts`：修正 `sbVarReassigned` 正则（约 17133 行），附根因注释
- `tools/clc-snapshot-baseline.json`：刷新基线（8 changed → 338 unchanged）
- `scratch/strbench.c`：字符串拼接微基准（只读实验）
- `scratch/strbuf_correctness.seed`：正确性边界用例
- 备份：`/tmp/cli.ts.bak_strbuf`（改前源码）、`/tmp/cli.js.bak_strbuf*`（改前 dist）

零运行时（sl_runtime.h）改动、零测试源码改动。

---

## 第二轮追查（2026-11-23）：还有两处能追，已强化

第一轮修好"正则误判"后，继续扫 StringBuilder 的覆盖面与正确性，又抓到两个真实缺口。

### 1. `for i in range(n)` 完全没走 StringBuilder

- 复现 `scratch/sb_for_probe.seed`：100000 次 `s = s + "a"`，生成的 C 仍是
  `sl_s = sl_strcat_inplace(sl_s, "a")`，耗时约 **536ms**（用不可达 `s = ""` 分支
  关掉优化构造的公平基线 `scratch/sb_for_naive.seed` 实测 536/566/668ms）。
- 根因：优化只挂在 `case 'While'` 的代码生成里；`for i in range(n)` 走 ForIn 的
  range 快路径，从来没有调用过这段逻辑。
- 修法：把 while 内联的 StringBuilder 段抽成 `genStringBuilderLoop({header, bodyCode, ...})`，
  while 与 for-in-range 的兜底生成都调用它。range 的常量上下界直接换来预分配长度。
- 效果：同样 100000 次拼接 **约 93ms**（3 次 94/93/257ms，首轮含冷启动），**约 5.8x**。
  生成代码：
  ```c
  { SlStrBuf _sb_s = sl_sb_new(sl_s); sl_sb_ensure(&_sb_s, 100000 + _sb_s.len + 1);
    for (long long sl_i = 0; sl_i < 100000; sl_i++) {
      _sb_s.data[_sb_s.len++] = 'a';;
    }
    _sb_s.data[_sb_s.len] = '\0';
    sl_s = sl_sb_to_str(&_sb_s); }
  ```

### 2. 非字面量 RHS 被求值两次（副作用翻倍，静默错值）

- 修好正则后这条老隐患才真正咬人：原生成
  `sl_sb_append(&_sb_s, sl_nextChar(), (int)strlen(sl_nextChar()))`，
  函数调用型实参被写两遍。
- 复现 `scratch/sb_sideeffect_probe.seed`（数组计数 + 返回 `"x"` 的函数）：
  解释器 / VM 都输出 `xxx / 3`，CLC 原生输出 `xxx / 6`。
- 修法：生成 `{ char* _sb_arg_<v>_<n> = <rhs>; sl_sb_append(..., _sb_arg_<v>_<n>, strlen(...)); }`，
  临时名带自增序号避免同一循环多次 append 撞名。`_fr` 版本原有的 free 语义不变。
- 这是**正确性修复**，比性能收益更重要：第一轮把优化"放出来"的同时也把这条
  潜在缺陷放了出来，必须一起收口。

### 本轮改动文件

- `src/cli.ts`：抽取 `genStringBuilderLoop`（约 15311 行），while 改为调用它；
  for-in range 兜底生成调用它；RHS 临时变量化。备份 `/tmp/cli.ts.bak_strbuf2`。
- `tools/clc-snapshot-baseline.json`：6 个文件的生成 C 新增 StringBuilder，用户确认后刷新；
  写后 338/338 unchanged。
- 新增探针：`scratch/sb_for_probe.seed`、`scratch/sb_for_naive.seed`（公平基线）、
  `scratch/sb_sideeffect_probe.seed`、`scratch/strbuf2_correctness.seed`。

### 验证（独占跑）

| 项目 | 结果 |
|---|---|
| `diff-engines --clc` | 286 match + 9 timeout + 8 gui-skip；9 个 timeout 独占重跑 **全部 match**，等效 295 match / 0 divergent |
| 正确性用例（for-range 多变量 / substring / str() / 副作用 / 旧 guard） | 解释器 = VM = CLC 原生：`xxx / 3 / 012 / ab / cd` |
| `tests/test-suite.js` | 第二次独占重跑 **1750/1750**（第一次并发跑出现 15 个假失败，逐个重跑与再次全量均全绿） |
| `clc-seed-bootstrap.js` | **13/13** stdout 一致 |
| CLC 快照 | 6 changed → 确认刷新 → **338/338 unchanged** |

### 仍未追的边界（如实记录）

- 嵌套循环仍主动放弃 StringBuilder（`clcWhileBodyContainsNestedLoop` 守卫）——
  内外层同时 append 同一变量时写回作用域会打架，属于结构性改造，本轮未动。
- 非 `_fr` 的表达式 RHS 若是新分配字符串，仍按原语义不 free（可能有泄漏）；
   ownership 判定要改代码生成契约，风险大于收益，本轮未动。
- 循环体内若读取正在 append 的字符串（如 `print(s)`），单字符快路径在写回前不逐次补 NUL；
  未在本轮语料中命中，列为待观察。
