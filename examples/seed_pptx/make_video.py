# -*- coding: utf-8 -*-
"""渲染 6 秒「Seed 射击游戏」循环画面并编码 H.264 mp4（v2：更亮、更热闹）。

产出 assets/game_loop.mp4（1280x720 / 30fps / 180 帧 / 无音轨 / faststart）
     assets/game_poster.png（封面帧）
"""

import math
import os
import random
import shutil
import subprocess

from PIL import Image, ImageDraw, ImageFilter, ImageFont

import imageio_ffmpeg

OUT = r"G:\Seed\examples\seed_pptx\assets"
FRAMES = r"G:\Seed\examples\seed_pptx\frames"
W, H, FPS, SECONDS = 1280, 720, 30, 6
N = FPS * SECONDS

os.makedirs(OUT, exist_ok=True)
os.makedirs(FRAMES, exist_ok=True)

FONT_PATH = r"C:\Windows\Fonts\consola.ttf"
def font(sz):
    return ImageFont.truetype(FONT_PATH, sz) if os.path.exists(FONT_PATH) else ImageFont.load_default()

F_BIG, F_MID, F_SM = font(28), font(19), font(15)

C_TEAL = (78, 205, 196)
C_GOLD = (255, 209, 102)
C_RED = (255, 107, 107)
C_WHITE = (236, 246, 255)
C_DIM = (118, 146, 178)
C_VIOLET = (139, 124, 255)

random.seed(7)

# ---------- 静态背景 ----------
def make_background():
    bg = Image.new("RGB", (W, H))
    d = ImageDraw.Draw(bg)
    for y in range(H):
        t = y / H
        d.line([(0, y), (W, y)], fill=(int(8 + 10 * t), int(12 + 26 * t), int(22 + 58 * t)))
    return bg


BG = make_background()

stars = []
for count, speed, size, bright in [(120, 0.7, 1, 120), (80, 1.8, 1, 190), (42, 3.6, 2, 245)]:
    for _ in range(count):
        stars.append({"x": random.uniform(0, W), "y": random.uniform(0, H),
                      "v": speed, "s": size, "c": bright})

# ---------- 扫描线 / 暗角（做成静态素材，逐帧叠加） ----------
scan_mask = Image.new("L", (W, H), 0)
sd = ImageDraw.Draw(scan_mask)
for y in range(0, H, 2):
    sd.line([(0, y), (W, y)], fill=46)

vign = Image.new("L", (W, H), 0)
ImageDraw.Draw(vign).ellipse([-W * 0.3, -H * 0.3, W * 1.3, H * 1.3], fill=255)
vign = vign.filter(ImageFilter.GaussianBlur(170)).point(lambda v: 168 + v * 87 // 255)
DARK = Image.new("RGB", (W, H), (0, 0, 0))

PLAYER_Y = 600
bullets, enemies, booms = [], [], []
score, hp = 0, 100
frames = []

for f in range(N):
    t = f / FPS
    img = BG.copy()
    d = ImageDraw.Draw(img)

    # 星点
    for st in stars:
        st["y"] += st["v"]
        if st["y"] > H:
            st["y"] -= H
            st["x"] = random.uniform(0, W)
        d.ellipse([st["x"], st["y"], st["x"] + st["s"], st["y"] + st["s"]],
                  fill=(st["c"], st["c"], min(255, st["c"] + 10)))

    # 地平线网格
    hy = 648
    for i in range(10):
        y = hy + int((H - hy) * (i / 10) ** 1.6)
        d.line([(0, y), (W, y)], fill=(30, 56, 86))
    for i in range(-10, 11):
        d.line([(W // 2 + i * 34, hy), (W // 2 + i * 300, H)], fill=(26, 48, 76))

    px = W // 2 + math.sin(t * math.pi * 0.85) * 170
    thrust = 6 + 4 * math.sin(t * 46)

    if f % 9 == 0:
        bullets.append({"x": px, "y": PLAYER_Y - 34})
        if f % 27 == 0:  # 三连发
            bullets.append({"x": px - 16, "y": PLAYER_Y - 26})
            bullets.append({"x": px + 16, "y": PLAYER_Y - 26})
    if f % 13 == 0:
        enemies.append({"x": random.uniform(100, W - 100), "y": -40,
                        "vy": random.uniform(2.2, 3.6), "ph": random.uniform(0, 6.28)})
        score += 5

    # 子弹
    keep = []
    for b in bullets:
        b["y"] -= 17
        if b["y"] > -26:
            d.line([(b["x"], b["y"]), (b["x"], b["y"] + 20)], fill=C_WHITE, width=2)
            d.ellipse([b["x"] - 3, b["y"] - 3, b["x"] + 3, b["y"] + 3], fill=(170, 255, 245))
            keep.append(b)
    bullets = keep

    # 敌机
    aliens = []
    for e in enemies:
        e["y"] += e["vy"]
        e["x"] += math.sin(t * 2.6 + e["ph"]) * 2.0
        if e["y"] > H - 40:
            hp = max(0, hp - 6)
            continue
        hit = None
        for b in bullets:
            if abs(b["x"] - e["x"]) < 26 and abs(b["y"] - e["y"]) < 26:
                hit = b
                break
        if hit:
            bullets.remove(hit)
            score += 40
            booms.append({"x": e["x"], "y": e["y"], "life": 20,
                          "parts": [(random.uniform(-1, 1), random.uniform(-1, 1)) for _ in range(10)]})
            continue
        s = 20
        d.polygon([(e["x"], e["y"] - s), (e["x"] + s, e["y"] - 2), (e["x"], e["y"] + s),
                   (e["x"] - s, e["y"] - 2)], outline=C_RED, width=2)
        d.line([(e["x"] - s - 6, e["y"] - 2), (e["x"] + s + 6, e["y"] - 2)], fill=(200, 80, 80))
        d.ellipse([e["x"] - 5, e["y"] - 5, e["x"] + 5, e["y"] + 5], fill=C_GOLD)
        # 锁定框
        for cx, cy in [(-1, -1), (1, -1), (-1, 1), (1, 1)]:
            bx, by = e["x"] + cx * (s + 12), e["y"] + cy * (s + 12)
            d.line([(bx, by), (bx - cx * 8, by)], fill=C_TEAL)
            d.line([(bx, by), (bx, by - cy * 8)], fill=C_TEAL)
        aliens.append(e)
    enemies = aliens

    # 爆炸
    keepb = []
    for bo in booms:
        bo["life"] -= 1
        if bo["life"] <= 0:
            continue
        k = 1 - bo["life"] / 20
        r = 10 + 62 * k
        col = (int(255 - 70 * k), int(209 - 70 * k), int(102 + 80 * k))
        d.ellipse([bo["x"] - r, bo["y"] - r, bo["x"] + r, bo["y"] + r], outline=col, width=3)
        for (dx, dy) in bo["parts"]:
            pd = 12 + 80 * k
            d.ellipse([bo["x"] + dx * pd - 2, bo["y"] + dy * pd - 2,
                       bo["x"] + dx * pd + 2, bo["y"] + dy * pd + 2], fill=C_GOLD)
        keepb.append(bo)
    booms = keepb

    # 准星
    ccx, ccy = W // 2, 330
    d.line([(ccx - 16, ccy), (ccx - 5, ccy)], fill=(90, 130, 160))
    d.line([(ccx + 5, ccy), (ccx + 16, ccy)], fill=(90, 130, 160))
    d.line([(ccx, ccy - 16), (ccx, ccy - 5)], fill=(90, 130, 160))
    d.line([(ccx, ccy + 5), (ccx, ccy + 16)], fill=(90, 130, 160))

    # 玩家飞船
    d.polygon([(px, PLAYER_Y - 34), (px - 11, PLAYER_Y + 4), (px, PLAYER_Y - 4), (px + 11, PLAYER_Y + 4)],
              fill=(18, 38, 58), outline=(126, 240, 226), width=2)
    d.polygon([(px - 11, PLAYER_Y - 2), (px - 32, PLAYER_Y + 16), (px - 8, PLAYER_Y + 12)],
              fill=(16, 34, 52), outline=(90, 200, 190))
    d.polygon([(px + 11, PLAYER_Y - 2), (px + 32, PLAYER_Y + 16), (px + 8, PLAYER_Y + 12)],
              fill=(16, 34, 52), outline=(90, 200, 190))
    d.polygon([(px - 5, PLAYER_Y + 10), (px + 5, PLAYER_Y + 10), (px, PLAYER_Y + 22 + thrust)],
              fill=C_GOLD)
    d.ellipse([px - 20, PLAYER_Y + 6, px + 20, PLAYER_Y + 30], outline=(60, 120, 130))

    # HUD 顶栏
    d.rectangle([0, 0, W, 34], fill=(6, 10, 18))
    d.line([(0, 34), (W, 34)], fill=(30, 52, 78))
    d.text((40, 9), "SCORE %06d" % score, font=F_MID, fill=C_WHITE)
    d.text((300, 11), "SECTOR 07", font=F_SM, fill=C_DIM)
    d.text((470, 11), "SEEDLANG // WIN32 BUILD", font=F_SM, fill=C_TEAL)
    d.text((W - 250, 11), "HULL", font=F_SM, fill=C_DIM)
    d.rectangle([W - 200, 11, W - 40, 25], outline=(80, 108, 140))
    bw = int(156 * hp / 100)
    d.rectangle([W - 198, 13, W - 198 + bw, 23], fill=C_TEAL if hp > 40 else C_RED)

    # 底部波形
    d.line([(x, 702 + math.sin((x + f * 7) * 0.045) * 4) for x in range(0, W, 10)],
           fill=(44, 84, 116), width=2)

    # 后处理：扫描线 + 暗角
    img = Image.composite(DARK, img, scan_mask)
    img = Image.composite(img, DARK, vign)
    frames.append(img)

for i, img in enumerate(frames):
    img.save(os.path.join(FRAMES, "frame_%04d.png" % i))

frames[24].save(os.path.join(OUT, "game_poster.png"))

ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
mp4 = os.path.join(OUT, "game_loop.mp4")
subprocess.run([
    ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
    "-framerate", str(FPS), "-i", os.path.join(FRAMES, "frame_%04d.png"),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "high", "-level", "4.0",
    "-crf", "20", "-preset", "medium", "-g", str(FPS), "-movflags", "+faststart", "-an", mp4,
], check=True)

shutil.rmtree(FRAMES, ignore_errors=True)
print("mp4   :", mp4, os.path.getsize(mp4), "bytes")
print("poster:", os.path.getsize(os.path.join(OUT, "game_poster.png")), "bytes")
