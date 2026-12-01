// 显式 let/var/const 声明的作用域契约：解释器与 VM 必须一致
//
// 背景（2026-11-23 实测）：`let x` 在顶层已有同名 x 时，
//   解释器: 局部（顶层 x 不变）
//   VM/CLC: 曾写穿全局（顶层 x 被改）
// 根因：完整 parser 产出大写 VarDecl(node.name)，VM 预扫描只认小写 varDecl，
//       CLC 的 shadowTopLocal 对同类型同名不 shadow。
// 修法：VM 预扫描认全部三种形态；CLC 给显式声明集加强制局部判定。
//
// 裸赋值对顶层同名变量仍写穿全局（有意语义，不被本测试改变）。
// CLC 侧一致性由 tools/diff-engines.js --clc 与 clc-codegen-snapshot.js 覆盖，
// 这里保持轻量，只测解释器 + VM。

const path = require('path');
const Interp = require(path.join(__dirname, '..', '..', 'dist', 'index.js'));
const { SeedLangVM } = require(path.join(__dirname, '..', '..', 'src', 'runtime', 'vm.js'));

console.log('='.repeat(60));
console.log('  let scope (explicit local declaration) Tests');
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

/** 解释器：捕获 print 输出。 */
function runInterpOut(src) {
    const out = [];
    const ol = console.log, oe = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    let err = '';
    try { Interp.run(src); } catch (e) { err = e && e.message ? e.message : String(e); }
    finally { console.log = ol; console.error = oe; }
    if (err) return 'ERROR:' + err;
    return out.join('\n');
}

function runVm(src) {
    const vm = new SeedLangVM({ executionGuard: false });
    const r = vm.run(src);
    if (r && r.error) return 'ERROR:' + r.error;
    return (vm.vm.output || []).join('\n');
}

const CASES = [
    {
        name: 'let 遮蔽顶层同名：局部改动不写穿',
        src: 'x = 100\nfn f() {\n  let x = 5\n  x = x + 1\n  return x\n}\nprint(f())\nprint(x)',
        expected: '6\n100',
    },
    {
        name: 'let 局部与全局并存：多次调用互不干扰',
        src: 'x = 100\nfn setLocal() {\n  let x = 5\n  x = x + 1\n  return x\n}\nfn readGlobal() {\n  return x\n}\nfn bumpGlobal() {\n  x = x + 10\n  return x\n}\nprint(setLocal())\nprint(readGlobal())\nprint(setLocal())\nprint(bumpGlobal())\nprint(readGlobal())',
        expected: '6\n100\n6\n110\n110',
    },
    {
        name: '类方法内 let 同样强制局部',
        src: 'z = 100\nclass Counter {\n  get() {\n    let z = 5\n    z = z + 1\n    return z\n  }\n}\nc = Counter()\nprint(c.get())\nprint(z)',
        expected: '6\n100',
    },
    {
        name: '裸赋值仍写穿全局（保持既有语义）',
        src: 'y = 100\nfn g() {\n  y = 5\n  return y\n}\nprint(g())\nprint(y)',
        expected: '5\n5',
    },
    {
        name: 'var / const 同样按显式局部处理',
        src: 'z = 100\nfn h() {\n  var z = 7\n  return z\n}\nfn k() {\n  const z = 9\n  return z\n}\nprint(h())\nprint(k())\nprint(z)',
        expected: '7\n9\n100',
    },
];

for (const { name, src, expected } of CASES) {
    test(`解释器 - ${name}`, () => {
        const r = runInterpOut(src);
        if (r.startsWith('ERROR:')) return `抛错 ${r}`;
        if (r !== expected) return `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(r)}`;
        return true;
    });
    test(`VM - ${name}`, () => {
        const r = runVm(src);
        if (r.startsWith('ERROR:')) return `抛错 ${r}`;
        if (r !== expected) return `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(r)}`;
        return true;
    });
}

console.log(`\n通过 ${passed} / ${passed + failed}`);
process.exit(failed > 0 ? 1 : 0);
