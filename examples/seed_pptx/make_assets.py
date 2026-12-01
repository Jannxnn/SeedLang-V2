# -*- coding: utf-8 -*-
"""生成 PPT 用的视觉素材（PIL，无需网络 / ffmpeg）：
  assets/grid.png   全屏点阵网格（RGBA，透明底）
  assets/ring.gif   脉冲光环（循环动图，底色 #0B1020，贴在深色卡里）
  assets/scan.gif   扫描光带（循环动图，底色 #1B2440，嵌在信息面板）
  assets/thumbnail.jpeg  从参考 pptx 抽出的缩略图（二进制嵌入演示）
"""

import math
import os
import zipfile

from PIL import Image, ImageDraw, ImageFilter

OUT = r"G:\Seed\examples\seed_pptx\assets"
os.makedirs(OUT, exist_ok=True)


# ---------------- 点阵网格 ----------------
def make_grid(path, w=1920, h=1080, step=40, dot=1, alpha=30):
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    for y in range(step // 2, h, step):
        for x in range(step // 2, w, step):
            a = alpha
            # 右下更亮一点，制造方向感
            a = int(alpha * (0.45 + 0.55 * (x / w) * (y / h) * 2))
            a = max(6, min(70, a))
            d.ellipse([x - dot, y - dot, x + dot, y + dot], fill=(180, 210, 255, a))
    img.save(path)
    print("grid", path, img.size, os.path.getsize(path), "bytes")


# ---------------- 脉冲光环 ----------------
def ring_frame(size, phase, base_color=(78, 205, 196), accent=(139, 124, 255)):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    cx = cy = size / 2
    # 呼吸：半径与亮度随相位变化
    k = (math.sin(phase * 2 * math.pi) + 1) / 2          # 0..1
    r_inner = size * 0.30 + size * 0.015 * k
    glow_alpha = int(70 + 90 * k)
    # 外发光
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([cx - r_inner - 6, cy - r_inner - 6, cx + r_inner + 6, cy + r_inner + 6],
               outline=base_color + (glow_alpha,), width=10)
    glow = glow.filter(ImageFilter.GaussianBlur(9))
    img = Image.alpha_composite(img, glow)
    d = ImageDraw.Draw(img)
    # 主环（渐变感：用多段弧线近似）
    seg = 72
    for i in range(seg):
        a0 = i * (360 / seg)
        a1 = a0 + (360 / seg) * 1.1
        t = i / seg
        col = tuple(int(base_color[c] * (1 - t) + accent[c] * t) for c in range(3))
        d.arc([cx - r_inner, cy - r_inner, cx + r_inner, cy + r_inner],
              start=a0, end=a1, fill=col + (235,), width=4)
    # 内侧细环
    r2 = r_inner * 0.62
    d.arc([cx - r2, cy - r2, cx + r2, cy + r2],
          start=phase * 360, end=phase * 360 + 250, fill=base_color + (110,), width=2)
    # 环绕光点
    ang = phase * 2 * math.pi
    px = cx + math.cos(ang) * r_inner
    py = cy + math.sin(ang) * r_inner
    d.ellipse([px - 5, py - 5, px + 5, py + 5], fill=(255, 255, 255, 240))
    sparkle = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sparkle)
    sd.ellipse([px - 9, py - 9, px + 9, py + 9], fill=base_color + (150,))
    sparkle = sparkle.filter(ImageFilter.GaussianBlur(6))
    img = Image.alpha_composite(sparkle, img)
    return img


def make_ring_gif(path, size=440, frames=40, bg=(11, 16, 32), duration=60):
    canvas_frames = []
    for f in range(frames):
        phase = f / frames
        layer = ring_frame(size, phase)
        canvas = Image.new("RGB", (size, size), bg)
        canvas.paste(layer, (0, 0), layer)
        canvas_frames.append(canvas.convert("P", palette=Image.ADAPTIVE, colors=128))
    canvas_frames[0].save(path, save_all=True, append_images=canvas_frames[1:],
                          duration=duration, loop=0, optimize=True, disposal=1)
    print("ring", path, size, frames, "frames", os.path.getsize(path), "bytes")


# ---------------- 扫描光带 ----------------
def make_scan_gif(path, w=1200, h=180, frames=36, bg=(27, 36, 64), duration=55):
    frames_img = []
    for f in range(frames):
        t = f / frames
        img = Image.new("RGB", (w, h), bg)
        d = ImageDraw.Draw(img)
        # 细网格线
        for x in range(0, w, 30):
            d.line([(x, 0), (x, h)], fill=(52, 66, 100))
        # 扫描光带
        band_w = 220
        cx = int(-band_w + (w + band_w * 2) * t)
        for i in range(band_w):
            x = cx + i
            if 0 <= x < w:
                falloff = 1 - abs(i - band_w / 2) / (band_w / 2)
                a = int(120 * falloff ** 2)
                if a > 0:
                    d.line([(x, 0), (x, h)], fill=(78 + a // 2, 205, 196 + a // 4))
        # 顶部和底部的强调线
        d.line([(0, 1), (w, 1)], fill=(78, 205, 196))
        d.line([(0, h - 2), (w, h - 2)], fill=(139, 124, 255))
        frames_img.append(img.convert("P", palette=Image.ADAPTIVE, colors=96))
    frames_img[0].save(path, save_all=True, append_images=frames_img[1:],
                       duration=duration, loop=0, optimize=True, disposal=1)
    print("scan", path, w, h, "frames", frames, os.path.getsize(path), "bytes")


make_grid(os.path.join(OUT, "grid.png"))
make_ring_gif(os.path.join(OUT, "ring.gif"))
make_scan_gif(os.path.join(OUT, "scan.gif"))

# 缩略图：从参考 pptx 里抽出来，当成「二进制媒体」演示
src = r"G:\Seed\PPT示例_中文版.pptx"
with zipfile.ZipFile(src) as z:
    data = z.read("docProps/thumbnail.jpeg")
thumb_path = os.path.join(OUT, "thumbnail.jpeg")
with open(thumb_path, "wb") as f:
    f.write(data)
print("thumbnail", thumb_path, len(data), "bytes")


# ---------------- 游戏图标（给 OLE 附件当封面）----------------
def make_game_icon(path, size=256, bg=(13, 19, 36)):
    img = Image.new("RGB", (size, size), bg)
    d = ImageDraw.Draw(img)
    pad = 14
    d.rounded_rectangle([pad, pad, size - pad, size - pad], radius=26,
                        outline=(78, 205, 196), width=3)
    # 光晕
    glow_img = Image.new("RGB", (size, size), bg)
    gd = ImageDraw.Draw(glow_img)
    cx, cy = size // 2, size // 2
    gd.ellipse([cx - 58, cy - 58, cx + 58, cy + 58], fill=(40, 120, 120))
    glow_img = glow_img.filter(ImageFilter.GaussianBlur(22))
    img = Image.blend(img, glow_img, 0.55)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([pad, pad, size - pad, size - pad], radius=26,
                        outline=(78, 205, 196), width=3)
    # 播放三角
    t = [(cx - 26, cy - 38), (cx - 26, cy + 38), (cx + 40, cy)]
    d.polygon(t, fill=(255, 209, 102))
    img.save(path)
    print("icon", path, os.path.getsize(path), "bytes")

make_game_icon(os.path.join(OUT, "game_icon.png"))

# OLE 包内容：用 Seed 编译出来的游戏可执行文件
game_src = r"G:\Seed\examples__clc__raiden_win32.seed.exe"
if os.path.exists(game_src):
    dst = os.path.join(OUT, "oleObject1.bin")
    with open(game_src, "rb") as fi, open(dst, "wb") as fo:
        fo.write(fi.read())
    print("ole payload", dst, os.path.getsize(dst), "bytes")

print("\nassets:")
for name in sorted(os.listdir(OUT)):
    p = os.path.join(OUT, name)
    print("  %-18s %8d bytes" % (name, os.path.getsize(p)))
