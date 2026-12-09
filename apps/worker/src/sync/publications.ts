import type { Store } from '../do/storage.ts';

interface Publication {
  event_seq: number; doc_id: string; column_key: string; source: string; doc_kind: string;
  issue_date: string; commit_sha: string; published_at: string; title: string; excerpt: string;
}

/** D1 stays unavailable to readers until the DO keeps a recovery copy of undispatched publications. */
export async function mirrorPublications(store: Store, db: D1Database, epoch: number) {
  let after = Math.max(store.num('push_cursor_seq'), store.num('publication_mirror_seq'));
  for (;;) {
    const rows = await db.prepare('SELECT * FROM publish_events WHERE projection_epoch=? AND event_seq>? ORDER BY event_seq LIMIT 100')
      .bind(epoch, after).all<Publication>();
    if (!rows.results.length) break;
    after = rows.results.at(-1)!.event_seq;
    store.transaction(() => {
      for (const event of rows.results) {
        if (event.event_seq <= store.num('push_cursor_seq')) continue;
        store.run('INSERT OR IGNORE INTO pending_publications VALUES (?,?)', event.event_seq, JSON.stringify(event));
      }
      store.set('publication_mirror_seq', after);
    });
  }
}

export async function restorePublications(store: Store, db: D1Database, epoch: number) {
  const events = store.all<{ payload_json: string }>('SELECT payload_json FROM pending_publications ORDER BY event_seq');
  for (let at = 0; at < events.length; at += 50) {
    await db.batch(events.slice(at, at + 50).map(row => {
      const e: Publication = JSON.parse(row.payload_json);
      return db.prepare('INSERT OR IGNORE INTO publish_events(event_seq,projection_epoch,doc_id,column_key,source,doc_kind,issue_date,commit_sha,published_at,title,excerpt) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .bind(e.event_seq, epoch, e.doc_id, e.column_key, e.source, e.doc_kind, e.issue_date, e.commit_sha, e.published_at, e.title, e.excerpt);
    }));
  }
}
