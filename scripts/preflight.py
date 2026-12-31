#!/usr/bin/env python3
"""插件发布前校验：同步检查、依赖/构建/测试、页面资源、打包与索引/README 一致性。

用法：
  python3 scripts/preflight.py <插件目录名> [...]
  python3 scripts/preflight.py --ci <插件目录名> [...]   # CI：跳过开发目录同步检查

只有带 package.json 的插件才会安装依赖并运行 typecheck/build/check/test；其余插件保持零依赖，只跑 test/harness.mjs。
"""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
DEV_ROOT = Path(os.environ.get("PLUGIN_DEV_DIR", Path.home() / ".aiverse" / "plugin-dev"))
VIRTUAL_HOST = "https://appassets.androidplatform.net"
FORBIDDEN_PAGE_TOKENS = ("aicode-ui-vue.js", "/__aicode/ui.css", "vue.global")
GENERATED_PATHS = ("dist", "test/harness-core.mjs")


def fail(message: str) -> None:
    raise SystemExit(f"preflight 失败：{message}")


def run_checked(cmd: list[str], cwd: Path) -> None:
    print(f"[{cwd.name}] $ {' '.join(cmd)}")
    result = subprocess.run(cmd, cwd=cwd)
    if result.returncode != 0:
        fail(f"命令退出码 {result.returncode}: {' '.join(cmd)}")


def file_list(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for rel in GENERATED_PATHS:
        target = root / rel
        if target.is_dir():
            for path in sorted(target.rglob("*")):
                if path.is_file():
                    out[path.relative_to(root).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
        elif target.is_file():
            out[rel] = hashlib.sha256(target.read_bytes()).hexdigest()
    return out


def has_npm_script(plugin_dir: Path, name: str) -> bool:
    pkg = json.loads((plugin_dir / "package.json").read_text(encoding="utf-8"))
    return bool((pkg.get("scripts") or {}).get(name))


def node_runner(plugin_dir: Path) -> str:
    return "pnpm" if (plugin_dir / "pnpm-lock.yaml").is_file() else "npm"


def ensure_node_deps(plugin_dir: Path) -> None:
    if (plugin_dir / "node_modules").is_dir():
        return
    if node_runner(plugin_dir) == "pnpm":
        run_checked(["pnpm", "install", "--frozen-lockfile"], plugin_dir)
        return
    lock = plugin_dir / "package-lock.json"
    cmd = ["npm", "ci" if lock.is_file() else "install", "--no-audit", "--no-fund"]
    run_checked(cmd, plugin_dir)


def check_pages(plugin_dir: Path, manifest: dict) -> None:
    contributes = manifest.get("contributes") or {}
    pages = []
    for rel in (contributes.get("configPage"), manifest.get("configPage")):
        if isinstance(rel, str) and rel:
            pages.append(rel)
    for entry in contributes.get("uiEntries") or []:
        if isinstance(entry, dict) and isinstance(entry.get("page"), str):
            pages.append(entry["page"])
    seen = set()
    for rel in pages:
        if rel in seen:
            continue
        seen.add(rel)
        page = plugin_dir / rel
        if not page.is_file():
            fail(f"{plugin_dir.name}: 页面缺失 {rel}")
        html = page.read_text(encoding="utf-8")
        for token in FORBIDDEN_PAGE_TOKENS:
            if token in html:
                fail(f"{plugin_dir.name}: 页面 {rel} 不得引用 {token}")
        index = html.find("/__aicode/")
        while index != -1:
            if not html[:index].endswith(VIRTUAL_HOST):
                fail(f"{plugin_dir.name}: 页面 {rel} 的 /__aicode/ 资源必须使用绝对虚拟域 {VIRTUAL_HOST}/__aicode/...")
            index = html.find("/__aicode/", index + 1)
        for attr in re.findall(r'(?:src|href)="([^"]+)"', html):
            if attr.startswith(("http://", "https://", "//", "#", "data:")):
                continue
            target = (page.parent / attr).resolve()
            if not target.is_file():
                fail(f"{plugin_dir.name}: 页面 {rel} 引用的资源不存在：{attr}")


def check_readme(name: str) -> None:
    readme = ROOT / "README.md"
    if not readme.is_file():
        fail("缺少仓库根 README.md")
    text = readme.read_text(encoding="utf-8")
    if f"[`{name}/`]({name}/)" not in text:
        fail(f"根 README 插件表缺少 {name} 的条目")
    if not re.search(rf"^##\s+{re.escape(name)}(?:（|\s|$)", text, re.M):
        fail(f"根 README 缺少 ## {name} 章节")


def check_sync(name: str, ci: bool) -> None:
    src = DEV_ROOT / name
    if ci:
        return
    if not (src / "plugin.json").is_file():
        print(f"[{name}] 跳过同步检查：开发目录不存在（{src}）")
        return
    result = subprocess.run([sys.executable, str(ROOT / "scripts" / "sync-dev.py"), "--check", name], cwd=ROOT)
    if result.returncode != 0:
        fail(f"{name}: 开发目录与仓库不一致，请先运行 python3 scripts/sync-dev.py {name}")


def check_plugin(name: str, ci: bool) -> None:
    plugin_dir = ROOT / name
    manifest_path = plugin_dir / "plugin.json"
    if not manifest_path.is_file():
        fail(f"找不到插件清单：{manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    check_sync(name, ci)

    before = file_list(plugin_dir)
    has_pkg = (plugin_dir / "package.json").is_file()
    if has_pkg:
        ensure_node_deps(plugin_dir)
        runner = node_runner(plugin_dir)
        for script in ("typecheck", "build", "check"):
            if has_npm_script(plugin_dir, script):
                run_checked([runner, "run", script], plugin_dir)
        if has_npm_script(plugin_dir, "test"):
            run_checked([runner, "test"], plugin_dir)
        elif (plugin_dir / "test" / "harness.mjs").is_file():
            run_checked(["node", "test/harness.mjs"], plugin_dir)
        after = file_list(plugin_dir)
        if before and before != after:
            changed = sorted(key for key in set(before) | set(after) if before.get(key) != after.get(key))
            fail(f"{name}: 构建产物与仓库不一致（{', '.join(changed[:8])}）；请在开发目录 {runner} run build 后重新同步")
        if not before and after:
            print(f"[{name}] 提示：构建生成了 dist / test/harness-core.mjs，记得一起提交")
        check_pages(plugin_dir, manifest)
    elif (plugin_dir / "test" / "harness.mjs").is_file():
        run_checked(["node", "test/harness.mjs"], plugin_dir)

    run_checked([sys.executable, str(ROOT / "scripts" / "package.py"), name], ROOT)
    check_readme(name)
    print(f"preflight ok: {name}")


def main() -> None:
    ci = False
    names: list[str] = []
    for arg in sys.argv[1:]:
        if arg == "--ci":
            ci = True
        elif arg.startswith("-"):
            raise SystemExit(f"未知参数：{arg}")
        else:
            names.append(arg)
    if not names:
        raise SystemExit("用法：python3 scripts/preflight.py [--ci] <插件目录名> [...]")
    run_checked([sys.executable, str(ROOT / "scripts" / "validate_index.py")], ROOT)
    for name in names:
        check_plugin(name, ci)


if __name__ == "__main__":
    main()
