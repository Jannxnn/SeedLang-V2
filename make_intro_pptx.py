# -*- coding: utf-8 -*-
"""生成一份演示用 PPT：python-pptx 能力示范。"""

from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.enum.shapes import MSO_SHAPE
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION

FONT = "Microsoft YaHei"
BG = RGBColor(0x12, 0x19, 0x2B)
CARD = RGBColor(0x1D, 0x26, 0x3D)
CARD2 = RGBColor(0x24, 0x2F, 0x4A)
ACCENT = RGBColor(0xFF, 0x7A, 0x59)
ACCENT2 = RGBColor(0x4E, 0xC1, 0xA8)
TEXT = RGBColor(0xF3, 0xF6, 0xFB)
MUTED = RGBColor(0xA8, 0xB5, 0xCA)

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)
BLANK = prs.slide_layouts[6]
W = prs.slide_width


def new_slide(fill=BG):
    s = prs.slides.add_slide(BLANK)
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = fill
    return s


def box(slide, x, y, w, h, text, size=18, bold=False, color=TEXT,
        align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, spacing=1.0, font=FONT):
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = True
    tf.vertical_anchor = anchor
    tf.margin_left = 0
    tf.margin_right = 0
    tf.margin_top = 0
    tf.margin_bottom = 0
    lines = text.split("\n")
    for i, line in enumerate(lines):
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = align
        p.line_spacing = spacing
        r = p.add_run()
        r.text = line
        r.font.size = Pt(size)
        r.font.bold = bold
        r.font.color.rgb = color
        r.font.name = font
    return tb


def rect(slide, x, y, w, h, fill, radius=None, line=None):
    shape_type = MSO_SHAPE.ROUNDED_RECTANGLE if radius else MSO_SHAPE.RECTANGLE
    shp = slide.shapes.add_shape(shape_type, Inches(x), Inches(y), Inches(w), Inches(h))
    shp.fill.solid()
    shp.fill.fore_color.rgb = fill
    if line:
        shp.line.color.rgb = line
        shp.line.width = Pt(1)
    else:
        shp.line.fill.background()
    shp.shadow.inherit = False
    if radius:
        shp.adjustments[0] = radius
    shp.text_frame.word_wrap = True
    return shp


def footer(slide, n):
    box(slide, 0.9, 6.85, 6, 0.3, "python-pptx · 本机示例", 11, False, MUTED)
    box(slide, W / 914400 - 1.6, 6.85, 0.7, 0.3, f"{n:02d}", 11, True, ACCENT,
        PP_ALIGN.RIGHT)


# ---------- 1 封面 ----------
s = new_slide()
rect(s, 0.9, 0.9, 0.09, 4.3, ACCENT)
box(s, 1.3, 0.95, 9.5, 0.4, "P Y T H O N · P P T", 14, True, ACCENT)
box(s, 1.3, 1.5, 10.5, 1.6, "用代码直接把 PPT 做出来", 54, True, TEXT)
box(s, 1.3, 3.05, 9.2, 1.9,
    "可编辑文字、原生图表、表格、形状与配色全部由脚本生成；\n"
    "改一个数字重新跑一遍，整份稿子同步更新。",
    20, False, MUTED, spacing=1.45)
rect(s, 1.3, 5.35, 3.1, 0.62, CARD2, radius=0.5)
box(s, 1.3, 5.47, 3.1, 0.4, "能，而且已经做好了", 15, True, ACCENT2, PP_ALIGN.CENTER)
box(s, 10.3, 5.3, 2.5, 0.9, "13.333 × 7.5\n16:9 宽屏", 12, False, MUTED, PP_ALIGN.RIGHT, spacing=1.4)
footer(s, 1)

# ---------- 2 能力清单 ----------
s = new_slide()
box(s, 0.9, 0.6, 11.5, 0.9, "能做的东西", 34, True, TEXT)
box(s, 0.9, 1.28, 11.5, 0.4, "全部是可编辑对象，不是图片贴图", 15, False, MUTED)

items = [
    ("可编辑文本", "字号、字重、颜色、行距、对齐逐个 run 控制"),
    ("原生图表", "柱状 / 折线 / 饼图带内嵌数据表，双击可改数据"),
    ("表格", "单元格样式、边框、列宽都能写死"),
    ("形状与版式", "圆角矩形、装饰条、渐变底色、精确到 Pt 的坐标"),
]
x0, y0 = 0.9, 2.05
for i, (t, d) in enumerate(items):
    col, row = i % 2, i // 2
    x = x0 + col * 5.9
    y = y0 + row * 2.28
    rect(s, x, y, 5.55, 1.95, CARD, radius=0.08)
    box(s, x + 0.42, y + 0.34, 4.7, 0.45, t, 21, True, TEXT)
    box(s, x + 0.42, y + 0.95, 4.7, 0.8, d, 14, False, MUTED, spacing=1.35)
    rect(s, x + 0.42, y + 1.62, 0.55, 0.045, ACCENT2)
footer(s, 2)

# ---------- 3 图表页 ----------
s = new_slide()
box(s, 0.9, 0.6, 8, 0.9, "原生图表：季度产出", 34, True, TEXT)
box(s, 0.9, 1.28, 8, 0.4, "数据直接喂给 CategoryChartData", 15, False, MUTED)

data = CategoryChartData()
data.categories = ["Q1", "Q2", "Q3", "Q4"]
data.add_series("稿件数", [14, 22, 19, 31])
data.add_series("返工数", [5, 6, 4, 7])
gf = s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED,
                        Inches(0.9), Inches(1.95), Inches(8.0), Inches(4.5), data)
chart = gf.chart
chart.has_title = False
chart.has_legend = True
chart.legend.position = XL_LEGEND_POSITION.TOP
chart.legend.include_in_layout = False
chart.legend.font.size = Pt(13)
chart.legend.font.color.rgb = MUTED
chart.legend.font.name = FONT
plot = chart.plots[0]
plot.gap_width = 70
plot.overlap = -12
chart.series[0].format.fill.solid()
chart.series[0].format.fill.fore_color.rgb = ACCENT
chart.series[1].format.fill.solid()
chart.series[1].format.fill.fore_color.rgb = ACCENT2
for ax in (chart.category_axis, chart.value_axis):
    ax.tick_labels.font.size = Pt(12)
    ax.tick_labels.font.color.rgb = MUTED
    ax.tick_labels.font.name = FONT
    ax.format.line.color.rgb = CARD2
chart.value_axis.major_gridlines.format.line.color.rgb = CARD2
chart.value_axis.major_gridlines.format.line.width = Pt(0.5)

rect(s, 9.25, 1.95, 3.2, 4.5, CARD, radius=0.06)
box(s, 9.6, 2.28, 2.6, 0.4, "要点", 15, True, ACCENT)
box(s, 9.6, 2.8, 2.55, 3.2,
    "· 两份系列同一张图\n\n· 图例、刻度、网格线\n  逐个属性可调\n\n"
    "· 换数据只改数组，\n  版式不用重排",
    13, False, TEXT, spacing=1.3)
footer(s, 3)

# ---------- 4 表格 + 流程 ----------
s = new_slide()
box(s, 0.9, 0.6, 11, 0.9, "表格与执行流程", 34, True, TEXT)
box(s, 0.9, 1.28, 11, 0.4, "左：原生表格；右：从脚本到成品的三步", 15, False, MUTED)

rows, cols = 5, 3
tbl_w, tbl_h = 6.4, 4.3
gframe = s.shapes.add_table(rows, cols, Inches(0.9), Inches(2.0),
                            Inches(tbl_w), Inches(tbl_h))
table = gframe.table
table.columns[0].width = Inches(2.2)
table.columns[1].width = Inches(2.4)
table.columns[2].width = Inches(1.8)
table.rows[0].height = Inches(0.8)
for r in range(1, rows):
    table.rows[r].height = Inches(0.87)
cells = [
    ("环节", "工具", "产出"),
    ("生成", "python-pptx", ".pptx"),
    ("校验", "reopen 读回", "文本/图表"),
    ("渲染", "office_render", "图片复核"),
    ("交付", "present", "卡片预览"),
]
for r, row in enumerate(cells):
    for c, val in enumerate(row):
        cell = table.cell(r, c)
        cell.text = val
        cell.fill.solid()
        cell.fill.fore_color.rgb = CARD2 if r == 0 else CARD
        cell.vertical_anchor = MSO_ANCHOR.MIDDLE
        cell.margin_left = Inches(0.16)
        p = cell.text_frame.paragraphs[0]
        p.alignment = PP_ALIGN.LEFT
        for run in p.runs:
            run.font.size = Pt(13)
            run.font.bold = (r == 0)
            run.font.color.rgb = ACCENT if r == 0 else TEXT
            run.font.name = FONT

steps = [("01", "写脚本", "尺寸、配色、内容一次定死"),
         ("02", "跑一遍", "python xxx.py → .pptx"),
         ("03", "看一眼", "渲染成图核对排版")]
for i, (n, t, d) in enumerate(steps):
    y = 2.0 + i * 1.22
    rect(s, 7.9, y, 4.55, 1.05, CARD, radius=0.12)
    box(s, 8.2, y + 0.28, 0.7, 0.5, n, 17, True, ACCENT)
    box(s, 8.9, y + 0.16, 3.3, 0.35, t, 16, True, TEXT)
    box(s, 8.9, y + 0.56, 3.35, 0.35, d, 12, False, MUTED)
footer(s, 4)

prs.save("G:/Seed/Python做PPT示例.pptx")
print("saved, slides =", len(prs.slides.__iter__.__self__._sldIdLst))
