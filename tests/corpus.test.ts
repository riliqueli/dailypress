import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPath,
  extractStudyFlashcards,
  parseVaultMarkdown,
  PRIMARY_KINDS,
  studyDeckForPath,
  VaultLinkIndex,
} from '@daily-reader/parser';
import type { ParsedDocument } from '@daily-reader/parser';

const enc = new TextEncoder();

test('TC-01–04: parses multi-column synthetic corpus, resolves pairs, wikilinks, and FTS chunk bounds', async () => {
  const sampleFiles: Array<[string, string]> = [
    [
      '艺术指导日报/01-日报/2026-12-07 剪影与结构层次.md',
      [
        '---',
        'title: "剪影与结构层次"',
        'date: 2026-12-07',
        'tags: [艺术指导日报, 构图]',
        '---',
        '',
        '# 剪影与结构层次',
        '',
        '参考 [[构图参考卡#第一层|一级剪影]] 与 [[光影卡片]]。',
        '',
        '段落填充：' + '形式构成与空间节奏分析。'.repeat(1200),
      ].join('\n'),
    ],
    [
      '艺术指导日报/Gemini_深度研读与补充/01-Claude日报深研/2026-12-07 剪影深研.md',
      [
        '---',
        'title: "剪影与结构层次深研"',
        'date: 2026-12-07',
        'tags: [艺术指导日报, 深度研读]',
        '---',
        '',
        '# 深研',
        '',
        '对照主刊 [[2026-12-07 剪影与结构层次]] 做反例剖析。',
      ].join('\n'),
    ],
    [
      '艺术指导日报/02-文章精读/构图参考卡.md',
      '# 构图参考卡\n\n## 第一层\n\n大块面优先。',
    ],
    [
      '艺术指导日报/02-文章精读/光影卡片.md',
      '# 光影卡片\n\n明暗三分法。',
    ],
    [
      '新知日报/01-日报/2026-12-07 边缘计算简报.md',
      '---\ntitle: "边缘计算简报"\ndate: 2026-12-07\n---\n\n# 边缘计算简报\n\nSQLite Durable Objects 概览。',
    ],
    [
      '学习日报/01-日报/2026-12-07 金融与美学复习.md',
      '---\ntitle: "金融与美学复习"\ndate: 2026-12-07\n---\n\n# 金融与美学复习\n\nWACC 推导与形式美学回顾。',
    ],
  ];

  const docs = await Promise.all(
    sampleFiles.map(async ([path, body], i) => {
      const parsed = await parseVaultMarkdown(path, enc.encode(body));
      assert.ok(parsed, path);
      return { ...parsed, docId: `doc-${i + 1}` };
    })
  );

  const index = new VaultLinkIndex(docs);
  const primaries = docs.filter(doc => PRIMARY_KINDS.has(doc.docKind));
  assert.equal(primaries.length, 4);
  assert.deepEqual(primaries.filter(doc => !doc.issueDate).map(doc => doc.repoPath), []);

  const pairs = docs
    .map(doc => ({ path: doc.repoPath, pair: index.pair(doc, [...doc.frontmatterLinks, ...doc.links]) }))
    .filter(item => item.pair.pairStatus !== 'none');
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].pair.pairStatus, 'resolved');
  assert.equal(pairs[0].pair.pairOfDocId, 'doc-1');

  for (const doc of docs) {
    for (const link of doc.links) {
      const mapped = index.link(doc, link);
      assert.equal(mapped.status, 'resolved', `${doc.repoPath} -> ${mapped.rawTarget}`);
    }
    for (const chunk of doc.ftsChunks) {
      assert.ok(Buffer.byteLength(chunk.title + ' ' + chunk.body) <= 12288, doc.repoPath);
    }
  }
});

test('v1.1: extracts unambiguous study flashcards across multiple subjects', async () => {
  const studyFiles: Array<[string, string]> = [
    [
      '学习日报/日语/单词/2026-12-07 词汇卡.md',
      '# 日语词汇\n\n#flashcards/日语\n構図（こうず）::构图\n光と影::光与影',
    ],
    [
      '学习日报/金融/卡片/2026-12-07 WACC卡.md',
      '# 金融公式\n\n#flashcards/金融\nWACC 是什么？::加权平均资本成本（Weighted Average Cost of Capital）',
    ],
    [
      '学习日报/美学/卡片/2026-12-07 视觉平衡.md',
      '# 视觉平衡\n\n#flashcards/美学\n视觉重心::画面中首先吸引观者视线的区域',
    ],
  ];

  const ids = new Set<string>();
  let total = 0;
  for (let i = 0; i < studyFiles.length; i++) {
    const [path, body] = studyFiles[i];
    assert.ok(studyDeckForPath(path), path);
    const doc = await parseVaultMarkdown(path, enc.encode(body));
    assert.ok(doc, path);
    const { cards, diagnostics } = await extractStudyFlashcards(path, doc.bodyMd, `study-${i}`);
    assert.deepEqual(diagnostics, [], path);
    assert.ok(cards.length >= 1, path);
    for (const card of cards) {
      assert.equal(ids.has(card.cardId), false, card.cardId);
      ids.add(card.cardId);
      total++;
    }
  }
  assert.equal(total, 4);
});

test('TC-04: exact path, repeated occurrences, unresolved aliases, and conflict copy rejection', async () => {
  const [a, b, c] = await Promise.all([
    parseVaultMarkdown('艺术指导日报/02/A.md', enc.encode('# A\n[[B#first|one]] [[B#second|two]] [[Absent]]')),
    parseVaultMarkdown('艺术指导日报/02/B.md', enc.encode('# First')),
    parseVaultMarkdown('新知日报/02/B.md', enc.encode('# Another')),
  ]);
  const docs = [a, b, c].map((doc, i) => ({ ...(doc as ParsedDocument), docId: String(i) }));
  const index = new VaultLinkIndex(docs);
  const links = docs[0].links.map(link => index.link(docs[0], link));
  assert.deepEqual(links.map(l => l.occurrenceIdx), [0, 1, 2]);
  assert.deepEqual(links.map(l => l.status), ['resolved', 'resolved', 'missing']);
  assert.equal(links[1].heading, 'second');
  assert.equal(classifyPath('艺术指导日报/01-日报/sync冲突.md'), null);
});
