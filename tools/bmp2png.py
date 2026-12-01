#!/usr/bin/env python3
"""把 32bpp BMP 转成 PNG（无第三方依赖，只用 zlib）。

用法：
    python tools/bmp2png.py in.bmp out.png

用于 GPU 后端的 backbuffer 回读验证：
    SEED_GPU_DUMP_BMP=x.bmp SEED_GPU_DUMP_FRAME=40 game.exe
    python tools/bmp2png.py x.bmp x.png
"""

import os
import struct
import sys
import zlib


def read_bmp(path):
    d = open(path, 'rb').read()
    if d[:2] != b'BM':
        raise SystemExit('%s 不是 BMP' % path)
    off = struct.unpack_from('<I', d, 10)[0]
    w, h = struct.unpack_from('<ii', d, 18)
    bpp = struct.unpack_from('<H', d, 28)[0]
    comp = struct.unpack_from('<I', d, 30)[0]
    if bpp != 32 or comp != 0:
        raise SystemExit('只支持未压缩 32bpp BMP（当前 %dbpp comp=%d）' % (bpp, comp))
    top_down = h < 0
    h = abs(h)
    stride = w * 4
    rows = []
    for y in range(h):
        sy = y if top_down else h - 1 - y
        base = off + sy * stride
        rows.append(d[base:base + stride])
    return w, h, rows


def write_png(path, w, h, rows):
    raw = bytearray()
    for r in rows:
        raw.append(0)  # filter: none
        # BMP 是 BGRA，PNG 要 RGB
        img = bytearray(len(r) // 4 * 3)
        img[0::3] = r[2::4]
        img[1::3] = r[1::4]
        img[2::3] = r[0::4]
        raw += img

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 9))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    src, dst = argv[1], argv[2]
    w, h, rows = read_bmp(src)
    write_png(dst, w, h, rows)
    print('%s -> %s  %dx%d  %.1f MB' % (src, dst, w, h, os.path.getsize(dst) / 1e6))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
