/**
 * 诚实版基准的 C 参考实现。
 * 规模从环境变量 BENCH_N 读取（运行期值，编译器无法常量折叠）。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

static long long envll(long long dflt) {
    const char *v = getenv("BENCH_N");
    long long n = v ? atoll(v) : 0;
    return n > 0 ? n : dflt;
}

/**
 * 单进程内重复次数（默认 1）。
 *
 * 为什么需要：fib 这类极短基准，一次进程只有几百 ms 计算，而 Windows 上
 * 进程启动 ~50ms 且抖动 ±8%，比值会随机落在 0.93~1.12 之间。
 * 让同一进程重复干 K 遍，启动只付一次，抖动被摊薄到 1/K 量级。
 * 四个语言实现使用同一环境变量、同一累加方式，工作量严格一致。
 */
static long long envreps(void) {
    const char *v = getenv("BENCH_REPS");
    long long n = v ? atoll(v) : 0;
    return n > 0 ? n : 1;
}

static long long fib(long long n) {
    if (n <= 1) return n;
    return fib(n - 1) + fib(n - 2);
}

int main(int argc, char *argv[]) {
    if (argc < 2) { fprintf(stderr, "Usage: bench <test>\n"); return 1; }
    const char *test = argv[1];

    if (strcmp(test, "fib") == 0) {
        long long n = envll(42), reps = envreps(), acc = 0;
        for (long long r = 0; r < reps; r++) acc += fib(n);
        printf("%lld\n", acc);
    } else if (strcmp(test, "loop") == 0) {
        long long n = envll(100000000), total = 0;
        for (long long i = 0; i < n; i++) total ^= (i + 1);
        printf("%lld\n", total);
    } else if (strcmp(test, "array") == 0) {
        long long n = envll(1000000);
        long long *arr = (long long *)malloc((size_t)n * sizeof(long long));
        for (long long i = 0; i < n; i++) arr[i] = i;
        printf("%lld\n", n);
        free(arr);
    } else if (strcmp(test, "nested") == 0) {
        long long n = envll(500), total = 0;
        for (long long i = 0; i < n; i++)
            for (long long j = 0; j < n; j++)
                total ^= i * j;
        printf("%lld\n", total);
    } else if (strcmp(test, "string") == 0) {
        long long n = envll(100000);
        char *s = (char *)malloc((size_t)n + 1);
        long long len = 0;
        for (long long i = 0; i < n; i++) { s[len++] = 'a'; s[len] = '\0'; }
        printf("%lld\n", len);
        free(s);
    } else if (strcmp(test, "math") == 0) {
        long long n = envll(1000000);
        double total = 0.0;
        for (long long i = 0; i < n; i++) total += sqrt((double)(i + 1));
        printf("%.0f\n", total);
    }
    return 0;
}
