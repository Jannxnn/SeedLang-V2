#ifndef SL_RUNTIME_H
#define SL_RUNTIME_H

#ifdef _WIN32
#include <direct.h>
#endif

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <time.h>
#include <setjmp.h>
#include <stdarg.h>
#include <sys/stat.h>

/**
 * **POSIX 头必须在文件作用域引入**（2026-12-02）。
 *
 * 原先 `#include <unistd.h>` 写在 `sl_sleep()` 的**函数体里**。MinGW 的
 * unistd.h 是个薄壳，这么写没出事；glibc 的 unistd.h 会声明 `read` /
 * `pread` / `readlink` / `readlinkat` / `getcwd` / `getwd` / `confstr` /
 * `getgroups` / `ttyname_r` / `getlogin_r` 等一大批函数——在函数体内 include，
 * GCC 会把这些声明当成 **嵌套函数**（GNU 扩展），于是报
 *
 *   error: nested function 'read' declared 'extern'
 *   error: static declaration of 'readlinkat' follows non-static declaration
 *
 * 并且一路级联到十几条。实测这一处把 Linux 上的 CLC 用例整片打红
 * （CLC Array Grow / Print Format / JSON Format / Number Format /
 * Negative Index / Dynamic Class Field / VM Declaration & Format ...），
 * 而 Windows 全绿——看起来像"Linux 上语义不同"，其实只是头文件放错了位置。
 */
#ifndef _WIN32
#include <unistd.h>
#endif

/**
 * **`strtoll` 的可移植包装**（2026-11-24）。
 *
 * 仓库自带的 tcc（`tools/tcc/tcc/tcc.exe`）在 Windows 上**不提供** `strtoll`
 * 符号：`tcc: error: undefined symbol 'strtoll'`。tcc 是"机器上只有 tcc、
 * 没有 gcc"时的正式兜底路径，于是任何用到 `toInt` / `parseInt` 的程序在那类
 * 机器上会直接编不出来。msvcrt 的 `_strtoi64` 与之语义相同（64 位、同
 * base/endptr 约定），实测 tcc 能链接。
 */
#if defined(__TINYC__) && defined(_WIN32)
static long long sl_strtoll(const char* s, char** end, int base) {
    return (long long)_strtoi64(s, end, base);
}
#else
#define sl_strtoll strtoll
#endif

#define SL_NULL 0
#define SL_INT 1
#define SL_DBL 2
#define SL_STR 3
#define SL_ARR 4
#define SL_MAP 5
#define SL_BOOL 6
#define SL_PTR 7
/* 可调用值（方法）。实例是 map，"方法表"就是往 map 里存 `sl_fn(...)`。 */
#define SL_FN 8
/**
 * **装箱的闭包值**（堆上的 `SlClosureN*`，存于 `.pval`）。
 *
 * 与 `SL_PTR` 分开是为了让 `type(x)` 能报 `"function"`（trampoline 的
 * `while type(result) == "function"`）；`SL_PTR` 还承载 Set 等其它指针值。
 * 读取端都按 `.pval` 取位，与 `SL_PTR` 的存取方式一致。
 */
#define SL_CLOSURE 9
/**
 * **Promise 值**（堆上的 `SlPromise*`，存于 `.pval`）。
 *
 * CLC 的 Promise 采用**立即结算**模型：`Promise.resolve/reject` 创建时即带
 * 终态，`promise(executor)` 创建 pending 并在 `resolve/reject` 被调用时同步结算；
 * `then` / `catch` 回调在结算那一刻同步执行（可继续挂到 pending 的等待者列表）。
 * `await` 直接取值，拒绝时复用生成代码的 `setjmp/longjmp`
 * （`sl_catch_depth` / `sl_catch_buf` / `sl_exception_val`），可被 try/catch 捕获。
 * 仍未实现的是 pending 的**任务调度器**（await 一个尚未结算的 promise 会报错，
 * 见 notes/clc-gap-audit.md §57）。
 */
#define SL_PROMISE 10
/** 显式标 `: value` 的函数用来表示 JS 的 undefined（与 SL_NULL 严格区分）。 */
#define SL_UNDEF 11

typedef struct {
    int type;
    union {
        long long ival;
        double dval;
        char* sval;
        struct SlArray_s* aval;
        struct SlMap_s* mval;
        void* pval;
    };
} SlValue;

/**
 * **方法的统一签名。**
 *
 * 动态分派时调用方只知道"名字 + 实参个数"，C 没有反射，所以所有方法都编成
 * 同一个签名：`__self` 是接收者，实参打包成 `_args[0..argc-1]`。
 * 形参在方法体开头用 `SlValue <p> = _args[i];` 绑定回原名。
 */
typedef SlValue (*SlMethodFn)(SlValue self, SlValue* args, int argc);

static inline SlValue sl_null() { SlValue v; v.type = SL_NULL; v.ival = 0; return v; }
/** 与 null 严格不同的 undefined 哨兵，供 `: value` 返回类型使用。 */
static inline SlValue sl_undefined_value() { SlValue v; v.type = SL_UNDEF; v.ival = 0; return v; }
static inline SlValue sl_int(long long i) { SlValue v; v.type = SL_INT; v.ival = i; return v; }
static inline SlValue sl_dbl(double d) { SlValue v; v.type = SL_DBL; v.dval = d; return v; }
static inline SlValue sl_str(const char* s) { SlValue v; v.type = SL_STR; v.sval = strdup(s); return v; }
/** 不拷贝的字符串装箱（只读用途，例如 `jsonStringify("x")` 的标量入口）。 */
static inline SlValue sl_str_view(const char* s) {
    SlValue v; v.type = SL_STR; v.sval = (char*)s; return v;
}

static inline SlValue sl_box_arr(struct SlArray_s* a) { SlValue v; v.type = SL_ARR; v.aval = a; return v; }
static inline SlValue sl_box_map(struct SlMap_s* m) { SlValue v; v.type = SL_MAP; v.mval = m; return v; }
static inline SlValue sl_bool(long long b) { SlValue v; v.type = SL_BOOL; v.ival = b ? 1 : 0; return v; }
static inline SlValue sl_ptr(void* p) { SlValue v; v.type = SL_PTR; v.pval = p; return v; }
static inline SlValue sl_closure_ptr(long long raw) { SlValue v; v.type = SL_CLOSURE; v.pval = (void*)(intptr_t)raw; return v; }
static inline SlValue sl_fn(SlMethodFn f) { SlValue v; v.type = SL_FN; v.pval = (void*)f; return v; }

/**
 * 装箱宏 —— 生成的 C 里**用户变量可能叫 `str` / `int` / `dbl`**，于是
 * `sl_str` / `sl_int` 这类运行时函数名会被同名的 `sl_<var>` 局部变量遮蔽
 * （实测 `for str in strs { push(groups[k] str) }` 生成 `sl_str(sl_str)`，
 * gcc 报 "called object 'sl_str' is not a function"）。
 * 宏名不会被局部变量遮蔽，所有生成的装箱点统一改用宏。
 */
#define SL_BOX_INT(x)  ((SlValue){ .type = SL_INT,  .ival = (long long)(x) })
#define SL_BOX_DBL(x)  ((SlValue){ .type = SL_DBL,  .dval = (double)(x) })
#define SL_BOX_STR(x)  ((SlValue){ .type = SL_STR,  .sval = strdup(x) })
#define SL_BOX_BOOL(x) ((SlValue){ .type = SL_BOOL, .ival = (x) ? 1 : 0 })
#define SL_BOX_ARR(x)  sl_box_arr_checked((struct SlArray_s*)(x))
#define SL_BOX_MAP(x)  sl_box_map_checked((struct SlMap_s*)(x))

/**
 * **NULL 容器按 `sl_null()` 装箱**：`{ next: null down: null }` 里的 null
 * 字段被静态类型推成 `SlMap*` 时，`SL_BOX_MAP(0)` 会得到"类型是 MAP、
 * 指针是 NULL"的值 —— `x != null` 判据（检查 `.type != SL_NULL`）会通过，
 * 随后 `sl_map_get(NULL, …)` 解引用崩溃（scn_skip_list）。
 * 统一把空指针装箱成真正的 NULL 值；容器仍 retain 原指针，语义不变。
 */
static inline SlValue sl_box_map_checked(struct SlMap_s* m) {
    if (!m) return sl_null();
    SlValue v; v.type = SL_MAP; v.mval = m; return v;
}
static inline SlValue sl_box_arr_checked(struct SlArray_s* a) {
    if (!a) return sl_null();
    SlValue v; v.type = SL_ARR; v.aval = a; return v;
}

static inline long long sl_to_int(SlValue v) {
    if (v.type == SL_INT || v.type == SL_BOOL) return v.ival;
    if (v.type == SL_DBL) return (long long)v.dval;
    if (v.type == SL_STR) return atoll(v.sval);
    return 0;
}
static inline double sl_to_dbl(SlValue v) {
    if (v.type == SL_DBL) return v.dval;
    if (v.type == SL_INT || v.type == SL_BOOL) return (double)v.ival;
    if (v.type == SL_STR) return atof(v.sval);
    return 0.0;
}
/**
 * **`Number::toString`（ECMAScript，基数 10）—— 打印 / 拼接 / JSON 共用这一份**
 * （2026-11-24）。
 *
 * 解释器里数字就是 JS 的 number，`String(x)` 与 `JSON.stringify(x)` 走同一套
 * 「最短往返」规则。CLC 原先把各处写成 `%g` / `%.10g`，于是：
 *
 *     0.1 + 0.2  解释器 0.30000000000000004   CLC 0.3
 *     1 / 3      解释器 0.3333333333333333    CLC 0.333333
 *     1e20       解释器 100000000000000000000 CLC 1e+20
 *
 * 规范的四段判据（n = 小数点相对首位数字的位置，k = 有效数字个数）：
 *
 *   k ≤ n ≤ 21        → 纯整数，后面补 n-k 个 0        （1e20）
 *   0 < n ≤ 21        → 前 n 位 + '.' + 其余            （123.456）
 *   -6 < n ≤ 0        → "0." + (-n) 个 0 + 全部数字     （0.000001）
 *   其余              → 科学计数 d[.ddd]e±(n-1)        （1e21 / 1e-7）
 *
 * 有效数字串用「`%.*e` 从 0 位小数逐位试，`strtod` 回读相等就停」求最短往返，
 * 与 JSON 侧的判据一致（原来那份 `sl_json_format_dbl` 只做了最短往返，
 * 没做定点/科学的切换，所以 `1e20` 会写成 `1e+20`）。
 */
static void sl_format_number(char* buf, size_t n, double v) {
    if (!buf || !n) return;
    buf[0] = '\0';
    if (v != v) { snprintf(buf, n, "NaN"); return; }
    if (v == 0.0) { snprintf(buf, n, "0"); return; }  /* ±0 都是 "0" */
    if (v < 0) {
        if (n < 2) return;
        buf[0] = '-';
        sl_format_number(buf + 1, n - 1, -v);
        return;
    }
    if (isinf(v)) { snprintf(buf, n, "Infinity"); return; }

    /* 1) 最短往返的有效数字串 */
    char tmp[64];
    for (int p = 0; p <= 17; p++) {
        snprintf(tmp, sizeof tmp, "%.*e", p, v);
        if (strtod(tmp, NULL) == v) break;
    }

    /* 2) 拆成 digits + 十进制指数 */
    char digits[40];
    int k = 0;
    const char* ep = strchr(tmp, 'e');
    for (const char* q = tmp; ep && q < ep; q++) {
        if (*q >= '0' && *q <= '9' && k < (int)sizeof digits - 1) digits[k++] = *q;
    }
    while (k > 1 && digits[k - 1] == '0') k--;   /* 尾随 0 不改变数值 */
    digits[k] = '\0';
    int nn = (ep ? atoi(ep + 1) : 0) + 1;        /* 值 = 0.digits × 10^nn */

    /* 3) 四段形态 */
    int w = 0;
    char out[64];
    if (k <= nn && nn <= 21) {
        for (int i = 0; i < k; i++) out[w++] = digits[i];
        for (int i = k; i < nn; i++) out[w++] = '0';
    } else if (0 < nn && nn <= 21) {
        for (int i = 0; i < nn; i++) out[w++] = digits[i];
        out[w++] = '.';
        for (int i = nn; i < k; i++) out[w++] = digits[i];
    } else if (-6 < nn && nn <= 0) {
        out[w++] = '0';
        out[w++] = '.';
        for (int i = 0; i < -nn; i++) out[w++] = '0';
        for (int i = 0; i < k; i++) out[w++] = digits[i];
    } else {
        out[w++] = digits[0];
        if (k > 1) {
            out[w++] = '.';
            for (int i = 1; i < k; i++) out[w++] = digits[i];
        }
        out[w++] = 'e';
        int ex = nn - 1;
        out[w++] = ex < 0 ? '-' : '+';
        if (ex < 0) ex = -ex;
        char eb[8];
        int el = 0;
        do { eb[el++] = (char)('0' + ex % 10); ex /= 10; } while (ex);
        while (el) out[w++] = eb[--el];
    }
    out[w] = '\0';
    snprintf(buf, n, "%s", out);
}

/**
 * 把值转成**字符串形式**（只被 `sl_v_add` 的字符串拼接用）。
 *
 * ⚠️ 此前只处理 STR / NULL / BOOL，**SL_INT 与 SL_DBL 落到 `return NULL`**，
 * 而 `sl_v_add` 又会把 NULL 当成字符串 `"null"` —— 于是"字符串 + 数字"拼出的是
 * 字面量 `null`：
 *
 *     装箱路径（路径 A/B）实测：
 *       `print("n=" + 5)`          → `n=null`
 *       `n = 5  print("n=" + n)`   → `n=null`
 *       `print("x is " + x + "!")` → `x is null!`
 *
 * 这**不只是显示问题**：`clc.seed` 自己就是靠"字符串 + 整数"来拼生成的 C 的
 * （`pad + name + " = sl_v_arr_new_i64(" + cap + ");\n"`），
 * 所以自举链第 4 代会生成 `filteredArgs = sl_v_arr_new_i64(null);` 并 gcc 失败。
 * 修好这里，**语言缺陷与链断点一起消失**。
 *
 * 数字用**静态环形缓冲**返回（返回类型是 `const char*`，调用方不释放）。
 * 浮点走 `sl_format_number`（ECMAScript 最短往返），与打印/JSON 同一口径
 * （`"d=" + 2.5` → `d=2.5`；`"v=" + 1/3` → `v=0.3333333333333333`）。
 */
/* 容器值的打印口径格式化在头文件后段定义；`sl_to_str` 需要提前拿到原型。 */
static char* sl_json_stringify_arr(struct SlArray_s* arr);
static char* sl_json_stringify(struct SlMap_s* map);
static const char* sl_display_str(SlValue v);
static inline const char* sl_to_str(SlValue v) {
    if (v.type == SL_STR) return v.sval;
    if (v.type == SL_NULL) return "null";
    if (v.type == SL_BOOL) return v.ival ? "true" : "false";
    if (v.type == SL_INT) {
        static char sl_ts_i[4][32]; static int sl_ts_ii = 0;
        char* b = sl_ts_i[sl_ts_ii++ & 3];
        snprintf(b, 32, "%lld", v.ival);
        return b;
    }
    if (v.type == SL_DBL) {
        static char sl_ts_d[4][64]; static int sl_ts_di = 0;
        char* b = sl_ts_d[sl_ts_di++ & 3];
        sl_format_number(b, 64, v.dval);
        return b;
    }
    if (v.type == SL_FN) return "<function>";
    if (v.type == SL_CLOSURE) return "<function>";
    if (v.type == SL_PROMISE) return "<promise>";
    /**
     * 容器值按**打印口径**给出（解释器 stringify：`[3, 4]` / `{a: 1}`，
     * 字符串裸写、逗号后带空格）。旧实现走 JSON（`[3,4]`、字符串带引号），
     * 与 `"x=" + arr` 的解释器结果不一致（§48.10）。`jsonStringify()` 内置
     * 仍走真 JSON（sl_json_stringify_*），不受影响。
     */
    if (v.type == SL_ARR || v.type == SL_MAP) return sl_display_str(v);
    return NULL;
}
static inline long long sl_to_bool(SlValue v) {
    if (v.type == SL_NULL) return 0;
    if (v.type == SL_BOOL || v.type == SL_INT) return v.ival != 0;
    if (v.type == SL_DBL) return v.dval != 0.0;
    if (v.type == SL_STR) return v.sval && v.sval[0] != '\0';
    return 1;
}

typedef struct SlArray_s {
    int encoding;
    union {
        unsigned char* u8;
        unsigned short* u16;
        int* i32;
        long long* i64;
        double* f64;
        SlValue* data;
    };
    int len;
    int cap;
    int refcount;
} SlArray;

#define SL_ENC_U8 1
#define SL_ENC_U16 2
#define SL_ENC_I32 3
#define SL_ENC_I64 4
#define SL_ENC_F64 5
#define SL_ENC_MIXED 6

#ifndef SL_LIKELY
#define SL_LIKELY(x) __builtin_expect(!!(x), 1)
#endif

/** 禁止内联：用于把冷路径挤到函数体外，别让循环体膨胀（见 sl_arr_get 的注释）。 */
#ifndef SL_NOINLINE
#if defined(_MSC_VER)
#define SL_NOINLINE __declspec(noinline)
#else
#define SL_NOINLINE __attribute__((noinline))
#endif
#endif

static SlArray* sl_arr_retain(SlArray* a);
static struct SlMap_s* sl_map_retain(struct SlMap_s* m);
static struct SlSet_s* sl_set_retain(struct SlSet_s* s);

static int sl_enc_size(int enc) {
    switch (enc) {
        case SL_ENC_U8: return 1;
        case SL_ENC_U16: return 2;
        case SL_ENC_I32: return 4;
        case SL_ENC_I64: return 8;
        case SL_ENC_F64: return 8;
        case SL_ENC_MIXED: return (int)sizeof(SlValue);
    }
    return 8;
}

static int sl_val_fits(long long val) {
    if (val >= 0 && val <= 255) return SL_ENC_U8;
    if (val >= 0 && val <= 65535) return SL_ENC_U16;
    if (val >= -2147483648LL && val <= 2147483647LL) return SL_ENC_I32;
    return SL_ENC_I64;
}

static void sl_arr_grow(SlArray* a) {
    if (a->len < a->cap) return;
    /* cap=0 时 0*2 仍是 0 → realloc(…,0) 后写 a->u8[0] 越界崩溃。
       与 sl_arr_grow_to 一致给个最小容量（readFileBytes 用 sl_arr_new(0)）。 */
    a->cap = (a->cap > 8 ? a->cap * 2 : 16);
    switch (a->encoding) {
        case SL_ENC_U8: a->u8 = (unsigned char*)realloc(a->u8, a->cap); break;
        case SL_ENC_U16: a->u16 = (unsigned short*)realloc(a->u16, a->cap * 2); break;
        case SL_ENC_I32: a->i32 = (int*)realloc(a->i32, a->cap * 4); break;
        case SL_ENC_I64: a->i64 = (long long*)realloc(a->i64, a->cap * 8); break;
        case SL_ENC_F64: a->f64 = (double*)realloc(a->f64, a->cap * 8); break;
        case SL_ENC_MIXED: a->data = (SlValue*)realloc(a->data, a->cap * sizeof(SlValue)); break;
    }
}

/* ---- 稀疏/越界下标写的统一扩展 ----
 *
 * 解释器与 VM 的数组是动态的：`a[5] = 9` 在长度 3 的数组上**扩展长度**到 6，
 * 中间没写过的槽位补 `null`（`src/core/interpreter.ts` 的 bindAssignmentValue）。
 * CLC 的定长编码数组原先只 `sl_arr_ensure` 扩了 **cap**、不动 **len**：
 * 于是 `print(len(a))` 骗人（3 而不是 6），读回来的是堆上的未初始化值。
 *
 * 这里把「扩 len」集中成两个助手：
 *   - `sl_arr_grow_to`  只保证容量（几何增长，避免逐元素 realloc 的 O(n²)）；
 *   - `sl_arr_extend_to` 把 len 拉到 i+1，空洞按编码补 0（MIXED 补 `null`）。
 *
 * 注意**上层必须先把编码升级到位**（`sl_arr_upgrade`）再调 extend：升级只搬运
 * 前 len 个元素，顺序反了会把空洞里的值丢掉。
 *
 * 上限 `SL_MAX_ARRAY_INDEX` 与解释器 / VM 的 `_maxArrayIndex` 对齐：
 * `a[1000000000] = 1` 不试图分配几 GB，直接忽略（解释器同样忽略）。
 */
#define SL_MAX_ARRAY_INDEX 1000000

static SL_NOINLINE void sl_arr_grow_to(SlArray* a, int need) {
    if (need <= a->cap) return;
    int new_cap = a->cap > 16 ? a->cap : 16;
    while (new_cap < need) new_cap = new_cap > (1 << 24) ? need : new_cap * 2;
    a->cap = new_cap;
    switch (a->encoding) {
        case SL_ENC_U8: a->u8 = (unsigned char*)realloc(a->u8, (size_t)a->cap); break;
        case SL_ENC_U16: a->u16 = (unsigned short*)realloc(a->u16, (size_t)a->cap * 2); break;
        case SL_ENC_I32: a->i32 = (int*)realloc(a->i32, (size_t)a->cap * 4); break;
        case SL_ENC_I64: a->i64 = (long long*)realloc(a->i64, (size_t)a->cap * 8); break;
        case SL_ENC_F64: a->f64 = (double*)realloc(a->f64, (size_t)a->cap * 8); break;
        case SL_ENC_MIXED: a->data = (SlValue*)realloc(a->data, (size_t)a->cap * sizeof(SlValue)); break;
    }
}

static SL_NOINLINE void sl_arr_extend_typed(SlArray* a, int i) {
    if (i < a->len || i < 0) return;
    int need = i + 1;
    sl_arr_grow_to(a, need);
    int gap = need - a->len;
    switch (a->encoding) {
        case SL_ENC_U8: memset(a->u8 + a->len, 0, (size_t)gap); break;
        case SL_ENC_U16: memset(a->u16 + a->len, 0, (size_t)gap * 2); break;
        case SL_ENC_I32: memset(a->i32 + a->len, 0, (size_t)gap * 4); break;
        case SL_ENC_I64: memset(a->i64 + a->len, 0, (size_t)gap * 8); break;
        case SL_ENC_F64: memset(a->f64 + a->len, 0, (size_t)gap * 8); break;
        case SL_ENC_MIXED: for (int k = a->len; k < need; k++) a->data[k] = sl_null(); break;
    }
    a->len = need;
}

static void sl_arr_upgrade(SlArray* a, int new_enc);   /* 定义在下面：extend_to 的分支要用 */

/**
 * 语言层扩展：**有真实空洞时升级到 MIXED**，空洞填 `sl_null()`。
 *
 * 解释器补的是 `{ type: 'null' }`，定长 int/float 编码没有 null 位型；只有
 * MIXED 能把「写过 0」与「没写过」分开（`print(a[3])` 给 `null` 而不是 0）。
 * 紧邻追加（`i == len`）没有空洞，不升级 —— 「边写边长」的循环仍走 I32。
 *
 * ACAE 快路径不能走这条（编码一变，循环外缓存的 `int*` 就悬垂），
 * 它用 `sl_arr_extend_typed` + `sl_arr_extend_i32`。
 */
static SL_NOINLINE void sl_arr_extend_to(SlArray* a, int i) {
    if (i < a->len || i < 0 || i >= SL_MAX_ARRAY_INDEX) return;
    if (i > a->len && a->encoding != SL_ENC_MIXED) sl_arr_upgrade(a, SL_ENC_MIXED);
    sl_arr_extend_typed(a, i);
}

static void sl_arr_upgrade(SlArray* a, int new_enc) {
    if (new_enc <= a->encoding) return;
    int old_enc = a->encoding;
    int n = a->len;
    int new_cap = a->cap;
    void* old_ptr = a->u8;
    switch (new_enc) {
        case SL_ENC_U16: {
            unsigned short* new_buf = (unsigned short*)malloc(new_cap * 2);
            if (old_enc == SL_ENC_U8) { for (int i = 0; i < n; i++) new_buf[i] = (unsigned short)a->u8[i]; }
            free(old_ptr);
            a->u16 = new_buf;
            break;
        }
        case SL_ENC_I32: {
            int* new_buf = (int*)malloc(new_cap * 4);
            if (old_enc == SL_ENC_U8) { for (int i = 0; i < n; i++) new_buf[i] = (int)a->u8[i]; }
            else if (old_enc == SL_ENC_U16) { for (int i = 0; i < n; i++) new_buf[i] = (int)a->u16[i]; }
            free(old_ptr);
            a->i32 = new_buf;
            break;
        }
        case SL_ENC_I64: {
            long long* new_buf = (long long*)malloc(new_cap * 8);
            if (old_enc == SL_ENC_U8) { for (int i = 0; i < n; i++) new_buf[i] = (long long)a->u8[i]; }
            else if (old_enc == SL_ENC_U16) { for (int i = 0; i < n; i++) new_buf[i] = (long long)a->u16[i]; }
            else if (old_enc == SL_ENC_I32) { for (int i = 0; i < n; i++) new_buf[i] = (long long)a->i32[i]; }
            free(old_ptr);
            a->i64 = new_buf;
            break;
        }
        case SL_ENC_F64: {
            double* new_buf = (double*)malloc(new_cap * 8);
            if (old_enc == SL_ENC_U8) { for (int i = 0; i < n; i++) new_buf[i] = (double)a->u8[i]; }
            else if (old_enc == SL_ENC_U16) { for (int i = 0; i < n; i++) new_buf[i] = (double)a->u16[i]; }
            else if (old_enc == SL_ENC_I32) { for (int i = 0; i < n; i++) new_buf[i] = (double)a->i32[i]; }
            else if (old_enc == SL_ENC_I64) { for (int i = 0; i < n; i++) new_buf[i] = (double)a->i64[i]; }
            free(old_ptr);
            a->f64 = new_buf;
            break;
        }
        case SL_ENC_MIXED: {
            SlValue* new_buf = (SlValue*)malloc(new_cap * sizeof(SlValue));
            if (old_enc == SL_ENC_U8) { for (int i = 0; i < n; i++) { new_buf[i].type = SL_INT; new_buf[i].ival = (long long)a->u8[i]; } }
            else if (old_enc == SL_ENC_U16) { for (int i = 0; i < n; i++) { new_buf[i].type = SL_INT; new_buf[i].ival = (long long)a->u16[i]; } }
            else if (old_enc == SL_ENC_I32) { for (int i = 0; i < n; i++) { new_buf[i].type = SL_INT; new_buf[i].ival = (long long)a->i32[i]; } }
            else if (old_enc == SL_ENC_I64) { for (int i = 0; i < n; i++) { new_buf[i].type = SL_INT; new_buf[i].ival = a->i64[i]; } }
            else if (old_enc == SL_ENC_F64) { for (int i = 0; i < n; i++) { new_buf[i].type = SL_DBL; new_buf[i].dval = a->f64[i]; } }
            free(old_ptr);
            a->data = new_buf;
            break;
        }
    }
    a->encoding = new_enc;
}

static inline SlArray* sl_arr_new(int initial_cap) {
    SlArray* a = (SlArray*)malloc(sizeof(SlArray));
    a->encoding = SL_ENC_U8;
    a->u8 = (unsigned char*)malloc(initial_cap);
    a->len = 0;
    a->cap = initial_cap;
    a->refcount = 1;
    return a;
}

static inline SlArray* sl_arr_new_i32(int initial_cap) {
    if (initial_cap < 4) initial_cap = 4;
    SlArray* a = (SlArray*)malloc(sizeof(SlArray));
    a->encoding = SL_ENC_I32;
    a->i32 = (int*)malloc((size_t)initial_cap * sizeof(int));
    a->len = 0;
    a->cap = initial_cap;
    a->refcount = 1;
    return a;
}

static inline SlArray* sl_arr_new_i64(int initial_cap) {
    SlArray* a = (SlArray*)malloc(sizeof(SlArray));
    a->encoding = SL_ENC_I64;
    a->i64 = (long long*)malloc(initial_cap * 8);
    a->len = 0;
    a->cap = initial_cap;
    a->refcount = 1;
    return a;
}

/**
 * 数组元素的**原样搬运**：字符串 / 数组 / 映射 / 指针元素返回指针本身。
 *
 * 用于「把元素当成一个值转交出去」的场景 —— 闭包回调的实参、`pop` / `shift` /
 * `reverse` / `indexOf` / `includes` / `unique` 等，形参在生成侧可能是 `char*`。
 * 这些地方**不能**做数值解箱（见 `sl_arr_get`）。
 */
static inline long long sl_arr_get_raw(SlArray* a, int i) {
    switch (a->encoding) {
        case SL_ENC_U8: return (long long)a->u8[i];
        case SL_ENC_U16: return (long long)a->u16[i];
        case SL_ENC_I32: return (long long)a->i32[i];
        case SL_ENC_I64: return a->i64[i];
        case SL_ENC_F64: return (long long)a->f64[i];
        case SL_ENC_MIXED: {
            SlValue v = a->data[i];
            switch (v.type) {
                case SL_INT: return v.ival;
                case SL_DBL: return (long long)v.dval;
                case SL_STR: return (long long)v.sval;
                case SL_MAP: return (long long)v.mval;
                case SL_ARR: return (long long)v.aval;
                case SL_PTR: return (long long)(uintptr_t)v.pval;
                case SL_CLOSURE: return (long long)(uintptr_t)v.pval;
                default: return v.ival;
            }
        }
    }
    return 0;
}

/**
 * `sl_arr_get` 是数组的**数值**解箱（对应 VM 的 `sl_to_int`）。
 *
 * `SL_ENC_MIXED` 分支原先把 `SL_STR` 直接按指针转成整数 —— 于是「字符串队列」
 * 在整数上下文里读出来的是**指针低位**而不是数值：
 *
 *     queue = []
 *     for k in keys(m) { if m[k] == 0 { push(queue k) } }   // 队列里是字符串键
 *     current = queue[0]                                     // 0xC0000005 前的错值
 *
 * 后续 `graph[current]` 拿这个垃圾整数去 `sl_str_from_int` 拼键，映射必然取不到，
 * 于是 `.aval` 是 NULL、`sl_arr_len(NULL)` 直接访问违例（第五十二轮
 * scn_course_schedule / scn_topological_sort_advanced 的崩溃）。
 * 与 VM 一致：字符串在数值上下文按 `atoll` 解释（`"0"` → `0`），
 * 恰好让「字符串键 / 整数键」两种写法落到同一个映射键上。
 * ARR / MAP / PTR 仍返回指针本身：嵌套数组访问依赖 `(SlArray*)sl_arr_get(…)`。
 */
static SL_NOINLINE long long sl_arr_get_slow(SlArray* a, int i);

static inline long long sl_arr_get(SlArray* a, int i) {
    if (SL_LIKELY(a->encoding == SL_ENC_I32 && (unsigned)i < (unsigned)a->len))
        return (long long)a->i32[i];
    return sl_arr_get_slow(a, i);
}

/**
 * **ACAE 循环的直读守卫**（2026-11-24）。
 *
 * `acaeRewriteSlArrGetForArray` 把 `sl_arr_get(sl_a, i)` 剥成裸读 `_sl_r_a[i]`，
 * 绕过了编码分派 —— 但也绕过了越界检查。实测 `while i < 3 { v = a[i-1] }`：
 * `i == 0` 时直接读 `_sl_r_a[-1]`（堆外），解释器 80 / CLC 30（读到 0）。
 * 写路径上一轮已加守卫（`sl_arr_extend_i32`），读路径漏了。
 *
 * 这里只需要 `len`，不用读 `encoding`（编码已在循环外判定过），所以热路径
 * 比 `sl_arr_get` 还便宜：一次 unsigned 比较 + 一次 load。负索引/越界落到尾部
 * 冷代码，语义与 `sl_arr_get` 完全一致（回溯后仍越界给 0）。
 */
static inline long long sl_arr_get_i32_at(const int* p, int len, long long i) {
    if (SL_LIKELY((unsigned long long)i < (unsigned long long)len))
        return (long long)p[i];
    if (i < 0) {
        i += len;
        if ((unsigned long long)i < (unsigned long long)len) return (long long)p[i];
    }
    return 0;
}

/** i64 分支同款（该分支不缓存指针，传 `sl_a->i64`）。 */
static inline long long sl_arr_get_i64_at(const long long* p, int len, long long i) {
    if (SL_LIKELY((unsigned long long)i < (unsigned long long)len))
        return p[i];
    if (i < 0) {
        i += len;
        if ((unsigned long long)i < (unsigned long long)len) return p[i];
    }
    return 0;
}

/**
 * 为什么慢路径必须外置（2026-11-23 实测，别再改回全程内联）。
 *
 * 改前是「先判 MIXED 再 switch」的全内联写法，每次元素读取都要走一遍编码分派。
 * GCC 无法把这层分派提到循环外：循环体里 `sl_arr_set_int` 通过 `int*` 写内存，
 * 编译器不能证明这些写不会别名到 `a->encoding` 字段，于是每次迭代重新读、重新分派。
 *
 * 同一份 O(n²) 碰撞双循环（3000 颗粒子，diag 与碰撞次数逐位相同），每对元素的读取成本：
 *
 *     裸 int32_t*                        1.08ns
 *     全内联 switch（改前）              2.95ns   ← 2.7x
 *     本实现（一次比较 + 外置慢路径）     2.02ns
 *     编码分派整个提到循环外（上限）      1.05ns
 *
 * 端到端：粒子压测每帧 15.17ms → 10.78ms（**1.41x**），输出完全相同。
 * 反例：把慢路径放回 `static inline`（哪怕只多一句 if）会让循环体膨胀，收益归零
 * （实测 2.93ns）——「少一次分派」抵不过「循环体变大」。
 *
 * 语义与改前的写法逐字等价：I32 分支本来就是 `sl_arr_get_raw` 的第一个 case，
 * 其余编码全部落到慢路径，行为不变。
 */
static SL_NOINLINE long long sl_arr_get_slow(SlArray* a, int i) {
    /**
     * **越界读不再碰堆**：解释器对越界/空洞返回 `null`，整数上下文取 0
     * （与 `sl_arr_get_i64_raw` 同一条裁决）。改前这里直接读 `i32[i]`，
     * 越界时是未初始化内存甚至堆外（实测 `[1 2 3]` 读 `a[10]` 得到 83）。
     *
     * **负索引回溯**（2026-11-24）：解释器 `evaluateMember` 里是
     * `effectiveIndex = index < 0 ? len + index : index`，`a[-1]` 取末元素。
     * VM/CLC 此前一律给 null —— 只在这种情况下归一化，热路径不受影响。
     */
    if (i < 0) i += a->len;
    if ((unsigned)i >= (unsigned)a->len) return 0;
    if (a->encoding == SL_ENC_MIXED && a->data[i].type == SL_STR) {
        return (long long)atoll(a->data[i].sval);
    }
    return sl_arr_get_raw(a, i);
}

static inline long long sl_arr_get_i64(SlArray* a, int i) {
    return a->i64[i];
}

static inline void sl_arr_set_i64(SlArray* a, int i, long long val) {
    a->i64[i] = val;
}

/* ---- i64 数组的**带边界检查**下标访问 ----
 *
 * int 数组快速路径原先生成裸的 `a.aval->i64[i]`（hoisted 时是 `a_d[i]`）：
 * 下标越界时会**直接越界读写堆**，既不报错也不崩溃，只是静默给出错值。
 * 实测（长度 3 的数组上 `a[5] = 9`）：写入越界，随后 `a[5]` 读到 `9`、
 * `a[3]` 读到垃圾值 `24488662283321344`。
 *
 * **2026-11-23 语义更新**：解释器与 VM 早已改成「非负整数下标的稀疏写**扩展
 * 长度**、空洞补 `null`」（`interpreter.ts` 的 `bindAssignmentValue` 有明确注释），
 * 早期这里「越界写忽略、长度不变」的裁决已经过时 —— 三条引擎里 CLC 是唯一的
 * 异类（`a[5]=9` 后 `len(a)` 解释器 6 / CLC 3）。现在写入改走 `sl_arr_extend_to`
 * 扩 len，读仍是越界给 `null`（整数上下文 0）。
 *
 * 之所以越界下标值得单独处理：它不是"只有非法程序才会踩到"——
 * `push(a, 1)` 这类写法会让 `a` 被登记为整数数组（见 clc_cli_full.seed 的
 * `inferIntArraysFromStmts`），随后任何一次越界下标就会变成堆越界访问。
 */
static inline SlValue sl_arr_get_i64_checked(SlArray* a, long long i) {
    if (!a) return sl_null();
    if (i < 0) i += a->len;          /* 解释器口径：负索引回溯 */
    if (i < 0 || i >= a->len) return sl_null();
    switch (a->encoding) {
        case SL_ENC_U8: return sl_int((long long)a->u8[i]);
        case SL_ENC_U16: return sl_int((long long)a->u16[i]);
        case SL_ENC_I32: return sl_int((long long)a->i32[i]);
        case SL_ENC_I64: return sl_int(a->i64[i]);
        case SL_ENC_F64: return sl_int((long long)a->f64[i]);
        case SL_ENC_MIXED: return a->data[i];
    }
    return sl_int(a->i64[i]);
}

/* 整数上下文里的越界读：解释器给 `null`，`sl_to_int(null)` 是 0，这里直接给 0。 */
static inline long long sl_arr_get_i64_raw(SlArray* a, long long i) {
    if (!a) return 0;
    if (i < 0) i += a->len;          /* 解释器口径：负索引回溯 */
    if (i < 0 || i >= a->len) return 0;
    switch (a->encoding) {
        case SL_ENC_U8: return (long long)a->u8[i];
        case SL_ENC_U16: return (long long)a->u16[i];
        case SL_ENC_I32: return (long long)a->i32[i];
        case SL_ENC_I64: return a->i64[i];
        case SL_ENC_F64: return (long long)a->f64[i];
        case SL_ENC_MIXED: return sl_to_int(a->data[i]);
    }
    return a->i64[i];
}

static inline void sl_arr_set_i64_checked(SlArray* a, long long i, long long v) {
    if (!a || i < 0 || i >= SL_MAX_ARRAY_INDEX) return;
    if (i >= a->len) sl_arr_extend_to(a, (int)i);
    switch (a->encoding) {
        case SL_ENC_U8: a->u8[i] = (unsigned char)v; return;
        case SL_ENC_U16: a->u16[i] = (unsigned short)v; return;
        case SL_ENC_I32: a->i32[i] = (int)v; return;
        case SL_ENC_I64: a->i64[i] = v; return;
        case SL_ENC_F64: a->f64[i] = (double)v; return;
        case SL_ENC_MIXED: a->data[i] = sl_int(v); return;
    }
}

/**
 * ACAE 剥掉 `sl_arr_set_int` 之后的**冷路径**（2026-11-23）。
 *
 * 快路径把 `x[i] = v` 直写成 `_sl_r_x[i] = v`，前提是 `i < len`：此时既不用扩
 * 容量也不用改 len，循环外缓存的 `int*` 一直有效。`i >= len` 时（空数组上做
 * 「边写边长」的循环）落回这里：**只扩 I32 的 len**，不做编码升级 —— 升级会让
 * `_sl_r_x` 变成悬垂（union 指针已改指 `data`），而快路径的前提在循环中途无法
 * 重新协商。超 int32 的值在快路径里本来就按 int 截断（`acaeHasWideIntStoreLiteral`
 * 已拦字面量），这里保持一致。
 */
static SL_NOINLINE void sl_arr_extend_i32(SlArray* a, long long i) {
    if (i < 0 || i >= SL_MAX_ARRAY_INDEX) return;
    if (a->encoding != SL_ENC_I32) return;
    sl_arr_extend_typed(a, (int)i);
}

/** ACAE i64 分支的同类冷路径：不缓存指针，扩完直接存（同样不换编码）。 */
static SL_NOINLINE void sl_arr_set_i64_at(SlArray* a, long long i, long long v) {
    if (i < 0 || i >= SL_MAX_ARRAY_INDEX) return;
    if (a->encoding != SL_ENC_I64) return;
    sl_arr_extend_typed(a, (int)i);
    a->i64[i] = v;
}

static inline SlValue sl_arr_getval(SlArray* a, int i) {
    /** 负索引回溯，与 `sl_arr_get` 同一裁决（解释器 `effectiveIndex`）。 */
    if (i < 0) i += a->len;
    if ((unsigned)i >= (unsigned)a->len) return sl_null();
    switch (a->encoding) {
        case SL_ENC_U8: return sl_int((long long)a->u8[i]);
        case SL_ENC_U16: return sl_int((long long)a->u16[i]);
        case SL_ENC_I32: return sl_int((long long)a->i32[i]);
        case SL_ENC_I64: return sl_int(a->i64[i]);
        case SL_ENC_F64: return sl_dbl(a->f64[i]);
        case SL_ENC_MIXED: return a->data[i];
    }
    return sl_int(0);
}

static inline double sl_arr_get_dbl(SlArray* a, int i) {
    if (i < 0) i += a->len;
    if ((unsigned)i >= (unsigned)a->len) return 0.0;
    switch (a->encoding) {
        case SL_ENC_U8: return (double)a->u8[i];
        case SL_ENC_U16: return (double)a->u16[i];
        case SL_ENC_I32: return (double)a->i32[i];
        case SL_ENC_I64: return (double)a->i64[i];
        case SL_ENC_F64: return a->f64[i];
        case SL_ENC_MIXED: {
            SlValue v = a->data[i];
            switch (v.type) {
                case SL_INT: return (double)v.ival;
                case SL_DBL: return v.dval;
                default: return 0.0;
            }
        }
    }
    return 0.0;
}

/* 越界写：先扩 len（空洞补 0），再按编码写入。与 `sl_arr_set_int_slow` 同构。 */
static SL_NOINLINE void sl_arr_set_dbl_slow(SlArray* a, int i, double val) {
    if (i < 0 || i >= SL_MAX_ARRAY_INDEX) return;
    if (a->encoding != SL_ENC_F64 && a->encoding != SL_ENC_MIXED) sl_arr_upgrade(a, SL_ENC_F64);
    sl_arr_extend_to(a, i);
    switch (a->encoding) {
        case SL_ENC_F64: a->f64[i] = val; break;
        case SL_ENC_MIXED: a->data[i].type = SL_DBL; a->data[i].dval = val; break;
        default: break;
    }
}

static inline void sl_arr_set_dbl(SlArray* a, int i, double val) {
    if ((unsigned)i >= (unsigned)a->len) { sl_arr_set_dbl_slow(a, i, val); return; }
    switch (a->encoding) {
        case SL_ENC_F64: a->f64[i] = val; break;
        case SL_ENC_MIXED: a->data[i].type = SL_DBL; a->data[i].dval = val; break;
        default: sl_arr_upgrade(a, SL_ENC_F64); a->f64[i] = val; break;
    }
}

/**
 * `set` 与 `push` 必须**同样**按值升级编码。
 *
 * `sl_arr_push_int` 会 `sl_val_fits` 升级，`sl_arr_set_int` 却直接强转 ——
 * 于是 `[4 3 2]`（U8）里写 `-4` 存成 **252**：VM 是 -4，CLC 变正数，
 * 后续把它当下标（`nums[abs(n)-1]`）就变成 251 的越界写，
 * 堆状态随分配器不同而崩/不崩（`scn_array_manipulation` 时好时坏的那条）。
 */
static SL_NOINLINE void sl_arr_set_int_slow(SlArray* a, int i, long long val) {
    if (i < 0 || i >= SL_MAX_ARRAY_INDEX) return;
    if (a->encoding < SL_ENC_MIXED) {
        int needed = sl_val_fits(val);
        if (needed > a->encoding) sl_arr_upgrade(a, needed);
    }
    sl_arr_extend_to(a, i);
    switch (a->encoding) {
        case SL_ENC_U8: a->u8[i] = (unsigned char)val; break;
        case SL_ENC_U16: a->u16[i] = (unsigned short)val; break;
        case SL_ENC_I32: a->i32[i] = (int)val; break;
        case SL_ENC_I64: a->i64[i] = val; break;
        case SL_ENC_F64: a->f64[i] = (double)val; break;
        case SL_ENC_MIXED: a->data[i].type = SL_INT; a->data[i].ival = val; break;
    }
}

static inline void sl_arr_set_int(SlArray* a, int i, long long val) {
    if ((unsigned)i >= (unsigned)a->len) { sl_arr_set_int_slow(a, i, val); return; }
    if (a->encoding < SL_ENC_MIXED) {
        int needed = sl_val_fits(val);
        if (needed > a->encoding) sl_arr_upgrade(a, needed);
    }
    switch (a->encoding) {
        case SL_ENC_U8: a->u8[i] = (unsigned char)val; break;
        case SL_ENC_U16: a->u16[i] = (unsigned short)val; break;
        case SL_ENC_I32: a->i32[i] = (int)val; break;
        case SL_ENC_I64: a->i64[i] = val; break;
        case SL_ENC_F64: a->f64[i] = (double)val; break;
        case SL_ENC_MIXED: a->data[i].type = SL_INT; a->data[i].ival = val; break;
    }
}

/**
 * Array slot ownership — **必须与 `sl_map_store_value` 对称**。
 *
 * `sl_arr_release` 在 `SL_ENC_MIXED` 下会**释放**槽位里的 ARR/MAP/STR；
 * 但 `sl_arr_push` / `sl_arr_set` 原先直接把 `SlValue` 写进 `data[]`，**不 retain**。
 * 于是"存进去不 retain、容器释放时却 release" —— 引用计数少 1，
 * 被别的持有者仍在引用时提前释放，表现为**堆损坏 0xC0000374**。
 * `sl_map_set` 走的是 `sl_map_store_value`（会 retain），两者本应一致。
 */
static SlValue sl_arr_store_value(SlValue val) {
    /* 用**已前置声明**的 retain 助手，避免依赖 `struct SlMap_s` 的完整定义：
     * 精简序言里映射结构体在更后面才定义，直接访问 `->refcount` 会报
     * `invalid use of undefined type 'struct SlMap_s'`（实测 112 例大面积编译失败）。 */
    if (val.type == SL_ARR && val.aval) sl_arr_retain(val.aval);
    else if (val.type == SL_MAP && val.mval) sl_map_retain(val.mval);
    return val;
}

static SL_NOINLINE void sl_arr_set_slow(SlArray* a, int i, SlValue val) {
    if (i < 0 || i >= SL_MAX_ARRAY_INDEX) return;
    if (a->encoding != SL_ENC_MIXED && val.type != SL_INT) sl_arr_upgrade(a, SL_ENC_MIXED);
    sl_arr_extend_to(a, i);
    if (a->encoding == SL_ENC_MIXED) { a->data[i] = sl_arr_store_value(val); return; }
    /* 整数写入：`sl_arr_set_int` 会按值域决定是否继续升级编码。 */
    sl_arr_set_int(a, i, val.ival);
}

static inline void sl_arr_set(SlArray* a, int i, SlValue val) {
    if ((unsigned)i >= (unsigned)a->len) { sl_arr_set_slow(a, i, val); return; }
    if (a->encoding != SL_ENC_MIXED && val.type != SL_INT) sl_arr_upgrade(a, SL_ENC_MIXED);
    if (a->encoding == SL_ENC_MIXED) { a->data[i] = sl_arr_store_value(val); return; }
    sl_arr_set_int(a, i, val.ival);
}

static inline void sl_arr_push_int(SlArray* a, long long val) {
    /**
     * 快路径（2026-11-23）：容量足够且当前编码能直接容纳 val 时，
     * 一条容量分支 + 一次存储即可。
     *
     * 原路径对**每个元素**都要做四件事：编码检查 → `sl_val_fits` 值域判定
     * → `sl_arr_grow` 容量检查 → 按编码 switch。诚实基准里
     * `withCapacity(n)` + 循环 push 因此比 C 的裸数组慢 **1.28x**
     * （seed 121ms vs C 95ms，n=2e7），而这是最常见的数组操作。
     *
     * 语义不变：容量不足、值域超出当前编码、或数组已升格为 MIXED 时，
     * 一律落回原路径（升级编码 / 扩容 / 按 SlValue 存）。
     */
    if (SL_LIKELY(a->len < a->cap)) {
        switch (a->encoding) {
            case SL_ENC_I64: a->i64[a->len++] = val; return;
            case SL_ENC_I32:
                if (val >= -2147483648LL && val <= 2147483647LL) { a->i32[a->len++] = (int)val; return; }
                break;
            case SL_ENC_F64: a->f64[a->len++] = (double)val; return;
            case SL_ENC_U8:
                if (val >= 0 && val <= 255) { a->u8[a->len++] = (unsigned char)val; return; }
                break;
            case SL_ENC_U16:
                if (val >= 0 && val <= 65535) { a->u16[a->len++] = (unsigned short)val; return; }
                break;
            default: break;
        }
    }
    if (a->encoding < SL_ENC_MIXED) {
        int needed = sl_val_fits(val);
        if (needed > a->encoding) sl_arr_upgrade(a, needed);
    }
    sl_arr_grow(a);
    switch (a->encoding) {
        case SL_ENC_U8: a->u8[a->len++] = (unsigned char)val; break;
        case SL_ENC_U16: a->u16[a->len++] = (unsigned short)val; break;
        case SL_ENC_I32: a->i32[a->len++] = (int)val; break;
        case SL_ENC_I64: a->i64[a->len++] = val; break;
        case SL_ENC_F64: a->f64[a->len++] = (double)val; break;
        case SL_ENC_MIXED: a->data[a->len].type = SL_INT; a->data[a->len].ival = val; a->len++; break;
    }
}

static inline void sl_arr_push_i64(SlArray* a, long long val) {
    if (a->encoding != SL_ENC_I64) {
        sl_arr_push_int(a, val);
        return;
    }
    if (SL_LIKELY(a->len < a->cap)) {
        a->i64[a->len++] = val;
        return;
    }
    sl_arr_grow(a);
    a->i64[a->len++] = val;
}

static inline void sl_arr_push_dbl(SlArray* a, double val) {
    if (a->encoding < SL_ENC_F64) sl_arr_upgrade(a, SL_ENC_F64);
    else if (a->encoding == SL_ENC_F64) {}
    else if (a->encoding == SL_ENC_MIXED) {}
    else sl_arr_upgrade(a, SL_ENC_MIXED);
    sl_arr_grow(a);
    if (a->encoding == SL_ENC_F64) { a->f64[a->len++] = val; }
    else { a->data[a->len].type = SL_DBL; a->data[a->len].dval = val; a->len++; }
}

static inline void sl_arr_push(SlArray* a, SlValue val) {
    if (val.type == SL_INT) { sl_arr_push_int(a, val.ival); return; }
    if (val.type == SL_DBL) { sl_arr_push_dbl(a, val.dval); return; }
    if (a->encoding != SL_ENC_MIXED) sl_arr_upgrade(a, SL_ENC_MIXED);
    sl_arr_grow(a);
    a->data[a->len++] = sl_arr_store_value(val);
}

static void sl_arr_ensure(SlArray* a, int need) {
    if (a->cap >= need) return;
    a->cap = need;
    switch (a->encoding) {
        case SL_ENC_U8: a->u8 = (unsigned char*)realloc(a->u8, a->cap); break;
        case SL_ENC_U16: a->u16 = (unsigned short*)realloc(a->u16, a->cap * 2); break;
        case SL_ENC_I32: a->i32 = (int*)realloc(a->i32, a->cap * 4); break;
        case SL_ENC_I64: a->i64 = (long long*)realloc(a->i64, a->cap * 8); break;
        case SL_ENC_F64: a->f64 = (double*)realloc(a->f64, a->cap * 8); break;
        case SL_ENC_MIXED: a->data = (SlValue*)realloc(a->data, a->cap * sizeof(SlValue)); break;
    }
}

static void sl_arr_reserve(SlArray* a, int min_cap) {
    if (!a || min_cap <= 0 || a->cap >= min_cap) return;
    a->cap = min_cap;
    switch (a->encoding) {
        case SL_ENC_U8: a->u8 = (unsigned char*)realloc(a->u8, (size_t)a->cap); break;
        case SL_ENC_U16: a->u16 = (unsigned short*)realloc(a->u16, (size_t)a->cap * 2); break;
        case SL_ENC_I32: a->i32 = (int*)realloc(a->i32, (size_t)a->cap * sizeof(int)); break;
        case SL_ENC_I64: a->i64 = (long long*)realloc(a->i64, (size_t)a->cap * sizeof(long long)); break;
        case SL_ENC_F64: a->f64 = (double*)realloc(a->f64, (size_t)a->cap * sizeof(double)); break;
        case SL_ENC_MIXED: a->data = (SlValue*)realloc(a->data, (size_t)a->cap * sizeof(SlValue)); break;
    }
}

static void sl_arr_ensure_enc(SlArray* a, int need, int encoding) {
    if (a->encoding != encoding) {
        free(a->u8);
        a->encoding = encoding;
        a->cap = need > a->cap ? need : a->cap;
        switch (encoding) {
            case SL_ENC_U8: a->u8 = (unsigned char*)malloc(a->cap); break;
            case SL_ENC_U16: a->u16 = (unsigned short*)malloc(a->cap * 2); break;
            case SL_ENC_I32: a->i32 = (int*)malloc(a->cap * 4); break;
            case SL_ENC_I64: a->i64 = (long long*)malloc(a->cap * 8); break;
            case SL_ENC_F64: a->f64 = (double*)malloc(a->cap * 8); break;
            case SL_ENC_MIXED: a->data = (SlValue*)malloc(a->cap * sizeof(SlValue)); break;
        }
    } else if (a->cap < need) {
        a->cap = need;
        switch (a->encoding) {
            case SL_ENC_U8: a->u8 = (unsigned char*)realloc(a->u8, a->cap); break;
            case SL_ENC_U16: a->u16 = (unsigned short*)realloc(a->u16, a->cap * 2); break;
            case SL_ENC_I32: a->i32 = (int*)realloc(a->i32, a->cap * 4); break;
            case SL_ENC_I64: a->i64 = (long long*)realloc(a->i64, a->cap * 8); break;
            case SL_ENC_F64: a->f64 = (double*)realloc(a->f64, a->cap * 8); break;
            case SL_ENC_MIXED: a->data = (SlValue*)realloc(a->data, a->cap * sizeof(SlValue)); break;
        }
    }
}

static inline void sl_arr_push_int_nogrow(SlArray* a, long long val) {
    if (a->encoding < SL_ENC_MIXED) {
        int needed = sl_val_fits(val);
        if (needed > a->encoding) sl_arr_upgrade(a, needed);
    }
    switch (a->encoding) {
        case SL_ENC_U8: a->u8[a->len++] = (unsigned char)val; break;
        case SL_ENC_U16: a->u16[a->len++] = (unsigned short)val; break;
        case SL_ENC_I32: a->i32[a->len++] = (int)val; break;
        case SL_ENC_I64: a->i64[a->len++] = val; break;
        case SL_ENC_F64: a->f64[a->len++] = (double)val; break;
        case SL_ENC_MIXED: a->data[a->len].type = SL_INT; a->data[a->len].ival = val; a->len++; break;
    }
}

static inline void sl_arr_push_int_fast(SlArray* a, long long val) {
    switch (a->encoding) {
        case SL_ENC_U8: a->u8[a->len++] = (unsigned char)val; break;
        case SL_ENC_U16: a->u16[a->len++] = (unsigned short)val; break;
        case SL_ENC_I32: a->i32[a->len++] = (int)val; break;
        case SL_ENC_I64: a->i64[a->len++] = val; break;
        case SL_ENC_F64: a->f64[a->len++] = (double)val; break;
        case SL_ENC_MIXED: a->data[a->len].type = SL_INT; a->data[a->len].ival = val; a->len++; break;
    }
}

static inline void sl_arr_push_dbl_nogrow(SlArray* a, double val) {
    if (a->encoding < SL_ENC_F64) sl_arr_upgrade(a, SL_ENC_F64);
    else if (a->encoding == SL_ENC_F64) {}
    else if (a->encoding == SL_ENC_MIXED) {}
    else sl_arr_upgrade(a, SL_ENC_MIXED);
    if (a->encoding == SL_ENC_F64) { a->f64[a->len++] = val; }
    else { a->data[a->len].type = SL_DBL; a->data[a->len].dval = val; a->len++; }
}

static long long sl_arr_len(SlArray* a) { return (long long)a->len; }

/* ===================== 矩阵内置 =====================
 *
 * CLC 会为 `matmul` / `matAdd` / `matSub` / `matScale` / `matTranspose` /
 * `matDet` / `matZeros` / `matIdentity` 生成 `sl_matX(...)` 调用，但运行时此前
 * **没有实现**它们（实现只在 VM 侧：`src/runtime/vm/builtins/matrix.js`），
 * 于是 gcc 报 `implicit declaration of function 'sl_matmul'`。
 * 这属于"运行时缺函数"，与类型推断无关 —— 补上即可，无需改 codegen。
 *
 * 表示：矩阵 = 外层 SlArray，元素是 `SL_ARR` 的 SlValue（嵌套数组）。
 * 语义对齐 VM：维度不匹配 / 非方阵 -> stderr + exit 1（与运行时其余错误路径一致）。
 * 计算一律走 double，保证与 JS 的 number 语义一致；整数矩阵的结果
 * （如 19.0）在整数上下文里由 sl_to_int 自然取整。
 */
static void sl_mat_fail(const char* msg) {
    fprintf(stderr, "Runtime error: %s\n", msg);
    exit(1);
}

/** 取二维矩阵的行列数；不是二维则报错退出。 */
static void sl_mat_dims(SlArray* m, const char* fn, long long* rows, long long* cols) {
    if (!m) { fprintf(stderr, "Runtime error: %s() expects a 2D matrix\n", fn); exit(1); }
    long long r = sl_arr_len(m);
    long long c = 0;
    if (r > 0) {
        SlValue first = sl_arr_getval(m, 0);
        if (first.type != SL_ARR || !first.aval) {
            fprintf(stderr, "Runtime error: %s() expects a 2D matrix\n", fn);
            exit(1);
        }
        c = sl_arr_len(first.aval);
    }
    *rows = r;
    *cols = c;
}

/** 取矩阵第 i 行（保证是 SlArray*）。 */
static SlArray* sl_mat_row(SlArray* m, long long i, const char* fn) {
    SlValue r = sl_arr_getval(m, (int)i);
    if (r.type != SL_ARR || !r.aval) {
        fprintf(stderr, "Runtime error: %s() expects a 2D matrix\n", fn);
        exit(1);
    }
    return r.aval;
}

static SlArray* sl_matZeros(long long rows, long long cols) {
    if (rows <= 0 || cols <= 0) sl_mat_fail("matZeros() expects positive dimensions");
    SlArray* out = sl_arr_new((int)rows);
    for (long long i = 0; i < rows; i++) {
        SlArray* row = sl_arr_new((int)cols);
        for (long long j = 0; j < cols; j++) sl_arr_push_dbl(row, 0.0);
        sl_arr_push(out, sl_box_arr(row));
    }
    return out;
}

static SlArray* sl_matIdentity(long long n) {
    if (n <= 0) sl_mat_fail("matIdentity() expects a positive dimension");
    SlArray* out = sl_arr_new((int)n);
    for (long long i = 0; i < n; i++) {
        SlArray* row = sl_arr_new((int)n);
        for (long long j = 0; j < n; j++) sl_arr_push_dbl(row, i == j ? 1.0 : 0.0);
        sl_arr_push(out, sl_box_arr(row));
    }
    return out;
}

/** matAdd / matSub 共用的逐元素运算。 */
static SlArray* sl_mat_ew(SlArray* a, SlArray* b, int sub, const char* fn) {
    long long ar, ac, br, bc;
    sl_mat_dims(a, fn, &ar, &ac);
    sl_mat_dims(b, fn, &br, &bc);
    if (ar != br || ac != bc) { fprintf(stderr, "Runtime error: %s() dimension mismatch\n", fn); exit(1); }
    SlArray* out = sl_arr_new((int)(ar > 0 ? ar : 1));
    for (long long i = 0; i < ar; i++) {
        SlArray* ra = sl_mat_row(a, i, fn);
        SlArray* rb = sl_mat_row(b, i, fn);
        SlArray* row = sl_arr_new((int)(ac > 0 ? ac : 1));
        for (long long j = 0; j < ac; j++) {
            double x = sl_arr_get_dbl(ra, (int)j);
            double y = sl_arr_get_dbl(rb, (int)j);
            sl_arr_push_dbl(row, sub ? x - y : x + y);
        }
        sl_arr_push(out, sl_box_arr(row));
    }
    return out;
}

static SlArray* sl_matAdd(SlArray* a, SlArray* b) { return sl_mat_ew(a, b, 0, "matAdd"); }
static SlArray* sl_matSub(SlArray* a, SlArray* b) { return sl_mat_ew(a, b, 1, "matSub"); }

static SlArray* sl_matScale(SlArray* a, double s) {
    long long ar, ac;
    sl_mat_dims(a, "matScale", &ar, &ac);
    SlArray* out = sl_arr_new((int)(ar > 0 ? ar : 1));
    for (long long i = 0; i < ar; i++) {
        SlArray* ra = sl_mat_row(a, i, "matScale");
        SlArray* row = sl_arr_new((int)(ac > 0 ? ac : 1));
        for (long long j = 0; j < ac; j++) sl_arr_push_dbl(row, sl_arr_get_dbl(ra, (int)j) * s);
        sl_arr_push(out, sl_box_arr(row));
    }
    return out;
}

static SlArray* sl_matTranspose(SlArray* a) {
    long long ar, ac;
    sl_mat_dims(a, "matTranspose", &ar, &ac);
    SlArray* out = sl_arr_new((int)(ac > 0 ? ac : 1));
    for (long long j = 0; j < ac; j++) {
        SlArray* row = sl_arr_new((int)(ar > 0 ? ar : 1));
        for (long long i = 0; i < ar; i++)
            sl_arr_push_dbl(row, sl_arr_get_dbl(sl_mat_row(a, i, "matTranspose"), (int)j));
        sl_arr_push(out, sl_box_arr(row));
    }
    return out;
}

static SlArray* sl_matmul(SlArray* a, SlArray* b) {
    long long ar, ac, br, bc;
    sl_mat_dims(a, "matmul", &ar, &ac);
    sl_mat_dims(b, "matmul", &br, &bc);
    if (ac != br) sl_mat_fail("matmul() dimension mismatch");
    /* 先把 b 的各行取出来，避免在内层循环里反复解包。 */
    SlArray** brows = (SlArray**)malloc(sizeof(SlArray*) * (size_t)(br > 0 ? br : 1));
    for (long long k = 0; k < br; k++) brows[k] = sl_mat_row(b, k, "matmul");
    SlArray* out = sl_arr_new((int)(ar > 0 ? ar : 1));
    for (long long i = 0; i < ar; i++) {
        SlArray* ra = sl_mat_row(a, i, "matmul");
        SlArray* row = sl_arr_new((int)(bc > 0 ? bc : 1));
        for (long long j = 0; j < bc; j++) {
            double acc = 0.0;
            for (long long k = 0; k < ac; k++)
                acc += sl_arr_get_dbl(ra, (int)k) * sl_arr_get_dbl(brows[k], (int)j);
            sl_arr_push_dbl(row, acc);
        }
        sl_arr_push(out, sl_box_arr(row));
    }
    free(brows);
    return out;
}

/**
 * 分块 + 连续缓冲 + 自动向量化 + 可选 OpenMP 的浮点矩阵乘。
 *
 * 与 `matmul` 语义相同（行主序二维数组），但走三条优化：
 *   1. 先把 SlArray 行解包到连续 double 缓冲，内层不再做编码分派；
 *   2. i-k-j 循环序：对 C 的一行连续写，gcc -O3 可自动向量化；
 *   3. `-fopenmp`（`--parallel`）时按行并行。
 * 返回 double 行数组，避免中间结果被整数化。
 */
/* 可选 BLAS：Windows 下动态找 OpenBLAS，找到就让 matmulFast 走 cblas_dgemm。
   定义放在 Win32 段；非 Windows 用下面的桩，保证符号存在。 */
static int sl_blas_dgemm_rowmajor(int M, int N, int K,
                                  const double* A, const double* B, double* C);
#ifndef _WIN32
static int sl_blas_dgemm_rowmajor(int M, int N, int K,
                                  const double* A, const double* B, double* C) {
    (void)M; (void)N; (void)K; (void)A; (void)B; (void)C;
    return 0;
}
#endif

static SlArray* sl_matmul_fast(SlArray* a, SlArray* b) {
    long long ar, ac, br, bc;
    sl_mat_dims(a, "matmulFast", &ar, &ac);
    sl_mat_dims(b, "matmulFast", &br, &bc);
    if (ac != br) sl_mat_fail("matmulFast() dimension mismatch");
    size_t an = (size_t)(ar * ac), bn = (size_t)(br * bc), cn = (size_t)(ar * bc);
    double* A = (double*)malloc(sizeof(double) * (an ? an : 1));
    double* B = (double*)malloc(sizeof(double) * (bn ? bn : 1));
    double* C = (double*)calloc(cn ? cn : 1, sizeof(double));
    if (!A || !B || !C) { free(A); free(B); free(C); sl_mat_fail("matmulFast() out of memory"); }
    for (long long i = 0; i < ar; i++) {
        SlArray* row = sl_mat_row(a, i, "matmulFast");
        for (long long k = 0; k < ac; k++) A[i * ac + k] = sl_arr_get_dbl(row, (int)k);
    }
    for (long long k = 0; k < br; k++) {
        SlArray* row = sl_mat_row(b, k, "matmulFast");
        for (long long j = 0; j < bc; j++) B[k * bc + j] = sl_arr_get_dbl(row, (int)j);
    }
    /*
     * 优先走 OpenBLAS（如果系统里能找到 LP64 cblas_dgemm）；
     * 否则用三级分块（j/k 分块 + 行并行）：i-k-j 朴素序在 1024³ 会把 B
     * 整矩阵重新流式扫 M 遍（约 8 GB 流量），只剩内存带宽。
     */
    if (!sl_blas_dgemm_rowmajor((int)ar, (int)bc, (int)ac, A, B, C)) {
    const long long NC = 256;
    const long long KC = 256;
    for (long long jj = 0; jj < bc; jj += NC) {
        long long jmax = jj + NC < bc ? jj + NC : bc;
        for (long long kk = 0; kk < ac; kk += KC) {
            long long kmax = kk + KC < ac ? kk + KC : ac;
            #ifdef _OPENMP
            #pragma omp parallel for schedule(static)
            #endif
            for (long long i = 0; i < ar; i++) {
                double* __restrict ci = C + i * bc;
                const double* __restrict ai = A + i * ac;
                for (long long k = kk; k < kmax; k++) {
                    const double aik = ai[k];
                    const double* __restrict bk = B + k * bc;
                    for (long long j = jj; j < jmax; j++) ci[j] += aik * bk[j];
                }
            }
        }
    }
    }
    SlArray* out = sl_arr_new((int)(ar > 0 ? ar : 1));
    for (long long i = 0; i < ar; i++) {
        SlArray* row = sl_arr_new((int)(bc > 0 ? bc : 1));
        for (long long j = 0; j < bc; j++) sl_arr_push_dbl(row, C[i * bc + j]);
        sl_arr_push(out, sl_box_arr(row));
    }
    free(A);
    free(B);
    free(C);
    return out;
}

/** 高斯消元 + 部分主元（与 VM 的 matDet 同算法，保证数值行为一致）。 */
static double sl_matDet(SlArray* a) {
    long long n, nc;
    sl_mat_dims(a, "matDet", &n, &nc);
    if (n != nc) sl_mat_fail("matDet() expects a square matrix");
    if (n == 0) return 0.0;
    double* m = (double*)malloc(sizeof(double) * (size_t)(n * n));
    for (long long i = 0; i < n; i++) {
        SlArray* r = sl_mat_row(a, i, "matDet");
        for (long long j = 0; j < n; j++) m[i * n + j] = sl_arr_get_dbl(r, (int)j);
    }
    double det = 1.0;
    for (long long col = 0; col < n; col++) {
        long long pivotRow = -1;
        double maxVal = 0.0;
        for (long long row = col; row < n; row++) {
            double v = m[row * n + col];
            if (v < 0) v = -v;
            if (v > maxVal) { maxVal = v; pivotRow = row; }
        }
        if (maxVal == 0.0) { free(m); return 0.0; }
        if (pivotRow != col) {
            for (long long j = 0; j < n; j++) {
                double t = m[col * n + j];
                m[col * n + j] = m[pivotRow * n + j];
                m[pivotRow * n + j] = t;
            }
            det = -det;
        }
        double pivot = m[col * n + col];
        det *= pivot;
        for (long long row = col + 1; row < n; row++) {
            double factor = m[row * n + col] / pivot;
            for (long long j = col + 1; j < n; j++) m[row * n + j] -= factor * m[col * n + j];
        }
    }
    free(m);
    return det;
}

/* ===================== 类型转换 / 时间 =====================
 * 同样属于"CLC 认识这些内置（照常生成调用），但运行时没实现"。
 */

/**
 * `toInt(s)` —— 注意解释器的语义是 `parseInt(val.value, 10) || 0`，
 * 即**字符串→整数**（不是通用的数值转换）。实测语料里的用法全是传字符串：
 * `toInt("7")`、`toInt(charAt(s, i - 1))`、`toInt(str)`。
 * 非数字前缀返回 0，与 `parseInt(...) || 0` 一致。
 */
static long long sl_toInt(const char* s) {
    if (!s) return 0;
    return (long long)sl_strtoll(s, NULL, 10);
}

/**
 * `timestamp()` —— 解释器语义是 `Date.now()`，即**毫秒**时间戳。
 * 必须给真毫秒精度：语料用它做过期判断（如 `now - cached > 100`），
 * 退回秒级会让这类逻辑整片失效。
 *
 * 用 C11 的 `timespec_get` 而不是 Win32 的 `GetSystemTimeAsFileTime` ——
 * 后者需要 `<windows.h>`，而它在这个位置**还没被包含**（在后面的注册表块里，
 * 且受 `SL_WIN32_REG_DONE` 保护，只按需引入）。自带 TCC 缺 C11 时退回秒级。
 */
static long long sl_timestamp(void) {
#if defined(TIME_UTC)
    struct timespec ts;
    if (timespec_get(&ts, TIME_UTC) == TIME_UTC)
        return (long long)ts.tv_sec * 1000LL + (long long)ts.tv_nsec / 1000000LL;
#endif
    return (long long)time(NULL) * 1000LL;
}

static SlArray* sl_arr_from(SlValue* vals, int count) {
    SlArray* a = (SlArray*)malloc(sizeof(SlArray));
    a->encoding = SL_ENC_MIXED;
    a->data = (SlValue*)malloc(sizeof(SlValue) * (count > 0 ? count : 16));
    /**
     * **容器元素必须 retain**（第四十轮）：`sl_arr_release` 会释放槽位里的
     * ARR/MAP，而这里原来直接拷贝 SlValue —— `[start]` 这类**借用**字面量
     * （start 同时被外层变量持有）在数组释放时把借来对象的引用计数减到 0，
     * 外层再释放一次就是双重释放：堆损坏 0xC0000374
     * （实测 scn_pathfinding 的 `queue = [start]`）。
     */
    for (int i = 0; i < count; i++) a->data[i] = sl_arr_store_value(vals[i]);
    a->len = count;
    a->cap = count > 0 ? count : 16;
    a->refcount = 1;
    return a;
}

static SlArray* sl_arr_from_ints(long long* vals, int count) {
    int min_enc = SL_ENC_U8;
    for (int i = 0; i < count; i++) {
        int needed = sl_val_fits(vals[i]);
        if (needed > min_enc) min_enc = needed;
    }
    SlArray* a = (SlArray*)malloc(sizeof(SlArray));
    a->encoding = min_enc;
    a->cap = count > 0 ? count : 16;
    switch (min_enc) {
        case SL_ENC_U8: a->u8 = (unsigned char*)malloc(a->cap); for (int i = 0; i < count; i++) a->u8[i] = (unsigned char)vals[i]; break;
        case SL_ENC_U16: a->u16 = (unsigned short*)malloc(a->cap * 2); for (int i = 0; i < count; i++) a->u16[i] = (unsigned short)vals[i]; break;
        case SL_ENC_I32: a->i32 = (int*)malloc(a->cap * 4); for (int i = 0; i < count; i++) a->i32[i] = (int)vals[i]; break;
        case SL_ENC_I64: a->i64 = (long long*)malloc(a->cap * 8); for (int i = 0; i < count; i++) a->i64[i] = vals[i]; break;
        default: a->i64 = (long long*)malloc(a->cap * 8); for (int i = 0; i < count; i++) a->i64[i] = vals[i]; a->encoding = SL_ENC_I64; break;
    }
    a->len = count;
    a->refcount = 1;
    return a;
}

static char* sl_strcat(const char* a, const char* b) {
    int la = (int)strlen(a), lb = (int)strlen(b);
    char* r = (char*)malloc(la + lb + 1);
    memcpy(r, a, la);
    memcpy(r + la, b, lb + 1);
    return r;
}

static char* sl_strcat_fr(const char* a, const char* b) {
    int la = (int)strlen(a), lb = (int)strlen(b);
    char* r = (char*)malloc(la + lb + 1);
    memcpy(r, a, la);
    memcpy(r + la, b, lb + 1);
    free((void*)b);
    return r;
}

static char* sl_strcat_fl(const char* a, const char* b) {
    int la = (int)strlen(a), lb = (int)strlen(b);
    char* r = (char*)malloc(la + lb + 1);
    memcpy(r, a, la);
    memcpy(r + la, b, lb + 1);
    free((void*)a);
    return r;
}

static char* sl_strcat3(const char* a, const char* b, const char* c) {
    int la = (int)strlen(a), lb = (int)strlen(b), lc = (int)strlen(c);
    char* r = (char*)malloc(la + lb + lc + 1);
    memcpy(r, a, la);
    memcpy(r + la, b, lb);
    memcpy(r + la + lb, c, lc + 1);
    return r;
}

static char* sl_strcat3_fl(const char* a, const char* b, const char* c) {
    int la = (int)strlen(a), lb = (int)strlen(b), lc = (int)strlen(c);
    char* r = (char*)malloc(la + lb + lc + 1);
    memcpy(r, a, la);
    memcpy(r + la, b, lb);
    memcpy(r + la + lb, c, lc + 1);
    free((void*)a);
    return r;
}

static char* sl_strcat3_fr(const char* a, const char* b, const char* c) {
    int la = (int)strlen(a), lb = (int)strlen(b), lc = (int)strlen(c);
    char* r = (char*)malloc(la + lb + lc + 1);
    memcpy(r, a, la);
    memcpy(r + la, b, lb);
    memcpy(r + la + lb, c, lc + 1);
    free((void*)c);
    return r;
}

typedef struct { char* data; int len; int cap; } SlStrBuf;

static SlStrBuf sl_sb_new(const char* init) {
    int l = (int)strlen(init);
    int c = l * 2 + 32;
    SlStrBuf sb; sb.data = (char*)malloc(c); sb.len = l; sb.cap = c;
    memcpy(sb.data, init, l + 1);
    return sb;
}

static inline void sl_sb_ensure(SlStrBuf* sb, int need) {
    if (need >= sb->cap) {
        sb->cap = need + need / 2 + 32;
        sb->data = (char*)realloc(sb->data, sb->cap);
    }
}

static inline void sl_sb_append(SlStrBuf* sb, const char* b, int blen) {
    if (sb->len + blen + 1 >= sb->cap) {
        sb->cap = (sb->len + blen) * 2 + 32;
        sb->data = (char*)realloc(sb->data, sb->cap);
    }
    memcpy(sb->data + sb->len, b, blen + 1);
    sb->len += blen;
}

static inline void sl_sb_append_c(SlStrBuf* sb, char c) {
    if (sb->len + 2 >= sb->cap) {
        sb->cap = sb->cap * 2 + 32;
        sb->data = (char*)realloc(sb->data, sb->cap);
    }
    sb->data[sb->len++] = c;
    sb->data[sb->len] = '\0';
}

static char* sl_sb_to_str(SlStrBuf* sb) {
    sb->data[sb->len] = '\0';
    return sb->data;
}

static char* sl_strcat_inplace(char* a, const char* b) {
    int la = (int)strlen(a), lb = (int)strlen(b);
    int newLen = la + lb;
    int newCap = newLen + newLen / 2 + 16;
    char* r = (char*)realloc(a, newCap);
    memcpy(r + la, b, lb + 1);
    return r;
}

static char* sl_strcat_inplace_fr(char* a, const char* b) {
    int la = (int)strlen(a), lb = (int)strlen(b);
    int newLen = la + lb;
    int newCap = newLen + newLen / 2 + 16;
    char* r = (char*)realloc(a, newCap);
    memcpy(r + la, b, lb + 1);
    free((void*)b);
    return r;
}

static char* sl_itoa(long long val) {
    char* buf = (char*)malloc(32);
    snprintf(buf, 32, "%lld", val);
    return buf;
}

static char* sl_dtoa(double val) {
    char* buf = (char*)malloc(64);
    sl_format_number(buf, 64, val);
    return buf;
}

/**
 * **把容器里的动态值转成自有的字符串副本**（第七十九轮后续）。
 *
 * 混合数组（`stack` 同时 push 字符串和数字）在 C 侧是 `SlValue[]`，
 * 但静态元素类型只能选一个。按 `char*` 读时直接取 `.sval` 会把 SL_INT
 * 的位当指针（`strdup(<数字>)` → 0xC0000005，scn_decode_string）。
 * 这里按运行时 tag 分派，返回**自有**内存（调用方负责释放）。
 */
static char* sl_val_to_str_owned(SlValue v) {
    if (v.type == SL_STR) return strdup(v.sval ? v.sval : "");
    if (v.type == SL_INT || v.type == SL_BOOL) return sl_itoa(v.ival);
    if (v.type == SL_DBL) return sl_dtoa(v.dval);
    return strdup("");
}

/**
 * 同 `sl_val_to_str_owned`，但**保留 null 语义**：`SL_NULL → NULL`。
 *
 * 用于"可空字符串查找"：`t = mapGet(m k)` 后紧接着 `if t != null`。
 * 若把 SL_NULL 也转成 `strdup("")`，非 NULL 的空串会让判空恒真
 * （实测路径 C 的词法器把每个标识符都当成"关键字 + 空类型"，
 * 解析器死循环打印 `unexpected token`）。
 *
 * 不能直接改 `sl_val_to_str_owned` 本身：排序/比较等运行时内部调用
 * 需要非空字符串才能安全 `strcmp`。
 */
static char* sl_val_to_str_owned_or_null(SlValue v) {
    if (v.type == SL_NULL) return NULL;
    return sl_val_to_str_owned(v);
}

/**
 * `sl_to_str` 的**自有内存**版本：内容与 `sl_to_str` 完全一致，但所有分支
 * 都返回可 `free` 的新内存（数组/映射用 JSON，标量用新分配）。
 *
 * 用于 `char*` 函数**返回**一个动态值：调用方按"自有字符串"契约释放，
 * 所以既不能交出去借用的映射字符串，也不能交出去静态环形缓冲。
 * （`sl_val_to_str_owned` 对数组/映射退化成空串，会改变 JSON 语义。）
 */
static char* sl_to_str_owned(SlValue v) {
    if (v.type == SL_STR) return strdup(v.sval ? v.sval : "");
    if (v.type == SL_NULL) return strdup("null");
    if (v.type == SL_BOOL) return strdup(v.ival ? "true" : "false");
    if (v.type == SL_INT) return sl_itoa(v.ival);
    if (v.type == SL_DBL) return sl_dtoa(v.dval);
    if (v.type == SL_FN || v.type == SL_CLOSURE) return strdup("<function>");
    if (v.type == SL_ARR && v.aval) return sl_json_stringify_arr(v.aval);
    if (v.type == SL_MAP && v.mval) return sl_json_stringify(v.mval);
    return strdup("");
}

/**
 * 把整数当作**映射键**用（计算成员 `m[k]`，k 是整数）。
 *
 * CLC 在"映射 + 整数下标"这条降级路径上会生成 `sl_map_get(obj, sl_str_from_int(k), …)`，
 * 但本运行时**从来没有定义过 `sl_str_from_int`** —— 于是任何用到它的程序都在链接期失败
 * （`undefined reference to 'sl_str_from_int'`）。
 *
 * 实测（TS CLC 编 `tests/seed/scenarios/*.seed`）：15 个文件卡在这个符号上。
 * 返回的是**静态环形缓冲**里的字符串，调用方不得释放（与 `sl_map_get` 的 `const char*` 形参一致）。
 */
static const char* sl_str_from_int(long long v) {
    static char sl_sfi_buf[8][32];
    static int sl_sfi_i = 0;
    char* b = sl_sfi_buf[sl_sfi_i++ & 7];
    snprintf(b, 32, "%lld", v);
    return b;
}

#include <setjmp.h>
static jmp_buf sl_catch_buf[64];
static int sl_catch_depth = 0;
/**
 * 异常值 —— 存**抛出值的字符串形式**。
 *
 * ⚠️ 这里以前是 `long long`，而 `throw "msg"` 会把 `char*` 赋进来，
 * catch 绑定也照抄成 `long long sl_e = sl_exception_val;` ——
 * 于是生成 `assignment to 'long long int' from 'char *'`。
 * 实测这是全语料 build-fail 的**最大单一来源（约 54%）**。
 * 改成 `char*` 后，`throw` 侧负责把值转成字符串（见 cStmt 的 Throw 分支）。
 */
static char* sl_exception_val = NULL;

static SlArray* sl_arr_map(SlArray* arr, long long (*fn)(long long)) {
    SlArray* result = sl_arr_new(arr->len > 0 ? arr->len : 16);
    for (int i = 0; i < arr->len; i++) sl_arr_push_int(result, fn(sl_arr_get_raw(arr, i)));
    return result;
}

static SlArray* sl_arr_filter(SlArray* arr, long long (*fn)(long long)) {
    SlArray* result = sl_arr_new(arr->len > 0 ? arr->len : 16);
    for (int i = 0; i < arr->len; i++) if (fn(sl_arr_get_raw(arr, i))) sl_arr_push(result, sl_arr_getval(arr, i));
    return result;
}

static long long sl_arr_reduce(SlArray* arr, long long (*fn)(long long, long long), long long init) {
    long long acc = init;
    for (int i = 0; i < arr->len; i++) acc = fn(acc, sl_arr_get_raw(arr, i));
    return acc;
}

static long long sl_min(long long a, long long b) { return a < b ? a : b; }
static long long sl_max(long long a, long long b) { return a > b ? a : b; }
static long long sl_clamp(long long v, long long lo, long long hi) { return v < lo ? lo : (v > hi ? hi : v); }

static long long sl_arr_pop(SlArray* a) {
    if (a->len <= 0) return 0;
    return sl_arr_get_raw(a, --a->len);
}

static long long sl_arr_shift(SlArray* a) {
    if (a->len <= 0) return 0;
    long long val = sl_arr_get_raw(a, 0);
    if (a->encoding == SL_ENC_MIXED) {
        /* 装箱数组整体搬运，别用 set_int（会把元素类型压成 SL_INT）。 */
        for (int i = 1; i < a->len; i++) a->data[i - 1] = a->data[i];
        a->len--;
        return val;
    }
    for (int i = 1; i < a->len; i++) sl_arr_set_int(a, i - 1, sl_arr_get_raw(a, i));
    a->len--;
    return val;
}

/**
 * `reverse` / `shift` 对**装箱数组**必须整体搬运 `SlValue`。
 *
 * 走 `sl_arr_get_raw` + `sl_arr_set_int` 的组合会把元素**改写成 SL_INT**
 * （只保留指针/数值的位），字符串元素随后按 `.sval` 读就是野指针 ——
 * 实测 `chars = split(s "")  reversed = reverse(chars)  join(reversed "")`
 * 直接 0xC0000005（`scn_string_advanced`）。
 */
static SlArray* sl_arr_reverse(SlArray* a) {
    if (a->encoding == SL_ENC_MIXED) {
        for (int i = 0; i < a->len / 2; i++) {
            SlValue t = a->data[i];
            a->data[i] = a->data[a->len - 1 - i];
            a->data[a->len - 1 - i] = t;
        }
        return sl_arr_retain(a);
    }
    for (int i = 0; i < a->len / 2; i++) {
        long long tmp = sl_arr_get_raw(a, i);
        sl_arr_set_int(a, i, sl_arr_get_raw(a, a->len - 1 - i));
        sl_arr_set_int(a, a->len - 1 - i, tmp);
    }
    return sl_arr_retain(a);
}

static int sl_arr_cmp(const void* a, const void* b) {
    /* 修复（NOTES.md 坑 1.8）：旧实现 sl_to_int(*(SlValue*)) 对字符串是
     * 指针转整数比较（甚至同串不同址），字符串 sort 乱序且相等判断失效。
     * 现在：字符串 strcmp 字典序；数字按数值；跨类型按类型 tag 排序保持确定性。 */
    const SlValue* va = (const SlValue*)a;
    const SlValue* vb = (const SlValue*)b;
    if (va->type != vb->type) return (int)va->type - (int)vb->type;
    if (va->type == SL_STR) return strcmp(va->sval ? va->sval : "", vb->sval ? vb->sval : "");
    {
        long long ia = sl_to_int(*va), ib = sl_to_int(*vb);
        return (ia > ib) - (ia < ib);
    }
}

static int sl_u8_cmp(const void* a, const void* b) { return (int)(*(const unsigned char*)a) - (int)(*(const unsigned char*)b); }
static int sl_u16_cmp(const void* a, const void* b) { return (int)(*(const unsigned short*)a) - (int)(*(const unsigned short*)b); }
static int sl_i32_cmp(const void* a, const void* b) { int va = *(const int*)a, vb = *(const int*)b; return (va > vb) - (va < vb); }
static int sl_int_cmp(const void* a, const void* b) { long long va = *(const long long*)a, vb = *(const long long*)b; return (va > vb) - (va < vb); }
static int sl_dbl_cmp(const void* a, const void* b) { double va = *(const double*)a, vb = *(const double*)b; return (va > vb) - (va < vb); }

static SlArray* sl_arr_sort(SlArray* a) {
    switch (a->encoding) {
        case SL_ENC_U8: qsort(a->u8, a->len, 1, sl_u8_cmp); break;
        case SL_ENC_U16: qsort(a->u16, a->len, 2, sl_u16_cmp); break;
        case SL_ENC_I32: qsort(a->i32, a->len, 4, sl_i32_cmp); break;
        case SL_ENC_I64: qsort(a->i64, a->len, 8, sl_int_cmp); break;
        case SL_ENC_F64: qsort(a->f64, a->len, 8, sl_dbl_cmp); break;
        case SL_ENC_MIXED: qsort(a->data, a->len, sizeof(SlValue), sl_arr_cmp); break;
    }
    return sl_arr_retain(a);
}

static long long sl_arr_indexOf(SlArray* a, long long val) {
    for (int i = 0; i < a->len; i++) if (sl_arr_get_raw(a, i) == val) return (long long)i;
    return -1;
}

static long long sl_arr_includes(SlArray* a, long long val) {
    for (int i = 0; i < a->len; i++) if (sl_arr_get_raw(a, i) == val) return 1;
    return 0;
}

/*
 * 按 SlValue 比较的 includes：字符串元素此前被 codegen 装箱成 SlValue 再按
 * long long 位比较，指针当然对不上（clc_cli_full 里 9 条类型错 + 运行期恒 false）。
 * 这里按元素实际类型比：字符串 strcmp，浮点按数值，其余按位模式。
 */
static long long sl_arr_includes_val(SlArray* a, SlValue val) {
    for (int i = 0; i < a->len; i++) {
        SlValue e = sl_arr_getval(a, i);
        if (e.type == SL_STR && val.type == SL_STR) {
            const char* x = e.sval ? e.sval : "";
            const char* y = val.sval ? val.sval : "";
            if (strcmp(x, y) == 0) return 1;
        } else if (e.type == SL_DBL || val.type == SL_DBL) {
            double x = (e.type == SL_DBL) ? e.dval : (double)e.ival;
            double y = (val.type == SL_DBL) ? val.dval : (double)val.ival;
            if (x == y) return 1;
        } else if (e.ival == val.ival && e.type == val.type) {
            return 1;
        }
    }
    return 0;
}

/**
 * 按 SlValue 比较的 `indexOf`（与 includes_val 同一比较规则）。
 *
 * `sl_arr_indexOf` 按 `sl_arr_get_raw` 的位模式比较：字符串元素比较的是
 * "指针是否同一个"，而字面量与数组里 strdup 出来的副本必然不同 →
 * `indexOf(strings, "A")` 恒为 -1（实测 scn_topological_sort）。
 */
static long long sl_arr_indexOf_val(SlArray* a, SlValue val) {
    for (int i = 0; i < a->len; i++) {
        SlValue e = sl_arr_getval(a, i);
        if (e.type == SL_STR && val.type == SL_STR) {
            const char* x = e.sval ? e.sval : "";
            const char* y = val.sval ? val.sval : "";
            if (strcmp(x, y) == 0) return (long long)i;
        } else if (e.type == SL_DBL || val.type == SL_DBL) {
            double x = (e.type == SL_DBL) ? e.dval : (double)e.ival;
            double y = (val.type == SL_DBL) ? val.dval : (double)val.ival;
            if (x == y) return (long long)i;
        } else if (e.ival == val.ival && e.type == val.type) {
            return (long long)i;
        }
    }
    return -1;
}

static char* sl_arr_join(SlArray* a, const char* sep) {
    if (a->len == 0) { char* r = (char*)malloc(1); r[0] = '\0'; return r; }
    int seplen = (int)strlen(sep);
    /* 两遍法：先精确计算总长度再分配。旧实现按「每元素 256 字节」拍脑袋
     * （total = 256*len + ...），join 长字符串（如把大块文本作为元素）会
     * 缓冲区写越界 → 段错误。数字侧上限：DBL_MAX 的 %f 展开约 322 字符，
     * 留 340 兜底。修复记录：AI模型测试实验 notes/NOTES.md 坑 1.4。 */
    long long total = 1;
    for (int i = 0; i < a->len; i++) {
        if (i > 0) total += seplen;
        SlValue v = sl_arr_getval(a, i);
        if (v.type == SL_STR) total += (long long)strlen(v.sval);
        else if (v.type == SL_DBL) total += 340;
        else total += 24;
    }
    char* r = (char*)malloc((size_t)total);
    if (!r) { char* e = (char*)malloc(1); e[0] = '\0'; return e; }
    long long pos = 0;
    for (int i = 0; i < a->len; i++) {
        if (i > 0) { memcpy(r + pos, sep, (size_t)seplen); pos += seplen; }
        SlValue v = sl_arr_getval(a, i);
        if (v.type == SL_STR) {
            long long l = (long long)strlen(v.sval);
            memcpy(r + pos, v.sval, (size_t)l);
            pos += l;
        } else if (v.type == SL_DBL) {
            char nb[64];
            sl_format_number(nb, sizeof nb, v.dval);
            pos += snprintf(r + pos, (size_t)(total - pos), "%s", nb);
        } else {
            pos += snprintf(r + pos, (size_t)(total - pos), "%lld", sl_arr_get(a, i));
        }
    }
    r[pos] = '\0';
    return r;
}

static SlArray* sl_arr_range(long long a, long long b, long long step) {
    long long start, end, s;
    if (b == 0 && step == 0) { start = 0; end = a; s = 1; }
    else if (step == 0) { start = a; end = b; s = 1; }
    else { start = a; end = b; s = step; }
    if (s == 0) s = 1;
    int count = 0;
    if (s > 0) { for (long long i = start; i < end; i += s) count++; }
    else { for (long long i = start; i > end; i += s) count++; }
    SlArray* arr = sl_arr_new(count > 0 ? count : 16);
    if (s > 0) { for (long long i = start; i < end; i += s) sl_arr_push_int(arr, i); }
    else { for (long long i = start; i > end; i += s) sl_arr_push_int(arr, i); }
    return arr;
}

/**
 * `slice(a, s, end)` / `fill(v, s, end)` 里 **end 被省略** 时的哨兵。
 *
 * 以前用 `0` 兼作"省略"，导致 `e <= 0` 一律当成"从尾部数"：
 * 而 `end == 0` 在 VM（`Array#slice(0, 0)`）里是**空区间**。
 * 于是 `stack = slice(stack 0 len(stack) - 1)` 在栈剩 1 个元素时
 * （end 恰为 0）返回**整个数组**而非空 —— 单调栈的 while 永不收敛
 * （scn_monotonic_stack 无限循环）。
 */
#define SL_ARG_OMIT (-9223372036854775807LL - 1)

static SlArray* sl_arr_slice(SlArray* a, long long start, long long end) {
    int s = (int)start;
    int e = end == SL_ARG_OMIT ? a->len : (int)end;
    if (s < 0) s = a->len + s;
    if (e < 0) e = a->len + e;
    if (s < 0) s = 0;
    if (e > a->len) e = a->len;
    if (s >= e) return sl_arr_new(16);
    SlArray* r = sl_arr_new(e - s);
    for (int i = s; i < e; i++) {
        /* 字符串没有引用计数：复制 SlValue 时必须 strdup，否则两个数组各自 free 同一块内存。 */
        SlValue cv = sl_arr_getval(a, i);
        if (cv.type == SL_STR && cv.sval) cv.sval = strdup(cv.sval);
        sl_arr_push(r, cv);
    }
    return r;
}

static SlArray* sl_arr_concat(SlArray* a, SlArray* b) {
    SlArray* r = sl_arr_new(a->len + b->len);
    for (int i = 0; i < a->len; i++) {
        SlValue cv = sl_arr_getval(a, i);
        if (cv.type == SL_STR && cv.sval) cv.sval = strdup(cv.sval);
        sl_arr_push(r, cv);
    }
    for (int i = 0; i < b->len; i++) {
        SlValue cv = sl_arr_getval(b, i);
        if (cv.type == SL_STR && cv.sval) cv.sval = strdup(cv.sval);
        sl_arr_push(r, cv);
    }
    return r;
}

static SlArray* sl_arr_unique(SlArray* a) {
    SlArray* r = sl_arr_new(a->len > 0 ? a->len : 16);
    for (int i = 0; i < a->len; i++) {
        int found = 0;
        long long vi = sl_arr_get_raw(a, i);
        for (int j = 0; j < r->len; j++) { if (sl_arr_get_raw(r, j) == vi) { found = 1; break; } }
        if (!found) sl_arr_push(r, sl_arr_getval(a, i));
    }
    return r;
}

static long long sl_arr_find(SlArray* a, long long (*fn)(long long)) {
    for (int i = 0; i < a->len; i++) if (fn(sl_arr_get_raw(a, i))) return sl_arr_get_raw(a, i);
    return 0;
}

static long long sl_arr_findIndex(SlArray* a, long long (*fn)(long long)) {
    for (int i = 0; i < a->len; i++) if (fn(sl_arr_get_raw(a, i))) return (long long)i;
    return -1;
}

static long long sl_arr_every(SlArray* a, long long (*fn)(long long)) {
    for (int i = 0; i < a->len; i++) if (!fn(sl_arr_get_raw(a, i))) return 0;
    return 1;
}

static long long sl_arr_some(SlArray* a, long long (*fn)(long long)) {
    for (int i = 0; i < a->len; i++) if (fn(sl_arr_get_raw(a, i))) return 1;
    return 0;
}

static void sl_arr_forEach(SlArray* a, long long (*fn)(long long)) {
    for (int i = 0; i < a->len; i++) fn(sl_arr_get_raw(a, i));
}

static SlArray* sl_arr_flat(SlArray* a) {
    if (a->encoding != SL_ENC_MIXED) return sl_arr_slice(a, 0, SL_ARG_OMIT);
    SlArray* result = sl_arr_new(a->len > 0 ? a->len : 16);
    for (int i = 0; i < a->len; i++) {
        SlValue val = sl_arr_getval(a, i);
        if (val.type == SL_ARR && val.aval != NULL) {
            SlArray* inner = val.aval;
            for (int j = 0; j < inner->len; j++) sl_arr_push(result, sl_arr_getval(inner, j));
        } else {
            sl_arr_push(result, val);
        }
    }
    return result;
}

static SlArray* sl_arr_fill(SlArray* a, SlValue val, long long start, long long end) {
    int s = (int)start;
    int e = end == SL_ARG_OMIT ? a->len : (int)end;
    if (s < 0) s = a->len + s;
    if (e < 0) e = a->len + e;
    if (s < 0) s = 0;
    if (e > a->len) e = a->len;
    if (val.type == SL_INT) {
        for (int i = s; i < e; i++) sl_arr_set_int(a, i, val.ival);
    } else {
        if (a->encoding != SL_ENC_MIXED) sl_arr_upgrade(a, SL_ENC_MIXED);
        for (int i = s; i < e; i++) sl_arr_set(a, i, val);
    }
    return sl_arr_retain(a);
}

static long long sl_arr_sum(SlArray* a) {
    if (a->encoding == SL_ENC_F64) {
        double s = 0;
        for (int i = 0; i < a->len; i++) s += a->f64[i];
        return (long long)s;
    }
    long long s = 0;
    for (int i = 0; i < a->len; i++) s += sl_arr_get(a, i);
    return s;
}
static double sl_arr_avg(SlArray* a) {
    if (a->len == 0) return 0.0;
    if (a->encoding == SL_ENC_F64) {
        double s = 0;
        for (int i = 0; i < a->len; i++) s += a->f64[i];
        return s / a->len;
    }
    long long s = 0;
    for (int i = 0; i < a->len; i++) s += sl_arr_get(a, i);
    return (double)s / a->len;
}

static void sl_arr_unshift(SlArray* a, SlValue val) {
    if (val.type == SL_INT) {
        sl_arr_push_int(a, 0);
        for (int i = a->len - 1; i > 0; i--) sl_arr_set_int(a, i, sl_arr_get(a, i - 1));
        sl_arr_set_int(a, 0, val.ival);
    } else {
        if (a->encoding != SL_ENC_MIXED) sl_arr_upgrade(a, SL_ENC_MIXED);
        sl_arr_grow(a);
        for (int i = a->len; i > 0; i--) a->data[i] = a->data[i-1];
        a->data[0] = val;
        a->len++;
    }
}

static long long sl_arr_lastIndexOf(SlArray* a, long long val) {
    for (int i = a->len - 1; i >= 0; i--) if (sl_arr_get_raw(a, i) == val) return (long long)i;
    return -1;
}

static void sl_sleep(long long ms) {
#ifdef _WIN32
    __declspec(dllimport) void __stdcall Sleep(unsigned long);
    Sleep((unsigned long)ms);
#else
    // <unistd.h> 已在文件顶部引入；此处**不能**再 include（见顶部说明）。
    usleep((useconds_t)ms * 1000);
#endif
}

static long long sl_toBool(long long v) { return v != 0 ? 1 : 0; }

/**
 * 字符串真值（解释器语义：`""` 为假；NULL 也按假处理）。
 * `if ""` 在 C 里是**非空指针**，恒真——必须走这个函数才与解释器一致。
 */
static long long sl_str_truthy(const char* s) { return (s && s[0] != '\0') ? 1 : 0; }


static char* sl_readFile(const char* path) {
    FILE* f = fopen(path, "rb");
    if (!f) return strdup("");
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    char* buf = (char*)malloc(sz + 1);
    fread(buf, 1, sz, f);
    buf[sz] = '\0';
    fclose(f);
    return buf;
}

/**
 * **读 float32 二进制（小端）→ double 数组**（2026-11-27）。
 *
 * 数据管线刚需：`readFile` 返回 `char*`，遇到字节 0 就截断，读不了二进制。
 * 数据集（MNIST 等）统一存成紧凑的 `.f32`，这里一次性读进来，元素按
 * `double` 存放，后续即可直接喂给 `gpuTensorFrom` 或用下标遍历。
 */
static SlArray* sl_read_f32(const char* path) {
    FILE* f = fopen(path, "rb");
    if (!f) return sl_arr_new_i32(4);
    fseek(f, 0, SEEK_END);
    long bytes = ftell(f);
    fseek(f, 0, SEEK_SET);
    int n = (int)(bytes / 4);
    SlArray* a = sl_arr_new_i32(n > 4 ? n : 4);
    if (n <= 0) { fclose(f); return a; }
    float* tmp = (float*)malloc((size_t)n * sizeof(float));
    if (!tmp) { fclose(f); return a; }
    size_t got = fread(tmp, sizeof(float), (size_t)n, f);
    fclose(f);
    a->len = (int)got;
    sl_arr_upgrade(a, SL_ENC_F64);
    for (int i = 0; i < (int)got; i++) a->f64[i] = (double)tmp[i];
    free(tmp);
    return a;
}

static long long sl_writeFile(const char* path, const char* content) {
    /* 修复（NOTES.md 坑 1.9）：文本模式 "w" 在 Windows 把 \n 转成 \r\n，
     * 写出的"文本"实际是 CRLF——下游 tokenize 会把 \r 当成字符。
     * 改二进制模式 "wb"：writeFile 写的就是字节串，跨平台一致。 */
    FILE* f = fopen(path, "wb");
    if (!f) return 0;
    fputs(content, f);
    fclose(f);
    return 1;
}

static long long sl_fileExists(const char* path) {
    struct stat st;
    return stat(path, &st) == 0 ? 1 : 0;
}

static long long sl_mkdir(const char* path) {
#ifdef _WIN32
    return _mkdir(path) == 0 ? 1 : 0;
#else
    return mkdir(path, 0755) == 0 ? 1 : 0;
#endif
}

static long long sl_remove(const char* path) {
    return remove(path) == 0 ? 1 : 0;
}

#ifdef _WIN32
#include <io.h>
#include <sys/stat.h>
#include <direct.h>
#include <time.h>
static SlArray* sl_listDir(const char* path) {
    SlArray* result = sl_arr_new(16);
    char pattern[512];
    snprintf(pattern, sizeof(pattern), "%s\\\\*", path);
    intptr_t hFile;
    struct _finddata_t fileinfo;
    hFile = _findfirst(pattern, &fileinfo);
    if (hFile == -1) return result;
    do {
        if (strcmp(fileinfo.name, ".") != 0 && strcmp(fileinfo.name, "..") != 0) {
            char* name = strdup(fileinfo.name);
            sl_arr_push(result, sl_str(name));
        }
    } while (_findnext(hFile, &fileinfo) == 0);
    _findclose(hFile);
    return result;
}
#else
#include <dirent.h>
static SlArray* sl_listDir(const char* path) {
    SlArray* result = sl_arr_new(16);
    DIR* d = opendir(path);
    if (!d) return result;
    struct dirent* entry;
    while ((entry = readdir(d)) != NULL) {
        if (strcmp(entry->d_name, ".") != 0 && strcmp(entry->d_name, "..") != 0) {
            char* name = strdup(entry->d_name);
            sl_arr_push(result, sl_str(name));
        }
    }
    closedir(d);
    return result;
}
#endif

/*
 * ---- Win32 注册表 / 进程启动 ----
 *
 * 让 SeedLang 程序能走通「枚举已安装程序 → 读取卸载命令 → 启动卸载 → 清理残留」这条链路。
 * 仅 Windows 生效；需要链接 advapi32（注册表）与 shell32（ShellExecute）。
 *
 * root 接受短名 HKLM / HKCU / HKCR / HKU / HKCC，也接受完整 HKEY_* 名。
 * 所有函数都**不抛错**：失败返回空数组 / NULL / 0，调用方自行判断。
 */
#ifdef _WIN32
#ifndef SL_WIN32_REG_DONE
#define SL_WIN32_REG_DONE

/* ---- 可选 OpenBLAS（cblas_dgemm）----
 * 顺序：SEED_BLAS_DLL 环境变量 → PATH 里的裸名 → Python/scipy 自带的
 * libscipy_openblas-*.dll。找不到就返回 0，matmulFast 回落到分块实现。
 *
 * ⚠️ 符号名与 ABI 必须**成对**确定，不能按文件名猜：
 *   - 系统 / 自编译 OpenBLAS（LP64）：`cblas_dgemm`，int 维度；
 *   - scipy wheel 的 LP64 构建：`scipy_cblas_dgemm`（有 `scipy_` 前缀）；
 *   - scipy/numpy wheel 的 ILP64 构建：`scipy_cblas_dgemm64_`，64 位维度。
 * 早先的实现只 `GetProcAddress("cblas_dgemm")`，在 scipy wheel 上恒为 NULL，
 * 于是 matmulFast 一直静默走分块回退；同时用 `strstr(文件名,"64")` 判 ILP64，
 * 而 scipy 的 LP64 文件名里带哈希（本例恰以 "64" 开头），会误判 ABI。
 *
 * `SEED_BLAS_ABI=lp64|ilp64` 可强制 ABI，用于文件名 / 符号无法区分 ILP64 的
 * 自定义构建（INTERFACE64=1 的 OpenBLAS 仍导出 `cblas_dgemm`）。
 */
#include <windows.h>
typedef void (*cblas_dgemm_fn)(int, int, int, int, int, int, double,
                               const double*, int, const double*, int,
                               double, double*, int);
typedef void (*cblas_dgemm_ilp_fn)(int, int, int, long long, long long, long long, double,
                                   const double*, long long, const double*, long long,
                                   double, double*, long long);
static struct {
    int tried;
    int ok;
    int ilp;
    HMODULE dll;
    void* sym;
} sl_blas;

/** 在已加载的 DLL 里按「符号 → ABI」候选表找 cblas_dgemm。 */
static void sl_blas_resolve(HMODULE h) {
    static const char* lp64_names[2] = { "cblas_dgemm", "scipy_cblas_dgemm" };
    static const char* ilp_names[2] = { "cblas_dgemm64_", "scipy_cblas_dgemm64_" };
    const char* abi = getenv("SEED_BLAS_ABI");
    if (abi && abi[0]) {
        /* 显式指定 ABI：先找该 ABI 的专名，再按同一 ABI 解释同名符号
           （INTERFACE64=1 的自编译 OpenBLAS 仍导出 `cblas_dgemm`，只是维度是 64 位）。 */
        int want_ilp = strstr(abi, "64") != NULL;
        const char** order[2];
        order[0] = want_ilp ? ilp_names : lp64_names;
        order[1] = want_ilp ? lp64_names : ilp_names;
        for (int g = 0; g < 2; g++) {
            for (int i = 0; i < 2; i++) {
                void* p = (void*)GetProcAddress(h, order[g][i]);
                if (p) { sl_blas.sym = p; sl_blas.ilp = want_ilp; sl_blas.ok = 1; return; }
            }
        }
        return;
    }
    for (int i = 0; i < 2; i++) {
        void* p = (void*)GetProcAddress(h, lp64_names[i]);
        if (p) { sl_blas.sym = p; sl_blas.ilp = 0; sl_blas.ok = 1; return; }
    }
    /* 没强制 ABI 时，若只有 ILP64 符号就用它（例如只装了 numpy 的 ILP64 库）。 */
    for (int i = 0; i < 2; i++) {
        void* p = (void*)GetProcAddress(h, ilp_names[i]);
        if (p) { sl_blas.sym = p; sl_blas.ilp = 1; sl_blas.ok = 1; return; }
    }
}

/**
 * 按「最后一段含通配符」的模式加载一个 DLL。
 *
 * ⚠️ `FindFirstFileA` **只在路径的最后一段支持通配符**：`...\Python*\Lib\...`
 * 这种中间目录带 `*` 的模式永远匹配不到（旧实现就栽在这里，自动发现恒失败，
 * 只有显式 `SEED_BLAS_DLL` 才真正用上 BLAS）。
 */
static HMODULE sl_blas_try_load(const char* pattern) {
    WIN32_FIND_DATAA fd;
    HANDLE f = FindFirstFileA(pattern, &fd);
    if (f == INVALID_HANDLE_VALUE) return NULL;
    FindClose(f);
    char dir[1024];
    snprintf(dir, sizeof(dir), "%s", pattern);
    char* slash = strrchr(dir, '\\');
    if (!slash) return NULL;
    *slash = '\0';
    char full[1024];
    snprintf(full, sizeof(full), "%s\\%s", dir, fd.cFileName);
    HMODULE h = LoadLibraryExA(full, NULL, 0x00000008);
    if (!h) h = LoadLibraryA(full);
    return h;
}

static HMODULE sl_blas_find_scipy(void) {
    /* 每个 base 下枚举 Python* 版本目录，再试三种 wheel 布局。 */
    char local[512];
    const char* bases[3];
    char pfiles[512];
    int nb = 0;
    DWORD n = GetEnvironmentVariableA("LOCALAPPDATA", local, (DWORD)sizeof(local));
    if (n > 0 && n < sizeof(local)) {
        static char b0[600];
        snprintf(b0, sizeof(b0), "%s\\Programs\\Python", local);
        bases[nb++] = b0;
    }
    const char* pf = getenv("ProgramFiles");
    if (pf && pf[0]) {
        snprintf(pfiles, sizeof(pfiles), "%s", pf);
        bases[nb++] = pfiles;
    }
    bases[nb++] = "C:";
    static const char* rel[4] = { "\\Python*\\Lib\\site-packages\\scipy.libs\\libscipy_openblas-*.dll",
                                  "\\Python*\\Lib\\site-packages\\scipy.libs\\libscipy_openblas64_*.dll",
                                  "\\Python*\\Lib\\site-packages\\numpy.libs\\libscipy_openblas64_*.dll",
                                  "\\Python*\\Lib\\site-packages\\numpy.libs\\libopenblas*.dll" };
    static const char* rel_local[4] = { "\\Lib\\site-packages\\scipy.libs\\libscipy_openblas-*.dll",
                                        "\\Lib\\site-packages\\scipy.libs\\libscipy_openblas64_*.dll",
                                        "\\Lib\\site-packages\\numpy.libs\\libscipy_openblas64_*.dll",
                                        "\\Lib\\site-packages\\numpy.libs\\libopenblas*.dll" };
    for (int bi = 0; bi < nb; bi++) {
        /* 先枚举该 base 下的 Python* 目录 */
        char pat[768];
        snprintf(pat, sizeof(pat), "%s\\Python*", bases[bi]);
        WIN32_FIND_DATAA fd;
        HANDLE f = FindFirstFileA(pat, &fd);
        char patdir[768];
        snprintf(patdir, sizeof(patdir), "%s", pat);
        char* slash = strrchr(patdir, '\\');
        if (slash) *slash = '\0';
        if (f != INVALID_HANDLE_VALUE) {
            do {
                if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
                char pydir[1024];
                snprintf(pydir, sizeof(pydir), "%s\\%s", patdir, fd.cFileName);
                for (int ri = 0; ri < 4; ri++) {
                    char p2[1200];
                    snprintf(p2, sizeof(p2), "%s%s", pydir, rel_local[ri]);
                    HMODULE h = sl_blas_try_load(p2);
                    if (h) { FindClose(f); return h; }
                }
            } while (FindNextFileA(f, &fd));
            FindClose(f);
        }
        /* base 本身就是 Python 安装根（例如 C:\Python313） */
        char pat2[768];
        snprintf(pat2, sizeof(pat2), "%s", bases[bi]);
        for (int ri = 0; ri < 4; ri++) {
            char p2[1200];
            snprintf(p2, sizeof(p2), "%s%s", pat2, rel[ri]);
            HMODULE h = sl_blas_try_load(p2);
            if (h) return h;
        }
    }
    return NULL;
}

static int sl_blas_dgemm_rowmajor(int M, int N, int K,
                                  const double* A, const double* B, double* C) {
    if (!sl_blas.tried) {
        sl_blas.tried = 1;
        const char* env = getenv("SEED_BLAS_DLL");
        if (env && env[0]) {
            sl_blas.dll = LoadLibraryExA(env, NULL, 0x00000008); /* ALTERED_SEARCH_PATH */
            if (!sl_blas.dll) sl_blas.dll = LoadLibraryA(env);
        }
        if (!sl_blas.dll) sl_blas.dll = LoadLibraryA("libopenblas.dll");
        if (!sl_blas.dll) sl_blas.dll = LoadLibraryA("openblas.dll");
        if (!sl_blas.dll) sl_blas.dll = sl_blas_find_scipy();
        if (sl_blas.dll) sl_blas_resolve(sl_blas.dll);
    }
    if (!sl_blas.ok) return 0;
    if (getenv("SEED_BLAS_TRACE"))
        fprintf(stderr, "[blas] %s %dx%dx%d\n", sl_blas.ilp ? "ilp64" : "lp64", M, N, K);
    /* CBLAS_ORDER_ROW_MAJOR=101, CBLAS_OP_N=111 */
    if (sl_blas.ilp) {
        ((cblas_dgemm_ilp_fn)sl_blas.sym)(101, 111, 111, (long long)M, (long long)N, (long long)K,
                        1.0, A, (long long)K, B, (long long)N, 0.0, C, (long long)N);
    } else {
        ((cblas_dgemm_fn)sl_blas.sym)(101, 111, 111, M, N, K, 1.0, A, K, B, N, 0.0, C, N);
    }
    return 1;
}

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
/*
 * ⚠️ 不要 `#include <shellapi.h>` —— 仓库自带的 TinyCC 没有这个头文件
 * （实测 `include file 'shellapi.h' not found`），会把 tcc 这条回退路径整个打断。
 * 与 sl_win32_rt.c 处理 MultiByteToWideChar 同一手法：只前置声明用到的那一个 API。
 */
HINSTANCE WINAPI ShellExecuteA(HWND hwnd, LPCSTR lpOperation, LPCSTR lpFile,
                               LPCSTR lpParameters, LPCSTR lpDirectory, INT nShowCmd);

static HKEY sl_win32_reg_root_of(const char* root) {
    if (!root) return HKEY_LOCAL_MACHINE;
    if (strcmp(root, "HKCU") == 0 || strcmp(root, "HKEY_CURRENT_USER") == 0) return HKEY_CURRENT_USER;
    if (strcmp(root, "HKCR") == 0 || strcmp(root, "HKEY_CLASSES_ROOT") == 0) return HKEY_CLASSES_ROOT;
    if (strcmp(root, "HKU") == 0 || strcmp(root, "HKEY_USERS") == 0) return HKEY_USERS;
    if (strcmp(root, "HKCC") == 0 || strcmp(root, "HKEY_CURRENT_CONFIG") == 0) return HKEY_CURRENT_CONFIG;
    return HKEY_LOCAL_MACHINE;
}

/* 自带 TCC 的 win32 头可能缺这两个声明，显式前置声明（与 sl_win32_rt.c 同一手法）。 */
int WINAPI MultiByteToWideChar(UINT CodePage, DWORD dwFlags, LPCCH lpMultiByteStr, int cbMultiByte,
                               LPWSTR lpWideCharStr, int cchWideChar);
int WINAPI WideCharToMultiByte(UINT CodePage, DWORD dwFlags, LPCWSTR lpWideCharStr, int cchWideChar,
                               LPSTR lpMultiByteStr, int cbMultiByte, LPCCH lpDefaultChar, LPBOOL lpUsedDefaultChar);
#ifndef CP_UTF8
#define CP_UTF8 65001
#endif

/** UTF-8 → UTF-16（调用方 free）。失败返回 NULL。 */
static wchar_t* sl_win32_utf8_to_wide(const char* s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t* out = (wchar_t*)malloc((size_t)n * sizeof(wchar_t));
    if (!out) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, out, n);
    return out;
}

/** UTF-16 → UTF-8（调用方 free）。失败返回 NULL。 */
static char* sl_win32_utf8_from_wide(const wchar_t* w) {
    if (!w) return NULL;
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (n <= 0) return NULL;
    char* out = (char*)malloc((size_t)n);
    if (!out) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, out, n, NULL, NULL);
    return out;
}

/**
 * 子键个数。**与 sl_win32_reg_subkey_at 配对使用**：不返回数组，
 * 从而绕开「数组元素类型推断」这条容易出错的路径（见 BUILTIN_ARRAY_ELEM_TYPES 的注释）。
 */
static long long sl_win32_reg_subkey_count(const char* root, const char* path) {
    HKEY hk = NULL;
    if (RegOpenKeyExA(sl_win32_reg_root_of(root), path, 0, KEY_READ, &hk) != ERROR_SUCCESS) return 0LL;
    DWORD idx = 0, cnt = 0;
    char name[512];
    for (;;) {
        DWORD nlen = (DWORD)sizeof(name) - 1;
        if (RegEnumKeyExA(hk, idx, name, &nlen, NULL, NULL, NULL, NULL) != ERROR_SUCCESS) break;
        idx++; cnt++;
    }
    RegCloseKey(hk);
    return (long long)cnt;
}

/** 第 i 个子键名（i 从 0 起）；越界或失败返回 NULL。UTF-8 编码。 */
static char* sl_win32_reg_subkey_at(const char* root, const char* path, long long i) {
    if (i < 0) return NULL;
    HKEY hk = NULL;
    if (RegOpenKeyExA(sl_win32_reg_root_of(root), path, 0, KEY_READ, &hk) != ERROR_SUCCESS) return NULL;
    /* 用 W 版枚举 + 转 UTF-8：中文/日文程序名用 A 版会变乱码。 */
    wchar_t wname[512];
    DWORD nlen = (DWORD)(sizeof(wname) / sizeof(wname[0])) - 1;
    LONG rc = RegEnumKeyExW(hk, (DWORD)i, wname, &nlen, NULL, NULL, NULL, NULL);
    RegCloseKey(hk);
    if (rc != ERROR_SUCCESS) return NULL;
    wname[nlen] = L'\0';
    return sl_win32_utf8_from_wide(wname);
}

/** 读取 `root\\path` 下 `name` 的字符串值；不存在或类型不是字符串时返回 NULL。UTF-8 编码。 */
static char* sl_win32_reg_get_string(const char* root, const char* path, const char* name) {
    HKEY hk = NULL;
    if (RegOpenKeyExA(sl_win32_reg_root_of(root), path, 0, KEY_READ, &hk) != ERROR_SUCCESS) return NULL;
    /* W 版取值：DisplayName 里中文/日文很常见，A 版会乱码。 */
    wchar_t* wname = sl_win32_utf8_to_wide(name);
    wchar_t wbuf[4096];
    DWORD blen = (DWORD)sizeof(wbuf);
    DWORD type = 0;
    LONG rc = RegQueryValueExW(hk, wname, NULL, &type, (LPBYTE)wbuf, &blen);
    free(wname);
    RegCloseKey(hk);
    if (rc != ERROR_SUCCESS) return NULL;
    if (type != REG_SZ && type != REG_EXPAND_SZ) return NULL;
    if (blen >= sizeof(wbuf)) blen = (DWORD)sizeof(wbuf) - sizeof(wchar_t);
    wbuf[blen / sizeof(wchar_t)] = L'\0';
    return sl_win32_utf8_from_wide(wbuf);
}

/** 删除子键 `root\\path`（连同其下的值）。返回 1 成功 / 0 失败。 */
static long long sl_win32_reg_delete_key(const char* root, const char* path) {
    return RegDeleteKeyA(sl_win32_reg_root_of(root), path) == ERROR_SUCCESS ? 1LL : 0LL;
}

/** 删除 `root\\path` 下的单个值 `name`。返回 1 成功 / 0 失败。 */
static long long sl_win32_reg_delete_value(const char* root, const char* path, const char* name) {
    HKEY hk = NULL;
    if (RegOpenKeyExA(sl_win32_reg_root_of(root), path, 0, KEY_SET_VALUE, &hk) != ERROR_SUCCESS) return 0LL;
    LONG rc = RegDeleteValueA(hk, name);
    RegCloseKey(hk);
    return rc == ERROR_SUCCESS ? 1LL : 0LL;
}

/** ShellExecuteA("open")：启动程序 / 打开文件。返回值 > 32 表示成功。 */
static long long sl_win32_shell_exec(const char* file, const char* params) {
    HINSTANCE r = ShellExecuteA(NULL, "open", file, params, NULL, SW_SHOWNORMAL);
    return (long long)(size_t)r;
}
#endif /* SL_WIN32_REG_DONE */
#endif /* _WIN32 */

static char* sl_dateFormat(long long timestamp, const char* fmt) {
    time_t t = (time_t)timestamp;
    struct tm* tm_info = localtime(&t);
    char buf[256];
    strftime(buf, sizeof(buf), fmt, tm_info);
    return strdup(buf);
}

static char* sl_str_trimStart(const char* s) {
    while (*s == ' ' || *s == '\t' || *s == '\n' || *s == '\r') s++;
    return strdup(s);
}

static char* sl_str_trimEnd(const char* s) {
    long long len = (long long)strlen(s);
    while (len > 0 && (s[len-1] == ' ' || s[len-1] == '\t' || s[len-1] == '\n' || s[len-1] == '\r')) len--;
    char* r = (char*)malloc(len + 1);
    memcpy(r, s, len);
    r[len] = '\0';
    return r;
}

/* 三个辅助函数定义在本段之后（切片/索引函数要用），先声明。 */
static long long sl_str_utf16_len(const char* s);
static long long sl_str_utf16_len_n(const char* s, int nbytes);
static char* sl_str_charAt(const char* s, long long idx);
static int sl_str_byte_off(const char* s, long long unitIdx);

/**
 * `padStart` / `padEnd` 的目标长度按 **UTF-16 code unit** 计（与 `len` 一致）。
 * 旧实现按字节：`padStart("中", 3, "-")` 认为已有 3 个字符不再填充，
 * 解释器则得到 `--中`。
 */
static char* sl_str_padStart(const char* s, long long targetLen, const char* padStr) {
    long long sLen = sl_str_utf16_len(s);
    if (sLen >= targetLen) return strdup(s);
    long long pLen = sl_str_utf16_len(padStr);
    if (pLen <= 0) return strdup(s);              /* 空填充串：JS 原样返回 */
    long long need = targetLen - sLen;
    long long full = need / pLen;
    long long rest = need % pLen;
    long long padBytes = (long long)strlen(padStr);
    int restBytes = sl_str_byte_off(padStr, rest);
    long long slen = (long long)strlen(s);
    long long total = full * padBytes + restBytes + slen;
    char* r = (char*)malloc(total + 1);
    long long ri = 0;
    for (long long i = 0; i < full; i++) { memcpy(r + ri, padStr, padBytes); ri += padBytes; }
    if (restBytes > 0) { memcpy(r + ri, padStr, restBytes); ri += restBytes; }
    memcpy(r + ri, s, slen); ri += slen;
    r[ri] = '\0';
    return r;
}

static char* sl_str_padEnd(const char* s, long long targetLen, const char* padStr) {
    long long sLen = sl_str_utf16_len(s);
    if (sLen >= targetLen) return strdup(s);
    long long pLen = sl_str_utf16_len(padStr);
    if (pLen <= 0) return strdup(s);
    long long need = targetLen - sLen;
    long long full = need / pLen;
    long long rest = need % pLen;
    long long padBytes = (long long)strlen(padStr);
    int restBytes = sl_str_byte_off(padStr, rest);
    long long slen = (long long)strlen(s);
    long long total = full * padBytes + restBytes + slen;
    char* r = (char*)malloc(total + 1);
    long long ri = 0;
    memcpy(r + ri, s, slen); ri += slen;
    for (long long i = 0; i < full; i++) { memcpy(r + ri, padStr, padBytes); ri += padBytes; }
    if (restBytes > 0) { memcpy(r + ri, padStr, restBytes); ri += restBytes; }
    r[ri] = '\0';
    return r;
}

static long long sl_str_lastIndexOf(const char* s, const char* sub) {
    long long sLen = (long long)strlen(s);
    long long subLen = (long long)strlen(sub);
    if (subLen == 0 || subLen > sLen) return -1;
    for (long long i = sLen - subLen; i >= 0; i--) {
        if (strncmp(s + i, sub, subLen) == 0) return sl_str_utf16_len_n(s, (int)i);
    }
    return -1;
}

static char* sl_str_upper(const char* s) {
    int len = (int)strlen(s);
    char* r = (char*)malloc(len + 1);
    for (int i = 0; i < len; i++) r[i] = (s[i] >= 'a' && s[i] <= 'z') ? s[i] - 32 : s[i];
    r[len] = '\0';
    return r;
}

static char* sl_str_lower(const char* s) {
    int len = (int)strlen(s);
    char* r = (char*)malloc(len + 1);
    for (int i = 0; i < len; i++) r[i] = (s[i] >= 'A' && s[i] <= 'Z') ? s[i] + 32 : s[i];
    r[len] = '\0';
    return r;
}

static char* sl_str_trim(const char* s) {
    while (*s == ' ' || *s == '\t' || *s == '\n' || *s == '\r') s++;
    int len = (int)strlen(s);
    while (len > 0 && (s[len-1] == ' ' || s[len-1] == '\t' || s[len-1] == '\n' || s[len-1] == '\r')) len--;
    char* r = (char*)malloc(len + 1);
    memcpy(r, s, len);
    r[len] = '\0';
    return r;
}

static char* sl_str_replace(const char* str, const char* old, const char* rep) {
    int oldlen = (int)strlen(old), replen = (int)strlen(rep), slen = (int)strlen(str);
    int count = 0;
    const char* p = str;
    while ((p = strstr(p, old)) != NULL) { count++; p += oldlen > 0 ? oldlen : 1; }
    int newlen = slen + count * (replen - oldlen) + 1;
    char* r = (char*)malloc(newlen);
    char* dst = r;
    p = str;
    while (*p) {
        if (strncmp(p, old, oldlen) == 0) { memcpy(dst, rep, replen); dst += replen; p += oldlen; }
        else *dst++ = *p++;
    }
    *dst = '\0';
    return r;
}

static long long sl_str_utf16_len(const char* s);   /* 定义见下方，切片函数需要先用到 */

/**
 * 把 **UTF-16 code unit 索引** 映射到 UTF-8 **字节偏移**（越界返回字节长度）。
 *
 * 为什么需要它：解释器（JS 语义）的 `substring` / `charAt` / `len` 都按 UTF-16
 * code unit 计，而 CLC 的 `char*` 内部是 UTF-8。三者必须用同一套索引，否则
 * "按 code unit 算长度、按字节取字符"会让循环在含中文的字符串上错位。
 */
static int sl_str_byte_off(const char* s, long long unitIdx) {
    if (unitIdx <= 0) return 0;
    const unsigned char* p = (const unsigned char*)s;
    long long u = 0;
    while (*p) {
        unsigned char c = *p;
        int bytes, units;
        if (c < 0x80)                 { bytes = 1; units = 1; }
        else if ((c & 0xE0) == 0xC0)  { bytes = 2; units = 1; }
        else if ((c & 0xF0) == 0xE0)  { bytes = 3; units = 1; }
        else if ((c & 0xF8) == 0xF0)  { bytes = 4; units = 2; }
        else                          { bytes = 1; units = 1; }
        if (u + units > unitIdx) return (int)(p - (const unsigned char*)s);
        u += units;
        p += bytes;
    }
    return (int)(p - (const unsigned char*)s);
}

/** 把一个 code point 编码成 UTF-8，返回字节数。 */
static int sl_utf8_put(char* out, int cp) {
    unsigned char* o = (unsigned char*)out;
    if (cp < 0x80) {
        o[0] = (unsigned char)cp;
        return 1;
    }
    if (cp < 0x800) {
        o[0] = (unsigned char)(0xC0 | (cp >> 6));
        o[1] = (unsigned char)(0x80 | (cp & 0x3F));
        return 2;
    }
    if (cp < 0x10000) {
        o[0] = (unsigned char)(0xE0 | (cp >> 12));
        o[1] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        o[2] = (unsigned char)(0x80 | (cp & 0x3F));
        return 3;
    }
    o[0] = (unsigned char)(0xF0 | (cp >> 18));
    o[1] = (unsigned char)(0x80 | ((cp >> 12) & 0x3F));
    o[2] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
    o[3] = (unsigned char)(0x80 | (cp & 0x3F));
    return 4;
}

/**
 * `substring` 对齐解释器（JS）：start / end 是 **UTF-16 code unit** 下标。
 * 省略 end（生成器传 `SL_ARG_OMIT`）表示到末尾；显式负值按 JS 当 0 处理
 * （旧实现把所有负值都当"到末尾"，`substring(s, 1, -1)` 会得到 `bc` 而非 `a`）。
 */
static char* sl_str_substring(const char* s, long long start, long long end) {
    long long ulen = sl_str_utf16_len(s);
    long long a = start < 0 ? 0 : start;      /* JS substring：负值按 0 处理 */
    long long b = (end == SL_ARG_OMIT) ? ulen : (end < 0 ? 0 : end);
    if (a > ulen) a = ulen;
    if (b > ulen) b = ulen;
    if (a > b) { long long t = a; a = b; b = t; }
    int bo = sl_str_byte_off(s, a);
    int be = sl_str_byte_off(s, b);
    int slen = be - bo;
    char* r = (char*)malloc(slen + 1);
    memcpy(r, s + bo, slen);
    r[slen] = '\0';
    return r;
}

static SlArray* sl_str_split(const char* s, const char* sep) {
    SlArray* r = sl_arr_new(16);
    int seplen = (int)strlen(sep);
    if (seplen == 0) {
        long long ulen = sl_str_utf16_len(s);
        for (long long i = 0; i < ulen; i++) {
            sl_arr_push(r, sl_str(sl_str_charAt(s, i)));
        }
        return r;
    }
    const char* p = s;
    while (*p) {
        const char* found = strstr(p, sep);
        if (!found) {
            sl_arr_push(r, sl_str(sl_str_substring(p, 0, SL_ARG_OMIT)));
            break;
        }
        int seglen = (int)(found - p);
        char* seg = (char*)malloc(seglen + 1);
        memcpy(seg, p, seglen); seg[seglen] = '\0';
        sl_arr_push(r, sl_str(seg));
        p = found + seplen;
    }
    return r;
}

/**
 * `charAt` 对齐解释器（JS）：idx 是 **UTF-16 code unit** 下标。
 *
 * 增补平面字符（emoji）占 2 个 code unit：高位下标返回**整个字符**（4 字节），
 * 低位下标返回空串。这样"按 `len` 循环 + 逐次 `charAt` 拼接"能原样还原原文
 * （种子里的 `escapeCStr` 就是这个模式）：JS 返回孤立 surrogate，而 UTF-8 的
 * `char*` 无法表示孤立 surrogate，只能选一个可往返的语义。
 *
 * `backtrack` 区分两个入口：
 *   - `s[i]`（解释器 `evaluateMember`）：负索引按 `len + i` 回溯 → backtrack=1；
 *   - `charAt(s, i)`（JS 内建）：负索引返回空串 → backtrack=0。
 */
static char* sl_str_charAt_impl(const char* s, long long idx, int backtrack) {
    long long ulen = sl_str_utf16_len(s);
    if (idx < 0 && backtrack) idx += ulen;
    if (idx < 0 || idx >= ulen) { char* r = (char*)malloc(1); r[0] = '\0'; return r; }
    const unsigned char* p = (const unsigned char*)s;
    long long u = 0;
    while (*p) {
        unsigned char c = *p;
        int cp, bytes, units;
        if (c < 0x80)                 { cp = c;        bytes = 1; units = 1; }
        else if ((c & 0xE0) == 0xC0)  { cp = c & 0x1F; bytes = 2; units = 1; }
        else if ((c & 0xF0) == 0xE0)  { cp = c & 0x0F; bytes = 3; units = 1; }
        else if ((c & 0xF8) == 0xF0)  { cp = c & 0x07; bytes = 4; units = 2; }
        else                          { cp = c;        bytes = 1; units = 1; }
        for (int k = 1; k < bytes && p[k]; k++) cp = (cp << 6) | (p[k] & 0x3F);
        if (idx < u + units) {
            if (units == 2 && idx == u + 1) { char* r = (char*)malloc(1); r[0] = '\0'; return r; }
            char buf[5];
            int n = sl_utf8_put(buf, cp);
            buf[n] = '\0';
            char* r = (char*)malloc(n + 1);
            memcpy(r, buf, n + 1);
            return r;
        }
        u += units;
        p += bytes;
    }
    char* r = (char*)malloc(1); r[0] = '\0'; return r;
}

/** `s[i]`：保留解释器 `evaluateMember` 的负索引回溯。 */
static char* sl_str_charAt(const char* s, long long idx) {
    return sl_str_charAt_impl(s, idx, 1);
}

/** `charAt(s, i)` 内建：与 JS 一致，负索引返回空串。 */
static char* sl_str_charAt_strict(const char* s, long long idx) {
    return sl_str_charAt_impl(s, idx, 0);
}

/**
 * SeedLang 字符串长度与 codePointAt 对齐解释器（JS）语义：索引按 **UTF-16 code unit**
 * 计，而 CLC 的 `char*` 内部是 UTF-8。旧实现把 `len(str)` 当字节数、`codePointAt`
 * 返回单个字节，导致 `utf8Bytes` 这类"逐字符重编码"代码把每个 UTF-8 字节二次编码
 * （中文 3 字节 -> 6 字节），zip/XML 膨胀且中文变 mojibake。
 *
 * UTF-16 code unit 数：BMP 字符 1 个，增补平面（emoji）2 个 —— 与 JS `.length` 一致。
 */
static long long sl_str_utf16_len(const char* s) {
    long long n = 0;
    const unsigned char* p = (const unsigned char*)s;
    while (*p) {
        unsigned char c = *p;
        if (c < 0x80) { n += 1; p += 1; }
        else if ((c & 0xE0) == 0xC0) { n += 1; p += 2; }
        else if ((c & 0xF0) == 0xE0) { n += 1; p += 3; }
        else if ((c & 0xF8) == 0xF0) { n += 2; p += 4; }
        else { n += 1; p += 1; }   /* 非法字节：按 1 个 code unit 保守处理 */
    }
    return n;
}

/**
 * 前 `nbytes` 个 UTF-8 字节对应多少个 UTF-16 code unit。
 * 供 `indexOf` / `lastIndexOf` 把字节偏移换算成 JS 语义的下标。
 */
static long long sl_str_utf16_len_n(const char* s, int nbytes) {
    long long n = 0;
    int used = 0;
    const unsigned char* p = (const unsigned char*)s;
    while (*p && used < nbytes) {
        unsigned char c = *p;
        int bytes, units;
        if (c < 0x80)                 { bytes = 1; units = 1; }
        else if ((c & 0xE0) == 0xC0)  { bytes = 2; units = 1; }
        else if ((c & 0xF0) == 0xE0)  { bytes = 3; units = 1; }
        else if ((c & 0xF8) == 0xF0)  { bytes = 4; units = 2; }
        else                          { bytes = 1; units = 1; }
        if (used + bytes > nbytes) break;
        n += units;
        used += bytes;
        p += bytes;
    }
    return n;
}

/** 与 JS `String.prototype.codePointAt` 对齐：idx 是 UTF-16 code unit 位置。 */
static long long sl_codePointAt(const char* s, long long idx) {
    long long ulen = sl_str_utf16_len(s);
    /* JS codePointAt 对负索引返回 undefined（=> -1），不做 charAt 那种尾回溯。 */
    if (idx < 0 || idx >= ulen) return -1;
    const unsigned char* p = (const unsigned char*)s;
    long long u = 0;              /* 当前字符的起始 UTF-16 code unit 位置 */
    while (*p) {
        unsigned char c = *p;
        int cp, bytes, units;
        if (c < 0x80)                 { cp = c;        bytes = 1; units = 1; }
        else if ((c & 0xE0) == 0xC0)  { cp = c & 0x1F; bytes = 2; units = 1; }
        else if ((c & 0xF0) == 0xE0)  { cp = c & 0x0F; bytes = 3; units = 1; }
        else if ((c & 0xF8) == 0xF0)  { cp = c & 0x07; bytes = 4; units = 2; }
        else                          { cp = c;        bytes = 1; units = 1; }
        for (int k = 1; k < bytes && p[k]; k++) cp = (cp << 6) | (p[k] & 0x3F);
        if (idx >= u && idx < u + units) {
            /* JS: 指向增补字符的低位 surrogate 时返回该 surrogate 值本身 */
            if (units == 2 && idx == u + 1) {
                int v = cp - 0x10000;
                return 0xDC00 + (v & 0x3FF);
            }
            return (long long)cp;
        }
        u += units;
        p += bytes;
    }
    return -1;
}

static long long sl_str_startsWith(const char* s, const char* prefix) {
    return strncmp(s, prefix, strlen(prefix)) == 0 ? 1 : 0;
}

static long long sl_str_endsWith(const char* s, const char* suffix) {
    int slen = (int)strlen(s), suflen = (int)strlen(suffix);
    if (suflen > slen) return 0;
    return strcmp(s + slen - suflen, suffix) == 0 ? 1 : 0;
}

static char* sl_str_repeat(const char* s, long long count) {
    int slen = (int)strlen(s);
    int total = slen * (int)count;
    char* r = (char*)malloc(total + 1);
    r[0] = '\0';
    for (int i = 0; i < (int)count; i++) memcpy(r + i * slen, s, slen);
    r[total] = '\0';
    return r;
}

static long long sl_str_indexOf(const char* s, const char* sub) {
    const char* found = strstr(s, sub);
    return found ? sl_str_utf16_len_n(s, (int)(found - s)) : -1;
}

static long long sl_str_includes(const char* s, const char* sub) {
    return strstr(s, sub) != NULL ? 1 : 0;
}

static char* sl_toString(long long val) { return sl_itoa(val); }

static long long sl_toNumber(const char* s) { return atoll(s); }

/**
 * `charAt` 结果是**单字符字符串**，参与非 `+` 算术时解释器取字符码
 * （`"3" - 48 == 3`）。其它数字串仍用 `sl_toNumber`（atoll）。
 * 之前一律 atoll，`charAt(...) - 48` 得到 `-45`（scn_decode_string）。
 */
static long long sl_char_code(const char* s) {
    if (!s || !s[0]) return 0;
    return (long long)(unsigned char)s[0];
}


/**
 * `type()` 返回**自有堆内存**：生成器把内建返回的 `char*` 当临时值
 * （`{ char* _at1 = sl_type(...); ...; sl_release_str(_at1); }`），
 * 返回静态字面量会被 `free` → 退出时 `0xC0000374` 堆损坏（实测 `print(type(1))`）。
 */
static char* sl_type(SlValue val) {
    if (val.type == SL_NULL) return strdup("null");
    if (val.type == SL_INT) return strdup("number");
    if (val.type == SL_DBL) return strdup("number");
    if (val.type == SL_STR) return strdup("string");
    if (val.type == SL_ARR) return strdup("array");
    if (val.type == SL_MAP) return strdup("object");
    if (val.type == SL_BOOL) return strdup("boolean");
    if (val.type == SL_FN || val.type == SL_CLOSURE) return strdup("function");
    if (val.type == SL_PROMISE) return strdup("promise");
    return strdup("unknown");
}

static long long sl_time() {
    /* 与解释器对齐：返回**毫秒**（此前是 time(NULL) 的秒，导致 CLC 里
       `time()` 差异恒为 0，所有毫秒级基准都测不出来）。
       Windows 用 GetTickCount64（不引入 windows.h，避免与手写 Win32 声明冲突）；
       其它平台退回 clock()。 */
#if defined(_WIN32) && !defined(__TINYC__)
    __declspec(dllimport) unsigned long long __stdcall GetTickCount64(void);
    return (long long)GetTickCount64();
#else
    return (long long)((double)clock() * 1000.0 / (double)CLOCKS_PER_SEC);
#endif
}

typedef struct SlMap_s {
    char** keys;
    SlValue* vals;
    int len;
    int cap;
    int refcount;
} SlMap;

static void sl_map_release(SlMap* m);

static SlArray* sl_arr_retain(SlArray* a) {
    if (a) a->refcount++;
    return a;
}

static void sl_arr_release(SlArray* a) {
    if (!a) return;
    if (--a->refcount <= 0) {
        if (a->encoding == SL_ENC_MIXED) {
            for (int i = 0; i < a->len; i++) {
                SlValue v = a->data[i];
                if (v.type == SL_STR && v.sval) { free(v.sval); }
                else if (v.type == SL_ARR && v.aval) sl_arr_release(v.aval);
                else if (v.type == SL_MAP && v.mval) sl_map_release(v.mval);
            }
            free(a->data);
        } else {
            free(a->u8);
        }
        free(a);
    }
}

static SlMap* sl_map_retain(SlMap* m) {
    if (m) m->refcount++;
    return m;
}

static void sl_map_release(SlMap* m) {
    if (!m) return;
    if (--m->refcount <= 0) {
        for (int i = 0; i < m->len; i++) {
            free(m->keys[i]);
            if (m->vals[i].type == SL_STR && m->vals[i].sval) { free(m->vals[i].sval); m->vals[i].sval = NULL; }
            else if (m->vals[i].type == SL_ARR && m->vals[i].aval) sl_arr_release(m->vals[i].aval);
            else if (m->vals[i].type == SL_MAP && m->vals[i].mval) sl_map_release(m->vals[i].mval);
        }
        free(m->keys);
        free(m->vals);
        free(m);
    }
}

static SlValue sl_value_retain(SlValue v) {
    if (v.type == SL_ARR && v.aval) v.aval->refcount++;
    else if (v.type == SL_MAP && v.mval) v.mval->refcount++;
    return v;
}

/** Map slot ownership: refcounted children get an extra retain; scalars/strings are stored as-is. */
static SlValue sl_map_store_value(SlValue val) {
    if (val.type == SL_ARR && val.aval) val.aval->refcount++;
    else if (val.type == SL_MAP && val.mval) val.mval->refcount++;
    return val;
}

static void sl_value_release(SlValue v) {
    if (v.type == SL_ARR && v.aval) sl_arr_release(v.aval);
    else if (v.type == SL_MAP && v.mval) sl_map_release(v.mval);
    else if (v.type == SL_STR && v.sval) { free(v.sval); }
}

static void sl_release_str(char* s) { if (s) free(s); }
static void sl_release_arr(SlArray* a) { sl_arr_release(a); }
static void sl_release_map(SlMap* m) { sl_map_release(m); }

/**
 * **就地替换内容**：`x = <数组表达式>`，其中 x 是**按值捕获的外层局部数组**。
 *
 * CLC 的闭包捕获是"每个闭包一份 ctx 拷贝"，按值重新绑定 `x` 不会传播到兄弟
 * 闭包，旧数组还会被 `sl_release_arr` 释放 —— minHeap 的 `pop` 做
 * `heap = slice(heap 0 len-1)` 之后 `size`/`bubbleDown` 仍指向旧（已释放）数组
 * （pop2=5、size=4）；LRU 的 get/put 各自看到不同的 `order`。
 *
 * 这里保持**同一个数组对象**、只替换内容，所有共享该对象的闭包立即看到一致
 * 状态（与 VM / 解释器的共享 cell 语义对齐）。旧元素按容器所有权释放，
 * 新元素做独立副本（字符串 strdup、容器 retain）——src 仍归调用方所有。
 */
static void sl_arr_copy_into(SlArray* dst, SlArray* src) {
    if (!dst || !src || dst == src) return;
    if (dst->encoding == SL_ENC_MIXED) {
        for (int i = 0; i < dst->len; i++) {
            SlValue v = dst->data[i];
            if (v.type == SL_STR && v.sval) free(v.sval);
            else if (v.type == SL_ARR && v.aval) sl_arr_release(v.aval);
            else if (v.type == SL_MAP && v.mval) sl_map_release(v.mval);
        }
    }
    dst->len = 0;
    for (int i = 0; i < src->len; i++) {
        SlValue cv = sl_arr_getval(src, i);
        if (cv.type == SL_STR && cv.sval) cv.sval = strdup(cv.sval);
        sl_arr_push(dst, cv);
    }
}

static SlMap* sl_map_new(int initial_cap) {
    SlMap* m = (SlMap*)malloc(sizeof(SlMap));
    m->keys = (char**)malloc(sizeof(char*) * initial_cap);
    m->vals = (SlValue*)malloc(sizeof(SlValue) * initial_cap);
    m->len = 0;
    m->cap = initial_cap;
    m->refcount = 1;
    return m;
}

static void sl_map_set(SlMap* m, const char* key, SlValue val) {
    for (int i = 0; i < m->len; i++) {
        if (strcmp(m->keys[i], key) == 0) {
            SlValue old = m->vals[i];
            if (old.type == val.type) {
                if (val.type == SL_ARR && old.aval == val.aval) return;
                if (val.type == SL_MAP && old.mval == val.mval) return;
                if (val.type == SL_STR && old.sval == val.sval) return;
            }
            sl_value_release(old);
            m->vals[i] = sl_map_store_value(val);
            return;
        }
    }
    if (m->len >= m->cap) {
        m->cap = m->cap * 2;
        m->keys = (char**)realloc(m->keys, sizeof(char*) * m->cap);
        m->vals = (SlValue*)realloc(m->vals, sizeof(SlValue) * m->cap);
    }
    m->keys[m->len] = strdup(key);
    m->vals[m->len] = sl_map_store_value(val);
    m->len++;
}

/**
 * 动态值写回映射：值来自 `sl_map_get`（借用），而 `sl_map_set` 只 retain
 * 数组/映射、字符串则**接管指针**。所以这里先把字符串复制成自有副本，
 * 其余类型交给 `sl_map_set` 正常 retain。
 */
static void sl_map_set_dynamic(SlMap* m, const char* key, SlValue val) {
    if (val.type == SL_STR && val.sval) val.sval = strdup(val.sval);
    sl_map_set(m, key, val);
}

static SlValue sl_map_get(SlMap* m, const char* key, SlValue def) {    for (int i = 0; i < m->len; i++) {
        if (strcmp(m->keys[i], key) == 0) return m->vals[i];
    }
    return def;
}

static long long sl_map_has(SlMap* m, const char* key) {
    for (int i = 0; i < m->len; i++) {
        if (strcmp(m->keys[i], key) == 0) return 1;
    }
    return 0;
}

/* 内置 `merge(a, b)`：新建映射，先拷 a 再覆盖 b（b 优先），与解释器一致。
 * 运行期没有同名函数时才会被生成（用户 `fn merge` 优先，见 cExpr）。 */
static SlMap* sl_map_merge_new(SlMap* a, SlMap* b) {
    SlMap* r = sl_map_new((a ? a->len : 0) + (b ? b->len : 0) + 4);
    SlMap* src[2];
    src[0] = a; src[1] = b;
    for (int s = 0; s < 2; s++) {
        if (!src[s]) continue;
        for (int i = 0; i < src[s]->len; i++) {
            sl_map_set(r, src[s]->keys[i], src[s]->vals[i]);
        }
    }
    return r;
}

static SlArray* sl_map_keys(SlMap* m) {
    SlArray* r = sl_arr_new(m->len > 0 ? m->len : 4);
    for (int i = 0; i < m->len; i++) sl_arr_push(r, sl_str(m->keys[i]));
    return r;
}

static SlArray* sl_map_values(SlMap* m) {
    SlArray* r = sl_arr_new(m->len > 0 ? m->len : 4);
    for (int i = 0; i < m->len; i++) {
        /**
         * 返回的数组**拥有**元素：映射里的字符串是映射持有的，数组释放时
         * 会 free 同一块指针 → 双重释放 / 堆损坏（extended-features 的
         * `values(user)`）。字符串必须复制一份；容器由 sl_arr_store_value retain。
         */
        SlValue v = m->vals[i];
        if (v.type == SL_STR && v.sval) v.sval = strdup(v.sval);
        sl_arr_push(r, v);
    }
    return r;
}

static void sl_map_merge(SlMap* dst, SlMap* src) {
    for (int i = 0; i < src->len; i++) {
        int found = 0;
        for (int j = 0; j < dst->len; j++) {
            if (strcmp(dst->keys[j], src->keys[i]) == 0) {
                SlValue old = dst->vals[j];
                SlValue nv = src->vals[i];
                if (old.type == nv.type) {
                    if (nv.type == SL_ARR && old.aval == nv.aval) { found = 1; break; }
                    if (nv.type == SL_MAP && old.mval == nv.mval) { found = 1; break; }
                    if (nv.type == SL_STR && old.sval == nv.sval) { found = 1; break; }
                }
                sl_value_release(old);
                if (nv.type == SL_STR && nv.sval) {
                    SlValue w;
                    w.type = SL_STR;
                    w.sval = strdup(nv.sval);
                    dst->vals[j] = w;
                } else {
                    dst->vals[j] = sl_map_store_value(nv);
                }
                found = 1;
                break;
            }
        }
        if (!found) {
            SlValue v = src->vals[i];
            if (v.type == SL_STR && v.sval) {
                SlValue w;
                w.type = SL_STR;
                w.sval = strdup(v.sval);
                sl_map_set(dst, src->keys[i], w);
            } else {
                sl_map_set(dst, src->keys[i], v);
            }
        }
    }
}

static SlArray* sl_map_entries(SlMap* m) {
    SlArray* r = sl_arr_new(m->len > 0 ? m->len : 4);
    for (int i = 0; i < m->len; i++) {
        SlMap* entry = sl_map_new(2);
        sl_map_set(entry, "key", sl_str(m->keys[i]));
        /* 值同理：新映射必须持有自己的字符串副本，不能与源映射共享。 */
        SlValue ev = m->vals[i];
        if (ev.type == SL_STR && ev.sval) ev.sval = strdup(ev.sval);
        sl_map_set(entry, "value", ev);
        sl_arr_push(r, sl_box_map(entry));
    }
    return r;
}

static long long sl_map_size(SlMap* m) {
    return (long long)m->len;
}

static void sl_map_clear(SlMap* m) {
    for (int i = 0; i < m->len; i++) {
        free(m->keys[i]);
        sl_value_release(m->vals[i]);
    }
    m->len = 0;
}

static long long sl_map_delete(SlMap* m, const char* key) {
    for (int i = 0; i < m->len; i++) {
        if (strcmp(m->keys[i], key) == 0) {
            free(m->keys[i]);
            sl_value_release(m->vals[i]);
            for (int j = i; j < m->len - 1; j++) {
                m->keys[j] = m->keys[j + 1];
                m->vals[j] = m->vals[j + 1];
            }
            m->len--;
            return 1;
        }
    }
    return 0;
}

static SlMap* sl_map_from_entries(SlArray* arr) {
    SlMap* m = sl_map_new(arr->len > 0 ? arr->len : 4);
    for (long long i = 0; i < arr->len; i++) {
        SlValue v = sl_arr_getval(arr, i);
        if (v.type == SL_MAP && v.mval) {
            SlValue kv = sl_map_get(v.mval, "key", sl_int(0));
            SlValue vv = sl_map_get(v.mval, "value", sl_int(0));
            char kbuf[32];
            const char* kstr;
            if (kv.type == SL_STR && kv.sval) kstr = kv.sval;
            else { snprintf(kbuf, sizeof(kbuf), "%lld", sl_to_int(kv)); kstr = kbuf; }
            sl_map_set(m, kstr, vv);
        }
    }
    return m;
}

typedef struct SlSet_s {
    SlValue* items;
    long long len;
    long long cap;
    int refcount;
} SlSet;

static SlSet* sl_set_new() {
    SlSet* s = (SlSet*)malloc(sizeof(SlSet));
    s->items = (SlValue*)malloc(sizeof(SlValue) * 8);
    s->len = 0;
    s->cap = 8;
    s->refcount = 1;
    return s;
}

static SlSet* sl_set_retain(SlSet* s) {
    if (s) s->refcount++;
    return s;
}

static void sl_set_release(SlSet* s) {
    if (!s) return;
    s->refcount--;
    if (s->refcount <= 0) {
        for (long long i = 0; i < s->len; i++) sl_value_release(s->items[i]);
        free(s->items);
        free(s);
    }
}

static long long sl_set_has(SlSet* s, SlValue val) {
    for (long long i = 0; i < s->len; i++) {
        SlValue it = s->items[i];
        if (it.type == val.type) {
            if (val.type == SL_INT && it.ival == val.ival) return 1;
            if (val.type == SL_DBL && it.dval == val.dval) return 1;
            if (val.type == SL_STR && it.sval && val.sval && strcmp(it.sval, val.sval) == 0) return 1;
        }
    }
    return 0;
}

static void sl_set_add(SlSet* s, SlValue val) {
    if (sl_set_has(s, val)) return;
    if (s->len >= s->cap) {
        s->cap = s->cap * 2;
        s->items = (SlValue*)realloc(s->items, sizeof(SlValue) * s->cap);
    }
    s->items[s->len++] = sl_map_store_value(val);
}

static long long sl_set_delete(SlSet* s, SlValue val) {
    for (long long i = 0; i < s->len; i++) {
        SlValue it = s->items[i];
        int match = 0;
        if (it.type == val.type) {
            if (val.type == SL_INT && it.ival == val.ival) match = 1;
            if (val.type == SL_DBL && it.dval == val.dval) match = 1;
            if (val.type == SL_STR && it.sval && val.sval && strcmp(it.sval, val.sval) == 0) match = 1;
        }
        if (match) {
            sl_value_release(s->items[i]);
            for (long long j = i; j < s->len - 1; j++) s->items[j] = s->items[j + 1];
            s->len--;
            return 1;
        }
    }
    return 0;
}

static long long sl_set_size(SlSet* s) {
    return s->len;
}

static SlArray* sl_set_toArray(SlSet* s) {
    SlArray* r = sl_arr_new(s->len > 0 ? s->len : 4);
    for (long long i = 0; i < s->len; i++) sl_arr_push(r, s->items[i]);
    return r;
}

static void sl_set_clear(SlSet* s) {
    for (long long i = 0; i < s->len; i++) sl_value_release(s->items[i]);
    s->len = 0;
}

static SlSet* sl_set_from_array(SlArray* arr) {
    SlSet* s = sl_set_new();
    for (long long i = 0; i < arr->len; i++) sl_set_add(s, sl_arr_getval(arr, i));
    return s;
}

static long long sl_json_skip_ws(const char* s, long long i) {
    while (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') i++;
    return i;
}

static long long sl_json_parse_value(const char* s, long long i, SlValue* out);

static long long sl_json_parse_string(const char* s, long long i, char** out) {
    if (s[i] != '"') return -1;
    i++;
    char buf[4096]; int bi = 0;
    while (s[i] && s[i] != '"') {
        if (s[i] == '\\') {
            i++;
            if (s[i] == 'n') buf[bi++] = '\n';
            else if (s[i] == 't') buf[bi++] = '\t';
            else if (s[i] == 'r') buf[bi++] = '\r';
            else if (s[i] == '"') buf[bi++] = '"';
            else if (s[i] == '\\') buf[bi++] = '\\';
            else if (s[i] == '/') buf[bi++] = '/';
            else buf[bi++] = s[i];
        } else {
            buf[bi++] = s[i];
        }
        i++;
    }
    if (s[i] == '"') i++;
    buf[bi] = '\0';
    *out = strdup(buf);
    return i;
}

static long long sl_json_parse_number(const char* s, long long i, SlValue* out) {
    long long start = i;
    if (s[i] == '-') i++;
    while (s[i] >= '0' && s[i] <= '9') i++;
    if (s[i] == '.' || s[i] == 'e' || s[i] == 'E') {
        char* end = NULL;
        double fval = strtod(s + start, &end);
        *out = sl_dbl(fval);
        if (end) i = (long long)(end - s);
    } else {
        long long val = 0;
        long long j = start;
        long long neg = 0;
        if (s[j] == '-') { neg = 1; j++; }
        while (s[j] >= '0' && s[j] <= '9') { val = val * 10 + (s[j] - '0'); j++; }
        *out = sl_int(neg ? -val : val);
    }
    return i;
}

static long long sl_json_parse_array(const char* s, long long i, SlArray** out) {
    if (s[i] != '[') return -1;
    i++;
    SlArray* arr = sl_arr_new(8);
    i = sl_json_skip_ws(s, i);
    if (s[i] == ']') { i++; *out = arr; return i; }
    while (1) {
        SlValue val = sl_null();
        i = sl_json_parse_value(s, i, &val);
        if (i < 0) { sl_arr_push(arr, sl_null()); break; }
        sl_arr_push(arr, val);
        i = sl_json_skip_ws(s, i);
        if (s[i] == ']') { i++; break; }
        if (s[i] == ',') i++;
        i = sl_json_skip_ws(s, i);
    }
    *out = arr;
    return i;
}

static long long sl_json_parse_object(const char* s, long long i, SlMap** out) {
    if (s[i] != '{') return -1;
    i++;
    SlMap* map = sl_map_new(8);
    i = sl_json_skip_ws(s, i);
    if (s[i] == '}') { i++; *out = map; return i; }
    while (1) {
        i = sl_json_skip_ws(s, i);
        char* key = NULL;
        i = sl_json_parse_string(s, i, &key);
        if (i < 0 || !key) break;
        i = sl_json_skip_ws(s, i);
        if (s[i] == ':') i++;
        i = sl_json_skip_ws(s, i);
        SlValue val = sl_null();
        i = sl_json_parse_value(s, i, &val);
        if (i < 0) { free(key); break; }
        sl_map_set(map, key, val);
        free(key);
        i = sl_json_skip_ws(s, i);
        if (s[i] == '}') { i++; break; }
        if (s[i] == ',') i++;
    }
    *out = map;
    return i;
}

static long long sl_json_parse_value(const char* s, long long i, SlValue* out) {
    i = sl_json_skip_ws(s, i);
    if (s[i] == '"') {
        char* str = NULL;
        i = sl_json_parse_string(s, i, &str);
        *out = sl_str(str);
    } else if (s[i] == '{') {
        SlMap* obj = NULL;
        i = sl_json_parse_object(s, i, &obj);
        *out = sl_box_map(obj);
    } else if (s[i] == '[') {
        SlArray* arr = NULL;
        i = sl_json_parse_array(s, i, &arr);
        *out = sl_box_arr(arr);
    } else if (s[i] == 't') {
        i += 4; *out = sl_bool(1);
    } else if (s[i] == 'f') {
        i += 5; *out = sl_bool(0);
    } else if (s[i] == 'n') {
        i += 4; *out = sl_null();
    } else {
        i = sl_json_parse_number(s, i, out);
    }
    return i;
}

static SlMap* sl_json_parse(const char* s) {
    long long i = 0;
    i = sl_json_skip_ws(s, i);
    if (s[i] == '{') {
        SlMap* obj = NULL;
        i = sl_json_parse_object(s, i, &obj);
        if (obj) return obj;
    }
    return sl_map_new(4);
}

static void sl_json_stringify_map(SlMap* map, char* buf, int* bi, int bufsz);
static void sl_json_stringify_array(SlArray* arr, char* buf, int* bi, int bufsz, int boolElems);

/**
 * **`jsonStringify` 的浮点格式 = ECMAScript 的 `Number::toString`**（2026-11-24）。
 *
 * 解释器内置直接调 JS 的 `JSON.stringify`，而 JSON 的数字序列化就是
 * `Number::toString`：`1.5` → `"1.5"`、`1/3` → `"0.3333333333333333"`、
 * `1e20` → `"100000000000000000000"`（21 位定点）、`1e21` → `"1e+21"`。
 *
 * 与 `print` / 字符串拼接共用 `sl_format_number`；这里只多两条 JSON 规矩：
 * NaN / ±Infinity 写成 `null`（JS 的 JSON.stringify 就这么处理非有限数）。
 */
static void sl_json_format_dbl(char* buf, size_t n, double v) {
    if (v != v || isinf(v)) { snprintf(buf, n, "null"); return; }
    sl_format_number(buf, n, v);
}

static void sl_json_stringify_value(SlValue v, char* buf, int* bi, int bufsz) {
    if (v.type == SL_STR && v.sval) {
        buf[(*bi)++] = '"';
        int slen = (int)strlen(v.sval);
        if (*bi + slen + 4 < bufsz) { memcpy(buf + *bi, v.sval, slen); *bi += slen; }
        buf[(*bi)++] = '"';
    } else if (v.type == SL_DBL) {
        char nb[64];
        sl_json_format_dbl(nb, sizeof nb, v.dval);
        int l = (int)strlen(nb);
        if (*bi + l + 1 < bufsz) { memcpy(buf + *bi, nb, l); *bi += l; }
    } else if (v.type == SL_BOOL) {
        const char* bs = v.ival ? "true" : "false";
        int blen = (int)strlen(bs);
        memcpy(buf + *bi, bs, blen); *bi += blen;
    } else if (v.type == SL_NULL) {
        memcpy(buf + *bi, "null", 4); *bi += 4;
    } else if (v.type == SL_ARR && v.aval) {
        sl_json_stringify_array(v.aval, buf, bi, bufsz, 0);
    } else if (v.type == SL_MAP && v.mval) {
        sl_json_stringify_map(v.mval, buf, bi, bufsz);
    } else {
        *bi += snprintf(buf + *bi, bufsz - *bi, "%lld", sl_to_int(v));
    }
}

static void sl_json_stringify_map(SlMap* map, char* buf, int* bi, int bufsz) {
    buf[(*bi)++] = '{';
    for (int i = 0; i < map->len; i++) {
        /* 紧凑形态：`{"k":1,"k2":2}`（解释器的 JSON.stringify 不插空格）。 */
        if (i > 0) buf[(*bi)++] = ',';
        buf[(*bi)++] = '"';
        int klen = (int)strlen(map->keys[i]);
        memcpy(buf + *bi, map->keys[i], klen); *bi += klen;
        buf[(*bi)++] = '"'; buf[(*bi)++] = ':';
        sl_json_stringify_value(map->vals[i], buf, bi, bufsz);
    }
    buf[(*bi)++] = '}';
}

/**
 * `boolElems`：顶层数组的静态元素类型是 bool 时为 1。
 * C 侧布尔只是 U8/I32、没有 tag，不给标志就只能打 `1`/`0`（解释器是 `true`/`false`）。
 */
static void sl_json_stringify_array(SlArray* arr, char* buf, int* bi, int bufsz, int boolElems) {
    buf[(*bi)++] = '[';
    for (int i = 0; i < arr->len; i++) {
        if (i > 0) buf[(*bi)++] = ',';
        if (boolElems) {
            SlValue bv = sl_arr_getval(arr, i);
            const char* bs = sl_to_int(bv) ? "true" : "false";
            int bl = (int)strlen(bs);
            if (*bi + bl + 1 < bufsz) { memcpy(buf + *bi, bs, bl); *bi += bl; }
        } else {
            sl_json_stringify_value(sl_arr_getval(arr, i), buf, bi, bufsz);
        }
    }
    buf[(*bi)++] = ']';
}

static char* sl_json_stringify(SlMap* map) {
    char* buf = (char*)malloc(16384);
    int bi = 0;
    sl_json_stringify_map(map, buf, &bi, 16384);
    buf[bi] = '\0';
    return buf;
}

/** 生成端 `jsonStringify(<bool 数组>)` 用这个：顶层元素按 `true`/`false` 输出。 */
static char* sl_json_stringify_arr_b(SlArray* arr, int boolElems) {
    char* buf = (char*)malloc(16384);
    int bi = 0;
    sl_json_stringify_array(arr, buf, &bi, 16384, boolElems);
    buf[bi] = '\0';
    return buf;
}

static char* sl_json_stringify_arr(SlArray* arr) {
    return sl_json_stringify_arr_b(arr, 0);
}
/**
 * `jsonStringify(<标量>)` —— JS 里 `JSON.stringify` 对标量就是
 * 「字符串加引号 / 数字 / true / false / null」。
 *
 * 生成端原先把所有非数组实参都发给 `sl_json_stringify`（签名 `SlMap*`），
 * `jsonStringify(1e20)` 于是生成 `sl_json_stringify(100000000000000000000)`，
 * 得到一份**编不过**的 C（`makes pointer from integer without a cast`）。
 */
static char* sl_json_stringify_scalar(SlValue v) {
    char* buf = (char*)malloc(16384);
    int bi = 0;
    sl_json_stringify_value(v, buf, &bi, 16384);
    buf[bi] = '\0';
    return buf;
}

/* ===== 打印口径的值/容器格式化（**不是** JSON） =====
 *
 * `sl_json_stringify_*` 是真 JSON：字符串带引号、数字 `Number::toString`。
 * `jsonStringify()` 内置依赖它，不能改。但解释器 `print` 给的是另一种形态
 * （interpreter.ts 的 `stringify`）：字符串裸写、浮点按最短表示、
 * 布尔 `true/false`、空洞 `null`。
 *
 *   print({"a": "x", "b": 1.5})  →  {a: x, b: 1.5}
 *   print([1.5 2.5])             →  [1.5, 2.5]
 *   print(["x" "y"])             →  [x, y]
 *   print([true false])          →  [true, false]   （见 boolElems）
 *
 * 浮点走 `sl_format_number` ⇒ 与 JS `String(number)` **逐位相同**
 * （`0.1+0.2` 是 `0.30000000000000004`，不是 `%.10g` 的 `0.3`）。
 *
 * 文本放静态环形缓冲：生成代码是 `printf("%s", …)`，不负责 free；
 * 8 个槽位够 `print(a b c d e)` 这种一次多个容器的场景（printf 的实参求值
 * 顺序未指定，每个实参必须落在不同槽位）。
 */
#define SL_DISP_BUFSZ 16384
#define SL_DISP_SLOTS 8

static void sl_disp_value(SlValue v, char* buf, int* bi, int bufsz);
static void sl_disp_array(SlArray* arr, char* buf, int* bi, int bufsz, int bool_elems);
static void sl_disp_map(SlMap* map, char* buf, int* bi, int bufsz);

static char* sl_disp_slot(void) {
    static char slots[SL_DISP_SLOTS][SL_DISP_BUFSZ];
    static int next = 0;
    return slots[next++ & (SL_DISP_SLOTS - 1)];
}

/** 追加 n 字节，始终给结尾 '\0' 留一位。 */
static void sl_disp_put(char* buf, int* bi, int bufsz, const char* s, int n) {
    if (!s || n <= 0) return;
    if (*bi + n >= bufsz) n = bufsz - 1 - *bi;
    if (n <= 0) return;
    memcpy(buf + *bi, s, (size_t)n);
    *bi += n;
}

static void sl_disp_str(char* buf, int* bi, int bufsz, const char* s) {
    if (!s) s = "";
    sl_disp_put(buf, bi, bufsz, s, (int)strlen(s));
}

static void sl_disp_ch(char* buf, int* bi, int bufsz, char c) {
    if (*bi + 1 < bufsz) buf[(*bi)++] = c;
}

static void sl_disp_array(SlArray* arr, char* buf, int* bi, int bufsz, int bool_elems) {
    sl_disp_ch(buf, bi, bufsz, '[');
    int n = arr ? arr->len : 0;
    for (int i = 0; i < n; i++) {
        if (i > 0) { sl_disp_ch(buf, bi, bufsz, ','); sl_disp_ch(buf, bi, bufsz, ' '); }
        SlValue v = sl_arr_getval(arr, i);
        /**
         * 布尔数组在 C 侧是 U8/I32（没有独立 tag）。静态元素类型是 bool 时
         * 由调用方传 `bool_elems=1`，否则 `[true false]` 会打成 `[1, 0]`。
         */
        if (bool_elems && (v.type == SL_INT || v.type == SL_BOOL)) {
            sl_disp_str(buf, bi, bufsz, v.ival ? "true" : "false");
        } else {
            sl_disp_value(v, buf, bi, bufsz);
        }
    }
    sl_disp_ch(buf, bi, bufsz, ']');
}

static void sl_disp_map(SlMap* map, char* buf, int* bi, int bufsz) {
    sl_disp_ch(buf, bi, bufsz, '{');
    int n = map ? map->len : 0;
    for (int i = 0; i < n; i++) {
        if (i > 0) { sl_disp_ch(buf, bi, bufsz, ','); sl_disp_ch(buf, bi, bufsz, ' '); }
        sl_disp_str(buf, bi, bufsz, map->keys[i]);
        sl_disp_str(buf, bi, bufsz, ": ");
        sl_disp_value(map->vals[i], buf, bi, bufsz);
    }
    sl_disp_ch(buf, bi, bufsz, '}');
}

static void sl_disp_value(SlValue v, char* buf, int* bi, int bufsz) {
    switch (v.type) {
        case SL_NULL: sl_disp_str(buf, bi, bufsz, "null"); break;
        case SL_BOOL: sl_disp_str(buf, bi, bufsz, v.ival ? "true" : "false"); break;
        case SL_INT: {
            char t[32];
            snprintf(t, sizeof t, "%lld", v.ival);
            sl_disp_str(buf, bi, bufsz, t);
            break;
        }
        case SL_DBL: {
            char t[64];
            sl_format_number(t, sizeof t, v.dval);
            sl_disp_str(buf, bi, bufsz, t);
            break;
        }
        case SL_STR: sl_disp_str(buf, bi, bufsz, v.sval); break;
        case SL_ARR: sl_disp_array(v.aval, buf, bi, bufsz, 0); break;
        case SL_MAP: sl_disp_map(v.mval, buf, bi, bufsz); break;
        case SL_FN: case SL_CLOSURE: sl_disp_str(buf, bi, bufsz, "[Function]"); break;
        case SL_PROMISE: sl_disp_str(buf, bi, bufsz, "<promise>"); break;
        default: sl_disp_str(buf, bi, bufsz, "null"); break;
    }
}

/** 动态值 → 打印文本（字符串直接返回，不拷贝）。 */
static const char* sl_display_str(SlValue v) {
    if (v.type == SL_STR) return v.sval ? v.sval : "";
    char* b = sl_disp_slot();
    int bi = 0;
    sl_disp_value(v, b, &bi, SL_DISP_BUFSZ);
    b[bi] = '\0';
    return b;
}

/**
 * 浮点 → 打印文本。走 `sl_format_number`（ECMAScript 最短往返），
 * 与解释器的 `String(x)` 逐字一致：`0.1+0.2` 是 `0.30000000000000004`，
 * 不是 `%.10g` 的 `0.3`。
 */
static const char* sl_display_number(double v) {
    char* b = sl_disp_slot();
    sl_format_number(b, SL_DISP_BUFSZ, v);
    return b;
}

/** 整个数组 → 打印文本；`bool_elems` 见 `sl_disp_array`。 */
static const char* sl_display_arr(SlArray* arr, int bool_elems) {
    char* b = sl_disp_slot();
    int bi = 0;
    sl_disp_array(arr, b, &bi, SL_DISP_BUFSZ, bool_elems);
    b[bi] = '\0';
    return b;
}

static const char* sl_display_map(SlMap* map) {
    char* b = sl_disp_slot();
    int bi = 0;
    sl_disp_map(map, b, &bi, SL_DISP_BUFSZ);
    b[bi] = '\0';
    return b;
}

static char* sl_toString_str(const char* s) { return strdup(s); }
static char* sl_toString_d(double val) { return sl_dtoa(val); }

/**
 * `toBinary / toOctal / toHex`：与解释器一致，带 `0b` / `0o` / `0x` 前缀，
 * 按 **32 位无符号**（JS 的 `n >>> 0`）解释输入。
 */
static char* sl_toBaseString(long long n, int base, char prefix, int upper) {
    unsigned int v = (unsigned int)n;
    const char* alphabet = upper ? "0123456789ABCDEF" : "0123456789abcdef";
    char digits[40];
    int i = 0;
    if (v == 0) digits[i++] = '0';
    while (v) { digits[i++] = alphabet[v % (unsigned)base]; v /= (unsigned)base; }
    char* out = (char*)malloc(i + 3);
    out[0] = '0';
    out[1] = prefix;
    for (int j = 0; j < i; j++) out[2 + j] = digits[i - 1 - j];
    out[2 + i] = '\0';
    return out;
}
static char* sl_toBinary(long long n) { return sl_toBaseString(n, 2, 'b', 0); }
static char* sl_toOctal(long long n) { return sl_toBaseString(n, 8, 'o', 0); }
static char* sl_toHex(long long n) { return sl_toBaseString(n, 16, 'x', 1); }

/** `parseBase("1010" 2)` —— 与解释器的 `parseInt(str, base)` 同口径。 */
static long long sl_parseBase(const char* s, long long base) {
    if (!s || base < 2 || base > 36) return 0;
    return sl_strtoll(s, NULL, (int)base);
}

static long long sl_isString(SlValue val) { return val.type == SL_STR ? 1 : 0; }
static long long sl_isMap(SlValue val) { return val.type == SL_MAP ? 1 : 0; }
static long long sl_isArray(SlValue val) { return val.type == SL_ARR ? 1 : 0; }
static long long sl_isNumber(SlValue val) { return (val.type == SL_INT || val.type == SL_DBL) ? 1 : 0; }

/**
 * VM 自举种子里由 JS 桥接层注入的数值 ABI，CLC 路径必须有同名符号。
 *
 * - `sl_isNaN(double)`：clamp / hypot / sign / sum_avg 的 NaN 归零。
 * - `sl_Number(long long)`：JS `Number(x)`，种子里实参都是数值。
 * - `sl_undefined`：种子中未定义值的 C 表示；这些种子只把它当空指针比较 /
 *   传给容器读取，用空对象指针即可保持判等语义。
 *
 * 注意：不要在这里补"未知方法兜底符号"。CLC 对未知对象的方法调用会生成
 * 同名 C 函数（`import "x" as m` 的别名成员访问也会走这条路），补上会把真实
 * 缺陷静默藏住；自举种子里的 `Number.isNaN` 已改写为
 * `type(x) == "number" && isNaN(x)`。
 */
static long long sl_isNaN(double x) { return x != x; }
static double sl_Number(long long x) { return (double)x; }
#define sl_undefined ((SlArray*)0)

static char* sl_format(const char* fmt, SlArray* args) {
    char* buf = (char*)malloc(8192);
    int bi = 0;
    int ai = 0;
    for (int i = 0; fmt[i] && bi < 8000; i++) {
        if (fmt[i] == '{' && fmt[i+1] == '}') {
            if (ai < args->len) {
                SlValue val = sl_arr_getval(args, ai++);
                if (val.type == SL_STR && val.sval) {
                    int slen = (int)strlen(val.sval);
                    if (bi + slen < 8000) { memcpy(buf + bi, val.sval, slen); bi += slen; }
                } else if (val.type == SL_DBL) {
                    /**
                     * `format("{}", x)` 是**唯一**不用 `String(number)` 的出口：
                     * 解释器这里刻意 `toFixed(6)`（见 interpreter.ts 的 `format`），
                     * 所以 `1/3` 给 `0.333333`。别改成 `sl_format_number`。
                     * 只把 snprintf 的返回值换成"实际写入长度"，避免截断时
                     * `bi` 冲过 8000 再 `buf[bi]='\0'` 写越界。
                     */
                    char nb[64];
                    int nl = snprintf(nb, sizeof nb, "%.6f", val.dval);
                    if (nl < 0) nl = 0;
                    if (nl >= (int)sizeof nb) nl = (int)sizeof nb - 1;
                    if (bi + nl < 8000) { memcpy(buf + bi, nb, nl); bi += nl; }
                } else {
                    /**
                     * 非浮点走**打印口径**（`sl_display_str`），不是 `%lld`：
                     * 解释器 `format` 的兜底是 `this.stringify(v)`，所以
                     * `format("{}", true)` 是 `true`（`%lld` 会给 1）、
                     * `format("{}", [1 2])` 是 `[1, 2]`、`null` 是 `null`。
                     */
                    const char* ds = sl_display_str(val);
                    int dl = (int)strlen(ds);
                    if (bi + dl < 8000) { memcpy(buf + bi, ds, dl); bi += dl; }
                }
            }
            i++;
        } else if (fmt[i] == '$' && fmt[i+1] >= '1' && fmt[i+1] <= '9') {
            /**
             * `$n` 编号占位：解释器 `format` 同样支持（`{}` 优先，`$n` 兜底），
             * 且这里用**完整** `String(number)`（`sl_display_str`），不套 `{}` 的
             * `toFixed(6)`。此前 CLC 只认 `{}`，`format("x$1y", 7)` 原样输出。
             */
            int num = 0;
            int j = i + 1;
            while (j < i + 10 && fmt[j] >= '0' && fmt[j] <= '9') {
                num = num * 10 + (fmt[j] - '0');
                j++;
            }
            if (num >= 1 && num <= args->len) {
                const char* ds = sl_display_str(sl_arr_getval(args, num - 1));
                int dl = (int)strlen(ds);
                if (bi + dl < 8000) { memcpy(buf + bi, ds, dl); bi += dl; }
            }
            i = j - 1;
        } else {
            buf[bi++] = fmt[i];
        }
    }
    buf[bi] = '\0';
    return buf;
}

static char* sl_getEnv(const char* key) {
    char* val = getenv(key);
    return val ? strdup(val) : strdup("");
}

static long long sl_setEnv(const char* key, const char* val) {
#ifdef _WIN32
    return _putenv_s(key, val) == 0 ? 1 : 0;
#else
    return setenv(key, val, 1) == 0 ? 1 : 0;
#endif
}

static SlArray* sl_args(int argc, char* argv[]) {
    SlArray* a = sl_arr_new(argc > 0 ? argc : 1);
    for (int i = 0; i < argc; i++) sl_arr_push(a, sl_str(strdup(argv[i])));
    return a;
}

static long long sl_str_eq(const char* a, const char* b) {
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    return strcmp(a, b) == 0 ? 1 : 0;
}

static long long sl_str_ne(const char* a, const char* b) {
    return sl_str_eq(a, b) ? 0 : 1;
}

/** 动态值相等（解释器 `==` 的 C 侧对应）：按运行时 tag 比较。 */
static long long sl_value_eq(SlValue a, SlValue b) {
    int aNum = a.type == SL_INT || a.type == SL_BOOL || a.type == SL_DBL;
    int bNum = b.type == SL_INT || b.type == SL_BOOL || b.type == SL_DBL;
    if (aNum && bNum) return sl_to_dbl(a) == sl_to_dbl(b) ? 1 : 0;
    if (a.type != b.type) return 0;
    switch (a.type) {
        case SL_NULL: return 1;
        case SL_INT:
        case SL_BOOL: return a.ival == b.ival ? 1 : 0;
        case SL_DBL: return a.dval == b.dval ? 1 : 0;
        case SL_STR: return sl_str_eq(a.sval, b.sval);
        case SL_ARR: return a.aval == b.aval ? 1 : 0;
        case SL_MAP: return a.mval == b.mval ? 1 : 0;
        default: return a.pval == b.pval ? 1 : 0;
    }
}


static long long sl_str_lt(const char* a, const char* b) {
    if (!a || !b) return 0;
    return strcmp(a, b) < 0 ? 1 : 0;
}

static long long sl_str_gt(const char* a, const char* b) {
    if (!a || !b) return 0;
    return strcmp(a, b) > 0 ? 1 : 0;
}

static long long sl_str_le(const char* a, const char* b) {
    if (!a || !b) return 0;
    return strcmp(a, b) <= 0 ? 1 : 0;
}

static long long sl_str_ge(const char* a, const char* b) {
    if (!a || !b) return 0;
    return strcmp(a, b) >= 0 ? 1 : 0;
}

static char* sl_str_replaceAll(const char* s, const char* old, const char* rep) {
    int slen = strlen(s);
    int olen = strlen(old);
    int rlen = strlen(rep);
    char* buf = (char*)malloc(slen * 4 + 1);
    int bi = 0;
    int i = 0;
    while (i <= slen - olen) {
        if (strncmp(s + i, old, olen) == 0) {
            memcpy(buf + bi, rep, rlen); bi += rlen;
            i += olen;
        } else {
            buf[bi++] = s[i++];
        }
    }
    while (i < slen) buf[bi++] = s[i++];
    buf[bi] = '\0';
    return buf;
}

/**
 * 闭包**返回值**的静态类型标签（`rtag`）。
 *
 * 调用点常常拿不到闭包的真实返回类型（闭包来自容器/形参：`rule(value)`），
 * 而 `fn` 的 C 返回类型固定是 `long long`。构造闭包时把**自己的返回类型**
 * 记在 `rtag` 里，未知返回类型的调用点就能用 `sl_closure_val` 把它还原成
 * 带 tag 的 `SlValue`（`SL_RET_BOX` 表示返回的已经是堆上 boxed 值）。
 * 省略 `rtag` 的复合字面量默认为 0（`SL_RET_INT`），与"返回值当整数用"
 * 的历史约定一致。
 */
#define SL_RET_INT 0
#define SL_RET_DBL 1
#define SL_RET_STR 2
#define SL_RET_ARR 3
#define SL_RET_MAP 4
#define SL_RET_PTR 5
#define SL_RET_BOX 6

typedef struct {
    long long (*fn)(void*, long long);
    void* ctx;
    int rtag;
} SlClosure;

typedef struct {
    long long (*fn2)(void*, long long, long long);
    void* ctx;
    int rtag;
} SlClosure2;

/* 3/4 参闭包 ABI（第二十五轮）：种子里的嵌套回调（isSafe(board row col)、
 * dfs(r c visited prevHeight)）需要与 SlClosure2 同构的扩展。 */
typedef struct {
    long long (*fn3)(void*, long long, long long, long long);
    void* ctx;
    int rtag;
} SlClosure3;

typedef struct {
    long long (*fn4)(void*, long long, long long, long long, long long);
    void* ctx;
    int rtag;
} SlClosure4;

/* 5 参闭包（第五十九轮）：`fn query(node start end l r)` 这类嵌套查询在
 * 对象字面量里被当作闭包字段，4 参 ABI 放不下。 */
typedef struct {
    long long (*fn5)(void*, long long, long long, long long, long long, long long);
    void* ctx;
    int rtag;
} SlClosure5;

/**
 * 6–8 参闭包（第六十一轮）：`fn advance(bodies dt2 dt3 dt4 dt5 dt6 dt7 nb)`
 * 这类物理/数值基准里的嵌套闭包，5 参 ABI 放不下，函数指针类型不兼容。
 */
typedef struct {
    long long (*fn6)(void*, long long, long long, long long, long long, long long, long long);
    void* ctx;
    int rtag;
} SlClosure6;

typedef struct {
    long long (*fn7)(void*, long long, long long, long long, long long, long long, long long, long long);
    void* ctx;
    int rtag;
} SlClosure7;

typedef struct {
    long long (*fn8)(void*, long long, long long, long long, long long, long long, long long, long long, long long);
    void* ctx;
    int rtag;
} SlClosure8;

static long long sl_closure_call1(SlClosure c, long long arg) {
    return c.fn(c.ctx, arg);
}

static long long sl_closure_call0(SlClosure c) {
    return c.fn(c.ctx, 0);
}

static long long sl_closure_call2(SlClosure2 c, long long a1, long long a2) {
    return c.fn2(c.ctx, a1, a2);
}

static long long sl_closure_call3(SlClosure3 c, long long a1, long long a2, long long a3) {
    return c.fn3(c.ctx, a1, a2, a3);
}

static long long sl_closure_call4(SlClosure4 c, long long a1, long long a2, long long a3, long long a4) {
    return c.fn4(c.ctx, a1, a2, a3, a4);
}

static long long sl_closure_call5(SlClosure5 c, long long a1, long long a2, long long a3, long long a4, long long a5) {
    return c.fn5(c.ctx, a1, a2, a3, a4, a5);
}

static long long sl_closure_call6(SlClosure6 c, long long a1, long long a2, long long a3, long long a4, long long a5, long long a6) {
    return c.fn6(c.ctx, a1, a2, a3, a4, a5, a6);
}

static long long sl_closure_call7(SlClosure7 c, long long a1, long long a2, long long a3, long long a4, long long a5, long long a6, long long a7) {
    return c.fn7(c.ctx, a1, a2, a3, a4, a5, a6, a7);
}

static long long sl_closure_call8(SlClosure8 c, long long a1, long long a2, long long a3, long long a4, long long a5, long long a6, long long a7, long long a8) {
    return c.fn8(c.ctx, a1, a2, a3, a4, a5, a6, a7, a8);
}

/**
 * **未知返回类型的闭包调用**：把 `long long` 位模式按 `rtag` 还原成
 * `SlValue`。`SL_RET_BOX` 表示闭包已经把值装在堆上返回（混合返回）。
 * 见 `SL_RET_*` 的说明。
 */
static inline SlValue sl_closure_val(long long r, int tag) {
    if (tag == SL_RET_BOX) return r ? *(SlValue*)(intptr_t)r : sl_null();
    SlValue v;
    switch (tag) {
        case SL_RET_DBL: v.type = SL_DBL; v.dval = (double)r; return v;
        case SL_RET_STR: v.type = SL_STR; v.sval = (char*)(intptr_t)r; return v;
        case SL_RET_ARR: v.type = SL_ARR; v.aval = (SlArray*)(intptr_t)r; return v;
        case SL_RET_MAP: v.type = SL_MAP; v.mval = (SlMap*)(intptr_t)r; return v;
        case SL_RET_PTR: v.type = SL_PTR; v.pval = (void*)(intptr_t)r; return v;
        default: v.type = SL_INT; v.ival = r; return v;
    }
}

/* 闭包值作为返回值（柯里化链）：C 的闭包 ABI 返回值固定是 long long，而
 * 闭包本身是 {fn, ctx} 结构体 —— 返回闭包时装进堆上的 boxed 指针，
 * 赋值给闭包变量时再解箱。 */
static long long sl_closure_box1(SlClosure c) {
    SlClosure* p = (SlClosure*)malloc(sizeof(SlClosure));
    *p = c;
    return (long long)(intptr_t)p;
}

/* **动态值作为闭包返回值**：混合返回（字符串 / 数字 / null）的闭包无法用
 * `long long` 静态表示，统一把 `SlValue` 装到堆上、以指针位模式返回；
 * 调用点再解引用（`(*((SlValue*)(uintptr_t)call))`）。 */
static inline long long sl_boxv_heap(SlValue v) {
    SlValue* p = (SlValue*)malloc(sizeof(SlValue));
    *p = v;
    return (long long)(intptr_t)p;
}

static SlClosure sl_closure_unbox1(long long v) {
    SlClosure* p = (SlClosure*)(intptr_t)v;
    SlClosure z; z.fn = 0; z.ctx = 0;
    return p ? *p : z;
}

/* 2..8 参闭包同样以"堆指针位模式"穿过 long long 形参（第六十七轮）。 */
#define SL_DEFINE_CLOSURE_BOX(N) \
static long long sl_closure_box##N(SlClosure##N c) { \
    SlClosure##N* p = (SlClosure##N*)malloc(sizeof(SlClosure##N)); \
    *p = c; \
    return (long long)(intptr_t)p; \
} \
static SlClosure##N sl_closure_unbox##N(long long v) { \
    SlClosure##N* p = (SlClosure##N*)(intptr_t)v; \
    SlClosure##N z; memset(&z, 0, sizeof(z)); \
    return p ? *p : z; \
}
SL_DEFINE_CLOSURE_BOX(2)
SL_DEFINE_CLOSURE_BOX(3)
SL_DEFINE_CLOSURE_BOX(4)
SL_DEFINE_CLOSURE_BOX(5)
SL_DEFINE_CLOSURE_BOX(6)
SL_DEFINE_CLOSURE_BOX(7)
SL_DEFINE_CLOSURE_BOX(8)

/**
 * ===================== 闭包形参的动态（SlValue）ABI =====================
 *
 * 历史问题：`SlClosure.fn` 的形参槽位是 `long long`，**静态类型信息被擦除**。
 * 被调方的形参若被推断成 `char*` / `SlArray*`，调用方传数字（`put(1 1)`、
 * `rule(123)`）时会被当成指针解引用（0x1）直接崩溃；反过来字符串传进
 * 数值形参也拿不到正确值。更糟的是 `type(x)` / `len(x)` 这类**动态**内置
 * 只能看到被推断出来的静态类型，`type("hi")` 被当成 `number`。
 *
 * 现在的约定：**槽位里放的是"栈上 `SlValue` 的地址"**（`long long` 位模式）。
 * 调用方用 `SL_ARGV(...)` 装箱（零堆分配，复合字面量存活到语句结束），
 * 被调方用 `sl_arg_*` 按自己的静态类型解箱；静态类型是 `SlValue` 时直接取值。
 * 返回值 ABI 不变（原始位模式 / `sl_boxv_heap` 堆指针）。
 */
static inline SlValue sl_arg_val(long long p) {
    return p ? *(SlValue*)(intptr_t)p : sl_null();
}
static inline const char* sl_arg_str(SlValue* p) {
    if (!p || p->type == SL_NULL) return NULL;
    if (p->type == SL_STR) return p->sval;
    if (p->type == SL_INT || p->type == SL_DBL || p->type == SL_BOOL) {
        /* 数字 / 布尔 → 静态环形缓冲的字符串（仅限调用内立即使用）。 */
        return sl_to_str(*p);
    }
    /**
     * 容器 / 指针：**保持历史位模式**。CLC 的元素类型推断偶尔把字符串元素
     * 判成 `SlMap*`（`sl_arr_getval(…).mval` 恰好与 `.sval` 共用同一块 union
     * 存储，指针位原样可取）。这些老路径能工作正是靠"位模式透传"，这里不能
     * 改成 JSON 字符串或 NULL（实测 scn_topological_sort 的 `visit(dep)`）。
     */
    switch (p->type) {
        case SL_ARR: return (const char*)(intptr_t)p->aval;
        case SL_MAP: return (const char*)(intptr_t)p->mval;
        case SL_PTR: return (const char*)(intptr_t)p->pval;
        case SL_FN:  return (const char*)(intptr_t)p->pval;
        case SL_CLOSURE: return (const char*)(intptr_t)p->pval;
        default: return NULL;
    }
}
/**
 * `long long` 形参的取值：数值按数值解箱，**指针类值保留位模式**。
 *
 * CLC 里 `long long` 常常是"未推断出具体类型"的默认，函数体会再把它强转回
 * `SlArray*` / `SlMap*`（`sl_arr_get(sl_arr, i)` 里 `sl_arr` 就是这种）。
 * 若这里对 ARR/MAP/PTR 走 `sl_to_int`（一律 0），这些指针就全变 NULL ——
 * 实测 scn_kth_element 的 `partition(arr left right)` 直接 0xC0000005。
 */
static inline long long sl_arg_int(SlValue* p) {
    if (!p) return 0;
    switch (p->type) {
        case SL_ARR: return (long long)(intptr_t)p->aval;
        case SL_MAP: return (long long)(intptr_t)p->mval;
        case SL_PTR: return (long long)(intptr_t)p->pval;
        case SL_STR: return (long long)(intptr_t)p->sval;
        case SL_FN:  return (long long)(intptr_t)p->pval;
        case SL_CLOSURE: return (long long)(intptr_t)p->pval;
        default: return sl_to_int(*p);
    }
}
static inline double sl_arg_dbl(SlValue* p) { return p ? sl_to_dbl(*p) : 0.0; }
static inline SlArray* sl_arg_arr(SlValue* p) { return (p && p->type == SL_ARR) ? p->aval : NULL; }
static inline struct SlMap_s* sl_arg_map(SlValue* p) { return (p && p->type == SL_MAP) ? p->mval : NULL; }
static inline void* sl_arg_ptr(SlValue* p) { return (p && (p->type == SL_PTR || p->type == SL_CLOSURE)) ? p->pval : NULL; }

/**
 * 把 `SlValue` 表达式装进栈上单元素数组并取地址（`long long` 位模式）。
 * 用可变参数宏：实参里常含 `(SlValue){ .type = …, .sval = … }` 这种
 * **顶层逗号**（花括号不保护宏实参），固定一参的宏会被拆成两个实参。
 */
#define SL_ARGV(...) ((long long)(intptr_t)(SlValue[]){ __VA_ARGS__ })

/** 按动态值 push：整数走快路径，其余走装箱。 */
static void sl_arr_push_v(SlArray* a, SlValue v) {
    if (v.type == SL_INT) sl_arr_push_int(a, v.ival);
    else sl_arr_push(a, v);
}

static SlArray* sl_arr_map_closure(SlArray* arr, SlClosure cl) {
    SlArray* result = sl_arr_new(arr->len > 0 ? arr->len : 16);
    for (int i = 0; i < arr->len; i++) {
        long long r = cl.fn(cl.ctx, SL_ARGV(sl_arr_getval(arr, i)));
        sl_arr_push_v(result, sl_closure_val(r, cl.rtag));
    }
    return result;
}

static SlArray* sl_arr_filter_closure(SlArray* arr, SlClosure cl) {
    SlArray* result = sl_arr_new(arr->len > 0 ? arr->len : 16);
    for (int i = 0; i < arr->len; i++) {
        long long r = cl.fn(cl.ctx, SL_ARGV(sl_arr_getval(arr, i)));
        if (sl_to_bool(sl_closure_val(r, cl.rtag))) sl_arr_push(result, sl_arr_getval(arr, i));
    }
    return result;
}

static long long sl_arr_reduce_closure(SlArray* arr, long long init, SlClosure2 cl) {
    long long acc = init;
    for (int i = 0; i < arr->len; i++) {
        long long r = cl.fn2(cl.ctx, SL_ARGV(sl_int(acc)), SL_ARGV(sl_arr_getval(arr, i)));
        acc = sl_to_int(sl_closure_val(r, cl.rtag));
    }
    return acc;
}

static SlArray* sl_arr_find_closure(SlArray* arr, SlClosure cl) {
    for (int i = 0; i < arr->len; i++) {
        long long r = cl.fn(cl.ctx, SL_ARGV(sl_arr_getval(arr, i)));
        if (sl_to_bool(sl_closure_val(r, cl.rtag))) { SlValue v = sl_arr_getval(arr, i); return sl_arr_from(&v, 1); }
    }
    return sl_arr_new(16);
}

static long long sl_arr_findIndex_closure(SlArray* arr, SlClosure cl) {
    for (int i = 0; i < arr->len; i++) {
        long long r = cl.fn(cl.ctx, SL_ARGV(sl_arr_getval(arr, i)));
        if (sl_to_bool(sl_closure_val(r, cl.rtag))) return (long long)i;
    }
    return -1;
}

static long long sl_arr_every_closure(SlArray* arr, SlClosure cl) {
    for (int i = 0; i < arr->len; i++) {
        long long r = cl.fn(cl.ctx, SL_ARGV(sl_arr_getval(arr, i)));
        if (!sl_to_bool(sl_closure_val(r, cl.rtag))) return 0;
    }
    return 1;
}

static long long sl_arr_some_closure(SlArray* arr, SlClosure cl) {
    for (int i = 0; i < arr->len; i++) {
        long long r = cl.fn(cl.ctx, SL_ARGV(sl_arr_getval(arr, i)));
        if (sl_to_bool(sl_closure_val(r, cl.rtag))) return 1;
    }
    return 0;
}

static void sl_arr_forEach_closure(SlArray* arr, SlClosure cl) {
    for (int i = 0; i < arr->len; i++) cl.fn(cl.ctx, SL_ARGV(sl_arr_getval(arr, i)));
}

#ifdef SL_GPU

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif

typedef void* cl_platform_id;
typedef void* cl_device_id;
typedef void* cl_context;
typedef void* cl_command_queue;
typedef void* cl_mem;
typedef void* cl_program;
typedef void* cl_kernel;
typedef unsigned int cl_uint;
typedef int cl_int;
typedef unsigned long long size_t;
/* ⚠️ 必须用 OpenCL 规范值，不能凭"名字顺序"自己编号。
 * 原先是 READ_ONLY=1 / WRITE_ONLY=2 / READ_WRITE=3 —— 而规范是
 * READ_WRITE=(1<<0)=1、WRITE_ONLY=(1<<1)=2、READ_ONLY=(1<<2)=4。
 * 于是 `CL_MEM_READ_WRITE`(3) 等于 READ_WRITE|WRITE_ONLY 的非法组合，
 * 用它建缓冲会直接返回 CL_INVALID_VALUE(-30)（设备常驻张量第一版就栽在这）。 */
#define CL_MEM_READ_WRITE 1
#define CL_MEM_WRITE_ONLY 2
#define CL_MEM_READ_ONLY 4
#define CL_MEM_COPY_HOST_PTR (1 << 5)
#define CL_TRUE 1
#define CL_FALSE 0
#define CL_DEVICE_TYPE_GPU 2
#define CL_DEVICE_TYPE_ALL 0xFFFFFFFF
#define CL_PROFILING_COMMAND_START 0
#define CL_PROFILING_COMMAND_END 1

typedef cl_int (*clGetPlatformIDs_t)(cl_uint, cl_platform_id*, cl_uint*);
typedef cl_int (*clGetDeviceIDs_t)(cl_platform_id, unsigned long long, cl_uint, cl_device_id*, cl_uint*);
typedef cl_context (*clCreateContext_t)(void*, cl_uint, cl_device_id*, void*, void*, cl_int*);
typedef cl_command_queue (*clCreateCommandQueue_t)(cl_context, cl_device_id, unsigned long long, cl_int*);
typedef cl_mem (*clCreateBuffer_t)(cl_context, unsigned long long, size_t, void*, cl_int*);
typedef cl_program (*clCreateProgramWithSource_t)(cl_context, cl_uint, const char**, const size_t*, cl_int*);
typedef cl_int (*clBuildProgram_t)(cl_program, cl_uint, cl_device_id*, const char*, void*, void*);
typedef cl_kernel (*clCreateKernel_t)(cl_program, const char*, cl_int*);
typedef cl_int (*clSetKernelArg_t)(cl_kernel, cl_uint, size_t, const void*);
typedef cl_int (*clEnqueueNDRangeKernel_t)(cl_command_queue, cl_kernel, cl_uint, const size_t*, const size_t*, const size_t*, cl_uint, const void*, void*);
typedef cl_int (*clEnqueueReadBuffer_t)(cl_command_queue, cl_mem, cl_uint, size_t, size_t, void*, cl_uint, const void*, void*);
typedef cl_int (*clEnqueueWriteBuffer_t)(cl_command_queue, cl_mem, cl_uint, size_t, size_t, const void*, cl_uint, const void*, void*);
typedef cl_int (*clFinish_t)(cl_command_queue);
typedef cl_int (*clReleaseMemObject_t)(cl_mem);
typedef cl_int (*clReleaseKernel_t)(cl_kernel);
typedef cl_int (*clReleaseProgram_t)(cl_program);
typedef cl_int (*clReleaseCommandQueue_t)(cl_command_queue);
typedef cl_int (*clReleaseContext_t)(cl_context);

static struct {
    int initialized;
    int available;
    cl_platform_id platform;
    cl_device_id device;
    cl_context ctx;
    cl_command_queue queue;
    clGetPlatformIDs_t GetPlatformIDs;
    clGetDeviceIDs_t GetDeviceIDs;
    clCreateContext_t CreateContext;
    clCreateCommandQueue_t CreateCommandQueue;
    clCreateBuffer_t CreateBuffer;
    clCreateProgramWithSource_t CreateProgramWithSource;
    clBuildProgram_t BuildProgram;
    clCreateKernel_t CreateKernel;
    clSetKernelArg_t SetKernelArg;
    clEnqueueNDRangeKernel_t EnqueueNDRangeKernel;
    clEnqueueReadBuffer_t EnqueueReadBuffer;
    clEnqueueWriteBuffer_t EnqueueWriteBuffer;
    clFinish_t Finish;
    clReleaseMemObject_t ReleaseMemObject;
    clReleaseKernel_t ReleaseKernel;
    clReleaseProgram_t ReleaseProgram;
    clReleaseCommandQueue_t ReleaseCommandQueue;
    clReleaseContext_t ReleaseContext;
} sl_gpu;

static void sl_gpu_init() {
    if (sl_gpu.initialized) return;
    sl_gpu.initialized = 1;
    sl_gpu.available = 0;

#ifdef _WIN32
    HMODULE h = LoadLibraryA("OpenCL.dll");
    if (!h) return;
    sl_gpu.GetPlatformIDs = (clGetPlatformIDs_t)GetProcAddress(h, "clGetPlatformIDs");
    sl_gpu.GetDeviceIDs = (clGetDeviceIDs_t)GetProcAddress(h, "clGetDeviceIDs");
    sl_gpu.CreateContext = (clCreateContext_t)GetProcAddress(h, "clCreateContext");
    sl_gpu.CreateCommandQueue = (clCreateCommandQueue_t)GetProcAddress(h, "clCreateCommandQueue");
    sl_gpu.CreateBuffer = (clCreateBuffer_t)GetProcAddress(h, "clCreateBuffer");
    sl_gpu.CreateProgramWithSource = (clCreateProgramWithSource_t)GetProcAddress(h, "clCreateProgramWithSource");
    sl_gpu.BuildProgram = (clBuildProgram_t)GetProcAddress(h, "clBuildProgram");
    sl_gpu.CreateKernel = (clCreateKernel_t)GetProcAddress(h, "clCreateKernel");
    sl_gpu.SetKernelArg = (clSetKernelArg_t)GetProcAddress(h, "clSetKernelArg");
    sl_gpu.EnqueueNDRangeKernel = (clEnqueueNDRangeKernel_t)GetProcAddress(h, "clEnqueueNDRangeKernel");
    sl_gpu.EnqueueReadBuffer = (clEnqueueReadBuffer_t)GetProcAddress(h, "clEnqueueReadBuffer");
    sl_gpu.EnqueueWriteBuffer = (clEnqueueWriteBuffer_t)GetProcAddress(h, "clEnqueueWriteBuffer");
    sl_gpu.Finish = (clFinish_t)GetProcAddress(h, "clFinish");
    sl_gpu.ReleaseMemObject = (clReleaseMemObject_t)GetProcAddress(h, "clReleaseMemObject");
    sl_gpu.ReleaseKernel = (clReleaseKernel_t)GetProcAddress(h, "clReleaseKernel");
    sl_gpu.ReleaseProgram = (clReleaseProgram_t)GetProcAddress(h, "clReleaseProgram");
    sl_gpu.ReleaseCommandQueue = (clReleaseCommandQueue_t)GetProcAddress(h, "clReleaseCommandQueue");
    sl_gpu.ReleaseContext = (clReleaseContext_t)GetProcAddress(h, "clReleaseContext");
#else
    void* h = dlopen("libOpenCL.so", 1);
    if (!h) return;
    sl_gpu.GetPlatformIDs = (clGetPlatformIDs_t)dlsym(h, "clGetPlatformIDs");
    sl_gpu.GetDeviceIDs = (clGetDeviceIDs_t)dlsym(h, "clGetDeviceIDs");
    sl_gpu.CreateContext = (clCreateContext_t)dlsym(h, "clCreateContext");
    sl_gpu.CreateCommandQueue = (clCreateCommandQueue_t)dlsym(h, "clCreateCommandQueue");
    sl_gpu.CreateBuffer = (clCreateBuffer_t)dlsym(h, "clCreateBuffer");
    sl_gpu.CreateProgramWithSource = (clCreateProgramWithSource_t)dlsym(h, "clCreateProgramWithSource");
    sl_gpu.BuildProgram = (clBuildProgram_t)dlsym(h, "clBuildProgram");
    sl_gpu.CreateKernel = (clCreateKernel_t)dlsym(h, "clCreateKernel");
    sl_gpu.SetKernelArg = (clSetKernelArg_t)dlsym(h, "clSetKernelArg");
    sl_gpu.EnqueueNDRangeKernel = (clEnqueueNDRangeKernel_t)dlsym(h, "clEnqueueNDRangeKernel");
    sl_gpu.EnqueueReadBuffer = (clEnqueueReadBuffer_t)dlsym(h, "clEnqueueReadBuffer");
    sl_gpu.EnqueueWriteBuffer = (clEnqueueWriteBuffer_t)dlsym(h, "clEnqueueWriteBuffer");
    sl_gpu.Finish = (clFinish_t)dlsym(h, "clFinish");
    sl_gpu.ReleaseMemObject = (clReleaseMemObject_t)dlsym(h, "clReleaseMemObject");
    sl_gpu.ReleaseKernel = (clReleaseKernel_t)dlsym(h, "clReleaseKernel");
    sl_gpu.ReleaseProgram = (clReleaseProgram_t)dlsym(h, "clReleaseProgram");
    sl_gpu.ReleaseCommandQueue = (clReleaseCommandQueue_t)dlsym(h, "clReleaseCommandQueue");
    sl_gpu.ReleaseContext = (clReleaseContext_t)dlsym(h, "clReleaseContext");
#endif
    if (!sl_gpu.GetPlatformIDs || !sl_gpu.GetDeviceIDs || !sl_gpu.CreateContext) return;

    cl_uint nplat = 0;
    if (sl_gpu.GetPlatformIDs(1, &sl_gpu.platform, &nplat) != 0 || nplat == 0) return;
    cl_uint ndev = 0;
    if (sl_gpu.GetDeviceIDs(sl_gpu.platform, CL_DEVICE_TYPE_GPU, 1, &sl_gpu.device, &ndev) != 0 || ndev == 0) {
        if (sl_gpu.GetDeviceIDs(sl_gpu.platform, CL_DEVICE_TYPE_ALL, 1, &sl_gpu.device, &ndev) != 0 || ndev == 0) return;
    }
    cl_int err = 0;
    sl_gpu.ctx = sl_gpu.CreateContext(NULL, 1, &sl_gpu.device, NULL, NULL, &err);
    if (err != 0 || !sl_gpu.ctx) return;
    sl_gpu.queue = sl_gpu.CreateCommandQueue(sl_gpu.ctx, sl_gpu.device, 0, &err);
    if (err != 0 || !sl_gpu.queue) { sl_gpu.ReleaseContext(sl_gpu.ctx); return; }
    sl_gpu.available = 1;
}

/* Every sl_gpu_* entry point must go through this: sl_gpu.available is only set by
   sl_gpu_init(), so testing the flag directly silently forced the CPU path whenever a
   GPU call happened before sl_gpu_available() had run. Defined here, right after
   sl_gpu_init(), because the sl_gpu_* entry points below call it. */
static int sl_gpu_ready() {
    sl_gpu_init();
    return sl_gpu.available;
}

static cl_program sl_gpu_compile(const char* source) {
    cl_int err = 0;
    const char* src = source;
    size_t len = strlen(source);
    cl_program prog = sl_gpu.CreateProgramWithSource(sl_gpu.ctx, 1, &src, &len, &err);
    if (err != 0 || !prog) return NULL;
    err = sl_gpu.BuildProgram(prog, 1, &sl_gpu.device, NULL, NULL, NULL);
    if (err != 0) { sl_gpu.ReleaseProgram(prog); return NULL; }
    return prog;
}

static long long sl_gpu_arr_sum(SlArray* a) {
    if (!sl_gpu_ready() || a->len < 1024) {
        long long s = 0;
        for (int i = 0; i < a->len; i++) s += sl_arr_get(a, i);
        return s;
    }
    int n = a->len;
    int* host = (int*)malloc(n * sizeof(int));
    for (int i = 0; i < n; i++) host[i] = (int)sl_arr_get(a, i);
    const char* src =
        "__kernel void gpu_sum(__global int* data, __global long long* out, int n) {\n"
        "    int gid = get_global_id(0);\n"
        "    long long s = 0;\n"
        "    for (int i = gid; i < n; i += get_global_size(0)) s += (long long)data[i];\n"
        "    out[gid] = s;\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { long long s = 0; for (int i = 0; i < n; i++) s += host[i]; free(host); return s; }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_sum", &err);
    cl_mem buf_in = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), host, &err);
    int wg = 256;
    long long* partial = (long long*)calloc(wg, sizeof(long long));
    cl_mem buf_out = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_WRITE_ONLY, wg * sizeof(long long), NULL, &err);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_in);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_out);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(int), &n);
    size_t global = wg;
    size_t local = 1;
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 1, NULL, &global, &local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_out, CL_TRUE, 0, wg * sizeof(long long), partial, 0, NULL, NULL);
    long long total = 0;
    for (int i = 0; i < wg; i++) total += partial[i];
    sl_gpu.ReleaseMemObject(buf_in);
    sl_gpu.ReleaseMemObject(buf_out);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(host);
    free(partial);
    return total;
}

static SlArray* sl_gpu_arr_map(SlArray* a, const char* op) {
    if (!sl_gpu_ready() || a->len < 1024) return NULL;
    int n = a->len;
    int* host = (int*)malloc(n * sizeof(int));
    for (int i = 0; i < n; i++) host[i] = (int)sl_arr_get(a, i);
    char src[1024];
    snprintf(src, sizeof(src),
        "__kernel void gpu_map(__global int* in, __global int* out, int n) {\n"
        "    int i = get_global_id(0);\n"
        "    if (i < n) out[i] = %s(in[i]);\n"
        "}\n", op);
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { free(host); return NULL; }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_map", &err);
    cl_mem buf_in = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), host, &err);
    int* result = (int*)malloc(n * sizeof(int));
    cl_mem buf_out = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_WRITE_ONLY, n * sizeof(int), NULL, &err);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_in);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_out);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(int), &n);
    size_t global = ((n + 255) / 256) * 256;
    size_t local = 256;
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 1, NULL, &global, &local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_out, CL_TRUE, 0, n * sizeof(int), result, 0, NULL, NULL);
    SlArray* out = sl_arr_new(n);
    sl_arr_ensure_enc(out, n, SL_ENC_I32);
    for (int i = 0; i < n; i++) sl_arr_push_int_fast(out, (long long)result[i]);
    sl_gpu.ReleaseMemObject(buf_in);
    sl_gpu.ReleaseMemObject(buf_out);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(host);
    free(result);
    return out;
}

/* ---- 动态 cuBLAS 路径 ----
 * 不引用 CUDA 头、不链接 cudart：运行时 LoadLibrary + GetProcAddress。
 * 找到就从 float32 GEMM 走 cuBLAS（与 PyTorch 同一条库），否则回落 OpenCL。
 */
typedef int (*cu_getcount_fn)(int*);
typedef int (*cu_malloc_fn)(void**, size_t);
typedef int (*cu_free_fn)(void*);
typedef int (*cu_memcpy_fn)(void*, const void*, size_t, int);
typedef int (*cu_sync_fn)(void);
typedef int (*cublas_create_fn)(void**);
typedef int (*cublas_destroy_fn)(void*);
typedef int (*cublas_setstream_fn)(void*, void*);
typedef int (*cublas_sgemm_fn)(void*, int, int, int, int, int,
                               const float*, const float*, int,
                               const float*, int,
                               const float*, float*, int);
/* 批量 GEMM：同一形状的 batch 个矩阵一次提交，消除逐头循环的调用开销。
 * strideA/B/C 是**元素**步长（long long，与 cublas 头文件一致）。 */
typedef int (*cublas_sgemm_strided_fn)(void*, int, int, int, int, int,
                                       const float*, const float*, int, long long,
                                       const float*, int, long long,
                                       const float*, float*, int, long long, int);
/* CUDA 13 头文件：CUBLAS_TF32_TENSOR_OP_MATH = 3。 */
typedef int (*cublas_setmath_fn)(void*, int);

static struct {
    int tried;
    int ok;
    HMODULE cudart;
    HMODULE cublas;
    void* handle;
    cu_getcount_fn getCount;
    cu_malloc_fn dMalloc;
    cu_free_fn dFree;
    cu_memcpy_fn dMemcpy;
    cu_sync_fn dSync;
    cublas_create_fn create;
    cublas_destroy_fn destroy;
    cublas_setstream_fn setStream;
    cublas_sgemm_fn sgemm;
    cublas_sgemm_strided_fn sgemmB;
} sl_cu;

/* CUDA tape 后端（实现见张量注册表之后）：默认关闭，SL_GPU_BACKEND=cuda 启用。 */
static int sl_ct_active(void);
static void* sl_ct_take(int n);
static void sl_ct_give(void* p, int n);
static int sl_ct_ready(void);

static HMODULE sl_load_any(const char* const* names, int n) {
    for (int i = 0; i < n; i++) {
        HMODULE h = LoadLibraryA(names[i]);
        if (h) return h;
    }
    return NULL;
}

/* 先按 PATH 里的裸名找，再按 %CUDA_PATH% 拼完整路径（v13 用 bin\x64，v12 用 bin）。 */
static HMODULE sl_load_cuda_dll(const char* name) {
    const char* bare[1] = { name };
    HMODULE h = sl_load_any(bare, 1);
    if (h) return h;
    char base[512];
    DWORD n = GetEnvironmentVariableA("CUDA_PATH", base, (DWORD)sizeof(base));
    if (n == 0 || n >= sizeof(base)) return NULL;
    char full[768];
    snprintf(full, sizeof(full), "%s\\bin\\x64\\%s", base, name);
    h = LoadLibraryA(full);
    if (h) return h;
    snprintf(full, sizeof(full), "%s\\bin\\%s", base, name);
    return LoadLibraryA(full);
}

static int sl_cublas_ready() {
    if (sl_cu.tried) return sl_cu.ok;
    sl_cu.tried = 1;
    const char* rt[3] = { "cudart64_13.dll", "cudart64_12.dll", "cudart64_11.dll" };
    for (int i = 0; i < 3 && !sl_cu.cudart; i++) sl_cu.cudart = sl_load_cuda_dll(rt[i]);
    if (!sl_cu.cudart) return 0;
    sl_cu.getCount = (cu_getcount_fn)GetProcAddress(sl_cu.cudart, "cudaGetDeviceCount");
    sl_cu.dMalloc = (cu_malloc_fn)GetProcAddress(sl_cu.cudart, "cudaMalloc");
    sl_cu.dFree = (cu_free_fn)GetProcAddress(sl_cu.cudart, "cudaFree");
    sl_cu.dMemcpy = (cu_memcpy_fn)GetProcAddress(sl_cu.cudart, "cudaMemcpy");
    sl_cu.dSync = (cu_sync_fn)GetProcAddress(sl_cu.cudart, "cudaDeviceSynchronize");
    if (!sl_cu.getCount || !sl_cu.dMalloc || !sl_cu.dFree || !sl_cu.dMemcpy || !sl_cu.dSync) return 0;
    int dev = 0;
    if (sl_cu.getCount(&dev) != 0 || dev == 0) return 0;
    const char* bl[4] = { "cublas64_13.dll", "cublas64_12.dll", "cublas64_11.dll", "cublas64_10.dll" };
    for (int i = 0; i < 4 && !sl_cu.cublas; i++) sl_cu.cublas = sl_load_cuda_dll(bl[i]);
    if (!sl_cu.cublas) return 0;
    sl_cu.create = (cublas_create_fn)GetProcAddress(sl_cu.cublas, "cublasCreate_v2");
    sl_cu.destroy = (cublas_destroy_fn)GetProcAddress(sl_cu.cublas, "cublasDestroy_v2");
    sl_cu.setStream = (cublas_setstream_fn)GetProcAddress(sl_cu.cublas, "cublasSetStream_v2");
    sl_cu.sgemm = (cublas_sgemm_fn)GetProcAddress(sl_cu.cublas, "cublasSgemm_v2");
    /* 批量 GEMM 是可选能力：老驱动/裁剪过的 cublas 可能没有，调用点自行兜底。 */
    sl_cu.sgemmB = (cublas_sgemm_strided_fn)GetProcAddress(sl_cu.cublas, "cublasSgemmStridedBatched");
    if (!sl_cu.sgemmB)
        sl_cu.sgemmB = (cublas_sgemm_strided_fn)GetProcAddress(sl_cu.cublas, "cublasSgemmStridedBatched_v2");
    if (!sl_cu.create || !sl_cu.sgemm) return 0;
    if (sl_cu.create(&sl_cu.handle) != 0 || !sl_cu.handle) return 0;
    if (sl_cu.setStream) sl_cu.setStream(sl_cu.handle, 0);
    /* 可选 TF32：Ampere 起的 FP32 GEMM 走张量核（精度约 10 位尾数）。
     * 默认关闭，`SL_CUBLAS_TF32=1` 打开；只影响 cuBLAS 调用，OpenCL 路径不变。 */
    {
        const char* tf = getenv("SL_CUBLAS_TF32");
        if (tf && (strcmp(tf, "1") == 0 || strcmp(tf, "true") == 0)) {
            cublas_setmath_fn setMath =
                (cublas_setmath_fn)GetProcAddress(sl_cu.cublas, "cublasSetMathMode");
            if (setMath) setMath(sl_cu.handle, 3);
        }
    }
    sl_cu.ok = 1;
    return 1;
}

/* 行主序 C(MxP)=A(MxN)*B(NxP)：按列主序调 cublasSgemm，C^T = B^T A^T。 */
static SlArray* sl_cublas_matmul_f32(SlArray* a, SlArray* b, int M, int N, int P) {
    if (M <= 0 || N <= 0 || P <= 0) return NULL;
    size_t an = (size_t)M * N, bn = (size_t)N * P, cn = (size_t)M * P;
    float* ha = (float*)malloc(an * sizeof(float));
    float* hb = (float*)malloc(bn * sizeof(float));
    float* hc = (float*)malloc(cn * sizeof(float));
    if (!ha || !hb || !hc) { free(ha); free(hb); free(hc); return NULL; }
    for (size_t i = 0; i < an; i++) ha[i] = (float)sl_arr_get_dbl(a, (int)i);
    for (size_t i = 0; i < bn; i++) hb[i] = (float)sl_arr_get_dbl(b, (int)i);
    float *da = NULL, *db = NULL, *dc = NULL;
    int ok = 1;
    if (sl_cu.dMalloc((void**)&da, an * sizeof(float)) != 0) ok = 0;
    if (ok && sl_cu.dMalloc((void**)&db, bn * sizeof(float)) != 0) ok = 0;
    if (ok && sl_cu.dMalloc((void**)&dc, cn * sizeof(float)) != 0) ok = 0;
    if (ok && sl_cu.dMemcpy(da, ha, an * sizeof(float), 1) != 0) ok = 0;   /* H2D=1 */
    if (ok && sl_cu.dMemcpy(db, hb, bn * sizeof(float), 1) != 0) ok = 0;
    const float alpha = 1.0f, beta = 0.0f;
    if (ok) {
        int rc = sl_cu.sgemm(sl_cu.handle, 0, 0, P, M, N, &alpha, db, P, da, N, &beta, dc, P);
        if (rc != 0) ok = 0;
    }
    if (ok && sl_cu.dSync() != 0) ok = 0;
    if (ok && sl_cu.dMemcpy(hc, dc, cn * sizeof(float), 2) != 0) ok = 0;   /* D2H=2 */
    if (da) sl_cu.dFree(da);
    if (db) sl_cu.dFree(db);
    if (dc) sl_cu.dFree(dc);
    free(ha);
    free(hb);
    SlArray* out = NULL;
    if (ok) {
        out = sl_arr_new((int)cn);
        for (size_t i = 0; i < cn; i++) sl_arr_push_dbl(out, (double)hc[i]);
    }
    free(hc);
    return out;
}

/* 设备常驻张量：handle 就是 device 指针（long long）。
 * 上传/下载各做一次 float32 转换与 H2D/D2H；中间算子全程留在显存。 */
static long long sl_gpu_upload(SlArray* a) {
    if (!sl_cublas_ready() || !a || a->len <= 0) return 0;
    size_t n = (size_t)a->len;
    float* h = (float*)malloc(n * sizeof(float));
    if (!h) return 0;
    for (size_t i = 0; i < n; i++) h[i] = (float)sl_arr_get_dbl(a, (int)i);
    void* d = NULL;
    if (sl_cu.dMalloc(&d, n * sizeof(float)) != 0) { free(h); return 0; }
    if (sl_cu.dMemcpy(d, h, n * sizeof(float), 1) != 0) { sl_cu.dFree(d); free(h); return 0; }
    free(h);
    return (long long)(size_t)d;
}

static SlArray* sl_gpu_download(long long handle, long long n) {
    if (!sl_cublas_ready() || handle == 0 || n <= 0) return sl_arr_new(1);
    float* h = (float*)malloc((size_t)n * sizeof(float));
    if (!h) return sl_arr_new(1);
    if (sl_cu.dMemcpy(h, (void*)(size_t)handle, (size_t)n * sizeof(float), 2) != 0) {
        free(h);
        return sl_arr_new(1);
    }
    SlArray* out = sl_arr_new((int)n);
    for (long long i = 0; i < n; i++) sl_arr_push_dbl(out, (double)h[i]);
    free(h);
    return out;
}

/* 设备常驻 GEMM：C = A(MxN) * B(NxP)，返回新的 device handle。 */
static long long sl_gpu_matmul_r(long long ha, long long hb, long long M, long long N, long long P) {
    if (!sl_cublas_ready() || ha == 0 || hb == 0 || M <= 0 || N <= 0 || P <= 0) return 0;
    void* dc = NULL;
    if (sl_cu.dMalloc(&dc, (size_t)(M * P) * sizeof(float)) != 0) return 0;
    const float alpha = 1.0f, beta = 0.0f;
    int rc = sl_cu.sgemm(sl_cu.handle, 0, 0, (int)P, (int)M, (int)N,
                         &alpha, (void*)(size_t)hb, (int)P,
                         (void*)(size_t)ha, (int)N,
                         &beta, dc, (int)P);
    if (rc != 0) { sl_cu.dFree(dc); return 0; }
    return (long long)(size_t)dc;
}

static long long sl_gpu_free(long long handle) {
    if (!sl_cublas_ready() || handle == 0) return 0;
    return sl_cu.dFree((void*)(size_t)handle) == 0 ? 1 : 0;
}

static long long sl_gpu_available() {
    if (sl_cublas_ready()) return 1;
    sl_gpu_init();
    return sl_gpu.available ? 1 : 0;
}

/* 2 = cuBLAS；3 = CUDA tape；1 = OpenCL；0 = 无 GPU（调用方会回落 CPU）。 */
static long long sl_gpu_backend() {
#ifdef _WIN32
    if (sl_ct_active()) return 3;
#endif
    if (sl_cublas_ready()) return 2;
    sl_gpu_init();
    return sl_gpu.available ? 1 : 0;
}

static SlArray* sl_gpu_arr_range(long long start, long long end, long long step) {
    if (!sl_gpu_ready()) return sl_arr_range(start, end, step);
    int n = (int)((end - start) / step);
    if (n <= 0) return sl_arr_new(16);
    if (n < 1024) return sl_arr_range(start, end, step);
    const char* src =
        "__kernel void gpu_range(__global int* out, int start, int step, int n) {\n"
        "    int i = get_global_id(0);\n"
        "    if (i < n) out[i] = start + i * step;\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) return sl_arr_range(start, end, step);
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_range", &err);
    int* result = (int*)malloc(n * sizeof(int));
    cl_mem buf_out = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_WRITE_ONLY, n * sizeof(int), NULL, &err);
    int istart = (int)start, istep = (int)step;
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_out);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(int), &istart);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(int), &istep);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &n);
    size_t global = ((n + 255) / 256) * 256;
    size_t local = 256;
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 1, NULL, &global, &local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_out, CL_TRUE, 0, n * sizeof(int), result, 0, NULL, NULL);
    SlArray* out = sl_arr_new(n);
    sl_arr_ensure_enc(out, n, SL_ENC_I32);
    for (int i = 0; i < n; i++) sl_arr_push_int_fast(out, (long long)result[i]);
    sl_gpu.ReleaseMemObject(buf_out);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(result);
    return out;
}

static SlArray* sl_gpu_arr_scale(SlArray* a, long long factor) {
    if (!sl_gpu_ready() || a->len < 1024) return NULL;
    int n = a->len;
    int* host = (int*)malloc(n * sizeof(int));
    for (int i = 0; i < n; i++) host[i] = (int)sl_arr_get(a, i);
    const char* src =
        "__kernel void gpu_scale(__global int* in, __global int* out, int factor, int n) {\n"
        "    int i = get_global_id(0);\n"
        "    if (i < n) out[i] = in[i] * factor;\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { free(host); return NULL; }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_scale", &err);
    cl_mem buf_in = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), host, &err);
    int* result = (int*)malloc(n * sizeof(int));
    cl_mem buf_out = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_WRITE_ONLY, n * sizeof(int), NULL, &err);
    int ifactor = (int)factor;
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_in);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_out);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(int), &ifactor);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &n);
    size_t global = ((n + 255) / 256) * 256;
    size_t local = 256;
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 1, NULL, &global, &local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_out, CL_TRUE, 0, n * sizeof(int), result, 0, NULL, NULL);
    SlArray* out = sl_arr_new(n);
    sl_arr_ensure_enc(out, n, SL_ENC_I32);
    for (int i = 0; i < n; i++) sl_arr_push_int_fast(out, (long long)result[i]);
    sl_gpu.ReleaseMemObject(buf_in);
    sl_gpu.ReleaseMemObject(buf_out);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(host);
    free(result);
    return out;
}

static SlArray* sl_gpu_arr_add(SlArray* a, SlArray* b) {
    if (!sl_gpu_ready() || a->len < 1024 || a->len != b->len) return NULL;
    int n = a->len;
    int* ha = (int*)malloc(n * sizeof(int));
    int* hb = (int*)malloc(n * sizeof(int));
    for (int i = 0; i < n; i++) { ha[i] = (int)sl_arr_get(a, i); hb[i] = (int)sl_arr_get(b, i); }
    const char* src =
        "__kernel void gpu_add(__global int* a, __global int* b, __global int* out, int n) {\n"
        "    int i = get_global_id(0);\n"
        "    if (i < n) out[i] = a[i] + b[i];\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { free(ha); free(hb); return NULL; }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_add", &err);
    cl_mem buf_a = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), ha, &err);
    cl_mem buf_b = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), hb, &err);
    int* result = (int*)malloc(n * sizeof(int));
    cl_mem buf_out = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_WRITE_ONLY, n * sizeof(int), NULL, &err);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_a);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_b);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(cl_mem), &buf_out);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &n);
    size_t global = ((n + 255) / 256) * 256;
    size_t local = 256;
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 1, NULL, &global, &local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_out, CL_TRUE, 0, n * sizeof(int), result, 0, NULL, NULL);
    SlArray* out = sl_arr_new(n);
    sl_arr_ensure_enc(out, n, SL_ENC_I32);
    for (int i = 0; i < n; i++) sl_arr_push_int_fast(out, (long long)result[i]);
    sl_gpu.ReleaseMemObject(buf_a);
    sl_gpu.ReleaseMemObject(buf_b);
    sl_gpu.ReleaseMemObject(buf_out);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(ha);
    free(hb);
    free(result);
    return out;
}

static SlArray* sl_gpu_arr_multiply(SlArray* a, SlArray* b) {
    if (!sl_gpu_ready() || a->len < 1024 || a->len != b->len) return NULL;
    int n = a->len;
    int* ha = (int*)malloc(n * sizeof(int));
    int* hb = (int*)malloc(n * sizeof(int));
    for (int i = 0; i < n; i++) { ha[i] = (int)sl_arr_get(a, i); hb[i] = (int)sl_arr_get(b, i); }
    const char* src =
        "__kernel void gpu_mul(__global int* a, __global int* b, __global int* out, int n) {\n"
        "    int i = get_global_id(0);\n"
        "    if (i < n) out[i] = a[i] * b[i];\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { free(ha); free(hb); return NULL; }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_mul", &err);
    cl_mem buf_a = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), ha, &err);
    cl_mem buf_b = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), hb, &err);
    int* result = (int*)malloc(n * sizeof(int));
    cl_mem buf_out = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_WRITE_ONLY, n * sizeof(int), NULL, &err);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_a);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_b);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(cl_mem), &buf_out);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &n);
    size_t global = ((n + 255) / 256) * 256;
    size_t local = 256;
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 1, NULL, &global, &local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_out, CL_TRUE, 0, n * sizeof(int), result, 0, NULL, NULL);
    SlArray* out = sl_arr_new(n);
    sl_arr_ensure_enc(out, n, SL_ENC_I32);
    for (int i = 0; i < n; i++) sl_arr_push_int_fast(out, (long long)result[i]);
    sl_gpu.ReleaseMemObject(buf_a);
    sl_gpu.ReleaseMemObject(buf_b);
    sl_gpu.ReleaseMemObject(buf_out);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(ha);
    free(hb);
    free(result);
    return out;
}

static long long sl_gpu_arr_dot(SlArray* a, SlArray* b) {
    if (!sl_gpu_ready() || a->len < 1024 || a->len != b->len) {
        long long s = 0;
        for (int i = 0; i < a->len && i < b->len; i++) s += sl_arr_get(a, i) * sl_arr_get(b, i);
        return s;
    }
    int n = a->len;
    int* ha = (int*)malloc(n * sizeof(int));
    int* hb = (int*)malloc(n * sizeof(int));
    for (int i = 0; i < n; i++) { ha[i] = (int)sl_arr_get(a, i); hb[i] = (int)sl_arr_get(b, i); }
    const char* src =
        "__kernel void gpu_dot(__global int* a, __global int* b, __global long long* out, int n) {\n"
        "    int gid = get_global_id(0);\n"
        "    long long s = 0;\n"
        "    for (int i = gid; i < n; i += get_global_size(0)) s += (long long)a[i] * b[i];\n"
        "    out[gid] = s;\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { long long s = 0; for (int i = 0; i < n; i++) s += (long long)ha[i] * hb[i]; free(ha); free(hb); return s; }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_dot", &err);
    cl_mem buf_a = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), ha, &err);
    cl_mem buf_b = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, n * sizeof(int), hb, &err);
    int wg = 256;
    long long* partial = (long long*)calloc(wg, sizeof(long long));
    cl_mem buf_out = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_WRITE_ONLY, wg * sizeof(long long), NULL, &err);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_a);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_b);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(cl_mem), &buf_out);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &n);
    size_t global = wg;
    size_t local = 1;
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 1, NULL, &global, &local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_out, CL_TRUE, 0, wg * sizeof(long long), partial, 0, NULL, NULL);
    long long total = 0;
    for (int i = 0; i < wg; i++) total += partial[i];
    sl_gpu.ReleaseMemObject(buf_a);
    sl_gpu.ReleaseMemObject(buf_b);
    sl_gpu.ReleaseMemObject(buf_out);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(ha);
    free(hb);
    free(partial);
    return total;
}

#define SL_GPU_POOL_SIZE 16
static struct {
    cl_mem bufs[SL_GPU_POOL_SIZE];
    int sizes[SL_GPU_POOL_SIZE];
    int used[SL_GPU_POOL_SIZE];
    int count;
} sl_gpu_pool;

static cl_mem sl_gpu_pool_alloc(cl_context ctx, unsigned long long flags, int bytes, void* host) {
    for (int i = 0; i < sl_gpu_pool.count; i++) {
        if (!sl_gpu_pool.used[i] && sl_gpu_pool.sizes[i] >= bytes) {
            sl_gpu_pool.used[i] = 1;
            if (host) sl_gpu.EnqueueWriteBuffer(sl_gpu.queue, sl_gpu_pool.bufs[i], CL_TRUE, 0, bytes, host, 0, NULL, NULL);
            return sl_gpu_pool.bufs[i];
        }
    }
    cl_int err = 0;
    cl_mem buf = sl_gpu.CreateBuffer(ctx, flags, bytes, host, &err);
    if (err != 0 || !buf) return NULL;
    if (sl_gpu_pool.count < SL_GPU_POOL_SIZE) {
        sl_gpu_pool.bufs[sl_gpu_pool.count] = buf;
        sl_gpu_pool.sizes[sl_gpu_pool.count] = bytes;
        sl_gpu_pool.used[sl_gpu_pool.count] = 1;
        sl_gpu_pool.count++;
    }
    return buf;
}

static void sl_gpu_pool_release(cl_mem buf) {
    for (int i = 0; i < sl_gpu_pool.count; i++) {
        if (sl_gpu_pool.bufs[i] == buf) {
            sl_gpu_pool.used[i] = 0;
            return;
        }
    }
    sl_gpu.ReleaseMemObject(buf);
}

static void sl_gpu_pool_cleanup() {
    for (int i = 0; i < sl_gpu_pool.count; i++) {
        sl_gpu.ReleaseMemObject(sl_gpu_pool.bufs[i]);
    }
    sl_gpu_pool.count = 0;
}

static SlArray* sl_gpu_matmul(SlArray* a, SlArray* b, int M, int N, int P) {
    if (!sl_gpu_ready()) return NULL;
    int aSz = M * N, bSz = N * P, cSz = M * P;
    int* ha = (int*)malloc(aSz * sizeof(int));
    int* hb = (int*)malloc(bSz * sizeof(int));
    for (int i = 0; i < aSz; i++) ha[i] = (int)sl_arr_get(a, i);
    for (int i = 0; i < bSz; i++) hb[i] = (int)sl_arr_get(b, i);
    const char* src =
        "__kernel void gpu_matmul(__global int* A, __global int* B, __global int* C, int M, int N, int P) {\n"
        "    int row = get_global_id(0);\n"
        "    int col = get_global_id(1);\n"
        "    if (row < M && col < P) {\n"
        "        int sum = 0;\n"
        "        for (int k = 0; k < N; k++) sum += A[row * N + k] * B[k * P + col];\n"
        "        C[row * P + col] = sum;\n"
        "    }\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { free(ha); free(hb); return NULL; }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_matmul", &err);
    cl_mem buf_a = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, aSz * sizeof(int), ha);
    cl_mem buf_b = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, bSz * sizeof(int), hb);
    int* result = (int*)malloc(cSz * sizeof(int));
    cl_mem buf_c = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_WRITE_ONLY, cSz * sizeof(int), NULL);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_a);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_b);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(cl_mem), &buf_c);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(kernel, 4, sizeof(int), &N);
    sl_gpu.SetKernelArg(kernel, 5, sizeof(int), &P);
    size_t global[2] = { ((M + 15) / 16) * 16, ((P + 15) / 16) * 16 };
    size_t local[2] = { 16, 16 };
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 2, NULL, global, local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_c, CL_TRUE, 0, cSz * sizeof(int), result, 0, NULL, NULL);
    SlArray* out = sl_arr_new(cSz);
    sl_arr_ensure_enc(out, cSz, SL_ENC_I32);
    for (int i = 0; i < cSz; i++) sl_arr_push_int_fast(out, (long long)result[i]);
    sl_gpu_pool_release(buf_a);
    sl_gpu_pool_release(buf_b);
    sl_gpu_pool_release(buf_c);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(ha);
    free(hb);
    free(result);
    return out;
}

static SlArray* sl_gpu_matmul_tiled(SlArray* a, SlArray* b, int M, int N, int P) {
    if (!sl_gpu_ready()) return NULL;
    int aSz = M * N, bSz = N * P, cSz = M * P;
    int* ha = (int*)malloc(aSz * sizeof(int));
    int* hb = (int*)malloc(bSz * sizeof(int));
    for (int i = 0; i < aSz; i++) ha[i] = (int)sl_arr_get(a, i);
    for (int i = 0; i < bSz; i++) hb[i] = (int)sl_arr_get(b, i);
    const char* src =
        "__kernel void gpu_matmul_tiled(__global int* A, __global int* B, __global int* C, int N, int P, __local int* Asub, __local int* Bsub) {\n"
        "    int row = get_global_id(0);\n"
        "    int col = get_global_id(1);\n"
        "    int localRow = get_local_id(0);\n"
        "    int localCol = get_local_id(1);\n"
        "    int sum = 0;\n"
        "    int TILE = 16;\n"
        "    for (int t = 0; t < (N + TILE - 1) / TILE; t++) {\n"
        "        int aCol = t * TILE + localCol;\n"
        "        int bRow = t * TILE + localRow;\n"
        "        Asub[localRow * TILE + localCol] = (row < M && aCol < N) ? A[row * N + aCol] : 0;\n"
        "        Bsub[localRow * TILE + localCol] = (bRow < N && col < P) ? B[bRow * P + col] : 0;\n"
        "        barrier(CLK_LOCAL_MEM_FENCE);\n"
        "        for (int k = 0; k < TILE; k++) sum += Asub[localRow * TILE + k] * Bsub[k * TILE + localCol];\n"
        "        barrier(CLK_LOCAL_MEM_FENCE);\n"
        "    }\n"
        "    if (row < M && col < P) C[row * P + col] = sum;\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { free(ha); free(hb); return sl_gpu_matmul(a, b, M, N, P); }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_matmul_tiled", &err);
    cl_mem buf_a = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, aSz * sizeof(int), ha);
    cl_mem buf_b = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, bSz * sizeof(int), hb);
    int* result = (int*)malloc(cSz * sizeof(int));
    cl_mem buf_c = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_WRITE_ONLY, cSz * sizeof(int), NULL);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_a);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_b);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(cl_mem), &buf_c);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(kernel, 4, sizeof(int), &P);
    sl_gpu.SetKernelArg(kernel, 5, 16 * 16 * sizeof(int), NULL);
    sl_gpu.SetKernelArg(kernel, 6, 16 * 16 * sizeof(int), NULL);
    size_t global[2] = { ((M + 15) / 16) * 16, ((P + 15) / 16) * 16 };
    size_t local[2] = { 16, 16 };
    sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 2, NULL, global, local, 0, NULL, NULL);
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_c, CL_TRUE, 0, cSz * sizeof(int), result, 0, NULL, NULL);
    SlArray* out = sl_arr_new(cSz);
    sl_arr_ensure_enc(out, cSz, SL_ENC_I32);
    for (int i = 0; i < cSz; i++) sl_arr_push_int_fast(out, (long long)result[i]);
    sl_gpu_pool_release(buf_a);
    sl_gpu_pool_release(buf_b);
    sl_gpu_pool_release(buf_c);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(ha);
    free(hb);
    free(result);
    return out;
}

/* ---- 浮点（float32）GPU 矩阵乘 ----
 * 语义：a、b 是行主序展平数组，C = A(MxN) * B(NxP)，返回展平 double 数组。
 * GPU 不可用 / 内核编译失败时回落到 CPU 三重循环，保证结果永远正确。
 */
static SlArray* sl_matmul_flat_fallback(SlArray* a, SlArray* b, int M, int N, int P, const char* fn) {
    if (M <= 0 || N <= 0 || P <= 0) sl_mat_fail(fn);
    SlArray* out = sl_arr_new(M * P);
    for (int i = 0; i < M; i++) {
        for (int j = 0; j < P; j++) {
            double acc = 0.0;
            for (int k = 0; k < N; k++)
                acc += sl_arr_get_dbl(a, i * N + k) * sl_arr_get_dbl(b, k * P + j);
            sl_arr_push_dbl(out, acc);
        }
    }
    return out;
}

static SlArray* sl_gpu_matmul_f32_tiled(SlArray* a, SlArray* b, int M, int N, int P);

/* 内核缓存：OpenCL 程序编译一次约 5–15 ms，每次都编译会把 GPU 基准
   变成"编译基准"。按内核名缓存 program + kernel，调用只重新 SetKernelArg。 */
static cl_program sl_gpu_prog_f32 = NULL;
static cl_kernel sl_gpu_kern_f32 = NULL;
static cl_program sl_gpu_prog_f32_t = NULL;
static cl_kernel sl_gpu_kern_f32_t = NULL;

static SlArray* sl_gpu_matmul_f32(SlArray* a, SlArray* b, int M, int N, int P) {
    if (sl_cublas_ready()) {
        SlArray* r = sl_cublas_matmul_f32(a, b, M, N, P);
        if (r) return r;
    }
    if (!sl_gpu_ready()) return sl_matmul_flat_fallback(a, b, M, N, P, "gpuMatmulF32()");
    int aSz = M * N, bSz = N * P, cSz = M * P;
    float* ha = (float*)malloc((size_t)aSz * sizeof(float));
    float* hb = (float*)malloc((size_t)bSz * sizeof(float));
    float* hc = (float*)malloc((size_t)cSz * sizeof(float));
    if (!ha || !hb || !hc) { free(ha); free(hb); free(hc); return sl_matmul_flat_fallback(a, b, M, N, P, "gpuMatmulF32()"); }
    for (int i = 0; i < aSz; i++) ha[i] = (float)sl_arr_get_dbl(a, i);
    for (int i = 0; i < bSz; i++) hb[i] = (float)sl_arr_get_dbl(b, i);
    const char* src =
        "__kernel void gpu_matmul_f32(__global float* A, __global float* B, __global float* C, int M, int N, int P) {\n"
        "    int row = get_global_id(0);\n"
        "    int col = get_global_id(1);\n"
        "    if (row < M && col < P) {\n"
        "        float s = 0.0f;\n"
        "        for (int k = 0; k < N; k++) s += A[row * N + k] * B[k * P + col];\n"
        "        C[row * P + col] = s;\n"
        "    }\n"
        "}\n";
    if (!sl_gpu_kern_f32) {
        cl_program prog = sl_gpu_compile(src);
        if (!prog) { free(ha); free(hb); free(hc); return sl_matmul_flat_fallback(a, b, M, N, P, "gpuMatmulF32()"); }
        cl_int cerr = 0;
        sl_gpu_kern_f32 = sl_gpu.CreateKernel(prog, "gpu_matmul_f32", &cerr);
        if (cerr != 0 || !sl_gpu_kern_f32) {
            if (sl_gpu_kern_f32) sl_gpu.ReleaseKernel(sl_gpu_kern_f32);
            sl_gpu.ReleaseProgram(prog);
            sl_gpu_kern_f32 = NULL;
            free(ha); free(hb); free(hc);
            return sl_matmul_flat_fallback(a, b, M, N, P, "gpuMatmulF32()");
        }
        sl_gpu_prog_f32 = prog;   /* 持有 program 引用，内核长期复用 */
    }
    cl_kernel kernel = sl_gpu_kern_f32;
    cl_int err = 0;
    cl_mem buf_a = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, aSz * (int)sizeof(float), ha);
    cl_mem buf_b = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, bSz * (int)sizeof(float), hb);
    cl_mem buf_c = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_WRITE_ONLY, cSz * (int)sizeof(float), NULL);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_a);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_b);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(cl_mem), &buf_c);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(kernel, 4, sizeof(int), &N);
    sl_gpu.SetKernelArg(kernel, 5, sizeof(int), &P);
    size_t global[2] = { ((M + 15) / 16) * 16, ((P + 15) / 16) * 16 };
    size_t local[2] = { 16, 16 };
    err = sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 2, NULL, global, local, 0, NULL, NULL);
    if (err != 0) {
        free(ha); free(hb); free(hc);
        return sl_matmul_flat_fallback(a, b, M, N, P, "gpuMatmulF32()");
    }
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_c, CL_TRUE, 0, cSz * (int)sizeof(float), hc, 0, NULL, NULL);
    SlArray* out = sl_arr_new(cSz);
    for (int i = 0; i < cSz; i++) sl_arr_push_dbl(out, (double)hc[i]);
    sl_gpu_pool_release(buf_a);
    sl_gpu_pool_release(buf_b);
    sl_gpu_pool_release(buf_c);
    free(ha); free(hb); free(hc);
    return out;
}

/* 16x16 共享内存分块版本；小矩阵用非分块即可。 */
static SlArray* sl_gpu_matmul_f32_tiled(SlArray* a, SlArray* b, int M, int N, int P) {
    if (M < 64 || P < 64) return sl_gpu_matmul_f32(a, b, M, N, P);
    if (sl_cublas_ready()) {
        SlArray* r = sl_cublas_matmul_f32(a, b, M, N, P);
        if (r) return r;
    }
    if (!sl_gpu_ready()) return sl_matmul_flat_fallback(a, b, M, N, P, "gpuMatmulF32Tiled()");
    int aSz = M * N, bSz = N * P, cSz = M * P;
    float* ha = (float*)malloc((size_t)aSz * sizeof(float));
    float* hb = (float*)malloc((size_t)bSz * sizeof(float));
    float* hc = (float*)malloc((size_t)cSz * sizeof(float));
    if (!ha || !hb || !hc) { free(ha); free(hb); free(hc); return sl_gpu_matmul_f32(a, b, M, N, P); }
    for (int i = 0; i < aSz; i++) ha[i] = (float)sl_arr_get_dbl(a, i);
    for (int i = 0; i < bSz; i++) hb[i] = (float)sl_arr_get_dbl(b, i);
    const char* src =
        "__kernel void gpu_matmul_f32_tiled(__global float* A, __global float* B, __global float* C, int M, int N, int P, __local float* Asub, __local float* Bsub) {\n"
        "    int row = get_global_id(0);\n"
        "    int col = get_global_id(1);\n"
        "    int lr = get_local_id(0);\n"
        "    int lc = get_local_id(1);\n"
        "    float sum = 0.0f;\n"
        "    const int TILE = 16;\n"
        "    int nt = (N + TILE - 1) / TILE;\n"
        "    for (int t = 0; t < nt; t++) {\n"
        "        int ak = t * TILE + lc;\n"
        "        int bk = t * TILE + lr;\n"
        "        Asub[lr * TILE + lc] = (row < M && ak < N) ? A[row * N + ak] : 0.0f;\n"
        "        Bsub[lr * TILE + lc] = (bk < N && col < P) ? B[bk * P + col] : 0.0f;\n"
        "        barrier(CLK_LOCAL_MEM_FENCE);\n"
        "        for (int k = 0; k < TILE; k++) sum += Asub[lr * TILE + k] * Bsub[k * TILE + lc];\n"
        "        barrier(CLK_LOCAL_MEM_FENCE);\n"
        "    }\n"
        "    if (row < M && col < P) C[row * P + col] = sum;\n"
        "}\n";
    cl_program prog = sl_gpu_compile(src);
    if (!prog) { free(ha); free(hb); free(hc); return sl_gpu_matmul_f32(a, b, M, N, P); }
    cl_int err = 0;
    cl_kernel kernel = sl_gpu.CreateKernel(prog, "gpu_matmul_f32_tiled", &err);
    cl_mem buf_a = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, aSz * (int)sizeof(float), ha);
    cl_mem buf_b = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_READ_ONLY | CL_MEM_COPY_HOST_PTR, bSz * (int)sizeof(float), hb);
    cl_mem buf_c = sl_gpu_pool_alloc(sl_gpu.ctx, CL_MEM_WRITE_ONLY, cSz * (int)sizeof(float), NULL);
    sl_gpu.SetKernelArg(kernel, 0, sizeof(cl_mem), &buf_a);
    sl_gpu.SetKernelArg(kernel, 1, sizeof(cl_mem), &buf_b);
    sl_gpu.SetKernelArg(kernel, 2, sizeof(cl_mem), &buf_c);
    sl_gpu.SetKernelArg(kernel, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(kernel, 4, sizeof(int), &N);
    sl_gpu.SetKernelArg(kernel, 5, sizeof(int), &P);
    sl_gpu.SetKernelArg(kernel, 6, 16 * 16 * (int)sizeof(float), NULL);
    sl_gpu.SetKernelArg(kernel, 7, 16 * 16 * (int)sizeof(float), NULL);
    size_t global[2] = { ((M + 15) / 16) * 16, ((P + 15) / 16) * 16 };
    size_t local[2] = { 16, 16 };
    err = sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kernel, 2, NULL, global, local, 0, NULL, NULL);
    if (err != 0) {
        sl_gpu.ReleaseKernel(kernel);
        sl_gpu.ReleaseProgram(prog);
        free(ha); free(hb); free(hc);
        return sl_gpu_matmul_f32(a, b, M, N, P);
    }
    sl_gpu.Finish(sl_gpu.queue);
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, buf_c, CL_TRUE, 0, cSz * (int)sizeof(float), hc, 0, NULL, NULL);
    SlArray* out = sl_arr_new(cSz);
    for (int i = 0; i < cSz; i++) sl_arr_push_dbl(out, (double)hc[i]);
    sl_gpu_pool_release(buf_a);
    sl_gpu_pool_release(buf_b);
    sl_gpu_pool_release(buf_c);
    sl_gpu.ReleaseKernel(kernel);
    sl_gpu.ReleaseProgram(prog);
    free(ha); free(hb); free(hc);
    return out;
}

/* ================= 设备常驻张量（OpenCL float32） =================
 *
 * 与 cuBLAS 常驻 API（`gpuUpload`/`gpuMatmulR`）并行的一套接口：
 *
 *   - cuBLAS 那套只做「一次 GEMM」，handle 是 CUdeviceptr；
 *   - 这一套把**整条训练链**（GEMM → bias → ReLU → softmax-CE → 反向 → AdamW）
 *     都留在显存里，handle 是注册表下标（小整数），只在初始化与 epoch 边界搬运。
 *
 * 为什么是 OpenCL：cuBLAS 只提供 GEMM，elementwise 需要自定义 kernel；
 * 本机没有可用的 nvrtc/cl.exe（CUDA 13 只装了 nvcc 壳、没有设备端编译器），
 * 而 OpenCL 的运行时编译 + 内核缓存（`sl_gpu_compile`）已经在用。
 *
 * 精度：全程 float32。权重/激活/梯度都是 fp32，与 PyTorch 默认一致；
 * 解释器与 CLC 的 double 路径仍用于对照（见 bench/nn/gpu_mlp_train.seed）。
 */
#define SL_GT_MAX 16384

/**
 * **失败原因码**（`gpuTensorError()` 读取，读后清零）。
 *
 * 所有算子失败时返回 0（CE 返回 -1），单看返回值分不清"handle 无效"、
 * "形状写错"还是"设备不可用"。错误码把原因留到语言层，配合 §14.2 的表。
 */
#define SL_GT_E_OK      0
#define SL_GT_E_HANDLE  1   /* handle 无效 / 已释放 */
#define SL_GT_E_SHAPE   2   /* 形状/长度不匹配 */
#define SL_GT_E_NOGPU   3   /* OpenCL 不可用，或内核编译/创建失败 */
#define SL_GT_E_FULL    4   /* 张量注册表满（SL_GT_MAX 个未释放） */
#define SL_GT_E_ENQUEUE 5   /* 内核入队失败 */
#define SL_GT_E_ALLOC   6   /* 设备缓冲申请失败 */

static int sl_gt_err = 0;
static void sl_gt_set_err(int e) { sl_gt_err = e; }

/* 下面几个函数互相调用（col2im 失败时要释放刚登记的缓冲），先给原型。 */
static long long sl_gpu_tensor_free(long long h);

typedef struct {
    cl_mem mem;
    int n;        /* 元素个数（用于形状校验） */
    int used;
} sl_gt_slot;

static sl_gt_slot sl_gt_slots[SL_GT_MAX];
static int sl_gt_high = 0;          /* 已分配过的槽位上界（含已释放） */
static int sl_gt_used = 0;          /* 当前占用的槽位数 */
static int sl_gt_peak = 0;          /* 运行以来的峰值占用（用于容量评估） */

/**
 * **设备缓冲池**（2026-11-28）。
 *
 * 训练循环每步创建/销毁 30~40 个 `cl_mem`；`clCreateBuffer` 与
 * `clReleaseMemObject` 在部分驱动上是同步且昂贵的调用（实测 MNIST CNN
 * 单步 30+ 次建/销，占掉相当比例的步时）。这些缓冲**尺寸每步完全相同**，
 * 于是按元素数精确匹配复用即可：第一次走真正的 CreateBuffer，之后全部命中。
 *
 * 复用安全性：
 *  - 队列是 in-order，池中缓冲只会在"旧内核已入队、新内核排在它们之后"
 *    的时间窗内被取走，读写顺序由队列保证；
 *  - 所有算子都会**全量写**自己的输出缓冲（im2col/maxpool/permute/
 *    matmul/fill0/col2im），所以旧内容不需要清除；
 *  - 只回收"临时张量"尺寸的块（≤ 32MB/块），数据集这类一次性大缓冲
 *    直接释放，避免无谓占用显存；总回收量再设 512MB 上限。
 */
#ifndef SL_GT_POOL_MAX
#define SL_GT_POOL_MAX 256                                    /* 池内最多块数 */
#endif
#ifndef SL_GT_POOL_MAX_ELEM
#define SL_GT_POOL_MAX_ELEM (8 * 1024 * 1024)                 /* 单块 ≤ 32MB 才回收 */
#endif
#ifndef SL_GT_POOL_MAX_BYTES
#define SL_GT_POOL_MAX_BYTES ((size_t)512 * 1024 * 1024)      /* 池总量上限 */
#endif

static struct { cl_mem mem; int n; } sl_gt_pool[SL_GT_POOL_MAX];
static int sl_gt_pool_count = 0;
static size_t sl_gt_pool_bytes = 0;

/* CUDA tape 后端（实现见张量注册表之后）：默认关闭，SL_GPU_BACKEND=cuda 启用。 */
static int sl_ct_active(void);
static void* sl_ct_take(int n);
static void sl_ct_give(void* p, int n);

/** 把缓冲归还池；超过单块/总量上限或池满时直接释放。 */
static void sl_gt_pool_put(cl_mem m, int n) {
    if (!m) return;
#ifdef _WIN32
    if (sl_ct_active()) { sl_ct_give((void*)m, n); return; }
#endif
    size_t bytes = (size_t)n * sizeof(float);
    if (n <= 0 || n > SL_GT_POOL_MAX_ELEM ||
        sl_gt_pool_count >= SL_GT_POOL_MAX ||
        sl_gt_pool_bytes + bytes > SL_GT_POOL_MAX_BYTES) {
        sl_gpu.ReleaseMemObject(m);
        return;
    }
    sl_gt_pool[sl_gt_pool_count].mem = m;
    sl_gt_pool[sl_gt_pool_count].n = n;
    sl_gt_pool_count++;
    sl_gt_pool_bytes += bytes;
}

/** 按元素数精确取一块；未命中返回 NULL。 */
static cl_mem sl_gt_pool_get(int n) {
    for (int i = 0; i < sl_gt_pool_count; i++) {
        if (sl_gt_pool[i].n == n) {
            cl_mem m = sl_gt_pool[i].mem;
            sl_gt_pool_count--;
            sl_gt_pool[i] = sl_gt_pool[sl_gt_pool_count];
            sl_gt_pool_bytes -= (size_t)n * sizeof(float);
            return m;
        }
    }
    return NULL;
}
static cl_program sl_gt_prog = NULL;
static struct {
    cl_kernel mm, mm_tn, mm_nt, bias, relu, relu_bwd, relu_bwd_bias, sumrows, ce, ce_off, adam, gather, gather_idx;
    cl_kernel mm64;
    cl_kernel fill0;
    /* 通用 elementwise / 规约 / 归一化（Transformer 基础算子） */
    cl_kernel add, sub, mul, scale, exp, rowsum, softmax, softmax_bwd;
    cl_kernel sig, sig_bwd, tan, tan_bwd;
    cl_kernel mul_into;
    cl_kernel scatter_add;
    cl_kernel layernorm, layernorm_bwd, transpose, mulcols, addcols;
    cl_kernel im2col, col2im, maxpool, maxpool_bwd, permute;
    cl_kernel conv_fwd, conv_bwd_w;
    cl_kernel wino_w, wino_in, wino_gemm, wino_out, wino_dy, wino_dvt, wino_dut, wino_dw, wino_dx;
    cl_kernel maxpool_x, maxpool_bwd_x;
    cl_kernel avgpool, avgpool_bwd;
    cl_kernel dwconv, dwconv_bwd_x, dwconv_bwd_w;
    cl_kernel copy_block;
    cl_kernel rope;
} sl_gt_k;

/* 所有算子编成一个 program：一次编译、按需 CreateKernel 并缓存。 */
static const char* SL_GT_SRC =
/* ---- GEMM：16×16 分块 + local memory ----
 *
 * 原先是"一个 work-item 算一个输出、循环里直接读全局内存"：B 的访问跨 P 行
 * （conv2 的 P=128），几乎每次乘加都缺一次缓存，实测是 CNN 单步的主要耗时。
 * 这里改成经典的共享内存分块：每个 16×16 工作组把 A/B 的当前 k 切片读进
 * local memory，复用于 16 个输出，全局读次数降为 1/16。
 *
 * 试过每线程 2×2 输出（32×32 工作组块）：在本机 OpenCL 驱动上反而慢 2.3 倍
 * （32/64 训练 82.5 s → 192.2 s），因此不采用；16×16 是这里的甜点。
 *
 * 数值路径不变：每个输出的累加仍按 k 递增顺序、每次一次乘加，与旧内核
 * 完全相同的浮点运算顺序（未开 -cl-fast-relaxed-math / -cl-mad-enable），
 * 因此结果逐位一致。越界元素填 0，不提前 return（barrier 要求全组到达）。
 */
"__kernel void t_mm(__global float* A, __global float* B, __global float* C, int M, int N, int P) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int r = get_global_id(0), c = get_global_id(1);\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < N; k0 += 16) {\n"
"        int k = k0 + lc;\n"
"        As[lr][lc] = (r < M && k < N) ? A[r * N + k] : 0.0f;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < N && c < P) ? B[kr * P + c] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (r < M && c < P) C[r * P + c] = acc;\n"
"}\n"
"__kernel void t_mm_tn(__global float* A, __global float* B, __global float* C, int M, int N, int P) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int r = get_global_id(0), c = get_global_id(1);\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < M; k0 += 16) {\n"
"        int k = k0 + lc;\n"
"        As[lr][lc] = (r < N && k < M) ? A[k * N + r] : 0.0f;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < M && c < P) ? B[kr * P + c] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (r < N && c < P) C[r * P + c] = acc;\n"
"}\n"
"__kernel void t_mm_nt(__global float* A, __global float* B, __global float* C, int M, int N, int P) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int r = get_global_id(0), c = get_global_id(1);\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < N; k0 += 16) {\n"
"        int k = k0 + lc;\n"
"        As[lr][lc] = (r < M && k < N) ? A[r * N + k] : 0.0f;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < N && c < P) ? B[c * N + kr] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (r < M && c < P) C[r * P + c] = acc;\n"
"}\n"
/* ---- 64×64 分块 SGEMM（每线程 4×4 输出） ----
 *
 * 形状较大时，16×16 分块每个线程只有 1 个输出累加器，算术强度低。
 * 这里 16×16 线程 × 每线程 4×4 输出 = 64×64 块，每读一次 As/Bs 复用 4 行/列。
 * As/Bs 第二维 65 做 padding，避免所有线程同列读 As 时的 16 路 bank 冲突。
 * 累加顺序仍是 k 递增，与 t_mm 逐位一致；由调用方只在 M,N,P ≥ 64 时选用。
 *
 * 实测（2026-12）：本机 OpenCL 驱动上 64×64 反而慢约 1.5×
 * （10M GPT 单步 156ms → 234ms），与 32×32 的历史结论一致。
 * 因此默认关闭，仅保留实现供换驱动/换形状时复测（SL_GT_MM64=1 启用）。
 */
#ifndef SL_GT_MM64
#define SL_GT_MM64 0
#endif
"__kernel void t_mm64(__global float* A, __global float* B, __global float* C, int M, int N, int P) {\n"
"    __local float As[64][65];\n"
"    __local float Bs[64][65];\n"
"    int tx = get_local_id(0), ty = get_local_id(1);\n"
"    int bx = get_group_id(0) * 64, by = get_group_id(1) * 64;\n"
"    float a00=0.f,a01=0.f,a02=0.f,a03=0.f,a10=0.f,a11=0.f,a12=0.f,a13=0.f;\n"
"    float a20=0.f,a21=0.f,a22=0.f,a23=0.f,a30=0.f,a31=0.f,a32=0.f,a33=0.f;\n"
"    for (int k0 = 0; k0 < N; k0 += 64) {\n"
"        for (int i = 0; i < 4; i++) {\n"
"            int rl = ty * 4 + i, row = by + rl;\n"
"            for (int j = 0; j < 4; j++) {\n"
"                int cl = tx * 4 + j, kc = k0 + cl;\n"
"                As[rl][cl] = (row < M && kc < N) ? A[row * N + kc] : 0.0f;\n"
"                int kk2 = k0 + rl, col = bx + cl;\n"
"                Bs[rl][cl] = (kk2 < N && col < P) ? B[kk2 * P + col] : 0.0f;\n"
"            }\n"
"        }\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 64; kk++) {\n"
"            float x0 = As[ty*4+0][kk], x1 = As[ty*4+1][kk], x2 = As[ty*4+2][kk], x3 = As[ty*4+3][kk];\n"
"            float y0 = Bs[kk][tx*4+0], y1 = Bs[kk][tx*4+1], y2 = Bs[kk][tx*4+2], y3 = Bs[kk][tx*4+3];\n"
"            a00 += x0*y0; a01 += x0*y1; a02 += x0*y2; a03 += x0*y3;\n"
"            a10 += x1*y0; a11 += x1*y1; a12 += x1*y2; a13 += x1*y3;\n"
"            a20 += x2*y0; a21 += x2*y1; a22 += x2*y2; a23 += x2*y3;\n"
"            a30 += x3*y0; a31 += x3*y1; a32 += x3*y2; a33 += x3*y3;\n"
"        }\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    int r0 = by + ty*4, c0 = bx + tx*4;\n"
"    if (r0+0 < M) {\n"
"        if (c0+0 < P) C[(r0+0)*P+c0+0] = a00;\n"
"        if (c0+1 < P) C[(r0+0)*P+c0+1] = a01;\n"
"        if (c0+2 < P) C[(r0+0)*P+c0+2] = a02;\n"
"        if (c0+3 < P) C[(r0+0)*P+c0+3] = a03;\n"
"    }\n"
"    if (r0+1 < M) {\n"
"        if (c0+0 < P) C[(r0+1)*P+c0+0] = a10;\n"
"        if (c0+1 < P) C[(r0+1)*P+c0+1] = a11;\n"
"        if (c0+2 < P) C[(r0+1)*P+c0+2] = a12;\n"
"        if (c0+3 < P) C[(r0+1)*P+c0+3] = a13;\n"
"    }\n"
"    if (r0+2 < M) {\n"
"        if (c0+0 < P) C[(r0+2)*P+c0+0] = a20;\n"
"        if (c0+1 < P) C[(r0+2)*P+c0+1] = a21;\n"
"        if (c0+2 < P) C[(r0+2)*P+c0+2] = a22;\n"
"        if (c0+3 < P) C[(r0+2)*P+c0+3] = a23;\n"
"    }\n"
"    if (r0+3 < M) {\n"
"        if (c0+0 < P) C[(r0+3)*P+c0+0] = a30;\n"
"        if (c0+1 < P) C[(r0+3)*P+c0+1] = a31;\n"
"        if (c0+2 < P) C[(r0+3)*P+c0+2] = a32;\n"
"        if (c0+3 < P) C[(r0+3)*P+c0+3] = a33;\n"
"    }\n"
"}\n"
/* ---- 隐式 GEMM 卷积 ----
 *
 * 原路径是 im2col 物化 cols `[N*OH*OW, C*R*S]` 再做 GEMM：conv2 每步要写 14 MB
 * cols、GEMM 再从 14 MB 里按 16 列一块反复读。隐式版本把 cols 的地址计算搬进
 * 内核：A 的每个元素按 (row,k) 直接算出对应输入像素并读 X —— X 只有 1.6 MB，
 * 通常整个落在 L2 里，于是省掉一次物化写和大量 DRAM 读。
 *
 * 数值路径不变：展开顺序仍是 k = (c*R+r)*S+s 递增，累加顺序与 im2col+GEMM
 * 完全一致，因此结果逐位相同。越界（padding）填 0，与 im2col 的判据一致。
 */
"__kernel void t_conv_fwd(__global float* X, __global float* WT, __global float* Y,\n"
"                         int N, int C, int H, int Wd, int R, int S, int pad, int stride, int dil,\n"
"                         int K, int OH, int OW) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int row = get_global_id(0), kout = get_global_id(1);\n"
"    int RS = R * S, CRS = C * R * S, MP = N * OH * OW;\n"
"    int t = row / OW, ow = row - t * OW, oh = t % OH, n = t / OH;\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < CRS; k0 += 16) {\n"
"        int k = k0 + lc;\n"
"        float av = 0.0f;\n"
"        if (row < MP && k < CRS) {\n"
"            int c = k / RS, rs = k - c * RS, r = rs / S, s = rs - r * S;\n"
"            int ih = oh * stride - pad + r * dil;\n"
"            int iw = ow * stride - pad + s * dil;\n"
"            if (ih >= 0 && ih < H && iw >= 0 && iw < Wd) av = X[((n * C + c) * H + ih) * Wd + iw];\n"
"        }\n"
"        As[lr][lc] = av;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < CRS && kout < K) ? WT[kr * K + kout] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (row < MP && kout < K) Y[row * K + kout] = acc;\n"
"}\n"
"__kernel void t_conv_bwd_w(__global float* X, __global float* DY, __global float* DW,\n"
"                           int N, int C, int H, int Wd, int R, int S, int pad, int stride, int dil,\n"
"                           int K, int OH, int OW) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int kidx = get_global_id(0), kout = get_global_id(1);\n"
"    int RS = R * S, CRS = C * R * S, MP = N * OH * OW;\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < MP; k0 += 16) {\n"
"        int krow = k0 + lc;\n"
"        float av = 0.0f;\n"
"        if (krow < MP && kidx < CRS) {\n"
"            int c = kidx / RS, rs = kidx - c * RS, r = rs / S, s = rs - r * S;\n"
"            int t = krow / OW, ow = krow - t * OW, oh = t % OH, n = t / OH;\n"
"            int ih = oh * stride - pad + r * dil;\n"
"            int iw = ow * stride - pad + s * dil;\n"
"            if (ih >= 0 && ih < H && iw >= 0 && iw < Wd) av = X[((n * C + c) * H + ih) * Wd + iw];\n"
"        }\n"
"        As[lr][lc] = av;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < MP && kout < K) ? DY[kr * K + kout] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (kidx < CRS && kout < K) DW[kidx * K + kout] = acc;\n"
"}\n"
/* ---- Winograd F(2x2, 3x3) 卷积（仅支持 3x3 / pad=1 / stride=1 / dil=1）
 *
 * V = Bᵀ d B（输入 4×4 瓦片）, U = G g Gᵀ（权重）, M = Σ_c U ⊙ V（16 平面 GEMM）,
 * Y = Aᵀ M A（输出 2×2）。反向：dM = A dY Aᵀ, dV = dM·Uᵀ, dX = B dV Bᵀ,
 * dU = Σ_tiles Vᵀ·dM, dW = Gᵀ dU G。与直接卷积的数值差在 1e-6 量级（fp32 正常）。
 * 张量布局：V/M/DV/DM 为 16 个平面 [p][t][c] 或 [p][t][k]，t = (n*TH+th)*TW+tw；
 * U/dU 为 [p][c][k]；X/dX 为 NCHW；Y/dY 为 NHWC。
 */
"__kernel void t_wg(__global float* W, __global float* U, int C, int K) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= C * K) return;\n"
"    int k = gid % K, c = gid / K;\n"
"    float g00 = W[((c*3+0)*3+0)*K+k], g01 = W[((c*3+0)*3+1)*K+k], g02 = W[((c*3+0)*3+2)*K+k];\n"
"    float g10 = W[((c*3+1)*3+0)*K+k], g11 = W[((c*3+1)*3+1)*K+k], g12 = W[((c*3+1)*3+2)*K+k];\n"
"    float g20 = W[((c*3+2)*3+0)*K+k], g21 = W[((c*3+2)*3+1)*K+k], g22 = W[((c*3+2)*3+2)*K+k];\n"
"    float G[4][3] = {{1.0f,0.0f,0.0f},{0.5f,0.5f,0.5f},{0.5f,-0.5f,0.5f},{0.0f,0.0f,1.0f}};\n"
"    float g[3][3] = {{g00,g01,g02},{g10,g11,g12},{g20,g21,g22}};\n"
"    for (int p = 0; p < 4; p++)\n"
"        for (int q = 0; q < 4; q++) {\n"
"            float s = 0.0f;\n"
"            for (int r = 0; r < 3; r++)\n"
"                for (int t = 0; t < 3; t++) s += G[p][r] * g[r][t] * G[q][t];\n"
"            U[((p*4+q)*C + c)*K + k] = s;\n"
"        }\n"
"}\n"
"__kernel void t_wino_in(__global float* X, __global float* V, int N, int C, int H, int Wd) {\n"
"    int TH = H / 2, TW = Wd / 2, T = TH * TW, NT = N * T;\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= NT * C) return;\n"
"    int c = gid % C, t = gid / C, ti = t % T, n = t / T;\n"
"    int th = ti / TW, tw = ti - th * TW;\n"
"    float d[4][4];\n"
"    for (int i = 0; i < 4; i++)\n"
"        for (int j = 0; j < 4; j++) {\n"
"            int ih = 2*th - 1 + i, iw = 2*tw - 1 + j;\n"
"            d[i][j] = (ih >= 0 && ih < H && iw >= 0 && iw < Wd) ? X[((n*C + c)*H + ih)*Wd + iw] : 0.0f;\n"
"        }\n"
"    float m[4][4];\n"
"    for (int j = 0; j < 4; j++) {\n"
"        m[0][j] = d[0][j] - d[2][j];\n"
"        m[1][j] = d[1][j] + d[2][j];\n"
"        m[2][j] = d[2][j] - d[1][j];\n"
"        m[3][j] = d[1][j] - d[3][j];\n"
"    }\n"
"    for (int i = 0; i < 4; i++) {\n"
"        float v0 = m[i][0] - m[i][2];\n"
"        float v1 = m[i][1] + m[i][2];\n"
"        float v2 = m[i][2] - m[i][1];\n"
"        float v3 = m[i][1] - m[i][3];\n"
"        V[(((i*4+0)*NT + t)*C) + c] = v0;\n"
"        V[(((i*4+1)*NT + t)*C) + c] = v1;\n"
"        V[(((i*4+2)*NT + t)*C) + c] = v2;\n"
"        V[(((i*4+3)*NT + t)*C) + c] = v3;\n"
"    }\n"
"}\n"
"__kernel void t_wino_gemm(__global float* V, __global float* U, __global float* M,\n"
"                          int NT, int C, int K) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int r = get_global_id(0), c = get_global_id(1), p = get_global_id(2);\n"
"    int bv = p * NT * C, bu = p * C * K, bm = p * NT * K;\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < C; k0 += 16) {\n"
"        int k = k0 + lc;\n"
"        As[lr][lc] = (r < NT && k < C) ? V[bv + r*C + k] : 0.0f;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < C && c < K) ? U[bu + kr*K + c] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (r < NT && c < K) M[bm + r*K + c] = acc;\n"
"}\n"
"__kernel void t_wino_out(__global float* M, __global float* Y, int N, int K, int OH, int OW) {\n"
"    int TH = OH / 2, TW = OW / 2, T = TH * TW, NT = N * T;\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= NT * K) return;\n"
"    int k = gid % K, t = gid / K, ti = t % T, n = t / T;\n"
"    int th = ti / TW, tw = ti - th * TW;\n"
"    float m[4][4];\n"
"    for (int i = 0; i < 4; i++)\n"
"        for (int j = 0; j < 4; j++) m[i][j] = M[((i*4+j)*NT + t)*K + k];\n"
"    float s[2][4];\n"
"    for (int j = 0; j < 4; j++) {\n"
"        s[0][j] = m[0][j] + m[1][j] + m[2][j];\n"
"        s[1][j] = m[1][j] - m[2][j] - m[3][j];\n"
"    }\n"
"    for (int i = 0; i < 2; i++) {\n"
"        float y0 = s[i][0] + s[i][1] + s[i][2];\n"
"        float y1 = s[i][1] - s[i][2] - s[i][3];\n"
"        int oh = 2*th + i, ow = 2*tw;\n"
"        Y[((n*OH + oh)*OW + ow)*K + k] = y0;\n"
"        Y[((n*OH + oh)*OW + ow + 1)*K + k] = y1;\n"
"    }\n"
"}\n"
"__kernel void t_wino_dy(__global float* DY, __global float* DM, int N, int K, int OH, int OW) {\n"
"    int TH = OH / 2, TW = OW / 2, T = TH * TW, NT = N * T;\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= NT * K) return;\n"
"    int k = gid % K, t = gid / K, ti = t % T, n = t / T;\n"
"    int th = ti / TW, tw = ti - th * TW;\n"
"    int oh = 2*th, ow = 2*tw;\n"
"    float y00 = DY[((n*OH + oh)*OW + ow)*K + k];\n"
"    float y01 = DY[((n*OH + oh)*OW + ow + 1)*K + k];\n"
"    float y10 = DY[((n*OH + oh + 1)*OW + ow)*K + k];\n"
"    float y11 = DY[((n*OH + oh + 1)*OW + ow + 1)*K + k];\n"
"    float t0[2] = {y00, y01};\n"
"    float t1[2] = {y00 + y10, y01 + y11};\n"
"    float t2[2] = {y00 - y10, y01 - y11};\n"
"    float t3[2] = {-y10, -y11};\n"
"    float tt[4][2] = {{t0[0],t0[1]},{t1[0],t1[1]},{t2[0],t2[1]},{t3[0],t3[1]}};\n"
"    for (int i = 0; i < 4; i++) {\n"
"        float d0 = tt[i][0];\n"
"        float d1 = tt[i][0] + tt[i][1];\n"
"        float d2 = tt[i][0] - tt[i][1];\n"
"        float d3 = -tt[i][1];\n"
"        DM[(((i*4+0)*NT) + t)*K + k] = d0;\n"
"        DM[(((i*4+1)*NT) + t)*K + k] = d1;\n"
"        DM[(((i*4+2)*NT) + t)*K + k] = d2;\n"
"        DM[(((i*4+3)*NT) + t)*K + k] = d3;\n"
"    }\n"
"}\n"
"__kernel void t_wino_dvt(__global float* DM, __global float* U, __global float* DV,\n"
"                         int NT, int C, int K) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int r = get_global_id(0), c = get_global_id(1), p = get_global_id(2);\n"
"    int bm = p * NT * K, bu = p * C * K, bd = p * NT * C;\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < K; k0 += 16) {\n"
"        int k = k0 + lc;\n"
"        As[lr][lc] = (r < NT && k < K) ? DM[bm + r*K + k] : 0.0f;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < K && c < C) ? U[bu + c*K + kr] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (r < NT && c < C) DV[bd + r*C + c] = acc;\n"
"}\n"
"__kernel void t_wino_dut(__global float* V, __global float* DM, __global float* DU,\n"
"                         int NT, int C, int K) {\n"
"    __local float As[16][16];\n"
"    __local float Bs[16][16];\n"
"    int lr = get_local_id(0), lc = get_local_id(1);\n"
"    int r = get_global_id(0), c = get_global_id(1), p = get_global_id(2);\n"
"    int bv = p * NT * C, bm = p * NT * K, bu = p * C * K;\n"
"    float acc = 0.0f;\n"
"    for (int k0 = 0; k0 < NT; k0 += 16) {\n"
"        int k = k0 + lc;\n"
"        As[lr][lc] = (r < C && k < NT) ? V[bv + k*C + r] : 0.0f;\n"
"        int kr = k0 + lr;\n"
"        Bs[lr][lc] = (kr < NT && c < K) ? DM[bm + kr*K + c] : 0.0f;\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"        for (int kk = 0; kk < 16; kk++) acc += As[lr][kk] * Bs[kk][lc];\n"
"        barrier(CLK_LOCAL_MEM_FENCE);\n"
"    }\n"
"    if (r < C && c < K) DU[bu + r*K + c] = acc;\n"
"}\n"
"__kernel void t_wino_dw(__global float* DU, __global float* DW, int C, int K) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= C * K) return;\n"
"    int k = gid % K, c = gid / K;\n"
"    float G[4][3] = {{1.0f,0.0f,0.0f},{0.5f,0.5f,0.5f},{0.5f,-0.5f,0.5f},{0.0f,0.0f,1.0f}};\n"
"    for (int r = 0; r < 3; r++)\n"
"        for (int s = 0; s < 3; s++) {\n"
"            float v = 0.0f;\n"
"            for (int p = 0; p < 4; p++)\n"
"                for (int q = 0; q < 4; q++) v += G[p][r] * DU[((p*4+q)*C + c)*K + k] * G[q][s];\n"
"            DW[((c*3+r)*3+s)*K + k] = v;\n"
"        }\n"
"}\n"
"__kernel void t_wino_dx(__global float* DV, __global float* DX, int N, int C, int H, int Wd) {\n"
"    int TH = H / 2, TW = Wd / 2, T = TH * TW, NT = N * T;\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * H * Wd) return;\n"
"    int w = gid % Wd, h = (gid / Wd) % H, c = (gid / (Wd*H)) % C, n = gid / (Wd*H*C);\n"
"    const float Bm[4][4] = {{1,0,0,0},{0,1,-1,1},{-1,1,1,0},{0,0,0,-1}};\n"
"    float acc = 0.0f;\n"
"    int th0 = (h + 1) / 2 - 1; if (th0 < 0) th0 = 0;\n"
"    int th1 = (h + 1) / 2;\n"
"    int tw0 = (w + 1) / 2 - 1; if (tw0 < 0) tw0 = 0;\n"
"    int tw1 = (w + 1) / 2;\n"
"    for (int th = th0; th <= th1 && th < TH; th++) {\n"
"        int i = h - 2*th + 1;\n"
"        if (i < 0 || i > 3) continue;\n"
"        for (int tw = tw0; tw <= tw1 && tw < TW; tw++) {\n"
"            int j = w - 2*tw + 1;\n"
"            if (j < 0 || j > 3) continue;\n"
"            int t = (n*TH + th)*TW + tw;\n"
"            float s = 0.0f;\n"
"            for (int p = 0; p < 4; p++) {\n"
"                if (Bm[i][p] == 0.0f) continue;\n"
"                for (int q = 0; q < 4; q++) {\n"
"                    if (Bm[j][q] == 0.0f) continue;\n"
"                    s += Bm[i][p] * Bm[j][q] * DV[(((p*4+q)*NT + t)*C) + c];\n"
"                }\n"
"            }\n"
"            acc += s;\n"
"        }\n"
"    }\n"
"    DX[gid] = acc;\n"
"}\n"
"__kernel void t_bias(__global float* X, __global float* B, int M, int N) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= M * N) return;\n"
"    X[i] += B[i % N];\n"
"}\n"
"__kernel void t_relu(__global float* X, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    X[i] = X[i] > 0.0f ? X[i] : 0.0f;\n"
"}\n"
"__kernel void t_relu_bwd(__global float* G, __global float* A, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    if (A[i] <= 0.0f) G[i] = 0.0f;\n"
"}\n"
/* bias 融进池化后的反向掩码：参考实现存的是 hZ = fl(raw + b)，
   所以掩码必须看 (A[i] + B[i % C])。A 是 NHWC，i % C 就是通道。 */
"__kernel void t_relu_bwd_bias(__global float* G, __global float* A, __global float* B,\n"
"                              int n, int C) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    if (A[i] + B[i % C] <= 0.0f) G[i] = 0.0f;\n"
"}\n"
"__kernel void t_sigmoid(__global float* X, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    X[i] = 1.0f / (1.0f + exp(-X[i]));\n"
"}\n"
/* 反向用前向输出 Y：dX = dY * Y * (1 - Y) */
"__kernel void t_sigmoid_bwd(__global float* G, __global float* Y, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    G[i] = G[i] * Y[i] * (1.0f - Y[i]);\n"
"}\n"
/* 对称实现，避免 exp(2x) 上溢成 inf/inf */
"__kernel void t_tanh(__global float* X, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    float a = fabs(X[i]);\n"
"    float e = exp(-2.0f * a);\n"
"    float t = (1.0f - e) / (1.0f + e);\n"
"    X[i] = X[i] >= 0.0f ? t : -t;\n"
"}\n"
/* 反向用前向输出 Y：dX = dY * (1 - Y*Y) */
"__kernel void t_tanh_bwd(__global float* G, __global float* Y, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    G[i] = G[i] * (1.0f - Y[i] * Y[i]);\n"
"}\n"
/* 原地逐元素乘：A[i] *= B[i]（掩码投影用，避免额外分配/异步释放） */
"__kernel void t_mul_into(__global float* A, __global float* B, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    A[i] *= B[i];\n"
"}\n"
/* gather 的反向：把切片梯度散射加回整块缓冲，OUT 需预先置零 */
"__kernel void t_scatter_add(__global float* G, __global float* OUT, int off, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    OUT[off + i] += G[i];\n"
"}\n"
"__kernel void t_sumrows(__global float* X, __global float* O, int M, int N) {\n"
"    int j = get_global_id(0);\n"
"    if (j >= N) return;\n"
"    float s = 0.0f;\n"
"    for (int i = 0; i < M; i++) s += X[i * N + j];\n"
"    O[j] = s;\n"
"}\n"
"__kernel void t_ce(__global float* L, __global float* Y, __global float* LOSS, int M, int C, float eps) {\n"
"    int r = get_global_id(0);\n"
"    if (r >= M) return;\n"
"    float mx = L[r * C];\n"
"    for (int j = 1; j < C; j++) { float v = L[r * C + j]; if (v > mx) mx = v; }\n"
"    float s = 0.0f;\n"
"    for (int j = 0; j < C; j++) s += exp(L[r * C + j] - mx);\n"
"    int lab = (int)Y[r];\n"
"    if (lab < 0) lab = 0;\n"
"    if (lab >= C) lab = C - 1;\n"
"    /* 标准 label smoothing CE：-(1-e)log p_lab - (e/C) * sum_j log p_j。\n"
"     * 早先写成 -log((1-e)p_lab + e/C) 会漏掉均匀项，loss 值系统性偏低\n"
"     * （e=0.05 时低约 0.24），虽不影响梯度，但曲线无法与 PyTorch 对齐。 */\n"
"    float logsum = 0.0f;\n"
"    for (int j = 0; j < C; j++) logsum += (L[r * C + j] - mx);\n"
"    float lse = log(s);\n"
"    float logplab = (L[r * C + lab] - mx) - lse;\n"
"    LOSS[r] = -(1.0f - eps) * logplab - (eps / (float)C) * (logsum - (float)C * lse);\n"
"    float inv = 1.0f / (float)M;\n"
"    for (int j = 0; j < C; j++) {\n"
"        float p = exp(L[r * C + j] - mx) / s;\n"
"        float t = (j == lab) ? 1.0f : 0.0f;\n"
"        float tt = (1.0f - eps) * t + eps / (float)C;\n"
"        L[r * C + j] = (p - tt) * inv;\n"
"    }\n"
"}\n"
"__kernel void t_ce_off(__global float* L, __global float* Y, __global float* LOSS, int M, int C, float eps, int off) {\n"
"    int r = get_global_id(0);\n"
"    if (r >= M) return;\n"
"    float mx = L[r * C];\n"
"    for (int j = 1; j < C; j++) { float v = L[r * C + j]; if (v > mx) mx = v; }\n"
"    float s = 0.0f;\n"
"    for (int j = 0; j < C; j++) s += exp(L[r * C + j] - mx);\n"
"    int lab = (int)Y[r];\n"
"    if (lab < 0) lab = 0;\n"
"    if (lab >= C) lab = C - 1;\n"
"    /* 同 t_ce：标准 label smoothing，含均匀项的 log 贡献。 */\n"
"    float logsum = 0.0f;\n"
"    for (int j = 0; j < C; j++) logsum += (L[r * C + j] - mx);\n"
"    float lse = log(s);\n"
"    float logplab = (L[r * C + lab] - mx) - lse;\n"
"    LOSS[off + r] = -(1.0f - eps) * logplab - (eps / (float)C) * (logsum - (float)C * lse);\n"
"    float inv = 1.0f / (float)M;\n"
"    for (int j = 0; j < C; j++) {\n"
"        float p = exp(L[r * C + j] - mx) / s;\n"
"        float t = (j == lab) ? 1.0f : 0.0f;\n"
"        float tt = (1.0f - eps) * t + eps / (float)C;\n"
"        L[r * C + j] = (p - tt) * inv;\n"
"    }\n"
"}\n"
"__kernel void t_adam(__global float* W, __global float* G, __global float* MV, __global float* VV,\n"
"                     int n, float lr, float b1, float b2, float eps, float wd, float bc1, float bc2) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    float g = G[i];\n"
"    float m = b1 * MV[i] + (1.0f - b1) * g;\n"
"    float v = b2 * VV[i] + (1.0f - b2) * g * g;\n"
"    MV[i] = m;\n"
"    VV[i] = v;\n"
"    float mh = m / bc1;\n"
"    float vh = v / bc2;\n"
"    W[i] -= lr * (mh / (sqrt(vh) + eps) + wd * W[i]);\n"
"}\n"
"__kernel void t_gather(__global float* X, __global float* O, int n, int off) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    O[i] = X[off + i];\n"
"}\n"
/* 按索引表取 m 行：每行 cols 个元素，IDX[off + r] 是源行号。用于每 epoch 打乱。 */
"__kernel void t_gather_idx(__global float* SRC, __global float* IDX, __global float* DST,\n"
"                           int m, int cols, int off) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= m * cols) return;\n"
"    int r = gid / cols;\n"
"    int c = gid - r * cols;\n"
"    int srow = (int)IDX[off + r];\n"
"    DST[gid] = SRC[srow * cols + c];\n"
"}\n"
/* ---- 通用 elementwise / 规约 / 归一化（2026-11-30）----
 *
 * Transformer 训练需要的最小算子集：逐元素 add/sub/mul/scale/exp、
 * 行求和、softmax、layernorm（无仿射）、2D 转置、按列缩放/加偏置。
 * 全部 out-of-place：不改写输入，方便反向传播保存中间值。
 * 归一化统计量都在单个 work-item 内串行归约，保证与参考实现同序。
 */
"__kernel void t_add(__global float* A, __global float* B, __global float* O, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    O[i] = A[i] + B[i];\n"
"}\n"
"__kernel void t_sub(__global float* A, __global float* B, __global float* O, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    O[i] = A[i] - B[i];\n"
"}\n"
"__kernel void t_mul(__global float* A, __global float* B, __global float* O, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    O[i] = A[i] * B[i];\n"
"}\n"
"__kernel void t_scale(__global float* A, __global float* O, float s, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    O[i] = A[i] * s;\n"
"}\n"
"__kernel void t_exp(__global float* A, __global float* O, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    O[i] = exp(A[i]);\n"
"}\n"
/* 行求和：O[r] = Σ_j X[r*N + j]（与 t_sumrows 的“列求和”互为转置方向）。 */
"__kernel void t_rowsum(__global float* X, __global float* O, int M, int N) {\n"
"    int r = get_global_id(0);\n"
"    if (r >= M) return;\n"
"    float s = 0.0f;\n"
"    for (int j = 0; j < N; j++) s += X[r * N + j];\n"
"    O[r] = s;\n"
"}\n"
"__kernel void t_softmax(__global float* X, __global float* O, int M, int N) {\n"
"    int r = get_global_id(0);\n"
"    if (r >= M) return;\n"
"    int base = r * N;\n"
"    float mx = X[base];\n"
"    for (int j = 1; j < N; j++) { float v = X[base + j]; if (v > mx) mx = v; }\n"
"    float s = 0.0f;\n"
"    for (int j = 0; j < N; j++) s += exp(X[base + j] - mx);\n"
"    float inv = 1.0f / s;\n"
"    for (int j = 0; j < N; j++) O[base + j] = exp(X[base + j] - mx) * inv;\n"
"}\n"
"__kernel void t_softmax_bwd(__global float* Y, __global float* DY, __global float* DX, int M, int N) {\n"
"    int r = get_global_id(0);\n"
"    if (r >= M) return;\n"
"    int base = r * N;\n"
"    float dot = 0.0f;\n"
"    for (int j = 0; j < N; j++) dot += Y[base + j] * DY[base + j];\n"
"    for (int j = 0; j < N; j++) DX[base + j] = Y[base + j] * (DY[base + j] - dot);\n"
"}\n"
"__kernel void t_layernorm(__global float* X, __global float* O, int M, int N, float eps) {\n"
"    int r = get_global_id(0);\n"
"    if (r >= M) return;\n"
"    int base = r * N;\n"
"    float mean = 0.0f;\n"
"    for (int j = 0; j < N; j++) mean += X[base + j];\n"
"    mean /= (float)N;\n"
"    float var = 0.0f;\n"
"    for (int j = 0; j < N; j++) { float d = X[base + j] - mean; var += d * d; }\n"
"    var /= (float)N;\n"
"    float inv = 1.0f / sqrt(var + eps);\n"
"    for (int j = 0; j < N; j++) O[base + j] = (X[base + j] - mean) * inv;\n"
"}\n"
"__kernel void t_layernorm_bwd(__global float* X, __global float* DY, __global float* DX,\n"
"                              int M, int N, float eps) {\n"
"    int r = get_global_id(0);\n"
"    if (r >= M) return;\n"
"    int base = r * N;\n"
"    float mean = 0.0f;\n"
"    for (int j = 0; j < N; j++) mean += X[base + j];\n"
"    mean /= (float)N;\n"
"    float var = 0.0f;\n"
"    for (int j = 0; j < N; j++) { float d = X[base + j] - mean; var += d * d; }\n"
"    var /= (float)N;\n"
"    float inv = 1.0f / sqrt(var + eps);\n"
"    float mdy = 0.0f, mdn = 0.0f;\n"
"    for (int j = 0; j < N; j++) {\n"
"        float norm = (X[base + j] - mean) * inv;\n"
"        mdy += DY[base + j];\n"
"        mdn += DY[base + j] * norm;\n"
"    }\n"
"    mdy /= (float)N;\n"
"    mdn /= (float)N;\n"
"    for (int j = 0; j < N; j++) {\n"
"        float norm = (X[base + j] - mean) * inv;\n"
"        DX[base + j] = inv * (DY[base + j] - mdy - norm * mdn);\n"
"    }\n"
"}\n"
/* 2D 转置：X[M,N] → O[N,M]。attention 里 Q·Kᵀ 的 Kᵀ 用它。 */
"__kernel void t_transpose(__global float* X, __global float* O, int M, int N) {\n"
"    int r = get_global_id(0), c = get_global_id(1);\n"
"    if (r >= M || c >= N) return;\n"
"    O[c * M + r] = X[r * N + c];\n"
"}\n"
/* 按列缩放/加偏置：O[i] = X[i] * G[i % N] / O[i] = X[i] + B[i % N]。 */
"__kernel void t_mulcols(__global float* X, __global float* G, __global float* O, int M, int N) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= M * N) return;\n"
"    O[i] = X[i] * G[i % N];\n"
"}\n"
"__kernel void t_addcols(__global float* X, __global float* B, __global float* O, int M, int N) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= M * N) return;\n"
"    O[i] = X[i] + B[i % N];\n"
"}\n"
/* 设备内清零：`gpuTensorZeros(n)` 用它初始化新缓冲，避免主机侧分配/上传大数组。 */
"__kernel void t_fill0(__global float* X, int n) {\n"
"    int i = get_global_id(0);\n"
"    if (i < n) X[i] = 0.0f;\n"
"}\n"
/* ---- 卷积 / 池化 ---- */
"__kernel void t_im2col(__global float* X, __global float* COL, int N, int CT, int H, int W,\n"
"                       int R, int S, int pad, int stride, int dil, int c0, int CN, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    int total = N * OH * OW * CN * R * S;\n"
"    if (gid >= total) return;\n"
"    int s = gid % S;\n"
"    int r = (gid / S) % R;\n"
"    int c = (gid / (S * R)) % CN;\n"
"    int ow = (gid / (S * R * CN)) % OW;\n"
"    int oh = (gid / (S * R * CN * OW)) % OH;\n"
"    int n = gid / (S * R * CN * OW * OH);\n"
"    int ih = oh * stride - pad + r * dil;\n"
"    int iw = ow * stride - pad + s * dil;\n"
"    float v = 0.0f;\n"
"    if (ih >= 0 && ih < H && iw >= 0 && iw < W) v = X[((n * CT + c0 + c) * H + ih) * W + iw];\n"
"    COL[gid] = v;\n"
"}\n"
"__kernel void t_col2im(__global float* COL, __global float* DX, int N, int CT, int H, int W,\n"
"                       int R, int S, int pad, int stride, int dil, int c0, int CN, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * CN * H * W) return;\n"
"    int w = gid % W;\n"
"    int h = (gid / W) % H;\n"
"    int c = (gid / (W * H)) % CN;\n"
"    int n = gid / (W * H * CN);\n"
"    float acc = 0.0f;\n"
"    for (int r = 0; r < R; r++) {\n"
"        for (int s = 0; s < S; s++) {\n"
"            int ih = h + pad - r * dil;\n"
"            int iw = w + pad - s * dil;\n"
"            if (ih < 0 || iw < 0) continue;\n"
"            if (ih % stride != 0 || iw % stride != 0) continue;\n"
"            int oh = ih / stride;\n"
"            int ow = iw / stride;\n"
"            if (oh >= OH || ow >= OW) continue;\n"
"            acc += COL[((n * OH + oh) * OW + ow) * (CN * R * S) + (c * R + r) * S + s];\n"
"        }\n"
"    }\n"
"    DX[((n * CT + c0 + c) * H + h) * W + w] = acc;\n"
"}\n"
"__kernel void t_copy_block(__global float* SRC, __global float* DST,\n"
"                           int rows, int cols, int srcStride, int dstStride, int srcBase, int dstBase) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= rows * cols) return;\n"
"    int r = gid / cols;\n"
"    int c = gid % cols;\n"
"    DST[dstBase + r * dstStride + c] = SRC[srcBase + r * srcStride + c];\n"
"}\n"
"__kernel void t_maxpool(__global float* X, __global float* Y, __global float* IDX,\n"
"                        int N, int C, int H, int W, int K, int stride, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * OH * OW) return;\n"
"    int ow = gid % OW;\n"
"    int oh = (gid / OW) % OH;\n"
"    int c = (gid / (OW * OH)) % C;\n"
"    int n = gid / (OW * OH * C);\n"
"    float best = -3.4e38f;\n"
"    int bi = 0;\n"
"    for (int r = 0; r < K; r++) {\n"
"        for (int s = 0; s < K; s++) {\n"
"            int ih = oh * stride + r;\n"
"            int iw = ow * stride + s;\n"
"            if (ih >= H || iw >= W) continue;\n"
"            float v = X[((n * C + c) * H + ih) * W + iw];\n"
"            if (v > best) { best = v; bi = r * K + s; }\n"
"        }\n"
"    }\n"
"    Y[gid] = best;\n"
"    IDX[gid] = (float)bi;\n"
"}\n"
"__kernel void t_maxpool_bwd(__global float* DY, __global float* IDX, __global float* DX,\n"
"                            int N, int C, int H, int W, int K, int stride, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * H * W) return;\n"
"    int w = gid % W;\n"
"    int h = (gid / W) % H;\n"
"    int c = (gid / (W * H)) % C;\n"
"    int n = gid / (W * H * C);\n"
"    float acc = 0.0f;\n"
"    /* 重叠窗口时一个输入可能被多个窗口选中，必须累加（不能只写一次）。 */\n"
"    for (int oh = 0; oh < OH; oh++) {\n"
"        int r0 = h - oh * stride;\n"
"        if (r0 < 0 || r0 >= K) continue;\n"
"        for (int ow = 0; ow < OW; ow++) {\n"
"            int s0 = w - ow * stride;\n"
"            if (s0 < 0 || s0 >= K) continue;\n"
"            int pi = ((n * C + c) * OH + oh) * OW + ow;\n"
"            if ((int)IDX[pi] == r0 * K + s0) acc += DY[pi];\n"
"        }\n"
"    }\n"
"    DX[gid] = acc;\n"
"}\n"
/* 布局感知的池化：inPix/outPix=1 表示该张量是 NHWC（c 最内层），否则 NCHW。
 * IDX 恒为 NCHW（正/反向共用）。用途：conv 的 matmul 输出天然是 NHWC，
 * 融合后不必先 permute 成 NCHW；反向也直接写回 NHWC，省掉两次全量搬运。
 * 读取顺序随输入布局选择（c 或 w 变化最快），保证空间局部性。 */
"__kernel void t_maxpool_x(__global float* X, __global float* Y, __global float* IDX,\n"
"                          int N, int C, int H, int W, int K, int stride, int OH, int OW,\n"
"                          int inPix, int outPix, int relu,\n"
"                          __global float* BIAS, int hasBias) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * OH * OW) return;\n"
"    int ow, oh, c, n, t;\n"
"    if (inPix) {\n"
"        c = gid % C; t = gid / C;\n"
"        ow = t % OW; t = t / OW;\n"
"        oh = t % OH; n = t / OH;\n"
"    } else {\n"
"        ow = gid % OW; oh = (gid / OW) % OH; c = (gid / (OW * OH)) % C; n = gid / (OW * OH * C);\n"
"    }\n"
"    float best = -3.4e38f;\n"
"    int bi = 0;\n"
"    for (int r = 0; r < K; r++) {\n"
"        for (int s = 0; s < K; s++) {\n"
"            int ih = oh * stride + r;\n"
"            int iw = ow * stride + s;\n"
"            if (ih >= H || iw >= W) continue;\n"
"            float v = inPix ? X[((n * H + ih) * W + iw) * C + c]\n"
"                            : X[((n * C + c) * H + ih) * W + iw];\n"
"            if (hasBias) v += BIAS[c];\n"
"            if (v > best) { best = v; bi = r * K + s; }\n"
"        }\n"
"    }\n"
"    int pi = ((n * C + c) * OH + oh) * OW + ow;\n"
"    if (relu && best < 0.0f) best = 0.0f;\n"
"    Y[outPix ? ((n * OH + oh) * OW + ow) * C + c : pi] = best;\n"
"    IDX[pi] = (float)bi;\n"
"}\n"
"__kernel void t_maxpool_bwd_x(__global float* DY, __global float* IDX, __global float* DX,\n"
"                              int N, int C, int H, int W, int K, int stride, int OH, int OW,\n"
"                              int dyPix, int dxPix,\n"
"                              __global float* ACT, __global float* BIAS, int doMask) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * H * W) return;\n"
"    int w, h, c, n, t;\n"
"    if (dyPix) {\n"
"        c = gid % C; t = gid / C;\n"
"        w = t % W; t = t / W;\n"
"        h = t % H; n = t / H;\n"
"    } else {\n"
"        w = gid % W; h = (gid / W) % H; c = (gid / (W * H)) % C; n = gid / (W * H * C);\n"
"    }\n"
"    float acc = 0.0f;\n"
"    for (int oh = 0; oh < OH; oh++) {\n"
"        int r0 = h - oh * stride;\n"
"        if (r0 < 0 || r0 >= K) continue;\n"
"        for (int ow = 0; ow < OW; ow++) {\n"
"            int s0 = w - ow * stride;\n"
"            if (s0 < 0 || s0 >= K) continue;\n"
"            int pi = ((n * C + c) * OH + oh) * OW + ow;\n"
"            if ((int)IDX[pi] == r0 * K + s0)\n"
"                acc += dyPix ? DY[((n * OH + oh) * OW + ow) * C + c] : DY[pi];\n"
"        }\n"
"    }\n"
"    int ai = ((n * H + h) * W + w) * C + c;\n"
"    if (doMask && dxPix) {\n"
"        /* 与 gpuTensorReluBwdBias 的判据完全一致：hZ = fl(raw + b)，<=0 的梯度清零。\n"
"           注意 ACT 恒为 NHWC，所以必须用 ai 而不是 gid（dyPix=0 时 gid 是 NCHW 序号）。 */\n"
"        if (ACT[ai] + BIAS[c] <= 0.0f) acc = 0.0f;\n"
"    }\n"
"    DX[dxPix ? ai : gid] = acc;\n"
"}\n"
"__kernel void t_avgpool(__global float* X, __global float* Y,\n"
"                        int N, int C, int H, int W, int K, int stride, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * OH * OW) return;\n"
"    int ow = gid % OW;\n"
"    int oh = (gid / OW) % OH;\n"
"    int c = (gid / (OW * OH)) % C;\n"
"    int n = gid / (OW * OH * C);\n"
"    float s = 0.0f;\n"
"    for (int r = 0; r < K; r++) {\n"
"        for (int q = 0; q < K; q++) {\n"
"            int ih = oh * stride + r;\n"
"            int iw = ow * stride + q;\n"
"            if (ih >= H || iw >= W) continue;\n"
"            s += X[((n * C + c) * H + ih) * W + iw];\n"
"        }\n"
"    }\n"
"    Y[gid] = s / (float)(K * K);\n"
"}\n"
"__kernel void t_avgpool_bwd(__global float* DY, __global float* DX,\n"
"                            int N, int C, int H, int W, int K, int stride, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * H * W) return;\n"
"    int w = gid % W;\n"
"    int h = (gid / W) % H;\n"
"    int c = (gid / (W * H)) % C;\n"
"    int n = gid / (W * H * C);\n"
"    float acc = 0.0f;\n"
"    float inv = 1.0f / (float)(K * K);\n"
"    for (int oh = 0; oh < OH; oh++) {\n"
"        int r0 = h - oh * stride;\n"
"        if (r0 < 0 || r0 >= K) continue;\n"
"        for (int ow = 0; ow < OW; ow++) {\n"
"            int s0 = w - ow * stride;\n"
"            if (s0 < 0 || s0 >= K) continue;\n"
"            acc += DY[((n * C + c) * OH + oh) * OW + ow];\n"
"        }\n"
"    }\n"
"    DX[gid] = acc * inv;\n"
"}\n"
/* dir=0: (M,HW,C) → (M,C,HW)；dir=1: 反向。用于 conv 输出(NHWC) 与池化输入(NCHW) 的衔接。 */
"__kernel void t_permute(__global float* A, __global float* B, int M, int HW, int C, int dir) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= M * HW * C) return;\n"
"    if (dir == 0) {\n"
"        /* 输出 NCHW：gid = (n*C + c)*HW + i，i 变化最快。 */\n"
"        int i = gid % HW;\n"
"        int c = (gid / HW) % C;\n"
"        int n = gid / (HW * C);\n"
"        B[gid] = A[(n * HW + i) * C + c];\n"
"    } else {\n"
"        /* 输出 NHWC：gid = (n*HW + i)*C + c，c 变化最快。 */\n"
"        int c = gid % C;\n"
"        int i = (gid / C) % HW;\n"
"        int n = gid / (C * HW);\n"
"        B[gid] = A[(n * C + c) * HW + i];\n"
"    }\n"
"}\n"
/* ---- 深度可分离卷积（depthwise）：输入 NCHW，输出 NHWC（便于接 sumRows/FC） ---- */
"__kernel void t_dwconv(__global float* X, __global float* KER, __global float* B, __global float* Y,\n"
"                       int N, int C, int H, int WD, int R, int S, int pad, int stride, int dil, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * OH * OW * C) return;\n"
"    int c = gid % C;\n"
"    int ow = (gid / C) % OW;\n"
"    int oh = (gid / (C * OW)) % OH;\n"
"    int n = gid / (C * OW * OH);\n"
"    float acc = B[c];\n"
"    for (int r = 0; r < R; r++) {\n"
"        int ih = oh * stride - pad + r * dil;\n"
"        if (ih < 0 || ih >= H) continue;\n"
"        for (int s = 0; s < S; s++) {\n"
"            int iw = ow * stride - pad + s * dil;\n"
"            if (iw < 0 || iw >= WD) continue;\n"
"            acc += X[((n * C + c) * H + ih) * WD + iw] * KER[(c * R + r) * S + s];\n"
"        }\n"
"    }\n"
"    Y[gid] = acc;\n"
"}\n"
"__kernel void t_dwconv_bwd_x(__global float* DY, __global float* KER, __global float* DX,\n"
"                             int N, int C, int H, int WD, int R, int S, int pad, int stride, int dil, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= N * C * H * WD) return;\n"
"    int w = gid % WD;\n"
"    int h = (gid / WD) % H;\n"
"    int c = (gid / (WD * H)) % C;\n"
"    int n = gid / (WD * H * C);\n"
"    float acc = 0.0f;\n"
"    for (int r = 0; r < R; r++) {\n"
"        int ih = h + pad - r * dil;\n"
"        if (ih < 0 || ih % stride != 0) continue;\n"
"        int oh = ih / stride;\n"
"        if (oh >= OH) continue;\n"
"        for (int s = 0; s < S; s++) {\n"
"            int iw = w + pad - s * dil;\n"
"            if (iw < 0 || iw % stride != 0) continue;\n"
"            int ow = iw / stride;\n"
"            if (ow >= OW) continue;\n"
"            acc += DY[((n * OH + oh) * OW + ow) * C + c] * KER[(c * R + r) * S + s];\n"
"        }\n"
"    }\n"
"    DX[gid] = acc;\n"
"}\n"
"__kernel void t_dwconv_bwd_w(__global float* X, __global float* DY, __global float* DW,\n"
"                             int N, int C, int H, int WD, int R, int S, int pad, int stride, int dil, int OH, int OW) {\n"
"    int gid = get_global_id(0);\n"
"    if (gid >= C * R * S) return;\n"
"    int s = gid % S;\n"
"    int r = (gid / S) % R;\n"
"    int c = gid / (S * R);\n"
"    float acc = 0.0f;\n"
"    for (int n = 0; n < N; n++) {\n"
"        for (int oh = 0; oh < OH; oh++) {\n"
"            int ih = oh * stride - pad + r * dil;\n"
"            if (ih < 0 || ih >= H) continue;\n"
"            for (int ow = 0; ow < OW; ow++) {\n"
"                int iw = ow * stride - pad + s * dil;\n"
"                if (iw < 0 || iw >= WD) continue;\n"
"                acc += X[((n * C + c) * H + ih) * WD + iw] * DY[((n * OH + oh) * OW + ow) * C + c];\n"
"            }\n"
"        }\n"
"    }\n"
"    DW[gid] = acc;\n"
"}\n"
/* ---- 融合算子：RoPE ----
 *
 * 旧图：qs = q·P（P 是 2×2 块对角置换）→ qr = q⊙cos + qs⊙sin，共 4 次 kernel。
 * 这里合成 1 次：qr[i] = q[i]*cos[i] + q[i^1]*sin[i]（行内 pair 互换）。
 * 数值顺序与旧图一致（两次乘、一次加，未开 mad），因此结果逐位相同。
 * mode=1 为反向：dq[i] = dqr[i]*cos[i] + dqr[i^1]*sin[i^1]。
 */
"__kernel void t_rope(__global float* X, __global float* C, __global float* S, __global float* O,\n"
"                     int n, int D, int mode) {\n"
"    int i = get_global_id(0);\n"
"    if (i >= n) return;\n"
"    int col = i % D;\n"
"    int j2 = i - col + (col ^ 1);\n"
"    volatile float a = X[i] * C[i];\n"
"    volatile float s = S[i];\n"
"    if (mode == 1) s = S[j2];\n"
"    volatile float b = X[j2] * s;\n"
"    O[i] = a + b;\n"
"}\n";

static int sl_gt_build(void) {
    if (sl_gt_prog) return 1;
    if (!sl_gpu_ready()) return 0;
    sl_gt_prog = sl_gpu_compile(SL_GT_SRC);
    return sl_gt_prog != NULL;
}

static cl_kernel sl_gt_kernel(cl_kernel* slot, const char* name) {
    if (*slot) return *slot;
    if (!sl_gt_build()) { sl_gt_set_err(SL_GT_E_NOGPU); return NULL; }
    cl_int err = 0;
    cl_kernel k = sl_gpu.CreateKernel(sl_gt_prog, name, &err);
    if (err != 0 || !k) { sl_gt_set_err(SL_GT_E_NOGPU); return NULL; }
    *slot = k;
    return k;
}

/**
 * 登记一个设备缓冲，返回 1 起的小整数 handle（0=失败）。
 *
 * `n` 是**元素个数**，必须一起记下来：算子入口要拿它做形状校验，
 * 否则维度写错会直接越界读写设备缓冲（实测 0xC0000005，没有任何提示）。
 */
static long long sl_gt_register(cl_mem m, int n) {
    if (!m) return 0;
    for (int i = 0; i < sl_gt_high; i++) {
        if (!sl_gt_slots[i].used) {
            sl_gt_slots[i].used = 1;
            sl_gt_slots[i].mem = m;
            sl_gt_slots[i].n = n;
            sl_gt_used++;
            if (sl_gt_used > sl_gt_peak) sl_gt_peak = sl_gt_used;
            return (long long)i + 1;
        }
    }
    if (sl_gt_high >= SL_GT_MAX) { sl_gt_pool_put(m, n); sl_gt_set_err(SL_GT_E_FULL); return 0; }
    int i = sl_gt_high++;
    sl_gt_slots[i].used = 1;
    sl_gt_slots[i].mem = m;
    sl_gt_slots[i].n = n;
    sl_gt_used++;
    if (sl_gt_used > sl_gt_peak) sl_gt_peak = sl_gt_used;
    return (long long)i + 1;
}

static cl_mem sl_gt_mem(long long h) {
    if (h <= 0 || h > sl_gt_high) return NULL;
    sl_gt_slot* s = &sl_gt_slots[(int)h - 1];
    return s->used ? s->mem : NULL;
}

/** handle 对应的元素个数；无效 handle 返回 0。 */
static int sl_gt_len(long long h) {
    if (!sl_gt_mem(h)) return 0;
    return sl_gt_slots[(int)h - 1].n;
}

static cl_mem sl_gt_alloc(int n) {
    if (n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return NULL; }
#ifdef _WIN32
    if (sl_ct_active()) return (cl_mem)sl_ct_take(n);
#endif
    /* 先找同尺寸的回收块：训练循环里的临时张量尺寸稳定，命中率接近 100%。 */
    cl_mem pooled = sl_gt_pool_get(n);
    if (pooled) return pooled;
    cl_int err = 0;
    cl_mem m = sl_gpu.CreateBuffer(sl_gpu.ctx, CL_MEM_READ_WRITE,
                                   (unsigned long long)n * sizeof(float), NULL, &err);
    if (err != 0) sl_gt_set_err(SL_GT_E_ALLOC);
    return (err == 0) ? m : NULL;
}

/* ================= CUDA tape 后端（实验性，SL_GPU_BACKEND=cuda） =================
 *
 * 与 OpenCL 版共用**同一份张量注册表**（句柄仍是 1 起的小整数），区别只在：
 *   - 分配/回收：cudaMalloc + 按元素数精确匹配的回收池（避免 cudaFree 的隐式同步）；
 *   - 算子：NVRTC 现场编译的 kernel，经驱动 API（nvcuda.dll）启动；
 *   - GEMM：cuBLAS（与 PyTorch 同一条库）；
 *   - 搬运：cudaMemcpy。
 *
 * 默认关闭：只有环境变量 `SL_GPU_BACKEND=cuda`（或旧名 `SL_CUDA_TAPE=1`）
 * 且初始化成功时才接管，门禁和现有脚本仍走 OpenCL。
 *
 * 精度口径与 OpenCL 版一致：float32；NVRTC 用 `--fmad=false` 关闭 FMA 收缩，
 * 逐元素算子与 OpenCL 内核的运算顺序相同。GEMM 走 cuBLAS，累加顺序与
 * OpenCL 分块内核不同，因此只是数值相近（这本来就是换后端的预期）。
 */
#ifdef _WIN32

typedef int (*ct_nvrtc_create_fn)(void**, const char*, const char*, int,
                                  const char* const*, const char* const*);
typedef int (*ct_nvrtc_compile_fn)(void*, int, const char* const*);
typedef int (*ct_nvrtc_logsize_fn)(void*, size_t*);
typedef int (*ct_nvrtc_log_fn)(void*, char*);
typedef int (*ct_nvrtc_ptxsize_fn)(void*, size_t*);
typedef int (*ct_nvrtc_ptx_fn)(void*, char*);
typedef int (*ct_nvrtc_destroy_fn)(void**);
typedef int (*ct_cuinit_fn)(unsigned);
typedef int (*ct_cudevget_fn)(int*, int);
typedef int (*ct_cuattr_fn)(int*, int, int);
typedef int (*ct_curetain_fn)(void**, int);
typedef int (*ct_cusetctx_fn)(void*);
typedef int (*ct_cumodload_fn)(void**, const void*, unsigned, int*, void**);
typedef int (*ct_cumodget_fn)(void**, void*, const char*);
typedef int (*ct_culaunch_fn)(void*, unsigned, unsigned, unsigned,
                              unsigned, unsigned, unsigned, unsigned,
                              void*, void**, void**);
typedef int (*ct_cuerrstr_fn)(int, const char**);

#define SL_CT_MAXFN 96
#define SL_CT_POOL_MAX 4096
/* 缓存上限设得比显存略小：cudaFree 会隐式同步，热路径里绝不能被触发。
 * 真正兜底靠“分配失败 -> 整池回收 -> 重试一次”。 */
#define SL_CT_POOL_MAX_BYTES ((size_t)6144 * 1024 * 1024)

static struct {
    int state;              /* 0=未探测 1=关闭 2=就绪 3=失败 */
    int dev;
    void* ctx;
    void* module;
    const char* fname[SL_CT_MAXFN];
    void* fn[SL_CT_MAXFN];
    int nfn;
    void* pool[SL_CT_POOL_MAX];
    int poolN[SL_CT_POOL_MAX];
    int poolC;
    size_t poolB;
    char err[256];
    HMODULE nvrtc, drv;
    ct_nvrtc_create_fn nvrtcCreate;
    ct_nvrtc_compile_fn nvrtcCompile;
    ct_nvrtc_logsize_fn nvrtcLogSize;
    ct_nvrtc_log_fn nvrtcLog;
    ct_nvrtc_ptxsize_fn nvrtcPtxSize;
    ct_nvrtc_ptx_fn nvrtcPtx;
    ct_nvrtc_destroy_fn nvrtcDestroy;
    ct_cuinit_fn cuInit;
    ct_cudevget_fn cuDevGet;
    ct_cuattr_fn cuAttr;
    ct_curetain_fn cuRetain;
    ct_cusetctx_fn cuSetCtx;
    ct_cumodload_fn cuModLoad;
    ct_cumodget_fn cuModGet;
    ct_culaunch_fn cuLaunch;
    ct_cuerrstr_fn cuErrStr;
} sl_ct;

/* 先按 %CUDA_PATH%\bin\x64、\bin 的全路径加载（nvrtc 依赖同目录的 builtins），
 * 再回落到 PATH 里的裸名。 */
static HMODULE sl_ct_load(const char* name) {
    char base[512], full[1024];
    DWORD n = GetEnvironmentVariableA("CUDA_PATH", base, (DWORD)sizeof(base));
    if (n > 0 && n < sizeof(base)) {
        HMODULE h;
        snprintf(full, sizeof(full), "%s\\bin\\x64\\%s", base, name);
        h = LoadLibraryExA(full, NULL, LOAD_WITH_ALTERED_SEARCH_PATH);
        if (h) return h;
        snprintf(full, sizeof(full), "%s\\bin\\%s", base, name);
        h = LoadLibraryExA(full, NULL, LOAD_WITH_ALTERED_SEARCH_PATH);
        if (h) return h;
    }
    return LoadLibraryA(name);
}

/* 内核源：与 OpenCL 版公式逐条对应（含 label smoothing CE / AdamW / RoPE）。 */
static const char* SL_CT_SRC =
"extern \"C\" __global__ void ct_fill0(float* X,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)X[i]=0.0f;}\n"
"extern \"C\" __global__ void ct_copy(float* X,float* O,int n,int off){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)O[i]=X[off+i];}\n"
"extern \"C\" __global__ void ct_gather_idx(float* S,float* I,float* O,int m,int cols,int off){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<m*cols){int r=i/cols;int c=i-r*cols;O[i]=S[(int)I[off+r]*cols+c];}}\n"
"extern \"C\" __global__ void ct_add(float* A,float* B,float* O,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)O[i]=A[i]+B[i];}\n"
"extern \"C\" __global__ void ct_sub(float* A,float* B,float* O,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)O[i]=A[i]-B[i];}\n"
"extern \"C\" __global__ void ct_mul(float* A,float* B,float* O,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)O[i]=A[i]*B[i];}\n"
"extern \"C\" __global__ void ct_scale(float* A,float* O,float s,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)O[i]=A[i]*s;}\n"
"extern \"C\" __global__ void ct_exp(float* A,float* O,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)O[i]=expf(A[i]);}\n"
"extern \"C\" __global__ void ct_relu(float* X,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)X[i]=(X[i]>0.0f)?X[i]:0.0f;}\n"
"extern \"C\" __global__ void ct_relu_bwd(float* G,float* A,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)G[i]=(A[i]>0.0f)?G[i]:0.0f;}\n"
"extern \"C\" __global__ void ct_sigmoid(float* X,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)X[i]=1.0f/(1.0f+expf(-X[i]));}\n"
"extern \"C\" __global__ void ct_sigmoid_bwd(float* G,float* Y,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)G[i]=G[i]*Y[i]*(1.0f-Y[i]);}\n"
"extern \"C\" __global__ void ct_tanh(float* X,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)X[i]=tanhf(X[i]);}\n"
"extern \"C\" __global__ void ct_tanh_bwd(float* G,float* Y,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)G[i]=G[i]*(1.0f-Y[i]*Y[i]);}\n"
"extern \"C\" __global__ void ct_mul_into(float* A,float* B,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)A[i]=A[i]*B[i];}\n"
"extern \"C\" __global__ void ct_scatter_add(float* G,float* OUT,int off,int n){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)OUT[off+i]+=G[i];}\n"
"extern \"C\" __global__ void ct_sumrows(float* X,float* O,int M,int N){int j=blockIdx.x*blockDim.x+threadIdx.x;if(j<N){float s=0.0f;for(int i=0;i<M;i++)s+=X[i*N+j];O[j]=s;}}\n"
"extern \"C\" __global__ void ct_rowsum(float* X,float* O,int M,int N){int r=blockIdx.x*blockDim.x+threadIdx.x;if(r<M){float s=0.0f;for(int j=0;j<N;j++)s+=X[r*N+j];O[r]=s;}}\n"
"extern \"C\" __global__ void ct_softmax(float* X,float* O,int M,int N){int r=blockIdx.x*blockDim.x+threadIdx.x;if(r<M){int b=r*N;float mx=X[b];for(int j=1;j<N;j++){float v=X[b+j];if(v>mx)mx=v;}float s=0.0f;for(int j=0;j<N;j++)s+=expf(X[b+j]-mx);float inv=1.0f/s;for(int j=0;j<N;j++)O[b+j]=expf(X[b+j]-mx)*inv;}}\n"
"extern \"C\" __global__ void ct_softmax_bwd(float* Y,float* DY,float* DX,int M,int N){int r=blockIdx.x*blockDim.x+threadIdx.x;if(r<M){int b=r*N;float dot=0.0f;for(int j=0;j<N;j++)dot+=Y[b+j]*DY[b+j];for(int j=0;j<N;j++)DX[b+j]=Y[b+j]*(DY[b+j]-dot);}}\n"
"extern \"C\" __global__ void ct_layernorm(float* X,float* O,int M,int N,float eps){int r=blockIdx.x*blockDim.x+threadIdx.x;if(r<M){int b=r*N;float mean=0.0f;for(int j=0;j<N;j++)mean+=X[b+j];mean/=(float)N;float var=0.0f;for(int j=0;j<N;j++){float d=X[b+j]-mean;var+=d*d;}var/=(float)N;float inv=1.0f/sqrtf(var+eps);for(int j=0;j<N;j++)O[b+j]=(X[b+j]-mean)*inv;}}\n"
"extern \"C\" __global__ void ct_layernorm_bwd(float* X,float* DY,float* DX,int M,int N,float eps){int r=blockIdx.x*blockDim.x+threadIdx.x;if(r<M){int b=r*N;float mean=0.0f;for(int j=0;j<N;j++)mean+=X[b+j];mean/=(float)N;float var=0.0f;for(int j=0;j<N;j++){float d=X[b+j]-mean;var+=d*d;}var/=(float)N;float inv=1.0f/sqrtf(var+eps);float mdy=0.0f,mdn=0.0f;for(int j=0;j<N;j++){float norm=(X[b+j]-mean)*inv;mdy+=DY[b+j];mdn+=DY[b+j]*norm;}mdy/=(float)N;mdn/=(float)N;for(int j=0;j<N;j++){float norm=(X[b+j]-mean)*inv;DX[b+j]=inv*(DY[b+j]-mdy-norm*mdn);}}}\n"
"extern \"C\" __global__ void ct_transpose(float* X,float* O,int M,int N){int r=blockIdx.x*blockDim.x+threadIdx.x;int c=blockIdx.y*blockDim.y+threadIdx.y;if(r<M&&c<N)O[c*M+r]=X[r*N+c];}\n"
"extern \"C\" __global__ void ct_mulcols(float* X,float* G,float* O,int M,int N){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<M*N)O[i]=X[i]*G[i%N];}\n"
"extern \"C\" __global__ void ct_addcols(float* X,float* B,float* O,int M,int N){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<M*N)O[i]=X[i]+B[i%N];}\n"
"extern \"C\" __global__ void ct_rope(float* X,float* C,float* S,float* O,int n,int D,int mode){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n){int col=i%D;int j2=i-col+(col^1);float a=X[i]*C[i];float s=(mode==1)?S[j2]:S[i];O[i]=a+X[j2]*s;}}\n"
/* ---- 头维度批处理（GBAT）专用内核：布局统一为 [batch][rows][cols] 连续 ---- */
"extern \"C\" __global__ void ct_transpose_b(float* X,float* O,int M,int N,int batch){int r=blockIdx.x*blockDim.x+threadIdx.x;int c=blockIdx.y*blockDim.y+threadIdx.y;int b=blockIdx.z;if(r<M&&c<N)O[(b*N+c)*M+r]=X[(b*M+r)*N+c];}\n"
"extern \"C\" __global__ void ct_addmask(float* X,float* MK,float* O,int n,int period){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n)O[i]=X[i]+MK[i%period];}\n"
"extern \"C\" __global__ void ct_sumbatch(float* X,float* O,int n,int batch){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n){float s=0.0f;for(int b=0;b<batch;b++)s+=X[b*n+i];O[i]=s;}}\n"
"extern \"C\" __global__ void ct_repbatch(float* G,float* O,int n,int batch){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i<n*batch)O[i]=G[i%n];}\n"
"extern \"C\" __global__ void ct_ce(float* L,float* Y,float* LOSS,int M,int C,float eps){int r=blockIdx.x*blockDim.x+threadIdx.x;if(r>=M)return;float mx=L[r*C];for(int j=1;j<C;j++){float v=L[r*C+j];if(v>mx)mx=v;}float s=0.0f;for(int j=0;j<C;j++)s+=expf(L[r*C+j]-mx);int lab=(int)Y[r];if(lab<0)lab=0;if(lab>=C)lab=C-1;float logsum=0.0f;for(int j=0;j<C;j++)logsum+=(L[r*C+j]-mx);float lse=logf(s);float logplab=(L[r*C+lab]-mx)-lse;LOSS[r]=-(1.0f-eps)*logplab-(eps/(float)C)*(logsum-(float)C*lse);float inv=1.0f/(float)M;for(int j=0;j<C;j++){float p=expf(L[r*C+j]-mx)/s;float t=(j==lab)?1.0f:0.0f;float tt=(1.0f-eps)*t+eps/(float)C;L[r*C+j]=(p-tt)*inv;}}\n"
"extern \"C\" __global__ void ct_ce_off(float* L,float* Y,float* LOSS,int M,int C,float eps,int off){int r=blockIdx.x*blockDim.x+threadIdx.x;if(r>=M)return;float mx=L[r*C];for(int j=1;j<C;j++){float v=L[r*C+j];if(v>mx)mx=v;}float s=0.0f;for(int j=0;j<C;j++)s+=expf(L[r*C+j]-mx);int lab=(int)Y[r];if(lab<0)lab=0;if(lab>=C)lab=C-1;float logsum=0.0f;for(int j=0;j<C;j++)logsum+=(L[r*C+j]-mx);float lse=logf(s);float logplab=(L[r*C+lab]-mx)-lse;LOSS[off+r]=-(1.0f-eps)*logplab-(eps/(float)C)*(logsum-(float)C*lse);float inv=1.0f/(float)M;for(int j=0;j<C;j++){float p=expf(L[r*C+j]-mx)/s;float t=(j==lab)?1.0f:0.0f;float tt=(1.0f-eps)*t+eps/(float)C;L[r*C+j]=(p-tt)*inv;}}\n"
"extern \"C\" __global__ void ct_adam(float* W,float* G,float* MV,float* VV,int n,float lr,float b1,float b2,float eps,float wd,float bc1,float bc2){int i=blockIdx.x*blockDim.x+threadIdx.x;if(i>=n)return;float g=G[i];float m=b1*MV[i]+(1.0f-b1)*g;float v=b2*VV[i]+(1.0f-b2)*g*g;MV[i]=m;VV[i]=v;float mh=m/bc1;float vh=v/bc2;W[i]-=lr*(mh/(sqrtf(vh)+eps)+wd*W[i]);}\n";

static int sl_ct_active(void) {
    /* 首次被问到时才探测环境变量：这样即使脚本没先调 gpuTensorReady，
     * 第一个张量操作也会落到正确的后端，gpuBackend() 也不会误报。 */
    if (sl_ct.state == 0) sl_ct_ready();
    return sl_ct.state == 2;
}

static int sl_ct_ready(void) {
    if (sl_ct.state) return sl_ct.state == 2;
    const char* env = getenv("SL_GPU_BACKEND");
    int want = (env && (strcmp(env, "cuda") == 0 || strcmp(env, "CUDA") == 0));
    if (!want) {
        const char* t = getenv("SL_CUDA_TAPE");
        want = (t && strcmp(t, "1") == 0);
    }
    if (!want) { sl_ct.state = 1; return 0; }

    /* 先置 2 防止重入；失败再改 3。 */
    sl_ct.state = 2;
    {
        static const char* nvnames[] = {
            "nvrtc64_133_0.dll", "nvrtc64_132_0.dll", "nvrtc64_131_0.dll",
            "nvrtc64_130_0.dll", "nvrtc64_129_0.dll", "nvrtc64_128_0.dll",
            "nvrtc64_120_0.dll", "nvrtc64_112_0.dll", "nvrtc64_111_0.dll",
            "nvrtc64_110_0.dll", "nvrtc64_102_0.dll", "nvrtc64_101_0.dll",
            "nvrtc64_100_0.dll"
        };
        int i, rc, major = 5, minor = 2;
        size_t psz = 0;
        void* prog = NULL;
        char* ptxbuf = NULL;
        int dev = 0;

        for (i = 0; i < (int)(sizeof(nvnames) / sizeof(nvnames[0])) && !sl_ct.nvrtc; i++)
            sl_ct.nvrtc = sl_ct_load(nvnames[i]);
        sl_ct.drv = sl_ct_load("nvcuda.dll");
        if (!sl_ct.nvrtc || !sl_ct.drv) {
            snprintf(sl_ct.err, sizeof(sl_ct.err), "%s not found",
                     sl_ct.nvrtc ? "nvcuda.dll" : "nvrtc64_*.dll");
            sl_ct.state = 3;
            return 0;
        }
        sl_ct.nvrtcCreate = (ct_nvrtc_create_fn)GetProcAddress(sl_ct.nvrtc, "nvrtcCreateProgram");
        sl_ct.nvrtcCompile = (ct_nvrtc_compile_fn)GetProcAddress(sl_ct.nvrtc, "nvrtcCompileProgram");
        sl_ct.nvrtcLogSize = (ct_nvrtc_logsize_fn)GetProcAddress(sl_ct.nvrtc, "nvrtcGetProgramLogSize");
        sl_ct.nvrtcLog = (ct_nvrtc_log_fn)GetProcAddress(sl_ct.nvrtc, "nvrtcGetProgramLog");
        sl_ct.nvrtcPtxSize = (ct_nvrtc_ptxsize_fn)GetProcAddress(sl_ct.nvrtc, "nvrtcGetPTXSize");
        sl_ct.nvrtcPtx = (ct_nvrtc_ptx_fn)GetProcAddress(sl_ct.nvrtc, "nvrtcGetPTX");
        sl_ct.nvrtcDestroy = (ct_nvrtc_destroy_fn)GetProcAddress(sl_ct.nvrtc, "nvrtcDestroyProgram");
        sl_ct.cuInit = (ct_cuinit_fn)GetProcAddress(sl_ct.drv, "cuInit");
        sl_ct.cuDevGet = (ct_cudevget_fn)GetProcAddress(sl_ct.drv, "cuDeviceGet");
        sl_ct.cuAttr = (ct_cuattr_fn)GetProcAddress(sl_ct.drv, "cuDeviceGetAttribute");
        sl_ct.cuRetain = (ct_curetain_fn)GetProcAddress(sl_ct.drv, "cuDevicePrimaryCtxRetain");
        sl_ct.cuSetCtx = (ct_cusetctx_fn)GetProcAddress(sl_ct.drv, "cuCtxSetCurrent");
        sl_ct.cuModLoad = (ct_cumodload_fn)GetProcAddress(sl_ct.drv, "cuModuleLoadDataEx");
        sl_ct.cuModGet = (ct_cumodget_fn)GetProcAddress(sl_ct.drv, "cuModuleGetFunction");
        sl_ct.cuLaunch = (ct_culaunch_fn)GetProcAddress(sl_ct.drv, "cuLaunchKernel");
        sl_ct.cuErrStr = (ct_cuerrstr_fn)GetProcAddress(sl_ct.drv, "cuGetErrorString");
        if (!sl_ct.nvrtcCreate || !sl_ct.nvrtcCompile || !sl_ct.nvrtcPtx ||
            !sl_ct.cuInit || !sl_ct.cuRetain || !sl_ct.cuSetCtx ||
            !sl_ct.cuModLoad || !sl_ct.cuModGet || !sl_ct.cuLaunch) {
            snprintf(sl_ct.err, sizeof(sl_ct.err), "missing entry points");
            sl_ct.state = 3;
            return 0;
        }
        rc = sl_ct.cuInit(0);
        if (rc == 0) rc = sl_ct.cuDevGet(&dev, 0);
        if (rc == 0 && sl_ct.cuAttr) {
            int a = 0, b = 0;
            sl_ct.cuAttr(&a, 75, dev);   /* CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR */
            sl_ct.cuAttr(&b, 76, dev);   /* ..._MINOR */
            if (a > 0) { major = a; minor = b; }
        }
        if (rc == 0) rc = sl_ct.cuRetain(&sl_ct.ctx, dev);
        if (rc == 0) rc = sl_ct.cuSetCtx(sl_ct.ctx);
        if (rc != 0) {
            snprintf(sl_ct.err, sizeof(sl_ct.err), "driver init rc=%d", rc);
            sl_ct.state = 3;
            return 0;
        }
        sl_ct.dev = dev;
        if (!sl_cublas_ready()) {
            snprintf(sl_ct.err, sizeof(sl_ct.err), "cudart/cuBLAS not available");
            sl_ct.state = 3;
            return 0;
        }
        {
            char arch[64];
            const char* opts[2];
            snprintf(arch, sizeof(arch), "--gpu-architecture=compute_%d%d", major, minor);
            opts[0] = arch;
            opts[1] = "--fmad=false";
            rc = sl_ct.nvrtcCreate(&prog, SL_CT_SRC, "sl_ct.cu", 0, NULL, NULL);
            if (rc == 0) rc = sl_ct.nvrtcCompile(prog, 2, opts);
            if (rc != 0) {
                size_t ls = 0;
                sl_ct.err[0] = '\0';
                if (prog && sl_ct.nvrtcLogSize && sl_ct.nvrtcLog &&
                    sl_ct.nvrtcLogSize(prog, &ls) == 0 && ls > 1 && ls < sizeof(sl_ct.err)) {
                    char* lg = (char*)malloc(ls + 1);
                    if (lg) { sl_ct.nvrtcLog(prog, lg); lg[ls] = '\0'; snprintf(sl_ct.err, sizeof(sl_ct.err), "%s", lg); free(lg); }
                }
                if (prog && sl_ct.nvrtcDestroy) sl_ct.nvrtcDestroy(&prog);
                sl_ct.state = 3;
                return 0;
            }
            if (sl_ct.nvrtcPtxSize(prog, &psz) != 0) psz = 0;
            ptxbuf = (char*)malloc(psz + 1);
            if (!ptxbuf || sl_ct.nvrtcPtx(prog, ptxbuf) != 0) {
                snprintf(sl_ct.err, sizeof(sl_ct.err), "nvrtc ptx extraction failed");
                if (ptxbuf) free(ptxbuf);
                if (sl_ct.nvrtcDestroy) sl_ct.nvrtcDestroy(&prog);
                sl_ct.state = 3;
                return 0;
            }
            if (sl_ct.nvrtcDestroy) sl_ct.nvrtcDestroy(&prog);
            rc = sl_ct.cuModLoad(&sl_ct.module, ptxbuf, 0, NULL, NULL);
            free(ptxbuf);
            if (rc != 0 || !sl_ct.module) {
                const char* s = "";
                if (sl_ct.cuErrStr) sl_ct.cuErrStr(rc, &s);
                snprintf(sl_ct.err, sizeof(sl_ct.err), "cuModuleLoadDataEx rc=%d %s", rc, s);
                sl_ct.state = 3;
                return 0;
            }
        }
    }
    fprintf(stderr, "[cuda-tape] ready on device %d\n", sl_ct.dev);
    return 1;
}

/* 精确尺寸回收池：训练循环每步的临时张量尺寸稳定，命中后不再调用 cudaMalloc。 */
static void sl_ct_pool_flush(void) {
    int i;
    for (i = 0; i < sl_ct.poolC; i++)
        if (sl_cu.dFree) sl_cu.dFree(sl_ct.pool[i]);
    sl_ct.poolC = 0;
    sl_ct.poolB = 0;
}

static void* sl_ct_take(int n) {
    if (n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return NULL; }
    {
        int i;
        for (i = 0; i < sl_ct.poolC; i++) {
            if (sl_ct.poolN[i] == n) {
                void* p = sl_ct.pool[i];
                sl_ct.poolC--;
                sl_ct.pool[i] = sl_ct.pool[sl_ct.poolC];
                sl_ct.poolN[i] = sl_ct.poolN[sl_ct.poolC];
                sl_ct.poolB -= (size_t)n * sizeof(float);
                return p;
            }
        }
    }
    {
        void* d = NULL;
        if (sl_cu.dMalloc(&d, (size_t)n * sizeof(float)) != 0 || !d) {
            /* 显存不够：先回收整池（只同步这一次），再重试。 */
            sl_ct_pool_flush();
            d = NULL;
            if (sl_cu.dMalloc(&d, (size_t)n * sizeof(float)) != 0 || !d) {
                sl_gt_set_err(SL_GT_E_ALLOC);
                return NULL;
            }
        }
        return d;
    }
}

static void sl_ct_give(void* p, int n) {
    size_t bytes;
    if (!p) return;
    bytes = (size_t)n * sizeof(float);
    if (n <= 0 || sl_ct.poolC >= SL_CT_POOL_MAX ||
        sl_ct.poolB + bytes > SL_CT_POOL_MAX_BYTES) {
        if (sl_cu.dFree) sl_cu.dFree(p);
        return;
    }
    sl_ct.pool[sl_ct.poolC] = p;
    sl_ct.poolN[sl_ct.poolC] = n;
    sl_ct.poolC++;
    sl_ct.poolB += bytes;
}

/** handle → device 指针（CUDA 模式下注册表的 mem 字段存的就是它）。 */
static void* sl_ct_p(long long h) {
    return (void*)sl_gt_mem(h);
}

static void* sl_ct_fn(const char* name) {
    int i;
    for (i = 0; i < sl_ct.nfn; i++)
        if (strcmp(sl_ct.fname[i], name) == 0) return sl_ct.fn[i];
    if (sl_ct.nfn >= SL_CT_MAXFN) { sl_gt_set_err(SL_GT_E_NOGPU); return NULL; }
    {
        void* f = NULL;
        if (sl_ct.cuModGet(&f, sl_ct.module, name) != 0 || !f) {
            sl_gt_set_err(SL_GT_E_NOGPU);
            return NULL;
        }
        sl_ct.fname[sl_ct.nfn] = name;
        sl_ct.fn[sl_ct.nfn] = f;
        sl_ct.nfn++;
        return f;
    }
}

static int sl_ct_launch(const char* name, unsigned gx, unsigned gy, unsigned gz,
                        unsigned bx, unsigned by, unsigned bz, void** args) {
    void* f = sl_ct_fn(name);
    if (!f) return 0;
    if (sl_ct.cuLaunch(f, gx, gy, gz, bx, by, bz, 0, NULL, args, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return 1;
}

static int sl_ct_launch1(const char* name, int n, void** args) {
    if (n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    return sl_ct_launch(name, (unsigned)((n + 255) / 256), 1, 1, 256, 1, 1, args);
}

static int sl_ct_launch_rows(const char* name, int rows, void** args) {
    if (rows <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    return sl_ct_launch(name, (unsigned)((rows + 127) / 128), 1, 1, 128, 1, 1, args);
}

/* ---- 张量搬运 ---- */
static long long sl_ct_from(SlArray* a) {
    int n;
    float* h;
    void* d;
    if (!a || a->len <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    n = a->len;
    h = (float*)malloc((size_t)n * sizeof(float));
    if (!h) { sl_gt_set_err(SL_GT_E_ALLOC); return 0; }
    {
        int i;
        for (i = 0; i < n; i++) h[i] = (float)sl_arr_get_dbl(a, i);
    }
    d = sl_ct_take(n);
    if (!d) { free(h); return 0; }
    if (sl_cu.dMemcpy(d, h, (size_t)n * sizeof(float), 1) != 0) {
        free(h);
        sl_ct_give(d, n);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    free(h);
    return sl_gt_register((cl_mem)d, n);
}

static SlArray* sl_ct_to(long long h, int n) {
    float* host;
    SlArray* out;
    int cap, i;
    if (!sl_gt_mem(h)) { sl_gt_set_err(SL_GT_E_HANDLE); return sl_arr_new(1); }
    if (n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return sl_arr_new(1); }
    cap = sl_gt_len(h);
    if (n > cap) n = cap;
    host = (float*)malloc((size_t)n * sizeof(float));
    if (!host) return NULL;
    sl_cu.dMemcpy(host, sl_ct_p(h), (size_t)n * sizeof(float), 2);
    out = sl_arr_new(n);
    for (i = 0; i < n; i++) sl_arr_push_dbl(out, (double)host[i]);
    free(host);
    return out;
}

static long long sl_ct_zeros(int n) {
    void* O;
    void* args[2];
    if (n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &O; args[1] = &n;
    if (!sl_ct_launch1("ct_fill0", n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

static long long sl_ct_gather(long long hsrc, int off, int n) {
    void* X = sl_ct_p(hsrc);
    void* O;
    void* args[4];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hsrc) < (long long)off + n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &n; args[3] = &off;
    if (!sl_ct_launch1("ct_copy", n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

static long long sl_ct_gather_idx(long long hsrc, long long hidx, int m, int cols, int off) {
    void* S = sl_ct_p(hsrc);
    void* I = sl_ct_p(hidx);
    void* O;
    void* args[6];
    int total;
    if (!S || !I) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (m <= 0 || cols <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hidx) < (long long)off + m) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hsrc) < (long long)m * cols) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    total = m * cols;
    O = sl_ct_take(total);
    if (!O) return 0;
    args[0] = &S; args[1] = &I; args[2] = &O; args[3] = &m; args[4] = &cols; args[5] = &off;
    if (!sl_ct_launch1("ct_gather_idx", total, args)) { sl_ct_give(O, total); return 0; }
    return sl_gt_register((cl_mem)O, total);
}

/** GEMM 三布局，全部映射到 cublasSgemm（行主序 ↔ 列主序换维）。 */
static long long sl_ct_matmul(long long ha, long long hb, int M, int N, int P, int mode) {
    void* A = sl_ct_p(ha);
    void* B = sl_ct_p(hb);
    void* C;
    int rows;
    int rc;
    const float alpha = 1.0f, beta = 0.0f;
    if (!A || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || P <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(ha) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    {
        long long need = (mode == 1) ? (long long)M * P : (long long)N * P;
        if ((long long)sl_gt_len(hb) < need) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    }
    rows = (mode == 1) ? N : M;
    C = sl_ct_take(rows * P);
    if (!C) return 0;
    if (mode == 1) {
        /* C(N×P) = Aᵀ(M×N)·B(M×P) → Cᵀ(P×N) = Bᵀ·A */
        rc = sl_cu.sgemm(sl_cu.handle, 0, 1, P, N, M, &alpha, B, P, A, N, &beta, C, P);
    } else if (mode == 2) {
        /* C(M×P) = A(M×N)·Bᵀ(P×N) → Cᵀ(P×M) = B·Aᵀ */
        rc = sl_cu.sgemm(sl_cu.handle, 1, 0, P, M, N, &alpha, B, N, A, N, &beta, C, P);
    } else {
        rc = sl_cu.sgemm(sl_cu.handle, 0, 0, P, M, N, &alpha, B, P, A, N, &beta, C, P);
    }
    if (rc != 0) { sl_ct_give(C, rows * P); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0; }
    return sl_gt_register((cl_mem)C, rows * P);
}

/**
 * **批量 GEMM（行主序）**：把逐头循环里的 `batch` 次同形状小 GEMM 合成一次
 * `cublasSgemmStridedBatched`。三种布局与 `sl_ct_matmul` 一一对应：
 *
 *   mode 0: C_b(M×P) = A(M×N)·B_b(N×P)
 *   mode 1: C_b(N×P) = A_bᵀ(M×N)·B_b(M×P)
 *   mode 2: C_b(M×P) = A_b(M×N)·B_bᵀ(P×N)
 *
 * 操作数是否按 batch 分开，由**长度**推断：长度 ≥ batch*单份 即视为逐批，
 * 否则视为所有 batch 共用（stride=0，例如 q/k/v 共用的 LayerNorm 输出）。
 * 输出永远是连续的 [batch][rows][P]。
 */
static long long sl_ct_mm_batched(long long ha, long long hb, int M, int N, int P,
                                  int batch, int mode) {
    void* A = sl_ct_p(ha);
    void* B = sl_ct_p(hb);
    void* C;
    int rows, aBat, bBat;
    long long aNeed, bNeed;
    long long sA, sB, sC;
    int rc;
    const float alpha = 1.0f, beta = 0.0f;
    if (!A || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!sl_cu.sgemmB) { sl_gt_set_err(SL_GT_E_NOGPU); return 0; }
    if (M <= 0 || N <= 0 || P <= 0 || batch <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    aNeed = (long long)M * N;
    bNeed = (mode == 1) ? (long long)M * P : (mode == 2 ? (long long)P * N : (long long)N * P);
    if ((long long)sl_gt_len(ha) < aNeed || (long long)sl_gt_len(hb) < bNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE);
        return 0;
    }
    aBat = ((long long)sl_gt_len(ha) >= aNeed * batch);
    bBat = ((long long)sl_gt_len(hb) >= bNeed * batch);
    rows = (mode == 1) ? N : M;
    C = sl_ct_take(rows * P * batch);
    if (!C) return 0;
    sA = aBat ? aNeed : 0;
    sB = bBat ? bNeed : 0;
    sC = (long long)rows * P;
    if (mode == 1) {
        rc = sl_cu.sgemmB(sl_cu.handle, 0, 1, P, N, M, &alpha,
                          B, P, sB, A, N, sA, &beta, C, P, sC, batch);
    } else if (mode == 2) {
        rc = sl_cu.sgemmB(sl_cu.handle, 1, 0, P, M, N, &alpha,
                          B, N, sB, A, N, sA, &beta, C, P, sC, batch);
    } else {
        rc = sl_cu.sgemmB(sl_cu.handle, 0, 0, P, M, N, &alpha,
                          B, P, sB, A, N, sA, &beta, C, P, sC, batch);
    }
    if (rc != 0) { sl_ct_give(C, rows * P * batch); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0; }
    return sl_gt_register((cl_mem)C, rows * P * batch);
}

/* ---- 原地一元算子 ---- */
static long long sl_ct_unary_inplace(const char* name, long long hx, int n) {
    void* X = sl_ct_p(hx);
    void* args[2];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || sl_gt_len(hx) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    args[0] = &X; args[1] = &n;
    if (!sl_ct_launch1(name, n, args)) return 0;
    return hx;
}

/* ---- 原地二元算子（G 被就地改写） ---- */
static long long sl_ct_bwd_inplace(const char* name, long long hg, long long hb, int n) {
    void* G = sl_ct_p(hg);
    void* B = sl_ct_p(hb);
    void* args[3];
    if (!G || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || sl_gt_len(hg) < n || sl_gt_len(hb) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    args[0] = &G; args[1] = &B; args[2] = &n;
    if (!sl_ct_launch1(name, n, args)) return 0;
    return hg;
}

/* ---- 出参二元算子（O 新分配） ---- */
static long long sl_ct_binop(const char* name, long long ha, long long hb, int n) {
    void* A = sl_ct_p(ha);
    void* B = sl_ct_p(hb);
    void* O;
    void* args[4];
    if (!A || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || sl_gt_len(ha) < n || sl_gt_len(hb) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &A; args[1] = &B; args[2] = &O; args[3] = &n;
    if (!sl_ct_launch1(name, n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

static long long sl_ct_scale(long long ha, double s, int n) {
    void* A = sl_ct_p(ha);
    void* O;
    float fs = (float)s;
    void* args[4];
    if (!A) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || sl_gt_len(ha) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &A; args[1] = &O; args[2] = &fs; args[3] = &n;
    if (!sl_ct_launch1("ct_scale", n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

static long long sl_ct_exp(long long ha, int n) {
    void* A = sl_ct_p(ha);
    void* O;
    void* args[3];
    if (!A) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || sl_gt_len(ha) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &A; args[1] = &O; args[2] = &n;
    if (!sl_ct_launch1("ct_exp", n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

static long long sl_ct_mul_into(long long ha, long long hb, int n) {
    return sl_ct_bwd_inplace("ct_mul_into", ha, hb, n);
}

static long long sl_ct_scatter_add(long long hg, long long hout, int off, int n) {
    void* G = sl_ct_p(hg);
    void* O = sl_ct_p(hout);
    void* args[4];
    if (!G || !O) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hg) < n || sl_gt_len(hout) < off + n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    args[0] = &G; args[1] = &O; args[2] = &off; args[3] = &n;
    if (!sl_ct_launch1("ct_scatter_add", n, args)) return 0;
    return hout;
}

/* ---- 规约 / 归一化 ---- */
static long long sl_ct_rowsum(long long hx, int M, int N) {
    void* X = sl_ct_p(hx);
    void* O;
    void* args[4];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(M);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &M; args[3] = &N;
    if (!sl_ct_launch_rows("ct_rowsum", M, args)) { sl_ct_give(O, M); return 0; }
    return sl_gt_register((cl_mem)O, M);
}

static long long sl_ct_sum_rows(long long hx, int M, int N) {
    void* X = sl_ct_p(hx);
    void* O;
    void* args[4];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(N);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &M; args[3] = &N;
    if (!sl_ct_launch_rows("ct_sumrows", N, args)) { sl_ct_give(O, N); return 0; }
    return sl_gt_register((cl_mem)O, N);
}

static long long sl_ct_softmax(long long hx, int M, int N) {
    void* X = sl_ct_p(hx);
    void* O;
    void* args[4];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(M * N);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &M; args[3] = &N;
    if (!sl_ct_launch_rows("ct_softmax", M, args)) { sl_ct_give(O, M * N); return 0; }
    return sl_gt_register((cl_mem)O, M * N);
}

static long long sl_ct_softmax_bwd(long long hy, long long hdy, int M, int N) {
    void* Y = sl_ct_p(hy);
    void* DY = sl_ct_p(hdy);
    void* D;
    void* args[5];
    if (!Y || !DY) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hy) < (long long)M * N ||
        (long long)sl_gt_len(hdy) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    D = sl_ct_take(M * N);
    if (!D) return 0;
    args[0] = &Y; args[1] = &DY; args[2] = &D; args[3] = &M; args[4] = &N;
    if (!sl_ct_launch_rows("ct_softmax_bwd", M, args)) { sl_ct_give(D, M * N); return 0; }
    return sl_gt_register((cl_mem)D, M * N);
}

static long long sl_ct_layernorm(long long hx, int M, int N, double eps) {
    void* X = sl_ct_p(hx);
    void* O;
    float fe = (float)eps;
    void* args[5];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(M * N);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &M; args[3] = &N; args[4] = &fe;
    if (!sl_ct_launch_rows("ct_layernorm", M, args)) { sl_ct_give(O, M * N); return 0; }
    return sl_gt_register((cl_mem)O, M * N);
}

static long long sl_ct_layernorm_bwd(long long hx, long long hdy, int M, int N, double eps) {
    void* X = sl_ct_p(hx);
    void* DY = sl_ct_p(hdy);
    void* D;
    float fe = (float)eps;
    void* args[6];
    if (!X || !DY) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hx) < (long long)M * N ||
        (long long)sl_gt_len(hdy) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    D = sl_ct_take(M * N);
    if (!D) return 0;
    args[0] = &X; args[1] = &DY; args[2] = &D; args[3] = &M; args[4] = &N; args[5] = &fe;
    if (!sl_ct_launch_rows("ct_layernorm_bwd", M, args)) { sl_ct_give(D, M * N); return 0; }
    return sl_gt_register((cl_mem)D, M * N);
}

static long long sl_ct_transpose(long long hx, int M, int N) {
    void* X = sl_ct_p(hx);
    void* O;
    void* args[4];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(M * N);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &M; args[3] = &N;
    if (!sl_ct_launch("ct_transpose", (unsigned)((M + 15) / 16), (unsigned)((N + 15) / 16), 1,
                      16, 16, 1, args)) {
        sl_ct_give(O, M * N);
        return 0;
    }
    return sl_gt_register((cl_mem)O, M * N);
}

static long long sl_ct_colop(const char* name, long long hx, long long hb, int M, int N) {
    void* X = sl_ct_p(hx);
    void* B = sl_ct_p(hb);
    void* O;
    void* args[5];
    if (!X || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || (long long)sl_gt_len(hx) < (long long)M * N ||
        sl_gt_len(hb) < N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(M * N);
    if (!O) return 0;
    args[0] = &X; args[1] = &B; args[2] = &O; args[3] = &M; args[4] = &N;
    if (!sl_ct_launch1(name, M * N, args)) { sl_ct_give(O, M * N); return 0; }
    return sl_gt_register((cl_mem)O, M * N);
}

static long long sl_ct_rope(long long hx, long long hc, long long hs, int n, int D, int mode) {
    void* X = sl_ct_p(hx);
    void* C = sl_ct_p(hc);
    void* S = sl_ct_p(hs);
    void* O;
    void* args[7];
    if (!X || !C || !S) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || D <= 0 || (D % 2) != 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hx) < n || sl_gt_len(hc) < n || sl_gt_len(hs) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &X; args[1] = &C; args[2] = &S; args[3] = &O;
    args[4] = &n; args[5] = &D; args[6] = &mode;
    if (!sl_ct_launch1("ct_rope", n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

/* ---- 头维度批处理（GBAT）：批量转置 / 掩码广播加 / 批内求和 / 批内复制 ---- */

/** 逐批转置：[batch][M][N] → [batch][N][M]。 */
static long long sl_ct_transpose_b(long long hx, int M, int N, int batch) {
    void* X = sl_ct_p(hx);
    void* O;
    void* args[5];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || batch <= 0 ||
        (long long)sl_gt_len(hx) < (long long)M * N * batch) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(M * N * batch);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &M; args[3] = &N; args[4] = &batch;
    if (!sl_ct_launch("ct_transpose_b", (unsigned)((M + 15) / 16), (unsigned)((N + 15) / 16),
                      (unsigned)batch, 16, 16, 1, args)) {
        sl_ct_give(O, M * N * batch);
        return 0;
    }
    return sl_gt_register((cl_mem)O, M * N * batch);
}

/** 周期性掩码广播加：O[i] = X[i] + MK[i % period]（同一掩码在 batch 维重复）。 */
static long long sl_ct_addmask(long long hx, long long hm, int n, int period) {
    void* X = sl_ct_p(hx);
    void* MK = sl_ct_p(hm);
    void* O;
    void* args[5];
    if (!X || !MK) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || period <= 0 || sl_gt_len(hx) < n || sl_gt_len(hm) < period) {
        sl_gt_set_err(SL_GT_E_SHAPE);
        return 0;
    }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &X; args[1] = &MK; args[2] = &O; args[3] = &n; args[4] = &period;
    if (!sl_ct_launch1("ct_addmask", n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

/** 批内求和：[batch][n] → [n]（多头输出合并 / 共享输入的梯度归约共用）。 */
static long long sl_ct_sumbatch(long long hx, int n, int batch) {
    void* X = sl_ct_p(hx);
    void* O;
    void* args[4];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || batch <= 0 || (long long)sl_gt_len(hx) < (long long)n * batch) {
        sl_gt_set_err(SL_GT_E_SHAPE);
        return 0;
    }
    O = sl_ct_take(n);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &n; args[3] = &batch;
    if (!sl_ct_launch1("ct_sumbatch", n, args)) { sl_ct_give(O, n); return 0; }
    return sl_gt_register((cl_mem)O, n);
}

/** 批内复制：[n] → [batch][n]（批内求和的伴随算子）。 */
static long long sl_ct_repbatch(long long hx, int n, int batch) {
    void* X = sl_ct_p(hx);
    void* O;
    void* args[4];
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || batch <= 0 || sl_gt_len(hx) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    O = sl_ct_take(n * batch);
    if (!O) return 0;
    args[0] = &X; args[1] = &O; args[2] = &n; args[3] = &batch;
    if (!sl_ct_launch1("ct_repbatch", n * batch, args)) { sl_ct_give(O, n * batch); return 0; }
    return sl_gt_register((cl_mem)O, n * batch);
}

static double sl_ct_ce(long long hl, long long hy, int M, int C, double eps) {    void* L = sl_ct_p(hl);
    void* Y = sl_ct_p(hy);
    void* LOSS;
    float fe = (float)eps;
    float* host;
    double sum = 0.0;
    int i;
    void* args[6];
    if (!L || !Y) { sl_gt_set_err(SL_GT_E_HANDLE); return -1.0; }
    if (M <= 0 || C <= 0 || (long long)sl_gt_len(hl) < (long long)M * C || sl_gt_len(hy) < M) {
        sl_gt_set_err(SL_GT_E_SHAPE);
        return -1.0;
    }
    LOSS = sl_ct_take(M);
    if (!LOSS) return -1.0;
    args[0] = &L; args[1] = &Y; args[2] = &LOSS; args[3] = &M; args[4] = &C; args[5] = &fe;
    if (!sl_ct_launch_rows("ct_ce", M, args)) { sl_ct_give(LOSS, M); return -1.0; }
    host = (float*)malloc((size_t)M * sizeof(float));
    if (!host) { sl_ct_give(LOSS, M); return -1.0; }
    sl_cu.dSync();
    if (sl_cu.dMemcpy(host, LOSS, (size_t)M * sizeof(float), 2) != 0) {
        free(host); sl_ct_give(LOSS, M); return -1.0;
    }
    for (i = 0; i < M; i++) sum += (double)host[i];
    free(host);
    sl_ct_give(LOSS, M);
    return sum / (double)M;
}

static long long sl_ct_ce_off(long long hl, long long hy, long long hloss,
                              int M, int C, double eps, int off) {
    void* L = sl_ct_p(hl);
    void* Y = sl_ct_p(hy);
    void* O = sl_ct_p(hloss);
    float fe = (float)eps;
    void* args[7];
    if (!L || !Y || !O) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || C <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hl) < (long long)M * C || sl_gt_len(hy) < M ||
        (long long)sl_gt_len(hloss) < (long long)off + M) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    args[0] = &L; args[1] = &Y; args[2] = &O; args[3] = &M; args[4] = &C; args[5] = &fe; args[6] = &off;
    if (!sl_ct_launch_rows("ct_ce_off", M, args)) return 0;
    return 1;
}

static long long sl_ct_adamw(long long hw, long long hg, long long hm, long long hv, int n,
                             double lr, double b1, double b2, double eps,
                             double wd, double bc1, double bc2) {
    void* W = sl_ct_p(hw);
    void* G = sl_ct_p(hg);
    void* MV = sl_ct_p(hm);
    void* VV = sl_ct_p(hv);
    float flr = (float)lr, fb1 = (float)b1, fb2 = (float)b2, fe = (float)eps;
    float fwd = (float)wd, fbc1 = (float)bc1, fbc2 = (float)bc2;
    void* args[12];
    if (!W || !G || !MV || !VV) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (n <= 0 || sl_gt_len(hw) < n || sl_gt_len(hg) < n ||
        sl_gt_len(hm) < n || sl_gt_len(hv) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    args[0] = &W; args[1] = &G; args[2] = &MV; args[3] = &VV; args[4] = &n;
    args[5] = &flr; args[6] = &fb1; args[7] = &fb2; args[8] = &fe;
    args[9] = &fwd; args[10] = &fbc1; args[11] = &fbc2;
    if (!sl_ct_launch1("ct_adam", n, args)) return 0;
    return hw;
}

#endif /* _WIN32 */

static long long sl_gpu_tensor_ready(void) {
#ifdef _WIN32
    if (sl_ct_ready()) return 1;
    if (sl_ct.state == 3) return 0;   /* 显式要求 CUDA 但初始化失败：不要静默回落到 OpenCL */
#endif
    return sl_gt_build() ? 1 : 0;
}

/** 读取最近一次失败原因码（见 SL_GT_E_*），读后清零；0 表示上一次调用成功。 */
static long long sl_gpu_tensor_error(void) {
    int e = sl_gt_err;
    sl_gt_err = 0;
    return (long long)e;
}

/**
 * 张量注册表统计（容量评估用，`gpuTensorStats(which)`）：
 *   0=当前占用  1=峰值占用  2=槽位上界  3=回收池块数  4=回收池字节数  5=槽位上限
 */
static long long sl_gpu_tensor_stats(long long which) {
#ifdef _WIN32
    if (sl_ct_active()) {
        if (which == 3) return (long long)sl_ct.poolC;
        if (which == 4) return (long long)sl_ct.poolB;
    }
#endif
    if (which == 0) return (long long)sl_gt_used;
    if (which == 1) return (long long)sl_gt_peak;
    if (which == 2) return (long long)sl_gt_high;
    if (which == 3) return (long long)sl_gt_pool_count;
    if (which == 4) return (long long)sl_gt_pool_bytes;
    if (which == 5) return (long long)SL_GT_MAX;
    return 0;
}

/**
 * 从常驻张量里**按偏移复制一批**：`O[0..n-1] = X[off..off+n-1]`。
 *
 * 配合"整个数据集上传一次"用：每个 batch 只是设备内部的一次复制，
 * 不再需要主机→设备的阻塞写，训练循环因此可以做到每步零主机同步。
 * 复制内核与后续算子都在同一个命令队列里按序执行，无额外同步。
 */
static long long sl_gpu_tensor_gather(long long hsrc, int off, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_gather(hsrc, off, n);
#endif
    cl_mem S = sl_gt_mem(hsrc);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.gather, "t_gather");
    if (!S) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hsrc) < (long long)off + n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(n);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &S);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &n);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &off);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(O);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, n);
}

/**
 * 按**索引表**取 `m` 行：`DST[r*cols+c] = SRC[IDX[off+r]*cols+c]`。
 *
 * 与 `sl_gpu_tensor_gather` 的唯一区别是把"连续区间"换成"任意行号表"，
 * 用于**每个 epoch 打乱训练集顺序**：主机侧 Fisher–Yates 生成 `idx`（长度=样本数）
 * 并上传一次，之后每步用 `off = st*m` 取对应的 m 行。仍是设备内部复制，
 * 训练循环保持零主机同步。
 *
 * 形状校验只覆盖"索引表够长"与"源有多少行"；`idx` 的具体取值由调用方保证
 * （合法范围 `[0, rows)`，本函数的调用约定即为全集的一个排列）。
 */
static long long sl_gpu_tensor_gather_idx(long long hsrc, long long hidx,
                                          int m, int cols, int off) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_gather_idx(hsrc, hidx, m, cols, off);
#endif
    cl_mem S = sl_gt_mem(hsrc);
    cl_mem I = sl_gt_mem(hidx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.gather_idx, "t_gather_idx");
    if (!S || !I) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || m <= 0 || cols <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hidx) < (long long)off + m) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hsrc) < (long long)m * cols) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    int total = m * cols;
    cl_mem O = sl_gt_alloc(total);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &S);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &I);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &m);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &cols);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &off);
    size_t global[1] = { (size_t)total };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(O);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, total);
}

/**
 * 分配一个**设备端清零**的张量：`gpuTensorZeros(n)`。
 *
 * 为什么需要它：`gpuTensorFrom(zeros(n))` 会先在主机建一个 n 个 double 的数组
 * （容量按 2 的幂增长，峰值可达 2n 甚至更多），再拷成 float 上传，最后把数组
 * 丢掉。训练循环里每步有 6~10 个这种"占位缓冲"，单步主机分配/上传就能到
 * 10 MB 以上；而且 CLC 目前**不会释放函数调用产生的临时容器**，这些数组会
 * 一直泄漏（实测 32/64 CNN 训练到第 7 个 epoch 时把 64 GB 内存吃光，
 * realloc 返回 NULL，随后写零直接 0xC0000005）。
 *
 * 这个内建直接在显存里建缓冲并跑一次清零内核，主机侧零分配、零上传。
 */
static long long sl_gpu_tensor_zeros(int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_zeros(n);
#endif
    cl_kernel k = sl_gt_kernel(&sl_gt_k.fill0, "t_fill0");
    if (!k || n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(n);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 1, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(O);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, n);
}

/**
 * **只分配、不清零**（内容未定义）：`gpuTensorAlloc(n)`。
 *
 * 用于"紧接着就被算子全量覆盖"的输出缓冲：最大池化的 Y/IDX、
 * 最大池化反向的 dX、col2im 的 dX 等。省掉每步 6 次 `t_fill0` 与
 * 对应整块写入（32/64 约 7 MB/步，64/128 约 14 MB/步）。
 *
 * ⚠️ 只能用于**每个元素都会被写**的缓冲；部分写入的缓冲必须继续用
 * `gpuTensorZeros`，否则会读到池里上一轮的残留值。
 */
static long long sl_gpu_tensor_alloc(int n) {
    if (n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(n);
    if (!O) return 0;   /* sl_gt_alloc 已设置错误码 */
    return sl_gt_register(O, n);
}

/* ================= 卷积 / 池化 =================
 *
 * 卷积不直接写卷积 kernel，而是 **im2col + 现有的 GEMM**：
 *   cols = im2col(X)        (N*OH*OW) × (C*R*S)
 *   Y    = cols · Wmat      Wmat: (C*R*S) × K
 * 反向只需要两个转置 GEMM（`gpuTensorMatmulTN/NT`）加一次 col2im。
 * 这样卷积的正确性直接继承已经对拍过的矩阵乘，新增内核只有 4 个小 kernel。
 */

static int sl_gt_out_dim(int in, int k, int pad, int stride, int dil) {
    if (k <= 0 || stride <= 0 || dil <= 0) return 0;
    int o = (in + 2 * pad - dil * (k - 1) - 1) / stride + 1;
    return o > 0 ? o : 0;
}

/**
 * X(N,C,H,W) 的通道子区间 [c0, c0+CN) → cols((N*OH*OW) × (CN*R*S))。
 * 分组卷积按组各调一次；`groups=1` 时就是 c0=0、CN=C 的普通卷积。
 */
static long long sl_gt_im2col_alloc(long long hx, int N, int CT, int H, int W,
                                    int R, int S, int pad, int stride, int dil,
                                    int c0, int CN) {
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.im2col, "t_im2col");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || CT <= 0 || H <= 0 || W <= 0 || R <= 0 || S <= 0
        || stride <= 0 || dil <= 0 || CN <= 0 || c0 < 0 || c0 + CN > CT) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    /* pad < 0：same padding（`dil*(K-1)/2`）。只支持方形核。 */
    if (pad < 0) {
        if (R != S) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
        pad = dil * (R - 1) / 2;
    }
    int OH = sl_gt_out_dim(H, R, pad, stride, dil), OW = sl_gt_out_dim(W, S, pad, stride, dil);
    if (OH <= 0 || OW <= 0 || (long long)sl_gt_len(hx) < (long long)N * CT * H * W) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    long long total = (long long)N * OH * OW * CN * R * S;
    if (total > 2147483647LL) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc((int)total);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &CT);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &R);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &S);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &pad);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &dil);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &c0);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &CN);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 14, sizeof(int), &OW);
    size_t global[1] = { (size_t)total };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(O);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, (int)total);
}

/** 对外：整通道 im2col。 */
static long long sl_gpu_tensor_im2col(long long hx, int N, int C, int H, int W,
                                      int R, int S, int pad, int stride, int dil) {
    return sl_gt_im2col_alloc(hx, N, C, H, W, R, S, pad, stride, dil, 0, C);
}

/**
 * cols → dX 的**通道子区间** `[c0, c0+CN)`：原地写 `hdx` 的对应通道，
 * 其余通道不动。分组卷积里每组各写自己的区间，互不重叠、无竞争。
 */
static long long sl_gt_col2im_into(long long hcol, long long hdx,
                                   int N, int CT, int H, int W, int R, int S,
                                   int pad, int stride, int dil, int c0, int CN) {
    cl_mem COL = sl_gt_mem(hcol), DX = sl_gt_mem(hdx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.col2im, "t_col2im");
    if (!COL || !DX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || CT <= 0 || H <= 0 || W <= 0 || R <= 0 || S <= 0
        || stride <= 0 || dil <= 0 || CN <= 0 || c0 < 0 || c0 + CN > CT) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    if (pad < 0) {
        if (R != S) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
        pad = dil * (R - 1) / 2;
    }
    int OH = sl_gt_out_dim(H, R, pad, stride, dil), OW = sl_gt_out_dim(W, S, pad, stride, dil);
    long long need = (long long)N * OH * OW * CN * R * S;
    long long total = (long long)N * CN * H * W;
    if (OH <= 0 || OW <= 0 || total > 2147483647LL
        || (long long)sl_gt_len(hcol) < need
        || (long long)sl_gt_len(hdx) < (long long)N * CT * H * W) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &COL);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &DX);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &CT);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &R);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &S);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &pad);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &dil);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &c0);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &CN);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 14, sizeof(int), &OW);
    size_t global[1] = { (size_t)total };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/** 对外：整通道 col2im（分配新缓冲）。 */
static long long sl_gpu_tensor_col2im(long long hcol, int N, int C, int H, int W,
                                      int R, int S, int pad, int stride, int dil) {
    long long total = (long long)N * C * H * W;
    if (N <= 0 || C <= 0 || H <= 0 || W <= 0 || total > 2147483647LL) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem O = sl_gt_alloc((int)total);
    if (!O) return 0;
    long long h = sl_gt_register(O, (int)total);
    if (!h) return 0;
    if (!sl_gt_col2im_into(hcol, h, N, C, H, W, R, S, pad, stride, dil, 0, C)) {
        sl_gpu_tensor_free(h);
        return 0;
    }
    return h;
}

/**
 * K×K 最大池化（无 padding）。`stride<=0` 表示不重叠（等于 K）。
 * `hy`/`hidx` 由调用方预分配；`hidx` 记录每个窗口最大值在 K×K 内的位置，
 * 反向时按同一规则散射（并列取第一个，与正向一致）。
 */
static long long sl_gpu_tensor_maxpool(long long hx, long long hy, long long hidx,
                                       int N, int C, int H, int W, int K, int stride) {
    cl_mem X = sl_gt_mem(hx), Y = sl_gt_mem(hy), IX = sl_gt_mem(hidx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.maxpool, "t_maxpool");
    if (!X || !Y || !IX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || K <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (stride <= 0) stride = K;
    int OH = (H - K) / stride + 1, OW = (W - K) / stride + 1;
    if (K > H || K > W || OH <= 0 || OW <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hx) < inNeed || (long long)sl_gt_len(hy) < outNeed
        || (long long)sl_gt_len(hidx) < outNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &IX);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &OW);
    size_t global[1] = { (size_t)outNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/** 布局转置：(M,HW,C) ↔ (M,C,HW)。dir=0 是 NHWC→NCHW，dir=1 是反向。 */
static long long sl_gpu_tensor_permute(long long ha, int M, int HW, int C, int dir) {
    cl_mem A = sl_gt_mem(ha);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.permute, "t_permute");
    if (!A) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || HW <= 0 || C <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long total = (long long)M * HW * C;
    if (total > 2147483647LL || (long long)sl_gt_len(ha) < total) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc((int)total);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &HW);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &dir);
    size_t global[1] = { (size_t)total };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(O);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, (int)total);
}

/** 最大池化反向：dY + idx → dX（覆盖写；重叠窗口会累加）。 */
static long long sl_gpu_tensor_maxpool_bwd(long long hdy, long long hidx, long long hdx,
                                           int N, int C, int H, int W, int K, int stride) {
    cl_mem DY = sl_gt_mem(hdy), IX = sl_gt_mem(hidx), DX = sl_gt_mem(hdx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.maxpool_bwd, "t_maxpool_bwd");
    if (!DY || !IX || !DX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || K <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (stride <= 0) stride = K;
    int OH = (H - K) / stride + 1, OW = (W - K) / stride + 1;
    if (K > H || K > W || OH <= 0 || OW <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hdx) < inNeed || (long long)sl_gt_len(hdy) < outNeed
        || (long long)sl_gt_len(hidx) < outNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &IX);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &DX);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &OW);
    size_t global[1] = { (size_t)inNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/**
 * 布局感知的最大池化：`in_pix`/`out_pix` 为 1 时该张量按 NHWC 解释
 * （`((n*H + ih)*W + iw)*C + c`），否则 NCHW。卷积的 matmul 输出就是 NHWC，
 * 直接送进来即可，省掉中间那次 permute；反向同理。
 * `hidx` 始终按 NCHW 记录，正向与反向必须使用同一对 flag。
 */
static long long sl_gpu_tensor_maxpool_ex(long long hx, long long hy, long long hidx,
                                          int N, int C, int H, int W, int K, int stride,
                                          int in_pix, int out_pix, int relu, long long hbias) {
    cl_mem X = sl_gt_mem(hx), Y = sl_gt_mem(hy), IX = sl_gt_mem(hidx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.maxpool_x, "t_maxpool_x");
    if (!X || !Y || !IX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || K <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (stride <= 0) stride = K;
    int OH = (H - K) / stride + 1, OW = (W - K) / stride + 1;
    if (K > H || K > W || OH <= 0 || OW <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hx) < inNeed || (long long)sl_gt_len(hy) < outNeed
        || (long long)sl_gt_len(hidx) < outNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &IX);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &OW);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &in_pix);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &out_pix);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &relu);
    /* hbias==0 时把 X 当占位缓冲，同时 hasBias=0 —— 分支不会被取到。 */
    cl_mem BIAS = hbias ? sl_gt_mem(hbias) : X;
    int has_bias = hbias && BIAS ? 1 : 0;
    if (has_bias && (long long)sl_gt_len(hbias) < C) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 14, sizeof(cl_mem), &BIAS);
    sl_gpu.SetKernelArg(k, 15, sizeof(int), &has_bias);
    size_t global[1] = { (size_t)outNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/** 布局感知的最大池化反向：dY（`dy_pix`）→ dX（`dx_pix`），索引始终 NCHW。 */
static long long sl_gpu_tensor_maxpool_bwd_ex(long long hdy, long long hidx, long long hdx,
                                              int N, int C, int H, int W, int K, int stride,
                                              int dy_pix, int dx_pix,
                                              long long hact, long long hbias, int do_mask) {
    cl_mem DY = sl_gt_mem(hdy), IX = sl_gt_mem(hidx), DX = sl_gt_mem(hdx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.maxpool_bwd_x, "t_maxpool_bwd_x");
    if (!DY || !IX || !DX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || K <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (stride <= 0) stride = K;
    int OH = (H - K) / stride + 1, OW = (W - K) / stride + 1;
    if (K > H || K > W || OH <= 0 || OW <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hdx) < inNeed || (long long)sl_gt_len(hdy) < outNeed
        || (long long)sl_gt_len(hidx) < outNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &IX);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &DX);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &OW);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &dy_pix);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &dx_pix);
    /* 掩码只在 dxPix=1 时生效（此时 DX 与 ACT 同为 NHWC）；ha==0 传 DX 占位。 */
    cl_mem ACT = hact ? sl_gt_mem(hact) : DX;
    cl_mem BIAS = hbias ? sl_gt_mem(hbias) : DX;
    int mask = (do_mask && dx_pix && ACT && BIAS) ? 1 : 0;
    if (mask) {
        if ((long long)sl_gt_len(hact) < inNeed || (long long)sl_gt_len(hbias) < C) {
            sl_gt_set_err(SL_GT_E_SHAPE); return 0;
        }
    }
    sl_gpu.SetKernelArg(k, 13, sizeof(cl_mem), &ACT);
    sl_gpu.SetKernelArg(k, 14, sizeof(cl_mem), &BIAS);
    sl_gpu.SetKernelArg(k, 15, sizeof(int), &mask);
    size_t global[1] = { (size_t)inNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/** K×K 平均池化（无 padding，`stride<=0` 表示不重叠）。`hy` 由调用方预分配。 */
static long long sl_gpu_tensor_avgpool(long long hx, long long hy,
                                       int N, int C, int H, int W, int K, int stride) {
    cl_mem X = sl_gt_mem(hx), Y = sl_gt_mem(hy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.avgpool, "t_avgpool");
    if (!X || !Y) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || K <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (stride <= 0) stride = K;
    int OH = (H - K) / stride + 1, OW = (W - K) / stride + 1;
    if (K > H || K > W || OH <= 0 || OW <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hx) < inNeed || (long long)sl_gt_len(hy) < outNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &OW);
    size_t global[1] = { (size_t)outNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/** 平均池化反向：dY → dX（覆盖写；重叠窗口累加，并除以 K*K）。 */static long long sl_gpu_tensor_avgpool_bwd(long long hdy, long long hdx,
                                           int N, int C, int H, int W, int K, int stride) {
    cl_mem DY = sl_gt_mem(hdy), DX = sl_gt_mem(hdx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.avgpool_bwd, "t_avgpool_bwd");
    if (!DY || !DX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || K <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (stride <= 0) stride = K;
    int OH = (H - K) / stride + 1, OW = (W - K) / stride + 1;
    if (K > H || K > W || OH <= 0 || OW <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hdx) < inNeed || (long long)sl_gt_len(hdy) < outNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &DX);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &OW);
    size_t global[1] = { (size_t)inNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/* ---- 深度可分离卷积（depthwise）----
 * 输入 NCHW、输出 NHWC：这样 bias 梯度可以直接用 `gpuTensorSumRows(dy, N*OH*OW, C)`，
 * 输出也能直接接 FC / 1x1 pointwise 卷积（= GEMM）。
 */

static int sl_gt_dw_geom(int H, int W, int R, int S, int pad, int stride, int dil, int* OH, int* OW) {
    if (pad < 0) {
        if (R != S) return 0;
        pad = dil * (R - 1) / 2;
    }
    *OH = sl_gt_out_dim(H, R, pad, stride, dil);
    *OW = sl_gt_out_dim(W, S, pad, stride, dil);
    return (*OH > 0 && *OW > 0) ? pad : -1;
}

static long long sl_gpu_tensor_dwconv(long long hx, long long hker, long long hb, long long hy,
                                      int N, int C, int H, int W, int R, int S,
                                      int pad, int stride, int dil) {
    cl_mem X = sl_gt_mem(hx), KER = sl_gt_mem(hker), B = sl_gt_mem(hb), Y = sl_gt_mem(hy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.dwconv, "t_dwconv");
    if (!X || !KER || !B || !Y) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || R <= 0 || S <= 0 || stride <= 0 || dil <= 0) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    int OH = 0, OW = 0;
    pad = sl_gt_dw_geom(H, W, R, S, pad, stride, dil, &OH, &OW);
    if (pad < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hx) < inNeed || (long long)sl_gt_len(hker) < (long long)C * R * S
        || (long long)sl_gt_len(hb) < C || (long long)sl_gt_len(hy) < outNeed) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &KER);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &B);
    sl_gpu.SetKernelArg(k, 3, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &R);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &S);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &pad);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &dil);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 14, sizeof(int), &OW);
    size_t global[1] = { (size_t)outNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

static long long sl_gpu_tensor_dwconv_bwd_x(long long hdy, long long hker, long long hdx,
                                            int N, int C, int H, int W, int R, int S,
                                            int pad, int stride, int dil) {
    cl_mem DY = sl_gt_mem(hdy), KER = sl_gt_mem(hker), DX = sl_gt_mem(hdx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.dwconv_bwd_x, "t_dwconv_bwd_x");
    if (!DY || !KER || !DX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || R <= 0 || S <= 0 || stride <= 0 || dil <= 0) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    int OH = 0, OW = 0;
    pad = sl_gt_dw_geom(H, W, R, S, pad, stride, dil, &OH, &OW);
    if (pad < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hdx) < inNeed || (long long)sl_gt_len(hdy) < outNeed
        || (long long)sl_gt_len(hker) < (long long)C * R * S) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &KER);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &DX);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &R);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &S);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &pad);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &dil);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &OW);
    size_t global[1] = { (size_t)inNeed };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

static long long sl_gpu_tensor_dwconv_bwd_w(long long hx, long long hdy, long long hdw,
                                            int N, int C, int H, int W, int R, int S,
                                            int pad, int stride, int dil) {
    cl_mem X = sl_gt_mem(hx), DY = sl_gt_mem(hdy), DW = sl_gt_mem(hdw);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.dwconv_bwd_w, "t_dwconv_bwd_w");
    if (!X || !DY || !DW) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || R <= 0 || S <= 0 || stride <= 0 || dil <= 0) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    int OH = 0, OW = 0;
    pad = sl_gt_dw_geom(H, W, R, S, pad, stride, dil, &OH, &OW);
    if (pad < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long inNeed = (long long)N * C * H * W, outNeed = (long long)N * C * OH * OW;
    if ((long long)sl_gt_len(hx) < inNeed || (long long)sl_gt_len(hdy) < outNeed
        || (long long)sl_gt_len(hdw) < (long long)C * R * S) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &DW);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &R);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &S);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &pad);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &dil);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &OW);
    size_t global[1] = { (size_t)(C * R * S) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

static long long sl_gpu_tensor_from(SlArray* a) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_from(a);
#endif
    if (!a || a->len <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (!sl_gt_build()) { sl_gt_set_err(SL_GT_E_NOGPU); return 0; }
    int n = a->len;
    float* h = (float*)malloc((size_t)n * sizeof(float));
    if (!h) { sl_gt_set_err(SL_GT_E_ALLOC); return 0; }
    for (int i = 0; i < n; i++) h[i] = (float)sl_arr_get_dbl(a, i);
    /**
     * **不要用 `CL_MEM_COPY_HOST_PTR`**：规范说那次拷贝发生在缓冲"首次使用"时，
     * 主机指针必须一直有效到使用完成 —— 而这里紧接着就 `free(h)`，属于未定义行为
     * （多数驱动其实在 CreateBuffer 时就拷了，所以一直"看起来没问题"）。
     * 改成"建空缓冲 + 阻塞写"，拷贝完成的语义是明确的。
     */
    cl_int err = 0;
    cl_mem m = sl_gt_alloc(n);
    if (!m) { free(h); return 0; }
    err = sl_gpu.EnqueueWriteBuffer(sl_gpu.queue, m, CL_TRUE, 0,
                                    (size_t)n * sizeof(float), h, 0, NULL, NULL);
    free(h);
    if (err != 0) { sl_gt_pool_put(m, n); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0; }
    return sl_gt_register(m, n);
}

static SlArray* sl_gpu_tensor_to(long long h, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_to(h, n);
#endif
    cl_mem m = sl_gt_mem(h);
    /* 无效 handle / 非法长度：返回**空数组**而不是 NULL —— 调用方按 len()==0
       判断即可，`arr[i]` 也不会解引用空指针直接崩。 */
    if (!m) { sl_gt_set_err(SL_GT_E_HANDLE); return sl_arr_new(1); }
    if (n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return sl_arr_new(1); }
    int cap = sl_gt_len(h);
    if (n > cap) n = cap;   /* 请求超过实际长度时只读实际部分，不越界 */
    float* host = (float*)malloc((size_t)n * sizeof(float));
    if (!host) return NULL;
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, m, CL_TRUE, 0, (size_t)n * sizeof(float), host, 0, NULL, NULL);
    SlArray* out = sl_arr_new(n);
    for (int i = 0; i < n; i++) sl_arr_push_dbl(out, (double)host[i]);
    free(host);
    return out;
}

static long long sl_gpu_tensor_free(long long h) {
    cl_mem m = sl_gt_mem(h);
    if (!m) return 0;
    /**
     * **不要在这里 `clFinish`**：归还池只是换个容器保存引用，池里的缓冲
     * 可能已排着还没跑完的内核；队列 in-order，下一次取用它的写操作会排在
     * 那些内核之后，语义不变。真正 `ReleaseMemObject` 只发生在池满/超限时。
     * 每步都 Finish 会把异步流水线打断，等于白做"设备常驻"。
     */
    int n = sl_gt_slots[(int)h - 1].n;
    sl_gt_pool_put(m, n);
    sl_gt_slots[(int)h - 1].used = 0;
    sl_gt_slots[(int)h - 1].mem = NULL;
    sl_gt_slots[(int)h - 1].n = 0;
    if (sl_gt_used > 0) sl_gt_used--;
    return 1;
}

/**
 * 批量 GEMM（CUDA tape 专用，几何约定同 `sl_gpu_tensor_matmul` 的 mode 0/1/2）。
 *
 * 由调用方给出 batch；操作数是逐批还是共享由**长度**自动推断。
 * OpenCL 后端没有对应内核：返回 0 并置错误码（GBAT 只在 CUDA 路径启用）。
 */
static long long sl_gpu_tensor_mm_batched(long long ha, long long hb, int M, int N, int P,
                                          int batch, int mode) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_mm_batched(ha, hb, M, N, P, batch, mode);
#endif
    sl_gt_set_err(SL_GT_E_NOGPU);
    return 0;
}

/**
 * GEMM 三种布局（mode：0=A·B，1=Aᵀ·B，2=A·Bᵀ）。
 *
 * 与 CLC 的 `matmul` 约定一致：A 是 M×N 行主序，B 是 N×P（mode 2 时 B 是 P×N）。
 * mode 1 输出 N×P（A 的列作为行），mode 2 输出 M×P。
 */
static long long sl_gpu_tensor_matmul(long long ha, long long hb, int M, int N, int P, int mode) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_matmul(ha, hb, M, N, P, mode);
#endif
    cl_mem A = sl_gt_mem(ha), B = sl_gt_mem(hb);
    if (!A || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (M <= 0 || N <= 0 || P <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    /* 形状校验：A 恒为 M×N；B 的长度随布局不同——
       mode 0/2 是 N×P（分别按 N×P 与 P×N 读），mode 1（Aᵀ·B）是 M×P。
       维度写错时返回 0，而不是把越界交给驱动。 */
    if ((long long)sl_gt_len(ha) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    {
        long long need = (mode == 1) ? (long long)M * P : (long long)N * P;
        if ((long long)sl_gt_len(hb) < need) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    }
    cl_kernel k;
    int rows;
    int wide = (SL_GT_MM64 != 0 && mode == 0 && M >= 64 && N >= 64 && P >= 64);
    if (wide) {
        k = sl_gt_kernel(&sl_gt_k.mm64, "t_mm64");
        rows = M;
    } else if (mode == 1) {
        k = sl_gt_kernel(&sl_gt_k.mm_tn, "t_mm_tn");
        rows = N;
    } else if (mode == 2) {
        k = sl_gt_kernel(&sl_gt_k.mm_nt, "t_mm_nt");
        rows = M;
    } else {
        k = sl_gt_kernel(&sl_gt_k.mm, "t_mm");
        rows = M;
    }
    if (!k) return 0;
    cl_mem C = sl_gt_alloc(rows * P);
    if (!C) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &B);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &C);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &P);
    size_t g0, g1;
    if (wide) {
        /* t_mm64：dim0 = 列(P)，dim1 = 行(M)，每工作组覆盖 64×64。 */
        g0 = (size_t)(((P + 63) / 64) * 64);
        g1 = (size_t)(((M + 63) / 64) * 64);
    } else {
        /* 工作组是 16×16，global 必须按 16 上取整（越界项由内核里填 0 / 跳过写处理）。 */
        g0 = (size_t)(((rows + 15) / 16) * 16);
        g1 = (size_t)(((P + 15) / 16) * 16);
    }
    size_t global[2] = { g0, g1 };
    size_t local[2] = { 16, 16 };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 2, NULL, global, local, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(C);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(C, rows * P);
}

/**
 * **隐式 GEMM 卷积前向**：`Y[N,OH,OW,K]`（NHWC），直接读 NCHW 输入 `X`
 * 与权重 `WT[(C*R*S), K]`，不物化 cols。省掉 im2col 的写出与对应 DRAM 读。
 * `pad<0` 表示 same padding（要求 R==S）。
 */
static long long sl_gpu_tensor_conv(long long hx, long long hwt,
                                    int N, int C, int H, int W, int R, int S,
                                    int pad, int stride, int dil, int K) {
    cl_mem X = sl_gt_mem(hx), WT = sl_gt_mem(hwt);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.conv_fwd, "t_conv_fwd");
    if (!X || !WT) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || R <= 0 || S <= 0 || K <= 0
        || stride <= 0 || dil <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (pad < 0) {
        if (R != S) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
        pad = dil * (R - 1) / 2;
    }
    int OH = sl_gt_out_dim(H, R, pad, stride, dil), OW = sl_gt_out_dim(W, S, pad, stride, dil);
    long long outN = (long long)N * OH * OW * K;
    if (OH <= 0 || OW <= 0 || outN > 2147483647LL
        || (long long)sl_gt_len(hx) < (long long)N * C * H * W
        || (long long)sl_gt_len(hwt) < (long long)C * R * S * K) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem Y = sl_gt_alloc((int)outN);
    if (!Y) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &WT);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &R);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &S);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &pad);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &dil);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 14, sizeof(int), &OW);
    size_t g0 = (size_t)(((N * OH * OW + 15) / 16) * 16);
    size_t g1 = (size_t)(((K + 15) / 16) * 16);
    size_t global[2] = { g0, g1 };
    size_t local[2] = { 16, 16 };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 2, NULL, global, local, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(Y, (int)outN);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(Y, (int)outN);
}

/**
 * **隐式 GEMM 卷积权重梯度**：`dW[(C*R*S), K] = colsᵀ · dY`，cols 按需从
 * `X` 计算，不依赖前向的 cols 缓冲（因此前向可以完全不物化）。
 */
static long long sl_gpu_tensor_conv_bwd_w(long long hx, long long hdy,
                                          int N, int C, int H, int W, int R, int S,
                                          int pad, int stride, int dil, int K) {
    cl_mem X = sl_gt_mem(hx), DY = sl_gt_mem(hdy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.conv_bwd_w, "t_conv_bwd_w");
    if (!X || !DY) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || R <= 0 || S <= 0 || K <= 0
        || stride <= 0 || dil <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (pad < 0) {
        if (R != S) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
        pad = dil * (R - 1) / 2;
    }
    int OH = sl_gt_out_dim(H, R, pad, stride, dil), OW = sl_gt_out_dim(W, S, pad, stride, dil);
    long long outN = (long long)C * R * S * K;
    if (OH <= 0 || OW <= 0 || outN > 2147483647LL
        || (long long)sl_gt_len(hx) < (long long)N * C * H * W
        || (long long)sl_gt_len(hdy) < (long long)N * OH * OW * K) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem DW = sl_gt_alloc((int)outN);
    if (!DW) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &DW);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &W);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &R);
    sl_gpu.SetKernelArg(k, 8, sizeof(int), &S);
    sl_gpu.SetKernelArg(k, 9, sizeof(int), &pad);
    sl_gpu.SetKernelArg(k, 10, sizeof(int), &stride);
    sl_gpu.SetKernelArg(k, 11, sizeof(int), &dil);
    sl_gpu.SetKernelArg(k, 12, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 13, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 14, sizeof(int), &OW);
    size_t g0 = (size_t)(((C * R * S + 15) / 16) * 16);
    size_t g1 = (size_t)(((K + 15) / 16) * 16);
    size_t global[2] = { g0, g1 };
    size_t local[2] = { 16, 16 };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 2, NULL, global, local, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(DW, (int)outN);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(DW, (int)outN);
}

/* ================= Winograd F(2x2, 3x3) =================
 *
 * 与直接卷积的接口一一对应：权重变换 → 输入变换 → 域 GEMM → 输出变换；
 * 反向 dy 变换 → dV/dU 域 GEMM → 逆变换。只在 3x3 / pad=1 / stride=1 /
 * dil=1 且 H、W 为偶数时可用（本仓库的 MNIST CNN conv2 满足）。
 * 数值与直接卷积相差 ~1e-6（fp32 正常范围），不是逐位一致。
 */

static long long sl_gpu_tensor_wino_weight(long long hw, int C, int K) {
    cl_mem W = sl_gt_mem(hw);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.wino_w, "t_wg");
    if (!W) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || C <= 0 || K <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hw) < (long long)C * 9 * K) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    long long total = (long long)C * K * 16;
    if (total > 2147483647LL) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem U = sl_gt_alloc((int)total);
    if (!U) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &W);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &U);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &K);
    size_t g[1] = { (size_t)(C * K) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, g, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(U, (int)total); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return sl_gt_register(U, (int)total);
}

static long long sl_gpu_tensor_wino_in(long long hx, int N, int C, int H, int W) {
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.wino_in, "t_wino_in");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || C <= 0 || H <= 0 || W <= 0 || (H & 1) || (W & 1)) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    long long NT = (long long)N * (H / 2) * (W / 2);
    long long total = NT * C * 16;
    if (total > 2147483647LL || (long long)sl_gt_len(hx) < (long long)N * C * H * W) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem V = sl_gt_alloc((int)total);
    if (!V) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &V);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &H);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &W);
    size_t g[1] = { (size_t)(NT * C) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, g, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(V, (int)total); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return sl_gt_register(V, (int)total);
}

/** Y（NHWC [N*OH*OW, K]）= Winograd 卷积；`hV`/`hU` 由 wino_in / wino_weight 得到。 */
static long long sl_gpu_tensor_wino_conv(long long hv, long long hu,
                                         int N, int C, int K, int OH, int OW) {
    cl_mem V = sl_gt_mem(hv), U = sl_gt_mem(hu);
    cl_kernel kg = sl_gt_kernel(&sl_gt_k.wino_gemm, "t_wino_gemm");
    cl_kernel ko = sl_gt_kernel(&sl_gt_k.wino_out, "t_wino_out");
    if (!V || !U) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!kg || !ko || N <= 0 || C <= 0 || K <= 0 || OH <= 0 || OW <= 0 || (OH & 1) || (OW & 1)) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    long long NT = (long long)N * (OH / 2) * (OW / 2);
    long long mlen = NT * K * 16, outN = NT * 4 * K;
    if (mlen > 2147483647LL || outN > 2147483647LL
        || (long long)sl_gt_len(hv) < NT * C * 16 || (long long)sl_gt_len(hu) < (long long)C * K * 16) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem M = sl_gt_alloc((int)mlen);
    if (!M) return 0;
    int nt = (int)NT;
    sl_gpu.SetKernelArg(kg, 0, sizeof(cl_mem), &V);
    sl_gpu.SetKernelArg(kg, 1, sizeof(cl_mem), &U);
    sl_gpu.SetKernelArg(kg, 2, sizeof(cl_mem), &M);
    sl_gpu.SetKernelArg(kg, 3, sizeof(int), &nt);
    sl_gpu.SetKernelArg(kg, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(kg, 5, sizeof(int), &K);
    size_t g[3] = { (size_t)(((NT + 15) / 16) * 16), (size_t)(((K + 15) / 16) * 16), 16 };
    size_t l[3] = { 16, 16, 1 };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kg, 3, NULL, g, l, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(M, (int)mlen); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    cl_mem Y = sl_gt_alloc((int)outN);
    if (!Y) { sl_gt_pool_put(M, (int)mlen); return 0; }
    sl_gpu.SetKernelArg(ko, 0, sizeof(cl_mem), &M);
    sl_gpu.SetKernelArg(ko, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(ko, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(ko, 3, sizeof(int), &K);
    sl_gpu.SetKernelArg(ko, 4, sizeof(int), &OH);
    sl_gpu.SetKernelArg(ko, 5, sizeof(int), &OW);
    size_t g1[1] = { (size_t)(NT * K) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, ko, 1, NULL, g1, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(M, (int)mlen); sl_gt_pool_put(Y, (int)outN);
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    /* in-order 队列保证后续复用排在本次读取之后，M 可以立刻归还池。 */
    sl_gt_pool_put(M, (int)mlen);
    return sl_gt_register(Y, (int)outN);
}

/** dY（NHWC）→ 16 平面 dM。 */
static long long sl_gpu_tensor_wino_dy(long long hdy, int N, int K, int OH, int OW) {
    cl_mem DY = sl_gt_mem(hdy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.wino_dy, "t_wino_dy");
    if (!DY) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || N <= 0 || K <= 0 || OH <= 0 || OW <= 0 || (OH & 1) || (OW & 1)) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    long long NT = (long long)N * (OH / 2) * (OW / 2);
    long long total = NT * K * 16;
    if (total > 2147483647LL || (long long)sl_gt_len(hdy) < NT * 4 * K) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem DM = sl_gt_alloc((int)total);
    if (!DM) return 0;
    int nt = (int)NT;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &DM);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &K);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &OH);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &OW);
    (void)nt;
    size_t g[1] = { (size_t)(NT * K) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, g, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(DM, (int)total); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return sl_gt_register(DM, (int)total);
}

/** dW[C*9*K] = Gᵀ(Σ_tiles Vᵀ·dM)G。 */
static long long sl_gpu_tensor_wino_dw(long long hv, long long hdm,
                                       int N, int C, int K, int OH, int OW) {
    cl_mem V = sl_gt_mem(hv), DM = sl_gt_mem(hdm);
    cl_kernel kt = sl_gt_kernel(&sl_gt_k.wino_dut, "t_wino_dut");
    cl_kernel kw = sl_gt_kernel(&sl_gt_k.wino_dw, "t_wino_dw");
    if (!V || !DM) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!kt || !kw || N <= 0 || C <= 0 || K <= 0 || OH <= 0 || OW <= 0 || (OH & 1) || (OW & 1)) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    long long NT = (long long)N * (OH / 2) * (OW / 2);
    long long vul = NT * C * 16, dml = NT * K * 16, dul = (long long)C * K * 16, dwl = (long long)C * 9 * K;
    if (dul > 2147483647LL || dwl > 2147483647LL
        || (long long)sl_gt_len(hv) < vul || (long long)sl_gt_len(hdm) < dml) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem DU = sl_gt_alloc((int)dul);
    if (!DU) return 0;
    int nt = (int)NT;
    sl_gpu.SetKernelArg(kt, 0, sizeof(cl_mem), &V);
    sl_gpu.SetKernelArg(kt, 1, sizeof(cl_mem), &DM);
    sl_gpu.SetKernelArg(kt, 2, sizeof(cl_mem), &DU);
    sl_gpu.SetKernelArg(kt, 3, sizeof(int), &nt);
    sl_gpu.SetKernelArg(kt, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(kt, 5, sizeof(int), &K);
    size_t g[3] = { (size_t)(((C + 15) / 16) * 16), (size_t)(((K + 15) / 16) * 16), 16 };
    size_t l[3] = { 16, 16, 1 };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kt, 3, NULL, g, l, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(DU, (int)dul); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    cl_mem DW = sl_gt_alloc((int)dwl);
    if (!DW) { sl_gt_pool_put(DU, (int)dul); return 0; }
    sl_gpu.SetKernelArg(kw, 0, sizeof(cl_mem), &DU);
    sl_gpu.SetKernelArg(kw, 1, sizeof(cl_mem), &DW);
    sl_gpu.SetKernelArg(kw, 2, sizeof(int), &C);
    sl_gpu.SetKernelArg(kw, 3, sizeof(int), &K);
    size_t g1[1] = { (size_t)(C * K) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kw, 1, NULL, g1, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(DU, (int)dul); sl_gt_pool_put(DW, (int)dwl);
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    sl_gt_pool_put(DU, (int)dul);
    return sl_gt_register(DW, (int)dwl);
}

/** dX（NCHW）= B dV Bᵀ，按输入像素归并（瓦片重叠时逐像素累加，顺序确定）。 */
static long long sl_gpu_tensor_wino_dx(long long hdm, long long hu,
                                       int N, int C, int H, int W, int K) {
    cl_mem DM = sl_gt_mem(hdm), U = sl_gt_mem(hu);
    cl_kernel kt = sl_gt_kernel(&sl_gt_k.wino_dvt, "t_wino_dvt");
    cl_kernel kx = sl_gt_kernel(&sl_gt_k.wino_dx, "t_wino_dx");
    if (!DM || !U) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!kt || !kx || N <= 0 || C <= 0 || H <= 0 || W <= 0 || K <= 0 || (H & 1) || (W & 1)) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    long long NT = (long long)N * (H / 2) * (W / 2);
    long long dvl = NT * C * 16, dxl = (long long)N * C * H * W;
    if (dvl > 2147483647LL || dxl > 2147483647LL
        || (long long)sl_gt_len(hdm) < NT * K * 16 || (long long)sl_gt_len(hu) < (long long)C * K * 16) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    cl_mem DV = sl_gt_alloc((int)dvl);
    if (!DV) return 0;
    int nt = (int)NT;
    sl_gpu.SetKernelArg(kt, 0, sizeof(cl_mem), &DM);
    sl_gpu.SetKernelArg(kt, 1, sizeof(cl_mem), &U);
    sl_gpu.SetKernelArg(kt, 2, sizeof(cl_mem), &DV);
    sl_gpu.SetKernelArg(kt, 3, sizeof(int), &nt);
    sl_gpu.SetKernelArg(kt, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(kt, 5, sizeof(int), &K);
    size_t g[3] = { (size_t)(((NT + 15) / 16) * 16), (size_t)(((C + 15) / 16) * 16), 16 };
    size_t l[3] = { 16, 16, 1 };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kt, 3, NULL, g, l, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(DV, (int)dvl); sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    cl_mem DX = sl_gt_alloc((int)dxl);
    if (!DX) { sl_gt_pool_put(DV, (int)dvl); return 0; }
    sl_gpu.SetKernelArg(kx, 0, sizeof(cl_mem), &DV);
    sl_gpu.SetKernelArg(kx, 1, sizeof(cl_mem), &DX);
    sl_gpu.SetKernelArg(kx, 2, sizeof(int), &N);
    sl_gpu.SetKernelArg(kx, 3, sizeof(int), &C);
    sl_gpu.SetKernelArg(kx, 4, sizeof(int), &H);
    sl_gpu.SetKernelArg(kx, 5, sizeof(int), &W);
    size_t g1[1] = { (size_t)dxl };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, kx, 1, NULL, g1, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(DV, (int)dvl); sl_gt_pool_put(DX, (int)dxl);
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    sl_gt_pool_put(DV, (int)dvl);
    return sl_gt_register(DX, (int)dxl);
}

/** X[i,j] += bias[j]，原地。返回 X 的 handle（便于链式写）。 */
static long long sl_gpu_tensor_add_bias(long long hx, long long hb, int M, int N) {
    cl_mem X = sl_gt_mem(hx), B = sl_gt_mem(hb);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.bias, "t_bias");
    if (!X || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N || sl_gt_len(hb) < N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &B);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    int total = M * N;
    size_t global[1] = { (size_t)total };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hx;
}

static long long sl_gpu_tensor_relu(long long hx, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_unary_inplace("ct_relu", hx, n);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.relu, "t_relu");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || sl_gt_len(hx) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hx;
}

/** ReLU 反向：G[i] = (A[i] > 0) ? G[i] : 0，A 是 ReLU 之后的激活。 */
static long long sl_gpu_tensor_relu_bwd(long long hg, long long ha, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_bwd_inplace("ct_relu_bwd", hg, ha, n);
#endif
    cl_mem G = sl_gt_mem(hg), A = sl_gt_mem(ha);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.relu_bwd, "t_relu_bwd");
    if (!G || !A) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hg) < n || sl_gt_len(ha) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &G);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hg;
}

/** sigmoid 原地：X[i] = 1 / (1 + exp(-X[i])) */
static long long sl_gpu_tensor_sigmoid(long long hx, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_unary_inplace("ct_sigmoid", hx, n);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.sig, "t_sigmoid");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || sl_gt_len(hx) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hx;
}

/** sigmoid 反向：G[i] *= Y[i] * (1 - Y[i])，Y 是前向输出，原地写回 G */
static long long sl_gpu_tensor_sigmoid_bwd(long long hg, long long hy, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_bwd_inplace("ct_sigmoid_bwd", hg, hy, n);
#endif
    cl_mem G = sl_gt_mem(hg), Y = sl_gt_mem(hy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.sig_bwd, "t_sigmoid_bwd");
    if (!G || !Y) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hg) < n || sl_gt_len(hy) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &G);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hg;
}

/** tanh 原地 */
static long long sl_gpu_tensor_tanh(long long hx, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_unary_inplace("ct_tanh", hx, n);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.tan, "t_tanh");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || sl_gt_len(hx) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hx;
}

/** tanh 反向：G[i] *= (1 - Y[i]^2)，Y 是前向输出，原地写回 G */
static long long sl_gpu_tensor_tanh_bwd(long long hg, long long hy, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_bwd_inplace("ct_tanh_bwd", hg, hy, n);
#endif
    cl_mem G = sl_gt_mem(hg), Y = sl_gt_mem(hy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.tan_bwd, "t_tanh_bwd");
    if (!G || !Y) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hg) < n || sl_gt_len(hy) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &G);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hg;
}

/** 原地逐元素乘：A[i] *= B[i]（掩码投影，无分配、无释放） */
static long long sl_gpu_tensor_mul_into(long long ha, long long hb, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_mul_into(ha, hb, n);
#endif
    cl_mem A = sl_gt_mem(ha), B = sl_gt_mem(hb);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.mul_into, "t_mul_into");
    if (!A || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(ha) < n || sl_gt_len(hb) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &B);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return ha;
}

/** gather 反向：OUT[off + i] += G[i]（OUT 由调用方保证已置零且长度足够） */
static long long sl_gpu_tensor_scatter_add(long long hg, long long hout, int off, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_scatter_add(hg, hout, off, n);
#endif
    cl_mem G = sl_gt_mem(hg), O = sl_gt_mem(hout);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.scatter_add, "t_scatter_add");
    if (!G || !O) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hg) < n || sl_gt_len(hout) < off + n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &G);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &off);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hout;
}

/**
 * **bias 感知的 ReLU 反向**：`G[i] = (A[i] + B[i%C] > 0) ? G[i] : 0`。
 *
 * 配合"bias 融进池化"使用：前向不再把 bias 写回 hZ，于是 hZ 是原始卷积输出，
 * 反向的掩码必须按 `fl(raw + b)` 判断（与参考实现存下来的 hZ 完全同一个值）。
 */
static long long sl_gpu_tensor_relu_bwd_bias(long long hg, long long ha, long long hb, int n, int C) {
    cl_mem G = sl_gt_mem(hg), A = sl_gt_mem(ha), B = sl_gt_mem(hb);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.relu_bwd_bias, "t_relu_bwd_bias");
    if (!G || !A || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || C <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hg) < n || sl_gt_len(ha) < n || sl_gt_len(hb) < C) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &G);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &B);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &n);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hg;
}

/* ---- 通用 elementwise / 规约 / 归一化（2026-11-30）----
 *
 * 全部返回新 handle，输入缓冲保持不变。这样 tape 可以安全地保存
 * 前向中间值供反向使用，不需要像 CE/ReLU 那样依赖“原地改写”。
 */
static long long sl_gt_binary_op(cl_kernel* slot, const char* kname,
                                 long long ha, long long hb, int n) {
    cl_mem A = sl_gt_mem(ha), B = sl_gt_mem(hb);
    cl_kernel k = sl_gt_kernel(slot, kname);
    if (!A || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(ha) < n || sl_gt_len(hb) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(n);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &B);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, n);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, n);
}

static long long sl_gpu_tensor_add(long long ha, long long hb, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_binop("ct_add", ha, hb, n);
#endif
    return sl_gt_binary_op(&sl_gt_k.add, "t_add", ha, hb, n);
}
static long long sl_gpu_tensor_sub(long long ha, long long hb, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_binop("ct_sub", ha, hb, n);
#endif
    return sl_gt_binary_op(&sl_gt_k.sub, "t_sub", ha, hb, n);
}
static long long sl_gpu_tensor_mul(long long ha, long long hb, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_binop("ct_mul", ha, hb, n);
#endif
    return sl_gt_binary_op(&sl_gt_k.mul, "t_mul", ha, hb, n);
}

/** O = A * s（标量广播）。 */
static long long sl_gpu_tensor_scale(long long ha, double s, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_scale(ha, s, n);
#endif
    cl_mem A = sl_gt_mem(ha);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.scale, "t_scale");
    if (!A) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || sl_gt_len(ha) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(n);
    if (!O) return 0;
    float fs = (float)s;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(float), &fs);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, n);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, n);
}

/** O = exp(A)。 */
static long long sl_gpu_tensor_exp(long long ha, int n) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_exp(ha, n);
#endif
    cl_mem A = sl_gt_mem(ha);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.exp, "t_exp");
    if (!A) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || sl_gt_len(ha) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(n);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &A);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &n);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, n);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, n);
}

/** 行求和：out[r] = Σ_j X[r,j]，返回长度 M 的新 handle。 */
static long long sl_gpu_tensor_rowsum(long long hx, int M, int N) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_rowsum(hx, M, N);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.rowsum, "t_rowsum");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(M);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    size_t global[1] = { (size_t)M };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, M);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, M);
}

/** 逐行 softmax：O[r,j] = exp(X[r,j]-max) / Σ。返回新 handle。 */
static long long sl_gpu_tensor_softmax(long long hx, int M, int N) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_softmax(hx, M, N);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.softmax, "t_softmax");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(M * N);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    size_t global[1] = { (size_t)M };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, M * N);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, M * N);
}

/** softmax 反向：DX = Y * (DY - Σ_j Y*DY)。Y 是前向输出。 */
static long long sl_gpu_tensor_softmax_bwd(long long hy, long long hdy, int M, int N) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_softmax_bwd(hy, hdy, M, N);
#endif
    cl_mem Y = sl_gt_mem(hy), DY = sl_gt_mem(hdy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.softmax_bwd, "t_softmax_bwd");
    if (!Y || !DY) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hy) < (long long)M * N || (long long)sl_gt_len(hdy) < (long long)M * N) {
        sl_gt_set_err(SL_GT_E_SHAPE);
        return 0;
    }
    cl_mem D = sl_gt_alloc(M * N);
    if (!D) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &D);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &N);
    size_t global[1] = { (size_t)M };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(D, M * N);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(D, M * N);
}

/** LayerNorm（无仿射）：按行减均值、除标准差。返回新 handle。 */
static long long sl_gpu_tensor_layernorm(long long hx, int M, int N, double eps) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_layernorm(hx, M, N, eps);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.layernorm, "t_layernorm");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(M * N);
    if (!O) return 0;
    float fe = (float)eps;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 4, sizeof(float), &fe);
    size_t global[1] = { (size_t)M };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, M * N);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, M * N);
}

/** LayerNorm 反向（无仿射）：dx = invstd * (dy - mean(dy) - norm*mean(dy*norm))。 */
static long long sl_gpu_tensor_layernorm_bwd(long long hx, long long hdy, int M, int N, double eps) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_layernorm_bwd(hx, hdy, M, N, eps);
#endif
    cl_mem X = sl_gt_mem(hx), DY = sl_gt_mem(hdy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.layernorm_bwd, "t_layernorm_bwd");
    if (!X || !DY) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N || (long long)sl_gt_len(hdy) < (long long)M * N) {
        sl_gt_set_err(SL_GT_E_SHAPE);
        return 0;
    }
    cl_mem D = sl_gt_alloc(M * N);
    if (!D) return 0;
    float fe = (float)eps;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &DY);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &D);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &N);
    sl_gpu.SetKernelArg(k, 5, sizeof(float), &fe);
    size_t global[1] = { (size_t)M };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(D, M * N);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(D, M * N);
}

/** 2D 转置：X[M,N] → O[N,M]。 */
static long long sl_gpu_tensor_transpose(long long hx, int M, int N) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_transpose(hx, M, N);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.transpose, "t_transpose");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(M * N);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    size_t global[2] = { (size_t)M, (size_t)N };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 2, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, M * N);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, M * N);
}

/** 逐批转置：[batch][M][N] → [batch][N][M]（仅 CUDA tape 支持）。 */
static long long sl_gpu_tensor_transpose_b(long long hx, int M, int N, int batch) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_transpose_b(hx, M, N, batch);
#endif
    sl_gt_set_err(SL_GT_E_NOGPU);
    return 0;
}

/** 周期性掩码广播加：O[i] = X[i] + MK[i % period]（仅 CUDA tape 支持）。 */
static long long sl_gpu_tensor_addmask(long long hx, long long hm, int n, int period) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_addmask(hx, hm, n, period);
#endif
    sl_gt_set_err(SL_GT_E_NOGPU);
    return 0;
}

/** 批内求和：[batch][n] → [n]（仅 CUDA tape 支持）。 */
static long long sl_gpu_tensor_sumbatch(long long hx, int n, int batch) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_sumbatch(hx, n, batch);
#endif
    sl_gt_set_err(SL_GT_E_NOGPU);
    return 0;
}

/** 批内复制：[n] → [batch][n]（仅 CUDA tape 支持）。 */
static long long sl_gpu_tensor_repbatch(long long hx, int n, int batch) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_repbatch(hx, n, batch);
#endif
    sl_gt_set_err(SL_GT_E_NOGPU);
    return 0;
}

/** 按列缩放：O[i] = X[i] * G[i % N]。 */
static long long sl_gpu_tensor_mulcols(long long hx, long long hg, int M, int N) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_colop("ct_mulcols", hx, hg, M, N);
#endif
    cl_mem X = sl_gt_mem(hx), G = sl_gt_mem(hg);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.mulcols, "t_mulcols");
    if (!X || !G) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N || sl_gt_len(hg) < N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(M * N);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &G);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &N);
    size_t global[1] = { (size_t)(M * N) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, M * N);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, M * N);
}

/** 按列加偏置（out-of-place）：O[i] = X[i] + B[i % N]。 */
static long long sl_gpu_tensor_addcols(long long hx, long long hb, int M, int N) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_colop("ct_addcols", hx, hb, M, N);
#endif
    cl_mem X = sl_gt_mem(hx), B = sl_gt_mem(hb);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.addcols, "t_addcols");
    if (!X || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N || sl_gt_len(hb) < N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(M * N);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &B);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &N);
    size_t global[1] = { (size_t)(M * N) };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, M * N);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, M * N);
}

/**
 * 融合 RoPE：O[i] = X[i]*C[i] + X[i^1]*S[i]（mode 0），
 * 反向用 mode 1：O[i] = X[i]*C[i] + X[i^1]*S[i^1]。
 * n 为总元素数，D 为每行维度（必须为偶数，pair 按行内相邻两列互换）。
 */
static long long sl_gpu_tensor_rope(long long hx, long long hc, long long hs,
                                    int n, int D, int mode) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_rope(hx, hc, hs, n, D, mode);
#endif
    cl_mem X = sl_gt_mem(hx), C = sl_gt_mem(hc), S = sl_gt_mem(hs);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.rope, "t_rope");
    if (!X || !C || !S) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0 || D <= 0 || (D % 2) != 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)n ||
        (long long)sl_gt_len(hc) < (long long)n ||
        (long long)sl_gt_len(hs) < (long long)n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(n);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &C);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &S);
    sl_gpu.SetKernelArg(k, 3, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &n);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &D);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &mode);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_pool_put(O, n);
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return sl_gt_register(O, n);
}

/** 列求和：out[j] = Σ_i X[i,j]，用于 bias 梯度。返回新 handle。 */
static long long sl_gpu_tensor_sum_rows(long long hx, int M, int N) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_sum_rows(hx, M, N);
#endif
    cl_mem X = sl_gt_mem(hx);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.sumrows, "t_sumrows");
    if (!X) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || N <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)M * N) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc(N);
    if (!O) return 0;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &X);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &N);
    size_t global[1] = { (size_t)N };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(O);
        return 0;
    }
    return sl_gt_register(O, N);
}

/**
 * softmax + 交叉熵（含 label smoothing）：**原地**把 logits 覆盖成 dLogits，
 * 返回 batch 平均 loss。
 *
 * dLogits 已除以 M，所以后续 GEMM 得到的梯度就是「平均 loss 的梯度」，
 * 学习率不需要再乘 batch size。
 */
static double sl_gpu_tensor_ce(long long hl, long long hy, int M, int C, double eps) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_ce(hl, hy, M, C, eps);
#endif
    cl_mem L = sl_gt_mem(hl), Y = sl_gt_mem(hy);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.ce, "t_ce");
    if (!L || !Y) { sl_gt_set_err(SL_GT_E_HANDLE); return -1.0; }
    if (!k || M <= 0 || C <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return -1.0; }
    if ((long long)sl_gt_len(hl) < (long long)M * C || sl_gt_len(hy) < M) { sl_gt_set_err(SL_GT_E_SHAPE); return -1.0; }
    cl_mem LOSS = sl_gt_alloc(M);
    if (!LOSS) return -1.0;
    float fe = (float)eps;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &L);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &LOSS);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(float), &fe);
    size_t global[1] = { (size_t)M };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gpu.ReleaseMemObject(LOSS);
        return -1.0;
    }
    float* host = (float*)malloc((size_t)M * sizeof(float));
    if (!host) { sl_gpu.ReleaseMemObject(LOSS); return -1.0; }
    sl_gpu.EnqueueReadBuffer(sl_gpu.queue, LOSS, CL_TRUE, 0, (size_t)M * sizeof(float), host, 0, NULL, NULL);
    double sum = 0.0;
    for (int i = 0; i < M; i++) sum += (double)host[i];
    free(host);
    sl_gpu.ReleaseMemObject(LOSS);
    return sum / (double)M;
}

/**
 * softmax-CE 的**异步变体**：把每行 loss 写到 `hloss[off .. off+M-1]`，
 * 不读回、不 `clFinish`。用于"每步训练不需要立刻知道 loss"的场景：
 * 一个 epoch 只读一次（`gpuTensorTo(hloss ...)`），把每步一次同步降到每轮一次。
 *
 * 注意：它和 `gpuTensorCE` 一样会把 logits 原地覆盖成 dLogits。
 */
static long long sl_gpu_tensor_ce_off(long long hl, long long hy, long long hloss,
                                      int M, int C, double eps, int off) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_ce_off(hl, hy, hloss, M, C, eps, off);
#endif
    cl_mem L = sl_gt_mem(hl), Y = sl_gt_mem(hy), O = sl_gt_mem(hloss);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.ce_off, "t_ce_off");
    if (!L || !Y || !O) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || M <= 0 || C <= 0 || off < 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hl) < (long long)M * C || sl_gt_len(hy) < M
        || (long long)sl_gt_len(hloss) < (long long)off + M) {
        sl_gt_set_err(SL_GT_E_SHAPE);
        return 0;
    }
    float fe = (float)eps;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &L);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &Y);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &O);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &M);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &C);
    sl_gpu.SetKernelArg(k, 5, sizeof(float), &fe);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &off);
    size_t global[1] = { (size_t)M };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE);
        return 0;
    }
    return 1;
}

/** AdamW 原地更新。bc1/bc2 是 bias-correction 分母（1-β^t），由调用方按步数算好。 */
static long long sl_gpu_tensor_adamw(long long hw, long long hg, long long hm, long long hv, int n,
                                     double lr, double b1, double b2, double eps,
                                     double wd, double bc1, double bc2) {
#ifdef _WIN32
    if (sl_ct_active()) return sl_ct_adamw(hw, hg, hm, hv, n, lr, b1, b2, eps, wd, bc1, bc2);
#endif
    cl_mem W = sl_gt_mem(hw), G = sl_gt_mem(hg), MV = sl_gt_mem(hm), VV = sl_gt_mem(hv);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.adam, "t_adam");
    if (!W || !G || !MV || !VV) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || n <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (sl_gt_len(hw) < n || sl_gt_len(hg) < n || sl_gt_len(hm) < n || sl_gt_len(hv) < n) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    float flr = (float)lr, fb1 = (float)b1, fb2 = (float)b2;
    float fe = (float)eps, fwd = (float)wd, fbc1 = (float)bc1, fbc2 = (float)bc2;
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &W);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &G);
    sl_gpu.SetKernelArg(k, 2, sizeof(cl_mem), &MV);
    sl_gpu.SetKernelArg(k, 3, sizeof(cl_mem), &VV);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &n);
    sl_gpu.SetKernelArg(k, 5, sizeof(float), &flr);
    sl_gpu.SetKernelArg(k, 6, sizeof(float), &fb1);
    sl_gpu.SetKernelArg(k, 7, sizeof(float), &fb2);
    sl_gpu.SetKernelArg(k, 8, sizeof(float), &fe);
    sl_gpu.SetKernelArg(k, 9, sizeof(float), &fwd);
    sl_gpu.SetKernelArg(k, 10, sizeof(float), &fbc1);
    sl_gpu.SetKernelArg(k, 11, sizeof(float), &fbc2);
    size_t global[1] = { (size_t)n };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) return 0;
    return hw;
}

/* ---- 块拷贝与分组卷积 ----
 * 分组卷积 = 按组做「im2col 子通道 → GEMM → 写回输出列区间」。
 * groups=1 退化为普通卷积；groups=C=K 退化为 depthwise（但 depthwise 有专用内核，更快）。
 */

/**
 * 子块拷贝：`DST[dstBase + r*dstStride + c] = SRC[srcBase + r*srcStride + c]`。
 * 偏移是**一维基偏移**（可以跨行），这样才能把第 g 组的结果写进
 * 「行 g*CRSg、列 g*Kg」这种二维位置。
 */
static long long sl_gpu_tensor_block_to(long long hsrc, long long hdst, int rows, int cols,
                                        int srcStride, int dstStride, int srcBase, int dstBase) {
    cl_mem S = sl_gt_mem(hsrc), D = sl_gt_mem(hdst);
    cl_kernel k = sl_gt_kernel(&sl_gt_k.copy_block, "t_copy_block");
    if (!S || !D) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (!k || rows <= 0 || cols <= 0 || srcStride < cols || dstStride < cols || srcBase < 0 || dstBase < 0) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    if ((long long)sl_gt_len(hsrc) < (long long)srcBase + (long long)(rows - 1) * srcStride + cols
        || (long long)sl_gt_len(hdst) < (long long)dstBase + (long long)(rows - 1) * dstStride + cols) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    sl_gpu.SetKernelArg(k, 0, sizeof(cl_mem), &S);
    sl_gpu.SetKernelArg(k, 1, sizeof(cl_mem), &D);
    sl_gpu.SetKernelArg(k, 2, sizeof(int), &rows);
    sl_gpu.SetKernelArg(k, 3, sizeof(int), &cols);
    sl_gpu.SetKernelArg(k, 4, sizeof(int), &srcStride);
    sl_gpu.SetKernelArg(k, 5, sizeof(int), &dstStride);
    sl_gpu.SetKernelArg(k, 6, sizeof(int), &srcBase);
    sl_gpu.SetKernelArg(k, 7, sizeof(int), &dstBase);
    long long total = (long long)rows * cols;
    size_t global[1] = { (size_t)total };
    if (sl_gpu.EnqueueNDRangeKernel(sl_gpu.queue, k, 1, NULL, global, NULL, 0, NULL, NULL) != 0) {
        sl_gt_set_err(SL_GT_E_ENQUEUE); return 0;
    }
    return 1;
}

/** 从 src 取子块到**新缓冲**（每行紧致，dstStride = cols）。 */
static long long sl_gpu_tensor_block_from(long long hsrc, int rows, int cols, int srcStride, int srcOff) {
    long long total = (long long)rows * cols;
    if (rows <= 0 || cols <= 0 || total > 2147483647LL) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    cl_mem O = sl_gt_alloc((int)total);
    if (!O) return 0;
    long long h = sl_gt_register(O, (int)total);
    if (!h) return 0;
    if (!sl_gpu_tensor_block_to(hsrc, h, rows, cols, srcStride, cols, srcOff, 0)) {
        sl_gpu_tensor_free(h);
        return 0;
    }
    return h;
}

/**
 * 分组卷积前向：Y(M×K) = concat_g( im2col(X 的第 g 组通道) · W 的第 g 组块 ) + b
 * `hker` 形状 (C*R*S, K)：第 g 组取行 [g*Cg*R*S, …)、列 [g*Kg, …)。
 */
static long long sl_gpu_tensor_conv_group(long long hx, long long hker, long long hb,
                                          int N, int C, int H, int W, int K, int R, int S,
                                          int pad, int stride, int dil, int groups) {
    cl_mem X = sl_gt_mem(hx), KER = sl_gt_mem(hker), B = sl_gt_mem(hb);
    if (!X || !KER || !B) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (groups <= 0 || C % groups != 0 || K % groups != 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (pad < 0) {
        if (R != S) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
        pad = dil * (R - 1) / 2;
    }
    int OH = sl_gt_out_dim(H, R, pad, stride, dil), OW = sl_gt_out_dim(W, S, pad, stride, dil);
    int M = N * OH * OW, Cg = C / groups, Kg = K / groups, CRSg = Cg * R * S;
    if (OH <= 0 || OW <= 0 || M <= 0 || Cg <= 0 || Kg <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)N * C * H * W
        || (long long)sl_gt_len(hker) < (long long)C * R * S * K
        || (long long)sl_gt_len(hb) < K) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    long long hout = 0;
    {
        /* 变量名不能叫 OUT：Windows SDK 把它定义成空宏。 */
        cl_mem outMem = sl_gt_alloc(M * K);
        if (!outMem) return 0;
        hout = sl_gt_register(outMem, M * K);
        if (!hout) return 0;
    }
    for (int g = 0; g < groups; g++) {
        long long hcols = sl_gt_im2col_alloc(hx, N, C, H, W, R, S, pad, stride, dil, g * Cg, Cg);
        if (!hcols) { sl_gpu_tensor_free(hout); return 0; }
        long long hw = sl_gpu_tensor_block_from(hker, CRSg, Kg, K, (long long)(g * CRSg) * K + g * Kg);
        if (!hw) { sl_gpu_tensor_free(hcols); sl_gpu_tensor_free(hout); return 0; }
        long long hy = sl_gpu_tensor_matmul(hcols, hw, M, CRSg, Kg, 0);
        sl_gpu_tensor_free(hcols);
        sl_gpu_tensor_free(hw);
        if (!hy) { sl_gpu_tensor_free(hout); return 0; }
        long long ok = sl_gpu_tensor_block_to(hy, hout, M, Kg, Kg, K, 0, g * Kg);
        sl_gpu_tensor_free(hy);
        if (!ok) { sl_gpu_tensor_free(hout); return 0; }
    }
    if (!sl_gpu_tensor_add_bias(hout, hb, M, K)) { sl_gpu_tensor_free(hout); return 0; }
    return hout;
}

/** 分组卷积的权重梯度：原地写 `hdw`（形状 (C*R*S, K)）。 */
static long long sl_gpu_tensor_conv_group_bwd_w(long long hx, long long hdy, long long hdw,
                                                int N, int C, int H, int W, int K, int R, int S,
                                                int pad, int stride, int dil, int groups) {
    cl_mem X = sl_gt_mem(hx), DY = sl_gt_mem(hdy), DW = sl_gt_mem(hdw);
    if (!X || !DY || !DW) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (groups <= 0 || C % groups != 0 || K % groups != 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (pad < 0) {
        if (R != S) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
        pad = dil * (R - 1) / 2;
    }
    int OH = sl_gt_out_dim(H, R, pad, stride, dil), OW = sl_gt_out_dim(W, S, pad, stride, dil);
    int M = N * OH * OW, Cg = C / groups, Kg = K / groups, CRSg = Cg * R * S;
    if (OH <= 0 || OW <= 0 || M <= 0 || Cg <= 0 || Kg <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hx) < (long long)N * C * H * W
        || (long long)sl_gt_len(hdy) < (long long)M * K
        || (long long)sl_gt_len(hdw) < (long long)C * R * S * K) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    for (int g = 0; g < groups; g++) {
        long long hcols = sl_gt_im2col_alloc(hx, N, C, H, W, R, S, pad, stride, dil, g * Cg, Cg);
        if (!hcols) return 0;
        long long hdyg = sl_gpu_tensor_block_from(hdy, M, Kg, K, g * Kg);
        if (!hdyg) { sl_gpu_tensor_free(hcols); return 0; }
        long long hdwg = sl_gpu_tensor_matmul(hcols, hdyg, M, CRSg, Kg, 1);
        sl_gpu_tensor_free(hcols);
        sl_gpu_tensor_free(hdyg);
        if (!hdwg) return 0;
        long long ok = sl_gpu_tensor_block_to(hdwg, hdw, CRSg, Kg, Kg, K, 0,
                                              g * CRSg * K + g * Kg);
        sl_gpu_tensor_free(hdwg);
        if (!ok) return 0;
    }
    return 1;
}

/** 分组卷积输入梯度：原地写 `hdx`（形状 (N,C,H,W)），各组的通道区间互不重叠。 */
static long long sl_gpu_tensor_conv_group_bwd_x(long long hdy, long long hker, long long hdx,
                                                int N, int C, int H, int W, int K, int R, int S,
                                                int pad, int stride, int dil, int groups) {
    cl_mem DY = sl_gt_mem(hdy), KER = sl_gt_mem(hker), DX = sl_gt_mem(hdx);
    if (!DY || !KER || !DX) { sl_gt_set_err(SL_GT_E_HANDLE); return 0; }
    if (groups <= 0 || C % groups != 0 || K % groups != 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if (pad < 0) {
        if (R != S) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
        pad = dil * (R - 1) / 2;
    }
    int OH = sl_gt_out_dim(H, R, pad, stride, dil), OW = sl_gt_out_dim(W, S, pad, stride, dil);
    int M = N * OH * OW, Cg = C / groups, Kg = K / groups, CRSg = Cg * R * S;
    if (OH <= 0 || OW <= 0 || M <= 0 || Cg <= 0 || Kg <= 0) { sl_gt_set_err(SL_GT_E_SHAPE); return 0; }
    if ((long long)sl_gt_len(hdy) < (long long)M * K
        || (long long)sl_gt_len(hker) < (long long)C * R * S * K
        || (long long)sl_gt_len(hdx) < (long long)N * C * H * W) {
        sl_gt_set_err(SL_GT_E_SHAPE); return 0;
    }
    for (int g = 0; g < groups; g++) {
        long long hdyg = sl_gpu_tensor_block_from(hdy, M, Kg, K, g * Kg);
        if (!hdyg) return 0;
        long long hw = sl_gpu_tensor_block_from(hker, CRSg, Kg, K, (long long)(g * CRSg) * K + g * Kg);
        if (!hw) { sl_gpu_tensor_free(hdyg); return 0; }
        long long hdcols = sl_gpu_tensor_matmul(hdyg, hw, M, Kg, CRSg, 2);
        sl_gpu_tensor_free(hdyg);
        sl_gpu_tensor_free(hw);
        if (!hdcols) return 0;
        long long ok = sl_gt_col2im_into(hdcols, hdx, N, C, H, W, R, S, pad, stride, dil, g * Cg, Cg);
        sl_gpu_tensor_free(hdcols);
        if (!ok) return 0;
    }
    return 1;
}

#ifdef SL_CUDA
#include <cuda_runtime.h>

static struct {
    int initialized;
    int available;
    int device_count;
    int device_id;
    cudaStream_t stream;
} sl_cuda;

static void sl_cuda_init() {
    if (sl_cuda.initialized) return;
    sl_cuda.initialized = 1;
    sl_cuda.available = 0;
    cudaError_t err = cudaGetDeviceCount(&sl_cuda.device_count);
    if (err != cudaSuccess || sl_cuda.device_count == 0) return;
    sl_cuda.device_id = 0;
    cudaSetDevice(sl_cuda.device_id);
    cudaStreamCreate(&sl_cuda.stream);
    sl_cuda.available = 1;
}

static long long sl_cuda_available() {
    sl_cuda_init();
    return sl_cuda.available ? 1 : 0;
}

/* Grid-stride partial reduction: each thread accumulates a strided subset of the
   input and folds its result into a single device accumulator. Unlike a plain
   `__shared__` block reduction this needs no second launch, which keeps the host
   side (and the correctness argument) simple. */
__global__ static void sl_cuda_sum_partial(const int* data, long long* acc, int n) {
    long long local = 0;
    for (int i = blockIdx.x * blockDim.x + threadIdx.x; i < n; i += gridDim.x * blockDim.x) {
        local += (long long)data[i];
    }
    if (local != 0) atomicAdd((unsigned long long*)acc, (unsigned long long)local);
}

static long long sl_cuda_arr_sum(SlArray* a) {
    sl_cuda_init();
    int n = a ? a->len : 0;
    /* CPU path also covers the "no usable device" case, so a machine without a
       working CUDA runtime still gets a correct sum rather than a silent zero. */
    if (!sl_cuda.available || n < 1024) {
        long long s = 0;
        for (int i = 0; i < n; i++) s += sl_arr_get(a, i);
        return s;
    }
    int* host = (int*)malloc((size_t)n * sizeof(int));
    if (!host) { long long s = 0; for (int i = 0; i < n; i++) s += sl_arr_get(a, i); return s; }
    for (int i = 0; i < n; i++) host[i] = (int)sl_arr_get(a, i);

    int* d_in = NULL;
    long long* d_acc = NULL;
    if (cudaMalloc((void**)&d_in, (size_t)n * sizeof(int)) != cudaSuccess) {
        free(host);
        long long s = 0; for (int i = 0; i < n; i++) s += sl_arr_get(a, i); return s;
    }
    if (cudaMalloc((void**)&d_acc, sizeof(long long)) != cudaSuccess) {
        cudaFree(d_in); free(host);
        long long s = 0; for (int i = 0; i < n; i++) s += sl_arr_get(a, i); return s;
    }

    long long zero = 0;
    long long total = 0;
    cudaError_t err = cudaMemcpyAsync(d_in, host, (size_t)n * sizeof(int), cudaMemcpyHostToDevice, sl_cuda.stream);
    if (err == cudaSuccess) err = cudaMemcpyAsync(d_acc, &zero, sizeof(long long), cudaMemcpyHostToDevice, sl_cuda.stream);
    if (err == cudaSuccess) {
        int block = 256;
        int grid = (n + block - 1) / block;
        if (grid > 65535) grid = 65535;
        sl_cuda_sum_partial<<<grid, block, 0, sl_cuda.stream>>>(d_in, d_acc, n);
        err = cudaGetLastError();
    }
    if (err == cudaSuccess) err = cudaMemcpyAsync(&total, d_acc, sizeof(long long), cudaMemcpyDeviceToHost, sl_cuda.stream);
    if (err == cudaSuccess) err = cudaStreamSynchronize(sl_cuda.stream);

    cudaFree(d_in);
    cudaFree(d_acc);
    free(host);
    if (err != cudaSuccess) {
        cudaGetLastError(); /* clear sticky error so later calls still work */
        long long s = 0;
        for (int i = 0; i < n; i++) s += sl_arr_get(a, i);
        return s;
    }
    return total;
}

static SlArray* sl_cuda_matmul(SlArray* a, SlArray* b, int M, int N, int P) {
    sl_cuda_init();
    if (!sl_cuda.available) return NULL;
    int aSz = M * N, bSz = N * P, cSz = M * P;
    float* ha = (float*)malloc(aSz * sizeof(float));
    float* hb = (float*)malloc(bSz * sizeof(float));
    float* hc = (float*)malloc(cSz * sizeof(float));
    for (int i = 0; i < aSz; i++) ha[i] = (float)sl_arr_get(a, i);
    for (int i = 0; i < bSz; i++) hb[i] = (float)sl_arr_get(b, i);
    #ifdef USE_CUDA
    {
        void* cublasDll = LoadLibraryA("cublas64_12.dll");
        if (!cublasDll) cublasDll = LoadLibraryA("cublas64_11.dll");
        if (!cublasDll) cublasDll = LoadLibraryA("cublas64_10.dll");
        if (!cublasDll) { free(ha); free(hb); free(hc); return NULL; }
        typedef int (*cublasCreate_t)(void**);
        typedef int (*cublasDestroy_t)(void*);
        typedef int (*cublasSgemm_t)(void*, int, int, int, int, const float*, const float*, int, const float*, int, const float*, float*, int);
        cublasCreate_t cublasCreate = (cublasCreate_t)GetProcAddress((HMODULE)cublasDll, "cublasCreate_v2");
        cublasDestroy_t cublasDestroy = (cublasDestroy_t)GetProcAddress((HMODULE)cublasDll, "cublasDestroy_v2");
        cublasSgemm_t cublasSgemm = (cublasSgemm_t)GetProcAddress((HMODULE)cublasDll, "cublasSgemm_v2");
        if (cublasCreate && cublasSgemm && cublasDestroy) {
            void* handle;
            cublasCreate(&handle);
            float alpha = 1.0f, beta = 0.0f;
            cublasSgemm(handle, 0, 0, P, M, N, &alpha, hb, P, ha, N, &beta, hc, P);
            cublasDestroy(handle);
        }
        FreeLibrary((HMODULE)cublasDll);
    }
    #else
    {
        #pragma omp parallel for collapse(2) schedule(static) if(cSz > 4096)
        for (int i = 0; i < M; i++) {
            for (int j = 0; j < P; j++) {
                float s = 0.0f;
                for (int k = 0; k < N; k++) s += ha[i * N + k] * hb[k * P + j];
                hc[i * P + j] = s;
            }
        }
    }
    #endif
    SlArray* out = sl_arr_new(cSz);
    sl_arr_ensure_enc(out, cSz, SL_ENC_I32);
    for (int i = 0; i < cSz; i++) sl_arr_push_int_fast(out, (long long)hc[i]);
    free(ha); free(hb); free(hc);
    return out;
}
#endif

#endif

static SlValue sl_v_add(SlValue a, SlValue b) {
    if (a.type == SL_INT && b.type == SL_INT) { a.ival += b.ival; return a; }
    if (a.type == SL_STR || b.type == SL_STR) {
        const char* sa = sl_to_str(a); const char* sb = sl_to_str(b);
        if (!sa) sa = "null"; if (!sb) sb = "null";
        SlValue r; r.type = SL_STR; r.sval = sl_strcat(sa, sb); return r;
    }
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_dbl(sl_to_dbl(a) + sl_to_dbl(b));
    return sl_int(sl_to_int(a) + sl_to_int(b));
}

static SlValue sl_v_sub(SlValue a, SlValue b) {
    if (a.type == SL_INT && b.type == SL_INT) { a.ival -= b.ival; return a; }
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_dbl(sl_to_dbl(a) - sl_to_dbl(b));
    return sl_int(sl_to_int(a) - sl_to_int(b));
}

static SlValue sl_v_mul(SlValue a, SlValue b) {
    if (a.type == SL_INT && b.type == SL_INT) { a.ival *= b.ival; return a; }
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_dbl(sl_to_dbl(a) * sl_to_dbl(b));
    return sl_int(sl_to_int(a) * sl_to_int(b));
}

/* ---- 除零语义（与解释器 / VM 对齐）----
   解释器对 `/` 与 `%` 的零除数一律抛 `Division by zero`；CLC 原先把除数替换为 1，
   静默给出错误值。这里统一走 `sl_promise_throw`（与生成代码的 try/catch 共用
   `sl_catch_buf`），所以 try/catch 也能捕获。完整定义在文件后部，此处先声明。 */
static SlValue sl_promise_throw(SlValue v);

static double sl_div_dbl(double a, double b) {
    if (b == 0.0) { sl_promise_throw(SL_BOX_STR("Division by zero")); return NAN; }
    return a / b;
}
static long long sl_mod_i64(long long a, long long b) {
    if (b == 0) { sl_promise_throw(SL_BOX_STR("Division by zero")); return 0; }
    return a % b;
}
static double sl_mod_dbl(double a, double b) {
    if (b == 0.0) { sl_promise_throw(SL_BOX_STR("Division by zero")); return NAN; }
    return fmod(a, b);
}

static SlValue sl_v_div(SlValue a, SlValue b) {
    /* `/` 是**浮点除法**（与 TS CLC / VM 一致）；整数相除同样返回 SL_DBL。 */
    if (a.type == SL_INT && b.type == SL_INT) {
        if (b.ival == 0) { sl_promise_throw(SL_BOX_STR("Division by zero")); return sl_dbl(NAN); }
        return sl_dbl((double)a.ival / (double)b.ival);
    }
    double bd = sl_to_dbl(b);
    if (bd == 0.0) { sl_promise_throw(SL_BOX_STR("Division by zero")); return sl_dbl(NAN); }
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_dbl(sl_to_dbl(a) / bd);
    return sl_int(sl_to_int(a) / (long long)bd);
}

static SlValue sl_v_mod(SlValue a, SlValue b) {
    if (a.type == SL_INT && b.type == SL_INT) {
        if (b.ival == 0) { sl_promise_throw(SL_BOX_STR("Division by zero")); return sl_int(0); }
        a.ival %= b.ival; return a;
    }
    long long bi = sl_to_int(b);
    if (bi == 0) { sl_promise_throw(SL_BOX_STR("Division by zero")); return sl_int(0); }
    return sl_int(sl_to_int(a) % bi);
}

static SlValue sl_v_bitAnd(SlValue a, SlValue b) { return sl_int(sl_to_int(a) & sl_to_int(b)); }
static SlValue sl_v_bitOr(SlValue a, SlValue b) { return sl_int(sl_to_int(a) | sl_to_int(b)); }
static SlValue sl_v_bitXor(SlValue a, SlValue b) { return sl_int(sl_to_int(a) ^ sl_to_int(b)); }
static SlValue sl_v_bitNot(SlValue a) { return sl_int(~sl_to_int(a)); }
static SlValue sl_v_shl(SlValue a, SlValue b) { return sl_int(sl_to_int(a) << sl_to_int(b)); }
static SlValue sl_v_shr(SlValue a, SlValue b) { return sl_int(sl_to_int(a) >> sl_to_int(b)); }
static SlValue sl_v_ushr(SlValue a, SlValue b) { return sl_int((unsigned long long)sl_to_int(a) >> sl_to_int(b)); }

static SlValue sl_v_neg(SlValue a) {
    if (a.type == SL_DBL) return sl_dbl(-a.dval);
    /* `String(number)` 口径：非数值字符串取负是 NaN（`-"x"` → NaN，不是 0）。 */
    if (a.type == SL_STR) return sl_dbl(NAN);
    return sl_int(-sl_to_int(a));
}

static SlValue sl_v_eq(SlValue a, SlValue b) {
    if (a.type == SL_STR && b.type == SL_STR) return sl_bool(sl_str_eq(a.sval, b.sval));
    /* 缺省 map 键（null）与 `false` 相等：`visited[node] == false` 这类"未访问"判定。 */
    if (a.type == SL_NULL && b.type == SL_BOOL) return sl_bool(b.ival == 0);
    if (a.type == SL_BOOL && b.type == SL_NULL) return sl_bool(a.ival == 0);
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_bool(sl_to_dbl(a) == sl_to_dbl(b));
    if (a.type == b.type) return sl_bool(sl_to_int(a) == sl_to_int(b));
    return sl_bool(0);
}

static SlValue sl_v_ne(SlValue a, SlValue b) {
    SlValue eq = sl_v_eq(a, b); return sl_bool(!sl_to_bool(eq));
}

static SlValue sl_v_lt(SlValue a, SlValue b) {
    if (a.type == SL_STR && b.type == SL_STR) return sl_bool(sl_str_lt(a.sval, b.sval));
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_bool(sl_to_dbl(a) < sl_to_dbl(b));
    return sl_bool(sl_to_int(a) < sl_to_int(b));
}

static SlValue sl_v_gt(SlValue a, SlValue b) {
    if (a.type == SL_STR && b.type == SL_STR) return sl_bool(sl_str_gt(a.sval, b.sval));
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_bool(sl_to_dbl(a) > sl_to_dbl(b));
    return sl_bool(sl_to_int(a) > sl_to_int(b));
}

static SlValue sl_v_le(SlValue a, SlValue b) {
    if (a.type == SL_STR && b.type == SL_STR) return sl_bool(sl_str_le(a.sval, b.sval));
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_bool(sl_to_dbl(a) <= sl_to_dbl(b));
    return sl_bool(sl_to_int(a) <= sl_to_int(b));
}

static SlValue sl_v_ge(SlValue a, SlValue b) {
    if (a.type == SL_STR && b.type == SL_STR) return sl_bool(sl_str_ge(a.sval, b.sval));
    if (a.type == SL_DBL || b.type == SL_DBL) return sl_bool(sl_to_dbl(a) >= sl_to_dbl(b));
    return sl_bool(sl_to_int(a) >= sl_to_int(b));
}

/**
 * 范围模式 `lo..hi`（含两端），专供 match 使用。
 *
 * 与直接拼 `sl_v_ge(v, lo) && sl_v_le(v, hi)` 的区别是**类型门槛**：
 * 解释器里范围模式写的是
 *     `if (value.type === 'number') { num >= start && num <= end }`
 * 字符串**不参与**范围匹配 —— `match "b" { "a".."z" => ... }` 不成立。
 * 而 `sl_v_ge` / `sl_v_le` 对两个字符串会退化成**字符串比较**，
 * 于是 `"b"` 会落进 `"a".."z"` —— 与解释器不一致。这里显式挡住非数值类型。
 */
static SlValue sl_v_in_range(SlValue v, SlValue lo, SlValue hi) {
    if (v.type != SL_INT && v.type != SL_DBL) return sl_bool(0);
    return sl_bool(sl_to_dbl(v) >= sl_to_dbl(lo) && sl_to_dbl(v) <= sl_to_dbl(hi));
}

static SlValue sl_v_not(SlValue a) { return sl_bool(!sl_to_bool(a)); }

static SlValue sl_v_and(SlValue a, SlValue b) { return sl_bool(sl_to_bool(a) && sl_to_bool(b)); }

static SlValue sl_v_or(SlValue a, SlValue b) { return sl_bool(sl_to_bool(a) || sl_to_bool(b)); }

static SlValue sl_v_len(SlValue a) {
    if (a.type == SL_ARR && a.aval) return sl_int(sl_arr_len(a.aval));
    if (a.type == SL_STR && a.sval) return sl_int(sl_str_utf16_len(a.sval));
    return sl_int(0);
}

/* 用户代码里的 `len(x)` —— 与解释器一致：**只接受数组或字符串**。
   解释器对 `len(<map>)` 抛 `RuntimeError('len() requires array or string')`，
   而 CLC 原先走 `sl_v_len` 静默返回 0（`for-in` 内部仍用 `sl_v_len`，不受影响）。 */
static SlValue sl_rt_len(SlValue a) {
    if (a.type == SL_ARR && a.aval) return sl_int(sl_arr_len(a.aval));
    if (a.type == SL_STR && a.sval) return sl_int(sl_str_utf16_len(a.sval));
    fprintf(stderr, "Runtime Error: len() requires array or string\n");
    exit(1);
    return sl_null();
}

static SlValue sl_v_push(SlValue arr, SlValue val) {
    if (arr.type == SL_ARR && arr.aval) sl_arr_push(arr.aval, val);
    return arr;
}

static SlValue sl_v_index(SlValue obj, SlValue key) {
    if (obj.type == SL_STR && obj.sval) {
        /* 字符串下标：按 UTF-16 code unit 取字符，负索引回溯，均与解释器 evaluateMember 一致。 */
        long long idx = sl_to_int(key);
        long long ulen = sl_str_utf16_len(obj.sval);
        if (idx < 0) idx += ulen;
        if (idx < 0 || idx >= ulen) return sl_null();
        return sl_str(sl_str_charAt(obj.sval, idx));
    }
    if (obj.type == SL_ARR && obj.aval) {
        long long idx = sl_to_int(key);
        if (idx >= 0 && idx < obj.aval->len) return sl_arr_getval(obj.aval, (int)idx);
        return sl_null();
    }
    if (obj.type == SL_MAP && obj.mval) {
        if (key.type == SL_STR && key.sval) return sl_map_get(obj.mval, key.sval, sl_null());
        char kbuf[32]; snprintf(kbuf, sizeof(kbuf), "%lld", sl_to_int(key));
        return sl_map_get(obj.mval, kbuf, sl_null());
    }
    return sl_null();
}

static void sl_v_set_index(SlValue obj, SlValue key, SlValue val) {
    /* 数组：`arr[i] = v`。
       此前这里**只有 SL_MAP 分支**，对数组的索引赋值被**静默丢弃** ——
       于是 `visit[i] = visit[i] + 1` 之类的写法编译后毫无效果，程序给出**静默错误结果**
       （无报错、无警告；examples/clc/clc_reliability_dungeon.seed 的末尾校验和因此恒为 0）。
       越界写与解释器保持一致：**忽略**（不改长度、不扩展）。 */
    if (obj.type == SL_ARR && obj.aval) {
        long long idx = sl_to_int(key);
        if (idx >= 0 && idx < obj.aval->len) sl_arr_set(obj.aval, (int)idx, val);
        return;
    }
    if (obj.type == SL_MAP && obj.mval) {
        if (key.type == SL_STR && key.sval) { sl_map_set(obj.mval, key.sval, val); return; }
        char kbuf[32]; snprintf(kbuf, sizeof(kbuf), "%lld", sl_to_int(key));
        sl_map_set(obj.mval, kbuf, val); return;
    }
}

static SlValue sl_v_member(SlValue obj, const char* prop) {
    if (obj.type == SL_ARR && obj.aval) {
        if (strcmp(prop, "length") == 0) return sl_int(sl_arr_len(obj.aval));
    }
    if (obj.type == SL_STR && obj.sval) {
        if (strcmp(prop, "length") == 0) return sl_int((long long)strlen(obj.sval));
    }
    if (obj.type == SL_MAP && obj.mval) {
        return sl_map_get(obj.mval, prop, sl_null());
    }
    return sl_null();
}

static void sl_v_set_member(SlValue obj, const char* prop, SlValue val) {
    if (obj.type == SL_MAP && obj.mval) {
        sl_map_set(obj.mval, prop, val);
    }
}

/**
 * ===================== 闭包值（Seed 版 CLC 用） =====================
 *
 * Seed 版编译器（`selfhost/clc/clc_cli_full.seed`）把**匿名函数/箭头函数**
 * 编成统一签名的顶层函数 `SlValue f(SlValue __self, SlValue* _args, int _argc)`，
 * 并把闭包表示成 `SL_CLOSURE`：`.pval` 指向 `{ fn, cap }`。
 *
 * **捕获变量放在 `cap`（一个映射）里，作为调用的最后一个实参传给被调函数**
 * （`_args[_argc - 1]`）。这样递归/重入也是安全的，不需要任何全局栈。
 * `__self` 仍然是方法接收者（对象字面量方法的 `this`）。
 */
typedef struct SlClosureBox_s {
    SlMethodFn fn;
    SlValue cap;
} SlClosureBox;

static SlValue sl_v_fn_make(SlMethodFn fn, SlValue cap) {
    SlClosureBox* b = (SlClosureBox*)malloc(sizeof(SlClosureBox));
    b->fn = fn;
    b->cap = cap;
    SlValue v;
    v.type = SL_CLOSURE;
    v.pval = (void*)b;
    return v;
}

static SlMethodFn sl_v_fn_ptr(SlValue f) {
    if (f.type == SL_CLOSURE && f.pval) return ((SlClosureBox*)f.pval)->fn;
    if (f.type == SL_FN) return (SlMethodFn)f.pval;
    return NULL;
}

static SlValue sl_v_fn_cap(SlValue f) {
    if (f.type == SL_CLOSURE && f.pval) return ((SlClosureBox*)f.pval)->cap;
    return sl_null();
}

/**
 * 把闭包自身写进它的捕获映射（**自递归的局部具名函数**用）：
 * `fn curried(args) { … curried(…) … }` 里 `curried` 在构造时尚未赋值，
 * 捕获映射里先放 null；构造完成后立即回填真实闭包，递归调用才找得到自己。
 */
static void sl_v_fn_bind_self(SlValue f, const char* name) {
    if (f.type != SL_CLOSURE || !f.pval) return;
    SlValue cap = ((SlClosureBox*)f.pval)->cap;
    if (cap.type == SL_MAP && cap.mval) sl_map_set(cap.mval, name, f);
}

/**
 * 接收者是不是**类实例且带同名用户方法**？
 *
 * 用来解决"用户方法名与内置方法名撞车"：`a.add(5)` 既可能是 Set 的 `add`，
 * 也可能是用户类 `Adder` 的 `add`。代码生成期不知道接收者类型，但运行时分得开 ——
 * **类实例是 `SL_MAP`，Set 是 `SL_PTR`**，所以推迟到这里判定：
 * 是类实例且表里有同名 `SL_FN` / `SL_CLOSURE` 条目 → 走动态分派；否则退回内置降级。
 */
static inline int sl_v_has_method(SlValue obj, const char* name) {
    if (obj.type != SL_MAP || !obj.mval) return 0;
    SlValue fn = sl_map_get(obj.mval, name, sl_null());
    return (fn.type == SL_FN && fn.pval != NULL) || (fn.type == SL_CLOSURE && fn.pval != NULL);
}

/**
 * `obj.m(args...)` —— **动态方法分派**。
 *
 * 实例是 map，"方法表"就是 map 里以 `sl_fn(...)` / `sl_v_fn_make(...)` 存的条目。
 * 调用方会把**实参个数**一起传进来（生成的 C 形如
 * `sl_v_call_method(obj, sl_str("m"), N, a1, a2)`），运行时按 `SlMethodFn`
 * 的统一签名调用，并把 `__self` 绑定为 `obj`。闭包值额外把 `cap` 追加为
 * 最后一个实参（见 `SlClosureBox` 的说明）。
 *
 * 理由：C 没有反射，变参函数拿不到"到底有几个实参"，
 * 而方法实现需要按个数把它们打包成 `_args[]`。
 *
 * 找不到方法时与解释器一致：写 stderr + `exit(1)`。
 */
static SlValue sl_v_call_method(SlValue obj, SlValue name, int argc, ...) {
    SlValue fn = sl_null();
    if (obj.type == SL_MAP && obj.mval) fn = sl_map_get(obj.mval, sl_to_str(name), sl_null());
    if ((fn.type != SL_FN && fn.type != SL_CLOSURE) || !fn.pval) {
        const char* nm = sl_to_str(name);
        fprintf(stderr, "Runtime Error: %s is not a method\n", nm ? nm : "?");
        exit(1);
    }
    int total = argc;
    if (fn.type == SL_CLOSURE) total = argc + 1;
    SlValue* args = (SlValue*)malloc(sizeof(SlValue) * (size_t)(total > 0 ? total : 1));
    va_list ap;
    va_start(ap, argc);
    for (int i = 0; i < argc; i++) args[i] = va_arg(ap, SlValue);
    va_end(ap);
    if (fn.type == SL_CLOSURE) args[argc] = ((SlClosureBox*)fn.pval)->cap;
    SlMethodFn fnp = (fn.type == SL_CLOSURE) ? ((SlClosureBox*)fn.pval)->fn : (SlMethodFn)fn.pval;
    SlValue r = fnp(obj, args, total);
    free(args);
    return r;
}

/**
 * `f(args...)` —— 调用一个**函数值**（变量里存的匿名函数/箭头函数）。
 *
 * 闭包把 `cap` 追加为最后一个实参；裸 `SL_FN`（类方法指针）按原样调用。
 */
static SlValue sl_v_call_value(SlValue f, int argc, ...) {
    SlMethodFn fn = sl_v_fn_ptr(f);
    if (!fn) {
        fprintf(stderr, "Runtime Error: called value is not a function\n");
        exit(1);
    }
    int total = argc;
    if (f.type == SL_CLOSURE) total = argc + 1;
    SlValue* args = (SlValue*)malloc(sizeof(SlValue) * (size_t)(total > 0 ? total : 1));
    va_list ap;
    va_start(ap, argc);
    for (int i = 0; i < argc; i++) args[i] = va_arg(ap, SlValue);
    va_end(ap);
    if (f.type == SL_CLOSURE) args[argc] = ((SlClosureBox*)f.pval)->cap;
    SlValue r = fn(f, args, total);
    free(args);
    return r;
}

/**
 * **按函数指针直接调用**（不做方法表查找）—— `super(...)` / `super.m(...)` 用。
 *
 * 为什么不能复用 `sl_v_call_method`：`super.m()` 必须**绕过**实例自己的方法表，
 * 直接落到父类那一份实现上（子类往往把同名方法覆盖了，查表只会又查到子类）。
 * 所以代码生成期就把"哪个类的哪个方法"解析成具体函数名传进来。
 *
 * 调用方同样要显式传实参个数（C 变参拿不到个数）。
 */
static SlValue sl_v_call_fn(SlMethodFn fn, SlValue self, int argc, ...) {
    SlValue* args = NULL;
    if (argc > 0) args = (SlValue*)malloc(sizeof(SlValue) * (size_t)argc);
    va_list ap;
    va_start(ap, argc);
    for (int i = 0; i < argc; i++) args[i] = va_arg(ap, SlValue);
    va_end(ap);
    SlValue r = fn(self, args, argc);
    if (args) free(args);
    return r;
}

/**
 * 编译期没能解析出 `super` 目标时的运行时兜底（与解释器口径一致：stderr + exit）。
 * 正常情况下代码生成期就会解析成功，这里只是防御。
 */
static SlValue sl_rt_no_super(const char* what) {
    fprintf(stderr, "Runtime Error: No super method '%s' found\n", what ? what : "?");
    exit(1);
    return sl_null();
}

static SlValue sl_v_print(SlValue a) {
    if (a.type == SL_NULL) printf("null\n");
    else if (a.type == SL_BOOL) printf("%s\n", a.ival ? "true" : "false");
    else if (a.type == SL_INT) printf("%lld\n", a.ival);
    else if (a.type == SL_DBL) printf("%s\n", sl_display_number(a.dval));
    else if (a.type == SL_STR && a.sval) printf("%s\n", a.sval);
    else if (a.type == SL_ARR && a.aval) printf("%s\n", sl_display_arr(a.aval, 0));
    else if (a.type == SL_MAP && a.mval) printf("%s\n", sl_display_map(a.mval));
    else printf("(unknown)\n");
    return sl_null();
}

/* match 表达式无匹配项时的运行时错误（与解释器一致：写 stderr + 非零退出）。
   由 CLC 为「没有通配 `_` 的 match」生成兜底分支；无参数，避免在生成代码里内嵌引号。 */
static SlValue sl_rt_no_match(void) {
    fprintf(stderr, "Runtime Error: No matching pattern found\n");
    exit(1);
    return sl_null();
}

/* ---- try / catch / throw（切片 1：setjmp/longjmp） ----
   生成代码在 try 块处 setjmp 并把 handler 注册到 sl_try_cur；throw 时 longjmp 回最近的
   handler。无 handler 时按解释器口径：写 stderr "Runtime Error: <值>" 并 exit(1)。

   已知限制（与解释器对齐的切片 1）：
   - 不支持 finally（解释器里 finally 块同样不执行）；
   - 从 try 块里 break/continue 跳出会绕过 handler 恢复（return 已由生成代码的
     `_try_entry` 恢复处理）；
   - longjmp 跨函数展开 C 栈，不做引用计数清理（被展开函数里分配的 SlValue 会泄漏）。 */
static jmp_buf* sl_try_cur = 0;
static SlValue sl_err_value;

static SlValue sl_throw(SlValue v) {
    if (sl_try_cur) { sl_err_value = v; longjmp(*sl_try_cur, 1); }
    fprintf(stderr, "Runtime Error: %s\n", sl_to_str(v) ? sl_to_str(v) : "null");
    exit(1);
    return sl_null();
}

/* ===== Promise（立即结算 + 等待者 / then-catch / executor） =====
 *
 * CLC 没有事件循环：结算发生在**同步执行**中（`resolve` 被调用时立即通知
 * 等待者）。`then` / `catch` 的回调因此在“结算那一刻”同步执行 —— 与
 * notes/clc-gap-audit.md §57 的 eager 模型一致。`await` 一个**仍 pending** 的
 * promise 没有可运行的任务可等，明确报错（需要调度器的部分仍未实现）。
 */
typedef struct SlPromise_s SlPromise;

/**
 * 一个 Promise 回调槽。
 *
 * 前三个字段必须与 `SlClosure` / `SlClosure2` **同布局**：生成代码把闭包
 * 结构体地址直接传进来，运行时按前 24 字节拷贝出 `fn / ctx / rtag`，
 * 再按闭包 ABI（`fn(ctx, SL_ARGV(v))`）调用。
 */
typedef struct {
    long long (*fn)(void*, long long);
    void* ctx;
    int rtag;
    int kind;      /* 0 = 无回调，1 = 原始闭包，2 = SL_FN 值 */
    SlValue fnval; /* kind == 2 时保存函数值 */
} SlPromiseCbSlot;

typedef struct SlPromiseWaiter_s {
    SlPromiseCbSlot onFulfilled;
    SlPromiseCbSlot onRejected;
    SlPromise* child;                                       /* then/catch 的子 promise */
    void (*job)(void* ctx, int index, int state, SlValue v); /* all/race 内部任务 */
    void* jobCtx;
    int index;
    struct SlPromiseWaiter_s* next;
} SlPromiseWaiter;

struct SlPromise_s {
    int state; /* 0 = pending, 1 = fulfilled, 2 = rejected */
    SlValue value;
    SlPromiseWaiter* waiters;
};

static void sl_promise_settle(SlPromise* p, int state, SlValue v);
static void sl_promise_adopt(SlPromise* child, SlValue r);

static SlValue sl_promise_box(SlPromise* p) {
    SlValue r; r.type = SL_PROMISE; r.pval = (void*)p;
    return r;
}

static SlPromise* sl_promise_new_pending(void) {
    return (SlPromise*)calloc(1, sizeof(SlPromise));
}

static SlPromiseCbSlot sl_promise_slot_none(void) {
    SlPromiseCbSlot s; memset(&s, 0, sizeof(s));
    s.kind = 0;
    return s;
}

/** 从生成代码传入的闭包结构体地址构造回调槽（拷贝前 24 字节，不持有指针）。 */
static SlPromiseCbSlot sl_promise_slot_raw(const void* cb) {
    SlPromiseCbSlot s;
    memset(&s, 0, sizeof(s));
    if (!cb) { s.kind = 0; return s; }
    memcpy(&s, cb, sizeof(SlClosure));
    s.kind = 1;
    return s;
}

/** 从动态值（`SlValue`）构造回调槽：SL_FN 走方法 ABI，SL_CLOSURE 走闭包 ABI。 */
static SlPromiseCbSlot sl_promise_slot_value(SlValue cb) {
    SlPromiseCbSlot s = sl_promise_slot_none();
    if (cb.type == SL_FN && cb.pval) {
        s.kind = 2;
        s.fnval = cb;
    } else if (cb.type == SL_CLOSURE && cb.pval) {
        memcpy(&s, cb.pval, sizeof(SlClosure));
        s.kind = 1;
    }
    return s;
}

/** 调用一个回调槽；返回它的动态值结果（`SlClosure.rtag` 负责还原类型）。 */
static SlValue sl_promise_invoke(SlPromiseCbSlot* s, SlValue v) {
    if (s->kind == 1) {
        long long r = s->fn(s->ctx, SL_ARGV(v));
        return sl_closure_val(r, s->rtag);
    }
    if (s->kind == 2) {
        SlValue* a = (SlValue*)malloc(sizeof(SlValue));
        a[0] = v;
        SlMethodFn f = (SlMethodFn)s->fnval.pval;
        SlValue r = f(s->fnval, a, 1);
        free(a);
        return r;
    }
    return sl_null();
}

/** 把一个等待者按结算结果投递（不释放 w，栈上临时等待者也用它）。 */
static void sl_promise_deliver(SlPromiseWaiter* w, int state, SlValue v) {
    if (w->job) {
        w->job(w->jobCtx, w->index, state, v);
        return;
    }
    if (!w->child) return;
    if (state == 1) {
        if (w->onFulfilled.kind) {
            SlValue r = sl_promise_invoke(&w->onFulfilled, v);
            sl_promise_adopt(w->child, r);
        } else {
            sl_promise_settle(w->child, 1, v);
        }
    } else {
        if (w->onRejected.kind) {
            SlValue r = sl_promise_invoke(&w->onRejected, v);
            sl_promise_adopt(w->child, r);
        } else {
            sl_promise_settle(w->child, 2, v);
        }
    }
}

static void sl_promise_run_waiter(SlPromiseWaiter* w, int state, SlValue v) {
    sl_promise_deliver(w, state, v);
    free(w);
}

/** 结算（只生效一次）：置终态后按顺序通知等待者。 */
static void sl_promise_settle(SlPromise* p, int state, SlValue v) {
    if (!p || p->state != 0) return;
    p->state = state;
    p->value = v;
    SlPromiseWaiter* w = p->waiters;
    p->waiters = NULL;
    while (w) {
        SlPromiseWaiter* next = w->next;
        sl_promise_run_waiter(w, state, v);
        w = next;
    }
}

/** 子 promise 采纳回调结果：promise 摊平（含 pending 的后续结算）。 */
static void sl_promise_adopt(SlPromise* child, SlValue r) {
    if (!child) return;
    if (r.type == SL_PROMISE && r.pval) {
        SlPromise* src = (SlPromise*)r.pval;
        if (src->state == 0) {
            SlPromiseWaiter* w = (SlPromiseWaiter*)calloc(1, sizeof(SlPromiseWaiter));
            w->child = child;
            w->next = src->waiters;
            src->waiters = w;
            return;
        }
        sl_promise_settle(child, src->state, src->value);
        return;
    }
    sl_promise_settle(child, 1, r);
}

static SlValue sl_promise_resolve(SlValue v) {
    if (v.type == SL_PROMISE) return v;
    SlPromise* p = sl_promise_new_pending();
    p->state = 1;
    p->value = v;
    return sl_promise_box(p);
}

static SlValue sl_promise_reject(SlValue e) {
    SlPromise* p = sl_promise_new_pending();
    p->state = 2;
    p->value = e;
    return sl_promise_box(p);
}

static SlValue sl_promise_then_slots(SlValue pv, SlPromiseCbSlot f, SlPromiseCbSlot r) {
    if (pv.type != SL_PROMISE || !pv.pval) {
        fprintf(stderr, "Runtime Error: then/catch called on a non-promise\n");
        exit(1);
    }
    SlPromise* p = (SlPromise*)pv.pval;
    SlPromise* child = sl_promise_new_pending();
    if (p->state != 0) {
        SlPromiseWaiter tmp;
        memset(&tmp, 0, sizeof(tmp));
        tmp.onFulfilled = f;
        tmp.onRejected = r;
        tmp.child = child;
        sl_promise_deliver(&tmp, p->state, p->value);
    } else {
        SlPromiseWaiter* w = (SlPromiseWaiter*)calloc(1, sizeof(SlPromiseWaiter));
        w->onFulfilled = f;
        w->onRejected = r;
        w->child = child;
        w->next = p->waiters;
        p->waiters = w;
    }
    return sl_promise_box(child);
}

/* 生成代码入口：闭包回调（结构体地址）。 */
static SlValue sl_promise_then_cb(SlValue pv, const void* onFulfilled, int hasRejected, const void* onRejected) {
    return sl_promise_then_slots(pv, sl_promise_slot_raw(onFulfilled),
        hasRejected ? sl_promise_slot_raw(onRejected) : sl_promise_slot_none());
}
static SlValue sl_promise_catch_cb(SlValue pv, const void* onRejected) {
    return sl_promise_then_slots(pv, sl_promise_slot_none(), sl_promise_slot_raw(onRejected));
}

/* 生成代码入口：动态值回调（`SlValue`）。 */
static SlValue sl_promise_then_val(SlValue pv, SlValue onFulfilled, SlValue onRejected) {
    return sl_promise_then_slots(pv, sl_promise_slot_value(onFulfilled),
        sl_promise_slot_value(onRejected));
}
static SlValue sl_promise_catch_val(SlValue pv, SlValue onRejected) {
    return sl_promise_then_slots(pv, sl_promise_slot_none(), sl_promise_slot_value(onRejected));
}

/**
 * resolve/reject 回调必须用**原始闭包 ABI**（`SlClosure`）暴露给用户代码：
 * 生成代码把闭包形参解成 `sl_closure_unbox1(...pval)` 后按
 * `fn(ctx, SL_ARGV(v))` 调用。`sl_v_fn_make` 的 SlClosureBox 是另一套
 * （SlMethodFn）布局，混用会把 cap 当 ctx（实测 0xC0000005）。
 */
static long long sl_promise_resolve_fn(void* ctx, long long argv) {
    sl_promise_settle((SlPromise*)ctx, 1, sl_arg_val(argv));
    return 0;
}

static long long sl_promise_reject_fn(void* ctx, long long argv) {
    sl_promise_settle((SlPromise*)ctx, 2, sl_arg_val(argv));
    return 0;
}

static SlValue sl_promise_bind_cb(long long (*fn)(void*, long long), SlPromise* p) {
    SlClosure* c = (SlClosure*)malloc(sizeof(SlClosure));
    c->fn = fn;
    c->ctx = (void*)p;
    c->rtag = SL_RET_INT;
    SlValue v;
    v.type = SL_CLOSURE;
    v.pval = (void*)c;
    return v;
}

/** `promise(executor)`：新建 pending，把 resolve/reject 交给 executor（闭包 ABI）。 */
static SlValue sl_promise_create_cb(const void* executor) {
    SlPromise* p = sl_promise_new_pending();
    SlValue pv = sl_promise_box(p);
    SlValue res = sl_promise_bind_cb(sl_promise_resolve_fn, p);
    SlValue rej = sl_promise_bind_cb(sl_promise_reject_fn, p);
    if (executor) {
        SlPromiseCbSlot e = sl_promise_slot_raw(executor);
        if (e.fn) {
            long long (*fn2)(void*, long long, long long) =
                (long long (*)(void*, long long, long long))e.fn;
            fn2(e.ctx, SL_ARGV(res), SL_ARGV(rej));
        }
    }
    return pv;
}

/** `promise(executor)` 的动态值版本（executor 是 `SlValue`）。 */
static SlValue sl_promise_create_val(SlValue executor) {
    SlPromise* p = sl_promise_new_pending();
    SlValue pv = sl_promise_box(p);
    SlValue res = sl_promise_bind_cb(sl_promise_resolve_fn, p);
    SlValue rej = sl_promise_bind_cb(sl_promise_reject_fn, p);
    if (executor.type == SL_FN || executor.type == SL_CLOSURE) {
        sl_v_call_value(executor, 2, res, rej);
    }
    return pv;
}

/* ===== 真异步：Fiber 任务 + 调度器 =====
 *
 * 出现 `async fn` 时生成代码会 `#define SL_NEED_ASYNC`。异步函数的调用点变成
 * `sl_async_spawn(wrapper, args, n)`：
 *   - 新建任务 fiber，**立即切进去执行到第一个真正 pending 的 `await`**
 *     （与解释器“同步执行到首个 await”一致），然后切回调用者并返回 promise；
 *   - `sl_await` 遇到 pending promise 时把当前任务挂到等待者列表并切回调度器；
 *     结算后任务入就绪队列，由 `sl_scheduler_run()`（main 末尾）恢复；
 *   - 任务的 try/catch 状态（`sl_catch_depth` / `sl_catch_buf` /
 *     `sl_exception_val`）在每次切换时随任务保存/恢复，`await` 拒绝可被任务内的
 *     `try/catch` 捕获。
 *
 * 仍基于 Windows Fiber（与 `coro` 相同的平台约束）；非 Windows 退化为同步执行。
 */
#ifdef SL_NEED_ASYNC

#ifdef _WIN32

#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#ifdef min
#undef min
#endif
#ifdef max
#undef max
#endif

#define SL_TASK_CATCH_MAX 64

typedef struct SlTask_s {
    void* fiber;
    struct SlTask_s* caller;
    SlValue (*fn)(SlValue, SlValue*, int);
    SlValue* args;
    int argc;
    SlPromise* promise;
    SlValue resumeValue;
    int resumeRejected;
    int done;
    jmp_buf* catchBuf;
    int catchDepth;
    char* exceptionVal;
    struct SlTask_s* next;
} SlTask;

static jmp_buf sl_main_catch_buf[SL_TASK_CATCH_MAX];
static SlTask sl_main_task;
static SlTask* sl_task_current = NULL;
static SlTask* sl_ready_head = NULL;
static SlTask* sl_ready_tail = NULL;
static int sl_async_ready = 0;

/** 主线程转成 fiber（协程可能已经转过；重复调用失败也无妨）。 */
static void sl_async_ensure(void) {
    if (!sl_async_ready) {
        ConvertThreadToFiber(NULL);
        sl_main_task.catchBuf = sl_main_catch_buf;
        sl_main_task.fiber = (void*)GetCurrentFiber();
        sl_async_ready = 1;
    }
}

static SlTask* sl_task_ctx_now(void) {
    return sl_task_current ? sl_task_current : &sl_main_task;
}

static void sl_task_state_save(SlTask* t) {
    int d = sl_catch_depth;
    if (d < 0) d = 0;
    if (d > SL_TASK_CATCH_MAX) d = SL_TASK_CATCH_MAX;
    t->catchDepth = d;
    for (int i = 0; i < d; i++) memcpy(&t->catchBuf[i], &sl_catch_buf[i], sizeof(jmp_buf));
    t->exceptionVal = sl_exception_val;
}

static void sl_task_state_load(SlTask* t) {
    int d = t->catchDepth;
    if (d < 0) d = 0;
    if (d > SL_TASK_CATCH_MAX) d = SL_TASK_CATCH_MAX;
    sl_catch_depth = d;
    for (int i = 0; i < d; i++) memcpy(&sl_catch_buf[i], &t->catchBuf[i], sizeof(jmp_buf));
    sl_exception_val = t->exceptionVal;
}

static void sl_task_switch_to(SlTask* target) {
    SlTask* cur = sl_task_ctx_now();
    sl_task_state_save(cur);
    sl_task_state_load(target);
    sl_task_current = (target == &sl_main_task) ? NULL : target;
    SwitchToFiber(target->fiber);
}

static void sl_task_enter(SlTask* target) {
    target->caller = sl_task_ctx_now();
    sl_task_switch_to(target);
}

static void sl_task_leave(SlTask* target) {
    sl_task_switch_to(target);
}

static void sl_task_enqueue(SlTask* t) {
    t->next = NULL;
    if (sl_ready_tail) sl_ready_tail->next = t; else sl_ready_head = t;
    sl_ready_tail = t;
}

static SlTask* sl_task_dequeue(void) {
    SlTask* t = sl_ready_head;
    if (!t) return NULL;
    sl_ready_head = t->next;
    if (!sl_ready_head) sl_ready_tail = NULL;
    t->next = NULL;
    return t;
}

static void CALLBACK sl_task_entry(void* p) {
    SlTask* t = (SlTask*)p;
    sl_task_current = t;
    /* 任务级 handler：未捕获的 throw 让任务 promise 进入 rejected，而不是杀进程。 */
    sl_catch_depth = 0;
    if (setjmp(sl_catch_buf[0]) != 0) {
        SlValue e = sl_str(sl_exception_val ? sl_exception_val : "null");
        sl_catch_depth = 0;
        sl_promise_settle(t->promise, 2, e);
        t->done = 1;
        sl_task_leave(t->caller);
        return;
    }
    sl_catch_depth = 1;
    SlValue r = t->fn(sl_null(), t->args, t->argc);
    sl_catch_depth = 0;
    sl_promise_adopt(t->promise, r);
    t->done = 1;
    sl_task_leave(t->caller);
}

static SlValue sl_async_spawn(SlValue (*fn)(SlValue, SlValue*, int), SlValue* args, int argc) {
    sl_async_ensure();
    SlTask* t = (SlTask*)calloc(1, sizeof(SlTask));
    t->fn = fn;
    t->args = (SlValue*)malloc(sizeof(SlValue) * (size_t)(argc > 0 ? argc : 1));
    for (int i = 0; i < argc; i++) t->args[i] = args[i];
    t->argc = argc;
    t->promise = sl_promise_new_pending();
    t->catchBuf = (jmp_buf*)calloc(SL_TASK_CATCH_MAX, sizeof(jmp_buf));
    t->fiber = CreateFiber(0, sl_task_entry, t);
    SlValue pv = sl_promise_box(t->promise);
    sl_task_enter(t);
    return pv;
}

static void sl_task_resume_job(void* ctx, int index, int state, SlValue v) {
    (void)index;
    SlTask* t = (SlTask*)ctx;
    t->resumeValue = v;
    t->resumeRejected = (state == 2);
    sl_task_enqueue(t);
}

static void sl_task_suspend(SlTask* t) {
    sl_task_leave(t->caller);
}

static void sl_scheduler_run(void) {
    if (!sl_async_ready) return;
    for (;;) {
        SlTask* t = sl_task_dequeue();
        if (!t) break;
        if (t->done) continue;
        sl_task_enter(t);
    }
}

static SlValue sl_await_pending(SlPromise* pr) {
    SlTask* t = sl_task_current;
    if (!t) return sl_null();
    SlPromiseWaiter* w = (SlPromiseWaiter*)calloc(1, sizeof(SlPromiseWaiter));
    w->job = sl_task_resume_job;
    w->jobCtx = t;
    w->index = 0;
    w->next = pr->waiters;
    pr->waiters = w;
    t->resumeValue = sl_null();
    t->resumeRejected = 0;
    sl_task_suspend(t);
    return t->resumeValue;
}

#else /* 非 Windows：不能挂起，退化为同步执行 */

static SlValue sl_async_spawn(SlValue (*fn)(SlValue, SlValue*, int), SlValue* args, int argc) {
    SlValue r = fn(sl_null(), args, argc);
    return sl_promise_resolve(r);
}
static void sl_scheduler_run(void) {}
static SlValue sl_await_pending(SlPromise* pr) { (void)pr; return sl_null(); }

#endif /* _WIN32 */

#endif /* SL_NEED_ASYNC */

/** 拒绝值抛给最近的 catch（与生成代码的 throw 共用 setjmp/longjmp）。 */
static SlValue sl_promise_throw(SlValue v) {
    const char* msg = sl_to_str(v);
    if (sl_catch_depth > 0) {
        sl_exception_val = (char*)(msg ? msg : "null");
        longjmp(sl_catch_buf[sl_catch_depth - 1], 1);
    }
    fprintf(stderr, "Runtime Error: %s\n", msg ? msg : "null");
    exit(1);
    return sl_null();
}

static SlValue sl_await(SlValue p) {
    if (p.type != SL_PROMISE) return p;
    SlPromise* pr = (SlPromise*)p.pval;
    if (!pr) return sl_null();
    if (pr->state == 1) return pr->value;
    if (pr->state == 2) return sl_promise_throw(pr->value);
#ifdef SL_NEED_ASYNC
#ifdef _WIN32
    if (sl_task_current) {
        SlValue v = sl_await_pending(pr);
        if (sl_task_current->resumeRejected) {
            return sl_promise_throw(sl_task_current->resumeValue);
        }
        return v;
    }
#endif
#endif
    fprintf(stderr, "Runtime Error: await on a pending promise is not supported by CLC yet\n");
    exit(1);
    return sl_null();
}

/* ---- all / race：结算同步，但允许输入是 pending 的 promise ---- */

typedef struct {
    SlValue* out;
    int n;
    int remaining;
    int done;
    SlPromise* child;
} SlPromiseAllState;

static void sl_promise_all_job(void* ctx, int index, int state, SlValue v) {
    SlPromiseAllState* s = (SlPromiseAllState*)ctx;
    if (!s || s->done) return;
    if (state == 2) {
        s->done = 1;
        sl_promise_settle(s->child, 2, v);
        return;
    }
    if (index >= 0 && index < s->n) s->out[index] = v;
    if (--s->remaining == 0) {
        s->done = 1;
        sl_promise_settle(s->child, 1, sl_box_arr(sl_arr_from(s->out, s->n)));
    }
}

static SlValue sl_promise_all_vals(SlValue* vals, int n) {
    int count = n > 0 ? n : 0;
    SlPromise* child = sl_promise_new_pending();
    SlValue boxed = sl_promise_box(child);
    if (count == 0) {
        SlValue empty = sl_null();
        sl_promise_settle(child, 1, sl_box_arr(sl_arr_from(&empty, 0)));
        return boxed;
    }
    SlPromiseAllState* s = (SlPromiseAllState*)calloc(1, sizeof(SlPromiseAllState));
    s->out = (SlValue*)malloc(sizeof(SlValue) * (size_t)count);
    s->n = count;
    s->remaining = count;
    s->child = child;
    for (int i = 0; i < count; i++) {
        SlValue v = vals[i];
        if (v.type == SL_PROMISE && v.pval) {
            SlPromise* pi = (SlPromise*)v.pval;
            if (pi->state == 0) {
                SlPromiseWaiter* w = (SlPromiseWaiter*)calloc(1, sizeof(SlPromiseWaiter));
                w->job = sl_promise_all_job;
                w->jobCtx = s;
                w->index = i;
                w->next = pi->waiters;
                pi->waiters = w;
                continue;
            }
            if (pi->state == 2 && !s->done) {
                s->done = 1;
                sl_promise_settle(child, 2, pi->value);
                return boxed;
            }
            s->out[i] = pi->value;
        } else {
            s->out[i] = v;
        }
        s->remaining--;
    }
    if (!s->done && s->remaining == 0) {
        s->done = 1;
        sl_promise_settle(child, 1, sl_box_arr(sl_arr_from(s->out, count)));
    }
    return boxed;
}

static SlValue sl_promise_all_arr(SlArray* arr) {
    int count = arr ? arr->len : 0;
    SlValue stackv[1];
    SlValue* vals = count > 0 ? (SlValue*)malloc(sizeof(SlValue) * (size_t)count) : stackv;
    for (int i = 0; i < count; i++) vals[i] = sl_arr_getval(arr, i);
    SlValue r = sl_promise_all_vals(vals, count);
    if (vals != stackv) free(vals);
    return r;
}

static void sl_promise_race_job(void* ctx, int index, int state, SlValue v) {
    (void)index;
    SlPromise* child = (SlPromise*)ctx;
    if (!child || child->state != 0) return;
    sl_promise_settle(child, state == 2 ? 2 : 1, v);
}

static SlValue sl_promise_race_vals(SlValue* vals, int n) {
    int count = n > 0 ? n : 0;
    SlPromise* child = sl_promise_new_pending();
    SlValue boxed = sl_promise_box(child);
    if (count == 0) {
        sl_promise_settle(child, 1, sl_null());
        return boxed;
    }
    for (int i = 0; i < count; i++) {
        SlValue v = vals[i];
        if (v.type == SL_PROMISE && v.pval) {
            SlPromise* pi = (SlPromise*)v.pval;
            if (pi->state == 0) {
                SlPromiseWaiter* w = (SlPromiseWaiter*)calloc(1, sizeof(SlPromiseWaiter));
                w->job = sl_promise_race_job;
                w->jobCtx = (void*)child;
                w->index = i;
                w->next = pi->waiters;
                pi->waiters = w;
                continue;
            }
            sl_promise_settle(child, pi->state, pi->value);
            return boxed;
        }
        sl_promise_settle(child, 1, v);
        return boxed;
    }
    return boxed;
}

static SlValue sl_promise_race_arr(SlArray* arr) {
    int count = arr ? arr->len : 0;
    SlValue stackv[1];
    SlValue* vals = count > 0 ? (SlValue*)malloc(sizeof(SlValue) * (size_t)count) : stackv;
    for (int i = 0; i < count; i++) vals[i] = sl_arr_getval(arr, i);
    SlValue r = sl_promise_race_vals(vals, count);
    if (vals != stackv) free(vals);
    return r;
}

static SlValue sl_v_mapSet(SlValue m, SlValue k, SlValue v) {
    if (m.type == SL_MAP && m.mval && k.type == SL_STR && k.sval) {
        sl_map_set(m.mval, k.sval, v);
    }
    return m;
}

static SlValue sl_v_mapGet(SlValue m, SlValue k) {
    if (m.type == SL_MAP && m.mval && k.type == SL_STR && k.sval) {
        return sl_map_get(m.mval, k.sval, sl_null());
    }
    return sl_null();
}

static SlValue sl_v_mapHas(SlValue m, SlValue k) {
    if (m.type == SL_MAP && m.mval && k.type == SL_STR && k.sval) {
        return sl_bool(sl_map_has(m.mval, k.sval));
    }
    return sl_bool(0);
}

/** 整数字面量形式的字符串（`"1"`、`"-3"`）——用于把 map 的数字键还原。 */
static int sl_is_int_literal(const char* s) {
    if (!s || !*s) return 0;
    const char* p = s;
    if (*p == '-') p++;
    if (!*p) return 0;
    if (*p == '0' && p[1] != '\0') return 0; /* 前导零保留为字符串（"01"） */
    while (*p) { if (*p < '0' || *p > '9') return 0; p++; }
    return 1;
}

/**
 * 对象字面量方法闭包里"被赋值的捕获量"的初值：
 * 空数组给一份**新数组**（每次调用重新开始，VM 里 `order = newOrder` 不写穿），
 * 其余（非空数组/映射/标量）保持引用（堆的 `heap` 这类跨方法状态仍要共享）。
 */
static SlValue sl_v_shadow_init(SlValue v) {
    if (v.type == SL_ARR && v.aval && v.aval->len == 0) return sl_box_arr(sl_arr_new(4));
    return v;
}

static SlValue sl_v_mapKeys(SlValue m) {
    if (m.type == SL_MAP && m.mval) {
        SlArray* raw = sl_map_keys(m.mval);
        /* 与 VM 一致：数字键返回数字（解释器返回字符串，VM 是场景 EXPECT 的基准）。 */
        SlArray* out = sl_arr_new(raw->len > 0 ? raw->len : 1);
        for (int i = 0; i < raw->len; i++) {
            SlValue k = sl_arr_getval(raw, i);
            if (k.type == SL_STR && sl_is_int_literal(k.sval)) sl_arr_push(out, sl_int(atoll(k.sval)));
            else sl_arr_push(out, k);
        }
        return sl_box_arr(out);
    }
    return sl_box_arr(sl_arr_new(1));
}

static SlValue sl_v_mapValues(SlValue m) {
    if (m.type == SL_MAP && m.mval) return sl_box_arr(sl_map_values(m.mval));
    return sl_box_arr(sl_arr_new(1));
}

static SlValue sl_v_mapSize(SlValue m) {
    if (m.type == SL_MAP && m.mval) return sl_int(sl_map_size(m.mval));
    return sl_int(0);
}

/**
 * `slice(arr start end)` 的 SlValue 版：`end` 为 `SL_NULL` 时表示省略（切到末尾）。
 * 非数组输入返回空数组，避免对 NULL 解引用（`sl_arr_slice` 会直接读 `a->len`）。
 */
static SlValue sl_v_arr_slice(SlValue arr, SlValue start, SlValue end) {
    if (arr.type != SL_ARR || !arr.aval) return sl_box_arr(sl_arr_new(1));
    long long e = (end.type == SL_NULL) ? SL_ARG_OMIT : sl_to_int(end);
    return sl_box_arr(sl_arr_slice(arr.aval, sl_to_int(start), e));
}

/** `min(a b)` / `max(a b)` 的 SlValue 版（按数值比较）。 */
static SlValue sl_v_min(SlValue a, SlValue b) { return sl_int(sl_min(sl_to_int(a), sl_to_int(b))); }
static SlValue sl_v_max(SlValue a, SlValue b) { return sl_int(sl_max(sl_to_int(a), sl_to_int(b))); }

/** `filter(arr fn)` 的 SlValue 版：谓词是统一签名闭包（`sl_v_call_value`）。 */
static SlValue sl_v_filter(SlValue arr, SlValue fn) {
    if (arr.type != SL_ARR || !arr.aval) return sl_box_arr(sl_arr_new(1));
    SlArray* r = sl_arr_new(arr.aval->len > 0 ? arr.aval->len : 1);
    for (int i = 0; i < arr.aval->len; i++) {
        SlValue el = sl_arr_getval(arr.aval, i);
        if (sl_to_bool(sl_v_call_value(fn, 1, el))) {
            SlValue cv = el;
            if (cv.type == SL_STR && cv.sval) cv.sval = strdup(cv.sval);
            sl_arr_push(r, cv);
        }
    }
    return sl_box_arr(r);
}

/** `indexOf(s v)`：字符串按子串、数组按值比较。 */
static SlValue sl_v_indexOf(SlValue a, SlValue v) {
    if (a.type == SL_STR && a.sval) return sl_int(sl_str_indexOf(a.sval, sl_to_str(v)));
    if (a.type == SL_ARR && a.aval) return sl_int(sl_arr_indexOf_val(a.aval, v));
    return sl_int(-1);
}

/** `concat(a b)`：两个数组拼接；其余交给 `+`（字符串连接）。 */
static SlValue sl_v_concat(SlValue a, SlValue b) {
    if (a.type == SL_ARR && a.aval && b.type == SL_ARR && b.aval) return sl_box_arr(sl_arr_concat(a.aval, b.aval));
    return sl_v_add(a, b);
}

/** `merge(a b)`：浅合并两个 map（b 覆盖 a）。 */
static SlValue sl_v_merge(SlValue a, SlValue b) {
    if (a.type == SL_MAP && a.mval && b.type == SL_MAP && b.mval) return sl_box_map(sl_map_merge_new(a.mval, b.mval));
    return a;
}

/** `jsonStringify(v)`：数组/map 走 JSON，其余是 "null"。 */
static SlValue sl_v_jsonStringify(SlValue v) {
    SlValue r;
    r.type = SL_STR;
    if (v.type == SL_ARR && v.aval) r.sval = sl_json_stringify_arr(v.aval);
    else if (v.type == SL_MAP && v.mval) r.sval = sl_json_stringify(v.mval);
    else r.sval = strdup("null");
    return r;
}

/** `map(arr fn)` 的 SlValue 版（数组映射；谓词是统一签名闭包）。 */
static SlValue sl_v_map_arr(SlValue arr, SlValue fn) {
    if (arr.type != SL_ARR || !arr.aval) return sl_box_arr(sl_arr_new(1));
    SlArray* r = sl_arr_new(arr.aval->len > 0 ? arr.aval->len : 1);
    for (int i = 0; i < arr.aval->len; i++) {
        SlValue ov = sl_v_call_value(fn, 1, sl_arr_getval(arr.aval, i));
        if (ov.type == SL_STR && ov.sval) ov.sval = strdup(ov.sval);
        sl_arr_push(r, ov);
    }
    return sl_box_arr(r);
}

/** `reverse(arr)`：SlValue 版（非数组返回空数组）。 */
static SlValue sl_v_reverse(SlValue a) {
    if (a.type == SL_ARR && a.aval) return sl_box_arr(sl_arr_reverse(a.aval));
    return sl_box_arr(sl_arr_new(1));
}

/** `jsonParse(s)`：解析成 map（失败时给空 map，避免调用点判空）。 */
static SlValue sl_v_jsonParse(SlValue s) {
    if (s.type == SL_STR && s.sval) {
        SlMap* m = sl_json_parse(s.sval);
        if (m) return sl_box_map(m);
    }
    return sl_box_map(sl_map_new(4));
}

/** `sort(arr)` / `pop(arr)` / `shift(arr)` / `entries(map)` 的 SlValue 版。 */

/**
 * VM 兼容的元素比较器（`src/runtime/vm/builtins/collection.js` 的 `cmp`）：
 * 数字按数值、字符串按字典序、**数组按元素逐项递归**、其余按字符串形式比较。
 * 旧的 `sl_arr_cmp` 对数组元素退化成指针比较，`[[1 2] [2 3]]` 的顺序随机。
 */
static int sl_sort_cmp_val(SlValue a, SlValue b) {
    if (a.type == b.type) {
        if (a.type == SL_STR) return strcmp(a.sval ? a.sval : "", b.sval ? b.sval : "");
        if (a.type == SL_ARR && a.aval && b.aval) {
            int n = a.aval->len < b.aval->len ? a.aval->len : b.aval->len;
            for (int i = 0; i < n; i++) {
                int d = sl_sort_cmp_val(sl_arr_getval(a.aval, i), sl_arr_getval(b.aval, i));
                if (d != 0) return d;
            }
            return a.aval->len - b.aval->len;
        }
        if (a.type == SL_MAP || a.type == SL_NULL) return 0;
        if (a.type == SL_DBL) return (a.dval > b.dval) - (a.dval < b.dval);
        {
            long long ia = sl_to_int(a), ib = sl_to_int(b);
            return (ia > ib) - (ia < ib);
        }
    }
    {
        int aNum = (a.type == SL_INT || a.type == SL_DBL || a.type == SL_BOOL);
        int bNum = (b.type == SL_INT || b.type == SL_DBL || b.type == SL_BOOL);
        if (aNum && bNum) {
            double x = sl_to_dbl(a), y = sl_to_dbl(b);
            return (x > y) - (x < y);
        }
    }
    {
        char* sa = sl_val_to_str_owned(a);
        char* sb = sl_val_to_str_owned(b);
        int d = strcmp(sa, sb);
        free(sa); free(sb);
        return d;
    }
}

static SlValue sl_v_sort(SlValue a) {
    if (a.type == SL_ARR && a.aval) {
        int n = a.aval->len;
        SlValue* buf = (SlValue*)malloc(sizeof(SlValue) * (n > 0 ? n : 1));
        for (int i = 0; i < n; i++) buf[i] = sl_arr_getval(a.aval, i);
        /* 稳定插入排序（与 JS Array.prototype.sort 的稳定性一致）。 */
        for (int i = 1; i < n; i++) {
            SlValue key = buf[i];
            int j = i - 1;
            while (j >= 0 && sl_sort_cmp_val(buf[j], key) > 0) { buf[j + 1] = buf[j]; j--; }
            buf[j + 1] = key;
        }
        SlValue out = sl_null();
        SlArray* outArr = sl_arr_new(n > 0 ? n : 1);
        for (int i = 0; i < n; i++) sl_arr_push(outArr, buf[i]);
        free(buf);
        out = sl_box_arr(outArr);
        return out;
    }
    return sl_box_arr(sl_arr_new(1));
}
static SlValue sl_v_pop(SlValue a) {
    if (a.type == SL_ARR && a.aval) {
        SlArray* arr = a.aval;
        if (arr->len <= 0) return sl_null();
        SlValue v = sl_arr_getval(arr, arr->len - 1);
        arr->len--;
        return v;
    }
    return sl_null();
}
static SlValue sl_v_shift(SlValue a) {
    if (a.type == SL_ARR && a.aval) {
        SlArray* arr = a.aval;
        if (arr->len <= 0) return sl_null();
        SlValue v = sl_arr_getval(arr, 0);
        (void)sl_arr_shift(arr);
        return v;
    }
    return sl_null();
}
static SlValue sl_v_entries(SlValue m) {
    if (m.type == SL_MAP && m.mval) return sl_box_arr(sl_map_entries(m.mval));
    return sl_box_arr(sl_arr_new(1));
}

static SlValue sl_v_setAdd(SlValue s, SlValue v) {
    if (s.type == SL_PTR && s.pval) sl_set_add((SlSet*)s.pval, v);
    return s;
}

static SlValue sl_v_setHas(SlValue s, SlValue v) {
    if (s.type == SL_PTR && s.pval) return sl_bool(sl_set_has((SlSet*)s.pval, v));
    return sl_bool(0);
}

/**
 * `setDelete(s, k)` 的装箱版本。
 *
 * 只有类型化的 `sl_set_delete`，**装箱侧一直没有对应物** —— 于是
 * `clc.seed` 里那条 `setDelete` 降级一加上，生成的 C 就找不到 `sl_v_setDelete`。
 */
static SlValue sl_v_setDelete(SlValue s, SlValue v) {
    if (s.type == SL_PTR && s.pval) sl_set_delete((SlSet*)s.pval, v);
    return s;
}

static SlValue sl_v_setSize(SlValue s) {
    if (s.type == SL_PTR && s.pval) return sl_int(sl_set_size((SlSet*)s.pval));
    return sl_int(0);
}

static SlValue sl_v_setToArray(SlValue s) {
    if (s.type == SL_PTR && s.pval) return sl_box_arr(sl_set_toArray((SlSet*)s.pval));
    return sl_box_arr(sl_arr_new(1));
}

static SlValue sl_v_charAt(SlValue s, SlValue idx) {
    if (s.type == SL_STR && s.sval) return sl_str(sl_str_charAt_strict(s.sval, sl_to_int(idx)));
    return sl_str("");
}

static SlValue sl_v_substring(SlValue s, SlValue start, SlValue end) {
    if (s.type == SL_STR && s.sval) return sl_str(sl_str_substring(s.sval, sl_to_int(start), sl_to_int(end)));
    return sl_str("");
}

static SlValue sl_v_includes(SlValue a, SlValue b) {
    if (a.type == SL_STR && a.sval && b.type == SL_STR && b.sval) {
        return sl_bool(strstr(a.sval, b.sval) != NULL ? 1 : 0);
    }
    if (a.type == SL_ARR && a.aval) {
        for (int i = 0; i < a.aval->len; i++) {
            SlValue v = sl_arr_getval(a.aval, i);
            if (sl_to_bool(sl_v_eq(v, b))) return sl_bool(1);
        }
    }
    return sl_bool(0);
}

static SlValue sl_v_codePointAt(SlValue s, SlValue idx) {
    if (s.type == SL_STR && s.sval) return sl_int(sl_codePointAt(s.sval, sl_to_int(idx)));
    return sl_int(-1);
}

static SlValue sl_v_readFile(SlValue path) {
    if (path.type == SL_STR && path.sval) return sl_str(sl_readFile(path.sval));
    return sl_str("");
}

/* CLC lowers the SeedLang builtin `fileExists(p)` to `sl_v_fileExists(p)`. The C-level
   sl_fileExists() helper already existed but had no SlValue wrapper, so a CLC-compiled
   program could not test for a file's existence. Needed by the compile-time import
   inliner (selfhost/clc/clc_cli_full.seed) to report a clear error instead of reading
   a missing module as an empty string. */
static SlValue sl_v_fileExists(SlValue path) {
    if (path.type == SL_STR && path.sval) return sl_bool(sl_fileExists(path.sval));
    return sl_bool(0);
}

/* Bootstrap shim. The *checked-in* clc_cli.exe was built from a seed whose builtin table
   predates `fileExists`, so it emits a bare `fileExists(...)` call; path B's frozen
   selfhost/clc/clc.seed has the same gap. This alias lets those older compilers link a
   seed that uses fileExists, so stage0 can be rebuilt in a single pass. Newly built
   compilers emit sl_v_fileExists(...) instead, which is why both names exist. */
static SlValue fileExists(SlValue path) { return sl_v_fileExists(path); }

/* CLC lowers the SeedLang builtin `exit(n)` to `sl_exit(n)`, so this runtime must provide it.
   It was missing entirely: any CLC-compiled program that used exit() produced C that failed to
   link ("undefined symbol 'sl_exit'"), which silently broke the self-host bootstrap because
   selfhost/clc/clc_cli.seed and clc_cli_full.seed both call exit(1) on their error paths.
   Returns long long so the call stays usable in expression position. */
static long long sl_exit(long long code) {
    fflush(stdout);
    fflush(stderr);
    exit((int)code);
    return 0; /* unreachable; keeps the expression form well-typed */
}

static SlValue sl_v_writeFile(SlValue path, SlValue content) {
    if (path.type == SL_STR && path.sval && content.type == SL_STR && content.sval) {
        return sl_int(sl_writeFile(path.sval, content.sval));
    }
    return sl_int(0);
}

static SlValue sl_v_join(SlValue arr, SlValue sep) {
    if (arr.type == SL_ARR && arr.aval && sep.type == SL_STR && sep.sval) {
        return sl_str(sl_arr_join(arr.aval, sep.sval));
    }
    return sl_str("");
}

static SlValue sl_v_split(SlValue s, SlValue sep) {
    if (s.type == SL_STR && s.sval && sep.type == SL_STR && sep.sval) {
        return sl_box_arr(sl_str_split(s.sval, sep.sval));
    }
    return sl_box_arr(sl_arr_new(1));
}

static SlValue sl_v_args(int argc, char** argv) {
    return sl_box_arr(sl_args(argc, argv));
}

static SlValue sl_v_map_new() {
    return sl_box_map(sl_map_new(8));
}

static SlValue sl_v_set_new() {
    SlSet* s = sl_set_new();
    SlValue v; v.type = SL_PTR; v.pval = s; return v;
}

static SlValue sl_v_arr_new() {
    return sl_box_arr(sl_arr_new(4));
}

static SlValue sl_v_arr_new_i64(int initial_cap) {
    return sl_box_arr(sl_arr_new_i64(initial_cap));
}

static SlValue sl_v_arr_new_i32(int initial_cap) {
    return sl_box_arr(sl_arr_new_i32(initial_cap));
}

static SlValue sl_v_upper(SlValue s) {
    if (s.type == SL_STR && s.sval) return sl_str(sl_str_upper(s.sval));
    return sl_str("");
}

static SlValue sl_v_lower(SlValue s) {
    if (s.type == SL_STR && s.sval) return sl_str(sl_str_lower(s.sval));
    return sl_str("");
}

static SlValue sl_v_trim(SlValue s) {
    if (s.type == SL_STR && s.sval) return sl_str(sl_str_trim(s.sval));
    return sl_str("");
}

static SlValue sl_v_replace(SlValue s, SlValue o, SlValue r) {
    return sl_str(sl_str_replace(sl_to_str(s), sl_to_str(o), sl_to_str(r)));
}

static SlValue sl_v_toString(SlValue v) {
    char buf[64];
    if (v.type == SL_NULL) return sl_str("null");
    if (v.type == SL_BOOL) return sl_str(v.ival ? "true" : "false");
    if (v.type == SL_INT) { snprintf(buf, sizeof(buf), "%lld", v.ival); return sl_str(strdup(buf)); }
    if (v.type == SL_DBL) { sl_format_number(buf, sizeof(buf), v.dval); return sl_str(strdup(buf)); }
    if (v.type == SL_STR) return sl_str(strdup(v.sval));
    return sl_str("(value)");
}

/* ============================================================
 * 协程（`coro` / `yield`）
 *
 * 用 **Windows Fiber** 提供栈式协程：`yield` 只是切回调用者 fiber，
 * 恢复时从 yield 的下一行继续 —— 生成的 C 不需要状态机。
 * 只有程序里出现 `coro` 时才会定义 `SL_NEED_CORO` 并启用本段。
 *
 * 语义与解释器/VM 对齐（tests/features/test-coroutine.js）：
 *   c = f()                 → 新协程处于 suspended
 *   coroutine.resume(c)     → 跑到下一个 yield，返回 yield 的值
 *   coroutine.done(c)       → 身体执行完后为 true
 *   coroutine.status(c)     → "suspended" / "running" / "done"
 * ============================================================ */
#ifdef SL_NEED_CORO

typedef struct SlCoro {
    void* fiber;
    void* caller;
    SlValue yielded;
    SlValue ret;
    SlValue (*fn)(SlValue, SlValue*, int);
    SlValue* args;
    int argc;
    int done;
    int started;
    int running;
} SlCoro;

static SlCoro* sl_coro_current = NULL;

#ifdef _WIN32
/** 主线程必须先 `ConvertThreadToFiber` 才能被协程切回（否则 GetCurrentFiber 无效）。 */
static void* sl_coro_thread_fiber = NULL;
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#ifdef min
#undef min
#endif
#ifdef max
#undef max
#endif

static void CALLBACK sl_coro_entry(void* p) {
    SlCoro* c = (SlCoro*)p;
    sl_coro_current = c;
    c->ret = c->fn(sl_null(), c->args, c->argc);
    c->done = 1;
    sl_coro_current = NULL;
    SwitchToFiber(c->caller);
}

static SlValue sl_coro_make(SlValue (*fn)(SlValue, SlValue*, int), SlValue* args, int argc) {
    SlCoro* c = (SlCoro*)calloc(1, sizeof(SlCoro));
    c->fn = fn;
    c->args = (SlValue*)malloc(sizeof(SlValue) * (size_t)(argc > 0 ? argc : 1));
    for (int i = 0; i < argc; i++) c->args[i] = args[i];
    c->argc = argc;
    c->yielded = sl_null();
    c->ret = sl_null();
    c->fiber = CreateFiber(0, sl_coro_entry, c);
    return sl_ptr(c);
}

static SlValue sl_coro_resume(SlValue cv) {
    if (cv.type != SL_PTR || !cv.pval) return sl_null();
    SlCoro* c = (SlCoro*)cv.pval;
    if (c->done) return sl_null();
    if (!sl_coro_thread_fiber) sl_coro_thread_fiber = ConvertThreadToFiber(NULL);
    c->caller = GetCurrentFiber();
    c->running = 1;
    c->started = 1;
    SwitchToFiber(c->fiber);
    c->running = 0;
    return c->done ? c->ret : c->yielded;
}

static void sl_coro_yield(SlValue v) {
    SlCoro* c = sl_coro_current;
    if (!c) return;
    c->yielded = v;
    SwitchToFiber(c->caller);
}

static SlValue sl_coro_done(SlValue cv) {
    if (cv.type != SL_PTR || !cv.pval) return sl_bool(1);
    return sl_bool(((SlCoro*)cv.pval)->done ? 1 : 0);
}

static SlValue sl_coro_running(SlValue cv) {
    if (cv.type != SL_PTR || !cv.pval) return sl_bool(0);
    return sl_bool(((SlCoro*)cv.pval)->running ? 1 : 0);
}

/* 返回自有内存：调用点把 `coro.status` 当临时 char* 释放（同 sl_type）。 */
static char* sl_coro_status(SlValue cv) {
    if (cv.type != SL_PTR || !cv.pval) return strdup("invalid");
    SlCoro* c = (SlCoro*)cv.pval;
    if (c->done) return strdup("done");
    if (c->running) return strdup("running");
    return strdup("suspended");
}

#else
/* 非 Windows 平台没有独立栈可用：明确报错，不静默给错值。 */
static SlValue sl_coro_make(SlValue (*fn)(SlValue, SlValue*, int), SlValue* args, int argc) {
    (void)fn; (void)args; (void)argc;
    fprintf(stderr, "coro: 当前平台不支持协程（需要 Windows fibers）\n");
    exit(1);
}
static SlValue sl_coro_resume(SlValue cv) { (void)cv; return sl_null(); }
static void sl_coro_yield(SlValue v) { (void)v; }
static SlValue sl_coro_done(SlValue cv) { (void)cv; return sl_bool(1); }
static SlValue sl_coro_running(SlValue cv) { (void)cv; return sl_bool(0); }
static char* sl_coro_status(SlValue cv) { (void)cv; return strdup("invalid"); }
#endif

#endif /* SL_NEED_CORO */

/* `[x] * N`（数组字面量重复，Python 语义）的运行时支撑。
   语言原先没有这个运算，而"预分配 N 个元素"是最自然的写法 —— 写场景第一行
   就会撞上（`POSTX = [0.0] * 4`）。依赖 sl_arr_set_int/set_dbl 已定义，
   所以必须放在文件末尾。 */
static inline SlArray* sl_arr_repeat_i64(long long v, long long n) {
    SlArray* a;
    if (n < 0) n = 0;
    if (n > 1048576) n = 1048576;
    a = sl_arr_new((int)n);
    for (long long i = 0; i < n; i++) sl_arr_set_int(a, (int)i, v);
    return a;
}
static inline SlArray* sl_arr_repeat_f64(double v, long long n) {
    SlArray* a;
    if (n < 0) n = 0;
    if (n > 1048576) n = 1048576;
    a = sl_arr_new((int)n);
    for (long long i = 0; i < n; i++) sl_arr_set_dbl(a, (int)i, v);
    return a;
}

/* ---- 二进制文件 <-> 0..255 整数数组（examples/seed_pptx 需要） ----
   注意：必须放在本文件**末尾** —— 依赖 sl_arr_getval/sl_arr_push_int 已定义，
   否则会变成隐式声明，clc 的编译开关会直接判失败。 */
static inline long long sl_writeFileBytes(const char* path, SlArray* arr) {
    FILE* f;
    int n, i;
    if (!path || !arr) return 0;
    f = fopen(path, "wb");
    if (!f) return 0;
    n = arr->len;
    for (i = 0; i < n; i++) {
        unsigned char c = (unsigned char)(sl_arr_getval(arr, i).ival & 0xFF);
        fwrite(&c, 1, 1, f);
    }
    fclose(f);
    return (long long)n;
}
static inline SlArray* sl_readFileBytes(const char* path) {
    FILE* f;
    SlArray* a = sl_arr_new(0);
    int c;
    if (!path) return a;
    f = fopen(path, "rb");
    if (!f) return a;
    for (;;) {
        c = fgetc(f);
        if (c == EOF) break;
        sl_arr_push_int(a, (long long)c);
    }
    fclose(f);
    return a;
}

#endif
