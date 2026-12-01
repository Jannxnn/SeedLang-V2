'use strict';
/**
 * Phase 4 任务 B 的选块工具：统计 compiler.js 里「尚未自举」的方法在真实语料上
 * 的调用次数，用来做**可达性验证**。
 *
 * 为什么需要它：不可达的块搬过去只能算能力验证，不算实际覆盖；而
 * `calls>0 && truthy>0` 才是「生产路径真的走这条分支」的证据。
 * 历史上 9 个 `_try*ForC` 就是在顶层 forC 上 0 命中，白搬了一轮。
 *
 * 用法：
 *   node tools/probe-compiler-methods.js            # 全部语料
 *   PROBE_VERBOSE=1 node tools/probe-compiler-methods.js
 *   node tools/probe-compiler-methods.js --include=basic/*
 *
 * 「已自举」的判定不靠手维护清单：直接读 compiler.js 源码，按缩进切出每个方法
 * 的方法体，含 `_seedConstFolder.` 即视为已接入。加一刀后无需改本工具。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const COMPILER_SRC = path.join(ROOT, 'src', 'runtime', 'vm', 'compiler.js');
const SEED_DIR = path.join(ROOT, 'tests', 'seed');

const { Compiler } = require(COMPILER_SRC);
const { SeedLangVM } = require(path.join(ROOT, 'src', 'runtime', 'vm.js'));

/** 按 4 空格缩进切出每个 `_method(` 的方法体，判断是否已接入种子。 */
function scanSelfHosted(source) {
  const lines = source.split(/\r?\n/);
  const out = new Map();
  const defRe = /^ {4}(_[A-Za-z][A-Za-z0-9]*)\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const m = defRe.exec(lines[i]);
    if (!m) continue;
    const name = m[1];
    let body = lines[i];
    for (let j = i + 1; j < lines.length; j++) {
      // 下一个同缩进成员 / 类结束
      if (/^ {4}\S/.test(lines[j]) || /^ {0,3}\}/.test(lines[j])) break;
      body += '\n' + lines[j];
    }
    out.set(name, /_seedConstFolder\./.test(body));
  }
  return out;
}

function collect(dir) {
  const acc = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) acc.push(...collect(p));
    else if (e.name.endsWith('.seed')) acc.push(p);
  }
  return acc.sort();
}

function globToRegExp(glob) {
  let re = '^';
  for (const ch of glob) {
    if (ch === '*') re += '[^/\\\\]*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$');
}

const includeArg = process.argv.find((a) => a.startsWith('--include='));
const includeRes = includeArg ? includeArg.slice('--include='.length).split(',').map((s) => globToRegExp(s.trim())) : null;

const selfHosted = scanSelfHosted(fs.readFileSync(COMPILER_SRC, 'utf8'));

const stats = new Map();
const proto = Compiler.prototype;
for (const name of Object.getOwnPropertyNames(proto)) {
  if (name === 'constructor' || !name.startsWith('_')) continue;
  if (selfHosted.get(name)) continue; // 已接入种子
  const orig = proto[name];
  if (typeof orig !== 'function') continue;
  const rec = { calls: 0, truthy: 0, obj: 0, errors: 0 };
  stats.set(name, rec);
  proto[name] = function patched(...args) {
    rec.calls++;
    let r;
    try {
      r = orig.apply(this, args);
    } catch (e) {
      rec.errors++;
      throw e;
    }
    if (r) { rec.truthy++; if (typeof r === 'object') rec.obj++; }
    return r;
  };
}

let files = collect(SEED_DIR);
if (includeRes) {
  files = files.filter((f) => {
    const rel = path.relative(SEED_DIR, f).replace(/\\/g, '/');
    return includeRes.some((re) => re.test(rel));
  });
}

let ok = 0;
let failed = 0;
for (const f of files) {
  if (process.env.PROBE_VERBOSE) console.error('[run] ' + path.relative(SEED_DIR, f));
  try {
    new SeedLangVM({ maxInstructions: 10000000 }).run(fs.readFileSync(f, 'utf8'));
    ok++;
  } catch (e) {
    failed++;
    if (process.env.PROBE_VERBOSE) console.error('  fail: ' + e.message);
  }
}

const rows = [...stats.entries()]
  .map(([name, v]) => ({ name, ...v }))
  .sort((a, b) => b.calls - a.calls);

console.log(`语料 ${ok}/${files.length} 通过（失败 ${failed}）；未接入的方法 ${rows.length} 个\n`);
console.log('calls\ttruthy\tobj\terr\tname');
for (const r of rows) console.log(`${r.calls}\t${r.truthy}\t${r.obj}\t${r.errors}\t${r.name}`);

const reachable = rows.filter((r) => r.calls > 0);
const dead = rows.filter((r) => r.calls === 0);
console.log(`\n可达 ${reachable.length} 个，0 命中（不可达）${dead.length} 个`);
if (dead.length) console.log('不可达：' + dead.map((r) => r.name).join(', '));
console.log('\n判据：calls>0 且 truthy>0 才值得搬；calls=0 的块只能算能力验证。');
