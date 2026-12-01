#!/usr/bin/env node
/**
 * VM 自举 Phase 4 — 运行时原生 ABI 最小门禁。
 *
 * 目标不是证明"种子能编成 exe"（那已由 VM_SEED_CLC_AUDIT 的 31/31 覆盖），
 * 而是证明**同一条种子逻辑在原生 exe 里执行的结果**与 `compileToJS` 的
 * JS 参考路径逐例一致。
 *
 * 当前覆盖三块最小编译器子模块：
 *   1. opcodes.seed：标量 + 映射参数 ABI；
 *   2. ast_contains.seed：AST 映射 + 宿主谓词闭包 + 动态值 ABI；
 *   3. const_fold.seed：`: value` 异构返回 + 对象展开 + JSON 规范化输出。
 * 另含 R1/R2 桥接检查：`compiler_seed.op` 在 SEED_VM_COMPILER_NATIVE=opcode 下、
 * `const_fold` 三函数在 =constant-fold 下必须走原生 exe，且开关前后编译器
 * 字节码逐字一致。
 *
 * 关键约束（都是实测踩过的坑）：
 *   - 必须 `SEED_CLC_STRICT_BUILD=1`，只生成 .c 不算通过；
 *   - wrapper 用 `args()` 读用例名，避免给每个用例重新编译；
 *   - AST 里的映射必须能被原生侧识别成 SL_MAP，不能按 SL_ARR 装箱；
 *   - 只比较**规范化后的标准输出**，不依赖 print 的显示差异。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SEED_DIR = path.join(ROOT, 'selfhost', 'vm');
const { OP } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'opcodes.js'));

const OP_MAP = {
  '+': OP.ADD, '-': OP.SUB, '*': OP.MUL, '/': OP.DIV, '%': OP.MOD,
  '==': OP.EQ, '!=': OP.NE, '<': OP.LT, '<=': OP.LE, '>': OP.GT, '>=': OP.GE,
  'and': OP.AND, 'or': OP.OR,
  '&': OP.BITAND, '|': OP.BITOR, '^': OP.BITXOR, '<<': OP.SHL, '>>': OP.SHR,
};
const OP_ORDER = ['+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=', 'and', 'or', '&', '|', '^', '<<', '>>'];

function seedLiteral(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`non-finite number in seed literal: ${v}`);
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return '[' + v.map(seedLiteral).join(' ') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).map((k) => `${JSON.stringify(k)}: ${seedLiteral(v[k])}`).join(' ') + '}';
  }
  throw new Error(`unsupported seed literal: ${String(v)}`);
}

function importPath(fromDir, target) {
  let rel = path.relative(fromDir, target).replace(/\\/g, '/');
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
}

function compileNative(wrapperPath, cPath) {
  const out = execFileSync(process.execPath, [CLI, wrapperPath, '--compile-c', '-o', cPath], {
    cwd: ROOT,
    env: { ...process.env, SEED_CLC_STRICT_BUILD: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  });
  if (!/Native:/.test(out)) {
    throw new Error(`strict CLC did not produce native executable:\n${out}`);
  }
  const exe = cPath.replace(/\.c$/i, process.platform === 'win32' ? '.exe' : '');
  if (!fs.existsSync(exe)) throw new Error(`native executable missing: ${exe}`);
  return exe;
}

function runExe(exe, args) {
  return execFileSync(exe, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  }).trim();
}

function loadJsSeed(file, exportNames) {
  const { compileToJS } = require(path.join(ROOT, 'dist', 'cli', 'js_compiler.js'));
  const code = compileToJS(fs.readFileSync(path.join(SEED_DIR, file), 'utf8'), { noMemo: true });
  return new Function(code + `\nreturn { ${exportNames.join(', ')} };`)();
}

function opcodesNativeSource(tmpDir) {
  const imp = importPath(tmpDir, path.join(SEED_DIR, 'opcodes.seed'));
  const keys = OP_ORDER.map((k) => `  ${JSON.stringify(k)}: int(a[${2 + OP_ORDER.indexOf(k)}])`).join(',\n');
  return `import ${JSON.stringify(imp)} as oc

a = args()
if len(a) < ${2 + OP_ORDER.length} {
  print("")
  exit(0)
}
m = {
${keys}
}
print(oc.opSeed(a[1], m))
`;
}

const ID_CASES = {
  id_simple: {
    mode: 'id', name: 'x',
    ast: { type: 'binary', left: { type: 'Identifier', name: 'x' }, right: { type: 'number', value: 1 } },
  },
  id_nested_array: {
    mode: 'id', name: 'x',
    ast: { type: 'call', callee: { type: 'Identifier', name: 'f' }, args: [{ type: 'number', value: 1 }, { type: 'Identifier', name: 'x' }] },
  },
  id_function_boundary: {
    mode: 'id', name: 'x',
    ast: { type: 'function', body: { type: 'Identifier', name: 'x' } },
  },
  id_lambda_not_boundary: {
    mode: 'id', name: 'x',
    ast: { type: 'ArrowFunction', body: { type: 'Identifier', name: 'x' } },
  },
  id_no_match: {
    mode: 'id', name: 'x',
    ast: { type: 'binary', left: { type: 'Identifier', name: 'y' }, right: { type: 'number', value: 1 } },
  },
  id_nested_map: {
    mode: 'id', name: 'x',
    ast: { type: 'object', value: { type: 'Identifier', name: 'x' } },
  },
  id_deep_array: {
    mode: 'id', name: 'x',
    ast: { type: 'array', items: [[{ type: 'Identifier', name: 'x' }]] },
  },
  id_empty_name: {
    mode: 'id', name: '',
    ast: { type: 'Identifier', name: 'x' },
  },
  selfcall_direct: {
    mode: 'selfcall', name: 'f',
    ast: { type: 'call', callee: { type: 'Identifier', name: 'f' }, args: [] },
  },
  selfcall_nested_arg: {
    mode: 'selfcall', name: 'f',
    ast: { type: 'call', callee: { type: 'Identifier', name: 'g' }, args: [{ type: 'call', callee: { type: 'Identifier', name: 'f' }, args: [] }] },
  },
  selfcall_other_fn: {
    mode: 'selfcall', name: 'f',
    ast: { type: 'call', callee: { type: 'Identifier', name: 'g' }, args: [] },
  },
  selfcall_member_callee: {
    mode: 'selfcall', name: 'f',
    ast: { type: 'call', callee: { type: 'member', object: { type: 'Identifier', name: 'f' }, property: 'g' }, args: [] },
  },
  selfcall_no_call: {
    mode: 'selfcall', name: 'f',
    ast: { type: 'binary', left: { type: 'Identifier', name: 'f' }, right: { type: 'number', value: 1 } },
  },
};

function astNativeSource(tmpDir) {
  const imp = importPath(tmpDir, path.join(SEED_DIR, 'ast_contains.seed'));
  const blocks = Object.entries(ID_CASES).map(([caseName, c]) => {
    const call = c.mode === 'selfcall'
      ? `ac.containsSelfCallSeed(${seedLiteral(c.ast)}, ${JSON.stringify(c.name)}, isArr2, isObj2, keysOf2, isIdType, isCallType)`
      : `ac.containsIdSeed(${seedLiteral(c.ast)}, ${JSON.stringify(c.name)}, isArr2, isObj2, keysOf2, isFnBoundary, isIdType)`;
    return `if caseName == ${JSON.stringify(caseName)} { printBool(${call}) }`;
  }).join('\n');
  return `import ${JSON.stringify(imp)} as ac

fn isArr2(v) { return type(v) == "array" }
fn isObj2(v) { return type(v) == "object" }
fn keysOf2(v: map): array { return keys(v) }
fn isFnBoundary(t) { return t == "function" || t == "FunctionDef" }
fn isIdType(t) { return t == "Identifier" || t == "id" }
fn isCallType(t) { return t == "call" || t == "Call" }
fn printBool(v) { if v { print("true") } else { print("false") } }

a = args()
if len(a) < 2 {
  print("")
  exit(0)
}
caseName = a[1]
${blocks}
`;
}

const FOLD_CASES = {
  fold_number_add: { type: 'binary', op: '+', left: { type: 'number', value: 1 }, right: { type: 'number', value: 2 } },
  fold_string_concat: { type: 'binary', op: '+', left: { type: 'string', value: 'a' }, right: { type: 'string', value: 'b' } },
  fold_unary_minus: { type: 'unary', op: '-', operand: { type: 'number', value: 1 } },
  fold_div_zero: { type: 'binary', op: '/', left: { type: 'number', value: 1 }, right: { type: 'number', value: 0 } },
  fold_bool_and: { type: 'binary', op: 'and', left: { type: 'boolean', value: true }, right: { type: 'boolean', value: false } },
  fold_cond_true: { type: 'conditional', condition: { type: 'boolean', value: true }, consequent: { type: 'number', value: 7 }, alternate: { type: 'number', value: 9 } },
  fold_null: { type: 'null' },
  fold_unary_not: { type: 'unary', op: 'not', operand: { type: 'boolean', value: true } },
};

function foldNativeSource(tmpDir) {
  const imp = importPath(tmpDir, path.join(SEED_DIR, 'const_fold.seed'));
  const blocks = Object.entries(FOLD_CASES).map(([caseName, ast]) => (
    `if abiCase == ${JSON.stringify(caseName)} { abiNode = ${seedLiteral(ast)} }`
  )).join('\n');
  return `import ${JSON.stringify(imp)} as cf

fn abiDec(s: string): string { return s }

a = args()
if len(a) < 2 {
  print("")
  exit(0)
}
abiCase = a[1]
abiNode = { type: "null" }
${blocks}
abiResult = cf.optimizeSeed(abiNode, abiDec)
print(jsonStringify(abiResult))
`;
}

function jsFoldReference() {
  const fns = loadJsSeed('const_fold.seed', ['optimizeSeed']);
  return (ast) => fns.optimizeSeed(ast, (s) => s);
}

function jsAstReference() {
  const fns = loadJsSeed('ast_contains.seed', ['containsIdSeed', 'containsSelfCallSeed']);
  const isArr = (v) => Array.isArray(v);
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const keysOf = (v) => Object.keys(v);
  const isFnBoundary = (t) => t === 'function' || t === 'FunctionDef';
  const isIdType = (t) => t === 'Identifier' || t === 'id';
  const isCallType = (t) => t === 'call' || t === 'Call';
  return (c) => c.mode === 'selfcall'
    ? fns.containsSelfCallSeed(c.ast, c.name, isArr, isObj, keysOf, isIdType, isCallType)
    : fns.containsIdSeed(c.ast, c.name, isArr, isObj, keysOf, isFnBoundary, isIdType);
}

function main() {
  const tmp = fs.mkdtempSync(path.join(ROOT, 'tools', '_native_abi_tmp-'));
  let failed = 0;
  let total = 0;
  try {
    // 1) opcodes：18 个已知算子 + 1 个未知算子
    {
      const seedPath = path.join(tmp, 'opcodes_main.seed');
      fs.writeFileSync(seedPath, opcodesNativeSource(tmp), 'utf8');
      const exe = compileNative(seedPath, path.join(tmp, 'opcodes_main.c'));
      const fns = loadJsSeed('opcodes.seed', ['opSeed']);
      const cases = OP_ORDER.concat(['??']);
      for (const name of cases) {
        total++;
        const args = [name].concat(OP_ORDER.map((k) => String(OP_MAP[k])));
        const got = runExe(exe, args);
        const want = String(fns.opSeed(name, OP_MAP));
        if (got !== want) {
          console.error(`  FAIL opcodes ${JSON.stringify(name)}: native=${got} js=${want}`);
          failed++;
        }
      }
    }

    // 2) ast_contains：13 个 AST/宿主谓词/动态值用例
    {
      const seedPath = path.join(tmp, 'ast_contains_main.seed');
      fs.writeFileSync(seedPath, astNativeSource(tmp), 'utf8');
      const exe = compileNative(seedPath, path.join(tmp, 'ast_contains_main.c'));
      const ref = jsAstReference();
      for (const [caseName, c] of Object.entries(ID_CASES)) {
        total++;
        const got = runExe(exe, [caseName]);
        const want = String(ref(c));
        if (got !== want) {
          console.error(`  FAIL ast_contains ${caseName}: native=${got} js=${want}`);
          failed++;
        }
      }
    }

    // 3) const_fold：`: value` 异构返回 + 对象展开 + 未折叠分支
    {
      const seedPath = path.join(tmp, 'const_fold_main.seed');
      fs.writeFileSync(seedPath, foldNativeSource(tmp), 'utf8');
      const exe = compileNative(seedPath, path.join(tmp, 'const_fold_main.c'));
      const ref = jsFoldReference();
      for (const [caseName, ast] of Object.entries(FOLD_CASES)) {
        total++;
        const got = runExe(exe, [caseName]);
        const want = JSON.stringify(ref(ast));
        if (got !== want) {
          console.error(`  FAIL const_fold ${caseName}: native=${got} js=${want}`);
          failed++;
        }
      }
    }

    // 4) 桥接层 R1：SEED_VM_COMPILER_NATIVE=opcode 时 compiler_seed.op 必须走原生 exe。
    // 用子进程避免污染父进程模块缓存；STRICT=1 保证原生装配失败不会被 JS 路径掩盖。
    {
      const cases = OP_ORDER.concat(['??']);
      const probe = [
        'const { createSeedConstantFolder } = require(' + JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler_seed.js')) + ');',
        'const r = createSeedConstantFolder();',
        "if (!r.op || !r.op.native) { console.error('BRIDGE_NOT_NATIVE'); process.exit(2); }",
        'for (const k of ' + JSON.stringify(cases) + ') console.log(JSON.stringify([k, r.op(k)]));',
        "console.log('STATS=' + JSON.stringify(r.op.stats));",
      ].join('\n');
      const out = execFileSync(process.execPath, ['-e', probe], {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          SEED_VM_COMPILER_SEED: '',
          SEED_VM_COMPILER_SEED_VERBOSE: '',
          SEED_VM_COMPILER_NATIVE: 'opcode',
          SEED_VM_COMPILER_NATIVE_STRICT: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 180000,
      });
      const lines = out.trim().split(/\r?\n/);
      const statsLine = lines.pop();
      const fns = loadJsSeed('opcodes.seed', ['opSeed']);
      for (const line of lines) {
        const [k, value] = JSON.parse(line);
        const got = String(value);
        total++;
        const want = String(fns.opSeed(k, OP_MAP));
        if (got !== want) {
          console.error(`  FAIL bridge-op ${JSON.stringify(k)}: native=${got} js=${want}`);
          failed++;
        }
      }
      console.log(`  bridge opcodes ${statsLine}`);

      // 同一源码在原生 op 开关前后必须产出逐字相同的字节码。
      const sourcePath = path.join(tmp, 'bridge_op_source.seed');
      fs.writeFileSync(sourcePath, 'n = 3\nprint(1 + 2 * 3)\nprint(n >= 3 and n < 9)\n', 'utf8');
      const dump = [
        "const fs = require('fs');",
        'const { Parser } = require(' + JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'parser.js')) + ');',
        'const { Compiler } = require(' + JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler.js')) + ');',
        'const src = fs.readFileSync(process.argv[1], "utf8");',
        'const out = new Compiler().compile(new Parser().parse(src));',
        'const seen = new WeakSet();',
        'function stable(v) { if (v && typeof v === "object") { if (seen.has(v)) return "[CIRCULAR]"; seen.add(v); } return v; }',
        'process.stdout.write(JSON.stringify({ code: out.code, consts: out.consts, vars: out.vars, funcNames: out.funcNames, lineMap: out.lineMap }, (k, v) => stable(v)));',
      ].join('\n');
      const dumpBytecode = (native) => {
        const env = { ...process.env, SEED_VM_COMPILER_SEED: '', SEED_VM_COMPILER_SEED_VERBOSE: '' };
        delete env.SEED_VM_COMPILER_NATIVE;
        delete env.SEED_VM_COMPILER_NATIVE_STRICT;
        if (native) {
          env.SEED_VM_COMPILER_NATIVE = 'opcode';
          env.SEED_VM_COMPILER_NATIVE_STRICT = '1';
        }
        return execFileSync(process.execPath, ['-e', dump, sourcePath], {
          cwd: ROOT,
          encoding: 'utf8',
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 180000,
        });
      };
      total++;
      const baseBytecode = dumpBytecode(false);
      const nativeBytecode = dumpBytecode(true);
      if (baseBytecode !== nativeBytecode) {
        console.error('  FAIL bridge bytecode: native op changed compiler output');
        failed++;
      }
    }

    // 5) 桥接层 R2：SEED_VM_COMPILER_NATIVE=constant-fold 时
    // compiler_seed 的 isConstant/evalConstant/optimizeExpr 必须走常驻原生 exe。
    {
      const cases = FOLD_CASES;
      const probe = [
        'const { createSeedConstantFolder } = require(' + JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler_seed.js')) + ');',
        'const r = createSeedConstantFolder();',
        "if (!r.native) { console.error('BRIDGE_NOT_NATIVE'); process.exit(2); }",
        'const cases = ' + JSON.stringify(cases) + ';',
        'function norm(v) { return v === undefined ? "__UNDEF__" : JSON.stringify(v); }',
        'for (const [name, ast] of Object.entries(cases)) {',
        '  console.log(JSON.stringify([name, "isConstant", r.isConstant(ast) ? "true" : "false"]));',
        '  console.log(JSON.stringify([name, "eval", norm(r.evalConstant(ast))]));',
        '  console.log(JSON.stringify([name, "optimize", norm(r.optimizeExpr(ast))]));',
        '}',
        "console.log('STATS=' + JSON.stringify(r.nativeStats));",
      ].join('\n');
      const out = execFileSync(process.execPath, ['-e', probe], {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          SEED_VM_COMPILER_SEED: '',
          SEED_VM_COMPILER_SEED_VERBOSE: '',
          SEED_VM_COMPILER_NATIVE: 'constant-fold',
          SEED_VM_COMPILER_NATIVE_STRICT: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 300000,
      });
      const lines = out.trim().split(/\r?\n/);
      const statsLine = lines.pop();
      const fns = loadJsSeed('const_fold.seed', ['isConstantSeed', 'evalSeed', 'optimizeSeed']);
      const { _decodeAmpCompressedString: dec } = require(path.join(ROOT, 'src', 'runtime', 'vm', 'amp.js'));
      const norm = (v) => v === undefined ? '__UNDEF__' : JSON.stringify(v);
      for (const line of lines) {
        const [name, kind, got] = JSON.parse(line);
        const ast = cases[name];
        const want = kind === 'isConstant'
          ? String(fns.isConstantSeed(ast))
          : (kind === 'eval' ? norm(fns.evalSeed(ast, dec)) : norm(fns.optimizeSeed(ast, dec)));
        total++;
        if (got !== want) {
          console.error(`  FAIL bridge-fold ${name}/${kind}: native=${got} js=${want}`);
          failed++;
        }
      }
      console.log(`  bridge const_fold ${statsLine}`);

      // 同一源码在原生折叠开关前后必须产出逐字相同的字节码。
      const sourcePath = path.join(tmp, 'bridge_fold_source.seed');
      fs.writeFileSync(sourcePath, 'print(1 + 2 * 3)\nprint("a" + "b")\nprint(!false)\nx = 5 + 7\nprint(x)\nif 1 < 2 { print(10) } else { print(20) }\n', 'utf8');
      const dump = [
        "const fs = require('fs');",
        'const { Parser } = require(' + JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'parser.js')) + ');',
        'const { Compiler } = require(' + JSON.stringify(path.join(ROOT, 'src', 'runtime', 'vm', 'compiler.js')) + ');',
        'const src = fs.readFileSync(process.argv[1], "utf8");',
        'const out = new Compiler().compile(new Parser().parse(src));',
        'const seen = new WeakSet();',
        'function stable(v) { if (v && typeof v === "object") { if (seen.has(v)) return "[CIRCULAR]"; seen.add(v); } return v; }',
        'process.stdout.write(JSON.stringify({ code: out.code, consts: out.consts, vars: out.vars, funcNames: out.funcNames, lineMap: out.lineMap }, (k, v) => stable(v)));',
      ].join('\n');
      const dumpBytecode = (mode) => {
        const env = { ...process.env, SEED_VM_COMPILER_SEED: '', SEED_VM_COMPILER_SEED_VERBOSE: '' };
        delete env.SEED_VM_COMPILER_NATIVE;
        delete env.SEED_VM_COMPILER_NATIVE_STRICT;
        if (mode) {
          env.SEED_VM_COMPILER_NATIVE = mode;
          env.SEED_VM_COMPILER_NATIVE_STRICT = '1';
        }
        return execFileSync(process.execPath, ['-e', dump, sourcePath], {
          cwd: ROOT,
          encoding: 'utf8',
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 300000,
        });
      };
      total++;
      const baseFoldBytecode = dumpBytecode('');
      const nativeFoldBytecode = dumpBytecode('constant-fold');
      if (baseFoldBytecode !== nativeFoldBytecode) {
        console.error('  FAIL bridge bytecode: native const_fold changed compiler output');
        failed++;
      }
    }

    if (failed) {
      console.error(`\n  RESULT: ${failed}/${total} FAILED`);
      process.exit(1);
    }
    console.log(`  RESULT: ${total}/${total} PASS`);
    console.log('  opcodes / ast_contains / const_fold 已由原生 exe 执行；compiler_seed.op 与 const_fold 的原生桥接均与 JS 参考逐例一致。');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
}

main();
