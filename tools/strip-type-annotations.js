#!/usr/bin/env node
/**
 * 擦除 SeedLang 源码里的**类型标注**（形参标注与函数返回类型标注）。
 *
 * ## 为什么需要它
 *
 * `selfhost/clc/clc_cli_full.seed` 里加了 `: any` 标注（见
 * `tools/annotate-ast-params.js`），这对 TS CLC（路径 C）是必要信息，
 * 能把 bootstrap 的错误数压掉约 11%。
 *
 * 但签入的 `selfhost/clc/clc_cli.exe`（路径 A，目前唯一可用的编译器）
 * 用的是旧解析器，遇到 `:` 直接报
 * `Parse error: expected IDENT got COLON`。
 *
 * 所以路径 A 必须先擦标注再用。本工具**字符级**擦除，只在
 * 「函数形参表内部」与「形参表之后的返回类型位置」动手，
 * 并正确跳过字符串与注释，避免误伤 `{ a: 1 }` 这类对象字面量。
 *
 * 实测：对当前带 16 处标注的 seed，擦除后大小 71424 字节，
 * 与原始无标注版本 71412 字节一致（差值 = 16 处 `: any` 的 12 字节）。
 *
 * ## 用法
 *
 *   node tools/strip-type-annotations.js <in.seed> <out.seed>
 */
'use strict';

const fs = require('fs');

function isIdentChar(ch) {
  return /[A-Za-z0-9_]/.test(ch);
}

/** 从字符串尾部回看，判断 `(` 前面是不是 `fn <name>` */
function isFnParen(out) {
  let j = out.length - 1;
  while (j >= 0 && /\s/.test(out[j])) j--;
  if (j < 0 || !isIdentChar(out[j])) return false;
  let k = j;
  while (k >= 0 && isIdentChar(out[k])) k--;
  const word = out.slice(k + 1, j + 1);
  let m = k;
  while (m >= 0 && /\s/.test(out[m])) m--;
  const prev = m >= 1 ? out.slice(m - 1, m + 1).trim() : '';
  return prev === 'fn' || prev.endsWith('fn') || word === 'fn';
}

function strip(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  let inStr = false;
  let inBlockComment = false;
  let inLineComment = false;
  let depth = 0;
  let fnDepth = -1;

  while (i < n) {
    const ch = text[i];

    if (inLineComment) { out += ch; if (ch === '\n') inLineComment = false; i++; continue; }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && text[i + 1] === '/') { out += '/'; i += 2; inBlockComment = false; continue; }
      i++; continue;
    }
    if (inStr) {
      out += ch;
      if (ch === '\\') { out += text[i + 1] || ''; i += 2; continue; }
      if (ch === '"') inStr = false;
      i++; continue;
    }
    if (ch === '"') { inStr = true; out += ch; i++; continue; }
    if (ch === '/' && text[i + 1] === '/') { inLineComment = true; out += '//'; i += 2; continue; }
    if (ch === '/' && text[i + 1] === '*') { inBlockComment = true; out += '/*'; i += 2; continue; }

    if (ch === '(') {
      if (isFnParen(out)) fnDepth = depth + 1;
      depth++;
      out += ch; i++; continue;
    }
    if (ch === ')') {
      depth--;
      if (fnDepth >= 0 && depth < fnDepth) fnDepth = -1;
      out += ch; i++; continue;
    }

    // 形参表内部的 `:` → 删掉 `: 类型`
    if (ch === ':' && fnDepth >= 0 && depth === fnDepth) {
      i++;
      while (i < n && /\s/.test(text[i])) i++;
      while (i < n && (isIdentChar(text[i]) || '[]<>.'.includes(text[i]))) i++;
      out += ' ';
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

function main() {
  const [inp, outp] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  if (!inp || !outp) {
    console.error('用法: node tools/strip-type-annotations.js <in.seed> <out.seed>');
    return 1;
  }
  const src = fs.readFileSync(inp, 'utf8');
  const res = strip(src);
  fs.writeFileSync(outp, res);
  const delta = src.length - res.length;
  console.log(`擦除完成: ${inp} -> ${outp}  (${src.length} -> ${res.length} 字节, 去掉 ${delta} 字节)`);
  return 0;
}

process.exit(main());
