# -*- coding: utf-8 -*-
"""一次性补丁：给 build_deck_parts.py 加 OLE 附件、修封面 GIF 内缩、
把第 4 页右侧换成「双击启动游戏」的附件块，并让 rels / parts 支持 .bin。"""

P = r"G:\Seed\examples\seed_pptx\build_deck_parts.py"
src = open(P, encoding="utf-8").read()

# ---------- 1) OLE 图形框 helper ----------
HELPER = r'''
def ole_frame(sid, name, x, y, w, h, ole_rid, icon_rid):
    """OLE 附件（progId=Package）：双击在 PowerPoint 里解包启动。"""
    return (
        '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="%d" name="%s"/>'
        '<p:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></p:cNvGraphicFramePr>'
        '<p:nvPr/></p:nvGraphicFramePr>'
        '<p:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></p:xfrm>'
        '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole">'
        '<p:oleObj spid="_x0000_s1026" name="%s" r:id="%s" imgW="%d" imgH="%d" progId="Package">'
        '<p:embed/>'
        '<p:pic><p:nvPicPr><p:cNvPr id="%d" name="%s"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/>'
        '</p:cNvPicPr><p:nvPr/></p:nvPicPr>'
        '<p:blipFill><a:blip r:embed="%s"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'
        '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
        '</p:oleObj></a:graphicData></a:graphic></p:graphicFrame>'
        % (sid, name, emu(x), emu(y), emu(w), emu(h), name, ole_rid, emu(w), emu(h),
           sid + 1, name + "Icon", icon_rid, emu(w), emu(h))
    )


def bg(stops'''
assert "\ndef bg(stops" in src
src = src.replace("\ndef bg(stops", HELPER, 1)

# ---------- 2) 封面 GIF 内缩 ----------
src = src.replace(
    's1.append(pic(92, "RingAnim", 9.45, 1.12, 3.3, 3.3, "rId3"))',
    's1.append(pic(92, "RingAnim", 9.62, 1.29, 2.96, 2.96, "rId3"))')

# ---------- 3) 第 4 页右侧：OLE 游戏附件 ----------
old_ring = '''s4.append(shape(103, "RingR", 11.4, 1.05, 1.2, 1.2, "ellipse",
                line=clr(ACC2, 70000), line_w=19050, effects=glow(ACC2, 101600, 40000)))'''
new_block = '''s4.append(shape(103, "GamePlate", 10.5, 0.68, 2.15, 2.1, "roundRect", adj=9000,
                fill=clr("0D1324"), line=clr(ACC2, 32000), line_w=12700,
                effects=shadow(50800, 101600, 45000)))
s4.append(ole_frame(1040, "SeedGame", 10.72, 0.86, 1.72, 1.42, "rId4", "rId3"))
s4.append(textbox(1041, "GameCap", 10.5, 2.34, 2.15, 0.5, [
    {"text": "双击启动游戏", "sz": 9.5, "color": ACC2, "align": "ctr", "bold": True},
    {"text": "raiden_win32.exe", "sz": 9, "color": TXT_DIM, "align": "ctr", "face": "Consolas"}]))'''
assert old_ring in src
src = src.replace(old_ring, new_block)

# ---------- 4) 第 4 页文案 ----------
src = src.replace(
    '{"text": "ZIP / CRC32 / OOXML / PNG / GIF / 动画时间轴，全部手写 XML"',
    '{"text": "ZIP / CRC32 / OOXML / PNG / GIF / 动画 / OLE 附件，全部手写 XML"')

# ---------- 5) 第 4 页媒体清单 ----------
old_media = '''    [("grid.png", "rId2"), ("scan.gif", "rId3")],
    [("grid.png", "rId2")],
]'''
new_media = '''    [("grid.png", "rId2"), ("scan.gif", "rId3")],
    [("grid.png", "rId2"), ("game_icon.png", "rId3"), ("oleObject1.bin", "rId4")],
]'''
assert old_media in src
src = src.replace(old_media, new_media)

# ---------- 6) rels：区分 image / oleObject ----------
old_rel = '''    for fname, rid in media:
        rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/%s"/>' % (rid, fname))'''
new_rel = '''    for fname, rid in media:
        if fname.endswith(".bin"):
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/%s"/>' % (rid, fname))
        else:
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/%s"/>' % (rid, fname))'''
assert old_rel in src
src = src.replace(old_rel, new_rel)

# ---------- 7) 部件路径：media / embeddings ----------
old_parts = '''for fname in media_names:
    parts.append(("ppt/media/%s" % fname, None))'''
new_parts = '''for fname in media_names:
    if fname.endswith(".bin"):
        parts.append(("ppt/embeddings/%s" % fname, None))
    else:
        parts.append(("ppt/media/%s" % fname, None))'''
assert old_parts in src
src = src.replace(old_parts, new_parts)

# ---------- 8) Content_Types 加 bin ----------
old_ct = """    '<Default Extension="gif" ContentType="image/gif"/>'"""
new_ct = """    '<Default Extension="gif" ContentType="image/gif"/>'
    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>'"""
assert old_ct in src
src = src.replace(old_ct, new_ct)

open(P, "w", encoding="utf-8").write(src)
print("patched OK")
