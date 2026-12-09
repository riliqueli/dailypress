import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import type { DurableObjectStorageHandle, Miniflare as Runtime } from 'miniflare';
import type { DailyReviewResponse, ErrorResponse, FlashcardQueueResponse, FlashcardRateResponse, KindleBook, KindleHighlight,
  KindleImportRequest, KindleImportResponse, ObsidianFlashcardImportRequest, ObsidianFlashcardImportResponse,
  ReviewExportResponse, ReviewPage, ReviewSummaryResponse } from '@daily-reader/contract';
import { FLASHCARD_EXTRACT_VERSION, parseVaultMarkdown } from '@daily-reader/parser';
import { base64url, encoder, shanghaiDate, ulid } from '../../apps/worker/src/core.ts';
import { projectDocument, deleteProjectionDoc, finishProjection } from '../../apps/worker/src/sync/projection.ts';
import { flashcardStatements } from '../../apps/worker/src/sync/flashcardProjection.ts';
import { migrationStatements } from './migrations.ts';

const origin = 'https://review.daily-reader.local';
const bootstrapSecret = 'test-review-bootstrap-credential-00000';
const seedKey = 'test-local-review-seed';
let runtime: Runtime;
let storage: DurableObjectStorageHandle;
let db: D1Database;
let session: string;
let kindleAgent: string;
let kindleDevice: string;
let w1: string;
let annotationId: string;
let alertDocId: string;
let oldStudyId: string;
let bookId: string;
const intro = '新知日报/01-日报/2026-12-08 验收.md';
const primary = '# 原刊标题\n\n正文';
const files = Array.from({ length: 25 }, (_, i) => ({
  path: '学习日报/' + (i >= 20 ? '日语/单词' : '哲学/卡片') + '/review-' + i + '.md',
  body: '# 讲义 ' + i + '\n\n#flashcards/review\n前面' + i + '::反面' + i
}));
const blob = (path: string, body: string) => ({ path, bytes: base64url(encoder.encode(body)) });

function request(path: string, method = 'GET', data?: unknown, headers: Record<string,string> = {}) {
  return runtime.dispatchFetch(origin + path, { method,
    headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: data === undefined ? undefined : JSON.stringify(data) });
}
function user(path: string, method = 'GET', data?: unknown, cookie = session) {
  return request(path, method, data, { Origin: origin, Cookie: cookie });
}
function agent(path: string, method = 'GET', data?: unknown, token = kindleAgent) {
  return request('/v1/agent/kindle/' + path, method, data, { Authorization: 'Bearer ' + token });
}
async function checked<T>(result: ReturnType<typeof request>, status = 200) {
  const res = await result;
  assert.equal(res.status, status, await res.clone().text());
  return await res.json() as T;
}
async function untilSummary() {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const r = await user('/v1/review/summary');
    if (r.ok) return await r.json() as ReviewSummaryResponse;
    assert.equal(r.status, 503, await r.text());
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  assert.fail('Study catalog did not become ready');
}
const studyQueue = () => checked<FlashcardQueueResponse>(user('/v1/review/flashcards/queue?deck=日语&limit=5'));

async function catalogSnapshot() {
  const [meta, rows] = await Promise.all([
    storage.exec<{ key: string; value: string }>("SELECT key,value FROM account_meta WHERE key IN ('study_catalog_rev','study_catalog_pin')"),
    storage.exec<{ card_id: string; card_rev: string; catalog_rev: number; active: number; updated_at: string }>(
      'SELECT card_id,card_rev,catalog_rev,active,updated_at FROM study_card_catalog ORDER BY card_id')
  ]);
  const metadata = Object.fromEntries(meta.map(({ key, value }) => [key, value]));
  const rev = Number(metadata.study_catalog_rev);
  assert.ok(rev > 0 && metadata.study_catalog_pin, 'Expected a ready study catalog');
  return { rev, pin: metadata.study_catalog_pin, rows };
}

async function publishStudyCommit(commit: string) {
  // Simulate the completed D1 projection. Review requests drive the real DO catalog job.
  const epoch = await db.prepare("SELECT value FROM projection_meta WHERE key='projection_epoch'").first<string>('value');
  assert.ok(Number(epoch) > 0);
  await finishProjection(db, commit, Date.now());
  return JSON.stringify([Number(epoch), commit, FLASHCARD_EXTRACT_VERSION]);
}

const backfillPin = () => db.prepare("SELECT value FROM projection_meta WHERE key='flashcards_backfill_v1'").first<string>('value');
// Miniflare exposes the query results without cursor counters. Count all DO SQL row changes, including metadata.
const objectChanges = async () => (await storage.exec<{ n: number }>('SELECT total_changes() AS n'))[0].n;

async function pair(scope: 'agent_writeback' | 'agent_kindle' | 'user_session', checkWrongScope = false) {
  const args = { scope, deviceName: 'Review test device' };
  const started = await checked<{code: string; pollToken: string; pollSecret: string}>(
    scope === 'user_session' ? user('/v1/auth/device-code/start', 'POST', args) : request('/v1/auth/device-code/start', 'POST', args));
  const approval = { code: started.code, scope };
  if (checkWrongScope) {
    const wrong = await user('/v1/auth/device-code/approve', 'POST', { ...approval, scope: 'agent_writeback' });
    assert.equal(wrong.status, 400);
  }
  await checked(user('/v1/auth/device-code/approve', 'POST', approval));
  const res = await request('/v1/auth/device-code/poll', 'POST', { pollToken: started.pollToken, pollSecret: started.pollSecret });
  assert.equal(res.status, 200, await res.clone().text());
  if (scope === 'user_session') assert.ok(res.headers.get('Set-Cookie'));
  else assert.equal(res.headers.get('Set-Cookie'), null);
  return { ...await res.json() as {deviceId: string; writerEpoch: number | null; token: string}, cookie: res.headers.get('Set-Cookie')?.split(';')[0] };
}

before(async () => {
  const { Miniflare, createFetchMock } = await import('miniflare');
  const fetchMock = createFetchMock(); fetchMock.disableNetConnect();
  const bundle = await build({ entryPoints: ['apps/worker/src/index.ts'], bundle: true, write: false,
    format: 'esm', platform: 'browser', external: ['cloudflare:workers'] });
  runtime = new Miniflare({
    name: 'review-tests', unsafeInspectDurableObjects: true,
    modules: [{ type: 'ESModule', path: 'daily-reader-review.mjs', contents: bundle.outputFiles[0].text }],
    compatibilityDate: '2026-07-30', durableObjects: { READER: { className: 'ReaderAccountDO', useSQLite: true } },
    d1Databases: { DB: 'local-review-db' }, fetchMock,
    bindings: { APP_ORIGIN: origin, ADMIN_BOOTSTRAP_SECRET: bootstrapSecret,
      SESSION_HMAC_SECRET: 'test-review-hmac-credential-only-000000', REPO_ID: 'owner/vault', LOCAL_SEED_KEY: seedKey }
  });
  db = await runtime.getD1Database('DB') as unknown as D1Database;
  await db.batch((await migrationStatements()).map(sql => db.prepare(sql)));
  const boot = await request('/v1/auth/bootstrap', 'POST', { bootstrapSecret, deviceName: 'Review Browser' }, { Origin: origin });
  assert.equal(boot.status, 200, await boot.clone().text());
  session = boot.headers.get('Set-Cookie')!.split(';')[0];
  storage = await runtime.unsafeGetDurableObjectStorage('review-tests', 'ReaderAccountDO', { name: 'reader-account-v1' });
  const seedFiles = [blob(intro, primary), ...files.map(f => blob(f.path, f.body))];
  for (let i = 0; i < seedFiles.length; i += 12) {
    const finish = i + 12 >= seedFiles.length;
    const seed = await runtime.dispatchFetch('http://localhost/v1/_local/seed', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Daily-Reader-Seed-Key': seedKey },
      body: JSON.stringify({ files: seedFiles.slice(i, i + 12), finish })
    });
    assert.equal(seed.status, 200, await seed.clone().text());
    assert.equal((await seed.json() as {ready:boolean}).ready, finish);
  }
  assert.equal((await untilSummary()).totalStudyCards, 25);
  alertDocId = (await db.prepare('SELECT doc_id FROM documents WHERE repo_path=?').bind(intro).first<string>('doc_id'))!;
  oldStudyId = (await db.prepare('SELECT doc_id FROM documents WHERE repo_path=?').bind(files[24].path).first<string>('doc_id'))!;
  annotationId = ulid();
  const op = await checked<{results: Array<{status: string}>}>(user('/v1/me/ops', 'POST', { ops: [{ opId: ulid(), payload: {
    type: 'annotation.upsert', id: annotationId, docId: alertDocId, kind: 'doc_note', anchor: null, noteText: '验收人工批注', baseRev: 0
  } }] }));
  assert.equal(op.results[0].status, 'applied');
});
after(async () => { await runtime?.dispose(); });

test('v1.1: an unchanged Vault commit repins study cards without rewriting the catalog', async () => {
  const queued = await studyQueue();
  assert.equal(queued.items.length, 5);
  const before = await catalogSnapshot();
  assert.equal(before.rows.length, files.length);
  assert.equal(await backfillPin(), before.pin);

  const pin = await publishStudyCommit('a'.repeat(40));
  assert.notEqual(pin, before.pin);
  const changesBefore = await objectChanges();
  await untilSummary();
  const changes = (await objectChanges()) - changesBefore;
  const after = await catalogSnapshot();
  assert.equal(after.rev, before.rev);
  assert.deepEqual(after.rows, before.rows);
  assert.equal(after.pin, pin);
  assert.equal(await backfillPin(), pin);
  assert.ok(changes > 0 && changes < before.rows.length / 2, `Repin changed ${changes} DO rows for ${before.rows.length} cards`);
  const queue = await studyQueue();
  assert.equal(queue.catalogRev, queued.catalogRev);
  assert.deepEqual(queue.items, queued.items);
});

test('v1.1: an edited study card rebuilds the catalog and rejects rating its stale revision', async () => {
  const queued = await studyQueue();
  const oldCard = queued.items.find(card => card.front === '前面20');
  assert.ok(oldCard?.docId);
  const before = await catalogSnapshot();
  const commit = 'b'.repeat(40);
  const file = files[20];
  // Change the answer so the card keeps its identity and the stale rating exercises revision CAS.
  const edited = await parseVaultMarkdown(file.path, encoder.encode(file.body.replace('反面20', '修订答案')));
  assert.ok(edited);
  await projectDocument(db, oldCard.docId, edited, commit, true, Date.now());
  const pin = await publishStudyCommit(commit);

  assert.equal((await untilSummary()).totalStudyCards, files.length);
  const after = await catalogSnapshot();
  assert.equal(after.rev, before.rev + 1);
  assert.equal(after.pin, pin);
  assert.equal(await backfillPin(), pin);
  assert.equal(after.rows.length, before.rows.length);
  assert.ok(after.rows.every(row => row.active === 1 && row.catalog_rev === after.rev));
  const queue = await studyQueue();
  assert.equal(queue.catalogRev, after.rev);
  const card = queue.items.find(item => item.cardId === oldCard.cardId);
  assert.ok(card);
  assert.equal(card.back, '修订答案');
  assert.notEqual(card.cardRev, oldCard.cardRev);
  assert.equal(after.rows.find(row => row.card_id === card.cardId)?.card_rev, card.cardRev);
  const stale = await checked<ErrorResponse>(user('/v1/review/flashcards/rate', 'POST', {
    cardId: oldCard.cardId, cardRev: oldCard.cardRev, baseSrsRev: oldCard.srsState.rev, rating: 3, opId: ulid()
  }), 409);
  assert.equal(stale.code, 'REV_CONFLICT');
  assert.equal(stale.details?.cardRev, card.cardRev);
});

test('v1.1: an active study card from another catalog revision forces a rebuild', async () => {
  const before = await catalogSnapshot();
  const strayId = 'stray-study-card';
  await storage.exec('INSERT INTO study_card_catalog (card_id,doc_id,deck,lang,card_rev,sort_order,catalog_rev,active,updated_at) ' +
    'SELECT ?,doc_id,deck,lang,card_rev,sort_order,?,1,updated_at FROM study_card_catalog WHERE card_id=?',
    strayId, before.rev - 1, before.rows[0].card_id);
  const withStray = await catalogSnapshot();
  assert.deepEqual(withStray.rows.filter(row => row.active === 1 && row.catalog_rev !== before.rev)
    .map(row => row.card_id), [strayId]);
  const pin = await publishStudyCommit('c'.repeat(40));

  assert.equal((await untilSummary()).totalStudyCards, files.length);
  const after = await catalogSnapshot();
  assert.equal(after.rev, before.rev + 1);
  assert.equal(after.pin, pin);
  assert.equal(await backfillPin(), pin);
  assert.equal(after.rows.find(row => row.card_id === strayId)?.active, 0);
  const active = after.rows.filter(row => row.active === 1);
  assert.ok(active.every(row => row.catalog_rev === after.rev));
  assert.deepEqual(active.map(row => row.card_id), before.rows.map(row => row.card_id));
});

test('v1.1: workerd resumes legacy projection backfill without replaying D1 or opening an incomplete catalog', async () => {
  const fts = await db.prepare("SELECT COUNT(*) AS n FROM doc_fts_chunks").first('n');
  await db.batch([
    db.prepare("DELETE FROM flashcards"), db.prepare("DELETE FROM flashcard_doc_state"),
    db.prepare("DELETE FROM projection_meta WHERE key='flashcards_backfill_v1'")
  ]);
  assert.equal((await user('/v1/review/flashcards/queue')).status, 503);
  const afterFirst = Number(await db.prepare('SELECT COUNT(*) AS n FROM flashcard_doc_state').first('n'));
  assert.ok(afterFirst > 0 && afterFirst <= 12);
  const pending = await Promise.all(Array.from({ length: 3 }, () => user('/v1/review/flashcards/queue')));
  assert.ok(pending.every(response => response.status === 503));
  const ready = await untilSummary();
  assert.equal(ready.totalStudyCards, 25);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM flashcard_doc_state').first('n'), 25);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM doc_fts_chunks').first('n'), fts);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM publish_events').first('n'), 0);
  const queue = await checked<FlashcardQueueResponse>(user('/v1/review/flashcards/queue?limit=2&newLimit=2'));
  assert.equal(queue.items.length, 2);
  assert.equal(new Set(queue.items.map(card => card.deck)).size, 2);
  assert.ok(queue.items.every(card => card.docTitle?.startsWith('讲义') && card.srsState.rev === 0));
  assert.ok(queue.nextCursor);
  const next = await checked<FlashcardQueueResponse>(user('/v1/review/flashcards/queue?limit=2&cursor=' + queue.nextCursor));
  assert.ok(next.items.every(card => !queue.items.some(prev => prev.cardId === card.cardId)));
  // Roll back one derived table while retaining its corresponding document state and ready marker.
  const existing = queue.items[0];
  await db.prepare('DELETE FROM flashcards WHERE card_id=?').bind(existing.cardId).run();
  await storage.exec("UPDATE account_meta SET value='0' WHERE key='study_catalog_checked_at'");
  assert.equal((await user('/v1/review/flashcards/queue')).status, 503);
  assert.equal((await untilSummary()).totalStudyCards, 25);
  assert.equal(await db.prepare('SELECT card_rev FROM flashcards WHERE card_id=?').bind(existing.cardId).first('card_rev'), existing.cardRev);
});

test('v1.1: guarded D1 writes cannot resurrect a document changed or deleted after a backfill read', async () => {
  const original = files[24];
  const before = await parseVaultMarkdown(original.path, encoder.encode(original.body));
  assert.ok(before);
  const meta = await db.prepare("SELECT (SELECT value FROM projection_meta WHERE key='projection_epoch') AS e," +
    "(SELECT value FROM projection_meta WHERE key='completed_commit_sha') AS c").first<{e:string; c:string}>();
  const stale = await flashcardStatements(db, { docId: oldStudyId, repoPath: original.path, bodyMd: before.bodyMd, sourceRev: before.displayRev },
    Date.now(), { epoch: Number(meta?.e), commit: meta!.c });
  const edited = await parseVaultMarkdown(original.path, encoder.encode(original.body.replace('反面24', '新版答案')));
  assert.ok(edited);
  await projectDocument(db, oldStudyId, edited, meta!.c, true, Date.now());
  await db.batch(stale);
  assert.equal(await db.prepare('SELECT back FROM flashcards WHERE doc_id=?').bind(oldStudyId).first('back'), '新版答案');
  const staleAfterEdit = await flashcardStatements(db, { docId: oldStudyId, repoPath: original.path, bodyMd: edited.bodyMd, sourceRev: edited.displayRev },
    Date.now(), { epoch: Number(meta?.e), commit: meta!.c });
  await deleteProjectionDoc(db, oldStudyId, Date.now());
  await db.batch(staleAfterEdit);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM flashcards WHERE doc_id=?').bind(oldStudyId).first('n'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM flashcard_doc_state WHERE doc_id=?').bind(oldStudyId).first('n'), 0);
  await projectDocument(db, oldStudyId, before, meta!.c, true, Date.now());
});

test('v1.1: rating enforces cross-device CAS, last allowance, replay across day accounting and suspension', async () => {
  const browser = await pair('user_session');
  await checked(user('/v1/review/settings', 'PATCH', { dailyNewLimit: 1 }));
  const first = (await checked<FlashcardQueueResponse>(user('/v1/review/flashcards/queue?deck=哲学'))).items[0];
  const second = (await checked<FlashcardQueueResponse>(user('/v1/review/flashcards/queue?deck=日语'))).items[0];
  const rate = (card: typeof first, opId = ulid()) => ({ cardId: card.cardId, cardRev: card.cardRev, baseSrsRev: 0, rating: 3, opId });
  const concurrent = [rate(first), rate(second)];
  const results = await Promise.all(concurrent.map((body, i) => user('/v1/review/flashcards/rate', 'POST', body, i ? browser.cookie : session)));
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  const winning = results.findIndex(response => response.ok);
  const loser = results[1 - winning];
  assert.equal((await loser.json() as {code:string}).code, 'REVIEW_NEW_LIMIT_REACHED');
  const card = [first, second][winning];
  const owner = winning ? browser.cookie : session;
  const prior = await results[winning].json() as FlashcardRateResponse;
  const race = await checked<{code:string}>(user('/v1/review/flashcards/rate', 'POST', rate(card), owner), 409);
  assert.equal(race.code, 'REV_CONFLICT');
  const mismatch = await checked<{code:string}>(user('/v1/review/flashcards/rate', 'POST', { ...concurrent[winning], rating: 4 }, owner), 409);
  assert.equal(mismatch.code, 'OP_PAYLOAD_MISMATCH');
  await storage.exec('UPDATE srs_review_log SET local_date=? WHERE op_id=?', shanghaiDate(Date.now() - 86_400_000), concurrent[winning].opId);
  const reboot = await checked<FlashcardRateResponse>(user('/v1/review/flashcards/rate', 'POST', concurrent[winning], owner));
  assert.deepEqual(reboot, prior);
  const suspensions = await Promise.all([session, browser.cookie].map(cookie =>
    user('/v1/review/flashcards/rate', 'POST', { ...rate(card), baseSrsRev: 1, rating: 'suspend' }, cookie)));
  assert.deepEqual(suspensions.map(response => response.status).sort(), [200, 409]);
  const suspended = await suspensions.find(response => response.ok)!.json() as FlashcardRateResponse;
  assert.equal(suspended.srsState.state, 'suspended');
  const resumed = await checked<FlashcardRateResponse>(user('/v1/review/flashcards/rate', 'POST',
    { ...rate(card), baseSrsRev: 2, rating: 'unsuspend' }, owner));
  assert.equal(resumed.srsState.dueAt, prior.srsState.dueAt);
  assert.equal(resumed.srsState.state, 'review');
  assert.equal(resumed.newReviewedToday, 0);
});

test('v1.1: no-Origin Kindle pairing is Bearer-only and preserves the W1 writer epoch', async () => {
  const writer = await pair('agent_writeback');
  w1 = writer.token;
  const k = await pair('agent_kindle', true);
  kindleAgent = k.token; kindleDevice = k.deviceId;
  assert.equal(k.writerEpoch, null);
  assert.equal((await user('/v1/agent/kindle/status')).status, 403);
  assert.equal((await agent('status', 'GET', undefined, w1)).status, 403);
  assert.equal((await request('/v1/review/summary', 'GET', undefined, { Authorization: 'Bearer ' + kindleAgent })).status, 403);
  assert.equal((await request('/v1/agent/outbox/lease','POST',{ writerEpoch: writer.writerEpoch, maxJobs:1 },
    { Authorization: 'Bearer ' + kindleAgent })).status, 403);
  assert.equal((await request('/v1/agent/kindle/status', 'GET', undefined,
    { Authorization: 'Bearer ' + kindleAgent, Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await request('/v1/agent/kindle/status', 'GET', undefined,
    { Authorization: 'Bearer ' + kindleAgent, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const devices = await checked<{ devices: Array<{deviceId:string;writerEpoch:number|null;revokedAt:string|null}> }>(user('/v1/auth/devices'));
  assert.deepEqual(devices.devices.find(d => d.deviceId === writer.deviceId)?.writerEpoch, writer.writerEpoch);
  assert.equal(devices.devices.find(d => d.deviceId === writer.deviceId)?.revokedAt, null);
  assert.deepEqual(await checked(agent('status')), { bookCount: 0, highlightCount: 0, lastSyncedEntry: null });
});

test('v1.1: Kindle importer deduplicates repeated source data, preserves same text at different locations and protects edits', async () => {
  const base = { bookSourceKey: 'volume-1', rawTitle: '侧载原名', author: '作者', text: '同一句',
    note: '初始笔记', locationType: 'location', highlightedAt: '2026-12-08T11:00:00+08:00' };
  const items = Array.from({ length: 10 }, (_, i) => ({ ...base, location: String(i + 1), sourceRecordKey: 'line-' + i }));
  const batch: KindleImportRequest = { batchId: 'k1', sourceOrigin: 'kindle_clippings', lastSyncedEntry: 'line-9', items };
  const imported = await checked<KindleImportResponse>(agent('import', 'POST', batch));
  assert.equal(imported.inserted, 10);
  assert.equal(imported.highlightCount, 10);
  assert.deepEqual(await checked(agent('import', 'POST', batch)), { ...imported, replayed: true });
  assert.equal((await checked<{code:string}>(agent('import', 'POST', { ...batch, lastSyncedEntry: 'different' }), 409)).code, 'OP_PAYLOAD_MISMATCH');
  const books = await checked<ReviewPage<KindleBook>>(user('/v1/kindle/books'));
  bookId = books.items[0].bookId;
  await checked(user('/v1/kindle/books/' + bookId, 'PATCH', { displayTitle: '我改的新名', baseRev: books.items[0].rev }));
  const highlights = await checked<ReviewPage<KindleHighlight>>(user('/v1/kindle/highlights?bookId=' + bookId + '&q=同一句'));
  const first = highlights.items[0];
  assert.equal(highlights.items.length, 10);
  assert.equal(new Set(highlights.items.map(row => row.highlightId)).size, 10);
  await checked(user('/v1/kindle/highlights/' + first.highlightId, 'PATCH', { note: '', reviewStatus: 'favorite', baseRev: first.rev }));
  const revised = await checked<KindleImportResponse>(agent('import', 'POST', { ...batch, batchId: 'k2',
    items: items.map(i => ({ ...i, rawTitle: '用户书名不可覆盖', note: '源笔记不应覆盖空白' })) }));
  assert.equal(revised.inserted, 0);
  assert.equal(revised.updated, 0);
  assert.equal((await checked<ReviewPage<KindleBook>>(user('/v1/kindle/books'))).items[0].displayTitle, '我改的新名');
  const afterEdit = (await checked<ReviewPage<KindleHighlight>>(user('/v1/kindle/highlights?status=favorite'))).items[0];
  assert.equal(afterEdit.highlightId, first.highlightId);
  assert.equal(afterEdit.note, '');
  assert.equal(afterEdit.noteEdited, true);
  assert.equal(afterEdit.reviewCount, 0);

  const withoutLocation = { ...base, location: null, locationType: null, text: '无位置信息' };
  const noLocation = await checked<KindleImportResponse>(agent('import','POST',{ ...batch, batchId: 'k3', items: [
    { ...withoutLocation, sourceRecordKey: 'no-location-1' }, { ...withoutLocation, sourceRecordKey: 'no-location-2' }
  ] }));
  assert.equal(noLocation.inserted, 2);
  assert.equal(noLocation.highlightCount, 12);
});

test('v1.1: daily batches are stable and disjoint, actions and custom conversion are idempotent, backups paginate', async () => {
  const route = '/v1/review/daily';
  const [one, same] = await Promise.all([checked<DailyReviewResponse>(user(route + '?size=5')), checked<DailyReviewResponse>(user(route + '?size=5'))]);
  assert.deepEqual(same, one);
  assert.ok(one.items.some(item => item.itemId === annotationId && item.docTitle === '原刊标题'));
  const target = one.items.find(item => item.itemType === 'kindle')!;
  assert.equal(target.bookTitle, '我改的新名');
  const act = { opId: ulid(), localDate: one.localDate, batchNo: one.batchNo, itemType: target.itemType,
    itemId: target.itemId, expectedRev: target.rev, action: 'keep' };
  const acted = await checked<DailyReviewResponse>(user(route + '/action', 'POST', act));
  assert.equal(acted.items.find(item => item.itemId === target.itemId)?.status, 'done');
  assert.deepEqual(await checked(user(route + '/action', 'POST', act)), acted);
  assert.equal((await user(route + '/action', 'POST', { ...act, opId: ulid() })).status, 409);

  const create = { opId: ulid(), sourceType: 'kindle', sourceId: target.itemId, back: '用户正解' };
  const card = await checked<{cardId:string;rev:number}>(user('/v1/review/flashcards/custom', 'POST', create));
  const again = await checked<{cardId:string}>(user('/v1/review/flashcards/custom', 'POST', { ...create, opId: ulid() }));
  assert.equal(again.cardId, card.cardId);
  const path = '/v1/review/flashcards/custom/' + card.cardId;
  const edited = await checked<{cardId:string;rev:number}>(user(path, 'PATCH', { opId: ulid(), baseRev: card.rev, back: '修订答案' }));
  assert.equal(edited.rev, 2);
  assert.equal((await checked<DailyReviewResponse>(user(route))).items.find(item => item.itemId === target.itemId)?.customCardId, card.cardId);

  const next = { opId: ulid(), localDate: one.localDate, expectedBatchNo: one.batchNo, size: 5 };
  const two = await checked<DailyReviewResponse>(user(route + '/next-batch', 'POST', next));
  assert.equal(two.batchNo, one.batchNo + 1);
  assert.equal(two.items.length, 5);
  assert.equal(two.items.some(item => one.items.some(old => old.itemId === item.itemId)), false);
  assert.equal((await user(route + '/next-batch', 'POST', { ...next, opId: ulid() })).status, 409);

  const exportPath = '/v1/review/export?entity=highlights&limit=3';
  const backup = await user(exportPath);
  assert.equal(backup.headers.get('Cache-Control'), 'private, no-store');
  const exported = await backup.json() as ReviewExportResponse;
  assert.equal(exported.items.length, 3);
  assert.ok(exported.items.every(item => !('sourceUrl' in item)));
  const bookBackup = await checked<ReviewExportResponse>(user('/v1/review/export?entity=books'));
  assert.ok(bookBackup.items.length > 0 && bookBackup.items.every(item => !('sourceOrigin' in item)));
  assert.ok(exported.nextCursor);
  const secondPage = await checked<ReviewExportResponse>(user(exportPath + '&cursor=' + exported.nextCursor));
  assert.equal(secondPage.items.length, 3);
  assert.ok(secondPage.items.every(x => !exported.items.some(row => ('highlightId' in x) && ('highlightId' in row) && row.highlightId === x.highlightId)));
  await checked(user(path, 'DELETE', { opId: ulid(), baseRev: 2 }));
  assert.equal((await user(exportPath + '&cursor=' + exported.nextCursor)).status, 409);
  const legacy = await checked<Record<string,unknown>>(user('/v1/me/export'));
  assert.deepEqual(Object.keys(legacy).sort(), ['annotations','headSeq','readState','storageEpoch']);
  await checked(user('/v1/auth/devices/' + kindleDevice, 'DELETE'));
  assert.equal((await agent('status')).status, 403);
  assert.equal((await agent('import','POST',{ batchId:'denied', sourceOrigin:'kindle_clippings',items:[] })).status, 400);
  const valid = { batchId:'denied', sourceOrigin:'kindle_clippings',items:[{
    bookSourceKey:'x',rawTitle:'title',text:'private',location:'1',sourceRecordKey:'1'
  }] };
  assert.equal((await agent('import','POST',valid)).status, 403);
});

test('v1.1: workerd imports 10,243 synthetic Kindle highlights in bounded batches', { timeout: 120_000 }, async () => {
  const device = await pair('agent_kindle');
  // Reuse this active device after the earlier review test revokes the first pairing.
  kindleAgent = device.token;
  const before = (await checked<{highlightCount:number}>(agent('status','GET',undefined,device.token))).highlightCount;
  let last!: KindleImportRequest;
  for (let offset = 0; offset < 10243; offset += 100) {
    const n = Math.min(100, 10243 - offset);
    last = { sourceOrigin: 'kindle_clippings', batchId: 'volume-load-' + offset,
      items: Array.from({ length: n }, (_, j) => {
        const i = offset + j;
        return { bookSourceKey: 'load-book-' + (i % 198), rawTitle: '合成书籍 ' + (i % 198), author: '验收作者',
          text: 'Only generated fixture content. '.repeat(7) + i, note: '', location: String(i),
          locationType: 'location', highlightedAt: null, sourceRecordKey: 'fixture-' + i };
      })
    };
    const receipt = await checked<KindleImportResponse>(agent('import', 'POST', last, device.token));
    assert.equal(receipt.inserted, n);
  }
  const replay = await checked<KindleImportResponse>(agent('import', 'POST', last, device.token));
  assert.equal(replay.replayed, true);
  assert.equal(replay.highlightCount, before + 10243);
  const page = await checked<ReviewPage<KindleHighlight>>(user('/v1/kindle/highlights?limit=20'));
  assert.equal(page.items.length, 20);
  assert.ok(page.nextCursor);
  assert.equal((await checked<DailyReviewResponse>(user('/v1/review/daily'))).items.length, 5);
});

const webUrls = [
  'https://example.org/simp-read/2026-12-08?token='.padEnd(1024, 'a'),
  'http://example.net/web-clip/chapter—2/1,234?keep=full－width#original'
];

function excerpt(key: string, location: string, locationType = 'url'): KindleImportRequest['items'][number] {
  return { bookSourceKey: key, rawTitle: key, author: '验收作者', text: '摘录 ' + key, note: '',
    location, locationType, highlightedAt: null, sourceRecordKey: key + '-highlight' };
}

test('v1.1: web and Readest imports preserve URL bytes and deduplicate batch and incremental replays', async () => {
  const submit = (batch: KindleImportRequest) => checked<KindleImportResponse>(agent('import', 'POST', batch));
  const batches: KindleImportRequest[] = [
    { batchId: 'web-clips', sourceOrigin: 'web_clipping',
      items: [excerpt('SimpRead', webUrls[0]), excerpt('Web Clipper', '  ' + webUrls[1] + '  ', 'URL')] },
    { batchId: 'readest-clips', sourceOrigin: 'readest_import', items: [
      excerpt('Readest A', '1,234 — 1,237', 'location'), excerpt('Readest B', '8', 'page')
    ] }
  ];
  for (const batch of batches) {
    const first = await submit(batch);
    assert.equal(first.inserted, 2);
    assert.deepEqual(await submit(batch), { ...first, replayed: true });
    const incremental = await submit({ ...batch, batchId: batch.batchId + '-incremental' });
    assert.equal(incremental.inserted, 0);
    assert.equal(incremental.updated, 0);
    assert.equal(incremental.highlightCount, first.highlightCount);
  }
  const web = await checked<ReviewPage<KindleHighlight>>(user('/v1/kindle/highlights?sourceOrigin=web_clipping'));
  assert.deepEqual(web.items.map(item => item.location).sort(), [...webUrls].sort());
  assert.ok(web.items.every(item => item.locationType === 'url' && item.sourceUrl === item.location));
  const readest = await checked<ReviewPage<KindleHighlight>>(user('/v1/kindle/highlights?sourceOrigin=readest_import'));
  assert.deepEqual(readest.items.map(item => item.location).sort(), ['1234-1237', '8']);
  assert.ok(readest.items.every(item => item.sourceUrl === null));
  const oversized = { ...batches[0], batchId: 'too-long-url', items: [
    excerpt('Oversized', 'https://example.org/' + '文'.repeat(340))
  ] };
  assert.equal((await agent('import', 'POST', oversized)).status, 400);
});

test('v1.1: library source filters paginate both books and highlights without gaps or repeats', async () => {
  for (const source of ['web_clipping', 'readest_import'] as const) {
    const booksPath = '/v1/kindle/books?sourceOrigin=' + source;
    const highlightsPath = '/v1/kindle/highlights?sourceOrigin=' + source;
    const books = await checked<ReviewPage<KindleBook>>(user(booksPath));
    const highlights = await checked<ReviewPage<KindleHighlight>>(user(highlightsPath));
    assert.equal(books.items.length, 2);
    assert.equal(highlights.items.length, 2);
    assert.ok(books.items.every(item => item.sourceOrigin === source));
    assert.ok(highlights.items.every(item => item.sourceOrigin === source));

    const bookFirst = await checked<ReviewPage<KindleBook>>(user(booksPath + '&limit=1'));
    assert.equal(bookFirst.nextCursor, books.items[0].bookId);
    const bookLast = await checked<ReviewPage<KindleBook>>(user(booksPath + '&limit=1&cursor=' + bookFirst.nextCursor));
    assert.deepEqual([...bookFirst.items, ...bookLast.items], books.items);
    assert.equal(bookLast.nextCursor, null);

    const highlightFirst = await checked<ReviewPage<KindleHighlight>>(user(highlightsPath + '&limit=1'));
    assert.equal(highlightFirst.nextCursor, highlights.items[0].highlightId);
    const highlightLast = await checked<ReviewPage<KindleHighlight>>(user(highlightsPath + '&limit=1&cursor=' + highlightFirst.nextCursor));
    assert.deepEqual([...highlightFirst.items, ...highlightLast.items], highlights.items);
    assert.equal(highlightLast.nextCursor, null);

    const [highlight] = highlights.items;
    const combined = highlightsPath + '&status=active&bookId=' + highlight.bookId + '&q=' + encodeURIComponent(highlight.text);
    assert.deepEqual(await checked(user(combined)), { items: [highlight], nextCursor: null });
    assert.deepEqual(await checked(user('/v1/kindle/highlights?sourceOrigin=kindle_clippings&bookId=' + highlight.bookId)),
      { items: [], nextCursor: null });
  }
  for (const entity of ['books', 'highlights']) {
    const invalid = await checked<ErrorResponse>(user('/v1/kindle/' + entity + '?sourceOrigin=unknown'), 400);
    assert.equal(invalid.code, 'INVALID_REQUEST');
  }
});

test('v1.1: daily review reserves web slots in a large book library and refills without same-day repeats', async () => {
  await checked(agent('import', 'POST', { batchId: 'ineligible-web-clips', sourceOrigin: 'web_clipping', items: [
    excerpt('Cooled web', 'https://example.org/cooled'), excerpt('Discarded web', 'https://example.org/discarded')
  ] }));
  const webPath = '/v1/kindle/highlights?sourceOrigin=web_clipping';
  const web = await checked<ReviewPage<KindleHighlight>>(user(webPath));
  assert.equal(web.items.length, 4);
  for (const [title, reviewStatus] of [['Cooled web', 'less'], ['Discarded web', 'discarded']]) {
    const clip = web.items.find(item => item.text === '摘录 ' + title)!;
    await checked(user('/v1/kindle/highlights/' + clip.highlightId, 'PATCH', { reviewStatus, baseRev: clip.rev }));
  }
  const extraAnnotationId = ulid();
  const op = await checked<{results: Array<{status: string}>}>(user('/v1/me/ops', 'POST', { ops: [{ opId: ulid(), payload: {
    type: 'annotation.upsert', id: extraAnnotationId, docId: alertDocId, kind: 'doc_note', anchor: null,
    noteText: '第二条回顾批注', baseRev: 0
  } }] }));
  assert.equal(op.results[0].status, 'applied');
  // Start the first batch with this fixture after the legacy batch and volume tests have finished.
  const day = shanghaiDate(Date.now());
  await storage.exec('DELETE FROM daily_review_members WHERE local_date=?', day);
  await storage.exec('DELETE FROM daily_review_sets WHERE local_date=?', day);

  const path = '/v1/review/daily';
  const first = await checked<DailyReviewResponse>(user(path));
  assert.equal(first.batchNo, 1);
  assert.equal(first.items.length, 8);
  assert.deepEqual(await checked(user(path)), first);
  const webItems = first.items.filter(item => item.sourceOrigin === 'web_clipping');
  assert.deepEqual(webItems.map(item => item.sourceUrl).sort(), [...webUrls].sort());
  assert.ok(webItems.every(item => item.itemType === 'kindle'));
  assert.equal(first.items.filter(item => item.itemType === 'kindle' &&
    (item.sourceOrigin === 'kindle_clippings' || item.sourceOrigin === 'readest_import') && item.sourceUrl === null).length, 4);
  const annotations = first.items.filter(item => item.itemType === 'annotation');
  assert.deepEqual(annotations.map(item => item.itemId).sort(), [annotationId, extraAnnotationId].sort());
  assert.ok(annotations.every(item => item.sourceOrigin === null && item.sourceUrl === null));

  const second = await checked<DailyReviewResponse>(user(path + '/next-batch', 'POST', {
    opId: ulid(), localDate: first.localDate, expectedBatchNo: first.batchNo
  }));
  assert.equal(second.batchNo, 2);
  assert.equal(second.items.length, 8);
  assert.ok(second.items.every(item => item.itemType === 'kindle' && item.sourceOrigin !== 'web_clipping'));
  assert.ok(second.items.every(item => !first.items.some(previous => previous.itemId === item.itemId)));
});

test('v1.1: library and daily review expose only safe HTTP(S) source URLs', async () => {
  const invalidUrls = ['javascript:alert(1)', 'data:text/plain,clip', 'https://exa\tmple.org/clip'];
  const items = invalidUrls.map((url, i) => excerpt('Unsafe URL ' + i, url));
  await checked(agent('import', 'POST', { batchId: 'unsafe-web-clips', sourceOrigin: 'web_clipping', items }));
  const library = await checked<ReviewPage<KindleHighlight>>(user('/v1/kindle/highlights?sourceOrigin=web_clipping&q=Unsafe'));
  assert.deepEqual(library.items.map(item => item.location).sort(), [...invalidUrls].sort());
  assert.ok(library.items.every(item => item.sourceUrl === null));

  const path = '/v1/review/daily';
  const previous = await checked<DailyReviewResponse>(user(path));
  const batch = await checked<DailyReviewResponse>(user(path + '/next-batch', 'POST', {
    opId: ulid(), localDate: previous.localDate, expectedBatchNo: previous.batchNo, size: 12
  }));
  const web = batch.items.filter(item => item.sourceOrigin === 'web_clipping');
  assert.deepEqual(web.map(item => item.itemId).sort(), library.items.map(item => item.highlightId).sort());
  assert.ok(web.every(item => item.sourceUrl === null));
});

test('v1.1: Obsidian private flashcards import preserves SM-2 state across edits/resurrection and enforces scope', async () => {
  const payload: ObsidianFlashcardImportRequest = {
    batchId: 'obs-batch-1',
    items: [
      { sourceKey: 'obs_key_1', deck: '角色设计', lang: 'zh-CN', front: '什么是一级剪影？', back: '角色轮廓的整体大块面识别度', extra: '来自《构图笔记》' },
      { sourceKey: 'obs_key_2', deck: '日语私有', lang: 'ja-JP', front: '陰影（いんえい）', back: '阴影、明暗对比', extra: null }
    ]
  };
  assert.equal((await user('/v1/agent/kindle/flashcards/import', 'POST', payload)).status, 403);
  assert.equal((await agent('flashcards/import', 'POST', payload, w1)).status, 403);

  const first = await checked<ObsidianFlashcardImportResponse>(agent('flashcards/import', 'POST', payload));
  assert.deepEqual(first, { batchId: 'obs-batch-1', inserted: 2, updated: 0, deleted: 0, replayed: false, totalObsidianCards: 2 });

  const replayed = await checked<ObsidianFlashcardImportResponse>(agent('flashcards/import', 'POST', payload));
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.inserted, 2);

  // Raise dailyNewLimit to 50 (and verify up to 100 is accepted, 101 rejected)
  assert.equal((await user('/v1/review/settings', 'PATCH', { dailyNewLimit: 101 })).status, 400);
  await checked(user('/v1/review/settings', 'PATCH', { dailyNewLimit: 50 }));

  const q1 = await checked<FlashcardQueueResponse>(user('/v1/review/flashcards/queue?deck=' + encodeURIComponent('角色设计')));
  assert.equal(q1.dailyNewLimit, 50);
  assert.equal(q1.items.length, 1);
  assert.equal(q1.items[0].sourceType, 'obsidian');
  const originalCardId = q1.items[0].cardId;

  // Rate the card to establish SM-2 state
  const rated = await checked<FlashcardRateResponse>(user('/v1/review/flashcards/rate', 'POST', {
    opId: ulid(), cardId: originalCardId, cardRev: q1.items[0].cardRev, baseSrsRev: 0, rating: 3
  }));
  assert.equal(rated.srsState.reps, 1);

  // Edit the card in Obsidian — must update in place keeping cardId & SM-2 history
  const edited = await checked<ObsidianFlashcardImportResponse>(agent('flashcards/import', 'POST', {
    batchId: 'obs-batch-2',
    items: [
      { sourceKey: 'obs_key_1', deck: '角色设计', lang: 'zh-CN', front: '什么是一级剪影？', back: '大块面轮廓识别度（修订版）', extra: '来自《构图笔记》' },
      { sourceKey: 'obs_key_2', deck: '日语私有', lang: 'ja-JP', front: '陰影（いんえい）', back: '阴影、明暗对比', extra: null }
    ]
  }));
  assert.deepEqual(edited, { batchId: 'obs-batch-2', inserted: 0, updated: 1, deleted: 0, replayed: false, totalObsidianCards: 2 });
  const rowAfterEdit = (await storage.exec<{ card_id: string; back: string; rev: number }>(
    "SELECT card_id,back,rev FROM custom_cards WHERE source_type='obsidian' AND source_id='obs_key_1'"))[0];
  assert.equal(rowAfterEdit.card_id, originalCardId);
  assert.equal(rowAfterEdit.back, '大块面轮廓识别度（修订版）');
  assert.equal(rowAfterEdit.rev, 2);

  // Soft delete and resurrect preserving cardId
  const del = await checked<ObsidianFlashcardImportResponse>(agent('flashcards/import', 'POST', {
    batchId: 'obs-batch-3',
    items: [{ sourceKey: 'obs_key_1', deck: '', lang: 'zh-CN', front: '', back: '', extra: null, deleted: true }]
  }));
  assert.deepEqual(del, { batchId: 'obs-batch-3', inserted: 0, updated: 0, deleted: 1, replayed: false, totalObsidianCards: 1 });

  const res = await checked<ObsidianFlashcardImportResponse>(agent('flashcards/import', 'POST', {
    batchId: 'obs-batch-4',
    items: [{ sourceKey: 'obs_key_1', deck: '角色设计', lang: 'zh-CN', front: '什么是一级剪影？', back: '复活后的答案', extra: null }]
  }));
  assert.deepEqual(res, { batchId: 'obs-batch-4', inserted: 1, updated: 0, deleted: 0, replayed: false, totalObsidianCards: 2 });
  const rowAfterRes = (await storage.exec<{ card_id: string; deleted_at: string | null }>(
    "SELECT card_id,deleted_at FROM custom_cards WHERE source_type='obsidian' AND source_id='obs_key_1'"))[0];
  assert.equal(rowAfterRes.card_id, originalCardId);
  assert.equal(rowAfterRes.deleted_at, null);
});
