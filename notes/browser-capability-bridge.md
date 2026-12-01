# SeedLang 浏览器能力桥结论（2026-11-30）

结论先行：用 SeedLang 驱动真实浏览器，可行且低成本，正解是 capability 桥，而不是自绘 HTML 查看器或内嵌 WebView2。这一篇是上一轮「CLC 迷你浏览器实验」的后续修正：那个实验证明的是自绘 GUI，本篇才是 AI 驱动的正路。

## 三条路线对比

路线一，自绘 HTML 查看器：CLC Win32 DIB 自绘，indexOf/substring 解析标签。结论是玩具，无 CSS/JS/DOM，只能看预抓静态页，对 AI 驱动零价值。

路线二，内嵌渲染引擎：WebView2/CEF 加 C ABI DLL 加 builtin 映射。这是给人看的浏览器，AI 驱动不靠看像素；代价大，不建议。

路线三，capability 桥（采用）：宿主注册 browser 星号系列 handler，Playwright 在 worker 线程跑。真实 Chrome，AI 读 DOM 并发动作；编译器和运行时一行不改。

## 关键约束与解法

cap() 走 CapabilityRegistry.performOrThrow，必须同步返回，handler 返回 Promise 会直接抛错（源码 src/core/capabilities.ts 第 70 至 79 行）。

Playwright 全异步。解法：worker_threads 持有浏览器，主线程用 SharedArrayBuffer 加 Atomics.wait 同步等结果；worker 侧用 Atomics.waitAsync，避免阻塞自身事件循环。

JS 与 Seed 值自动转换：jsToSeed 把 JS 对象转成带 properties Map 的 Seed 对象（src/core/interpreter.ts 第 6909 行）。所以 cap() 返回的对象在 Seed 里直接以点号取字段，例如 page.title、snap.links，无需手工拆包。

主线程自己 Atomics.wait 没问题，解释器本来就同步执行。

## 已实现

本次新增文件，未碰 src、dist、package.json：

tools/seed-browser-bridge.js —— 主线程注册 browser.navigate / snapshot / click / fill / press / eval / screenshot / back / viewport / close，外加 llm.chat（mock 或真实）；worker 用 playwright-core 驱动系统 Chrome。

examples/browser/agent_browser.seed —— 完整 AI 循环：navigate 到 snapshot，llm 决策，click，screenshot。

依赖 playwright-core 1.65.1，用 npm install --no-save --no-package-lock 安装，不改清单。

## 实测证据

运行命令：node tools/seed-browser-bridge.js examples/browser/agent_browser.seed

输出：
navigated status=200 title=Example Domain
snapshot: 1 links, 0 inputs
decision: action=click reason=goal 匹配: help
clicked -> https://www.iana.org/help/example-domains
after title: Example Domains
screenshot: 绝对路径 build/agent_browser.png
done
exit=0

截图 build/agent_browser.png（1280×800）是真实 IANA 页面渲染，非自绘。

node tests/unit/test-capabilities.js：17/17 通过。

真实 LLM 路径：设置 SEED_LLM_URL 就把 llm.chat 从 mock 切到 OpenAI 兼容 POST，在 worker 里 fetch，不阻塞主线程；Seed 脚本不用改。

## 多步 agent 与表单（2026-11-30 追加）

新增 examples/browser/agent_browser_multistep.seed 与本地页面 examples/browser/pages/agent_form.html，不依赖网络。while 循环里 snapshot 到 llm.chat 决策到动作执行反复跑，直到 stop 或步数上限 8。mock 规划器升级成状态机，读整个 snapshot 而不是只读链接：页面含 QUERY_RESULT 标记就 stop；有空输入框就 fill；有已填输入框就 press Enter；否则按 goal 挑链接。navigate 支持本地相对路径，桥内部解析成 file 协议 URL。

实测输出：
step 0: fill - 发现空输入框，填入关键词
step 1: press - 关键词已填，回车提交表单
step 2: stop - 目标达成：页面已出现查询结果
done=1 steps=2，结果文本含 QUERY_RESULT=SeedLang，截图 build/agent_multistep.png，exit=0。

单步版复跑仍通过（status=200，1 links，点击 iana.org 成功），mock 改动无回归。

## 真实 LLM 闭环（2026-11-30 再追加，关键）

本地 Ollama 在 11434 跑着（qwen2.5:3b 等 10 个模型），设 SEED_LLM_URL 加 SEED_LLM_MODEL 即可接真模型。首跑暴露三个真问题，全是接真模型才看得到的：

坑一，冷启动超时：首调 60 秒超时，直接 curl 端点 15 秒才回（模型加载），热身后 471ms。解法：llmCall 专用超时放宽到 180 秒，浏览器操作仍 60 秒。

坑二，selector 幻觉：qwen2.5:3b 凭空造了页面不存在的 a[href='agent_form.html']，点击超时。解法：不让模型自由生成 CSS selector，改成做选择题——候选带编号（INPUT 0 / LINK 1），模型只返回 target 索引，宿主翻译成 selector 并校验索引范围，越界直接报错。Seed 脚本不用改。

坑三，状态判断不稳：模型反复 fill 八轮不提交，或填完直接 stop。解法：宿主做状态一致性校验（模型给建议，宿主掌舵）：页面有 QUERY_RESULT 标记时非 stop 强制改 stop；无结果但输入框已填时 stop 改 press Enter；输入框还空时 stop 改 fill；已填却给 fill 改 press。这是生产 agent 的常规护栏，不靠模型自觉收敛。

真模型实测（qwen2.5:3b，护栏介入一次）：
step 0 fill - 填入关键词 SeedLang 到搜索框
step 1 press - 护栏：关键词已填但未提交，强制回车
step 2 stop - QUERY_RESULT 包含目标关键词
done=1 steps=2，QUERY_RESULT=SeedLang，exit=0。

三模式回归全绿：mock 多步、真 LLM 多步、单步 mock 都通过。worker 保留 llm start/response/decision/guardrail 日志，方便观测小模型行为。

## 云端 API 闭环（2026-11-30 再追加，显卡忙时的正解）

本地显卡被占用时不要跑本地大模型。桥补了 API key 支持：读 SEED_LLM_API_KEY / SEED_LLM_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY（按序取第一个），非空时加 Authorization: Bearer 头；不设 key 时行为完全不变，Ollama 路径不受影响。key 只走环境变量，绝不写进文件或日志。

DeepSeek 实测：端点 https://api.deepseek.com/v1/chat/completions（/chat/completions 也可），模型名传 deepseek-chat 实际路由到 deepseek-flash，响应约 100-210ms。key 只通过 SEED_LLM_API_KEY 环境变量注入。

真模型结果（护栏零介入，三步全是模型自己判断正确）：
step 0 fill - 输入框为空，需要填入目标关键词 SeedLang
step 1 press - 目标关键词已出现在输入框 value 中，按规则应直接提交
step 2 stop - 页面文本已包含 QUERY_RESULT=，按规则必须停止
done=1 steps=2，QUERY_RESULT=SeedLang，exit=0。

对比 qwen2.5:3b 需要护栏纠正一次、冷启动 15 秒，云端小模型零护栏介入、百毫秒级。结论：模型质量比 prompt 措辞更能决定 agent 收敛；护栏仍是必要的兜底，但强模型用不到。

补 header 后双回归通过：mock 多步（fill/press/stop）、单步 mock（status=200、点击 iana.org 成功）。核心运行时零改动。

## 复现与回滚

npm install --no-save --no-package-lock playwright-core@1.65.1

node tools/seed-browser-bridge.js examples/browser/agent_browser.seed
node tools/seed-browser-bridge.js examples/browser/agent_browser_multistep.seed

真实 LLM 示例：SEED_LLM_URL 指向本地 Ollama 的 chat/completions，SEED_LLM_MODEL 指定模型名，再运行同一脚本。

云端示例（不占本地显卡）：设置 SEED_LLM_URL=https://api.deepseek.com/v1/chat/completions、SEED_LLM_MODEL=deepseek-chat、SEED_LLM_API_KEY=你的key（建议命令行临时导出，不要写进脚本或仓库），再运行同一脚本。

回滚：删 tools/seed-browser-bridge.js、examples/browser/agent_browser.seed、examples/browser/agent_browser_multistep.seed、examples/browser/pages/agent_form.html、build 下两张截图，再 npm prune 清掉未记录的依赖。零核心改动，无残留风险。
