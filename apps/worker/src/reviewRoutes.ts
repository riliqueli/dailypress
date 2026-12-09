import type { CustomCardCreateRequest, CustomCardFields, DailyReviewAction, KindleImportItem, KindleImportRequest,
  ObsidianFlashcardImportItem, ObsidianFlashcardImportRequest, ReviewExportEntity, ReviewStatus, SrsRating } from '@daily-reader/contract';
import { KINDLE_SOURCE_ORIGINS } from '@daily-reader/contract';
import { ApiError, bodyOf, encoder, hex, input, int, json, record, validId } from './core.ts';
import type { ReviewCommand } from './do/reviewCommands.ts';
import type { CatalogQueueResponse } from './do/flashcards.ts';
import type { DailyReviewResponse, FlashcardQueueResponse } from '@daily-reader/contract';

const statuses: readonly ReviewStatus[] = ['active', 'favorite', 'less', 'discarded'];
const actions: readonly DailyReviewAction[] = ['keep', 'favorite', 'less', 'discard'];
const exportsAllowed: readonly ReviewExportEntity[] = [
  'books', 'highlights', 'srs', 'custom_cards', 'srs_log', 'kindle_sources', 'daily_sets', 'daily_members', 'review_items'
];

function oneOf<T extends string>(value: unknown, list: readonly T[], label: string): T {
  input(typeof value === 'string' && list.some(option => option === value), 'Invalid ' + label);
  return value as T;
}
function bounded(value: unknown, label: string, n: number, empty = false): string {
  input(typeof value === 'string' && value.length <= n && encoder.encode(value).byteLength <= n &&
    (empty || value.trim().length > 0) && !value.includes('\0'), 'Invalid ' + label);
  return value;
}
function optional(value: unknown, label: string, n: number): string | undefined {
  return value === undefined || value === null ? undefined : bounded(value, label, n);
}
function nullable(value: unknown, label: string, n: number): string | null {
  return optional(value, label, n) ?? null;
}
function uint(value: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  input(int(value, min, max), 'Invalid ' + label);
  return value;
}
function numberQuery(query: URLSearchParams, key: string, fallback: number, min: number, max: number) {
  const raw = query.get(key);
  if (raw === null) return fallback;
  input(/^\d{1,9}$/.test(raw), 'Invalid ' + key);
  return uint(Number(raw), key, min, max);
}
function opId(body: Record<string, unknown>) {
  input(validId(body.opId), 'Invalid opId');
  return body.opId;
}
function day(value: unknown) {
  input(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'Invalid localDate');
  const date = new Date(value + 'T00:00:00Z');
  input(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value, 'Invalid localDate');
  return value;
}

const bookIdPattern = /^kb_[0-9a-f]{32}$/;
const highlightIdPattern = /^kh_[0-9a-f]{32}$/;
const customIdPattern = /^custom:[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const studyIdPattern = /^study_v1:[0-7][0-9A-HJKMNP-TV-Z]{25}:[0-9a-f]{32}$/;
function matchingId(value: unknown, pattern: RegExp, label: string) {
  input(typeof value === 'string' && pattern.test(value), 'Invalid ' + label);
  return value;
}

function cardFields(b: Record<string, unknown>): Partial<CustomCardFields> {
  return {
    ...(b.deck === undefined ? {} : { deck: bounded(b.deck, 'deck', 120).trim() }),
    ...(b.lang === undefined ? {} : { lang: bounded(b.lang, 'lang', 35).trim() }),
    ...(b.front === undefined ? {} : { front: bounded(b.front, 'front', 12000) }),
    ...(b.back === undefined ? {} : { back: bounded(b.back, 'back', 24000) }),
    ...(b.extra === undefined ? {} : { extra: nullable(b.extra, 'extra', 12000) })
  };
}

async function kindleImport(request: Request): Promise<KindleImportRequest> {
  const b = await bodyOf(request, 400_000);
  const batchId = bounded(b.batchId, 'batchId', 128).trim();
  const sourceOrigin = oneOf(b.sourceOrigin, KINDLE_SOURCE_ORIGINS, 'sourceOrigin');
  input(Array.isArray(b.items) && b.items.length > 0 && b.items.length <= 200, 'Import batch must contain 1–200 highlights');
  const items = b.items.map(raw => {
    const item = record(raw);
    let highlightedAt = nullable(item.highlightedAt, 'highlightedAt', 40);
    if (highlightedAt !== null) {
      input(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(highlightedAt), 'Invalid highlightedAt');
      day(highlightedAt.slice(0, 10));
      const time = Date.parse(highlightedAt);
      input(Number.isFinite(time), 'Invalid highlightedAt');
      highlightedAt = new Date(time).toISOString();
    }
    const location = nullable(item.location, 'location', 1024);
    const locationType = nullable(item.locationType, 'locationType', 40);
    return { bookSourceKey: bounded(item.bookSourceKey, 'bookSourceKey', 300).trim(),
      rawTitle: bounded(item.rawTitle, 'rawTitle', 600), author: bounded(item.author ?? '', 'author', 400, true),
      text: bounded(item.text, 'text', 40_000), note: bounded(item.note ?? '', 'note', 16_000, true),
      location, locationType, highlightedAt, sourceRecordKey: bounded(item.sourceRecordKey, 'sourceRecordKey', 300).trim()
    } satisfies KindleImportItem;
  });
  const lastSyncedEntry = optional(b.lastSyncedEntry, 'lastSyncedEntry', 512);
  return { batchId, sourceOrigin, items, ...(lastSyncedEntry === undefined ? {} : { lastSyncedEntry }) };
}

async function obsidianFlashcardsImport(request: Request): Promise<ObsidianFlashcardImportRequest> {
  const b = await bodyOf(request, 400_000);
  const batchId = bounded(b.batchId, 'batchId', 128).trim();
  input(Array.isArray(b.items) && b.items.length > 0 && b.items.length <= 200, 'Import batch must contain 1–200 flashcards');
  const items = b.items.map(raw => {
    const item = record(raw);
    const sourceKey = bounded(item.sourceKey, 'sourceKey', 200).trim();
    const deleted = item.deleted === undefined ? false : (input(typeof item.deleted === 'boolean', 'Invalid deleted'), item.deleted);
    if (deleted) {
      return { sourceKey, deck: '', lang: 'zh-CN', front: '', back: '', extra: null, deleted: true } satisfies ObsidianFlashcardImportItem;
    }
    return {
      sourceKey,
      deck: bounded(item.deck, 'deck', 120).trim(),
      lang: bounded(item.lang ?? 'zh-CN', 'lang', 35).trim(),
      front: bounded(item.front, 'front', 12000),
      back: bounded(item.back, 'back', 24000),
      extra: nullable(item.extra, 'extra', 12000),
      deleted: false
    } satisfies ObsidianFlashcardImportItem;
  });
  return { batchId, items };
}

export async function parseReviewRoute(request: Request, url: URL): Promise<ReviewCommand> {
  const { pathname: path, searchParams: q } = url;
  const { method } = request;
  if (method === 'GET' && path === '/v1/agent/kindle/status') return { action: 'kindle.status' };
  if (method === 'POST' && path === '/v1/agent/kindle/import') return { action: 'kindle.import', body: await kindleImport(request) };
  if (method === 'POST' && path === '/v1/agent/kindle/flashcards/import') {
    return { action: 'obsidian.flashcards.import', body: await obsidianFlashcardsImport(request) };
  }

  if (method === 'GET' && path === '/v1/review/summary') return { action: 'review.summary' };
  if (method === 'GET' && path === '/v1/review/flashcards/queue') {
    return { action: 'review.queue', query: { deck: optional(q.get('deck'), 'deck', 120),
      newLimit: q.has('newLimit') ? numberQuery(q, 'newLimit', 50, 0, 100) : undefined,
      limit: numberQuery(q, 'limit', 30, 1, 100), cursor: optional(q.get('cursor'), 'cursor', 16_000) } };
  }
  if (method === 'PATCH' && path === '/v1/review/settings') {
    const b = await bodyOf(request, 4096);
    return { action: 'review.settings', body: { dailyNewLimit: uint(b.dailyNewLimit, 'dailyNewLimit', 0, 100) } };
  }
  if (method === 'POST' && path === '/v1/review/flashcards/rate') {
    const b = await bodyOf(request, 4096);
    input(b.rating === 'suspend' || b.rating === 'unsuspend' || int(b.rating, 1, 4), 'Invalid rating');
    input(hex(b.cardRev, 16), 'Invalid cardRev');
    const cardId = typeof b.cardId === 'string' && customIdPattern.test(b.cardId)
      ? b.cardId : matchingId(b.cardId, studyIdPattern, 'cardId');
    return { action: 'review.rate', body: { opId: opId(b), cardId, cardRev: b.cardRev,
      baseSrsRev: uint(b.baseSrsRev, 'baseSrsRev', 0), rating: b.rating as SrsRating } };
  }
  if (method === 'POST' && path === '/v1/review/flashcards/custom') {
    const b = await bodyOf(request, 64_000);
    const sourceType = oneOf(b.sourceType, ['kindle', 'annotation', 'manual'] as const, 'sourceType');
    const body: CustomCardCreateRequest = { opId: opId(b), sourceType, ...cardFields(b) };
    if (sourceType === 'kindle') body.sourceId = matchingId(b.sourceId, highlightIdPattern, 'sourceId');
    if (sourceType === 'annotation') {
      input(validId(b.sourceId), 'Invalid annotation sourceId');
      body.sourceId = b.sourceId;
    }
    if (sourceType === 'manual') input(b.sourceId === undefined || b.sourceId === null, 'Manual cards have no sourceId');
    return { action: 'review.custom.create', body };
  }
  const custom = /^\/v1\/review\/flashcards\/custom\/([^/]+)$/.exec(path);
  if (custom && (method === 'PATCH' || method === 'DELETE')) {
    const id = matchingId(custom[1], customIdPattern, 'cardId');
    const b = await bodyOf(request, method === 'DELETE' ? 4096 : 64_000);
    const base = { opId: opId(b), baseRev: uint(b.baseRev, 'baseRev', 1) };
    if (method === 'DELETE') return { action: 'review.custom.delete', id, body: base };
    const fields = cardFields(b);
    input(Object.keys(fields).length > 0, 'No card changes');
    return { action: 'review.custom.edit', id, body: { ...base, ...fields } };
  }
  if (method === 'GET' && path === '/v1/review/daily') return { action: 'review.daily', size: numberQuery(q, 'size', 8, 1, 12) };
  if (method === 'POST' && path === '/v1/review/daily/next-batch') {
    const b = await bodyOf(request, 4096);
    return { action: 'review.daily.next', body: { opId: opId(b), localDate: day(b.localDate),
      expectedBatchNo: uint(b.expectedBatchNo, 'expectedBatchNo', 0), ...(b.size === undefined ? {} : { size: uint(b.size, 'size', 1, 12) }) } };
  }
  if (method === 'POST' && path === '/v1/review/daily/action') {
    const b = await bodyOf(request, 4096);
    const itemType = oneOf(b.itemType, ['kindle', 'annotation'] as const, 'itemType');
    const itemId = b.itemId;
    if (itemType === 'kindle') matchingId(itemId, highlightIdPattern, 'itemId');
    else input(validId(itemId), 'Invalid annotation ID');
    return { action: 'review.daily.action', body: { opId: opId(b), localDate: day(b.localDate),
      batchNo: uint(b.batchNo, 'batchNo', 1), itemType, itemId: itemId as string,
      action: oneOf(b.action, actions, 'action'), expectedRev: uint(b.expectedRev, 'expectedRev', 1) } };
  }
  if (method === 'GET' && path === '/v1/review/export') {
    return { action: 'review.export', entity: oneOf(q.get('entity'), exportsAllowed, 'entity'),
      cursor: optional(q.get('cursor'), 'cursor', 1000), limit: numberQuery(q, 'limit', 25, 1, 100),
      expectedRev: q.has('reviewDataRev') ? numberQuery(q, 'reviewDataRev', 0, 0, Number.MAX_SAFE_INTEGER) : undefined };
  }
  if (method === 'GET' && path === '/v1/kindle/books') {
    const cursor = q.get('cursor'), sourceOrigin = q.get('sourceOrigin');
    return { action: 'kindle.books', query: { cursor: cursor === null ? undefined : matchingId(cursor, bookIdPattern, 'cursor'),
      sourceOrigin: sourceOrigin === null ? undefined : oneOf(sourceOrigin, KINDLE_SOURCE_ORIGINS, 'sourceOrigin'),
      limit: numberQuery(q, 'limit', 25, 1, 100) } };
  }
  if (method === 'GET' && path === '/v1/kindle/highlights') {
    const cursor = q.get('cursor'), book = q.get('bookId'), status = q.get('status'), sourceOrigin = q.get('sourceOrigin');
    return { action: 'kindle.highlights', query: { cursor: cursor === null ? undefined : matchingId(cursor, highlightIdPattern, 'cursor'),
      bookId: book === null ? undefined : matchingId(book, bookIdPattern, 'bookId'),
      status: status === null || status === '' ? undefined : oneOf(status, statuses, 'status'),
      sourceOrigin: sourceOrigin === null ? undefined : oneOf(sourceOrigin, KINDLE_SOURCE_ORIGINS, 'sourceOrigin'),
      q: q.get('q')?.trim() ? optional(q.get('q'), 'q', 160)?.trim() : undefined, limit: numberQuery(q, 'limit', 25, 1, 50) } };
  }
  const book = /^\/v1\/kindle\/books\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && book) {
    const b = await bodyOf(request, 4096);
    return { action: 'kindle.book.update', id: matchingId(book[1], bookIdPattern, 'bookId'),
      body: { displayTitle: bounded(b.displayTitle, 'displayTitle', 600).trim(),
        ...(b.baseRev === undefined ? {} : { baseRev: uint(b.baseRev, 'baseRev', 1) }) } };
  }
  const highlight = /^\/v1\/kindle\/highlights\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && highlight) {
    const b = await bodyOf(request, 24_000);
    input(b.note !== undefined || b.reviewStatus !== undefined, 'No highlight changes');
    return { action: 'kindle.highlight.update', id: matchingId(highlight[1], highlightIdPattern, 'highlightId'), body: {
      ...(b.note === undefined ? {} : { note: bounded(b.note, 'note', 16_000, true) }),
      ...(b.reviewStatus === undefined ? {} : { reviewStatus: oneOf(b.reviewStatus, statuses, 'reviewStatus') }),
      ...(b.baseRev === undefined ? {} : { baseRev: uint(b.baseRev, 'baseRev', 1) })
    } };
  }
  throw new ApiError(404, 'DOC_NOT_FOUND', 'Unknown review route');
}

export async function hydrateReviewResponse(db: D1Database, command: ReviewCommand, response: Response) {
  if (!response.ok) return response;
  if (command.action === 'review.queue') {
    const { items, catalogPin, ...rest } = await response.json() as CatalogQueueResponse;
    const study = items.filter(item => item.sourceType === 'study');
    const rows = study.length ? (await db.prepare(
      "SELECT f.card_id,f.card_rev,f.doc_id,f.front,f.back,f.extra,d.title FROM flashcards f JOIN documents d USING(doc_id) " +
      "JOIN flashcard_doc_state s USING(doc_id) JOIN projection_meta m ON m.key='flashcards_backfill_v1' AND m.value=? " +
      "WHERE d.deleted_at IS NULL AND s.source_rev=d.base_display_rev AND s.extract_version=f.extract_version " +
      "AND s.projection_epoch=CAST((SELECT value FROM projection_meta WHERE key='projection_epoch') AS INTEGER) " +
      "AND (SELECT value FROM projection_meta WHERE key='full_manifest_verified')='1' " +
      "AND f.card_id IN (SELECT value FROM json_each(?))").bind(catalogPin, JSON.stringify(study.map(item => item.cardId)))
      .all<{ card_id: string; card_rev: string; doc_id: string; front: string; back: string; extra: string | null; title: string }>()).results : [];
    const indexed = new Map(rows.map(row => [row.card_id, row]));
    const result: FlashcardQueueResponse = { ...rest, items: items.map(item => {
      if (item.sourceType !== 'study') return { ...item, front: item.front!, back: item.back!, extra: item.extra ?? null, docTitle: null };
      const row = indexed.get(item.cardId);
      if (!row || row.card_rev !== item.cardRev || row.doc_id !== item.docId) {
        throw new ApiError(503, 'PROJECTION_NOT_READY', 'Study flashcard projection changed. Reload the queue.');
      }
      return { ...item, front: row.front, back: row.back, extra: row.extra, docTitle: row.title };
    }) };
    return json(result);
  }
  if (command.action === 'review.daily' || command.action === 'review.daily.next' || command.action === 'review.daily.action') {
    const batch = await response.json() as DailyReviewResponse;
    const ids = [...new Set(batch.items.flatMap(item => item.docId ? [item.docId] : []))];
    if (!ids.length) return json(batch);
    const rows = await db.prepare("SELECT doc_id,title FROM documents WHERE deleted_at IS NULL AND doc_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(ids)).all<{ doc_id: string; title: string }>();
    const titles = new Map(rows.results.map(row => [row.doc_id, row.title]));
    return json({ ...batch, items: batch.items.map(item => ({ ...item, docTitle: item.docId ? titles.get(item.docId) ?? null : null })) });
  }
  return response;
}
