// 多模块集成测试：验证跨模块依赖、循环引用、模块缓存、命名空间隔离等复杂模块场景

const { SeedLangVM } = require('../../src/runtime/vm.js');
const Interp = require('../../dist/index.js');

console.log('=== Integration Tests ===\n');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log(`[OK] ${name}`);
        passed++;
    } catch (e) {
        console.log(`[FAIL] ${name}: ${e.message}`);
        failed++;
    }
}

function assertEqual(actual, expected, msg = '') {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`${msg} Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

console.log('--- Multi-Module Integration Tests ---');

test('Module import and function call integration', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
import math as math
import json as json

data = { value: math.sqrt(16) }
result = json.stringify(data)
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, '{"value":4}');
});

test('File system and JSON integration', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
import json as json
import fs as fs

config = { name: "test" version: 1.0 }
jsonStr = json.stringify(config)
result = json.parse(jsonStr)
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result.name, 'test');
});

test('HTTP and JSON integration', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
import json as json

data = { url: "https://api.example.com" method: "GET" }
configStr = json.stringify(data)
parsed = json.parse(configStr)
result = parsed.method
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, 'GET');
});

test('Datetime module and builtin clock integration', () => {
    const vm = new SeedLangVM();
    // 断言真实取值，而不是"调用不报错也算过"：
    // `time` 是文档化内置函数（毫秒时间戳），模块侧改名为 `datetime`，两者互不遮蔽。
    const result = vm.run(`
import datetime as dt

ms = dt.now()
isNumber = dt.now() > 0
dateType = type(dt.date())
timeType = type(dt.time())
builtinType = type(time())
tsType = type(timestamp())
result = "Date: " + dt.date() + " Time: " + dt.time()
`);
    assertEqual(result.success, true);
    assertEqual(typeof vm.vm.globals.ms, 'number');
    assertEqual(vm.vm.globals.isNumber, true);
    assertEqual(vm.vm.globals.dateType, 'string');
    assertEqual(vm.vm.globals.timeType, 'string');
    // 内置 time() 必须仍是函数调用结果（曾因模块同名覆盖而静默返回 null）
    assertEqual(vm.vm.globals.builtinType, 'number');
    assertEqual(vm.vm.globals.tsType, 'number');
    assertEqual(vm.vm.globals.result.includes('Date:'), true);
});

test('Sensitive path module import is blocked by default', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
import path as path
import fs as fs

cwd = fs.cwd()
joined = path.join(cwd "test" "file.txt")
result = path.basename(joined)
`);
    assertEqual(result.success, false);
    assertEqual(String(result.error || '').includes('blocked by import policy'), true);
});

console.log('\n--- Coroutine Integration Tests ---');

test('Coroutine basic functionality', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
coro counter() {
    yield 1
    yield 2
    yield 3
}

c = counter()
r1 = coroutine.resume(c)
r2 = coroutine.resume(c)
r3 = coroutine.resume(c)
result = [r1 r2 r3]
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, [1, 2, 3]);
});

test('Coroutine parameter passing', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
coro doubler(x) {
    yield x * 2
    yield x * 4
    yield x * 6
}

c = doubler(5)
r1 = coroutine.resume(c)
r2 = coroutine.resume(c)
r3 = coroutine.resume(c)
result = [r1 r2 r3]
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, [10, 20, 30]);
});

console.log('\n--- Class and Module Integration Tests ---');

test('Class using math module', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
import math as math

class Calculator {
    fn sqrt(x) {
        return math.sqrt(x)
    }
    fn power(base exp) {
        return math.pow(base exp)
    }
}

calc = Calculator()
result = [calc.sqrt(25) calc.power(2 3)]
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, [5, 8]);
});

test('Class using JSON module', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
import json as json

class JsonSerializer {
    fn serialize(obj) {
        return json.stringify(obj)
    }
    fn deserialize(str) {
        return json.parse(str)
    }
}

serializer = JsonSerializer()
data = { name: "test" value: 42 }
serialized = serializer.serialize(data)
deserialized = serializer.deserialize(serialized)
result = deserialized.name
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, 'test');
});

console.log('\n--- Async and Module Integration Tests ---');

test('Parallel API is module-form (no global parallelMap)', () => {
    // 早期文档把并行 API 写成全局的 parallelMap/parallelFilter/parallelReduce，
    // 但这三个名字**从未存在**：解释器会报 Undefined variable，而 --vm 会静默返回 null/空数组。
    // 真实 API 是模块形式，这里把正确用法固定下来，避免文档再走回头路。
    const vm = new SeedLangVM();
    // 注意：本语言的 canonical 顺序是 reduce(arr init fn)（数组、初值、函数），
    // 与 JS 的 arr.reduce(fn, init) 不同；`p.reduce` 与全局 `reduce` 顺序一致。
    const result = vm.run(`
import parallel as p

xs = [1 2 3]
doubled = p.map(xs (x) => x * 2)
kept = p.filter(xs (x) => x > 1)
total = p.reduce(xs 0 (a b) => a + b)
ser = reduce(xs 0 (a b) => a + b)
result = toString(len(doubled)) + "," + toString(len(kept)) + "," + toString(total) + "," + toString(ser)
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, '3,2,6,6');
});

test('undefined global is an error on the interpreter path', () => {
    // 与上一条配套：确认"不存在的全局名"在解释器侧是**硬错误**，
    // 而 --vm 侧是静默 null（该差异已记录在 docs/VM_CHARACTERISTICS.md）。
    const out = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let caught = null;
    try {
        Interp.run('r = parallelMap([1 2 3], (x) => x * 2)\n');
    } catch (e) {
        caught = e;
    } finally {
        console.log = origLog;
        console.error = origErr;
    }
    assertEqual(caught !== null, true);
    assertEqual(/Undefined variable/.test(String(caught.message)), true);
});

test('Async and parallel module integration', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
fn processItem(x) {
    return x * 2
}

items = [1 2 3 4 5]
result = map(items processItem)
`);
    assertEqual(result.success, true);
});

test('Async and datetime module integration', () => {
    const vm = new SeedLangVM();
    // 原版这里调用 `time.format(start)`，但 datetime/time 模块从未导出 format，
    // 而 VM 对缺失成员返回 null 且不报错，于是该断言实际什么都没验证。改为断言真实取值。
    const result = vm.run(`
import datetime as dt

start = dt.now()
elapsed = dt.now() - start
nonNegative = elapsed >= 0
result = nonNegative
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.nonNegative, true);
});

console.log('\n--- Error Handling Integration Tests ---');

test('Error handling with modules', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
import json as json

data = json.parse('{"name": "test"}')
result = data.name
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, 'test');
});

test('Error handling in class methods', () => {
    const vm = new SeedLangVM();
    const result = vm.run(`
class SafeDivider {
    fn divide(a b) {
        try {
            if b == 0 {
                throw "Division by zero"
            }
            return a / b
        } catch(e) {
            return null
        }
    }
}

divider = SafeDivider()
r1 = divider.divide(10 2)
r2 = divider.divide(10 0)
result = [r1 r2]
`);
    assertEqual(result.success, true);
    assertEqual(vm.vm.globals.result, [5, null]);
});

console.log('\n--- Summary ---');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

if (failed > 0) {
    process.exit(1);
}
