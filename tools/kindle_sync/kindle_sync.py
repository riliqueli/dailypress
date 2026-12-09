#!/usr/bin/env python3
"""
DailyPress / Obsidian Kindle, Readest & Web Highlight Local Archiver + Cloud Sync
- Parses Kindle `My Clippings.txt` (Chinese & English highlight/note pairing)
- Imports local Readest highlights & Obsidian web clipping highlights (`==...==`, `<mark>`, etc.)
- Privacy guardrail: verifies target archive directory is ignored/untracked by Vault Git before writing
- Authenticates via least-privilege 6-digit `agent_kindle` pairing & idempotent 80-item batches (<=120 KiB)
"""

from __future__ import annotations

import argparse
import hashlib
import html as html_lib
import json
import os
import re
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any


def _default_cache_dir() -> Path:
    env_cache = os.environ.get("DAILYPRESS_CACHE_DIR", "").strip()
    if env_cache:
        return Path(env_cache)
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local"))
        return base / "DailyPress" / "tools-cache"
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    return (Path(xdg) if xdg else Path.home() / ".cache") / "dailypress-tools"


def _default_readest_dir() -> Path:
    if os.name == "nt":
        base = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
        return base / "com.bilingify.readest" / "Readest" / "Books"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "com.bilingify.readest" / "Readest" / "Books"
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    return (Path(xdg_data) if xdg_data else Path.home() / ".local" / "share") / "com.bilingify.readest" / "Readest" / "Books"


VAULT_ROOT = Path(os.environ.get("DAILYPRESS_VAULT", "").strip() or (Path.home() / "ObsidianVault"))
KINDLE_ARCHIVE_DIR = VAULT_ROOT / "读书笔记" / "Kindle"
READEST_ARCHIVE_DIR = VAULT_ROOT / "读书笔记" / "Readest"
WEB_LOG_DIR = VAULT_ROOT / "读书笔记" / "网页划线"
READWISE_BOOKS_DIR = VAULT_ROOT / "Readwise" / "Books"
DEFAULT_WEB_DIRS = [
    VAULT_ROOT / "source" / "web",
    VAULT_ROOT / "collection",
    VAULT_ROOT / "Clippings",
]
READEST_DATA_DIR = _default_readest_dir()
TOOLS_CACHE_DIR = _default_cache_dir()
TOKEN_FILE = TOOLS_CACHE_DIR / "kindle_token.json"
WEB_SYNC_STATE_FILE = TOOLS_CACHE_DIR / "web_highlights_synced.json"
READEST_SYNC_STATE_FILE = TOOLS_CACHE_DIR / "readest_highlights_synced.json"
KINDLE_SYNC_STATE_FILE = TOOLS_CACHE_DIR / "kindle_highlights_synced.json"
ALIAS_FILE = KINDLE_ARCHIVE_DIR / "_书名别名.json"
SYNC_LOG_FILE = KINDLE_ARCHIVE_DIR / "_Kindle同步记录.md"
DEFAULT_ORIGIN = os.environ.get("DAILYPRESS_ORIGIN", "").strip()
DEFAULT_BATCH_SIZE = 80
MAX_BATCH_BYTES = 120 * 1024


def trim_utf8(s: str, max_bytes: int) -> str:
    raw = (s or "").replace("\x00", "")
    enc = raw.encode("utf-8")
    if len(enc) <= max_bytes:
        return raw
    return enc[:max_bytes].decode("utf-8", errors="ignore").rstrip()


def norm_key(s: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s or "")).strip().lower()


def sha256_hex(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def safe_filename(title: str, max_len: int = 96) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", title).strip().rstrip(".")
    cleaned = re.sub(r"\s+", " ", cleaned)
    if not cleaned:
        cleaned = "未命名书籍"
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip(" .")
    return cleaned


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def trusted_origin(raw: str) -> str:
    """Enforce HTTPS (or loopback HTTP for local development) with no userinfo/path/query/fragment."""
    text = (raw or "").strip().rstrip("/")
    if not text:
        raise SystemExit("[错误] 请通过 --origin https://your-dailypress.workers.dev 或环境变量 DAILYPRESS_ORIGIN 指定你的自托管服务地址。")
    parsed = urllib.parse.urlparse(text)
    host = (parsed.hostname or "").lower()
    is_loopback = host in ("localhost", "127.0.0.1", "::1")
    if parsed.scheme not in ("https", "http") or (parsed.scheme == "http" and not is_loopback):
        raise SystemExit(f"[安全中止] 服务端地址必须使用 HTTPS（本机回环调试除外）：{raw}")
    if parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.params or parsed.query or parsed.fragment or not parsed.netloc:
        raise SystemExit(f"[安全中止] 服务端地址不能包含账号密码、路径或查询参数：{raw}")
    return f"{parsed.scheme}://{parsed.netloc}"


def _is_reparse_or_symlink(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if os.path.islink(path):
        return True
    file_attrs = getattr(st, "st_file_attributes", 0)
    if file_attrs & 0x0400:  # Windows FILE_ATTRIBUTE_REPARSE_POINT
        return True
    return False


def assert_safe_vault_target(target: Path, vault_root: Path = VAULT_ROOT) -> Path:
    """Reject symlinks, NTFS junctions, hardlinks, and any path escaping vault_root (root-to-leaf)."""
    root_real = vault_root.resolve()
    try:
        rel = target.relative_to(vault_root)
    except ValueError:
        try:
            rel = target.resolve().relative_to(root_real)
        except ValueError as exc:
            raise SystemExit(f"[安全中止] 目标路径越界 Vault 根目录：{target}") from exc
    cur = vault_root
    for part in rel.parts:
        cur = cur / part
        if cur.exists() or cur.is_symlink():
            if _is_reparse_or_symlink(cur):
                raise SystemExit(f"[安全中止] 拒绝通过符号链接或 Junction 写入：{cur}")
    if target.exists():
        st = os.lstat(target)
        if not os.path.isfile(target) or st.st_nlink > 1:
            raise SystemExit(f"[安全中止] 拒绝写入非普通文件或硬链接目标：{target}")
        resolved = target.resolve()
        try:
            resolved.relative_to(root_real)
        except ValueError as exc:
            raise SystemExit(f"[安全中止] 目标真实路径越界 Vault 根目录：{target}") from exc
    return target


def _assert_cache_outside_vault(cache_dir: Path, vault_root: Path = VAULT_ROOT) -> Path:
    resolved_cache = cache_dir.resolve()
    resolved_vault = vault_root.resolve()
    try:
        resolved_cache.relative_to(resolved_vault)
    except ValueError:
        return cache_dir
    raise SystemExit(
        f"[隐私红线中止] DAILYPRESS_CACHE_DIR ({cache_dir}) 不得位于 Obsidian Vault 目录 ({vault_root}) 内部，以免同步泄露令牌。"
    )


def _write_private_json(path: Path, data: Any) -> None:
    _assert_cache_outside_vault(path.parent)
    if _is_reparse_or_symlink(path.parent) or _is_reparse_or_symlink(path):
        raise SystemExit(f"[安全中止] 拒绝向符号链接/重解析点写入敏感文件：{path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{int(time.time() * 1000)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _atomic_write_vault_markdown(
    file_path: Path,
    rel_dir: str,
    text: str,
    expected_stat: os.stat_result | None = None,
) -> bool:
    """Crash-safe, re-verified atomic write inside an ignored vault archive directory.
    Returns False (skipping without clobbering) if a concurrent edit modified the target."""
    safe_target = assert_safe_vault_target(file_path)
    assert_not_tracked_by_vault_git(rel_dir, target_file=safe_target, allow_non_git=ALLOW_NON_GIT_VAULT)
    tmp = safe_target.with_name(f".{safe_target.name}.{os.getpid()}.{int(time.time() * 1000)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        # Re-verify path safety and optimistic concurrency guard immediately before replace
        assert_safe_vault_target(safe_target)
        if expected_stat is None:
            if safe_target.exists():
                return False
        else:
            cur_stat = os.lstat(safe_target)
            if (
                cur_stat.st_dev != expected_stat.st_dev
                or cur_stat.st_ino != expected_stat.st_ino
                or cur_stat.st_size != expected_stat.st_size
                or cur_stat.st_mtime_ns != expected_stat.st_mtime_ns
            ):
                return False
        os.replace(tmp, safe_target)
        return True
    finally:
        tmp.unlink(missing_ok=True)


def assert_not_tracked_by_vault_git(
    rel: str = "读书笔记/Kindle",
    target_file: Path | None = None,
    allow_non_git: bool = False,
) -> None:
    """Fail-closed privacy guardrail: ensures private reading notes are never tracked by Vault Git."""
    try:
        in_git = subprocess.run(
            ["git", "-C", str(VAULT_ROOT), "rev-parse", "--is-inside-work-tree"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
        )
    except OSError as exc:
        if allow_non_git:
            return
        raise SystemExit(f"[隐私红线中止] 无法执行 git 校验 Vault 忽略规则（{exc}）；如 Vault 非 Git 仓库请显式传入 --allow-non-git-vault。") from exc

    if in_git.returncode != 0:
        if allow_non_git:
            return
        raise SystemExit("[隐私红线中止] 当前 Vault 不是 Git 仓库；如确认无需 Git 隔离校验，请显式传入 --allow-non-git-vault。")

    check_rel = str(target_file.relative_to(VAULT_ROOT)).replace("\\", "/") if target_file is not None else rel
    tracked = subprocess.run(
        ["git", "-C", str(VAULT_ROOT), "ls-files", "--", check_rel],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=15,
    )
    if tracked.returncode != 0:
        raise SystemExit(f"[隐私红线中止] git ls-files 校验失败（exit={tracked.returncode}），已中止写入。")
    if tracked.stdout.strip():
        raise SystemExit(
            f"[隐私红线中止] 检测到 `{check_rel}` 下存在被日报 Git 跟踪的文件：\n{tracked.stdout}\n"
            "私人读书笔记严禁进入日报 Git 仓库！"
        )
    probe = check_rel if target_file is not None else f"{rel}/__probe__.md"
    ignored = subprocess.run(
        ["git", "-C", str(VAULT_ROOT), "check-ignore", "-q", probe],
        capture_output=True,
        timeout=15,
    )
    if ignored.returncode != 0:
        raise SystemExit(
            f"[隐私红线中止] `.gitignore` 未忽略 `{probe}`，已阻止写入以防隐私泄漏。"
        )


def load_aliases() -> dict[str, str]:
    if not ALIAS_FILE.exists():
        return {}
    try:
        data = json.loads(ALIAS_FILE.read_text(encoding="utf-8"))
        return {str(k): str(v) for k, v in data.items() if isinstance(v, str) and v.strip()}
    except Exception:
        return {}


def save_alias_template_if_needed(raw_titles: list[str]) -> None:
    KINDLE_ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    existing = load_aliases()
    changed = False
    for t in raw_titles:
        # 识别 32 位十六进制 MD5 侧载文件名，自动列进模板供用户按需重命名
        if re.fullmatch(r"[0-9a-fA-F]{32}", t.strip()) and t not in existing:
            existing[t] = ""
            changed = True
    if changed or not ALIAS_FILE.exists():
        ALIAS_FILE.write_text(json.dumps(existing, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def parse_kindle_clippings(clippings_path: Path, since_iso: str | None = None) -> list[dict[str, Any]]:
    """完整解析 Kindle My Clippings.txt（支持中英文、位置范围与笔记自动并入标注）"""
    raw = clippings_path.read_bytes().decode("utf-8-sig", errors="replace")
    since_dt = datetime.fromisoformat(since_iso) if since_iso else None

    raw_entries: list[dict[str, Any]] = []
    for idx, block in enumerate(raw.split("==========")):
        lines = [l.strip("\ufeff").rstrip("\r") for l in block.strip("\r\n\ufeff ").split("\n")]
        if len(lines) < 2:
            continue
        title_line = lines[0].strip()
        meta = lines[1].strip()
        text = "\n".join(lines[2:]).strip()
        if not title_line or not text or re.search(r"书签|Bookmark", meta, re.I):
            continue

        typ = "note" if re.search(r"笔记|Note", meta, re.I) else "highlight"
        m_title = re.match(r"^(.+?)\s*\(([^()]*)\)\s*$", title_line)
        raw_title, author = (
            (m_title.group(1).strip(), m_title.group(2).strip())
            if (m_title and m_title.group(1).strip())
            else (title_line.strip(), "")
        )
        if not raw_title:
            raw_title = author or "未命名书籍"

        loc: str | None = None
        loc_type: str | None = None
        m_loc = re.search(r"(?:位置|Location)\s*#?\s*(\d+(?:-\d+)?)", meta, re.I)
        if m_loc:
            loc, loc_type = m_loc.group(1), "location"
        else:
            m_page = re.search(r"(?:第\s*(\d+(?:-\d+)?)\s*页|page\s*(\d+(?:-\d+)?))", meta, re.I)
            if m_page:
                loc, loc_type = (m_page.group(1) or m_page.group(2)), "page"

        dt: datetime | None = None
        m_zh = re.search(r"(\d{4})年(\d{1,2})月(\d{1,2})日.*?(上午|下午)?\s*(\d{1,2}):(\d{2}):(\d{2})", meta)
        if m_zh:
            y, mo, d, ap, h, mi, s = m_zh.groups()
            hh = int(h)
            if ap == "下午" and hh < 12:
                hh += 12
            if ap == "上午" and hh == 12:
                hh = 0
            try:
                dt = datetime(int(y), int(mo), int(d), hh, int(mi), int(s))
            except ValueError:
                dt = None
        else:
            m_en = re.search(r"Added on (.+)$", meta)
            if m_en:
                date_str = m_en.group(1).strip()
                for fmt in ("%A, %B %d, %Y %I:%M:%S %p", "%A, %d %B %Y %H:%M:%S", "%B %d, %Y %I:%M:%S %p"):
                    try:
                        dt = datetime.strptime(date_str, fmt)
                        break
                    except ValueError:
                        pass

        if since_dt and dt and dt <= since_dt:
            continue

        loc_start = int(loc.split("-")[0]) if loc and loc.split("-")[0].isdigit() else None
        raw_entries.append(
            {
                "seq": idx,
                "type": typ,
                "rawTitle": raw_title,
                "author": author,
                "location": loc,
                "locationType": loc_type,
                "locStart": loc_start,
                "highlightedAt": f"{dt.isoformat()}+08:00" if dt else None,
                "text": text,
                "metaRaw": meta,
            }
        )

    # 将同书、同/相邻位置的笔记合并到对应标注的 note 字段
    highlights: list[dict[str, Any]] = []
    notes: list[dict[str, Any]] = []
    for e in raw_entries:
        if e["type"] == "highlight":
            e["note"] = ""
            highlights.append(e)
        else:
            notes.append(e)

    by_book_loc: dict[tuple[str, int | None], list[dict[str, Any]]] = {}
    for h in highlights:
        bk = norm_key(h["rawTitle"])
        by_book_loc.setdefault((bk, h["locStart"]), []).append(h)

    orphan_notes: list[dict[str, Any]] = []
    for n in notes:
        bk = norm_key(n["rawTitle"])
        matched = None
        cands = by_book_loc.get((bk, n["locStart"]))
        if cands:
            matched = cands[-1]
        elif n["locStart"] is not None:
            # Kindle 笔记位置有时落在标注结束位置
            for h in reversed(highlights):
                if norm_key(h["rawTitle"]) != bk or not h["location"]:
                    continue
                parts = h["location"].split("-")
                lo = int(parts[0]) if parts[0].isdigit() else -1
                hi = int(parts[-1]) if parts[-1].isdigit() else lo
                if lo <= n["locStart"] <= hi + 2:
                    matched = h
                    break
        if matched is not None:
            matched["note"] = f"{matched['note']}\n{n['text']}".strip() if matched["note"] else n["text"]
        else:
            orphan_notes.append(n)

    for n in orphan_notes:
        highlights.append(
            {
                **n,
                "text": f"[笔记] {n['text']}",
                "note": "",
            }
        )

    out: list[dict[str, Any]] = []
    for item in highlights:
        book_key = f"clippings:{sha256_hex(norm_key(item['rawTitle']) + '\0' + norm_key(item['author']))[:20]}"
        rec_seed = f"{book_key}\0{item['location'] or ''}\0{item['highlightedAt'] or ''}\0{norm_key(item['text'])}"
        out.append(
            {
                "bookSourceKey": trim_utf8(book_key, 280),
                "rawTitle": trim_utf8(item["rawTitle"], 580),
                "author": trim_utf8(item["author"], 380),
                "text": trim_utf8(item["text"], 39000),
                "note": trim_utf8(item["note"], 15500),
                "location": trim_utf8(item["location"], 170) if item["location"] else None,
                "locationType": trim_utf8(item["locationType"], 36) if item["locationType"] else None,
                "highlightedAt": item["highlightedAt"],
                "sourceRecordKey": trim_utf8(f"clip:{sha256_hex(rec_seed)[:24]}", 280),
            }
        )
    return out


def parse_readwise_books_dir(books_dir: Path) -> list[dict[str, Any]]:
    """兼容导入 Obsidian Vault/Readwise/Books/*.md 现有 10 本书划线"""
    if not books_dir.exists():
        return []
    out: list[dict[str, Any]] = []
    for p in sorted(books_dir.glob("*.md")):
        txt = p.read_text(encoding="utf-8", errors="replace")
        lines = txt.splitlines()
        raw_title = p.stem
        author = ""
        in_hl = False
        idx = 0
        for line in lines:
            if line.startswith("- Full Title:"):
                raw_title = line.split(":", 1)[1].strip() or raw_title
            elif line.startswith("- Author:"):
                author = line.split(":", 1)[1].strip().strip("[]")
            elif line.strip().startswith("## Highlights"):
                in_hl = True
            elif in_hl and line.startswith("- "):
                body = line[2:].strip()
                if not body:
                    continue
                loc: str | None = None
                loc_type: str | None = None
                m_loc = re.search(r"\s*\((Location|Page)\s+([0-9\-]+)\)\s*$", body, re.I)
                if m_loc:
                    loc_type = m_loc.group(1).lower()
                    loc = m_loc.group(2)
                    body = body[: m_loc.start()].strip()
                if not body:
                    continue
                idx += 1
                book_key = f"readwise:{sha256_hex(norm_key(raw_title) + '\0' + norm_key(author))[:20]}"
                rec_seed = f"{book_key}\0{loc or f'row-{idx}'}\0{norm_key(body)}"
                out.append(
                    {
                        "bookSourceKey": trim_utf8(book_key, 280),
                        "rawTitle": trim_utf8(raw_title, 580),
                        "author": trim_utf8(author, 380),
                        "text": trim_utf8(body, 39000),
                        "note": "",
                        "location": trim_utf8(loc, 170) if loc else None,
                        "locationType": trim_utf8(loc_type, 36) if loc_type else None,
                        "highlightedAt": None,
                        "sourceRecordKey": trim_utf8(f"rw:{sha256_hex(rec_seed)[:24]}", 280),
                    }
                )
    return out


def parse_readest_books_dir(books_dir: Path) -> list[dict[str, Any]]:
    """解析 Windows 本机 Readest 书架 library.json + Books/<hash>/config.json 中的全部有效划线与笔记"""
    lib_path = books_dir / "library.json"
    if not lib_path.exists():
        return []
    raw_lib = json.loads(lib_path.read_text(encoding="utf-8", errors="replace"))
    books = raw_lib if isinstance(raw_lib, list) else []
    out: list[dict[str, Any]] = []
    for book in books:
        if not isinstance(book, dict) or book.get("deletedAt"):
            continue
        bhash = str(book.get("hash") or "").strip()
        if not bhash:
            continue
        cfg_path = books_dir / bhash / "config.json"
        if not cfg_path.exists():
            continue
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            continue
        notes = cfg.get("booknotes")
        if not isinstance(notes, list) or not notes:
            continue
        raw_title = str(book.get("title") or book.get("sourceTitle") or bhash).strip()
        author = str(book.get("author") or "").strip()
        book_key = f"readest:{bhash}"
        for n in notes:
            if not isinstance(n, dict) or n.get("deletedAt"):
                continue
            ntype = str(n.get("type") or "")
            if ntype not in ("annotation", "excerpt", "notebook"):
                continue
            text = str(n.get("text") or "").strip()
            note_text = str(n.get("note") or "").strip()
            if not text and not note_text:
                continue
            if not text:
                text = f"[笔记] {note_text}"
                note_text = ""
            page = n.get("page")
            cfi = str(n.get("cfi") or "").strip()
            if isinstance(page, int) and page > 0:
                loc, loc_type = str(page), "page"
            elif cfi:
                loc, loc_type = trim_utf8(cfi, 160), "cfi"
            else:
                loc, loc_type = None, None
            ts_ms = n.get("createdAt") or n.get("updatedAt")
            highlighted_at: str | None = None
            if isinstance(ts_ms, (int, float)) and ts_ms > 0:
                try:
                    dt = datetime.fromtimestamp(ts_ms / 1000.0)
                    highlighted_at = f"{dt.strftime('%Y-%m-%dT%H:%M:%S')}+08:00"
                except Exception:
                    highlighted_at = None
            nid = str(n.get("id") or sha256_hex(f"{bhash}\0{loc or ''}\0{norm_key(text)}")[:20]).strip()
            out.append(
                {
                    "bookSourceKey": trim_utf8(book_key, 280),
                    "rawTitle": trim_utf8(raw_title, 580),
                    "author": trim_utf8(author, 380),
                    "text": trim_utf8(text, 39000),
                    "note": trim_utf8(note_text, 15500),
                    "location": loc,
                    "locationType": loc_type,
                    "highlightedAt": highlighted_at,
                    "sourceRecordKey": trim_utf8(f"rd:{bhash[:16]}:{nid}", 280),
                }
            )
    return out


def _parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    m = re.match(r"^---\r?\n(.*?)\r?\n---\r?\n?", text, flags=re.S)
    if not m:
        return {}, text
    meta: dict[str, str] = {}
    for line in m.group(1).splitlines():
        if ":" not in line or line.startswith((" ", "\t", "-")):
            continue
        k, v = line.split(":", 1)
        key = k.strip().lower()
        val = v.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        if key and val:
            meta[key] = val.strip()
    return meta, text[m.end() :]


def _clean_highlight_text(raw: str) -> str:
    txt = html_lib.unescape(raw or "")
    txt = re.sub(r"<br\s*/?>", " ", txt, flags=re.I)
    txt = re.sub(r"<[^>]+>", "", txt)
    txt = re.sub(r"\s+", " ", txt).strip()
    # 去掉整体包裹的粗体/斜体符号，保留内文
    while len(txt) >= 4 and ((txt.startswith("**") and txt.endswith("**")) or (txt.startswith("__") and txt.endswith("__"))):
        txt = txt[2:-2].strip()
    return txt


def _is_valid_highlight_text(txt: str) -> bool:
    if not txt:
        return False
    if re.search(r"sr-annote\s*\{", txt, re.I):
        return False
    if re.fullmatch(r"https?://\S+", txt):
        return False
    visible = re.sub(r"[\s\W_]+", "", txt, flags=re.U)
    return len(visible) >= 2


def _normalize_web_url(url: str) -> str:
    u = (url or "").strip()
    if not u or not re.match(r"^https?://\S+$", u, re.I):
        return ""
    if len(u.encode("utf-8")) > 1000:
        return ""
    return u


def _canonical_url_key(url: str) -> str:
    if not url:
        return ""
    try:
        p = urllib.parse.urlsplit(url)
        host = (p.hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        path = p.path.rstrip("/")
        # 剔除常见追踪参数
        q_pairs = [
            (k, v)
            for k, v in urllib.parse.parse_qsl(p.query, keep_blank_values=False)
            if not k.lower().startswith(("utm_", "spm", "from", "via", "fbclid", "gclid"))
        ]
        query = urllib.parse.urlencode(sorted(q_pairs))
        return f"{host}{path}" + (f"?{query}" if query else "")
    except Exception:
        return url.lower()


def _parse_iso_datetime(raw: str | None, fallback_mtime: float) -> str | None:
    if raw:
        s = raw.strip()
        m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?", s)
        if m:
            y, mo, d, h, mi, sec = m.groups()
            try:
                dt = datetime(int(y), int(mo), int(d), int(h or 0), int(mi or 0), int(sec or 0))
                return f"{dt.strftime('%Y-%m-%dT%H:%M:%S')}+08:00"
            except ValueError:
                pass
    try:
        dt = datetime.fromtimestamp(fallback_mtime)
        return f"{dt.strftime('%Y-%m-%dT%H:%M:%S')}+08:00"
    except Exception:
        return None


def _extract_highlights_from_markdown_body(body: str) -> list[tuple[str, str]]:
    """
    提取网页 Markdown 中的个人划线（兼容简悦 SimpRead、Obsidian ==高亮==、Highlightr <mark>/<span background> 与显式标注节）。
    绝不把普通文章正文引用 `>` 误判为划线，且自动忽略代码块/行内代码。
    """
    # 屏蔽围栏代码块与行内代码，避免把代码里的 == 误判为高亮
    masked = re.sub(r"```[\s\S]*?```", lambda m: "\n" * m.group(0).count("\n"), body)
    masked = re.sub(r"`[^`\n]+`", "", masked)

    found: list[tuple[int, str, str]] = []

    # 1. ==高亮==（支持紧随其后的 %%批注%%）
    for m in re.finditer(r"==([^=\r\n][^=\r\n]*?)==(?:\s*%%([^%\r\n]+)%%)?", masked):
        txt = _clean_highlight_text(m.group(1))
        note = _clean_highlight_text(m.group(2) or "")
        if _is_valid_highlight_text(txt):
            found.append((m.start(), txt, note))

    # 2. <mark ...>...</mark>
    for m in re.finditer(r"<mark\b[^>]*>([\s\S]*?)</mark>", masked, flags=re.I):
        txt = _clean_highlight_text(m.group(1))
        if _is_valid_highlight_text(txt):
            found.append((m.start(), txt, ""))

    # 3. <span ...background...>...</span >（简悦 / Highlightr 彩色荧光笔）
    for m in re.finditer(
        r"""<span\b[^>]*style\s*=\s*["'][^"']*background[^"']*["'][^>]*>([\s\S]*?)</span>""",
        masked,
        flags=re.I,
    ):
        txt = _clean_highlight_text(m.group(1))
        if _is_valid_highlight_text(txt):
            found.append((m.start(), txt, ""))

    # 4. 显式标注小节（例如简悦“标注列表”导出：## 标注 / ## 划线 / ## Highlights）
    for sec in re.finditer(
        r"(?ms)^#{2,3}\s*(?:标注|划线|摘录|Highlights?|Annotations?)\s*\r?\n([\s\S]*?)(?=^#{1,3}\s|\Z)",
        masked,
    ):
        sec_offset = sec.start(1)
        lines = sec.group(1).splitlines()
        cur_txt = ""
        cur_note = ""
        cur_pos = sec_offset
        for idx_line, line in enumerate(lines):
            stripped = line.strip()
            if not stripped:
                continue
            m_note = re.match(r"^(?:[-*]\s+|\s*>?\s*)(?:\*\*)?(?:笔记|批注|想法|Note|Comment)(?:\*\*)?[:：]\s*(.+)$", stripped, re.I)
            if m_note and cur_txt:
                cur_note = (cur_note + "\n" + _clean_highlight_text(m_note.group(1))).strip()
                continue
            m_item = re.match(r"^(?:[-*]\s+|>\s+)(.+)$", stripped)
            if m_item:
                if cur_txt and _is_valid_highlight_text(cur_txt):
                    found.append((cur_pos, cur_txt, cur_note))
                cur_txt = _clean_highlight_text(m_item.group(1))
                cur_note = ""
                cur_pos = sec_offset + idx_line
        if cur_txt and _is_valid_highlight_text(cur_txt):
            found.append((cur_pos, cur_txt, cur_note))

    found.sort(key=lambda x: x[0])
    dedup: list[tuple[str, str]] = []
    seen: set[str] = set()
    for _, txt, note in found:
        k = norm_key(txt)
        if k in seen:
            continue
        seen.add(k)
        dedup.append((txt, note))
    return dedup


def parse_obsidian_web_highlights(web_dirs: list[Path]) -> tuple[list[dict[str, Any]], int, int]:
    """扫描 Obsidian 网页归档目录，提取全部网页划线并按规范 URL/路径去重"""
    out: list[dict[str, Any]] = []
    seen_records: set[str] = set()
    scanned_files = 0
    files_with_highlights = 0

    for root in web_dirs:
        if not root.exists():
            continue
        for md_path in sorted(root.rglob("*.md")):
            if md_path.name.startswith("_"):
                continue
            scanned_files += 1
            raw_text = md_path.read_text(encoding="utf-8", errors="replace")
            meta, body = _parse_frontmatter(raw_text)
            highlights = _extract_highlights_from_markdown_body(body)
            if not highlights:
                continue
            files_with_highlights += 1

            raw_title = (meta.get("title") or md_path.stem).strip()
            url = _normalize_web_url(meta.get("url") or meta.get("source") or "")
            author = (meta.get("author") or meta.get("site") or "").strip()
            if not author and url:
                try:
                    host = (urllib.parse.urlsplit(url).hostname or "").lower()
                    author = host[4:] if host.startswith("www.") else host
                except Exception:
                    author = ""
            if not author:
                author = "网页摘录"

            try:
                rel_path = md_path.relative_to(VAULT_ROOT).as_posix()
            except ValueError:
                rel_path = md_path.name

            canon_key = _canonical_url_key(url) or norm_key(rel_path)
            book_key = f"web:{sha256_hex(canon_key)[:20]}"
            highlighted_at = _parse_iso_datetime(meta.get("date") or meta.get("created"), md_path.stat().st_mtime)

            for text, note in highlights:
                rec_seed = f"{book_key}\0{norm_key(text)}"
                rec_key = trim_utf8(f"web:{sha256_hex(rec_seed)[:24]}", 280)
                if rec_key in seen_records:
                    continue
                seen_records.add(rec_key)
                out.append(
                    {
                        "bookSourceKey": trim_utf8(book_key, 280),
                        "rawTitle": trim_utf8(raw_title, 580),
                        "author": trim_utf8(author, 380),
                        "text": trim_utf8(text, 39000),
                        "note": trim_utf8(note, 15500),
                        "location": url if url else None,
                        "locationType": "url" if url else None,
                        "highlightedAt": highlighted_at,
                        "sourceRecordKey": rec_key,
                    }
                )
    return out, scanned_files, files_with_highlights


def load_sync_state(state_file: Path) -> dict[str, str]:
    if not state_file.exists():
        return {}
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
        return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_sync_state(state_file: Path, state: dict[str, str]) -> None:
    TOOLS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_web_sync_state() -> dict[str, str]:
    return load_sync_state(WEB_SYNC_STATE_FILE)


def save_web_sync_state(state: dict[str, str]) -> None:
    save_sync_state(WEB_SYNC_STATE_FILE, state)


def item_fingerprint(item: dict[str, Any]) -> str:
    sig = json.dumps(
        [item["bookSourceKey"], item["rawTitle"], item["author"], item["text"], item["note"], item["location"]],
        ensure_ascii=False,
    )
    return sha256_hex(sig)[:20]


def web_item_fingerprint(item: dict[str, Any]) -> str:
    return item_fingerprint(item)


def write_web_sync_log(scanned_files: int, files_with_hl: int, total_hl: int, pushed_hl: int) -> None:
    if pushed_hl <= 0:
        return
    rel_dir = str(WEB_LOG_DIR.relative_to(VAULT_ROOT)).replace("\\", "/")
    assert_not_tracked_by_vault_git(rel_dir, allow_non_git=ALLOW_NON_GIT_VAULT)
    WEB_LOG_DIR.mkdir(parents=True, exist_ok=True)
    log_file = assert_safe_vault_target(WEB_LOG_DIR / "_网页划线同步记录.md")
    assert_not_tracked_by_vault_git(rel_dir, target_file=log_file, allow_non_git=ALLOW_NON_GIT_VAULT)
    if not log_file.exists():
        log_file.write_text(
            "# 网页划线本地同步记录\n\n"
            "> 本目录位于 `读书笔记/网页划线/`，已被 `.gitignore` 排除在日报 GitHub 仓库之外；原始网页笔记保持只读不改写。\n\n"
            "| 时间 | 扫描网页数 | 含划线文章数 | 提取划线总数 | 本次推送 DailyPress |\n"
            "| --- | --- | --- | --- | --- |\n",
            encoding="utf-8",
            newline="\n",
        )
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M")
    with open(log_file, "a", encoding="utf-8", newline="\n") as f:
        f.write(f"| {now_str} | {scanned_files} | {files_with_hl} | {total_hl} | {pushed_hl} |\n")


def archive_to_obsidian(
    items: list[dict[str, Any]],
    source_label: str,
    archive_dir: Path = KINDLE_ARCHIVE_DIR,
    tag_name: str = "Kindle",
) -> tuple[int, int]:
    """把划线按书归档至 Obsidian Vault/读书笔记/<目录>/<书名>.md（增量追加、绝不覆盖已有编辑）"""
    rel_dir = str(archive_dir.relative_to(VAULT_ROOT)).replace("\\", "/")
    assert_not_tracked_by_vault_git(rel_dir, allow_non_git=ALLOW_NON_GIT_VAULT)
    archive_dir.mkdir(parents=True, exist_ok=True)
    if archive_dir == KINDLE_ARCHIVE_DIR:
        assert_safe_vault_target(ALIAS_FILE)
        assert_not_tracked_by_vault_git(rel_dir, target_file=ALIAS_FILE, allow_non_git=ALLOW_NON_GIT_VAULT)
    aliases = load_aliases() if archive_dir == KINDLE_ARCHIVE_DIR else {}
    if archive_dir == KINDLE_ARCHIVE_DIR:
        save_alias_template_if_needed([it["rawTitle"] for it in items])

    grouped: dict[str, list[dict[str, Any]]] = {}
    for it in items:
        grouped.setdefault(it["bookSourceKey"], []).append(it)

    added_total = 0
    touched_books = 0

    for bkey, book_items in grouped.items():
        raw_title = book_items[0]["rawTitle"]
        author = book_items[0]["author"]
        display_title = aliases.get(raw_title) or raw_title
        file_path = assert_safe_vault_target(archive_dir / f"{safe_filename(display_title)}.md")
        assert_not_tracked_by_vault_git(rel_dir, target_file=file_path, allow_non_git=ALLOW_NON_GIT_VAULT)

        expected_stat = os.lstat(file_path) if file_path.exists() else None
        existing_text = file_path.read_text(encoding="utf-8", errors="replace") if expected_stat is not None else ""
        existing_keys = set(re.findall(r"<!--\s*kh:([a-zA-Z0-9:_.-]+)\s*-->", existing_text))

        new_blocks: list[str] = []
        for it in book_items:
            rkey = it["sourceRecordKey"]
            if rkey in existing_keys:
                continue
            existing_keys.add(rkey)
            meta_bits = []
            if it["location"]:
                if it["locationType"] == "page":
                    meta_bits.append(f"第 {it['location']} 页")
                elif it["locationType"] == "cfi":
                    meta_bits.append("Readest 位置")
                else:
                    meta_bits.append(f"位置 {it['location']}")
            if it["highlightedAt"]:
                meta_bits.append(it["highlightedAt"][:16].replace("T", " "))
            meta_suffix = f" *({' · '.join(meta_bits)})*" if meta_bits else ""
            block = f"- {it['text']}{meta_suffix} <!-- kh:{rkey} -->"
            if it["note"]:
                block += f"\n  - **笔记**：{it['note']}"
            new_blocks.append(block)

        if not new_blocks:
            continue

        touched_books += 1
        added_total += len(new_blocks)
        if expected_stat is None:
            today = datetime.now().strftime("%Y-%m-%d")
            header = [
                "---",
                f'title: "{display_title.replace(chr(34), chr(92) + chr(34))}"',
                f'raw_title: "{raw_title.replace(chr(34), chr(92) + chr(34))}"',
                f'author: "{author.replace(chr(34), chr(92) + chr(34))}"',
                f'book_source_key: "{bkey}"',
                f"updated: {today}",
                f"tags: [读书笔记, {tag_name}]",
                "---",
                "",
                f"# {display_title}",
                "",
                f"> 作者：{author or '未知'} · 来源：{source_label}",
                "",
                "## 划线与笔记",
                "",
            ]
            wrote = _atomic_write_vault_markdown(
                file_path, rel_dir, "\n".join(header) + "\n".join(new_blocks) + "\n", expected_stat=None
            )
        else:
            sep = "" if existing_text.endswith("\n") else "\n"
            wrote = _atomic_write_vault_markdown(
                file_path, rel_dir, existing_text + sep + "\n".join(new_blocks) + "\n", expected_stat=expected_stat
            )
        if not wrote:
            print(f"[并发保护] 跳过 {file_path.name}：文件在归档期间被修改，避免覆盖并发编辑。")
            touched_books -= 1
            added_total -= len(new_blocks)

    # 仅在有新增归档时追加本地同步日志，避免定时任务反复写入空行
    if added_total > 0:
        latest_ts = max((it["highlightedAt"] for it in items if it.get("highlightedAt")), default="")
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M")
        log_file = assert_safe_vault_target(archive_dir / f"_{tag_name}同步记录.md")
        assert_not_tracked_by_vault_git(rel_dir, target_file=log_file, allow_non_git=ALLOW_NON_GIT_VAULT)
        log_stat = os.lstat(log_file) if log_file.exists() else None
        if log_stat is None:
            log_base = (
                f"# {tag_name} 本地同步记录\n\n"
                f"> 本目录位于 `{rel_dir}/`，已被 `.gitignore` 排除在日报 GitHub 仓库之外。\n\n"
                "| 时间 | 来源 | 涉及书数 | 新增归档条数 | 最新划线时间 |\n"
                "| --- | --- | --- | --- | --- |\n"
            )
        else:
            log_base = log_file.read_text(encoding="utf-8", errors="replace")
        log_sep = "" if log_base.endswith("\n") else "\n"
        _atomic_write_vault_markdown(
            log_file,
            rel_dir,
            log_base + log_sep + f"| {now_str} | {source_label} | {touched_books} / {len(grouped)} | {added_total} | {latest_ts or '-'} |\n",
            expected_stat=log_stat,
        )

    return touched_books, added_total


def api_json(url: str, method: str = "GET", payload: Any = None, token: str | None = None, timeout: int = 30) -> Any:
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" and not (parsed.scheme == "http" and host in ("localhost", "127.0.0.1", "::1")):
        raise RuntimeError(f"Refusing non-HTTPS API request: {url}")
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {
        "Accept": "application/json",
        "User-Agent": "DailyPressKindleSync/1.1 (+https://github.com/riliqueli/dailypress)",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(_NoRedirect())
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        err = RuntimeError(f"HTTP {e.code}: {err_body}")
        setattr(err, "http_status", e.code)
        raise err from e


def ensure_kindle_token(origin: str, force_pair: bool = False) -> str:
    origin = trusted_origin(origin)
    _assert_cache_outside_vault(TOOLS_CACHE_DIR)
    TOOLS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    if not force_pair and TOKEN_FILE.exists():
        if _is_reparse_or_symlink(TOKEN_FILE):
            raise SystemExit(f"[安全中止] 拒绝读取符号链接令牌文件：{TOKEN_FILE}")
        if os.name != "nt":
            st_mode = os.lstat(TOKEN_FILE).st_mode
            if st_mode & 0o077:
                os.chmod(TOKEN_FILE, 0o600)
        saved = json.loads(TOKEN_FILE.read_text(encoding="utf-8"))
        exp_raw = saved.get("expiresAt")
        not_expired = True
        if isinstance(exp_raw, str) and exp_raw:
            try:
                exp_dt = datetime.fromisoformat(exp_raw.replace("Z", "+00:00"))
                not_expired = exp_dt.timestamp() > time.time() + 60
            except ValueError:
                not_expired = False
        if saved.get("origin") == origin and saved.get("token") and not_expired:
            return str(saved["token"])

    print(f"[配对] 向 {origin} 申请 Kindle 最小权限配对码（scope=agent_kindle）...")
    start = api_json(
        f"{origin}/v1/auth/device-code/start",
        method="POST",
        payload={"deviceName": "DailyPress Kindle Sync CLI", "scope": "agent_kindle"},
    )
    print("\n========================================================")
    print(f"  请在 DailyPress → 设置与配对 → 选「Kindle 本地同步脚本」")
    print(f"  输入 6 位配对码：  {start['code']}")
    print("========================================================\n")

    deadline = time.time() + 300
    while time.time() < deadline:
        time.sleep(2.5)
        res = api_json(
            f"{origin}/v1/auth/device-code/poll",
            method="POST",
            payload={"pollToken": start["pollToken"], "pollSecret": start["pollSecret"]},
        )
        if res.get("status") == "approved" and res.get("token"):
            _write_private_json(
                TOKEN_FILE,
                {
                    "origin": origin,
                    "deviceId": res.get("deviceId"),
                    "token": res["token"],
                    "expiresAt": res.get("expiresAt"),
                },
            )
            print(f"[配对成功] 凭据已安全保存至 {TOKEN_FILE}（权限 0600，不入 Vault）")
            return str(res["token"])
        print(".", end="", flush=True)
    raise SystemExit("\n[超时] 5 分钟内未批准配对，请重试。")


def chunk_batches(items: list[dict[str, Any]], max_items: int = DEFAULT_BATCH_SIZE, max_bytes: int = MAX_BATCH_BYTES) -> list[list[dict[str, Any]]]:
    batches: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    cur_bytes = 256
    for it in items:
        size = len(json.dumps(it, ensure_ascii=False).encode("utf-8")) + 4
        if cur and (len(cur) >= max_items or cur_bytes + size > max_bytes):
            batches.append(cur)
            cur = []
            cur_bytes = 256
        cur.append(it)
        cur_bytes += size
    if cur:
        batches.append(cur)
    return batches


def push_to_dailypress(items: list[dict[str, Any]], source_origin: str, origin: str, token: str) -> None:
    batches = chunk_batches(items)
    latest_ts = max((it["highlightedAt"] for it in items if it.get("highlightedAt")), default=None)
    inserted_sum = 0
    updated_sum = 0
    skipped_sum = 0

    for idx, batch in enumerate(batches, 1):
        # Derive batchId from canonical payload (including optional lastSyncedEntry) so edits never collide with prior batches
        body: dict[str, Any] = {
            "sourceOrigin": source_origin,
            "items": batch,
        }
        if idx == len(batches) and latest_ts:
            body["lastSyncedEntry"] = latest_ts
        canonical = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        batch_id = f"kb_{sha256_hex(canonical)[:24]}"
        body["batchId"] = batch_id

        for attempt in range(4):
            try:
                res = api_json(f"{origin}/v1/agent/kindle/import", method="POST", payload=body, token=token, timeout=45)
                ins = int(res.get("inserted", 0))
                upd = int(res.get("updated", 0))
                rep = bool(res.get("replayed", False))
                skp = len(batch) if rep else max(0, len(batch) - ins - upd)
                inserted_sum += ins
                updated_sum += upd
                skipped_sum += skp
                print(
                    f"[同步 {idx}/{len(batches)}] 本批 {len(batch)} 条 -> "
                    f"新增 {ins} / 更新 {upd} / 幂等未变 {skp}{'（批次重放）' if rep else ''}"
                )
                break
            except Exception as e:
                status = getattr(e, "http_status", None)
                transient = status is None or status == 429 or status >= 500
                if not transient or attempt == 3:
                    raise
                wait = 2 ** attempt
                print(f"[重试] 第 {idx} 批临时失败（{e}），{wait}s 后重试...")
                time.sleep(wait)

    status = api_json(f"{origin}/v1/agent/kindle/status", method="GET", token=token)
    print(
        f"[云端校验完成] 本次累计：新增 {inserted_sum}、更新 {updated_sum}、跳过 {skipped_sum}；"
        f"DailyPress 私有书库现有 {status.get('bookCount')} 本书 / {status.get('highlightCount')} 条划线。"
    )


ALLOW_NON_GIT_VAULT = False


def auto_detect_clippings() -> Path | None:
    if os.name == "nt":
        for drv in ["E", "F", "D", "G", "H"]:
            cand = Path(f"{drv}:\\documents\\My Clippings.txt")
            if cand.exists():
                return cand
    else:
        for base in [Path("/Volumes/Kindle"), *Path("/media").glob("*/Kindle"), *Path("/run/media").glob("*/Kindle")]:
            cand = base / "documents" / "My Clippings.txt"
            if cand.exists():
                return cand
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description="Kindle / Readest / 网页划线本地归档 & DailyPress 私有云同步")
    parser.add_argument("--clippings", type=str, help="Kindle My Clippings.txt 路径（省略时自动检测 E:\\documents\\My Clippings.txt）")
    parser.add_argument("--source-readwise", action="store_true", help="导入 Obsidian Vault/Readwise/Books/*.md 历史导出书摘")
    parser.add_argument("--source-readest", action="store_true", help="导入本机 Readest 书架中的全部划线与笔记（归档至 读书笔记/Readest/ 并支持同步至 DailyPress 每日回顾）")
    parser.add_argument("--source-web", action="store_true", help="扫描 Obsidian 网页归档目录（source/web、collection、Clippings）中的划线并增量推送至 DailyPress 每日回顾")
    parser.add_argument("--web-dir", action="append", default=None, help="自定义额外/指定扫描的网页目录（可重复传入，默认扫描 source/web、collection、Clippings）")
    parser.add_argument("--force-all", action="store_true", help="网页划线同步时忽略本地增量状态，全量幂等校验推送")
    parser.add_argument("--readest-dir", type=str, default=None, help="自定义 Readest Books 目录（默认自动读取 Windows AppData）")
    parser.add_argument("--since", type=str, default=None, help="可选增量起始时间（ISO 格式，如 2024-03-17T18:06:31）")
    parser.add_argument("--push", action="store_true", help="归档后推送到 DailyPress 私有云端（支持三端每日回顾）")
    parser.add_argument("--pair", action="store_true", help="重新执行 agent_kindle 6 位配对")
    parser.add_argument("--origin", type=str, default=DEFAULT_ORIGIN, help="自托管 DailyPress 服务端地址（也可通过环境变量 DAILYPRESS_ORIGIN 设置）")
    parser.add_argument("--allow-non-git-vault", action="store_true", help="若本地 Vault 非 Git 仓库，显式跳过 Git 忽略校验")
    parser.add_argument("--no-archive", action="store_true", help="跳过本地 Obsidian 归档，仅推送云端")
    args = parser.parse_args()
    global ALLOW_NON_GIT_VAULT
    ALLOW_NON_GIT_VAULT = bool(args.allow_non_git_vault)

    if args.pair and not args.source_readwise and not args.source_readest and not args.source_web and not args.clippings:
        ensure_kindle_token(args.origin.rstrip("/"), force_pair=True)
        return

    items: list[dict[str, Any]] = []
    source_origin = "kindle_clippings"
    source_label = "Kindle My Clippings.txt"
    archive_dir = KINDLE_ARCHIVE_DIR
    tag_name = "Kindle"

    if args.source_web:
        source_origin = "web_clipping"
        web_dirs = [Path(d) for d in args.web_dir] if args.web_dir else DEFAULT_WEB_DIRS
        items, scanned_files, files_with_hl = parse_obsidian_web_highlights(web_dirs)
        print(
            f"[解析] 扫描 {scanned_files} 篇网页笔记，命中 {files_with_hl} 篇含划线文章，共提取 {len(items)} 条网页划线（去重后）"
        )
        if not items:
            print("没有发现网页划线。")
            return
        pushed_count = 0
        if args.push:
            prev_state = {} if args.force_all else load_web_sync_state()
            delta_items = [
                it for it in items if prev_state.get(it["sourceRecordKey"]) != web_item_fingerprint(it)
            ]
            if not delta_items:
                print("[增量跳过] 全部网页划线均已同步过，本次 0 条新增（节省 Cloudflare DO 写入额度）。如需强制复核请加 --force-all。")
            else:
                print(f"[增量推送] 本次待推送 {len(delta_items)} / {len(items)} 条新增或更新的网页划线...")
                token = ensure_kindle_token(args.origin.rstrip("/"), force_pair=args.pair)
                push_to_dailypress(delta_items, source_origin, args.origin.rstrip("/"), token)
                pushed_count = len(delta_items)
                next_state = dict(prev_state)
                for it in items:
                    next_state[it["sourceRecordKey"]] = web_item_fingerprint(it)
                save_web_sync_state(next_state)
        if not args.no_archive:
            write_web_sync_log(scanned_files, files_with_hl, len(items), pushed_count)
        return

    if args.source_readest:
        source_origin = "readest_import"
        source_label = "Readest 本地划线导入"
        archive_dir = READEST_ARCHIVE_DIR
        tag_name = "Readest"
        rdir = Path(args.readest_dir) if args.readest_dir else READEST_DATA_DIR
        items = parse_readest_books_dir(rdir)
        print(f"[解析] 从 Readest ({rdir}) 读出 {len(items)} 条划线/笔记（涵盖 {len({x['bookSourceKey'] for x in items})} 本书）")
    elif args.source_readwise:
        source_origin = "readwise_import"
        source_label = "Readwise/Books 历史导入"
        items = parse_readwise_books_dir(READWISE_BOOKS_DIR)
        print(f"[解析] 从 Readwise/Books 读出 {len(items)} 条划线")
    else:
        cpath = Path(args.clippings) if args.clippings else auto_detect_clippings()
        if not cpath or not cpath.exists():
            raise SystemExit(
                "未检测到 Kindle（E:\\documents\\My Clippings.txt）。\n"
                "请用数据线连接 Kindle 后重试，或使用 `--source-readest` / `--source-web` 同步 Readest 或网页划线。"
            )
        items = parse_kindle_clippings(cpath, args.since)
        print(f"[解析] 从 {cpath} 读出 {len(items)} 条划线（涵盖 {len({x['bookSourceKey'] for x in items})} 本书）")

    if not items:
        print("没有发现新的划线或笔记。")
        return

    if not args.no_archive:
        books_touched, added = archive_to_obsidian(items, source_label, archive_dir=archive_dir, tag_name=tag_name)
        print(f"[本地归档完成] 目录：读书笔记/{tag_name}/（更新 {books_touched} 本书，新增 {added} 条；已验证不被日报 Git 跟踪）")

    if args.push:
        state_file = READEST_SYNC_STATE_FILE if args.source_readest else (
            KINDLE_SYNC_STATE_FILE if not args.source_readwise else None
        )
        prev_state = {} if (args.force_all or state_file is None) else load_sync_state(state_file)
        delta_items = (
            items
            if (args.force_all or state_file is None)
            else [it for it in items if prev_state.get(it["sourceRecordKey"]) != item_fingerprint(it)]
        )
        if not delta_items:
            print(f"[增量跳过] 全部 {tag_name} 划线均已同步过，本次 0 条新增（节省 Cloudflare DO 写入额度）。如需强制复核请加 --force-all。")
        else:
            if state_file is not None and prev_state:
                print(f"[增量推送] 本次待推送 {len(delta_items)} / {len(items)} 条新增或更新的 {tag_name} 划线...")
            token = ensure_kindle_token(args.origin.rstrip("/"), force_pair=args.pair)
            push_to_dailypress(delta_items, source_origin, args.origin.rstrip("/"), token)
            if state_file is not None:
                next_state = dict(prev_state)
                for it in items:
                    next_state[it["sourceRecordKey"]] = item_fingerprint(it)
                save_sync_state(state_file, next_state)


if __name__ == "__main__":
    main()
