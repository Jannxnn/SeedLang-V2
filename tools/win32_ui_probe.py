"""向 Win32 UI 演示窗口注入鼠标/键盘消息，验证交互链路。

用法：python tools/win32_ui_probe.py counter|controls|canvas|telemetry
依赖：ctypes（标准库），不需要 Add-Type。
"""
import ctypes
import ctypes.wintypes as wt
import os
import subprocess
import sys
import time

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.FindWindowW.restype = wt.HWND
user32.FindWindowW.argtypes = [wt.LPCWSTR, wt.LPCWSTR]
user32.PostMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]

WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
WM_MOUSEMOVE = 0x0200
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_MOUSEWHEEL = 0x020A
WM_CLOSE = 0x0010

TITLE = "SEED//CORE — SeedLang CLC on Win32"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE = os.path.join(ROOT, "build", "win32_ui_demo.exe")


def find_window(timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        hwnd = user32.FindWindowW(None, TITLE)
        if hwnd:
            return hwnd
        time.sleep(0.05)
    raise SystemExit("window not found: " + TITLE)


def key(hwnd, vk, hold=0.18):
    user32.PostMessageW(hwnd, WM_KEYDOWN, vk, 0)
    time.sleep(hold)
    user32.PostMessageW(hwnd, WM_KEYUP, vk, 0)
    time.sleep(0.08)


def move(hwnd, x, y):
    user32.PostMessageW(hwnd, WM_MOUSEMOVE, 0, (y << 16) | (x & 0xFFFF))
    time.sleep(0.02)


def click(hwnd, x, y, hold=0.12):
    move(hwnd, x, y)
    user32.PostMessageW(hwnd, WM_LBUTTONDOWN, 1, (y << 16) | (x & 0xFFFF))
    time.sleep(hold)
    user32.PostMessageW(hwnd, WM_LBUTTONUP, 0, (y << 16) | (x & 0xFFFF))
    time.sleep(0.1)


def drag(hwnd, x0, y0, x1, y1, steps=12):
    move(hwnd, x0, y0)
    user32.PostMessageW(hwnd, WM_LBUTTONDOWN, 1, (y0 << 16) | (x0 & 0xFFFF))
    time.sleep(0.08)
    for i in range(1, steps + 1):
        x = x0 + (x1 - x0) * i // steps
        y = y0 + (y1 - y0) * i // steps
        move(hwnd, x, y)
        time.sleep(0.03)
    user32.PostMessageW(hwnd, WM_LBUTTONUP, 0, (y1 << 16) | (x1 & 0xFFFF))
    time.sleep(0.12)


def wheel(hwnd, notches, x=300, y=300):
    for _ in range(abs(notches)):
        delta = 120 if notches > 0 else -120
        user32.PostMessageW(hwnd, WM_MOUSEWHEEL, (delta & 0xFFFF) << 16, (y << 16) | (x & 0xFFFF))
        time.sleep(0.08)


def main():
    scenario = sys.argv[1] if len(sys.argv) > 1 else "counter"
    bmp = os.path.join(ROOT, "build", "ui_%s.bmp" % scenario)
    if os.path.exists(bmp):
        os.remove(bmp)

    env = dict(os.environ)
    env["SEED_WIN32_AUTOCLOSE"] = "1"
    env["SEED_WIN32_AUTOCLOSE_MS"] = "5200"
    env["SEED_WIN32_DUMP_BMP"] = bmp
    proc = subprocess.Popen([EXE], cwd=os.path.join(ROOT, "build"), env=env)

    hwnd = find_window()
    time.sleep(0.5)

    if scenario == "canvas":
        key(hwnd, 0x33)  # '3'
        time.sleep(0.3)
        drag(hwnd, 220, 150, 560, 230)
        drag(hwnd, 300, 200, 330, 400)
        drag(hwnd, 540, 130, 430, 390)
        wheel(hwnd, 3, 300, 200)
    elif scenario == "controls":
        key(hwnd, 0x32)  # '2'
        time.sleep(0.3)
        drag(hwnd, 200, 338, 520, 338)
        wheel(hwnd, 2, 400, 300)
        click(hwnd, 280, 386)  # 开关
        click(hwnd, 250, 250)  # 模式卡第三张
    elif scenario == "telemetry":
        key(hwnd, 0x34)  # '4'
        time.sleep(0.6)
    else:
        key(hwnd, 0x31)  # '1'
        time.sleep(0.3)
        click(hwnd, 594, 125)  # [+]
        click(hwnd, 594, 125)
        key(hwnd, 0x20)  # 空格
        key(hwnd, 0x20)
        click(hwnd, 156, 298)  # 自动递增

    proc.wait(timeout=20)
    print("exit=%s bmp=%s exists=%s" % (proc.returncode, bmp, os.path.exists(bmp)))


if __name__ == "__main__":
    main()
