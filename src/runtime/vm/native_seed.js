'use strict';
/**
 * VM 自举 Phase 4 — 运行时原生 R1：把最小种子函数接成可被 Compiler 调用的函数。
 *
 * 当前只接 `opcodes.seed` 的 `opSeed(name, map)`。它是纯函数且输入域有限，
 * 所以 18 个已知算子一次批量取回并缓存；未知算子按需单次原生查询。
 * 这是进程级原型，不是共享库/FFI；默认关闭，只有设置
 * SEED_VM_COMPILER_NATIVE=opcode|opcodes|1|all 时才会启用。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { OP } = require('./opcodes');

const ROOT = path.join(__dirname, '..', '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SEED_FILE = path.join(ROOT, 'selfhost', 'vm', 'opcodes.seed');

const OP_ORDER = [
  '+', '-', '*', '/', '%',
  '==', '!=', '<', '<=', '>', '>=',
  'and', 'or',
  '&', '|', '^', '<<', '>>',
];
const OP_MAP = {
  '+': OP.ADD, '-': OP.SUB, '*': OP.MUL, '/': OP.DIV, '%': OP.MOD,
  '==': OP.EQ, '!=': OP.NE, '<': OP.LT, '<=': OP.LE, '>': OP.GT, '>=': OP.GE,
  'and': OP.AND, 'or': OP.OR,
  '&': OP.BITAND, '|': OP.BITOR, '^': OP.BITXOR, '<<': OP.SHL, '>>': OP.SHR,
};

function importPath(fromDir, target) {
  const rel = path.relative(fromDir, target).replace(/\\/g, '/');
  return rel.startsWith('.') ? rel : './' + rel;
}

function wrapperSource(wrapperDir) {
  const imp = importPath(wrapperDir, SEED_FILE);
  const mapSingle = OP_ORDER.map((k, i) => `  ${JSON.stringify(k)}: int(a[${2 + i}])`).join(',\n');
  const mapBatch = OP_ORDER.map((k, i) => `  ${JSON.stringify(k)}: int(a[${20 + i}])`).join(',\n');
  return `import ${JSON.stringify(imp)} as oc

a = args()
if a[1] == "--batch" {
  if len(a) < ${2 + OP_ORDER.length * 2} {
    print("")
    exit(0)
  }
  m = {
${mapBatch}
  }
  i = 2
  while i < ${2 + OP_ORDER.length} {
    print(oc.opSeed(a[i], m))
    i = i + 1
  }
} else {
  if len(a) < ${2 + OP_ORDER.length} {
    print("")
    exit(0)
  }
  m = {
${mapSingle}
  }
  print(oc.opSeed(a[1], m))
}
`;
}

function cacheKey() {
  const seed = fs.readFileSync(SEED_FILE, 'utf8');
  const cliStat = fs.statSync(CLI);
  return crypto.createHash('sha1')
    .update(seed)
    .update(JSON.stringify(OP_MAP))
    .update(String(cliStat.mtimeMs))
    .digest('hex')
    .slice(0, 12);
}

function ensureExe() {
  const dir = path.join(ROOT, 'tmp', 'vm_native_abi', 'opcodes_' + cacheKey());
  fs.mkdirSync(dir, { recursive: true });
  const wrapperPath = path.join(dir, 'opcodes_main.seed');
  const cPath = path.join(dir, 'opcodes_main.c');
  const exe = cPath.replace(/\.c$/i, process.platform === 'win32' ? '.exe' : '');

  const source = wrapperSource(dir);
  if (fs.existsSync(wrapperPath) && fs.readFileSync(wrapperPath, 'utf8') !== source) {
    fs.writeFileSync(wrapperPath, source, 'utf8');
  } else if (!fs.existsSync(wrapperPath)) {
    fs.writeFileSync(wrapperPath, source, 'utf8');
  }
  if (fs.existsSync(exe) && fs.statSync(exe).mtimeMs >= fs.statSync(wrapperPath).mtimeMs) return exe;

  const out = execFileSync(process.execPath, [CLI, wrapperPath, '--compile-c', '-o', cPath], {
    cwd: ROOT,
    env: { ...process.env, SEED_CLC_STRICT_BUILD: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  });
  if (!/Native:/.test(out)) {
    throw new Error(`strict CLC did not produce native opcode exe:\n${out}`);
  }
  if (!fs.existsSync(exe)) throw new Error(`native opcode exe missing: ${exe}`);
  return exe;
}

function createNativeOp() {
  const cache = new Map();
  const known = new Set(OP_ORDER);
  const stats = { compileMs: 0, spawnMs: 0, calls: 0, cached: 0, preloaded: 0 };
  let exe = null;

  function ensure() {
    if (!exe) {
      const t0 = Date.now();
      exe = ensureExe();
      stats.compileMs = Date.now() - t0;
    }
    return exe;
  }

  function run(args) {
    const bin = ensure();
    const t0 = Date.now();
    const out = execFileSync(bin, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    }).trim();
    stats.spawnMs += Date.now() - t0;
    stats.calls++;
    return out;
  }

  function parseValue(key, out) {
    const value = Number.parseInt(out, 10);
    if (!Number.isFinite(value)) {
      throw new Error(`native opcode exe returned non-integer for ${JSON.stringify(key)}: ${JSON.stringify(out)}`);
    }
    return value;
  }

  // 18 个已知算子一次批量取回；未知算子仍走单次原生查询并缓存。
  function preload() {
    const out = run(['--batch'].concat(OP_ORDER).concat(OP_ORDER.map((k) => String(OP_MAP[k]))));
    const values = out.split(/\r?\n/).map((s, i) => parseValue(OP_ORDER[i] || 'batch', s));
    if (values.length !== OP_ORDER.length) {
      throw new Error(`native opcode batch returned ${values.length} values, expected ${OP_ORDER.length}`);
    }
    OP_ORDER.forEach((k, i) => cache.set(k, values[i]));
    stats.preloaded = OP_ORDER.length;
  }

  function op(name) {
    const key = String(name);
    if (cache.has(key)) {
      stats.cached++;
      return cache.get(key);
    }
    if (known.has(key)) {
      preload();
      return cache.get(key);
    }
    const value = parseValue(key, run([key].concat(OP_ORDER.map((k) => String(OP_MAP[k])))));
    cache.set(key, value);
    return value;
  }

  op.native = true;
  op.stats = stats;
  return op;
}

module.exports = { createNativeOp, OP_ORDER, OP_MAP };
