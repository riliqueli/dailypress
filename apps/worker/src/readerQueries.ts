import { SEARCH_BOUNDARY_TOKEN, SEARCH_NORM_VERSION, sha256Hex } from '@daily-reader/contract';
import type { ColumnKey, ColumnEditionGroup, DocKind, DocLinkItem, DocSummary, DocumentDetail,
  EditionDay, EditionsResponse, PairStatus, SearchResponse, SourceKey } from '@daily-reader/contract';
import { ApiError, DAY, input, readToken, secret, signToken } from './core.ts';
import type { Env } from './core.ts';
import { isCalendarDate, segmentSearchText } from '@daily-reader/parser';
import { snippetFor } from './searchSnippet.ts';

interface DocRow {
  doc_id: string; repo_path: string; column_key: ColumnKey; source: SourceKey; doc_kind: DocKind;
  issue_date: string | null; title: string; excerpt: string; banner_url: string | null; pair_of_doc_id: string | null;
  pair_status: PairStatus; tags_json: string; has_math: number; has_callout: number; has_table: number;
  display_rev: string; content_rev: string; deleted_at: string | null; git_blob_sha: string; body_md: string; canonical_text: string;
}
const summaryFields = 'doc_id,repo_path,column_key,source,doc_kind,issue_date,title,excerpt,banner_url,pair_of_doc_id,pair_status,tags_json,has_math,has_callout,has_table,display_rev,content_rev,deleted_at';
function summary(row: DocRow): DocSummary {
  return { docId: row.doc_id, repoPath: row.repo_path, column: row.column_key, source: row.source, docKind: row.doc_kind,
    issueDate: row.issue_date, title: row.title, excerpt: row.excerpt, bannerUrl: row.banner_url, pairOfDocId: row.pair_of_doc_id,
    pairStatus: row.pair_status, tags: JSON.parse(row.tags_json), hasMath: Boolean(row.has_math), hasCallout: Boolean(row.has_callout),
    hasTable: Boolean(row.has_table), displayRev: row.display_rev, contentRev: row.content_rev, deletedAt: row.deleted_at };
}
function intDate(url: URL, name: string) {
  const value = url.searchParams.get(name);
  input(!value || isCalendarDate(value), 'Invalid calendar date');
  return value;
}
function range(url: URL, required = false) {
  const from = intDate(url, 'from'), to = intDate(url, 'to');
  input((!required || (from && to)) && (!from || !to || from <= to), 'Invalid date range');
  return { from, to };
}

export async function readProjection(db: D1Database) {
  const rows = await db.prepare("SELECT key,value FROM projection_meta WHERE key IN ('full_manifest_verified','projection_epoch','projection_revision')")
    .all<{ key: string; value: string }>();
  const values = Object.fromEntries(rows.results.map(r => [r.key, r.value]));
  if (values.full_manifest_verified !== '1') throw new ApiError(503, 'PROJECTION_NOT_READY', 'Vault projection is being prepared');
  return { epoch: Number(values.projection_epoch), revision: Number(values.projection_revision) };
}
async function stillCurrent(db: D1Database, before: Awaited<ReturnType<typeof readProjection>>) {
  const after = await readProjection(db);
  if (after.epoch !== before.epoch || after.revision !== before.revision) {
    throw new ApiError(503, 'PROJECTION_NOT_READY', 'Projection changed during read');
  }
}

const columns: ColumnKey[] = ['art', 'news', 'study'];
function group(column: ColumnKey): ColumnEditionGroup {
  return { column, claudeGroup: { primaries: [], deepReadings: [] },
    gptGroup: { primaries: [], deepReadings: [] }, geminiSupplementGroup: { primaries: [], deepReadings: [] },
    readyPrimaryCount: 0, expectedPrimaryCount: 3 };
}

export async function editions(db: D1Database, url: URL): Promise<EditionsResponse> {
  const { from, to } = range(url, true);
  input(Date.parse(to!) - Date.parse(from!) <= 92 * DAY, 'Edition range exceeds 93 days');
  const snapshot = await readProjection(db);
  const result = await db.prepare('SELECT ' + summaryFields +
    " FROM documents WHERE deleted_at IS NULL AND issue_date BETWEEN ? AND ? AND doc_kind NOT IN ('meta','card') ORDER BY issue_date DESC,repo_path")
    .bind(from, to).all<DocRow>();
  const days = new Map<string, EditionDay>();
  for (const row of result.results) {
    if (!row.issue_date) continue;
    let day = days.get(row.issue_date);
    if (!day) {
      day = { issueDate: row.issue_date, columns: { art: group('art'), news: group('news'), study: group('study') } };
      days.set(row.issue_date, day);
    }
    const category = day.columns[row.column_key];
    const paired = row.doc_kind === 'deep_claude' || row.source === 'claude' ? category.claudeGroup :
      row.doc_kind === 'deep_gpt' || row.source === 'gpt' ? category.gptGroup : category.geminiSupplementGroup;
    if (row.doc_kind === 'issue' || row.doc_kind === 'supplement') paired.primaries.push(summary(row));
    else paired.deepReadings.push(summary(row));
  }
  for (const day of days.values()) for (const key of columns) {
    const cat = day.columns[key];
    cat.readyPrimaryCount = [cat.claudeGroup, cat.gptGroup, cat.geminiSupplementGroup].filter(p => p.primaries.length > 0).length;
  }
  await stillCurrent(db, snapshot);
  return { projectionEpoch: snapshot.epoch, from: from!, to: to!, editions: [...days.values()] };
}

export async function docDetail(db: D1Database, id: string): Promise<DocumentDetail> {
  const snapshot = await readProjection(db);
  const row = await db.prepare('SELECT * FROM documents WHERE doc_id=?').bind(id).first<DocRow>();
  if (!row) throw new ApiError(404, 'DOC_NOT_FOUND', 'Document not found');
  if (row.deleted_at) throw new ApiError(410, 'DOC_DELETED', 'Document was removed', { document: summary(row) });
  const [links, incoming, readings, primary] = await Promise.all([
    db.prepare('SELECT * FROM doc_links WHERE from_doc_id=? ORDER BY occurrence_idx').bind(id).all<{
      occurrence_idx: number; raw_target: string; heading: string | null; alias: string | null;
      status: DocLinkItem['status']; target_doc_id: string; candidates_json: string
    }>(),
    db.prepare('SELECT DISTINCT d.doc_id,d.title,d.column_key,d.source,d.issue_date FROM doc_links l JOIN documents d ON d.doc_id=l.from_doc_id WHERE l.target_doc_id=? AND d.deleted_at IS NULL ORDER BY d.repo_path')
      .bind(id).all<DocRow>(),
    db.prepare('SELECT ' + summaryFields + ' FROM documents WHERE pair_of_doc_id=? AND deleted_at IS NULL ORDER BY repo_path')
      .bind(id).all<DocRow>(),
    row.pair_of_doc_id ? db.prepare('SELECT ' + summaryFields + ' FROM documents WHERE doc_id=? AND deleted_at IS NULL')
      .bind(row.pair_of_doc_id).first<DocRow>() : null
  ]);
  await stillCurrent(db, snapshot);
  return { ...summary(row), gitBlobSha: row.git_blob_sha, bodyMd: row.body_md, canonicalText: row.canonical_text,
    links: links.results.map(r => {
      const base = { occurrenceIdx: r.occurrence_idx, rawTarget: r.raw_target, heading: r.heading, alias: r.alias };
      if (r.status === 'resolved') return { ...base, status: r.status, targetDocId: r.target_doc_id };
      if (r.status === 'ambiguous') return { ...base, status: r.status, candidateDocIds: JSON.parse(r.candidates_json) };
      return { ...base, status: 'missing' };
    }),
    backlinks: incoming.results.map(r => ({ docId: r.doc_id, title: r.title, column: r.column_key, source: r.source, issueDate: r.issue_date })),
    pairedDeepReadings: readings.results.map(summary), pairedSourceDoc: primary ? summary(primary) : null };
}

export async function search(env: Env, url: URL, now: number): Promise<SearchResponse> {
  const db = env.DB;
  const q = url.searchParams.get('q')?.trim() ?? '';
  input(q.length > 0 && q.length <= 120, 'Invalid search text');
  const { from, to } = range(url);
  const column = url.searchParams.get('column'), source = url.searchParams.get('source');
  input(!column || columns.includes(column as ColumnKey), 'Unknown column');
  input(!source || ['claude', 'gpt', 'gemini'].includes(source), 'Unknown source');
  const snap = await readProjection(db);
  const result: SearchResponse = { projectionEpoch: snap.epoch, normVersion: SEARCH_NORM_VERSION, hits: [], nextCursor: null };

  // Match each phrase in its own chunk, then intersect at document scope.
  const phrases = segmentSearchText(q).split(' ').reduce<string[]>((groups, token) => {
    if (token === SEARCH_BOUNDARY_TOKEN) groups.push('');
    else if (token) groups[groups.length - 1] += (groups.at(-1) ? ' ' : '') + token;
    return groups;
  }, ['']).filter(Boolean);
  const numTokens = phrases.reduce((n, p) => n + p.split(' ').length, 0);
  input(numTokens <= 16 && phrases.length <= 8, 'Search supports up to 16 tokens and 8 terms');
  if (!phrases.length) return result;
  const scope = await sha256Hex(JSON.stringify([q, column, source, from, to]));
  const cursor = url.searchParams.get('cursor');
  let rank: number | null = null, after = '';
  if (cursor) {
    const data = await readToken<{ scope: string; rank: number; after: string; epoch: number; revision: number }>(secret(env), cursor, now);
    if (!data || data.scope !== scope || data.epoch !== snap.epoch || data.revision !== snap.revision ||
        !Number.isFinite(data.rank) || typeof data.after !== 'string') {
      throw new ApiError(409, 'RESYNC_REQUIRED', 'Search page expired, repeat the query');
    }
    rank = data.rank; after = data.after;
  }
  const query = 'WITH ' + phrases.map((_, i) => 'p' + i +
    ' AS MATERIALIZED (SELECT c.doc_id,bm25(documents_fts,4.0,1.0) AS score FROM documents_fts JOIN doc_fts_chunks c ON c.fts_rowid=documents_fts.rowid WHERE documents_fts MATCH ?)')
    .join(',') + ', scores AS (SELECT doc_id,SUM(score) AS rank,COUNT(*) AS matched FROM (' +
    phrases.map((_, i) => 'SELECT doc_id,MIN(score) AS score FROM p' + i + ' GROUP BY doc_id').join(' UNION ALL ') +
    ') GROUP BY doc_id) ' +
    'SELECT d.doc_id,d.title,d.column_key,d.source,d.doc_kind,d.issue_date,d.canonical_text,s.rank FROM scores s JOIN documents d ON d.doc_id=s.doc_id ' +
    'WHERE d.deleted_at IS NULL AND s.matched=? AND (? IS NULL OR d.column_key=?) AND (? IS NULL OR d.source=?) ' +
    'AND (? IS NULL OR d.issue_date>=?) AND (? IS NULL OR d.issue_date<=?) AND (? IS NULL OR s.rank>? OR (s.rank=? AND d.doc_id>?)) ' +
    'ORDER BY s.rank,d.doc_id LIMIT 21';
  const rows = await db.prepare(query).bind(...phrases.map(p => '"' + p.replace(/"/g, '""') + '"'), phrases.length,
    column, column, source, source, from, from, to, to, rank, rank, rank, after).all<DocRow & {rank:number}>();
  const page = rows.results.slice(0, 20);
  const last = page.at(-1);
  result.hits = page.map(row => {
    const snippet = snippetFor(row.canonical_text, phrases);
    const snippetSource = snippet.matchRanges.length ? snippet : snippetFor(row.title, phrases);
    return { docId: row.doc_id, title: row.title, column: row.column_key, source: row.source,
      docKind: row.doc_kind, issueDate: row.issue_date, ...(snippetSource.matchRanges.length ? snippetSource : snippet) };
  });
  if (last && rows.results.length > 20) result.nextCursor = await signToken(secret(env), {
    scope, rank: last.rank, after: last.doc_id, epoch: snap.epoch, revision: snap.revision, exp: now + 600_000
  });
  await stillCurrent(db, snap);
  return result;
}
