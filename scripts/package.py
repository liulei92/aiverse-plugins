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
import urllib.parse
import zipfile

ROOT = Path(__file__).resolve().parents[1]
if len(sys.argv) < 2:
    raise SystemExit("用法：python3 scripts/package.py <插件目录名>")

MAX_MANIFEST_BYTES = 256 * 1024
MAX_NAME = 80
MAX_DESCRIPTION = 600
MAX_LOCALES = 16
MAX_IDS_PER_TYPE = 64
MAX_PATH_LENGTH = 200
MAX_PATH_DEPTH = 8

TOP_LEVEL_KEYS = {
    "$schema", "manifestVersion", "id", "name", "version", "publisher", "repository",
    "description", "license", "engines", "runtime", "contributes", "configPage", "styleTokens", "icon",
}
CONTRIBUTES_KEYS = {
    "skills", "agents", "workspaceTools", "uiEntries", "tools", "hooks", "mcp", "providers",
    "sessionSources", "shizuku", "ssh", "overlay", "backup", "modelAccess", "configPage", "styleTokens",
    "themes",
}
TOOL_KEYS = {"id", "title", "description", "inputSchema", "handler"}
HOOK_KEYS = {"id", "event", "handler", "mode"}
PROVIDER_KEYS = {"id", "name", "description", "format", "baseUrl"}
UI_ENTRY_KEYS = {"id", "slot", "title", "page", "handler", "confirm", "icon", "picker", "presentation", "sheet"}
RUNTIME_KEYS = {"type", "entry", "command", "dependencies", "resident"}
THEME_REF_KEYS = {"id", "file"}

PLUGIN_ID = re.compile(r"^[^\W\d_][\w-]{0,31}\.[^\W\d_][\w-]{0,31}$")
PUBLISHER = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
LOCAL_ID = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
HANDLER_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")
BUILTIN_ICON = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
LANGUAGE_TAG = re.compile(r"^[a-z]{2,3}(-[a-z0-9]{2,8})*$")
SEMVER = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")

HOOK_EVENTS = {
    "app.started", "agent.run.started", "agent.run.finished",
    "agent.request.started", "agent.request.finished",
    "agent.tool.started", "agent.tool.finished", "agent.compaction",
    "agent.tool.before", "agent.tool.after", "agent.http.before", "agent.permission.review",
    "plugin.installed", "plugin.uninstalled", "plugin.enabled", "plugin.disabled",
    "backup.export.before", "backup.import.finished",
}
HOOK_TRANSFORM = {"agent.tool.before", "agent.tool.after", "agent.http.before"}
HOOK_REVIEW = {"agent.permission.review"}
HOOK_MODES = {"observe", "transform", "review"}
UI_SLOTS = {
    "settings.general", "settings.ai", "settings.environment", "settings.permissions",
    "settings.data", "settings.help", "drawer.footer", "chat.header.menu", "chat.welcome",
    "chat.session.menu", "files.tree.menu", "editor.selection.menu", "backup.data",
}


def is_safe_path(value):
    if not isinstance(value, str) or not value or len(value) > MAX_PATH_LENGTH:
        return False
    if value.startswith("/") or "\\" in value:
        return False
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        return False
    parts = value.split("/")
    return len(parts) <= MAX_PATH_DEPTH and all(p and p not in (".", "..") for p in parts)


def validate_manifest(manifest, manifest_path):
    """按宿主 PluginManifestParser 的关键限制校验，宿主拒收的清单不进包。"""
    errors = []

    def bad(path, reason):
        errors.append(f"{path}：{reason}")

    def check_localized(value, path, limit, allow_newlines=False):
        if isinstance(value, str):
            entries = [("default", value)]
        elif isinstance(value, dict) and 0 < len(value) <= MAX_LOCALES:
            entries = list(value.items())
        else:
            bad(path, f"必须是字符串或 1~{MAX_LOCALES} 个语言标签的对象")
            return
        seen_tags = set()
        for tag, text in entries:
            where = path if tag == "default" else f"{path}.{tag}"
            normalized = tag.strip().lower().replace("_", "-")
            if normalized != "default" and not LANGUAGE_TAG.match(normalized):
                bad(where, "语言标签格式不合法")
            elif normalized in seen_tags:
                bad(where, "语言标签重复")
            else:
                seen_tags.add(normalized)
            if not isinstance(text, str):
                bad(where, "必须是字符串")
                continue
            text = text.strip()
            if not text:
                bad(where, "不能为空")
            elif len(text) > limit:
                bad(where, f"长度 {len(text)} 超过宿主上限 {limit}")
            elif any((ord(c) < 32 and not (allow_newlines and c == "\n")) or ord(c) == 127 for c in text):
                bad(where, "含控制字符")

    if not isinstance(manifest, dict):
        return ["plugin.json：根节点必须是对象"]
    if manifest_path.stat().st_size > MAX_MANIFEST_BYTES:
        bad("plugin.json", f"超过 {MAX_MANIFEST_BYTES // 1024} KiB")
    for key in set(manifest) - TOP_LEVEL_KEYS:
        bad(key, "未知顶层字段")

    if manifest.get("manifestVersion") != 1 or isinstance(manifest.get("manifestVersion"), bool):
        bad("manifestVersion", "必须是整数 1")

    pid = manifest.get("id")
    if not isinstance(pid, str) or not PLUGIN_ID.match(pid):
        bad("id", "格式必须是 publisher.name，每段字母开头、不超过 32 字符")
    publisher = manifest.get("publisher")
    if not isinstance(publisher, str) or not PUBLISHER.match(publisher):
        bad("publisher", "小写字母开头，只能含小写字母、数字、连字符")
    elif isinstance(pid, str) and pid.split(".")[0] != publisher:
        bad("publisher", "必须等于插件 id 的第一段")

    for key, limit, allow_nl in (("name", MAX_NAME, False), ("description", MAX_DESCRIPTION, True)):
        if key not in manifest:
            bad(key, "缺少必填字段")
        else:
            check_localized(manifest[key], key, limit, allow_nl)

    version = manifest.get("version")
    if not isinstance(version, str) or not SEMVER.match(version):
        bad("version", "必须是 SemVer，例如 1.0.0")

    license_text = manifest.get("license")
    if not isinstance(license_text, str) or not license_text.strip() or len(license_text.strip()) > 100:
        bad("license", "缺少必填字段或超过 100 字符")

    repo = manifest.get("repository")
    if not isinstance(repo, str) or not repo.strip():
        bad("repository", "缺少必填字段")
    else:
        repo = repo.strip()
        uri = urllib.parse.urlsplit(repo)
        if (len(repo) > 300 or uri.scheme != "https" or not uri.hostname or uri.username or uri.password
                or uri.query or uri.fragment or not uri.path.strip("/")):
            bad("repository", "必须是 https 地址，且不带账号、查询、片段与空路径")

    engines = manifest.get("engines")
    if not isinstance(engines, dict):
        bad("engines", "缺少必填字段")
    else:
        for key in set(engines) - {"pluginApi"}:
            bad(f"engines.{key}", "未知字段")
        api = engines.get("pluginApi")
        if not isinstance(api, str) or not api.strip():
            bad("engines.pluginApi", "缺少版本范围")
        else:
            major = re.match(r"^[\^~]?\s*(\d+)", api.strip())
            if major and major.group(1) != "1":
                bad("engines.pluginApi", f"宿主插件 API 是 1.0.0，{api} 不包含它")

    runtime = manifest.get("runtime")
    if runtime is not None:
        if not isinstance(runtime, dict):
            bad("runtime", "必须是对象")
        else:
            for key in set(runtime) - RUNTIME_KEYS:
                bad(f"runtime.{key}", "未知字段")
            rtype = runtime.get("type")
            if rtype not in ("javascript", "python"):
                bad("runtime.type", "只支持 javascript 或 python")
            entry = runtime.get("entry")
            if not is_safe_path(entry):
                bad("runtime.entry", "必须是包内相对路径")
            else:
                suffixes = (".js", ".mjs", ".cjs") if rtype == "javascript" else (".py",) if rtype == "python" else ()
                if suffixes and not entry.lower().endswith(suffixes):
                    bad("runtime.entry", f"后缀必须与 runtime.type={rtype} 匹配")
            if "resident" in runtime and not isinstance(runtime["resident"], bool):
                bad("runtime.resident", "必须是布尔值")

    contributes = manifest.get("contributes")
    if contributes is not None:
        if not isinstance(contributes, dict):
            bad("contributes", "必须是对象")
        else:
            for key in set(contributes) - CONTRIBUTES_KEYS:
                bad(f"contributes.{key}", "未知贡献类型")
            has_contribution = any(
                contributes.get(key)
                for key in ("skills", "agents", "workspaceTools", "uiEntries", "tools", "hooks", "mcp", "providers", "sessionSources")
            ) or any(
                contributes.get(key) is not None
                for key in ("shizuku", "ssh", "overlay", "backup", "modelAccess", "configPage", "styleTokens", "themes")
            )
            if not has_contribution:
                bad("contributes", "至少要声明一项贡献")

            def check_list(key, keys_allowed, check_item):
                items = contributes.get(key)
                if items is None:
                    return
                if not isinstance(items, list) or len(items) > MAX_IDS_PER_TYPE:
                    bad(f"contributes.{key}", f"必须是数组且不超过 {MAX_IDS_PER_TYPE} 项")
                    return
                seen = set()
                for index, item in enumerate(items):
                    path = f"contributes.{key}[{index}]"
                    if not isinstance(item, dict):
                        bad(path, "必须是对象")
                        continue
                    for extra in set(item) - keys_allowed:
                        bad(f"{path}.{extra}", "未知字段")
                    item_id = item.get("id")
                    if not isinstance(item_id, str) or not LOCAL_ID.match(item_id):
                        bad(f"{path}.id", "格式不合法")
                    elif item_id in seen:
                        bad(f"{path}.id", "id 重复")
                    else:
                        seen.add(item_id)
                    check_item(item, path)

            def check_tool(item, path):
                if "title" not in item:
                    bad(f"{path}.title", "缺少必填字段")
                else:
                    check_localized(item["title"], f"{path}.title", MAX_NAME)
                if "description" in item:
                    check_localized(item["description"], f"{path}.description", MAX_DESCRIPTION)
                schema = item.get("inputSchema")
                if not is_safe_path(schema) or not schema.lower().endswith(".json"):
                    bad(f"{path}.inputSchema", "必须是包内相对路径且以 .json 结尾")
                handler = item.get("handler")
                if not isinstance(handler, str) or not HANDLER_NAME.match(handler):
                    bad(f"{path}.handler", "格式不合法")

            def check_hook(item, path):
                event = item.get("event")
                mode = item.get("mode", "observe")
                if event not in HOOK_EVENTS:
                    bad(f"{path}.event", f"宿主不支持 {event!r}")
                if mode not in HOOK_MODES:
                    bad(f"{path}.mode", "只支持 observe / transform / review")
                elif event in HOOK_TRANSFORM and mode != "transform":
                    bad(f"{path}.mode", "该事件必须用 transform")
                elif event in HOOK_REVIEW and mode != "review":
                    bad(f"{path}.mode", "该事件必须用 review")
                elif event not in HOOK_TRANSFORM | HOOK_REVIEW and mode != "observe":
                    bad(f"{path}.mode", "该事件只能用 observe")
                handler = item.get("handler")
                if not isinstance(handler, str) or not HANDLER_NAME.match(handler):
                    bad(f"{path}.handler", "格式不合法")

            def check_provider(item, path):
                if "name" not in item:
                    bad(f"{path}.name", "缺少必填字段")
                else:
                    check_localized(item["name"], f"{path}.name", MAX_NAME)
                if "description" in item:
                    check_localized(item["description"], f"{path}.description", MAX_DESCRIPTION)
                if item.get("format") != "openai":
                    bad(f"{path}.format", "只支持 openai")
                base_url = item.get("baseUrl")
                if not isinstance(base_url, str) or len(base_url.strip()) > 2048:
                    bad(f"{path}.baseUrl", "缺少地址或超过 2048 字符")
                else:
                    uri = urllib.parse.urlsplit(base_url.strip())
                    if (uri.scheme not in ("http", "https") or not uri.hostname
                            or uri.username or uri.password or uri.query or uri.fragment):
                        bad(f"{path}.baseUrl", "必须是 http/https 绝对地址，不带账号、查询与片段")

            def check_ui_entry(item, path):
                if item.get("slot") not in UI_SLOTS:
                    bad(f"{path}.slot", f"宿主不支持槽位 {item.get('slot')!r}")
                if "title" not in item:
                    bad(f"{path}.title", "缺少必填字段")
                else:
                    check_localized(item["title"], f"{path}.title", MAX_NAME)
                page = item.get("page")
                if page is not None and (not is_safe_path(page) or not page.lower().endswith((".html", ".htm"))):
                    bad(f"{path}.page", "必须是 .html 包内相对路径")
                handler = item.get("handler")
                if handler is not None and (not isinstance(handler, str) or not HANDLER_NAME.match(handler)):
                    bad(f"{path}.handler", "格式不合法")
                icon = item.get("icon")
                if icon is not None and (not isinstance(icon, str) or not BUILTIN_ICON.match(icon.strip())):
                    bad(f"{path}.icon", "只支持内置图标名")

            def check_theme_ref(item, path):
                file = item.get("file")
                if not isinstance(file, str) or not is_safe_path(file) or not file.lower().endswith(".json"):
                    bad(f"{path}.file", "必须是包内 .json 相对路径")

            check_list("tools", TOOL_KEYS, check_tool)
            check_list("hooks", HOOK_KEYS, check_hook)
            check_list("providers", PROVIDER_KEYS, check_provider)
            check_list("uiEntries", UI_ENTRY_KEYS, check_ui_entry)
            check_list("themes", THEME_REF_KEYS, check_theme_ref)

            config_page = contributes.get("configPage")
            if config_page is not None and (not is_safe_path(config_page) or not config_page.lower().endswith((".html", ".htm"))):
                bad("contributes.configPage", "必须是 .html 包内相对路径")

    config_page = manifest.get("configPage")
    if config_page is not None and (not is_safe_path(config_page) or not config_page.lower().endswith((".html", ".htm"))):
        bad("configPage", "必须是 .html 包内相对路径")

    icon = manifest.get("icon")
    if icon is not None:
        if not isinstance(icon, str) or not icon.strip():
            bad("icon", "不能为空")
        elif icon.strip().lower().endswith((".png", ".webp")):
            if not is_safe_path(icon.strip()):
                bad("icon", "包内图标路径不合法")
        elif not BUILTIN_ICON.match(icon.strip()):
            bad("icon", "只能是内置图标名或 .png/.webp 包内路径")

    return errors


PLUGIN_DIR = ROOT / sys.argv[1]
manifest_path = PLUGIN_DIR / "plugin.json"
if not manifest_path.is_file():
    raise SystemExit(f"找不到 {manifest_path}")

manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
manifest_errors = validate_manifest(manifest, manifest_path)
if manifest_errors:
    raise SystemExit("清单不符合宿主解析规则：\n" + "\n".join(f"- {e}" for e in manifest_errors))

pid, version = manifest["id"], manifest["version"]
assert pid.split(".")[0] == manifest["publisher"], "插件 ID 前缀必须等于 publisher"

# runtime 只在声明 tools / hooks / sessionSources 时才是必填，纯页面插件可以没有。
runtime = manifest.get("runtime")
if runtime:
    entry = PLUGIN_DIR / runtime["entry"]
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
# 主题包 JSON 里引用的图标/背景等资源不在清单里，需要再递归收集一层。
for theme_ref in (manifest.get("contributes") or {}).get("themes") or []:
    if not isinstance(theme_ref, dict):
        continue
    theme_file = theme_ref.get("file")
    if not isinstance(theme_file, str) or not is_safe_path(theme_file):
        continue
    theme_path = PLUGIN_DIR / theme_file
    if not theme_path.is_file():
        continue
    try:
        theme_spec = json.loads(theme_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        continue
    collect(theme_spec, files)
for extra in ("LICENSE", "README.md", "NOTICE"):
    path = PLUGIN_DIR / extra
    if path.is_file():
        files.add(path)
for name in ("dist", "lib", "pages", "providers", "schemas", "assets", "skills", "agents", "data"):
    directory = PLUGIN_DIR / name
    if directory.is_dir():
        files.update(p for p in directory.rglob("*") if p.is_file())
files = sorted(files)

for path in files:
    assert path.stat().st_size <= 2 * 1024 * 1024, f"单文件超过 2 MiB：{path}"
assert sum(p.stat().st_size for p in files) <= 16 * 1024 * 1024, "解压后总大小超过 16 MiB"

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
# 固定包内文件时间戳与权限，让相同输入产出相同 sha256（便于核对 Release 资产）。
FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
    for path in files:
        info = zipfile.ZipInfo(path.relative_to(PLUGIN_DIR).as_posix(), date_time=FIXED_ZIP_TIME)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        archive.writestr(info, path.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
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