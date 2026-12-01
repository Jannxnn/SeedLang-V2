/* tools/clc/cn_io.h — CLC 原生文件输出辅助。
 *
 * 只负责「把一段字节写入文件」，不涉及 D3D12 / COM，也不参与语言语义。
 *
 * 为什么参数不用 const：
 *   generated C 已经包含 <stdio.h> / <windows.h>，Seed 侧无法表达 `const char*`、
 *   `FILE*`、`DWORD` 等类型；直接声明 fopen/WriteFile 会与系统头冲突。
 *   这里刻意把签名写成 `(void *, void *, uint32_t)`，与 Seed 的
 *   `fn sl_cn_write_file(path: *void data: *void bytes: u32): i64` 逐字一致。
 */
#ifndef SL_CN_IO_H
#define SL_CN_IO_H

#include <stdint.h>
#include <stdio.h>
#include <string.h>

static long long sl_cn_write_file(void *path, void *data, uint32_t bytes) {
  FILE *f = fopen((const char *)path, "wb");
  size_t n;
  if (!f) return 0;
  n = fwrite(data, 1, (size_t)bytes, f);
  fclose(f);
  return (long long)n;
}

/* 关闭 stdout 缓冲，便于崩溃定位时看到最后一条输出。 */
static void sl_cn_unbuffer(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
}

/* 字符串长度；与 Seed 的 `fn sl_cn_strlen(s: *void): i64` 逐字对应。 */
static long long sl_cn_strlen(void *s) {
  return (long long)strlen((const char *)s);
}

/* 对一段 f32 数组按位模式求和（用于 Seed/C 侧矩阵位级对拍）。
 * 用 memcpy 取位，避开 float* 写 / uint32_t* 读的严格别名 UB。 */
static long long sl_cn_f32_bits_sum(void *p, int32_t n) {
  unsigned long long s = 0;
  int32_t i;
  for (i = 0; i < n; i++) {
    uint32_t b;
    memcpy(&b, (const char *)p + (size_t)i * 4, 4);
    s += (unsigned long long)b;
  }
  return (long long)s;
}

#endif
