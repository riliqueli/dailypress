import type { ReviewExportEntity, ReviewExportRecord, ReviewExportResponse } from '@daily-reader/contract';
import { ApiError, encoder } from '../core.ts';
import type { Store } from './storage.ts';
import { customRecord, srsRecord } from './flashcards.ts';
import { bookRecord, highlightRecord } from './kindle.ts';
import { readReviewCursor, reviewCursor } from './reviewOperations.ts';

const specs = {
  books: ['kindle_books', 'book_id'],
  highlights: ['kindle_highlights', 'highlight_id'],
  srs: ['srs_states', 'card_id'],
  custom_cards: ['custom_cards', 'card_id'],
  srs_log: ['srs_review_log', "device_id||':'||op_id"],
  kindle_sources: ['kindle_sources', 'source_id'],
  daily_sets: ['daily_review_sets', "local_date||':'||printf('%08d',batch_no)"],
  daily_members: ['daily_review_members', "local_date||':'||printf('%08d',batch_no)||':'||printf('%08d',position)"],
  review_items: ['review_item_meta', 'item_id']
} satisfies Record<ReviewExportEntity, string[]>;

export function exportReview(store: Store, entity: ReviewExportEntity, cursor: string | undefined,
  limit: number, expectedRev?: number): ReviewExportResponse {
  return store.transaction(() => {
    const reviewDataRev = store.num('review_data_rev');
    const previous = cursor ? readReviewCursor<{ entity: ReviewExportEntity; rev: number; after: string }>(cursor) : null;
    if ((cursor && (!previous || previous.entity !== entity || previous.rev !== reviewDataRev ||
        typeof previous.after !== 'string' || previous.after.length > 160)) ||
        (expectedRev !== undefined && expectedRev !== reviewDataRev)) {
      throw new ApiError(409, 'RESYNC_REQUIRED', 'Review data changed during export', { reviewDataRev });
    }
    const [table, key] = specs[entity];
    const cursorRows = store.run('SELECT *,(' + key + ') AS page_key FROM ' + table +
      ' WHERE (' + key + ')>? ORDER BY (' + key + ') LIMIT ?', previous?.after ?? '', limit + 1);
    const items: ReviewExportRecord[] = [];
    let nextCursor = null;
    let after = previous?.after ?? '';
    let budget = 192 * 1024;
    for (const row of cursorRows) {
      const { page_key, ...data } = row;
      const item = mapRecord(entity, data);
      const bytes = encoder.encode(JSON.stringify(item)).byteLength;
      if (items.length >= limit || (items.length > 0 && budget < bytes)) {
        nextCursor = reviewCursor({ entity, rev: reviewDataRev, after });
        break;
      }
      items.push(item);
      budget -= bytes;
      after = String(page_key);
    }
    return { entity, reviewDataRev, items, nextCursor };
  });
}

function mapRecord(entity: ReviewExportEntity, data: Record<string, SqlStorageValue>): ReviewExportRecord {
  switch (entity) {
    case 'books': return bookRecord(data as Parameters<typeof bookRecord>[0]);
    case 'highlights': return { ...camelCase(data), ...highlightRecord(data as Parameters<typeof highlightRecord>[0]) };
    case 'srs': return { ...srsRecord(data as Parameters<typeof srsRecord>[0]), resumeState: data.resume_state };
    case 'custom_cards': return { ...camelCase(data), ...customRecord(data as Parameters<typeof customRecord>[0]) };
    default: return camelCase(data);
  }
}

function camelCase(data: Record<string, SqlStorageValue>) {
  return Object.fromEntries(Object.entries(data).map(([key, value]) =>
    [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), value]));
}
