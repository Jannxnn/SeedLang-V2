# -*- coding: utf-8 -*-
"""生成 4 页「会动」的深色稿部件包：
  · 点阵网格底图（RGBA PNG）
  · 脉冲光环循环 GIF（右上屏）
  · 扫描光带 GIF（第 3 页信息面板）
  · 每页入场动画（淡入 + 上浮，错峰）
  · 页间 Morph 平滑转场（带 fade 兜底）

媒体文件不进 Seed 源码：构建时由 build_deck.seed 用 readFileBytes 读 assets/。
"""

import copy
import json
import os
import zipfile

from lxml import etree

SRC = r"G:\Seed\PPT示例_中文版.pptx"
OUT_SEED = r"G:\Seed\examples\seed_pptx\deck_parts.seed"
ASSETS = r"G:\Seed\examples\seed_pptx\assets"

NS = {
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
}
A, P, R, REL = NS["a"], NS["p"], NS["r"], NS["rel"]

z = zipfile.ZipFile(SRC)


def parse(name):
    return etree.fromstring(z.read(name))


def serialize(root):
    xml = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
    return xml.decode("utf-8").replace(
        "<?xml version='1.0' encoding='UTF-8' standalone='yes'?>",
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    )


# ============================================================
# 配色
# ============================================================
BG_DEEP = "080B14"
BG_MID = "141E36"
BG_WARM = "1B1533"
SCREEN = "0B1020"
PANEL = "1B2440"
TXT_MAIN = "F4F7FC"
TXT_DIM = "93A7C4"
ACC1 = "FF6B6B"
ACC2 = "4ECDC4"
ACC3 = "FFD166"
ACC4 = "8B7CFF"


def emu(inch):
    return int(round(inch * 914400))


def esc(t):
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def clr(hexval, alpha=None):
    if alpha is None:
        return '<a:srgbClr val="%s"/>' % hexval
    return '<a:srgbClr val="%s"><a:alpha val="%d"/></a:srgbClr>' % (hexval, alpha)


def grad_linear(stops, ang=5400000):
    gs = "".join('<a:gs pos="%d">%s</a:gs>' % (int(p * 1000), clr(c, a)) for p, c, a in stops)
    return ('<a:gradFill rotWithShape="1"><a:gsLst>%s</a:gsLst>'
            '<a:lin ang="%d" scaled="0"/></a:gradFill>' % (gs, ang))


def grad_radial(stops):
    gs = "".join('<a:gs pos="%d">%s</a:gs>' % (int(p * 1000), clr(c, a)) for p, c, a in stops)
    return ('<a:gradFill rotWithShape="1"><a:gsLst>%s</a:gsLst>'
            '<a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path>'
            "</a:gradFill>" % gs)


def shape(sid, name, x, y, w, h, prst="rect", adj=None, fill=None,
          line=None, line_w=12700, effects=""):
    av = ""
    if adj is not None:
        av = '<a:avLst><a:gd name="adj" fmla="val %d"/></a:avLst>' % adj
    ln = "<a:ln><a:noFill/></a:ln>"
    if line:
        ln = '<a:ln w="%d" cap="rnd">%s</a:ln>' % (line_w, line)
    return (
        '<p:sp><p:nvSpPr><p:cNvPr id="%d" name="%s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
        '<a:prstGeom prst="%s">%s</a:prstGeom>%s%s%s</p:spPr>'
        "<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>"
        % (sid, name, emu(x), emu(y), emu(w), emu(h), prst, av, fill or "<a:noFill/>", ln, effects)
    )


def pic(sid, name, x, y, w, h, rid):
    return (
        '<p:pic><p:nvPicPr><p:cNvPr id="%d" name="%s"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/>'
        '</p:cNvPicPr><p:nvPr/></p:nvPicPr>'
        '<p:blipFill><a:blip r:embed="%s"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'
        '<p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:ln><a:noFill/></a:ln></p:spPr></p:pic>'
        % (sid, name, rid, emu(x), emu(y), emu(w), emu(h))
    )


def shadow(dist=38100, blur=76200, alpha=38000):
    return ('<a:effectLst><a:outerShdw blurRad="%d" dist="%d" dir="5400000" algn="ctr" rotWithShape="0">'
            "%s</a:outerShdw></a:effectLst>" % (blur, dist, clr("000000", alpha)))


def glow(hexval, rad=120000, alpha=55000):
    return '<a:effectLst><a:glow rad="%d">%s</a:glow></a:effectLst>' % (rad, clr(hexval, alpha))


def textbox(sid, name, x, y, w, h, paras, anchor="t"):
    body = []
    for p in paras:
        ppr = '<a:pPr algn="%s"' % p.get("align", "l")
        ppr += ">"
        if p.get("line_spacing"):
            ppr += '<a:lnSpc><a:spcPct val="%d"/></a:lnSpc>' % int(p["line_spacing"] * 100000)
        if p.get("space_before"):
            ppr += '<a:spcBef><a:spcPts val="%d"/></a:spcBef>' % int(p["space_before"] * 100)
        ppr += "</a:pPr>"
        if p.get("text"):
            rpr = '<a:rPr lang="zh-CN" sz="%d" b="%s" dirty="0"' % (
                int(p.get("sz", 14) * 100), "1" if p.get("bold") else "0")
            if p.get("spc"):
                rpr += ' spc="%d"' % int(p["spc"] * 100)
            rpr += ">"
            rpr += "<a:solidFill>%s</a:solidFill>" % clr(p.get("color", TXT_MAIN), p.get("alpha"))
            face = p.get("face", "Microsoft YaHei")
            rpr += '<a:latin typeface="%s"/><a:ea typeface="%s"/></a:rPr>' % (face, face)
            body.append("<a:p>%s<a:r>%s<a:t>%s</a:t></a:r></a:p>" % (ppr, rpr, esc(p["text"])))
        else:
            body.append("<a:p>" + ppr + "<a:endParaRPr/></a:p>")
    return (
        '<p:sp><p:nvSpPr><p:cNvPr id="%d" name="%s"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>'
        '<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="%s"><a:noAutofit/></a:bodyPr>'
        "<a:lstStyle/>%s</p:txBody></p:sp>"
        % (sid, name, emu(x), emu(y), emu(w), emu(h), anchor, "".join(body))
    )


# ---------------- 入场动画：淡入 + 上浮 ----------------
def anim_par(cid, spid, delay, dur=700, dy="0.045"):
    return (
        '<p:par><p:cTn id="%d" fill="hold"><p:stCondLst><p:cond delay="%d"/></p:stCondLst>'
        '<p:childTnLst><p:par><p:cTn id="%d" fill="hold">'
        '<p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>'
        '<p:par><p:cTn id="%d" presetID="10" presetClass="entr" presetSubtype="0" fill="hold" grpId="0" nodeType="afterEffect">'
        '<p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>'
        '<p:set><p:cBhvr><p:cTn id="%d" dur="1" fill="hold">'
        '<p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn>'
        '<p:tgtEl><p:spTgt spid="%d"/></p:tgtEl>'
        '<p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr>'
        '<p:to><p:strVal val="visible"/></p:to></p:set>'
        '<p:animEffect transition="in" filter="fade"><p:cBhvr><p:cTn id="%d" dur="%d"/>'
        '<p:tgtEl><p:spTgt spid="%d"/></p:tgtEl></p:cBhvr></p:animEffect>'
        '<p:anim calcmode="lin" valueType="num"><p:cBhvr additive="base">'
        '<p:cTn id="%d" dur="%d" fill="hold"/><p:tgtEl><p:spTgt spid="%d"/></p:tgtEl>'
        '<p:attrNameLst><p:attrName>ppt_y</p:attrName></p:attrNameLst></p:cBhvr>'
        '<p:tavLst><p:tav tm="0"><p:val><p:strVal val="#ppt_y+%s"/></p:val></p:tav>'
        '<p:tav tm="100000"><p:val><p:strVal val="#ppt_y"/></p:val></p:tav></p:tavLst></p:anim>'
        "</p:childTnLst></p:cTn></p:par>"
        "</p:childTnLst></p:cTn></p:par>"
        "</p:childTnLst></p:cTn></p:par>"
        % (cid, delay, cid + 1, cid + 2, cid + 3, spid, cid + 4, dur, spid, cid + 5, dur, spid, dy)
    )


def timing_xml(anims, video_spid=None):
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
    return (
        '<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot">'
        '<p:childTnLst>' + video_xml + '<p:seq concurrent="1" nextAc="seek">'
        '<p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>'
        + "".join(pars) +
        '</p:childTnLst></p:cTn>'
        '<p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>'
        '<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst>'
        "</p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"
    )


TRANSITION = (
    '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">'
    '<mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">'
    '<p:transition spd="slow" p14:dur="1600"><p14:morph option="byObject"/></p:transition>'
    "</mc:Choice>"
    '<mc:Fallback><p:transition spd="slow"><p:fade/></p:transition></mc:Fallback>'
    "</mc:AlternateContent>"
)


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
        '<p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
        '</p:oleObj></a:graphicData></a:graphic></p:graphicFrame>'
        % (sid, name, emu(x), emu(y), emu(w), emu(h), name, ole_rid, emu(w), emu(h),
           sid + 1, name + "Icon", icon_rid, emu(x), emu(y), emu(w), emu(h))
    )


def bg(stops, ang=2700000):
    return "<p:bg><p:bgPr>%s<a:effectLst/></p:bgPr></p:bg>" % grad_linear(stops, ang)


def slide_xml(bg_xml, nodes, anims, video_spid=None):
    sp_tree = (
        '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
        '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
        '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
        + "".join(nodes) + "</p:spTree>"
    )
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
        ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
        ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
        "<p:cSld>" + bg_xml + sp_tree + "</p:cSld>"
        '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'
        + TRANSITION + timing_xml(anims, video_spid) +
        "</p:sld>"
    )


# ============================================================
# 第 1 页：封面（左上光斑 + 右侧光环屏）
# ============================================================
s1 = []
s1.append(pic(90, "Grid", 0, 0, 13.333, 7.5, "rId2"))
s1.append(shape(11, "GlowBlob", -2.4, -2.2, 8.8, 8.8, "ellipse",
                fill=grad_radial([(0, ACC1, 42000), (52, ACC4, 12000), (100, BG_DEEP, 0)])))
s1.append(shape(13, "ScreenCard", 9.06, 0.98, 3.84, 2.42, "roundRect", adj=5200,
                fill=clr(SCREEN), line=clr(ACC2, 30000), line_w=12700,
                effects=shadow(63500, 120000, 50000)))
s1.append(video_pic(92, "GameVideo", 9.17, 1.09, 3.62, 2.03, "rId3", "rId4", "rId5"))
s1.append(textbox(93, "VideoTag", 9.06, 3.5, 3.84, 0.4, [
    {"text": "game_loop.mp4   ·   进入页面自动循环", "sz": 9.5, "color": TXT_DIM,
     "align": "ctr", "face": "Consolas"}]))
s1.append(shape(14, "AccentBar", 0.9, 1.42, 0.09, 3.9,
                fill=grad_linear([(0, ACC1, None), (100, ACC2, None)], 5400000),
                effects=glow(ACC1, 101600, 35000)))
s1.append(textbox(15, "Kicker", 1.25, 1.42, 7.6, 0.35, [
    {"text": "S E E D L A N G   ·   M O T I O N   D E C K", "sz": 11,
     "color": ACC2, "bold": True, "spc": 1.2}]))
s1.append(textbox(16, "Title1", 1.25, 1.95, 8.1, 1.05, [
    {"text": "这份 PPT 的每个字节", "sz": 44, "bold": True, "color": TXT_MAIN}]))
s1.append(textbox(17, "Title2", 1.25, 2.92, 8.1, 1.05, [
    {"text": "都是 Seed 写出来的", "sz": 44, "bold": True, "color": ACC2}]))
s1.append(textbox(18, "Sub", 1.25, 4.22, 8.0, 1.15, [
    {"text": "ZIP、CRC32、OOXML、PNG、GIF —— 全部由 Seed 逐字节写出", "sz": 15, "color": TXT_DIM,
     "line_spacing": 1.4},
    {"text": "入场动画与 Morph 转场同样是手写 XML，不是插件生成", "sz": 15, "color": TXT_DIM,
     "space_before": 6}]))
s1.append(shape(19, "HairLine", 1.25, 5.66, 3.4, 0.045,
                fill=grad_linear([(0, ACC1, None), (100, ACC4, 20000)])))
s1.append(textbox(20, "Foot", 1.25, 5.9, 9.6, 0.4, [
    {"text": "examples/seed_pptx/build_deck.seed   ·   4 页   ·   13.333 × 7.5 in", "sz": 11,
     "color": TXT_DIM, "face": "Consolas"}]))

slide1 = slide_xml(bg([(0, BG_DEEP, None), (62, BG_WARM, None), (100, BG_MID, None)], 2700000), s1,
                   [(15, 0), (16, 120), (17, 260), (18, 460), (19, 620), (20, 740), (93, 300)], video_spid=92)

# ============================================================
# 第 2 页：三张玻璃卡（错峰入场）
# ============================================================
s2 = []
s2.append(pic(190, "Grid2", 0, 0, 13.333, 7.5, "rId2"))
s2.append(shape(31, "TopGlow", 6.6, -2.8, 9.6, 7.4, "ellipse",
                fill=grad_radial([(0, ACC4, 30000), (100, BG_MID, 0)])))
s2.append(textbox(32, "H2", 0.9, 0.62, 11.0, 0.8, [
    {"text": "拆掉的三条边界", "sz": 34, "bold": True, "color": TXT_MAIN}]))
s2.append(textbox(33, "H2sub", 0.9, 1.44, 11.0, 0.4, [
    {"text": "从「只能写 ASCII」到「任意字节 + 二进制媒体」，运行时补了两个内建", "sz": 13,
     "color": TXT_DIM}]))
cards = [
    ("01", ACC1, "任意字节直写", ["readFileBytes / writeFileBytes 按 0..255 数字数组进出",
                              "CRC、size、offset 直接算，不再灌空格凑 ASCII"]),
    ("02", ACC2, "二进制媒体可嵌入", ["包里的 4 KB JPEG 缩略图与原文件 MD5 完全一致",
                                "PNG 点阵底图、GIF 动图也都是原样字节进包"]),
    ("03", ACC3, "没有尺寸天花板", ["offset 不再是必须 < 0x8000 的搜索问题",
                              "稿子多大都行，只受内存和耐心限制"]),
]
cx = [0.9, 4.94, 8.98]
anims2 = [(32, 0), (33, 120)]
for i, (num, accent, title, lines) in enumerate(cards):
    x = cx[i]
    base = 40 + i * 10
    d0 = 240 + i * 260
    s2.append(shape(base, "Card%d" % i, x, 2.12, 3.72, 3.62, "roundRect", adj=6000,
                    fill=grad_linear([(0, "1E2A4A", None), (100, "121A2E", None)], 2700000),
                    line=clr(accent, 40000), line_w=12700, effects=shadow(50800, 101600, 45000)))
    s2.append(shape(base + 1, "CardTop%d" % i, x, 2.12, 3.72, 0.085,
                    fill=grad_linear([(0, accent, None), (100, accent, 15000)])))
    s2.append(textbox(base + 2, "Num%d" % i, x + 0.34, 2.38, 1.2, 0.75, [
        {"text": num, "sz": 34, "bold": True, "color": accent, "alpha": 38000}]))
    s2.append(textbox(base + 3, "CardTitle%d" % i, x + 0.34, 3.14, 3.05, 0.5, [
        {"text": title, "sz": 19, "bold": True, "color": TXT_MAIN}]))
    s2.append(textbox(base + 4, "CardBody%d" % i, x + 0.34, 3.74, 3.05, 1.75,
                      [{"text": ln, "sz": 12.5, "color": TXT_DIM, "line_spacing": 1.5} for ln in lines]))
    anims2 += [(base + 1, d0), (base, d0 + 60), (base + 2, d0 + 140),
               (base + 3, d0 + 220), (base + 4, d0 + 300)]
s2.append(shape(60, "FootLine", 0.9, 6.42, 11.53, 0.02, fill=clr("FFFFFF", 12000)))
s2.append(textbox(61, "Foot2", 0.9, 6.56, 11.5, 0.35, [
    {"text": "src/core/interpreter.ts   新增 readFileBytes / writeFileBytes", "sz": 10.5,
     "color": TXT_DIM, "face": "Consolas"}]))
anims2 += [(60, 1100), (61, 1180)]
slide2 = slide_xml(bg([(0, BG_MID, None), (55, BG_DEEP, None), (100, BG_WARM, None)], 3600000), s2, anims2)

# ============================================================
# 第 3 页：流水线（扫描光带面板）
# ============================================================
s3 = []
s3.append(pic(290, "Grid3", 0, 0, 13.333, 7.5, "rId2"))
s3.append(shape(71, "BotGlow", -1.2, 4.4, 9.4, 6.2, "ellipse",
                fill=grad_radial([(0, ACC2, 24000), (100, BG_DEEP, 0)])))
s3.append(textbox(72, "H3", 0.9, 0.62, 11.0, 0.8, [
    {"text": "打包流水线", "sz": 34, "bold": True, "color": TXT_MAIN}]))
s3.append(textbox(73, "H3sub", 0.9, 1.44, 11.0, 0.4, [
    {"text": "18 个部件进 zip，store 模式，CRC 自算，EOCD 收尾", "sz": 13, "color": TXT_DIM}]))
s3.append(shape(74, "Rail", 1.62, 3.12, 10.1, 0.035,
                fill=grad_linear([(0, ACC1, 0), (12, ACC1, 60000), (88, ACC2, 60000), (100, ACC2, 0)])))
steps = [("1", ACC1, "收集部件", "15 个 XML + 3 个媒体"), ("2", ACC2, "算 CRC32", "256 项表，逐字节"),
         ("3", ACC3, "拼 local 头", "小端字段全部变量化"), ("4", ACC4, "写 EOCD", "writeFileBytes 落盘")]
sx = [1.05, 3.95, 6.85, 9.75]
anims3 = [(72, 0), (73, 120), (74, 220)]
for i, (num, accent, title, sub) in enumerate(steps):
    x = sx[i]
    d0 = 320 + i * 200
    s3.append(shape(80 + i * 3, "Node%d" % i, x, 2.62, 1.12, 1.12, "ellipse",
                    fill=grad_linear([(0, accent, None), (100, BG_MID, None)], 2700000),
                    line=clr("FFFFFF", 25000), line_w=12700, effects=glow(accent, 152400, 42000)))
    s3.append(textbox(81 + i * 3, "NodeNum%d" % i, x, 2.72, 1.12, 0.5, [
        {"text": num, "sz": 22, "bold": True, "color": BG_DEEP, "align": "ctr"}]))
    s3.append(textbox(82 + i * 3, "NodeLabel%d" % i, x - 0.55, 4.02, 2.2, 1.2, [
        {"text": title, "sz": 15, "bold": True, "color": TXT_MAIN, "align": "ctr"},
        {"text": sub, "sz": 11, "color": TXT_DIM, "align": "ctr", "space_before": 4}]))
    anims3 += [(80 + i * 3, d0), (82 + i * 3, d0 + 90), (81 + i * 3, d0 + 40)]
s3.append(pic(95, "ScanPanel", 0.9, 5.28, 11.53, 1.73, "rId3"))
s3.append(textbox(96, "PanelText", 1.3, 5.62, 10.9, 0.85, [
    {"text": "产物约 900 KB  ·  18 部件  ·  max byte 0xFF  ·  zipfile.testzip() 通过",
     "sz": 13, "color": TXT_MAIN, "face": "Consolas"},
    {"text": "重跑一条命令即可复现：node dist/cli.js examples/seed_pptx/build_deck.seed", "sz": 11,
     "color": TXT_DIM, "space_before": 5, "face": "Consolas"}]))
anims3 += [(95, 1050), (96, 1150)]
slide3 = slide_xml(bg([(0, BG_WARM, None), (60, BG_DEEP, None), (100, BG_MID, None)], 2700000), s3, anims3)

# ============================================================
# 第 4 页：收尾
# ============================================================
s4 = []
s4.append(pic(390, "Grid4", 0, 0, 13.333, 7.5, "rId2"))
s4.append(shape(101, "CenterGlow", 3.2, 0.6, 7.0, 5.2, "ellipse",
                fill=grad_radial([(0, ACC4, 28000), (100, BG_DEEP, 0)])))
s4.append(shape(102, "RingScreen", 0.55, 0.72, 2.0, 2.0, "roundRect", adj=8000,
                fill=clr(SCREEN), line=clr(ACC4, 30000), line_w=12700,
                effects=shadow(50800, 101600, 42000)))
s4.append(pic(1021, "RingGif", 0.68, 0.85, 1.74, 1.74, "rId3"))
s4.append(shape(103, "GamePlate", 10.5, 0.68, 2.15, 2.1, "roundRect", adj=9000,
                fill=clr("0D1324"), line=clr(ACC2, 32000), line_w=12700,
                effects=shadow(50800, 101600, 45000)))
s4.append(ole_frame(1040, "SeedGame", 10.72, 0.86, 1.72, 1.42, "rId4", "rId3"))
s4.append(textbox(1041, "GameCap", 10.5, 2.34, 2.15, 0.5, [
    {"text": "双击启动游戏", "sz": 9.5, "color": ACC2, "align": "ctr", "bold": True},
    {"text": "raiden_win32.exe", "sz": 9, "color": TXT_DIM, "align": "ctr", "face": "Consolas"}]))
s4.append(textbox(104, "Kicker4", 2.0, 1.95, 9.3, 0.4, [
    {"text": "T H A T   I T", "sz": 12, "color": ACC3, "bold": True, "align": "ctr", "spc": 1.5}]))
s4.append(textbox(105, "BigTitle", 1.2, 2.4, 10.9, 0.9, [
    {"text": "这页之后的每个字节", "sz": 28, "color": TXT_MAIN, "align": "ctr"}]))
s4.append(textbox(106, "BigTitle2", 1.2, 3.02, 10.9, 1.2, [
    {"text": "也都能用 Seed 写", "sz": 42, "bold": True, "color": ACC2, "align": "ctr"}]))
s4.append(shape(107, "CenterLine", 5.55, 4.32, 2.3, 0.045,
                fill=grad_linear([(0, ACC1, 0), (50, ACC1, 90000), (100, ACC3, 0)])))
s4.append(textbox(108, "Lines", 1.2, 4.66, 10.9, 1.35, [
    {"text": "ZIP / CRC32 / OOXML / PNG / GIF / 动画 / OLE 附件，全部手写 XML",
     "sz": 13, "color": TXT_DIM, "align": "ctr"},
    {"text": "换内容只改 build_deck_parts.py 的字幕与配色，重跑一条命令就出新稿",
     "sz": 13, "color": TXT_DIM, "align": "ctr", "space_before": 6}]))
s4.append(textbox(109, "Cmd", 1.2, 6.2, 10.9, 0.4, [
    {"text": "node dist/cli.js examples/seed_pptx/build_deck.seed", "sz": 11.5,
     "color": ACC2, "align": "ctr", "face": "Consolas"}]))
slide4 = slide_xml(bg([(0, BG_DEEP, None), (50, BG_WARM, None), (100, BG_MID, None)], 2700000), s4,
                   [(104, 0), (105, 120), (106, 260), (107, 420), (108, 520), (109, 700)])

slides = [slide1, slide2, slide3, slide4]

# 每页引用的媒体：grid（rId2）+ 页面专有（rId3）
slide_media = [
    # 封面：网格 + 视频（videoFile / media 两条 rel 指同一 mp4）+ 封面帧
    [("grid.png", "rId2"), ("game_loop.mp4", "rId3"), ("game_loop.mp4", "rId4"), ("game_poster.png", "rId5")],
    [("grid.png", "rId2")],
    [("grid.png", "rId2"), ("scan.gif", "rId3")],
    [("grid.png", "rId2"), ("ring.gif", "rId3"), ("game_icon.png", "rId4"), ("oleObject1.bin", "rId5")],
]


# ============================================================
# 包结构
# ============================================================
pres = parse("ppt/presentation.xml")
sld_ids = pres.find("{%s}sldIdLst" % P)
first = sld_ids[0]
for extra in list(sld_ids)[1:]:
    sld_ids.remove(extra)

extra_rids = ["rId8", "rId9", "rId10"][: len(slides) - 1]
for idx, rid in enumerate(extra_rids):
    el = copy.deepcopy(first)
    el.set("id", str(257 + idx))
    el.set("{%s}id" % R, rid)
    sld_ids.append(el)

prels = parse("ppt/_rels/presentation.xml.rels")
keep_rid = first.get("{%s}id" % R)
for rel in list(prels):
    t = rel.get("Type") or ""
    if t.endswith("/slideMaster") or t.endswith("/theme"):
        continue
    if t.endswith("/slide") and rel.get("Id") == keep_rid:
        continue
    prels.remove(rel)
for idx, rid in enumerate(extra_rids):
    rel = etree.SubElement(prels, "{%s}Relationship" % REL)
    rel.set("Id", rid)
    rel.set("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide")
    rel.set("Target", "slides/slide%d.xml" % (idx + 2))

master = parse("ppt/slideMasters/slideMaster1.xml")
lay_ids = master.find("{%s}sldLayoutIdLst" % P)
for extra in list(lay_ids)[1:]:
    lay_ids.remove(extra)

mrels = parse("ppt/slideMasters/_rels/slideMaster1.xml.rels")
for rel in list(mrels):
    t = rel.get("Type") or ""
    target = rel.get("Target") or ""
    if not (t.endswith("/theme") or (t.endswith("/slideLayout") and target.endswith("slideLayout1.xml"))):
        mrels.remove(rel)

PH_FILL = '<a:solidFill xmlns:a="%s"><a:schemeClr val="phClr"/></a:solidFill>' % A
PH_LN = ('<a:ln xmlns:a="%s" w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
         '<a:prstDash val="solid"/></a:ln>' % A)
PH_FX = '<a:effectStyle xmlns:a="%s"><a:effectLst/></a:effectStyle>' % A


def slim_theme(root):
    fmt = root.find(".//a:fmtScheme", NS)
    if fmt is None:
        return
    for tag, item in (("fillStyleLst", PH_FILL), ("lnStyleLst", PH_LN),
                      ("effectStyleLst", PH_FX), ("bgFillStyleLst", PH_FILL)):
        lst = fmt.find("a:%s" % tag, NS)
        if lst is None:
            continue
        for child in list(lst):
            lst.remove(child)
        for _ in range(3):
            lst.append(etree.fromstring(item))


def strip_sp_tree(root):
    sp_tree = root.find(".//p:cSld/p:spTree", NS)
    if sp_tree is None:
        return
    for child in list(sp_tree):
        if etree.QName(child).localname not in ("nvGrpSpPr", "grpSpPr"):
            sp_tree.remove(child)


ts = master.find("p:txStyles", NS)
if ts is not None:
    master.remove(ts)
strip_sp_tree(master)

theme_tree = parse("ppt/theme/theme1.xml")
slim_theme(theme_tree)

layout_tree = parse("ppt/slideLayouts/slideLayout1.xml")
strip_sp_tree(layout_tree)

dts = pres.find("p:defaultTextStyle", NS)
if dts is not None:
    for child in list(dts)[1:]:
        dts.remove(child)

slide_overrides = "".join(
    '<Override PartName="/ppt/slides/slide%d.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' % (i + 1)
    for i in range(len(slides)))

CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="jpeg" ContentType="image/jpeg"/>'
    '<Default Extension="png" ContentType="image/png"/>'
    '<Default Extension="gif" ContentType="image/gif"/>'
    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>'
    '<Default Extension="mp4" ContentType="video/mp4"/>'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>'
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>'
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
    + slide_overrides + "</Types>"
)

ROOT_RELS = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail" Target="docProps/thumbnail.jpeg"/>'
    "</Relationships>"
)


def slide_rels(media):
    rels = ['<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>']
    for fname, rid in media:
        if fname.endswith(".bin"):
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/%s"/>' % (rid, fname))
        elif fname.endswith(".mp4") and rid.endswith("3"):
            # 同一个 mp4 要两条 rel：video（播放器）与 media（2010+ 媒体引用）
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/%s"/>' % (rid, fname))
        elif fname.endswith(".mp4"):
            rels.append('<Relationship Id="%s" Type="http://schemas.microsoft.com/office/2007/relationships/media" Target="../media/%s"/>' % (rid, fname))
        else:
            rels.append('<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/%s"/>' % (rid, fname))
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + "".join(rels) + "</Relationships>")


media_names = []
for m in slide_media:
    for fname, _ in m:
        if fname not in media_names:
            media_names.append(fname)

parts = [
    ("[Content_Types].xml", CONTENT_TYPES),
    ("_rels/.rels", ROOT_RELS),
    ("docProps/thumbnail.jpeg", None),
    ("ppt/presentation.xml", serialize(pres)),
    ("ppt/_rels/presentation.xml.rels", serialize(prels)),
    ("ppt/slideMasters/slideMaster1.xml", serialize(master)),
    ("ppt/slideMasters/_rels/slideMaster1.xml.rels", serialize(mrels)),
    ("ppt/slideLayouts/slideLayout1.xml", serialize(layout_tree)),
    ("ppt/slideLayouts/_rels/slideLayout1.xml.rels",
     serialize(parse("ppt/slideLayouts/_rels/slideLayout1.xml.rels"))),
    ("ppt/theme/theme1.xml", serialize(theme_tree)),
]
for fname in media_names:
    if fname.endswith(".bin"):
        parts.append(("ppt/embeddings/%s" % fname, None))
    else:
        parts.append(("ppt/media/%s" % fname, None))
for idx, xml in enumerate(slides, start=1):
    parts.append(("ppt/slides/slide%d.xml" % idx, xml))
    parts.append(("ppt/slides/_rels/slide%d.xml.rels" % idx, slide_rels(slide_media[idx - 1])))

clean = []
for name, body in parts:
    if body is None:
        clean.append((name, None))
        continue
    if "\\" in body:
        raise SystemExit("部件 %s 里有反斜杠，会破坏 Seed 字符串字面量" % name)
    if "'" in body:
        body = body.replace("'", "&#39;")
    body = body.replace("\r", "").replace("\n", "")
    clean.append((name, body))

names_js = " ".join("'%s'" % n for n, _ in clean)
bodies_js = " ".join("''" if b is None else "'%s'" % b for _, b in clean)

seed = (
    "// 由 build_deck_parts.py 生成：%d 页深色动效稿的部件表\n"
    "// 二进制部件（图片/GIF/缩略图）在这里是空串，构建时由 build_deck.seed\n"
    "// 用 readFileBytes 从 assets/ 读出同名文件再放进包里。\n\n"
    "PART_NAMES = [%s]\n\n"
    "PART_BODIES = [%s]\n\n"
    'print("parts table: " + toString(len(PART_NAMES)))\n'
) % (len(slides), names_js, bodies_js)

with open(OUT_SEED, "w", encoding="utf-8") as f:
    f.write(seed)

with open(r"G:\Seed\examples\seed_pptx\parts.json", "w", encoding="utf-8") as f:
    json.dump([{"name": n, "body": b if b is not None else "<binary>"} for n, b in clean],
              f, ensure_ascii=False, indent=1)

print("wrote", OUT_SEED, "| slides:", len(slides),
      "| text bytes:", sum(len(b) for _, b in clean if b is not None))
for n, b in clean:
    print("  %-46s %s" % (n, len(b) if b is not None else "<media>"))
