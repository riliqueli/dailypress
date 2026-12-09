import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyManagedPatch, buildSafeFtsMatchQuery, formatManagedLine, sha256Hex, stripManagedBlockBytes,
  validateClientOpEnvelope, validateWritebackAck
} from '@daily-reader/contract';
import { chunkSearch, parseVaultMarkdown } from '@daily-reader/parser';
import { base64url, encoder, fromBase64url, hmac, ulid } from '../apps/worker/src/core.ts';
import { encryptWebPush, checkPushEndpoint, vapidAuthorization } from '../apps/worker/src/push/webPush.ts';
import { calendarText, icsFeed } from '../apps/worker/src/push/icsFeed.ts';
import { sendGmailReminder } from '../apps/worker/src/push/gmailNotifier.ts';
import { validWebhookSignature, GitHubRead, treeEntries } from '../apps/worker/src/sync/githubSync.ts';
import { readFile } from 'node:fs/promises';
import type { Env } from '../apps/worker/src/core.ts';

test('TC-05: validates raw GitHub webhook bytes', async () => {
  const body = encoder.encode('{"ref":"refs/heads/main"}');
  const signature = 'sha256=' + Buffer.from(await hmac('test-secret', body)).toString('hex');
  assert.equal(await validWebhookSignature('test-secret', body, signature), true);
  assert.equal(await validWebhookSignature('test-secret', encoder.encode(' ' + new TextDecoder().decode(body)), signature), false);
  assert.equal(await validWebhookSignature('test-secret', body, 'sha256=deadbeef'), false);
});

test('TC-06: truncated recursive Git tree falls back to whitelisted subtree traversal', async () => {
  const sha = 'a'.repeat(40);
  const tree = treeEntries({ tree: [
    { path: '艺术指导日报', type: 'tree', mode: '040000', sha },
    { path: '其他目录', type: 'tree', mode: '040000', sha }
  ] }, '', false);
  assert.deepEqual(tree.subtrees, [{ prefix: '艺术指导日报', sha }]);
  const subtree = treeEntries({ tree: [
    { path: '正常.md', type: 'blob', mode: '100644', sha },
    { path: '符号链接.md', type: 'blob', mode: '120000', sha },
    { path: '冲突.md', type: 'blob', mode: '100644', sha }
  ] }, '艺术指导日报', false);
  assert.deepEqual(subtree.entries, [{ path: '艺术指导日报/正常.md', sha }]);
  assert.throws(() => treeEntries({ tree: [{ path: '../other.md', type: 'blob', mode: '100644', sha }] }, '', true));
});

test('TC-06: read-only GitHub client pins repository and checks immutable SHA', async () => {
  const sha = 'e'.repeat(40);
  const urls: string[] = [];
  const git = new GitHubRead({ REPO_ID: 'a/b', GITHUB_PAT: 'fake' } as Env, (async (url: string, init: RequestInit) => {
    urls.push(url);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    return Response.json(url.includes('/git/ref/') ? { ref: 'refs/heads/main', object: { sha } } : { tree: { sha } });
  }) as typeof fetch);
  assert.deepEqual(await git.head(), { head: sha, tree: sha });
  assert.ok(urls.every(url => url.startsWith('https://api.github.com/repos/a/b/')));
});

test('TC-09–13: search normalization, protected phrases, bounded overlapping CJK chunks', () => {
  assert.equal(buildSafeFtsMatchQuery('剪影图'), '"剪 影 图"');
  assert.equal(buildSafeFtsMatchQuery('剪，影图'), '"剪" AND "影 图"');
  assert.equal(buildSafeFtsMatchQuery('ＷＡＣＣ OR *'), '"wacc" AND "or"');
  const chunks = chunkSearch('题名', '剪影图'.repeat(8000));
  assert.ok(chunks.length > 2);
  assert.deepEqual(chunks[0].body.split(' ').slice(-16), chunks[1].body.split(' ').slice(0, 16));
  assert.ok(chunks.every(c => Buffer.byteLength(c.title + ' ' + c.body) <= 12288));
});

const id = ulid();
const line = formatManagedLine({ id, timestampBjt: '2026-12-07 21:15', noteText: '笔记 [示例](https://example.com)' });
for (const [label, source] of [['mixed', '一\r\n二\n三'], ['LF', '一\n'], ['CRLF', '一\r\n'], ['empty', '']] as const) {
  test('TC-20–24: bridge + edit + last-line deletion preserve ' + label + ' bytes', async () => {
    const original = encoder.encode(source);
    const added = await applyManagedPatch(original, { type: 'insert', id, desiredLineText: line });
    assert.ok(added.ok);
    const stripped = stripManagedBlockBytes(added.nextBytes);
    assert.ok(stripped.ok);
    assert.deepEqual(stripped.strippedBytes, original);
    const replay = await applyManagedPatch(added.nextBytes, { type: 'insert', id, desiredLineText: line });
    assert.ok(replay.ok && replay.noop);
    const updatedLine = line.replace('笔记', '修改后的笔记');
    const edited = await applyManagedPatch(added.nextBytes, { type: 'update', id, desiredLineText: updatedLine,
      expectedLineContentHash: await sha256Hex(line) });
    assert.ok(edited.ok);
    const rejected = await applyManagedPatch(edited.nextBytes, { type: 'delete', id, expectedLineContentHash: await sha256Hex(line) });
    assert.ok(!rejected.ok && rejected.outcome === 'conflict');
    const removed = await applyManagedPatch(edited.nextBytes, { type: 'delete', id, expectedLineContentHash: await sha256Hex(updatedLine) });
    assert.ok(removed.ok);
    assert.deepEqual(removed.nextBytes, original);
  });
}

test('TC-24: deleting orphaned ownership markers reports conflict and preserves original bytes', async () => {
  const liveBlock = await applyManagedPatch(encoder.encode('原文'), { type: 'insert', id, desiredLineText: line });
  assert.ok(liveBlock.ok);
  const expectedLineContentHash = await sha256Hex(line);
  const deleteOp = { type: 'delete' as const, id, expectedLineContentHash };
  for (const [raw, orphan] of [
    [`原文\r\n${line}`, line],
    [`原文\n${line}\r\n<!-- daily-reader:v1:end -->\n`, line + '\r\n'],
    [line + '\n' + new TextDecoder().decode(liveBlock.nextBytes), line + '\n'],
  ]) {
    const file = encoder.encode(raw);
    const result = await applyManagedPatch(file, deleteOp);
    assert.ok(!result.ok && result.outcome === 'conflict');
    assert.equal(result.errorCode, 'MANAGED_LINE_OUTSIDE_BLOCK');
    assert.equal(result.conflictLocalLine, line);
    assert.deepEqual(result.conflictLocalLineBytes, encoder.encode(orphan));
    assert.deepEqual(file, encoder.encode(raw));
  }
  const linked = encoder.encode(`[[原文#^dr-${id}]]\n`);
  const absent = await applyManagedPatch(linked, deleteOp);
  assert.ok(absent.ok && absent.noop);
  const unexpectedlyPresent = await applyManagedPatch(liveBlock.nextBytes, { ...deleteOp, expectedLineContentHash: null });
  assert.ok(!unexpectedlyPresent.ok && unexpectedlyPresent.outcome === 'conflict');
});

test('TC-20: managed-line changes affect Git blob but leave anchor, display and FTS signatures unchanged', async () => {
  const path = '艺术指导日报/01-日报/2026-12-07 A.md';
  const original = encoder.encode('# Heading\n\n剪影构图');
  const changed = await applyManagedPatch(original, { type: 'insert', id, desiredLineText: line });
  assert.ok(changed.ok);
  const before = (await parseVaultMarkdown(path, original))!;
  const after = (await parseVaultMarkdown(path, changed.nextBytes))!;
  assert.notEqual(before.gitBlobSha, after.gitBlobSha);
  assert.equal(before.contentRev, after.contentRev);
  assert.equal(before.displayRev, after.displayRev);
  assert.equal(before.searchSig, after.searchSig);
  assert.equal(after.remoteBlock.lines[0]?.lineContentHash, await sha256Hex(line));
});

test('TC-27: RFC 8291 Appendix A authenticated encryption vector', async () => {
  const sender = fromBase64url('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  const user = fromBase64url('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4');
  const salt = fromBase64url('DGv6ra1nlYgDCS1FRnbzlw');
  const auth = fromBase64url('BTBZMqHH6r4Tts7J_aSIgg');
  const privateKey = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', x: base64url(sender.subarray(1, 33)), y: base64url(sender.subarray(33)),
    d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'
  }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const plain = fromBase64url('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24');
  const actual = await encryptWebPush(plain, user, auth, { salt, privateKey, publicKey: sender });
  assert.equal(base64url(actual),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  await assert.rejects(encryptWebPush(plain, user, auth.subarray(0, 15)));
});

test('TC-27: VAPID audience, expiry, signature and mismatched-key rejection', async () => {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const pub = base64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const prv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const now = Date.now();
  const header = await vapidAuthorization('https://fcm.googleapis.com/fcm/send/demo', pub, prv, 'mailto:test@example.invalid', now);
  const [, a, b, sig] = /^vapid t=([^.]*)\.([^.]*)\.([^,]*),/.exec(header)!;
  assert.equal(JSON.parse(new TextDecoder().decode(fromBase64url(b))).aud, 'https://fcm.googleapis.com');
  assert.equal(JSON.parse(new TextDecoder().decode(fromBase64url(b))).exp, Math.floor(now / 1000) + 3600);
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey,
    fromBase64url(sig) as BufferSource, encoder.encode(a + '.' + b)), true);
  await assert.rejects(vapidAuthorization('https://fcm.googleapis.com/', pub, { ...prv, x: 'bad' }, 'mailto:a@b.invalid', now));
  assert.equal(checkPushEndpoint('https://fcm.googleapis.com@127.0.0.1:8080/a'), false);
});

test('TC-28: Resend carries a digest idempotency key and ambiguous sends are classified', async () => {
  const env = { APP_ORIGIN: 'https://reader.example', GMAIL_TO: 'user@gmail.com', MAIL_FROM: 'from@example.com',
    RESEND_API_KEY: 'fake-resend' } as Env;
  const result = await sendGmailReminder(env, 'sample', 5, (async (_: unknown, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('Idempotency-Key'), 'daily-reader/digest/sample');
    assert.match(String(init.body), /\/digest\/sample/);
    return Response.json({ id: 'accepted' });
  }) as typeof fetch);
  assert.deepEqual(result, { status: 'accepted', id: 'accepted' });
  assert.deepEqual(await sendGmailReminder(env, 'sample', 5, async () => { throw Error('timeout'); }), { status: 'unknown' });
});

test('TC-28: calendar is stable, recurring 18:30 UTC+8 and private/no-store', async () => {
  const origin = 'https://daily-reader.example';
  const calendar = calendarText(origin);
  assert.match(calendar, /DTSTART:20261207T103000Z\r\nRRULE:FREQ=DAILY/);
  assert.ok(calendar.endsWith('\r\n'));
  assert.ok(calendar.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
  assert.ok(!calendar.replace(/\r\n/g, '').includes('\n'));
  const request = new Request(origin + '/v1/calendar/test.ics');
  const response = await icsFeed(request, origin);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  const revalidate = await icsFeed(new Request(request, { headers: { 'If-None-Match': response.headers.get('ETag')! } }), origin);
  assert.equal(revalidate.status, 304);
});

test('M0 golden payloads remain readable by shared input validators', async () => {
  const data = JSON.parse(await readFile(new URL('../fixtures/golden_v1.json', import.meta.url), 'utf8')).fixtures;
  assert.ok(validateWritebackAck(data.agentAck).ok);
  const item = data.syncResponse.changes[0].payload;
  assert.ok(validateClientOpEnvelope({ opId: ulid(), payload: {
    type: 'annotation.upsert', id: item.id, docId: item.docId, kind: item.kind, anchor: item.anchor, noteText: item.noteText, baseRev: 0
  } }).ok);
});
