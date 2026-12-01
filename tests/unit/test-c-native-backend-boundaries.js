/**
 * C 原生互操作的跨后端边界：
 * 解释器 / VM 必须明确报“仅 CLC 支持”，CLC 必须能生成代码。
 */
const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));
const { compileToC } = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));

console.log('='.repeat(60));
console.log('  C native interop backend boundary Tests');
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

function interpError(src) {
  try {
    Interp.run(src);
    return '';
  } catch (e) {
    return e && e.message ? e.message : String(e);
  }
}

function vmError(src) {
  const vm = new SeedLangVM({ executionGuard: false });
  try {
    const r = vm.run(src);
    return r && r.error ? r.error : '';
  } catch (e) {
    return e && e.message ? e.message : String(e);
  }
}

const EXTERN_SRC = 'extern "C" {\n  fn Foo(): i32\n}\nlet x = 1\nprint(x)';
const STRUCT_SRC = 'struct P {\n  a: u32\n}\nlet x = 1\nprint(x)';
const LINK_SRC = 'c_link "d3d12"\nlet x = 1\nprint(x)';

test('interpreter rejects extern with clear CLC-only message', () => {
  const msg = interpError(EXTERN_SRC);
  if (!msg.includes('仅 CLC 支持')) return msg;
  return true;
});

test('interpreter rejects struct with clear CLC-only message', () => {
  const msg = interpError(STRUCT_SRC);
  if (!msg.includes('仅 CLC 支持')) return msg;
  return true;
});

test('VM rejects extern with clear CLC-only message', () => {
  const msg = vmError(EXTERN_SRC);
  if (!msg.includes('仅 CLC 支持')) return msg;
  return true;
});

test('VM rejects struct / c_link with clear CLC-only message', () => {
  const msg1 = vmError(STRUCT_SRC);
  const msg2 = vmError(LINK_SRC);
  if (!msg1.includes('仅 CLC 支持')) return `struct: ${msg1}`;
  if (!msg2.includes('仅 CLC 支持')) return `c_link: ${msg2}`;
  return true;
});

test('CLC accepts the same sources', () => {
  for (const src of [EXTERN_SRC, STRUCT_SRC]) {
    const c = compileToC(src, {});
    if (!c.includes('Seed C native interop')) return 'missing native block';
  }
  const options = {};
  compileToC(LINK_SRC, options);
  if (!options.cLinkLibs || !options.cLinkLibs.includes('d3d12')) return 'c_link not recorded';
  return true;
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
