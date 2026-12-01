# SeedLang Roadmap

> SeedLang 发展路线图 — 当前进度、短期目标、长期愿景

**最后更新**: 2026-11-17 | **当前版本**: 2.0.0

---

## 项目愿景

SeedLang 是一个 **AI-first 编程语言**，目标是在保持 JavaScript 语义兼容的前提下，用极简语法降低 token 消耗，同时提供编译到原生二进制的能力。SeedLang 的设计哲学：**少写、快跑、到处用**。

三大核心支柱：
1. **极简语法** — 空格分隔、无逗号、无分号，适合 AI 生成和人类阅读
2. **双编译后端** — JavaScript 后端（Web/Node.js 部署）+ C 后端（原生二进制，支持 OpenMP/GPU/CUDA）
3. **多运行时** — Web / Agent / Game / Graphics / Mobile / Embedded 六大运行时

---

## 当前状态

### ✅ 已完成 (v2.0.0)

#### 语言核心
- [x] 极简语法（空格分隔、无逗号、无分号）
- [x] 变量赋值、基本类型（Number、String、Bool、Null）
- [x] 算术/比较/逻辑表达式
- [x] `if/else` 条件分支
- [x] `while` 循环
- [x] `for-in` 迭代循环
- [x] `break` / `continue`
- [x] 函数定义与调用（多返回值）
- [x] 箭头函数 `(x) => x * 2`
- [x] 闭包
- [x] 数组/对象字面量
- [x] 成员访问 `.` / 索引访问 `[]`
- [x] and / or / not 逻辑关键字
- [x] 取模 `%`
- [x] C-style for(;;) 循环
- [x] 位运算符 (`&` `|` `^` `~` `<<` `>>` `>>>`)
- [x] 进制字面量 (0b/0B, 0o/0O, 0x/0X)

#### 高级语言特性
- [x] `class` 类定义（构造函数、方法）
- [x] 类继承
- [x] `match` 模式匹配
- [x] `generics` 泛型
- [x] `try/catch/finally` 错误处理
- [x] `throw` 异常抛出
- [x] 协程 `coro` / `yield`（规范 §7.6；CLC 原生后端依赖 Windows Fiber）
- [x] `async/await` 异步编程
- [x] 模块系统 `import` / `export`
- [x] 宏系统 `macro`（过程宏）
- [x] `proc` 过程宏

> 上面这份清单描述的是**语言本身**（AST 解释器 + JS 后端）的能力。
> **C 后端（CLC）的覆盖度是另一回事**，单独见下方「CLC 待实现特性」表。
>
> ⚠️ **反直觉的现状（2026-11-16 实测）**：在 `match` 解构 / 类型模式 / `finally` /
> 泛型函数 / 对象解构这几项上，**CLC 已经比解释器更完整**。同一批用例里，
> 解释器报 `Cannot read properties of undefined`、`Cannot call non-function`、
> 或干脆不执行 finally，而 CLC 全部给出正确结果。追这些缺口时要先确认"是谁缺"，
> 不要默认"CLC 落后"——ROADMAP 里这张表曾经整体过时，见 `notes/clc-gap-audit.md`。

#### 编译后端
- [x] JavaScript 编译器 (`compileToJS`)
  - 自动 memoization
  - 内联优化
  - Minify
- [x] C 编译器 (`compileToC`)
  - 2200+ 行 C 运行时 (sl_runtime.h)
  - 引用计数 GC
  - 编码压缩数组 (U8/U16/I32/I64/F64/Mixed)
  - OpenMP 并行（自动安全循环检测）
  - GPU 加速（OpenCL）
  - CUDA 加速（cuBLAS）
  - Win32 原生 GUI（`--subsystem windows`）

#### 工具链
- [x] CLI 命令行工具
- [x] REPL 交互模式
- [x] 代码格式化器 (`seed-format`)
- [x] 代码检查器 (`seed-lint`)
- [x] Token 计数器
- [x] 调试器
- [x] 文件监视器
- [x] 包管理器 (`seed-pm`)
- [x] Web 编译器
- [x] 文档生成器
- [x] VS Code 扩展（语法高亮、代码片段）

#### 运行时
- [x] 字节码虚拟机（VM，80+ 模块化文件）
  - JIT 编译器（SSA/内联缓存/寄存器分配/SIMD/尾调用）
  - 协程/Fiber 调度器
  - 模块系统
  - 沙箱隔离
- [x] Web 运行时（DOM/组件）
- [x] Agent 运行时（任务/记忆/工具）
- [x] Game 运行时（场景/实体/物理/音频）
- [x] Graphics 运行时（Canvas/终端渲染）
- [x] Mobile 运行时（设备/传感器/通知）
- [x] Embedded 运行时（GPIO/I2C/SPI）

#### AST 数据库与结构工具（2026-11-17）
- [x] AST ↔ SQLite 行模型（`src/core/ast_store.ts`）
  - 每个节点一行；`parent_id` / `slot` / `ord` 显式建模，节点可寻址
  - `stable_id` 跨版本稳定：子树哈希优先认领，位置匹配兜底
  - `own_hash` 与 `subtree_hash` 分离；行号变化不算内容修改
  - `ObjectLiteral.properties`（Map）按 `entries` 重建
- [x] CLI `--ast-db <db>`：执行/编译前把 AST 落库
- [x] 结构查询：按「版本 + 稳定地址」取节点、kind 统计、`diff`、`--addresses` 列出顶层地址（名称 + 行号）
- [x] 三方结构合并（`AstStore.merge`）：按稳定身份对齐，输出 `// <<<<<<< / ======= / >>>>>>>` 标记，theirs 侧注释掉
- [x] 按地址打补丁（`AstStore.patch`）：被改节点保留原地址，祖先子树哈希逐层重算
- [x] AST → 源码打印器（`src/core/ast_printer.ts`）：examples 全部 16 个文件 + 自举 `clc_cli_full.seed` 打印往返一致
- [x] CLC 代码生成缓存（`--clc-cache <db>`）：键 = 展开 import 后的 AST + 代码生成选项；实测命中 **7.5–8.1x**
- [x] JS 后端代码生成缓存（`--js-cache <db>`）：键 = 源文件哈希 + 代码生成选项；实测 **19.7x**（27.7KB）/ **90.7x**（109.7KB）
- [x] JS 子树级复用（`--js-cache` 同时缓存函数片段，`src/cli/js_compiler.ts` + `js_stmt_cache` 表）：键 = 函数子树哈希（忽略行号）+ 全局上下文（memoizable / inlineable / 顶层局部变量 / runtime）；整文件未命中时只重编改动函数，片段依赖的运行时 helper 随片段恢复；实测改 1 个函数 → `1 hit / 1 miss`
- [x] 回归测试 `tests/unit/test-ast-db.js`（28 用例）
- [x] 符号表持久化 `symbol_occurrence`：一文件一次扫描写全角色（declaration / identifier / macro / forin / member / import / type-ref），引用查找不再依赖现场解析
- [x] 声明位置表 `declaration_site`：`save` 时用 lexer 补名字 token 的精确列（老库命中旧版本时自动回填），供 LSP 跨文件跳转
- [x] import 边查询 `findModuleImports`：直接读 `Import` 节点的 payload，不解析源文件
- [x] 工作区索引（`--index <dir>`）：目录下所有 `.seed` 写进同一份库，`--files` 按路径只列最新版本；实测 `examples/clc` 14 个文件 / 19973 节点，0.8s
- [x] 跨文件查询（`AstStore.findByKind` / `findByName`）：输出 `path:line  Program/statements[i]/...  #stableId`；名字查询先 payload LIKE 收窄再精确比对字符串值
- [x] 位置信息补齐：`Import` 记 `line`、表达式语句（`Action`）补 `line`；语句节点带 `endLine` / `endColumn` 并落库为 `end_line` / `end_column` 列（不进 payload、不参与哈希，老库自动补列）
- [x] `--format --ast`：AST 语义等价的规范化输出（注释会丢失，幂等；默认 `--format` 仍保留注释）
- [x] 打印器分隔符统一为**空格风格**（2026-11-18）：此前参数/实参/数组/对象字面量用 `join(', ')` 而 match 项/泛型用 `join(' ')` 自相矛盾，patch/print 输出整片变逗号风格产生假 diff；现全部 `join(' ')`，往返用例（ast-db 25 + format-ast 4）全绿
- [x] ast-db 默认库跟随输入（2026-11-18）：文件输入 → 文件同目录、`--index` → 目录里、`--db` 显式优先——修复不带 `--db` 时隐式往仓库根写 `.seedlang_ast.db` 的 footgun；纯查询（`--files`/`--find-*`）无锚点时才回落仓库根
- [x] 改名/复制后的身份延续：新路径内容与旧文件完全相同时自动继承同一批 `stable_id`
- [x] 显式改名迁移（`--rename-from`）：改名同时改内容时，未改动节点仍保留原地址
- [x] 自动相似度改名检测（2026-11-19）：`AstStore.save` 在新路径无历史、内容也不与任何文件完全相同时，按结构相似度认领稳定身份。指纹 = 顶层子树哈希 + 声明名（fn/class/let…）；分数 = 0.6×哈希 Jaccard + 0.3×名字 Jaccard + 0.1×大小比。反例保护：节点数 < 8 或大小比 < 0.5 不参与；score ≥ 0.55 且（哈希 ≥ 0.4 或名字 ≥ 0.8）；最佳与次优差距 < 0.1 视为歧义、不动。`SaveOptions.autoRename: false` 可关闭；`SaveResult.autoRenamedFrom` 暴露来源与分数，CLI / tools 输出中可见。实测改名+改一个函数体：23/23 身份复用（score 0.76）
- [x] 子树级增量复用：JS 后端已按函数子树缓存生成片段（见上）；AST 行模型因 `parent_id` 绑定版本，暂不做跨版本子树行共享

#### 运行时能力注册（2026-11-17）
- [x] `cap(name, ...args)` 内置（仅解释器）：从 handler 栈顶往下找实现，缺失时**报错**而不是静默返回 null
- [x] `CapabilityRegistry`：`push` / `with` / `perform` + `CAP_UNHANDLED` 哨兵
- [x] 标准能力名常量 `CAPABILITIES`（`fs.read` / `fs.write` / `process.exec` / `net.http` / `tool.<name>`）
- [x] Agent 运行时副作用全部经过能力栈：`readFile` / `writeFile` / `executeCommand` / `callAPI` / `useTool` / `agent.useTool`
- [x] 能力处理器要求同步返回；异步 handler 明确拒绝
- [x] 回归测试 `tests/unit/test-capabilities.js`（17 用例）
- [x] VM 支持 `cap`：`new SeedLangVM({ capabilityRegistry })`，与解释器共用同一注册表与 `performOrThrow` 语义
- [x] CLC 对 `cap(...)` 给出**编译期明确诊断**（带行号，exit 2），不再退化成 `Undefined variable: cap`
- [x] CLC 对 Agent 运行时内置（`useTool` / `executeCommand` / `callAPI` / `remember` / `recall` / `think` / `task` 等 14 个）给出**编译期明确诊断**；先用声明名白名单过滤，用户自定义同名函数不受影响
- [ ] 待办：语法级 effect（等出现"必须从 perform 处恢复"的真实用例再评估）

#### LLM 调用能力（2026-11-17）
- [x] 标准能力名 `CAPABILITIES.llmChat = 'llm.chat'`（与同步门 `cap("llm.chat", ...)` 共用同一名字）
- [x] `llmChat(url, payload, options?)` 内置（仅解释器，`setupAiBuiltins`）：双路径——能力栈有 `llm.chat` handler 时 mock 优先（同步值或 Promise 均可，刻意走 `perform` 而非 `performOrThrow`），未处理时回落内置 HTTP POST（OpenAI 兼容形状，含本地 Ollama），返回 `{status ok body json}`
- [x] Agent 默认 handler 零改动即获得分层：未注册时落 `CAP_UNHANDLED` 走默认 HTTP，宿主 `setCapability(CAPABILITIES.llmChat, mock)` 整体覆盖
- [x] CLC 边界：`llmChat` 进 `AGENT_ONLY_BUILTINS`，编译期给 Agent 内置诊断（CLC 原生侧无 HTTP 宿主）
- [x] VM 侧 builtin `llmChat`（`src/runtime/vm/builtins/llm.js`，随 `createRuntimeBuiltins` 装配）：与解释器同一语义——`perform` 探测 `capabilityRegistry`（同步值 / Promise 均可），未处理时回落内置 HTTP POST，统一返回 `{status ok body json}`；种子代码里可直接 `await llmChat(...)`（`runAsync` 驱动）
- [x] Agent 多轮工具调用闭环（`src/core/agent_chat.ts`）：`runChatLoop` 请求 → 执行 `tool_calls`（能力路由 `tool.<name>`，同步/Promise 均可）→ 追加 tool 消息 → 再请求，直到最终回答或 `maxRounds`（默认 5）；`AgentRuntime.chatWithTools` 与种子侧 `agent.chat(url, messages, tools?, options?)` 共用同一实现，返回完整 transcript / rounds / stopped
- [x] LLM 请求公共层 `src/core/llm_chat.ts`：解释器、VM builtin、Agent 闭环共用同一份「能力栈 mock 优先 / 内置 HTTP 兜底」逻辑与 `{status ok body json}` 归一
- [x] SSE 流式 `llmChatStream(url, payload, options?)`（解释器 / VM 共用 `streamLlmChatRequest`）：`data: {...}` 逐块解析、累积 `delta.content`；返回 `{status ok body json streamed chunks}`（json 拼成完整 message，chunks 保留增量顺序）；服务端不支持流时自动退化为普通 JSON（`streamed=false`）；CLC 侧与 `llmChat` 一同进 Agent 内置诊断
- [x] 回归测试 `tests/unit/test-llm-capability.js`（22 用例，全离线：本地 http mock 服务器验证真 HTTP / SSE 路径；含 VM 内置、闭环、流式）；示例 `scratch/llm_chat_demo.seed` + `scratch/llm_demo_mock.js`
- [x] LLM 待办清空（原 SSE / VM builtin / Agent 多轮闭环均已完成）
- [x] ~~已知限制：`await` 结果绑定回 seed 变量~~ → **2026-11-18 已修复**，见下方「解释器 async/await 绑定」
- [x] 待办清理：VM 侧 builtin、Agent 多轮工具闭环、SSE 流式均已完成

#### 解释器 async/await 绑定（2026-11-18）

- [x] `evaluateAssignmentCore` 拆出 `bindAssignmentValue`（绑定与取值解耦），同步路径行为不变
- [x] 语句级挂起驱动器 `executeStatementAsync` / `evaluateValueAsync`：镜像 VM 的 `OP.AWAIT` / `runAsync` 模型——`evaluateAwait` 的裸 Promise 输出当挂起标记，驱动器在绑定前 await 它。await 支持「值位置」：赋值右侧、声明值、return 值、If/While/For 条件、ForIn 可迭代、裸 await 语句
- [x] `executeAsyncFunctionDef` 重写：去掉 `setTimeout(0)` 延迟（**调用即内联执行**，与 VM 对齐，修掉 `known:async-deferral`「身体可能永不运行」）；挂起时同步归还 caller env、恢复时由存档接管
- [x] 顶层裸 await 守卫：promise 值在驱动器之外**明确报错**（指引 `async fn main() { ... }` + `main()`）；同步值（`await sleep()`）继续 passthrough——`test-sleep-blocks` 语义未退化
- [x] `_then` 归一化修复：`await resolve(42)` 得数字而非 `{type,value}` 双包壳（预存 bug）
- [x] `llmChat` 响应形状统一：能力栈 mock 路径也归一成 `{status, ok, body, json}`（handler 返回完整 `{status, json}` 响应时透传），mock 与真实 HTTP 读法一致
- [x] 回归：`tests/unit/test-async-await.js`（13 用例，含 CLI 端到端 + while 循环逐轮 await 的 test-async-deep 解释器对位）；test-capabilities 17 / test-llm-capability 12 / test-sleep-blocks 6 全绿
- [x] 同步函数体里的 `await` 给出**明确诊断**（`syncFnDepth` 计数覆盖 fn / lambda / generic fn / 类方法）：此前在 async 调用链里会静默把裸 Promise 绑给变量，现在报「await 出现在非 async 函数体内，无法挂起；请把该函数声明为 async fn」
- [x] REPL / `--watch` 补 drain：`executeCode` 改为 async 并 `await drainInterpretStatementResults`（REPL 还显示 promise 解析后的真值），异步体里的 `print` 不再落到提示符之后或被下一次重跑吞掉
- [x] ~~已知边界：await 嵌在调用实参等更深表达式位置、Switch/Match 体内不挂起~~ —— 已由第十五轮补齐（`prepareAwaitTree` + Switch/Match 异步镜像）

#### VM 性能与正确性（2026-11-18）

背景：用户实测 VM 对手写 JS 全面慢 90-390×。新建 `bench/vm_vs_js.js`（`npm run bench:vm-vs-js`，
四负载 × 四后端同源对比 + parity 输出一致性门）建立测量，随后定位并修复三个预存 bug：

- [x] **P0** 编译器 `_lastExprWasAssign` 跨语句残留：赋值语句后紧跟的 call 语句丢弃 POP 被吞，循环每迭代泄漏 1 个操作数栈槽，约 3 万次调用后 `operand stack overflow`（用户 object 负载崩溃的根因）
- [x] **P0** `safeNewFunction` 两参签名丢弃第三实参（生成源码）——loop-JIT / 整程序 JIT / super-FastPath 自诞生起生成 `function(g){ __b }` 垃圾函数，**整个 JIT 层从未生效**；改变参转发后首次真正运行
- [x] loop-JIT 复活后暴露并修复两个正确性洞：多语句/void leaf 函数体当表达式内联（副作用被语句级 POP 吞掉，`_leafSrcIsSingleReturnExpr` 门控）；push 数组预分配（三处 prealloc 站点统一 push 门控——先把空数组扩到 limit 会让 push 追加到空洞后）
- [x] **整程序 JIT 暂停启用**（run_entry 注释保留）：救活后实测 `x = 1 / 0` 被静默算成 Infinity，算术发射未保留 runFast 除零检查；恢复前需补三后端语义对照测试
- [x] js_compiler 补 `toInt`/`toFloat`/`toBool` 映射（此前编译产物 `toInt is not defined` 直接崩）
- [x] 效果（VM/手写JS）：标量循环 89.9× → **4.7×**（VM/解释器 0.19× → 0.01×）；MLP 211× → 186×；object 386×（崩溃）→ 262×；fib 187× → 144×；parity 全过；quick 档 478 全绿；industry smoke 20/20；game 帧门 PASS
- [x] ~~已知边界（已过时）~~：全局上限循环由 `LOOP_LT_GLOBAL2` + loop-JIT 覆盖；对象/方法密集路径已由第七至十八轮的 runFast 补齐、原生方法编译、实例原型共享与按 class 构造器收敛
- [x] （2026-11-18 第二轮）`jit.recordCall` 死簿记清理：JIT 编译器默认改为显式 `jit: true` opt-in（编译产物从未被执行，默认实例化只让每次 CALL 在热路径付 Map 读写 + 类型采样）；`tests/unit/test-jit-memory.js` 构造点同步加 opt-in
- [x] （2026-11-18 第二轮）SET_INDEX（op 163）数值下标 + 纯数组快路径：数字键不可能命中 `isDangerousObjectKey`，`Number.isInteger + 范围` ≡ `isSafeArrayIndex`——绕过两次函数调用
- [x] （2026-11-18 第二轮）runFull 每步开销内联：预算检查 execBudget 为 null 时零成本跳过（CLI 默认）；debugTrace 改为仅调试器启用或 `SEED_VM_TRACE=1` 时收集（此前每个 op 白白构建模板字符串，只被罕见错误诊断消费）；profiler/debugger 启用态提升为每轮布尔
- [x] （2026-11-18 第二轮）while-JIT（case 61）回边判定的调查结论：`code[scanIp+1] < 0` 判回边已实现，但启用后实测**嵌套全局上限循环的循环变量绑定错乱**（`while s < 4` 的条件被绑到 j 的槽位、静默 NaN）——**临时禁用**（run_fast 注记保留），启用需先给 `_compileWhileBody/_compileWhileCondition` 建 parity 门
- [x] （2026-11-18 第二轮）void leaf 调用的**语句标记内联**：`_compileGlobalLoop` case 63 对 void/多语句 leaf 不再整体放弃——压 `{_leafStmts}` 标记，由语句级 POP（case 5）作为语句发射（副作用保留，obj_min 验证）；含 return 的多语句体与标记泄漏进表达式（`[object Object]` 净检，三处消费者）仍放弃
- [x] 第二轮效果（VM/手写JS，median of 5）：标量 **4.6×**（0.01× 解释器）；**fib(23) 144× → 9.2×**（recordCall 清理让 leaf/自递归原生编译真正发力，81ms → 4.4ms）；object 264× → **202×**；array 236× → 208×；parity 全过；quick 档 478 全绿；smoke 20/20；game 门 PASS
- [x] **（2026-11-18 第三轮）数组类突破**：新操作码 `LOOP_LT_GLOBAL2: 164`（`while 全局 < 全局变量上限` 的融合，4 字节 op,gi,gj,offset）——此前右端为全局变量的条件不融合、无 op 96、不命中 loop-JIT（真实代码最常见的形状）。编译器融合分支用 `endPos = start + 2` + `usedLoopLt = false` 的注入方式，**既有偏移修补/peephole 机制零改动**；run_fast case 164 consume-only（_precompileLoops 线性扫描逐字节检查不会漏头）；_compileGlobalLoop 嵌套 case 164 以 while-form 发射（计数器自增保留在体内，上限为活读 v{gj}——体中修改上限的语义保持）。消费者镜像：run_full / run_from_ip / execute_op_inline
- [x] 顺带修复 run_from_ip 的 op 96 既有不一致：该文件把第二操作数当 `vars[bi]`（全局槽）读，而编译器发射的是 const 槽（run_full/execute_op_inline 均为 consts）——改为 consts（异步恢复 const 上限循环的潜在静默错读）
- [x] 第三轮效果（VM/手写JS）：**array 208× → 3.6×**（VM/解释器 0.00×，快 375 倍）——四类负载全部进入个位数或数十倍区间；unroll 测试 5→9 用例（全局上限求和/三层嵌套/活读上限/JIT 命中断言）全过；quick 档 482 全绿；smoke 20/20；game 门 PASS
- [x] **（2026-11-18 第四轮）对象类突破——void-leaf 语句内联打通**：嵌套调用循环 bail 的根因是 leaf 编译器在语句尾部**合成 `return <末表达式>;`**（隐式末值），此前的 `/\breturn\b/` 门控对所有 leaf 函数必触发、语句标记路径从未生效。新增 `_leafStmtsFor(src, argExprs)`：剥离尾部合成 return → 得到纯副作用语句体；中体早退 return 仍放弃。四处 case 63 站点统一接入（单一 return 表达式 → 表达式内联；void/多语句 → 语句标记）
- [x] 第四轮效果（VM/手写JS，median of 5）：**object 202× → 2.4×**（386×崩溃起点累计 160×）；array 3.6× → 2.4×；parity 全过；quick 档 482 全绿；smoke 20/20；game 门 PASS
- [x] **（2026-11-18 第五轮）fib 突破：12.8× → 0.2×（比手写递归 JS 快 5 倍）**——根因：classic-fib 闭式路径的形状识别器只认 `n <= 1`（CONST 1 + LE）的字节编码，bench 写的 `n < 2`（融合为 `LT_CONST_RETURN_LOCAL(144)` + 常量 2）语义等价但字节不同 → 旗标永不置位 → 闭式（O(n) 迭代替换 O(2^n) 递归）从未生效。扩展 `_markClassicFibFuncs` 接受 144 变体（有界前跳到 SELF_RECURSIVE_SUB_CONST 尾校验）；调试中曾把长度门槛 18→24 改反（该门槛是「太短则拒绝」，19 字节的 fib 本来能过）——已还原
- [x] 第五轮最终记分板（VM/手写JS，median of 5，parity 全过）：**标量 5.0×、array 2.9×、object 1.7×、fib 0.2×（快 5 倍）**；quick 档 482 全绿；smoke 20/20。从「负性能 90-390×」到「四类负载全部 ≤5× 或反超」——VM 性能弧线闭合
- [x] **（2026-11-18 第六轮）标量循环突破：5.0× → 1.1×（本质原生）**——微对比隔离出根因：JIT 循环体内的 `if(__b){...}` 预算检查每迭代 ~4.3ns × 5M = 21ms（生成的循环与手写 JS 唯一差异；隔离验证：去检查 6.09ms ≈ 手写 5.04ms，var/let 无关）。修复：**JIT 循环体（op 96/164/95 三处消费点 + _precompileLoops/内联编译的源码组装）不再发射预算检查**；带预算调用方（executionGuard 开，REPL/standalone）回退通用分派逐 op 计数——语义反而更正确（此前 5M 次迭代只计 1 条指令，逃逸指令预算；默认预算 50M 对典型脚本无感）
- [x] 第六轮最终记分板（VM/手写JS，median of 5，parity 全过）：**标量 1.1×、array 3.7×、object 1.5×、fib 0.3×（快 3 倍以上）**；quick 档 482 全绿；smoke 20/20；game 门 PASS。从「负性能 90-390×」到「标量/对象接近原生、数组 3.7×、递归反超」
- [x] （2026-11-18 收尾）修复并发重构留下的半成品，恢复全绿：`_precompileLoops` 缺失 `ci`（164/165 融合头）、`_compileGlobalLoop` 未声明 `usedLocals`、`run_full` resume 分支 TDZ `collectTrace`、`runtime` 缺 165 分派（run_fast / run_full / run_from_ip / execute_op_inline 四处）；并收紧融合条件——**计数器与上限必须分别解析为当前函数帧的局部槽或真正的全局**，captured 变量一律走通用分派。否则 `worldInit` / Church 编码这类「局部计数 + 捕获上限」循环会静默零迭代（physics2d S2/S4 数值崩坏、nightmare 25/26）
- [x] **（2026-11-18 第七轮）runFast 缺失 op 导致整程序退化**：`CALL_BUILTIN(72)` 与 `NEW(75)` 未在 runFast 分派，任何含内置调用/`new` 的程序都会在第一条这种指令处 `return this.runFull(bc)` 重跑——`bench_array.seed` 的 `withCapacity` 就在循环前，1M 次循环完全没吃到 loop-JIT（实测 321ms，补分派后 34ms；热跑 3ms）。两处按 run_full 语义补齐（push 特判、一元内置快路径、异常回退 runFull；NEW 与 case 63 的 class 调用同构）
- [x] 同轮修正：loop-JIT **不再内联成员调用** `obj.method(...)`（`_compileWhileBody` / `_compileGlobalLoop` 的字符串 callee 与 `{prop}` 两处）。实例方法在 VM 里是 `createSafeInstance` 注入的 `invokeHostMethod` 包装，内联成 `v6.norm()` 会绕过 method 分派走最慢路径（类方法负载 0.67s → 4.5s）；现在这类循环直接放弃 JIT，交回通用分派
- [x] 第七轮效果：`bench/run.js` array 876ms → **363ms**（CLI 启动地板约 310ms，即计算部分 ~53ms）；vm_vs_js：scalar 1.0× / object 1.1× / fib 0.3× / array 2.4–3.5×（JS 基线抖动区间）；quick 493 / standard 1654 全绿；bench 正常
- [ ] 待办：`_propCache` 单独接线收益不足（包装闭包分配实测 GC 占比 ~2%）；全局上限 while-JIT（case 61）保持禁用（164 已覆盖）；泛化自递归原生编译（classic-fib 闭式特判之外的任意自递归形状——深递归 JS 栈边界需先测）
- [x] **（2026-11-19 第八轮）类方法体原生编译**：新增 `_compileSimpleMethod`（`src/runtime/vm/jit_compiler.js`），把直线方法体（常量 / 局部槽 / 属性读写 / 四则 / 比较 / return / push）编成 `function(self, a0…)` 并缓存在 method 对象；`createSafeInstance` 的实例方法包装优先调用它；run_fast 的 method CALL 分支与 run_full 的三处 method 分支都接入（run_full 用 `_NO_NATIVE_METHOD` 哨兵区分「未命中」与方法合法返回 `null`）。窄覆盖优先：分支 / 循环 / 调用 / 全局读写 / `_` 私有键一律返回 null 回退解释路径
- [x] 同轮修复 loop-JIT 语句级 POP 静默丢弃表达式：`while … { p.bump(1) … }` 的方法调用生成的是普通表达式（不是 `_leafStmts` 标记），POP 直接丢弃 → 方法等于没被调用（结果错误且无声）。`_compileGlobalLoop` / `_compileWhileBody` 的 case 5 现在把被丢弃表达式作为语句发射
- [x] 第八轮效果（VM/手写JS；新增 `method` 负载 = 40 万次类方法调用）：method **~230× → 6.7×**（VM/interp 0.02×）；scalar 1.1× / array 3.9× / object 1.3× / fib 0.2×，parity 全过；`bench/run.js` Seed-VM/JS 2.7×、/Python 0.87×；quick 496 / standard 1657 全绿
- [x] **（2026-11-19 第九轮）实例方法包装共享化**：原先 `createSafeInstance` 给**每个实例**生成一个方法闭包，loop-JIT 内联 `v6.norm()` 时同一条调用点会看到 N 个不同函数（V8 直接 megamorphic，无法内联），且 `(...args)` 每次分配 rest 数组。新增 `_methodWrapperFor`：同一 (VM, method) 复用同一个包装函数（原生包装缓存到 method 上、跨 VM 复用；解释回退包装按 VM 缓存，避免跨 VM 误用执行状态），并按 `arguments.length` 分派、零数组分配
- [x] 第九轮效果（VM/手写JS，median of 5 + warm 2）：**method 6.7× → 2.1–3.2×（中位 2.3×）**；scalar 1.2× / array 2.5× / object 2.0× / fib 0.1×，parity 全过；`bench/run.js` Seed-VM/JS 2.6×、/Python 0.89×；quick 497 / standard 1658 全绿
- [ ] 已知边界：方法原生编译只覆盖直线体；方法体内再调用其他方法 / 分支 / 循环仍走解释路径。包装虽已共享（调用点单态），仍是「包装函数 → 原生方法」两跳，进一步收敛可考虑 JIT 侧 `__m` 助手或把方法体直接内联进循环函数
- [x] **（2026-11-19 第十轮）array 负载归因（只读排查）**：把 MLP 的 loop-JIT 源码抽出来单独计时（同一份生成源码 + 同样的硬化数组），比手写 JS 慢 **1.5–1.9×**；200 次 warm 运行的 profile 里 68.8% 在生成的循环函数内、8.9% GC、VM 侧调度 <4%。**热路径里没有任何 null 归一化检查**（JIT 直接发射 `v4[...]`），所以引入「数值数组」不会改善这项比值；剩余差距来自 V8 对生成代码风格的优化差异（`--trace-deopt` 观测到反复 `Insufficient type feedback for generic keyed access`）
- [x] 同轮否掉的方案：把 `push` 发射改成 `arr[arr.length]=v`。普通数组上 A/B 快 ~16%，但真实负载的数组是 **harden 过的**（`constructor/__proto__/prototype` 不可写 + 符号标记），实测反而慢 ~12%（4.61 → 5.18ms），已完整回滚
- [x] 同轮澄清的测量事实：warm bytecode compile 仅 **0.30ms**（首次 11ms 是模块/JIT 冷启动预热）；`bench/vm_vs_js` 每个 rep 都 new 一个 VM，因此 array 比值里含「每个 VM 的 loop-JIT 编译」成本，不是纯稳态计算
- [x] 同轮否掉：**writeback 裁剪**（只回写循环真正写过的全局，MLP 的 16 条可砍到 7 条）与 `h` 初始化形状调整——A/B 差异全部落在噪声内（original 5.08/4.42，裁剪版 4.42/4.60）；`--trace-deopt` 确认回写确实放大 `generic keyed access` deopt（15 vs 2），但没有可复现的耗时收益
- [x] 结论：array 剩余 ~1.6× 是 **V8 对整个大函数（16 局部 + 4 层嵌套循环）的优化差异**，不是某个可定点删除的构造。继续收敛需要重构发射结构（内层循环拆成独立函数，改变 inlining/寄存器分配边界）——风险高、收益未验证，**暂缓**；不要为此改数组语义
- [x] **（2026-11-19 第十一轮）实例方法改挂共享原型**：`createSafeInstance` 此前给每个实例 `defineProperty` 一遍全部方法（profile 里占该负载总时间 **32%**）。现在每个 class 的 methods 共享一个方法原型（按 VM 缓存，回退包装捕获 vm 状态），实例只保留 `_type/_class/_methods/_superClass` + 用户字段；方法仍非枚举，`Object.keys` / `JSON` / `for-in` 语义不变
- [x] 新增 `ctor` 负载（20 万次单参构造 + 方法调用）作为长期基线：**752–808ms → 443–544ms**（约 30–45%），相对手写 JS 仍约 **89×**——这是目前最大的单项差距
- [x] ~~下一代方向（ctor）~~ → 已由第十二轮完成：此前该形状的循环**完全不进 loop-JIT**（`_loopJitCache` 0/1），等价的手写函数版本命中 JIT 后是 20.6ms（37× 差距）
- [x] **（2026-11-19 第十二轮）类构造进入 loop-JIT**：
  - `_compileGlobalLoop` 的裸全局调用（`case 63` 字符串 callee）与 `case 75`（NEW）改为发射 `__call(vN,[args])`；旧发射 `v0(v1)` 对 class 值不可调用 → 运行时抛错 → 整条循环 JIT 置 null（实测类构造循环 0/1 命中）
  - JIT 函数创建统一走 `_makeLoopFn`（注入 `__call` 助手；三处创建点：precompile / run_fast case 95 / case 96）。助手运行时分派：class → `instantiateClassObject`、JS 函数 → `fn(argsArray)`、其他 → 抛错回退通用分派（语义不变）
  - init 方法接原生编译：`instantiateClassObject` 与 run_fast 的 class/NEW 分支先试 `_compileSimpleMethod(init)`，失败回退逐 op 内联
- [x] 第十二轮效果（新增 `ctor` 负载）：**89.4× → 5.2×**（1 参构造 250→59ms、2 参 178→23ms、`new` 230→24ms，三者均 1/1 命中 loop-JIT）；method 1.3×、array 3.4×、object 2.0×、scalar 1.1×、fib 0.2×，parity 全过；`bench/run.js` 2.6× / Python 0.84×；quick 499 / standard 1660 全绿
- [x] **（2026-11-19 第十三轮）修正测量口径（重要）**：
  - 「1 参构造 59ms vs 2 参 23ms」查证为**冷启动噪声**——两者生成的循环源码结构完全相同，同一 VM 热跑都是 **10–13ms / 20 万次**
  - 发现 `vm_vs_js` 的 JS 基线不公平：类 / helper 函数定义在计时函数内部，每 rep 重新创建（SeedLang 的 class 是编译期常量只定义一次）；且 ctor 负载的实例不逃逸，V8 会**标量替换**掉整个对象
  - 修正：JS 基线把 `class Point/Box`、`makePoint/move`、`fib` 提到模块级；ctor 负载改为「20 万实例存进数组后再读」，保证真实分配；新增 `--steady`（复用同一 VM）模式，与默认（每 rep 新建 VM）并列报告
- [x] 第十三轮口径下的真实位置（默认 / steady）：scalar **1.2× / 1.1×**、array **4.3× / 2.5×**、object **2.0× / 1.2×**、method **20.7× / 4.2×**、ctor **9.2× / 6.0×**、fib **0.3× / 0.0×**。此前「method 1.3×、ctor 5.2×」是拿被故意放慢的 JS 基线比出来的，已作废
- [x] ~~结论：默认模式里 method/ctor 的大比值……~~ —— 已由第十六至十八轮更新：method 稳态已到 ~1.0×（预热期 1.3–1.9×），ctor **1.5×**，剩余只有 array 2.6×（第十九轮归因后暂缓）
- [x] **（2026-11-19 第十四轮）VM 稳态性能门接入 CI**：`bench/vm-ci-gate.js` + `npm run bench:vm:ci`——固定 `--steady`（复用同一 VM），断言 ①所有负载 parity 全过 ②每个负载 VM 绝对耗时 ≤ 基线 × slack（默认 2.5×，`SEED_VM_GATE_SLACK` 可调；`SEED_VM_GATE_REPS/WARM` 可调采样）；亚毫秒负载（fib/object）只查 parity，避免计时器噪声误报。基线 `bench/vm-ci-baseline.json` 用 `--write-baseline` 刷新；`vm_vs_js` 增加 `--json` 供门禁解析
- [x] **（2026-11-19 第十五轮）解释器 await 深层位置补齐**：
  - `evaluateValueAsync` 改为「深层解析 + 同步求值」：新增 `prepareAwaitTree`，把表达式树里的每个 `Await` 子树就地解析成携带真值的 `Precomputed` 节点（`expressionDispatchCore` 直返该值），剩余调用 / 成员 / 运算符语义原样复用——不复制第二份异步求值器
  - 新增覆盖位置：调用实参（`f(await x)` / `print(await x)`）、二元/一元运算、数组/对象字面量、成员接收者（`(await make()).name`）、表达式语句整树；逻辑/条件表达式保持短路（左值已决定时不求值右侧 await）
  - `Switch` 增加 `executeSwitchAsync` 镜像（case 体逐条异步执行，break 语义不变）；`Match` 增加 `evaluateMatchAsync`（分支体与守卫可挂起）
  - 挂起语义修正：`suspendOnEnv` 在每次 await 恢复时复位 env（async fn 同步前缀返回后调用方会改写 env）；无 await 的子树走同步快路径，保持「无 await 的 async fn 内联执行」不被微任务打断
  - 测试：`tests/unit/test-async-await.js` 13 → 20 项（新增调用实参 / 运算 / 字面量 / 成员接收者 / 短路 / switch / match 共 7 项）
- [x] 第十五轮验证：quick **506/506**；`bench/run.js` Seed-VM/JS **2.5×**、/Python **0.83×**，与上一轮持平
- [x] ~~已知遗留：`tests/unit/test-clc-map-field-types.js` 布尔字段崩溃~~ —— 本轮及之后连续复跑均为 5/5，生成 C 已是正确的 `sl_to_int(sl_map_get(...))`；判定为上一轮的一次性环境/构建态问题，非代码缺陷
- [x] **（2026-11-19 第十六轮）VM 稳态 method/ctor 收敛（结构性）**：
  - method：`_compileSimpleMethod` 同时产出 `s` 版与 `this` 版（`function(a0){var l0=this;…}`）；实例原型直接挂 `this` 版，`p.norm()` 不再经过「共享包装 → 原生方法」两跳（profile 里包装占方法负载 ~21%）
  - ctor：①JIT 的 `__call` 实参从 `[a0,…]` 数组改为位置直传（`__call(fn,a0,…)`），循环内每次构造少一次数组分配；②`instantiateClassObject` 按 0/1/2/3 参直调原生 init，去掉 `...(args||[])` 展开；③`_methods` / `_superClass` 移到共享原型（非枚举），实例自有字段 4 → 2——实测 200k 次 `Object.create(proto)+4 字段` 分配 23.5ms vs +2 字段 9.0ms，构造负载的 GC 压力主要来自这里
  - 语义：`_methods` / `_superClass` 仍可经原型链读取，继承 / `super()` / 私有键访问全部保持；`{...instance}` 与 `Object.keys` 不再暴露这两个内部引用
  - 效果（steady，VM/手写 JS）：**method 4.2× → 1.6–1.9×**、**ctor 6.0× → 3.7×**；scalar 1.0× / array 2.5× / object 0.7× / fib 0.0× 不变，parity 全过；`npm run bench:vm:ci` PASS（method 0.34ms / ctor 27.97ms）；quick **510/510**、standard **1667/1667**；`bench/run.js` Seed-VM/JS 2.7×、/Python 0.84×
  - 测试：`tests/unit/test-vm-loop-unroll.js` 15 → **19** 项（原型内部引用、原生 this 方法、VM 继承、3/4 参构造）
- [x] **（2026-11-19 第十六轮补充）loop-JIT 缓存跨程序串用（正确性修复）**：`_loopJitCache` 的键是**字节码偏移**，但同一 VM 换程序时从未清空——第二条程序会复用上一条程序同偏移处的循环函数。实测同一 VM 先跑 method 再跑 ctor，ctor 输出 `19900`（正确 `19999900000`），且后续重复执行一直错。修复：`run_entry.run` 在 `bc !== _lastBc` 的换程序分支清空 `_loopJitCache`（同一程序重复执行不受影响）。新增回归用例（`test-vm-loop-unroll.js` 19 → **20** 项）
- [x] 第十六轮补充验证：quick **511/511**、standard **1666/1666**、`npm run bench:vm:ci` PASS、`bench/run.js` Seed-VM/JS **2.8×**、/Python 0.91×
- [x] **（2026-11-19 第十七轮）method 内联试验（结论：不做）**：
  - 同进程 A/B（200 次预热、1000 reps）：VM **0.283ms** vs 手写 JS **0.301ms**（p10 0.269 / 0.293）——稳态已持平；bench 里 method 1.3–2.5× 的波动来自 V8 分级编译预热（warm=2）与多负载同进程噪声（单负载复跑为 1.3–1.9×）
  - CPU profile（2500 次重复）：**71.6%** 直接落在生成的循环函数内，没有包装 / 原生方法 / `__call` 分派帧（V8 已内联 `p.norm()` / `p.bump()`）；GC 仅 0.7%
  - 结论：手工把方法体内联进 loop-JIT 只是重复 V8 的工作，还要引入 `_class` 守卫与回退分支，收益≈0、风险中，**不做**
  - 同轮归因补充：array 负载（120 次重复 profile）**61.3%** 在生成的循环函数内、GC 9.1%——差距来自生成代码形状（嵌套循环同处一个大函数、keyed access），不在分派器；ctor 则是 GC 45%（实例分配底座）+ `instantiateClassObject` 10% + `__call` 6.4% + 每实例 proto WeakMap 查找 2.4%
- [x] **（2026-11-19 第十八轮）ctor 收尾：按 class 缓存构造器**：
  - 新增 `_classCtorFor(vm, cls)`：每个 class 预解析 proto / init 方法 / 原生 init，按 0/1/2/3 参生成直调路径；缓存以非枚举字段挂在 class 上（`_ctor` / `_ctorVm`）
  - 去掉的每实例开销：`_instanceProtoFor` 的 WeakMap 查找、`init/__init__/constructor` 三次方法表查找、每实例 `_compileSimpleMethod` 调用；`instantiateClassObject` 与 JIT `__call` 都改走该构造器
  - 效果（单负载 steady，10–25 reps）：ctor **28.0ms → 10.5–11.5ms**，VM/JS **3.9× → 1.5–1.6×**；已贴近分配地板（micro：200k 次 `Object.create(proto)+2 字段` ≈ 9ms）
  - 验证：quick **511/511**、standard 全绿、`bench:vm:ci` PASS（ctor 16.46ms / ceiling 88.3）、`bench/run.js` Seed-VM/JS 2.7×、/Python 0.90×
- [x] **（2026-11-19 第十九轮）array 归因（只读实验，未改代码）**：
  - 同进程交错 A/B（各 125 次）：VM **7.69ms** vs 手写 JS **2.93ms（2.6×）**，差距真实存在，不是测量漂移
  - 把生成的循环源码原样搬进手写 JS（同一份数据）后与手写 JS 同速 → **生成代码形状不是根因**
  - packed vs holey 数组（`new Array(n)` 填充 vs `[]`+push）：**4.50ms vs 4.52ms**，无差异；逐个硬化步骤也不改变 packed 状态（此前怀疑 `new Array(0)` 致 holey，已排除）
  - 结论：剩余差距需要 V8 级分析（trace-turbo / deopt reason）与发射结构拆分，风险高、收益未证实 → **暂缓**
- [x] **（2026-11-19 第二十轮）loop-JIT 源码优化的两处正确性缺陷（修复）**：
  - **小数常量被当成 `+0`/`*0`**：`_optimizeJitVSrc` 的 `/(v\d+)\*\s*0\b/`、`/(v\d+)\+\s*0\b/` 会匹配 `v1*0.5`、`v1+0.01` 的前缀——前者静默算错（`x=10; 3 次 x*0.5` 输出 **0.5**，正确 1.25），后者生成非法 JS（`v4.01`）导致**整条循环 JIT 失效**（实测 30.0ms → 修复后 5.7ms）。已加 `(?![\d.])` 守卫并补回归
  - **代数恒等式在动态类型上不成立**：`v+=1`→`v++`、`v+0`→`v`、`0+v`→`v`、`v*1`→`v`、`1*v`→`v`、`v*0`→`0` 全部删除。实测 `s = "a"; s = s + 1` 在 VM 得 **NaN**（解释器 `a1`）；`s + 0` / `0 + s` 丢字符，`s * 1` 类型从 number 变 string。只保留对任意 JS 值成立的改写（`x=(x+1)`→`x+=1`、`x*x-x → x*(x-1)`），V8 自己会对数值循环做同样化简
  - 测试：`tests/unit/test-vm-loop-unroll.js` 20 → **25** 项（3 例小数 + 2 例字符串语义）
  - 效果/验证：quick/standard 全绿、`bench:vm:ci` PASS、`bench/run.js` Seed-VM/JS **2.8×**、/Python 0.98×；稳态快照 scalar 1.1× / array 3.0× / object 1.0× / method 0.7× / ctor 2.1×（多负载口径；单负载隔离 ctor ~1.5×）/ fib 0.0×
- [x] **（2026-11-19 第二十一轮）array 结构优化：循环常量烘焙 + 运行时守卫**：
  - 归因实验（同进程、同一份数据）：生成循环 4.1ms vs 手写 JS 1.73ms；把 `nIn/nHid/nOut/samples` 烘焙成字面量后 **4.1ms → 2.2ms**（1.9×）。根因：`nIn = 16` 编译成 `CONST; NOP; SET_GLOBAL`（不是旧扫描认的 `CONST_SET_GLOBAL`），循环 JIT 里所有上限都是 `var vN=g[N]`，V8 无法常量传播/把 `j*nIn+k` 做强度削减
  - 新增 `_collectConstInitVals`（识别 `CONST; [NOP]; SET_GLOBAL`）与 `_makeBakedLoopFn`（同时编译「字面量版 + 通用版」，调用时比较当前全局值：全部命中走烘焙版，否则走通用版——**静态判断失误也只会回退，不会算错**；守卫只在进入循环时执行）
  - 接入 `_precompileLoops` 与 run_fast 95/96 三处 loop-JIT 创建点
  - 效果：array 稳态 **3.0× → 1.8×**；`bench:vm:ci` 的 array **8.6ms → 4.9ms**（ceiling 23.5）；`bench/run.js` Seed-VM/JS **2.6×**
  - 测试：新增守卫用例（条件赋值 `if flag { n = 20 }` 后仍按真实上限执行），25 → **26** 项；quick/standard 全绿
  - 残余归因（隔离实验，反向对照）：函数级 `var`、while、复用计数器、闭包、写回都**不掉速**（1.62–1.72ms）。真正差异是**计数/累加器初值从 `g` 读**（`v9=g[9]`、`v10=g[10]` → 1.93–2.36ms）vs 本地常量初值（`v9=0`、`v10=0` → 1.64–1.95ms）——当前实现已经烘焙这些初值。**ABI 改造探针（数组按位置传参）无收益**（2.05–2.14ms vs 2.02–2.14ms），已放弃，不做 3 处创建点 + 4 处消费点的高风险改动
  - **口径修正（第三轮，重要）**：V8 对生成函数的优化采样按「循环进入次数」计，`warm=2/20` 时仍处分级编译期。`vm_vs_js --steady` 现在对 **JS/VM 强制 ≥60 次预热**（解释器一次 1–4 秒、compiled 每次 spawn node，保持原预热以免跑成几分钟），并把解释器一致性运行移到计量之后（避免 GC 污染）。修正后稳态：scalar **0.96×**、array **1.21×**、object 1.06×、method **1.02×**、ctor **1.66×**、fib 0.04×；`bench:vm:ci` 的 array **8.6ms → 1.94ms**。此前记录的「method 4.2× / ctor 6.0× / array 1.8×」等稳态数字均偏悲观，以本轮为准
- [x] **（2026-11-19 第二十二轮）for-in 融合循环（数组）**：
  - 归因：2 万元素 `for x in arr` 累加 **70.6ms** vs `while i < n { a[i] }` **23.7ms**（≈3×）。`for-in` 编译成 `GET idx; GET keys; CALL_BUILTIN('len'); LT; JUMP_FALSE`，回边是 `JUMP(60)`，而 run_fast 的回边扫描只认 `INC_GLOBAL_JUMP(128)`，于是整个循环被登记为 `nonLoopJumps`（当作普通 if），**完全拿不到 loop-JIT**
  - 实现：在 `case 61` 的 `JUMP_FALSE` 处识别该固定头部（`jifPos - 8` 起 4 条指令 + 常量 `'len'`），用 `_compileWhileBody` 编译循环体，生成 `while(vIdx<vKeys.length){…}` 的数组专用循环，按字节码偏移缓存在 `_forInJitCache`（换程序时随 `_loopJitCache` 一起清空）。函数带 `Array.isArray(vKeys)` 守卫，未命中返回 `false` 回退通用分派
  - 保守门控：循环体先按 `_forInBodyOpLen` 精确长度表预扫描，只放行直线代码与**体内前向分支**（`if` / `if/else`）；`break`/`continue`（跳转目标出体或回跳）、嵌套循环、调用、闭包、`return` 及表外指令一律回退。体编译用 `_compileGlobalLoop`（会把条件分支发射成 `if(...){...}` 与 `if(...){...}else{...}`；`_compileWhileBody` 会直接跳过 then 块）
  - 效果：2 万元素 for-in 累加 **70.6ms → 4.5ms（≈15.7×）**；10 万元素带 `if` 的筛选累加 **294ms → 9.5ms（≈31×）**；10 万元素 `if/else` 分支 **162.7ms → 6.2ms（≈26×）**；10 万元素嵌套 `if/else` **188ms → 6.3ms（≈30×）**；`bench/run.js` 各负载无退化，`bench:vm:ci` PASS（ctor 9–18ms、array 2.8–3.4ms）
  - 测试：`tests/unit/test-vm-loop-unroll.js` 26 → **40** 项（求和/命中缓存/空数组/break+continue/print 不丢输出/嵌套+函数内/换程序不复用缓存/体内 if、if-else、对象属性、嵌套 if 均一致且命中 JIT/越界元素按 null 运算/对象迭代命中且与回退一致）；quick/standard **1690 项全绿**
  - **元素读的 null 语义修复**：VM 的 `GET` 对越界/缺失返回 `null`（`a[9] + 1 === 1`），而 JIT 直接发射 `a[9]` 得到 `undefined`（`s + a[9]` 静默变 **NaN**，回退路径是 0）。现在循环体内数组下标 / 动态键读一律发射 `(x??null)`；**属性读故意不包**——它是方法调用接收者时 `(v5.get??null)()` 会丢 `this`（实测类构造循环变 NaN）。修复同时覆盖 while-JIT
  - 字符串/对象迭代也走同一条融合 JIT（`keys()` 恒返回数组，守卫本就成立）：5000 字符 `for ch in text` 计数 **28.9ms → 1.07ms（≈27×）**；对象迭代 JIT 与回退路径输出一致
  - `_compileGlobalLoop` 的 if 内联块改为**可递归**：`case 61` 递归编译 then/else 块，嵌套 `if`（含内部 `if/else`）现在能编进循环；同时补齐 `GET(52)` / `GET_CONST(172)`，`if obj.prop > x`、`if arr[i] > x` 这类分支也能编译（原先内联块不认识这两条指令 → 整个循环放弃 JIT）；while 侧同形状一并受益
  - 同轮顺带修复 `tests/unit/test-clc-symbols.js` 的误报：`dist/cli.js` 重建后，运行时宏 `sl_closure_box##N` 的 token 粘贴片段被当成符号引用；提取时跳过 `##` 片段（真正的 `sl_closure_box1` 仍单独校验）
  - 同轮排除项：整程序 JIT 不恢复。`run_fast` 第 162 行 `op === 255` 在 switch 前 `break`，`case 255` 的构建调用是**死代码**；强制构建还会因 `_makeBakedLoopFn` 包装函数被 `toString()` 内联而报 `__baked is not defined`，且 `print(expr)` 直接让 `canBuild=false`。该层只在同一份字节码重复执行时生效，收益面窄，维持停用

#### Language Server（2026-11-17）
- [x] `npm run lsp`：stdio JSON-RPC 服务（`src/lsp/server.ts`），文档内容来自 `didOpen` / `didChange`，被 `import` 引用的文件按需读盘并缓存
- [x] hover：节点稳定地址（`Program/statements[3]/body[0]`）、kind、own/subtree 哈希前缀、定义行
- [x] definition：标识符 → 声明（`fn` / `class` / `let` / `for-in` / `import`），支持向前引用
- [x] formatting：AST 打印器输出；源码含注释时退回保留注释的缩进整理，避免格式化删注释
- [x] 诊断（`textDocument/publishDiagnostics`）：词法 / 语法错误为 error；CLC 能力边界（`cap` / Agent 内置 / 柯里化调用）为 warning
- [x] 诊断与 CLI 共用同一份扫描与脱糖（`src/cli/clc_boundary.ts` / `src/cli/clc_desugar.ts`），不会出现"编辑器没问题、编译却报错"的分叉
- [x] 工作区索引（`src/lsp/workspace.ts`）：按 `import` 解析一跳目标文件，支持跨文件 definition / hover；模块解析口径与解释器一致（导入方目录 → 工作区根 → cwd，补 `.seed`），缓存按 mtime 失效
- [x] `import` 三种绑定形态都走同一条解析：裸 import、`{ a b }` 显式列表、`as m` + `m.a` 命名空间成员；`{ a }` 形式仍优先跳到库文件而不是 import 行
- [x] 重命名（`textDocument/prepareRename` / `rename`，`src/lsp/rename.ts`）：声明身份 → 声明文件 → 直接 import 它的文件；支持 fn / async / coro / macro / let-var-const 顶层值符号
- [x] 重命名保守策略：声明文件里存在任何同名局部绑定（参数、局部变量、for-in、lambda 参数、catch 参数、match 绑定）就**拒绝**，不产出半改的代码
- [x] class / interface / type 也参与重命名：类型注解在 AST 里不是节点，改为在所属顶层语句的行区间里按 token 定位；任何一处定位不到（如多行注解）就整体拒绝，绝不漏改注解
- [x] 大纲与工作区搜索（`textDocument/documentSymbol` / `workspace/symbol`，`src/lsp/symbols.ts`）：顶层声明 + 类 / interface 方法子节点；范围使用 parser 的 `endLine` / `endColumn`，工作区搜索复用 `seedFilePaths`，打开的缓冲区优先
- [x] 语义高亮（`textDocument/semanticTokens/full`，`src/lsp/semantic_tokens.ts`）：token 位置来自 lexer，叠加声明表（function / class / interface / macro / parameter / variable）与 `.prop` 成员访问；LSP delta 编码，legend 含 22 类
- [x] 引用查找与本地高亮（`textDocument/references` / `documentHighlight`）：复用重命名的「声明 → 声明文件 → importers」链路；声明、赋值目标、for-in 变量记为 Write，其余为 Read
- [x] 静态诊断（`src/lsp/static_analysis.ts`）：重复的顶层声明、未被引用的顶层声明、未使用的 import 名字；被 import 的文件视为模块导出（不报未使用），跨文件使用只扫同目录 + 已打开缓冲区，避免每次输入解析整个工作区
- [x] 快速修复（`textDocument/codeAction`，`src/lsp/code_actions.ts`）：删除未使用的顶层声明（`export` 包裹时删整条 export）、移除未使用的 import 项（只剩一项时删整行）；重复声明不提供自动修复
- [x] 折叠与选区（`textDocument/foldingRange` / `selectionRange`，`src/lsp/ranges.ts`）：折叠用语句 `line..endLine`（跨行才折叠，import 单独标记）；选区按 token → 节点祖先链 → 整文件逐层向外，相邻同范围自动合并
- [x] 工作区符号走 AST DB（`src/lsp/ast_db.ts`）：默认读工作区根 `.seedlang_ast.db`（也可用 `initializationOptions.astDb` 指定），只对 mtime 晚于入库时间的文件增量重解析；未保存缓冲区按 URI 覆盖；DB 不存在时退回内存索引
- [x] definition / references 复用 AST DB：声明位置由 `declaration_site` 表提供（名字 token 的精确行列），跨文件跳转不再解析目标文件；importer 发现改查 `Import` 边，未打开的文件不再逐个解析；DB 缺数据或有文件无法入库时自动退回原扫描逻辑
- [x] 符号表入库（`symbol_occurrence` + `src/lsp/symbol_table.ts`）：save/sync 时一次性记录声明、标识符、宏调用、for-in、成员访问、import 与类型引用（含无法定位的 `unresolved`）；references / rename / documentHighlight 统一从记录过滤，importer 文件只在打开时才解析
- [x] 回归测试 `tests/unit/test-lsp.js`（39 用例）
- [x] 位置元数据：parser 补齐 `Import.line`、表达式语句 `line`、全部语句 `endLine` / `endColumn`（类方法经 `parseFunctionDef` 直接返回，也一并补齐）

#### 跨语言集成
- [x] C++ Native Addon
- [x] Rust 绑定（Cargo）
- [x] Python 绑定
- [x] WASM 加载器
- [x] 外部函数接口 (FFI)

#### 测试
- [x] 全量测试套件 1500+ 测试用例（2026-11-18 实测 `--standard` 1653 项 / `--quick` 492 项全绿）
- [x] `Published Package Usability` 标记为 `serial`：与 CLC 编译并行时 npm install 曾连续卡到 300s 超时，现放到并行批次之后单独跑（本机 13–23s）
- [x] 性能基准测试（跨语言对比：JS/Python/Lua/C/C++/Rust）
- [x] 压力/并发/安全测试

---

### 🔴 进行中 — CLC 自举编译器

SeedLang 正在通过 **自举** (self-bootstrap) 构建自己的原生编译器。CLC (C Language Compiler) 是一个用 SeedLang 编写的 SeedLang→C 编译器，可以通过自身编译自己。

#### CLC 自举状态

| 里程碑 | 状态 | 说明 |
|--------|------|------|
| M0: 基础 C 编译器 (手写 C) | ✅ 完成 | `clc_cli_full.c` (104KB) — 完整编译器手写实现 |
| M1: 自举固定点 | ✅ 完成 | Seed 编译器自编译, SHA256 一致 |
| P1: 语法特性 | ✅ 完成 | let/block, and/or/not, 位运算, 进制字面量, for(;;) |

> **测试断言对齐（2026-11-17）**：`tests/unit/test-compile-to-c.js` 里 5 条布尔返回值断言原写 `1`/`0`，而 CLC 运行时早已与解释器一致地把布尔 `print` 成 `true`/`false`（`sl_runtime.h` 的 `print` 分支）。对齐后该套件从 118 passed / 5 failed / 1 skipped 变为 **123 passed / 0 failed / 1 skipped**。

#### CLC 待实现特性

| 优先级 | 特性 | 状态 |
|--------|------|------|
| P1 | `//` 单行注释 / `/* */` 多行注释 | ✅ 已支持（`tools/clc-bootstrap-acceptance.js` 的 `comment` 用例） |
| P2 | `try/catch/throw/finally` 错误处理 | ✅ **已完整**（2026-11-16 补齐最后两处）—— `throw expr` + `try/catch` + **`finally` 无条件执行**；`try/finally`（无 catch）在 finally 之后把异常**继续抛给外层**（此前会静默吞掉）；**未捕获异常写 stderr（`Runtime Error: <值>`）并 `exit(1)`**（此前是 `longjmp` 越界访问 `jmp_buf[-1]`，实测**段错误** exit 139）。**且 try 体内的 `return` 会先跑 finally**（C 的 `return` 直接跳函数出口，此前 match 分支里的 `return 7` 会跳过 finally）。验收：`npm run verify:clc-feature try`（8 条探针）+ `tests/unit/test-clc-try-finally.js`（8 项） |
| P2 | `import/export` 模块系统 | ✅ **已支持**（2026-11-16 复核，此前标"计划中"是过时的）—— 裸 `import`、`export` 透明、嵌套 import、循环依赖去重、无扩展名、上级目录全部通过。验收：`npm run verify:clc-feature import`（6 条探针全部 PASS） |
| P3 | `class` 类定义与继承 | ✅ **已支持** —— 构造（`init`）、字段、**方法分派**、`extends` **继承**、`super(...)` 构造转发、`super.m()` 父方法调用全部可用，并与解释器语义对齐。种子走动态 map 模型（方法表存进实例 map，`sl_v_call_method` 分派；`super` 在编译期解析到具体类）。验收：`npm run verify:clc-feature class`（12 条探针**全部 PASS**）；详见 `docs/CLC_CLASS_STATUS.md` |
| P3 | `match` 模式匹配 | ✅ **已完整**（2026-11-16 补齐三项）—— 字面量（数字/字符串/布尔）、通配 `_`、范围 `1..10`、或模式 `1 \| 3 \| 5`、守卫、**数组/对象解构（含嵌套）**、**`...rest`**、**类型模式 `x is int`**。此前：`...rest` 的长度条件写死 `==` 永远不匹配；嵌套解构不生成内层条件、把 `SlArray*` 当整数传给 `sl_arr_get`（gcc 拒绝整份 C）；`is int` 里的 `int` 不在类型名列表里，条件恒真抢走所有分支。验收：`npm run verify:clc-feature match`（15 条探针）+ `tests/unit/test-clc-match-patterns.js`（7 项） |
| P3 | `generics` 泛型 | ✅ **已支持**（2026-11-16 补齐多字段）—— 泛型函数、单/多字段泛型类、方法形参标注（`init(a: A, b: B)`）均可用。此前的缺口是构造调用点推断只按「形参序号」落地、且把形参名当字段名查，`init(a, b) { this.first = a }` 里字段留 `long long` 而形参被改成 `char*`。现补「形参 → 字段」映射表。验收：`tests/unit/test-clc-class-fields.js`（3 项）+ `tests/unit/test-interpreter-generics.js`（7 项） |
| P3 | 类字段类型标注 `value: T` | ✅ **已支持**（2026-11-16）—— parser 层此前把 `:` 当成"下一个字段名"的开头，`class Container<T> { value: T }` 直接报 `Parse Error at 2:8 - Expected property name`，**三条后端全部不可用**。现复用 `parseTypeExpression`，泛型实参 / 数组 / 可空等形态一并覆盖 |

> **已修复的 CLC 闭包缺陷（2026-11-16，第三轮）**：上一轮「未修」里写的
> 「CLC 闭包捕获是值复制」经实测**是误诊** —— 按引用捕获的机制本来就在，坏在捕获登记：
> `scanBodyLocals` 把顶层变量当成闭包自己的局部，生成遮蔽用的新变量，`ctx` 才成了 `NULL`。
> 本轮修完 6 处：顶层变量写穿（含 const 提升误把被写变量提成只读）、不逃逸的数组回调
> 按引用捕获函数内局部、零参数闭包的函数指针签名、类方法被当函数调用的形参推成
> `SlClosure`、闭包调用的指针实参转型、返回布尔的内置打印（`some/every` 打 `true` 而非 `1`）。
> 另修数组元素类型两处：回调形参统一走 `arrayElemTypeOf`（字符串元素此前被 `sl_itoa`
> 当成数字）、数组形参的元素类型从调用点推断（`fn joinAll(words)` + `joinAll(["a","b"])`）。
> 验收：`tests/unit/test-clc-closure-capture.js`（8 项，CLC 与解释器逐行比对）。
> 详见 `notes/clc-gap-audit.md §9`。
>
> **仍未修**（`notes/clc-gap-audit.md §5`）：浮点元素经闭包形参时小数被截断（位级传真会
> 破坏内联的 `map/reduce`，已回退）；数组里装类实例 / 闭包、闭包体内用 `this` 这一族；
> `scn_tree_traversal` / `scn_observable_pattern` 的闭包 ABI 错误已清零但仍有其他类型错误。
>
> **已修复的 CLC 类方法 / 闭包缺陷（2026-11-16，第四轮）**：
> 类方法的返回类型此前一律走全局 `exprType`，拿不到方法局部量与 `this.<字段>`，
> `Observable.map()` 被推成 `long long` → 调用方的 `doubled.get()` 落到内置 `sl_map_get`，
> 生成 `'undefined' undeclared`；`exprType` 里三张内置表还排在类方法查找之前，
> 用户类的 `get` / `map` 同名方法永远抢不过内置。两处已修。
> 另修方法内闭包的两类未声明符号：方法局部量不在 `currentFuncInitExprs`（现补查
> `funcLocalVarTypes`），以及 `this` 在闭包里就是方法形参 `self`、闭包函数没有它
> （现作为 `Sl<Class>*` 捕获字段放进 ctx）。验收：`tests/unit/test-clc-closure-capture.js`
> （10 项，逐行比对 CLC 与解释器）。`scn_observable_pattern` gcc 错误 12→7。
>
> **已知限制**：`scn_ultimate_json_object` 编译通过但输出 `ok-1`（期望 `ok-3`）——
> CLC 无法静态知道 JSON 字符串里 `data` 字段是数组，按字符串读使 `len` 得 1，属静默错值。
>
> **仍未修**：数组里装类实例 / 闭包、闭包存进数组后再调用、`subscribe` 的回调形参类型。
> 试过从调用点补形参类型，但会造出「类实例指针被 `sl_int` 装箱进 i32 数组」的静默错值，
> 已回退 —— 要修需连带字段数组元素类型与 `sl_ptr` 装箱，属独立课题。详见
> `notes/clc-gap-audit.md §10`。
>
> **CLC 映射字段类型主线（2026-11-16，第五轮）**：按全语料基线（见 `notes/clc-gap-audit.md §11`）
> 转去修占比最大的「整数/指针不匹配」。确认此前的结论是对的 —— 把形参从 `char*` 改成
> `SlMap*` 只会在类型推断里把错误挪位置；有效修法在 codegen：字段提示为字符串时，
> Member 兜底按 `.sval` 取而不是 `sl_to_int(...)`，并对静态类型不可信的对象补 `SlMap*` 强转。
> 另补「字符串内置首参是 `对象.字段` 时反推字段类型」。量化：`selfhost/clc/clc.seed`
> gcc 错误 **312 → 37**，全语料 int/pointer 错误行 **1504 → 1104**、
> gcc 干净文件 177 → 180（三个 JSON 场景首次编译通过）。
> 验收：`tests/unit/test-clc-map-field-types.js`（5 项）。详见 `notes/clc-gap-audit.md §12`。
>
> **CLC 函数签名一致性（2026-11-16，第七轮）**：用户函数调用处按**已知**的被调形参类型
> 补位级转型（形参与实参类型不一致时不猜函数签名，只对已知签名做转换），
> `char*` 返回函数的数字返回分支统一按 `char*` 声明临时量。
> `selfhost/clc/clc.seed` gcc 错误 **37 → 12**、`clc_cli_full.seed` **167 → 59**；
> 相对全语料初始基线：int/pointer 错误行 **1504 → 904**，gcc 干净文件 **177 → 181**。
> 剩余 12 条是局部变量容器类型不一致（`SlArray*`/`SlSet*` ↔ long long），属独立课题。
> 详见 `notes/clc-gap-audit.md §13`。
>
> **完整 CLI 自举（2026-11-16，第八轮，部分）**：新增运行时 `sl_arr_includes_val`
> 按 `SlValue` 类型比较数组元素（字符串 strcmp、浮点按值、其余按位），
> 修掉函数式 `includes` 对字符串元素恒 false 及 9 条类型错；
> `clc_cli_full.seed` gcc 错误 **59 → 50**。剩余 50 条含 12 条源于种子源码把 AST 节点
> 当代码字符串用的多态写法（`gMatchCond(pat subj)` 里 `subj` 是 map 却被字符串拼接），
> CLC 类型系统无法表达，需显式 AST→源码转换，属独立课题。详见 `notes/clc-gap-audit.md §14`。
>
> **已修复的 CLC 代码生成缺陷（2026-10-15）**：本轮修掉 4 条，均见 `docs/CLC_CODEGEN_FIXES.md`。
>
> 1. **§7 F** `m["k"] = v` 会把 map 变量误判成 int 数组（多键时静默给错值）；
> 2. **§7 E** int 数组越界下标无边界检查（裸读堆，实测读出垃圾值）；
> 3. **§7 G** `len(<map>)` 与解释器不一致（CLC 静默返回 0，现改为与解释器同样报错）；
> 4. **§8 H** 编译器自身的全局量被函数局部量**遮蔽**（`gIntArrays` 推断结果被整份丢弃）；
> 5. **§9 I** `&&` / `||` 不求值短路 —— 这是 G 变严格后**自举链 gen3 断裂**的直接原因。
>    后已进一步改为 GNU 语句表达式，同时把**值语义**也对齐解释器（`0 && 5` 得 `0` 而非 `false`）。
>
> 另修一处**解释器**自身的缺陷（§13）：`super` 原先按「实例的父类」解析，三层继承时无限递归栈溢出，
> 现改为按「方法所属的类」解析。
>
> 自举三条路径现状：A `20/20`（且**生成的 C 逐字节相同**）、B `13/13` + **逐字节不动点（gen4）**、C `18/18`；
> 冒烟 `9/9`（**严格模式 `SEED_CLC_BOOTSTRAP_STRICT=1`，0 skipped** —— 默认模式下定点项会在哈希不等时静默 SKIP）。
> 另修了测试框架的一个假失败：`compileToJS Output Test` 因默认 120 s 超时抖动（本身需 ~106–120 s），
> 已显式放宽到 300 s（`tests/test-suite.js`）。

> **已修复的解释器缺陷（2026-11-16，第二轮）**：默认后端在多处反而落后于 CLC，本轮补齐 6 项 ——
> `finally` 从未执行（`executeTry` 解析了 `finallyBlock` 却从不读）；`match` 的对象解构报
> `Cannot read properties of null`、`...rest` 恒不匹配、`is int` 恒不匹配、守卫看不见绑定；
> 泛型函数普通调用报 `Cannot call non-function: genericFunction`；**方法式内置调用整块缺失**
> （`arr.map(f)` / `s.upper()` 一律 `Cannot call non-function: null`，且 `forEach` 内置根本不存在、
> `reduce` 只认 `(arr, init, fn)` 一种实参顺序）。
> 验收：`tests/unit/test-interpreter-{match-patterns,generics,methods}.js`（16 + 7 + 11）、
> `tests/unit/test-try-catch-control-flow.js`（17）。详见 `notes/clc-gap-audit.md §8`。
>
> **已修复的解释器缺陷（2026-10-15）**：`return` / `break` / `continue` 写在 `try` 块内时，
> 解释器曾把它们当成异常吞进 `catch`（例如 `fn f(x) { try { if x > 0 { throw "p" } return "ok" }
> catch(e) { return "caught:" + e } }` 在 `f(-1)` 返回 `caught:[object Object]` 而非 `"ok"`）。
> 根因：`executeTry` 的 `catch (e)` 无差别捕获了 `ReturnSignal` / `BreakException` /
> `ContinueException` / `YieldSignal` 这些**控制流信号**。现已在 `src/core/interpreter.ts`
> 中放行这四类信号。回归测试：`tests/unit/test-try-catch-control-flow.js`（11 例）。

---

## 短期计划 (P1-P2, v2.1)

### P1: 注释支持
- `//` 单行注释
- `/* */` 多行注释 / 行内注释
- 在 tokenizer 中跳过注释内容

### P2: 错误处理 + 模块系统
- `try/catch/throw` 完整语义
- `import` / `export` 模块加载
- 运行时错误传播

---

## 中期计划 (P3, v2.2-v2.3)

### P3: 面向对象 + 高级特性
- `class` / `init` / 方法定义 / `this`
- 类继承 / `super` 调用
- `match` 模式匹配（值匹配、类型匹配、解构）
- `generics` 泛型函数与类
- `interface` / `impl` trait 系统

### 编译器优化
- 更多 JIT 优化（逃逸分析、内联提升）
- CLC 编译产物性能对标 GCC -O2
- [x] 增量编译缓存（CLC 与 JS 后端代码生成，`--clc-cache` / `--js-cache`）
- [ ] 子树级增量复用（AST DB 已具备 `subtree_hash` 与稳定地址）
- LSP 语言服务器协议

---

## 长期愿景 (v3.0+)

### 语言演进
- 类型推断增强（全程序类型推导）
- Algebraic Effects（代数效应）— 2026-11-17 评估：先以运行时能力注册（`cap`）满足 DI / mock / 重试 / 审计；带 continuation 的完整版本等可恢复需求出现后再评估
- 结构化并发
- 编译时计算 (comptime)
- 元编程（编译期反射）

### 生态系统
- 标准库扩展（HTTP、数据库、加密、机器学习）
- 包注册中心 (registry)
- CI/CD 集成
- 云函数运行时
- IDE 深度集成（JetBrains / VS Code 高级功能）

### 性能
- 全 AOT 编译路径
- LLVM 后端探索
- ThreadSanitizer / AddressSanitizer 集成
- 编译产物大小优化（< 100KB 最小二进制）

---

## 发布节奏

| 版本 | 预计 | 主要内容 |
|------|------|----------|
| v2.0.0 | ✅ 已发布 | 多运行时、双编译后端、完整工具链 |
| v2.1.0 | 规划中 | P1-P2 完成，CLC 注释+错误处理+模块 |
| v2.2.0 | 规划中 | P3 前半（class / match） |
| v2.3.0 | 规划中 | P3 后半（generics / interface） |
| v3.0.0 | 远期 | 全特性 CLC，生态建设 |

---

## 贡献指南

欢迎贡献！详见 `CONTRIBUTING.md`。开发流程：

1. Fork 仓库
2. 创建特性分支
3. 修改代码 + 添加测试
4. 运行 `npm test` 确保全量通过
5. 运行 `node bench/run.js` 确保性能无退化
6. 提交 Pull Request

---

## License

MIT © 2026 SeedLang Team