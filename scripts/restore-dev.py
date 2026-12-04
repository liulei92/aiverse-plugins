#!/usr/bin/env python3
"""从本仓库把插件目录恢复到 ~/.aiverse/plugin-dev。

开发目录丢失或换机时用：仓库是镜像，恢复后宿主会重新监听并打包。
目标目录已存在时默认拒绝，避免覆盖开发目录里的新改动；确需覆盖加 --force。

用法：python3 scripts/restore-dev.py <插件目录名> [--force]
"""
from pathlib import Path
import os
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
DEV_ROOT = Path(os.environ.get("PLUGIN_DEV_DIR", Path.home() / ".aiverse" / "plugin-dev"))
EXCLUDE_DIRS = {".git", "node_modules", "dist-zip"}


def restore(name: str, force: bool) -> None:
    src = ROOT / name
    dst = DEV_ROOT / name
    if not (src / "plugin.json").is_file():
        raise SystemExit(f"{src} 不是插件目录（缺 plugin.json）")
    if dst.exists() and not force:
        raise SystemExit(f"{dst} 已存在；确认用仓库内容覆盖时加 --force")

    if dst.exists():
        shutil.rmtree(dst)

    for path in src.rglob("*"):
        rel = path.relative_to(src)
        if any(part in EXCLUDE_DIRS for part in rel.parts):
            continue
        target = dst / rel
        if path.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)

    print(f"已恢复 {name} -> {dst}")


if __name__ == "__main__":
    names = [arg for arg in sys.argv[1:] if not arg.startswith("-")]
    if len(names) != 1:
        raise SystemExit("用法：python3 scripts/restore-dev.py <插件目录名> [--force]")
    restore(names[0], "--force" in sys.argv)