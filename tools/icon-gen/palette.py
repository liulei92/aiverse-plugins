import colorsys, json

def lum(h):
    h = h.lstrip('#'); r, g, b = [int(h[i:i+2], 16)/255 for i in (0, 2, 4)]
    f = lambda c: c/12.92 if c <= 0.03928 else ((c+0.055)/1.055)**2.4
    return 0.2126*f(r)+0.7152*f(g)+0.0722*f(b)

def hsl2hex(h, s, l):
    r, g, b = colorsys.hls_to_rgb(h/360, l/100, s/100)
    return '#%02X%02X%02X' % (round(r*255), round(g*255), round(b*255))

TARGET = 0.215
def solve(hue, sat):
    lo, hi = 20.0, 70.0
    for _ in range(40):
        mid = (lo+hi)/2
        if lum(hsl2hex(hue, sat, mid)) > TARGET: hi = mid
        else: lo = mid
    return hsl2hex(hue, sat, round((lo+hi)/2, 1))

FAMILIES = {
    'indigo': (243, 78), 'blue': (217, 82), 'sky': (200, 84), 'violet': (264, 76),
    'teal': (174, 74), 'orange': (25, 85), 'amber': (36, 86), 'cyan': (189, 82),
    'rose': (350, 80), 'red': (0, 76), 'green': (145, 70), 'pink': (330, 78),
}
colors = {k: solve(*v) for k, v in FAMILIES.items()}
print('--- 色板（目标亮度 %.3f）---' % TARGET)
for k, c in colors.items():
    print(f'{k:8s} {c}  lum={lum(c):.3f}  白底={1.05/(lum(c)+0.05):.2f}  深底={(lum(c)+0.05)/0.058:.2f}')

json.dump(colors, open('palette.json', 'w'), indent=1)
