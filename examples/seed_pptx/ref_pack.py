# -*- coding: utf-8 -*-
"""对照实验：用 python zipfile 把同样的部件打包（deflate/store），
用来区分「XML 结构问题」与「Seed 打包问题」。
"""
import json
import sys
import zipfile

src = r"G:\Seed\examples\seed_pptx\parts.json"
out = sys.argv[1] if len(sys.argv) > 1 else r"G:\Seed\tmp\pptxprobe\ref_deflate.pptx"
method = sys.argv[2] if len(sys.argv) > 2 else "deflate"

parts = json.load(open(src, encoding="utf-8"))
comp = zipfile.ZIP_STORED if method == "store" else zipfile.ZIP_DEFLATED
with zipfile.ZipFile(out, "w", comp) as z:
    for p in parts:
        z.writestr(p["name"], p["body"].encode("ascii"))
print("wrote", out, method, len(parts), "parts")
