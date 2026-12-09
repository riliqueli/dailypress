#!/usr/bin/env python3
"""
Obsidian 私有笔记 #flashcards 增量同步模块（供 DailyPressAutoSync 调用，也可单独命令行执行）
- 仅扫描 Obsidian Vault 私有目录（严格排除 学习日报 / 艺术指导日报 / 新知日报 及系统/备份目录，0 触碰日报 Git）
- 兼容 Obsidian Spaced Repetition 默认语法：
  1. 单行问答：正面::背面（支持下一行 例：...）
  2. 单行双向：正面:::背面（自动拆为正反两张卡）
  3. 多行问答 / 双向：单独一行的 ? 或 ??
  4. 完形填空（仅限带 #flashcards 标签的笔记）：==挖空内容==
  5. 自动剥离 Obsidian SR 插件写入的 <!--SR:...--> 调度注释
- 带本地指纹缓存（默认存于系统缓存目录或 `DAILYPRESS_CACHE_DIR`），无变化时 0 网络请求、0 Cloudflare DO 写入。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

ROOT_TOOLS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_TOOLS / "kindle_sync"))
import kindle_sync as ks  # noqa: E402

VAULT_ROOT = ks.VAULT_ROOT
STATE_FILE = ks.TOOLS_CACHE_DIR / "obsidian_flashcards_synced.json"

# Exclude daily-report Git directories and optional user-configured directories
_DEFAULT_EXCLUDED = {
    "学习日报",
    "艺术指导日报",
    "新知日报",
    "Readwise",
    "附件",
}
_EXTRA_EXCLUDED = {
    item.strip()
    for item in os.environ.get("DAILYPRESS_FLASHCARD_EXCLUDE_DIRS", "").split(",")
    if item.strip()
}
EXCLUDED_TOP_DIRS = frozenset(_DEFAULT_EXCLUDED | _EXTRA_EXCLUDED)

_TAG_RE = re.compile(r"(?:^|[\s(（\[【])#flashcards(?:/([^\s#()\[\]{},;，。！？!?:：\"'`]+))?", re.UNICODE)
_SR_COMMENT_RE = re.compile(r"<!--\s*SR:[\s\S]*?-->", re.IGNORECASE)
_HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_JP_KANA_RE = re.compile(r"[\u3040-\u309F\u30A0-\u30FF]")
_CLOZE_RE = re.compile(r"==([^=\r\n][^=\r\n]*?)==(?:\s*%%([^%\r\n]+)%%)?")
_TABLE_SEP_RE = re.compile(r"^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$")


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _norm_space(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _trim_utf8(text: str, max_bytes: int) -> str:
    return ks.trim_utf8(text, max_bytes)


def _detect_lang(deck: str, front: str, back: str) -> str:
    if "日语" in deck or "日語" in deck or "japanese" in deck.lower():
        return "ja-JP"
    if _JP_KANA_RE.search(front) or _JP_KANA_RE.search(back):
        return "ja-JP"
    return "zh-CN"


def _strip_frontmatter_and_extract_tags(raw: str) -> tuple[list[str], str, str]:
    """返回 (frontmatter 中匹配的 flashcard 子卡组列表, title, body)"""
    fm_decks: list[str] = []
    title = ""
    body = raw
    m = re.match(r"^\ufeff?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", raw)
    if not m:
        return fm_decks, title, body

    fm_text = m.group(1)
    body = raw[m.end() :]
    lines = fm_text.splitlines()
    in_tags = False
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m_title = re.match(r"^title\s*:\s*(.+)$", stripped)
        if m_title and not title:
            title = m_title.group(1).strip().strip('"').strip("'").strip()
            in_tags = False
            continue
        m_tags_inline = re.match(r"^tags?\s*:\s*(.*)$", stripped)
        if m_tags_inline:
            val = m_tags_inline.group(1).strip()
            if not val:
                in_tags = True
                continue
            in_tags = False
            val = val.strip("[]")
            for part in re.split(r"[,，\s]+", val):
                tok = part.strip().strip('"').strip("'").lstrip("#")
                if tok == "flashcards":
                    fm_decks.append("")
                elif tok.startswith("flashcards/"):
                    fm_decks.append(tok[len("flashcards/") :].strip("/"))
            continue
        if in_tags:
            if line.startswith((" ", "\t", "-")):
                m_item = re.match(r"^\s*-\s*(.+)$", line)
                if m_item:
                    tok = m_item.group(1).strip().strip('"').strip("'").lstrip("#")
                    if tok == "flashcards":
                        fm_decks.append("")
                    elif tok.startswith("flashcards/"):
                        fm_decks.append(tok[len("flashcards/") :].strip("/"))
            else:
                in_tags = False

    return fm_decks, title, body


def _clean_body_lines(body: str) -> list[str]:
    """保留行结构，清空围栏代码块与多行 HTML/SR 注释，避免误识别。"""
    # 先处理跨行注释（保持行数不变）
    no_comments = _HTML_COMMENT_RE.sub(lambda m: "\n" * m.group(0).count("\n"), body)
    fence: str | None = None
    out: list[str] = []
    for raw in no_comments.splitlines():
        if fence:
            end_m = re.match(r"^ {0,3}([`~]+)\s*$", raw)
            if end_m and len(end_m.group(1)) >= len(fence) and end_m.group(1) == fence[0] * len(end_m.group(1)):
                fence = None
            out.append("")
            continue
        open_m = re.match(r"^ {0,3}(`{3,}|~{3,})", raw)
        if open_m:
            fence = open_m.group(1)
            out.append("")
            continue
        out.append(raw)
    return out


def _strip_inline_code(line: str) -> str:
    return re.sub(r"(`+).*?\1", "", line)


def _is_pure_tag_line(line: str) -> bool:
    s = line.strip()
    if not s:
        return False
    tokens = s.split()
    return all(t.startswith("#") and len(t) > 1 for t in tokens)


def _find_table_lines(lines: list[str]) -> set[int]:
    tables: set[int] = set()
    for i in range(1, len(lines)):
        if "|" in lines[i - 1] and _TABLE_SEP_RE.match(lines[i]):
            tables.add(i - 1)
            j = i
            while j < len(lines) and "|" in lines[j]:
                tables.add(j)
                j += 1
    return tables


def _default_deck_for_relpath(rel_posix: str) -> str:
    parts = rel_posix.split("/")
    if len(parts) >= 2 and parts[0].strip():
        return parts[0].strip()
    return "Obsidian"


def _strip_flashcard_tags(text: str) -> str:
    cleaned = _TAG_RE.sub(" ", text)
    return re.sub(r"[ \t]{2,}", " ", cleaned).strip()


def extract_obsidian_flashcards_from_text(
    rel_posix: str,
    raw_text: str,
    fallback_title: str = "",
) -> list[dict[str, Any]]:
    """
    从单篇 Obsidian 私有笔记提取 Spaced Repetition 闪卡。
    只有当笔记包含 #flashcards 或 #flashcards/... 标签时才提取，否则返回空列表。
    """
    fm_decks, fm_title, body = _strip_frontmatter_and_extract_tags(raw_text)
    note_title = fm_title or fallback_title or Path(rel_posix).stem
    lines = _clean_body_lines(body)

    # 扫描正文中的 #flashcards 标签及其所在行号
    body_tags: list[tuple[int, str]] = []
    for idx, line in enumerate(lines):
        probe = _strip_inline_code(line)
        for m in _TAG_RE.finditer(probe):
            sub = (m.group(1) or "").strip("/")
            body_tags.append((idx, sub))

    if not fm_decks and not body_tags:
        return []

    default_deck = _default_deck_for_relpath(rel_posix)
    file_deck = next((d for d in fm_decks if d), "") or next((d for _, d in body_tags if d), "") or default_deck

    def deck_at(line_idx: int) -> str:
        chosen = ""
        for t_idx, sub in body_tags:
            if t_idx <= line_idx and sub:
                chosen = sub
        return _trim_utf8(chosen or file_deck, 120)

    tables = _find_table_lines(lines)
    consumed: set[int] = set()
    raw_cards: list[tuple[str, str, str, str, str | None]] = []
    # 元组: (kind, deck, front, back, extra)

    def make_extra(example: str | None) -> str | None:
        source_hint = f"Obsidian《{note_title}》"
        if example:
            return _trim_utf8(f"{example} · {source_hint}", 12000)
        return _trim_utf8(source_hint, 12000)

    # 1. 先解析多行问答（单独一行的 ? 或 ??）
    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if i not in tables and stripped in ("?", "??"):
            bidirectional = stripped == "??"
            # 向上收集正面（遇到空行、标题、分隔线、已消费行、表格行即停）
            f_start = i - 1
            front_parts: list[str] = []
            while f_start >= 0:
                if f_start in consumed or f_start in tables:
                    break
                s = lines[f_start].strip()
                if not s or re.match(r"^#{1,6}\s", s) or re.match(r"^[-*_]{3,}\s*$", s):
                    break
                if _is_pure_tag_line(s):
                    f_start -= 1
                    continue
                if "::" in _strip_inline_code(s):
                    break
                front_parts.append(s)
                f_start -= 1
            front_parts.reverse()

            # 向下收集背面
            b_idx = i + 1
            back_parts: list[str] = []
            while b_idx < len(lines):
                if b_idx in consumed or b_idx in tables:
                    break
                s = lines[b_idx].strip()
                if not s or re.match(r"^#{1,6}\s", s) or re.match(r"^[-*_]{3,}\s*$", s):
                    break
                if s in ("?", "??"):
                    break
                if _is_pure_tag_line(s):
                    break
                back_parts.append(s)
                b_idx += 1

            front = _strip_flashcard_tags("\n".join(front_parts)).strip()
            back = _strip_flashcard_tags("\n".join(back_parts)).strip()
            if front and back:
                for k in range(f_start + 1, b_idx):
                    consumed.add(k)
                dk = deck_at(i)
                raw_cards.append(("multi", dk, front, back, make_extra(None)))
                if bidirectional:
                    raw_cards.append(("multi_rev", dk, back, front, make_extra(None)))
                i = b_idx
                continue
        i += 1

    # 2. 解析单行问答（:: 与 :::）
    for idx, line in enumerate(lines):
        if idx in consumed or idx in tables:
            continue
        text = line.strip()
        if not text or text.startswith(("#", "|")) or _is_pure_tag_line(text) or re.match(r"^例[：:]", text):
            continue
        probe = _strip_inline_code(text)
        # 避免把纯 URL 里的 :// 误判
        probe_no_url = re.sub(r"https?://\S+", "", probe)
        if "::" not in probe_no_url:
            continue

        bidirectional = False
        if ":::" in probe_no_url and "::::" not in probe_no_url:
            parts = text.split(":::", 1)
            bidirectional = True
        else:
            # 跳过 ::: 中的双冒号
            m_single = re.match(r"^(.+?)(?<!:)::(?!:)(.+)$", text)
            if not m_single:
                continue
            parts = [m_single.group(1), m_single.group(2)]

        front = _strip_flashcard_tags(parts[0]).strip()
        back = _strip_flashcard_tags(parts[1]).strip()
        if not front or not back:
            continue
        consumed.add(idx)

        example: str | None = None
        nxt = idx + 1
        while nxt < len(lines) and not lines[nxt].strip():
            nxt += 1
        if nxt < len(lines) and nxt not in consumed and nxt not in tables:
            m_ex = re.match(r"^例[：:]\s*(.+)$", lines[nxt].strip())
            if m_ex:
                example = m_ex.group(1).strip()
                consumed.add(nxt)

        dk = deck_at(idx)
        raw_cards.append(("basic", dk, front, back, make_extra(example)))
        if bidirectional:
            raw_cards.append(("basic_rev", dk, back, front, make_extra(example)))

    # 3. 解析完形填空 ==挖空==（仅限未消费的非标题非表格行）
    for idx, line in enumerate(lines):
        if idx in consumed or idx in tables:
            continue
        text = line.strip()
        if not text or text.startswith(("#", "|")) or _is_pure_tag_line(text):
            continue
        # 跳过包含行内代码高亮误判：先找到非反引号区间的 ==...==
        # 简单可靠地把行内代码替换为等长占位符以定位真实匹配下标
        masked = re.sub(r"`[^`\n]+`", lambda m: " " * len(m.group(0)), text)
        matches = list(_CLOZE_RE.finditer(masked))
        if not matches:
            continue
        dk = deck_at(idx)
        for cloze_idx, m in enumerate(matches):
            ans = text[m.start(1) : m.end(1)].strip()
            note = text[m.start(2) : m.end(2)].strip() if m.group(2) else ""
            if not ans:
                continue
            # 构造挖空正面：当前处变为 […]，其他 ==x== 展开为 x
            chunks: list[str] = []
            cursor = 0
            for j, other in enumerate(matches):
                chunks.append(text[cursor : other.start()])
                if j == cloze_idx:
                    chunks.append("[…]")
                else:
                    chunks.append(text[other.start(1) : other.end(1)].strip())
                cursor = other.end()
            chunks.append(text[cursor:])
            front = _strip_flashcard_tags("".join(chunks))
            front = re.sub(r"%%[^%\r\n]+%%", "", front).strip()
            back = f"{ans}\n（{note}）" if note else ans
            if front and back:
                raw_cards.append((f"cloze_{cloze_idx}", dk, front, back, make_extra(None)))

    # 4. 生成稳定 sourceKey（按 rel_posix + kind + norm_front 确定性哈希，编辑背面/卡组保留 SM-2 进度）
    seen_keys: dict[str, int] = {}
    out: list[dict[str, Any]] = []
    for kind, dk, front, back, extra in raw_cards:
        front_clean = _trim_utf8(front, 12000)
        back_clean = _trim_utf8(back, 24000)
        if not front_clean or not back_clean:
            continue
        base_sig = f"{rel_posix}\0{kind}\0{_norm_space(front_clean)}"
        occ = seen_keys.get(base_sig, 0) + 1
        seen_keys[base_sig] = occ
        sig = base_sig if occ == 1 else f"{base_sig}\0#{occ}"
        source_key = "obs_" + _sha256(sig)[:32]
        out.append({
            "sourceKey": source_key,
            "deck": dk,
            "lang": _detect_lang(dk, front_clean, back_clean),
            "front": front_clean,
            "back": back_clean,
            "extra": extra,
        })
    return out


def is_private_vault_path(rel_path: Path) -> bool:
    parts = rel_path.parts
    if not parts:
        return False
    if any(p.startswith(".") for p in parts):
        return False
    if parts[0] in EXCLUDED_TOP_DIRS:
        return False
    if rel_path.name.startswith("_"):
        return False
    return True


def scan_vault_private_flashcards(
    vault_root: Path = VAULT_ROOT,
) -> tuple[list[dict[str, Any]], int, int]:
    """扫描 Obsidian Vault 私有目录，返回 (cards, scanned_files, matched_files)"""
    cards, scanned, matched, _errors = _scan_vault_with_diagnostics(vault_root)
    return cards, scanned, matched


def _scan_vault_with_diagnostics(
    vault_root: Path = VAULT_ROOT,
) -> tuple[list[dict[str, Any]], int, int, int]:
    cards: list[dict[str, Any]] = []
    scanned = 0
    matched = 0
    read_errors = 0
    if not vault_root.exists() or not vault_root.is_dir():
        return cards, scanned, matched, -1

    root_real = vault_root.resolve()
    md_paths: list[Path] = []

    def _on_walk_error(_err: OSError) -> None:
        nonlocal read_errors
        read_errors += 1

    for dirpath, dirnames, filenames in os.walk(vault_root, followlinks=False, onerror=_on_walk_error):
        cur_dir = Path(dirpath)
        safe_subdirs: list[str] = []
        for d in sorted(dirnames):
            cand = cur_dir / d
            if cand.is_symlink() or ks._is_reparse_or_symlink(cand):
                continue
            safe_subdirs.append(d)
        dirnames[:] = safe_subdirs
        for fname in sorted(filenames):
            if fname.lower().endswith(".md"):
                md_paths.append(cur_dir / fname)

    for md_path in sorted(md_paths):
        if md_path.is_symlink() or ks._is_reparse_or_symlink(md_path):
            continue
        try:
            rel = md_path.relative_to(vault_root)
            md_path.resolve().relative_to(root_real)
        except (ValueError, OSError):
            read_errors += 1
            continue
        if not is_private_vault_path(rel):
            continue
        scanned += 1
        try:
            raw = md_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            read_errors += 1
            continue
        if "flashcards" not in raw:
            continue
        rel_posix = str(rel).replace("\\", "/")
        extracted = extract_obsidian_flashcards_from_text(rel_posix, raw, fallback_title=md_path.stem)
        if extracted:
            matched += 1
            cards.extend(extracted)
    return cards, scanned, matched, read_errors


def card_fingerprint(card: dict[str, Any]) -> str:
    payload = {
        "deck": card["deck"],
        "lang": card["lang"],
        "front": card["front"],
        "back": card["back"],
        "extra": card.get("extra"),
    }
    return _sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True))


def push_obsidian_flashcards(
    items: list[dict[str, Any]],
    origin: str,
    token: str,
) -> tuple[int, int, int]:
    """分批幂等推送 Obsidian 私有闪卡（支持新增、修改、软删除）"""
    safe_origin = ks.trusted_origin(origin)
    batches = ks.chunk_batches(items, max_items=80, max_bytes=120 * 1024)
    total_ins = total_upd = total_del = 0
    for batch in batches:
        canonical = json.dumps(batch, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        batch_id = f"obsfc-{_sha256(canonical)[:24]}"
        res = ks.api_json(
            f"{safe_origin}/v1/agent/kindle/flashcards/import",
            method="POST",
            payload={"batchId": batch_id, "items": batch},
            token=token,
            timeout=60,
        )
        total_ins += int(res.get("inserted") or 0)
        total_upd += int(res.get("updated") or 0)
        total_del += int(res.get("deleted") or 0)
    return total_ins, total_upd, total_del


def _scoped_state_file(state_file: Path, vault_root: Path, origin: str) -> Path:
    if state_file != STATE_FILE:
        return state_file
    scope = _sha256(f"{vault_root.resolve()}\0{ks.trusted_origin(origin)}")[:16]
    return state_file.with_name(f"obsidian_flashcards_synced_{scope}.json")


def sync_obsidian_flashcards(
    origin: str,
    token: str,
    vault_root: Path = VAULT_ROOT,
    state_file: Path = STATE_FILE,
    allow_mass_delete: bool = False,
) -> str:
    safe_origin = ks.trusted_origin(origin)
    cards, scanned, matched, read_errors = _scan_vault_with_diagnostics(vault_root)
    if read_errors < 0:
        raise RuntimeError(f"Vault directory not found or unreadable: {vault_root} (aborting sync to prevent accidental deletions)")

    target_state = _scoped_state_file(state_file, vault_root, safe_origin)
    prev = ks.load_sync_state(target_state)
    current_map = {c["sourceKey"]: c for c in cards}

    upserts = [c for c in cards if prev.get(c["sourceKey"]) != card_fingerprint(c)]
    if read_errors > 0:
        deletes: list[dict[str, Any]] = []
    else:
        deletes = [
            {"sourceKey": key, "deleted": True}
            for key in sorted(prev.keys())
            if key not in current_map
        ]

    if deletes and not allow_mass_delete:
        empty_mount = scanned == 0 and len(prev) > 0
        full_wipe = len(prev) >= 3 and len(deletes) == len(prev)
        half_wipe = len(deletes) >= 10 and (len(deletes) * 2 >= len(prev))
        if empty_mount or full_wipe or half_wipe:
            raise RuntimeError(
                f"Refusing destructive delete batch ({len(deletes)}/{len(prev)} synced flashcards; scanned={scanned} markdown files); "
                "verify DAILYPRESS_VAULT is fully mounted or pass allow_mass_delete=True."
            )

    if not upserts and not deletes:
        return f"obs_cards: unchanged ({len(cards)} cards / {matched} notes)"

    delta = [*upserts, *deletes]
    ins, upd, deleted = push_obsidian_flashcards(delta, safe_origin, token)

    next_state = {k: card_fingerprint(c) for k, c in current_map.items()}
    if read_errors > 0:
        for k, v in prev.items():
            next_state.setdefault(k, v)
    ks.save_sync_state(target_state, next_state)
    return f"obs_cards: +{ins} ~{upd} -{deleted} (total {len(cards)} / {matched} notes, scanned {scanned})"


if __name__ == "__main__":
    dry_run = "--dry-run" in sys.argv
    cards, scanned, matched = scan_vault_private_flashcards(VAULT_ROOT)
    print(f"[Obsidian私有闪卡] 扫描 {scanned} 篇私有笔记，命中 {matched} 篇含 #flashcards 笔记，共提取 {len(cards)} 张闪卡。")
    if dry_run:
        for c in cards[:10]:
            print(f"  - [{c['deck']}|{c['lang']}] Q: {c['front'][:40]}  ==>  A: {c['back'][:40]}")
    else:
        token = ks.ensure_kindle_token(ks.DEFAULT_ORIGIN, force_pair=False)
        print(sync_obsidian_flashcards(ks.DEFAULT_ORIGIN, token))
