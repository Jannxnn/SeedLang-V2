import sys
def load(p):
    rows=[]
    for line in open(p):
        f=line.split()
        if len(f)==2:
            rows.append((float(f[0]), int(f[1])))
    return rows
for name in ['mt_v4_120.log','mt_v3_120.log']:
    rows=load(name)
    vals=[v for _,v in rows]
    # 前 3 窗 / 后 3 窗
    head=sum(vals[:3])/3
    tail=sum(vals[-3:])/3
    mid=sum(vals[3:-3])/max(1,len(vals)-6)
    s=sorted(vals)
    print(f"{name}: n={len(vals)} 首3窗={head:.0f} 中段={mid:.0f} 末3窗={tail:.0f} 末/首={tail/head:.3f} max={s[-1]} min={s[0]}")
