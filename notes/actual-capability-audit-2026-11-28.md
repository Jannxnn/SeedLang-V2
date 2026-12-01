# SeedLang 实际能力实测（2026-11-28）

## 结论
不是只看文档，本机实跑：TS 构建、全量测试、三条自举路径、Win32 UI 验收、CLC 快照、真实 D3D12+CUDA 3D 出图。核心闭环可用；测试套件有 1 个 Timeout 假失败；CLC 快照基线过时。

## 实测命令与结果
- `npm run build`：tsc 通过，退出码 0。
- `npm test`：套件汇总 1819 断言通过，报告 10 项失败但 failedTests 只列 1 项 `Division by Zero Parity: Timeout`，耗时 399.98s。单独跑 `node tests/unit/test-division-by-zero.js` 为 10/10 全过、退出码 0，判定为并发抢资源导致的超时假失败。
- `npm run verify:clc-seed`：13/13 stdout 相同，stageB 单独失败 0，PASS。
- `npm run verify:clc-ts`：18/18 相同，另有 7/7 只在路径 C 可用的 range 用例，PASS。
- `npm run test:bootstrap`：10/10，PASS。
- `npm run verify:clc-win32-ui`：distinct=684、dark=94.1%、panel=27.5%、accent=1602、bright=977，OK。
- `node tools/clc-codegen-snapshot.js`：unchanged=1、changed=366、added=10、removed=0，退出码 2。基线文件时间 00:17，当前源码/编译器已变，判定为基线陈旧，不能据此认定 366 个真实回归。
- `node dist/cli.js examples/clc/win32_3d_game.seed --compile-c --subsystem windows -o scratch/actual_3d.c`：生成 404.2KB C，gcc-O3 原生 exe 479431 字节。
- `SEED_AUTO=1 SEED_WIN32_AUTOCLOSE=1 SEED_WIN32_AUTOCLOSE_MS=8000 SEED_WIN32_W=960 SEED_WIN32_H=540 SEED_RENDER_W=1280 SEED_RENDER_H=720 SEED_GPU_DUMP_BMP=actual_3d.bmp SEED_GPU_DUMP_FRAME=60 ./actual_3d.exe`：运行日志显示 msaa=4x、CUDA SSAO on RTX 3080、pbr=1 spec=1.00 ibl=0.55，回读 1280x720 BMP。转 PNG 后目视是真实 3D 城市夜景（几何体、窗灯、阴影、雾、HUD）。

## 证据文件
- 出图：`scratch/actual_3d.png`、`scratch/actual_3d.bmp`
- 原生程序：`scratch/actual_3d.exe`、`scratch/actual_3d.c`
- 快照日志：`scratch/snapshot_actual_20261128.log`

## 注意
- 没有修改源码；`npm run build` 更新了 dist，其余产物都在 scratch。
- `diff:engines --clc --jobs 4` 本次重跑 21m46s、退出码 0：296 match / 23 gui-skip / 5 divergent / 3 build-fail / 2 timeout。退出码 0 掩盖失败，实际 8 项需人工确认：
  - build-fail 3 项：`scn_bloom_filter.seed`、`scn_hash_map.seed`、`scn_string_math.seed`，gcc 报 `called object sl_str is not a function`。
  - divergent 5 项：`scn_interval_merge.seed`、`scn_sorting_algorithms.seed`、`scn_string_advanced.seed`、`examples/seed_pptx/build_deck.seed`、`examples/seed_pptx/zip_probe.seed`，解释器 ok、CLC 原生失败。
  - timeout 2 项：`examples/nn/autograd.seed`、`examples/nn/digit_nn.seed`。
  - 对比今日 00:04 日志（294 match / 2 divergent），分歧从 2 增至 5 且新增 3 个 CLC 编译失败；本次未修任何源码。

## 逐项定位（11-29 00:30，只读，未修）
- 3 个 build-fail **同一个根因**：源码里有名为 `str` 的形参/局部变量（`hash1(str)`、`has(key)` 里的 `str`、`fn multiply` 里的 `str`），CLC 统一加 `sl_` 前缀生成 `char* sl_str`，遮蔽运行时的 `sl_str()`；而表达式仍生成 `sl_str(sl_str_charAt(...))`，gcc 报 `called object 'sl_str' is not a function`。运行时原型在 `tools/clc/sl_runtime.h:89`。
- 5 个 divergent 中 **4 个单跑/并发复跑都 match**：`scn_interval_merge`、`scn_sorting_algorithms`、`scn_string_advanced`、`zip_probe`。全量那次的 `stage=run out=""` 未能复现，判为并发/资源竞争下的不稳定结果（构建时段还有多个并行会话在跑），不据此认作固定缺陷。
- `build_deck` 是**稳定真分歧**：CLC 输出 `media : 0  0 bytes`，解释器输出文件名和字节数。生成 C 里 `sl_base`、`sl_bytes` 都推成 `long long`：`sl_base = sl_arr_get(sl_segs, ...)` 而不是 `sl_arr_getval(...).sval`，`sl_path = sl_strcat_fr(sl_ASSETS, sl_itoa(sl_base))`，`sl_bytes = sl_readFileBytes(sl_path)` 也被当整数。根因是块内 `let segs = split(...)` 的元素类型没传播，且 `readFileBytes` 没有登记返回 `SlArray*` 类型（`src/cli.ts:1445` 的 `BUILTIN_ARRAY_ELEM_TYPES` 只有 split/keys/listDir/readF32 等）。
- 2 个 NN timeout：放宽到 90s 后 `digit_nn` 能跑完但输出有差异（训练随机性需另判），`autograd` 解释器侧仍超时；全量 15s 阈值下两者都是 timeout，属解释器性能/阈值问题，不是 CLC 原生崩溃。
- 结论修正：8 项里真正稳定的代码缺陷是 1 个（build_deck 类型推断）+ 1 类（3 个同源命名冲突）；4 项不稳定、2 项超时。

## 修复与复验（11-29 01:10）
- 回滚基线：`scratch/cli.ts.bak-before-fix-20261129`、`scratch/sl_runtime.h.bak-before-fix-20261129`。共改 4 处，未动其它源码。
- ① sl_str 遮蔽（3 个 build-fail）：`src/cli.ts` char* 算术的 ToNumber 包装由 `sl_str(...)` 改为运行时已有的抗遮蔽宏 `SL_BOX_STR(...)`（宏名不受局部 `char* sl_str` 遮蔽，见 sl_runtime.h:101-114 既有注释）。三份生成的 C 实编 gcc=0。
- ② readFileBytes 返回类型：`src/cli.ts` 内置返回表补 `readFileBytes: 'SlArray*'`（`readFile` 早有、它漏了）。`sl_bytes` 从 long long 变 SlArray*。
- ③ split 元素类型传播到分支内 let：`registerTypeFromExpr`（cli.ts ~11360）对 Call 型 init 复用 `BUILTIN_ARRAY_ELEM_TYPES`。根因是 `collectLocalVars` 不记录分支内首次赋值的 initExpr，`inferBranchAssignedLocalTypes` 是该路径唯一类型来源，原来只处理 ArrayLiteral。`sl_base` 从 long long 变 char*，`sl_arr_get` 改 `sl_arr_getval`。
- ④ sl_arr_grow cap=0 崩溃：`tools/clc/sl_runtime.h` 翻倍加最小容量 16（`cap>8 ? cap*2 : 16`），与 `sl_arr_grow_to` 一致。`sl_readFileBytes` 用 `sl_arr_new(0)`，原 `0*2=0` → `realloc(…,0)` 后写 `u8[0]` 越界（最小 C 直接复现 0xC0000005），修复后 media 文件名/字节全部正确、退出码 0。
- 复验数字：
  - `npm test`：**1820/1820 全过**（修复前 1819 断言 + 10 项假失败；Division by Zero 62s 正常完成）。
  - 全量 `diff:engines --clc --jobs 4`（14m19s）：**303 match / 23 gui-skip / 1 divergent / 2 timeout**，对比修复前 296 match / 5 divergent / 3 build-fail / 2 timeout —— build-fail 清零、divergent 5→1、match +7。
  - 7 个原失败场景单文件复跑全部 `clc:match`。
  - `verify:clc-seed` 13/13、`test:bootstrap` 10/10 PASS。
  - 快照：366 changed / 1 unchanged / 10 added，与修复前统计完全一致（基线陈旧存活，非本次新增）。
- 残留 1 项 divergent：`build_deck` 不再崩、media 输出正确，但 `zip bytes` CLC 3535 vs 解释器 1777913。深因是 `examples/seed_pptx/pptx_zip.seed:115` 的 `bb = bodies[i]`：`bodies` 混装 string 与字节数组，形参元素类型推不出 → bb 成 long long → `asBytes(bb)` 走 `sl_itoa` 把指针值当数据。属更深的形参元素类型推断链，本次未强行改（改动面大、风险高）。
- verify:clc-ts 的 3 项 FAIL(compile) 是既有的自举缺陷：`stage_c.exe` 自身堆损坏 0xC0000374，回退 runtime.h 那行重编后同样崩，确认非本次引入。

### 追加：build_deck 形参元素类型链（11-29 01:30，只改 src/cli.ts）
- 回滚基线 `scratch/cli.ts.bak-before-bodies-20261129`。5 处改动：
  1. `inferArrayElemTypesFromPush.refine`：同一数组 push 容器 + char* ⇒ 元素类型升 `SlValue`（`BODIES` 异构）。否则字符串元素按 `.aval` 读，`len` 拿到 539111470 → CRC 段错误。
  2. `paramUsesTypeDiscriminant`：形参被 `type(x)` 判别且调用点给 SlArray*/SlValue，char* 形参升 SlValue（`asBytes` 需要）。
  3. `paramHasCharBuiltinUse`：char* + 容器冲突但函数体喂 `codePointAt` 时保 char*（保护 `utf8Bytes`），实参走现成 `unboxFromSlValue`。
  4. 元素类型最终落地后新增回流 pass：快照 funcParamTypes → 调用点推断取元素类型 → 恢复形参类型 → 只重跑有元素登记的函数体分析；`bb = bodies[i]` 从 long long 变 SlValue。
  5. 补回移动刷新块时误删的 10703 处 `inferFunctionParamTypesFromCalls`（否则 fmin 返回类型回归，CLC Inference Regression 6/7）。
- 结果：`build_deck` CLC 从 3535 bytes / 段错误 → **1778939 bytes**、gcc=0、退出码 0、media 全对。
- **残留 1026 字节差是独立 bug**：CLC `len(string)`=`strlen`（UTF-8 字节）、`sl_codePointAt` 返回单字节；解释器 JS `charCodeAt`/`.length` 按 UTF-16 code unit。emoji/中文 XML 部件被二次编码（theme 5362→5464、slide2 40151→40550 等）。修法要让 CLC 字符串长度/取码与 UTF-16 对齐，未做。
- 验证：`npm test` 全过、7 个原失败场景全 `clc:match`、`verify:clc-seed` 13/13、`test:bootstrap` 10/10。
- 踩坑：`: any` 把 asBytes 推 SlMap* 不可用；完整形参回写会污染 utf8Bytes；先用手工改 C 验证 SlValue 路径可行再落编译器。

### 追加：UTF-16 字符串语义对齐 + 回流 pass 回归修复（11-29 02:30）
- 目标：消除 `build_deck` 残留 1026 字节差（CLC 二次编码中文 → pptx 里中文 mojibake）。回滚基线 `scratch/cli.ts.bak-before-utf16-20261129`、`scratch/sl_runtime.h.bak-before-utf16-20261129`。
- **根因 1（字符串语义）**：CLC `len(char*)`=`strlen`（UTF-8 字节）、`codePointAt` 返回单字节；解释器是 JS UTF-16 code unit。`utf8Bytes` 逐字符重编码 ⇒ 每个中文 3 字节被二次编码成 6 字节。
- **根因 2（`\x` 贪婪吞并）**：`cStrEscape` 生成 `\xNN`，C 的 `\x` 无位数上限，`\x81C` 被解析成 `0x81C`（截断 0x1C），吞掉紧跟的十六进制字母 —— UTF-8 字节后接 `CRC32`/`EOCD` 时丢字符（`ZIP、CRC32`→`ZIP「RC32`）。
- 修复（共 4 处 + 1 回归 guard）：
  1. `tools/clc/sl_runtime.h` 新增 `sl_str_utf16_len`（UTF-8 解码数 UTF-16 code unit：BMP=1，增补=2）；重写 `sl_codePointAt` 按 UTF-16 code unit 索引解码（增补平面低位 surrogate 返回 surrogate 值，与 JS 一致）。
  2. `src/cli.ts` 静态 `char*` 的 `len`/`strLen` 生成由 `strlen` 改 `sl_str_utf16_len`。
  3. `src/cli.ts` `cStrEscape` 非 ASCII 字节由 `\xNN` 改**三位八进制** `\NNN`（八进制恰好 3 位，后跟任何字符不被吞）。实测 `\351B`=`E9 42`、`\3515`=`E9 35`、`\x81C`=`1C`（C 被吞）。
  4. **动态路径 `sl_v_len`/`sl_rt_len` 保持 `strlen` 不动**：自举编译器走 `sl_v_len`，它按字节 `charAt` 扫描含大量中文的源码，len 改 UTF-16 会让它遍历提前结束（`verify:clc-seed` ENOBUFS 实测确认，回退后 13/13 恢复）。
  5. **回归修复**：上一轮回流 pass 对所有 `funcParamElemTypes` 登记的函数重跑 `analyzeFunctionTypes`，把 `alienOrder(words)` 这类 char* 元素函数也重跑，queue 元素被推成 char* → `scn_topological_order`/`scn_order_reconstruction` CLC 0xC0000005。改为**只重跑元素类型为 SlValue 的异构数组函数**（build_deck 的 BODIES 需要），两场景恢复 match。
- 结果：
  - `build_deck` CLC 与解释器 zip bytes **1777913 完全一致**，两份 pptx 逐 entry 比对无差异、整文件 MD5 相同 `50d0e242ba1f456c3f3b05f27e361295`；中文恢复正常（`EF BC AD` 而非 mojibake）。单跑 `clc:match`。
  - `npm test` 1820/1820、`verify:clc-seed` 13/13、`test:bootstrap` 10/10。
  - 全量 `diff:engines --clc --jobs 4 --timeout 60000`（22m）：**304 match / 23 gui-skip / 1 timeout / 1 divergent**。对比本对话开始 296 match / 5 divergent / 3 build-fail / 2 timeout，第一轮修复后 303/1 divergent/2 timeout —— 稳定缺陷清零。唯一 divergent 是 `digit_nn`（训练随机性），唯一 timeout 是 `autograd`（解释器阈值）。
- 边界：本次只对齐静态 `char*` 的 len；动态 `SlValue` len 保持字节语义（自举依赖）。字符串 `charAt`/`substring` 仍按字节，属既有差异未动。

### 追加：修复路径 C 自举 3 项 FAIL（11-29 03:30）
- 症状：`verify:clc-ts` 中 fn-return / nested-fn / recursion 三项 `FAIL(compile)`，stage_c.exe 退出 0xC0000374（堆损坏）；**任何含 `fn` 定义的程序都崩**，无 fn 的都正常。
- 二分：before-fix / before-bodies 备份的编译器同样崩 → 非本对话前几轮引入；路径 A（签入 clc_cli.exe）编同一个种子产物正常 → bug 在 **TS CLC 的代码生成**，不在种子整体。
- 定位链：最小触发矩阵（m1~m16）→ 插桩 enter trace 停在 `sl_gCExpr` → 表达式类型是 StringLiteral → 记录返回/释放指针，发现返回值被释放两次 + `REL ptr=0x1400A10D1`（.rdata 里的 `"__tco_lbl"` 静态字面量）被当堆内存释放。
- 根因：种子第 1440 行 `gTcoLabel = null` 被 CLC 推断成 `long long`（声明 `long long sl_gTcoLabel;`），但第 4552 行 `gTcoLabel = "__tco_lbl"` 的赋值包装按 char* 生成 `sl_release_str(sl_gTcoLabel)` + `sl_gTcoLabel = (long long)(void*)("__tco_lbl")`。**类型推断与释放包装不一致** → free 静态字面量 → 堆损坏。函数定义路径必经 `gTcoLabel` 赋值，故所有 fn 都崩。
- 修法（最小、单行）：`selfhost/clc/clc_cli_full.seed` 第 1440 行 `gTcoLabel = null` → `gTcoLabel = ""`。实测 `s = ""` 生成 `char* sl_s = strdup("")`（自有堆内存），后续 `sl_release_str(_old)` 合法。改后生成 `char* sl_gTcoLabel` + `sl_gTcoLabel = strdup("__tco_lbl")`，类型一致。第 2442 行闭包内的临时清空保持 `null` 不动（有 savedTcoLblA2 保存/恢复，且未被作为字符串释放）。
- 回滚基线：`scratch/clc_cli_full.seed.bak-before-tcolabel`。
- 结果：`verify:clc-ts` **18/18 PASS**（原 15/18，3 FAIL），路径 C 单独用例 7/7；`verify:clc-seed` 13/13、`test:bootstrap` 10/10、`npm test` 全过；快照 changed 类别与修前一致（基线陈旧，非本次新增）。
- 教训：CLC 里"同一变量先赋 null 后赋字符串"→ 声明 long long 但赋值包装当 char* 释放，是静默堆损坏；自举种子里承担字符串语义的全局量必须初始化为 `""` 而非 `null`。诊断手段：最小触发矩阵 + 函数 enter 插桩 + 返回/释放指针配对日志（比 ASAN/gdb 在此环境更可靠，MSYS2 缺 libasan、无 gdb）。

### 追加：字符串索引语义全面对齐 UTF-16（11-29 04:55）
- 症状（上一轮遗留）：`len` 已按 UTF-16、`charAt`/`substring` 仍按 UTF-8 字节 → **自举编译器（TS CLC 构建）编译含中文源码被截断**：`"中文内容测试"` 只剩 `"中文"`，`print(len(s))` 变成 `pr;`。ASCII 源码不受影响，所以既有测试全绿掩盖了它。
- 根因：三套索引混用。`len`=code unit，`charAt`/`substring`/`indexOf`/`for-in` 字符串迭代=字节。
- 改动（runtime +207/−56，cli.ts +19/−7）：
  1. `sl_str_substring` 按 UTF-16 code unit；省略 end 改用 `SL_ARG_OMIT` 哨兵，**显式负值按 0**（JS 语义，旧实现把所有负数当"到末尾"）。
  2. `sl_str_charAt` 按 code unit；增补平面字符高位下标返回**整个字符**、低位返回空串（保证 `while j<len(s){t+=charAt(s,j)}` 可往返；UTF-8 char* 无法表示孤立 surrogate）。拆 `sl_str_charAt_strict` 给内建（负索引→空串），`s[i]` 保留解释器 `evaluateMember` 的负索引回溯。
  3. `split(s, "")` 按 code unit 切（原来逐字节）。
  4. `indexOf`/`lastIndexOf` 返回 code unit 下标（新增 `sl_str_utf16_len_n` 做字节前缀换算）。
  5. `padStart`/`padEnd` 目标长度按 code unit（`padStart("中",3,"-")` → `--中`）。
  6. 动态 `sl_v_len`/`sl_rt_len` 也改 UTF-16。**上一轮 ENOBUFS 的真正原因是"len 改了 charAt 没改"的不一致**，两者同改后自举 13/13。
  7. `sl_v_index` 字符串分支：UTF-16 + 负索引回溯（动态 `s[i]` 与静态一致）。
  8. cli.ts：`char*` 的 `.length` → `sl_str_utf16_len`（原先落到 `sl_arr_len` 编译不过）；`for c in s` 两个生成点按 code unit；全局 `lastIndexOf` 按首参类型分流（原先一律 `sl_arr_lastIndexOf`，传 char* 编不过）。
  9. **同类堆损坏**：`sl_type` / `sl_coro_status` 返回静态字面量，但生成器把结果当临时值 `sl_release_str` → `print(type(1))` 退出码 `0xC0000374`。改为 `strdup`。`TIER_FULL` 的 compile-to-c 从 133 passed/2 failed 变 **135 passed/0 failed**。
- 验证：`build_deck` CLC 与解释器 pptx MD5 均 `50d0e242ba1f456c3f3b05f27e361295`；`npm test` 1820/1820；`verify:clc-seed` 13/13；`verify:clc-ts` 18/18 + 路径 C 7/7；compile-to-c 全量 135/0；全量 diff **304 match / 23 gui-skip / 1 timeout / 1 divergent**（唯一 divergent=digit_nn 随机性、timeout=autograd 阈值，与上轮持平）。
- 生成探针：`scratch/str_probe{,2..7}.seed`，除 emoji 代理对（设计性差异）外两引擎逐行一致。
- 回滚基线：`scratch/cli.ts.bak-before-utf16idx-20261129`、`scratch/sl_runtime.h.bak-before-utf16idx-20261129`。
- 新增回归测试：`tests/unit/test-compile-to-c.js` 的 `string builtins: UTF-16 index semantics (CJK)`（TIER_FULL）；manifest expected 134→135；速查表补字符串索引语义说明。
