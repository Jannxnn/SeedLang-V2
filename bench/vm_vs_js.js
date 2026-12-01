#!/usr/bin/env node
/**
 * VM vs 手写 JS 基准 —— 同一负载在四个后端上的对比（此前仓库没有这个口径）。
 *
 * 用法:
 *   node bench/vm_vs_js.js [--reps 3] [--warm 1] [--workload scalar,array,object,fib] [--quick]
 *
 * 四个后端:
 *   - js       : 手写等价 JavaScript，进程内直跑（基准 1×）
 *   - compiled : dist/cli.js --compile 产物（compile 不计时，只计 node 子进程运行）
 *   - vm       : SeedLangVM 进程内（executionGuard:false，与 CLI --vm 一致）
 *   - interp   : AST 解释器进程内（默认 SEED_INTERP_JIT 行为，与 CLI 直跑一致）
 *
 * 每个负载先做输出一致性校验（四后端打印必须相同，浮点统一 toInt(x*1000)），
 * 再 host 侧计时（median）。只读：编译产物写到 os.tmpdir()。
 */
"use strict";

const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");

// ---------- 负载定义 ----------

// 1. 标量循环：5M 次 total += i（全局变量读写 + 分派）
const scalarSeed = `
total = 0
i = 0
while i < 5000000 {
  total = total + i
  i = i + 1
}
print(total)
`;
const scalarJs = () => {
  let total = 0, i = 0;
  while (i < 5000000) { total = total + i; i = i + 1; }
  return String(total);
};

// 2. 数组数值密集：两层 MLP 前向（数组下标 + 浮点乘加），输出 toInt(checksum*1000)
const mlpSeed = `
nIn = 16
nHid = 16
nOut = 16
samples = 4000

w1 = []
i = 0
while i < nIn * nHid { push(w1 0.001 * (i % 7 - 3))  i = i + 1 }
w2 = []
i = 0
while i < nHid * nOut { push(w2 0.001 * (i % 5 - 2))  i = i + 1 }
b1 = []
i = 0
while i < nHid { push(b1 0.01)  i = i + 1 }
b2 = []
i = 0
while i < nOut { push(b2 0.01)  i = i + 1 }

checksum = 0.0
s = 0
while s < samples {
  h = []
  j = 0
  while j < nHid {
    acc = 0.0
    k = 0
    while k < nIn {
      acc = acc + w1[j * nIn + k] * (s % 13 - 6) * 0.1
      k = k + 1
    }
    push(h acc + b1[j])
    j = j + 1
  }
  o = 0
  while o < nOut {
    acc2 = 0.0
    j = 0
    while j < nHid {
      acc2 = acc2 + w2[o * nHid + j] * h[j]
      j = j + 1
    }
    checksum = checksum + acc2 + b2[o]
    o = o + 1
  }
  s = s + 1
}
print(floor(checksum * 1000))
`;
const mlpJs = () => {
  const nIn = 16, nHid = 16, nOut = 16, samples = 4000;
  const w1 = [], w2 = [], b1 = [], b2 = [];
  for (let i = 0; i < nIn * nHid; i++) w1.push(0.001 * (i % 7 - 3));
  for (let i = 0; i < nHid * nOut; i++) w2.push(0.001 * (i % 5 - 2));
  for (let i = 0; i < nHid; i++) b1.push(0.01);
  for (let i = 0; i < nOut; i++) b2.push(0.01);
  let checksum = 0.0;
  for (let s = 0; s < samples; s++) {
    const h = [];
    for (let j = 0; j < nHid; j++) {
      let acc = 0.0;
      for (let k = 0; k < nIn; k++) acc += w1[j * nIn + k] * (s % 13 - 6) * 0.1;
      h.push(acc + b1[j]);
    }
    for (let o = 0; o < nOut; o++) {
      let acc2 = 0.0;
      for (let j = 0; j < nHid; j++) acc2 += w2[o * nHid + j] * h[j];
      checksum += acc2 + b2[o];
    }
  }
  return String(Math.floor(checksum * 1000));
};

// 3. 对象属性密集：200 点 × 1000 轮 move（每轮 3 次属性写 + 3 次读 + 索引访问）
const objectSeed = `
fn makePoint(x y) {
  return {px: x py: y moved: 0}
}
fn move(p dx dy) {
  p.px = p.px + dx
  p.py = p.py + dy
  p.moved = p.moved + 1
}

pts = []
i = 0
while i < 200 {
  push(pts makePoint(i i))
  i = i + 1
}

sum = 0
r = 0
while r < 1000 {
  j = 0
  while j < 200 {
    p = pts[j]
    move(p 1 1)
    sum = sum + p.px + p.py
    j = j + 1
  }
  r = r + 1
}
print(sum)
`;
const makePointJs = (x, y) => ({ px: x, py: y, moved: 0 });
const moveJs = (p, dx, dy) => { p.px += dx; p.py += dy; p.moved += 1; };
const objectJs = () => {
  const pts = [];
  for (let i = 0; i < 200; i++) pts.push(makePointJs(i, i));
  let sum = 0;
  for (let r = 0; r < 1000; r++) {
    for (let j = 0; j < 200; j++) {
      const p = pts[j];
      moveJs(p, 1, 1);
      sum += p.px + p.py;
    }
  }
  return String(sum);
};

// 4. 类方法密集：40 万次方法调用（每次 1 读 + 1 写原语）
const methodSeed = `
class Point {
  fn init(x y) { this.x = x  this.y = y }
  fn norm() { return this.x + this.y }
  fn bump(d) { this.x = this.x + d }
}
pts = []
i = 0
while i < 200 {
  push(pts Point(i i))
  i = i + 1
}

sum = 0
r = 0
while r < 1000 {
  j = 0
  while j < 200 {
    p = pts[j]
    sum = sum + p.norm()
    p.bump(1)
    j = j + 1
  }
  r = r + 1
}
print(sum)
`;
// 类定义提到计时函数外：否则每 rep 重新定义 class，JS 基线被人为放慢
// （SeedLang 的 class 是编译期常量，只定义一次）。
class PointJs {
  constructor(x, y) { this.x = x; this.y = y; }
  norm() { return this.x + this.y; }
  bump(d) { this.x = this.x + d; }
}
const methodJs = () => {
  const pts = [];
  for (let i = 0; i < 200; i++) pts.push(new PointJs(i, i));
  let sum = 0;
  for (let r = 0; r < 1000; r++) {
    for (let j = 0; j < 200; j++) {
      const p = pts[j];
      sum += p.norm();
      p.bump(1);
    }
  }
  return String(sum);
};

// 5. 递归调用：fib(23)
const fibSeed = `
fn fib(n) {
  if n < 2 { return n }
  return fib(n - 1) + fib(n - 2)
}
print(fib(23))
`;
const fibJsFn = n => n < 2 ? n : fibJsFn(n - 1) + fibJsFn(n - 2);
const fibJs = () => String(fibJsFn(23));

// 6. 实例构造密集：20 万次「单参构造 + 方法调用」
const ctorSeed = `
class Box {
  fn init(v) { this.v = v }
  fn get() { return this.v }
}
pts = []
i = 0
while i < 200000 {
  push(pts Box(i))
  i = i + 1
}
sum = 0
j = 0
while j < 200000 {
  sum = sum + pts[j].get()
  j = j + 1
}
print(sum)
`;
class BoxJs {
  constructor(v) { this.v = v; }
  get() { return this.v; }
}
const ctorJs = () => {
  const pts = [];
  for (let i = 0; i < 200000; i++) pts.push(new BoxJs(i));
  let sum = 0;
  for (let j = 0; j < 200000; j++) sum += pts[j].get();
  return String(sum);
};

const WORKLOADS = {
  scalar: { seed: scalarSeed, js: scalarJs, note: "5M 次全局累加循环" },
  array: { seed: mlpSeed, js: mlpJs, note: "MLP 前向 ~2M MAC，数组下标密集" },
  object: { seed: objectSeed, js: objectJs, note: "20 万次 move 调用，属性读写密集" },
  method: { seed: methodSeed, js: methodJs, note: "40 万次类方法调用（norm + bump）" },
  ctor: { seed: ctorSeed, js: ctorJs, note: "20 万次实例构造 + 方法调用" },
  fib: { seed: fibSeed, js: fibJs, note: "fib(23) 递归 ~57k 次调用" }
};

// ---------- 后端 runner ----------

function runJsBackend(wl) {
  const t0 = process.hrtime.bigint();
  const out = wl.js();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { out, ms };
}

function runVmBackend(wl, shared) {
  const { SeedLangVM } = require(path.join(ROOT, "src", "runtime", "vm.js"));
  let vm;
  if (shared) {
    if (!shared.vm) shared.vm = new SeedLangVM({ executionGuard: false });
    vm = shared.vm;
  } else {
    vm = new SeedLangVM({ executionGuard: false });
  }
  const t0 = process.hrtime.bigint();
  const result = vm.run(wl.seed);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (!result || !result.success) {
    throw new Error(`VM 运行失败: ${result && result.error}`);
  }
  const out = (result.output || []).join("\n");
  return { out, ms };
}

function runInterpBackend(wl, shared) {
  const { parse } = require(path.join(ROOT, "dist", "core", "parser.js"));
  const { Interpreter } = require(path.join(ROOT, "dist", "core", "interpreter.js"));
  let interpreter;
  if (shared) {
    if (!shared.interpreter) shared.interpreter = new Interpreter({ mirrorPrintToConsole: false });
    interpreter = shared.interpreter;
  } else {
    interpreter = new Interpreter({ mirrorPrintToConsole: false });
  }
  const t0 = process.hrtime.bigint();
  interpreter.interpret(parse(wl.seed));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const out = (interpreter.getOutput() || []).join("\n");
  return { out, ms };
}

// compiled 后端：compile 一次（不计时），之后每次 rep spawn node 只计运行
function compileBackend(seedText, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `seed-vmjs-${tag}-`));
  const seedPath = path.join(dir, "main.seed");
  const jsPath = path.join(dir, "main.js");
  fs.writeFileSync(seedPath, seedText);
  const c = spawnSync("node", [path.join(ROOT, "dist", "cli.js"), "--compile", seedPath, "-o", jsPath],
    { encoding: "utf-8", timeout: 120000 });
  if (c.status !== 0 || !fs.existsSync(jsPath)) {
    throw new Error(`--compile 失败: ${c.stderr || c.stdout}`);
  }
  return jsPath;
}

function runCompiledOnce(jsPath) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync("node", [jsPath], { encoding: "utf-8", timeout: 300000 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.status !== 0) throw new Error(`compiled 运行失败: ${r.stderr}`);
  const out = (r.stdout || "").trim();
  return { out, ms };
}

// ---------- 计时与汇总 ----------

function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(fn, reps, warm) {
  const times = [];
  let out = null;
  for (let i = 0; i < warm + reps; i++) {
    const { out: o, ms } = fn();
    if (i >= warm) times.push(ms);
    out = o;
  }
  return { median: median(times), out };
}

function normalizeOut(out) {
  return String(out || "").trim();
}

async function main() {
  const argv = process.argv.slice(2);
  let reps = 3, warm = 1, only = null, steady = false, jsonMode = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--reps") reps = Math.max(1, Number(argv[++i]) || 3);
    else if (argv[i] === "--warm") warm = Math.max(0, Number(argv[++i]) || 0);
    else if (argv[i] === "--workload") only = argv[++i].split(",");
    else if (argv[i] === "--quick") { reps = 1; warm = 0; }
    else if (argv[i] === "--steady") steady = true;
    else if (argv[i] === "--json") jsonMode = true;
  }

  const say = jsonMode ? () => {} : (...a) => console.log(...a);
  // steady 口径必须越过 V8 的分级编译期：生成函数的优化采样按「循环进入次数」
  // 计，20 次预热仍不够（实测 warm=20 时 array 4.3ms，warm=60 时 2.2ms）。
  // 只对进程内后端（JS / VM）加长预热；解释器一次 1–4 秒、compiled 每次 spawn
  // 一个 node，加长预热会让基准跑成几分钟，且它们的数字不用于稳态比较。
  const warmup = steady ? Math.max(warm, 60) : warm;
  const slowWarmup = warm;
  if (!jsonMode) {
    console.log("=".repeat(76));
    console.log("  VM vs 手写 JS 基准（手写 JS = 1×；median of", reps, "reps, host 侧计时" +
      (steady ? `；steady：复用同一 VM，JS/VM 预热 ≥${warmup} 次以越过 V8 分级编译` : "") + "）");
    console.log("=".repeat(76));
  }

  const names = only ? only.filter(n => WORKLOADS[n]) : Object.keys(WORKLOADS);
  const results = [];

  for (const name of names) {
    const wl = WORKLOADS[name];
    say(`\n[${name}] ${wl.note}`);

    // 各后端各跑一次取输出做一致性校验（不计入正式计时）。
    // 解释器的校验运行（1–4 秒）必须放到计量**之后**：它会显著改变堆/GC 状态，
    // 放在 VM 计时之前会把 GC 影响算进 VM 的稳态数字（实测 array 4.3ms vs 2.2ms）。
    const jsOut = normalizeOut(wl.js());
    const vmOut = normalizeOut(runVmBackend(wl, steady ? {} : null).out);
    let compiledOut = null, compiledPath = null;
    try {
      compiledPath = compileBackend(wl.seed, name);
      compiledOut = normalizeOut(runCompiledOnce(compiledPath).out);
    } catch (e) {
      compiledOut = `COMPILE_FAIL: ${e.message.split("\n")[0]}`;
    }

    const js = measure(runJsBackend.bind(null, wl), reps, warmup);
    const vmShared = steady ? {} : null;
    const vm = measure(runVmBackend.bind(null, wl, vmShared), reps, warmup);
    let compiled = { median: NaN, out: compiledOut };
    if (!compiledOut.startsWith("COMPILE_FAIL")) {
      compiled = measure(runCompiledOnce.bind(null, compiledPath), reps, slowWarmup);
    }

    const interpOut = normalizeOut(runInterpBackend(wl, steady ? {} : null).out);
    const parity = (jsOut === vmOut && jsOut === interpOut
      && (compiledOut === jsOut || compiledOut.startsWith("COMPILE_FAIL")));
    if (!parity) {
      say(`  ⚠️ 输出不一致: js=${jsOut} vm=${vmOut} interp=${interpOut} compiled=${compiledOut}`);
    }

    const interpShared = steady ? {} : null;
    const interp = measure(runInterpBackend.bind(null, wl, interpShared), reps, slowWarmup);

    say(`  手写 JS   ${js.median.toFixed(1).padStart(9)} ms  (1×)`);
    say(`  compiled  ${compiled.median.toFixed(1).padStart(9)} ms  (${(compiled.median / js.median).toFixed(1)}×)  [含 node 启动 ~40ms]`);
    say(`  --vm      ${vm.median.toFixed(1).padStart(9)} ms  (${(vm.median / js.median).toFixed(1)}×)`);
    say(`  解释器    ${interp.median.toFixed(1).padStart(9)} ms  (${(interp.median / js.median).toFixed(1)}×)`);

    results.push({ name, parity, js: js.median, vm: vm.median, interp: interp.median,
      compiled: compiled.median, vmVsJs: vm.median / js.median, vmVsInterp: vm.median / interp.median });
  }

  if (jsonMode) {
    console.log(JSON.stringify({ steady, reps, warm, results }, null, 2));
    return;
  }

  console.log("\n" + "=".repeat(76));
  console.log("  汇总（VM / 手写 JS，越小越好；VM / 解释器 >1 = 比 AST 慢）");
  console.log("=".repeat(76));
  for (const r of results) {
    const parityMark = r.parity ? "✓" : "✗";
    console.log(
      `  ${r.name.padEnd(8)} VM/JS ${r.vmVsJs.toFixed(1).padStart(7)}×  ` +
      `VM/interp ${r.vmVsInterp.toFixed(2).padStart(7)}×  ` +
      `parity ${parityMark}`
    );
  }
}

main().catch(e => { console.error(e); process.exit(1); });
