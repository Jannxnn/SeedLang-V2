/**
 * CLC 的 CUDA 后端（`--compile-cu`）测试。
 *
 * 这里只验证**文本改写结果**，不调 nvcc —— nvcc 需要 MSVC 环境，在 CI/开发机上
 * 不一定可用，把它塞进单测会让整个文件变成"环境不对就全红"。真正编 .cu 的验证
 * 放在 scratch/render-cuda.sh 里做端到端检查。
 *
 * 重点覆盖三类：
 *   1. 全局分类是否正确（只读 → __constant__；被 device 函数写 → 每线程状态）
 *   2. 改写结果是否是纯 ASCII（MSVC 按系统代码页读源文件，非 ASCII 会吃掉下一行）
 *   3. **不支持的东西必须报错**，不能静默生成错码
 */
const path = require('path');

let _cli = null;
function getCli() {
    if (!_cli) _cli = require(path.join(__dirname, '..', '..', 'dist', 'cli.js'));
    return _cli;
}

/** 一个最小的"渲染循环"种子：形状要和真实 path tracer 一致，后端才认得出来。 */
const MINI_SEED = `
W = 8
H = 4
SPP = 2
BIG = 1000.0
tbl = [
  1.0 2.0 3.0 4.0
]
gT = 0.0
gOut = 0.0
gRng = 1
fn rnd() {
  gRng = (gRng * 16807) % 2147483647
  return (gRng + 0.0) / 2147483647.0
}
fn hit(ox: double) {
  gT = ox * 2.0 + BIG + tbl[2]
  return 1
}
out = ""
fy = 0
while fy < H {
  fx = 0
  row = ""
  while fx < W {
    ar = 0.0
    sp = 0
    while sp < SPP {
      q = hit(fx + 0.0)
      ar = ar + gOut + gT + tbl[0] + tbl[1] + BIG + rnd()
      sp = sp + 1
    }
    ri = ar
    if ri < 0 {
      ri = 0
    }
    if ri > 255 {
      ri = 255
    }
    row = row + str(ri) + " "
    fx = fx + 1
  }
  out = out + row
  fy = fy + 1
}
writeFile("mini.ppm" out)
`;

let _baseC = null;
function baseC() {
    if (_baseC === null) _baseC = getCli().compileToC(MINI_SEED, { clcSubsystem: 'windows', compileC: true });
    return _baseC;
}

/**
 * 显式 kernel 入口用的种子：没有 main 里的像素循环，只有 `fn pixel(x, y)`。
 *
 * 这是 `--cu-kernel` 存在的理由 —— 自动识别只认 pathtrace 那套「外层按行、
 * 内层按列 + ar=0.0 开头 + 拼字符串结尾」的形态，换个写法就认不出来。
 */
const KERNEL_SEED = `
W = 8
H = 4
SPP = 2
BIG = 1000.0
tbl = [
  1.0 2.0 3.0 4.0
]
gT = 0.0
gRng = 1
ri = 0
gi = 0
bi = 0
fn rnd() {
  gRng = (gRng * 16807) % 2147483647
  return (gRng + 0.0) / 2147483647.0
}
fn hit(ox: double) {
  gT = ox * 2.0 + BIG + tbl[2]
  return 1
}
fn pixel(x: int, y: int) {
  ar = 0.0
  sp = 0
  while sp < SPP {
    q = hit(x + y + 0.0)
    ar = ar + gT + tbl[0] + rnd()
    sp = sp + 1
  }
  ri = ar
  gi = ar * 0.5
  bi = ar * 0.25
}
out = ""
writeFile("kernel.ppm" out)
`;

let _baseKernelC = null;
function baseKernelC() {
    if (_baseKernelC === null) {
        _baseKernelC = getCli().compileToC(KERNEL_SEED, { clcSubsystem: 'windows', compileC: true });
    }
    return _baseKernelC;
}

function emit(cSource, opts) {
    return getCli().emitCudaForTest
        ? getCli().emitCudaForTest(cSource, opts)
        : require(path.join(__dirname, '..', '..', 'dist', 'clc_cuda.js')).emitCuda(cSource, opts);
}

function expectCudaError(fn, needle) {
    try {
        fn();
    } catch (e) {
        if (e && e.name === 'ClcCudaError') {
            if (needle && String(e.message).indexOf(needle) < 0) {
                return `抛了 ClcCudaError 但信息里没有「${needle}」：${String(e.message).split('\n')[0]}`;
            }
            return true;
        }
        return `抛的不是 ClcCudaError，而是 ${e && e.name}: ${e && e.message}`;
    }
    return '本该报错，但没抛异常（静默生成了错码）';
}

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || r === undefined) {
            console.log(`  [OK] ${name}`);
            passed++;
        } else {
            console.log(`  [FAIL] ${name}: ${r}`);
            failed++;
        }
    } catch (e) {
        console.log(`  [FAIL] ${name}: ${String(e && e.message).split('\n')[0]}`);
        failed++;
    }
}

console.log('='.repeat(60));
console.log('  CLC CUDA backend tests');
console.log('='.repeat(60));

test('生成结果含 kernel / __device__ / __constant__', () => {
    const { code } = emit(baseC());
    const need = [
        '__global__ void sl_render_kernel',
        '__device__ __forceinline__',
        '__constant__ SlReal sl_tbl[4]',
        'struct SlDevState',
        'struct SlConst',
    ];
    for (const n of need) {
        if (code.indexOf(n) < 0) return `生成的 .cu 里没有「${n}」`;
    }
    return true;
});

test('被 device 函数写入的全局 -> 每线程状态', () => {
    const { stats } = emit(baseC());
    if (stats.mutableGlobals.indexOf('gT') < 0) {
        return `gT 应该进 SlDevState，实际 mutable=${JSON.stringify(stats.mutableGlobals)}`;
    }
    if (stats.mutableGlobals.indexOf('gRng') < 0) {
        return `gRng 应该进 SlDevState，实际 mutable=${JSON.stringify(stats.mutableGlobals)}`;
    }
    return true;
});

test('只被读的全局 -> __constant__ 结构体', () => {
    const { stats } = emit(baseC());
    if (stats.readonlyGlobals.indexOf('BIG') < 0) {
        return `BIG 应该是只读常量，实际 readonly=${JSON.stringify(stats.readonlyGlobals)}`;
    }
    if (stats.mutableGlobals.indexOf('BIG') >= 0) return 'BIG 被误判成可写全局';
    return true;
});

test('数组访问改写成直接下标', () => {
    const { code } = emit(baseC());
    if (/sl_arr_get_dbl\(/.test(code)) return '还残留 sl_arr_get_dbl 调用（device 端用不了）';
    if (!/sl_tbl\[\(int\)\(\s*0\s*\)\]/.test(code)) return '没有生成 sl_tbl[(int)(0)] 形式的直接下标';
    return true;
});

test('输出必须是纯 ASCII（MSVC 按系统代码页读源文件）', () => {
    const { code } = emit(baseC());
    const bad = code.match(/[^\x00-\x7E]/);
    if (bad) return `生成的 .cu 里有非 ASCII 字符：${JSON.stringify(bad[0])}`;
    return true;
});

test('种子里的中文注释被剥掉，且不报错', () => {
    // 在 device 区上方插一行中文注释：必须被清掉，而不是让 MSVC 把下一行吃掉
    const withComment = baseC().replace(
        /^(static inline long long sl_hit\()/m,
        '// 这里是一段中文注释，后端必须把它清掉\n$1'
    );
    const { code, stats } = emit(withComment);
    if (/[^\x00-\x7E]/.test(code)) return '中文注释没有被清掉';
    if (stats.strippedNonAscii === 0) return 'stats.strippedNonAscii 应该 > 0';
    if (code.indexOf('sl_hit(') < 0) return '注释后面那行被吃掉了';
    return true;
});

test('double 精度可以显式选回（FP64 慢 4 倍，但需要时要有）', () => {
    const { code, stats } = emit(baseC(), { precision: 'double' });
    if (stats.precision !== 'double') return `precision 应为 double，实际 ${stats.precision}`;
    if (!/typedef double SlReal;/.test(code)) return '没有生成 typedef double SlReal';
    return true;
});

test('缺少像素循环 -> 报错而不是瞎猜', () => {
    const broken = baseC().replace(/while \(sl_fy < [^)]*\) \{/, 'while (0) {');
    return expectCudaError(() => emit(broken), '找不到外层像素循环');
});

test('device 函数里用字符串 -> 报错', () => {
    const broken = baseC().replace(
        /(static inline long long sl_hit\([^)]*\) \{)/,
        '$1\n    sl_strcat(sl_str("a"), sl_str("b"));'
    );
    return expectCudaError(() => emit(broken), '字符串拼接');
});

test('device 函数递归 -> 报错', () => {
    const broken = baseC().replace(
        /(static inline long long sl_hit\([^)]*\) \{)/,
        '$1\n    sl_hit(sl_ox);'
    );
    return expectCudaError(() => emit(broken), '递归');
});

test('device 端写数组 -> 提升为可写 device 数组', () => {
    const { code, stats } = emit(baseC().replace(
        /(static inline long long sl_hit\([^)]*\) \{)/,
        '$1\n    sl_arr_set_dbl(sl_tbl, 0, 1.0);'
    ));
    if (stats.writableArrays.indexOf('tbl') < 0) return 'tbl 应被提升为可写数组';
    if (!/__device__ SlReal sl_tbl\[4\];/.test(code)) return '没有生成可写 device 数组声明';
    if (/sl_arr_set_dbl\(/.test(code)) return '还残留 sl_arr_set_dbl 调用';
    if (!/sl_tbl\[\(int\)\(\s*0\s*\)\]\s*=\s*1\.0;/.test(code)) return '没有生成直接下标赋值';
    return true;
});

/* ---------------- 零参 device 函数 ---------------- */

// 补 st 的规则原来是「把 `sl_X(` 换成 `sl_X(st, `」，零参函数就变成
// `sl_X(st, )`，在**定义/前置声明**处是 `sl_X(SlDevState* st, )` ——
// nvcc 报 `expected a type specifier`。原来只特判了 rnd，用户自己写一个
// 零参函数就踩（实测渲染器的 exposure()）。这条盯住"不留悬空逗号"。
const ZEROARG_SEED = `
W = 4
H = 2
SPP = 1
BIG = 1000.0
tbl = [
  1.0 2.0
]
gT = 0.0
gOut = 0.0
gRng = 1
gK = 2.0
fn rnd() {
  gRng = (gRng * 16807) % 2147483647
  return (gRng + 0.0) / 2147483647.0
}
fn gain() {
  return gK
}
fn hit(ox: double) {
  gT = ox * gain() + BIG + tbl[1]
  return 1
}
out = ""
fy = 0
while fy < H {
  fx = 0
  row = ""
  while fx < W {
    ar = 0.0
    sp = 0
    while sp < SPP {
      q = hit(fx + 0.0)
      ar = ar + gOut + gT + rnd()
      sp = sp + 1
    }
    ri = ar
    if ri < 0 {
      ri = 0
    }
    if ri > 255 {
      ri = 255
    }
    row = row + str(ri) + " "
    fx = fx + 1
  }
  out = out + row
  fy = fy + 1
}
writeFile("zeroarg.ppm" out)
`;

test('零参 device 函数：原型不留悬空逗号，调用点补 st 一次', () => {
    const c = getCli().compileToC(ZEROARG_SEED, { clcSubsystem: 'windows', compileC: true });
    const { code } = emit(c);
    if (/SlDevState\* st\s*,\s*\)/.test(code)) {
        return '原型里留了悬空逗号：sl_X(SlDevState* st, ) —— nvcc 会报 expected a type specifier';
    }
    if (!/__device__ __forceinline__ \w+ sl_gain\(SlDevState\* st\)/.test(code)) {
        return '零参函数没有改写成 sl_gain(SlDevState* st)';
    }
    if (!/sl_gain\(st\)/.test(code)) return '调用点没有改成 sl_gain(st)';
    if (/sl_gain\(st, st\)/.test(code)) return 'st 被加了两次';
    return true;
});

// 同一个缺陷在渲染器里的另一面：CLC 把「只在顶层被读到」的全局降级成 main
// 的局部量，于是设备段里 sl_gEx 未声明。判据是"让函数读一次就能升成全局"。
test('只被顶层读的全局会被降级成 main 局部量（已知缺陷，函数引用可绕过）', () => {
    const topOnly = `
W = 2
H = 1
SPP = 1
gA = 0.5
gB = 2.0
fn scale(x: double) {
  return x * gB
}
s = 0.0
s = s + scale(1.0) + gA
print(s)
`;
    const c = getCli().compileToC(topOnly, { clcSubsystem: 'windows', compileC: true });
    const atFileScope = /^double\s+sl_gA\s*;/m.test(c);
    if (atFileScope) {
        return 'sl_gA 现在是文件作用域全局了 —— 说明 CLC 已修，请把这条改成"应当全局"';
    }
    if (!/double\s+sl_gA\s*=\s*0\.5/.test(c)) return '没找到 sl_gA 的 main 局部定义，判据失效';
    return true;
});

/* ---------------- 显式 kernel 入口（--cu-kernel） ---------------- */

test('--cu-kernel：kernel 只调用一次指定的函数，且不再要相机参数', () => {
    const { code, stats } = emit(baseKernelC(), { kernelName: 'pixel' });
    if (stats.kernelEntry !== 'sl_pixel') return `kernelEntry 应为 sl_pixel，实际 ${stats.kernelEntry}`;
    if (!/sl_pixel\(st, px, py\);/.test(code)) return 'kernel 里没有 sl_pixel(st, px, py) 调用';
    if (/SlReal camx/.test(code)) return '显式 kernel 模式不该再传相机参数（由种子自己负责）';
    if (/while \(sl_fx < /.test(code)) return '显式 kernel 模式不该从 main 里抠像素循环';
    return true;
});

test('--cu-kernel：kernel 函数被提升为 __device__，且 st 只加一次', () => {
    const { code } = emit(baseKernelC(), { kernelName: 'pixel' });
    if (!/__device__ __forceinline__ long long sl_pixel\(SlDevState\* st/.test(code)) {
        return 'sl_pixel 没有变成带 st 的 __device__ 函数';
    }
    if (/sl_pixel\(st, st,/.test(code)) return 'st 被加了两次（调用点与补参循环重复）';
    return true;
});

test('--cu-kernel：输出通道走每线程状态，不是写死的 sl_ri', () => {
    const { code, stats } = emit(baseKernelC(), { kernelName: 'pixel' });
    if (stats.mutableGlobals.indexOf('ri') < 0) {
        return `ri 应进 SlDevState，实际 mutable=${JSON.stringify(stats.mutableGlobals)}`;
    }
    if (!/out\[o \+ 0\] = \(unsigned char\)st->ri;/.test(code)) return '输出没有用 st->ri';
    return true;
});

test('--cu-kernel：指定不存在的函数 -> 报错并列出可用函数', () => {
    return expectCudaError(() => emit(baseKernelC(), { kernelName: 'nope' }), '可用的函数');
});

test('--cu-kernel：入口形参不是 2 个 -> 报错', () => {
    return expectCudaError(() => emit(baseKernelC(), { kernelName: 'hit' }), '必须正好接受 2 个参数');
});

test('--cu-kernel：入口没给某个通道赋值 -> 报错（否则该通道静默全黑）', () => {
    const broken = baseKernelC().replace(/^ *sl_bi = sl_ar \* 0\.25;\n/m, '');
    return expectCudaError(() => emit(broken, { kernelName: 'pixel' }), '没有给输出通道 bi 赋值');
});

test('--cu-out：通道名可改，缺一个就报错', () => {
    const { code } = emit(baseKernelC(), { kernelName: 'pixel', outChannels: ['ri', 'gi', 'gi'] });
    if (!/out\[o \+ 2\] = \(unsigned char\)st->gi;/.test(code)) return '--cu-out 没有生效';
    return expectCudaError(
        () => emit(baseKernelC(), { kernelName: 'pixel', outChannels: ['ri', 'gi', 'nope'] }),
        '不是模块级全局'
    );
});

/* ---------------- 图像尺寸：编译期取值 + 运行期覆盖 ---------------- */

test('W/H/SPP 是 __device__ 变量，且 host 侧会同步（否则 device 函数读到旧尺寸）', () => {
    const { code } = emit(baseKernelC(), { kernelName: 'pixel' });
    for (const d of ['W', 'H', 'SPP']) {
        if (code.indexOf(`__device__ long long sl_${d} = `) < 0) {
            return `${d} 没有生成 __device__ 变量`;
        }
        if (code.indexOf(`cudaMemcpyToSymbol(sl_${d}, &_v, sizeof(_v))`) < 0) {
            return `${d} 没有 host 侧同步`;
        }
    }
    if (!/if \(argc > 4\) \{ W = atoi\(argv\[2\]\)/.test(code)) return '运行期改尺寸的入口被删掉了';
    return true;
});

test('尺寸既不是 const 也不是 main 里的字面量 -> 报错（不给默认值）', () => {
    // 去掉 W 的初值：编译期定不下来时必须报错，不能悄悄按 1600x1200 渲
    const broken = baseC().replace(/^(\s*long long sl_W) = 8;;$/m, '$1;;');
    if (broken === baseC()) return '测试自身失效：没改到 W 的声明';
    return expectCudaError(() => emit(broken), '找不到 W 的编译期取值');
});

console.log('-'.repeat(60));
console.log(`  Passed: ${passed}, Failed: ${failed}`);
if (failed > 0) process.exit(1);
