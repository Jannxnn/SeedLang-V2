#!/usr/bin/env node
/**
 * **逐语句字节码定位工具**（Phase 4 任务 B 的护栏，不是门禁）。
 *
 * 背景：compiler 门禁现在能做「整段函数字节码逐字节一致」的判定，但那句
 * 话在 `func()` / `expr()` 级别自举时**没有诊断价值**——出错只会得到
 * "整个函数字节码不同"，定位不到具体语句，更不知道是副作用漂移
 * （consts 下标 / var 槽位 / lineMap）还是指令本身错了。
 *
 * 这个工具复用 `Compiler._traceStmtResult()`（由 `this._stmtTrace` 打开，
 * 默认关闭、零开销），在每条语句编译完成后抓取：
 *   - 该语句的 code 区间 [codeStart, codeEnd)
 *   - **执行完这条语句后**的编译器可变状态：consts 长度与尾部标签、
 *     var 槽位数、局部作用域层数、funcNames 条目、_stmtCodeRanges 条目、
 *     fibKinds / elided 集合大小、NOP 抹除次数
 *
 * 然后对同一份源码分别用「JS 参考编译器」和「种子编译器（开关打开）」跑，
 * 一行一条语句地做 diff，第一条不一致的语句就是真凶。
 *
 * 用法：
 *   node tools/vm-stmt-code-ranges.js                     # 跑内置语料
 *   node tools/vm-stmt-code-ranges.js <file.seed> [...]    # 跑指定源码
 *   node tools/vm-stmt-code-ranges.js --verbose            # 打印全部语句表
 *   node tools/vm-stmt-code-ranges.js --noop <file.seed>   # 只跑 NOP 抹除消融
 *   SEED_VM_COMPILER_SEED=series node tools/vm-stmt-code-ranges.js
 *
 * 退出码：0 = 全部语句一致；1 = 有差异（打印首条差异的完整上下文）。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

const argv = process.argv.slice(2);
const verbose = argv.includes('--verbose');
const onlyNop = argv.includes('--noop');
// --inject=<spec> 故意在种子侧注入一个单方法缺陷，用来**验证本工具本身**
// 能不能把「整个函数字节码不同」收敛到具体语句。spec 见 FAULTS。
const injectArg = argv.find((a) => a.startsWith('--inject='));
const inject = injectArg ? injectArg.slice('--inject='.length) : null;
const selfTest = argv.includes('--self-test');
const files = argv.filter((a) => !a.startsWith('--'));

/** 已知的注入类型 -> 该注入"应该"被定位到哪种语句类别（用于自检断言）。 */
const FAULTS = {
  'var-off': { must: 'bytes', why: '变量槽位整体错位' },
  'const-dup': { must: 'constsLen', why: '常量表条目重复' },
  'emit-len': { must: 'span', why: '指令多发' },
  'cap-drop': { must: 'bytes', why: '闭包捕获漏扫' },
};

/**
 * 子进程侧：打开 trace 钩子，编译，输出逐语句快照。
 *
 * 必须放子进程：`SEED_VM_COMPILER_SEED` 是模块加载期读的，
 * 同一进程里没法先后跑「JS 参考」和「种子版」。
 */
const DUMP = `
const fs = require('fs');
const Module = require('module');
const INJECT = process.env.SEED_VM_STMT_INJECT || ${JSON.stringify(inject)};
if (INJECT) {
  // 注意两个坑，都在本工具第一版里踩过：
  //  (1) compiler.js 里是 require('./compiler_seed')，没有 .js 后缀，
  //      按 endsWith('compiler_seed.js') 匹配永远不命中 → 注入静默失效；
  //  (2) 工厂返回的 result 对象是**先建好、后 Object.assign 填字段**的，
  //      在工厂内部读 r.emit / r.var 拿到的还是 null。因此包一层 Proxy，
  //      在**属性被读的那一刻**才去取原始实现。
  const origLoad = Module._load;
  Module._load = function (req) {
    const m = origLoad.apply(this, arguments);
    if (/compiler_seed$/.test(String(req)) && m && m.createSeedConstantFolder) {
      const origFactory = m.createSeedConstantFolder;
      m.createSeedConstantFolder = function (force) {
        const r = origFactory(force);
        if (!r) return r;
        const wrap = (field, make) => {
          const inner = () => {
            const o = r[field];
            if (typeof o !== 'function') throw new Error('注入 ' + INJECT + ' 依赖的种子方法 ' + field + ' 未加载');
            return o;
          };
          return new Proxy(r, {
            get(t, k) {
              if (k === field && typeof t[field] === 'function') return make(inner);
              return t[k];
            },
          });
        };
        const T = {
          // 变量槽位整体 +1：等价于"var() 少分配了一个槽"。注意 var 的签名是
          // (vars, name, idx, varCount) -> {value, varCount}。
          'var-off': () => wrap('var', (inner) => (...a) => {
            const x = inner()(...a);
            return (x && typeof x === 'object') ? { value: x.value + 1, varCount: x.varCount } : x;
          }),
          // 常量表条目重复插入：consts 长度漂移，常量下标被推移。
          'const-dup': () => wrap('const', (inner) => (list, v) => { inner()(list, v); return inner()(list, v); }),
          // 加法编成减法。常量二元会被 optimizeExpr 折叠掉、走不到 op()，
          // 所以只有非常量操作数（x + y）才会真正产生差异——这本身就是一条判据。
          op: () => wrap('op', (inner) => (n) => (n === '+' ? inner()('-') : inner()(n))),
          // emit 多写一条 NOP：每条语句 span 都变长，属区间级差异。
          // 种子 emit 的签名是 (code, starts, addFn, op, arg...)，不是 (op, ...)。
          'emit-len': () => wrap('emit', (inner) => (code, starts, add, op, ...rest) => {
            const x = inner()(code, starts, add, op, ...rest);
            inner()(code, starts, add, 0);
            return x;
          }),
          // 闭包捕获扫描漏掉一切：只在有内层函数的源码上表现差异。
          'cap-drop': () => wrap('scanForCapturedVars', (inner) => () => { inner(); return 0; }),
        };
        if (!T[INJECT]) throw new Error('未知注入 ' + INJECT + '；可选 ' + Object.keys(T).join(','));
        return T[INJECT]();
      };
    }
    return m;
  };
}
const { Parser } = require(${JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'parser.js'))});
const { Compiler } = require(${JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler.js'))});
const src = fs.readFileSync(process.env.SEED_VM_STMT_SRC, 'utf8');
const ast = new Parser().parse(src);
const c = new Compiler();
c._stmtTrace = [];
const out = c.compile(ast);
// 收尾后再补一帧「全局终态」：peephole / _markClassicFibFuncs 都在 compile
// 末尾跑，语句级快照看不到它们的影响，必须单独给一个终态帧。
process.stdout.write(JSON.stringify({
  trace: c._stmtTrace,
  final: {
    codeLen: out.code.length,
    constsLen: out.consts.length,
    varsLen: out.vars.length,
    funcNamesLen: Object.keys(out.funcNames).length,
    nopRanges: c._nopTraceCount || 0,
    // 完整 code 只在这里出现一次，语句级 diff 失败时可以按偏移取片段。
    code: out.code,
  },
}));
`;

function compileInChild(srcPath, on, injectSpec) {
  const env = { ...process.env };
  delete env.SEED_VM_COMPILER_SEED;
  delete env.SEED_VM_COMPILER_SEED_VERBOSE;
  delete env.SEED_VM_STMT_INJECT;
  // 只有「种子侧」才注入缺陷；JS 参考必须干净，否则 diff 两侧同错。
  if (on) {
    env.SEED_VM_COMPILER_SEED = on;
    const spec = injectSpec || inject;
    if (spec) env.SEED_VM_STMT_INJECT = spec;
  }
  env.SEED_VM_STMT_SRC = srcPath;
  const r = spawnSync(process.execPath, ['-e', DUMP], {
    cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
  });
  if (r.status !== 0) throw new Error(`子进程退出 ${r.status}: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout);
}

/** 语句级 diff 要看的字段。顺序即报告顺序。 */
const FIELDS = [
  'fn', 'bodyId', 'index', 'type',
  'codeStart', 'codeEnd', 'span',
  'bytes',
  'constsLen', 'constsTail',
  'varsCount', 'varsTail', 'varCount',
  'localsLen', 'funcNamesLen', 'stmtRangesLen',
  'fibKinds', 'elided', 'nopRanges', 'opStarts',
];

function norm(t, base) {
  return {
    fn: t.fn,
    bodyId: t.bodyId,
    index: t.index,
    type: t.type,
    codeStart: t.codeStart,
    codeEnd: t.codeEnd,
    // span 比绝对偏移更能反映「这条语句生成了多少字节」，
    // 前面语句多生成一条也会把后续偏移整体推移，只看绝对偏移会连坐。
    span: t.codeEnd - t.codeStart,
    bytes: (t.bytes || []).join(' '),
    constsLen: t.constsLen,
    constsTail: (t.constsTail || []).join(','),
    varsCount: t.varsCount,
    varsTail: (t.varsTail || []).join(','),
    varCount: t.varCount,
    localsLen: t.localsLen,
    funcNamesLen: t.funcNamesLen,
    stmtRangesLen: t.stmtRangesLen,
    fibKinds: t.fibKinds,
    elided: t.elided,
    nopRanges: t.nopRanges,
    opStarts: t.opStarts,
    _base: base,
  };
}

/** 把 code 里一段区间渲染成「操作码 操作数...」以便人眼对比。 */
function renderCode(code, start, end) {
  if (!Array.isArray(code) || end <= start) return '';
  const parts = [];
  for (let i = start; i < end && i < code.length; i++) parts.push(code[i]);
  return parts.join(' ');
}

function diffTrace(a, b) {
  const diffs = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ta = a[i], tb = b[i];
    if (!ta || !tb) {
      diffs.push({ i, kind: 'length', a: ta, b: tb });
      continue;
    }
    const na = norm(ta, ta.codeStart - ta.codeBase);
    const nb = norm(tb, tb.codeStart - tb.codeBase);
    const bad = [];
    for (const f of FIELDS) {
      if (JSON.stringify(na[f]) !== JSON.stringify(nb[f])) bad.push(f);
    }
    if (bad.length) diffs.push({ i, kind: 'field', fields: bad, a: ta, b: tb, na, nb });
  }
  return diffs;
}

function fmtStmt(t) {
  const where = t.fn === '<top>' ? 'top' : t.fn;
  return `${where}[${t.index}] ${t.type}`;
}

function reportFile(label, src, js, seed, onLabel) {
  const diffs = diffTrace(js.trace, seed.trace);
  const finalBad = [];
  for (const k of ['codeLen', 'constsLen', 'varsLen', 'funcNamesLen', 'nopRanges']) {
    if (js.final[k] !== seed.final[k]) finalBad.push(`${k}: js=${js.final[k]} seed=${seed.final[k]}`);
  }
  const codeSame = JSON.stringify(js.final.code) === JSON.stringify(seed.final.code);

  console.log(`\n=== ${label}  (seed=${onLabel}) ===`);
  console.log(`  语句数 js=${js.trace.length} seed=${seed.trace.length}` +
    `   终态 code ${js.final.codeLen} vs ${seed.final.codeLen} 字节 ` +
    (codeSame ? '一致' : '不一致'));

  if (verbose) {
    console.log('  ' + 'seq  语句'.padEnd(26) + '偏移'.padEnd(14) + 'span'.padEnd(6) + 'consts  vars  终态');
    for (const t of js.trace) {
      console.log('  ' + String(t.seq).padEnd(5) + fmtStmt(t).padEnd(21) +
        `${t.codeStart}-${t.codeEnd}`.padEnd(14) +
        String(t.codeEnd - t.codeStart).padEnd(6) +
        `${t.constsLen}`.padEnd(8) + `${t.varsCount}`.padEnd(6) +
        `${t.fibKinds}/${t.elided}/${t.nopRanges}`);
    }
  }

  if (!diffs.length && !finalBad.length && codeSame) {
    console.log('  OK 逐语句一致');
    return true;
  }

  if (!diffs.length) {
    console.log('  语句级全一致，但终态不同：');
    for (const f of finalBad) console.log('    ' + f);
    if (!codeSame) {
      const a = js.final.code, b = seed.final.code;
      let i = 0;
      while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
      console.log(`    code 首个不同偏移 ${i}: js=${renderCode(a, Math.max(0, i - 4), i + 8)}`);
      console.log(`    ${' '.repeat(18)}seed=${renderCode(b, Math.max(0, i - 4), i + 8)}`);
    }
    return false;
  }

  const d = diffs[0];
  console.log(`  DIFF 语句 #${d.i} 起不一致（共 ${diffs.length} 处）`);
  if (d.kind === 'length') {
    console.log(`    语句数不同：js 有 ${d.a ? fmtStmt(d.a) : '(无)'}，seed 有 ${d.b ? fmtStmt(d.b) : '(无)'}`);
    return false;
  }
  const bytesBad = d.fields.includes('bytes');
  console.log(`    语句: js=${fmtStmt(d.a)}  seed=${fmtStmt(d.b)}` +
    (d.a.type !== d.b.type || d.a.fn !== d.b.fn ? '  ← 语句本身都不同，属结构级漂移' : ''));
  for (const f of d.fields) {
    if (f === 'bytes') continue;   // 单独成行渲染，见下
    console.log(`    字段 ${f}: js=${JSON.stringify(d.na[f])}  seed=${JSON.stringify(d.nb[f])}`);
  }
  if (bytesBad) {
    // 字节不一致时给「指令组」形式的 diff：把两段扁平数组按空格切词，
    // 标出第一个不同的词位，人眼能直接看出是哪条指令的操作数变了。
    const A = (d.a.bytes || []), B = (d.b.bytes || []);
    let k = 0;
    while (k < A.length && k < B.length && A[k] === B[k]) k++;
    const win = (arr) => arr.slice(Math.max(0, k - 3), k + 4).join(' ');
    console.log(`    字节 js  = ${win(A)}   (span ${A.length})`);
    console.log(`    字节 seed= ${win(B)}   (span ${B.length})`);
    if (A.length === B.length) {
      console.log(`    ↑ 长度相同、第 ${k} 个字节起内容不同：指令操作数错位（槽位/常量下标类缺陷）`);
    } else {
      console.log(`    ↑ 长度不同（${A.length} vs ${B.length}）：少发/多发指令`);
    }
  }

  if (diffs.length > 1) {
    console.log('    后续差异语句：' + diffs.slice(1, 6).map((x) =>
      `#${x.i}(${fmtStmt(x.b)})`).join(' '));
    if (diffs.length > 6) console.log(`    （共 ${diffs.length} 处，只列前 6）`);
  }

  // 一条语句带出来的差异，往往下一句又恢复——那说明是**局部**现象；
  // 若从该语句起全都不一致，属于**级联**，真正的问题在前面。
  const first = d.i;
  const allAfter = diffs.every((x) => x.i >= first);
  console.log(`    影响范围：${allAfter ? '从该语句起级联' : '仅局部若干语句'}`);
  return false;
}

// 内置语料：刻意覆盖语句种类，且包含会走 NOP 抹除 / 常量折叠 / push-range 的分支。
const BUILTIN = [
  'print(1 + 2 * 3)',
  'x = 5 + 7\nprint(x)',
  'if 1 < 2 { print(10) } else { print(20) }',
  'fn add(a b) { return a + b }\nprint(add(2 3))',
  'fn outer() { x = 1  fn inner() { return x }  return inner() }\nprint(outer())',
  'fn build() { a = []  for (i = 0; i < 5; i = i + 1) { a.push(i) }  return a }\nprint(build())',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\nprint(fib(10))',
  'fn s(n) { acc = 0  for (i = 0; i < n; i = i + 1) { acc = acc + i }  return acc }\nprint(s(5))',
  'fn gen(n) { yield n  yield n + 1 }\nout = 0\nfor v in gen(1) { out = out + v }\nprint(out)',
  'i = 0\nwhile i < 3 { print(i)  i = i + 1 }',
  // 覆盖 _containsLoopControlStmt 的两条分支：无控制语句（可用 LOOP_LT 快路径）
  // vs 有 continue/break（必须降级成三段式）。这两条生成的字节码完全不同。
  'i = 0\nwhile i < 5 { i = i + 1\n if i == 3 { continue }\n print(i) }',
  'i = 0\nwhile i < 5 { if i == 3 { break }\n i = i + 1 }',
  'i = 0\nwhile i < 5 { i = i + 1 if i == 2 { continue } else { print(i) } }',
  // 覆盖 while **尾部**融合的兜底分支（产出 INC_GLOBAL_JUMP）。`_exprAsStmt` 是整棵
  // 子树的编译期标志，所以 `c && (i = i + 1)` 里嵌套的 assign 也能产出 INC_GLOBAL，
  // 且正好是这条语句 emit 的最后 3 字节 → 命中尾部。2026-12-02 复查「尾部是死代码」
  // 时找到的反例；此前语料里一条都没有，尾部从未被任何门禁看见。
  'i = 0\nc = 1\nwhile i < 5 { c && (i = i + 1) }\nprint(i)',
  'i = 0\nc = 0\nwhile i < 5 { c || (i = i + 1) }\nprint(i)',
  // 覆盖 expr() 的 and/or 短路代码生成（第二十五刀）。左右必须非常量。
  'a = 1\nb = 2\nprint(a && b)',
  'a = 0\nb = 2\nprint(a || b)',
  'fn f(x) { return x > 1 && x < 10 }\nprint(f(5))',
  'a = 1\nb = 0\nprint((a && b) || 7)',
  // 覆盖 _nodeUsesIdentifier -> _isIdentifierUnusedInRemainingStmts 的
  // NOP 抹除路径（实测 4 次调用、4 次命中，可达且有实际编译收益）。
  'a=[]\nfor (i = 0; i < 5; i = i + 1) { a.push(i) }\nprint(a)',
  'a=[]\nfor (i = 0; i < 6; i = i + 1) { push(a, i) }\nprint(a)',
  'a=[1,2,3]\nfor (i = 0; i < 3; i = i + 1) { a[i] = i }\nprint(a)',
  'a=[]\nfor (j = 2; j < 6; j = j + 1) { b[j] = j }\nprint(a)',
  'fn f(n) { if n <= 0 { return 0 } return f(n - 1) }\nprint(f(3))',
  'a = [1, 2, 3]\nfor v in a { print(v) }',
  'fn g(x) { return x * 2 }\nh = (y) => g(y) + 1\nprint(h(4))',
  // 覆盖 _markClassicFibFuncs 的两条分支：变体 A（GET_LOCAL..LE..JUMP_FALSE）与
  // 变体 B（LT_CONST_RETURN_LOCAL 融合形态 n<2）；再加一个不命中的阴性对照。
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\nx = 3\nprint(fib(x))',
  'fn fib(n) { if n < 2 { return n } return fib(n - 1) + fib(n - 2) }\nx = 3\nprint(fib(x))',
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 1) }\nx = 3\nprint(fib(x))',
  // 两个函数常量：扫描必须逐个处理，且只有一个命中。
  'fn fib(n) { if n <= 1 { return n } return fib(n - 1) + fib(n - 2) }\nfn other(m) { return m * 3 }\nx = 3\nprint(fib(x) + other(x))',
];

/**
 * **自检**：证明这个定位工具真的能看见差异。
 *
 * 为什么需要它：本工具第一版三种注入全部"通过"，原因是 monkey patch 的
 * 匹配串写错，模块钩子从未命中——注入静默失效，工具照样打印「逐语句一致」。
 * 一个只会说 OK 的护栏比没有护栏更危险，所以每次改动工具本身都要跑这个。
 *
 * 判据：每种注入都必须在**基线必然通过**的源码上被检出，
 * 且检出的字段类别与预期一致（见 FAULTS）。
 */
function runSelfTest(tmp) {
  let pass = 0, total = 0;
  const say = (ok, msg) => { total++; if (ok) pass++; else console.log(`  FAIL ${msg}`); };

  // 每种注入挑一条最能暴露它的源码——要求基线干净、缺陷可观测。
  const CASES = {
    'var-off': 'x = 1\ny = x + 1\nprint(y)',           // 变量槽位
    'const-dup': 'print(1 + 2 * 3)',                    // 常量表
    'emit-len': 'print(1 + 2 * 3)',                     // 指令条数
    'cap-drop': 'fn outer() { x = 1  fn inner() { return x }  return inner() }\nprint(outer())',
  };

  console.log('逐语句定位工具自检（注入已知缺陷，确认都能被定位）\n');
  for (const [spec, info] of Object.entries(FAULTS)) {
    const src = CASES[spec];
    if (!src) { say(false, `${spec}: 缺少自检用例`); continue; }
    const p = path.join(tmp, `st-${spec}.seed`);
    fs.writeFileSync(p, src, 'utf8');

    // 前置：同一份源码在无注入时必须逐语句一致，否则"检出差异"是假阳性。
    const baseJs = compileInChild(p, null);
    const baseSeed = compileInChild(p, '1');
    const baseDiffs = diffTrace(baseJs.trace, baseSeed.trace);
    const baseClean = baseDiffs.length === 0 &&
      JSON.stringify(baseJs.final.code) === JSON.stringify(baseSeed.final.code);

    // 注入：只在种子侧。
    const injectMode = '1';
    const js = compileInChild(p, null);
    const seed = compileInChild(p, injectMode, spec);
    const diffs = diffTrace(js.trace, seed.trace);
    const fields = diffs.length && diffs[0].kind === 'field' ? diffs[0].fields : [];

    say(baseClean, `${spec}: 基线不干净，自检结论不可信`);
    say(diffs.length > 0, `${spec}（${info.why}）: 注入未被检出——工具已失效`);
    if (diffs.length) {
      say(fields.includes(info.must),
        `${spec}（${info.why}）: 检出但字段类别不符，期望 ${info.must}，实得 [${fields.join(',')}]`);
      // 差异必须落在**具体语句**上，而不是只体现在终态。
      say(diffs[0].kind === 'field', `${spec}: 差异未落到具体语句（只有终态不同）`);
      console.log(`  OK ${spec.padEnd(10)} -> 语句 #${diffs[0].i} ${fmtStmt(diffs[0].b)}  字段 [${fields.join(',')}]`);
    }
  }

  // 反向自检：不注注入时必须干净，否则工具会空报警。
  {
    let dirty = 0;
    for (let i = 0; i < BUILTIN.length; i++) {
      const p = path.join(tmp, `st-base${i}.seed`);
      fs.writeFileSync(p, BUILTIN[i], 'utf8');
      const a = compileInChild(p, null);
      const b = compileInChild(p, '1');
      if (diffTrace(a.trace, b.trace).length ||
        JSON.stringify(a.final.code) !== JSON.stringify(b.final.code)) dirty++;
    }
    say(dirty === 0, `无注入时有 ${dirty}/${BUILTIN.length} 条源码报了假差异`);
    console.log(`  OK 无注入基线    -> ${BUILTIN.length - dirty}/${BUILTIN.length} 干净`);
  }

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  console.log(`\n  RESULT: ${pass}/${total} PASS`);
  if (pass !== total) process.exit(1);
}

function main() {
  // 父进程不能设开关：JS 参考若也是种子版，diff 永远为空（假绿）。
  // 子进程用独立 env 覆盖，正反两侧各跑一次。
  const seedMode = process.env.SEED_VM_COMPILER_SEED || '1';
  const inherited = process.env.SEED_VM_COMPILER_SEED;
  delete process.env.SEED_VM_COMPILER_SEED;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-stmt-ranges-'));
  let bad = 0, total = 0;
  try {
    if (selfTest) return runSelfTest(tmp);

    const items = files.length
      ? files.map((f) => ({ label: path.basename(f), src: fs.readFileSync(f, 'utf8') }))
      : BUILTIN.map((s, i) => ({ label: `builtin#${i} ${s.split('\n')[0].slice(0, 40)}`, src: s }));

    console.log(`逐语句字节码定位  开关=${seedMode}` +
      (inherited ? '（父进程继承）' : '（默认）') + (onlyNop ? '  [NOP 消融]' : ''));

    for (const it of items) {
      const p = path.join(tmp, `c${total}.seed`);
      fs.writeFileSync(p, it.src, 'utf8');
      const js = compileInChild(p, null);
      const seed = compileInChild(p, seedMode);
      total++;
      if (!reportFile(it.label, it.src, js, seed, seedMode)) bad++;
    }
  } finally {
    if (!selfTest) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  console.log(`\n  RESULT: ${total - bad}/${total} 源码逐语句一致`);
  if (bad) process.exit(1);
}

main();
