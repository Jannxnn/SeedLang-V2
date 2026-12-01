# SeedLang Language Specification (Canonical)

> Status: Canonical (single source of truth)  
> This file is the only normative language standard for SeedLang.
>
> Note: This specification draft is currently used as the standard entry for project checks and configuration references.

## 1. Scope

This document defines the **language standard** of SeedLang:
- lexical elements
- syntax and semantics
- core standard library behavior
- implementation limits and compatibility constraints

Note: This section defines what belongs to the language standard itself and must be aligned by implementations.

This document does **not** define:
- IDE tooling details
- debugging framework API
- AI platform/model pricing features
- host runtime product APIs beyond language-level requirements

Note: This section defines what is out of scope for the language standard; those topics should live in tooling, product, or API documents.

## 2. Versioning Policy

- Spec version: `v1.0`
- Language features marked as `Experimental` are non-stable.
- Features marked as `Not Implemented` are excluded from conformance.

Note:
- `Experimental` = experimental feature, compatibility is not guaranteed.
- `Not Implemented` = not yet implemented, excluded from conformance requirements.

## 3. Lexical Conventions

### 3.1 Comments

```seedlang
// single-line comment
/*
  multi-line comment
*/
```

### 3.2 Identifiers and Keywords

- Identifiers follow JavaScript-like naming rules.
- Reserved keywords include (non-exhaustive): `fn`, `async`, `if`, `else`, `while`, `for`, `return`, `import`, `export`, `try`, `catch`, `throw`, `class`, `interface`, `type`, `true`, `false`, `null`.

Note: The keyword list is illustrative (non-exhaustive) and can be expanded into a full reserved-word table later.

### 3.3 Literals

- Number literals: decimal, binary (`0b...`), octal (`0o...`), hexadecimal (`0x...`).
- String literals: single and double quote forms.
- Boolean literals: `true`, `false`.
- Null literal: `null`.

## 4. Core Syntax

### 4.1 Assignment

```seedlang
name = "Seed"
count = 42
```

### 4.2 Collections

- Array elements may be separated by **spaces** and/or **commas** (commas are optional separators; trailing commas are allowed where a closing bracket/brace follows).
- Object fields follow the same rule: spaces and/or commas between entries.
- Function parameters and call arguments accept the same optional comma separators.

Note: Space-only separation remains valid minimal style; commas improve readability for readers accustomed to JavaScript.

```seedlang
arr = [1 2 3]
arr2 = [1, 2, 3]
obj = { name: "Alice" age: 20 }
obj2 = { name: "Alice", age: 20 }
```

### 4.2.1 Stylistic dual track (mental model)

Collections and calls accept **two spellings** (space-heavy vs comma-friendly) with the **same semantics**. This is intentional compatibility for JavaScript-like readability, not two different sublanguages.

Other sections introduce additional **surface** variation by design (for example logic operators may appear in symbolic or keyword form per §4.5; `for` supports more than one structured form per §4.4). Readers who expect exactly one “pretty” spelling may perceive inconsistency; implementers should treat these as alternative tokenizations under one grammar.

**Non-normative guidance for new code**: prefer space-separated lists where readability allows; add commas when it helps your team. Pick one logic spelling per project (`&&` vs `and`) and one primary counting-loop idiom per module to reduce visual churn.

Learner-facing narrative (Chinese): [SYNTAX_MENTAL_MODEL.md](SYNTAX_MENTAL_MODEL.md).

### 4.3 Functions

Parameter lists accept spaces and/or commas (`fn add(a b)` and `fn add(a, b)` are equivalent).

```seedlang
fn add(a b) {
  return a + b
}

async fn fetchData() {
  res = await httpGet("https://api.example.com")
  return res
}
```

### 4.4 Control Flow

```seedlang
if cond {
  x = 1
} else {
  x = 2
}

while i < 10 {
  i = i + 1
}

for (i = 0; i < 10; i = i + 1) {
  print(i)
}

for item in arr {
  print(item)
}
```

### 4.5 Operators

- Arithmetic: `+ - * / %`
- Comparison: `== != < > <= >=`
- Logic: `&& || !` and keyword forms `and or not`
- Bitwise: `& | ^ ~ << >> >>>`

Note: Only operators listed here are recognized by this specification version; operators not listed are non-normative by default.

`%` is part of conforming syntax in `v1.0`.

## 5. Modules

```seedlang
import math
import math as m

export fn f() { return 1 }
export value = 42
```

## 6. Error Handling

```seedlang
try {
  risky()
} catch (e) {
  print("Error: " + e)
}

throw "failed"
```

## 7. Type Layer (Experimental)

The following grammar is treated as `Experimental`:
- `interface` declarations
- `type` aliases
- typed variable annotations
- generic type parameters

Note: The type layer is kept as experimental for now and can be promoted to a fully normative section after stabilization.

```seedlang
interface Point {
  x: number
  y: number
}

type ID = string
p: Point = { x: 10 y: 20 }
```

### 7.1 Generics (Experimental)

Functions and classes support generic type parameters using space-separated names in angle brackets:

```seedlang
fn apply<T U>(fn_ref: T val: U) {
    return fn_ref(val)
}

class Container<T> {
    value: T
}
```

## 7.2 Class and OOP

Classes support properties, methods, constructors, inheritance, and static methods:

```seedlang
class Animal {
    name: string
    fn init(name) {
        this.name = name
    }
    fn speak() {
        return this.name + " speaks"
    }
}

class Dog extends Animal {
    fn speak() {
        return this.name + " barks"
    }
}
```

- `init` is the constructor method
- `extends` declares inheritance
- `super()` calls the parent constructor
- `this` refers to the current instance
- Static methods declared with `static` keyword

## 7.3 Pattern Matching

The `match` expression supports destructuring patterns with guard conditions:

```seedlang
result = match value {
    0 => "zero"
    1..10 => "small"
    n when n > 100 => "large"
    _ => "other"
}
```

Pattern types:
- **Literal**: matches exact values (numbers, strings, booleans)
- **Range**: `start..end` matches values in inclusive range
- **Type**: `number`, `string`, `boolean`, `array`, `object`, `function`
- **Array destructuring**: `[first ...rest]`
- **Object destructuring**: `{ x y }`
- **Or patterns**: `1 | 2 | 3`
- **Wildcard**: `_` matches anything
- **Guard**: `pattern when condition`

## 7.4 Macro System

SeedLang provides **compile-time declarative macros** with **partial hygiene** (see below). Expansion is deterministic and happens before execution.

```seedlang
macro double(x) {
    x = x * 2
}

result = 5
double!(result)
```

- **Definition**: `macro name(params) { body }`
- **Invocation**: `name!(args)` — the `!` operator followed by `()`
- **Hygiene (macro body only)**: identifiers **introduced inside** the macro body (locals, inner `fn` names, loop variables, and so on) are renamed on expansion so they do not accidentally capture or collide with names in the **caller’s** surrounding scope. This matches the usual goal of “hygiene” for generated bindings.
- **Parameters are not isolated from the caller**: formal parameters are **substitution sites**. When the caller passes a variable (as in `double!(result)`), the macro body can read and assign through that binding, so caller variables may change. That is intentional and **not** covered by the renaming above—only names originating in the macro body are freshened.
- **Nesting**: macros can call other macros from within their body

**Terminology note:** Some texts use “hygienic macro” to mean *all* names, including arguments, stay separate from the caller. SeedLang deliberately does **not** use that stricter definition; use “hygienic body bindings” or “partial hygiene” when comparing to other languages.

## 7.5 Async/Await

`async fn` declares an asynchronous function. Calling it returns a **promise**; the body runs inline until the first real `await`, suspends there, and resumes when the awaited promise settles.

```seedlang
async fn load(url) {
    response = await httpGet(url)
    return await response.json()
}
```

- **`async fn`** — a call returns a promise. Falling off the end fulfills it with `null`, `return v` fulfills it with `v`, and an uncaught throw rejects it.
- **`await expr`** — inside an `async fn`, suspends until `expr` settles and evaluates to the fulfilled value. A rejection propagates as a runtime error. `await` on a non-promise value passes it through unchanged. `await` may appear in value positions, including call arguments and nested expressions.
- **Top level** — the CLI awaits promises returned by top-level statements, so `async fn main() { ... }` followed by `main()` is the canonical entry point. A top-level bare `await` on a promise raises a clear runtime error.
- **`Promise` API** — `Promise.resolve(v)`, `Promise.reject(e)`, `Promise.all(array)`, `Promise.race(array)`; `p.then(onFulfilled, onRejected)` and `p.catch(onRejected)` return new promises. A callback that returns a promise is flattened.
- **Lowercase aliases** — `promise(executor)`, `resolve`, `reject`, `all`, `race` remain available for compatibility.
- **Backends** — the AST interpreter and the bytecode VM implement the semantics above; the CLI drains pending VM promises (`runAsync`). The CLC native backend implements the **same API**, with fiber-backed tasks: an `async fn` call creates a task that runs inline until the first *pending* `await`, then returns a promise; a pending `await` suspends the task and `sl_scheduler_run()` at the end of `main` resumes it once the promise settles. `Promise.resolve/reject/all/race`, `p.then(onFulfilled, onRejected)` / `p.catch(onRejected)`, `promise(executor)`, and the lowercase aliases are all provided, and rejections propagate through `try`/`catch` (including across a suspension). `then`/`catch` callbacks still run synchronously at settlement (no microtask queue), and fibers require Windows (other platforms fall back to synchronous execution). Storing an executor callback (`saved = resolve`) and invoking it later is supported: the promise settles then and the scheduler resumes any suspended `await` — see §9.4.1.

## 7.6 Coroutines

Coroutines are available in the AST interpreter, the bytecode VM, and the CLC native backend. All three suspend on `yield` inside control flow (`if`, loops, `try`/`finally`, `switch`); the interpreter executes coroutine bodies with a resumable statement executor. Execution is cooperative: coroutine body code runs only while `coroutine.resume` is on the stack.

```seedlang
coro counter(limit) {
    i = 0
    while i < limit {
        yield i
        i = i + 1
    }
    return "done"
}

c = counter(2)
print(coroutine.status(c))
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.resume(c))
print(coroutine.done(c))
```

- **Definition** — `coro name(params) { body }` declares a coroutine explicitly. A regular `fn name(params) { body }` whose body contains `yield` is also a coroutine factory; `coro` is an optional marker that documents intent. In both forms, calling `name(args)` creates a suspended coroutine handle and the body does not start until the first `coroutine.resume`.
- **`yield expr`** — suspends the coroutine; the `resume` call currently running it returns the yielded value. A bare `yield` yields `null`.
- **Completion** — when the body falls off the end or executes `return v`, the coroutine becomes done and that `resume` call returns `v` (or `null` when falling off the end).
- **`coroutine.resume(c)`** — starts or continues `c`. On an already completed coroutine it returns `null` and does not re-run the body.
- **`coroutine.done(c)`** — `true` once the body has completed.
- **`coroutine.status(c)`** — `"suspended"`, `"running"`, `"done"`, or `"invalid"` (the argument is not a coroutine).
- **`coroutine.running(c)`** — `true` while `c` is executing inside a `resume` call.
- **Scope rule** — `yield` must appear inside a named function body (a plain `fn` or a `coro`). Top-level `yield`, and `yield` inside anonymous functions or closures, are not coroutine definitions; CLC rejects them at compile time with a diagnostic.
- **Suspension points** — `yield` suspends the coroutine wherever it appears inside the body, including inside loops, branches, `try`/`finally`, and `switch`.
- **Platform (CLC only)** — the native backend implements coroutines with Windows fibers. On a non-Windows host the generated program still compiles, but creating a coroutine prints an error and exits with code 1; the compiler also emits a warning when it itself runs on a non-Windows host. The interpreter and the VM are platform-independent.

Not provided: preemptive scheduling, thread affinity, or resuming one coroutine from multiple threads.

## 7.7 Built-in Automatic Constants

SeedLang provides three predefined constants. They are replaced during lexing, before parsing, so they may be used in any expression position:

| Name | Value |
|---|---|
| `__LINE__` | 1-based line number of the occurrence |
| `__FILE__` | source path supplied by the host; `"<anonymous>"` when no path is available (eval, REPL, embedded use) |
| `__COUNTER__` | integer starting at `0`, incremented for every occurrence in the file |

```seedlang
print(__LINE__)
print(__FILE__)
print(__COUNTER__)
print(__COUNTER__)
```

- They are **reserved**: a program cannot declare a variable or parameter with these names — the identifier always resolves to the constant.
- `__COUNTER__` is counted per lexer pass, i.e. per file; imported files are lexed separately.
- The interpreter, VM, CLC native backend, and JavaScript backend share the same lexer, so the values agree across engines.

## 8. Standard Library (Language-Level)

This section defines language-level built-ins. Host/platform-specific APIs are out of scope.

Note: This section should contain only language-level built-ins. Host APIs such as `dom.*`, `agent.*`, and `game.*` are out of scope.

- Math: `abs floor ceil round min max sqrt pow sin cos tan asin acos atan atan2 log log2 log10 exp random PI E`
- String: `len upper lower trim trimStart trimEnd split join replace substring charAt startsWith endsWith includes repeat padStart padEnd lastIndexOf strMatch search codePointAt fromCharCode`
- Array: `len push pop shift unshift slice concat reverse sort indexOf lastIndexOf map filter reduce find findIndex every some forEach flatMap flat fill unique count sum avg minBy maxBy zip deepClone`
- Object: `keys values entries merge`
- Conversion: `type toInt toFloat toString toBool int float string bool`
- IO/FS: `readFile writeFile exists listDir mkdir remove`
- Time: `time timestamp date sleep`
- JSON: `jsonParse jsonStringify`

### 8.1 Output API

- Language-level standard output function: `print(...)`.
- Host/runtime logging APIs (for example `gui.*`, `agent.*`) are non-core APIs and are out of language-level conformance checks.

### 8.2 Input and file IO

- **File system**: `readFile`, `writeFile`, `exists`, `listDir`, `mkdir`, `remove` (see the IO/FS bullet list above).
- **Interactive stdin (host, Node-oriented)**: an `input(...)` builtin may read one text line from standard input when provided by the host. It is inherently asynchronous. The Node CLI awaits **top-level** `interpret()` statement results that are promises. Since 2026-11-18 the interpreter runs `async fn` bodies inline with statement-granularity await suspension (see §7.5), so `await input(...)` inside `async fn` binds correctly; interactive scripts should still be tested before relying on it. Prefer `readFile` (or host redirection into a file) for deterministic scripted input.

## 9. Conformance Notes

### 9.1 Known Limits

- Class declaration supports properties, methods, constructors, inheritance, and static methods (see §7.2).
- Any syntax or API not listed in this document is non-normative for `v1.0`.

Note: If implementation behavior conflicts with this document, listed specification entries take precedence; unlisted behavior is treated as non-standard.

### 9.2 Compatibility and Style

- Preferred style and compatibility syntax can coexist in `v1.0`.
- Compatibility syntax is conforming, but tooling may emit warnings for style consistency.
- Style warnings must not be treated as parser/runtime errors.

### 9.3 Host Runtime Separation

The following are valid product/runtime domains but not part of language core standard:
- web runtime APIs (`dom.*`)
- agent/game/mobile/embedded runtime APIs
- JS SDK classes and Node.js integration modules
- optimization internals (SSA, register allocation, SIMD, etc.)
- AI model, token-cost, pricing workflows

Note: This section defines boundaries to prevent product capabilities from being incorrectly merged into the language standard.

### 9.4 CLC Native Backend Capability Boundary

The interpreter (AST), the VM, and the CLC native backend do **not** expose identical feature sets. CLC emits one static C translation unit, so constructs that require host-side dynamic behavior are out of scope and are rejected at compile time with `ClcCompileError` (exit code 2) instead of silently producing wrong C.

Unsupported expression nodes (`CLC_EXPR_UNSUPPORTED_HINTS`):
- `GenericCall` — generics are not supported
- `NounRef` — natural-language references are not supported
- `Block` — block expressions are not supported

Unsupported statement nodes (`CLC_STMT_UNSUPPORTED_HINTS`):
- `InterfaceDef`, `TypeAlias`, `TypeAnnotation` — experimental type layer, not lowered by CLC
- `WebDirective`, `WebDirectiveBlock` — host-web-only
- `Declaration`, `Question` — natural-language constructs
- `ProcMacroDef`, unknown `MacroCall` — require AST-level execution

#### 9.4.1 Coroutines and async/await

- `coro f(...) { yield v }` **is supported** (see §7.6): it lowers to a regular C function whose `yield` maps to `sl_coro_yield`, and a call `f()` creates a fiber-backed coroutine driven by `coroutine.resume/done/status/running`. The runtime uses Windows fibers; on a non-Windows host the C still compiles, but creating a coroutine prints an error and exits (a compile-time warning is emitted when the compiler itself runs on non-Windows).
- `yield` outside a `coro` function is rejected at compile time with a `ClcCompileError` that points at `coro` (previously the generated C referenced an undefined `sl_coro_yield`, which surfaced only as a gcc error).
- `async fn` / `await` is supported with **fiber-backed tasks**: an `async fn` call becomes `sl_async_spawn(__async_wrap_f, …)`, which starts a Windows-Fiber task that runs inline until the first pending `await`, then returns a promise; `await X` compiles to `sl_await(...)`, which unwraps a settled promise or suspends the current task on a pending one. Promise settlement enqueues the waiting tasks, and `sl_scheduler_run()` at the end of `main` resumes them (a task's `try`/`catch` state is saved/restored across switches, so rejections are catchable). `Promise.resolve/reject/all/race`, `then` / `catch`, `promise(executor)`, and the lowercase aliases (`resolve` / `reject` / `all` / `race` / `promise`) all map to the runtime; an unhandled rejection rejects the task's promise. `then`/`catch` callbacks still execute synchronously when the promise settles (no microtask queue). On non-Windows hosts the scheduler falls back to synchronous execution: the generated C compiles, but `await` on a pending promise is a runtime error. A pending promise may be settled from user code by storing the executor's `resolve`/`reject` (`saved = resolve`) and calling it later; the callbacks are ordinary SeedLang function values and CLC boxes them into the dynamic global slot.

#### 9.4.2 C native interop (CLC-only)

CLC can declare and call C symbols directly; the interpreter and the VM reject these constructs with `"<feature> 仅 CLC 支持（请使用 --compile-c）"` instead of degrading silently.

Top-level declarations:
- `c_link "d3d12" "dxgi"` — extra link libraries (not emitted into the C source)
- `c_import "windows.h"` — emits `#include "windows.h"` (no binding generation; there is no C header parser)
- `extern "C" { fn Name(param: u32 …): i32 }` — prototype only, no body; the C symbol keeps its original name (no `sl_` prefix)
- `struct X { field: u32 … }`, `union U { … }`, `enum E { A = 1 B }` — C layout, declaration order preserved, default alignment
- `extern interface IFoo : IBase { fn Method(…): i32 }` — COM-style object: `lpVtbl` plus vtable struct; a child vtable embeds the parent vtable as its first field

Types: `u8 u16 u32 u64` (`uintN_t`), `i8 i16 i32 i64` (`intN_t`), `f32 f64`, `*T` (pointer, `*void` = untyped), `[T; N]` (inline fixed array), and function pointers (`*fn(T) -> R`). `number` / `string` keep their existing mapping.

Expressions: `&x`, `*p`, `p->field`, `p[i]`, `x as u32`, `sizeof(T)`, `offsetof(T field)`, `T { field: value }` (struct literal, zero-fills omitted fields), `w"..."` (wide literal → `L"..."`), and `p.Method(args)` for `extern interface` values (emits `p->lpVtbl->Method(p, args)`, inherited methods walk the nested base vtable).

Naming: user functions keep `sl_`; struct/union/enum/interface types become `SlS_` / `SlU_` / `SlE_` / `SlI_` with `SlE_<enum>_<member>` constants; extern functions keep their C name.

Boundaries:
- Native types are only allowed for function parameters, return values, and locals inside native functions; a native-typed local in dynamic context is a compile error.
- A struct literal only parses when the type name was previously declared with `struct` / `union` (otherwise `if cond { }` and `push(arr { key: v })` would be ambiguous).
- Extern declarations must match the system prototype types exactly, otherwise the host C compiler reports `conflicting types` (e.g. `DWORD` is `unsigned long`, not `uint32_t`).
- Not supported: variadic functions, bit-fields, `#pragma pack`, flexible array members, inline assembly, C++ interop, Seed closures as C callbacks, and a full C header parser.

Examples: `examples/clc/ffi_basic.seed` (link + extern), `examples/clc/d3d12_info_seed.seed` (flat shim), `examples/clc/d3d12_vtable_info.seed` (language-level COM vtable, same output as the shim).

Additional statically detected boundaries that already fail compilation:
- nested `fn` (must be hoisted to top level)
- `cap(...)` capability registration and Agent-only builtins (`useTool`, `llmChat`, …)
- `import` targets that cannot be resolved (imports are inlined at compile time)

Behavioral contract: a program accepted by CLC must be semantically equivalent to the interpreter/VM for the subset it accepts. If you need a feature above, run it on the interpreter (`node dist/cli.js <file>`) or the VM (`--vm`). `--clc-strict` additionally promotes ordinary codegen warnings to errors; unsupported constructs above fail even without it.

## 10. Migration From Legacy Spec (Checklist)

Items that should remain outside the language standard and be moved to dedicated docs:
- debugging framework and profiler APIs
- concurrency and transaction APIs
- memory management internals
- sandbox/security framework APIs
- AI integration APIs
- external language integration (Python/Rust/FFI/WASM)
- CLI option catalog (can live in CLI reference)
- JavaScript SDK full API reference

Note: This is a migration checklist, not a deletion checklist. Recommended order: migrate first, verify references, then remove legacy content.

