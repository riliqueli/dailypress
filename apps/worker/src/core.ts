import type { ErrorCode, ErrorResponse, Scope } from '@daily-reader/contract';

export interface Env {
  DB: D1Database;
  READER: DurableObjectNamespace;
  ASSETS?: Fetcher;
  APP_ORIGIN?: string;
  REPO_ID: string;
  GITHUB_REPOSITORY_ID?: string;
  GITHUB_PAT?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  ADMIN_BOOTSTRAP_SECRET?: string;
  SESSION_HMAC_SECRET?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_JWK?: string;
  VAPID_SUBJECT?: string;
  GMAIL_TO?: string;
  MAIL_FROM?: string;
  RESEND_API_KEY?: string;
  EMAIL?: { send(message: { from: string; to: string; subject: string; text: string }): Promise<{ messageId?: string } | void> };
  WRITEBACK_ENABLED?: string;
  CONSUMER_FILTER_VERIFIED?: string;
  LOCAL_SEED_KEY?: string;
  REMOTE_SEED_KEY?: string;
  REMOTE_SEED_ENABLED?: string;
}

export type { Scope } from '@daily-reader/contract';
export type Claims = { scope: Scope; deviceId: string; exp: number; nonce: string };
export type AckTicket = { scope: 'push_ack_ticket'; digestId: string; subId: string; deviceId: string; gen: number; exp: number };
export type PairTicket = { scope: 'pair_poll'; pairId: string; exp: number };
export function remoteSeedAllowed(env: Env) {
  return typeof env.REMOTE_SEED_KEY === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(env.REMOTE_SEED_KEY) &&
    (!env.GITHUB_PAT || env.REMOTE_SEED_ENABLED === 'true');
}

export const REPO_REF = 'refs/heads/main';
export const DAY = 86_400_000;
export const encoder = new TextEncoder();

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status; this.code = code; this.details = details;
  }
}

export function json(value: unknown, status = 200, headers: HeadersInit = {}) {
  const safe = new Headers(headers);
  safe.set('Cache-Control', 'private, no-store');
  safe.set('X-Content-Type-Options', 'nosniff');
  return Response.json(value, { status, headers: safe });
}

export function errorResponse(err: unknown, requestId: string) {
  if (!(err instanceof ApiError)) {
    const label = err instanceof Error ? err.name : 'UnknownError';
    console.error(`[DailyPress] unhandled error requestId=${requestId} type=${label}`);
  }
  const error = err instanceof ApiError ? err : new ApiError(503, 'UPSTREAM_UNAVAILABLE', 'Service temporarily unavailable');
  const body: ErrorResponse = { code: error.code, message: error.message, requestId,
    retryable: error.status === 429 || error.status === 503 };
  if (error.details) body.details = error.details;
  return json(body, error.status, body.retryable ? { 'Retry-After': error.status === 429 ? '60' : '15' } : {});
}

export function input(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ApiError(400, 'INVALID_REQUEST', message);
}
export function record(value: unknown): Record<string, unknown> {
  input(value && typeof value === 'object' && !Array.isArray(value), 'Expected JSON object');
  return value as Record<string, unknown>;
}
export function int(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
export function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
export function hex(value: unknown, n = 64): value is string {
  return typeof value === 'string' && value.length === n && /^[a-f0-9]+$/.test(value);
}
export function unconfigured(): never {
  throw new ApiError(503, 'UPSTREAM_UNAVAILABLE', 'Required service configuration is absent');
}
export function isPlaceholderSecret(value: string) {
  const lower = value.trim().toLowerCase();
  return !lower || lower.startsWith('replace_with') || lower.includes('replace-with') || lower.startsWith('<your-') || lower === 'changeme';
}
export function secret(env: Env) {
  if (!text(env.SESSION_HMAC_SECRET, 1024) || env.SESSION_HMAC_SECRET.length < 32 || isPlaceholderSecret(env.SESSION_HMAC_SECRET)) unconfigured();
  return env.SESSION_HMAC_SECRET;
}

export async function bytesOf(request: Request, max: number) {
  if (Number(request.headers.get('Content-Length')) > max) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Body limit exceeded');
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > max) {
        await reader.cancel();
        throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Body limit exceeded');
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

export function parseJson(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new ApiError(400, 'INVALID_REQUEST', 'Invalid JSON'); }
}
export async function bodyOf(request: Request, max = 16_384) {
  input(/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? ''), 'Expected application/json');
  return record(parseJson(await bytesOf(request, max)));
}

export function base64url(bytes: Uint8Array) {
  return btoa(Array.from(bytes, n => String.fromCharCode(n)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromBase64url(value: string) {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('Invalid base64url');
  const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  if (base64url(bytes) !== value) throw new Error('Noncanonical base64url');
  return bytes;
}
export function randomToken(n = 32) { return base64url(crypto.getRandomValues(new Uint8Array(n))); }

export function ulid(now = Date.now()) {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const randomness = crypto.getRandomValues(new Uint8Array(10));
  let value = BigInt(now);
  for (const byte of randomness) value = (value << 8n) + BigInt(byte);
  let result = '';
  for (let i = 0; i < 26; i++) { result = alphabet[Number(value & 31n)] + result; value >>= 5n; }
  return result;
}
export const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value);
export function ulidTimestamp(id: string) {
  let now = 0;
  for (const c of id.slice(0, 10)) now = now * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(c);
  return now;
}

async function hmacKey(key: string) {
  return crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
export async function hmac(key: string, data: Uint8Array) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(key), data as BufferSource));
}
export async function verifyMac(key: string, data: Uint8Array, signature: Uint8Array) {
  return crypto.subtle.verify('HMAC', await hmacKey(key), signature as BufferSource, data as BufferSource);
}
export async function signToken(key: string, claims: Claims | AckTicket | PairTicket | Record<string, unknown>) {
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  return payload + '.' + base64url(await hmac(key, encoder.encode(payload)));
}
export async function readToken<T>(key: string, token: string, now = Date.now()): Promise<T | null> {
  if (token.length > 4096) return null;
  try {
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined ||
        !await verifyMac(key, encoder.encode(payload), fromBase64url(signature))) return null;
    const data = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
    return data && int(data.exp, now + 1) ? data as T : null;
  } catch { return null; }
}

export function stableJSON(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJSON).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + stableJSON(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}
export const iso = (ms: number) => new Date(ms).toISOString();
export function shanghaiDate(now: number) { return iso(now + 8 * 3_600_000).slice(0, 10); }
export const cutoffFor = (day: string) => Date.parse(day + 'T10:30:00.000Z');
export function appOrigin(env: Env) {
  if (!env.APP_ORIGIN) return unconfigured();
  const url = new URL(env.APP_ORIGIN);
  if ((url.protocol !== 'https:' && url.hostname !== 'localhost') || url.origin !== env.APP_ORIGIN) unconfigured();
  return url.origin;
}
