/**
 * C 原生互操作代码生成测试（CLC-only）。
 *
 * 只检查生成的 C 文本，不依赖本机 C 编译器。
 */
const path = require('path');
const { compileToC } = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));

console.log('='.repeat(60));
console.log('  C native interop codegen Tests');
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

function gen(src, options = {}) {
  return compileToC(src, options);
}

test('extern symbol keeps raw C name (no sl_ prefix)', () => {
  const c = gen('extern "C" {\n  fn GetTickCount64(): u64\n}\nfn tick(): u64 {\n  return GetTickCount64()\n}');
  if (!c.includes('uint64_t GetTickCount64(void);')) return 'missing extern prototype';
  if (c.includes('uint64_t sl_GetTickCount64')) return 'extern got sl_ prefix';
  if (!c.includes('uint64_t sl_tick(void)')) return 'missing native wrapper';
  return true;
});

test('struct / union / enum use dedicated C names and layout', () => {
  const c = gen('struct Pair {\n  a: u32\n  b: u64\n}\nunion U {\n  x: u32\n  y: u64\n}\nenum Color {\n  RED = 1\n  GREEN\n}');
  if (!c.includes('typedef struct SlS_Pair SlS_Pair;')) return 'missing struct typedef';
  if (!c.includes('struct SlS_Pair {')) return 'missing struct def';
  if (!c.includes('union SlU_U {')) return 'missing union def';
  if (!c.includes('SlE_Color_RED = 1')) return 'missing enum value';
  if (!c.includes('SlE_Color_GREEN = 2')) return 'missing implicit enum value';
  return true;
});

test('fixed array field and struct literal emit C initializer', () => {
  const c = gen('struct Bytes {\n  v: [u8; 4]\n}\nfn make(): Bytes {\n  return Bytes { v: [1 2 3 4] }\n}');
  if (!c.includes('uint8_t v[4];')) return 'missing fixed array field';
  if (!c.includes('(SlS_Bytes){ .v = { 1, 2, 3, 4 } }')) return 'missing struct literal';
  return true;
});

test('function pointer parameter uses (*name) declarator', () => {
  const c = gen('extern "C" {\n  fn call(cb: *fn(i32) -> i32 x: i32): i32\n}\nfn run(): i32 {\n  return call(&double_it 21)\n}\nextern "C" {\n  fn double_it(x: i32): i32\n}');
  if (!c.includes('int32_t (*sl_cb)(int32_t)')) return 'wrong fnptr declarator';
  if (!c.includes('call((&(double_it)), 21)')) return 'wrong fnptr call';
  return true;
});

test('pointer address/deref/member/index emit C operators', () => {
  const c = gen('struct P {\n  x: u32\n}\nfn f(p: *P): u32 {\n  let q: *P = &p\n  return q->x + (*p).x\n}');
  if (!c.includes('(&(')) return 'missing address-of';
  if (!c.includes('(*(')) return 'missing deref';
  if (!c.includes('->x')) return 'missing arrow member';
  return true;
});

test('as / sizeof / offsetof emit C equivalents', () => {
  const c = gen('struct G {\n  a: u32\n  b: u64\n}\nfn f(x: u64): u32 {\n  let y: u32 = x as u32\n  let s: u64 = sizeof(G)\n  let o: u64 = offsetof(G b)\n  return y\n}');
  if (!c.includes('((uint32_t)(sl_x))')) return 'missing cast';
  if (!c.includes('sizeof(SlS_G)')) return 'missing sizeof';
  if (!c.includes('offsetof(SlS_G, b)')) return 'missing offsetof';
  return true;
});

test('c_import emits include, c_link is recorded outside C', () => {
  const options = {};
  const c = gen('c_import "windows.h"\nc_link "d3d12" "dxgi"\nstruct X {\n  a: u32\n}', options);
  if (!c.includes('#include "windows.h"')) return 'missing include';
  if (c.includes('d3d12')) return 'link lib leaked into C source';
  if (!Array.isArray(options.cLinkLibs)) return 'cLinkLibs not recorded';
  if (options.cLinkLibs.join(',') !== 'd3d12,dxgi') return `libs=${options.cLinkLibs}`;
  return true;
});

test('extern interface emits vtable with parent base', () => {
  const c = gen('extern interface IBase {\n  fn Get(): i32\n}\nextern interface IChild : IBase {\n  fn Double(x: i32): i32\n}');
  if (!c.includes('struct SlI_IBaseVtbl {')) return 'missing base vtable';
  if (!c.includes('SlI_IBaseVtbl base;')) return 'missing parent vtable field';
  if (!c.includes('int32_t (*Double)(SlI_IChild* self, int32_t sl_x);')) return 'missing child method';
  if (!c.includes('struct SlI_IChild { SlI_IChildVtbl* lpVtbl; };')) return 'missing child object';
  return true;
});

test('dynamic call to native function unboxes to scalar', () => {
  const c = gen('fn add(a: u32 b: u32): u32 {\n  return a + b\n}\nlet r = add(2 3)\nprint(r)');
  if (!c.includes('sl_add((long long)(2), (long long)(3))')) return 'missing native call';
  if (c.includes('sl_int((long long)(sl_add')) return 'native call should not be boxed';
  return true;
});

test('interpreter/VM-only code path is unaffected when no native syntax used', () => {
  const c = gen('fn add(a b) {\n  return a + b\n}\nprint(add(1 2))');
  if (c.includes('Seed C native interop')) return 'native block emitted for ordinary program';
  return true;
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
