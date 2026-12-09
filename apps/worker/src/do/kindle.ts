import { sha256Hex } from '@daily-reader/contract';
import type { KindleBook, KindleBookUpdateRequest, KindleHighlight, KindleHighlightUpdateRequest, KindleHighlightsQuery,
  KindleBooksQuery, KindleImportRequest, KindleImportResponse, KindleSourceOrigin, KindleStatusResponse, ReviewStatus,
  ReviewPage } from '@daily-reader/contract';
import { ApiError, DAY, iso, stableJSON } from '../core.ts';
import type { Store } from './storage.ts';
import type { ReviewOperations } from './reviewOperations.ts';

type Row<T> = Record<string, SqlStorageValue> & T;
export type BookRow = Row<{ book_id: string; raw_title: string; display_title: string; author: string; highlight_count: number;
  last_highlighted_at: string | null; rev: number }>;
type BookWithOrigin = BookRow & { source_origin: KindleSourceOrigin | null };
export type HighlightRow = Row<{ highlight_id: string; book_id: string; text: string; note: string; note_edited: number;
  location: string | null; location_type: string | null; highlighted_at: string | null; source_origin: KindleHighlight['sourceOrigin'];
  review_status: ReviewStatus; review_count: number; next_eligible_at: string | null; rev: number }>;

export function bookRecord(row: BookRow): KindleBook {
  return { bookId: row.book_id, rawTitle: row.raw_title, displayTitle: row.display_title, author: row.author,
    highlightCount: row.highlight_count, lastHighlightedAt: row.last_highlighted_at, rev: row.rev };
}

export function highlightRecord(row: HighlightRow): KindleHighlight {
  return { highlightId: row.highlight_id, bookId: row.book_id, text: row.text, note: row.note, noteEdited: row.note_edited === 1,
    location: row.location, locationType: row.location_type, highlightedAt: row.highlighted_at, sourceOrigin: row.source_origin,
    reviewStatus: row.review_status, reviewCount: row.review_count, nextEligibleAt: row.next_eligible_at, rev: row.rev };
}

export function safeSourceUrl(locationType: string | null, location: string | null): string | null {
  if (locationType !== 'url' || !location || !/^https?:\/\/[^/?#]/i.test(location) ||
      /[\\\s\p{White_Space}\p{Cc}]/u.test(location)) return null;
  const url = URL.parse(location);
  return url?.protocol === 'https:' || url?.protocol === 'http:' ? location : null;
}

function libraryHighlightRecord(row: HighlightRow): KindleHighlight {
  return { ...highlightRecord(row), sourceUrl: safeSourceUrl(row.location_type, row.location) };
}

function libraryBookRecord(row: BookWithOrigin): KindleBook {
  return { ...bookRecord(row), sourceOrigin: row.source_origin };
}

// A book ID is scoped to its source. The existing (book_id, highlight_id) index finds its first highlight.
const booksWithOrigin = 'SELECT b.*,(SELECT k.source_origin FROM kindle_highlights k WHERE k.book_id=b.book_id ' +
  'ORDER BY k.highlight_id LIMIT 1) AS source_origin FROM kindle_books b';

export function reviewCooldown(status: ReviewStatus, now: number) {
  const days = { favorite: 14, active: 30, less: 120, discarded: 0 }[status];
  return days ? iso(now + days * DAY) : null;
}

const norm = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();

function normalizeLocation(location: string | null, locationType: string | null) {
  if (!location) return null;
  if (locationType === 'url') return location.trim();
  return norm(location).replace(/[–—−]/gu, '-').replace(/(\d)[,，](?=\d{3}(?:\D|$))/g, '$1').replace(/\s*-\s*/g, '-');
}

export class KindleLibrary {
  #s: Store;
  #ops: ReviewOperations;
  constructor(store: Store, ops: ReviewOperations) { this.#s = store; this.#ops = ops; }

  status(): KindleStatusResponse {
    const counts = this.#s.one<{ books: number; highlights: number }>(
      "SELECT COUNT(*) AS books,COALESCE(SUM(highlight_count),0) AS highlights FROM kindle_books")!;
    const last = this.#s.meta('kindle_last_import');
    return { bookCount: counts.books, highlightCount: counts.highlights,
      lastSyncedEntry: last ? (JSON.parse(last) as { entry: string | null }).entry : null };
  }

  async import(deviceId: string, payload: KindleImportRequest, now: number, authorize: () => void): Promise<KindleImportResponse> {
    const { batchId, sourceOrigin, lastSyncedEntry } = payload;
    const bookIds = new Map<string, Promise<string>>();
    const [payloadHash, items] = await Promise.all([
      sha256Hex(stableJSON(payload)),
      Promise.all(payload.items.map(async item => {
        const bookKey = item.bookSourceKey.normalize('NFC').trim();
        let book = bookIds.get(bookKey);
        if (!book) {
          book = sha256Hex(JSON.stringify(['kindle_book_v1', sourceOrigin, bookKey])).then(h => 'kb_' + h.slice(0, 32));
          bookIds.set(bookKey, book);
        }
        const bookId = await book;
        const type = item.locationType ? norm(item.locationType).toLowerCase() : null;
        const location = normalizeLocation(item.location, type);
        const locationType = type ?? (location ? 'location' : null);
        const recordKey = item.sourceRecordKey.normalize('NFC').trim();
        const [id, sourceId] = await Promise.all([
          sha256Hex(JSON.stringify(['kindle_highlight_v1', bookId, locationType, location ?? recordKey, norm(item.text)])),
          sha256Hex(JSON.stringify(['kindle_source_v1', sourceOrigin, bookKey, recordKey]))
        ]);
        return { ...item, bookId, bookKey, recordKey, location, locationType, highlightId: 'kh_' + id.slice(0, 32), sourceId };
      }))
    ]);

    return this.#s.transaction(() => {
      authorize();
      const old = this.#s.one<{ payload_hash: string; result_json: string }>(
        'SELECT payload_hash,result_json FROM kindle_import_receipts WHERE device_id=? AND source_origin=? AND batch_id=?',
        deviceId, sourceOrigin, batchId);
      if (old) {
        if (old.payload_hash !== payloadHash) throw new ApiError(409, 'OP_PAYLOAD_MISMATCH', 'Import batch ID has different data');
        return { ...JSON.parse(old.result_json) as KindleImportResponse, replayed: true };
      }

      let inserted = 0, updated = 0;
      let changed = false;
      const at = iso(now), books = new Map<string, { count: number; last: string | null }>();
      for (const item of items) {
        const source = this.#s.one<{ highlight_id: string }>('SELECT highlight_id FROM kindle_sources WHERE source_id=?', item.sourceId);
        if (source && source.highlight_id !== item.highlightId) {
          throw new ApiError(409, 'REV_CONFLICT', 'An import source record identifies a different highlight');
        }
        let book = books.get(item.bookId);
        if (!book) {
          book = { count: 0, last: null };
          books.set(item.bookId, book);
          this.#s.run("INSERT OR IGNORE INTO kindle_books VALUES (?,?,?,?,0,NULL,1,?,?)",
            item.bookId, item.rawTitle, item.rawTitle, item.author, at, at);
        }
        const oldHighlight = this.#s.one<HighlightRow>('SELECT * FROM kindle_highlights WHERE highlight_id=?', item.highlightId);
        if (!oldHighlight) {
          this.#s.run("INSERT INTO kindle_highlights VALUES (?,?,?,?,0,?,?,?,?,'active',0,NULL,NULL,?,1,?,?)",
            item.highlightId, item.bookId, item.text, item.note, item.location, item.locationType, item.highlightedAt,
            sourceOrigin, item.highlightId.slice(3), at, at);
          inserted++;
          book.count++;
        } else {
          const note = !oldHighlight.note_edited && !oldHighlight.note ? item.note : oldHighlight.note;
          const stamp = oldHighlight.highlighted_at ?? item.highlightedAt;
          if (note !== oldHighlight.note || stamp !== oldHighlight.highlighted_at) {
            this.#s.run('UPDATE kindle_highlights SET note=?,highlighted_at=?,rev=rev+1,updated_at=? WHERE highlight_id=?',
              note, stamp, at, item.highlightId);
            updated++;
          }
        }
        if (!source) {
          this.#s.run('INSERT INTO kindle_sources VALUES (?,?,?,?,?,?)',
            item.sourceId, sourceOrigin, item.bookKey, item.recordKey, item.bookId, item.highlightId);
          changed = true;
        }
        const stamp = oldHighlight?.highlighted_at ?? item.highlightedAt;
        if (stamp && (!book.last || stamp > book.last)) book.last = stamp;
      }
      for (const [bookId, book] of books) {
        this.#s.run("UPDATE kindle_books SET highlight_count=highlight_count+?," +
          "last_highlighted_at=CASE WHEN COALESCE(last_highlighted_at,'')<COALESCE(?,'') THEN ? ELSE last_highlighted_at END," +
          "updated_at=?,rev=rev+1 WHERE book_id=? AND (?<>0 OR COALESCE(last_highlighted_at,'')<COALESCE(?,''))",
          book.count, book.last, book.last, at, bookId, book.count, book.last);
      }
      if (lastSyncedEntry !== undefined) {
        const value = JSON.stringify({ sourceOrigin, entry: lastSyncedEntry });
        this.#s.set('kindle_last_import', value);
        this.#s.set('kindle_last_import:' + sourceOrigin, lastSyncedEntry);
      }
      if (changed || inserted || updated || lastSyncedEntry !== undefined) this.#ops.changed();
      const response = { batchId, inserted, updated, replayed: false, ...this.status() };
      this.#s.run('INSERT INTO kindle_import_receipts VALUES (?,?,?,?,?,?)', deviceId, sourceOrigin, batchId, payloadHash, JSON.stringify(response), at);
      return response;
    });
  }

  books(query: KindleBooksQuery): ReviewPage<KindleBook> {
    const limit = query.limit ?? 25;
    const filter = query.sourceOrigin ? ' WHERE source_origin=?' : '';
    const rows = this.#s.all<BookWithOrigin>('SELECT * FROM (' + booksWithOrigin + ' WHERE b.book_id>?)' + filter +
      ' ORDER BY book_id LIMIT ?', query.cursor ?? '', ...(query.sourceOrigin ? [query.sourceOrigin] : []), limit + 1);
    return page(rows.map(libraryBookRecord), limit, item => item.bookId);
  }

  highlights(query: KindleHighlightsQuery): ReviewPage<KindleHighlight> {
    const limit = query.limit ?? 25;
    const conditions = ['highlight_id>?'];
    const params: SqlStorageValue[] = [query.cursor ?? ''];
    if (query.bookId) { conditions.push('book_id=?'); params.push(query.bookId); }
    if (query.status) { conditions.push('review_status=?'); params.push(query.status); }
    if (query.sourceOrigin) { conditions.push('source_origin=?'); params.push(query.sourceOrigin); }
    if (query.q) {
      conditions.push("(instr(lower(text),lower(?))>0 OR instr(lower(note),lower(?))>0)");
      params.push(query.q, query.q);
    }
    const rows = this.#s.all<HighlightRow>("SELECT * FROM kindle_highlights WHERE " + conditions.join(' AND ') +
      " ORDER BY highlight_id LIMIT ?", ...params, limit + 1);
    return page(rows.map(libraryHighlightRecord), limit, item => item.highlightId);
  }

  updateBook(id: string, patch: KindleBookUpdateRequest, now: number) {
    return this.#s.transaction(() => {
      const old = this.#s.one<BookRow>('SELECT * FROM kindle_books WHERE book_id=?', id);
      if (!old) throw new ApiError(404, 'DOC_NOT_FOUND', 'Kindle book is unavailable');
      if (patch.baseRev !== undefined && patch.baseRev !== old.rev) throw new ApiError(409, 'REV_CONFLICT', 'Kindle book changed', { rev: old.rev });
      this.#s.run('UPDATE kindle_books SET display_title=?,rev=rev+1,updated_at=? WHERE book_id=?', patch.displayTitle, iso(now), id);
      this.#ops.changed();
      return libraryBookRecord(this.#s.one<BookWithOrigin>(booksWithOrigin + ' WHERE b.book_id=?', id)!);
    });
  }

  updateHighlight(id: string, patch: KindleHighlightUpdateRequest, now: number) {
    return this.#s.transaction(() => {
      const old = this.#s.one<HighlightRow>('SELECT * FROM kindle_highlights WHERE highlight_id=?', id);
      if (!old) throw new ApiError(404, 'DOC_NOT_FOUND', 'Kindle highlight is unavailable');
      if (patch.baseRev !== undefined && patch.baseRev !== old.rev) throw new ApiError(409, 'REV_CONFLICT', 'Kindle highlight changed', { rev: old.rev });
      const status = patch.reviewStatus ?? old.review_status;
      const eligible = patch.reviewStatus === undefined || status === old.review_status ? old.next_eligible_at :
        status === 'active' ? null : reviewCooldown(status, now);
      this.#s.run('UPDATE kindle_highlights SET note=?,note_edited=?,review_status=?,next_eligible_at=?,rev=rev+1,updated_at=? WHERE highlight_id=?',
        patch.note ?? old.note, patch.note !== undefined ? 1 : old.note_edited, status, eligible, iso(now), id);
      this.#ops.changed();
      return libraryHighlightRecord(this.#s.one<HighlightRow>('SELECT * FROM kindle_highlights WHERE highlight_id=?', id)!);
    });
  }
}

function page<T>(rows: T[], limit: number, key: (item: T) => string): ReviewPage<T> {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? key(items.at(-1)!) : null };
}
