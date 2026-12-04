#!/usr/bin/env python3
"""把 ~/.aiverse/plugin-dev 下的插件镜像到本仓库。

宿主只认 ~/.aiverse/plugin-dev/<目录>/plugin.json，开发在那边做；
README、脚本、工作流只在本仓库，所以同步只动插件目录，不碰仓库根。

用法：python3 scripts/sync-dev.py dumate-gateway [更多目录]
"""
from pathlib import Path
import os
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
SRC_ROOT = Path(os.environ.get("PLUGIN_DEV_DIR", Path.home() / ".aiverse" / "plugin-dev"))
EXCLUDE_DIRS = {".git", "node_modules", "dist-zip"}
EXCLUDE_SUFFIXES = {".zip", ".log"}


def ignored(rel: Path) -> bool:
    if any(part in EXCLUDE_DIRS for part in rel.parts):
        return True
    return rel.suffix in EXCLUDE_SUFFIXES


def sync(name: str) -> None:
    src = SRC_ROOT / name
    dst = ROOT / name
    if not (src / "plugin.json").is_file():
        raise SystemExit(f"{src} 不是插件目录（缺 plugin.json）")

    dst.mkdir(parents=True, exist_ok=True)
    for path in src.rglob("*"):
        rel = path.relative_to(src)
        if ignored(rel):
            continue
        target = dst / rel
        if path.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)

    # 源里删掉的文件在目标里也要删，否则会提交残留
    for path in sorted(dst.rglob("*"), reverse=True):
        rel = path.relative_to(dst)
        if ignored(rel):
            continue
        if path.is_dir():
            if not (src / rel).is_dir():
                shutil.rmtree(path)
        elif not (src / rel).is_file():
            path.unlink()

    print(f"已同步 {name} -> {dst}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("用法：python3 scripts/sync-dev.py <插件目录名> [...]")
    for name in sys.argv[1:]:
        sync(name)
