/**
 * C 原生互操作 ABI 对拍。
 *
 * Seed 侧计算的 sizeof/offsetof/结构体传参/函数指针调用，与真实 C 编译器
 * 的结果逐项对齐；没有可用 C 编译器时整体 SKIP。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { resolveGcc, envWithCompilerOnPath } = require(path.join(__dirname, '..', '..', 'tools', 'resolve-gcc.js'));
const { compileToC } = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));

const GCC = (() => {
  const g = resolveGcc();
  return g ? g.replace(/^"|"$/g, '') : null;
})();
const GCC_ENV = envWithCompilerOnPath(GCC);

console.log('='.repeat(60));
console.log('  C native interop ABI Tests');
console.log('='.repeat(60));

if (!GCC) {
  console.log('[SKIP] no C compiler found (set SEED_GCC or CC)');
  process.exit(0);
}

const TMPDIR = path.join(os.tmpdir(), `seed-c-native-abi-${process.pid}-${Date.now()}`);
fs.mkdirSync(TMPDIR, { recursive: true });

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

const ABI_SEED = `
extern "C" {
  fn helper_pair(a: u32 b: u32): Pair
  fn helper_pair_sum(p: Pair): u32
  fn helper_ptr(p: *u32): u32
  fn helper_call_cb(cb: *fn(i32) -> i32 x: i32): i32
  fn double_it(x: i32): i32
  fn helper_size_pair(): u64
  fn helper_off_pair_b(): u64
  fn helper_size_nested(): u64
  fn helper_off_nested_arr(): u64
  fn helper_size_u(): u64
}

struct Pair {
  a: u32
  b: u32
}

struct Nested {
  p: Pair
  arr: [u16; 3]
}

union U {
  a: u32
  b: u64
}

enum Color {
  RED = 1
  GREEN
  BLUE
}

fn abi_test(): i32 {
  let p: Pair = helper_pair(3 4)
  if (helper_pair_sum(p) != 7) { return 1 }
  if (sizeof(Pair) != 8) { return 2 }
  if (offsetof(Pair b) != 4) { return 3 }
  if (sizeof(Nested) != 16) { return 4 }
  if (offsetof(Nested arr) != 8) { return 5 }
  if (sizeof(U) != 8) { return 6 }
  if (helper_size_pair() != 8) { return 7 }
  if (helper_off_pair_b() != 4) { return 8 }
  if (helper_size_nested() != 16) { return 9 }
  if (helper_off_nested_arr() != 8) { return 10 }
  if (helper_size_u() != 8) { return 11 }

  let x: u32 = 41
  let px: *u32 = &x
  if (helper_ptr(px) != 42) { return 12 }

  if (helper_call_cb(&double_it 21) != 42) { return 13 }

  let arr: [u32; 3] = [10 11 12]
  let q: *u32 = &arr[0]
  if (*(q + 1) != 11) { return 14 }
  if (arr[2] != 12) { return 15 }

  if (Color.BLUE != 3) { return 16 }
  if (Color.GREEN != 2) { return 17 }

  let big: u64 = 4294967296
  let small: u32 = big as u32
  if (small != 0) { return 18 }

  let n: Nested = Nested { p: Pair { a: 5 b: 6 } arr: [7 8 9] }
  if (n.p.a + n.p.b + n.arr[0] + n.arr[1] + n.arr[2] != 35) { return 19 }

  return 0
}

let r = abi_test()
print(r)
if (r != 0) {
  print("ABI FAIL")
} else {
  print("ABI OK")
}
`;

const VTABLE_SEED = `
extern interface IBase {
  fn Get(): i32
}

extern interface IChild : IBase {
  fn Double(x: i32): i32
}

extern "C" {
  fn helper_make_child(): *IChild
}

fn vtable_test(): i32 {
  let c: *IChild = helper_make_child()
  if (c.Get() != 7) { return 1 }
  if (c.Double(21) != 42) { return 2 }
  return 0
}

let r = vtable_test()
print(r)
`;

function buildAndRun(seedSource, tag) {
  const cPath = path.join(TMPDIR, `${tag}.c`);
  const exePath = path.join(TMPDIR, `${tag}.exe`);
  const fixture = path.join(__dirname, '..', 'fixtures', 'c_native_abi_helper.c');
  fs.writeFileSync(cPath, compileToC(seedSource, {}));
  /**
   * `-std=c99` 而不是 `-std=gnu99`（2026-12-02 改）。
   *
   * 严格 ISO 模式会定义 `__STRICT_ANSI__`，glibc 因此**不再声明** `strdup` /
   * `usleep` 这类 POSIX 函数——而 `sl_runtime.h` 大量使用它们。GCC 13 只报
   * 隐式声明警告（被 `-w` 吞掉），GCC 14 起升级成硬错误，于是这条用例在
   * Linux CI 上直接编不出来：
   *   error: implicit declaration of function 'strdup'; did you mean 'strcmp'?
   *
   * 生成代码本身就是按"POSIX 环境"写的（`<unistd.h>`、`strdup`），CLI 自己
   * 调 gcc 时也不加 `-std`。用例跟着这个假设走即可，不必假装能编成纯 ISO C。
   */
  const compile = spawnSync(GCC, ['-std=gnu99', '-O0', '-o', exePath, cPath, fixture, '-lm'], {
    encoding: 'utf8',
    timeout: 120000,
    env: GCC_ENV,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (compile.status !== 0) {
    return { error: `gcc failed: ${String(compile.stderr || '').split('\n').filter(Boolean).slice(0, 3).join(' | ')}` };
  }
  const run = spawnSync(exePath, [], {
    encoding: 'utf8',
    timeout: 30000,
    env: GCC_ENV,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return { stdout: String(run.stdout || '').replace(/\r/g, '').trim(), stderr: String(run.stderr || '').trim(), status: run.status };
}

test('struct layout / by-value pass / pointer / callback / fixed array / enum / cast', () => {
  const r = buildAndRun(ABI_SEED, 'abi');
  if (r.error) return r.error;
  if (r.stdout !== '0\nABI OK') return `stdout=${JSON.stringify(r.stdout)} stderr=${r.stderr}`;
  return true;
});

test('extern interface vtable call (own + inherited method)', () => {
  const r = buildAndRun(VTABLE_SEED, 'vtable');
  if (r.error) return r.error;
  if (r.stdout !== '0') return `stdout=${JSON.stringify(r.stdout)} stderr=${r.stderr}`;
  return true;
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
