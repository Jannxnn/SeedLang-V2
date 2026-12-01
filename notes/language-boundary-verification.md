# SeedLang 语言边界实测核验（2026-11-30）

## 结论先行

三后端（AST 解释器 / 字节码 VM / CLC C 后端）在 332 个语料上的差分门禁结果：**304 match、24 gui-skip、2 unsupported、2 timeout，divergent / build-fail / compile-fail 均为 0**。CLC 与解释器在共同子集上语义一致，这不是文档自述而是实测。

同时发现一处**门禁自身的过时清单**：`tools/diff-engines.js:225-235` 硬编码了「解释器缺失内置」（pop/shift/sum/format/isMap/matmul/replaceAll…），但实测这些名字在解释器侧既能查到也能调用，输出正确（pop→3、shift→1、sum→6、format→x=5、isMap→false、matmul→[[7,10],[15,22]]、replaceAll→bbb）。这份清单会把真回归误判成「预期内差异」，建议清理或改为动态探针。

## 实测证据

### 1. 三后端差分门禁（权威结论）

命令：`npm run diff:engines:clc -- --jobs 4`（耗时 16m42s，逐用例 gcc 编译）

```
304  clc:match         两边 stdout 与退出码一致
 24  clc:gui-skip      用了 win32.*，需窗口消息循环，不参与比对
  2  clc:unsupported   命中 import/coro/async/await/yield 等已知缺口
  2  clc:timeout       examples/nn/autograd.seed, examples/nn/digit_nn.seed
  0  clc:divergent     两边都跑通但输出不同
  0  clc:build-fail    生成 C 编不过
  0  clc:compile-fail  CLC 拒绝编译
```

### 2. CLC 特性探针（`node tools/clc-feature-probe.js`）

分组：match / try / class / array / logic / import。抽样结果（compiled 与 interp 一致，verdict=YES）：

- try 组 8/8：基本捕获、无 throw、函数内 return、传播、throw 数字、嵌套、循环内、未捕获错误
- class 组 12/12：构造、字段、方法调用、多实例、方法参数、方法互调、extends 继承、super 构造、super 方法、继承 init、三层继承、三层 super、override+super
- array 组 6/6：索引写、循环内索引写、混合类型、map 成员写、双键 map 写、len(map) 报错对齐

### 3. 能力边界矩阵（实测探针 scratch/boundary-probe/）

| 能力 | 解释器 | VM | CLC |
|---|---|---|---|
| print / 算术 | OK | OK | OK |
| match 范围 / 守卫 | OK | OK | OK |
| 稀疏数组写 a[5]=7 | OK（len=6, a[5]=7） | OK | OK |
| 浮点 / pow(2,0.5) | OK | OK | OK |
| 文件 IO readFile/writeFile | OK | **ERR**（VM 有意沙箱，无文件 IO） | OK |
| 未定义变量 | 明确报错 | 明确报错 | 编译期检查 |
| 除零 | 明确抛错 | 明确抛错 | 对齐 |
| cap() 无 handler | 明确报「没有能力处理器」 | ERR | 无此语言级内置 |
| win32.* / gpu.* | 无 | 无 | **仅 CLC 有**（24 个 GUI 语料因此 skip） |
| `import math`（内置命名模块） | OK（2026-11-30 补） | OK | OK（2026-11-30 补） |
| `for v in coro`（协程迭代） | OK（按需 resume，2026-11-30 补） | OK（**预展开**；无限协程 + break 会 `Invalid array length`） | OK（按需 resume，2026-11-30 补） |
| async / await | OK | 部分 | OK（同步降级） |
| 矩阵 matmul 等 | OK（实测可用，门禁清单却说缺） | OK | OK |
| 正则 regexMatch | OK | **ERR**（内置集差异） | 需查 |

## 已知边界（与文档一致的真实限制）

1. **VM 无文件 IO**：有意沙箱边界，不是缺陷。
2. **CLC 的协程依赖 Windows Fiber**：非 Windows 目标首次创建会报错 exit(1)。`async` 走同步降级；内置命名模块 import 只放行 `math`（2026-11-30）。

**2026-11-30 更正**：本节原写"CLC 不支持 import / coro / async / await / yield"，实测三处有误 ——
`async/await` 三端都能跑（CLC 是同步降级），`coro` 三端都能用 `coroutine.resume` 推进，
`import math` 原本是 **VM 独有**（解释器报 `Module not found`、CLC 报 `Import error`），已补齐。
3. **win32.* / gpu.* 只在 CLC**：解释器/VM 无此命名空间，GUI 语料不参与差分。
4. **match 高级模式**：范围/或/守卫三后端都可用；解构/类型模式/标识符绑定仅解释器，CLC 未实现（README 已写清）。
5. **并行 parallel 模块**：只在 VM 侧，解释器默认路径无 `parallel.seed`。
6. **两个 NN 用例超时**：autograd / digit_nn 在 CLC 路径超时（T/O），非语义错误。

## 已修复：门禁分类器的"洗白"漏洞（2026-11-30）

**问题**：`tools/diff-engines.js` 的 `classifyClc()` 旧判据是「源码里出现 `pop/sum/matmul` 等内置名 + 解释器失败」就归类为 `clc:interp-builtin-gap`（预期内）。但清单里的 26 个名字实测已全部存在——解释器若因**别的原因**失败，也会被洗白成"预期内差异"，真回归被漏报。这是分类器最危险的失效模式。

**修复**：判据改为校验解释器**真实错误**——必须报 `Undefined variable: <名字>` 且名字在候选清单里，才算已知缺口；否则落回 `clc:divergent`。用现成的 `undefinedNames()` 提取错误里的名字。清单保留但加过时警告注释（仍供单测夹具与未来真缺口使用），并注明真实缺口应跑 `node tools/probe-interp-builtins.js`。

**为什么没做内联动态探针**：`probe-interp-builtins.js` 要 spawn 103 次 CLI，而 `classify` 是同步函数，内联得用 `execFileSync` 阻塞每次 diff（本身 16 分钟）。改判据更小、零开销，且从根上堵住洗白。

**验证**：
- `node tests/unit/test-diff-classifier.js` → **23/23 通过**（原有 21 + 新增 2）
- 新增回归用例：①源码含 `sum` 但解释器报 "Wrong number of arguments to sum" → 必须 divergent（防洗白）；②真报 `Undefined variable: pop` → 仍识别为 interp-builtin-gap（防漏识别）
- `node tools/diff-engines.js --clc --limit 20` 真实门禁 → 20/20 clc:match，零分歧

**改动文件**：`tools/diff-engines.js`、`tests/unit/test-diff-classifier.js`（各改 1 处逻辑 + 注释/用例）。备份见 `notes/diff-engines.before-dynamic-probe-20261130.js`、`notes/test-diff-classifier.before-dynamic-20261130.js`。

## 已修复：coro 迭代与 import math（2026-11-30）

按本报告的能力矩阵补了两处真缺口，三端已对齐：

- `for v in coro`：解释器（`resumeCoroutineStep` + 三处 for-in）、CLC（按需 resume 生成）已支持；VM 原本就支持（预展开）。
- `import math`：解释器（`getBuiltinModule`）、CLC（`CLC_BUILTIN_MODULES` + `math.pi/e` 折成字面量）已支持；VM 原本就支持。
- 门禁 `CLC_UNSUPPORTED` 的 `import <标识符>` 一刀切判据收窄为按模块名判断（`math` 放行、`http` 仍跳过）。

**验证**：`npm test` 1824/1824、`clc-feature-probe` 56/56、`diff-engines --clc --limit 30` 30/30、`clc-seed-bootstrap` 13/13。
**已知差异**：VM 的协程迭代是预展开，无限协程 + break 会 `Invalid array length`，未修。
**详细改动与回滚**：见 [coro-import-alignment.md](coro-import-alignment.md)。

## 复现

```bash
cd G:/Seed
npm run diff:engines:clc -- --jobs 4      # 三后端全量差分（~17 分钟）
node tools/clc-feature-probe.js            # CLC 特性探针
node tools/probe-interp-builtins.js        # 内置名探针（103 项，缺失 0）
```

## 回滚 / 清理

本次只新增探针语料 `scratch/boundary-probe/*.seed`（12 个小文件）与本记录，未改任何核心代码；`scratch/boundary-probe/t.txt` 是文件 IO 探针产物。删除即回滚。
