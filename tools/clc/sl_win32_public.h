/*
 * Public hooks for CLC Win32 GUI (link with sl_win32_rt.c).
 * Compile with -I path/to/tools/clc to include this header from hand-built C.
 *
 * sl_win32_pixel_buffer: BGRA top-down DIB (same layout as StretchDIBits BI_RGB 32bpp).
 * sl_win32_present: schedules WM_PAINT after you change pixels.
 * sl_win32_poll_events: non-blocking PeekMessage pump; returns 1 to continue, 0 after WM_QUIT / close.
 * sl_win32_hwnd: HWND as void* for SetWindowTextW / overlays (NULL before window exists).
 */
#ifndef SL_WIN32_PUBLIC_H
#define SL_WIN32_PUBLIC_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void sl_win32_present(void);
uint32_t *sl_win32_pixel_buffer(int *out_w, int *out_h);
int sl_win32_poll_events(void);
long long sl_win32_perf_millis(void);
void *sl_win32_hwnd(void);
/** Parse decimal int from process env `key`; on missing/invalid returns default_val. */
long long sl_win32_env_int(const char *key, long long default_val);
/** Updates the window caption (UTF-8 -> SetWindowTextW). */
void sl_win32_set_window_title_utf8(const char *utf8);
/** snprintf(fmt, a..e) then set caption; fmt must contain exactly five "%lld" (or compatible) placeholders. */
void sl_win32_set_window_title_fmt(const char *fmt, long long a, long long b, long long c, long long d, long long e);
/** Default stress-harness caption (Chinese labels: particle / FPS / collisions / checksum / frame). */
void sl_win32_set_window_title_stats(long long n, long long fps, long long coll, long long diag, long long fr);

void sl_win32_clear(uint32_t color);
void sl_win32_fill_span(int x, int y, int w, uint32_t color);
void sl_win32_fill_rect(int x, int y, int w, int h, uint32_t color);
void sl_win32_fill_circle(int cx, int cy, int r, uint32_t color);

/** GDI text onto the 32bpp framebuffer (UTF-8 -> TextOutW). */
void sl_win32_draw_text(int x, int y, uint32_t color, const char *text);
void sl_win32_draw_int(int x, int y, uint32_t color, long long value);

/** 标准对话框。SEED_WIN32_AUTOCLOSE=1 下 messageBox 立即返回 IDOK，
 *  文件对话框返回空串，保证 CI 不卡住。返回的字符串是 malloc 出来的自有内存。 */
int sl_win32_message_box(const char *text, const char *caption, int flags);
char *sl_win32_open_file_dialog(const char *filter, const char *title);
char *sl_win32_save_file_dialog(const char *filter, const char *title);
/** 字体大小（6..96px）。name 参数保留给后续扩展，当前固定 Consolas。 */
void sl_win32_set_font(const char *name, int size_px);
/** 重建帧缓冲并调整窗口；返回 1 成功。范围夹在 160..2560 x 120..1600。 */
int sl_win32_resize(int w, int h);
/** 蜂鸣（freq 37..32767 Hz，ms 1..5000）。AUTOCLOSE 下静默。 */
void sl_win32_beep(int freq, int ms);
/** WAV 播放（flags: 1=异步不阻塞, 2=循环需同时置 1）；返回 0=成功。AUTOCLOSE 下静默。 */
int sl_win32_play_sound(const char *path, int flags);
int sl_win32_stop_sound(void);

/** 即时模式控件：每帧先 pollEvents，再调用这些，最后 present。
 *  返回 1 表示本帧被点击；一次点击只被第一个命中的控件消费。 */
int sl_win32_ui_button(int x, int y, int w, int h, const char *label);
int sl_win32_ui_menu(int x, int y, int w, int h, const char *label);
/** items 用 '|' 分隔，如 "苹果|香蕉|梨"；返回新选中下标，未点击返回 -1。 */
int sl_win32_ui_listbox(int x, int y, int w, int h, const char *items, int selected);

void sl_cluster_begin(void);void sl_cluster_begin_direct(void);
void sl_cluster_add_span(int y, int x_start, int x_end, uint32_t color);
void sl_cluster_add_rect(int x, int y, int w, int h, uint32_t color);
void sl_cluster_add_circle(int cx, int cy, int r, uint32_t color);
void sl_cluster_flush(void);

void sl_dirty_begin(void);
void sl_dirty_end(void);
void sl_win32_clear_dirty(uint32_t color);

/** Fast direct pixel buffer access — avoids function-call overhead of sl_win32_pixel_buffer().
 *  These are the same values that sl_win32_pixel_buffer() returns. */
extern uint32_t *sl_win32_fb_pixels;
extern int sl_win32_fb_w;
extern int sl_win32_fb_h;

/** Unchecked pixel write — caller guarantees x/y in bounds. No branch, no function call overhead. */
static inline void sl_win32_set_pixel_unsafe(int x, int y, uint32_t c) {
  sl_win32_fb_pixels[y * (unsigned)sl_win32_fb_w + x] = c;
}

void *sl_win32_fiber_create(void *closure_fn);

int sl_win32_is_key_down(int vk);
int sl_win32_mouse_x(void);
int sl_win32_mouse_y(void);
int sl_win32_is_mouse_down(int button);
int sl_win32_mouse_wheel(void);

/* ---- 软件 3D 光栅化（深度缓冲 + Gouraud） ----------------------------------
 * 顶点定点编码（跨语言不传浮点数组）：
 *   x, y : 屏幕坐标，16.16 定点（65536 = 1 像素）
 *   z    : 1/w 的定点，scale = 1<<20；越大越近，0 视为无穷远
 *   color: 0xAABBGGRR（同 fill_rect）
 * 调用顺序：frame_begin() → 若干 tri()/line() → present()。
 */
/** 1 = D3D12 交换链接管窗口，WM_PAINT 不再贴 GDI 位图。 */
extern int sl_win32_gpu_owned;

void sl_r3d_frame_begin(void);
void sl_r3d_tri(long long x0, long long y0, long long z0, long long c0, long long x1, long long y1,
                long long z1, long long c1, long long x2, long long y2, long long z2, long long c2);
void sl_r3d_line(long long x0, long long y0, long long z0, long long x1, long long y1, long long z1,
                 long long color);
/** which: 0 = 提交的三角形数, 1 = 通过深度测试的像素数, 2 = 被剔除的三角形数 */
long long sl_r3d_stat(int which);

#define SL_VK_LEFT    0x25
#define SL_VK_UP      0x26
#define SL_VK_RIGHT   0x27
#define SL_VK_DOWN    0x28
#define SL_VK_SPACE   0x20
#define SL_VK_RETURN  0x0D
#define SL_VK_ESCAPE  0x1B
#define SL_VK_TAB     0x09
#define SL_VK_SHIFT   0x10
#define SL_VK_CONTROL 0x11
#define SL_VK_MENU    0x12
#define SL_VK_BACK    0x08
#define SL_VK_DELETE  0x2E
#define SL_VK_0       0x30
#define SL_VK_1       0x31
#define SL_VK_2       0x32
#define SL_VK_3       0x33
#define SL_VK_4       0x34
#define SL_VK_5       0x35
#define SL_VK_6       0x36
#define SL_VK_7       0x37
#define SL_VK_8       0x38
#define SL_VK_9       0x39
#define SL_VK_A       0x41
#define SL_VK_B       0x42
#define SL_VK_C       0x43
#define SL_VK_D       0x44
#define SL_VK_E       0x45
#define SL_VK_F       0x46
#define SL_VK_G       0x47
#define SL_VK_H       0x48
#define SL_VK_I       0x49
#define SL_VK_J       0x4A
#define SL_VK_K       0x4B
#define SL_VK_L       0x4C
#define SL_VK_M       0x4D
#define SL_VK_N       0x4E
#define SL_VK_O       0x4F
#define SL_VK_P       0x50
#define SL_VK_Q       0x51
#define SL_VK_R       0x52
#define SL_VK_S       0x53
#define SL_VK_T       0x54
#define SL_VK_U       0x55
#define SL_VK_V       0x56
#define SL_VK_W       0x57
#define SL_VK_X       0x58
#define SL_VK_Y       0x59
#define SL_VK_Z       0x5A

#ifdef __cplusplus
}
#endif

#endif
