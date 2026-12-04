#!/usr/bin/env python3
"""打包插件为可安装 zip。

文件清单从 plugin.json 里所有能解析成包内路径的字符串收集，
再补上运行必需目录；lib/ 不在清单里，必须靠目录白名单带上。

用法：python3 scripts/package.py <插件目录名>
产物：<插件目录>/dist-zip/<id>_<版本>.zip
"""
from pathlib import Path
import hashlib
import json
import re
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
if len(sys.argv) < 2:
    raise SystemExit("用法：python3 scripts/package.py <插件目录名>")

PLUGIN_DIR = ROOT / sys.argv[1]
manifest_path = PLUGIN_DIR / "plugin.json"
if not manifest_path.is_file():
    raise SystemExit(f"找不到 {manifest_path}")

manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
pid, version = manifest["id"], manifest["version"]
assert pid.split(".")[0] == manifest["publisher"], "插件 ID 前缀必须等于 publisher"

entry = PLUGIN_DIR / manifest["runtime"]["entry"]
page = PLUGIN_DIR / manifest["contributes"]["configPage"]
refs = [entry, page]
refs += [PLUGIN_DIR / t["inputSchema"] for t in manifest["contributes"]["tools"]]
refs += [PLUGIN_DIR / e["page"] for e in manifest["contributes"]["uiEntries"]]
if manifest.get("icon"):
    refs.append(PLUGIN_DIR / manifest["icon"])
for f in refs:
    assert f.is_file(), f"清单引用的文件缺失：{f}"

for js in sorted((PLUGIN_DIR / "dist").rglob("*.js")) + sorted((PLUGIN_DIR / "lib").rglob("*.js")):
    subprocess.run(["node", "--check", str(js)], check=True)

html = page.read_text(encoding="utf-8")
for script in re.findall(r"<script(?:\s[^>]*)?>([\s\S]*?)</script>", html):
    if script.strip():
        subprocess.run(["node", "--check", "-"], input=script, text=True, check=True)

files = [manifest_path] + refs
for extra in ("LICENSE", "README.md", "NOTICE"):
    p = PLUGIN_DIR / extra
    if p.is_file():
        files.append(p)
for d in ("dist", "lib", "pages", "schemas", "assets"):
    p = PLUGIN_DIR / d
    if p.is_dir():
        files += [x for x in p.rglob("*") if x.is_file()]
files = sorted(set(files))
assert all(f.stat().st_size <= 4 * 1024 * 1024 for f in files), "存在超过 4 MiB 的文件"

out_dir = PLUGIN_DIR / "dist-zip"
out_dir.mkdir(exist_ok=True)
out = out_dir / f"{pid}_{version}.zip"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
    for f in files:
        archive.write(f, f.relative_to(PLUGIN_DIR).as_posix())
with zipfile.ZipFile(out) as archive:
    assert archive.testzip() is None, "zip CRC 校验失败"
    names = archive.namelist()
    assert "plugin.json" in names
    assert len({n.lower() for n in names}) == len(names), "包内存在大小写重复路径"

print(json.dumps({
    "path": str(out),
    "files": len(files),
    "bytes": out.stat().st_size,
    "sha256": hashlib.sha256(out.read_bytes()).hexdigest(),
}, ensure_ascii=False))
