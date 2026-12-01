#!/usr/bin/env python3
"""PNG -> 24 位 BMP（纯标准库）。

只覆盖本仓库自己产出的 PNG 子集：8 位、非交错、颜色类型 2(RGB) 或 6(RGBA)。
写出的 BMP 为自下而上的 24bpp，行按 4 字节对齐。

用法：
  python tools/png2bmp.py in.png out.bmp
"""

import struct
import sys
import zlib


def _paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def read_png(path):
    """返回 (w, h, rgb_bytes)，rgb 按行存储、顶行在前、每像素 3 字节。"""
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("不是 PNG")

    pos = 8
    w = h = bitdepth = ctype = None
    idat = []
    while pos < len(data):
        (ln,) = struct.unpack(">I", data[pos : pos + 4])
        typ = data[pos + 4 : pos + 8]
        body = data[pos + 8 : pos + 8 + ln]
        pos += 12 + ln
        if typ == b"IHDR":
            w, h, bitdepth, ctype, comp, filt, inter = struct.unpack(">IIBBBBB", body)
            if bitdepth != 8 or ctype not in (2, 6) or inter != 0:
                raise ValueError("只支持 8 位非交错 RGB/RGBA（got depth=%d type=%d inter=%d）"
                                 % (bitdepth, ctype, inter))
        elif typ == b"IDAT":
            idat.append(body)
        elif typ == b"IEND":
            break

    raw = zlib.decompress(b"".join(idat))
    nch = 3 if ctype == 2 else 4
    stride = w * nch
    out = bytearray(w * h * 3)
    prev = bytearray(stride)
    off = 0

    for y in range(h):
        f = raw[off]
        off += 1
        line = bytearray(raw[off : off + stride])
        off += stride
        if f == 1:
            for i in range(nch, stride):
                line[i] = (line[i] + line[i - nch]) & 0xFF
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif f == 3:
            for i in range(stride):
                a = line[i - nch] if i >= nch else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif f == 4:
            for i in range(stride):
                a = line[i - nch] if i >= nch else 0
                c = prev[i - nch] if i >= nch else 0
                line[i] = (line[i] + _paeth(a, prev[i], c)) & 0xFF
        elif f != 0:
            raise ValueError("未知滤波 %d" % f)

        base = y * w * 3
        if nch == 3:
            out[base : base + stride] = line
        else:
            for x in range(w):
                s = x * 4
                d = base + x * 3
                out[d : d + 3] = line[s : s + 3]
        prev = line

    return w, h, bytes(out)


def write_bmp24(path, w, h, rgb):
    row = (w * 3 + 3) & ~3
    pad = row - w * 3
    size = 54 + row * h
    hdr = bytearray(54)
    hdr[0:2] = b"BM"
    struct.pack_into("<I", hdr, 2, size)
    struct.pack_into("<I", hdr, 10, 54)
    struct.pack_into("<I", hdr, 14, 40)
    struct.pack_into("<i", hdr, 18, w)
    struct.pack_into("<i", hdr, 22, h)  # 正高度：自下而上
    struct.pack_into("<H", hdr, 26, 1)
    struct.pack_into("<H", hdr, 28, 24)
    struct.pack_into("<I", hdr, 34, row * h)

    with open(path, "wb") as f:
        f.write(hdr)
        blank = b"\x00" * pad
        for y in range(h - 1, -1, -1):
            base = y * w * 3
            src = rgb[base : base + w * 3]
            # RGB -> BGR
            bgr = bytearray(w * 3)
            bgr[0::3] = src[2::3]
            bgr[1::3] = src[1::3]
            bgr[2::3] = src[0::3]
            f.write(bgr)
            if pad:
                f.write(blank)


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    w, h, rgb = read_png(sys.argv[1])
    write_bmp24(sys.argv[2], w, h, rgb)
    print("%s -> %s  %dx%d" % (sys.argv[1], sys.argv[2], w, h))
    return 0


if __name__ == "__main__":
    sys.exit(main())
