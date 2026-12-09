import { extractStudyFlashcards, FLASHCARD_EXTRACT_VERSION } from '@daily-reader/parser';
import { encoder, iso } from '../core.ts';

const epochSql = "(SELECT CAST(value AS INTEGER) FROM projection_meta WHERE key='projection_epoch')";
const currentDoc = "SELECT 1 FROM documents d WHERE d.doc_id=? AND d.deleted_at IS NULL AND d.base_display_rev=? " +
  "AND (? IS NULL OR (" + epochSql + "=? AND (SELECT value FROM projection_meta WHERE key='full_manifest_verified')='1' " +
  "AND (SELECT value FROM projection_meta WHERE key='completed_commit_sha')=?))";

export const studyPathsSQL = "column_key='study' AND doc_kind='card' AND (" +
  "repo_path GLOB '学习日报/金融/卡片/*.md' OR repo_path GLOB '学习日报/美学/卡片/*.md' " +
  "OR repo_path GLOB '学习日报/哲学/卡片/*.md' OR repo_path GLOB '学习日报/日语/单词/*.md')";

export type FlashcardProjectionDocument = { docId: string; repoPath: string; bodyMd: string; sourceRev: string };
export type ProjectionPin = { epoch: number; commit: string };

export async function flashcardStatements(db: D1Database, doc: FlashcardProjectionDocument, now: number, pin?: ProjectionPin) {
  const { cards, diagnostics } = await extractStudyFlashcards(doc.repoPath, doc.bodyMd, doc.docId);
  const at = iso(now);
  const proof = [doc.docId, doc.sourceRev, pin?.epoch ?? null, pin?.epoch ?? null, pin?.commit ?? null];
  const ids = JSON.stringify(cards.map(c => c.cardId));
  const canDiff = encoder.encode(ids).byteLength <= 1_800_000;
  const payloads: string[] = [];
  let block: string[] = [], size = 2;
  for (const card of cards) {
    const row = JSON.stringify([card.cardId, card.deck, card.lang, card.front, card.back, card.extra, card.cardRev, card.sortOrder]);
    const bytes = encoder.encode(row).byteLength + 1;
    if (block.length && size + bytes > 128 * 1024) {
      payloads.push('[' + block.join(',') + ']');
      block = [];
      size = 2;
    }
    block.push(row);
    size += bytes;
  }
  if (block.length) payloads.push('[' + block.join(',') + ']');
  const recordedDiagnostics = JSON.stringify({ count: diagnostics.length, items: diagnostics.slice(0, 200) });
  return [
    db.prepare("DELETE FROM flashcards WHERE doc_id=? AND EXISTS (" + currentDoc + ")" +
      (canDiff ? " AND card_id NOT IN (SELECT value FROM json_each(?))" : "")).bind(doc.docId, ...proof, ...(canDiff ? [ids] : [])),
    ...payloads.map(payload => db.prepare("INSERT INTO flashcards(card_id,doc_id,deck,lang,front,back,extra,card_rev,sort_order,extract_version,updated_at) " +
      "SELECT json_extract(value,'$[0]'),?,json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]')," +
      "json_extract(value,'$[4]'),json_extract(value,'$[5]'),json_extract(value,'$[6]'),json_extract(value,'$[7]'),?,? " +
      "FROM json_each(?) WHERE EXISTS (" + currentDoc + ") " +
      "ON CONFLICT(card_id) DO UPDATE SET deck=excluded.deck,lang=excluded.lang,front=excluded.front,back=excluded.back," +
      "extra=excluded.extra,card_rev=excluded.card_rev,sort_order=excluded.sort_order,extract_version=excluded.extract_version," +
      "updated_at=excluded.updated_at WHERE flashcards.doc_id=excluded.doc_id AND " +
      "(flashcards.card_rev<>excluded.card_rev OR flashcards.sort_order<>excluded.sort_order OR flashcards.deck<>excluded.deck " +
      "OR flashcards.lang<>excluded.lang OR flashcards.extract_version<>excluded.extract_version)")
      .bind(doc.docId, FLASHCARD_EXTRACT_VERSION, at, payload, ...proof)),
    db.prepare("INSERT INTO flashcard_doc_state(doc_id,projection_epoch,source_rev,extract_version,card_count,updated_at,diagnostics_json) " +
      "SELECT ?," + epochSql + ",?,?,?,?,? WHERE EXISTS (" + currentDoc + ") " +
      "ON CONFLICT(doc_id) DO UPDATE SET projection_epoch=excluded.projection_epoch,source_rev=excluded.source_rev," +
      "extract_version=excluded.extract_version,card_count=excluded.card_count,updated_at=excluded.updated_at,diagnostics_json=excluded.diagnostics_json " +
      "WHERE flashcard_doc_state.projection_epoch<>excluded.projection_epoch OR flashcard_doc_state.source_rev<>excluded.source_rev " +
      "OR flashcard_doc_state.extract_version<>excluded.extract_version OR flashcard_doc_state.card_count<>excluded.card_count " +
      "OR flashcard_doc_state.diagnostics_json<>excluded.diagnostics_json")
      .bind(doc.docId, doc.sourceRev, FLASHCARD_EXTRACT_VERSION, cards.length, at, recordedDiagnostics, ...proof)
  ];
}

export function clearFlashcardStatements(db: D1Database, docId: string) {
  return [
    db.prepare("DELETE FROM flashcards WHERE doc_id=?").bind(docId),
    db.prepare("DELETE FROM flashcard_doc_state WHERE doc_id=?").bind(docId)
  ];
}
