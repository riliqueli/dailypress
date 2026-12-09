import { sha256Hex } from '@daily-reader/contract';
import type { CustomCardCreateRequest, CustomCardDeleteRequest, CustomCardFields, CustomCardRecord, CustomCardUpdateRequest,
  FlashcardQueueItem, FlashcardQueueQuery, FlashcardQueueResponse, FlashcardRateRequest, FlashcardRateResponse,
  ObsidianFlashcardImportRequest, ObsidianFlashcardImportResponse, ReviewSettings,
  SrsState, TextQuoteAnchor } from '@daily-reader/contract';
import { ApiError, DAY, iso, shanghaiDate, stableJSON, ulid } from '../core.ts';
import type { Store } from './storage.ts';
import type { StudyCatalog } from './studyCatalog.ts';
import { readReviewCursor, reviewCursor, type ReviewOperations } from './reviewOperations.ts';
import { gradeSrs, newSrsState } from './srs.ts';

const activeCards = "SELECT card_id,card_rev,deck,lang,doc_id,sort_order,'study' AS source_type,NULL AS source_id " +
  "FROM study_card_catalog WHERE active=1 AND catalog_rev=? UNION ALL " +
  "SELECT card_id,card_rev,deck,lang,NULL,0,source_type,source_id FROM custom_cards WHERE deleted_at IS NULL";

type Row<T> = Record<string, SqlStorageValue> & T;
type Card = Row<{ card_id: string; card_rev: string; deck: string; lang: string; doc_id: string | null;
  source_type: FlashcardQueueItem['sourceType']; source_id: string | null }>;
type SrsRow = Row<{ card_id: string; state: SrsState['state']; due_at: string | null; ease: number; interval_days: number;
  reps: number; lapses: number; last_reviewed_at: string | null; rev: number; resume_state: SrsState['state'] | null }>;
type QueueRow = Card & Partial<SrsRow>;
type CustomRow = Row<{ card_id: string; card_rev: string; deck: string; lang: string; front: string; back: string;
  extra: string | null; source_type: CustomCardRecord['sourceType']; source_id: string | null; deleted_at: string | null; rev: number }>;
type CountRow = Row<{ deck: string; total: number; due: number; newCount: number; study: number }>;
type Cursor = { catalogRev: number; localDate: string; deck: string; due: [string, string] | null; seenNew: string[] };
type QueueItem = Omit<FlashcardQueueItem, 'front' | 'back' | 'extra' | 'docTitle'> &
  Partial<Pick<FlashcardQueueItem, 'front' | 'back' | 'extra'>>;

export type CatalogQueueResponse = Omit<FlashcardQueueResponse, 'items'> & { items: QueueItem[]; catalogPin: string };

export function srsRecord(row: SrsRow): SrsState {
  return { cardId: row.card_id, state: row.state, dueAt: row.due_at, intervalDays: row.interval_days,
    ease: row.ease, reps: row.reps, lapses: row.lapses, lastReviewedAt: row.last_reviewed_at, rev: row.rev };
}

export function customRecord(row: CustomRow): CustomCardRecord {
  return { cardId: row.card_id, cardRev: row.card_rev, deck: row.deck, lang: row.lang, front: row.front, back: row.back,
    extra: row.extra, sourceType: row.source_type, sourceId: row.source_id, deletedAt: row.deleted_at, rev: row.rev };
}

const DEFAULT_DAILY_NEW_LIMIT = 50;
const MAX_DAILY_NEW_LIMIT = 100;

export class Flashcards {
  #s: Store;
  #catalog: StudyCatalog;
  #ops: ReviewOperations;

  constructor(store: Store, catalog: StudyCatalog, ops: ReviewOperations) {
    this.#s = store; this.#catalog = catalog; this.#ops = ops;
  }

  get settings(): ReviewSettings {
    return { dailyNewLimit: Number(this.#s.meta('daily_new_limit') ?? String(DEFAULT_DAILY_NEW_LIMIT)) };
  }

  changeSettings(settings: ReviewSettings) {
    return this.#s.transaction(() => {
      this.#s.set('daily_new_limit', settings.dailyNewLimit);
      this.#ops.changed();
      return settings;
    });
  }

  private counts(now: number, deck: string | null) {
    return this.#s.all<CountRow>("WITH cards AS (" + activeCards + ") SELECT c.deck,COUNT(*) AS total," +
      "SUM(CASE WHEN s.state IN ('learning','review') AND s.due_at<=? THEN 1 ELSE 0 END) AS due," +
      "SUM(CASE WHEN s.last_reviewed_at IS NULL AND COALESCE(s.state,'new')='new' THEN 1 ELSE 0 END) AS newCount," +
      "SUM(CASE WHEN c.source_type='study' THEN 1 ELSE 0 END) AS study FROM cards c LEFT JOIN srs_states s USING(card_id) " +
      "WHERE (? IS NULL OR c.deck=?) GROUP BY c.deck ORDER BY c.deck",
      this.#catalog.rev, iso(now), deck, deck);
  }

  private reviewedNew(day: string) {
    return this.#s.one<{ n: number }>("SELECT COUNT(*) AS n FROM srs_review_log WHERE local_date=? AND was_new=1", day)!.n;
  }

  summary(now: number) {
    const localDate = shanghaiDate(now);
    const byDeck = this.counts(now, null);
    const dueCount = byDeck.reduce((total, d) => total + d.due, 0);
    const totalStudyCards = byDeck.reduce((total, d) => total + d.study, 0);
    const totalCustomCards = byDeck.reduce((total, d) => total + d.total - d.study, 0);
    const newReviewedToday = this.reviewedNew(localDate);
    const { dailyNewLimit } = this.settings;
    let streakDays = 0;
    let expected = localDate;
    for (const row of this.#s.run("SELECT DISTINCT local_date FROM srs_review_log WHERE local_date<=? ORDER BY local_date DESC", localDate)) {
      if (!streakDays && row.local_date !== expected) expected = shanghaiDate(now - DAY);
      if (row.local_date !== expected) break;
      streakDays++;
      expected = shanghaiDate(Date.parse(expected + 'T16:00:00Z') - DAY - 1);
    }
    return { dueCount, totalStudyCards, totalCustomCards, dailyNewLimit, newReviewedToday,
      newAvailableToday: Math.min(Math.max(0, dailyNewLimit - newReviewedToday), byDeck.reduce((sum, row) => sum + row.newCount, 0)),
      byDeck: byDeck.map(({ deck, total, due, newCount }) => ({ deck, total, due, newCount })),
      streakDays, catalogReady: this.#catalog.ready };
  }

  queue(query: FlashcardQueueQuery, now: number): CatalogQueueResponse {
    return this.#s.transaction(() => {
      this.#catalog.requireReady();
      const localDate = shanghaiDate(now), catalogRev = this.#catalog.rev;
      const deck = query.deck ?? 'all';
      const limit = query.limit ?? 30;
      const dailyNewLimit = this.settings.dailyNewLimit;
      const newReviewedToday = this.reviewedNew(localDate);
      const counts = this.counts(now, deck === 'all' ? null : deck);
      const dueTotal = counts.reduce((n, d) => n + d.due, 0);
      const newRemainingTotal = Math.min(Math.max(0, dailyNewLimit - newReviewedToday), counts.reduce((n, d) => n + d.newCount, 0));
      const cursor = query.cursor ? readReviewCursor<Cursor>(query.cursor) : null;
      if (query.cursor && (!cursor || cursor.localDate !== localDate || cursor.catalogRev !== catalogRev || cursor.deck !== deck ||
          !Array.isArray(cursor.seenNew) || cursor.seenNew.length > MAX_DAILY_NEW_LIMIT || cursor.seenNew.some(id => typeof id !== 'string' || id.length > 100) ||
          (cursor.due !== null && (!Array.isArray(cursor.due) || cursor.due.length !== 2 || cursor.due.some(v => typeof v !== 'string' || v.length > 100))))) {
        throw new ApiError(409, 'RESYNC_REQUIRED', 'Review queue cursor expired');
      }
      const seenNew = cursor?.seenNew ?? [];
      const start = cursor?.due ?? ['', ''];
      const filter = deck === 'all' ? null : deck;
      const due = this.#s.all<QueueRow>("WITH cards AS (" + activeCards + ") SELECT c.*,s.state,s.due_at,s.interval_days,s.ease," +
        "s.reps,s.lapses,s.last_reviewed_at,s.rev,s.resume_state FROM srs_states s JOIN cards c USING(card_id) " +
        "WHERE s.state IN ('learning','review') AND s.due_at<=? AND (s.due_at,s.card_id)>(?,?) " +
        "AND (? IS NULL OR c.deck=?) ORDER BY s.due_at,s.card_id LIMIT ?",
        catalogRev, iso(now), ...start, filter, filter, limit + 1);
      const moreDue = due.length > limit;
      const picked = due.slice(0, limit);
      const freshBudget = Math.max(0, Math.min(limit - picked.length, query.newLimit ?? dailyNewLimit, newRemainingTotal, MAX_DAILY_NEW_LIMIT - seenNew.length));
      const fresh = freshBudget === 0 ? [] : this.#s.all<Card>("WITH cards AS (" + activeCards + "), ranked AS (" +
        "SELECT c.*,ROW_NUMBER() OVER(PARTITION BY c.deck ORDER BY c.doc_id,c.sort_order,c.card_id) AS turn FROM cards c " +
        "LEFT JOIN srs_states s USING(card_id) WHERE s.last_reviewed_at IS NULL AND COALESCE(s.state,'new')='new' " +
        "AND (? IS NULL OR c.deck=?) AND c.card_id NOT IN (SELECT value FROM json_each(?))) " +
        "SELECT * FROM ranked ORDER BY turn,deck,card_id LIMIT ?",
        catalogRev, filter, filter, JSON.stringify(seenNew), freshBudget + 1);
      const selectedNew = fresh.slice(0, freshBudget);
      const last = picked.at(-1);
      const nextSeen = [...seenNew, ...selectedNew.map(row => row.card_id)];
      const moreNew = (query.newLimit ?? dailyNewLimit) > 0 && nextSeen.length < Math.min(newRemainingTotal, MAX_DAILY_NEW_LIMIT) &&
        (fresh.length > freshBudget || (freshBudget === 0 && picked.length === limit));
      const hasMore = moreDue || moreNew;
      return { catalogRev, catalogPin: this.#catalog.pin!, localDate, dailyNewLimit, newReviewedToday, dueTotal, newRemainingTotal, hasMore,
        nextCursor: hasMore ? reviewCursor({ catalogRev, localDate, deck,
          due: last ? [last.due_at!, last.card_id] : cursor?.due ?? null, seenNew: nextSeen }) : null,
        items: [...picked, ...selectedNew].map((row: QueueRow) => {
          const item = { cardId: row.card_id, cardRev: row.card_rev, deck: row.deck, lang: row.lang,
            docId: row.doc_id, sourceId: row.source_id, sourceType: row.source_type,
            srsState: row.rev === undefined ? newSrsState(row.card_id) : srsRecord(row as SrsRow) };
          if (row.source_type === 'study') return item;
          const custom = this.#s.one<CustomRow>('SELECT * FROM custom_cards WHERE card_id=?', row.card_id)!;
          return { ...item, front: custom.front, back: custom.back, extra: custom.extra };
        })
      };
    });
  }

  rate(deviceId: string, input: FlashcardRateRequest, now: number, authorize: () => void): Promise<FlashcardRateResponse> {
    return this.#ops.once(deviceId, input.opId, ['rate', input], now, authorize, () => {
      this.#catalog.requireReady();
      const card = this.#s.one<Card>("WITH cards AS (" + activeCards + ") SELECT * FROM cards WHERE card_id=?", this.#catalog.rev, input.cardId);
      if (!card) throw new ApiError(404, 'DOC_NOT_FOUND', 'Flashcard is unavailable');
      const row = this.#s.one<SrsRow>('SELECT * FROM srs_states WHERE card_id=?', input.cardId);
      const old = row ? srsRecord(row) : newSrsState(input.cardId);
      if (card.card_rev !== input.cardRev || old.rev !== input.baseSrsRev) {
        throw new ApiError(409, 'REV_CONFLICT', 'Flashcard revision changed', { cardRev: card.card_rev, srsState: old });
      }
      const localDate = shanghaiDate(now);
      let resume = row?.resume_state ?? null;
      let next = old;
      if (typeof input.rating === 'number') {
        if (old.state === 'suspended') throw new ApiError(409, 'REV_CONFLICT', 'Flashcard is suspended');
        const isNew = old.lastReviewedAt === null;
        if (isNew && this.reviewedNew(localDate) >= this.settings.dailyNewLimit) {
          throw new ApiError(409, 'REVIEW_NEW_LIMIT_REACHED', 'New card allowance exhausted');
        }
        next = gradeSrs(old, input.rating, now);
        this.#s.run("INSERT INTO srs_review_log VALUES (?,?,?,?,?,?,?,?,?)", deviceId, input.opId, input.cardId,
          localDate, input.rating, Number(isNew), old.intervalDays, next.intervalDays, iso(now));
      } else if (input.rating === 'suspend' && old.state !== 'suspended') {
        resume = old.state;
        next = { ...old, state: 'suspended', rev: old.rev + 1 };
      } else if (input.rating === 'unsuspend' && old.state === 'suspended') {
        next = { ...old, state: resume ?? 'new', rev: old.rev + 1 };
        resume = null;
      }
      if (next !== old) {
        this.#s.run("INSERT INTO srs_states VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(card_id) DO UPDATE SET state=excluded.state," +
          "due_at=excluded.due_at,interval_days=excluded.interval_days,ease=excluded.ease,reps=excluded.reps,lapses=excluded.lapses," +
          "last_reviewed_at=excluded.last_reviewed_at,rev=excluded.rev,resume_state=excluded.resume_state,updated_at=excluded.updated_at",
          next.cardId, next.state, next.dueAt, next.intervalDays, next.ease, next.reps, next.lapses, next.lastReviewedAt,
          next.rev, resume, iso(now));
        this.#ops.changed();
      }
      const { dueCount, newReviewedToday, newAvailableToday } = this.summary(now);
      return { srsState: next, localDate, dueTotal: dueCount, newReviewedToday, newRemainingTotal: newAvailableToday };
    });
  }

  create(deviceId: string, input: CustomCardCreateRequest, now: number, authorize: () => void) {
    return this.#ops.once(deviceId, input.opId, ['create', input], now, authorize, () => {
      const sourceId = input.sourceId ?? null;
      const prior = sourceId ? this.#s.one<CustomRow>(
        "SELECT * FROM custom_cards WHERE source_type=? AND source_id=? AND deleted_at IS NULL", input.sourceType, sourceId) : undefined;
      if (prior) return customRecord(prior);
      let defaultFields: Partial<CustomCardFields> = {};
      if (input.sourceType === 'kindle') {
        const source = this.#s.one<{ text: string; note: string }>('SELECT text,note FROM kindle_highlights WHERE highlight_id=?', sourceId);
        if (!source) throw new ApiError(404, 'DOC_NOT_FOUND', 'Kindle highlight is unavailable');
        defaultFields = { deck: 'Kindle', front: excerpt(source.text), back: excerpt(source.note || source.text) };
      }
      if (input.sourceType === 'annotation') {
        const source = this.#s.one<{ anchor_json: string | null; note_text: string }>(
          "SELECT anchor_json,note_text FROM annotations WHERE id=? AND deleted_at IS NULL", sourceId);
        if (!source) throw new ApiError(404, 'DOC_NOT_FOUND', 'Annotation is unavailable');
        const quote = source.anchor_json ? (JSON.parse(source.anchor_json) as TextQuoteAnchor).exact : '';
        defaultFields = { deck: '日报批注', front: excerpt(quote || source.note_text), back: excerpt(source.note_text || quote) };
      }
      const fields = { deck: '自定义', lang: 'zh-CN', extra: null, ...defaultFields, ...input };
      if (!fields.front || !fields.back) throw new ApiError(400, 'INVALID_REQUEST', 'Card front and back are required');
      const cardId = 'custom:' + ulid(now), cardRev = '0000000000000001', at = iso(now);
      this.#s.run("INSERT INTO custom_cards VALUES (?,?,?,?,?,?,?,?,?,NULL,1,?,?)", cardId,
        fields.deck, fields.lang, fields.front, fields.back, fields.extra, cardRev, input.sourceType, sourceId, at, at);
      this.#ops.changed();
      return customRecord(this.#s.one<CustomRow>('SELECT * FROM custom_cards WHERE card_id=?', cardId)!);
    });
  }

  edit(deviceId: string, cardId: string, input: CustomCardUpdateRequest | CustomCardDeleteRequest,
    remove: boolean, now: number, authorize: () => void) {
    return this.#ops.once(deviceId, input.opId, [remove ? 'delete' : 'edit', cardId, input], now, authorize, () => {
      const row = this.#s.one<CustomRow>("SELECT * FROM custom_cards WHERE card_id=? AND deleted_at IS NULL", cardId);
      if (!row) throw new ApiError(404, 'DOC_NOT_FOUND', 'Custom card is unavailable');
      if (row.rev !== input.baseRev) throw new ApiError(409, 'REV_CONFLICT', 'Custom card revision changed', { rev: row.rev });
      const fields = { ...customRecord(row), ...input };
      const rev = row.rev + 1;
      const at = iso(now);
      this.#s.run("UPDATE custom_cards SET deck=?,lang=?,front=?,back=?,extra=?,rev=?,card_rev=?,deleted_at=?,updated_at=? WHERE card_id=?",
        fields.deck, fields.lang, fields.front, fields.back, fields.extra, rev, rev.toString(16).padStart(16, '0'), remove ? at : null, at, cardId);
      this.#ops.changed();
      return customRecord(this.#s.one<CustomRow>('SELECT * FROM custom_cards WHERE card_id=?', cardId)!);
    });
  }

  async importObsidian(
    deviceId: string,
    payload: ObsidianFlashcardImportRequest,
    now: number,
    authorize: () => void
  ): Promise<ObsidianFlashcardImportResponse> {
    const sourceOrigin = 'obsidian_flashcard';
    const payloadHash = await sha256Hex(stableJSON(payload));
    return this.#s.transaction(() => {
      authorize();
      const old = this.#s.one<{ payload_hash: string; result_json: string }>(
        'SELECT payload_hash,result_json FROM kindle_import_receipts WHERE device_id=? AND source_origin=? AND batch_id=?',
        deviceId, sourceOrigin, payload.batchId
      );
      if (old) {
        if (old.payload_hash !== payloadHash) {
          throw new ApiError(409, 'OP_PAYLOAD_MISMATCH', 'Import batch ID has different data');
        }
        return { ...JSON.parse(old.result_json) as ObsidianFlashcardImportResponse, replayed: true };
      }

      let inserted = 0, updated = 0, deleted = 0;
      const at = iso(now);
      for (const item of payload.items) {
        const existing = this.#s.one<CustomRow>(
          "SELECT * FROM custom_cards WHERE source_type='obsidian' AND source_id=? ORDER BY deleted_at IS NOT NULL, updated_at DESC LIMIT 1",
          item.sourceKey
        );
        if (item.deleted) {
          if (existing && existing.deleted_at === null) {
            const rev = existing.rev + 1;
            this.#s.run(
              "UPDATE custom_cards SET deleted_at=?,rev=?,card_rev=?,updated_at=? WHERE card_id=?",
              at, rev, rev.toString(16).padStart(16, '0'), at, existing.card_id
            );
            deleted++;
          }
          continue;
        }
        const extra = item.extra ?? null;
        if (existing && existing.deleted_at === null) {
          if (
            existing.deck === item.deck &&
            existing.lang === item.lang &&
            existing.front === item.front &&
            existing.back === item.back &&
            (existing.extra ?? null) === extra
          ) {
            continue;
          }
          const rev = existing.rev + 1;
          this.#s.run(
            "UPDATE custom_cards SET deck=?,lang=?,front=?,back=?,extra=?,rev=?,card_rev=?,updated_at=? WHERE card_id=?",
            item.deck, item.lang, item.front, item.back, extra, rev, rev.toString(16).padStart(16, '0'), at, existing.card_id
          );
          updated++;
        } else if (existing) {
          const rev = existing.rev + 1;
          this.#s.run(
            "UPDATE custom_cards SET deck=?,lang=?,front=?,back=?,extra=?,deleted_at=NULL,rev=?,card_rev=?,updated_at=? WHERE card_id=?",
            item.deck, item.lang, item.front, item.back, extra, rev, rev.toString(16).padStart(16, '0'), at, existing.card_id
          );
          inserted++;
        } else {
          const cardId = 'custom:' + ulid(now);
          this.#s.run(
            "INSERT INTO custom_cards VALUES (?,?,?,?,?,?,?,?,?,NULL,1,?,?)",
            cardId, item.deck, item.lang, item.front, item.back, extra, '0000000000000001', 'obsidian', item.sourceKey, at, at
          );
          inserted++;
        }
      }
      if (inserted || updated || deleted) this.#ops.changed();
      const totalObsidianCards = this.#s.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM custom_cards WHERE source_type='obsidian' AND deleted_at IS NULL"
      )!.n;
      const response: ObsidianFlashcardImportResponse = {
        batchId: payload.batchId, inserted, updated, deleted, replayed: false, totalObsidianCards
      };
      this.#s.run(
        'INSERT INTO kindle_import_receipts VALUES (?,?,?,?,?,?)',
        deviceId, sourceOrigin, payload.batchId, payloadHash, JSON.stringify(response), at
      );
      return response;
    });
  }
}

function excerpt(text: string) { return Array.from(text).slice(0, 2000).join('').trim(); }
