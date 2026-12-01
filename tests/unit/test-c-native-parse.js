/**
 * C 原生互操作语法解析测试（CLC-only）。
 *
 * 只验证 AST 形状，不依赖 C 编译器。
 */
const path = require('path');
const { parse } = require(path.join(__dirname, '..', '..', 'dist', 'core', 'parser.js'));

console.log('='.repeat(60));
console.log('  C native interop parser Tests');
console.log('='.repeat(60));

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    const result = fn();
    if (result === true || result === undefined) {
      console.log(`[PASS] ${name}`);
      passed++;
    } else {
      console.log(`[FAIL] ${name}: ${result}`);
      failed++;
    }
  } catch (error) {
    console.log(`[FAIL] ${name}: ${error.message}`);
    failed++;
  }
}

function ast(src) {
  return parse(src);
}

test('extern "C" block parses two declarations', () => {
  const p = ast('extern "C" {\n  fn GetTickCount64(): u64\n  fn D3D12CreateDevice(adapter: *void level: i32 out: **void): i32\n}');
  const block = p.statements[0];
  if (block.type !== 'ExternBlock') return `type=${block.type}`;
  if (block.fns.length !== 2) return `fns=${block.fns.length}`;
  if (block.fns[0].name !== 'GetTickCount64') return 'name0';
  if (block.fns[0].returnType.kind !== 'cnum' || block.fns[0].returnType.name !== 'u64') return 'ret0';
  if (block.fns[1].paramTypes[0].kind !== 'pointer') return 'param0 pointer';
  if (block.fns[1].paramTypes[2].kind !== 'pointer' || block.fns[1].paramTypes[2].to.kind !== 'pointer') return 'param2 pointer-pointer';
  return true;
});

test('struct with fixed array field parses', () => {
  const p = ast('struct Guid {\n  Data1: u32\n  Data4: [u8; 8]\n}');
  const s = p.statements[0];
  if (s.type !== 'StructDef' || s.name !== 'Guid') return 'struct';
  if (s.fields.length !== 2) return `fields=${s.fields.length}`;
  const arr = s.fields[1].typeExpr;
  if (arr.kind !== 'fixed-array' || arr.length !== 8) return 'fixed-array';
  if (arr.elementType.kind !== 'cnum' || arr.elementType.name !== 'u8') return 'elem';
  return true;
});

test('union sets isUnion', () => {
  const p = ast('union U {\n  a: u32\n  b: u64\n}');
  const u = p.statements[0];
  if (u.type !== 'StructDef' || u.isUnion !== true) return 'union';
  if (u.fields.length !== 2) return 'fields';
  return true;
});

test('enum values default to previous + 1', () => {
  const p = ast('enum Color {\n  RED = 1\n  GREEN\n  BLUE\n}');
  const e = p.statements[0];
  if (e.type !== 'EnumDef' || e.name !== 'Color') return 'enum';
  if (e.members[0].value !== 1) return 'red';
  if (e.members[1].value !== undefined) return 'green should be implicit';
  if (e.members[2].value !== undefined) return 'blue should be implicit';
  return true;
});

test('extern interface with parent parses', () => {
  const p = ast('extern interface ID3D12Device : IUnknown {\n  fn GetNodeCount(): u32\n}');
  const i = p.statements[0];
  if (i.type !== 'ExternInterfaceDef') return 'type';
  if (i.name !== 'ID3D12Device' || i.superName !== 'IUnknown') return 'names';
  if (i.methods.length !== 1 || i.methods[0].name !== 'GetNodeCount') return 'methods';
  return true;
});

test('c_import / c_link collect string lists', () => {
  const p = ast('c_import "windows.h" "stdint.h"\nc_link "d3d12" "dxgi"');
  if (p.statements[0].type !== 'CImport' || p.statements[0].headers.length !== 2) return 'import';
  if (p.statements[1].type !== 'CLink' || p.statements[1].libs.length !== 2) return 'link';
  return true;
});

test('as cast binds tighter than multiplication', () => {
  const p = ast('fn f() {\n  let x = a * b as u32\n  return x\n}');
  const expr = p.statements[0].body[0].value;
  if (expr.type !== 'BinaryOp' || expr.operator !== '*') return 'binary';
  if (expr.right.type !== 'Cast') return `right=${expr.right.type}`;
  if (expr.right.typeExpr.kind !== 'cnum' || expr.right.typeExpr.name !== 'u32') return 'cast type';
  return true;
});

test('sizeof / offsetof produce dedicated nodes', () => {
  const p = ast('fn f() {\n  let a = sizeof(Guid)\n  let b = offsetof(Guid Data4)\n  return a + b\n}');
  const a = p.statements[0].body[0].value;
  const b = p.statements[0].body[1].value;
  if (a.type !== 'Sizeof' || a.typeExpr.kind !== 'generic' || a.typeExpr.name !== 'Guid') return 'sizeof';
  if (b.type !== 'Offsetof' || b.typeName !== 'Guid' || b.field !== 'Data4') return 'offsetof';
  return true;
});

test('struct literal and arrow member parse', () => {
  const p = ast('struct Guid { Data1: i32 Data2: i16 }\nfn f(p: *Guid) {\n  let g = Guid { Data1: 1 Data2: 2 }\n  return p->Data1\n}');
  const lit = p.statements[1].body[0].value;
  if (lit.type !== 'StructLiteral' || lit.typeName !== 'Guid') return 'literal';
  if (lit.fields.length !== 2) return 'fields';
  const mem = p.statements[1].body[1].value;
  if (mem.type !== 'Member' || mem.arrow !== true || mem.property !== 'Data1') return 'arrow';
  return true;
});

test('pointer / function pointer type in params', () => {
  const p = ast('extern "C" {\n  fn call(cb: *fn(i32) -> i32 x: i32): i32\n}');
  const fn = p.statements[0].fns[0];
  if (fn.paramTypes[0].kind !== 'function') return 'fnptr';
  if (fn.paramTypes[0].params.length !== 1) return 'fnptr params';
  if (fn.paramTypes[0].returnType.kind !== 'cnum') return 'fnptr ret';
  return true;
});

test('wide string literal is marked', () => {
  const p = ast('fn f() {\n  let s = w"hello"\n  return s\n}');
  const lit = p.statements[0].body[0].value;
  if (lit.type !== 'TextLiteral' || lit.wide !== true) return 'wide';
  if (lit.value !== 'hello') return 'value';
  return true;
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
