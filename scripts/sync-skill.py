#!/usr/bin/env python3
"""把 ~/.aiverse/skills/<技能名>/ 回写到本仓库 skill/<技能名>/。

直接改了技能目录（宿主安装副本）时用，保持仓库母版与安装副本一致。
仓库侧按源全量镜像：源里删掉的文件，仓库里也删。

用法：python3 scripts/sync-skill.py <技能名>
"""
from pathlib import Path
import os
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
SKILL_ROOT = Path(os.environ.get("SKILL_DIR", Path.home() / ".aiverse" / "skills"))
EXCLUDE_DIRS = {".git", "node_modules"}
EXCLUDE_SUFFIXES = {".log"}


def ignored(rel: Path) -> bool:
    if any(part in EXCLUDE_DIRS for part in rel.parts):
        return True
    return rel.suffix in EXCLUDE_SUFFIXES


def sync(name: str) -> None:
    src = SKILL_ROOT / name
    dst = ROOT / "skill" / name
    if not (src / "SKILL.md").is_file():
        raise SystemExit(f"{src} 不是技能目录（缺 SKILL.md）")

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

    # 源里删掉的文件在仓库里也要删，否则镜像会残留
    for path in sorted(dst.rglob("*"), reverse=True):
        rel = path.relative_to(dst)
        if ignored(rel):
            continue
        if path.is_dir():
            if not (src / rel).is_dir():
                shutil.rmtree(path)
        elif not (src / rel).is_file():
            path.unlink()

    print(f"已回写技能 {name} -> {dst}")


if __name__ == "__main__":
    names = [arg for arg in sys.argv[1:] if not arg.startswith("-")]
    if len(names) != 1:
        raise SystemExit("用法：python3 scripts/sync-skill.py <技能名>")
    sync(names[0])