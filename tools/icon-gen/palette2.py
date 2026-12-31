# 四款新配色：与大地色同结构（主/暖点缀/辅助/中性/点睛），换色相
import colorsys, json

def lum(h):
    h=h.lstrip('#'); r,g,b=[int(h[i:i+2],16)/255 for i in (0,2,4)]
    f=lambda c: c/12.92 if c<=0.03928 else ((c+0.055)/1.055)**2.4
    return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b)
def hsl(h,s,l):
    r,g,b=colorsys.hls_to_rgb(h/360,l/100,s/100)
    return '#%02X%02X%02X'%(round(r*255),round(g*255),round(b*255))
def solve(h,s,t):
    lo,hi=12.0,88.0
    for _ in range(50):
        m=(lo+hi)/2
        if lum(hsl(h,s,m))>t: hi=m
        else: lo=m
    return hsl(h,s,round((lo+hi)/2,1))

T_MAIN, T_ACCENT = 0.30, 0.30     # 主体统一亮度
T_STATUS = 0.22                   # 点睛略深，保持强度
T_DARK = 0.50

# 槽位：mist(主) / clay(暖点缀) / olive(辅) / wgray(中性) / ochre(次点缀) / red / teal
SCHEMES = {
 'deepsea': {  # 深海蓝调：钢蓝 + 青灰 + 暖铜
   'mist':(212,32), 'clay':(24,34), 'olive':(192,26), 'wgray':(215,10), 'ochre':(36,38),
   'red':(8,48), 'teal':(186,32)},
 'forest': {   # 墨绿森林：林绿 + 苔色 + 琥珀金
   'mist':(150,28), 'clay':(28,32), 'olive':(96,24), 'wgray':(120,8), 'ochre':(44,44),
   'red':(10,44), 'teal':(168,30)},
 'graphite': { # 石墨 + 金：几乎无彩，靠金点睛
   'mist':(215,8), 'clay':(22,28), 'olive':(200,10), 'wgray':(215,6), 'ochre':(42,52),
   'red':(12,46), 'teal':(190,20)},
 'plum': {     # 紫灰莫兰迪：紫灰 + 雾紫 + 陶粉
   'mist':(268,20), 'clay':(12,30), 'olive':(300,18), 'wgray':(280,8), 'ochre':(32,32),
   'red':(350,38), 'teal':(200,26)},
}

out = {}
for name, spec in SCHEMES.items():
    light, dark = {}, {}
    for slot,(h,s) in spec.items():
        t = T_STATUS if slot in ('red','teal') else T_MAIN
        light[slot] = solve(h,s,t)
        dark[slot]  = solve(h,s,t+T_DARK-T_MAIN)
    out[name] = {'light':light, 'dark':dark}
    print(f'--- {name} ---')
    for slot in ['mist','clay','olive','wgray','ochre','red','teal']:
        l=light[slot]; d=dark[slot]
        print(f'  {slot:6s} {l} lum={lum(l):.3f} 白底={1.05/(lum(l)+0.05):.2f} | {d} lum={lum(d):.3f}')
json.dump(out, open('palette-new.json','w'), indent=1)
