#!/usr/bin/env node
/**
 * AST → SQLite 原型验证
 *
 * 用法:
 *   node tools/ast-db.js <file.seed> [more.seed ...]
 *   node tools/ast-db.js <file.seed> --db .seedlang_ast.db
 *   # 默认库跟随输入：文件输入 → 文件同目录；--index → 目录里；--db 显式指定永远优先
 *   node tools/ast-db.js <file.seed> --kinds      # 打印节点类型分布
 *   node tools/ast-db.js <file.seed> --addresses  # 列出顶层节点的稳定地址
 *   node tools/ast-db.js <file.seed> --node 42    # 按地址查看单个节点
 *   node tools/ast-db.js <file.seed> --diff       # 追加一行后对比稳定身份
 *   node tools/ast-db.js <file.seed> --print      # AST→源码→AST 往返校验
 *   node tools/ast-db.js <file.seed> --print --out x.seed   # 导出打印后的源码
 *   node tools/ast-db.js <file.seed> --patch 42 --with "x + 1" [--out x.seed]
 *   node tools/ast-db.js <file.seed> --patch 42 --with-file snippet.seed [--out x.seed]
 *   node tools/ast-db.js <new.seed> --rename-from <old.seed>   # 改名/移动后延续身份
 *   node tools/ast-db.js --merge <base> <ours> <theirs> [--out merged.seed] [--markers]
 *   node tools/ast-db.js <file.seed> --no-run     # 只做解析/存储/打印，不执行
 *   node tools/ast-db.js <file.seed> --bench-clc [--reps 5]   # CLC 缓存冷/热对比
 *   node tools/ast-db.js <file.seed> --bench-js [--reps 5]    # JS 后端缓存冷/热对比
 *   node tools/ast-db.js --index <dir> [--db .seedlang_ast.db]  # 把目录下所有 .seed 写进 AST 库（默认库在 <dir> 里）
 *   node tools/ast-db.js --files                              # 列出已索引文件（每路径最新版本）
 *   node tools/ast-db.js --find-kind FunctionDef [--limit 50]  # 跨文件按节点类型查地址
 *   node tools/ast-db.js --find-name add [--limit 50]          # 跨文件按名字查地址
 *
 * 验证内容:
 *   1. parse → 拆行 → 写入 SQLite → 读回 → 再序列化，与原 AST 逐字节一致
 *   2. 原 AST 与读回 AST 分别交给解释器执行，输出一致
 *   3. （--diff）编辑后重新保存，未改动节点沿用原稳定身份
 *   4. （--merge）两侧改动不同节点时自动合并，同一节点冲突时报出地址
 *   5. （--print）parse → print → reparse，忽略行号的 AST 结构一致
 *   6. （--patch）按稳定地址替换子树，旧地址保持有效，输出可重新解析的源码
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const { parse } = require(path.join(ROOT, "dist", "core", "parser.js"));
const { Interpreter } = require(path.join(ROOT, "dist", "core", "interpreter.js"));
const { AstStore } = require(path.join(ROOT, "dist", "core", "ast_store.js"));
const { printProgram } = require(path.join(ROOT, "dist", "core", "ast_printer.js"));

const argv = process.argv.slice(2);
const files = [];
let dbPath = path.join(ROOT, ".seedlang_ast.db");
let showKinds = false;
let nodeId = null;
let showDiff = false;
let showMerge = false;
let showPrint = false;
let outPath = null;
let noRun = false;
let patchId = null;
let withSource = null;
let withFile = null;
let renameFrom = null;
let markers = false;
let showAddresses = false;
let benchClc = false;
let benchJs = false;
let reps = 5;
let indexDir = null;
let listStoredFiles = false;
let findKind = null;
let findName = null;
let limit = 200;

let dbExplicit = false;

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--db") { dbPath = path.resolve(argv[++i]); dbExplicit = true; }
  else if (arg === "--kinds") showKinds = true;
  else if (arg === "--node") nodeId = Number(argv[++i]);
  else if (arg === "--diff") showDiff = true;
  else if (arg === "--merge") showMerge = true;
  else if (arg === "--print") showPrint = true;
  else if (arg === "--out") outPath = path.resolve(argv[++i]);
  else if (arg === "--no-run") noRun = true;
  else if (arg === "--patch") patchId = Number(String(argv[++i]).replace(/^#/, ""));
  else if (arg === "--with") withSource = argv[++i];
  else if (arg === "--with-file") withFile = path.resolve(argv[++i]);
  else if (arg === "--rename-from") renameFrom = path.resolve(argv[++i]);
  else if (arg === "--markers") markers = true;
  else if (arg === "--addresses") showAddresses = true;
  else if (arg === "--bench-clc") benchClc = true;
  else if (arg === "--bench-js") benchJs = true;
  else if (arg === "--reps") reps = Math.max(1, Number(argv[++i]) || 5);
  else if (arg === "--index") indexDir = path.resolve(argv[++i]);
  else if (arg === "--files") listStoredFiles = true;
  else if (arg === "--find-kind") findKind = argv[++i];
  else if (arg === "--find-name") findName = argv[++i];
  else if (arg === "--limit") limit = Math.max(1, Number(argv[++i]) || 200);
  else if (arg.startsWith("--")) {
    console.error(`未知参数: ${arg}`);
    process.exit(2);
  } else files.push(path.resolve(arg));
}

// 默认库跟随输入：有文件输入放文件旁边，--index 放目录里；
// 显式 --db 永远优先。避免不带 --db 时隐式往仓库根写 .seedlang_ast.db。
// 纯查询（--files / --find-*）没有输入锚点时才回落仓库根。
if (!dbExplicit) {
  if (indexDir) {
    dbPath = path.join(indexDir, ".seedlang_ast.db");
  } else if (files.length > 0) {
    dbPath = path.join(path.dirname(files[0]), ".seedlang_ast.db");
  }
}

if (files.length === 0 && !indexDir && !listStoredFiles && !findKind && !findName) {
  console.error(
    "用法: node tools/ast-db.js <file.seed> [--db path] [--kinds] [--node id] [--print] [--out path] [--no-run]\n" +
      "      node tools/ast-db.js --merge <base> <ours> <theirs> [--db path] [--out merged.seed]\n" +
      "      node tools/ast-db.js --index <dir> [--db path]        # 把目录下所有 .seed 写进 AST 库\n" +
      "      node tools/ast-db.js --files [--db path]              # 列出已索引文件\n" +
      "      node tools/ast-db.js --find-kind FunctionDef [--limit n]\n" +
      "      node tools/ast-db.js --find-name <name> [--limit n]"
  );
  process.exit(2);
}

/** 递归收集目录下的 .seed（跳过构建产物与版本库目录）。 */
function walkSeedFiles(dir, out, depth = 0) {
  if (depth > 8) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (/^(node_modules|dist|build|target|out|\.git)$/.test(entry.name)) continue;
      walkSeedFiles(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".seed")) {
      out.push(full);
    }
  }
  return out;
}

function printLocations(locations) {
  for (const location of locations) {
    console.log(
      `${path.relative(ROOT, location.path)}:${location.line ?? "?"}  ${location.address}  #${location.stableId}`
    );
  }
  console.log(`共 ${locations.length} 处`);
}

// 工作区索引与查询模式：不进入单文件的往返/补丁流程
if (indexDir || listStoredFiles || findKind || findName) {
  const store = AstStore.open(dbPath);

  if (indexDir) {
    const targets = walkSeedFiles(indexDir, []);
    let changed = 0;
    let unchanged = 0;
    let failed = 0;
    let nodes = 0;
    for (const file of targets) {
      try {
        const source = fs.readFileSync(file, "utf8");
        const saved = store.save(file, source, parse(source));
        if (saved.reused) unchanged++;
        else changed++;
        nodes += saved.nodeCount;
      } catch (error) {
        failed++;
        console.error(`  [skip] ${path.relative(ROOT, file)}: ${error.message}`);
      }
    }
    console.log(`\n=== 索引 ${path.relative(ROOT, indexDir) || indexDir} ===`);
    console.log(`  文件          ${targets.length}（新增/更新 ${changed}，内容未变 ${unchanged}，失败 ${failed}）`);
    console.log(`  节点          ${nodes}`);
    const totals = store.stats();
    console.log(`  库            ${dbPath} — ${totals.files} 个版本 / ${totals.nodes} 个节点`);
    store.close();
    process.exit(failed > 0 ? 1 : 0);
  }

  if (listStoredFiles) {
    const infos = store.listFiles();
    console.log(`\n=== 已索引文件 (${infos.length}) ===`);
    for (const info of infos) {
      console.log(
        `  ${path.relative(ROOT, info.path)}  #${info.fileId}  ${info.nodes} 节点  ${new Date(info.updatedAt).toISOString()}`
      );
    }
  }

  if (findKind) {
    console.log(`\n=== 节点类型 ${findKind} ===`);
    printLocations(store.findByKind(findKind, { limit }));
  }

  if (findName) {
    console.log(`\n=== 名字 ${findName} ===`);
    printLocations(store.findByName(findName, { limit }));
  }

  const totals = store.stats();
  console.log(`\n库: ${dbPath} — ${totals.files} 个版本 / ${totals.nodes} 个节点`);
  store.close();
  process.exit(0);
}

function runProgram(program) {
  const interpreter = new Interpreter({ mirrorPrintToConsole: false });
  interpreter.interpret(program);
  return interpreter.getOutput();
}

/** 键序无关的 JSON 序列化，用于 AST 结构性比较 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 去掉行号 / 列号与值为 undefined 的键，仅比较语法结构 */
function stripLocations(value) {
  if (Array.isArray(value)) return value.map(stripLocations);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      if (key === "line" || key === "column" || key === "endLine" || key === "endColumn") continue;
      if (value[key] === undefined) continue;
      out[key] = stripLocations(value[key]);
    }
    return out;
  }
  return value;
}

function canonicalAst(value) {
  return canonical(stripLocations(value));
}

/** 返回第一处差异的路径，用于定位往返丢失/多出的字段 */
function firstDiff(original, reloaded, at = "$") {
  if (original === reloaded) return null;
  if (Array.isArray(original) || Array.isArray(reloaded)) {
    if (!Array.isArray(original) || !Array.isArray(reloaded)) return `${at}: 数组/非数组不一致`;
    if (original.length !== reloaded.length) return `${at}: 长度 ${original.length} !== ${reloaded.length}`;
    for (let i = 0; i < original.length; i++) {
      const diff = firstDiff(original[i], reloaded[i], `${at}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  const isObj = v => v !== null && typeof v === "object";
  if (isObj(original) && isObj(reloaded)) {
    for (const key of new Set([...Object.keys(original), ...Object.keys(reloaded)])) {
      if (!(key in original)) return `${at}.${key}: 读回多出 ${JSON.stringify(reloaded[key])}`;
      if (!(key in reloaded)) return `${at}.${key}: 读回缺失 ${JSON.stringify(original[key])}`;
      const diff = firstDiff(original[key], reloaded[key], `${at}.${key}`);
      if (diff) return diff;
    }
    return null;
  }
  return `${at}: ${JSON.stringify(original)} !== ${JSON.stringify(reloaded)}`;
}

function ms(startNs) {
  return Number(process.hrtime.bigint() - startNs) / 1e6;
}

function captureProgram(program) {
  try {
    return { ok: true, output: runProgram(program) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

const store = AstStore.open(dbPath);

if (benchJs) {
  if (files.length !== 1) {
    console.error("--bench-js 只支持单文件");
    process.exit(2);
  }

  const { compileToJS } = require(path.join(ROOT, "dist", "cli", "js_compiler.js"));
  const { jsCacheKey } = require(path.join(ROOT, "dist", "core", "compile_cache.js"));
  const file = files[0];
  const source = fs.readFileSync(file, "utf8");
  const options = {};

  const time = (fn, times) => {
    fn();
    const start = process.hrtime.bigint();
    for (let i = 0; i < times; i++) fn();
    return Number(process.hrtime.bigint() - start) / 1e6 / times;
  };

  let generated = "";
  const coldMs = time(() => {
    generated = compileToJS(source, options);
  }, reps);

  const key = jsCacheKey(source, options);
  store.putJsCache(key, file, generated);

  const hitMs = time(() => {
    const cached = store.getJsCache(jsCacheKey(source, options));
    if (typeof cached !== "string") throw new Error("缓存未命中");
  }, reps);

  const cacheStats = store.jsCacheStats();
  console.log(`\n=== JS cache: ${path.relative(ROOT, file)} ===`);
  console.log(`  源码          ${(Buffer.byteLength(source) / 1024).toFixed(1)} KB`);
  console.log(`  生成 JS       ${(Buffer.byteLength(generated) / 1024).toFixed(1)} KB`);
  console.log(`  冷编译        ${coldMs.toFixed(2)} ms`);
  console.log(`  命中路径      ${hitMs.toFixed(2)} ms (源哈希 + 读库)`);
  console.log(`  加速比        ${(coldMs / hitMs).toFixed(1)}x`);
  console.log(`  缓存          ${cacheStats.entries} 条 / ${(cacheStats.bytes / 1024).toFixed(1)} KB`);

  store.close();
  process.exit(0);
}

if (benchClc) {
  if (files.length !== 1) {
    console.error("--bench-clc 只支持单文件");
    process.exit(2);
  }

  const { compileToC, expandImports } = require(path.join(ROOT, "dist", "cli.js"));
  const { clcCacheKey } = require(path.join(ROOT, "dist", "core", "compile_cache.js"));
  const file = files[0];
  const source = fs.readFileSync(file, "utf8");
  const options = { sourcePath: file };

  const time = (fn, times) => {
    fn();
    const start = process.hrtime.bigint();
    for (let i = 0; i < times; i++) fn();
    return Number(process.hrtime.bigint() - start) / 1e6 / times;
  };

  const originalError = console.error;
  console.error = () => {};
  let generated = "";
  const coldMs = time(() => {
    generated = compileToC(source, options);
  }, reps);
  console.error = originalError;

  const keyProgram = parse(source);
  expandImports(keyProgram, file);
  const key = clcCacheKey(keyProgram, options);
  store.putClcCache(key, file, generated);

  const hitMs = time(() => {
    const program = parse(source);
    expandImports(program, file);
    const cacheKey = clcCacheKey(program, options);
    const cached = store.getClcCache(cacheKey);
    if (typeof cached !== "string") throw new Error("缓存未命中");
  }, reps);

  const cacheStats = store.clcCacheStats();
  console.log(`\n=== CLC cache: ${path.relative(ROOT, file)} ===`);
  console.log(`  源码          ${(Buffer.byteLength(source) / 1024).toFixed(1)} KB`);
  console.log(`  生成 C        ${(Buffer.byteLength(generated) / 1024).toFixed(1)} KB`);
  console.log(`  冷编译        ${coldMs.toFixed(2)} ms`);
  console.log(`  命中路径      ${hitMs.toFixed(2)} ms (解析 + 展开 import + 算键 + 读库)`);
  console.log(`  加速比        ${(coldMs / hitMs).toFixed(1)}x`);
  console.log(`  缓存          ${cacheStats.entries} 条 / ${(cacheStats.bytes / 1024).toFixed(1)} KB`);

  store.close();
  process.exit(0);
}

if (showMerge) {
  if (files.length !== 3) {
    console.error("--merge 需要三个文件: <base> <ours> <theirs>");
    process.exit(2);
  }

  const [baseFile, oursFile, theirsFile] = files;
  const key = path.relative(ROOT, baseFile) || baseFile;
  const load = file => {
    const source = fs.readFileSync(file, "utf8");
    return { source, ast: parse(source) };
  };

  const base = load(baseFile);
  const ours = load(oursFile);
  const theirs = load(theirsFile);

  const baseSaved = store.save(key, base.source, base.ast);
  const oursSaved = store.save(key, ours.source, ours.ast, { baseFileId: baseSaved.fileId });
  const theirsSaved = store.save(key, theirs.source, theirs.ast, { baseFileId: baseSaved.fileId });
  const merged = store.merge(baseSaved.fileId, oursSaved.fileId, theirsSaved.fileId);

  console.log(`\n=== merge: ${key} ===`);
  console.log(
    `  保留          ours ${merged.stats.keptOurs} / theirs ${merged.stats.keptTheirs} / 一致 ${merged.stats.agreed} / 丢弃 ${merged.stats.dropped}`
  );
  console.log(`  冲突          ${merged.conflicts.length}`);
  for (const conflict of merged.conflicts.slice(0, 10)) {
    console.log(`    #${conflict.stableId} ${conflict.kind} ${conflict.message}`);
  }

  const result = captureProgram(merged.program);
  console.log(`  合并结果执行  ${result.ok ? result.output.join(" | ") : `失败: ${result.error}`}`);

  if (outPath) {
    try {
      const mergedSource = markers ? merged.markedSource : printProgram(merged.program);
      fs.writeFileSync(outPath, mergedSource);
      console.log(
        `  合并源码      ${path.relative(ROOT, outPath)} (${mergedSource.split("\n").length} 行${markers ? "，含冲突标记" : ""})`
      );
    } catch (error) {
      console.log(`  合并源码      打印失败: ${error.message}`);
      process.exit(1);
    }
  } else if (markers) {
    console.log("--- 带冲突标记的源码 ---");
    process.stdout.write(merged.markedSource);
  }

  const totals = store.stats();
  console.log(`\n库: ${dbPath}`);
  console.log(`总量: ${totals.files} 个版本 / ${totals.nodes} 个节点`);
  store.close();
  process.exit(result.ok ? 0 : 1);
}

let failed = false;

for (const file of files) {
  const source = fs.readFileSync(file, "utf8");
  const label = path.relative(ROOT, file) || file;

  const t0 = process.hrtime.bigint();
  const ast = parse(source);
  const parseMs = ms(t0);

  const t1 = process.hrtime.bigint();
  let saved;
  if (renameFrom) {
    // 显式改名：先把旧文件登记进库，再以它的版本作为身份基准保存新路径
    const oldSource = fs.readFileSync(renameFrom, "utf8");
    const oldSaved = store.save(renameFrom, oldSource, parse(oldSource));
    saved = store.save(file, source, ast, { baseFileId: oldSaved.fileId });
  } else {
    saved = store.save(file, source, ast);
  }
  const saveMs = ms(t1);

  const t2 = process.hrtime.bigint();
  const reloaded = store.load(saved.fileId);
  const loadMs = ms(t2);

  const astSame = canonical(ast) === canonical(reloaded);

  let printSame = null;
  let printDetail = "";
  if (showPrint) {
    try {
      const printed = printProgram(ast);
      const reprinted = parse(printed);
      printSame = canonicalAst(ast) === canonicalAst(reprinted);
      printDetail = printSame
        ? `${printed.split("\n").length} 行`
        : firstDiff(stripLocations(ast), stripLocations(reprinted));
      if (outPath && files.length === 1) {
        fs.writeFileSync(outPath, printed);
        printDetail += ` → ${path.relative(ROOT, outPath)}`;
      }
    } catch (error) {
      printSame = false;
      printDetail = error.message;
    }
  }

  let outputSame = true;
  let outputNote = "";
  const before = noRun ? { ok: true, output: [] } : captureProgram(ast);
  const after = noRun ? { ok: true, output: [] } : captureProgram(reloaded);
  if (noRun) {
    outputNote = "跳过执行 (--no-run)";
  } else if (before.ok && after.ok) {
    outputSame = JSON.stringify(before.output) === JSON.stringify(after.output);
    outputNote = `${before.output.length} 行输出`;
  } else if (!before.ok && !after.ok) {
    // 两边都在同一处失败，说明读回的树与原树行为一致
    outputSame = before.error === after.error;
    outputNote = `双方均失败: ${before.error}`;
  } else {
    outputSame = false;
    outputNote = before.ok ? "仅读回版本失败" : "仅原 AST 失败";
  }

  console.log(`\n=== ${label} ===`);
  console.log(`  节点数        ${saved.nodeCount}${saved.reused ? " (复用已有版本)" : ""}`);
  console.log(`  稳定身份      复用 ${saved.stableReused} / 新增 ${saved.stableCreated}`);
  if (renameFrom) {
    console.log(`  改名来源      ${path.relative(ROOT, renameFrom)}`);
  } else if (saved.autoRenamedFrom) {
    console.log(
      `  自动改名来源  ${path.relative(ROOT, saved.autoRenamedFrom.path)} (相似度 ${saved.autoRenamedFrom.score.toFixed(2)})`
    );
  }
  console.log(`  解析          ${parseMs.toFixed(2)} ms`);
  console.log(`  写库          ${saveMs.toFixed(2)} ms`);
  console.log(`  读回          ${loadMs.toFixed(2)} ms`);
  console.log(`  AST 往返一致  ${astSame ? "是" : "否"}`);
  if (!astSame) console.log(`  首个差异      ${firstDiff(ast, reloaded)}`);
  console.log(`  执行输出一致  ${outputSame ? "是" : "否"} (${outputNote})`);
  if (showPrint) console.log(`  打印往返      ${printSame ? "是" : "否"} (${printDetail})`);

  if (showKinds) {
    const kinds = store.kindStats(saved.fileId);
    const top = kinds.slice(0, 12).map(item => `${item.kind}:${item.count}`).join("  ");
    console.log(`  节点类型      ${top}`);
  }

  if (showAddresses) {
    const rows = store.loadVersionRows(saved.fileId);
    const byId = new Map(rows.map(row => [row.id, row]));
    // Action 这类语句节点本身不带 line，用后代里的最小行号代替
    const lineOf = new Map();
    for (const row of rows) {
      if (row.line === null) continue;
      let current = row;
      while (current) {
        const best = lineOf.get(current.id);
        if (best === undefined || row.line < best) lineOf.set(current.id, row.line);
        current = current.parentId === null ? null : byId.get(current.parentId);
      }
    }

    const topLevel = rows.filter(row => row.parentId === null || /^statements\[\d+\]$/.test(row.slot));
    console.log(`  地址列表      顶层 ${topLevel.length} 个（#稳定身份 类型 名称 行号）`);
    for (const row of topLevel.slice(0, 100)) {
      let name = "";
      try {
        const payload = JSON.parse(row.payload);
        if (typeof payload.name === "string") name = ` ${payload.name}`;
      } catch {
        name = "";
      }
      const line = lineOf.get(row.id) ?? row.line ?? "-";
      console.log(`    #${String(row.stableId).padEnd(5)} ${row.kind}${name}  line ${line}`);
    }
    if (topLevel.length > 100) console.log(`    … 共 ${topLevel.length} 个`);
  }

  if (showDiff) {
    const edited = `${source}\nprint("ast-db probe")\n`;
    const editedAst = parse(edited);
    const editedSaved = store.save(file, edited, editedAst);
    const diff = store.diff(saved.fileId, editedSaved.fileId);
    const sample = ids => (ids.length ? ` [${ids.slice(0, 5).join(", ")}${ids.length > 5 ? " ..." : ""}]` : "");
    console.log(`  编辑后        新增 ${diff.added} / 删除 ${diff.removed} / 修改 ${diff.changed} / 未变 ${diff.unchanged}`);
    console.log(`  新增地址      ${diff.added}${sample(diff.addedIds)}`);
    console.log(`  修改地址      ${diff.changed}${sample(diff.changedIds)}`);
  }

  if (nodeId !== null) {
    const node = store.getNode(nodeId);
    console.log(`  节点 #${nodeId}     ${node ? JSON.stringify(node) : "不存在"}`);
  }

  if (patchId !== null) {
    if (files.length !== 1) {
      console.error("--patch 只支持单文件");
      process.exit(2);
    }
    const replacement = withFile
      ? fs.readFileSync(withFile, "utf8")
      : withSource;
    if (replacement === null) {
      console.error("--patch 需要配合 --with <源码> 或 --with-file <文件>");
      process.exit(2);
    }
    try {
      const result = store.patch(saved.fileId, patchId, replacement);
      const roundTrip = canonicalAst(parse(result.source)) === canonicalAst(result.program);
      console.log(`  补丁          替换 #${patchId} (${result.replacedKind}) → 新版本 #${result.fileId}`);
      console.log(
        `  身份变化      新增 ${result.addedStableIds.length} / 移除 ${result.removedStableIds.length} / 祖先重算 ${result.ancestorStableIds.length}`
      );
      console.log(`  补丁源码往返  ${roundTrip ? "是" : "否"}`);
      if (outPath) {
        fs.writeFileSync(outPath, result.source);
        console.log(`  补丁源码      ${path.relative(ROOT, outPath)} (${result.source.split("\n").length} 行)`);
      } else {
        console.log("--- 补丁后源码 ---");
        process.stdout.write(result.source);
      }
      if (!roundTrip) failed = true;
    } catch (error) {
      console.log(`  补丁失败      ${error.message}`);
      failed = true;
    }
  }

  if (!astSame || !outputSame || printSame === false) failed = true;
}

const totals = store.stats();
console.log(`\n库: ${dbPath}`);
console.log(`总量: ${totals.files} 个版本 / ${totals.nodes} 个节点 / ${(fs.statSync(dbPath).size / 1024).toFixed(1)} KB`);

store.close();
process.exit(failed ? 1 : 0);
