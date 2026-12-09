import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSafeVaultRepoPath, PODCAST_TRANSCRIPT_PREFIX } from '@daily-reader/contract';
import { classifyPath, extractStudyFlashcards } from '@daily-reader/parser';
import { treeEntries } from '../apps/worker/src/sync/githubSync.ts';
import { gradeSrs, newSrsState } from '../apps/worker/src/do/srs.ts';

test('v1.1: extraction excludes false positives, diagnoses duplicates and keeps identities across reordering', async () => {
  const path = '学习日报/日语/单词/一.md';
  const body = ['#flashcards/jp', '# Heading::ignored', '| Column::row |', 'url::https://example.invalid',
    '~~~md', 'Fence::ignored', '~~~', '<!-- Comment::ignored', 'Still hidden::ignored -->',
    'a | header', '--- | ---', 'bare::table | data', '', '    indented::code',
    '読む::read', '', '例：本を読む', '見る::see', 'Ａ::first', 'A::different', '::blank', ':::'];
  const { cards, diagnostics } = await extractStudyFlashcards(path, body.join('\n'), 'doc');
  assert.deepEqual(cards.map(c => [c.front, c.back, c.extra, c.lang]), [
    ['読む', 'read', '本を読む', 'ja-JP'], ['見る', 'see', null, 'ja-JP']
  ]);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, 'DUPLICATE_FRONT');
  const reordered = await extractStudyFlashcards(path, '#flashcards/jp\n見る::look\n読む::read\n例: 本を読む', 'doc');
  assert.equal(reordered.cards[0].cardId, cards[1].cardId);
  assert.notEqual(reordered.cards[0].cardRev, cards[1].cardRev);
  assert.equal(reordered.cards[1].cardRev, cards[0].cardRev);
  assert.equal((await extractStudyFlashcards('学习日报/01-日报/一.md', body.join('\n'), 'doc')).cards.length, 0);
  for (const tag of ['<!-- #flashcards/hidden -->', '~~~\n#flashcards/hidden\n~~~', '\x60#flashcards/inline\x60']) {
    assert.equal((await extractStudyFlashcards(path, tag + '\n読む::write', 'doc')).cards.length, 0);
  }
});

test('v1.1: podcast transcripts are excluded from parser, Git traversal, and W1 scope', () => {
  const example = PODCAST_TRANSCRIPT_PREFIX + '测试 文字稿.md';
  const episode = '艺术指导日报/05-播客/正常单集.md';
  assert.equal(classifyPath(example), null);
  assert.equal(isSafeVaultRepoPath(example), false);
  assert.equal(classifyPath(episode)?.docKind, 'card');
  assert.equal(isSafeVaultRepoPath(episode), true);
  const sha = '1'.repeat(40);
  assert.deepEqual(treeEntries({ tree: [
    { path: example, type: 'blob', mode: '100644', sha, size: 600_000 },
    { path: episode, type: 'blob', mode: '100644', sha }
  ] }, '', true).entries, [{ path: episode, sha }]);
  assert.deepEqual(treeEntries({ tree: [{ path: '文字稿', type: 'tree', mode: '040000', sha }] },
    '艺术指导日报/05-播客', false).subtrees, []);
});

test('v1.1: SRS uses ten minute elapsed relearning and Shanghai calendar-day due dates', () => {
  const first = Date.parse('2026-12-08T15:59:59Z');
  const afterMidnight = first + 1000;
  const initial = newSrsState('card');
  assert.equal(gradeSrs(initial, 1, first).dueAt, '2026-12-08T16:09:59.000Z');
  assert.equal(gradeSrs(initial, 3, first).dueAt, '2026-12-08T16:00:00.000Z');
  assert.equal(gradeSrs(initial, 3, afterMidnight).dueAt, '2026-12-09T16:00:00.000Z');
  const old = { ...gradeSrs(initial, 4, first), ease: 1.3 };
  const lapsed = gradeSrs(old, 1, afterMidnight);
  assert.equal(lapsed.ease, 1.3);
  assert.equal(lapsed.lapses, 1);
  assert.equal(lapsed.state, 'learning');
});
