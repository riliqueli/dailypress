import { FLASHCARD_EXTRACT_VERSION, studyDeckForPath } from '@daily-reader/parser';
import { ApiError, iso } from '../core.ts';
import { flashcardStatements, studyPathsSQL } from '../sync/flashcardProjection.ts';
import type { ProjectionPin } from '../sync/flashcardProjection.ts';
import { metaProjection } from '../sync/projection.ts';
import type { Store } from './storage.ts';

const byteBudget = 128 * 1024;
const readyKey = 'flashcards_backfill_v1';
const jobKey = 'study_catalog_job';
const integrityInterval = 5 * 60_000;
const currentState = "SELECT 1 FROM flashcard_doc_state s WHERE s.doc_id=d.doc_id AND s.projection_epoch=? " +
  "AND s.source_rev=d.base_display_rev AND s.extract_version=? AND s.card_count=" +
  "(SELECT COUNT(*) FROM flashcards f WHERE f.doc_id=d.doc_id AND f.extract_version=s.extract_version)";
const pinToken = (pin: ProjectionPin) => JSON.stringify([pin.epoch, pin.commit, FLASHCARD_EXTRACT_VERSION]);
type Job = ProjectionPin & { rev: number; phase: 'documents' | 'catalog'; after: string; large?: { docId: string; sourceRev: string; hex: string } };
type Doc = { doc_id: string; repo_path: string; base_display_rev: string; body_size: number };
type Card = { card_id: string; doc_id: string; deck: string; lang: string; card_rev: string; sort_order: number };

export class StudyCatalog {
  #s: Store;
  #db: D1Database;
  #running = false;

  constructor(store: Store, db: D1Database) { this.#s = store; this.#db = db; }
  get busy() { return this.#running; }
  get rev() { return this.#s.num('study_catalog_rev'); }
  get pin() { return this.#s.meta('study_catalog_pin') ?? null; }
  get ready() { return this.pin !== null; }
  next() { return this.#s.meta('study_catalog_due') === undefined ? null : this.#s.num('study_catalog_due'); }

  invalidate() {
    this.#s.run("DELETE FROM account_meta WHERE key IN ('study_catalog_pin','study_catalog_job')");
    this.wake(Date.now());
  }

  wake(now: number) {
    if (this.next() === null && (!this.ready || this.#s.num('study_catalog_checked_at') + integrityInterval <= now)) {
      this.#s.set('study_catalog_due', now);
    }
  }

  requireReady() {
    if (!this.ready) throw new ApiError(503, 'PROJECTION_NOT_READY', 'Study cards are being indexed');
  }

  async run(now: number, canRun: () => boolean) {
    if (this.#running || !canRun()) return;
    this.#running = true;
    try {
      const meta = await metaProjection(this.#db);
      const epoch = Number(meta.projection_epoch);
      if (!canRun() || meta.full_manifest_verified !== '1' || !meta.completed_commit_sha || !Number.isSafeInteger(epoch) || epoch < 1) {
        this.#s.run("DELETE FROM account_meta WHERE key IN ('study_catalog_pin','study_catalog_due')");
        return;
      }
      const pin: ProjectionPin = { epoch, commit: meta.completed_commit_sha };
      const token = pinToken(pin);
      if (this.pin === token && meta[readyKey] === token) {
        const checkDue = this.#s.num('study_catalog_checked_at') + integrityInterval <= now;
        if (!checkDue || !await this.hasIncompleteDocuments(pin)) {
          if (checkDue) this.#s.set('study_catalog_checked_at', now);
          this.#s.run("DELETE FROM account_meta WHERE key='study_catalog_due'");
          return;
        }
      }
      this.#s.run("DELETE FROM account_meta WHERE key='study_catalog_pin'");
      const snapshot = this.#s.meta(jobKey);
      let job = snapshot ? JSON.parse(snapshot) as Job : null;
      // 每次 Vault 新提交都会更换 pin；若学习日报卡片内容未变，只重新钉住 pin，避免整表重写 ~1,400 DO rows_written。
      if ((!job || pinToken(job) !== token) && await this.repinIfUnchanged(pin, token, now)) return;
      if (!job || pinToken(job) !== token) {
        const rev = Math.max(this.rev, this.#s.num('study_catalog_next_rev')) + 1;
        this.#s.set('study_catalog_next_rev', rev);
        job = { ...pin, rev, phase: 'documents', after: '' };
      }
      this.#s.set(jobKey, JSON.stringify(job));
      if (job.phase === 'documents') {
        await this.documents(job, now);
      } else if (await this.catalog(job, now)) {
        return;
      }
      this.#s.set(jobKey, JSON.stringify(job));
      this.#s.set('study_catalog_due', now + 250);
    } catch (error) {
      this.#s.set('study_catalog_due', now + 5000);
      throw error;
    } finally {
      this.#running = false;
    }
  }

  private async documents(job: Job, now: number) {
    const docs = (await this.#db.prepare("SELECT doc_id,repo_path,base_display_rev,length(CAST(body_md AS BLOB)) AS body_size " +
      "FROM documents d WHERE doc_id>? AND deleted_at IS NULL AND " + studyPathsSQL +
      " AND NOT EXISTS(" + currentState + ") ORDER BY doc_id LIMIT 12")
      .bind(job.after, job.epoch, FLASHCARD_EXTRACT_VERSION).all<Doc>()).results;
    if (!docs.length) {
      job.phase = 'catalog';
      job.after = '';
      delete job.large;
      return;
    }
    if (docs[0].body_size > byteBudget) {
      await this.largeDocument(job, docs[0], now);
      return;
    }
    let remaining = byteBudget;
    const page = [];
    for (const doc of docs) {
      if (doc.body_size > remaining) break;
      page.push(doc);
      remaining -= doc.body_size;
    }
    const bodies = await this.#db.batch<{ body_md: string }>(page.map(doc =>
      this.#db.prepare("SELECT body_md FROM documents WHERE doc_id=? AND deleted_at IS NULL AND base_display_rev=?")
        .bind(doc.doc_id, doc.base_display_rev)));
    const statements: D1PreparedStatement[] = [];
    for (let i = 0; i < page.length; i++) {
      const body = bodies[i].results[0];
      if (!body) continue;
      const doc = page[i];
      statements.push(...await flashcardStatements(this.#db, { docId: doc.doc_id, repoPath: doc.repo_path,
        bodyMd: body.body_md, sourceRev: doc.base_display_rev }, now, job));
    }
    if (statements.length) await this.#db.batch(statements);
    job.after = page.at(-1)!.doc_id;
  }

  private async largeDocument(job: Job, doc: Doc, now: number) {
    if (job.large?.docId !== doc.doc_id || job.large.sourceRev !== doc.base_display_rev) {
      job.large = { docId: doc.doc_id, sourceRev: doc.base_display_rev, hex: '' };
    }
    const blob = await this.#db.prepare("SELECT hex(substr(CAST(body_md AS BLOB),?,?)) AS data FROM documents " +
      "WHERE doc_id=? AND deleted_at IS NULL AND base_display_rev=?")
      .bind(job.large.hex.length / 2 + 1, byteBudget / 2 - 512, doc.doc_id, doc.base_display_rev).first<string>('data');
    if (!blob) {
      delete job.large;
      return;
    }
    job.large.hex += blob;
    if (job.large.hex.length / 2 < doc.body_size) return;
    const bytes = Uint8Array.from(job.large.hex.match(/../g)!, byte => parseInt(byte, 16));
    const bodyMd = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    await this.#db.batch(await flashcardStatements(this.#db, { docId: doc.doc_id, repoPath: doc.repo_path,
      bodyMd, sourceRev: doc.base_display_rev }, now, job));
    delete job.large;
    job.after = doc.doc_id;
  }

  private async catalog(job: Job, now: number) {
    const rows = (await this.#db.prepare("SELECT f.card_id,f.doc_id,f.deck,f.lang,f.card_rev,f.sort_order " +
      "FROM flashcards f JOIN flashcard_doc_state s ON s.doc_id=f.doc_id JOIN documents d ON d.doc_id=f.doc_id " +
      "WHERE f.card_id>? AND d.deleted_at IS NULL AND s.source_rev=d.base_display_rev AND s.projection_epoch=? " +
      "AND s.extract_version=? AND f.extract_version=? ORDER BY f.card_id LIMIT 200")
      .bind(job.after, job.epoch, FLASHCARD_EXTRACT_VERSION, FLASHCARD_EXTRACT_VERSION).all<Card>()).results;
    const at = iso(now);
    this.#s.transaction(() => {
      for (const card of rows) {
        const doc = this.#s.registry(card.doc_id);
        if (!doc || doc.status !== 'active' || doc.quarantined || !studyDeckForPath(doc.active_path)) continue;
        this.#s.run("INSERT INTO study_card_catalog VALUES (?,?,?,?,?,?,?,1,?) ON CONFLICT(card_id) DO UPDATE SET " +
          "doc_id=excluded.doc_id,deck=excluded.deck,lang=excluded.lang,card_rev=excluded.card_rev,sort_order=excluded.sort_order," +
          "catalog_rev=excluded.catalog_rev,active=1,updated_at=excluded.updated_at",
          card.card_id, card.doc_id, card.deck, card.lang, card.card_rev, card.sort_order, job.rev, at);
      }
    });
    if (rows.length) {
      job.after = rows.at(-1)!.card_id;
      return false;
    }

    // Pass over the entire source to catch revisions skipped by guarded writes before publishing.
    if (await this.hasIncompleteDocuments(job)) {
      this.#s.run('UPDATE study_card_catalog SET active=0 WHERE catalog_rev=? AND active=1', job.rev);
      job.phase = 'documents';
      job.after = '';
      return false;
    }
    const token = pinToken(job);
    const changed = await this.#db.prepare("INSERT INTO projection_meta(key,value) SELECT ?,? " +
      "WHERE EXISTS(SELECT 1 FROM projection_meta WHERE key='projection_epoch' AND value=?) " +
      "AND EXISTS(SELECT 1 FROM projection_meta WHERE key='full_manifest_verified' AND value='1') " +
      "AND EXISTS(SELECT 1 FROM projection_meta WHERE key='completed_commit_sha' AND value=?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(readyKey, token, String(job.epoch), job.commit).run();
    if (!changed.meta.changes) return false;
    this.#s.transaction(() => {
      this.#s.run("UPDATE study_card_catalog SET active=0,updated_at=? WHERE active=1 AND catalog_rev<>?", at, job.rev);
      this.#s.set('study_catalog_rev', job.rev);
      this.#s.set('study_catalog_pin', token);
      this.#s.set('study_catalog_checked_at', now);
      this.#s.run("DELETE FROM account_meta WHERE key IN ('study_catalog_job','study_catalog_due')");
    });
    return true;
  }

  /**
   * 仅当 DO 活跃目录与 D1 当前有效卡片集逐字段一致时，重钉 pin（D1 写 1 行、DO 写约 4 行），
   * 否则返回 false 走原有完整重建流程。
   */
  private async repinIfUnchanged(pin: ProjectionPin, token: string, now: number) {
    const rev = this.rev;
    if (rev < 1) return false;
    const stray = this.#s.one<{ n: number }>(
      'SELECT COUNT(*) AS n FROM study_card_catalog WHERE active=1 AND catalog_rev<>?', rev)?.n ?? 0;
    if (stray > 0) return false;
    if (await this.hasIncompleteDocuments(pin)) return false;
    const remote = (await this.#db.prepare("SELECT f.card_id,f.doc_id,f.deck,f.lang,f.card_rev,f.sort_order " +
      "FROM flashcards f JOIN flashcard_doc_state s ON s.doc_id=f.doc_id JOIN documents d ON d.doc_id=f.doc_id " +
      "WHERE d.deleted_at IS NULL AND s.source_rev=d.base_display_rev AND s.projection_epoch=? " +
      "AND s.extract_version=? AND f.extract_version=? ORDER BY f.card_id")
      .bind(pin.epoch, FLASHCARD_EXTRACT_VERSION, FLASHCARD_EXTRACT_VERSION).all<Card>()).results
      .filter(card => {
        const doc = this.#s.registry(card.doc_id);
        return !!doc && doc.status === 'active' && !doc.quarantined && !!studyDeckForPath(doc.active_path);
      });
    const local = this.#s.all<Card>(
      'SELECT card_id,doc_id,deck,lang,card_rev,sort_order FROM study_card_catalog WHERE active=1 AND catalog_rev=? ORDER BY card_id', rev);
    if (remote.length !== local.length) return false;
    for (let i = 0; i < remote.length; i++) {
      const a = remote[i], b = local[i];
      if (a.card_id !== b.card_id || a.doc_id !== b.doc_id || a.deck !== b.deck || a.lang !== b.lang ||
          a.card_rev !== b.card_rev || Number(a.sort_order) !== Number(b.sort_order)) return false;
    }
    const changed = await this.#db.prepare("INSERT INTO projection_meta(key,value) SELECT ?,? " +
      "WHERE EXISTS(SELECT 1 FROM projection_meta WHERE key='projection_epoch' AND value=?) " +
      "AND EXISTS(SELECT 1 FROM projection_meta WHERE key='full_manifest_verified' AND value='1') " +
      "AND EXISTS(SELECT 1 FROM projection_meta WHERE key='completed_commit_sha' AND value=?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(readyKey, token, String(pin.epoch), pin.commit).run();
    if (!changed.meta.changes) return false;
    this.#s.transaction(() => {
      this.#s.set('study_catalog_pin', token);
      this.#s.set('study_catalog_checked_at', now);
      this.#s.run("DELETE FROM account_meta WHERE key IN ('study_catalog_job','study_catalog_due')");
    });
    return true;
  }

  private async hasIncompleteDocuments(pin: ProjectionPin) {
    const missing = await this.#db.prepare("SELECT 1 AS stale FROM documents d WHERE deleted_at IS NULL AND " + studyPathsSQL +
      " AND NOT EXISTS(" + currentState + ") LIMIT 1").bind(pin.epoch, FLASHCARD_EXTRACT_VERSION).first();
    return missing !== null;
  }
}
