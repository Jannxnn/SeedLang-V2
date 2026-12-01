"""截取窗口（含 D3D 内容）并直接写成 PNG。

用 PrintWindow + PW_RENDERFULLCONTENT，不依赖窗口是否在最前、也不受屏幕裁剪。
只依赖 ctypes 与 zlib，不需要 PIL。

用法：
    python tools/screenshot.py out.png --title "部分标题"
    python tools/screenshot.py out.png            # 全屏
"""
import ctypes
import ctypes.wintypes as wt
import struct
import sys
import time
import zlib

user = ctypes.WinDLL("user32", use_last_error=True)
gdi = ctypes.WinDLL("gdi32", use_last_error=True)

user.GetDC.restype = wt.HDC
user.GetDC.argtypes = [wt.HWND]
user.ReleaseDC.argtypes = [wt.HWND, wt.HDC]
user.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
user.GetWindowTextLengthW.argtypes = [wt.HWND]
user.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user.PrintWindow.argtypes = [wt.HWND, wt.HDC, wt.UINT]

gdi.CreateCompatibleDC.restype = wt.HDC
gdi.CreateCompatibleDC.argtypes = [wt.HDC]
gdi.CreateCompatibleBitmap.restype = wt.HBITMAP
gdi.CreateCompatibleBitmap.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int]
gdi.SelectObject.restype = wt.HGDIOBJ
gdi.SelectObject.argtypes = [wt.HDC, wt.HGDIOBJ]
gdi.BitBlt.argtypes = [wt.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HDC,
                       ctypes.c_int, ctypes.c_int, wt.DWORD]
gdi.DeleteObject.argtypes = [wt.HGDIOBJ]
gdi.DeleteDC.argtypes = [wt.HDC]
gdi.GetDIBits.argtypes = [wt.HDC, wt.HBITMAP, wt.UINT, wt.UINT, ctypes.c_void_p, ctypes.c_void_p, wt.UINT]
gdi.GetDIBits.restype = ctypes.c_int


class BMPHDR(ctypes.Structure):
    _fields_ = [
        ("biSize", wt.DWORD), ("biWidth", ctypes.c_long), ("biHeight", ctypes.c_long),
        ("biPlanes", wt.WORD), ("biBitCount", wt.WORD), ("biCompression", wt.DWORD),
        ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", ctypes.c_long),
        ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", wt.DWORD), ("biClrImportant", wt.DWORD),
    ]


class BMPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BMPHDR), ("bmiColors", wt.DWORD * 3)]


def write_png(path, w, h, rows):
    raw = b"".join(b"\x00" + row for row in rows)

    def chunk(tag, data):
        c = tag + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 6))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def find_window(part):
    ENUM = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    found = []

    def cb(h, _lp):
        n = user.GetWindowTextLengthW(h)
        if n:
            b = ctypes.create_unicode_buffer(n + 1)
            user.GetWindowTextW(h, b, n + 1)
            if part in b.value:
                found.append((h, b.value))
        return True

    user.EnumWindows(ENUM(cb), 0)
    return found


def grab(hwnd, path):
    r = wt.RECT()
    user.GetWindowRect(hwnd, ctypes.byref(r))
    w = r.right - r.left
    h = r.bottom - r.top
    if w <= 0 or h <= 0:
        print("bad window rect")
        return

    screen = user.GetDC(0)
    mem = gdi.CreateCompatibleDC(screen)
    bmp = gdi.CreateCompatibleBitmap(screen, w, h)
    old = gdi.SelectObject(mem, bmp)

    # PW_RENDERFULLCONTENT = 2：能抓到 D3D / 交换链内容
    ok = user.PrintWindow(hwnd, mem, 2)
    if not ok:
        gdi.BitBlt(mem, 0, 0, w, h, screen, r.left, r.top, 0x00CC0020)

    bi = BMPINFO()
    bi.bmiHeader.biSize = ctypes.sizeof(BMPHDR)
    bi.bmiHeader.biWidth = w
    bi.bmiHeader.biHeight = -h  # top-down
    bi.bmiHeader.biPlanes = 1
    bi.bmiHeader.biBitCount = 32
    bi.bmiHeader.biCompression = 0
    buf = ctypes.create_string_buffer(w * h * 4)
    got = gdi.GetDIBits(mem, bmp, 0, h, buf,
                        ctypes.cast(ctypes.pointer(bi), ctypes.c_void_p), 0)
    if got == 0:
        print("GetDIBits failed")
    data = buf.raw
    rows = []
    for y in range(h):
        base = y * w * 4
        row = bytearray(w * 3)
        for x in range(w):
            p = base + x * 4
            row[x * 3 + 0] = data[p + 2]
            row[x * 3 + 1] = data[p + 1]
            row[x * 3 + 2] = data[p]
        rows.append(bytes(row))

    gdi.SelectObject(mem, old)
    gdi.DeleteObject(bmp)
    gdi.DeleteDC(mem)
    user.ReleaseDC(0, screen)

    write_png(path, w, h, rows)
    print("%s %dx%d printwindow=%d" % (path, w, h, ok))


def main():
    out = sys.argv[1]
    part = None
    if "--title" in sys.argv:
        part = sys.argv[sys.argv.index("--title") + 1]
    if part:
        hits = find_window(part)
        if not hits:
            print("window not found:", part)
            sys.exit(1)
        hwnd = hits[0][0]
        user.ShowWindow(hwnd, 9)
        user.SetForegroundWindow(hwnd)
        time.sleep(0.25)
        grab(hwnd, out)
    else:
        grab(user.GetDesktopWindow(), out)


main()
