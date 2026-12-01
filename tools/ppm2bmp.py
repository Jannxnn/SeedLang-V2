#!/usr/bin/env python3
"""PPM(P6) <-> BMP 互转，无第三方依赖。

用法：
    python tools/ppm2bmp.py in.ppm out.bmp          # 默认 24bpp
    python tools/ppm2bmp.py in.ppm out.bmp --bpp 32 # D3D12 纹理上传更顺手

用途：CUDA 后端的 host 模板写的是 P6 PPM（8-bit），而 D3D12 的 gpu.tex()
只认 BMP —— 中间需要一次格式搬运。这里刻意不用 PIL：项目里 bmp2png.py
也是纯标准库，两者拼起来就是完整的「GPU 出图 -> 引擎采样」通道。

BMP 写成负高度（top-down），省掉 sl_gpu_load_bmp 里的翻转分支。
"""

import os
import struct
import sys


def read_ppm(path):
    """读 P6 二进制 PPM，返回 (w, h, rgb_bytes)。"""
    d = open(path, 'rb').read()
    if d[:2] != b'P6':
        raise SystemExit('%s 不是 P6 PPM（前两字节 %r）' % (path, d[:2]))

    pos = 2
    vals = []
    n = len(d)
    while len(vals) < 3:
        # 跳过空白
        while pos < n and d[pos] in b' \t\r\n':
            pos += 1
        # 跳过注释
        if pos < n and d[pos:pos + 1] == b'#':
            while pos < n and d[pos] not in b'\r\n':
                pos += 1
            continue
        start = pos
        while pos < n and d[pos] not in b' \t\r\n':
            pos += 1
        if start == pos:
            raise SystemExit('%s 头部解析失败（offset %d）' % (path, pos))
        vals.append(int(d[start:pos]))
    pos += 1  # 头部与像素之间恰好一个空白

    w, h, maxval = vals
    if maxval != 255:
        raise SystemExit('只支持 maxval=255（当前 %d）' % maxval)
    need = w * h * 3
    px = d[pos:pos + need]
    if len(px) != need:
        raise SystemExit('%s 像素数据不足：需要 %d，实际 %d' % (path, need, len(px)))
    return w, h, px


def read_bmp(path):
    """读 24/32bpp 未压缩 BMP，返回 (w, h, rgb_bytes)。行序统一成从上到下。"""
    d = open(path, 'rb').read()
    if d[:2] != b'BM':
        raise SystemExit('%s 不是 BMP' % path)
    off = struct.unpack_from('<I', d, 10)[0]
    w, h = struct.unpack_from('<ii', d, 18)
    bpp = struct.unpack_from('<H', d, 28)[0]
    comp = struct.unpack_from('<I', d, 30)[0]
    if bpp not in (24, 32) or comp != 0:
        raise SystemExit('只支持未压缩 24/32bpp BMP（当前 %dbpp comp=%d）' % (bpp, comp))
    top_down = h < 0
    h = abs(h)
    stride = ((w * bpp + 31) // 32) * 4
    out = bytearray(w * h * 3)
    for y in range(h):
        sy = y if top_down else h - 1 - y
        base = off + sy * stride
        for x in range(w):
            s = base + x * (bpp // 8)
            o = (y * w + x) * 3
            out[o + 0] = d[s + 2]
            out[o + 1] = d[s + 1]
            out[o + 2] = d[s + 0]
    return w, h, bytes(out)


def write_bmp(path, w, h, rgb, bpp=24):
    """写未压缩 BMP，负高度（top-down）。rgb 是从上到下的 RGB 三元组。"""
    if bpp not in (24, 32):
        raise SystemExit('bpp 只支持 24 或 32')
    stride = ((w * bpp + 31) // 32) * 4
    if len(rgb) != w * h * 3:
        raise SystemExit('像素数量不符')
    out = bytearray(stride * h)
    for y in range(h):
        row = y * stride
        for x in range(w):
            s = (y * w + x) * 3
            o = row + x * (bpp // 8)
            out[o + 0] = rgb[s + 2]
            out[o + 1] = rgb[s + 1]
            out[o + 2] = rgb[s + 0]
            if bpp == 32:
                out[o + 3] = 255
    info = struct.pack('<IiiHHIIiiII', 40, w, -h, 1, bpp, 0, stride * h, 2835, 2835, 0, 0)
    head = b'BM' + struct.pack('<IHHI', 14 + 40 + stride * h, 0, 0, 14 + 40)
    open(path, 'wb').write(head + info + bytes(out))


def write_ppm(path, w, h, rgb):
    open(path, 'wb').write(b'P6\n%d %d\n255\n' % (w, h) + rgb)


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    src, dst = argv[1], argv[2]
    bpp = 24
    if '--bpp' in argv:
        bpp = int(argv[argv.index('--bpp') + 1])
    if src.lower().endswith('.ppm'):
        w, h, rgb = read_ppm(src)
        write_bmp(dst, w, h, rgb, bpp)
    else:
        w, h, rgb = read_bmp(src)
        write_ppm(dst, w, h, rgb)
    print('%s -> %s  %dx%d  %.1f KB' % (src, dst, w, h, os.path.getsize(dst) / 1024.0))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
