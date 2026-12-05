#!/usr/bin/env python3
"""校验根目录 index.json：结构合法，且与各插件的 plugin.json 同源。

规则对齐宿主 PluginIndexParser（schema_version=1、author 等于 id 首段、
tags 取值受限、version 为合法 semver）；额外交叉核对每个插件目录：
索引条目必须存在，id / version / publisher / repository 必须一致，
logo 指向本仓库 main 分支时文件必须真实存在。

用法：python3 scripts/validate_index.py
"""
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "index.json"
RAW_PREFIX = "https://raw.githubusercontent.com/liulei92/aiverse-plugins/main/"

ID_RE = re.compile(r"^[\w\u4e00-\u9fff-]{1,32}\.[\w\u4e00-\u9fff-]{1,32}$")
AUTHOR_RE = re.compile(r"^[\w\u4e00-\u9fff-]{1,32}$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$")
ALLOWED_TAGS = {"provider", "tool", "skill", "agent", "mcp", "ui", "integration", "other"}

errors: list[str] = []


def err(message: str) -> None:
    errors.append(message)


def check_localized(plugin_id: str, field: str, value) -> None:
    if isinstance(value, str):
        if not value.strip():
            err(f"{plugin_id}: {field} 为空")
        return
    if isinstance(value, dict):
        if not value:
            err(f"{plugin_id}: {field} 映射不能为空")
            return
        for tag, text in value.items():
            if not isinstance(text, str) or not text.strip():
                err(f"{plugin_id}: {field}.{tag} 不是非空字符串")
        return
    err(f"{plugin_id}: {field} 必须是字符串或语言映射")


def check_index(index: dict) -> dict[str, dict]:
    if index.get("schema_version") != 1:
        err(f"schema_version 必须为 1，实际为 {index.get('schema_version')!r}")
    plugins = index.get("plugins")
    if not isinstance(plugins, list):
        err("plugins 必须是数组")
        return {}

    entries: dict[str, dict] = {}
    for item in plugins:
        if not isinstance(item, dict):
            err("plugins 中存在非对象条目")
            continue
        plugin_id = item.get("id", "")
        if not isinstance(plugin_id, str) or not ID_RE.match(plugin_id):
            err(f"非法插件 ID: {plugin_id!r}（应为 `作者名.插件名`，各段 1–32 字符）")
            continue
        if plugin_id in entries:
            err(f"重复条目: {plugin_id}")
        entries[plugin_id] = item

        version = item.get("version", "")
        if not isinstance(version, str) or version.startswith("v") or not SEMVER_RE.match(version):
            err(f"{plugin_id}: version 不是合法 semver: {version!r}")

        author = item.get("author", "")
        if not isinstance(author, str) or not AUTHOR_RE.match(author):
            err(f"{plugin_id}: author 非法: {author!r}")
        elif author != plugin_id.split(".")[0]:
            err(f"{plugin_id}: author({author}) 必须与 id 第一段一致")

        check_localized(plugin_id, "name", item.get("name"))
        check_localized(plugin_id, "description", item.get("description"))

        tags = item.get("tags", [])
        if not isinstance(tags, list):
            err(f"{plugin_id}: tags 必须是数组")
        else:
            bad = [tag for tag in tags if tag not in ALLOWED_TAGS]
            if bad:
                err(f"{plugin_id}: 未知 tags {bad}")
            if len(tags) > 4 or len(set(tags)) != len(tags):
                err(f"{plugin_id}: tags 超过 4 个或有重复")

        url = item.get("repository")
        parsed = urlparse(url) if isinstance(url, str) else None
        if parsed is None or parsed.scheme != "https" or parsed.hostname != "github.com":
            err(f"{plugin_id}: repository 必须是 https 的 github.com 地址: {url!r}")

        for field in ("logo", "homepage", "package_url"):
            value = item.get(field)
            if value is not None and not (isinstance(value, str) and value.startswith("https://")):
                err(f"{plugin_id}: {field} 必须是 https 地址: {value!r}")

        logo = item.get("logo")
        if isinstance(logo, str) and logo.startswith(RAW_PREFIX):
            rel = logo[len(RAW_PREFIX):]
            if not (ROOT / rel).is_file():
                err(f"{plugin_id}: logo 指向的文件不存在: {rel}")
    return entries


def check_manifests(entries: dict[str, dict]) -> None:
    for manifest_path in sorted(ROOT.glob("*/plugin.json")):
        raw = manifest_path.read_text(encoding="utf-8")
        try:
            manifest = json.loads(raw)
        except json.JSONDecodeError as exc:
            err(f"{manifest_path.relative_to(ROOT)}: JSON 解析失败: {exc}")
            continue
        plugin_id = manifest.get("id", "")
        entry = entries.get(plugin_id)
        if entry is None:
            err(f"{manifest_path.relative_to(ROOT)}: index.json 缺少条目 {plugin_id}")
            continue
        if entry.get("version") != manifest.get("version"):
            err(f"{plugin_id}: index version({entry.get('version')}) 与清单({manifest.get('version')}) 不一致")
        if entry.get("author") != manifest.get("publisher"):
            err(f"{plugin_id}: index author({entry.get('author')}) 与清单 publisher({manifest.get('publisher')}) 不一致")
        if entry.get("repository") != manifest.get("repository"):
            err(f"{plugin_id}: index repository 与清单不一致")
        if entry.get("name") != manifest.get("name"):
            err(f"{plugin_id}: index name 与清单不一致")
        if entry.get("description") != manifest.get("description"):
            err(f"{plugin_id}: index description 与清单不一致")


def main() -> int:
    if not INDEX.is_file():
        print("::error::找不到 index.json")
        return 1
    try:
        index = json.loads(INDEX.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        print(f"::error::index.json 解析失败: {exc}")
        return 1
    if INDEX.stat().st_size > 2 * 1024 * 1024:
        err("index.json 超过 2 MiB")

    entries = check_index(index)
    check_manifests(entries)

    if errors:
        for message in errors:
            print(f"::error::{message}")
        print(f"\n共 {len(errors)} 处问题")
        return 1
    print(f"index.json 校验通过，共 {len(entries)} 个插件条目")
    return 0


if __name__ == "__main__":
    sys.exit(main())