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

- **终端交互一行（stdin）**：Node 解释器里内置 **`input(可选提示字符串)`**，语义上为 **异步**（内部用 readline）。CLI 会在跑完脚本后 **尽量 `await` 顶层语句返回的 Promise**（例如顶层调用 `main()` 且 `main` 为 `async` 时）；**`async fn` 体内部的 `await input(...)`** 仍依赖解释器对异步体的完整收尾，复杂脚本请继续优先 **文件 + `readFile`**。交互 REPL 路径见 `npm run repl`（宿主与 CLI 直跑不同）。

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
// Caveat: on the interpreter path an `async fn` body runs deferred (setTimeout 0),
// so it may not execute at all if the synchronous part of the script ends first.
// See docs/VM_CHARACTERISTICS.md
```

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
