#!/usr/bin/env python3
"""打包插件为可安装 zip。

文件清单从 plugin.json 里所有能解析成包内路径的字符串收集，
再补上运行必需目录；lib/、skills/ 这类不写进清单的目录靠白名单带上。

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
assert entry.is_file(), f"运行时入口缺失：{entry}"

contributes = manifest.get("contributes") or {}
page_rel = contributes.get("configPage")
page = PLUGIN_DIR / page_rel if page_rel else None
if page is not None:
    assert page.is_file(), f"配置页缺失：{page}"


def is_pack_path(value):
    """清单里的字符串是否能作为包内文件引用；URL、版本号、ID 都会被排除。"""
    if not isinstance(value, str) or not value:
        return False
    if value.startswith("/") or "\\" in value or ".." in value:
        return False
    if re.match(r"^[a-z][a-z0-9+.-]*://", value, re.I):
        return False
    if not re.search(r"\.[a-z0-9]{1,8}$", value, re.I):
        return False
    return (PLUGIN_DIR / value.split("/")[0]).exists()


def collect(node, out):
    if isinstance(node, str):
        if is_pack_path(node):
            path = PLUGIN_DIR / node
            if path.is_file():
                out.add(path)
        return
    if isinstance(node, list):
        for item in node:
            collect(item, out)
        return
    if isinstance(node, dict):
        for value in node.values():
            collect(value, out)


files = {manifest_path}
collect(manifest, files)
for extra in ("LICENSE", "README.md", "NOTICE"):
    path = PLUGIN_DIR / extra
    if path.is_file():
        files.add(path)
for name in ("dist", "lib", "pages", "schemas", "assets", "skills", "agents"):
    directory = PLUGIN_DIR / name
    if directory.is_dir():
        files.update(p for p in directory.rglob("*") if p.is_file())
files = sorted(files)

for path in files:
    assert path.stat().st_size <= 4 * 1024 * 1024, f"单文件超过 4 MiB：{path}"
assert sum(p.stat().st_size for p in files) <= 32 * 1024 * 1024, "解压后总大小超过 32 MiB"

for js in sorted(p for p in files if p.suffix == ".js"):
    subprocess.run(["node", "--check", str(js)], check=True)

if page is not None:
    html = page.read_text(encoding="utf-8")
    for script in re.findall(r"<script(?:\s[^>]*)?>([\s\S]*?)</script>", html):
        if script.strip():
            subprocess.run(["node", "--check", "-"], input=script, text=True, check=True)

out_dir = PLUGIN_DIR / "dist-zip"
out_dir.mkdir(exist_ok=True)
out = out_dir / f"{pid}_{version}.zip"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
    for path in files:
        archive.write(path, path.relative_to(PLUGIN_DIR).as_posix())
with zipfile.ZipFile(out) as archive:
    assert archive.testzip() is None, "zip CRC 校验失败"
    names = archive.namelist()
    assert "plugin.json" in names
    assert len({n.lower() for n in names}) == len(names), "包内存在大小写重复路径"
assert out.stat().st_size <= 16 * 1024 * 1024, "压缩后超过 16 MiB"

print(json.dumps({
    "path": str(out),
    "files": len(files),
    "bytes": out.stat().st_size,
    "sha256": hashlib.sha256(out.read_bytes()).hexdigest(),
}, ensure_ascii=False))