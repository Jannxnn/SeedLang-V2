/* AVX-512 降频压力测试：计算密集型，全程 512-bit FMA，每 2 秒输出一次吞吐窗口。
 * 用法: stress.exe <秒数>
 * 输出: "<elapsed> <该窗口完成的轮数>"  —— 轮数/秒即吞吐，掉频则吞吐下降。 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <windows.h>
static double now_s(void) {
    static LARGE_INTEGER f = {0};
    LARGE_INTEGER c;
    if (f.QuadPart == 0) QueryPerformanceFrequency(&f);
    QueryPerformanceCounter(&c);
    return (double)c.QuadPart / (double)f.QuadPart;
}
#else
#include <time.h>
static double now_s(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}
#endif

/* 4 个 32KB 数组 = 128KB，留在 L2 内，瓶颈是 FMA 吞吐而非内存带宽。 */
#define N 8192

static float a[N], b[N], c[N], d[N];

int main(int argc, char **argv) {
    double seconds = (argc > 1) ? atof(argv[1]) : 60.0;
    int i, r;
    double start, t, last;
    long win = 0;
    double sink = 0.0;

    for (i = 0; i < N; i++) {
        a[i] = (float)(i & 1023) * 0.5f;
        b[i] = (float)((i * 7) & 511) * 0.25f;
        c[i] = 1.0f;
        d[i] = 0.5f;
    }

    start = now_s();
    last = 0.0;
    for (;;) {
        for (r = 0; r < 200; r++) {
            for (i = 0; i < N; i++) {
                c[i] = c[i] * 1.0000001f + a[i] * b[i];
                d[i] = d[i] * 0.9999999f - a[i] * 0.5f;
            }
        }
        win++;
        t = now_s() - start;
        if (t - last >= 2.0) {
            printf("%.2f %ld\n", t, win);
            fflush(stdout);
            win = 0;
            last = t;
        }
        if (t >= seconds) break;
    }

    for (i = 0; i < N; i++) sink += (double)c[i] + (double)d[i];
    fprintf(stderr, "sink %.6f\n", sink);
    return 0;
}
