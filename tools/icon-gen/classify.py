import json

# 顺序即优先级：先命中先用
RULES = [
    ('red',    ['alert-circle', 'alert-triangle', 'octagon-alert', 'x', 'x-circle', 'x-square',
                'shield-off', 'wifi-off', 'bell-off', 'video-off', 'minus-circle']),
    ('green',  ['check', 'check-circle', 'check-square', 'badge-check', 'shield', 'target']),
    ('rose',   ['user', 'user-check', 'user-plus', 'user-x', 'users', 'smile', 'thumbs-up',
                'thumbs-down', 'heart', 'star', 'bookmark', 'flag']),
    ('orange', ['git-branch', 'git-commit', 'git-merge', 'github', 'share', 'share-2', 'repeat',
                'shuffle', 'refresh-cw', 'rotate-ccw', 'rotate-cw', 'loader', 'corner-down-right',
                'corner-up-left', 'corner-up-right']),
    ('amber',  ['edit', 'edit-2', 'edit-3', 'type', 'scissors', 'trash', 'trash-2', 'file-plus', 'paperclip',
                'file-minus', 'plus-square', 'minus-square', 'folder-plus', 'folder-minus',
                'save', 'printer', 'copy', 'clipboard', 'clipboard-paste']),
    ('sky',    ['send', 'mail', 'message-circle', 'message-square', 'mic', 'mic-off', 'volume',
                'volume-1', 'volume-2', 'volume-x', 'phone', 'phone-call', 'video', 'music',
                'image', 'camera', 'bell', 'play', 'play-circle', 'pause', 'pause-circle',
                'stop-circle', 'skip-back', 'skip-forward']),
    ('pink',   ['clock', 'calendar']),
    ('indigo', ['menu', 'home', 'grid', 'layout', 'sidebar', 'maximize', 'minimize', 'minimize-2',
                'more-horizontal', 'more-vertical', 'chevron-down', 'chevron-left', 'chevron-right',
                'chevron-up', 'chevrons-down', 'chevrons-up', 'arrow-down', 'arrow-left',
                'arrow-right', 'log-in', 'log-out', 'external-link', 'mouse-pointer', 'compass']),
    ('blue',   ['file', 'file-text', 'folder', 'archive', 'box', 'package', 'hard-drive',
                'database', 'server', 'layers', 'list', 'book', 'book-open', 'briefcase',
                'shopping-bag', 'shopping-cart', 'tag', 'bar-chart', 'bar-chart-2', 'pie-chart',
                'trending-up', 'trending-down', 'plus', 'plus-circle']),
    ('violet', ['settings', 'sliders', 'tool', 'toggle-right', 'key', 'lock', 'unlock', 'power',
                'command', 'filter', 'cpu', 'circle', 'minus', 'moon', 'sun']),
    ('teal',   ['terminal', 'code', 'monitor', 'smartphone', 'tablet', 'activity', 'battery',
                'bluetooth', 'wifi', 'cloud', 'cloud-off', 'download', 'download-cloud',
                'upload', 'upload-cloud', 'globe', 'link', 'link-2', 'zap', 'globe-2']),
    ('cyan',   ['info', 'help-circle', 'search', 'zoom-in', 'zoom-out', 'eye', 'eye-off',
                'pin', 'pin-off', 'sparkles', 'lightbulb', 'construction', 'megaphone', 'atom',
                'map', 'map-pin']),
]

spec = {
    'play': 'cyan', 'pause': 'cyan',
}

def classify(key):
    for fam, keys in RULES:
        if key in keys:
            return fam
    return None

d = json.load(open('/root/workspace/aiverse-plugins/snow-ridge-themes/themes/snow-ridge.json'))
keys = sorted(d['glyphs'].keys())
out, missing = {}, []
for k in keys:
    fam = classify(k)
    if fam: out.setdefault(fam, []).append(k)
    else: missing.append(k)

for fam in ['indigo','blue','sky','violet','teal','orange','amber','cyan','rose','red','green','pink']:
    ks = out.get(fam, [])
    print(f'{fam:8s} {len(ks):3d}  ' + ' '.join(ks[:8]) + (' ...' if len(ks) > 8 else ''))
print('\n未分类', len(missing), missing)
json.dump(out, open('groups.json','w'), indent=1)
