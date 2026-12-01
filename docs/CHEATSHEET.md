# SeedLang Syntax Cheat Sheet

## Declaration Syntax

| Syntax | Description | Example |
|--------|-------------|---------|
| `name = value` | Regular variable | `x = 10` |
| `name = value` | Web variable | `dom = document` |
| `name = value` | Object variable | `config = {}` |
| `name = value` | Constant | `PI = 3.14` |

## Data Types

| Type | Syntax | Example |
|------|--------|---------|
| Number | Direct write | `42`, `3.14`, `-10` |
| String | Double or single quotes | `"hello"`, `'world'` |
| Boolean | true/false | `true`, `false` |
| Null | null | `null` |
| Array | Square brackets, space-separated | `[1 2 3]` |
| Object | Curly braces, properties without commas | `{name: "A" age: 20}` |

## Operators

| Type | Operators | Example |
|------|-----------|---------|
| Arithmetic | `+ - * / %` | `a + b`, `a * b` |
| Comparison | `== != < > <= >=` | `a == b`, `a > b` |
| Logical | `and or not` | `a and b`, `not a` |
| Unary | `-` | `-num` |

## Control Flow

```seed
// Conditional
if condition { }
else if condition { }
else { }

// While loop
while condition { }

// For loop
for i = 0 i < n i = i + 1 { }

// break/continue
break
continue
```

## Functions

```seed
// Definition
fn name(params) { body }

// Return
return value

// Async
async fn name() { await expr }

// Arrow function
(x) => x * 2
```

## Macros (compile-time)

| Item | Syntax / rule |
|------|----------------|
| Definition | `macro name(params) { body }` |
| Invocation | `name!(args)` — the `!` marks macro call |
| Hygiene | **Body only**: names introduced inside the macro body are renamed so they do not clash with the caller’s scope |
| Parameters | Formal parameters **substitute** caller arguments; passing a variable (e.g. `m!(x)`) can read or assign through that binding |

Normative detail and terminology: [LANGUAGE_SPEC_REFACTOR_DRAFT.md §7.4](LANGUAGE_SPEC_REFACTOR_DRAFT.md#74-macro-system).

## Array Methods

| Method | Description | Example |
|--------|-------------|---------|
| `len(arr)` | Length | `len([1 2 3])` → `3` |
| `push(arr item)` | Add | `push(arr 4)` |
| `pop(arr)` | Remove last | `pop(arr)` |
| `map(arr fn)` | Map | `map([1 2] (x)=>x*2)` |
| `filter(arr fn)` | Filter | `filter(arr (x)=>x>0)` |
| `reduce(arr init fn)` | Reduce | `reduce(arr 0 (a x)=>a+x)` |
| `find(arr fn)` | Find | `find(arr (x)=>x>3)` |
| `includes(arr item)` | Includes | `includes(arr 3)` |
| `sort(arr)` | Sort | `sort([3 1 2])` |
| `reverse(arr)` | Reverse | `reverse(arr)` |

## String Methods

| Method | Description | Example |
|--------|-------------|---------|
| `len(s)` | Length | `len("hello")` → `5` |
| `upper(s)` | Uppercase | `upper("hello")` → `"HELLO"` |
| `lower(s)` | Lowercase | `lower("HELLO")` → `"hello"` |
| `trim(s)` | Trim spaces | `trim("  hi  ")` → `"hi"` |
| `split(s sep)` | Split | `split("a,b" ",")` → `["a" "b"]` |
| `join(arr sep)` | Join | `join(["a" "b"] "-")` → `"a-b"` |
| `replace(s old new)` | Replace | `replace("hi" "i" "ello")` |
| `substring(s start end)` | Substring | `substring("hello" 0 3)` |

> 字符串的 `len` / `charAt` / `substring` / `indexOf` / `.length` / `padStart` 都按
> **UTF-16 code unit** 计数（与解释器/JS 一致），不是 UTF-8 字节。`substring` 省略
> `end` 表示到末尾，显式负值按 0 处理（JS 语义）。

## Object Operations

| Method | Description | Example |
|--------|-------------|---------|
| `obj.key` | Property access | `user.name` |
| `obj["key"]` | Dynamic access | `user["name"]` |
| `keys(obj)` | All keys | `keys({a:1})` → `["a"]` |
| `values(obj)` | All values | `values({a:1})` → `[1]` |
| `merge(obj1 obj2)` | Merge | `merge(a b)` |

## Math Functions

| Function | Description |
|----------|-------------|
| `abs(x)` | Absolute value |
| `floor(x)` | Floor |
| `ceil(x)` | Ceiling |
| `round(x)` | Round |
| `sqrt(x)` | Square root |
| `pow(x y)` | Power |
| `min(arr)` | Minimum |
| `max(arr)` | Maximum |
| `random()` | Random [0,1) |
| `randomInt(min max)` | Random integer |

## Type Functions

| Function | Description | Example |
|----------|-------------|---------|
| `type(x)` | Type name | `type(42)` → `"number"` |
| `toInt(x)` | To integer | `toInt("42")` → `42` |
| `toFloat(x)` | To float | `toFloat("3.14")` |
| `toString(x)` | To string | `toString(42)` → `"42"` |
| `toBool(x)` | To boolean | `toBool(1)` → `true` |

## Base Support

### Base Literals

| Format | Description | Example |
|--------|-------------|---------|
| `0b...` | Binary | `0b1010` → `10` |
| `0o...` | Octal | `0o77` → `63` |
| `0x...` | Hexadecimal | `0xFF` → `255` |

```seed
// Binary
binary = 0b1010      // 10
binary2 = 0B1111     // 15 (uppercase also supported)

// Octal
octal = 0o77         // 63
octal2 = 0O755       // 493

// Hexadecimal
hex = 0xFF           // 255
hex2 = 0x1A2B        // 6699

// Base arithmetic
result = 0b1010 + 0xFF  // 10 + 255 = 265
```

### Base Conversion Functions

| Function | Description | Example |
|----------|-------------|---------|
| `toBinary(n)` | To binary string | `toBinary(10)` → `"0b1010"` |
| `toOctal(n)` | To octal string | `toOctal(63)` → `"0o77"` |
| `toHex(n)` | To hex string | `toHex(255)` → `"0xFF"` |
| `parseBase(s b)` | Parse specified base | `parseBase("1010" 2)` → `10` |
| `formatBase(n b)` | Format to specified base | `formatBase(255 16)` → `"FF"` |

## Bitwise Operations

### Bitwise Operators

| Operator | Description | Example |
|----------|-------------|---------|
| `&` | Bitwise AND | `0b1100 & 0b1010` → `8` |
| `|` | Bitwise OR | `0b1100 \| 0b1010` → `14` |
| `^` | Bitwise XOR | `0b1100 ^ 0b1010` → `6` |
| `~` | Bitwise NOT | `~0` → `-1` |
| `<<` | Left shift | `1 << 4` → `16` |
| `>>` | Right shift | `16 >> 2` → `4` |
| `>>>` | Unsigned right shift | `(-1) >>> 1` → `2147483647` |

```seed
// Bitmask operations
flags = 0b1010
mask = 0b0010

// Check flag bit
if flags & mask != 0 {
  print("Flag is set")
}

// Set flag bit
flags = flags | 0b0100

// Clear flag bit
flags = flags & ~0b0010

// Toggle flag bit
flags = flags ^ 0b0001
```

## File Operations

| Function | Description |
|----------|-------------|
| `readFile(path)` | Read file |
| `writeFile(path content)` | Write file |
| `readFileBytes(path)` | Read any file as an array of 0..255 numbers（二进制读取） |
| `writeFileBytes(path arr)` | Write an array of 0..255 numbers as raw bytes（二进制写出） |
| `exists(path)` | Check exists |
| `isFile(path)` | Is file |
| `isDir(path)` | Is directory |
| `listDir(path)` | List directory |
| `mkdir(path)` | Create directory |
| `remove(path)` | Delete file |

## Network Requests

| Function | Description |
|----------|-------------|
| `httpGet(url)` | GET request |
| `httpPost(url data)` | POST request |
| `fetch(url options)` | Generic request |

## JSON

| Function | Description |
|----------|-------------|
| `jsonParse(str)` | Parse JSON |
| `jsonStringify(obj)` | To JSON |

## Output

| Method | Description |
|--------|-------------|
| `print(msg)` | Log output |
| `readFile(path)` | Read file as UTF-8 string |
| `writeFile(path text)` | Write UTF-8 string to file |
| `gui.table(data)` | Display table |
| `gui.progress(pct)` | Display progress |
| `gui.clear()` | Clear screen |

## Classes

```seed
class ClassName {
  init(params) {
    this.prop = value
  }

  method() {
    // body
  }
}

// Note: Class inheritance (extends) is not yet implemented
// Use composition pattern instead of inheritance
class Child {
  parent = null

  init(parent) {
    this.parent = parent
  }

  method() {
    // Delegate to parent
    this.parent.method()
  }
}
```

## Error Handling

```seed
try {
  // code
} catch (e) {
  print("Error: " + e)
}

throw "Error message"
```

## Switch

```seed
switch (value) {
  case 1 { }
  case 2 { }
  default { }
}
```

## Type System (Experimental)

```seed
interface Name {
  prop: type
}

type Alias = TypeDefinition
```

## Modules

```seed
// Export —— 透明标记：`export` 只是把它声明的语句照常执行，不做筛选。
export fn name() { }
export var = value

// Import —— 路径必须是字符串字面量；相对**进程 cwd** 解析，可省 `.seed` 后缀。
import "./lib.seed"            // 把 lib 顶层新增的全部全局名引入当前作用域
import "./lib.seed" as mod     // 把命名空间对象绑到 mod（用 mod.fn() 调用）
import "./lib.seed" { a, b }   // 只引入列出的名字
```

> ⚠️ **不要**写 `import { a } from "x.seed"` / `import * as m from "x.seed"` ——
> 那种 JS 风格语法**解析器不支持**（报 `Parse Error ... Expected module path`）。
> 上面的三种形式才是实际可用的（2026-10-15 实测）。
>
> 模块导出口径：被 import 的文件顶层执行后**新增的全部全局名**都算导出
> （不靠 `export` 关键字筛选），同一模块只执行一次。
>
> ⚠️ **引擎差异（2026-10-15 已统一）**：普通 `import "./lib.seed"` 之后直接调用 lib 里的
> 函数，在**解释器**、**CLC** 与 **VM**（`--vm`）下都可用 —— 三者都是"模块顶层新增的
> 全局名进入当前作用域"（VM 现在也是编译期内联）。
> 仍有一处预存在的差异：`import "<文件>" as m` 在 VM 下走子 VM，
> 模块函数读自己的模块级全局会拿到 `null`。详见
> [VM_CHARACTERISTICS.md](./VM_CHARACTERISTICS.md) §3 的 `known:import-binding`。

## Comments

```seed
// Single-line comment

/*
  Multi-line comment
*/
```

## Important Rules

1. **Array elements separated by spaces**: `[1 2 3]` (commas are invalid in interpreter mode; deprecated in VM mode)
2. **Object properties separated by spaces**: `{a: 1 b: 2}` (commas are invalid in interpreter mode; deprecated in VM mode)
3. **Function parameters separated by spaces**: `fn add(a b)` (commas are invalid in interpreter mode; deprecated in VM mode)
4. **Logical operators use words**: `and or not` instead of `&& || !`
5. **Length uses function**: `len(arr)` instead of `arr.length`
6. **Commas cause errors in interpreter mode**: `,` triggers a LexerError; VM mode accepts commas as deprecated style. Always use spaces.
7. **实参里「空格 + 括号」是下一个实参**：`f(a (b))` 表示调用 `f`、两个实参 `a` 与 `(b)`；只有 `(` **紧贴**前一个 token 才算调用（`f(a)`）。
   例：`push(out (v >>> 8) & 255)` 往 `out` 推入 `(v >>> 8) & 255` 的结果，而不是把 `out` 当函数调用。
8. **函数内赋值会写穿外层同名绑定**：`fn f() { y = 99 }` 改的是外层 `y`（JS 非严格模式语义）。要局部就写 `let y = 99`。
