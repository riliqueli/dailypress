import type { DigestDetail, DigestItem } from '@daily-reader/contract';
import { ApiError, cutoffFor, DAY, iso, secret, shanghaiDate, signToken, ulid } from '../core.ts';
import type { AckTicket, Env } from '../core.ts';
import type { Store } from './storage.ts';
import { sendWebPush } from '../push/webPush.ts';
import type { DeliveryResult, PushSubscription } from '../push/webPush.ts';
import { sendGmailReminder } from '../push/gmailNotifier.ts';

interface Delivery extends Record<string, SqlStorageValue> {
  delivery_id: string; digest_id: string; channel: 'webpush' | 'gmail'; target_id: string;
  generation: number; status: string; lease_expires_at: number | null; deadline_at: number; attempts: number;
}
interface Subscription extends Record<string, SqlStorageValue>, PushSubscription {
  sub_id: string; device_id: string; gen: number; status: string;
}
interface DigestRow extends Record<string, SqlStorageValue> {
  digest_id: string; local_date: string; slot: '18:30'; projection_epoch: number; lo_seq: number; hi_seq: number;
  items_json: string; created_at: string; expires_at: string;
}

const FALLBACK_DELAY = 15 * 60_000;
const ALARM_GRACE = 60_000;
const normalizeDigest = (row: DigestRow): DigestDetail => ({
  digestId: row.digest_id, localDate: row.local_date, slot: row.slot, projectionEpoch: row.projection_epoch,
  loSeq: row.lo_seq, hiSeq: row.hi_seq, createdAt: row.created_at, expiresAt: row.expires_at, items: JSON.parse(row.items_json)
});

export class PushSchedule {
  #s: Store;
  #env: Env;
  constructor(store: Store, env: Env) { this.#s = store; this.#env = env; }

  subscribe(device: string, sub: PushSubscription) {
    return this.#s.transaction(() => {
      const old = this.#s.one<Subscription>('SELECT * FROM push_subscriptions WHERE device_id=?', device);
      if (old && old.status === 'active' && old.endpoint === sub.endpoint && old.p256dh === sub.p256dh && old.auth === sub.auth) {
        return { subId: old.sub_id, gen: old.gen };
      }
      const id = old?.sub_id ?? ulid(), gen = (old?.gen ?? 0) + 1;
      this.#s.run("INSERT INTO push_subscriptions(sub_id,device_id,endpoint,p256dh,auth,gen,status) VALUES (?,?,?,?,?,?,'active') ON CONFLICT(device_id) DO UPDATE SET endpoint=excluded.endpoint,p256dh=excluded.p256dh,auth=excluded.auth,gen=excluded.gen,status='active',last_ok_at=NULL",
        id, device, sub.endpoint, sub.p256dh, sub.auth, gen);
      return { subId: id, gen };
    });
  }

  unsubscribe(device: string, id: string) {
    this.#s.run("UPDATE push_subscriptions SET status='invalid' WHERE sub_id=? AND device_id=?", id, device);
  }

  acknowledge(ticket: AckTicket, now: number) {
    const row = this.#s.one("SELECT s.sub_id FROM push_subscriptions s JOIN auth_devices d ON d.id=s.device_id WHERE s.sub_id=? AND s.device_id=? AND s.gen=? AND s.status='active' AND d.revoked_at IS NULL",
      ticket.subId, ticket.deviceId, ticket.gen);
    if (!row) throw new ApiError(401, 'UNAUTHORIZED', 'Push subscription is inactive');
    const target = this.#s.one("SELECT delivery_id FROM push_deliveries WHERE digest_id=? AND channel='webpush' AND target_id=? AND generation=?",
      ticket.digestId, ticket.subId, ticket.gen);
    if (!target) throw new ApiError(401, 'UNAUTHORIZED', 'Ticket is unrelated to this digest');
    this.#s.run("UPDATE push_deliveries SET shown_ack_at=COALESCE(shown_ack_at,?) WHERE delivery_id=?", iso(now), target.delivery_id);
  }

  open(digestId: string, now: number) {
    this.digest(digestId, now);
    this.#s.run('UPDATE push_deliveries SET opened_at=COALESCE(opened_at,?) WHERE digest_id=?', iso(now), digestId);
  }

  digest(id: string, now: number) {
    const row = this.#s.one<DigestRow>('SELECT * FROM push_digests WHERE digest_id=? AND expires_at>?', id, iso(now));
    if (!row) throw new ApiError(404, 'DIGEST_NOT_FOUND', 'Digest not found or expired');
    return normalizeDigest(row);
  }

  async capture(now: number) {
    const day = shanghaiDate(now);
    const cutoff = cutoffFor(day);
    const fallback = cutoff + FALLBACK_DELAY;
    if (now < cutoff || now >= fallback || this.#s.one('SELECT 1 FROM push_slots WHERE local_date=?', day)) return false;
    const epoch = this.#s.num('push_cursor_epoch'), lo = this.#s.num('push_cursor_seq');
    const rows = await this.#env.DB.prepare(
      "WITH m AS (SELECT (SELECT CAST(value AS INTEGER) FROM projection_meta WHERE key='projection_epoch') AS epoch," +
      "(SELECT value FROM projection_meta WHERE key='full_manifest_verified') AS ready) " +
      "SELECT m.*, e.event_seq,e.doc_id,e.column_key,e.source,e.doc_kind,e.issue_date,COALESCE(NULLIF(e.title,''),d.title,'') AS title,COALESCE(NULLIF(e.excerpt,''),d.excerpt,'') AS excerpt,CASE WHEN d.doc_id IS NULL THEN 'missing' ELSE d.deleted_at END AS deleted_at " +
      "FROM m LEFT JOIN publish_events e ON e.projection_epoch=m.epoch AND e.event_seq>? AND e.published_at<=? " +
      'LEFT JOIN documents d ON d.doc_id=e.doc_id ORDER BY e.event_seq LIMIT 301'
    ).bind(lo, iso(cutoff)).all<{
      epoch: number; ready: string; event_seq: number | null; doc_id: string; column_key: DigestItem['column'];
      source: DigestItem['source']; doc_kind: DigestItem['docKind']; issue_date: string; title: string;
      excerpt: string; deleted_at: string | null
    }>();
    if (!rows.results.length || rows.results[0].ready !== '1' || rows.results[0].epoch !== epoch) return false;
    return this.#s.transaction(() => {
      if (this.#s.num('push_cursor_epoch') !== epoch || this.#s.num('push_cursor_seq') !== lo ||
          this.#s.one('SELECT 1 FROM push_slots WHERE local_date=?', day)) return false;
      const events = rows.results.filter(r => r.event_seq !== null).slice(0, 300);
      if (!events.length) {
        this.#s.run("INSERT INTO push_slots VALUES (?,'18:30','empty',NULL,?,?)", day, epoch, iso(now));
        return true;
      }
      const id = ulid(now), hi = events.at(-1)!.event_seq!;
      const items: DigestItem[] = events.map(r => ({ docId: r.doc_id, column: r.column_key, source: r.source,
        docKind: r.doc_kind, issueDate: r.issue_date, title: r.title, excerpt: r.excerpt, deleted: Boolean(r.deleted_at) }));
      this.#s.run("INSERT INTO push_digests VALUES (?,?,'18:30',?,?,?,?,?,?)",
        id, day, epoch, lo, hi, JSON.stringify(items), iso(now), iso(now + 30 * DAY));
      this.#s.run("INSERT INTO push_slots VALUES (?,'18:30','dispatched',?,?,?)", day, id, epoch, iso(now));
      this.#s.set('push_cursor_seq', hi);
      this.#s.run('DELETE FROM pending_publications WHERE event_seq<=?', hi);
      const targets = this.#s.all<Subscription>(
        "SELECT s.* FROM push_subscriptions s JOIN auth_devices d ON s.device_id=d.id WHERE s.status='active' AND d.revoked_at IS NULL");
      for (const sub of targets) this.enqueue(id, 'webpush', sub.sub_id, sub.gen, now, fallback, now);
      this.enqueue(id, 'gmail', 'owner', 1, fallback, fallback + ALARM_GRACE, now);
      return true;
    });
  }

  private enqueue(digestId: string, channel: string, target: string, gen: number, due: number, deadline: number, now: number) {
    this.#s.run("INSERT INTO push_deliveries(delivery_id,digest_id,channel,target_id,generation,status,deadline_at,next_retry_at,created_at,updated_at) VALUES (?,?,?,?,?,'queued',?,?,?,?)",
      ulid(now), digestId, channel, target, gen, deadline, due, iso(now), iso(now));
  }

  next() {
    return this.#s.one<{ due: number | null }>("SELECT MIN(CASE WHEN status='sending' THEN lease_expires_at ELSE next_retry_at END) AS due FROM push_deliveries WHERE status IN ('queued','retryable','sending')")?.due ?? null;
  }

  private claim(now: number) {
    return this.#s.transaction(() => {
      this.#s.run("UPDATE push_deliveries SET status=CASE WHEN channel='gmail' THEN 'unknown' ELSE 'retryable' END, next_retry_at=? WHERE status='sending' AND lease_expires_at<=?", now, now);
      this.#s.run("UPDATE push_deliveries SET status='terminal',last_error_kind='deadline' WHERE status IN ('queued','retryable') AND deadline_at<=?", now);
      const job = this.#s.one<Delivery>("SELECT * FROM push_deliveries WHERE status IN ('queued','retryable') AND next_retry_at<=? ORDER BY next_retry_at,delivery_id LIMIT 1", now);
      if (!job) return undefined;
      const acknowledged = job.channel === 'gmail' ? this.#s.one(
        'SELECT delivery_id FROM push_deliveries WHERE digest_id=? AND (shown_ack_at IS NOT NULL OR opened_at IS NOT NULL) LIMIT 1',
        job.digest_id) : this.#s.one('SELECT delivery_id FROM push_deliveries WHERE delivery_id=? AND shown_ack_at IS NOT NULL', job.delivery_id);
      if (acknowledged) {
        this.#s.run("UPDATE push_deliveries SET status='cancelled',updated_at=? WHERE delivery_id=?", iso(now), job.delivery_id);
        return null;
      }
      const lease = now + 25_000;
      this.#s.run("UPDATE push_deliveries SET status='sending',attempts=attempts+1,lease_expires_at=?,updated_at=? WHERE delivery_id=?",
        lease, iso(now), job.delivery_id);
      return { ...job, lease_expires_at: lease, attempts: job.attempts + 1 };
    });
  }

  async deliver(now: number, adapters?: { gmail: typeof sendGmailReminder; webpush: typeof sendWebPush }) {
    for (let i = 0; i < 5; i++) {
      const job = this.claim(now);
      if (job === undefined) break;
      if (job === null) continue;
      let result: DeliveryResult;
      try {
        const digest = this.digest(job.digest_id, now);
        if (job.channel === 'gmail') {
          result = await (adapters?.gmail ?? sendGmailReminder)(this.#env, digest.digestId, digest.items.length);
        } else {
          const sub = this.#s.one<Subscription>("SELECT s.* FROM push_subscriptions s JOIN auth_devices d ON d.id=s.device_id WHERE sub_id=? AND gen=? AND s.status='active' AND d.revoked_at IS NULL AND d.expires_at>?",
            job.target_id, job.generation, now);
          if (!sub) result = { status: 'invalid' };
          else {
            const ticket = await signToken(secret(this.#env), { scope: 'push_ack_ticket', digestId: digest.digestId,
              deviceId: sub.device_id, subId: sub.sub_id, gen: sub.gen, exp: job.deadline_at + DAY } satisfies AckTicket);
            result = await (adapters?.webpush ?? sendWebPush)(this.#env, sub, {
              digestId: digest.digestId, title: 'DailyPress 每日三报汇总', body: '今日新到 ' + digest.items.length + ' 篇日报',
              url: '/digest/' + digest.digestId, ackTicket: ticket
            }, job.deadline_at, digest.digestId);
          }
        }
      } catch { result = { status: 'unknown' }; }
      this.#s.transaction(() => {
        if (result.status === 'invalid' && job.channel === 'webpush') {
          this.#s.run("UPDATE push_subscriptions SET status='invalid' WHERE sub_id=? AND gen=?", job.target_id, job.generation);
        }
        const next = now + Math.max(result.retryAfter ?? 30, 5 * 2 ** job.attempts) * 1000;
        const status = result.status === 'retryable' && (next >= job.deadline_at || job.attempts >= 4 ||
          (job.channel === 'gmail' && !this.#env.RESEND_API_KEY)) ? 'terminal' : result.status;
        this.#s.run("UPDATE push_deliveries SET status=?,provider_message_id=?,last_error_kind=?,next_retry_at=?,updated_at=? WHERE delivery_id=? AND status='sending' AND lease_expires_at=?",
          status, result.id ?? null, status === 'accepted' ? null : result.status, status === 'retryable' ? next : null,
          iso(now), job.delivery_id, job.lease_expires_at);
      });
    }
  }
}
