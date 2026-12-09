import { sha256Hex } from '@daily-reader/contract';
import type { DocLinkItem } from '@daily-reader/contract';
import { PRIMARY_KINDS, VaultLinkIndex, resolveRelations, studyDeckForPath } from '@daily-reader/parser';
import type { ParsedDocument, RemoteBlock } from '@daily-reader/parser';
import { iso } from '../core.ts';
import { clearFlashcardStatements, flashcardStatements } from './flashcardProjection.ts';

export type Evidence = { commitSha: string; blobSha: string; block: RemoteBlock; previousBlock?: RemoteBlock | null };
export async function setProjection(db: D1Database, values: Record<string, string>) {
  await db.batch(Object.entries(values).map(([key, value]) => db.prepare(
    'INSERT INTO projection_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key, value)));
}
export async function metaProjection(db: D1Database) {
  const rows = await db.prepare('SELECT key,value FROM projection_meta').all<{ key: string; value: string }>();
  return Object.fromEntries(rows.results.map(r => [r.key, r.value]));
}

export async function projectDocument(db: D1Database, id: string, doc: ParsedDocument, commit: string,
  historical: boolean, now: number) {
  const old = await db.prepare('SELECT search_sig,git_blob_sha,base_display_rev,deleted_at,link_sig,repo_path FROM documents WHERE doc_id=?')
    .bind(id).first<{ search_sig: string; git_blob_sha: string; base_display_rev: string; deleted_at: string | null; link_sig: string | null; repo_path: string }>();
  const at = iso(now);
  const statements: D1PreparedStatement[] = [];
  if (!old || old.base_display_rev !== doc.displayRev || old.deleted_at !== null) {
    const fields = { doc_id: id, repo_path: doc.repoPath, column_key: doc.column, source: doc.source, doc_kind: doc.docKind,
      issue_date: doc.issueDate, title: doc.title, excerpt: doc.excerpt, banner_url: doc.bannerUrl,
      tags_json: JSON.stringify(doc.tags), aliases_json: JSON.stringify(doc.aliases), has_math: Number(doc.hasMath),
      has_callout: Number(doc.hasCallout), has_table: Number(doc.hasTable), git_blob_sha: doc.gitBlobSha, content_rev: doc.contentRev,
      base_display_rev: doc.displayRev, display_rev: doc.displayRev, search_sig: doc.searchSig, body_md: doc.bodyMd,
      canonical_text: doc.canonicalText, raw_links_json: JSON.stringify(doc.links), frontmatter_links_json: JSON.stringify(doc.frontmatterLinks),
      first_seen_at: at, updated_at: at, deleted_at: null, link_sig: null };
    const keys = Object.keys(fields);
    statements.push(db.prepare('INSERT INTO documents(' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') +
      ') ON CONFLICT(doc_id) DO UPDATE SET ' + keys.filter(name => name !== 'doc_id' && name !== 'first_seen_at')
        .map(name => name + '=excluded.' + name).join(',')).bind(...Object.values(fields)));
  } else if (old.git_blob_sha !== doc.gitBlobSha || old.search_sig !== doc.searchSig) {
    statements.push(db.prepare('UPDATE documents SET git_blob_sha=?,search_sig=?,updated_at=? WHERE doc_id=?')
      .bind(doc.gitBlobSha, doc.searchSig, at, id));
  }
  if (old?.search_sig !== doc.searchSig || old.deleted_at !== null) {
    statements.push(...clearFts(db, id));
    const chunks = JSON.stringify(doc.ftsChunks.map(chunk => [chunk.title, chunk.body]));
    statements.push(db.prepare('INSERT INTO doc_fts_chunks(doc_id,chunk_idx) SELECT ?,CAST(key AS INTEGER) FROM json_each(?)').bind(id, chunks),
      db.prepare("INSERT INTO documents_fts(rowid,title_seg,body_seg) SELECT c.fts_rowid,json_extract(j.value,'$[0]'),json_extract(j.value,'$[1]') FROM json_each(?) j JOIN doc_fts_chunks c ON c.doc_id=? AND c.chunk_idx=CAST(j.key AS INTEGER)").bind(chunks, id));
  }
  if (!old && !historical && doc.issueDate && PRIMARY_KINDS.has(doc.docKind)) {
    statements.push(db.prepare('INSERT OR IGNORE INTO staged_publish_events VALUES (?,?)').bind(id, commit));
  }
  if (old?.git_blob_sha !== doc.gitBlobSha || old.deleted_at !== null) {
    const prior = await evidenceFor(db, id);
    statements.push(db.prepare('INSERT INTO doc_remote_evidence VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(doc_id) DO UPDATE SET commit_sha=excluded.commit_sha,git_blob_sha=excluded.git_blob_sha,block_status=excluded.block_status,block_eol=excluded.block_eol,eof_flag=excluded.eof_flag,lines_json=excluded.lines_json,previous_block_json=excluded.previous_block_json,observed_at=excluded.observed_at')
      .bind(id, commit, doc.gitBlobSha, doc.remoteBlock.blockStatus, doc.remoteBlock.blockEol,
        doc.remoteBlock.eofFlag, JSON.stringify(doc.remoteBlock.lines), prior ? JSON.stringify(prior.block) : null, at));
  }
  if (!old || old.base_display_rev !== doc.displayRev || old.deleted_at !== null) {
    if (studyDeckForPath(doc.repoPath)) {
      statements.push(...await flashcardStatements(db, { docId: id, repoPath: doc.repoPath,
        bodyMd: doc.bodyMd, sourceRev: doc.displayRev }, now));
    } else if (old && studyDeckForPath(old.repo_path)) {
      statements.push(...clearFlashcardStatements(db, id));
    }
  }
  if (statements.length) await db.batch(statements);
  return !old || old.base_display_rev !== doc.displayRev || old.deleted_at !== null || old.link_sig === null;
}

function clearFts(db: D1Database, id: string) {
  return [
    db.prepare('DELETE FROM documents_fts WHERE rowid IN (SELECT fts_rowid FROM doc_fts_chunks WHERE doc_id=?)').bind(id),
    db.prepare('DELETE FROM doc_fts_chunks WHERE doc_id=?').bind(id)
  ];
}
export async function deleteProjectionDoc(db: D1Database, id: string, now: number) {
  await db.batch([
    db.prepare('UPDATE documents SET deleted_at=?,updated_at=? WHERE doc_id=? AND deleted_at IS NULL').bind(iso(now), iso(now), id),
    ...clearFts(db, id),
    db.prepare('DELETE FROM doc_links WHERE from_doc_id=?').bind(id),
    db.prepare('DELETE FROM staged_publish_events WHERE doc_id=?').bind(id),
    db.prepare('DELETE FROM doc_remote_evidence WHERE doc_id=?').bind(id),
    ...clearFlashcardStatements(db, id)
  ]);
}
export async function evidenceFor(db: D1Database, id: string): Promise<Evidence | null> {
  const row = await db.prepare('SELECT * FROM doc_remote_evidence WHERE doc_id=?').bind(id)
    .first<{ commit_sha: string; git_blob_sha: string; block_status: RemoteBlock['blockStatus'];
      block_eol: 'LF' | 'CRLF' | null; eof_flag: 0 | 1 | null; lines_json: string; previous_block_json: string | null }>();
  if (!row) return null;
  return { commitSha: row.commit_sha, blobSha: row.git_blob_sha,
    previousBlock: row.previous_block_json ? JSON.parse(row.previous_block_json) : null, block: row.block_status === 'valid' ?
    { blockStatus: 'valid', blockEol: row.block_eol!, eofFlag: row.eof_flag!, lines: JSON.parse(row.lines_json) } :
    { blockStatus: row.block_status, blockEol: null, eofFlag: null, lines: [] } };
}

type GraphDoc = ConstructorParameters<typeof VaultLinkIndex>[0][number];
export async function graphIndex(db: D1Database) {
  const rows = await db.prepare('SELECT doc_id,repo_path,aliases_json,column_key,source,doc_kind,issue_date FROM documents WHERE deleted_at IS NULL ORDER BY doc_id')
    .all<{ doc_id: string; repo_path: string; aliases_json: string; column_key: GraphDoc['column'];
      source: GraphDoc['source']; doc_kind: GraphDoc['docKind']; issue_date: string | null }>();
  return new VaultLinkIndex(rows.results.map(r => ({
    docId: r.doc_id, repoPath: r.repo_path, baseName: r.repo_path.split('/').at(-1)!.slice(0, -3),
    aliases: JSON.parse(r.aliases_json), column: r.column_key, source: r.source, docKind: r.doc_kind, issueDate: r.issue_date
  })));
}
export async function projectGraphPage(db: D1Database, index: VaultLinkIndex, after: string, limit: number) {
  const raw = await db.prepare('SELECT doc_id,raw_links_json,frontmatter_links_json,base_display_rev,display_rev,link_sig FROM documents WHERE deleted_at IS NULL AND doc_id>? ORDER BY doc_id LIMIT ?')
    .bind(after, limit).all<{ doc_id: string; raw_links_json: string; frontmatter_links_json: string; base_display_rev: string; display_rev: string; link_sig: string | null }>();
  const members = new Map(index.documents.map(doc => [doc.docId, doc]));
  const batch: D1PreparedStatement[] = [];
  for (const r of raw.results) {
    const doc = members.get(r.doc_id);
    if (!doc) continue;
    const links = JSON.parse(r.raw_links_json) as ParsedDocument['links'];
    const detail = await resolveRelations({ ...doc, links, frontmatterLinks: JSON.parse(r.frontmatter_links_json),
      displayRev: r.base_display_rev }, index);
    const linkSig = await sha256Hex(JSON.stringify(detail.links));
    if (linkSig !== r.link_sig) {
      batch.push(db.prepare('DELETE FROM doc_links WHERE from_doc_id=?').bind(r.doc_id));
      if (detail.links.length) {
        const rows = detail.links.map((link: DocLinkItem) => [
          link.occurrenceIdx, link.rawTarget, link.heading, link.alias, link.status,
          link.status === 'resolved' ? link.targetDocId : null,
          link.status === 'ambiguous' ? JSON.stringify(link.candidateDocIds) : null
        ]);
        batch.push(db.prepare("INSERT INTO doc_links SELECT ?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]'),json_extract(value,'$[6]') FROM json_each(?)")
          .bind(r.doc_id, JSON.stringify(rows)));
      }
    }
    if (r.display_rev !== detail.displayRev || r.link_sig !== linkSig) batch.push(db.prepare('UPDATE documents SET display_rev=?,pair_of_doc_id=?,pair_status=?,pair_candidates_json=?,link_sig=? WHERE doc_id=? AND (display_rev<>? OR link_sig IS NOT ?)')
      .bind(detail.displayRev, detail.pairOfDocId, detail.pairStatus, JSON.stringify(detail.pairCandidates), linkSig,
        r.doc_id, detail.displayRev, linkSig));
  }
  if (batch.length) await db.batch(batch);
  return raw.results.at(-1)?.doc_id ?? null;
}
export async function finishProjection(db: D1Database, commit: string, now: number, options: { ready: boolean; floor: number } = { ready: true, floor: 0 }) {
  const at = iso(now);
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO publish_events(event_seq,projection_epoch,doc_id,column_key,source,doc_kind,issue_date,commit_sha,published_at,title,excerpt) SELECT MAX(?,(SELECT COALESCE(MAX(event_seq),0) FROM publish_events))+ROW_NUMBER() OVER (ORDER BY d.issue_date,d.repo_path),CAST(m.value AS INTEGER),d.doc_id,d.column_key,d.source,d.doc_kind,d.issue_date,s.commit_sha,?,d.title,d.excerpt FROM staged_publish_events s JOIN documents d ON d.doc_id=s.doc_id JOIN projection_meta m ON m.key='projection_epoch' WHERE d.deleted_at IS NULL").bind(options.floor, at),
    db.prepare('DELETE FROM staged_publish_events'),
    db.prepare("UPDATE projection_meta SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='projection_revision'"),
    db.prepare("UPDATE projection_meta SET value=(SELECT CAST(COALESCE(MAX(event_seq),0) AS TEXT) FROM publish_events) WHERE key='published_watermark_seq'"),
    db.prepare("INSERT INTO projection_meta VALUES ('completed_commit_sha',?),('full_manifest_verified',?),('last_reconciled_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(commit, options.ready ? '1' : '0', at)
  ]);
}
