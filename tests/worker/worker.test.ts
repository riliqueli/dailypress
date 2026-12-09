import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { migrationStatements } from './migrations.ts';
import { build } from 'esbuild';
import type { Miniflare as Runtime } from 'miniflare';
import type { AnnotationRecord, DigestDetail, DocumentDetail, EditionsResponse, FlashcardQueueResponse, OpsBatchResponse, WritebackLeaseResponse } from '@daily-reader/contract';
import { applyManagedPatch, formatManagedLine, sha256Hex, WRITEBACK_INTENT_DIVERGED, WRITEBACK_INTENT_NOT_APPLIED } from '@daily-reader/contract';
import { base64url, cutoffFor, encoder, hmac, iso, shanghaiDate, signToken, ulid } from '../../apps/worker/src/core.ts';

const origin = 'https://daily-reader.local';
const bootstrapSecret = 'local-test-bootstrap-only-not-a-secret-0000';
const hmacSecret = 'local-test-hmac-only-not-a-secret-0000000000';
const hookSecret = 'local-test-webhook-only';
const seedKey = 'local-seed-key';
let workerBundle: string;
let testVapidPublic: string;
let browserDevice: string;
let sentPush = 0;
let runtime: Runtime;
let db: D1Database;
let session: string;
let docId: string;
let doc: DocumentDetail;
let agent: string;
let writerEpoch: number;
let mailCount = 0;
const projectName = '艺术指导日报/01-日报/2026-12-07 原刊.md';
const primaryMarkdown = '# 正刊标题\n\n剪影图 WACC。\n\n[[样例卡#第一段|示例]] 又见 [[样例卡#第二段]]。';
const pairs = ['艺术指导日报/Gemini_深度研读与补充/01-Claude日报深研/2026-12-07 深研.md',
  '# 深研\n\n[[2026-12-07 原刊]]'];
const files = [
  [projectName, primaryMarkdown], pairs, ['艺术指导日报/02-文章精读/样例卡.md', '# 样例卡\n\n剪，影图。']
];

const bind = (path: string, method = 'GET', value?: unknown, options: { cookie?: string; bearer?: string; origin?: string; more?: Record<string,string> } = {}) =>
  runtime.dispatchFetch(origin + path, {
    method, headers: { Origin: options.origin ?? origin, ...(value === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.cookie ? { Cookie: options.cookie } : {}), ...(options.bearer ? { Authorization: 'Bearer ' + options.bearer } : {}),
      ...options.more },
    body: value === undefined ? undefined : JSON.stringify(value)
  });
const authed = (path: string, method = 'GET', value?: unknown) => bind(path, method, value, { cookie: session });
const agentCall = (path: string, value: unknown) => bind(path, 'POST', value, { bearer: agent });
const anon = (type = 'doc_note') => ({ type: 'annotation.upsert', id: ulid(), docId, kind: type, anchor: null, noteText: '测试批注', baseRev: 0 });
async function runOps(ops: unknown[]) {
  const response = await authed('/v1/me/ops', 'POST', { ops });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as OpsBatchResponse;
}
async function callInternal(data: unknown) {
  const namespace = await runtime.getDurableObjectNamespace('READER') as unknown as DurableObjectNamespace;
  return namespace.get(namespace.idFromName('reader-account-v1')).fetch('https://reader.internal/account', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
}
async function pair(scope: 'user_session' | 'agent_writeback') {
  const start = await bind('/v1/auth/device-code/start', 'POST', { scope, deviceName: 'Workerd tester' });
  assert.equal(start.status, 200, await start.clone().text());
  const { code, pollToken, pollSecret } = await start.json() as { code: string; pollToken: string; pollSecret: string };
  const wrong = await authed('/v1/auth/device-code/approve', 'POST', { code, scope: scope === 'user_session' ? 'agent_writeback' : 'user_session' });
  assert.equal(wrong.status, 400);
  const approval = await authed('/v1/auth/device-code/approve', 'POST', { code, scope });
  assert.equal(approval.status, 200, await approval.clone().text());
  const received = await bind('/v1/auth/device-code/poll', 'POST', { pollToken, pollSecret });
  assert.equal(received.status, 200, await received.clone().text());
  const again = await bind('/v1/auth/device-code/poll', 'POST', { pollToken, pollSecret });
  assert.equal(again.status, 401);
  return await received.json() as { token: string; writerEpoch: number; deviceId: string };
}

before(async () => {
  const { Miniflare, createFetchMock, Response: LocalResponse } = await import('miniflare');
  const fetchMock = createFetchMock();
  fetchMock.disableNetConnect();
  fetchMock.get('https://api.resend.com').intercept({ path: '/emails', method: 'POST' }).reply(() => {
    mailCount++;
    return { statusCode: 200, data: JSON.stringify({ id: 'test-mail-' + mailCount }) };
  }).persist();
  const result = await build({ entryPoints: ['apps/worker/src/index.ts'], absWorkingDir: process.cwd(), bundle: true,
    write: false, format: 'esm', platform: 'browser', external: ['cloudflare:workers'] });
  workerBundle = result.outputFiles[0].text;
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const vapidPublic = base64url(new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey)));
  testVapidPublic = vapidPublic;
  const vapidPrivate = JSON.stringify(await crypto.subtle.exportKey('jwk', vapid.privateKey));
  fetchMock.get('https://fcm.googleapis.com').intercept({ path: '/fcm/send/local-test', method: 'POST' }).reply(() => {
    sentPush++;
    return { statusCode: 201, data: '' };
  }).persist();
  runtime = new Miniflare({
    name: 'reader-tests', unsafeInspectDurableObjects: true,
    modules: [{ type: 'ESModule', path: 'daily-reader-bundle.mjs', contents: workerBundle }],
    compatibilityDate: '2026-07-30',
    durableObjects: { READER: { className: 'ReaderAccountDO', useSQLite: true } },
    d1Databases: { DB: 'local-daily-reader-test' },
    serviceBindings: { ASSETS: (request: { method: string }) => new LocalResponse(request.method === 'HEAD' ? null : '<h1>DailyPress</h1>', {
      headers: { 'Content-Type': 'text/html', ETag: '"asset-test"' }
    }) },
    bindings: { APP_ORIGIN: origin, ADMIN_BOOTSTRAP_SECRET: bootstrapSecret, SESSION_HMAC_SECRET: hmacSecret,
      REPO_ID: 'owner/vault', GITHUB_REPOSITORY_ID: '42', GITHUB_WEBHOOK_SECRET: hookSecret,
      GMAIL_TO: 'test@gmail.com', MAIL_FROM: 'no-reply@example.invalid', RESEND_API_KEY: 'local-mock-only',
      LOCAL_SEED_KEY: seedKey, CONSUMER_FILTER_VERIFIED: 'true', WRITEBACK_ENABLED: 'true',
      VAPID_PUBLIC_KEY: vapidPublic, VAPID_PRIVATE_JWK: vapidPrivate, VAPID_SUBJECT: 'mailto:tests@example.invalid' },
    fetchMock
  });
  db = await runtime.getD1Database('DB') as unknown as D1Database;
  await db.batch((await migrationStatements()).map(sql => db.prepare(sql)));
  const response = await bind('/v1/auth/bootstrap', 'POST', { bootstrapSecret, deviceName: 'Browser' });
  assert.equal(response.status, 200, await response.clone().text());
  session = response.headers.get('Set-Cookie')!.split(';')[0];
  browserDevice = (await response.json() as { deviceId: string }).deviceId;
  const seed = await runtime.dispatchFetch('http://localhost/v1/_local/seed', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Daily-Reader-Seed-Key': seedKey },
    body: JSON.stringify({ files: files.map(([path, bytes]) => ({ path, bytes: base64url(encoder.encode(bytes)) })), finish: true }) });
  assert.equal(seed.status, 200, await seed.clone().text());
  const list = await authed('/v1/editions?from=2026-12-07&to=2026-12-07');
  assert.equal(list.status, 200, await list.clone().text());
  const index = await list.json() as EditionsResponse;
  docId = index.editions[0].columns.art.claudeGroup.primaries[0].docId;
  doc = await (await authed('/v1/docs/' + docId)).json() as DocumentDetail;
});
after(async () => { if (runtime) await runtime.dispose(); });


test('M3 health exposes public VAPID key and static assets carry the requested policy', async () => {
  const health = await bind('/v1/health');
  const data = await health.json() as { vapidPublicKey: string };
  assert.equal(data.vapidPublicKey, testVapidPublic);
  assert.ok(!('VAPID_PRIVATE_JWK' in data));
  for (const path of ['/', '/digest/example', '/assets/main.js', '/sw.js']) {
    const response = await bind(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Security-Policy'),
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(response.headers.get('ETag'), '"asset-test"');
    assert.equal(await response.text(), '<h1>DailyPress</h1>');
  }
});

test('M3 remote seed enforces the dedicated key and publishes only a complete pinned snapshot', async () => {
  const { Miniflare, createFetchMock } = await import('miniflare');
  const mock = createFetchMock();
  mock.disableNetConnect();
  const remoteKey = 'local-only-test-remote-seed-key-00000000';
  const commit = 'b'.repeat(40);
  const expectedCount = 130;
  const options = {
    modules: [{ type: 'ESModule' as const, path: 'daily-reader-remote-seed-bundle.mjs', contents: workerBundle }],
    compatibilityDate: '2026-07-30',
    durableObjects: { READER: { className: 'ReaderAccountDO', useSQLite: true } },
    d1Databases: { DB: 'm3-remote-seed-test' },
    fetchMock: mock,
    bindings: { APP_ORIGIN: origin, REPO_ID: 'owner/vault', LOCAL_SEED_KEY: seedKey, REMOTE_SEED_KEY: remoteKey }
  };
  const instance = new Miniflare(options);
  try {
    let d1 = await instance.getD1Database('DB') as unknown as D1Database;
    const sql = await migrationStatements();
    await d1.batch(sql.map(statement => d1.prepare(statement)));
    const seed = (files: Array<{ path: string; bytes: string }>, finish: boolean, key = remoteKey,
      sourceCommit = commit, target = origin) =>
      instance.dispatchFetch(target + '/v1/_remote/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Daily-Reader-Remote-Seed-Key': key },
        body: JSON.stringify({ files, finish, sourceCommit, expectedCount })
      });
    const health = await instance.dispatchFetch(origin + '/v1/health');
    assert.equal((await health.json() as { vapidPublicKey: string | null }).vapidPublicKey, null);
    const files = Array.from({ length: expectedCount }, (_, i) => ({
      path: '艺术指导日报/01-日报/2026-12-07 ' + i + '.md',
      bytes: base64url(encoder.encode(i === 0 ? '# Large\n\n' + '测试段落\n'.repeat(24000) : '# Test\n\n示例。'))
    }));
    assert.equal((await seed([], false, seedKey)).status, 403);
    assert.equal((await seed([], false, remoteKey, commit, 'http://localhost')).status, 403);
    assert.equal((await seed([], false, remoteKey, commit, 'https://other.example')).status, 403);
    await instance.setOptions({ ...options, bindings: { ...options.bindings, GITHUB_PAT: 'mock-only' } });
    assert.equal((await seed([], false)).status, 403);
    await instance.setOptions(options);
    d1 = await instance.getD1Database('DB') as unknown as D1Database;
    assert.equal((await seed(files.slice(0, 1), false)).status, 200);
    assert.equal((await seed(files.slice(0, 1), false)).status, 200);
    assert.equal((await seed([], true)).status, 409);
    assert.equal((await seed([], false, remoteKey, 'c'.repeat(40))).status, 409);
    assert.equal(await d1.prepare("SELECT value FROM projection_meta WHERE key='full_manifest_verified'").first('value'), '0');
    for (let offset = 1; offset < files.length; offset += 10) {
      const written = await seed(files.slice(offset, offset + 10), false);
      assert.equal(written.status, 200, await written.clone().text());
    }
    const firstFinalize = await seed([], true);
    const partial = await firstFinalize.json() as { ready: boolean; finalizing: boolean };
    assert.equal(firstFinalize.status, 200, JSON.stringify(partial));
    assert.equal(partial.finalizing, true);
    assert.equal(await d1.prepare("SELECT value FROM projection_meta WHERE key='full_manifest_verified'").first('value'), '0');
    const finalized = await seed([], true);
    assert.deepEqual(await finalized.json(), { seeded: 0, total: expectedCount, ready: true, finalizing: false });
    assert.equal(await d1.prepare("SELECT value FROM projection_meta WHERE key='completed_commit_sha'").first('value'), commit);
    assert.equal(await d1.prepare('SELECT COUNT(*) AS n FROM publish_events').first('n'), 0);
    assert.ok(Number(await d1.prepare('SELECT COUNT(*) AS n FROM doc_fts_chunks').first('n')) > expectedCount);
    await instance.setOptions({
      ...options, bindings: { ...options.bindings, GITHUB_PAT: 'mock-only', REMOTE_SEED_ENABLED: 'true' }
    });
    assert.equal((await seed([], true)).status, 200);
    await instance.setOptions({ ...options, bindings: { ...options.bindings, REMOTE_SEED_KEY: '' } });
    assert.equal((await seed([], false)).status, 403);
  } finally {
    await instance.dispose();
  }
});

test('TC-01/04/30: real D1 migration, paired edition and protected article contract', async () => {
  assert.equal(doc.repoPath, projectName);
  assert.equal(doc.links.length, 2);
  assert.deepEqual(doc.links.map(link => link.heading), ['第一段', '第二段']);
  assert.equal(doc.pairedDeepReadings[0].pairOfDocId, docId);
  const denied = await bind('/v1/docs/' + docId);
  assert.equal(denied.status, 401);
  const res = await authed('/v1/docs/' + docId);
  const etag = res.headers.get('ETag')!;
  const unchanged = await bind('/v1/docs/' + docId, 'GET', undefined, { cookie: session, more: { 'If-None-Match': etag } });
  assert.equal(unchanged.status, 304);
});

test('TC-05: workerd webhook signed raw body, wrong HMAC, replay and wrong repository', async () => {
  const body = { ref: 'refs/heads/main', repository: { id: 42, full_name: 'owner/vault' } };
  const send = async (data: unknown, sign: boolean) => bind('/v1/webhooks/github', 'POST', data, { more: {
    'X-GitHub-Event': 'push', 'X-GitHub-Delivery': 'a0011223-1234-4567-8901-ff0000000011',
    'X-Hub-Signature-256': sign ? 'sha256=' + Buffer.from(await hmac(hookSecret, encoder.encode(JSON.stringify(data)))).toString('hex') : 'wrong'
  } });
  assert.equal((await send(body, false)).status, 401);
  assert.deepEqual(await (await send(body, true)).json(), { accepted: true });
  assert.deepEqual(await (await send(body, true)).json(), { accepted: false });
  assert.deepEqual(await (await send({ ...body, repository: { ...body.repository, id: 99 } }, true)).json(), { ignored: true });
});

test('TC-09–14: workerd/D1 Chinese search, phrase boundary, Latin AND and UTF-16 ranges', async () => {
  for (const q of ['剪影图', '剪影图 WACC', 'ＷＡＣＣ', '剪']) {
    const res = await authed('/v1/search?q=' + encodeURIComponent(q));
    assert.equal(res.status, 200, await res.clone().text());
    const result = await res.json() as { hits: Array<{ docId: string; snippet: string; matchRanges: number[][] }> };
    assert.ok(result.hits.some(row => row.docId === docId));
    if (q.length > 1) assert.equal(result.hits.length, 1);
    assert.ok(result.hits[0].matchRanges.length > 0);
    for (const [start, end] of result.hits[0].matchRanges) assert.ok(start >= 0 && end <= result.hits[0].snippet.length && start < end);
  }
});
 
test('TC-15–19: SQLite DO idempotent receipts, optimistic conflict and sync cursor', async () => {
  const payload = anon();
  const key = ulid();
  const issued = await runOps([{ opId: key, payload }]);
  assert.equal(issued.results[0].status, 'applied');
  const retry = await runOps([{ opId: key, payload }]);
  assert.equal(retry.results[0].status, 'replayed');
  assert.equal(retry.headSeq, issued.headSeq);
  const varied = await runOps([{ opId: key, payload: { ...payload, noteText: 'changed' } }]);
  assert.deepEqual(varied.results[0], { opId: key, status: 'rejected', code: 'OP_PAYLOAD_MISMATCH', message: 'Operation already used with different payload' });
  const conflict = await runOps([{ opId: ulid(), payload }]);
  assert.equal(conflict.results[0].status, 'conflict');
  const sync = await authed('/v1/me/sync?since=' + (issued.headSeq - 1));
  const change = await sync.json() as { changes: Array<{payload: AnnotationRecord}> };
  assert.equal(change.changes[0].payload.rev, 1);
  assert.equal((await authed('/v1/me/sync?since=999999')).status, 409);
  assert.equal((await authed('/v1/me/sync?epoch=99')).status, 409);
  const old = await runOps([{ opId: ulid(Date.now() - 31 * 86_400_000), payload: { ...payload, id: ulid() } }]);
  assert.equal(old.results[0].status, 'rejected');
  const position = await runOps([{ opId: ulid(), payload: { type: 'position.set', docId, paragraphIndex: 2, contentRev: doc.contentRev, baseRev: 0 } }]);
  assert.equal(position.results[0].status, 'applied');
  const stale = await runOps([{ opId: ulid(), payload: { type: 'position.set', docId, paragraphIndex: 3, contentRev: doc.contentRev, baseRev: 0 } }]);
  assert.equal(stale.results[0].status, 'conflict');
});

test('TC-25: agent pairs, enforces scope, leases by file, verifies bytes and recognizes same ACK', async () => {
  const paired = await pair('agent_writeback');
  agent = paired.token; writerEpoch = paired.writerEpoch;
  const unauthorized = await bind('/v1/me/sync', 'GET', undefined, { bearer: agent });
  assert.equal(unauthorized.status, 403);
  const blockedBrowser = await authed('/v1/agent/outbox/lease', 'POST', { writerEpoch, maxJobs: 1 });
  assert.equal(blockedBrowser.status, 403);
  const leased = await agentCall('/v1/agent/outbox/lease', { writerEpoch, maxJobs: 10 });
  const batch = await leased.json() as WritebackLeaseResponse;
  assert.equal(leased.status, 200, JSON.stringify(batch));
  assert.equal(batch.jobs.length, 1);
  const job = batch.jobs[0];
  const duplicate = await agentCall('/v1/agent/outbox/lease', { writerEpoch, maxJobs: 10 });
  assert.equal((await duplicate.json() as WritebackLeaseResponse).jobs.length, 0);
  const patch = await applyManagedPatch(encoder.encode(primaryMarkdown), { type: 'insert', id: job.annotationId, desiredLineText: job.desiredLineText! });
  assert.ok(patch.ok);
  const preview = { targetRev: job.targetRev, leaseToken: job.leaseToken, writerEpoch, jobId: job.jobId, outcome: 'applied_local',
    localLineByteHash: await sha256Hex(patch.appliedLineBytes!), localLineContentHash: job.desiredContentHash,
    localFileSha256: await sha256Hex(patch.nextBytes), blockEol: patch.blockEol, eofFlag: patch.eofFlag };
  assert.equal((await agentCall('/v1/agent/outbox/ack', { ...preview, localLineContentHash: '0'.repeat(64) })).status, 400);
  const done = await agentCall('/v1/agent/outbox/ack', preview);
  assert.equal(done.status, 200, await done.clone().text());
  assert.deepEqual(await done.json(), { jobId: job.jobId, accepted: true, replayed: false, status: 'applied_local' });
  const repeat = await agentCall('/v1/agent/outbox/ack', preview);
  assert.deepEqual(await repeat.json(), { jobId: job.jobId, accepted: true, replayed: true, status: 'applied_local' });
});

test('TC-25: conflict resolution checks the observed revision and byte hash before retrying', async () => {
  const input = anon();
  await runOps([{ opId: ulid(), payload: input }]);
  const result = await agentCall('/v1/agent/outbox/lease', { writerEpoch, maxJobs: 1 });
  const job = (await result.json() as WritebackLeaseResponse).jobs[0];
  assert.equal(job.annotationId, input.id);
  const touched = job.desiredLineText!.replace('测试批注', '本机手改');
  const evidence = await sha256Hex(touched + '\n');
  const conflict = await agentCall('/v1/agent/outbox/ack', {
    writerEpoch, leaseToken: job.leaseToken, jobId: job.jobId, targetRev: job.targetRev, outcome: 'conflict',
    conflictLocalLine: touched, observedLocalLineByteHash: evidence, localFileSha256: 'a'.repeat(64),
    errorCode: 'MANAGED_LINE_MODIFIED_LOCALLY'
  });
  assert.equal(conflict.status, 200);
  const exportState = (await (await authed('/v1/me/export')).json()) as {
    annotations: Array<AnnotationRecord & { writeback: AnnotationRecord['writeback'] & { conflictVersion: number } }>
  };
  const summary = exportState.annotations.find(record => record.id === input.id)!.writeback;
  assert.equal(summary.conflictVersion, 1);
  assert.equal(summary.localLineByteHash, evidence);
  const resolution = { type: 'writeback.resolve_conflict', annotationId: input.id, jobId: job.jobId,
    baseRev: 1, conflictVersion: 1, localLinePresence: 'present',
    observedLocalLineByteHash: evidence, resolution: 'keep_app' };
  const stale = await runOps([{ opId: ulid(), payload: { ...resolution, conflictVersion: 2 } }]);
  assert.equal(stale.results[0].status, 'conflict');
  const accepted = await runOps([{ opId: ulid(), payload: resolution }]);
  assert.equal(accepted.results[0].status, 'applied');
  const retried = await agentCall('/v1/agent/outbox/lease', { writerEpoch, maxJobs: 1 });
  const changedJob = (await retried.json() as WritebackLeaseResponse).jobs[0];
  assert.equal(changedJob.jobId, job.jobId);
  assert.equal(changedJob.opType, 'update');
  assert.equal(changedJob.expectedContentHash, await sha256Hex(touched));
});

test('TC-25: keep_app uses the tombstone revision and observed bytes; abort cancels successors', async () => {
  const storage = await runtime.unsafeGetDurableObjectStorage('reader-tests', 'ReaderAccountDO', { name: 'reader-account-v1' });
  const other = await db.prepare('SELECT doc_id FROM documents WHERE repo_path=?').bind(files[2][0]).first<string>('doc_id');
  assert.ok(other);
  for (const resolution of ['keep_app', 'abort_writeback'] as const) {
    const input: Omit<ReturnType<typeof anon>, 'docId'> & { docId: string } = { ...anon(), docId: other };
    const submit = async (payload: unknown) => (await runOps([{ opId: ulid(), payload }])).results[0];
    assert.equal((await submit(input)).status, 'applied');
    const leased = await agentCall('/v1/agent/outbox/lease', { writerEpoch, maxJobs: 1 });
    const old = (await leased.json() as WritebackLeaseResponse).jobs[0];
    assert.equal(old.annotationId, input.id);
    assert.equal((await submit({ ...input, noteText: '尚未写入的新版', baseRev: 1 })).status, 'applied');
    assert.equal((await submit({ type: 'annotation.delete', id: input.id, docId: other, baseRev: 2 })).status, 'applied');
    const diskLine = old.desiredLineText!.replace('测试批注', '本地手改');
    const observedLocalLineByteHash = await sha256Hex(diskLine + '\n');
    const receipt = await agentCall('/v1/agent/outbox/ack', {
      writerEpoch, leaseToken: old.leaseToken, jobId: old.jobId, targetRev: 1, outcome: 'conflict',
      conflictLocalLine: diskLine, observedLocalLineByteHash, localFileSha256: 'a'.repeat(64),
      errorCode: 'MANAGED_LINE_MODIFIED_LOCALLY'
    });
    assert.equal(receipt.status, 200, await receipt.clone().text());

    if (resolution === 'abort_writeback') {
      // Exercise successors beyond the usual prior_conflict_requires_review reason.
      await storage.exec("UPDATE writeback_jobs SET status='retryable',blocked_reason='CONCURRENT_DISK_CHANGE' WHERE annotation_id=? AND target_rev=2", input.id);
    }
    const request = { type: 'writeback.resolve_conflict', annotationId: input.id, jobId: old.jobId,
      baseRev: 3, conflictVersion: 1, localLinePresence: 'present', observedLocalLineByteHash, resolution };
    assert.equal((await submit({ ...request, baseRev: 2 })).status, 'conflict');
    assert.equal((await submit(request)).status, 'applied');
    assert.equal((await submit({ ...input, baseRev: 3 })).status, 'conflict');
    const jobs = await storage.exec<{ target_rev: number; status: string }>(
      'SELECT target_rev,status FROM writeback_jobs WHERE annotation_id=? ORDER BY target_rev', input.id);
    assert.deepEqual(jobs.map(job => job.status), ['superseded', 'superseded', resolution === 'keep_app' ? 'pending' : 'superseded']);
    const next = await agentCall('/v1/agent/outbox/lease', { writerEpoch, maxJobs: 1 });
    const batch = (await next.json() as WritebackLeaseResponse).jobs;
    if (resolution === 'abort_writeback') {
      assert.deepEqual(batch, []);
    } else {
      const deletion = batch[0];
      assert.equal(deletion.annotationId, input.id);
      assert.equal(deletion.targetRev, 3);
      assert.equal(deletion.opType, 'delete');
      assert.equal(deletion.expectedContentHash, await sha256Hex(diskLine));
      assert.equal(deletion.desiredLineText, null);
      const done = await agentCall('/v1/agent/outbox/ack', {
        writerEpoch, leaseToken: deletion.leaseToken, jobId: deletion.jobId, targetRev: 3, outcome: 'applied_local',
        localLineByteHash: null, localLineContentHash: null, localFileSha256: 'a'.repeat(64), blockEol: null, eofFlag: null
      });
      assert.equal(done.status, 200, await done.clone().text());
    }
  }
});

test('TC-25: an expired W1 attempt can safely return or block using its journal evidence', async () => {
  const storage = await runtime.unsafeGetDurableObjectStorage('reader-tests', 'ReaderAccountDO', { name: 'reader-account-v1' });
  const other = await db.prepare('SELECT doc_id FROM documents WHERE repo_path=?').bind(files[2][0]).first<string>('doc_id');
  const input = { ...anon(), docId: other };
  assert.equal((await runOps([{ opId: ulid(), payload: input }])).results[0].status, 'applied');
  const claim = async () => (await (await agentCall('/v1/agent/outbox/lease', { writerEpoch, maxJobs: 1 })).json() as WritebackLeaseResponse).jobs;
  const job = (await claim())[0];
  assert.equal(job.annotationId, input.id);
  await storage.exec('UPDATE writeback_jobs SET lease_expires_at=0 WHERE job_id=?', job.jobId);
  assert.deepEqual(await claim(), []);
  const ack = { writerEpoch, jobId: job.jobId, targetRev: job.targetRev, leaseToken: job.leaseToken,
    outcome: 'retryable', errorCode: WRITEBACK_INTENT_NOT_APPLIED };
  const wrong = await agentCall('/v1/agent/outbox/ack', { ...ack, errorCode: 'FILE_OPEN_IN_EDITOR' });
  assert.equal(wrong.status, 409);
  const settled = await agentCall('/v1/agent/outbox/ack', ack);
  assert.equal(settled.status, 200, await settled.clone().text());
  assert.equal((await settled.json() as {status: string}).status, 'retryable');
  assert.equal((await (await agentCall('/v1/agent/outbox/ack', ack)).json() as {replayed: boolean}).replayed, true);
  await storage.exec('UPDATE writeback_jobs SET next_retry_at=0 WHERE job_id=?', job.jobId);
  const next = (await claim())[0];
  assert.equal(next.jobId, job.jobId);
  assert.notEqual(next.leaseToken, job.leaseToken);
  await storage.exec('UPDATE writeback_jobs SET lease_expires_at=0 WHERE job_id=?', job.jobId);
  assert.deepEqual(await claim(), []);
  const blocked = await agentCall('/v1/agent/outbox/ack', { ...ack, leaseToken: next.leaseToken,
    outcome: 'blocked', errorCode: WRITEBACK_INTENT_DIVERGED });
  assert.equal(blocked.status, 200, await blocked.clone().text());
  assert.equal((await blocked.json() as {status: string}).status, 'blocked');
});

test('TC-26–28: 18:30 cutoff, deduplicated snapshot and 18:45 Gmail, then suppress on open', async () => {
  // Simulated scheduled ticks hit the real DO and D1. Outbound email is a Miniflare mock.
  const day = shanghaiDate(Date.now() + 86_400_000);
  const firstCutoff = cutoffFor(day);
  const seed = db.prepare("INSERT INTO publish_events(projection_epoch,doc_id,column_key,source,doc_kind,issue_date,commit_sha,published_at) VALUES (1,?,'art','claude','issue','2026-12-07',?,?)");
  await seed.bind(docId, 'a'.repeat(40), iso(firstCutoff - 1000)).run();
  const nextDoc = await db.prepare("SELECT doc_id FROM documents WHERE doc_kind='deep_claude'").first<{doc_id:string}>();
  await seed.bind(nextDoc!.doc_id, 'a'.repeat(40), iso(firstCutoff + 2000)).run();
  assert.equal((await callInternal({ action: 'tick', time: firstCutoff })).status, 200);
  assert.equal((await callInternal({ action: 'tick', time: firstCutoff })).status, 200);
  assert.equal(mailCount, 0);
  assert.equal((await callInternal({ action: 'tick', time: firstCutoff + 900_000 })).status, 200);
  assert.equal(mailCount, 1);
  assert.equal((await callInternal({ action: 'tick', time: firstCutoff + 900_000 })).status, 200);
  assert.equal(mailCount, 1);
  const followUp = firstCutoff + 86_400_000;
  const next = await callInternal({ action: 'tick', time: followUp });
  assert.equal(next.status, 200);
  const { slot } = await next.json() as { slot: { digest_id: string } };
  const digest = await (await authed('/v1/digests/' + slot.digest_id)).json() as DigestDetail;
  assert.equal(digest.items.length, 1);
  assert.equal(digest.items[0].docId, nextDoc!.doc_id);
  assert.equal((await authed('/v1/push/open', 'POST', { digestId: digest.digestId })).status, 200);
  assert.equal((await callInternal({ action: 'tick', time: followUp + 900_000 })).status, 200);
  assert.equal(mailCount, 1);
  const empty = await callInternal({ action: 'tick', time: followUp + 86_400_000 });
  assert.equal((await empty.json() as {slot:{state:string}}).slot.state, 'empty');
  assert.equal((await authed('/v1/digests/' + ulid())).status, 404);
  const exportState = await authed('/v1/me/export');
  assert.equal(exportState.status, 200);
  assert.match(await exportState.text(), /annotations/);
});

test('TC-28–30: private ICS issuance and CSRF plus limited-scope credential rejection', async () => {
  const crossSite = await bind('/v1/me/ops', 'POST', { ops: [] }, { cookie: session, origin: 'https://elsewhere.invalid' });
  assert.equal(crossSite.status, 403);
  const issue = await authed('/v1/calendar/token', 'POST');
  assert.equal(issue.status, 200);
  const { token } = await issue.json() as { token: string };
  const ics = await bind('/v1/calendar/' + token + '.ics');
  assert.equal(ics.status, 200);
  assert.match(await ics.text(), /DTSTART:20261207T103000Z/);
  const ticket = await signToken(hmacSecret, { scope: 'push_ack_ticket', digestId: ulid(), subId: ulid(), deviceId: ulid(),
    gen: 1, exp: Date.now() + 60000 });
  assert.equal((await bind('/v1/me/sync', 'GET', undefined, { bearer: ticket })).status, 403);
  await authed('/v1/calendar/token', 'POST');
  assert.equal((await bind('/v1/calendar/' + token + '.ics')).status, 401);
});

test('TC-27–28: workerd sends Web Push and suppresses Gmail with bound display receipt', async () => {
  const pairKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const p256dh = base64url(new Uint8Array(await crypto.subtle.exportKey('raw', pairKeys.publicKey)));
  const subscription = await authed('/v1/push/subscribe', 'POST', {
    endpoint: 'https://fcm.googleapis.com/fcm/send/local-test', keys: { p256dh, auth: base64url(crypto.getRandomValues(new Uint8Array(16))) }
  });
  assert.equal(subscription.status, 200, await subscription.clone().text());
  const { subId, gen } = await subscription.json() as { subId: string; gen: number };
  const card = await db.prepare("SELECT doc_id FROM documents WHERE doc_kind='card'").first<{doc_id:string}>();
  const cutoff = cutoffFor(shanghaiDate(Date.now() + 4 * 86_400_000));
  const originalMailCount = mailCount;
  await db.prepare("INSERT INTO publish_events(projection_epoch,doc_id,column_key,source,doc_kind,issue_date,commit_sha,published_at) VALUES (1,?,'art','claude','issue','2026-12-07',?,?)")
    .bind(card!.doc_id, 'a'.repeat(40), iso(cutoff - 10)).run();
  const tick = await callInternal({ action: 'tick', time: cutoff });
  const { slot } = await tick.json() as {slot:{digest_id:string}};
  assert.equal(sentPush, 1);
  const ticket = await signToken(hmacSecret, { scope: 'push_ack_ticket', digestId: slot.digest_id,
    subId, gen, deviceId: browserDevice, exp: Date.now() + 60_000 });
  assert.equal((await bind('/v1/push/ack', 'POST', { ackTicket: ticket })).status, 200);
  assert.equal((await bind('/v1/push/ack', 'POST', { ackTicket: ticket })).status, 200);
  assert.equal((await callInternal({ action: 'tick', time: cutoff + 900_000 })).status, 200);
  assert.equal(mailCount, originalMailCount);
});

test('TC-05–08/25: mocked GitHub drives real sync, rename, remote evidence, zero FTS churn and D1 epoch recovery',
  { timeout: 75_000 }, async () => {
    const { Miniflare, createFetchMock } = await import('miniflare');
    const gitOrigin = 'https://api.github.com';
    const repo = '/repos/owner/vault';
    const oldPath = '艺术指导日报/01-日报/2026-12-07 初始.md';
    const newPath = '艺术指导日报/01-日报/2026-12-07 改名.md';
    const latestPath = '新知日报/01-日报/2026-12-08 新到.md';
    const original = encoder.encode('# 初始\n\n原字节');
    const latest = encoder.encode('# 新到\n\n剪影图');
    const studyPath = '学习日报/哲学/卡片/复习样本.md';
    const study = encoder.encode('# 讲义\n\n#flashcards/philosophy\n认知局限::反例');
    const { gitBlobSha } = await import('@daily-reader/parser');
    const originalBlob = await gitBlobSha(original), newestBlob = await gitBlobSha(latest), studyBlob = await gitBlobSha(study);
    const states = ['1', '2', '3', '9'].map(c => c.repeat(40));
    const treeShas = ['4', '5', '6', 'a'].map(c => c.repeat(40));
    const subTree = '7'.repeat(40);
    let advance = 0;
    let updatedBlob = '';
    let updatedBytes = original;
    let checkedUpdatedBlob = 0;
    const mock = createFetchMock();
    mock.disableNetConnect();
    const server = mock.get(gitOrigin);
    const response = (value: object) => ({ statusCode: 200, data: JSON.stringify(value) });
    server.intercept({ path: repo + '/git/ref/heads/main' }).reply(() =>
      response({ ref: 'refs/heads/main', object: { sha: states[advance] } })).persist();
    for (let i = 0; i < states.length; i++) {
      server.intercept({ path: repo + '/git/commits/' + states[i] }).reply(200, { tree: { sha: treeShas[i] } }).persist();
    }
    const node = (path: string, sha: string) => ({ path, sha, type: 'blob', mode: '100644' });
    server.intercept({ path: repo + '/git/trees/' + treeShas[0] + '?recursive=1' }).reply(200, { truncated: true, tree: [] }).persist();
    server.intercept({ path: repo + '/git/trees/' + treeShas[0] }).reply(200, {
      truncated: false, tree: [{ path: '艺术指导日报', sha: subTree, type: 'tree', mode: '040000' }]
    }).persist();
    const houseTree = '8'.repeat(40);
    server.intercept({ path: repo + '/git/trees/' + subTree }).reply(200, {
      truncated: false, tree: [{ path: '01-日报', sha: houseTree, type: 'tree', mode: '040000' }]
    }).persist();
    server.intercept({ path: repo + '/git/trees/' + houseTree }).reply(200, {
      truncated: false, tree: [node(oldPath.split('/').at(-1)!, originalBlob)]
    }).persist();
    for (const [i, path] of [[1, oldPath], [2, oldPath], [3, newPath]] as const) {
      server.intercept({ path: repo + '/git/trees/' + treeShas[i] + '?recursive=1' }).reply(() =>
        response({ tree: [node(path, updatedBlob), node(latestPath, newestBlob), node(studyPath, studyBlob),
          { ...node('艺术指导日报/05-播客/文字稿/超大.md', 'b'.repeat(40)), size: 600_000 }] })).persist();
    }
    const blob = (bytes: Uint8Array, sha: string) => ({
      sha, encoding: 'base64', size: bytes.byteLength, content: Buffer.from(bytes).toString('base64')
    });
    server.intercept({ path: repo + '/git/blobs/' + originalBlob }).reply(200, blob(original, originalBlob)).persist();
    server.intercept({ path: repo + '/git/blobs/' + newestBlob }).reply(200, blob(latest, newestBlob)).persist();
    server.intercept({ path: repo + '/git/blobs/' + studyBlob }).reply(200, blob(study, studyBlob)).persist();
    server.intercept({ path: new RegExp(repo + '/git/blobs/[0-9a-f]{40}$') }).reply(() => {
      checkedUpdatedBlob++;
      return response(blob(updatedBytes, updatedBlob));
    }).persist();
    const instance = new Miniflare({
      modules: [{ type: 'ESModule', path: 'daily-reader-sync-bundle.mjs', contents: workerBundle }],
      compatibilityDate: '2026-07-30', durableObjects: { READER: { className: 'ReaderAccountDO', useSQLite: true } },
      d1Databases: { DB: 'local-sync-db' }, fetchMock: mock,
      bindings: { APP_ORIGIN: origin, ADMIN_BOOTSTRAP_SECRET: bootstrapSecret, SESSION_HMAC_SECRET: hmacSecret,
        REPO_ID: 'owner/vault', GITHUB_REPOSITORY_ID: '42', GITHUB_WEBHOOK_SECRET: hookSecret,
        GITHUB_PAT: 'mock-only', WRITEBACK_ENABLED: 'true', CONSUMER_FILTER_VERIFIED: 'true' }
    });
    try {
      const d1 = await instance.getD1Database('DB') as unknown as D1Database;
      const sql = await migrationStatements();
      const migrate = () => d1.batch(sql.map(statement => d1.prepare(statement)));
      await migrate();
      let browser = '';
      const request = (path: string, method = 'GET', data?: unknown, extra: Record<string,string> = {}) =>
        instance.dispatchFetch(origin + path, { method, headers: {
          Origin: origin, ...(browser ? { Cookie: browser } : {}), ...(data ? {'Content-Type':'application/json'} : {}), ...extra
        }, body: data ? JSON.stringify(data) : undefined });
      const boot = await request('/v1/auth/bootstrap', 'POST', { bootstrapSecret, deviceName: 'Sync test' });
      assert.equal(boot.status, 200);
      browser = boot.headers.get('Set-Cookie')!.split(';')[0];
      let delivery = 0;
      const wake = async () => {
        const data = { ref: 'refs/heads/main', after: states[0], repository: { id: 42, full_name: 'owner/vault' } };
        const signature = 'sha256=' + Buffer.from(await hmac(hookSecret, encoder.encode(JSON.stringify(data)))).toString('hex');
        const res = await request('/v1/webhooks/github', 'POST', data, {
          'X-Hub-Signature-256': signature, 'X-GitHub-Event': 'push',
          'X-GitHub-Delivery': 'a0011223-1234-4567-8901-ff00000000' + String(++delivery).padStart(2, '0')
        });
        assert.equal(res.status, 202, await res.clone().text());
      };
      const waitFor = async (commit: string, epoch?: number) => {
        const deadline = Date.now() + 13_000;
        while (Date.now() < deadline) {
          const rows = await d1.prepare('SELECT key,value FROM projection_meta').all<{key:string;value:string}>();
          const meta = Object.fromEntries(rows.results.map(row => [row.key, row.value]));
          if (meta.completed_commit_sha === commit && meta.full_manifest_verified === '1' &&
              (epoch === undefined || Number(meta.projection_epoch) === epoch)) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.fail('Sync projection did not finish expected head');
      };
      await wake();
      await waitFor(states[0]);
      const initial = (await d1.prepare('SELECT doc_id FROM documents WHERE repo_path=?').bind(oldPath).first<{doc_id:string}>())!;
      const ftsBefore = await d1.prepare('SELECT fts_rowid FROM doc_fts_chunks WHERE doc_id=?').bind(initial.doc_id).first();
      assert.equal(await d1.prepare('SELECT COUNT(*) AS n FROM publish_events').first('n'), 0);

      const start = await request('/v1/auth/device-code/start', 'POST', { scope: 'agent_writeback', deviceName: 'Sync agent' });
      const { code, pollToken, pollSecret } = await start.json() as {code:string;pollToken:string;pollSecret:string};
      assert.equal((await request('/v1/auth/device-code/approve', 'POST', { code, scope: 'agent_writeback' })).status, 200);
      const poll = await request('/v1/auth/device-code/poll', 'POST', { pollToken, pollSecret });
      const paired = await poll.json() as {token:string;writerEpoch:number};
      const bearer = { Authorization: 'Bearer ' + paired.token };
      const submit = async (payload: object) => {
        const res = await request('/v1/me/ops', 'POST', { ops: [{ opId: ulid(), payload }] });
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal((await res.json() as OpsBatchResponse).results[0].status, 'applied');
      };
      const upsert = (id: string, baseRev: number, noteText: string) =>
        submit({ type: 'annotation.upsert', id, docId: initial.doc_id, kind: 'doc_note', anchor: null, noteText, baseRev });
      const remove = (id: string, baseRev: number) => submit({ type: 'annotation.delete', id, docId: initial.doc_id, baseRev });
      const leaseJob = async (id: string, opType: 'insert' | 'update' | 'delete') => {
        const res = await request('/v1/agent/outbox/lease', 'POST', { writerEpoch: paired.writerEpoch, maxJobs: 1 }, bearer);
        assert.equal(res.status, 200, await res.clone().text());
        const job = (await res.json() as WritebackLeaseResponse).jobs[0];
        assert.equal(job.annotationId, id);
        assert.equal(job.opType, opType);
        return job;
      };
      const apply = async (bytes: Uint8Array, job: WritebackLeaseResponse['jobs'][number]) => {
        const fields = { id: job.annotationId, desiredLineText: job.desiredLineText!, expectedLineContentHash: job.expectedContentHash! };
        const patch = await applyManagedPatch(bytes, { type: job.opType, ...fields });
        assert.ok(patch.ok);
        const ack = { writerEpoch: paired.writerEpoch, leaseToken: job.leaseToken, jobId: job.jobId, targetRev: job.targetRev,
          outcome: 'applied_local', localLineByteHash: patch.appliedLineBytes ? await sha256Hex(patch.appliedLineBytes) : null,
          localLineContentHash: job.desiredContentHash, localFileSha256: await sha256Hex(patch.nextBytes), blockEol: patch.blockEol, eofFlag: patch.eofFlag };
        return { bytes: patch.nextBytes as Uint8Array<ArrayBuffer>, ack };
      };
      const record = async (id: string) => {
        const state = await (await request('/v1/me/export')).json() as { annotations: AnnotationRecord[] };
        return state.annotations.find(row => row.id === id)!;
      };
      const acknowledge = async (ack: object) => {
        const res = await request('/v1/agent/outbox/ack', 'POST', ack, bearer);
        assert.equal(res.status, 200, await res.clone().text());
        return (await res.json() as { status: string }).status;
      };
      const until = async (condition: () => Promise<boolean>, message: string) => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (await condition()) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.fail(message);
      };

      const neverPushed = ulid();
      await upsert(neverPushed, 0, '插入后未推送');
      const inserted = await apply(original, await leaseJob(neverPushed, 'insert'));
      assert.equal(await acknowledge(inserted.ack), 'applied_local');
      await remove(neverPushed, 1);
      const deleted = await apply(inserted.bytes, await leaseJob(neverPushed, 'delete'));
      assert.deepEqual(deleted.bytes, original);
      await wake();
      assert.equal((await record(neverPushed)).writeback.status, 'leased');
      assert.equal(await acknowledge(deleted.ack), 'applied_local');
      await until(async () => (await record(neverPushed)).writeback.status === 'verified_remote', 'Unchanged Git head did not verify local deletion');
      assert.equal((await record(neverPushed)).writeback.remoteCommitSha, states[0]);

      const annotationId = ulid();
      await upsert(annotationId, 0, 'Git 回流');
      const pushed = await apply(original, await leaseJob(annotationId, 'insert'));
      updatedBytes = pushed.bytes;
      updatedBlob = await gitBlobSha(updatedBytes);
      assert.equal(await acknowledge(pushed.ack), 'applied_local');
      advance = 1;
      await wake();
      await waitFor(states[1]);
      assert.deepEqual(await d1.prepare('SELECT fts_rowid FROM doc_fts_chunks WHERE doc_id=?').bind(initial.doc_id).first(), ftsBefore);
      assert.equal(await d1.prepare('SELECT COUNT(*) AS n FROM publish_events').first('n'), 1);
      await until(async () => (await record(annotationId)).writeback.status === 'verified_remote', 'Original Git annotation did not verify');
      const queue = async () => {
        let ready!: FlashcardQueueResponse;
        await until(async () => {
          const answer = await request('/v1/review/flashcards/queue?limit=1');
          if (!answer.ok) {
            assert.equal(answer.status, 503, await answer.clone().text());
            return false;
          }
          ready = await answer.json() as FlashcardQueueResponse;
          return true;
        }, 'Study catalog failed to become ready');
        return ready;
      };
      const initialCard = (await queue()).items[0];
      assert.equal(initialCard.front, '认知局限');
      assert.equal(await d1.prepare("SELECT COUNT(*) AS n FROM documents WHERE repo_path LIKE '%/文字稿/%'").first('n'), 0);

      await upsert(annotationId, 1, '本机编辑后未推送');
      const edited = await apply(updatedBytes, await leaseJob(annotationId, 'update'));
      assert.equal(await acknowledge(edited.ack), 'applied_local');
      await remove(annotationId, 2);
      const removed = await apply(edited.bytes, await leaseJob(annotationId, 'delete'));
      assert.deepEqual(removed.bytes, original);
      const beforeScan = checkedUpdatedBlob;
      assert.equal(await acknowledge(removed.ack), 'applied_local');
      await until(async () => checkedUpdatedBlob > beforeScan, 'Git snapshot holding the original line was not checked');
      assert.equal((await record(annotationId)).writeback.status, 'applied_local');
      updatedBytes = removed.bytes;
      updatedBlob = originalBlob;
      advance = 2;
      await wake();
      await waitFor(states[2]);
      await until(async () => (await record(annotationId)).writeback.status === 'verified_remote', 'Deletion of an unpushed edit did not verify');
      assert.equal((await record(annotationId)).writeback.remoteCommitSha, states[2]);
      assert.deepEqual(await d1.prepare('SELECT fts_rowid FROM doc_fts_chunks WHERE doc_id=?').bind(initial.doc_id).first(), ftsBefore);

      // Simulate loss of this sandbox D1, keeping the real SQLite DO authoritative state.
      await d1.batch(['documents_fts','doc_fts_chunks','doc_links','doc_remote_evidence','publish_events','staged_publish_events','flashcards','flashcard_doc_state','documents','projection_meta']
        .map(table => d1.prepare('DROP TABLE ' + table)));
      await migrate();
      advance = 3;
      await wake();
      await waitFor(states[3], 2);
      const restored = await d1.prepare('SELECT doc_id FROM documents WHERE repo_path=? AND deleted_at IS NULL')
        .bind(newPath).first<{doc_id:string}>();
      assert.equal(restored?.doc_id, initial.doc_id);
      assert.equal(await d1.prepare('SELECT COUNT(*) AS n FROM publish_events WHERE projection_epoch=2').first('n'), 1);
      const rebuiltCard = (await queue()).items[0];
      assert.equal(rebuiltCard.cardId, initialCard.cardId);
      assert.equal(rebuiltCard.cardRev, initialCard.cardRev);
      assert.equal(await d1.prepare('SELECT projection_epoch FROM flashcard_doc_state WHERE doc_id=?').bind(rebuiltCard.docId).first('projection_epoch'), 2);
    } finally { await instance.dispose(); }
  });
