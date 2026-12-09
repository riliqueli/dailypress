import { sha256Hex } from '@daily-reader/contract';
import type { AnnotationRecord, ClientOpEnvelope, ClientOpPayload, OpResultItem, OpsBatchResponse,
  ReadStateRecord, SyncChangeItem, SyncResponse, TextQuoteAnchor } from '@daily-reader/contract';
import { ApiError, DAY, iso, stableJSON, ulidTimestamp } from '../core.ts';
import type { Store } from './storage.ts';
import { desiredLine } from './writeback.ts';
import type { LineData, Writeback } from './writeback.ts';

interface AnnotationRow extends Record<string, SqlStorageValue> {
  id: string; doc_id: string; kind: AnnotationRecord['kind']; anchor_json: string | null; note_text: string;
  rev: number; deleted_at: string | null; created_at: string; updated_at: string;
}
function readRecord(row: Record<string, SqlStorageValue>): ReadStateRecord {
  return { docId: String(row.doc_id), isRead: Boolean(row.is_read), readAt: row.read_at as string | null,
    readRev: Number(row.read_rev), bookmarked: Boolean(row.bookmarked), bookmarkRev: Number(row.bookmark_rev),
    paragraphIndex: Number(row.paragraph_index), positionContentRev: row.position_content_rev as string | null,
    positionRev: Number(row.position_rev), updatedAt: String(row.updated_at) };
}

export class UserState {
  #s: Store;
  #w: Writeback;
  constructor(store: Store, writeback: Writeback) { this.#s = store; this.#w = writeback; }
  annotation(row: AnnotationRow): AnnotationRecord {
    const common = { id: row.id, docId: row.doc_id, noteText: row.note_text, rev: row.rev, deletedAt: row.deleted_at,
      createdAt: row.created_at, updatedAt: row.updated_at, writeback: this.#w.summary(row.id, row.rev) };
    return row.kind === 'highlight' ?
      { ...common, kind: 'highlight', anchor: JSON.parse(row.anchor_json!) as TextQuoteAnchor } :
      { ...common, kind: 'doc_note', anchor: null };
  }
  sync(since: number, limit: number, epoch?: number): SyncResponse {
    const head = this.#s.num('current_seq');
    const storageEpoch = this.#s.num('storage_epoch');
    if (since < this.#s.num('change_log_min_seq') || since > head || (epoch !== undefined && epoch !== storageEpoch)) {
      throw new ApiError(409, 'RESYNC_REQUIRED', 'Client must reload account snapshot', { storageEpoch, headSeq: head });
    }
    const changes = this.#s.all<{ seq: number; entity_type: SyncChangeItem['entityType']; entity_id: string;
      payload_json: string; created_at: string }>('SELECT * FROM change_log WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?', since, head, limit)
      .map(row => ({ seq: row.seq, entityType: row.entity_type, entityId: row.entity_id, payload: JSON.parse(row.payload_json), createdAt: row.created_at }));
    const nextSeq = changes.at(-1)?.seq ?? since;
    return { storageEpoch, fromSeq: since, nextSeq, headSeq: head, hasMore: nextSeq < head, changes };
  }
  snapshot() {
    return { storageEpoch: this.#s.num('storage_epoch'), headSeq: this.#s.num('current_seq'),
      readState: this.#s.all('SELECT * FROM read_state ORDER BY doc_id').map(readRecord),
      annotations: this.#s.all<AnnotationRow>('SELECT * FROM annotations ORDER BY id').map(row => this.annotation(row)) };
  }

  async ops(deviceId: string, list: ClientOpEnvelope[], now: number): Promise<OpsBatchResponse> {
    const prepared = await Promise.all(list.map(async op => {
      const p = op.payload;
      let line: LineData | null = null;
      let invalid = false;
      if (p.type === 'annotation.upsert') {
        try { line = await desiredLine(p.id, ulidTimestamp(op.opId), p.noteText, p.anchor?.exact ?? null); }
        catch { invalid = true; }
      }
      return { op, line, invalid, hash: await sha256Hex(stableJSON(p)) };
    }));
    const results = this.#s.transaction(() => prepared.map(({ op, line, invalid, hash }) => {
      const reject = (code: Extract<OpResultItem, {status:'rejected'}>['code'], message: string): OpResultItem =>
        ({ opId: op.opId, status: 'rejected', code, message });
      if (op.deviceId !== undefined && op.deviceId !== deviceId) return reject('FORBIDDEN_SCOPE', 'Device binding mismatch');
      const previous = this.#s.one<{ req_hash: string; result_json: string }>(
        'SELECT req_hash,result_json FROM op_receipts WHERE device_id=? AND op_id=?', deviceId, op.opId);
      if (previous) {
        if (previous.req_hash !== hash) return reject('OP_PAYLOAD_MISMATCH', 'Operation already used with different payload');
        const result: OpResultItem = JSON.parse(previous.result_json);
        return result.status === 'applied' ? { ...result, status: 'replayed' as const } : result;
      }
      const timestamp = ulidTimestamp(op.opId);
      if (timestamp < now - 30 * DAY) return reject('RESYNC_REQUIRED', 'Operation is outside the replay window');
      if (timestamp > now + 300_000) return reject('INVALID_REQUEST', 'Operation identifier is too far in the future');
      const result = invalid ? reject('INVALID_REQUEST', 'Annotation contains no serializable text') :
        this.apply(op, line, now);
      this.#s.run('INSERT INTO op_receipts VALUES (?,?,?,?,?)', deviceId, op.opId, hash, JSON.stringify(result), now);
      return result;
    }));
    return { storageEpoch: this.#s.num('storage_epoch'), headSeq: this.#s.num('current_seq'), results };
  }

  private apply(op: ClientOpEnvelope, line: LineData | null, now: number): OpResultItem {
    const p = op.payload;
    const rejected = (code: 'DOC_NOT_FOUND' | 'DOC_DELETED' | 'INVALID_REQUEST', message: string): OpResultItem =>
      ({ opId: op.opId, status: 'rejected', code, message });
    const conflict = (serverRev: number, serverEntity?: unknown): OpResultItem =>
      ({ opId: op.opId, status: 'conflict', code: 'REV_CONFLICT', serverRev, serverEntity });
    const applied = (seq: number, entityRev: number): OpResultItem => ({ opId: op.opId, status: 'applied', seq, entityRev });
    if (p.type === 'writeback.resolve_conflict') {
      const job = this.#w.job(p.jobId);
      const annotation = this.#s.one<AnnotationRow>('SELECT * FROM annotations WHERE id=?', p.annotationId);
      if (!job || !annotation || job.annotation_id !== annotation.id || job.status !== 'conflict' ||
          annotation.rev !== p.baseRev || job.conflict_version !== p.conflictVersion ||
          job.conflict_byte_hash !== p.observedLocalLineByteHash ||
          (job.conflict_byte_hash === null) !== (p.localLinePresence === 'missing')) {
        return conflict(annotation?.rev ?? 0, job ? this.#w.summary(job.annotation_id, job.target_rev) : undefined);
      }
      if (p.resolution === 'keep_app') {
        if (!this.#w.keepApp(job, annotation.deleted_at ? annotation.rev : null, now)) {
          return conflict(annotation.rev, this.#w.summary(job.annotation_id, job.target_rev));
        }
      } else if (p.resolution === 'abort_writeback') {
        this.#w.abort(job, now);
      } else {
        this.#w.status(job, 'blocked', 'local_manual_conversion_required', now);
      }
      return applied(this.#s.num('current_seq'), annotation.rev);
    }
    const doc = this.#s.registry(p.docId);
    if (!doc) return rejected('DOC_NOT_FOUND', 'Document does not exist');
    if (doc.status === 'deleted' && p.type !== 'annotation.delete') return rejected('DOC_DELETED', 'Document has been removed');
    const ts = iso(now);
    if (p.type === 'read.set' || p.type === 'bookmark.set' || p.type === 'position.set') {
      const row = this.#s.one('SELECT * FROM read_state WHERE doc_id=?', p.docId);
      const column = p.type === 'read.set' ? 'read_rev' : p.type === 'bookmark.set' ? 'bookmark_rev' : 'position_rev';
      const prior = Number(row?.[column] ?? 0);
      if (prior !== p.baseRev || (p.type === 'position.set' && p.contentRev !== doc.last_content_rev)) {
        return conflict(prior, row ? readRecord(row) : undefined);
      }
      this.#s.run('INSERT OR IGNORE INTO read_state(doc_id,updated_at) VALUES (?,?)', p.docId, ts);
      this.applyRead(p, ts);
      const snapshot = readRecord(this.#s.one('SELECT * FROM read_state WHERE doc_id=?', p.docId)!);
      const seq = this.#s.change('read_state', p.docId, snapshot, now);
      this.#s.run('UPDATE read_state SET seq=? WHERE doc_id=?', seq, p.docId);
      return applied(seq, prior + 1);
    }
    const existing = this.#s.one<AnnotationRow>('SELECT * FROM annotations WHERE id=?', p.id);
    if ((existing && existing.doc_id !== p.docId) || (existing?.rev ?? 0) !== p.baseRev ||
        existing?.deleted_at || (p.type === 'annotation.delete' && !existing)) {
      return conflict(existing?.rev ?? 0, existing ? this.annotation(existing) : undefined);
    }
    const rev = p.baseRev + 1;
    if (p.type === 'annotation.upsert') {
      this.#s.run('INSERT INTO annotations(id,doc_id,kind,anchor_json,note_text,rev,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,anchor_json=excluded.anchor_json,note_text=excluded.note_text,rev=excluded.rev,updated_at=excluded.updated_at',
        p.id, p.docId, p.kind, p.anchor ? JSON.stringify(p.anchor) : null, p.noteText, rev, ts, ts);
    } else {
      this.#s.run('UPDATE annotations SET rev=?,deleted_at=?,updated_at=? WHERE id=?', rev, ts, ts, p.id);
    }
    this.#w.enqueue(p.id, p.docId, rev, line, now);
    const fresh = this.#s.one<AnnotationRow>('SELECT * FROM annotations WHERE id=?', p.id)!;
    const seq = this.#s.change('annotation', p.id, this.annotation(fresh), now);
    this.#s.run('UPDATE annotations SET seq=? WHERE id=?', seq, p.id);
    return applied(seq, rev);
  }

  private applyRead(p: Extract<ClientOpPayload, {type: 'read.set' | 'bookmark.set' | 'position.set'}>, timestamp: string) {
    if (p.type === 'read.set') {
      this.#s.run('UPDATE read_state SET is_read=?,read_at=?,read_rev=read_rev+1,updated_at=? WHERE doc_id=?',
        Number(p.isRead), p.isRead ? timestamp : null, timestamp, p.docId);
    } else if (p.type === 'bookmark.set') {
      this.#s.run('UPDATE read_state SET bookmarked=?,bookmark_rev=bookmark_rev+1,updated_at=? WHERE doc_id=?',
        Number(p.bookmarked), timestamp, p.docId);
    } else {
      this.#s.run('UPDATE read_state SET paragraph_index=?,position_content_rev=?,position_rev=position_rev+1,updated_at=? WHERE doc_id=?',
        p.paragraphIndex, p.contentRev, timestamp, p.docId);
    }
  }

  prune(now: number) {
    if (Number(this.#s.meta('last_state_prune') ?? '0') + DAY > now) return;
    this.#s.transaction(() => {
      const cutoff = iso(now - 30 * DAY);
      const oldestKept = this.#s.one<{ min_seq: number | null }>('SELECT MIN(seq) AS min_seq FROM change_log WHERE created_at>=?', cutoff);
      const floor = oldestKept?.min_seq ? oldestKept.min_seq - 1 : this.#s.num('current_seq');
      this.#s.run('DELETE FROM change_log WHERE seq<=?', floor);
      this.#s.set('change_log_min_seq', floor);
      this.#s.run('DELETE FROM op_receipts WHERE created_at<?', now - 30 * DAY);
      this.#s.run('DELETE FROM webhook_receipts WHERE created_at<?', now - 14 * DAY);
      this.#s.set('last_state_prune', now);
    });
  }
}
