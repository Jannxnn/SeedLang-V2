/* AVX-512 降频压力测试（多线程版）。
 * 用法: stress.exe <秒数> <线程数>
 * 输出: "<elapsed> <该窗口所有线程完成的轮数总和>" —— 吞吐掉即降频/功耗墙。 */
#include <stdio.h>
#include <stdlib.h>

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

#define N 8192
#define MAXT 32

static float A[MAXT][N], B[MAXT][N], C[MAXT][N], D[MAXT][N];
static volatile long long g_rounds[MAXT];
static volatile int g_stop = 0;

static void run_worker(int id) {
    float *a = A[id], *b = B[id], *c = C[id], *d = D[id];
    long long r = 0;
    int i, k;
    for (i = 0; i < N; i++) {
        a[i] = (float)((i + id) & 1023) * 0.5f;
        b[i] = (float)((i * 7 + id) & 511) * 0.25f;
        c[i] = 1.0f;
        d[i] = 0.5f;
    }
    while (!g_stop) {
        for (k = 0; k < 50; k++) {
            for (i = 0; i < N; i++) {
                c[i] = c[i] * 1.0000001f + a[i] * b[i];
                d[i] = d[i] * 0.9999999f - a[i] * 0.5f;
            }
        }
        r++;
        g_rounds[id] = r;
    }
}

#ifdef _WIN32
static DWORD WINAPI worker(LPVOID p) {
    run_worker((int)(intptr_t)p);
    return 0;
}
#endif

int main(int argc, char **argv) {
    double seconds = (argc > 1) ? atof(argv[1]) : 60.0;
    int nthreads = (argc > 2) ? atoi(argv[2]) : 1;
    int i, t;
    double start, now, last;
    long long prev = 0;
    double sink = 0.0;

    if (nthreads < 1) nthreads = 1;
    if (nthreads > MAXT) nthreads = MAXT;

#ifdef _WIN32
    {
        HANDLE h[MAXT];
        for (t = 0; t < nthreads; t++)
            h[t] = CreateThread(NULL, 0, worker, (LPVOID)(intptr_t)t, 0, NULL);
        start = now_s();
        last = 0.0;
        for (;;) {
            Sleep(2000);
            now = now_s() - start;
            long long tot = 0;
            for (t = 0; t < nthreads; t++) tot += g_rounds[t];
            printf("%.2f %lld\n", now, tot - prev);
            fflush(stdout);
            prev = tot;
            if (now >= seconds) break;
        }
        g_stop = 1;
        WaitForMultipleObjects(nthreads, h, TRUE, 10000);
    }
#else
    start = now_s();
    last = 0.0;
    (void)last; (void)prev; (void)i;
    run_worker(0);
    now = now_s() - start;
    printf("%.2f %lld\n", now, g_rounds[0]);
#endif

    for (t = 0; t < nthreads; t++)
        for (i = 0; i < N; i++) sink += (double)C[t][i] + (double)D[t][i];
    fprintf(stderr, "sink %.6f\n", sink);
    return 0;
}
