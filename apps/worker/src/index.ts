import { CONTRACT_VERSION, DEVICE_SCOPES, REVIEW_CONTRACT_VERSION, sha256Hex, validateClientOpEnvelope, validateWritebackAck } from '@daily-reader/contract';
import type { ClientOpEnvelope, WritebackAckRequest } from '@daily-reader/contract';
import {
  ApiError, appOrigin, bodyOf, bytesOf, encoder, errorResponse, fromBase64url, hex, hmac, input, int, isPlaceholderSecret, json, parseJson,
  randomToken, readToken, record, remoteSeedAllowed, secret, signToken, text, unconfigured, validId, verifyMac
} from './core.ts';
import type { AckTicket, Claims, Env, PairTicket, Scope } from './core.ts';
import type { InternalCommand, Issued } from './do/ReaderAccountDO.ts';
import { icsFeed } from './push/icsFeed.ts';
import { checkPushEndpoint } from './push/webPush.ts';
import { validWebhookSignature } from './sync/githubSync.ts';
import { docDetail, editions, search } from './readerQueries.ts';
import { hydrateReviewResponse, parseReviewRoute } from './reviewRoutes.ts';
export { ReaderAccountDO } from './do/ReaderAccountDO.ts';

const sessionName = '__Host-dr_session';
const readOnly = new Set(['GET', 'HEAD', 'OPTIONS']);
const pairIpBuckets = new Map<string, { window: number; count: number }>();

function checkPairIpRateLimit(request: Request, now = Date.now()) {
  const ip = request.headers.get('CF-Connecting-IP')?.trim();
  if (!ip) return;
  const windowId = Math.floor(now / 300_000);
  if (pairIpBuckets.size > 1024) {
    for (const [k, v] of pairIpBuckets) if (v.window !== windowId) pairIpBuckets.delete(k);
  }
  const prev = pairIpBuckets.get(ip);
  const count = prev && prev.window === windowId ? prev.count + 1 : 1;
  pairIpBuckets.set(ip, { window: windowId, count });
  if (count > 12) throw new ApiError(429, 'PAIRING_LOCKED', 'Too many pairing requests from this IP');
}
const staticCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

function secureAsset(response: Response) {
  const secured = new Response(response.body, response);
  secured.headers.set('Content-Security-Policy', staticCsp);
  secured.headers.set('X-Content-Type-Options', 'nosniff');
  secured.headers.set('Referrer-Policy', 'no-referrer');
  secured.headers.set('X-Frame-Options', 'DENY');
  return secured;
}
const cookie = (token: string, maxAge: number) =>
  sessionName + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge;

function originGuard(request: Request, env: Env, optional = false) {
  const origin = request.headers.get('Origin');
  if ((!optional || origin !== null) && origin !== appOrigin(env)) throw new ApiError(403, 'CSRF_REJECTED', 'Origin denied');
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') throw new ApiError(403, 'CSRF_REJECTED', 'Cross-site operation denied');
}
function scopeOf(value: unknown): Scope {
  input(DEVICE_SCOPES.some(scope => scope === value), 'Invalid pairing scope');
  return value as Scope;
}
function nameOf(value: unknown) {
  input(text(value, 80) && value.trim().length > 0 && !/[\u0000-\u001f]/.test(value), 'Invalid device name');
  return value.trim();
}
function parameterInt(url: URL, name: string, fallback: number, min: number, max?: number) {
  const raw = url.searchParams.get(name);
  const value = raw === null ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN;
  input(int(value, min, max), 'Invalid ' + name);
  return value;
}
function keyBytes(value: unknown, length: number) {
  if (!text(value, 100)) return false;
  try { const bytes = fromBase64url(value); return bytes.length === length && (length !== 65 || bytes[0] === 4); }
  catch { return false; }
}
function checkOp(raw: unknown): ClientOpEnvelope {
  const checked = validateClientOpEnvelope(raw);
  input(checked.ok, checked.ok ? '' : checked.message);
  const op = checked.value;
  const p = op.payload;
  input(validId(op.opId), 'Invalid operation ID');
  if ('docId' in p) input(validId(p.docId), 'Invalid document ID');
  if ('id' in p) input(validId(p.id), 'Invalid annotation ID');
  input(int(p.baseRev, 0), 'Invalid base revision');
  if (p.type === 'writeback.resolve_conflict') {
    input(validId(p.annotationId) && validId(p.jobId) && int(p.conflictVersion, 1) &&
      (p.localLinePresence === 'missing' ? p.observedLocalLineByteHash === null : hex(p.observedLocalLineByteHash)),
      'Invalid conflict resolution evidence');
  }
  if (p.type === 'annotation.upsert' && p.kind === 'highlight') {
    input(p.anchor.prefix.length <= 256 && p.anchor.suffix.length <= 256 &&
      int(p.anchor.startUtf16, 0, 600_000) && int(p.anchor.endUtf16, 1, 600_000) &&
      p.anchor.endUtf16 - p.anchor.startUtf16 === p.anchor.exact.length, 'Invalid anchor context or offsets');
  }
  return op;
}
function checkAck(raw: Record<string, unknown>): WritebackAckRequest {
  const checked = validateWritebackAck(raw);
  input(checked.ok, checked.ok ? '' : checked.message);
  input(validId(raw.jobId) && int(raw.writerEpoch, 1) && int(raw.targetRev, 1) && text(raw.leaseToken, 128), 'Invalid ACK identifiers');
  if (raw.outcome === 'applied_local') {
    input((raw.localLineByteHash === null || hex(raw.localLineByteHash)) &&
      (raw.localLineContentHash === null || hex(raw.localLineContentHash)) &&
      (raw.blockEol === 'LF' || raw.blockEol === 'CRLF' || raw.blockEol === null) &&
      (raw.eofFlag === 0 || raw.eofFlag === 1 || raw.eofFlag === null), 'Invalid byte evidence');
  } else if (raw.outcome === 'conflict') {
    input(hex(raw.localFileSha256) && text(raw.errorCode, 128) &&
      (raw.conflictLocalLine === null ? raw.observedLocalLineByteHash === null :
        text(raw.conflictLocalLine, 24_000) && hex(raw.observedLocalLineByteHash)), 'Invalid conflict evidence');
  } else input(text(raw.errorCode, 128) && (raw.detail === undefined || text(raw.detail, 1024)), 'Invalid failure evidence');
  return checked.value;
}

function invoke(env: Env, requestId: string, command: InternalCommand) {
  return env.READER.get(env.READER.idFromName('reader-account-v1')).fetch('https://reader.internal/account', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId }, body: JSON.stringify(command)
  });
}
async function credential(request: Request, env: Env, scope: Scope): Promise<Claims> {
  const authorization = request.headers.get('Authorization');
  const session = request.headers.get('Cookie')?.split(';').map(item => item.trim())
    .find(item => item.startsWith(sessionName + '='))?.slice(sessionName.length + 1);
  const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
  const token = scope === 'user_session' ? bearer ?? session : bearer;
  if (!token && scope !== 'user_session' && session) {
    throw new ApiError(403, 'FORBIDDEN_SCOPE', 'This endpoint requires an agent Bearer credential');
  }
  if (!token) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  const claims = await readToken<Claims>(secret(env), token);
  if (!claims) throw new ApiError(401, 'UNAUTHORIZED', 'Expired or invalid credential');
  if (claims.scope !== scope || (scope === 'user_session' ? !!authorization : !authorization)) {
    throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Credential cannot access this endpoint');
  }
  if (!validId(claims.deviceId) || !text(claims.nonce, 128)) throw new ApiError(401, 'UNAUTHORIZED', 'Invalid session');
  if (scope === 'user_session' && !readOnly.has(request.method)) originGuard(request, env);
  return claims;
}

async function issuedResponse(env: Env, result: Response) {
  if (!result.ok) return result;
  const issued = await result.json() as Issued | null;
  if (!issued) return json({ status: 'pending' });
  const token = await signToken(secret(env), issued.claims);
  const publicInfo = { status: 'approved', deviceId: issued.claims.deviceId, scope: issued.claims.scope,
    writerEpoch: issued.writerEpoch, expiresAt: new Date(issued.claims.exp).toISOString() };
  if (issued.claims.scope === 'agent_writeback' || issued.claims.scope === 'agent_kindle') return json({ ...publicInfo, token });
  return json(publicInfo, 200, { 'Set-Cookie': cookie(token, Math.floor((issued.claims.exp - Date.now()) / 1000)) });
}

async function checkSecret(candidate: string, expected: string, domain: string) {
  return verifyMac(domain, encoder.encode(expected), await hmac(domain, encoder.encode(candidate)));
}

async function router(request: Request, env: Env, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname, method = request.method;
  const call = (command: InternalCommand) => invoke(env, requestId, command);
  if (!path.startsWith('/v1/')) {
    return secureAsset(env.ASSETS ? await env.ASSETS.fetch(request) : new Response('DailyPress', { status: 404 }));
  }

  if (method === 'GET' && path === '/v1/health') {
    return json({ ok: true, contractVersion: CONTRACT_VERSION, reviewContractVersion: REVIEW_CONTRACT_VERSION, vapidPublicKey: env.VAPID_PUBLIC_KEY ?? null });
  }
  if (method === 'POST' && (path === '/v1/_local/seed' || path === '/v1/_remote/seed')) {
    const remote = path === '/v1/_remote/seed';
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.protocol === 'http:';
    const key = request.headers.get(remote ? 'X-Daily-Reader-Remote-Seed-Key' : 'X-Daily-Reader-Seed-Key');
    const configured = remote ? env.REMOTE_SEED_KEY : env.LOCAL_SEED_KEY;
    const allowed = remote ? remoteSeedAllowed(env) && url.protocol === 'https:' && url.origin === env.APP_ORIGIN : loopback;
    if (!allowed || !configured || !text(key, 256) ||
        !await verifyMac(configured, encoder.encode(path), await hmac(key, encoder.encode(path)))) {
      throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Seed route disabled');
    }
    const data = await bodyOf(request, 1_500_000);
    input(Array.isArray(data.files) && data.files.length <= 12 && (data.finish === undefined || typeof data.finish === 'boolean'), 'Invalid seed batch');
    const files = data.files.map(value => {
      const file = record(value);
      input(text(file.path, 512) && typeof file.bytes === 'string' && file.bytes.length <= 682_667 && /^[A-Za-z0-9_-]*$/.test(file.bytes), 'Invalid seed file');
      return { path: file.path, bytes: file.bytes };
    });
    const sourceCommit = data.sourceCommit;
    const expectedCount = data.expectedCount;
    if (remote) input(hex(sourceCommit, 40) && int(expectedCount, 1, 15_000), 'Expected a pinned Git snapshot and file count');
    return call({ action: 'seed', files, finish: data.finish === true, remote,
      sourceCommit: remote ? sourceCommit as string : undefined, expectedCount: remote ? expectedCount as number : undefined });
  }
  if (method === 'POST' && path === '/v1/webhooks/github') {
    if (!env.GITHUB_WEBHOOK_SECRET || isPlaceholderSecret(env.GITHUB_WEBHOOK_SECRET) || !env.GITHUB_REPOSITORY_ID) unconfigured();
    const data = await bytesOf(request, 2_000_000);
    if (!await validWebhookSignature(env.GITHUB_WEBHOOK_SECRET, data, request.headers.get('X-Hub-Signature-256') ?? '')) {
      throw new ApiError(401, 'UNAUTHORIZED', 'GitHub signature invalid');
    }
    if (request.headers.get('X-GitHub-Event') !== 'push') return json({ ignored: true }, 202);
    const value = record(parseJson(data));
    const repo = record(value.repository);
    if (value.ref !== 'refs/heads/main' || repo.full_name !== env.REPO_ID || String(repo.id) !== env.GITHUB_REPOSITORY_ID || value.deleted === true) {
      return json({ ignored: true }, 202);
    }
    const delivery = request.headers.get('X-GitHub-Delivery');
    input(delivery && /^[0-9a-f-]{36}$/i.test(delivery), 'Invalid delivery ID');
    return call({ action: 'webhook', delivery: delivery.toLowerCase() });
  }
  if (method === 'POST' && path === '/v1/auth/bootstrap') {
    originGuard(request, env);
    const body = await bodyOf(request, 4096);
    input(text(body.bootstrapSecret, 1024), 'Invalid bootstrap request');
    if (!env.ADMIN_BOOTSTRAP_SECRET || env.ADMIN_BOOTSTRAP_SECRET.length < 32 || isPlaceholderSecret(env.ADMIN_BOOTSTRAP_SECRET)) unconfigured();
    if (!await checkSecret(body.bootstrapSecret, env.ADMIN_BOOTSTRAP_SECRET, secret(env))) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Invalid bootstrap request');
    }
    return issuedResponse(env, await call({
      action: 'bootstrap',
      name: nameOf(body.deviceName),
      hash: await sha256Hex(env.ADMIN_BOOTSTRAP_SECRET),
      recover: body.recover === true,
    }));
  }
  if (method === 'POST' && path === '/v1/auth/device-code/start') {
    checkPairIpRateLimit(request);
    const body = await bodyOf(request, 4096);
    const scope = scopeOf(body.scope);
    originGuard(request, env, scope !== 'user_session');
    const rand = new Uint32Array(1);
    do { crypto.getRandomValues(rand); } while (rand[0] >= 4_294_000_000);
    const code = String(rand[0] % 1_000_000).padStart(6, '0');
    const pollSecret = randomToken();
    const result = await call({ action: 'pair.start', name: nameOf(body.deviceName), scope,
      codeHash: await sha256Hex(secret(env) + ':pair:' + code), pollHash: await sha256Hex(pollSecret) });
    if (!result.ok) return result;
    const { pairId, expiresAt } = await result.json() as { pairId: string; expiresAt: number };
    const pollToken = await signToken(secret(env), { scope: 'pair_poll', pairId, exp: expiresAt });
    return json({ code, pollToken, pollSecret, expiresAt: new Date(expiresAt).toISOString() });
  }
  if (method === 'POST' && path === '/v1/auth/device-code/poll') {
    originGuard(request, env, true);
    const body = await bodyOf(request, 4096);
    input(text(body.pollToken, 2048) && text(body.pollSecret, 100), 'Invalid poll fields');
    const ticket = await readToken<PairTicket>(secret(env), body.pollToken);
    if (ticket && ticket.scope !== 'pair_poll') throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Pairing scope required');
    if (!ticket || !validId(ticket.pairId)) throw new ApiError(401, 'UNAUTHORIZED', 'Pairing expired');
    return issuedResponse(env, await call({ action: 'pair.poll', pairId: ticket.pairId, pollHash: await sha256Hex(body.pollSecret) }));
  }
  if (method === 'POST' && path === '/v1/push/ack') {
    originGuard(request, env);
    const data = await bodyOf(request, 4096);
    input(text(data.ackTicket, 2048), 'Invalid push ticket');
    const ticket = await readToken<AckTicket>(secret(env), data.ackTicket);
    if (ticket && ticket.scope !== 'push_ack_ticket') throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Push ticket required');
    if (!ticket || !validId(ticket.digestId) || !validId(ticket.deviceId) || !validId(ticket.subId) || !int(ticket.gen, 1)) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Push ticket expired or invalid');
    }
    return call({ action: 'push.ack', ticket });
  }
  if (method === 'GET' && /^\/v1\/calendar\/[A-Za-z0-9_-]{43}\.ics$/.test(path)) {
    const token = path.slice('/v1/calendar/'.length, -4);
    const response = await call({ action: 'calendar.verify', hash: await sha256Hex(token) });
    if (!response.ok) return response;
    if (!(await response.json() as { valid: boolean }).valid) throw new ApiError(401, 'UNAUTHORIZED', 'Calendar token invalid');
    return icsFeed(request, appOrigin(env));
  }

  if (path.startsWith('/v1/agent/outbox/')) {
    const claim = await credential(request, env, 'agent_writeback');
    if (method === 'POST' && path === '/v1/agent/outbox/lease') {
      const b = await bodyOf(request, 4096);
      input(int(b.writerEpoch, 1) && int(b.maxJobs, 1, 10), 'Invalid lease request');
      return call({ action: 'lease', claim, writerEpoch: b.writerEpoch, maxJobs: b.maxJobs });
    }
    if (method === 'POST' && path === '/v1/agent/outbox/ack') {
      return call({ action: 'ack', claim, ack: checkAck(await bodyOf(request, 64_000)) });
    }
    throw new ApiError(404, 'DOC_NOT_FOUND', 'Unknown route');
  }

  if (path.startsWith('/v1/agent/kindle/')) {
    originGuard(request, env, true);
    const claim = await credential(request, env, 'agent_kindle');
    return call({ action: 'review', claim, command: await parseReviewRoute(request, url) });
  }

  const claim = await credential(request, env, 'user_session');
  if (path.startsWith('/v1/review/') || path.startsWith('/v1/kindle/')) {
    const command = await parseReviewRoute(request, url);
    return hydrateReviewResponse(env.DB, command, await call({ action: 'review', claim, command }));
  }
  if (method === 'POST' && path === '/v1/auth/device-code/approve') {
    const b = await bodyOf(request, 4096);
    input(typeof b.code === 'string' && /^\d{6}$/.test(b.code), 'Invalid pairing code');
    return call({ action: 'pair.approve', claim, scope: scopeOf(b.scope), codeHash: await sha256Hex(secret(env) + ':pair:' + b.code) });
  }
  if (method === 'GET' && path === '/v1/auth/devices') return call({ action: 'devices', claim });
  if (method === 'POST' && path === '/v1/auth/logout') {
    const res = await call({ action: 'logout', claim });
    return res.ok ? json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) }) : res;
  }
  if (method === 'DELETE' && path.startsWith('/v1/auth/devices/')) {
    const id = path.split('/').at(-1);
    input(validId(id), 'Invalid device ID');
    return call({ action: 'revoke', claim, id });
  }
  if (method === 'GET' && path === '/v1/me/sync') {
    return call({ action: 'sync', claim, since: parameterInt(url, 'since', 0, 0), limit: parameterInt(url, 'limit', 100, 1, 200),
      epoch: url.searchParams.has('epoch') ? parameterInt(url, 'epoch', 1, 1) : undefined });
  }
  if (method === 'POST' && path === '/v1/me/ops') {
    const b = await bodyOf(request, 400_000);
    input(Array.isArray(b.ops) && b.ops.length > 0, 'Expected nonempty ops array');
    if (b.ops.length > 50) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Maximum 50 operations');
    return call({ action: 'ops', claim, ops: b.ops.map(checkOp) });
  }
  if (method === 'GET' && path === '/v1/me/export') return call({ action: 'export', claim });
  if (method === 'POST' && path === '/v1/calendar/token') return call({ action: 'calendar.rotate', claim });
  if (method === 'POST' && path === '/v1/push/subscribe') {
    const sub = await bodyOf(request, 4096);
    const keys = record(sub.keys ?? sub);
    input(text(sub.endpoint, 2048) && checkPushEndpoint(sub.endpoint) &&
      keyBytes(keys.p256dh, 65) && keyBytes(keys.auth, 16), 'Invalid push subscription');
    try { await crypto.subtle.importKey('raw', fromBase64url(keys.p256dh as string) as BufferSource,
      { name: 'ECDH', namedCurve: 'P-256' }, false, []); }
    catch { throw new ApiError(400, 'INVALID_REQUEST', 'Invalid push key'); }
    return call({ action: 'push.subscribe', claim, subscription: { endpoint: sub.endpoint,
      p256dh: keys.p256dh as string, auth: keys.auth as string } });
  }
  if (method === 'DELETE' && path.startsWith('/v1/push/subscribe/')) {
    const id = path.split('/').at(-1);
    input(validId(id), 'Invalid subscription ID');
    return call({ action: 'push.unsubscribe', claim, id });
  }
  if (method === 'POST' && path === '/v1/push/open') {
    const sub = await bodyOf(request, 4096);
    input(validId(sub.digestId), 'Invalid digest ID');
    return call({ action: 'push.open', claim, id: sub.digestId });
  }
  if (method === 'GET' && path.startsWith('/v1/digests/')) {
    const id = path.split('/').at(-1);
    input(validId(id), 'Invalid digest ID');
    return call({ action: 'digest', claim, id });
  }
  if (method === 'GET') {
    const auth = await call({ action: 'authorize', claim });
    if (!auth.ok) return auth;
    if (path === '/v1/editions') return json(await editions(env.DB, url));
    if (path === '/v1/search') return json(await search(env, url, Date.now()));
    if (path.startsWith('/v1/docs/')) {
      const id = path.split('/').at(-1);
      input(validId(id), 'Invalid document ID');
      const detail = await docDetail(env.DB, id);
      const etag = '"' + await sha256Hex(JSON.stringify(detail)) + '"';
      if (request.headers.get('If-None-Match') === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'private, no-store' } });
      }
      return json(detail, 200, { ETag: etag });
    }
  }
  throw new ApiError(404, 'DOC_NOT_FOUND', 'Unknown route');
}

export default {
  async fetch(request, env) {
    const requestId = crypto.randomUUID();
    try { return await router(request, env, requestId); }
    catch (error) { return errorResponse(error, requestId); }
  },
  scheduled(event, env, ctx) {
    ctx.waitUntil(invoke(env, crypto.randomUUID(), { action: 'tick', time: event.scheduledTime }).then(result => {
      if (!result.ok) throw new Error('Daily Reader scheduled task failed');
    }));
  }
} satisfies ExportedHandler<Env>;
