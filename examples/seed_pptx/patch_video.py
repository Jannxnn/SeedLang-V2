# -*- coding: utf-8 -*-
"""补丁 v2：把封面右侧屏换成 game_loop.mp4（进入页面自动循环播放），
把 ring.gif 挪到收尾页，并给 timing 加 <p:video> 节点。"""

P = r"G:\Seed\examples\seed_pptx\build_deck_parts.py"
src = open(P, encoding="utf-8").read()

# ---------- 1) 视频 pic helper ----------
HELPER = r'''
def video_pic(sid, name, x, y, w, h, video_rid, media_rid, poster_rid):
    """视频：a:videoFile 给播放器，p14:media 给 2010+ 的媒体引用，封面用 poster。"""
    return (
        '<p:pic><p:nvPicPr><p:cNvPr id="%d" name="%s"/>'
        '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>'
        '<p:nvPr><a:videoFile r:link="%s"/>'
        '<p14:media xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" r:embed="%s"/>'
        '</p:nvPr></p:nvPicPr>'
        '<p:blipFill><a:blip r:embed="%s"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'
        '<p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        '<a:ln w="12700"><a:solidFill><a:srgbClr val="4ECDC4"><a:alpha val="45000"/></a:srgbClr>'
        '</a:solidFill></a:ln></p:spPr></p:pic>'
        % (sid, name, video_rid, media_rid, poster_rid, emu(x), emu(y), emu(w), emu(h))
    )


def ole_frame(sid'''
assert "\ndef ole_frame(sid" in src
src = src.replace("\ndef ole_frame(sid", HELPER, 1)

# ---------- 2) timing 支持 video 节点 ----------
old_timing_head = '''def timing_xml(anims):
    pars = []
    cid = 3
    for spid, delay in anims:
        pars.append(anim_par(cid, spid, delay))
        cid += 6
    return ('''
new_timing_head = '''def timing_xml(anims, video_spid=None):
    pars = []
    cid = 3
    for spid, delay in anims:
        pars.append(anim_par(cid, spid, delay))
        cid += 6
    video_xml = ""
    if video_spid is not None:
        video_xml = (
            '<p:video><p:cMediaNode vol="80000" showWhenStopped="0" numSld="1" '
            'showOnEntry="1" fullScreen="0"><p:cTn id="900" dur="indefinite" fill="hold" '
            'display="0" repeatCount="indefinite">'
            '<p:stCondLst><p:cond delay="0"/></p:stCondLst>'
            '<p:endCondLst><p:cond evt="onStopAudio" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl>'
            '</p:cond></p:endCondLst></p:cTn>'
            '<p:tgtEl><p:spTgt spid="%d"/></p:tgtEl></p:cMediaNode></p:video>' % video_spid
        )
    return ('''
assert old_timing_head in src
src = src.replace(old_timing_head, new_timing_head)

src = src.replace('''        '<p:childTnLst><p:seq concurrent="1" nextAc="seek">\'''',
                  '''        '<p:childTnLst>' + video_xml + '<p:seq concurrent="1" nextAc="seek">\'''')

# slide_xml 透传 video_spid
src = src.replace("def slide_xml(bg_xml, nodes, anims):",
                  "def slide_xml(bg_xml, nodes, anims, video_spid=None):")
src = src.replace("+ TRANSITION + timing_xml(anims) +",
                  "+ TRANSITION + timing_xml(anims, video_spid) +")

# ---------- 3) 封面：屏幕卡 + 视频 ----------
old_screen = '''s1.append(shape(13, "ScreenCard", 9.35, 1.02, 3.5, 3.5, "roundRect", adj=8000,
                fill=clr(SCREEN), line=clr("FFFFFF", 14000), line_w=12700,
                effects=shadow(63500, 120000, 50000)))
s1.append(pic(92, "RingAnim", 9.62, 1.29, 2.96, 2.96, "rId3"))'''
new_screen = '''s1.append(shape(13, "ScreenCard", 9.1, 1.02, 3.9, 2.78, "roundRect", adj=6500,
                fill=clr(SCREEN), line=clr(ACC2, 30000), line_w=12700,
                effects=shadow(63500, 120000, 50000)))
s1.append(video_pic(92, "GameVideo", 9.22, 1.14, 3.66, 2.06, "rId3", "rId4", "rId5"))
s1.append(textbox(93, "VideoTag", 9.1, 3.9, 3.9, 0.4, [
    {"text": "game_loop.mp4   ·   进入页面自动循环", "sz": 9.5, "color": TXT_DIM,
     "align": "ctr", "face": "Consolas"}]))'''
assert old_screen in src
src = src.replace(old_screen, new_screen)

# 去掉原 ring 标注（换成视频后不再需要那句）
old_tag = '''s1.append(textbox(21, "Corner", 9.4, 4.85, 3.4, 0.35, [
    {"text": "ring.gif  ·  40 帧循环", "sz": 10, "color": TXT_DIM, "align": "ctr",
     "face": "Consolas"}]))'''
if old_tag in src:
    src = src.replace(old_tag, "")

# 封面动画：92 变成视频（不放动画，交给 p:video 自动播），93 做淡入
src = src.replace("[(15, 0), (16, 120), (17, 260), (18, 460), (19, 620), (20, 740), (21, 860), (92, 0)]",
                  "[(15, 0), (16, 120), (17, 260), (18, 460), (19, 620), (20, 740), (93, 300)]")
src = src.replace("slide1 = slide_xml(bg([(0, BG_DEEP, None), (62, BG_WARM, None), (100, BG_MID, None)], 2700000), s1,\n                   [(15, 0), (16, 120), (17, 260), (18, 460), (19, 620), (20, 740), (93, 300)])",
                  "slide1 = slide_xml(bg([(0, BG_DEEP, None), (62, BG_WARM, None), (100, BG_MID, None)], 2700000), s1,\n                   [(15, 0), (16, 120), (17, 260), (18, 460), (19, 620), (20, 740), (93, 300)], video_spid=92)")

# ---------- 4) 收尾页：ring.gif 小屏 ----------
old_ringl = '''s4.append(shape(102, "RingL", 0.35, 3.3, 1.5, 1.5, "ellipse",
                line=clr(ACC1, 70000), line_w=25400, effects=glow(ACC1, 101600, 40000)))'''
new_ringl = '''s4.append(shape(102, "RingScreen", 0.55, 0.72, 2.0, 2.0, "roundRect", adj=8000,
                fill=clr(SCREEN), line=clr(ACC4, 30000), line_w=12700,
                effects=shadow(50800, 101600, 42000)))
s4.append(pic(1021, "RingGif", 0.68, 0.85, 1.74, 1.74, "rId3"))'''
assert old_ringl in src
src = src.replace(old_ringl, new_ringl)

# ---------- 5) 媒体清单 ----------
old_media = '''slide_media = [
    [("grid.png", "rId2"), ("ring.gif", "rId3")],
    [("grid.png", "rId2")],
    [("grid.png", "rId2"), ("scan.gif", "rId3")],
    [("grid.png", "rId2"), ("game_icon.png", "rId3"), ("oleObject1.bin", "rId4")],
]'''
new_media = '''slide_media = [
    # 封面：网格 + 视频（videoFile / media 两条 rel 指同一 mp4）+ 封面帧
    [("grid.png", "rId2"), ("game_loop.mp4", "rId3"), ("game_loop.mp4", "rId4"), ("game_poster.png", "rId5")],
    [("grid.png", "rId2")],
    [("grid.png", "rId2"), ("scan.gif", "rId3")],
    [("grid.png", "rId2"), ("ring.gif", "rId3"), ("game_icon.png", "rId4"), ("oleObject1.bin", "rId5")],
]'''
assert old_media in src
src = src.replace(old_media, new_media)

# ---------- 6) rels：区分 video / image / oleObject / media ----------
old_rel = '''    for fname, rid in media:
        if fname.endswith(".bin"):
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/%s"/>' % (rid, fname))
        else:
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/%s"/>' % (rid, fname))'''
new_rel = '''    for fname, rid in media:
        if fname.endswith(".bin"):
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/%s"/>' % (rid, fname))
        elif fname.endswith(".mp4"):
            # 同一个 mp4 要两条 rel：video（播放器）与 media（2010+ 媒体引用）
            rels.append('<Relationship Id="%s" Type="http://schemas.microsoft.com/office/2007/relationships/media" Target="../media/%s"/>' % (rid, fname))
        else:
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/%s"/>' % (rid, fname))'''
assert old_rel in src
src = src.replace(old_rel, new_rel)

# 视频的第一条 rel 用 video 类型：这里按 rid 约定特殊处理（rId3 在 slide1）
src = src.replace('''        elif fname.endswith(".mp4"):''',
                  '''        elif fname.endswith(".mp4") and rid.endswith("3"):''')
src = src.replace('''            rels.append('<Relationship Id="%s" Type="http://schemas.microsoft.com/office/2007/relationships/media" Target="../media/%s"/>' % (rid, fname))''',
                  '''            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/%s"/>' % (rid, fname))
        elif fname.endswith(".mp4"):
            rels.append('<Relationship Id="%s" Type="http://schemas.microsoft.com/office/2007/relationships/media" Target="../media/%s"/>' % (rid, fname))''')

# ---------- 7) Content_Types 加 mp4 ----------
old_ct = """    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>'"""
new_ct = """    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>'
    '<Default Extension="mp4" ContentType="video/mp4"/>'"""
assert old_ct in src
src = src.replace(old_ct, new_ct)

open(P, "w", encoding="utf-8").write(src)
print("patched video OK")
