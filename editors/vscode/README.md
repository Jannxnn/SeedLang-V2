# SeedLang VS Code 扩展

[← 返回根 README](../../README.md)

为 SeedLang（`.seed`）提供语法高亮、代码片段、语言配置，以及 Run / Compile / Format / Lint 命令。

## 功能

| 能力 | 说明 |
|---|---|
| 语法高亮 | `syntaxes/seedlang.tmLanguage.json` |
| 代码片段 | `snippets/seedlang.json` |
| 语言配置 | 注释符号、括号配对、自动闭合 |
| 命令 | 运行当前文件、打开 REPL、编译到 JS、格式化、Lint、初始化 AI 配置文件 |
| 文件图标 | `.seed` 专用图标 |

## 从源码安装

```bash
cd editors/vscode
npm install
npm run compile
```

然后在 VS Code 里按 `F5` 启动扩展开发宿主窗口。

## 打包安装

```bash
npm install -g @vscode/vsce
vsce package                       # 产出 seedlang-<version>.vsix
code --install-extension seedlang-1.5.2.vsix
```

`<version>` 与 `package.json` 的 `version` 一致，打包前不要手写版本号。

## 命令

| 命令 | 快捷键 | 说明 |
|---|---|---|
| `SeedLang: Run Current File` | `F5`（仅 `.seed` 文件聚焦时） | 运行当前文件 |
| `SeedLang: Open REPL` | `Ctrl+Shift+R` | 打开 REPL |
| `SeedLang: Compile to JavaScript` | — | 编译到 JS |
| `SeedLang: Format Document` | — | 格式化 |
| `SeedLang: Lint Document` | — | 代码检查 |
| `SeedLang: Initialize AI Config Files` | — | 生成 AI 辅助用的配置文件 |

> `F5` 是**编辑器内**快捷键，绑定条件是 `resourceExtname == .seed`。
> 焦点不在编辑器时 `F5` 仍是 VS Code 自带的「启动调试」。

## 配置项

| 键 | 默认值 | 说明 |
|---|---|---|
| `seedlang.executablePath` | `seedlang` | CLI 可执行文件路径；用仓库源码时改成 `node /path/to/dist/cli.js` 或先 `npm link` |
| `seedlang.runOnSave` | `true` | 保存时运行 |
| `seedlang.showOutput` | `true` | 显示输出面板 |
| `seedlang.formatOnSave` | `true` | 保存时格式化 |

```json
{
  "seedlang.executablePath": "seedlang",
  "seedlang.runOnSave": true,
  "seedlang.showOutput": true,
  "seedlang.formatOnSave": true
}
```

## 代码片段

输入前缀后按 `Tab` 展开。全部 28 个前缀按类别列在下面：

| 类别 | 前缀 |
|---|---|
| 函数 | `fn` · `async` · `arrow` · `ret` |
| 流程控制 | `if` · `ifelse` · `while` · `switch` · `try` |
| 类型与模块 | `class` · `interface` · `type` · `import` · `export` |
| 字面量与集合 | `arr` · `obj` · `map` · `filter` · `reduce` · `push` · `len` · `range` |
| 其它 | `var` · `log`（`print(...)`）· `comment` |
| ⚠️ 不可用 | `!s` · `!w` · `?` — 见「已知问题」 |

## 示例代码

```seedlang
// 变量与输出
name = "SeedLang"
print("Hello " + name)

// 函数：无分号，参数可用空格分隔
fn add(a b) {
  return a + b
}
print(add(2 3))

// 类
class Person {
  init(name) { this.name = name }
  greet() { print("Hi " + this.name) }
}
p = Person("Ada")
p.greet()

// 集合与管道
nums = [1 2 3 4 5]
print(map(nums (x) => x * 2))
print(filter(nums (x) => x > 3))
```

输出：

```
Hello SeedLang
5
Hi Ada
[2, 4, 6, 8, 10]
[4, 5]
```

## 已知问题

- **三个符号片段生成的语法当前解析不了**：`!s`（Symbolic Declaration）、`!w`（Symbolic Write）、
  `?`（Symbolic Question）展开出的是 `!s#vA>msg = "Hello"` 这类形式，解析器会报
  `Parse Error: Unexpected token: #vA`。这套「符号语法」在 `src/core/parser.ts` 里没有对应实现，
  片段文件比语言超前了。需要时先用普通写法，等这套语法落地后再用片段。
- `seedlang.executablePath` 默认是 `seedlang`。若没把 CLI 装到 PATH，所有命令都会报找不到可执行文件——
  改成绝对路径，或在仓库根 `npm link`。

## License

MIT（见根目录 [LICENSE](../../LICENSE)）
