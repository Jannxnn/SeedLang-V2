// try/catch 与**控制流信号**的回归测试
//
// 背景（修复前实测缺陷）：解释器用"抛出信号"实现 return / break / continue，
// 而 `executeTry` 的 `catch (e)` 无差别吞掉一切 —— 于是 try 块内的 return 会被
// catch 子句当成异常捕获：
//
//   fn f(x) {
//     try {
//       if x > 0 { throw "p" }
//       return "ok"
//     } catch(e) { return "caught:" + e }
//   }
//   f(-1)   // 期望 "ok"，实际 "caught:[object Object]"
//
// 修复：executeTry 里对 ReturnSignal / BreakException / ContinueException /
// YieldSignal 一律原样 re-throw，只有真正的运行时错误才进 catch。
//
// 本测试守住该语义（解释器侧）。CLC 侧由 tools/clc-feature-probe.js 的
// `try-in-fn-return` 探针覆盖。

const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));

console.log('='.repeat(60));
console.log('  try/catch Control-Flow Signal Tests');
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

/** 跑一段 SeedLang，返回 { out, err }（out 为 print 输出，按行拼接） */
function run(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    return { out: out.join('\n'), err };
}

function expectOut(src, expected, label) {
    const r = run(src);
    if (r.err) return `${label}: 抛错 ${r.err}`;
    if (r.out !== expected) return `${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(r.out)}`;
    return true;
}

// ---------------------------------------------------------------- return

test('try 块内的 return 不被 catch 吞掉（原缺陷）', () => expectOut(
    'fn f(x) {\n  try {\n    if x > 0 {\n      throw "p"\n    }\n    return "ok"\n  } catch(e) {\n    return "caught:" + e\n  }\n}\nprint(f(-1))',
    'ok', 'no-throw branch'));

test('try 块内 throw 仍正常进 catch', () => expectOut(
    'fn f(x) {\n  try {\n    if x > 0 {\n      throw "p"\n    }\n    return "ok"\n  } catch(e) {\n    return "caught:" + e\n  }\n}\nprint(f(1))',
    'caught:p', 'throw branch'));

test('catch 块内的 return 正常返回', () => expectOut(
    'fn f() {\n  try {\n    throw "x"\n  } catch(e) {\n    return "from-catch"\n  }\n  return "unreachable"\n}\nprint(f())',
    'from-catch', 'return in catch'));

test('return 穿过嵌套 try（两层）', () => expectOut(
    'fn f() {\n  try {\n    try {\n      return "deep"\n    } catch(e) {\n      return "inner-catch"\n    }\n  } catch(e) {\n    return "outer-catch"\n  }\n}\nprint(f())',
    'deep', 'nested return'));

test('顶层 try 内的 return 不适用（无函数）—— catch 不误触发', () => expectOut(
    'try {\n  print("body")\n} catch(e) {\n  print("never")\n}\nprint("after")',
    'body\nafter', 'no signal at top level'));

// ---------------------------------------------------------------- break / continue

test('try 块内的 break 能跳出循环（不被 catch 吞掉）', () => expectOut(
    'i = 0\nwhile i < 5 {\n  try {\n    if i == 2 {\n      break\n    }\n    print(i)\n  } catch(e) {\n    print("never")\n  }\n  i = i + 1\n}\nprint("done")',
    '0\n1\ndone', 'break through try'));

test('try 块内的 continue 能继续循环（不被 catch 吞掉）', () => expectOut(
    'i = 0\nwhile i < 4 {\n  i = i + 1\n  try {\n    if i == 2 {\n      continue\n    }\n    print(i)\n  } catch(e) {\n    print("never")\n  }\n}\nprint("done")',
    '1\n3\n4\ndone', 'continue through try'));

// ---------------------------------------------------------------- 真正的错误仍要被捕获

test('运行时错误仍进 catch（不被误当作控制流信号放行）', () => expectOut(
    'try {\n  throw "boom"\n} catch(e) {\n  print("caught: " + e)\n}',
    'caught: boom', 'runtime error caught'));

test('throw 数字时 catch 绑定字符串形式', () => expectOut(
    'try {\n  throw 42\n} catch(e) {\n  print(e)\n}',
    '42', 'number throw stringified'));

test('未捕获的 throw 仍向上抛出（不被静默吞掉）', () => {
    const r = run('throw "unhandled"');
    if (!r.err) return 'expected an uncaught error, got none';
    if (!/unhandled/.test(r.err)) return `expected message to contain "unhandled", got ${JSON.stringify(r.err)}`;
    return true;
});

test('guard self-check: 若把 return 当异常吞掉，第一个用例会失败', () => {
    // 反证：把 return 换成 throw，行为就应当变成 catch 分支（说明两者的确可区分）
    const r = run('fn f() {\n  try {\n    throw "x"\n  } catch(e) {\n    return "caught"\n  }\n}\nprint(f())');
    if (r.err) return `raised ${r.err}`;
    if (r.out !== 'caught') return `self-check setup failed: got ${JSON.stringify(r.out)}`;
    return true;
});

// ---------------------------------------------------------------- finally
//
// 修复前（2026-11-16）：`finallyBlock` 解析出来了，但 `executeTry` **一次都没读过它**。
// 实测 `try { throw "boom" } catch(e) { print("caught") } finally { print("finally") }`
// 只打印 `caught`，finally 整段被跳过。CLC 侧一直是对的 —— 默认后端反而错。

test('finally 在正常路径上执行', () => expectOut(
    'try {\n  print("body")\n} catch(e) {\n  print("never")\n} finally {\n  print("fin")\n}\nprint("after")',
    'body\nfin\nafter', 'finally normal path'));

test('finally 在 catch 之后执行', () => expectOut(
    'try {\n  throw "boom"\n} catch(e) {\n  print("caught")\n} finally {\n  print("finally")\n}\nprint("after")',
    'caught\nfinally\nafter', 'finally after catch'));

test('return 之前先跑 finally', () => expectOut(
    'fn f() {\n  try {\n    return "R"\n  } finally {\n    print("fin")\n  }\n}\nprint(f())',
    'fin\nR', 'finally before return'));

test('try/finally（无 catch）执行 finally 后把异常交给外层', () => expectOut(
    'try {\n  try {\n    throw "inner"\n  } finally {\n    print("fin")\n  }\n} catch(e) {\n  print("outer: " + e)\n}',
    'fin\nouter: inner', 'finally then rethrow'));

test('finally 里 return 覆盖挂起的 return', () => expectOut(
    'fn f() {\n  try {\n    return 1\n  } finally {\n    return 2\n  }\n}\nprint(f())',
    '2', 'finally return overrides'));

test('循环里 break 穿出 try 时 finally 仍执行', () => expectOut(
    'i = 0\nwhile i < 3 {\n  try {\n    if i == 1 {\n      break\n    }\n    print(i)\n  } finally {\n    print("fin:" + i)\n  }\n  i = i + 1\n}\nprint("done")',
    '0\nfin:0\nfin:1\ndone', 'finally with break'));


console.log('-'.repeat(60));
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('-'.repeat(60));
if (failed > 0) process.exit(1);
