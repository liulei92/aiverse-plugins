#!/usr/bin/env python3
"""把本仓库 skill/<技能名>/ 安装到 ~/.aiverse/skills/<技能名>/。

仓库是母版，技能目录是安装副本；换机或改完仓库后跑一次即可。
目标已存在时默认拒绝，避免覆盖技能目录里的改动；确需覆盖加 --force。

用法：python3 scripts/install-skill.py <技能名> [--force]
"""
from pathlib import Path
import os
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
SKILL_ROOT = Path(os.environ.get("SKILL_DIR", Path.home() / ".aiverse" / "skills"))


def install(name: str, force: bool) -> None:
    src = ROOT / "skill" / name
    dst = SKILL_ROOT / name
    if not (src / "SKILL.md").is_file():
        raise SystemExit(f"{src} 不是技能目录（缺 SKILL.md）")
    if dst.exists() and not force:
        raise SystemExit(f"{dst} 已存在；确认用仓库内容覆盖时加 --force")

    if dst.exists():
        shutil.rmtree(dst)

    for path in src.rglob("*"):
        rel = path.relative_to(src)
        target = dst / rel
        if path.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)

    print(f"已安装技能 {name} -> {dst}")


if __name__ == "__main__":
    names = [arg for arg in sys.argv[1:] if not arg.startswith("-")]
    if len(names) != 1:
        raise SystemExit("用法：python3 scripts/install-skill.py <技能名> [--force]")
    install(names[0], "--force" in sys.argv)