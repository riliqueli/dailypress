import type { DailyReviewAction, DailyReviewActionRequest, DailyReviewItem, DailyReviewItemType, DailyReviewNextRequest,
  DailyReviewResponse, KindleSourceOrigin, ReviewStatus, TextQuoteAnchor } from '@daily-reader/contract';
import { ApiError, iso, shanghaiDate } from '../core.ts';
import type { Store } from './storage.ts';
import type { ReviewOperations } from './reviewOperations.ts';
import { reviewCooldown, safeSourceUrl } from './kindle.ts';

type Row<T> = Record<string, SqlStorageValue> & T;
type Member = Row<{ item_id: string; item_type: DailyReviewItemType; action: DailyReviewAction | null; rev: number }>;
type Source = Row<{ text: string; note: string; book_id: string | null; book_title: string | null;
  anchor_json: string | null; doc_id: string | null; rev: number; source_origin: KindleSourceOrigin | null;
  location: string | null; location_type: string | null }>;
type Ref = { localDate: string; batchNo: number; exhausted: boolean };
const statusByAction: Record<DailyReviewAction, ReviewStatus> =
  { keep: 'active', favorite: 'favorite', less: 'less', discard: 'discarded' };
const activeStatuses = ['active', 'favorite', 'less'] as const;

export class DailyReview {
  #s: Store;
  #ops: ReviewOperations;
  constructor(store: Store, ops: ReviewOperations) { this.#s = store; this.#ops = ops; }

  latest(day: string) {
    return this.#s.one<{ batch: number }>('SELECT COALESCE(MAX(batch_no),0) AS batch FROM daily_review_sets WHERE local_date=?', day)!.batch;
  }

  summary(now: number) {
    const day = shanghaiDate(now);
    const todayBatchNo = this.latest(day);
    const row = this.#s.one<{ total: number; done: number }>(
      'SELECT COUNT(*) AS total,COUNT(action) AS done FROM daily_review_members WHERE local_date=? AND batch_no=?', day, todayBatchNo)!;
    return { todayBatchNo, todayDone: row.done, todayTotal: row.total };
  }

  current(size: number, now: number) {
    return this.#s.transaction(() => {
      const localDate = shanghaiDate(now);
      const batchNo = this.latest(localDate);
      return this.hydrate(batchNo ? { localDate, batchNo, exhausted: false } : this.createBatch(localDate, 1, size, now));
    });
  }

  async next(deviceId: string, input: DailyReviewNextRequest, now: number, authorize: () => void) {
    const ref = await this.#ops.once(deviceId, input.opId, ['daily.next', input], now, authorize, () => {
      const day = shanghaiDate(now);
      const head = this.latest(day);
      if (day !== input.localDate || head !== input.expectedBatchNo) {
        throw new ApiError(409, 'REV_CONFLICT', 'Review day or batch changed', { localDate: day, batchNo: head });
      }
      return this.createBatch(day, head + 1, input.size ?? 8, now);
    });
    return this.hydrate(ref);
  }

  async action(deviceId: string, input: DailyReviewActionRequest, now: number, authorize: () => void) {
    const ref = await this.#ops.once(deviceId, input.opId, ['daily.action', input], now, authorize, () => {
      if (input.localDate !== shanghaiDate(now)) throw new ApiError(409, 'REV_CONFLICT', 'Review day changed');
      const member = this.#s.one<Member>("SELECT * FROM daily_review_members WHERE local_date=? AND batch_no=? AND item_type=? AND item_id=?",
        input.localDate, input.batchNo, input.itemType, input.itemId);
      if (!member) throw new ApiError(404, 'DOC_NOT_FOUND', 'Review item is not in this batch');
      const source = this.source(member);
      if (member.action || !source || source.rev !== input.expectedRev) {
        throw new ApiError(409, 'REV_CONFLICT', 'Review item changed', { rev: source?.rev ?? member.rev });
      }
      const status = statusByAction[input.action];
      const next = reviewCooldown(status, now), at = iso(now);
      if (input.itemType === 'kindle') {
        this.#s.run("UPDATE kindle_highlights SET review_status=?,review_count=review_count+1,last_reviewed_at=?," +
          "next_eligible_at=?,rev=rev+1,updated_at=? WHERE highlight_id=?", status, at, next, at, input.itemId);
      } else {
        this.#s.run("INSERT INTO review_item_meta VALUES (?,?,1,?,?,1,?) ON CONFLICT(item_id) DO UPDATE SET " +
          "review_status=excluded.review_status,review_count=review_item_meta.review_count+1,last_reviewed_at=excluded.last_reviewed_at," +
          "next_eligible_at=excluded.next_eligible_at,rev=review_item_meta.rev+1,updated_at=excluded.updated_at",
          input.itemId, status, at, next, at);
      }
      this.#s.run("UPDATE daily_review_members SET action=?,rev=rev+1 WHERE local_date=? AND batch_no=? AND item_type=? AND item_id=?",
        input.action, input.localDate, input.batchNo, input.itemType, input.itemId);
      this.#ops.changed();
      return { localDate: input.localDate, batchNo: input.batchNo, exhausted: false };
    });
    return this.hydrate(ref);
  }

  private createBatch(day: string, batch: number, size: number, now: number): Ref {
    const at = iso(now);
    const highlights = (sourceOperator: '=' | '<>') => activeStatuses.flatMap(status => this.#s.all<{ id: string }>(
      "SELECT highlight_id AS id FROM kindle_highlights k WHERE k.review_status=? AND " +
      "(k.next_eligible_at IS NULL OR k.next_eligible_at<=?) AND k.source_origin " + sourceOperator + " 'web_clipping' " +
      "AND NOT EXISTS(SELECT 1 FROM daily_review_members m " +
      "WHERE m.local_date=? AND m.item_type='kindle' AND m.item_id=k.highlight_id) " +
      "ORDER BY k.next_eligible_at,k.sample_key,k.highlight_id LIMIT 48", status, at, day));
    const annotation = this.#s.all<{ id: string }>(
      "SELECT a.id FROM annotations a LEFT JOIN review_item_meta r ON r.item_id=a.id WHERE a.deleted_at IS NULL " +
      "AND COALESCE(r.review_status,'active')<>'discarded' AND (r.next_eligible_at IS NULL OR r.next_eligible_at<=?) " +
      "AND NOT EXISTS(SELECT 1 FROM daily_review_members m WHERE m.local_date=? AND m.item_type='annotation' AND m.item_id=a.id) " +
      "ORDER BY a.id LIMIT 48", at, day);
    const seed = day + ':' + batch;
    const candidates = (list: Array<{ id: string }>, itemType: DailyReviewItemType) => list
      .map(({ id }) => ({ id, itemType, rank: rank(seed + ':' + id) })).sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
    const webTarget = Math.max(1, Math.round(size * 0.25));
    const annotationTarget = Math.min(webTarget, size - webTarget);
    const pools = [
      { items: candidates(highlights('<>'), 'kindle'), target: size - webTarget - annotationTarget },
      { items: candidates(highlights('='), 'kindle'), target: webTarget },
      { items: candidates(annotation, 'annotation'), target: annotationTarget }
    ];
    const items = pools.flatMap(pool => pool.items.splice(0, pool.target));
    for (const pool of pools) items.push(...pool.items.slice(0, size - items.length));
    if (!items.length) return { localDate: day, batchNo: batch - 1, exhausted: true };
    this.#s.run('INSERT INTO daily_review_sets VALUES (?,?,?)', day, batch, at);
    items.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id)).forEach((item, index) =>
      this.#s.run('INSERT INTO daily_review_members VALUES (?,?,?,?,?,NULL,1)', day, batch, index, item.itemType, item.id));
    this.#ops.changed();
    return { localDate: day, batchNo: batch, exhausted: false };
  }

  private source(member: Member, showDone = false) {
    if (member.item_type === 'kindle') {
      return this.#s.one<Source>("SELECT k.text,k.note,k.rev,k.book_id,b.display_title AS book_title,NULL AS anchor_json,NULL AS doc_id," +
        "k.source_origin,k.location,k.location_type " +
        "FROM kindle_highlights k JOIN kindle_books b USING(book_id) WHERE k.highlight_id=? AND (k.review_status<>'discarded' OR ?=1)",
        member.item_id, Number(showDone && member.action === 'discard'));
    }
    return this.#s.one<Source>("SELECT '' AS text,a.note_text AS note,a.anchor_json,a.doc_id,NULL AS book_id,NULL AS book_title," +
      "NULL AS source_origin,NULL AS location,NULL AS location_type," +
      "a.rev+COALESCE(m.rev,0) AS rev FROM annotations a LEFT JOIN review_item_meta m ON m.item_id=a.id " +
      "WHERE a.id=? AND a.deleted_at IS NULL AND (COALESCE(m.review_status,'active')<>'discarded' OR ?=1)",
      member.item_id, Number(showDone && member.action === 'discard'));
  }

  private hydrate(ref: Ref): DailyReviewResponse {
    if (ref.exhausted) return { ...ref, items: [] };
    const members = this.#s.all<Member>('SELECT * FROM daily_review_members WHERE local_date=? AND batch_no=? ORDER BY position', ref.localDate, ref.batchNo);
    const items = members.map((member): DailyReviewItem => {
      const row = this.source(member, true);
      const card = row && this.#s.one<{ card_id: string }>("SELECT card_id FROM custom_cards WHERE source_type=? " +
        "AND source_id=? AND deleted_at IS NULL", member.item_type, member.item_id);
      const quote = row?.anchor_json ? (JSON.parse(row.anchor_json) as TextQuoteAnchor).exact : null;
      return { itemType: member.item_type, itemId: member.item_id, status: !row ? 'unavailable' : member.action ? 'done' : 'pending',
        action: member.action, text: quote ?? (row?.text || row?.note || null), note: row?.note ?? null,
        rev: row?.rev ?? member.rev, docId: row?.doc_id ?? null, docTitle: null,
        bookId: row?.book_id ?? null, bookTitle: row?.book_title ?? null, customCardId: card?.card_id ?? null,
        sourceOrigin: row?.source_origin ?? null, sourceUrl: row ? safeSourceUrl(row.location_type, row.location) : null };
    });
    return { ...ref, items };
  }
}

function rank(key: string) {
  let hash = 2166136261;
  for (const c of key) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return hash >>> 0;
}
