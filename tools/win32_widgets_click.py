"""向 SEED_WIDGETS_PROBE 窗口注入三次点击，验证即时模式控件命中链路。

被 verify-clc-win32-widgets.js 调用；只依赖 ctypes（标准库）。
点击坐标与 examples/clc/win32_widgets_probe.seed 中的控件位置对应：
  按钮 OK       (100,60,120,30) -> (160, 75)
  菜单 File     (250,60,80,30)  -> (290, 75)
  列表框第二行  (100,110,200,90) -> (200,137)
"""
import ctypes
import ctypes.wintypes as wt
import time

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.FindWindowW.restype = wt.HWND
user32.FindWindowW.argtypes = [wt.LPCWSTR, wt.LPCWSTR]
user32.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]

WM_MOUSEMOVE = 0x0200
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
TITLE = "SEED_WIDGETS_PROBE"


def find_window(timeout=8.0):
    end = time.time() + timeout
    while time.time() < end:
        hwnd = user32.FindWindowW(None, TITLE)
        if hwnd:
            return hwnd
        time.sleep(0.05)
    raise SystemExit("window not found: " + TITLE)


def click(hwnd, x, y):
    lp = (y << 16) | (x & 0xFFFF)
    user32.PostMessageW(hwnd, WM_MOUSEMOVE, 0, lp)
    time.sleep(0.05)
    user32.PostMessageW(hwnd, WM_LBUTTONDOWN, 1, lp)
    time.sleep(0.20)
    user32.PostMessageW(hwnd, WM_LBUTTONUP, 0, lp)
    time.sleep(0.25)


def main():
    hwnd = find_window()
    time.sleep(0.3)
    click(hwnd, 160, 75)
    click(hwnd, 290, 75)
    click(hwnd, 200, 137)
    print("clicked 3 widgets")


if __name__ == "__main__":
    main()
