/*
 * Seed CLC Win32 GUI runtime: window + 32bpp DIB + message loop.
 * Linked with compileToC output when using --subsystem windows.
 *
 * User translation unit implements: int sl_user_main(int argc, char *argv[]);
 *
 * Headless / CI: set environment variable SEED_WIN32_AUTOCLOSE=1 to exit shortly
 * after the first paint (WM_TIMER), so automated runs do not block on the message loop.
 *
 * See docs/CLC_WIN32_PLAN.txt
 */
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include <windows.h>
/* timeBeginPeriod / timeEndPeriod (winmm). Bundled TinyCC often lacks mmsystem.h;
 * forward-declare instead of #include so TCC and MinGW both work. Link: -lwinmm. */
UINT WINAPI timeBeginPeriod(UINT uPeriod);
UINT WINAPI timeEndPeriod(UINT uPeriod);

#ifndef CP_UTF8
#define CP_UTF8 65001
#endif
/* Bundled TinyCC win32 headers omit string API declarations used for UTF-8 -> UTF-16 text. */
int WINAPI MultiByteToWideChar(UINT CodePage, DWORD dwFlags, LPCCH lpMultiByteStr, int cbMultiByte,
                               LPWSTR lpWideCharStr, int cchWideChar);
int WINAPI WideCharToMultiByte(UINT CodePage, DWORD dwFlags, LPCWSTR lpWideCharStr, int cchWideChar,
                               LPSTR lpMultiByteStr, int cbMultiByte, LPCSTR lpDefaultChar, LPBOOL lpUsedDefaultChar);
/* PlaySoundW（winmm）：TCC 的 win32 头文件缺 mmsystem.h，条件声明避免与 MinGW 冲突。 */
#ifndef SND_ASYNC
#define SND_ASYNC     0x0001u
#define SND_LOOP      0x0008u
#define SND_NODEFAULT 0x0002u
#define SND_PURGE     0x0040u
#define SND_FILENAME  0x00020000u
BOOL WINAPI PlaySoundW(LPCWSTR pszSound, HMODULE hmod, DWORD fdwSound);
#endif

#ifdef __SSE2__
#include <emmintrin.h>
#define SL_SIMD_SSE2 1
#else
#define SL_SIMD_SSE2 0
#endif

#include <math.h>

#include "sl_win32_public.h"

extern int sl_user_main(int argc, char *argv[]);
#define SL_WIN32_FB_W 640
#define SL_WIN32_FB_H 480

#ifndef SL_WIN32_TIMER_AUTOCLOSE
#define SL_WIN32_TIMER_AUTOCLOSE 77
#endif

static HWND g_hwnd;
static HBITMAP g_hbm;
uint32_t *g_pixels;
int g_fb_w;
int g_fb_h;
uint32_t *sl_win32_fb_pixels = 0;
int sl_win32_fb_w = 0;
int sl_win32_fb_h = 0;
static int g_sl_win32_poll_used;
static int g_sl_win32_quit;
static int g_sl_win32_autoclose_timer_armed;

static HFONT g_sl_win32_text_font;

/* 由 sl_gpu_rt.c 在 D3D12 交换链接管窗口后置 1：
 * 此时 WM_PAINT 不能再把 GDI 位图 StretchDIBits 上去，否则会盖掉 GPU 画面。 */
int sl_win32_gpu_owned = 0;

/* 总表内嵌场景模式：场景的 sl_user_main 直接跑在总表窗口上（同进程、无子窗口）。
   ESC 由运行时统一处理——大多数场景自己不判 ESC，靠 poll_events 返回 0 结束循环。 */
int sl_win32_gallery_mode = 0;
static int g_gallery_esc_down = 0;

void sl_win32_scene_mode(int on)
{
  sl_win32_gallery_mode = on ? 1 : 0;
  g_gallery_esc_down = (GetAsyncKeyState(VK_ESCAPE) & 0x8000) != 0;
}

void sl_win32_force_repaint(void)
{
  if (!g_hwnd)
    return;
  InvalidateRect(g_hwnd, NULL, FALSE);
  UpdateWindow(g_hwnd);
}

static void sl_win32_free_text_font(void)
{
  if (g_sl_win32_text_font) {
    DeleteObject(g_sl_win32_text_font);
    g_sl_win32_text_font = NULL;
  }
}

/* DPI 感知：进程声明 Per-Monitor V2，避免系统把 32bpp DIB 拉伸成模糊画面。
 * 动态加载以兼容 Win7 / 老 TinyCC；失败回退到 SetProcessDPIAware。 */
static void sl_win32_enable_dpi_awareness(void)
{
  HMODULE u32 = GetModuleHandleW(L"user32.dll");
  if (u32) {
    typedef BOOL (WINAPI *PFN_DPI_CTX)(void *);
    PFN_DPI_CTX set_ctx = (PFN_DPI_CTX)GetProcAddress(u32, "SetProcessDpiAwarenessContext");
    if (set_ctx) {
      /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 == (DPI_AWARENESS_CONTEXT)-4 */
      set_ctx((void *)(intptr_t)-4);
      return;
    }
    {
      typedef BOOL (WINAPI *PFN_DPI_AWARE)(void);
      PFN_DPI_AWARE set_aware = (PFN_DPI_AWARE)GetProcAddress(u32, "SetProcessDPIAware");
      if (set_aware) set_aware();
    }
  }
}

/* 默认字体按 DPI 缩放（13px @96dpi）。显式 setFont 的参数不缩放，由调用方控制。 */
static int sl_win32_font_px(int base_px)
{
  HDC dc = GetDC(NULL);
  int dpi = dc ? GetDeviceCaps(dc, LOGPIXELSY) : 96;
  if (dc) ReleaseDC(NULL, dc);
  if (dpi < 96) dpi = 96;
  return (base_px * dpi + 48) / 96;
}

static void sl_win32_ensure_text_font(void)
{
  if (g_sl_win32_text_font)
    return;
  g_sl_win32_text_font = CreateFontW(-sl_win32_font_px(13), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                                     OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
                                     FIXED_PITCH | FF_MODERN, L"Consolas");
  if (!g_sl_win32_text_font)
    g_sl_win32_text_font = (HFONT)GetStockObject(ANSI_FIXED_FONT);
}

static int g_dirty_x0;
static int g_dirty_y0;
static int g_dirty_x1;
static int g_dirty_y1;
static int g_dirty_active;

static uint32_t g_key_state[8];
static int g_mouse_x;
static int g_mouse_y;
static int g_mouse_buttons;
static int g_click_latch;   /* 左键按下；被第一个命中的控件消费 */
static int g_mouse_wheel;

static int sl_win32_autoclose_enabled(void);

void *sl_win32_fiber_create(void *closure_fn)
{
  (void)closure_fn;
  return NULL;
}

int sl_win32_is_key_down(int vk)
{
  if ((unsigned)vk >= 256) return 0;
  return (g_key_state[vk >> 5] >> (vk & 31)) & 1;
}

/* 全局按键状态（不依赖本窗口焦点）：嵌入的子进程窗口拿着焦点时，宿主仍能读到 ESC。 */
int sl_win32_is_key_down_global(int vk)
{
  if (vk < 0 || vk > 255)
    return 0;
  return (GetAsyncKeyState(vk) & 0x8000) ? 1 : 0;
}

int sl_win32_mouse_x(void) { return g_mouse_x; }
int sl_win32_mouse_y(void) { return g_mouse_y; }

int sl_win32_is_mouse_down(int button)
{
  return (g_mouse_buttons >> button) & 1;
}

int sl_win32_mouse_wheel(void)
{
  int v = g_mouse_wheel;
  g_mouse_wheel = 0;
  return v;
}

static void sl_fill_uint32(uint32_t *dst, uint32_t color, size_t count)
{
  size_t i = 0;
#if SL_SIMD_SSE2
  if (color == 0) {
    memset(dst, 0, count * sizeof(uint32_t));
    return;
  }
  {
    __m128i v = _mm_set1_epi32((int32_t)color);
    while (i + 16 <= count) {
      _mm_storeu_si128((__m128i *)(dst + i), v);
      _mm_storeu_si128((__m128i *)(dst + i + 4), v);
      _mm_storeu_si128((__m128i *)(dst + i + 8), v);
      _mm_storeu_si128((__m128i *)(dst + i + 12), v);
      i += 16;
    }
    while (i + 4 <= count) {
      _mm_storeu_si128((__m128i *)(dst + i), v);
      i += 4;
    }
  }
#else
  while (i + 8 <= count) {
    dst[i] = color;
    dst[i + 1] = color;
    dst[i + 2] = color;
    dst[i + 3] = color;
    dst[i + 4] = color;
    dst[i + 5] = color;
    dst[i + 6] = color;
    dst[i + 7] = color;
    i += 8;
  }
#endif
  while (i < count)
    dst[i++] = color;
}

static void sl_dirty_mark(int x0, int y0, int x1, int y1)
{
  if (!g_dirty_active)
    return;
  if (x0 < g_dirty_x0)
    g_dirty_x0 = x0;
  if (y0 < g_dirty_y0)
    g_dirty_y0 = y0;
  if (x1 > g_dirty_x1)
    g_dirty_x1 = x1;
  if (y1 > g_dirty_y1)
    g_dirty_y1 = y1;
}

void sl_dirty_begin(void)
{
  g_dirty_x0 = g_fb_w;
  g_dirty_y0 = g_fb_h;
  g_dirty_x1 = 0;
  g_dirty_y1 = 0;
  g_dirty_active = 1;
}

void sl_dirty_end(void) { g_dirty_active = 0; }

void sl_win32_clear_dirty(uint32_t color)
{
  if (!g_pixels || g_fb_w <= 0 || g_fb_h <= 0)
    return;
  if (!g_dirty_active || g_dirty_x1 <= g_dirty_x0 || g_dirty_y1 <= g_dirty_y0) {
    sl_win32_clear(color);
    return;
  }
  int y0 = g_dirty_y0 < 0 ? 0 : g_dirty_y0;
  int y1 = g_dirty_y1 > g_fb_h ? g_fb_h : g_dirty_y1;
  int x0 = g_dirty_x0 < 0 ? 0 : g_dirty_x0;
  int x1 = g_dirty_x1 > g_fb_w ? g_fb_w : g_dirty_x1;
  if (y0 >= y1 || x0 >= x1)
    return;
  size_t span_w = (size_t)(x1 - x0);
  uint32_t *row = g_pixels + (size_t)y0 * (size_t)g_fb_w + x0;
  for (int y = y0; y < y1; y++) {
    sl_fill_uint32(row, color, span_w);
    row += g_fb_w;
  }
}

void sl_win32_clear(uint32_t color)
{
  if (!g_pixels || g_fb_w <= 0 || g_fb_h <= 0)
    return;
  size_t total = (size_t)g_fb_w * (size_t)g_fb_h;
  sl_fill_uint32(g_pixels, color, total);
}

void sl_win32_fill_span(int x, int y, int w, uint32_t color)
{
  if (!g_pixels || g_fb_w <= 0 || g_fb_h <= 0 || w <= 0)
    return;
  if (y < 0 || y >= g_fb_h)
    return;
  int x0 = x;
  int x1 = x + w;
  if (x0 < 0)
    x0 = 0;
  if (x1 > g_fb_w)
    x1 = g_fb_w;
  if (x0 >= x1)
    return;
  sl_dirty_mark(x0, y, x1 - 1, y);
  uint32_t *row = g_pixels + (size_t)y * (size_t)g_fb_w + x0;
  sl_fill_uint32(row, color, (size_t)(x1 - x0));
}

void sl_win32_fill_rect(int x, int y, int w, int h, uint32_t color)
{
  if (w <= 0 || h <= 0)
    return;
  for (int row = 0; row < h; row++)
    sl_win32_fill_span(x, y + row, w, color);
}

void sl_win32_fill_circle(int cx, int cy, int r, uint32_t color)
{
  if (r <= 0 || !g_pixels || g_fb_w <= 0 || g_fb_h <= 0)
    return;
  if (r == 1) {
    if ((unsigned)cx < (unsigned)g_fb_w && (unsigned)cy < (unsigned)g_fb_h) {
      g_pixels[(size_t)cy * (size_t)g_fb_w + cx] = color;
      sl_dirty_mark(cx, cy, cx, cy);
    }
    return;
  }
  long long r2 = (long long)r * r;
  for (int dy = -r; dy <= r; dy++) {
    int y = cy + dy;
    if ((unsigned)y >= (unsigned)g_fb_h) continue;
    long long rem = r2 - (long long)dy * dy;
    if (rem < 0) continue;
    int xmax = (int)sqrt((double)rem);
    int x0 = cx - xmax;
    int x1 = cx + xmax;
    if (x0 < 0) x0 = 0;
    if (x1 >= g_fb_w) x1 = g_fb_w - 1;
    if (x0 > x1) continue;
    sl_dirty_mark(x0, y, x1, y);
    sl_fill_uint32(g_pixels + (size_t)y * (size_t)g_fb_w + x0, color, (size_t)(x1 - x0 + 1));
  }
}

/* ============================================================================
 * 软件 3D 光栅化（sl_r3d_*）
 *
 * 分层原则：矩阵、相机、投影、光照、背面剔除、近平面裁剪全部在 Seed 侧
 * （种子语言里做浮点数学），这里只做固定管线的最后一段「三角形 → 像素」。
 * 和 GPU 的职责划分一致：光栅器是性能所在，逻辑在调用方。
 *
 * 顶点走**定点**而不是 float，是为了避开跨语言浮点数组（CLC 的数组是 i32
 * 编码，传 double 数组要额外处理编码分支）：
 *   sx, sy : 屏幕坐标，16.16 定点（65536 = 1 像素）
 *   iz     : 1/w 的定点，SL_R3D_ZSCALE = 1<<20。越大越近；0 视为无穷远。
 *   color  : 0xAABBGGRR，与 sl_win32_fill_rect 的取值一致
 *
 * 深度缓冲存 1/w（屏幕空间线性可插值，透视正确），逐像素比较。
 * 着色按三顶点颜色做重心插值（Gouraud）；三色相同时走平面快路径。
 * ========================================================================== */

#define SL_R3D_XY_ONE 65536.0f
#define SL_R3D_ZSCALE 1048576.0f

static int32_t *g_depth;
static size_t g_depth_cap;
static long long g_r3d_tris;
static long long g_r3d_px;
static long long g_r3d_rej;

static inline int sl_r3d_ifloor(float v)
{
  int i = (int)v;
  return (v < (float)i) ? i - 1 : i;
}

static inline int sl_r3d_iceil(float v)
{
  int i = (int)v;
  return (v > (float)i) ? i + 1 : i;
}

/* 惰性分配/复用深度缓冲；尺寸跟随 DIB。 */
static int sl_r3d_ensure_depth(void)
{
  size_t need;
  if (!g_pixels || g_fb_w <= 0 || g_fb_h <= 0)
    return 0;
  need = (size_t)g_fb_w * (size_t)g_fb_h;
  if (g_depth && g_depth_cap >= need)
    return 1;
  free(g_depth);
  g_depth = (int32_t *)malloc(need * sizeof(int32_t));
  g_depth_cap = g_depth ? need : 0;
  return g_depth != NULL;
}

void sl_r3d_frame_begin(void)
{
  g_r3d_tris = 0;
  g_r3d_px = 0;
  g_r3d_rej = 0;
  if (!sl_r3d_ensure_depth())
    return;
  /* 0 = 最远（1/w 恒正），整片重置比逐三角清理便宜 */
  memset(g_depth, 0, (size_t)g_fb_w * (size_t)g_fb_h * sizeof(int32_t));
}

long long sl_r3d_stat(int which)
{
  if (which == 1)
    return g_r3d_px;
  if (which == 2)
    return g_r3d_rej;
  return g_r3d_tris;
}

/* 单三角形。area <= 0 直接丢弃（背面/退化由调用方先剔一遍，这里兜底）。 */
void sl_r3d_tri(long long x0, long long y0, long long z0, long long c0, long long x1, long long y1,
                long long z1, long long c1, long long x2, long long y2, long long z2, long long c2)
{
  float fx0, fy0, fx1, fy1, fx2, fy2;
  float area, inv_area;
  int minx, maxx, miny, maxy, px, py;
  uint32_t col0, col1, col2;
  int flat;

  if (!g_pixels || !g_depth)
    return;

  g_r3d_tris++;

  fx0 = (float)x0 / SL_R3D_XY_ONE;
  fy0 = (float)y0 / SL_R3D_XY_ONE;
  fx1 = (float)x1 / SL_R3D_XY_ONE;
  fy1 = (float)y1 / SL_R3D_XY_ONE;
  fx2 = (float)x2 / SL_R3D_XY_ONE;
  fy2 = (float)y2 / SL_R3D_XY_ONE;

  area = (fx1 - fx0) * (fy2 - fy0) - (fx2 - fx0) * (fy1 - fy0);
  /* 双向光栅：area 的符号只表示屏幕绕序（y 向下时顺时针为负）。
   * 闭合体的背面剔除应该由调用方在世界空间做（法线点乘视线），
   * 这里再按符号丢弃会让「屏幕绕序为负」的那一半侧面永远画不出来。
   * area 为负时 inv_area 同为负，重心坐标 e0/e1/w2 仍然正确。 */
  if (!(fabsf(area) > 1e-9f)) {
    g_r3d_rej++;
    return;
  }
  inv_area = 1.0f / area;

  minx = sl_r3d_ifloor(fx0 < fx1 ? (fx0 < fx2 ? fx0 : fx2) : (fx1 < fx2 ? fx1 : fx2));
  maxx = sl_r3d_iceil(fx0 > fx1 ? (fx0 > fx2 ? fx0 : fx2) : (fx1 > fx2 ? fx1 : fx2));
  miny = sl_r3d_ifloor(fy0 < fy1 ? (fy0 < fy2 ? fy0 : fy2) : (fy1 < fy2 ? fy1 : fy2));
  maxy = sl_r3d_iceil(fy0 > fy1 ? (fy0 > fy2 ? fy0 : fy2) : (fy1 > fy2 ? fy1 : fy2));
  if (minx < 0) minx = 0;
  if (miny < 0) miny = 0;
  if (maxx > g_fb_w - 1) maxx = g_fb_w - 1;
  if (maxy > g_fb_h - 1) maxy = g_fb_h - 1;
  if (minx > maxx || miny > maxy)
    return;

  col0 = (uint32_t)c0;
  col1 = (uint32_t)c1;
  col2 = (uint32_t)c2;
  flat = (col0 == col1 && col1 == col2);

  {
    /* 边缘函数在屏幕空间的梯度（重心坐标对 x/y 的偏导） */
    float a0 = -(fy2 - fy1) * inv_area;
    float a1 = -(fy0 - fy2) * inv_area;
    float fz0 = (float)z0, fz1 = (float)z1, fz2 = (float)z2;
    /* 三通道颜色拆成 float，循环外准备好 */
    float r0 = (float)(col0 & 0xFF), g0 = (float)((col0 >> 8) & 0xFF), b0c = (float)((col0 >> 16) & 0xFF);
    float r1 = (float)(col1 & 0xFF), g1 = (float)((col1 >> 8) & 0xFF), b1c = (float)((col1 >> 16) & 0xFF);
    float r2 = (float)(col2 & 0xFF), g2 = (float)((col2 >> 8) & 0xFF), b2c = (float)((col2 >> 16) & 0xFF);
    int32_t *drow = g_depth + (size_t)miny * (size_t)g_fb_w;
    uint32_t *prow = g_pixels + (size_t)miny * (size_t)g_fb_w;

    for (py = miny; py <= maxy; py++) {
      float fy = (float)py + 0.5f;
      float fxs = (float)minx + 0.5f;
      /* 行起点用边缘函数一次算准，行内按 dx 递增（e0/e1 已是归一化重心 w0/w1） */
      float e0 = ((fx2 - fx1) * (fy - fy1) - (fy2 - fy1) * (fxs - fx1)) * inv_area;
      float e1 = ((fx0 - fx2) * (fy - fy2) - (fy0 - fy2) * (fxs - fx2)) * inv_area;
      {
        int32_t *d = drow + minx;
        uint32_t *p = prow + minx;
        int n = maxx - minx + 1;
        while (n-- > 0) {
          float w2 = 1.0f - e0 - e1;
          if (e0 >= 0.0f && e1 >= 0.0f && w2 >= 0.0f) {
            float iz = e0 * fz0 + e1 * fz1 + w2 * fz2;
            int32_t zi = (int32_t)iz;
            if (zi > *d) {
              *d = zi;
              if (flat) {
                *p = col0;
              } else {
                unsigned rr = (unsigned)(e0 * r0 + e1 * r1 + w2 * r2);
                unsigned gg = (unsigned)(e0 * g0 + e1 * g1 + w2 * g2);
                unsigned bb = (unsigned)(e0 * b0c + e1 * b1c + w2 * b2c);
                if (rr > 255) rr = 255;
                if (gg > 255) gg = 255;
                if (bb > 255) bb = 255;
                *p = 0xFF000000u | (bb << 16) | (gg << 8) | rr;
              }
              g_r3d_px++;
            }
          }
          e0 += a0;
          e1 += a1;
          d++;
          p++;
        }
      }
      drow += g_fb_w;
      prow += g_fb_w;
    }
  }
}

/* 3D 线段：地面网格、坐标轴、边框这类用途。深度按屏幕空间线性插值。 */
void sl_r3d_line(long long x0, long long y0, long long z0, long long x1, long long y1, long long z1,
                 long long color)
{
  float fx0, fy0, fx1, fy1;
  int ix0, iy0, ix1, iy1, dx, dy, sx, sy, err, steps, i;
  float iz0, iz1;
  uint32_t col;

  if (!g_pixels || !g_depth)
    return;
  fx0 = (float)x0 / SL_R3D_XY_ONE;
  fy0 = (float)y0 / SL_R3D_XY_ONE;
  fx1 = (float)x1 / SL_R3D_XY_ONE;
  fy1 = (float)y1 / SL_R3D_XY_ONE;
  ix0 = sl_r3d_ifloor(fx0);
  iy0 = sl_r3d_ifloor(fy0);
  ix1 = sl_r3d_ifloor(fx1);
  iy1 = sl_r3d_ifloor(fy1);
  iz0 = (float)z0;
  iz1 = (float)z1;
  col = (uint32_t)color;

  dx = ix1 - ix0;
  dy = iy1 - iy0;
  if (dx < 0) dx = -dx;
  if (dy < 0) dy = -dy;
  sx = ix0 < ix1 ? 1 : -1;
  sy = iy0 < iy1 ? 1 : -1;
  err = dx - dy;
  steps = dx > dy ? dx : dy;
  if (steps <= 0) {
    steps = 1;
  }

  for (i = 0; i <= steps; i++) {
    float t = (float)i / (float)steps;
    int32_t zi = (int32_t)(iz0 + (iz1 - iz0) * t);
    if ((unsigned)ix0 < (unsigned)g_fb_w && (unsigned)iy0 < (unsigned)g_fb_h) {
      size_t idx = (size_t)iy0 * (size_t)g_fb_w + (size_t)ix0;
      if (zi > g_depth[idx]) {
        g_depth[idx] = zi;
        g_pixels[idx] = col;
        g_r3d_px++;
      }
    }
    {
      int e2 = err << 1;
      if (e2 > -dy) {
        err -= dy;
        ix0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        iy0 += sy;
      }
    }
  }
}

#define SL_CLUSTER_MAX_SPANS 131072
#define SL_CLUSTER_MAX_Y 2048

typedef struct {
  int y;
  int x_start;
  int x_end;
  uint32_t color;
} SlSpanCluster;

static SlSpanCluster *g_cluster_spans;
static int g_cluster_count;
static int g_cluster_capacity;
static int g_cluster_mode;

void sl_cluster_begin(void)
{
  g_cluster_count = 0;
  g_cluster_mode = 0;
}

void sl_cluster_begin_direct(void)
{
  g_cluster_count = 0;
  g_cluster_mode = 1;
}

static void sl_cluster_ensure_capacity(int needed)
{
  if (needed <= g_cluster_capacity)
    return;
  int new_cap = g_cluster_capacity ? g_cluster_capacity * 2 : 4096;
  while (new_cap < needed)
    new_cap *= 2;
  if (new_cap > SL_CLUSTER_MAX_SPANS)
    new_cap = SL_CLUSTER_MAX_SPANS;
  g_cluster_spans =
      (SlSpanCluster *)realloc(g_cluster_spans, (size_t)new_cap * sizeof(SlSpanCluster));
  g_cluster_capacity = new_cap;
}

static void sl_cluster_write_span(int y, int x_start, int x_end, uint32_t color)
{
  if (!g_pixels || y < 0 || y >= g_fb_h)
    return;
  int xs = x_start < 0 ? 0 : x_start;
  int xe = x_end >= g_fb_w ? g_fb_w - 1 : x_end;
  if (xs > xe)
    return;
  sl_dirty_mark(xs, y, xe, y);
  uint32_t *row = g_pixels + (size_t)y * (size_t)g_fb_w;
  sl_fill_uint32(row + xs, color, (size_t)(xe - xs + 1));
}

void sl_cluster_add_span(int y, int x_start, int x_end, uint32_t color)
{
  if (x_start > x_end)
    return;
  if (g_cluster_mode == 1) {
    sl_cluster_write_span(y, x_start, x_end, color);
    return;
  }
  sl_cluster_ensure_capacity(g_cluster_count + 1);
  if (g_cluster_count >= g_cluster_capacity)
    return;
  g_cluster_spans[g_cluster_count].y = y;
  g_cluster_spans[g_cluster_count].x_start = x_start;
  g_cluster_spans[g_cluster_count].x_end = x_end;
  g_cluster_spans[g_cluster_count].color = color;
  g_cluster_count++;
}

void sl_cluster_add_rect(int x, int y, int w, int h, uint32_t color)
{
  if (w <= 0 || h <= 0)
    return;
  if (g_cluster_mode == 1) {
    for (int row = 0; row < h; row++)
      sl_cluster_write_span(y + row, x, x + w - 1, color);
    return;
  }
  sl_cluster_ensure_capacity(g_cluster_count + h);
  for (int row = 0; row < h; row++) {
    if (g_cluster_count >= g_cluster_capacity)
      return;
    g_cluster_spans[g_cluster_count].y = y + row;
    g_cluster_spans[g_cluster_count].x_start = x;
    g_cluster_spans[g_cluster_count].x_end = x + w - 1;
    g_cluster_spans[g_cluster_count].color = color;
    g_cluster_count++;
  }
}

void sl_cluster_add_circle(int cx, int cy, int r, uint32_t color)
{
  if (r <= 0)
    return;
  long long r2 = (long long)r * r;
  if (g_cluster_mode == 1) {
    if (!g_pixels || g_fb_w <= 0 || g_fb_h <= 0)
      return;
    for (int dy = -r; dy <= r; dy++) {
      int y = cy + dy;
      if ((unsigned)y >= (unsigned)g_fb_h) continue;
      long long dx_sq = r2 - (long long)dy * dy;
      if (dx_sq < 0) continue;
      int xmax = (int)sqrt((double)dx_sq);
      int x0 = cx - xmax, x1 = cx + xmax;
      if (x0 < 0) x0 = 0;
      if (x1 >= g_fb_w) x1 = g_fb_w - 1;
      if (x0 > x1) continue;
      sl_dirty_mark(x0, y, x1, y);
      sl_fill_uint32(g_pixels + (size_t)y * (size_t)g_fb_w + x0, color, (size_t)(x1 - x0 + 1));
    }
    return;
  }
  int span_estimate = r * 2 + 1;
  sl_cluster_ensure_capacity(g_cluster_count + span_estimate);
  for (int dy = -r; dy <= r; dy++) {
    long long dx_sq = r2 - (long long)dy * dy;
    if (dx_sq < 0)
      continue;
    int xmax = (int)floor(sqrt((double)dx_sq));
    if (g_cluster_count >= g_cluster_capacity)
      return;
    g_cluster_spans[g_cluster_count].y = cy + dy;
    g_cluster_spans[g_cluster_count].x_start = cx - xmax;
    g_cluster_spans[g_cluster_count].x_end = cx + xmax;
    g_cluster_spans[g_cluster_count].color = color;
    g_cluster_count++;
  }
}

static int sl_span_cmp(const void *a, const void *b)
{
  const SlSpanCluster *sa = (const SlSpanCluster *)a;
  const SlSpanCluster *sb = (const SlSpanCluster *)b;
  if (sa->y != sb->y)
    return sa->y - sb->y;
  if (sa->x_start != sb->x_start)
    return sa->x_start - sb->x_start;
  return (int)((long long)sa->color - (long long)sb->color);
}

void sl_cluster_flush(void)
{
  if (!g_pixels || g_cluster_count <= 0)
    return;
  qsort(g_cluster_spans, (size_t)g_cluster_count, sizeof(SlSpanCluster), sl_span_cmp);
  int i = 0;
  while (i < g_cluster_count) {
    int y = g_cluster_spans[i].y;
    uint32_t col = g_cluster_spans[i].color;
    int xs = g_cluster_spans[i].x_start;
    int xe = g_cluster_spans[i].x_end;
    int j = i + 1;
    while (j < g_cluster_count && g_cluster_spans[j].y == y && g_cluster_spans[j].color == col) {
      if (g_cluster_spans[j].x_start > xe + 1)
        break;
      if (g_cluster_spans[j].x_end > xe)
        xe = g_cluster_spans[j].x_end;
      j++;
    }
    sl_cluster_write_span(y, xs, xe, col);
    i = j;
  }
  g_cluster_count = 0;
}

static int sl_win32_create_dib(int w, int h)
{
  BITMAPINFO bi;
  memset(&bi, 0, sizeof(bi));
  bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  HDC hdc = GetDC(NULL);
  void *bits = NULL;
  g_hbm = CreateDIBSection(hdc, &bi, DIB_RGB_COLORS, &bits, NULL, 0);
  ReleaseDC(NULL, hdc);
  if (!g_hbm || !bits)
    return 0;
  g_pixels = (uint32_t *)bits;
  g_fb_w = w;
  g_fb_h = h;
  sl_win32_fb_pixels = g_pixels;
  sl_win32_fb_w = g_fb_w;
  sl_win32_fb_h = g_fb_h;
  return 1;
}

uint32_t *sl_win32_pixel_buffer(int *out_w, int *out_h)
{
  if (out_w)
    *out_w = g_fb_w;
  if (out_h)
    *out_h = g_fb_h;
  return g_pixels;
}

void *sl_win32_hwnd(void) { return (void *)g_hwnd; }

/**
 * 无头截图：把当前帧缓冲写成 32bpp BMP。
 *
 * 由环境变量 `SEED_WIN32_DUMP_BMP` 指定输出路径，在自动关闭计时器触发时写一次
 * （配合 `SEED_WIN32_AUTOCLOSE=1` / `SEED_WIN32_AUTOCLOSE_MS`）。
 * 用途：GUI 程序在 CI / 无显示器环境下也能留下**可核对**的渲染产物 ——
 * 否则"窗口起来了没有、画对没有"只能靠人眼看。
 *
 * 帧缓冲是 top-down BGRA，BMP 是 bottom-up，逐行倒序写出。
 */
static void sl_win32_dump_bmp(const char *path)
{
  if (!path || !g_pixels || g_fb_w <= 0 || g_fb_h <= 0) return;
  FILE *f = fopen(path, "wb");
  if (!f) return;
  unsigned int rowBytes = (unsigned int)g_fb_w * 4u;
  unsigned int imgSize = rowBytes * (unsigned int)g_fb_h;
  unsigned char hdr[54];
  unsigned int fileSize = 54u + imgSize;
  unsigned int off = 54u;
  unsigned int hdrSize = 40u;
  unsigned int xppm = 2835u, yppm = 2835u;
  int w = g_fb_w, h = g_fb_h;
  unsigned short planes = 1, bpp = 32;
  memset(hdr, 0, sizeof(hdr));
  hdr[0] = 'B'; hdr[1] = 'M';
  memcpy(hdr + 2, &fileSize, 4);
  memcpy(hdr + 10, &off, 4);
  memcpy(hdr + 14, &hdrSize, 4);
  memcpy(hdr + 18, &w, 4);
  memcpy(hdr + 22, &h, 4);
  memcpy(hdr + 26, &planes, 2);
  memcpy(hdr + 28, &bpp, 2);
  memcpy(hdr + 34, &imgSize, 4);
  memcpy(hdr + 38, &xppm, 4);
  memcpy(hdr + 42, &yppm, 4);
  fwrite(hdr, 1, 54, f);
  for (int y = g_fb_h - 1; y >= 0; y--)
    fwrite(g_pixels + (size_t)y * (size_t)g_fb_w, 1, (size_t)rowBytes, f);
  fclose(f);
}

void sl_win32_set_window_title_utf8(const char *utf8)
{
  HWND h = g_hwnd;
  wchar_t wbuf[512];
  int nw;
  if (!h || !utf8)
    return;
  nw = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, wbuf, (int)(sizeof(wbuf) / sizeof(wbuf[0])));
  if (nw > 0)
    SetWindowTextW(h, wbuf);
  else
    SetWindowTextA(h, utf8);
}

void sl_win32_set_window_title_fmt(const char *fmt, long long a, long long b, long long c, long long d, long long e)
{
  char buf[512];
  int n;
  if (!fmt)
    return;
  n = snprintf(buf, sizeof(buf), fmt, a, b, c, d, e);
  if (n < 0)
    return;
  buf[sizeof(buf) - 1] = '\0';
  sl_win32_set_window_title_utf8(buf);
}

void sl_win32_set_window_title_stats(long long n, long long fps, long long coll, long long diag, long long fr)
{
  /* Matches win32_stress_sustained.seed: N, FPS, collisions, diag, frame. */
  sl_win32_set_window_title_fmt("粒子=%lld | FPS=%lld | 碰撞=%lld | 校验=%lld | 帧=%lld", n, fps, coll, diag, fr);
}

void sl_win32_draw_text(int x, int y, uint32_t color, const char *s)
{
  wchar_t wbuf[384];
  char buf[384];
  size_t bi = 0;
  const char *p = s ? s : "";
  while (bi < sizeof(buf) - 1 && p[bi]) {
    buf[bi] = p[bi];
    bi++;
  }
  buf[bi] = '\0';
  if (!g_hbm || !g_pixels || buf[0] == '\0')
    return;
  HDC hdc_scr = GetDC(NULL);
  if (!hdc_scr)
    return;
  HDC hdc_mem = CreateCompatibleDC(hdc_scr);
  if (!hdc_mem) {
    ReleaseDC(NULL, hdc_scr);
    return;
  }
  HGDIOBJ old_bm = SelectObject(hdc_mem, g_hbm);
  SetBkMode(hdc_mem, TRANSPARENT);
  {
    uint32_t c = color;
    SetTextColor(hdc_mem, RGB((int)((c >> 16) & 255), (int)((c >> 8) & 255), (int)(c & 255)));
  }
  sl_win32_ensure_text_font();
  SelectObject(hdc_mem, g_sl_win32_text_font);
  /* Seed sources use UTF-8 string literals; TextOutA uses the ANSI code page -> mojibake for CJK. */
  {
    int nw = MultiByteToWideChar(CP_UTF8, 0, buf, -1, wbuf, (int)(sizeof(wbuf) / sizeof(wbuf[0])));
    if (nw > 1)
      TextOutW(hdc_mem, x, y, wbuf, nw - 1);
    else
      TextOutA(hdc_mem, x, y, buf, (int)strlen(buf));
  }
  SelectObject(hdc_mem, old_bm);
  DeleteDC(hdc_mem);
  ReleaseDC(NULL, hdc_scr);
}

/* 多行文本：按 '\n' 拆分逐行绘制（行高 line_h），供总表/说明面板使用。 */
void sl_win32_draw_text_lines(int x, int y, int line_h, uint32_t color, const char *s)
{
  char line[512];
  size_t li = 0;
  int row = 0;
  const char *p = s ? s : "";
  if (line_h < 1)
    line_h = 16;
  while (1) {
    char ch = *p++;
    if (ch == '\n' || ch == '\0') {
      line[li] = '\0';
      if (li > 0)
        sl_win32_draw_text(x, y + row * line_h, color, line);
      li = 0;
      row++;
      if (ch == '\0')
        break;
      continue;
    }
    if (li < sizeof(line) - 1)
      line[li++] = ch;
  }
}

void sl_win32_draw_int(int x, int y, uint32_t color, long long n)
{
  char buf[32];
  snprintf(buf, sizeof(buf), "%lld", (long long)n);
  sl_win32_draw_text(x, y, color, buf);
}

long long sl_win32_perf_millis(void)
{
  static LARGE_INTEGER freq;
  static int has_freq;
  LARGE_INTEGER counter;
  if (!has_freq) {
    if (!QueryPerformanceFrequency(&freq) || freq.QuadPart == 0)
      /* GetTickCount (not GetTickCount64): bundled tcc win32 libs omit the 64-bit import. */
      return (long long)GetTickCount();
    has_freq = 1;
  }
  if (!QueryPerformanceCounter(&counter))
    return (long long)GetTickCount();
  return (long long)(counter.QuadPart * 1000LL / freq.QuadPart);
}

long long sl_win32_env_int(const char *key, long long default_val)
{
  char buf[96];
  DWORD n = GetEnvironmentVariableA(key, buf, sizeof(buf));
  if (n == 0 || n >= sizeof(buf))
    return default_val;
  const char *p = buf;
  while (*p == ' ' || *p == '\t')
    p++;
  if (*p == '\0')
    return default_val;
  char *end = NULL;
#if defined(__TINYC__)
  /* tcc + MSVCRT: strtoll is often missing; _strtoi64 is the usual Windows CRT entry. */
  long long v = (long long)_strtoi64(p, &end, 10);
#else
  long long v = strtoll(p, &end, 10);
#endif
  if (end == p)
    return default_val;
  while (*end == ' ' || *end == '\t' || *end == '\r' || *end == '\n')
    end++;
  if (*end != '\0')
    return default_val;
  return v;
}

/* ---- 标准对话框 / 字体 / 音频 / 缩放（2026-11-26 补齐） -----------------
 * 设计约束：
 *   1. 所有阻塞式 API 在 SEED_WIN32_AUTOCLOSE=1 下必须立即返回，否则 CI 卡死；
 *   2. 返回字符串必须是 malloc 出来的自有内存（SeedLang 字符串生命周期由 GC 接管，
 *      绝不返回栈缓冲或静态缓冲，否则多次调用会互相覆盖）；
 *   3. MinGW 与捆绑 tcc 的头文件都可能缺 OPENFILENAMEW，用前向声明 + 手动结构体。
 */

static int sl_win32_headless(void)
{
  char buf[16];
  DWORD n = GetEnvironmentVariableA("SEED_WIN32_AUTOCLOSE", buf, sizeof(buf));
  return n > 0 && buf[0] == '1';
}

int sl_win32_message_box(const char *text, const char *caption, int flags)
{
  wchar_t wt[1024], wc[256];
  int nt, nc;
  if (sl_win32_headless())
    return 1;              /* IDOK：自动化跑不弹窗 */
  nt = text ? MultiByteToWideChar(CP_UTF8, 0, text, -1, wt, (int)(sizeof(wt) / sizeof(wt[0]))) : 0;
  nc = caption ? MultiByteToWideChar(CP_UTF8, 0, caption, -1, wc, (int)(sizeof(wc) / sizeof(wc[0]))) : 0;
  return (int)MessageBoxW(g_hwnd, nt > 0 ? wt : L"", nc > 0 ? wc : L"SeedLang", (UINT)flags);
}

/* OPENFILENAMEW 的 ABI 布局（MinGW/tcc 均可编译，不依赖 commdlg.h 版本差异）。 */
typedef struct {
  DWORD        lStructSize;
  HWND         hwndOwner;
  HINSTANCE    hInstance;
  LPWSTR       lpstrFilter;
  LPWSTR       lpstrCustomFilter;
  DWORD        nMaxCustFilter;
  DWORD        nFilterIndex;
  LPWSTR       lpstrFile;
  DWORD        nMaxFile;
  LPWSTR       lpstrFileTitle;
  DWORD        nMaxFileTitle;
  LPWSTR       lpstrInitialDir;
  LPWSTR       lpstrTitle;
  DWORD        Flags;
  WORD         nFileOffset;
  WORD         nFileExtension;
  LPWSTR       lpstrDefExt;
  LPARAM       lCustData;
  void *       lpfnHook;
  LPWSTR       lpTemplateName;
  void *       pvReserved;
  DWORD        dwReserved;
  DWORD        FlagsEx;
} SlOpenFileNameW;

/* MinGW 的 commdlg.h 已声明这两个函数（结构体来自微软 SDK）；
 * 捆绑 tcc 没有该头文件。用 __TINYC__ 分流，避免重复声明冲突。 */
#ifdef __TINYC__
BOOL WINAPI GetOpenFileNameW(SlOpenFileNameW *ofn);
BOOL WINAPI GetSaveFileNameW(SlOpenFileNameW *ofn);
#else
#include <commdlg.h>
#endif

static char *sl_win32_file_dialog(const char *filter, const char *title, int save)
{
  static wchar_t path[4096];
  wchar_t wf[1024], wt[256];
#ifdef __TINYC__
  SlOpenFileNameW ofn;
#else
  OPENFILENAMEW ofn;
#endif
  int nf, nn, len;
  char *out;
  if (sl_win32_headless() || !filter) {
    out = (char *)malloc(1);
    if (out) out[0] = '\0';
    return out;
  }
  memset(&ofn, 0, sizeof(ofn));
  memset(path, 0, sizeof(path));
  nf = MultiByteToWideChar(CP_UTF8, 0, filter, -1, wf, (int)(sizeof(wf) / sizeof(wf[0])));
  nn = title ? MultiByteToWideChar(CP_UTF8, 0, title, -1, wt, (int)(sizeof(wt) / sizeof(wt[0]))) : 0;
  ofn.lStructSize = sizeof(ofn);
  ofn.hwndOwner = g_hwnd;
  ofn.lpstrFilter = nf > 0 ? wf : NULL;
  ofn.lpstrFile = path;
  ofn.nMaxFile = (DWORD)(sizeof(path) / sizeof(path[0]));
  ofn.lpstrTitle = nn > 0 ? wt : NULL;
  ofn.Flags = 0x00000800u /* OFN_FILEMUSTEXIST */ | 0x00000004u /* OFN_HIDEREADONLY */;
  if (!(save ? GetSaveFileNameW(&ofn) : GetOpenFileNameW(&ofn))) {
    out = (char *)malloc(1);
    if (out) out[0] = '\0';
    return out;
  }
  len = WideCharToMultiByte(CP_UTF8, 0, path, -1, NULL, 0, NULL, NULL);
  if (len <= 0)
    return NULL;
  out = (char *)malloc((size_t)len);
  if (!out)
    return NULL;
  WideCharToMultiByte(CP_UTF8, 0, path, -1, out, len, NULL, NULL);
  return out;
}

char *sl_win32_open_file_dialog(const char *filter, const char *title)
{
  return sl_win32_file_dialog(filter, title, 0);
}

char *sl_win32_save_file_dialog(const char *filter, const char *title)
{
  return sl_win32_file_dialog(filter, title, 1);
}

void sl_win32_set_font(const char *name, int size_px)
{
  const wchar_t *face = L"Consolas";
  wchar_t wname[64];
  DWORD pitch = FIXED_PITCH | FF_MODERN;
  if (size_px < 6) size_px = 6;
  if (size_px > 96) size_px = 96;
  /* 显式字体名（非空且不是 Consolas）时按比例字体创建：中文走 Microsoft YaHei UI 这类字体，
     GDI 的字形回退在固定宽度字体下会把 CJK 渲染得很难看。 */
  if (name && name[0] && _stricmp(name, "Consolas") != 0) {
    if (MultiByteToWideChar(CP_UTF8, 0, name, -1, wname, 64) > 1) {
      face = wname;
      pitch = DEFAULT_PITCH | FF_DONTCARE;
    }
  }
  sl_win32_free_text_font();
  g_sl_win32_text_font = CreateFontW(-size_px, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
                                     OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
                                     pitch, face);
  if (!g_sl_win32_text_font)
    g_sl_win32_text_font = (HFONT)GetStockObject(ANSI_FIXED_FONT);
}

int sl_win32_resize(int w, int h)
{
  uint32_t *old = g_pixels;
  HBITMAP old_bm = g_hbm;
  int oldw = g_fb_w, oldh = g_fb_h;
  if (w < 160) w = 160;
  if (w > 2560) w = 2560;
  if (h < 120) h = 120;
  if (h > 1600) h = 1600;
  if (!sl_win32_create_dib(w, h))
    return 0;
  if (old && oldw > 0 && oldh > 0) {
    /* 把旧帧缓冲按最小公区拷贝过去，避免 resize 后闪黑 */
    int cw = oldw < w ? oldw : w;
    int ch = oldh < h ? oldh : h;
    for (int y = 0; y < ch; y++)
      memcpy(g_pixels + (size_t)y * w, old + (size_t)y * oldw, (size_t)cw * 4u);
  }
  if (old_bm)
    DeleteObject(old_bm);
  if (g_hwnd) {
    RECT rc = { 0, 0, w, h };
    AdjustWindowRect(&rc, WS_OVERLAPPEDWINDOW, FALSE);
    SetWindowPos(g_hwnd, NULL, 0, 0, rc.right - rc.left, rc.bottom - rc.top, SWP_NOMOVE | SWP_NOZORDER);
    InvalidateRect(g_hwnd, NULL, TRUE);
  }
  return 1;
}

void sl_win32_beep(int freq, int ms)
{
  if (sl_win32_headless())
    return;
  if (freq < 37) freq = 37;
  if (freq > 32767) freq = 32767;
  if (ms < 1) ms = 1;
  if (ms > 5000) ms = 5000;
  Beep((DWORD)freq, (DWORD)ms);
}

/* flags: 1=SND_ASYNC（不阻塞），2=SND_LOOP（需同时置 1）。返回 0=成功。 */
int sl_win32_play_sound(const char *path, int flags)
{
  wchar_t wpath[1024];
  DWORD fl = SND_FILENAME | SND_NODEFAULT;
  if (sl_win32_headless())
    return 0;
  if (!path || !path[0]) {
    PlaySoundW(NULL, NULL, SND_PURGE);
    return 0;
  }
  if (flags & 1) fl |= SND_ASYNC;
  if (flags & 2) fl |= SND_LOOP;
  if (MultiByteToWideChar(CP_UTF8, 0, path, -1, wpath, 1024) <= 0)
    return 1;
  return PlaySoundW(wpath, NULL, fl) ? 0 : 1;
}

int sl_win32_stop_sound(void)
{
  if (sl_win32_headless())
    return 0;
  PlaySoundW(NULL, NULL, SND_PURGE);
  return 0;
}

/* ---- 即时模式控件 --------------------------------------------------------
 * 全部画在帧缓冲上，不创建子窗口：GDI 与 D3D12 交换链两条渲染路径都可用。
 * 约定：每帧先 win32.pollEvents()，再调用这些 API，最后 win32.present()。
 * 点击边沿在 poll_events 里算好；一次点击只被第一个命中的控件消费。
 */
static int sl_ui_hit(int x, int y, int w, int h)
{
  return g_mouse_x >= x && g_mouse_x < x + w && g_mouse_y >= y && g_mouse_y < y + h;
}

static void sl_ui_frame(int x, int y, int w, int h, int hover, int pressed)
{
  uint32_t fill = pressed ? 0xFF505050u : (hover ? 0xFF383838u : 0xFF282828u);
  sl_win32_fill_rect(x, y, w, h, fill);
  sl_win32_fill_rect(x, y, w, 1, 0xFF707070u);
  sl_win32_fill_rect(x, y + h - 1, w, 1, 0xFF101010u);
  sl_win32_fill_rect(x, y, 1, h, 0xFF707070u);
  sl_win32_fill_rect(x + w - 1, y, 1, h, 0xFF101010u);
}

static int sl_ui_take_click(int hit)
{
  if (hit && g_click_latch) {
    g_click_latch = 0;
    return 1;
  }
  return 0;
}

int sl_win32_ui_button(int x, int y, int w, int h, const char *label)
{
  int hover = sl_ui_hit(x, y, w, h);
  int down = hover && (g_mouse_buttons & 1);
  sl_ui_frame(x, y, w, h, hover, down);
  if (label && label[0])
    sl_win32_draw_text(x + 6, y + (h > 20 ? 5 : 2), 0xFFF0F0F0u, label);
  return sl_ui_take_click(hover);
}

int sl_win32_ui_menu(int x, int y, int w, int h, const char *label)
{
  int hover = sl_ui_hit(x, y, w, h);
  uint32_t fill = hover ? 0xFF3060A0u : 0xFF202020u;
  sl_win32_fill_rect(x, y, w, h, fill);
  sl_win32_fill_rect(x, y + h - 1, w, 1, 0xFF101010u);
  if (label && label[0])
    sl_win32_draw_text(x + 6, y + (h > 20 ? 5 : 2), 0xFFF0F0F0u, label);
  return sl_ui_take_click(hover);
}

/* items 用 '|' 分隔，例如 "苹果|香蕉|梨"；返回新选中项下标，未点击返回 -1。 */
int sl_win32_ui_listbox(int x, int y, int w, int h, const char *items, int selected)
{
  const int row_h = 18;
  int rows = h / row_h;
  int count = 0, i, start, row;
  const char *p;
  if (rows < 1) rows = 1;
  if (!items) items = "";
  for (p = items; *p; p++)
    if (*p == '|') count++;
  count++;
  start = selected - rows / 2;
  if (start < 0) start = 0;
  if (start > count - rows) start = count - rows;
  if (start < 0) start = 0;
  sl_win32_fill_rect(x, y, w, h, 0xFF181818u);
  sl_win32_fill_rect(x, y, w, 1, 0xFF707070u);
  sl_win32_fill_rect(x, y, 1, h, 0xFF707070u);
  sl_win32_fill_rect(x + w - 1, y, 1, h, 0xFF101010u);
  sl_win32_fill_rect(x, y + h - 1, w, 1, 0xFF101010u);
  for (i = 0; i < rows && start + i < count; i++) {
    const char *seg = items;
    int seg_i = 0, len = 0;
    int idx = start + i;
    int ry = y + i * row_h;
    int hover = sl_ui_hit(x, ry, w - 1, row_h);
    if (idx == selected)
      sl_win32_fill_rect(x + 1, ry, w - 2, row_h, 0xFF3060A0u);
    else if (hover)
      sl_win32_fill_rect(x + 1, ry, w - 2, row_h, 0xFF303030u);
    /* 找第 idx 段 */
    while (seg && seg_i < idx) {
      const char *bar = strchr(seg, '|');
      if (!bar) { seg = NULL; break; }
      seg = bar + 1;
      seg_i++;
    }
    if (seg) {
      const char *end = strchr(seg, '|');
      len = end ? (int)(end - seg) : (int)strlen(seg);
      if (len > 200) len = 200;
      {
        char buf[201];
        memcpy(buf, seg, (size_t)len);
        buf[len] = '\0';
        sl_win32_draw_text(x + 6, ry + 2, 0xFFF0F0F0u, buf);
      }
    }
  }
  row = (g_mouse_y - y) / row_h;
  if (row >= 0 && start + row < count && sl_ui_take_click(sl_ui_hit(x, y + row * row_h, w - 1, row_h)))
    return start + row;
  return -1;
}

/* ============================ 位图缩略图（win32.image） ============================
 * GDI 软件帧缓冲没有贴图能力，这里补一个最小的 BMP 加载 + 双线性缩放绘制：
 *   win32.image(path, x, y, w, h)
 * 同一路径只读一次（最多缓存 32 张），适合总表/启动器这类静态缩略图场景。 */
#define SL_W32_IMG_MAX 32
typedef struct {
  char path[260];
  int w, h;
  uint32_t *px; /* 0xAABBGGRR，与帧缓冲同格式 */
} SlW32Img;
static SlW32Img g_w32img[SL_W32_IMG_MAX];
static int g_w32img_n;

static uint32_t *sl_w32_load_bmp(const char *path, int *ow, int *oh)
{
  FILE *f = fopen(path, "rb");
  unsigned char *data = NULL;
  long sz;
  if (!f)
    return NULL;
  fseek(f, 0, SEEK_END);
  sz = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (sz <= 54) { fclose(f); return NULL; }
  data = (unsigned char *)malloc((size_t)sz);
  if (!data) { fclose(f); return NULL; }
  if (fread(data, 1, (size_t)sz, f) != (size_t)sz) { free(data); fclose(f); return NULL; }
  fclose(f);
  if (data[0] != 'B' || data[1] != 'M') { free(data); return NULL; }
  {
    unsigned int off = *(unsigned int *)(data + 10);
    int w = *(int *)(data + 18);
    int h = *(int *)(data + 22);
    int bpp = *(unsigned short *)(data + 28);
    int flip = h > 0;
    int aw = w < 0 ? -w : w;
    int ah = h < 0 ? -h : h;
    int rowBytes = ((aw * bpp + 31) / 32) * 4;
    uint32_t *out;
    int y, x;
    if ((bpp != 24 && bpp != 32) || aw <= 0 || ah <= 0 || aw > 8192 || ah > 8192 ||
        (size_t)off + (size_t)rowBytes * (size_t)ah > (size_t)sz) {
      free(data);
      return NULL;
    }
    out = (uint32_t *)malloc((size_t)aw * (size_t)ah * sizeof(uint32_t));
    if (!out) { free(data); return NULL; }
    for (y = 0; y < ah; y++) {
      int sy = flip ? (ah - 1 - y) : y;
      const unsigned char *srow = data + off + (size_t)sy * (size_t)rowBytes;
      uint32_t *drow = out + (size_t)y * (size_t)aw;
      for (x = 0; x < aw; x++) {
        const unsigned char *s = srow + (size_t)x * (size_t)(bpp / 8);
        drow[x] = 0xFF000000u | ((uint32_t)s[2] << 16) | ((uint32_t)s[1] << 8) | (uint32_t)s[0];
      }
    }
    free(data);
    *ow = aw;
    *oh = ah;
    return out;
  }
}

static SlW32Img *sl_w32_img_get(const char *path)
{
  int i;
  char norm[260];
  size_t n;
  if (!path || !path[0])
    return NULL;
  n = strlen(path);
  if (n >= sizeof(norm))
    n = sizeof(norm) - 1;
  memcpy(norm, path, n);
  norm[n] = '\0';
  for (i = 0; i < g_w32img_n; i++)
    if (strcmp(g_w32img[i].path, norm) == 0)
      return &g_w32img[i];
  if (g_w32img_n >= SL_W32_IMG_MAX)
    return NULL;
  {
    SlW32Img *e = &g_w32img[g_w32img_n];
    int w = 0, h = 0;
    uint32_t *px = sl_w32_load_bmp(norm, &w, &h);
    if (!px)
      return NULL;
    memcpy(e->path, norm, n + 1);
    e->w = w;
    e->h = h;
    e->px = px;
    g_w32img_n++;
    return e;
  }
}

/* 双线性缩放把缩略图拷进软件帧缓冲（带裁剪；越界安全）。 */
void sl_win32_ui_image(const char *path, int x, int y, int w, int h)
{
  SlW32Img *e = sl_w32_img_get(path);
  int xx, yy;
  if (!e || !g_pixels || w <= 0 || h <= 0)
    return;
  if (x >= g_fb_w || y >= g_fb_h || x + w <= 0 || y + h <= 0)
    return;
  for (yy = 0; yy < h; yy++) {
    int dy = y + yy;
    float fy, ty;
    int iy0, iy1;
    if ((unsigned)dy >= (unsigned)g_fb_h)
      continue;
    fy = ((float)yy + 0.5f) * (float)e->h / (float)h - 0.5f;
    if (fy < 0.0f) fy = 0.0f;
    iy0 = (int)fy;
    if (iy0 > e->h - 1) iy0 = e->h - 1;
    iy1 = iy0 + 1 < e->h ? iy0 + 1 : iy0;
    ty = fy - (float)iy0;
    {
      const uint32_t *r0 = e->px + (size_t)iy0 * (size_t)e->w;
      const uint32_t *r1 = e->px + (size_t)iy1 * (size_t)e->w;
      uint32_t *drow = g_pixels + (size_t)dy * (size_t)g_fb_w;
      for (xx = 0; xx < w; xx++) {
        int dx = x + xx;
        float fx, tx;
        int ix0, ix1;
        uint32_t c0, c1, c2, c3;
        int r, g, b;
        if ((unsigned)dx >= (unsigned)g_fb_w)
          continue;
        fx = ((float)xx + 0.5f) * (float)e->w / (float)w - 0.5f;
        if (fx < 0.0f) fx = 0.0f;
        ix0 = (int)fx;
        if (ix0 > e->w - 1) ix0 = e->w - 1;
        ix1 = ix0 + 1 < e->w ? ix0 + 1 : ix0;
        tx = fx - (float)ix0;
        c0 = r0[ix0]; c1 = r0[ix1]; c2 = r1[ix0]; c3 = r1[ix1];
        {
          float w00 = (1.0f - tx) * (1.0f - ty), w10 = tx * (1.0f - ty);
          float w01 = (1.0f - tx) * ty, w11 = tx * ty;
          r = (int)(((c0 >> 16) & 255) * w00 + ((c1 >> 16) & 255) * w10 +
                    ((c2 >> 16) & 255) * w01 + ((c3 >> 16) & 255) * w11);
          g = (int)(((c0 >> 8) & 255) * w00 + ((c1 >> 8) & 255) * w10 +
                    ((c2 >> 8) & 255) * w01 + ((c3 >> 8) & 255) * w11);
          b = (int)((c0 & 255) * w00 + (c1 & 255) * w10 + (c2 & 255) * w01 + (c3 & 255) * w11);
        }
        drow[dx] = 0xFF000000u | ((uint32_t)r << 16) | ((uint32_t)g << 8) | (uint32_t)b;
      }
    }
  }
}

/* 当前 exe 所在目录（UTF-8，静态缓冲）。 */
char *sl_win32_exe_dir(void)
{
  static char buf[512];
  wchar_t wpath[MAX_PATH];
  char utf8[MAX_PATH * 3];
  DWORD n = GetModuleFileNameW(NULL, wpath, MAX_PATH);
  while (n > 0 && wpath[n - 1] != L'\\')
    n--;
  if (n > 0)
    n--;
  wpath[n] = L'\0';
  if (WideCharToMultiByte(CP_UTF8, 0, wpath, -1, utf8, (int)sizeof(utf8), NULL, NULL) <= 0)
    utf8[0] = '\0';
  strncpy(buf, utf8, sizeof(buf) - 1);
  buf[sizeof(buf) - 1] = '\0';
  return buf;
}

/* ============================ 子窗口嵌入（win32.embed*） ============================
 * 场景是独立进程（自己的帧循环）。这里把它的顶层窗口 SetParent 到宿主窗口，
 * 视觉上等于「在同一个窗口里切换场景」，场景退出后宿主恢复列表。 */
static PROCESS_INFORMATION g_embed_pi;
static HANDLE g_embed_proc_handle = NULL;
static DWORD g_embed_pid = 0;
static HWND g_embed_child = NULL;
static int g_embed_active = 0;
static RECT g_embed_rect;
static HWND g_embed_btn = NULL;
static HANDLE g_embed_thread = NULL;
static volatile LONG g_embed_attached = 0;
static int g_embed_positioned = 0;
#define SL_EMBED_BTN_ID 0x5EED

void sl_win32_embed_close(void);

/* SEED_EMBED_LOG=<path> 时把嵌入过程写日志，便于排查跨进程 SetParent 问题。 */
static void sl_embed_log(const char *fmt, ...)
{
  static FILE *fp = NULL;
  static int tried = 0;
  va_list ap;
  if (!tried) {
    const char *p = getenv("SEED_EMBED_LOG");
    tried = 1;
    if (p && p[0])
      fp = fopen(p, "a");
  }
  if (!fp)
    return;
  va_start(ap, fmt);
  vfprintf(fp, fmt, ap);
  va_end(ap);
  fflush(fp);
}

static void sl_embed_log(const char *fmt, ...);

static BOOL CALLBACK sl_embed_enum_cb(HWND h, LPARAM lp)
{
  DWORD pid = 0;
  wchar_t cls[128];
  GetWindowThreadProcessId(h, &pid);
  if (pid != (DWORD)lp)
    return TRUE;
  if (GetWindow(h, GW_OWNER) != NULL)
    return TRUE;
  if (GetWindowLongW(h, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)
    return TRUE;
  /* 只认 SeedLang 运行时窗口类：同进程里还有 CUDA/DXGI 的隐藏辅助窗口，
     抓错一个就会挂载到看不见的窗口上。隐藏窗口也接受（场景是 SW_HIDE 启动的）。 */
  GetClassNameW(h, cls, 128);
  if (wcscmp(cls, L"SeedClcWndClass") != 0)
    return TRUE;
  g_embed_child = h;
  sl_embed_log("attach target hwnd=%p vis=%d\n", (void *)h, IsWindowVisible(h) ? 1 : 0);
  return FALSE;
}

/* 启动场景并把窗口嵌入 (x,y,w,h)；返回 1=已提交, 0=失败 */
int sl_win32_embed_launch(const char *exe, const char *cwd, int x, int y, int w, int h)
{
  STARTUPINFOW si;
  wchar_t wexe[MAX_PATH];
  wchar_t wcwd[MAX_PATH];
  if (g_embed_active)
    sl_win32_embed_close();
  if (!exe || !exe[0])
    return 0;
  if (MultiByteToWideChar(CP_UTF8, 0, exe, -1, wexe, MAX_PATH) <= 0)
    return 0;
  if (cwd && cwd[0])
    MultiByteToWideChar(CP_UTF8, 0, cwd, -1, wcwd, MAX_PATH);
  else
    wcwd[0] = L'\0';
  memset(&si, 0, sizeof(si));
  si.cb = sizeof(si);
  memset(&g_embed_pi, 0, sizeof(g_embed_pi));
  g_embed_child = NULL;
  InterlockedExchange(&g_embed_attached, 0);
  g_embed_positioned = 0;
  g_embed_pid = 0;
  g_embed_rect.left = x;
  g_embed_rect.top = y;
  g_embed_rect.right = x + w;
  g_embed_rect.bottom = y + h;
  if (!CreateProcessW(wexe, NULL, NULL, NULL, FALSE, CREATE_NEW_PROCESS_GROUP, NULL,
                      (cwd && cwd[0]) ? wcwd : NULL, &si, &g_embed_pi))
    return 0;
  g_embed_proc_handle = g_embed_pi.hProcess;
  g_embed_pid = g_embed_pi.dwProcessId;
  g_embed_active = 1;
  sl_embed_log("launch ok pid=%lu exe=%s\n", (unsigned long)g_embed_pid, exe);
  return 1;
}

/* 0=没有嵌入场景 / 1=运行中 / 2=已退出（已清理） */
/* 后台挂载线程：SetParent 会同步给子窗口发消息；场景启动期 UI 线程在编译着色器，
   直接在主循环里调用会把宿主一起卡住。放到线程里做，主循环继续画「正在启动」遮罩。 */
static HWND g_embed_pending = NULL;

static void sl_embed_move_async(HWND child)
{
  /* MoveWindow/ShowWindow 会同步给子窗口发消息；场景启动期 UI 线程在编译着色器，
     同步调用会把宿主一起卡住。这里全部改成异步投递。 */
  SetWindowPos(child, NULL, g_embed_rect.left, g_embed_rect.top,
               g_embed_rect.right - g_embed_rect.left, g_embed_rect.bottom - g_embed_rect.top,
               SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
  ShowWindowAsync(child, SW_SHOW);
}

static DWORD WINAPI sl_embed_attach_thread(LPVOID param)
{
  HWND child = (HWND)param;
  /* 先藏起来并挪到屏幕外，用户看不到它以独立窗口出现 */
  ShowWindowAsync(child, SW_HIDE);
  SetWindowPos(child, NULL, -30000, -30000, 0, 0,
               SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
  {
    LONG style = GetWindowLongW(child, GWL_STYLE);
    LONG ex = GetWindowLongW(child, GWL_EXSTYLE);
    style &= ~(WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX |
               WS_MAXIMIZEBOX | WS_OVERLAPPED | WS_BORDER | WS_DLGFRAME);
    SetWindowLongW(child, GWL_STYLE, style | WS_CHILD | WS_VISIBLE);
    ex &= ~(WS_EX_APPWINDOW | WS_EX_CLIENTEDGE | WS_EX_WINDOWEDGE);
    SetWindowLongW(child, GWL_EXSTYLE, ex);
  }
  SetParent(child, g_hwnd);   /* 阻塞点：等场景 UI 线程空闲 */
  SetWindowPos(child, NULL, g_embed_rect.left, g_embed_rect.top,
               g_embed_rect.right - g_embed_rect.left, g_embed_rect.bottom - g_embed_rect.top,
               SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
  ShowWindowAsync(child, SW_SHOW);
  InterlockedExchange(&g_embed_attached, 1);
  return 0;
}

int sl_win32_embed_state(void)
{
  if (!g_embed_active)
    return 0;
  if (!g_embed_child && g_embed_pid) {
    EnumWindows(sl_embed_enum_cb, (LPARAM)g_embed_pid);
    if (g_embed_child) {
      ShowWindowAsync(g_embed_child, SW_HIDE);
      if (!g_embed_thread)
        g_embed_thread = CreateThread(NULL, 0, sl_embed_attach_thread, (LPVOID)g_embed_child, 0, NULL);
    }
  }
  if (g_embed_attached && g_embed_child) {
    if (!g_embed_btn) {
      g_embed_btn = CreateWindowExW(0, L"BUTTON", L"\u2190 返回总表 (Esc)",
                                    WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
                                    0, 0, 168, 30, g_hwnd,
                                    (HMENU)(INT_PTR)SL_EMBED_BTN_ID,
                                    GetModuleHandleW(NULL), NULL);
    }
    SetWindowPos(g_embed_child, NULL, g_embed_rect.left, g_embed_rect.top,
                 g_embed_rect.right - g_embed_rect.left, g_embed_rect.bottom - g_embed_rect.top,
                 SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    if (!IsWindowVisible(g_embed_child))
      ShowWindowAsync(g_embed_child, SW_SHOW);
    if (g_embed_btn)
      SetWindowPos(g_embed_btn, HWND_TOP,
                   g_embed_rect.right - g_embed_rect.left - 178, 10, 168, 30,
                   SWP_NOACTIVATE | SWP_SHOWWINDOW);
  }
  if (g_embed_proc_handle) {
    DWORD code = STILL_ACTIVE;
    if (!GetExitCodeProcess(g_embed_proc_handle, &code) || code != STILL_ACTIVE) {
      CloseHandle(g_embed_proc_handle);
      g_embed_proc_handle = NULL;
      g_embed_child = NULL;
      g_embed_attached = 0;
      g_embed_pid = 0;
      g_embed_active = 0;
      if (g_embed_btn) {
        DestroyWindow(g_embed_btn);
        g_embed_btn = NULL;
      }
      if (g_hwnd) {
        ShowWindowAsync(g_hwnd, SW_SHOW);
        InvalidateRect(g_hwnd, NULL, TRUE);
      }
      return 3;
    }
  }
  return g_embed_attached ? 2 : 1;
}

/* 宿主内容区变化时更新嵌入位置 */
void sl_win32_embed_resize(int x, int y, int w, int h)
{
  g_embed_rect.left = x;
  g_embed_rect.top = y;
  g_embed_rect.right = x + w;
  g_embed_rect.bottom = y + h;
  if (g_embed_child)
    MoveWindow(g_embed_child, x, y, w, h, TRUE);
}

/* 结束嵌入场景（先发 WM_CLOSE，1 秒不退强制 Terminate） */
void sl_win32_embed_close(void)
{
  if (!g_embed_active)
    return;
  if (g_embed_child) {
    PostMessageW(g_embed_child, WM_CLOSE, 0, 0);
    if (g_embed_proc_handle) {
      DWORD waited = 0;
      DWORD code = STILL_ACTIVE;
      while (waited < 1000) {
        if (!GetExitCodeProcess(g_embed_proc_handle, &code) || code != STILL_ACTIVE)
          break;
        Sleep(20);
        waited += 20;
      }
    }
    SetParent(g_embed_child, NULL);
    ShowWindow(g_embed_child, SW_HIDE);
    g_embed_child = NULL;
  }
  if (g_embed_proc_handle) {
    DWORD code = STILL_ACTIVE;
    if (GetExitCodeProcess(g_embed_proc_handle, &code) && code == STILL_ACTIVE)
      TerminateProcess(g_embed_proc_handle, 0);
    CloseHandle(g_embed_proc_handle);
    g_embed_proc_handle = NULL;
  }
  if (g_embed_btn) {
    DestroyWindow(g_embed_btn);
    g_embed_btn = NULL;
  }
  g_embed_pid = 0;
  g_embed_active = 0;
  if (g_hwnd)
    InvalidateRect(g_hwnd, NULL, TRUE);
}

int sl_win32_poll_events(void)
{
  MSG msg;
  g_sl_win32_poll_used = 1;
  if (sl_win32_gallery_mode) {
    int esc = (GetAsyncKeyState(VK_ESCAPE) & 0x8000) != 0;
    if (esc && !g_gallery_esc_down) {
      g_gallery_esc_down = 1;
      return 0;
    }
    if (!esc)
      g_gallery_esc_down = 0;
  }
  while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
    if (msg.message == WM_QUIT) {
      g_sl_win32_quit = 1;
      return 0;
    }
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  return g_sl_win32_quit ? 0 : 1;
}

void sl_win32_present(void)
{
  if (!g_hwnd)
    return;
  if (g_dirty_active && g_dirty_x0 < g_dirty_x1 && g_dirty_y0 < g_dirty_y1) {
    RECT r;
    r.left = g_dirty_x0 < 0 ? 0 : g_dirty_x0;
    r.top = g_dirty_y0 < 0 ? 0 : g_dirty_y0;
    r.right = g_dirty_x1 > g_fb_w ? g_fb_w : g_dirty_x1;
    r.bottom = g_dirty_y1 > g_fb_h ? g_fb_h : g_dirty_y1;
    InvalidateRect(g_hwnd, &r, FALSE);
  } else {
    InvalidateRect(g_hwnd, NULL, FALSE);
  }
  if (sl_win32_autoclose_enabled() && !g_sl_win32_autoclose_timer_armed) {
    g_sl_win32_autoclose_timer_armed = 1;
    {
      char abuf[16];
      DWORD an = GetEnvironmentVariableA("SEED_WIN32_AUTOCLOSE_MS", abuf, sizeof(abuf));
      UINT ams = an > 0 ? (UINT)atoi(abuf) : 300;
      if (SetTimer(g_hwnd, SL_WIN32_TIMER_AUTOCLOSE, ams, NULL) == 0)
        g_sl_win32_autoclose_timer_armed = 0;
    }
  }
}

static int sl_win32_autoclose_enabled(void)
{
  char buf[16];
  DWORD n = GetEnvironmentVariableA("SEED_WIN32_AUTOCLOSE", buf, sizeof(buf));
  return n > 0 && buf[0] == '1';
}

static LRESULT CALLBACK SlWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam)
{
  /* SEED_WIN32_MSGLOG=1: 打印进入 WndProc 的输入类消息（排查输入问题）。 */
  {
    static int msglog = -1;
    if (msglog < 0) {
      char b[16];
      DWORD n = GetEnvironmentVariableA("SEED_WIN32_MSGLOG", b, sizeof(b));
      msglog = (n > 0 && b[0] == '1') ? 1 : 0;
    }
    if (msglog) {
      int want = 0;
      if (msg >= WM_KEYFIRST && msg <= WM_KEYLAST) want = 1;
      else if (msg == WM_MOUSEMOVE || msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP ||
               msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP ||
               msg == WM_SIZE || msg == WM_SETFOCUS || msg == WM_KILLFOCUS ||
               msg == WM_ACTIVATE || msg == WM_DESTROY || msg == WM_TIMER)
        want = 1;
      if (want)
        fprintf(stdout, "[wndproc] msg=0x%04X wp=0x%llX lp=0x%llX\n",
                (unsigned)msg, (unsigned long long)wParam, (unsigned long long)lParam);
    }
  }
  switch (msg) {
  case WM_ERASEBKGND:
    return 1;
  case WM_SIZE:
    /* 可选：窗口被用户拉伸时同步重建帧缓冲（默认关，避免与显式 resize 打架）。 */
    if (sl_win32_env_int("SEED_WIN32_FOLLOW_SIZE", 0) != 0 && g_pixels) {
      int nw = LOWORD(lParam), nh = HIWORD(lParam);
      if (nw > 0 && nh > 0 && (nw != g_fb_w || nh != g_fb_h))
        sl_win32_resize(nw, nh);
    }
    return 0;
  case WM_CLOSE:
    DestroyWindow(hwnd);
    return 0;
  case WM_COMMAND:
    /* 覆盖按钮「返回总表」：直接结束嵌入场景并回到列表 */
    if (LOWORD(wParam) == SL_EMBED_BTN_ID) {
      sl_win32_embed_close();
      return 0;
    }
    break;

  case WM_KEYDOWN:
  case WM_SYSKEYDOWN: {
    unsigned vk = (unsigned)wParam;
    if (vk < 256) g_key_state[vk >> 5] |= (1u << (vk & 31));
    return 0;
  }
  case WM_KEYUP:
  case WM_SYSKEYUP: {
    unsigned vk = (unsigned)wParam;
    if (vk < 256) g_key_state[vk >> 5] &= ~(1u << (vk & 31));
    return 0;
  }
  /* 按钮消息里也带坐标：某些输入路径（触摸板轻点、程序化 PostMessage、
     快速点按）只有 DOWN/UP 而没有先行 MOUSEMOVE，若不在这里同步，
     命中测试会用到上一次的旧坐标。 */
  case WM_LBUTTONDOWN:
    g_mouse_x = (int)(short)LOWORD(lParam);
    g_mouse_y = (int)(short)HIWORD(lParam);
    g_mouse_buttons |= 1;
    /* 即时模式控件的点击在消息里直接置位：即使 down/up 落在同一帧也不丢。 */
    g_click_latch = 1;
    return 0;
  case WM_LBUTTONUP:
    g_mouse_x = (int)(short)LOWORD(lParam);
    g_mouse_y = (int)(short)HIWORD(lParam);
    g_mouse_buttons &= ~1;
    return 0;
  case WM_RBUTTONDOWN:
    g_mouse_x = (int)(short)LOWORD(lParam);
    g_mouse_y = (int)(short)HIWORD(lParam);
    g_mouse_buttons |= 2;
    return 0;
  case WM_RBUTTONUP:
    g_mouse_x = (int)(short)LOWORD(lParam);
    g_mouse_y = (int)(short)HIWORD(lParam);
    g_mouse_buttons &= ~2;
    return 0;
  case WM_MBUTTONDOWN:
    g_mouse_x = (int)(short)LOWORD(lParam);
    g_mouse_y = (int)(short)HIWORD(lParam);
    g_mouse_buttons |= 4;
    return 0;
  case WM_MBUTTONUP:
    g_mouse_x = (int)(short)LOWORD(lParam);
    g_mouse_y = (int)(short)HIWORD(lParam);
    g_mouse_buttons &= ~4;
    return 0;
  case WM_MOUSEMOVE:
    g_mouse_x = (int)(short)LOWORD(lParam);
    g_mouse_y = (int)(short)HIWORD(lParam);
    return 0;
  case WM_MOUSEWHEEL:
    g_mouse_wheel += (int)(short)HIWORD(wParam);
    return 0;
  case WM_TIMER:
    if (wParam == SL_WIN32_TIMER_AUTOCLOSE && sl_win32_autoclose_enabled()) {
      /* 自动关闭前留一张截图，供 CI / 无显示器环境核对渲染结果。 */
      char bmpPath[512];
      DWORD bn = GetEnvironmentVariableA("SEED_WIN32_DUMP_BMP", bmpPath, sizeof(bmpPath));
      if (bn > 0 && bn < sizeof(bmpPath)) sl_win32_dump_bmp(bmpPath);
      PostQuitMessage(0);
    }
    return 0;
  case WM_PAINT: {
    PAINTSTRUCT ps;
    HDC hdc = BeginPaint(hwnd, &ps);
    if (sl_win32_gpu_owned) {
      /* 交换链自绘，GDI 只做一次空 BeginPaint/EndPaint 清掉无效区域。 */
      EndPaint(hwnd, &ps);
      return 0;
    }
    if (g_pixels && g_fb_w > 0 && g_fb_h > 0) {
      BITMAPINFO bi;
      memset(&bi, 0, sizeof(bi));
      bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
      bi.bmiHeader.biWidth = g_fb_w;
      bi.bmiHeader.biHeight = -g_fb_h;
      bi.bmiHeader.biPlanes = 1;
      bi.bmiHeader.biBitCount = 32;
      bi.bmiHeader.biCompression = BI_RGB;
      StretchDIBits(hdc, 0, 0, g_fb_w, g_fb_h, 0, 0, g_fb_w, g_fb_h, g_pixels, &bi,
                    DIB_RGB_COLORS, SRCCOPY);
    }
    EndPaint(hwnd, &ps);
    return 0;
  }
  case WM_DESTROY:
    g_sl_win32_quit = 1;
    sl_win32_free_text_font();
    if (g_hbm) {
      DeleteObject(g_hbm);
      g_hbm = NULL;
      g_pixels = NULL;
      g_fb_w = 0;
      g_fb_h = 0;
      sl_win32_fb_pixels = NULL;
      sl_win32_fb_w = 0;
      sl_win32_fb_h = 0;
    }
    PostQuitMessage(0);
    return 0;
  default:
    return DefWindowProcW(hwnd, msg, wParam, lParam);
  }
}

static BOOL sl_win32_register_class(HINSTANCE inst)
{
  WNDCLASSEXW wc;
  ATOM a;
  memset(&wc, 0, sizeof(wc));
  wc.cbSize = sizeof(wc);
  wc.style = CS_HREDRAW | CS_VREDRAW;
  wc.lpfnWndProc = SlWndProc;
  wc.hInstance = inst;
  wc.hCursor = LoadCursor(NULL, IDC_ARROW);
  wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
  wc.lpszClassName = L"SeedClcWndClass";
  a = RegisterClassExW(&wc);
  if (a == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS)
    return FALSE;
  return TRUE;
}

static int g_nCmdShow = SW_SHOW;

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE prev, PWSTR cmdline, int show)
{
  g_nCmdShow = show;
  MSG msg;
  int code;
  static char arg0[] = "seed";
  char *argv[] = { arg0 };
  (void)prev;
  (void)cmdline;
  (void)show;

  sl_win32_enable_dpi_awareness();
  timeBeginPeriod(1);
  SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS);
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
  SetProcessAffinityMask(GetCurrentProcess(), 0x1);

  if (!sl_win32_register_class(inst))
    return 1;

  /* 帧缓冲尺寸可由 SEED_WIN32_W / SEED_WIN32_H 覆盖（默认仍是 640x480）。
     3D 软渲染需要更多像素，但也不能任由环境变量把 DIB 撑到几十 MB，
     所以夹在 160..2560 x 120..1600。 */
  {
    int want_w = (int)sl_win32_env_int("SEED_WIN32_W", SL_WIN32_FB_W);
    int want_h = (int)sl_win32_env_int("SEED_WIN32_H", SL_WIN32_FB_H);
    if (want_w < 160) want_w = 160;
    if (want_w > 2560) want_w = 2560;
    if (want_h < 120) want_h = 120;
    if (want_h > 1600) want_h = 1600;
    g_fb_w = want_w;
    g_fb_h = want_h;
  }

  {
    RECT rc = { 0, 0, g_fb_w, g_fb_h };
    AdjustWindowRect(&rc, WS_OVERLAPPEDWINDOW, FALSE);
    g_hwnd = CreateWindowExW(0, L"SeedClcWndClass", L"Seed CLC", WS_OVERLAPPEDWINDOW,
                             CW_USEDEFAULT, CW_USEDEFAULT, rc.right - rc.left, rc.bottom - rc.top,
                             NULL, NULL, inst, NULL);
  }
  if (!g_hwnd)
    return 2;

  if (!sl_win32_create_dib(g_fb_w, g_fb_h)) {
    DestroyWindow(g_hwnd);
    g_hwnd = NULL;
    return 3;
  }

  ShowWindow(g_hwnd, g_nCmdShow);   /* 遵循 STARTUPINFO 的 nCmdShow：SW_HIDE 启动时由宿主显示 */
  UpdateWindow(g_hwnd);

  code = sl_user_main(1, argv);

  {
    int exitCode = 0;
    if (!g_sl_win32_poll_used) {
      for (;;) {
        int r = (int)GetMessageW(&msg, NULL, 0, 0);
        if (r == 0) {
          exitCode = (int)msg.wParam;
          break;
        }
        if (r < 0) {
          g_hwnd = NULL;
          return 4;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
      }
    } else {
      while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) {
          exitCode = (int)msg.wParam;
          break;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
      }
    }
    g_hwnd = NULL;
    (void)code;
    timeEndPeriod(1);
    SetPriorityClass(GetCurrentProcess(), NORMAL_PRIORITY_CLASS);
    SetProcessAffinityMask(GetCurrentProcess(), (DWORD_PTR)-1);
    return exitCode;
  }
}
