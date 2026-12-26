#!/usr/bin/env python3
"""把 ~/.aiverse/plugin-dev 下的插件镜像到本仓库。

宿主只认 ~/.aiverse/plugin-dev/<目录>/plugin.json，开发在那边做；
README、脚本、工作流只在本仓库，所以同步只动插件目录，不碰仓库根。

用法：python3 scripts/sync-dev.py dumate-gateway [更多目录]
      python3 scripts/sync-dev.py --check dumate-gateway [更多目录]   # 只检查一致性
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


def src_file_list(src: Path) -> set[Path]:
    return {
        path.relative_to(src)
        for path in src.rglob("*")
        if path.is_file() and not ignored(path.relative_to(src))
    }


def dst_file_list(dst: Path) -> set[Path]:
    if not dst.is_dir():
        return set()
    return {
        path.relative_to(dst)
        for path in dst.rglob("*")
        if path.is_file() and not ignored(path.relative_to(dst))
    }


def check(name: str) -> bool:
    src = SRC_ROOT / name
    dst = ROOT / name
    if not (src / "plugin.json").is_file():
        print(f"{name}: 开发目录不存在或不是插件（{src}）")
        return False
    if not (dst / "plugin.json").is_file():
        print(f"{name}: 仓库缺少插件目录（{dst}）")
        return False
    src_files = src_file_list(src)
    dst_files = dst_file_list(dst)
    problems = []
    only_src = sorted(str(p) for p in src_files - dst_files)
    only_dst = sorted(str(p) for p in dst_files - src_files)
    if only_src:
        problems.append("仅开发目录有: " + ", ".join(only_src[:20]))
    if only_dst:
        problems.append("仅仓库有: " + ", ".join(only_dst[:20]))
    changed = []
    for rel in sorted(src_files & dst_files):
        if (src / rel).read_bytes() != (dst / rel).read_bytes():
            changed.append(str(rel))
    if changed:
        problems.append("内容不同: " + ", ".join(changed[:20]))
    if problems:
        print(f"{name}: 开发目录与仓库不一致，请运行 sync-dev.py {name}")
        for line in problems:
            print("  " + line)
        return False
    print(f"{name}: 开发目录与仓库一致")
    return True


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
        raise SystemExit("用法：python3 scripts/sync-dev.py [--check] <插件目录名> [...]")
    check_only = sys.argv[1] == "--check"
    names = sys.argv[2:] if check_only else sys.argv[1:]
    if not names:
        raise SystemExit("用法：python3 scripts/sync-dev.py [--check] <插件目录名> [...]")
    if check_only:
        if not all(check(name) for name in names):
            raise SystemExit(1)
    else:
        for name in names:
            sync(name)
