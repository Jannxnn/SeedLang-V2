#!/usr/bin/env node
/**
 * 把 `selfhost/clc/clc_cli_full.seed` 里"首参是 AST 节点"的形参标注成 `any`。
 *
 * ## 为什么需要它
 *
 * 第 7 轮实测：给这些形参加 `any` 标注后，TS CLC 的 bootstrap 错误数
 * **1538 → 1369（−11%）**。原因是 CLC 的类型推断推不出"AST 节点就是映射"
 * 这条事实，而这 16 个形参恰好是全部 AST 处理函数的入口。
 *
 * ## 为什么不能直接加标注
 *
 * 签入的 `selfhost/clc/clc_cli.exe`（路径 A，目前唯一可用的编译器）
 * 用的是旧解析器，**解析不了任何标注**，直接报
 * `Parse error: expected IDENT got COLON`。
 * 所以带标注的 seed 必须配合 `tools/strip-type-annotations.js` 使用：
 * 交给路径 A 之前先擦掉标注。
 *
 * ## 用法
 *
 *   node tools/annotate-ast-params.js --check    # 只报告，不改
 *   node tools/annotate-ast-params.js --write    # 写入 seed
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const SEED = path.join(ROOT, 'selfhost', 'clc', 'clc_cli_full.seed');

const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));

/** 不像"取值字段"的属性名（字符串也有 → 不能作为"这是映射"的证据） */
const STRINGISH = new Set(['length', 'len', 'size']);

/**
 * 需要按"调用点不变量"标注的形参（**不能**靠函数体单独判断）。
 *
 * 这些函数本身只写 `for s in stmts`，body 里看的是 `s.field`（循环变量），
 * 单看函数体推不出 `stmts` 是数组。但**所有调用处**传的都是映射字段
 * （`gCollectVars(s.then vars)`、`hasSideEffectStmt(s.body)` …），
 * 所以按调用点的不变量直接标定：
 *
 *   - `stmts: [any]` —— 语句数组（AST 节点数组）
 *   - `vars: set`    —— 变量名集合（`inferIntVarsFromStmts` 返回 `set()`）
 *
 * **实测收益巨大**：只加这 6 个函数、7 个形参的标注，
 * bootstrap 的 gcc 错误数从 **1309 → 591（−718，−55%）**。
 * 原因是它同时解开了两个互相咬合的约束：
 *   1. `stmts` 成为 `SlArray*` → for-in 不再把数组当整数解引用；
 *   2. 形参期望数组 → 调用处的 `s.then` / `s.body` 被降级成
 *      `sl_map_get(...).aval`（而不是 `sl_to_int(...)`）→ `s` 被认定是映射
 *      → 循环里 `s.type` 等字段访问全部正确。
 *
 * 这是第 11 轮"单点修补已到极限"结论的正确做法：**两步必须同时做**，
 * 单独做任何一步都零收益（已各自实测过）。
 */
const CALLSITE_ANNOTATIONS = {
  gCollectVars: { stmts: '[any]', vars: 'set' },
  hasSideEffectStmt: { stmts: '[any]' },
  hasRecursiveCall: { stmts: '[any]' },
  inferIntArraysFromStmts: { stmts: '[any]' },
  inferIntVarsFromStmts: { stmts: '[any]' },
  collectIntArraysInStmts: { stmts: '[any]' },
};

function main() {
  const write = process.argv.includes('--write');
  const text = fs.readFileSync(SEED, 'utf8');
  const ast = parse(text);

  const fns = [];
  for (const s of ast.statements) {
    if (s.type === 'FunctionDef' && s.name && (s.params || []).length) {
      // 已经有标注就跳过（幂等）
      fns.push({ name: s.name, line: s.line, params: s.params || [], body: s.body, annotated: (s.paramTypes || []).length > 0 });
    }
  }

  // 证据：形参被 `p.field` 形式访问（非字符串专有属性）→ 它是映射
  const targets = [];
  for (const f of fns) {
    const params = new Set(f.params);
    const isMap = new Set();
    (function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.type === 'Member' && !n.computed && n.object?.type === 'Identifier' && params.has(n.object.name)) {
        const prop = typeof n.property === 'string' ? n.property : (n.property?.name || '');
        if (prop && !STRINGISH.has(prop)) isMap.add(n.object.name);
      }
      for (const k of Object.keys(n)) {
        if (k === 'type') continue;
        const v = n[k];
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') walk(v);
      }
    })(f.body);
    if (isMap.size) targets.push({ ...f, isMap });
  }
  // 调用点不变量目标：这些函数内部只访问循环变量，单看函数体推不出形参类型，
  // 但所有调用处都传映射字段（见 CALLSITE_ANNOTATIONS 注释）。
  for (const f of fns) {
    if (CALLSITE_ANNOTATIONS[f.name] && !targets.some(t => t.name === f.name)) {
      targets.push({ ...f, isMap: new Set() });
    }
  }
  targets.sort((a, b) => (a.line || 0) - (b.line || 0));

  const lines = text.split('\n');
  let patchedFns = 0, patchedParams = 0;
  for (const t of targets) {
    const idx = (t.line || 0) - 1;
    if (idx < 0 || idx >= lines.length) continue;
    const m = /^(\s*fn\s+[\w]+\s*\()([^)]*)(\).*)$/.exec(lines[idx]);
    if (!m) continue;
    const parts = m[2].trim().split(/\s+/).filter(Boolean);
    const callSite = CALLSITE_ANNOTATIONS[t.name];
    let changed = false;
    const out = parts.map(p => {
      if (p.includes(':')) return p;                         // 已有标注，幂等
      const forced = callSite ? callSite[p] : undefined;
      if (forced) { changed = true; patchedParams++; return `${p}: ${forced}`; }
      if (t.isMap.has(p)) { changed = true; patchedParams++; return `${p}: any`; }
      return p;
    });
    if (!changed) continue;
    lines[idx] = `${m[1]}${out.join(' ')}${m[3]}`;
    patchedFns++;
  }

  console.log(`AST-node 形参标注：${patchedFns} 个函数 / ${patchedParams} 个形参`);
  for (const t of targets) {
    const callSite = CALLSITE_ANNOTATIONS[t.name];
    const extra = callSite ? Object.keys(callSite).join(', ') + ' [调用点不变量]' : '';
    const own = [...t.isMap].join(', ');
    console.log(`  fn ${t.name}(${[own, extra].filter(Boolean).join('; ')})`);
  }

  if (write) {
    fs.writeFileSync(SEED, lines.join('\n'));
    console.log(`\n已写入 ${path.relative(ROOT, SEED)}`);
    console.log('提醒：交给 selfhost/clc/clc_cli.exe 之前，必须先用');
    console.log('      tools/strip-type-annotations.js 擦掉标注。');
  } else {
    console.log('\n（--check 模式，未改动文件）');
  }
  return 0;
}

process.exit(main());
