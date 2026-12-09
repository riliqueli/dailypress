import { sha256Hex } from '@daily-reader/contract';
import { ApiError, base64url, encoder, fromBase64url, iso, stableJSON } from '../core.ts';
import type { Store } from './storage.ts';

export function readReviewCursor<T>(cursor: string): T {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64url(cursor))) as T; }
  catch { throw new ApiError(400, 'INVALID_REQUEST', 'Invalid review cursor'); }
}
export function reviewCursor(value: unknown) { return base64url(encoder.encode(JSON.stringify(value))); }

export class ReviewOperations {
  #s: Store;
  constructor(store: Store) { this.#s = store; }

  changed() { this.#s.set('review_data_rev', this.#s.num('review_data_rev') + 1); }

  async once<T>(deviceId: string, opId: string, payload: unknown, now: number, authorize: () => void, execute: () => T): Promise<T> {
    const hash = await sha256Hex(stableJSON(payload));
    return this.#s.transaction(() => {
      authorize();
      const old = this.#s.one<{ payload_hash: string; result_json: string }>(
        'SELECT payload_hash,result_json FROM review_op_receipts WHERE device_id=? AND op_id=?', deviceId, opId);
      if (old) {
        if (old.payload_hash !== hash) throw new ApiError(409, 'OP_PAYLOAD_MISMATCH', 'Operation ID was used with different data');
        return JSON.parse(old.result_json) as T;
      }
      const response = execute();
      this.#s.run('INSERT INTO review_op_receipts VALUES (?,?,?,?,?)', deviceId, opId, hash, JSON.stringify(response), iso(now));
      return response;
    });
  }
}
