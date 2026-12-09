import { concatBytes } from '@daily-reader/contract';
import { base64url, encoder, fromBase64url } from '../core.ts';
import type { Env } from '../core.ts';

export type DeliveryResult = { status: 'accepted' | 'retryable' | 'invalid' | 'unknown' | 'terminal'; id?: string; retryAfter?: number };
export interface PushSubscription { endpoint: string; p256dh: string; auth: string }
const pushHosts = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);

export function checkPushEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && pushHosts.has(url.hostname) && !url.port &&
      !url.username && !url.password && !url.hash && url.pathname !== '/' && url.href.length <= 2048;
  } catch { return false; }
}
async function hkdf(input: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey('raw', input as BufferSource, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource
  }, key, length * 8));
}
export async function encryptWebPush(
  payload: Uint8Array, userPublic: Uint8Array, auth: Uint8Array,
  vector?: { salt: Uint8Array; publicKey: Uint8Array; privateKey: CryptoKey }
) {
  if (payload.length > 3993 || userPublic.length !== 65 || userPublic[0] !== 4 || auth.length !== 16) {
    throw new Error('Invalid Web Push payload or subscription keys');
  }
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const peer = await crypto.subtle.importKey('raw', userPublic as BufferSource, curve, false, []);
  const pair = vector ? null : await crypto.subtle.generateKey(curve, true, ['deriveBits']);
  const publicKey = vector?.publicKey ?? new Uint8Array(await crypto.subtle.exportKey('raw', pair!.publicKey));
  const salt = vector?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, vector?.privateKey ?? pair!.privateKey, 256));
  const ikm = await hkdf(shared, auth, concatBytes(encoder.encode('WebPush: info\0'), userPublic, publicKey), 32);
  const cek = await hkdf(ikm, salt, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, encoder.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek as BufferSource, 'AES-GCM', false, ['encrypt']);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce as BufferSource }, key, concatBytes(payload, Uint8Array.of(2)) as BufferSource));
  return concatBytes(salt, Uint8Array.of(0, 0, 16, 0, publicKey.length), publicKey, encrypted);
}

export async function vapidAuthorization(endpoint: string, publicKey: string, privateJwk: JsonWebKey, subject: string, now: number) {
  if (!/^(mailto:[^@\s]+@[^@\s]+|https:\/\/[^\s]+)$/.test(subject)) throw new Error('Invalid VAPID contact');
  const point = fromBase64url(publicKey);
  if (point.length !== 65 || point[0] !== 4 ||
      privateJwk.x !== base64url(point.subarray(1, 33)) || privateJwk.y !== base64url(point.subarray(33))) {
    throw new Error('VAPID keys do not match');
  }
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const encode = (v: object) => base64url(encoder.encode(JSON.stringify(v)));
  const value = encode({ typ: 'JWT', alg: 'ES256' }) + '.' +
    encode({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 3600, sub: subject });
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(value));
  return 'vapid t=' + value + '.' + base64url(new Uint8Array(signature)) + ', k=' + publicKey;
}

export function retrySeconds(header: string | null, now: number) {
  if (!header) return 30;
  if (/^\d+$/.test(header)) return Math.min(900, Math.max(1, Number(header)));
  const time = Date.parse(header);
  return Number.isFinite(time) ? Math.min(900, Math.max(1, Math.ceil((time - now) / 1000))) : 30;
}

export async function sendWebPush(env: Env, sub: PushSubscription, payload: object, deadline: number,
  topic: string, send = fetch): Promise<DeliveryResult> {
  if (!checkPushEndpoint(sub.endpoint)) return { status: 'invalid' };
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_JWK || !env.VAPID_SUBJECT) return { status: 'terminal' };
  let encrypted: Uint8Array, authorization: string;
  try {
    encrypted = await encryptWebPush(encoder.encode(JSON.stringify(payload)), fromBase64url(sub.p256dh), fromBase64url(sub.auth));
    authorization = await vapidAuthorization(sub.endpoint, env.VAPID_PUBLIC_KEY, JSON.parse(env.VAPID_PRIVATE_JWK), env.VAPID_SUBJECT, Date.now());
  } catch { return { status: 'terminal' }; }
  const secondsLeft = Math.floor((deadline - Date.now()) / 1000);
  if (secondsLeft < 1) return { status: 'terminal' };
  try {
    const res = await send(sub.endpoint, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { Authorization: authorization, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
        TTL: String(secondsLeft), Topic: topic, Urgency: 'normal' }, body: encrypted as BodyInit });
    if (res.ok) return { status: 'accepted' };
    if (res.status === 404 || res.status === 410) return { status: 'invalid' };
    if (res.status === 429 || res.status >= 500) return { status: 'retryable', retryAfter: retrySeconds(res.headers.get('Retry-After'), Date.now()) };
    return { status: 'terminal' };
  } catch { return { status: 'retryable', retryAfter: 30 }; }
}
