#!/usr/bin/env python3
"""逐像素对账两张 BMP（CUDA 算的图 vs D3D12 采回来的图）。

用法：
    python tools/texprobe-diff.py a.bmp b.bmp [--tol 1] [--dump-dir scratch]

判据：
    · 尺寸必须一致
    · 每个通道 |a-b| <= tol 视为通过（默认 1，留给 8-bit 舍入）
    · 报告最大差、平均差、超阈像素数、以及最差的前几个坐标

退出码 0 = 通过，1 = 超阈，2 = 读不了 / 尺寸不符。
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ppm2bmp import read_bmp


def main(argv):
    files = [a for a in argv[1:] if not a.startswith('-')]
    if len(files) < 2:
        print(__doc__)
        return 2
    tol = 1
    if '--tol' in argv:
        tol = int(argv[argv.index('--tol') + 1])

    wa, ha, pa = read_bmp(files[0])
    wb, hb, pb = read_bmp(files[1])
    if (wa, ha) != (wb, hb):
        print('尺寸不符: %dx%d vs %dx%d' % (wa, ha, wb, hb))
        return 2

    n = wa * ha
    worst = -1
    worst_at = []
    over = 0
    diffpx = 0
    total = 0
    hist = [0] * 8  # 差值分布 0,1,2,3,4,5,6,>=7

    for i in range(n):
        d = 0
        for c in range(3):
            v = abs(pa[i * 3 + c] - pb[i * 3 + c])
            total += v
            if v > d:
                d = v
        hist[min(d, 7)] += 1
        if d:
            diffpx += 1
        if d > tol:
            over += 1
        if d > worst:
            worst = d
            worst_at = [(i % wa, i // wa, pa[i * 3], pb[i * 3])]
        elif d == worst and len(worst_at) < 5:
            worst_at.append((i % wa, i // wa, pa[i * 3], pb[i * 3]))

    print('%s  vs  %s' % (files[0], files[1]))
    print('  尺寸      %dx%d  (%d 像素, %d 通道值)' % (wa, ha, n, n * 3))
    print('  最大差    %d' % worst)
    print('  平均差    %.6f' % (total / (n * 3.0)))
    print('  有差异像素 %d / %d  (%.4f%%)' % (diffpx, n, diffpx * 100.0 / n))
    print('  超阈(>%d)  %d  (%.4f%%)' % (tol, over, over * 100.0 / n))
    print('  差值分布  ' + '  '.join('%d:%d' % (k if k < 7 else 7, v) for k, v in enumerate(hist)))
    if worst > 0:
        print('  最差样本  ' + '  '.join('(%d,%d) %d->%d' % t for t in worst_at[:5]))
    print('  结论      ' + ('通过' if over == 0 else '不通过（%d 个像素超阈）' % over))
    return 0 if over == 0 else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
