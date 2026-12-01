# SeedLang AI Quick Start Guide

> **For AI Assistants**: This guide helps you understand and use SeedLang immediately.

## What is SeedLang?

SeedLang is a symbolic programming language designed for AI. Key difference from JavaScript/Python:

**Prefer spaces (no commas)** between elements in arrays, objects, and function parameters in *this guide* — the conforming parser also accepts **optional commas** as separators (see `docs/LANGUAGE_SPEC_REFACTOR_DRAFT.md` §4.2). Tutorials pick one style so examples stay easy to copy.

## Syntax Quick Reference

### Variables
```seed
name = "Alice"        // String
age = 25              // Number
active = true         // Boolean
items = [1 2 3]       // Array (NO commas!)
user = {name: "Bob" age: 30}  // Object (NO commas!)
```

### Output
```seed
print("Hello World")
print("Value: " + value)
```

### 输入与输出（IO）

- **输出（stdout）**：`print(...)`，见上。
- **从文件读入 / 写出文件（推荐、脚本最稳）**：宿主提供 `readFile(path)`、`writeFile(path, text)`（以及 `exists`、`listDir` 等，见规范 §8）。示例（在仓库根执行）：

```bash
node dist/cli.js examples/hello/io_read_file.seed
```

对应源码：`examples/hello/io_read_file.seed` 读取 `examples/hello/hello_input.txt`。

- **终端交互一行（stdin）**：Node 解释器里内置 **`input(可选提示字符串)`**，语义上为 **异步**（内部用 readline）。CLI 会在跑完脚本后 **尽量 `await` 顶层语句返回的 Promise**（例如顶层调用 `main()` 且 `main` 为 `async` 时）；**`async fn` 体内部的 `await input(...)`** 自 2026-11-18 起**可以绑定真值**（解释器支持语句级挂起，见下「async/await」节），但交互式脚本请先实测——复杂脚本仍推荐 **文件 + `readFile`**。交互 REPL 路径见 `npm run repl`（宿主与 CLI 直跑不同）。

### Functions
```seed
fn add(a b) {              // Parameters: space-separated, NO commas
    return a + b
}

fn greet(name) {
    print("Hello " + name)
}

add(2 3)                    // Arguments: space-separated, NO commas
greet("World")
```

### Control Flow
```seed
if condition {
    // ...
} else {
    // ...
}

while i < 10 {
    i = i + 1
}
```

### Classes
```seed
class Animal {
    name = ""
    
    init(name) {
        this.name = name
    }
    
    speak() {
        print(this.name + " says hello")
    }
}
```

## Web Development Example

```seed
// Simple web app
print("Starting Web App...")

users = [
    {id: 1 name: "Alice" role: "Admin"}
    {id: 2 name: "Bob" role: "User"}
    {id: 3 name: "Charlie" role: "User"}
]

fn renderUsers() {
    print("=== Users ===")
    i = 0
    while i < len(users) {
        u = users[i]
        print(u.id + ". " + u.name + " (" + u.role + ")")
        i = i + 1
    }
}

fn addUser(name role) {
    push(users {id: len(users) + 1 name: name role: role})
    print("Added: " + name)
}

fn findUser(id) {
    i = 0
    while i < len(users) {
        if users[i].id == id {
            return users[i]
        }
        i = i + 1
    }
    return null
}

renderUsers()
addUser("David" "User")
print("")
renderUsers()
```

## Common Mistakes to Avoid

| Wrong (JavaScript style) | Correct (SeedLang) |
|--------------------------|---------------------|
| `[1, 2, 3]` | `[1 2 3]` |
| `{a: 1, b: 2}` | `{a: 1 b: 2}` |
| `fn(a, b) {}` | `fn(a b) {}` |
| `func(1, 2)` | `func(1 2)` |
| `for (i in arr)` | `for item in arr { }` |
| `arr.length` | `len(arr)` |

## Built-in Functions

```seed
// Array
len(arr) push(arr item) map(arr fn) filter(arr fn)
reduce(arr init fn) sort(arr) reverse(arr) slice(arr start end)

// String
upper(str) lower(str) trim(str) contains(str sub)
indexOf(str sub) replace(str old new) substring(str start end)

// Math
abs(n) floor(n) ceil(n) round(n) pow(base exp) sqrt(n)
random(min max) randomInt(min max) min(...args) max(...args)

// Type
toString(val) toInt(val) toBool(val) type(val)
isArray(val) isObject(val) isString(val) isNumber(val)

// Utility
range(start end step) time() timestamp() sleep(ms)
// sleep(ms) blocks synchronously on both execution paths.
// 2026-11-18: async fn bodies now run INLINE (no setTimeout deferral) and
// `await` binds resolved values inside async fn — see the async section below.

// LLM (interpreter host only)
// async door: returns Promise; capability-stack mock wins if an `llm.chat`
// handler is pushed, otherwise falls back to built-in HTTP POST
// (OpenAI-compatible shapes incl. local Ollama)
llmChat(url, payload, options)   // -> { status ok body json }
// sync door: handler must return synchronously (host mock/sandbox injection)
cap("llm.chat", url, payload)
```

### LLM（2026-11-18 更新：await 绑定已修复）

- `async fn main() { r = await llmChat(...) } main()` 拿到的就是解析后的
  `{status ok body json}`——解释器已支持语句级挂起（见下 async/await 说明）。
- **响应形状统一**：能力栈 mock 路径与内置 HTTP 路径都是
  `{status ok body json}`，seed 只认一种读法（如 `r.json.choices[...]`）；
  handler 想模拟非 200（限流等）就自己返回完整 `{status, json}`（原样透传）。
- LLM API 的**业务错误**（模型不存在/限流）走 HTTP 状态码、**不抛异常**，
  seed 用 `r.ok` / `r.status` 判断；只有连接失败才抛（drain 转 `Runtime Error`）。
- plain CLI 顶层裸调用仍是 fire-and-forget（drain 等完成、拿不到值）；
  顶层 `await llmChat(...)` 会明确报错（promise 值需要 async fn 上下文）。
- VM 与 CLC 均不支持：CLC 编译期报 Agent 内置诊断；VM 留待后续轮次。
- 示例：`scratch/llm_chat_demo.seed`（业务代码）+ `scratch/llm_demo_mock.js`
  （宿主 mock）；回归 `tests/unit/test-llm-capability.js`（12 用例）+
  `tests/unit/test-async-await.js`（12 用例），全离线。

### async/await（2026-11-18：解释器与 VM 语义对齐）

- **调用即内联执行**：`async fn` 身体同步跑到第一个真 `await` 才挂起；
  `setTimeout(0)` 延迟已移除（旧实现「脚本同步段先结束时身体可能根本不跑」的问题不存在了）。
- **await 绑定真值**：`r = await <promise 内置>`（`llmChat` / `httpGet` / `httpPost` /
  `fetch` / `jsonRequest` / `promise` 家族 / 调用其他 `async fn`）绑定解析后的
  SeedValue——镜像 VM 的 `OP.AWAIT` 挂起模型。
- **await 的支持位置（值位置）**：赋值右侧、声明值、`return` 值、
  `if` / `while` / `for` 条件、`for-in` 可迭代、裸 await 语句。
  **暂不支持**：调用实参等更深表达式位置、`switch` / `match` 体内（走同步语义）。
- **顶层裸 `await` 遇到 promise 值会明确报错**（指引写 `async fn main() { ... }`
  再 `main()`）；顶层同步值（如 `await sleep()`）继续透传、行为不变。

## File Structure

```
project/
├── main.seed          # Entry point
├── app.seed           # Application code
├── config.seed        # Configuration
└── seed.config.json   # Project config
```

## Run Commands

```bash
node dist/cli.js main.seed    # Run file
node dist/cli.js --repl       # Interactive REPL
node dist/cli.js --debugger   # Interactive debugger
```

## For AI: When User Asks to Build Something

1. **Read existing code** in the project first
2. **Follow the NO COMMA rule** always
3. **Use `print()`** for output
4. **Use `for item in arr`** for iteration, or `while` for index-based loops
5. **Check examples/** folder for patterns

## Full Language Spec

See: [LANGUAGE_SPEC_REFACTOR_DRAFT.md](./LANGUAGE_SPEC_REFACTOR_DRAFT.md)
