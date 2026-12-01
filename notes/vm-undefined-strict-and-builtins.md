# VM 未定义名修复与内置补齐（2026-11-23）

## 结论

VM 的两条已知差异中，`--vm` 对未定义名静默返回 `null` 已修复（编译期报错）；
内置集窄的问题补齐了 5 个纯计算内置；文件 IO 保持有意沙箱边界不变。

全量测试：改动前 1716 通过 / 5 失败，改动后 **1726 通过 / 5 失败**，
失败项都还是基线的 `Published Package Usability 2/7`。

## 一、未定义名检查

### 方案（为什么这样做）

执行期无法区分「显式写了 null」和「名字不存在」——`run_entry.js` / `run_full.js`
在每次执行前把全局槽位预填 `null`：

```js
for (let i = 0; i < varsLen; i++) globalVals[i] = null;
```

所以检查放在**编译期**，从 AST 找「读取了但从未写入、也不是内置/模块/host 注入」的名字。

新增文件 `src/runtime/vm/undefined_globals.js`，两个调用点在
`run_bytecode_resolution.js`（同步）和 `run_async_resolution.js`（CLI 的 `runAsync` 路径）。

### 三个踩坑（都是实测出来的）

1. **必须在 compile 之后检查**。
   `compiler._inlineFileImports` 会把 `import "<文件>"` 内联进 AST；被导入模块的
   顶层定义（`greet` / `whoami` / `a`）此时才进入 `compiler.globalVars`。
   只扫主文件 AST 会把它们全误报，全量测试一度从 5 个失败涨到 82 个。

2. **合法名字集合必须同时取 builtins / modules / globals 三者**。
   `vm.reset()` 会清空 `globals`，但 `builtins`（160 个）和 `modules`（18 个）还在；
   只取 `globals` 会把 `len` / `push` 误报成未定义（regression 套件里 74 处）。

3. **运行期动态注入的名字无法静态预知**。
   `resume`（协程 API）在编译期不在任何静态表里，执行时才进 globals。
   这类名字列入 IGNORE 白名单；同类还有 `ast`（proc_macro 上下文）。
   原则：**宁可漏报，不可误报**——误报会让原本能跑的脚本挂掉。

### 覆盖的声明形式

assign / varDecl / function / lambda（箭头函数）/ CoroutineDef / macroDef /
procMacroDef / class / forIn（含 `keyVar` 字符串）/ catch（解析成 `{type:'undefined', param:'e'}`）/
import alias / match case 绑定（`{kind:'identifier', name:'x'}`，无 `type` 字段）。

### 关闭开关

`new SeedLangVM({ strictUndefined: false })` 恢复旧的宽松语义。
调试用环境变量 `SEED_DISABLE_UNDEFINED_CHECK=1` 可全局关闭。

## 二、内置补齐

新增 `src/runtime/vm/builtins/extras.js`，注册 `date` / `clamp` / `has` / `isMap` / `replaceAll`，
语义对照 `src/core/interpreter.ts` 的同名内置。跨端实测输出一致。

**故意不补**：`readFile` / `writeFile` / `exists` / `listDir` / `mkdir` / `remove`。
`src/runtime/vm/builtins/io.js:4-9` 明确写了这是沙箱设计边界（配合 `global_sanitizer` /
`import_policy` / `execution_budget`），不是遗漏。用户确认保持。

## 三、配套改动

- `tools/diff-engines.js`：`VM_MISSING_BUILTINS` 移除已补齐的 `date`；
  新增规则——解释器 ok、VM 失败且报错名恰好是有意缺失的文件 IO 内置时，
  归为 `known:builtin-gap`。关键约束：报错名必须在白名单内且源码确实调用了它，
  `tests/unit/test-diff-classifier.js` 有专门用例守着"非内置名必须留 divergent"。
- `tests/unit/test-vm-builtin-contract.js`：新增 10 个回归测试（编译期报错、
  合法场景不误报、开关、host 注入、5 个内置），总数 9→19。
- `README.md` / `docs/VM_CHARACTERISTICS.md`：更新差异说明。

## 四、验证命令

```bash
node tests/unit/test-vm-builtin-contract.js   # 19/19
node tests/unit/test-diff-classifier.js       # 21/21
node tests/test-suite.js                      # 1726/1731，5 个基线失败
node tools/diff-engines.js                    # 299 match / 4 divergent（3 个既有 + 1 个已归类）
```

## 五、回滚方式

删除 `src/runtime/vm/undefined_globals.js` 与 `src/runtime/vm/builtins/extras.js`，
还原两个 resolution 文件、`bootstrap_wiring.js`、测试与文档即可。
没有改动 compiler.js / run_fast.js / run_full.js 等核心执行路径。
