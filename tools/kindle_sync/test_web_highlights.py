import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kindle_sync as ks


class TestWebHighlightParser(unittest.TestCase):
    def test_extract_all_highlight_syntaxes_and_ignore_code_and_plain_quotes(self):
        md = """---
title: "测试艺术文章"
url: "https://example.com/posts/art-design/?utm_source=test"
author: "艺术周刊"
date: 2026-12-08 21:30:00
---

> 普通文章引言不应该被误判为划线。

正文里有一句 ==设计的核心是克制与秩序== %%写进作品集笔记%%。

另一段有 <span style="background:#fff88f">光影决定空间层次</span> 和 <mark class="hl">材质是沉默的语言</mark>。

```js
const a = "==code_should_be_ignored==";
```

行内代码 `==inline_ignored==` 和样式碎片 ==sr-annote { all: unset; }== 都应忽略。

## 标注

- 显式标注区块里的条目
  - **笔记**：简悦标注模式的想法
"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "a.md").write_text(md, encoding="utf-8")
            # 同一 URL 的重复副本，仅 query tracking 不同，应自动去重
            (root / "a_dup.md").write_text(
                md.replace("?utm_source=test", ""), encoding="utf-8"
            )
            items, scanned, hit = ks.parse_obsidian_web_highlights([root])
            self.assertEqual(scanned, 2)
            self.assertEqual(hit, 2)
            texts = [x["text"] for x in items]
            self.assertEqual(
                texts,
                [
                    "设计的核心是克制与秩序",
                    "光影决定空间层次",
                    "材质是沉默的语言",
                    "显式标注区块里的条目",
                ],
            )
            self.assertEqual(items[0]["note"], "写进作品集笔记")
            self.assertEqual(items[3]["note"], "简悦标注模式的想法")
            self.assertEqual(items[0]["locationType"], "url")
            self.assertTrue(items[0]["location"].startswith("https://example.com/posts/art-design/"))
            self.assertEqual(items[0]["author"], "艺术周刊")
            # 所有条目归到同一篇 bookSourceKey
            self.assertEqual(len({x["bookSourceKey"] for x in items}), 1)


if __name__ == "__main__":
    unittest.main()
