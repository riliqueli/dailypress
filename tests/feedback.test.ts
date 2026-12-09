import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { applyManagedPatch, formatManagedLine, PODCAST_TRANSCRIPT_PREFIX, sha256Hex } from '@daily-reader/contract';
import { filterFeedback } from '../scripts/claude_feedback_filter.ts';
import { classifyPath } from '@daily-reader/parser';
import { ulid } from '../apps/worker/src/core.ts';

test('TC-20–25: synthetic EOL/BOM/no-tail matrix preserves exact bytes through insert, replay, update and delete', async () => {
  const enc = new TextEncoder();
  const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
  const withBom = (text: string) => {
    const body = enc.encode(text);
    const out = new Uint8Array(bom.length + body.length);
    out.set(bom, 0);
    out.set(body, bom.length);
    return out;
  };

  const cases: Array<[string, Uint8Array]> = [
    ['艺术指导日报/01-日报/lf-tail.md', enc.encode('# LF Note\n\nBody paragraph.\n')],
    ['艺术指导日报/01-日报/crlf-tail.md', enc.encode('# CRLF Note\r\n\r\nBody paragraph.\r\n')],
    ['艺术指导日报/01-日报/mixed-eol.md', enc.encode('# Mixed\r\n\nLine two\r\nLine three\n')],
    ['艺术指导日报/01-日报/no-trailing-eol.md', enc.encode('# No Tail\n\nLast line without newline')],
    ['艺术指导日报/01-日报/utf8-bom.md', withBom('# BOM Note\r\n\r\nPreserved byte-for-byte.\r\n')],
    ['艺术指导日报/Gemini_深度研读与补充/01-Claude日报深研/strict-lf.md', enc.encode('---\ntitle: "Strict LF"\n---\n\n# Gemini Note\n')],
    ['学习日报/01-日报/empty.md', enc.encode('')],
  ];

  for (const [path, orig] of cases) {
    const a = ulid(), b = ulid();
    const mk = (id: string, noteText: string) => formatManagedLine({ id, timestampBjt: '2026-12-07 21:15', noteText });
    const one = mk(a, '沙箱临时批注'), two = mk(b, '第二条批注'), edited = mk(a, '修订后的内容');
    const requireGeminiLf = classifyPath(path)?.source === 'gemini';
    const initial = await applyManagedPatch(orig, { type: 'insert', id: a, desiredLineText: one, requireGeminiLf });
    assert.ok(initial.ok, path + ': ' + (!initial.ok ? initial.detail : ''));
    const replay = await applyManagedPatch(initial.nextBytes, { type: 'insert', id: a, desiredLineText: one });
    assert.ok(replay.ok && replay.noop, path);
    const both = await applyManagedPatch(replay.nextBytes, { type: 'insert', id: b, desiredLineText: two });
    assert.ok(both.ok, path);
    const changed = await applyManagedPatch(both.nextBytes, { type: 'update', id: a, desiredLineText: edited, expectedLineContentHash: await sha256Hex(one) });
    assert.ok(changed.ok, path);
    const removeB = await applyManagedPatch(changed.nextBytes, { type: 'delete', id: b, expectedLineContentHash: await sha256Hex(two) });
    assert.ok(removeB.ok, path);
    const clean = await applyManagedPatch(removeB.nextBytes, { type: 'delete', id: a, expectedLineContentHash: await sha256Hex(edited) });
    assert.ok(clean.ok, path);
    assert.deepEqual(clean.nextBytes, orig, path);
  }
});

test('TC-20/29: CLI filter retains manual changes and quarantines managed material in six sandbox cases', async () => {
  const baseTmp = await realpath(tmpdir());
  const sandbox = await mkdtemp(join(baseTmp, 'dailypress-feedback-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', sandbox, ...args], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }
  }).trim();
  const art = '艺术指导日报/01-日报/原刊.md', study = '学习日报/01-日报/原刊.md';
  const gpt = '艺术指导日报/GPT_示例专栏/每期总结/原刊.md';
  const clean = '# 原刊\n\n## 反馈\n', noteId = ulid();
  const line = formatManagedLine({ id: noteId, timestampBjt: '2026-12-07 21:15', noteText: '只在原笔记存档' });
  const managed = async (source: string) => {
    const patch = await applyManagedPatch(new TextEncoder().encode(source), { type: 'insert', id: noteId, desiredLineText: line });
    assert.ok(patch.ok);
    return patch.nextBytes;
  };
  const put = async (relativePath: string, contents: Uint8Array | string) => {
    const path = join(sandbox, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  };
  const commit = () => { git('add', '-A'); git('commit', '-qm', '我的笔记同步：示例'); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'DailyPress test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.autocrlf', 'false');
    for (const file of [art, study, gpt]) await put(file, clean);
    commit();

    await put(art, await managed(clean));
    assert.deepEqual(filterFeedback(sandbox, commit(), 'art').feedback, []);

    await put(PODCAST_TRANSCRIPT_PREFIX + '原刊 文字稿.md', '仅供播客总结\n'.repeat(180_000));
    const human = clean + '保留艺术手写\n';
    await put(art, await managed(human));
    await put(study, clean + '保留学习手写\n');
    await put(gpt, clean + 'GPT 来源排除\n');
    const mixedCommit = commit();
    assert.deepEqual(filterFeedback(sandbox, mixedCommit, 'art').feedback, [{ path: art, lines: ['保留艺术手写'] }]);
    assert.deepEqual(filterFeedback(sandbox, mixedCommit, 'study').feedback, [{ path: study, lines: ['保留学习手写'] }]);

    await put(art, human);
    assert.deepEqual(filterFeedback(sandbox, commit(), 'art').feedback, []);

    git('switch', '-qc', 'side');
    await put(art, await managed(human));
    commit();
    git('switch', '-q', 'main');
    await put(study, clean + '主分支手写\n');
    commit();
    git('merge', '-q', '--no-ff', '-m', 'Merge test', 'side');
    assert.equal(git('rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3);
    assert.deepEqual(filterFeedback(sandbox, git('rev-parse', 'HEAD'), 'art').feedback, []);

    const before = await readFile(join(sandbox, art), 'utf8');
    await put(art, before + '尾随破坏哨兵\n');
    const broken = filterFeedback(sandbox, commit(), 'art');
    assert.equal(broken.paused[0].path, art);
    assert.deepEqual(broken.feedback, []);

    await put(study, clean + line + '\n');
    const orphan = filterFeedback(sandbox, commit(), 'study');
    assert.equal(orphan.paused[0].reason, 'UNOWNED_MANAGED_MATERIAL');
    assert.deepEqual(orphan.feedback, []);
  } finally {
    const resolved = await realpath(sandbox);
    const within = relative(baseTmp, resolved);
    assert.ok(within.startsWith('dailypress-feedback-') && !within.includes('/') && !within.includes('\\') &&
      !isAbsolute(within));
    await rm(resolved, { recursive: true, force: true });
  }
});
