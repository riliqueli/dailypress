#!/usr/bin/env python3
"""Unit tests for Obsidian private #flashcards scanner & incremental sync."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import obsidian_flashcards_sync as ofs  # noqa: E402


class ObsidianFlashcardsSyncTests(unittest.TestCase):
    def test_ignores_notes_without_flashcards_tag(self):
        md = """---
title: "普通笔记"
tags: [读书笔记]
---

这里有 ==普通高亮== 和 foo::bar 但没有 flashcard 标签。
"""
        self.assertEqual(ofs.extract_obsidian_flashcards_from_text("读书笔记/测试.md", md), [])

    def test_extracts_single_bidirectional_multiline_cloze_and_strips_sr_comment(self):
        md = """---
title: "角色造型法"
tags:
  - flashcards/角色设计
---

# 一级造型

什么是一级剪影？::远距离下角色轮廓的大块面识别度 <!--SR:!2026-12-10,4,270-->
例：马里奥剪影一眼可辨。

陰影（いんえい）:::阴影与明暗对比

```python
not_a_card::inside_code_block
```

| 字段 | 说明 |
| --- | --- |
| 表头::不算卡 | 忽略表格 |

视觉重心由哪些要素决定？
?
1. 对比度
2. 饱和度集中区
<!--SR:!2026-12-11,3,250-->

构成角色节奏的三大层级是 ==大块面==、==中结构== 与细节。
"""
        cards = ofs.extract_obsidian_flashcards_from_text("读书笔记/角色造型法.md", md)
        # 1 basic + 2 bidirectional + 1 multiline + 2 clozes = 6 cards
        self.assertEqual(len(cards), 6)

        by_front = {c["front"]: c for c in cards}
        c1 = by_front["什么是一级剪影？"]
        self.assertEqual(c1["deck"], "角色设计")
        self.assertEqual(c1["back"], "远距离下角色轮廓的大块面识别度")
        self.assertIn("马里奥剪影一眼可辨", c1["extra"])
        self.assertNotIn("<!--SR", c1["back"])

        # Bidirectional Japanese card
        self.assertEqual(by_front["陰影（いんえい）"]["lang"], "ja-JP")
        self.assertEqual(by_front["阴影与明暗对比"]["back"], "陰影（いんえい）")

        # Multiline card
        ml = by_front["视觉重心由哪些要素决定？"]
        self.assertIn("1. 对比度", ml["back"])
        self.assertIn("2. 饱和度集中区", ml["back"])
        self.assertNotIn("<!--SR", ml["back"])

        # Cloze cards
        self.assertIn("构成角色节奏的三大层级是 […]、中结构 与细节。", by_front)
        self.assertEqual(by_front["构成角色节奏的三大层级是 […]、中结构 与细节。"]["back"], "大块面")
        self.assertIn("构成角色节奏的三大层级是 大块面、[…] 与细节。", by_front)
        self.assertEqual(by_front["构成角色节奏的三大层级是 大块面、[…] 与细节。"]["back"], "中结构")

    def test_excludes_daily_report_and_system_folders(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Should be excluded
            for rel in (
                "学习日报/金融/卡片/72法则.md",
                "艺术指导日报/01-日报/测试.md",
                "新知日报/01-日报/测试.md",
                "Readwise/doc.md",
                ".obsidian/note.md",
                "读书笔记/_索引.md",
            ):
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("#flashcards/排除\nQ::A\n", encoding="utf-8")

            # Should be included
            good = root / "读书笔记/色彩原理.md"
            good.parent.mkdir(parents=True, exist_ok=True)
            good.write_text("#flashcards/色彩\n什么是冷暖对比？::色相温度反差\n", encoding="utf-8")

            cards, scanned, matched = ofs.scan_vault_private_flashcards(root)
            self.assertEqual(scanned, 1)
            self.assertEqual(matched, 1)
            self.assertEqual(len(cards), 1)
            self.assertEqual(cards[0]["deck"], "色彩")

    def test_incremental_sync_zero_writes_when_unchanged_and_handles_edit_delete(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "vault"
            state = Path(tmp) / "state.json"
            note = root / "个人/速记.md"
            note.parent.mkdir(parents=True, exist_ok=True)
            note.write_text("#flashcards/个人测试\nQ1::A1\n", encoding="utf-8")

            pushed: list[list[dict]] = []

            def fake_push(items, origin, token):
                pushed.append(items)
                ins = sum(1 for x in items if not x.get("deleted"))
                dels = sum(1 for x in items if x.get("deleted"))
                return ins, 0, dels

            with patch.object(ofs, "push_obsidian_flashcards", side_effect=fake_push):
                # First run pushes 1 card
                msg1 = ofs.sync_obsidian_flashcards("https://example.test", "tok", root, state)
                self.assertIn("+1", msg1)
                self.assertEqual(len(pushed), 1)
                key1 = pushed[0][0]["sourceKey"]

                # Second run with no changes -> 0 HTTP calls
                msg2 = ofs.sync_obsidian_flashcards("https://example.test", "tok", root, state)
                self.assertIn("unchanged", msg2)
                self.assertEqual(len(pushed), 1)

                # Edit back -> same sourceKey pushed (preserves SM-2!)
                note.write_text("#flashcards/个人测试\nQ1::A1修改版\n", encoding="utf-8")
                ofs.sync_obsidian_flashcards("https://example.test", "tok", root, state)
                self.assertEqual(len(pushed), 2)
                self.assertEqual(pushed[1][0]["sourceKey"], key1)
                self.assertEqual(pushed[1][0]["back"], "A1修改版")

                # Delete card -> pushes soft-delete tombstone
                note.write_text("已经移除标签和卡片\n", encoding="utf-8")
                ofs.sync_obsidian_flashcards("https://example.test", "tok", root, state)
                self.assertEqual(len(pushed), 3)
                self.assertEqual(pushed[2], [{"sourceKey": key1, "deleted": True}])

    def test_missing_vault_aborts_and_http_origin_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "does-not-exist"
            state = Path(tmp) / "state.json"
            with self.assertRaises(RuntimeError):
                ofs.sync_obsidian_flashcards("https://example.test", "tok", missing, state)
            # Empty mounted vault must also refuse to delete previously synced cards
            empty_vault = Path(tmp) / "empty-vault"
            empty_vault.mkdir()
            ofs.ks.save_sync_state(state, {"obsfc:abc": "fp1"})
            with self.assertRaises(RuntimeError):
                ofs.sync_obsidian_flashcards("https://example.test", "tok", empty_vault, state)
            with self.assertRaises(SystemExit):
                ofs.ks.trusted_origin("http://evil.example.com")
            self.assertEqual(ofs.ks.trusted_origin("http://127.0.0.1:8787/"), "http://127.0.0.1:8787")


if __name__ == "__main__":
    unittest.main()
