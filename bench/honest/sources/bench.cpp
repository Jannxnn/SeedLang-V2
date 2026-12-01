// 诚实版基准的 C++ 参考实现：规模由 BENCH_N 在运行期给出。
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cmath>
#include <vector>
#include <string>

static long long envll(long long dflt) {
    const char *v = getenv("BENCH_N");
    long long n = v ? atoll(v) : 0;
    return n > 0 ? n : dflt;
}

// 单进程内重复次数（默认 1）：与 C 版一致，用于摊薄进程启动抖动。
static long long envreps() {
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
        std::vector<long long> arr;
        arr.reserve((size_t)n);
        for (long long i = 0; i < n; i++) arr.push_back(i);
        printf("%lld\n", (long long)arr.size());
    } else if (strcmp(test, "nested") == 0) {
        long long n = envll(500), total = 0;
        for (long long i = 0; i < n; i++)
            for (long long j = 0; j < n; j++)
                total ^= i * j;
        printf("%lld\n", total);
    } else if (strcmp(test, "string") == 0) {
        long long n = envll(100000);
        std::string s;
        s.reserve((size_t)n + 1);
        for (long long i = 0; i < n; i++) s += 'a';
        printf("%lld\n", (long long)s.size());
    } else if (strcmp(test, "math") == 0) {
        long long n = envll(1000000);
        double total = 0.0;
        for (long long i = 0; i < n; i++) total += std::sqrt((double)(i + 1));
        printf("%.0f\n", total);
    }
    return 0;
}
