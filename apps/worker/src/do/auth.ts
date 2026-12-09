import { ApiError, DAY, iso, randomToken, ulid } from '../core.ts';
import type { Claims, Scope } from '../core.ts';
import type { Store } from './storage.ts';

interface Device extends Record<string, SqlStorageValue> {
  id: string; name: string; scope: Scope; nonce: string; created_at: number;
  expires_at: number; revoked_at: number | null; writer_epoch: number | null;
}

export class AccountAuth {
  #store: Store;
  constructor(store: Store) { this.#store = store; }
  rate(key: string, limit: number, window: number, now: number) {
    const bucket = Math.floor(now / window);
    const row = this.#store.one<{ count: number; bucket: number }>('SELECT count,bucket FROM rate_buckets WHERE key=?', key);
    const count = (row?.bucket === bucket ? row.count : 0) + 1;
    this.#store.run('INSERT INTO rate_buckets VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET bucket=excluded.bucket,count=excluded.count',
      key, bucket, count);
    return count <= limit;
  }

  device(claim: Claims, scope: Scope, now: number) {
    if (claim.scope !== scope) throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Credential scope denied');
    const d = this.#store.one<Device>('SELECT * FROM auth_devices WHERE id=?', claim.deviceId);
    if (!d || d.revoked_at !== null || d.nonce !== claim.nonce) {
      throw new ApiError(403, 'DEVICE_REVOKED', 'Device revoked');
    }
    if (d.scope !== scope || d.expires_at <= now || claim.exp !== d.expires_at) throw new ApiError(401, 'UNAUTHORIZED', 'Session expired');
    return d;
  }

  private addDevice(name: string, scope: Scope, now: number) {
    const id = ulid(now);
    const nonce = randomToken(18);
    const expires = now + (scope === 'user_session' ? 30 : 180) * DAY;
    let epoch: number | null = null;
    if (scope === 'agent_writeback') {
      this.#store.run('UPDATE auth_devices SET revoked_at=? WHERE scope=? AND revoked_at IS NULL', now, scope);
      epoch = this.#store.num('active_writer_epoch') + 1;
      this.#store.set('active_writer_epoch', epoch);
      this.#store.run("UPDATE writeback_jobs SET status='blocked',blocked_reason='writer_recovery_required' WHERE status='leased'");
    }
    this.#store.run('INSERT INTO auth_devices VALUES (?,?,?,?,?,?,NULL,?)', id, name, scope, nonce, now, expires, epoch);
    return { claims: { deviceId: id, scope, nonce, exp: expires } satisfies Claims, writerEpoch: epoch };
  }

  bootstrap(name: string, secretHash: string, now: number, recover = false) {
    return this.#store.transaction(() => {
      if (this.#store.meta('bootstrap_consumed') === secretHash) {
        throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Bootstrap already consumed');
      }
      const prior = this.#store.meta('bootstrap_consumed');
      if (prior && this.#store.one("SELECT id FROM auth_devices WHERE scope='user_session' AND revoked_at IS NULL AND expires_at>? LIMIT 1", now)) {
        if (!recover) {
          throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Pair from an active device');
        }
      }
      if (recover) {
        // Operator recovery: atomically revoke ALL prior browser sessions (active or expired) and invalidate their push subscriptions.
        this.#store.run("UPDATE auth_devices SET revoked_at=? WHERE scope='user_session' AND revoked_at IS NULL", now);
        this.#store.run("UPDATE push_subscriptions SET status='invalid' WHERE device_id IN (SELECT id FROM auth_devices WHERE scope='user_session')");
      }
      this.#store.set('bootstrap_consumed', secretHash);
      return this.addDevice(name, 'user_session', now);
    });
  }

  start(name: string, scope: Scope, codeHash: string, pollHash: string, now: number) {
    return this.#store.transaction(() => {
      this.#store.run('DELETE FROM pairing_codes WHERE expires_at<=?', now);
      if (!this.rate('pairs:start', 24, 300_000, now) ||
          this.#store.one('SELECT id FROM pairing_codes WHERE code_hash=? AND consumed=0', codeHash)) return null;
      const pairId = ulid(now);
      const expiresAt = now + 300_000;
      this.#store.run('INSERT INTO pairing_codes(id,code_hash,name,scope,expires_at,poll_hash) VALUES (?,?,?,?,?,?)',
        pairId, codeHash, name, scope, expiresAt, pollHash);
      return { pairId, expiresAt };
    });
  }

  approve(device: Claims, codeHash: string, scope: Scope, now: number) {
    const response = this.#store.transaction(() => {
      this.device(device, 'user_session', now);
      if (!this.rate('pairs:approve:' + device.deviceId, 5, 300_000, now)) return 'locked';
      const row = this.#store.one<{ id: string; scope: Scope; name: string }>(
        'SELECT id,scope,name FROM pairing_codes WHERE code_hash=? AND expires_at>? AND consumed=0 AND approved=0', codeHash, now);
      if (!row || row.scope !== scope) return 'invalid';
      this.#store.run('UPDATE pairing_codes SET approved=1 WHERE id=?', row.id);
      return { approved: true, scope, deviceName: row.name };
    });
    if (response === 'locked') throw new ApiError(429, 'PAIRING_LOCKED', 'Pairing attempts exhausted');
    if (response === 'invalid') throw new ApiError(400, 'PAIRING_INVALID', 'Invalid pairing code or scope');
    return response;
  }

  poll(pairId: string, pollHash: string, now: number) {
    return this.#store.transaction(() => {
      const row = this.#store.one<{ name: string; scope: Scope; approved: number }>(
        'SELECT name,scope,approved FROM pairing_codes WHERE id=? AND poll_hash=? AND expires_at>? AND consumed=0', pairId, pollHash, now);
      if (!row) throw new ApiError(401, 'UNAUTHORIZED', 'Pair ticket expired or consumed');
      if (!row.approved) return null;
      const issued = this.addDevice(row.name, row.scope, now);
      this.#store.run('UPDATE pairing_codes SET consumed=1 WHERE id=?', pairId);
      return issued;
    });
  }

  list() {
    return this.#store.all<Device>('SELECT * FROM auth_devices ORDER BY created_at,id').map(d => ({
      deviceId: d.id, deviceName: d.name, scope: d.scope, createdAt: iso(d.created_at), expiresAt: iso(d.expires_at),
      revokedAt: d.revoked_at === null ? null : iso(d.revoked_at), writerEpoch: d.writer_epoch
    }));
  }

  revoke(id: string, now: number) {
    this.#store.transaction(() => {
      this.#store.run('UPDATE auth_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL', now, id);
      this.#store.run("UPDATE push_subscriptions SET status='invalid' WHERE device_id=?", id);
      const revoked = this.#store.one<Device>("SELECT * FROM auth_devices WHERE id=? AND scope='agent_writeback'", id);
      if (revoked?.writer_epoch === this.#store.num('active_writer_epoch')) {
        this.#store.set('active_writer_epoch', revoked.writer_epoch! + 1);
        this.#store.run("UPDATE writeback_jobs SET status='blocked',blocked_reason='writer_recovery_required' WHERE status='leased'");
      }
    });
  }
}
