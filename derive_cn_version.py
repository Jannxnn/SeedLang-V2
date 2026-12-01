# -*- coding: utf-8 -*-
"""由 make_intro_pptx.py 派生出全中文版本（装饰性英文全部换掉）。"""

src_path = r"G:\Seed\make_intro_pptx.py"
dst_path = r"G:\Seed\make_cn_pptx.py"

pairs = [
    ('"P Y T H O N · P P T"', '"中 文 · 演 示"'),
    ('"python-pptx · 本机示例"', '"本机脚本生成 · 中文版"'),
    ('"数据直接喂给 CategoryChartData"', '"数据直接写进图表自带的数据表"'),
    ('("环节", "工具", "产出"),', '("环节", "做法", "产出"),'),
    ('("生成", "python-pptx", ".pptx"),', '("生成", "本机库写脚本", "演示文件"),'),
    ('("校验", "reopen 读回", "文本/图表"),', '("校验", "重新读回核对", "文本与图表"),'),
    ('("渲染", "office_render", "图片复核"),', '("渲染", "转成图片看一遍", "排版复核"),'),
    ('("交付", "present", "卡片预览"),', '("交付", "交给主人", "文件卡片"),'),
    ('"python xxx.py → .pptx"', '"脚本 → 演示文件"'),
    ('"尺寸、配色、内容一次定死"', '"尺寸、配色、内容一次定好"'),
    ('Python做PPT示例.pptx', 'PPT示例_中文版.pptx'),
]

src = open(src_path, encoding="utf-8").read()
for a, b in pairs:
    if a not in src:
        raise SystemExit("missing pattern: " + a)
    src = src.replace(a, b)

open(dst_path, "w", encoding="utf-8").write(src)
print("written", dst_path)
